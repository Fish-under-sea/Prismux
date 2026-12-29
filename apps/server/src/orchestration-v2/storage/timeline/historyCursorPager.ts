import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as SqlClient from "effect/sql/SqlClient";
import { projectTurnItemForWire } from "../../WireProjection.ts";
import {
  decodeThreadHistoryCursor,
  deferWorkHistoryRows,
  findCursorEndIndex,
  isConversationHistoryItem,
  isFoldableWorkItem,
  isThreadHistoryUserTurn,
  missingInterruptRequests,
  olderHistoryPagePolicy,
  selectDeferredWorkPage,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  type SelectTimelinePageResult,
  type ThreadHistoryPrefix,
} from "../../threadHistoryPaging.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionStoreV2Error,
} from "../../ProjectionStoreErrors.ts";
import type { ProjectionStoreV2Shape } from "../ProjectionContracts.ts";
import {
  type PayloadRow,
  controlReadError,
  decodeRows,
  decodeSubagentPayload,
  decodeTurnItemPayload,
  encodeIdList,
  encodeTimelineSources,
} from "../ProjectionSchemaCodecs.ts";
import type { makeLocalTimelineWindow } from "./localTimelineWindow.ts";
import type { makeTimelineIndexStore } from "./timelineIndexStore.ts";
import {
  localTimelineRow,
  type IndexedTimelineRow,
  type LocalTimeline,
  type TimelineIndexItem,
  type TimelineIndexRow,
} from "./timelineTypes.ts";

