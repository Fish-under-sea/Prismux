import {
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ShellSnapshotOptions } from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  type PayloadRow,
  decodeProviderThreadPayload,
  decodeTurnItemPayload,
  encodeIdList,
} from "../ProjectionSchemaCodecs.ts";
import type {
  ShellItemCountRow,
  ShellPendingTurnItemRow,
  ShellRun,
  ShellRunItemCountRow,
  ShellRunRow,
  ShellThreadRow,
} from "./shellTypes.ts";

export function makeShellSqlQueries(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { isIdleCompactionMessage, isSilentShellRun, presentedShellRunId } = projectionQueries;

  // 与 isBackgroundWakeRunForShell 语义保持一致，兼容历史编码 background_command。
  const isBackgroundWakeShellRun = (alias: string) => {
    const run = sql.literal(alias);
    return sql`EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages wake
      WHERE wake.message_id = json_extract(${run}.payload_json, '$.userMessageId')
        AND json_extract(wake.payload_json, '$.notification.source.kind')
          IN ('background_task', 'background_command', 'command', 'monitor')
        AND json_extract(wake.payload_json, '$.notification.source.work') IS NULL
        AND json_extract(wake.payload_json, '$.notification.outcome') = 'updated'
        AND json_extract(wake.payload_json, '$.delegatedCompletion') IS NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages steer
      WHERE steer.run_id = ${run}.run_id
        AND json_extract(steer.payload_json, '$.createdBy') = 'user'
    )`;
  };

  const selectShellThreadRows = (
    threadId?: ThreadId,
    {
      location,
      projectId,
      unsettledOnly = false,
      familyOf,
      worktreePath,
      threadIds,
      listedOnly = false,
      includeDeleted = false,
    }: ShellSnapshotOptions & {
      readonly listedOnly?: boolean;
      // 已保留的 Fork 仍需展示被软删除源线程的历史。
      readonly includeDeleted?: boolean;
    } = {},
  ) =>
    sql<ShellThreadRow>`
      SELECT
        t.thread_id,
        t.payload_json,
        CASE
          WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId')
          ELSE NULL
        END AS forked_from_run_source_thread_id,
        json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
        presented.run_id AS latest_run_id,
        presented.status AS latest_run_status,
        presented.requested_at AS latest_run_requested_at,
        json_extract(presented.payload_json, '$.startedAt') AS latest_run_started_at,
        presented.completed_at AS latest_run_completed_at,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
          WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = presented.run_id
            AND stop_request.type = 'run_interrupt_request'
        ) AS latest_run_stop_requested,
        ${isBackgroundWakeShellRun("presented")} AS latest_run_background_wake,
        active.run_id AS active_run_id,
        active.status AS active_run_status,
        (
          SELECT r.status
          FROM orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('preparing', 'starting', 'running', 'waiting')
            AND NOT ${isSilentShellRun("r")}
          ORDER BY r.ordinal DESC, r.run_id DESC
          LIMIT 1
        ) AS activity_run_status,
        (
          -- 与 orchestrationV2RunWorkStartedAt 保持一致，并保持 thread_status 索引查找计划兼容既有查询计划测试。
          SELECT COALESCE(
            json_extract(r.payload_json, '$.workStartedAt'),
            json_extract(r.payload_json, '$.startedAt'),
            r.requested_at
          )
          FROM orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('preparing', 'starting', 'running', 'waiting')
            AND NOT ${isSilentShellRun("r")}
          ORDER BY r.ordinal DESC, r.run_id DESC
          LIMIT 1
        ) AS activity_run_started_at,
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
        ) AS last_error,
        (
          SELECT item.payload_json
          FROM orchestration_v2_projection_turn_items item
          WHERE presented.status = 'failed'
            AND item.thread_id = t.thread_id
            AND item.run_id = presented.run_id
            AND item.type = 'error' AND item.status = 'failed'
            AND item.node_id IS json_extract(presented.payload_json, '$.rootNodeId')
          ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
          LIMIT 1
        ) AS terminal_failure_payload_json,
        blocked.run_id AS blocking_run_id,
        blocked.requested_at AS blocking_run_requested_at,
        json_extract(blocked.payload_json, '$.startedAt') AS blocking_run_started_at,
        blocked.completed_at AS blocking_run_completed_at,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
          WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = blocked.run_id
            AND stop_request.type = 'run_interrupt_request'
        ) AS blocking_run_stop_requested,
        ${isBackgroundWakeShellRun("blocked")} AS blocking_run_background_wake,
        (
          SELECT item.payload_json
          FROM orchestration_v2_projection_turn_items item
          WHERE item.thread_id = t.thread_id
            AND item.run_id = blocked.run_id
            AND item.type = 'error' AND item.status = 'failed'
            AND item.node_id IS json_extract(blocked.payload_json, '$.rootNodeId')
          ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
          LIMIT 1
        ) AS blocking_failure_payload_json,
        (
          SELECT request.payload_json
          FROM orchestration_v2_projection_runtime_requests request
          WHERE request.thread_id = t.thread_id
            AND request.status = 'pending'
          ORDER BY (request.kind = 'user_input') ASC,
            request.created_at DESC, request.runtime_request_id DESC
          LIMIT 1
        ) AS pending_request_payload_json,
        (
          SELECT secret.payload_json
          -- 保持 runs 为外层循环，避免扫描已结束历史查找待答复密钥请求。
          FROM orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          CROSS JOIN orchestration_v2_projection_turn_items secret
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE r.thread_id = t.thread_id
            AND r.status IN ('preparing', 'starting', 'running', 'waiting')
            AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
            AND secret.type = 'secret_request' AND secret.status = 'waiting'
          ORDER BY secret.updated_at DESC, secret.turn_item_id DESC
          LIMIT 1
        ) AS pending_secret_request_payload_json,
        (
          SELECT link.payload_json
          FROM orchestration_v2_projection_turn_items link
            INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
          WHERE link.thread_id = t.thread_id
            AND link.type = 'link_request' AND link.status = 'waiting'
          ORDER BY link.updated_at DESC, link.turn_item_id DESC
          LIMIT 1
        ) AS pending_link_request_payload_json,
        (
          SELECT message.updated_at
          FROM orchestration_v2_projection_messages message
          WHERE message.thread_id = t.thread_id
            AND message.role = 'user'
            AND NOT ${isIdleCompactionMessage("message")}
          ORDER BY message.updated_at DESC, message.message_id DESC
          LIMIT 1
        ) AS latest_user_message_at,
        (
          SELECT message.updated_at
          FROM orchestration_v2_projection_messages message
          WHERE message.thread_id = t.thread_id
            AND message.role = 'user'
            AND json_extract(message.payload_json, '$.createdBy') = 'user'
            AND NOT ${isIdleCompactionMessage("message")}
          ORDER BY message.updated_at DESC, message.message_id DESC
          LIMIT 1
        ) AS latest_user_authored_message_at,
        EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_plans plan
          WHERE plan.thread_id = t.thread_id
            AND plan.kind = 'proposed_plan'
            AND plan.status = 'active'
        ) AS has_actionable_proposed_plan,
        EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_messages scheduled_msg
          WHERE scheduled_msg.thread_id = t.thread_id
            AND json_extract(scheduled_msg.payload_json, '$.scheduledTaskId') IS NOT NULL
        ) AS has_scheduled_task
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_runs active ON active.run_id = (
        SELECT r.run_id
        FROM orchestration_v2_projection_runs r
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
        WHERE r.thread_id = t.thread_id
          AND r.status IN ('preparing', 'starting', 'running')
          AND NOT ${isSilentShellRun("r")}
        ORDER BY r.ordinal DESC, r.run_id DESC
        LIMIT 1
      )
      LEFT JOIN orchestration_v2_projection_runs presented
        ON presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
      LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = (
        SELECT candidate.run_id
        FROM orchestration_v2_projection_runs candidate
        WHERE candidate.thread_id = t.thread_id
          AND candidate.status <> 'queued'
          AND NOT (
            candidate.status = 'cancelled'
            AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
          )
        ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
          candidate.ordinal DESC, candidate.run_id DESC
        LIMIT 1
      ) AND blocked.status = 'failed'
      WHERE ${includeDeleted ? sql`1 = 1` : sql`t.deleted_at IS NULL`}${
        listedOnly
          ? sql` AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
              AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1`
          : sql``
      }${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
        projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`
      }${
        location === "active"
          ? sql` AND t.archived_at IS NULL`
          : location === "archive"
            ? sql` AND t.archived_at IS NOT NULL`
            : sql``
      }${
        unsettledOnly
          ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
          : sql``
      }${
        familyOf === undefined
          ? sql``
          : sql` AND CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = (
              SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
              FROM orchestration_v2_projection_threads member
              WHERE member.thread_id = ${familyOf}
            )`
      }${
        worktreePath === undefined
          ? sql``
          : sql` AND CASE WHEN json_valid(t.payload_json)
              THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
            END = lower(rtrim(replace(trim(${worktreePath}), '\\', '/'), '/'))`
      }${threadIds === undefined ? sql`` : sql` AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
      ORDER BY t.updated_at ASC, t.thread_id ASC
    `;

  /** 按 BFS 层级批量拉取缺失的 Fork 祖先线程行（含已软删除源线程），消除逐条查询造成的 N+1 往返。 */
  const loadMissingForkAncestorRows = Effect.fnUntraced(function* (
    rowsByThreadId: Map<ThreadId, ShellThreadRow>,
  ) {
    const attempted = new Set<ThreadId>(rowsByThreadId.keys());
    let frontier = [
      ...new Set(
        [...rowsByThreadId.values()].flatMap((row) => {
          if (row.forked_from_run_source_thread_id === null) return [];
          const sourceId = ThreadId.make(row.forked_from_run_source_thread_id);
          return attempted.has(sourceId) ? [] : [sourceId];
        }),
      ),
    ];
    while (frontier.length > 0) {
      for (const id of frontier) attempted.add(id);
      const batchRows = yield* selectShellThreadRows(undefined, {
        threadIds: frontier,
        includeDeleted: true,
      });
      const nextFrontier: Array<ThreadId> = [];
      const seenNext = new Set<ThreadId>();
      for (const row of batchRows) {
        const rowId = ThreadId.make(row.thread_id);
        rowsByThreadId.set(rowId, row);
        if (row.forked_from_run_source_thread_id !== null) {
          const parentId = ThreadId.make(row.forked_from_run_source_thread_id);
          if (!attempted.has(parentId) && !seenNext.has(parentId)) {
            seenNext.add(parentId);
            nextFrontier.push(parentId);
          }
        }
      }
      frontier = nextFrontier;
    }
  });

  const selectShellRunRows = (threadIds?: ReadonlyArray<ThreadId>) =>
    threadIds === undefined
      ? sql<ShellRunRow>`
          SELECT thread_id, run_id, ordinal,
            CASE WHEN status = 'rolled_back' THEN completed_at END AS rolled_back_at
          FROM orchestration_v2_projection_runs
        `
      : sql<ShellRunRow>`
          SELECT thread_id, run_id, ordinal,
            CASE WHEN status = 'rolled_back' THEN completed_at END AS rolled_back_at
          FROM orchestration_v2_projection_runs
          WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
        `;

  const selectShellRunItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellRunItemCountRow>`
      SELECT per_run.thread_id, per_run.run_key AS run_id,
        per_run.item_count - CASE
          WHEN EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_runs AS run
              INDEXED BY orchestration_v2_projection_runs_run_status_idx
            WHERE run.run_id = per_run.run_key
              AND (
                run.status IN ('queued', 'cancelled')
                OR (
                  run.status = 'rolled_back'
                  AND EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_run_attempts AS attempt
                    WHERE attempt.run_id = run.run_id
                      AND attempt.status = 'cancelled'
                  )
                )
              )
          ) THEN (
            SELECT COUNT(*)
            FROM orchestration_v2_projection_turn_items AS held
              INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
            WHERE held.run_id = per_run.run_key
              AND held.type = 'user_message'
              AND json_valid(held.payload_json)
              AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
          )
          ELSE 0
        END AS item_count
      FROM orchestration_v2_projection_turn_item_counts AS per_run
      WHERE per_run.run_key <> '' AND per_run.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
    `;

  const selectShellItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellItemCountRow>`
      SELECT totals.thread_id,
        totals.item_count - COALESCE((
          SELECT SUM(CASE WHEN r.status = 'rolled_back' THEN counts.item_count ELSE (
            SELECT COUNT(*)
            FROM orchestration_v2_projection_turn_items held
            INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
            WHERE held.run_id = counts.run_key
              AND held.type = 'user_message'
              AND json_valid(held.payload_json)
              AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
          ) END)
          FROM orchestration_v2_projection_runs r
            INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
          JOIN orchestration_v2_projection_turn_item_counts counts
            ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id
          WHERE r.thread_id = totals.thread_id
            AND r.status IN ('rolled_back', 'queued', 'cancelled')
        ), 0) AS item_count,
        COALESCE((
          SELECT runless.item_count
          FROM orchestration_v2_projection_turn_item_counts runless
          WHERE runless.thread_id = totals.thread_id AND runless.run_key = ''
        ), 0) AS runless_item_count
      FROM orchestration_v2_projection_thread_item_counts totals
      WHERE totals.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
    `;

  const selectShellProviderThreadRows = (threadIds?: ReadonlyArray<ThreadId>) =>
    threadIds === undefined
      ? sql<PayloadRow & { readonly thread_id: string }>`
          SELECT thread_id, payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE thread_id IS NOT NULL
        `
      : sql<PayloadRow & { readonly thread_id: string }>`
          SELECT thread_id, payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
        `;

  const selectShellPendingTurnItemRows = (
    threadIds?: ReadonlyArray<ThreadId>,
    activeRunIds: ReadonlyArray<string> = [],
  ) => sql<ShellPendingTurnItemRow>`
    SELECT i.thread_id, i.payload_json, p.provider_instance_id AS owning_provider_instance_id
    FROM orchestration_v2_projection_turn_items i
      INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
    LEFT JOIN orchestration_v2_projection_provider_threads p
      ON p.provider_thread_id = i.provider_thread_id
    LEFT JOIN orchestration_v2_projection_runs r
      ON r.run_id = i.run_id
    WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
      AND (i.run_id IS NULL OR r.status <> 'rolled_back')
      ${threadIds === undefined ? sql`` : sql`AND i.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
    ${
      activeRunIds.length === 0
        ? sql``
        : sql`
      UNION ALL
      SELECT i.thread_id, i.payload_json, NULL AS owning_provider_instance_id
      FROM orchestration_v2_projection_turn_items i
      WHERE i.run_id IN (SELECT value FROM json_each(${encodeIdList(activeRunIds)}))
        AND i.type IN ('file_change', 'file_search', 'web_search', 'compaction')
        AND i.status IN ('running', 'waiting')
    `
    }
  `;

  const runMapsByThreadId = (input: {
    readonly runRows: ReadonlyArray<ShellRunRow>;
    readonly itemCountRows: ReadonlyArray<ShellRunItemCountRow>;
  }) => {
    const runsByThreadId = new Map<ThreadId, Map<RunId, ShellRun>>();
    for (const row of input.runRows) {
      const threadId = ThreadId.make(row.thread_id);
      const runId = RunId.make(row.run_id);
      const existing = runsByThreadId.get(threadId) ?? new Map<RunId, ShellRun>();
      existing.set(runId, {
        ordinal: row.ordinal,
        rolledBackAt: row.rolled_back_at === null ? null : DateTime.makeUnsafe(row.rolled_back_at),
      });
      runsByThreadId.set(threadId, existing);
    }
    const itemCountsByThreadId = new Map<ThreadId, Map<RunId, number>>();
    for (const row of input.itemCountRows) {
      const threadId = ThreadId.make(row.thread_id);
      const runId = RunId.make(row.run_id);
      const existing = itemCountsByThreadId.get(threadId) ?? new Map<RunId, number>();
      existing.set(runId, row.item_count);
      itemCountsByThreadId.set(threadId, existing);
    }
    return { runsByThreadId, itemCountsByThreadId };
  };

  const shellItemCountMap = (rows: ReadonlyArray<ShellItemCountRow>) =>
    new Map(
      rows.map(
        (row) =>
          [
            ThreadId.make(row.thread_id),
            { itemCount: row.item_count, runlessItemCount: row.runless_item_count },
          ] as const,
      ),
    );

  const pendingBackgroundDataByThreadId = Effect.fn(
    "ProjectionStore.pendingBackgroundDataByThreadId",
  )(function* (input: {
    readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
    readonly pendingTurnItemRows: ReadonlyArray<ShellPendingTurnItemRow>;
  }) {
    const providerThreadsByThreadId = new Map<
      ThreadId,
      Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
    >();
    for (const row of input.providerThreadRows) {
      const providerThread = yield* decodeProviderThreadPayload(row.payload_json);
      const threadId =
        row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
      if (threadId === null) {
        continue;
      }
      const existing = providerThreadsByThreadId.get(threadId) ?? [];
      existing.push(providerThread);
      providerThreadsByThreadId.set(threadId, existing);
    }

    const pendingTurnItemsByThreadId = new Map<ThreadId, Array<OrchestrationV2TurnItem>>();
    for (const row of input.pendingTurnItemRows) {
      const turnItem = {
        ...(yield* decodeTurnItemPayload(row.payload_json)),
        ...(row.owning_provider_instance_id === null
          ? {}
          : {
              owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
            }),
      };
      const threadId = ThreadId.make(row.thread_id);
      const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
      existing.push(turnItem);
      pendingTurnItemsByThreadId.set(threadId, existing);
    }

    return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
  });

  return {
    selectShellThreadRows,
    loadMissingForkAncestorRows,
    selectShellRunRows,
    selectShellRunItemCounts,
    selectShellItemCounts,
    selectShellProviderThreadRows,
    selectShellPendingTurnItemRows,
    runMapsByThreadId,
    shellItemCountMap,
    pendingBackgroundDataByThreadId,
  };
}
