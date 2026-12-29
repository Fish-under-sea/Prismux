import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import { type ThreadId, TurnItemId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { isThreadHistoryUserTurn, THREAD_HISTORY_PAGE_POLICY } from "../../threadHistoryPaging.ts";
import {
  ProjectionStoreReadError,
  type ProjectionStoreV2Error,
} from "../../ProjectionStoreErrors.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionWindow,
} from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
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
  decodeRows,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeRuntimeRequestPayload,
  decodeSubagentPayload,
  decodeThreadPayload,
  encodeIdList,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "../ProjectionSchemaCodecs.ts";
import {
  activeLocalTurnItems,
  buildVisibleTurnItems,
  inheritedRunFork,
  sortMessagesByTurnItemOrder,
  withLocalVisibleTurnItems,
} from "../ProjectionState.ts";
import { makeCompactionReadQueries } from "./compactionReadQueries.ts";
import { makeEntityRowLoaders } from "./entityRowLoaders.ts";
import { makeReadScopeBuilder } from "./readScopeBuilder.ts";
import { makeWindowSelectionSql } from "./windowSelectionSql.ts";

export function makeForkProjectionReader(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const windowSelection = makeWindowSelectionSql(sql, projectionQueries);
  const compactionQueries = makeCompactionReadQueries(sql, projectionQueries);
  const { prepareReadScope } = makeReadScopeBuilder(
    sql,
    projectionQueries,
    windowSelection,
    compactionQueries,
  );
  const loaders = makeEntityRowLoaders(sql, projectionQueries);
  const { retainedWindowRows } = windowSelection;
  const { commandTurnItems } = compactionQueries;

  const readCanonicalProjection = Effect.fn("ProjectionStore.readCanonicalProjection")(
    function* (
      threadId: ThreadId,
      window?: ProjectionWindow,
      fields?: ReadonlyArray<ProjectionRecordField>,
      filter?: ProjectionRecordFilter,
    ) {
      const scope = yield* prepareReadScope(threadId, window, fields, filter);
      const { threadRow, promptRuns, storedTurnItems } = scope;
      const [
        thread,
        runRows,
        attemptRows,
        nodeRows,
        subagentRows,
        providerSessionRows,
        providerThreadRows,
        providerTurnRows,
        runtimeRequestRows,
        messageRows,
        planRows,
        checkpointScopeRows,
        checkpointRows,
        contextHandoffRows,
        contextTransferRows,
      ] = yield* Effect.all([
        decodeThreadPayload(threadRow.payload_json),
        loaders.loadRunRows(scope),
        loaders.loadAttemptRows(scope),
        loaders.loadNodeRows(scope),
        loaders.loadSubagentRows(scope),
        loaders.loadProviderSessionRows(scope),
        loaders.loadProviderThreadRows(scope),
        loaders.loadProviderTurnRows(scope),
        loaders.loadRuntimeRequestRows(scope),
        loaders.loadMessageRows(scope),
        loaders.loadPlanRows(scope),
        loaders.loadCheckpointScopeRows(scope),
        loaders.loadCheckpointRows(scope),
        loaders.loadContextHandoffRows(scope),
        loaders.loadContextTransferRows(scope),
      ]);

      const [
        runs,
        attempts,
        nodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        messages,
        plans,
        checkpointScopes,
        checkpoints,
        contextHandoffs,
        contextTransfers,
      ] = yield* Effect.all([
        decodeRows(decodeRunPayload, threadId)(runRows),
        decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
        decodeRows(decodeNodePayload, threadId)(nodeRows),
        decodeRows(decodeSubagentPayload, threadId)(subagentRows),
        decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
        decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
        decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
        decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
        decodeRows(decodeMessagePayload, threadId)(messageRows),
        decodeRows(decodePlanJson, threadId)(planRows),
        decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
        decodeRows(decodeCheckpointPayload, threadId)(checkpointRows),
        decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
        decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
      ]);
      const turnItems =
        promptRuns === null || (fields !== undefined && !fields.includes("turnItems"))
          ? storedTurnItems
          : yield* commandTurnItems(threadId, runs, promptRuns);
      const messageOrdinals = new Map<string, number>();
      const userOnly = messages.every((message) => message.role === "user");
      const loadsEveryItemOf = (type: OrchestrationV2TurnItem["type"]) =>
        window === undefined &&
        promptRuns === null &&
        (fields === undefined || fields.includes("turnItems")) &&
        filter?.turnItemRequestIds === undefined &&
        filter?.turnItemStatuses === undefined &&
        filter?.turnItemRunId === undefined &&
        filter?.turnItemRunIds === undefined &&
        filter?.turnItemNodeIds === undefined &&
        (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(type));
      if (
        fields !== undefined &&
        fields.includes("messages") &&
        messages.length > 1 &&
        !(loadsEveryItemOf("user_message") && (userOnly || loadsEveryItemOf("assistant_message")))
      ) {
        const loadedMessageIds =
          filter?.messageIds === undefined &&
          filter?.messageRunIds === undefined &&
          (filter?.messageRoles === undefined ||
            (filter.messageRoles.includes("user") && filter.messageRoles.includes("assistant")))
            ? undefined
            : messages.map((message) => message.id);
        // 迁移 094 精确索引了该表达式、类型列表与 json_valid 谓词，变动任一项都会丢失索引。
        const rows = yield* sql<{ message_id: string; ordinal: number }>`
          SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
            AND json_valid(payload_json)
            ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
          GROUP BY json_extract(payload_json, '$.messageId')
        `;
        for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
      }
      const orderedMessages = sortMessagesByTurnItemOrder(messages, turnItems, messageOrdinals);
      const projection = {
        thread,
        runs,
        attempts,
        nodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        messages: orderedMessages,
        plans,
        turnItems,
        checkpointScopes,
        checkpoints,
        contextHandoffs,
        contextTransfers,
        visibleTurnItems: [],
        updatedAt: thread.updatedAt,
      } satisfies OrchestrationV2ThreadProjection;
      return projection;
    },
    (effect, threadId, _window?, _fields?, _filter?) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({
                threadId,
                cause,
              }),
        ),
      ),
  );

  const readProjection: (
    threadId: ThreadId,
    seenThreadIds: ReadonlySet<ThreadId>,
    window?: ProjectionWindow,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readProjection",
  )(
    function* (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: ProjectionWindow,
    ) {
      const localWindow =
        window?.suppressLocal === true ||
        (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
          ? { ...window, rowLimit: 0, anchorItemId: undefined }
          : window;
      const projection = yield* readCanonicalProjection(
        threadId,
        localWindow,
        window !== undefined && seenThreadIds.size > 0
          ? ["runs", "attempts", "turnItems"]
          : undefined,
      );
      const forkedFrom = inheritedRunFork(projection.thread);
      if (forkedFrom === null || seenThreadIds.has(forkedFrom.threadId)) {
        return withLocalVisibleTurnItems(projection);
      }

      // 未锚定的本地分页须先展示完本线程分段，再让继承历史影响分页边界。
      if (
        window?.userTurnLimit !== undefined &&
        localWindow !== undefined &&
        localWindow.rowLimit > 0 &&
        projection.turnItems.length >= localWindow.rowLimit &&
        !projection.turnItems.some(isThreadHistoryUserTurn)
      ) {
        return withLocalVisibleTurnItems(projection);
      }

      const sourceWindow =
        window === undefined
          ? undefined
          : yield* Effect.gen(function* () {
              const historyAnchor = window.historyAnchor;
              const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
              const rows = yield* sql<{ readonly turn_item_id: string }>`
                WITH fork_run AS (
                  SELECT ordinal
                  FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${forkedFrom.threadId}
                    AND run_id = ${forkedFrom.runId}
                  LIMIT 1
                ), fork_boundary AS (
                  SELECT (
                    SELECT item.ordinal
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.run_id = run.run_id
                    ORDER BY item.ordinal DESC
                    LIMIT 1
                  ) AS ordinal
                  FROM orchestration_v2_projection_runs AS run
                  WHERE run.thread_id = ${forkedFrom.threadId}
                    AND run.ordinal <= (SELECT ordinal FROM fork_run)
                    AND EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_turn_items AS item
                      WHERE item.run_id = run.run_id
                      LIMIT 1
                    )
                  ORDER BY run.ordinal DESC
                  LIMIT 1
                ), effective_boundary AS (
                  SELECT COALESCE(
                    (SELECT ordinal FROM fork_boundary),
                    (
                      SELECT ordinal
                      FROM orchestration_v2_projection_turn_items
                      WHERE thread_id = ${forkedFrom.threadId}
                        AND run_id IS NULL
                        -- historyOrigin 存放在源线程表而非时间线条目表，对齐 eligibleRows 口径。
                        AND EXISTS (
                          SELECT 1
                          FROM orchestration_v2_projection_threads AS source_thread
                          WHERE source_thread.thread_id = orchestration_v2_projection_turn_items.thread_id
                            AND json_extract(source_thread.payload_json, '$.historyOrigin') = 'v1_import'
                        )
                      ORDER BY ordinal DESC, turn_item_id DESC
                      LIMIT 1
                    ),
                    -1
                  ) AS ordinal
                )
                SELECT turn_item_id
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${forkedFrom.threadId}
                  AND ordinal <= COALESCE(
                    (SELECT ordinal FROM effective_boundary),
                    -1
                  )
                  AND (
                    ${anchorBelongsToSource ? 1 : 0} = 0
                    OR ordinal <= COALESCE(
                      (SELECT ordinal FROM orchestration_v2_projection_turn_items
                       WHERE thread_id = ${forkedFrom.threadId}
                         AND turn_item_id = ${historyAnchor?.itemId ?? null}
                       LIMIT 1),
                      (SELECT ordinal FROM effective_boundary),
                      -1
                    )
                  )
                ORDER BY ordinal DESC, turn_item_id DESC
                LIMIT 1
              `;
              const anchor = rows[0]?.turn_item_id;
              const anchorIsInDescendant =
                historyAnchor !== undefined &&
                historyAnchor.threadId !== threadId &&
                historyAnchor.threadId !== forkedFrom.threadId;
              return {
                rowLimit: window.rowLimit,
                userTurnLimit: window.userTurnLimit,
                deferWork: window.deferWork,
                requiredRunId: forkedFrom.runId,
                forkCreatedAt: projection.thread.createdAt,
                suppressLocal: anchor === undefined || anchorIsInDescendant,
                ...(anchor === undefined || anchorIsInDescendant
                  ? {}
                  : { anchorItemId: TurnItemId.make(anchor) }),
                ...(historyAnchor === undefined || historyAnchor.threadId === threadId
                  ? {}
                  : { historyAnchor }),
              };
            });

      // 本地轮次已填满窗口时只需统计继承条数用于游标位置；若父线程本身也是运行 Fork，则继续递归。
      if (
        window?.userTurnLimit !== undefined &&
        window.historyAnchor === undefined &&
        seenThreadIds.size === 0 &&
        sourceWindow !== undefined &&
        activeLocalTurnItems(projection).filter((row) => isThreadHistoryUserTurn(row.item))
          .length >= Math.max(window.userTurnLimit, THREAD_HISTORY_PAGE_POLICY.maxUserTurns)
      ) {
        const counted = yield* sql<{ readonly inherited_rows: number | null }>`
          ${yield* retainedWindowRows(forkedFrom.threadId, {
            ...sourceWindow,
            rowLimit: sourceWindow.suppressLocal ? 0 : sourceWindow.rowLimit,
          })}
          SELECT CASE
            WHEN json_extract(source.payload_json, '$.forkedFrom.type') = 'run' THEN NULL
            WHEN NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = source.thread_id AND run_id = ${forkedFrom.runId}
            ) THEN 0
            ELSE (SELECT COUNT(*) FROM retained)
          END AS inherited_rows
          FROM orchestration_v2_projection_threads AS source
          WHERE source.thread_id = ${forkedFrom.threadId}
        `;
        const inheritedRowCount = counted[0]?.inherited_rows ?? null;
        if (inheritedRowCount !== null) {
          return {
            ...projection,
            visibleTurnItems: buildVisibleTurnItems({
              projection,
              sourceProjection: null,
              inheritedRowCount,
            }),
          };
        }
      }

      const sourceProjection = yield* readProjection(
        forkedFrom.threadId,
        new Set([...seenThreadIds, threadId]),
        sourceWindow,
      );
      return {
        ...projection,
        visibleTurnItems: buildVisibleTurnItems({
          projection,
          sourceProjection,
        }),
      };
    },
    (effect, threadId, _seenThreadIds, _window?) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  return {
    readCanonicalProjection,
    readProjection,
  };
}
