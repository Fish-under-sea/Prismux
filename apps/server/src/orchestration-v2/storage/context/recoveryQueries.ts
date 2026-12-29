import { RunId, ThreadId } from "@prismux/core-contracts";
import { threadErrorSummary } from "@prismux/core-shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreSetupError } from "../../ProjectionStoreErrors.ts";
import type {
  ProjectionLimitRecoveryCandidate,
  ProjectionRecoveryKind,
  ProjectionStoreV2Shape,
} from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  booleanInt,
  decodeCheckpointPayload,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  decodeMessagePayload,
  decodeNodePayload,
  decodePlanJson,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeRuntimeRequestPayload,
  decodeSubagentPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  encodeIdList,
} from "../ProjectionSchemaCodecs.ts";

/** 构建启动恢复、限额恢复候选与不可读线程巡检查询集。 */
export function makeRecoveryQueries(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { LIVE_NODES_INDEX } = projectionQueries;

  const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
    function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
      const rows = yield* sql<{
        readonly payload_json: string;
        readonly run_id: string;
        readonly completed_at: string | null;
        readonly failure_payload_json: string;
        readonly last_error: string | null;
      }>`
        SELECT t.payload_json, r.run_id, r.completed_at,
          item.payload_json AS failure_payload_json,
          (
            SELECT json_extract(session.payload_json, '$.lastError')
            -- 保持 bindings 为外层循环，避免单个 providerInstance 扫描全部会话。
            FROM orchestration_v2_projection_provider_session_bindings binding
            CROSS JOIN orchestration_v2_projection_provider_sessions session
              ON session.provider_session_id = binding.provider_session_id
            WHERE binding.thread_id = t.thread_id
              AND session.provider_instance_id = t.provider_instance_id
            ORDER BY session.updated_at DESC, session.provider_session_id DESC
            LIMIT 1
          ) AS last_error
        FROM orchestration_v2_projection_threads t
        INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
          SELECT latest.run_id FROM orchestration_v2_projection_runs latest
          WHERE latest.thread_id = t.thread_id
            AND latest.status <> 'queued'
            AND NOT (
              latest.status = 'cancelled'
              AND json_extract(latest.payload_json, '$.startedAt') IS NULL
            )
          ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
            latest.ordinal DESC, latest.run_id DESC
          LIMIT 1
        ) AND r.status = 'failed'
        INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
          SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
          WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
            AND error.type = 'error' AND error.status = 'failed'
            AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
          ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
          LIMIT 1
        )
        WHERE t.deleted_at IS NULL
          -- 仅命中存在 usage_limit 失败项的线程，对应迁移 099 的部分索引表达式。
          AND t.thread_id IN (
            SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
            WHERE failure.type = 'error' AND failure.status = 'failed'
              AND CASE WHEN json_valid(failure.payload_json) THEN
                json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
                ELSE 0 END
          )
          AND t.archived_at IS NULL
          AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
          AND json_valid(item.payload_json)
          AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
          AND json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
          AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(COALESCE(r.completed_at, json_extract(t.payload_json, '$.updatedAt')))
          AND (
            (
              json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
              AND json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
              AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
              AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) <= julianday(${DateTime.formatIso(options.now)})
              AND (
                json_extract(t.payload_json, '$.snoozedUntil') IS NULL
                OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${DateTime.formatIso(options.now)})
              )
            )
            OR (
              (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS NOT r.run_id
                OR json_extract(t.payload_json, '$.limitRecovery.resetAt') IS NOT json_extract(item.payload_json, '$.failure.resetAt')
              )
              AND (
                ${booleanInt(options.autoResume)}
                OR (${booleanInt(options.snooze)} AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)}))
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads parent
                WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
                  AND (
                    json_extract(parent.payload_json, '$.settledOverride') = 'settled'
                    OR json_extract(parent.payload_json, '$.archivedAt') IS NOT NULL
                    OR parent.deleted_at IS NOT NULL
                  )
              )
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runtime_requests request
            WHERE request.thread_id = t.thread_id AND request.status = 'pending'
          )
        ORDER BY t.thread_id
      `;
      const candidates: Array<ProjectionLimitRecoveryCandidate> = [];
      for (const row of rows) {
        const thread = yield* decodeThreadPayload(row.payload_json);
        const item = yield* decodeTurnItemPayload(row.failure_payload_json);
        const summary = threadErrorSummary(
          item.type === "error" ? item.failure : null,
          row.last_error,
        );
        if (summary.lastErrorClass !== "usage_limit") continue;
        candidates.push({
          id: thread.id,
          status: "failed",
          lastErrorClass: summary.lastErrorClass,
          usageLimitResetAt: summary.usageLimitResetAt,
          latestRunId: RunId.make(row.run_id),
          latestRunCompletedAt:
            row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
          updatedAt: thread.updatedAt,
          archivedAt: thread.archivedAt,
          settledOverride: thread.settledOverride,
          pendingRuntimeRequest: null,
          limitRecovery: thread.limitRecovery ?? null,
          snoozedUntil: thread.snoozedUntil ?? null,
        });
      }
      return candidates;
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getLimitRecoveryWakeAt = Effect.fn("ProjectionStore.getLimitRecoveryWakeAt")(
    function* (now: DateTime.Utc) {
      const nowIso = DateTime.formatIso(now);
      const rows = yield* sql<{
        readonly reset_ms: number | null;
        readonly snooze_ms: number | null;
      }>`
        SELECT
          MIN(CASE WHEN julianday(reset_at) > julianday(${nowIso})
            THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms,
          MIN(CASE WHEN julianday(snoozed_until) > julianday(${nowIso})
            THEN (julianday(snoozed_until) - 2440587.5) * 86400000 END) AS snooze_ms
        FROM (
          SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS reset_at,
            json_extract(payload_json, '$.snoozedUntil') AS snoozed_until
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1
        )
      `;
      const wakes = [rows[0]?.reset_ms, rows[0]?.snooze_ms].filter(
        (value): value is number => value != null,
      );
      return wakes.length === 0 ? null : Math.round(Math.min(...wakes));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
    function* (
      kind: ProjectionRecoveryKind,
      projects?: {
        readonly include?: ReadonlyArray<string>;
        readonly exclude?: ReadonlyArray<string>;
      },
    ) {
      const candidates = (() => {
        switch (kind) {
          case "queued-runs":
            return sql`
              SELECT thread_id FROM orchestration_v2_projection_runs
              WHERE status = 'queued'
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS active
                  WHERE active.thread_id = orchestration_v2_projection_runs.thread_id
                    AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                )
            `;
          case "unread-steers":
            return sql`
              SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
              JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
              WHERE item.type = 'user_message' AND item.status = 'pending'
                AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                AND CASE WHEN json_valid(item.payload_json)
                  THEN json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
                  ELSE 0 END
            `;
          case "delegated-completions":
            return sql`
              SELECT thread_id FROM orchestration_v2_projection_runs
              WHERE CASE WHEN json_valid(payload_json)
                THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                ELSE 0 END
            `;
          case "subagent-results":
            return sql`
              SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
              WHERE CASE WHEN json_valid(child.payload_json) THEN
                json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                ELSE 0 END
                AND (EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS requested
                  JOIN orchestration_v2_projection_subagents AS task
                    ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
                  WHERE requested.thread_id = child.thread_id
                    AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    AND task.child_thread_id = child.thread_id
                    AND json_extract(task.payload_json, '$.origin') = 'app_owned'
                    AND json_extract(task.payload_json, '$.result') IS NULL
                ) OR (
                  (SELECT status FROM orchestration_v2_projection_runs
                   WHERE thread_id = child.thread_id
                     AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
                   ORDER BY ordinal DESC LIMIT 1
                  ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_context_transfers
                  WHERE source_thread_id = child.thread_id
                    AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                    AND type = 'subagent_result'
                )))
            `;
          case "restart-continuations":
            return sql`
              SELECT thread_id FROM (
                SELECT bindings.thread_id
                FROM orchestration_v2_projection_provider_sessions AS sessions
                JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                  ON bindings.provider_session_id = sessions.provider_session_id
                WHERE sessions.status NOT IN ('stopped', 'error')
                UNION
                SELECT thread_id FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
              )
              WHERE thread_id IN (
                SELECT thread_id FROM orchestration_v2_projection_provider_threads
                WHERE status = 'active'
                  OR CASE WHEN json_valid(payload_json)
                    THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                UNION
                SELECT thread_id FROM orchestration_v2_projection_turn_items
                WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
              )
              UNION
              SELECT thread_id FROM orchestration_v2_projection_runs
              WHERE status = 'starting'
                AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                  ELSE 0 END
            `;
          case "runtime":
            return sql`
              WITH pending_provider_threads AS MATERIALIZED (
                SELECT provider_thread_id, thread_id, owner_node_id
                FROM orchestration_v2_projection_provider_threads
                WHERE status = 'active'
                  OR CASE WHEN json_valid(payload_json)
                    THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
              )
              SELECT thread_id FROM orchestration_v2_projection_runs
              WHERE status IN ('preparing', 'starting', 'running', 'waiting')
              UNION
              SELECT thread_id FROM orchestration_v2_projection_runs
              WHERE status = 'queued'
                AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                  ELSE 1 END
              UNION
              SELECT thread_id FROM orchestration_v2_projection_runtime_requests
              WHERE status = 'pending'
              UNION
              SELECT (
                SELECT bindings.thread_id
                FROM orchestration_v2_projection_provider_session_bindings AS bindings
                JOIN orchestration_v2_projection_threads AS threads
                  ON threads.thread_id = bindings.thread_id
                WHERE bindings.provider_session_id = sessions.provider_session_id
                  AND threads.deleted_at IS NULL
                ORDER BY bindings.thread_id LIMIT 1
              )
              FROM orchestration_v2_projection_provider_sessions AS sessions
              WHERE sessions.status NOT IN ('stopped', 'error')
                OR (sessions.status = 'error' AND CASE WHEN json_valid(sessions.payload_json)
                  THEN json_array_length(sessions.payload_json, '$.extensionStatuses') > 0
                    OR json_extract(sessions.payload_json, '$.lastError') LIKE 'The provider event stream closed unexpectedly%'
                  ELSE 0 END)
              UNION
              SELECT sessions.thread_id
              FROM orchestration_v2_projection_provider_sessions AS sessions
              WHERE sessions.status NOT IN ('stopped', 'error')
                AND sessions.thread_id IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                  WHERE bindings.provider_session_id = sessions.provider_session_id
                )
              UNION
              SELECT thread_id FROM pending_provider_threads
              UNION
              SELECT nodes.thread_id FROM pending_provider_threads
              CROSS JOIN orchestration_v2_projection_nodes AS nodes
                ON nodes.node_id = pending_provider_threads.owner_node_id
              UNION
              SELECT subagents.thread_id FROM pending_provider_threads
              CROSS JOIN orchestration_v2_projection_subagents AS subagents
                ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
              WHERE subagents.origin = 'provider_native'
              UNION
              SELECT subagents.child_thread_id FROM orchestration_v2_projection_subagents AS subagents
              WHERE subagents.child_thread_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes AS node
                    ${LIVE_NODES_INDEX}
                  WHERE node.thread_id = subagents.child_thread_id
                    AND node.status IN ('pending', 'starting', 'running', 'waiting')
                    AND node.run_id IS NULL
                    AND node.kind = 'root_turn'
                )
              UNION
              SELECT thread_id FROM orchestration_v2_projection_subagents
              WHERE origin = 'provider_native'
                AND status IN ('pending', 'running', 'waiting')
              UNION
              SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
              WHERE NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS run
                  WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                )
                AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                AND status IN ('pending', 'running', 'waiting')
              UNION
              SELECT thread_id FROM orchestration_v2_effect_outbox
              WHERE status IN ('pending', 'running')
            `;
        }
      })();
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND thread_id IN (${candidates})
          ${projects?.include === undefined ? sql`` : sql`AND project_id IN (SELECT value FROM json_each(${encodeIdList(projects.include)}))`}
          ${projects?.exclude === undefined ? sql`` : sql`AND project_id NOT IN (SELECT value FROM json_each(${encodeIdList(projects.exclude)}))`}
          ${kind === "queued-runs" ? sql`AND archived_at IS NULL` : sql``}
        ORDER BY updated_at ASC, thread_id ASC
      `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
    function* () {
      const actualThreadIds = new Set<ThreadId>();
      const unreadable = new Set<ThreadId>();
      const forkChildren = new Map<ThreadId, Array<ThreadId>>();
      const tables: ReadonlyArray<{
        readonly name: string;
        readonly id: string;
        readonly decode: (
          payload: string,
          entityId: string,
        ) => Effect.Effect<unknown, Effect.Error<ReturnType<typeof decodeThreadPayload>>>;
      }> = [
        {
          name: "threads",
          id: "thread_id",
          decode: (payload: string, entityId: string) =>
            decodeThreadPayload(payload).pipe(
              Effect.tap((thread) =>
                Effect.sync(() => {
                  if (thread.forkedFrom?.type !== "run") return;
                  const sourceId = thread.forkedFrom.threadId;
                  const children = forkChildren.get(sourceId) ?? [];
                  children.push(ThreadId.make(entityId));
                  forkChildren.set(sourceId, children);
                }),
              ),
            ),
        },
        { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
        {
          name: "run_attempts",
          id: "attempt_id",
          decode: (payload) => decodeRunAttemptPayload(payload),
        },
        { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
        {
          name: "subagents",
          id: "subagent_id",
          decode: (payload) => decodeSubagentPayload(payload),
        },
        {
          name: "provider_sessions",
          id: "provider_session_id",
          decode: (payload) => decodeProviderSessionPayload(payload),
        },
        {
          name: "provider_threads",
          id: "provider_thread_id",
          decode: (payload) => decodeProviderThreadPayload(payload),
        },
        {
          name: "provider_turns",
          id: "provider_turn_id",
          decode: (payload) => decodeProviderTurnPayload(payload),
        },
        {
          name: "runtime_requests",
          id: "runtime_request_id",
          decode: (payload) => decodeRuntimeRequestPayload(payload),
        },
        {
          name: "messages",
          id: "message_id",
          decode: (payload) => decodeMessagePayload(payload),
        },
        { name: "plans", id: "plan_id", decode: (payload) => decodePlanJson(payload) },
        {
          name: "turn_items",
          id: "turn_item_id",
          decode: (payload) => decodeTurnItemPayload(payload),
        },
        {
          name: "checkpoint_scopes",
          id: "scope_id",
          decode: (payload) => decodeCheckpointScopePayload(payload),
        },
        {
          name: "checkpoints",
          id: "checkpoint_id",
          decode: (payload) => decodeCheckpointPayload(payload),
        },
        {
          name: "context_handoffs",
          id: "context_handoff_id",
          decode: (payload) => decodeContextHandoffPayload(payload),
        },
        {
          name: "context_transfers",
          id: "context_transfer_id",
          decode: (payload) => decodeContextTransferPayload(payload),
        },
      ];
      const pageSize = 500;
      for (const table of tables) {
        let afterRowId = 0;
        while (true) {
          const rows = yield* sql<{
            readonly row_id: number;
            readonly entity_id: string;
            readonly thread_id: string | null;
            readonly target_thread_id: string | null;
            readonly payload_json: string;
          }>`
            SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
              ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
              ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
              payload_json
            FROM ${sql(`orchestration_v2_projection_${table.name}`)}
            WHERE rowid > ${afterRowId}
            ORDER BY rowid ASC LIMIT ${pageSize}
          `;
          for (const row of rows) {
            if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
            const decoded = yield* Effect.exit(
              Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
            );
            if (decoded._tag === "Success") continue;
            if (table.name === "provider_sessions") {
              const bindings = yield* sql<{ readonly thread_id: string }>`
                SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                WHERE provider_session_id = ${row.entity_id}
              `;
              for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
            } else {
              if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
              if (row.target_thread_id !== null)
                unreadable.add(ThreadId.make(row.target_thread_id));
            }
            if (table.name === "provider_threads") {
              const owners = yield* sql<{ readonly thread_id: string }>`
                SELECT thread_id FROM orchestration_v2_projection_nodes
                WHERE node_id = (
                  SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                  WHERE provider_thread_id = ${row.entity_id}
                )
                UNION
                SELECT thread_id FROM orchestration_v2_projection_subagents
                WHERE provider_thread_id = ${row.entity_id}
              `;
              for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
            }
          }
          if (rows.length < pageSize) break;
          afterRowId = rows[rows.length - 1]!.row_id;
          yield* Effect.yieldNow;
        }
      }
      const pending = [
        ...unreadable,
        ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
      ];
      for (let index = 0; index < pending.length; index += 1) {
        for (const childId of forkChildren.get(pending[index]!) ?? []) {
          if (unreadable.has(childId)) continue;
          unreadable.add(childId);
          pending.push(childId);
        }
      }
      return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  return {
    getLimitRecoveryCandidates,
    getLimitRecoveryWakeAt,
    getRecoveryThreadIds,
    getUnreadableThreadIds,
  };
}
