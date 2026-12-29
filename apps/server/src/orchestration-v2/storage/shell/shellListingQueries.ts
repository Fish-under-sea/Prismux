import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type {
  ActiveShellIndexEntry,
  ActiveThreadListEntry,
  ProjectionStoreV2Shape,
} from "../ProjectionContracts.ts";
import { shellSnapshotReadError } from "../ProjectionSchemaCodecs.ts";
import { shellIndexLineage } from "./shellDerivation.ts";

export function makeShellListingQueries(sql: SqlClient.SqlClient) {
  const listActiveSubagentThreadIds = Effect.fn("ProjectionStore.listActiveSubagentThreadIds")(
    function* () {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const countThreads = Effect.fn("ProjectionStore.countThreads")(function* () {
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
    `;
    return rows[0]?.count ?? 0;
  }, Effect.mapError(shellSnapshotReadError));

  // 迁移 098 精确索引了这些表达式，确保索引覆盖读取而无需反序列化每条线程的 payload_json。
  const indexedField = (path: string, read: "json_extract" | "json_type" = "json_extract") =>
    sql.literal(`CASE WHEN json_valid(t.payload_json) THEN ${read}(t.payload_json, '${path}') END`);
  const PENDING_ITEMS_INDEX = sql.literal(
    "INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx",
  );
  const parseSubagentCreationSource = (
    value: string | null,
  ): OrchestrationV2ThreadShell["creationSource"] | null =>
    value === "web" ||
    value === "mobile" ||
    value === "mcp" ||
    value === "server" ||
    value === "provider"
      ? value
      : null;

  const listActiveShellIndex = Effect.fn("ProjectionStore.listActiveShellIndex")(function* () {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: string | null;
      readonly root_thread_id: string;
      readonly side_chat: number | null;
      readonly subagent_creation_source: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
      readonly pinned_at: string | null;
      readonly pin_order_key: string | null;
      readonly snoozed_until: string | null;
      readonly may_be_live: number;
      readonly has_remote_tasks: number;
    }>`
      SELECT
        t.thread_id,
        t.project_id,
        ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
        ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
        ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
        ${indexedField("$.lineage.sideChat")} AS side_chat,
        CASE WHEN ${indexedField("$.lineage.relationshipToParent")} = 'subagent'
          AND ${indexedField("$.lineage.sideChat")} IS NOT 1
          THEN CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.creationSource')
          END
        END AS subagent_creation_source,
        ${indexedField("$.settledOverride")} AS settled_override,
        ${indexedField("$.settledAt")} AS settled_at,
        ${indexedField("$.pinnedAt")} AS pinned_at,
        ${indexedField("$.pinOrderKey")} AS pin_order_key,
        ${indexedField("$.snoozedUntil")} AS snoozed_until,
        (
          t.thread_id IN (
            SELECT r.thread_id FROM orchestration_v2_projection_runs r
            WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          )
          OR t.thread_id IN (
            SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
            WHERE request.status = 'pending'
          )
          OR t.thread_id IN (
            SELECT item.thread_id
            FROM orchestration_v2_projection_turn_items item ${PENDING_ITEMS_INDEX}
            WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
              AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
          )
          OR t.thread_id IN (
            SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
            WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
          )
          OR t.thread_id IN (
            SELECT provider_thread.thread_id
            FROM orchestration_v2_projection_provider_threads provider_thread
            WHERE CASE WHEN json_valid(provider_thread.payload_json)
              THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
              ELSE 0 END
          )
          OR CASE WHEN ${indexedField("$.pullRequests[0]", "json_type")} IS NOT NULL
            THEN EXISTS (
              SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') link
              WHERE json_type(link.value, '$.watch') IS NOT NULL
            )
            ELSE 0 END
        ) AS may_be_live,
        t.thread_id IN (
          SELECT subagent.thread_id FROM orchestration_v2_projection_subagents subagent
          WHERE subagent.origin = 'app_owned'
            AND subagent.child_thread_id IS NULL
            AND json_type(subagent.payload_json, '$.remoteChild') = 'object'
        ) AS has_remote_tasks
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
      ORDER BY t.updated_at ASC, t.thread_id ASC
    `;
    return rows.map((row): ActiveShellIndexEntry => ({
      id: ThreadId.make(row.thread_id),
      projectId: ProjectId.make(row.project_id),
      lineage: shellIndexLineage(row),
      creationSource: parseSubagentCreationSource(row.subagent_creation_source),
      settledOverride:
        row.settled_override === "settled" || row.settled_override === "active"
          ? row.settled_override
          : null,
      settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
      pinnedAt: row.pinned_at === null ? null : DateTime.makeUnsafe(row.pinned_at),
      pinOrderKey: row.pin_order_key,
      snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
      mayBeLive: row.may_be_live === 1,
      hasRemoteTasks: row.has_remote_tasks === 1,
    }));
  }, Effect.mapError(shellSnapshotReadError));

  const listActiveThreads = Effect.fn("ProjectionStore.listActiveThreads")(function* (
    projectId?: ProjectId,
  ) {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly title: string;
      readonly updated_at: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: string | null;
      readonly root_thread_id: string;
      readonly side_chat: number | null;
      readonly delegated_from_environment_id: string | null;
      readonly delegated_from_thread_id: string | null;
      readonly delegated_from_title: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
      readonly snoozed_until: string | null;
    }>`
      SELECT
        t.thread_id,
        t.project_id,
        t.title,
        t.updated_at,
        json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
        json_extract(t.payload_json, '$.lineage.rootThreadId') AS root_thread_id,
        json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat,
        json_extract(t.payload_json, '$.delegatedFrom.environmentId') AS delegated_from_environment_id,
        json_extract(t.payload_json, '$.delegatedFrom.threadId') AS delegated_from_thread_id,
        json_extract(t.payload_json, '$.delegatedFrom.title') AS delegated_from_title,
        json_extract(t.payload_json, '$.settledOverride') AS settled_override,
        json_extract(t.payload_json, '$.settledAt') AS settled_at,
        json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL${projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`}
    `;
    return rows.map((row): ActiveThreadListEntry => ({
      id: ThreadId.make(row.thread_id),
      projectId: ProjectId.make(row.project_id),
      title: row.title,
      lineage: shellIndexLineage(row),
      ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
        ? {}
        : {
            delegatedFrom: {
              environmentId: EnvironmentId.make(row.delegated_from_environment_id),
              threadId: ThreadId.make(row.delegated_from_thread_id),
              title: row.delegated_from_title ?? "",
            },
          }),
      settledOverride:
        row.settled_override === "settled" || row.settled_override === "active"
          ? row.settled_override
          : null,
      settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
      snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
      updatedAt: DateTime.makeUnsafe(row.updated_at),
    }));
  }, Effect.mapError(shellSnapshotReadError));

  const listOlderSettledThreads: ProjectionStoreV2Shape["listOlderSettledThreads"] = Effect.fn(
    "ProjectionStore.listOlderSettledThreads",
  )(function* ({ before, projectIds, limit }) {
    // 将分页主查询与委派子线程 BFS 展开包在同一只读事务中，保证跨查询快照一致。
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const older = sql`
            SELECT t.thread_id, t.project_id,
              json_extract(t.payload_json, '$.settledAt') AS settled_at
            FROM orchestration_v2_projection_threads t
            WHERE t.deleted_at IS NULL
              AND t.archived_at IS NULL
              AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
              AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
              AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
              AND json_extract(t.payload_json, '$.settledAt') IS NOT NULL${
                projectIds === undefined ? sql`` : sql` AND t.project_id IN ${sql.in(projectIds)}`
              }
          `;
        const belowCursor =
          before.threadId === undefined
            ? sql`older.settled_at < ${before.settledAt}`
            : sql`(older.settled_at < ${before.settledAt}
                    OR (older.settled_at = ${before.settledAt} AND older.thread_id > ${before.threadId}))`;
        const pageRows =
          limit === 0
            ? []
            : yield* sql<{ readonly thread_id: string }>`
                  WITH older AS (${older})
                  SELECT older.thread_id FROM older
                  WHERE ${belowCursor}
                  ORDER BY older.settled_at DESC, older.thread_id ASC
                  LIMIT ${limit}
                `;
        const countRows =
          limit !== 0
            ? []
            : yield* sql<{ readonly project_id: string; readonly count: number }>`
                  WITH older AS (${older})
                  SELECT older.project_id, COUNT(*) AS count FROM older
                  WHERE ${belowCursor}
                  GROUP BY older.project_id
                `;
        const pageIds = pageRows.map((row) => ThreadId.make(row.thread_id));
        const delegatedChildIds: Array<ThreadId> = [];
        if (limit > 0 && pageIds.length > 0) {
          const seenIds = new Set<string>(pageIds);
          let frontierParentIds: ReadonlyArray<ThreadId> = pageIds;
          while (frontierParentIds.length > 0) {
            const childRows = yield* sql<{ readonly thread_id: string }>`
                SELECT t.thread_id
                FROM orchestration_v2_projection_threads t
                WHERE t.deleted_at IS NULL
                  AND t.archived_at IS NULL
                  AND json_valid(t.payload_json)
                  AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
                  AND json_extract(t.payload_json, '$.creationSource') IS NOT NULL
                  AND json_extract(t.payload_json, '$.creationSource') <> 'provider'
                  AND json_extract(t.payload_json, '$.lineage.parentThreadId') IN ${sql.in(frontierParentIds)}
                ORDER BY t.created_at ASC, t.thread_id ASC
              `;
            const nextFrontier: Array<ThreadId> = [];
            for (const child of childRows) {
              if (seenIds.has(child.thread_id)) continue;
              seenIds.add(child.thread_id);
              const childId = ThreadId.make(child.thread_id);
              delegatedChildIds.push(childId);
              nextFrontier.push(childId);
            }
            frontierParentIds = nextFrontier;
          }
        }
        return {
          // 将委派子线程置于顶层父线程之前，确保 threads.at(-1) 保持为最旧的顶层已结项父线程供游标翻页。
          threadIds: [...delegatedChildIds, ...pageIds],
          counts: countRows.map((row) => ({
            projectId: ProjectId.make(row.project_id),
            count: row.count,
          })),
        };
      }),
    );
  }, Effect.mapError(shellSnapshotReadError));

  return {
    listActiveSubagentThreadIds,
    countThreads,
    listActiveShellIndex,
    listActiveThreads,
    listOlderSettledThreads,
  };
}
