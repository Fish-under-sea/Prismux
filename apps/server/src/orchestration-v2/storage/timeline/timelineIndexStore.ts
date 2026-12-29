import {
  MessageId,
  NodeId,
  RunId,
  TurnItemId,
  type OrchestrationV2ContextBreakdownSummary,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@prismux/core-contracts";
import { createOrchestrationV2TurnItemVisibility } from "@prismux/core-shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { EVENT_LOG_PRUNED_THROUGH } from "../../../persistence/OrchestrationEventStore.js";
import { computeThreadContextBreakdownSummarySql } from "../../contextBreakdownSummary.ts";
import {
  ProjectionStoreReadError,
  type ProjectionStoreV2Error,
} from "../../ProjectionStoreErrors.ts";
import type { makeCanonicalProjectionRepository } from "../CanonicalProjectionRepository.ts";
import type { ProjectionWindow } from "../ProjectionContracts.js";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "../ProjectionSchemaCodecs.ts";
import {
  createInheritedTurnItemVisibility,
  forkInheritedRunOrdinals,
  inheritedRunFork,
  isTurnItemAtOrBeforeRun,
  makeForkMarkerTurnItem,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
} from "../ProjectionState.ts";
import {
  TIMELINE_INDEX_CACHE_LIMIT,
  type TimelineIndex,
  type TimelineIndexItem,
  type TimelineIndexRow,
} from "./timelineTypes.ts";

/** 管理时间线全量索引缓存、上下文分布摘要缓存及失效逻辑。 */
export function makeTimelineIndexStore(
  sql: SqlClient.SqlClient,
  canonicalProjectionRepository: Pick<
    ReturnType<typeof makeCanonicalProjectionRepository>,
    "getThreadRecords"
  >,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { CONVERSATION_INDEX_EXCLUDED_TYPES } = projectionQueries;
  const { getThreadRecords } = canonicalProjectionRepository;

  const timelineIndexes = new Map<
    string,
    { readonly sequence: number; readonly index: TimelineIndex }
  >();

  // 与时间线索引共用事件序号和容量上限，只保存聚合结果，不持有消息正文和完整投影。
  const contextSummaries = new Map<
    ThreadId,
    {
      readonly sequence: number;
      readonly scope: ReadonlyArray<string | null>;
      readonly summary: OrchestrationV2ContextBreakdownSummary;
    }
  >();

  // 每次已提交投影写入都会追加线程事件，因此取涉及线程的最大事件序号即可唯一标识快照版本。
  const latestThreadEventSequence = (threadId: ThreadId, threadIds: ReadonlyArray<ThreadId>) =>
    sql<{ sequence: number }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2
      AND aggregate_kind = 'thread' AND stream_id IN ${sql.in(threadIds)}`.pipe(
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );

  const hasValidCachedTimelineIndex = Effect.fnUntraced(function* (
    threadId: ThreadId,
    includeAttempts: boolean,
  ) {
    const cached = timelineIndexes.get(`${includeAttempts ? "work" : "plain"}:${threadId}`);
    if (cached === undefined) return false;
    return (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence;
  });

  // 并发读可能在写入失效后才放回旧摘要。必须在当前快照事务里证明中间没有内容变更，
  // 且区间未被裁剪，才能跨已读回执复用。不能仅检查最新一条事件。
  const onlyVisitsSince = (threadId: ThreadId, sequence: number) =>
    sql<{ readonly unchanged: number }>`
      SELECT NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH} AND last_sequence > ${sequence}
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id = ${threadId} AND sequence > ${sequence}
          AND event_type <> 'thread.visit-recorded'
      ) AS unchanged
    `.pipe(Effect.map((rows) => rows[0]?.unchanged === 1));

  const makeSnapshot = Effect.fnUntraced(function* (
    projection: OrchestrationV2ThreadProjection,
    onContextSummaryPending?: ProjectionWindow["onContextSummaryPending"],
  ) {
    const threadId = projection.thread.id;
    const sequence = yield* latestThreadEventSequence(threadId, [threadId]);
    // 分页和完整快照的运行集合可能不同；只有回滚和重开上下文的运行影响统计边界。
    const scope: Array<string | null> = [projection.thread.activeProviderThreadId];
    for (const run of projection.runs) {
      if (run.status === "rolled_back") scope.push("rolled_back", run.id);
      else if (run.freshContext === true) scope.push("fresh", run.id);
    }
    const cached = contextSummaries.get(threadId);
    const reusable =
      cached !== undefined &&
      cached.scope.length === scope.length &&
      scope.every((value, index) => cached.scope[index] === value) &&
      (cached.sequence === sequence ||
        (cached.sequence < sequence && (yield* onlyVisitsSince(threadId, cached.sequence))));
    if (!reusable && onContextSummaryPending !== undefined) {
      yield* onContextSummaryPending({ projection, snapshotSequence: sequence });
      yield* Effect.yieldNow;
    }
    const summary = reusable
      ? cached.summary
      : yield* computeThreadContextBreakdownSummarySql(
          sql,
          projection,
          CONVERSATION_INDEX_EXCLUDED_TYPES,
        );
    if (sequence > 0) {
      contextSummaries.delete(threadId);
      contextSummaries.set(threadId, { sequence, scope, summary });
      const oldest = contextSummaries.keys().next();
      if (contextSummaries.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
        contextSummaries.delete(oldest.value);
    }
    const hasSummaryData =
      summary.categories.length > 0 ||
      summary.compactionCount > 0 ||
      summary.fullHistoryTurnCount > 0;
    return {
      schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
      snapshotSequence: sequence,
      projection: hasSummaryData ? { ...projection, contextBreakdownSummary: summary } : projection,
    } as const;
  });

  const readTimelineIndex: (
    threadId: ThreadId,
    seen: ReadonlySet<ThreadId>,
    includeAttempts?: boolean,
  ) => Effect.Effect<TimelineIndex, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readTimelineIndex",
  )(
    function* (threadId: ThreadId, seen: ReadonlySet<ThreadId>, includeAttempts = false) {
      const records = yield* getThreadRecords(threadId, ["runs", "attempts"]);
      const rows = yield* sql<{
        turn_item_id: string;
        run_id: string | null;
        node_id: string | null;
        parent_item_id: string | null;
        type: OrchestrationV2TurnItem["type"];
        input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
        created_by: "user" | "agent" | "system" | null;
        message_id: string | null;
        status: OrchestrationV2TurnItem["status"];
        ordinal: number;
        attempt_id: string | null;
        attempt_status: string | null;
      }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          ${includeAttempts ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includeAttempts ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        ${
          includeAttempts
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC`;
      const runStatuses = new Map(records.runs.map((run) => [String(run.id), run.status]));
      const items: Array<TimelineIndexItem> = rows.map((row) => ({
        id: TurnItemId.make(row.turn_item_id),
        threadId,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
        parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
        type: row.type,
        status: row.status,
        ordinal: row.ordinal,
        runStatus: row.run_id === null ? undefined : runStatuses.get(row.run_id),
        attemptId: row.attempt_id,
        attemptStatus: row.attempt_status,
        ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        ...(row.created_by === null ? {} : { createdBy: row.created_by }),
        ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
      }));
      const local: Array<TimelineIndexRow> = items.map((item) => ({
        sourceThreadId: threadId,
        sourceItemId: item.id,
        visibility: "local",
        item,
      }));
      const isVisible = createOrchestrationV2TurnItemVisibility({
        runs: records.runs,
        attempts: records.attempts,
        items,
      });
      const visible = local.filter((row) => isVisible(row.item));
      const fork = inheritedRunFork(records.thread);
      if (fork === null || seen.has(fork.threadId))
        return { records, threadIds: [threadId], local, visible };
      const source = yield* readTimelineIndex(
        fork.threadId,
        new Set([...seen, threadId]),
        includeAttempts,
      );
      const sourceRun = source.records.runs.find((run) => run.id === fork.runId);
      let inherited: Array<TimelineIndexRow> = [];
      if (sourceRun !== undefined) {
        const ordinals = forkInheritedRunOrdinals(source.records.runs, records.thread.createdAt);
        const isInheritedVisible = createInheritedTurnItemVisibility({
          runs: source.records.runs,
          attempts: source.records.attempts,
          items: source.local.map((row) => row.item),
        });
        inherited = [
          ...source.visible.filter(
            (row) => row.item.threadId !== fork.threadId || row.item.type === "fork",
          ),
          ...source.local.filter(
            (row) =>
              isInheritedVisible(row.item) &&
              isTurnItemAtOrBeforeRun({
                historyOrigin: source.records.thread.historyOrigin,
                itemRunId: row.item.runId,
                runOrdinalById: ordinals,
                sourceRunOrdinal: sourceRun.ordinal,
              }),
          ),
        ].map((row) => ({ ...row, visibility: "inherited" }));
      }
      const marker = makeForkMarkerTurnItem({
        targetProjection: records,
        sourceThreadId: fork.threadId,
        sourceRunId: fork.runId,
      });
      return {
        records,
        threadIds: [threadId, ...source.threadIds],
        local,
        visible: [
          ...inherited,
          {
            sourceThreadId: fork.threadId,
            sourceItemId: marker.id,
            visibility: "synthetic" as const,
            item: marker,
            synthetic: marker,
          },
          ...visible,
        ],
      };
    },
    (effect, threadId, _seen) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  const readSnapshotTimelineIndex = Effect.fn("ProjectionStore.readSnapshotTimelineIndex")(
    function* (threadId: ThreadId, includeAttempts: boolean) {
      const key = `${includeAttempts ? "work" : "plain"}:${threadId}`;
      const cached = timelineIndexes.get(key);
      const index =
        cached !== undefined &&
        (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
          ? cached.index
          : yield* readTimelineIndex(threadId, new Set(), includeAttempts);
      const sequence =
        index === cached?.index
          ? cached.sequence
          : yield* latestThreadEventSequence(threadId, index.threadIds);
      timelineIndexes.delete(key);
      timelineIndexes.set(key, { sequence, index });
      const oldest = timelineIndexes.keys().next();
      if (timelineIndexes.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
        timelineIndexes.delete(oldest.value);
      return index;
    },
  );

  const invalidate = (threadId: ThreadId) => {
    contextSummaries.delete(threadId);
    for (const [key, cached] of timelineIndexes) {
      if (cached.index.threadIds.includes(threadId)) timelineIndexes.delete(key);
    }
  };

  return {
    latestThreadEventSequence,
    hasValidCachedTimelineIndex,
    readTimelineIndex,
    readSnapshotTimelineIndex,
    makeSnapshot,
    invalidate,
  };
}