/** 基于游标的历史分页读取器（支持本地窗口增量扩张与全量索引回退）。 */
export function makeHistoryCursorPager(
  sql: SqlClient.SqlClient,
  timelineIndexStore: Pick<ReturnType<typeof makeTimelineIndexStore>, "readSnapshotTimelineIndex">,
  localTimelineWindow: Pick<
    ReturnType<typeof makeLocalTimelineWindow>,
    "openLocalTimeline" | "olderUserTurn" | "runsStartedBefore"
  >,
) {
  const { readSnapshotTimelineIndex } = timelineIndexStore;
  const { openLocalTimeline, olderUserTurn, runsStartedBefore } = localTimelineWindow;

  const selectHistoryPageInWindow = Effect.fn("ProjectionStore.selectHistoryPageInWindow")(
    function* <
      Selection extends {
        readonly page: SelectTimelinePageResult<IndexedTimelineRow>;
        readonly historyItems: ReadonlyArray<IndexedTimelineRow>;
      },
    >(
      local: LocalTimeline,
      input: {
        readonly cursor: string;
        readonly throughEntryId: string | undefined;
        readonly workMode: "deferred" | "work" | undefined;
      },
      select: (
        indexed: ReadonlyArray<IndexedTimelineRow>,
        prefix?: ThreadHistoryPrefix,
      ) => Effect.Effect<Selection, ProjectionStoreV2Error>,
    ) {
      const threadId = local.records.thread.id;
      const decoded = Result.try(() => decodeThreadHistoryCursor(input.cursor));
      if (Result.isFailure(decoded) || decoded.success.st !== threadId) return null;
      const cursor = decoded.success;
      // 仅按主键定位锚点行，避免带上 thread_id 条件触发线程索引扫描。
      const ends = (yield* sql<{ turn_item_id: string; thread_id: string; ordinal: number }>`
        SELECT turn_item_id, thread_id, ordinal FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN (${cursor.si}, ${input.throughEntryId ?? cursor.si})`).filter(
        (row) => row.thread_id === threadId,
      );
      const upper = ends.find((row) => row.turn_item_id === cursor.si)?.ordinal;
      if (upper === undefined) return null;
      const indexFrom = Effect.fnUntraced(function* (
        items: ReadonlyArray<TimelineIndexItem>,
        from: number | null,
      ) {
        const base = from === null ? 0 : yield* local.visibleBefore(from);
        return items.filter(local.isVisible).map((item, offset): IndexedTimelineRow => ({
          ...localTimelineRow(item),
          position: base + offset,
          canonicalPosition: base + offset,
        }));
      });
      const isCursorRow = (row: TimelineIndexRow) => row.sourceItemId === cursor.si;
      const interruptRequests = local
        .read(
          sql`AND item.type = 'run_interrupt_request' AND item.ordinal IN (
            SELECT ordinal FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
            WHERE thread_id = ${threadId} AND type = 'run_interrupt_request')`,
        )
        .pipe(Effect.flatMap((items) => indexFrom(items, null)));

      if (input.workMode === "work") {
        const lower = ends.find((row) => row.turn_item_id === input.throughEntryId)?.ordinal;
        if (lower === undefined) return null;
        const indexed = yield* indexFrom(
          yield* local.read(sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`),
          lower,
        );
        if (!indexed.some(isCursorRow)) return null;
        if (!indexed.some((row) => row.sourceItemId === input.throughEntryId)) return null;
        return {
          indexed,
          selection: yield* select(indexed),
          olderUserTurn: olderUserTurn(local, lower),
          interruptRequests,
        };
      }

      const rowsBelow = (ordinal: number, count: number) =>
        sql<{ ordinal: number }>`
          SELECT ordinal FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND ordinal < ${ordinal}
          ORDER BY ordinal DESC LIMIT 1 OFFSET ${count - 1}`.pipe(
          Effect.map((rows) => rows[0]?.ordinal ?? null),
        );
      let step = THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT;
      let trusted = yield* rowsBelow(upper, step);
      let lower = trusted;
      let higher = upper;
      let items = yield* local.read(
        lower === null
          ? sql`AND item.ordinal <= ${upper}`
          : sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`,
      );
      const wholeRuns = new Set<string>();
      while (true) {
        if (input.workMode === "deferred") {
          const folding = new Set<string>();
          for (const item of items) {
            if (item.runId === null || wholeRuns.has(item.runId)) continue;
            if (item.ordinal > upper || (trusted !== null && item.ordinal < trusted)) continue;
            if (isFoldableWorkItem(item) && local.isVisible(item)) folding.add(item.runId);
          }
          if (folding.size > 0) {
            const runs = encodeIdList([...folding]);
            const [extent] = yield* sql<{ lower: number; higher: number }>`
              SELECT MIN(run.lower) AS lower, MAX(run.higher) AS higher FROM (
                SELECT
                  (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                    WHERE run_id = wanted.value) AS lower,
                  (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                    WHERE run_id = wanted.value) AS higher
                FROM json_each(${runs}) AS wanted
              ) AS run`;
            if (extent !== undefined && lower !== null && extent.lower < lower) {
              const below = yield* local.read(
                sql`AND item.ordinal >= ${extent.lower} AND item.ordinal < ${lower}`,
              );
              items = below.concat(items);
              lower = extent.lower;
            }
            if (extent !== undefined && extent.higher > higher) {
              const newer = yield* local.read(
                sql`AND item.ordinal > ${higher} AND item.ordinal <= ${extent.higher}`,
              );
              items = items.concat(newer);
              higher = extent.higher;
            }
            for (const runId of folding) wholeRuns.add(runId);
          }
        }
        const indexed = yield* indexFrom(items, lower);
        const end = indexed.findIndex(isCursorRow);
        if (end < 0) return null;
        const older = lower === null ? Effect.succeed(false) : olderUserTurn(local, lower);
        const prefix: ThreadHistoryPrefix | undefined =
          lower === null
            ? undefined
            : {
                hasUserTurn: indexed.slice(0, end).some((row) => isThreadHistoryUserTurn(row.item))
                  ? false
                  : yield* older,
                startedRuns: yield* runsStartedBefore(local, lower, indexed),
              };
        const selection = yield* select(indexed, prefix);
        if (!selection.historyItems.some(isCursorRow)) return null;
        const oldest = selection.page.oldestScanned;
        if (
          lower === null ||
          (trusted !== null &&
            oldest !== undefined &&
            oldest !== selection.historyItems[0] &&
            oldest.item.ordinal >= trusted)
        ) {
          return { indexed, selection, olderUserTurn: older, interruptRequests };
        }
        step *= 2;
        trusted = trusted === null ? null : yield* rowsBelow(trusted, step);
        if (trusted === null || trusted < lower) {
          const below = yield* local.read(
            trusted === null
              ? sql`AND item.ordinal < ${lower}`
              : sql`AND item.ordinal >= ${trusted} AND item.ordinal < ${lower}`,
          );
          items = below.concat(items);
          lower = trusted;
        }
      }
    },
  );

  const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
    threadId,
    cursor,
    throughEntryId,
    conversationOnly,
    workMode,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const withWork = workMode !== undefined;
          const local =
            (workMode === "work") === (throughEntryId !== undefined)
              ? yield* openLocalTimeline(threadId, withWork)
              : null;
          const full = local === null ? yield* readSnapshotTimelineIndex(threadId, withWork) : null;
          if ((local ?? full)?.records.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const revisions = yield* sql<{
            sequence: number;
          }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
            FROM orchestration_events WHERE application_event_version = 2
            AND aggregate_kind = 'thread' AND stream_id = ${threadId}`;
          const snapshotSequence = revisions[0]?.sequence ?? 0;
          const select = (
            indexed: ReadonlyArray<IndexedTimelineRow>,
            prefix?: ThreadHistoryPrefix,
          ) =>
            Effect.try({
              try: () => {
                const historyItems =
                  workMode === "deferred" ? deferWorkHistoryRows(indexed) : indexed;
                const policy = olderHistoryPagePolicy({ items: indexed, cursor, throughEntryId });
                const cursorRow =
                  indexed[findCursorEndIndex(indexed, decodeThreadHistoryCursor(cursor))];
                const end =
                  cursorRow === undefined
                    ? -1
                    : historyItems.findIndex(
                        (row) => row.canonicalPosition >= cursorRow.canonicalPosition,
                      );
                const page =
                  workMode === "work"
                    ? selectDeferredWorkPage({
                        items: indexed,
                        cursor,
                        throughEntryId,
                        snapshotSequence,
                        rowEncodedBytes: () => 0,
                      })
                    : selectHistoryPageFromCursor({
                        items: historyItems,
                        cursor,
                        exclusiveEndIndex: end === -1 ? historyItems.length : end,
                        snapshotSequence,
                        rowEncodedBytes: () => 0,
                        policy,
                        prefix,
                      });
                return { policy, page, historyItems };
              },
              catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
            });
          const window =
            local === null
              ? null
              : yield* selectHistoryPageInWindow(
                  local,
                  { cursor, throughEntryId, workMode },
                  select,
                );
          const whole = Effect.gen(function* () {
            const index = full ?? (yield* readSnapshotTimelineIndex(threadId, withWork));
            const indexed = index.visible.map((row, position): IndexedTimelineRow => ({
              ...row,
              position,
              canonicalPosition: position,
            }));
            let selection = yield* select(indexed);
            const scannedRuns = new Set<string>();
            const persistentOutputs = new Set<string>();
            const cursorPosition =
              workMode === undefined
                ? -1
                : Math.min(
                    findCursorEndIndex(indexed, decodeThreadHistoryCursor(cursor)),
                    indexed.length - 1,
                  );
            if (workMode !== undefined) {
              for (;;) {
                const { page } = selection;
                const span = [...page.items.slice(0, 1), ...page.items.slice(-1)].map(
                  (row) => row.canonicalPosition,
                );
                if (cursorPosition >= 0) span.push(cursorPosition);
                if (span.length === 0) break;
                const runs = new Map(
                  (workMode === "work"
                    ? page.items.slice(0, 1)
                    : indexed.slice(Math.min(...span), Math.max(...span) + 1)
                  ).flatMap(({ sourceThreadId, item }) =>
                    (workMode === "work" ||
                      (item.runId !== null &&
                        (item.runStatus === "completed" || item.attemptStatus === "superseded"))) &&
                    !scannedRuns.has(`${sourceThreadId}:${item.runId}`)
                      ? [
                          [
                            `${sourceThreadId}:${item.runId}`,
                            { threadId: sourceThreadId, id: item.runId },
                          ] as const,
                        ]
                      : [],
                  ),
                );
                if (runs.size === 0) break;
                for (const run of runs.keys()) scannedRuns.add(run);
                const found = yield* sql<{ thread_id: string; turn_item_id: string }>`
                  SELECT item.thread_id, item.turn_item_id
                  FROM json_each(${yield* encodeTimelineSources([...runs.values()])}) AS wanted
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.thread_id = json_extract(wanted.value, '$.threadId')
                    AND item.run_id IS json_extract(wanted.value, '$.id')
                  WHERE item.status = 'completed' AND item.inline_work_output = 1`;
                if (found.length === 0) break;
                for (const row of found)
                  persistentOutputs.add(`${row.thread_id}:${row.turn_item_id}`);
                selection = yield* select(
                  indexed.map((row) =>
                    persistentOutputs.has(`${row.sourceThreadId}:${row.sourceItemId}`)
                      ? { ...row, item: { ...row.item, persistentOutput: true } }
                      : row,
                  ),
                );
              }
            }
            return {
              indexed,
              selection,
              olderUserTurn: Effect.succeed(false),
              interruptRequests: Effect.succeed(indexed),
            };
          });
          const {
            indexed,
            selection,
            olderUserTurn: hasOlderUserTurn,
            interruptRequests,
          } = window ?? (yield* whole);
          const { page } = selection;
          const policy = workMode === "work" ? THREAD_HISTORY_PAGE_POLICY : selection.policy;
          const end = (page.items.at(-1)?.canonicalPosition ?? -1) + 1;
          const hasUserTurns =
            conversationOnly === true &&
            (indexed.some(
              (row) => row.canonicalPosition < end && isThreadHistoryUserTurn(row.item),
            ) ||
              (yield* hasOlderUserTurn));
          const materialize = Effect.fn("ProjectionStore.materializeHistoryRows")(function* (
            rows: ReadonlyArray<IndexedTimelineRow>,
          ) {
            if (rows.length === 0) return [];
            const sources = yield* encodeTimelineSources(
              rows
                .filter((row) => !row.synthetic)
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
            return yield* Effect.forEach(rows, (row) =>
              Effect.gen(function* () {
                const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                const item =
                  row.synthetic ??
                  (payload === undefined
                    ? yield* new ProjectionStoreReadError({ threadId })
                    : yield* decodeTurnItemPayload(payload));
                return {
                  position: row.canonicalPosition,
                  visibility: row.visibility,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  item: projectTurnItemForWire(
                    row.item.deferredWork === undefined
                      ? item
                      : { ...item, deferredWork: row.item.deferredWork },
                  ),
                };
              }),
            );
          });
          const items = yield* materialize(
            hasUserTurns
              ? page.items.filter((row) => isConversationHistoryItem(row.item))
              : page.items,
          );
          const bounded = selectRecentTimelineWindow({ items, snapshotSequence, policy });
          const requests =
            workMode === "work"
              ? []
              : yield* materialize(
                  missingInterruptRequests(
                    bounded.items.some((row) => row.item.type === "run_interrupt_result")
                      ? yield* interruptRequests
                      : [],
                    bounded.items,
                  ),
                );
          const pageItems = [...requests, ...bounded.items].map((row, position) => ({
            ...row,
            position,
          }));
          const rows = conversationOnly
            ? pageItems.filter((row) => isConversationHistoryItem(row.item))
            : pageItems;
          const subagentIds = rows.flatMap(({ sourceThreadId, item }) =>
            item.type === "subagent" && sourceThreadId === threadId ? [item.subagentId] : [],
          );
          const subagents =
            subagentIds.length === 0
              ? []
              : yield* sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_subagents
                WHERE thread_id = ${threadId}
                  AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(subagentIds)}))
                ORDER BY COALESCE(started_at, ''), subagent_id ASC
              `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          return {
            snapshotSequence,
            items: rows,
            nextCursor: bounded.hasMoreHistory ? bounded.nextCursor : page.nextCursor,
            hasMoreHistory: bounded.hasMoreHistory || page.hasMoreHistory,
            ...(subagents.length === 0 ? {} : { subagents }),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  return { getThreadHistoryPage };
}
