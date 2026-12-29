import { ThreadId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreReadError } from "../ProjectionStoreErrors.ts";
import { makeThreadFind } from "../ThreadFind.ts";
import type { makeCanonicalProjectionRepository } from "./CanonicalProjectionRepository.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionContracts.ts";
import type { makeProjectionQueries } from "./ProjectionQueries.ts";
import {
  type PayloadRow,
  decodeRows,
  decodeTurnItemPayload,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./ProjectionSchemaCodecs.ts";
import { makeHistoryCursorPager } from "./timeline/historyCursorPager.ts";
import { makeLocalTimelineWindow } from "./timeline/localTimelineWindow.ts";
import { makePositionTimelinePager } from "./timeline/positionTimelinePager.ts";
import { makeTimelineIndexStore } from "./timeline/timelineIndexStore.ts";

/** 时间线分页与快照仓储薄门面：聚合索引缓存、本地窗口、游标/位置分页与搜索。 */
export const makeTimelinePagingRepository = Effect.fn("ProjectionStore.makeTimeline")(function* (
  sql: SqlClient.SqlClient,
  canonicalProjectionRepository: ReturnType<typeof makeCanonicalProjectionRepository>,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { readProjection, getThreadProjection } = canonicalProjectionRepository;
  const timelineIndexStore = makeTimelineIndexStore(
    sql,
    canonicalProjectionRepository,
    projectionQueries,
  );
  const localTimelineWindow = makeLocalTimelineWindow(
    sql,
    canonicalProjectionRepository,
    projectionQueries,
    timelineIndexStore,
  );
  const { getThreadHistoryPage } = makeHistoryCursorPager(
    sql,
    timelineIndexStore,
    localTimelineWindow,
  );
  const { getTimelinePage } = makePositionTimelinePager(
    sql,
    timelineIndexStore,
    localTimelineWindow,
  );
  const { readTimelineIndex, makeSnapshot, invalidate } = timelineIndexStore;

  const { searchThread, searchThreadStream } = yield* makeThreadFind((threadId) =>
    readTimelineIndex(threadId, new Set()).pipe(Effect.map((index) => index.visible)),
  );

  const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const projection = yield* getThreadProjection(threadId);
          return yield* makeSnapshot(projection);
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getThreadSnapshotWindow: ProjectionStoreV2Shape["getThreadSnapshotWindow"] = (
    threadId,
    options,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const historyAnchor =
            options.anchorItemId === undefined
              ? undefined
              : {
                  itemId: options.anchorItemId,
                  threadId:
                    options.anchorThreadId ??
                    (yield* sql<{ readonly thread_id: string }>`
                      SELECT thread_id
                      FROM orchestration_v2_projection_turn_items
                      WHERE turn_item_id = ${options.anchorItemId}
                      LIMIT 1
                    `).map((row) => ThreadId.make(row.thread_id))[0] ??
                    threadId,
                };
          const projection = yield* readProjection(threadId, new Set(), {
            rowLimit: options.rowLimit,
            userTurnLimit: options.userTurnLimit,
            deferWork: options.deferWork,
            ...(historyAnchor?.threadId === threadId ? { anchorItemId: historyAnchor.itemId } : {}),
            ...(historyAnchor === undefined ? {} : { historyAnchor }),
          });
          // 待处理请求卡片可能超出最近轮次窗口，单独补回以确保客户端能展示提示内容。
          const retainedIds = new Set(projection.turnItems.map((item) => item.id));
          const pendingCards = (yield* decodeRows(
            decodeTurnItemPayload,
            threadId,
          )(
            yield* sql<PayloadRow>`
              SELECT item.payload_json
              FROM orchestration_v2_projection_runtime_requests AS request
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                ON item.node_id = request.node_id
                AND item.type IN ('approval_request', 'user_input_request')
                AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
              WHERE request.thread_id = ${threadId} AND request.status = 'pending'
                AND item.thread_id = ${threadId}
            `,
          )).filter((item) => !retainedIds.has(item.id));
          const windowProjectionBase =
            pendingCards.length === 0
              ? projection
              : {
                  ...projection,
                  turnItems: [...projection.turnItems, ...pendingCards].toSorted(
                    (left, right) =>
                      left.ordinal - right.ordinal || left.id.localeCompare(right.id),
                  ),
                };
          return yield* makeSnapshot(windowProjectionBase, options.onContextSummaryPending);
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  return {
    getThreadSnapshot,
    getThreadHistoryPage,
    getTimelinePage,
    getThreadSnapshotWindow,
    searchThread,
    searchThreadStream,
    invalidate,
  };
});
