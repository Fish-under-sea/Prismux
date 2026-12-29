import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreReadError } from "../../ProjectionStoreErrors.ts";
import type {
  ProjectionStoreV2Shape,
  ProjectionTimelinePageOptions,
} from "../ProjectionContracts.ts";
import {
  decodeTurnItemPayload,
  encodeTimelineSources,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "../ProjectionSchemaCodecs.ts";
import type { makeLocalTimelineWindow } from "./localTimelineWindow.ts";
import type { makeTimelineIndexStore } from "./timelineIndexStore.ts";
import { localTimelineRow, type LocalTimeline } from "./timelineTypes.ts";

/** 基于位置区间的正/反向时间线分页读取器（本地窗口优先，带附件/Fork 时回退全量索引）。 */
export function makePositionTimelinePager(
  sql: SqlClient.SqlClient,
  timelineIndexStore: Pick<ReturnType<typeof makeTimelineIndexStore>, "readSnapshotTimelineIndex">,
  localTimelineWindow: Pick<ReturnType<typeof makeLocalTimelineWindow>, "openLocalTimeline">,
) {
  const { readSnapshotTimelineIndex } = timelineIndexStore;
  const { openLocalTimeline } = localTimelineWindow;

  const matchLocalTimelineRows = Effect.fn("ProjectionStore.matchLocalTimelineRows")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
    totalItems: number,
  ) {
    const threadId = local.records.thread.id;
    if (options.itemId !== undefined) {
      const found = (yield* local.read(sql`AND item.turn_item_id = ${options.itemId}`)).filter(
        local.isVisible,
      );
      const matching = yield* Effect.forEach(found, (item) =>
        local
          .visibleBefore(item.ordinal, item.id)
          .pipe(Effect.map((position) => ({ ...localTimelineRow(item), position }))),
      );
      return { matching, totalItems, hasEarlier: false };
    }
    const afterPosition = options.afterPosition ?? -1;
    const firstPosition = Math.max(afterPosition + 1, 0);
    const starts = yield* sql<{ ordinal: number }>`
      SELECT ordinal FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
      ORDER BY ordinal ASC, turn_item_id ASC LIMIT 1 OFFSET ${firstPosition}`;
    const start = starts[0]?.ordinal;
    if (start === undefined) return { matching: [], totalItems, hasEarlier: false };
    const base = yield* local.visibleBefore(start);
    const hiddenAfter = local.hidden.filter((row) => row.ordinal >= start).length;
    const messagesOnly = options.view !== "activity";
    const candidates = (yield* local.read(
      messagesOnly
        ? sql`AND item.ordinal >= ${start}
              AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')`
        : sql`AND item.ordinal >= ${start}`,
      sql`LIMIT ${firstPosition - base + Math.min(options.limit, totalItems) + 1 + hiddenAfter}`,
    )).filter(local.isVisible);
    const positions = new Map<string, number>();
    const last = candidates.at(-1);
    if (messagesOnly && last !== undefined) {
      const hiddenIds = new Set(local.hidden.map((row) => row.turn_item_id));
      const span = yield* sql<{ turn_item_id: string }>`
        SELECT turn_item_id FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND ordinal >= ${start} AND ordinal <= ${last.ordinal}
        ORDER BY ordinal ASC, turn_item_id ASC`;
      for (const row of span) {
        if (!hiddenIds.has(row.turn_item_id))
          positions.set(row.turn_item_id, base + positions.size);
      }
    }
    const rows = candidates.map((item, offset) => ({
      ...localTimelineRow(item),
      position: messagesOnly ? (positions.get(item.id) ?? -1) : base + offset,
    }));
    const matching = rows.filter((row) => row.position > afterPosition);
    const hasEarlier =
      matching.length < rows.length ||
      (base > 0 &&
        (!messagesOnly ||
          (yield* local.read(
            sql`AND item.ordinal < ${start}
                AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')`,
            sql`LIMIT ${local.hidden.length + 1}`,
          )).some(local.isVisible)));
    return { matching, totalItems, hasEarlier };
  });

  const readLocalTimelinePage = Effect.fn("ProjectionStore.readLocalTimelinePage")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
  ) {
    const totals = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${local.records.thread.id}`;
    const totalItems = (totals[0]?.count ?? 0) - local.hidden.length;
    if (options.beforePosition === undefined || options.itemId !== undefined) {
      const { matching, hasEarlier } = yield* matchLocalTimelineRows(local, options, totalItems);
      return {
        page: matching.slice(0, options.limit),
        totalItems,
        hasMore: matching.length > options.limit,
        hasEarlier,
      };
    }
    const afterPosition = options.afterPosition ?? -1;
    const end = Math.min(options.beforePosition, totalItems);
    let span = Math.max(options.limit, 1);
    while (true) {
      const from = Math.max(afterPosition, end - span - 1);
      const read = yield* matchLocalTimelineRows(
        local,
        { ...options, afterPosition: from, limit: span },
        totalItems,
      );
      const before = read.matching.filter((row) => row.position < end);
      if (before.length >= options.limit || from === afterPosition) {
        const page = before.slice(Math.max(0, before.length - options.limit));
        return {
          page,
          totalItems,
          hasMore: read.matching.length > before.length,
          hasEarlier: read.hasEarlier || before.length > page.length,
        };
      }
      span *= 2;
    }
  });

  const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const local =
            options.attachmentId === undefined &&
            Number.isSafeInteger(options.limit) &&
            options.limit >= 0 &&
            Number.isSafeInteger(options.afterPosition ?? -1) &&
            (options.beforePosition === undefined ||
              options.beforePosition === Number.POSITIVE_INFINITY ||
              Number.isSafeInteger(options.beforePosition))
              ? yield* openLocalTimeline(threadId)
              : null;
          const whole = Effect.gen(function* () {
            const index = yield* readSnapshotTimelineIndex(threadId, false);
            const attachmentOwners =
              options.attachmentId === undefined
                ? undefined
                : new Set(
                    (yield* sql<{ thread_id: string; turn_item_id: string }>`
                      SELECT item.thread_id, item.turn_item_id
                      FROM orchestration_v2_projection_turn_items AS item,
                        json_each(item.payload_json, '$.attachments') AS attachment
                      WHERE item.thread_id IN ${sql.in([...new Set(index.visible.map((row) => row.sourceThreadId))])}
                        AND item.type = 'user_message'
                        AND json_extract(attachment.value, '$.id') = ${options.attachmentId}`).map(
                      (row) => `${row.thread_id}:${row.turn_item_id}`,
                    ),
                  );
            const inView = index.visible
              .map((row, position) => ({ ...row, position }))
              .filter((row) =>
                options.itemId === undefined
                  ? options.view === "activity" ||
                    ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type)
                  : row.sourceItemId === options.itemId,
              )
              .filter(
                (row) => attachmentOwners?.has(`${row.sourceThreadId}:${row.sourceItemId}`) ?? true,
              );
            const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
            const matching =
              options.itemId === undefined
                ? inView.filter(
                    (row) => row.position > (options.afterPosition ?? -1) && row.position < before,
                  )
                : inView;
            const page =
              options.beforePosition === undefined
                ? matching.slice(0, options.limit)
                : matching.slice(Math.max(0, matching.length - options.limit));
            const pageStart = page[0]?.position ?? (options.afterPosition ?? -1) + 1;
            return {
              page,
              totalItems: index.visible.length,
              hasMore:
                options.beforePosition === undefined
                  ? matching.length > page.length
                  : (inView.at(-1)?.position ?? -1) >= before,
              hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
            };
          });
          const { page, totalItems, hasMore, hasEarlier } =
            local === null ? yield* whole : yield* readLocalTimelinePage(local, options);
          const sources = yield* encodeTimelineSources(
            page
              .filter((row) => row.synthetic === undefined)
              .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
          );
          const payloads = yield* sql<{
            thread_id: string;
            turn_item_id: string;
            payload_json: string;
          }>`
            SELECT item.thread_id, item.turn_item_id, item.payload_json
            FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
            ON item.thread_id = json_extract(wanted.value, '$.threadId')
              AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
          const byIdentity = new Map(
            payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
          );
          const items = yield* Effect.forEach(page, (row) =>
            Effect.gen(function* () {
              if (row.synthetic !== undefined)
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item: row.synthetic,
                };
              const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
              if (payload === undefined)
                return yield* new ProjectionStoreReadError({
                  threadId,
                  cause: "Timeline item disappeared during snapshot",
                });
              const item = yield* decodeTurnItemPayload(payload).pipe(
                Effect.mapError(
                  (cause) => new ProjectionStoreReadError({ threadId: row.sourceThreadId, cause }),
                ),
              );
              return {
                position: row.position,
                sourceThreadId: row.sourceThreadId,
                sourceItemId: row.sourceItemId,
                visibility: row.visibility,
                item,
              };
            }),
          );
          return { items, totalItems, hasMore, hasEarlier };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  return { getTimelinePage };
}
