import { type RunId, type ThreadId, TurnItemId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { encodeThreadHistoryCursor } from "../../threadHistoryPaging.ts";
import { ProjectionStoreThreadNotFoundError } from "../../ProjectionStoreErrors.ts";
import {
  PROMPT_NARROWING_BLOCKING_FILTERS,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  type ProjectionWindow,
} from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  type PayloadRow,
  decodeRows,
  decodeTurnItemPayload,
  encodeIdList,
  matchesNothing,
  nullableStringField,
} from "../ProjectionSchemaCodecs.ts";
import type { makeCompactionReadQueries } from "./compactionReadQueries.ts";
import type { makeWindowSelectionSql } from "./windowSelectionSql.ts";

/** 按 ID 过滤时使用 `+` 阻止 SQLite 误走线程索引全扫，优先走主键回表。 */
export const threadColumn = (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<unknown> | undefined,
  column = "thread_id",
) => sql.literal(ids === undefined ? column : `+${column}`);

/** 构建规范投影读取范围（窗口/过滤/压缩队列/最新待办清单）的辅助工厂。 */
export function makeReadScopeBuilder(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
  windowSelection: ReturnType<typeof makeWindowSelectionSql>,
  compactionQueries: ReturnType<typeof makeCompactionReadQueries>,
) {
  const { LIVE_NODES_INDEX, todoListOfSettledRun } = projectionQueries;
  const { retainedWindowRows } = windowSelection;
  const { runIdsSinceLastCompaction } = compactionQueries;

  const turnItemMatch = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) => sql`
    ${threadColumn(sql, filter?.turnItemNodeIds)} = ${threadId}
      ${filter?.turnItemRequestIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.requestId') IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRequestIds)}))`}
      ${filter?.turnItemTypes === undefined ? sql`` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
      ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
      ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
      ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
      ${filter?.turnItemRunIds === undefined ? sql`` : sql`AND (run_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRunIds.filter((id): id is RunId => id !== null))})) OR (${filter.turnItemRunIds.includes(null) ? 1 : 0} = 1 AND run_id IS NULL))`}
  `;

  const prepareReadScope = Effect.fn("ProjectionStore.prepareReadScope")(function* (
    threadId: ThreadId,
    window?: ProjectionWindow,
    fields?: ReadonlyArray<ProjectionRecordField>,
    filter?: ProjectionRecordFilter,
  ) {
    const threadRows = yield* sql<PayloadRow>`
      SELECT payload_json
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const threadRow = threadRows[0];
    if (!threadRow) {
      return yield* new ProjectionStoreThreadNotFoundError({ threadId });
    }
    const recentRuns =
      window === undefined && filter?.sinceLastCompaction !== undefined
        ? yield* runIdsSinceLastCompaction(threadId, filter.sinceLastCompaction)
        : null;
    const recentRunIds = recentRuns === null ? null : encodeIdList(recentRuns);
    const readsWholeHistory =
      (fields === undefined || fields.includes("runs")) &&
      PROMPT_NARROWING_BLOCKING_FILTERS.every((key) => filter?.[key] === undefined);
    const promptRuns = readsWholeHistory ? recentRuns : null;
    const inRecentRuns = (column: string) =>
      recentRunIds === null
        ? sql``
        : sql`AND ${sql.literal(column)} IN (SELECT value FROM json_each(${recentRunIds}))`;
    // 无索引提示时 SQLite 会扫描线程全部行来定位近期运行记录。
    const recentRunIndex = (index: string) =>
      recentRunIds === null
        ? sql``
        : sql`INDEXED BY ${sql.literal(`orchestration_v2_projection_${index}`)}`;

    type WindowPayloadRow = PayloadRow & {
      readonly work_last_id?: string | null;
      readonly work_last_ordinal?: number | null;
      readonly work_item_count?: number | null;
    };
    const boundedTurnItemRows: ReadonlyArray<WindowPayloadRow> =
      (fields !== undefined && !fields.includes("turnItems")) ||
      // 已压缩线程在加载完运行列表后再统一读取提示词与错误项。
      promptRuns !== null ||
      (window === undefined &&
        matchesNothing(
          filter?.turnItemRequestIds,
          filter?.turnItemTypes,
          filter?.turnItemStatuses,
          filter?.turnItemRunIds,
          filter?.turnItemNodeIds,
        ))
        ? []
        : window === undefined
          ? yield* sql<PayloadRow>`
              SELECT payload_json
              FROM orchestration_v2_projection_turn_items
              ${
                filter?.turnItemTypes === undefined
                  ? sql`WHERE ${turnItemMatch(threadId, filter)}`
                  : // 强制先命中类型索引再回表排序，避免按 ordinal 全扫线程历史。
                    sql`WHERE rowid IN (
                  SELECT rowid FROM orchestration_v2_projection_turn_items
                  WHERE ${turnItemMatch(threadId, filter)}
                )`
              }
              ORDER BY ordinal ASC, turn_item_id ASC
            `
          : yield* sql<PayloadRow>`
              ${yield* retainedWindowRows(threadId, window)}
              -- CROSS JOIN 保持已排序 ID 为外层循环，避免回表挂载正文后再二次排序。
              SELECT item.payload_json, tail.turn_item_id AS work_last_id,
                deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
              FROM retained
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                ON item.rowid = retained.item_rowid
              LEFT JOIN deferred_work deferred ON deferred.run_id = item.run_id
                AND deferred.first_ordinal = item.ordinal
              LEFT JOIN orchestration_v2_projection_turn_items tail
                ON tail.turn_item_id = (
                  SELECT turn_item_id FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = item.thread_id AND ordinal = deferred.last_ordinal
                  ORDER BY turn_item_id DESC LIMIT 1
                )
              ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
            `;

    // 单次解码复用给关联 ID 提取与最终投影，避免重复反序列化大体积工具输出。
    const decodedTurnItems = yield* decodeRows(
      decodeTurnItemPayload,
      threadId,
    )(boundedTurnItemRows);
    const storedTurnItems = decodedTurnItems.map((item, index) => {
      const row = boundedTurnItemRows[index]!;
      return row.work_last_id == null ||
        row.work_item_count == null ||
        row.work_last_ordinal == null
        ? item
        : {
            ...item,
            deferredWork: {
              cursor: encodeThreadHistoryCursor({
                snapshotSequence: 0,
                sourceThreadId: threadId,
                sourceItemId: TurnItemId.make(row.work_last_id),
                position: row.work_last_ordinal,
                inclusive: true,
              }),
              itemCount: row.work_item_count,
              lastOrdinal: row.work_last_ordinal,
            },
          };
    });
    const cohortJson = (field: string) =>
      JSON.stringify(
        storedTurnItems.flatMap((payload) => {
          const value = nullableStringField(payload, field);
          return value === null ? [] : [value];
        }),
      );
    const cohortRunIds = cohortJson("runId");
    const cohortNodeIds =
      window === undefined ||
      (fields !== undefined &&
        fields.every((field) => field === "runs" || field === "attempts" || field === "turnItems"))
        ? cohortJson("nodeId")
        : encodeIdList(
            (yield* sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes AS live
                ${LIVE_NODES_INDEX}
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
                AND NOT ${todoListOfSettledRun(sql`live`)}
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND (
                status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND (
                status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            SELECT retained.node_id
            FROM retained
            LEFT JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.node_id AND node.thread_id = ${threadId}
            WHERE retained.node_id IS NOT NULL
            ORDER BY COALESCE(node.started_at, ''), retained.node_id ASC
          `).map((row) => row.node_id),
          );
    const cohortProviderThreadIds = cohortJson("providerThreadId");
    const cohortProviderTurnIds = cohortJson("providerTurnId");
    const cohortMessageIds = cohortJson("messageId");
    const cohortPlanIds = cohortJson("planId");
    const cohortCheckpointIds = cohortJson("checkpointId");
    const cohortHandoffIds = cohortJson("contextHandoffId");

    // 保留最新的有效或当轮过期待办清单，并避免把旧轮次的过期清单带入新运行窗口。
    const [latestTodoList] =
      window === undefined ||
      (fields !== undefined &&
        !fields.some(
          (field) => field === "plans" || field === "runs" || field === "providerThreads",
        ))
        ? []
        : yield* sql<{
            readonly plan_id: string;
            readonly run_id: string;
            readonly provider_thread_id: string | null;
            readonly last_plan_id: string;
          }>`
            WITH latest_owner AS MATERIALIZED (
              SELECT plan.plan_id, owner.run_id, owner.ordinal, owner.provider_thread_id
              FROM orchestration_v2_projection_plans AS plan
              INNER JOIN orchestration_v2_projection_runs AS owner
                ON owner.thread_id = plan.thread_id AND owner.run_id = plan.run_id
              WHERE plan.thread_id = ${threadId}
                AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
              ORDER BY owner.ordinal DESC, plan.plan_id DESC
              LIMIT 1
            ),
            selected AS (
              SELECT COALESCE(CASE WHEN EXISTS (
                SELECT 1 FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} AND run_id = owner.run_id
                  AND kind = 'todo_list' AND status <> 'superseded'
                  AND plan_id <> owner.plan_id
              ) THEN (
                -- 同一运行内的替换清单不能靠 UUID 排序，须按对应时间线条目 ordinal 取最新。
                SELECT plan.plan_id
                FROM orchestration_v2_projection_turn_items AS item
                CROSS JOIN orchestration_v2_projection_plans AS plan
                  ON plan.plan_id = json_extract(item.payload_json, '$.planId')
                WHERE item.run_id = owner.run_id AND item.thread_id = ${threadId}
                  AND item.type = 'todo_list'
                  AND plan.run_id = owner.run_id AND plan.thread_id = ${threadId}
                  AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                ORDER BY item.ordinal DESC
                LIMIT 1
              ) END, owner.plan_id) AS plan_id,
              owner.run_id,
              owner.ordinal AS run_ordinal,
              owner.provider_thread_id,
              (
                SELECT MAX(plan_id) FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} AND run_id = owner.run_id
              ) AS last_plan_id
              FROM latest_owner AS owner
            )
            SELECT
              selected.plan_id,
              selected.run_id,
              selected.provider_thread_id,
              selected.last_plan_id
            FROM selected
            INNER JOIN orchestration_v2_projection_plans AS selected_plan
              ON selected_plan.thread_id = ${threadId}
                AND selected_plan.plan_id = selected.plan_id
            WHERE NOT (
              selected_plan.status = 'stale'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs AS newer
                WHERE newer.thread_id = ${threadId}
                  AND newer.ordinal > selected.run_ordinal
                  AND NOT (
                    newer.status = 'cancelled'
                    AND json_extract(newer.payload_json, '$.startedAt') IS NULL
                  )
              )
            )
          `;

    return {
      threadRow,
      promptRuns,
      storedTurnItems,
      threadId,
      window,
      filter,
      fields,
      latestTodoList,
      cohortRunIds,
      inRecentRuns,
      recentRunIndex,
      cohortNodeIds,
      cohortProviderThreadIds,
      recentRunIds,
      cohortProviderTurnIds,
      cohortMessageIds,
      cohortPlanIds,
      cohortCheckpointIds,
      cohortHandoffIds,
    };
  });

  return { prepareReadScope };
}

export type ReadScope = Effect.Success<
  ReturnType<ReturnType<typeof makeReadScopeBuilder>["prepareReadScope"]>
>;
