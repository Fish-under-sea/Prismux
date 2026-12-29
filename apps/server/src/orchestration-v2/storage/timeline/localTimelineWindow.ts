import {
  MessageId,
  NodeId,
  RunId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@prismux/core-contracts";
import { createOrchestrationV2TurnItemVisibility } from "@prismux/core-shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { makeCanonicalProjectionRepository } from "../CanonicalProjectionRepository.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import { encodeIdList } from "../ProjectionSchemaCodecs.ts";
import { inheritedRunFork } from "../ProjectionState.ts";
import type { makeTimelineIndexStore } from "./timelineIndexStore.ts";
import type {
  HiddenTimelineRow,
  LocalTimeline,
  TimelineIndexItem,
  TimelineIndexRow,
} from "./timelineTypes.ts";

/** 提供非 Fork 线程的本地窗口化时间线读取能力，避免为翻页扫描整条长线程。 */
export function makeLocalTimelineWindow(
  sql: SqlClient.SqlClient,
  canonicalProjectionRepository: Pick<
    ReturnType<typeof makeCanonicalProjectionRepository>,
    "getThreadRecords"
  >,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
  timelineIndexStore: Pick<
    ReturnType<typeof makeTimelineIndexStore>,
    "hasValidCachedTimelineIndex"
  >,
) {
  const { CONVERSATION_INDEX_EXCLUDED_TYPES } = projectionQueries;
  const { getThreadRecords } = canonicalProjectionRepository;
  const { hasValidCachedTimelineIndex } = timelineIndexStore;

  /** 读取本线程满足 where 条件的索引列，字段结构与 readTimelineIndex 保持一致。 */
  const readTimelineWindow = Effect.fn("ProjectionStore.readTimelineWindow")(function* (
    threadId: ThreadId,
    includePersistentOutput: boolean,
    where: Statement.Fragment,
    limit: Statement.Fragment = sql``,
  ) {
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
      persistent_output: number;
      attempt_id: string | null;
      attempt_status: string | null;
      run_status: OrchestrationV2Run["status"] | null;
    }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          run.status AS run_status,
          ${includePersistentOutput ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includePersistentOutput ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          ${includePersistentOutput ? sql`item.inline_work_output` : sql`0`} AS persistent_output,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
        ${
          includePersistentOutput
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId} ${where}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC ${limit}`;
    return rows.map((row): TimelineIndexItem => ({
      id: TurnItemId.make(row.turn_item_id),
      threadId,
      runId: row.run_id === null ? null : RunId.make(row.run_id),
      nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
      parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
      type: row.type,
      status: row.status,
      ordinal: row.ordinal,
      runStatus: row.run_status ?? undefined,
      attemptId: row.attempt_id,
      attemptStatus: row.attempt_status,
      persistentOutput: row.persistent_output === 1,
      ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
      ...(row.created_by === null ? {} : { createdBy: row.created_by }),
      ...(row.message_id === null ? {} : { messageId: MessageId.make(row.message_id) }),
    }));
  });

  /**
   * 尝试为本线程打开轻量窗口读会话；若已命中全量索引缓存或存在运行 Fork 继承历史则返回 null。
   */
  const openLocalTimeline = Effect.fn("ProjectionStore.openLocalTimeline")(function* (
    threadId: ThreadId,
    includePersistentOutput = false,
  ) {
    if (yield* hasValidCachedTimelineIndex(threadId, includePersistentOutput)) return null;
    // 在 SQL 层先排除带继承历史的 Fork，避免在回退全量索引前多查一次记录。
    const ownRowsOnly = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
        AND NOT (json_extract(payload_json, '$.forkedFrom.type') IS 'run'
          AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1)`;
    if (ownRowsOnly.length === 0) return null;
    const records = yield* getThreadRecords(threadId, []);
    if (inheritedRunFork(records.thread) !== null) return null;

    const [hidingRuns, superseded] = yield* Effect.all([
      sql<{ id: RunId; status: OrchestrationV2Run["status"] }>`
        SELECT run_id AS id, status FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status IN ('rolled_back', 'queued', 'cancelled')`,
      sql<{ runId: RunId; rootNodeId: NodeId; status: "superseded" }>`
        SELECT run_id AS runId, root_node_id AS rootNodeId, status
        FROM orchestration_v2_projection_run_attempts
        WHERE thread_id = ${threadId} AND status = 'superseded'`,
    ]);
    const stopRequests =
      superseded.length === 0
        ? []
        : yield* sql<{ run_id: string | null }>`
            SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'`;
    const isVisible = createOrchestrationV2TurnItemVisibility({
      runs: hidingRuns,
      attempts: superseded,
      items: stopRequests.map((row) => ({
        type: "run_interrupt_request" as const,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: null,
      })),
    });
    const stoppedRuns = new Set(stopRequests.map((row) => row.run_id));
    const runsWithStatus = (...statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
      hidingRuns.flatMap((run) => (statuses.includes(run.status) ? [String(run.id)] : []));
    const rolledBack = runsWithStatus("rolled_back");
    const heldInput = runsWithStatus("queued", "cancelled");
    const steered = [...new Set(superseded.map((attempt) => String(attempt.runId)))].filter(
      (runId) => !stoppedRuns.has(runId) && !rolledBack.includes(runId),
    );
    const candidateColumns = sql`item.turn_item_id, item.run_id, item.node_id, item.type,
      item.ordinal, CASE WHEN item.type = 'user_message'
        THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent`;
    const [rolledBackRows, conversationRows] = yield* Effect.all([
      rolledBack.length === 0
        ? Effect.succeed([] as ReadonlyArray<HiddenTimelineRow>)
        : sql<HiddenTimelineRow>`
            SELECT ${candidateColumns}
            FROM json_each(${encodeIdList(rolledBack)}) AS wanted
            CROSS JOIN orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
              ON item.thread_id = ${threadId} AND item.run_id = wanted.value`,
      heldInput.length + steered.length === 0
        ? Effect.succeed([] as ReadonlyArray<HiddenTimelineRow>)
        : sql<HiddenTimelineRow>`
            SELECT ${candidateColumns}
            FROM orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
            WHERE item.thread_id = ${threadId}
              AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
              AND ((item.type = 'user_message'
                  AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(heldInput)})))
                OR (item.type = 'run_interrupt_result'
                  AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(steered)}))))`,
    ]);
    const hidden = [...rolledBackRows, ...conversationRows].filter(
      (row) =>
        !isVisible({
          type: row.type,
          runId: RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        }),
    );

    const visibleBefore = Effect.fn("ProjectionStore.countVisibleTimelineRows")(function* (
      ordinal: number,
      itemId = "",
    ) {
      const rows = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND (ordinal, turn_item_id) < (${ordinal}, ${itemId})`;
      const hiddenBefore = hidden.filter(
        (row) =>
          row.ordinal < ordinal ||
          (row.ordinal === ordinal &&
            Buffer.compare(Buffer.from(row.turn_item_id), Buffer.from(itemId)) < 0),
      );
      return (rows[0]?.count ?? 0) - hiddenBefore.length;
    });

    return {
      records,
      isVisible,
      hidden,
      visibleBefore,
      read: (where: Statement.Fragment, limit?: Statement.Fragment) =>
        readTimelineWindow(threadId, includePersistentOutput, where, limit),
    };
  });

  /** 判断指定 ordinal 之前是否存在可见的用户发起轮次。 */
  const olderUserTurn = (local: LocalTimeline, ordinal: number) =>
    sql<{
      run_id: string | null;
      node_id: string | null;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]>;
    }>`
      SELECT item.run_id, item.node_id,
        json_extract(item.payload_json, '$.inputIntent') AS input_intent
      FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
      WHERE item.thread_id = ${local.records.thread.id} AND item.type = 'user_message'
        AND item.ordinal < ${ordinal}
        AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
        AND json_extract(item.payload_json, '$.createdBy') = 'user'
      ORDER BY item.ordinal DESC, item.turn_item_id DESC
      LIMIT ${local.hidden.length + 1}`.pipe(
      Effect.map((rows) =>
        rows.some((row) =>
          local.isVisible({
            type: "user_message",
            runId: row.run_id === null ? null : RunId.make(row.run_id),
            nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
            inputIntent: row.input_intent,
          }),
        ),
      ),
    );

  /** 判断窗口内首个输入为 notification 的运行是否在 ordinal 之前已有输入条目。 */
  const runsStartedBefore = Effect.fn("ProjectionStore.runsStartedBefore")(function* (
    local: LocalTimeline,
    ordinal: number,
    rows: ReadonlyArray<TimelineIndexRow>,
  ) {
    const seen = new Set<string>();
    const unknown = new Set<string>();
    for (const { item } of rows) {
      if (item.runId === null) continue;
      if (item.type !== "user_message" && item.type !== "notification") continue;
      if (item.type === "notification" && !seen.has(item.runId)) unknown.add(item.runId);
      seen.add(item.runId);
    }
    if (unknown.size === 0) return new Set<string>();
    const counts = yield* sql<{ run_id: string; inputs: number }>`
      SELECT wanted.value AS run_id, (
        SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS input
          INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
        WHERE input.thread_id = ${local.records.thread.id}
          AND input.ordinal >= (
            SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
            WHERE run_id = wanted.value
          )
          AND input.ordinal < ${ordinal}
          AND input.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
          AND input.type IN ('user_message', 'notification')
          AND input.run_id = wanted.value
      ) AS inputs
      FROM json_each(${encodeIdList([...unknown])}) AS wanted`;
    const isHiddenInput = (row: LocalTimeline["hidden"][number], runId: string) =>
      row.run_id === runId &&
      row.ordinal < ordinal &&
      (row.type === "user_message" || row.type === "notification");
    return new Set(
      counts.flatMap((row) =>
        row.inputs > local.hidden.filter((hidden) => isHiddenInput(hidden, row.run_id)).length
          ? [row.run_id]
          : [],
      ),
    );
  });

  return {
    readTimelineWindow,
    openLocalTimeline,
    olderUserTurn,
    runsStartedBefore,
  };
}
