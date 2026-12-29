import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@prismux/core-contracts";
import { runRanAfter } from "@prismux/core-shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  anchorsModelSwitch,
  isModelSwitchCandidate,
  isShownUserMessageItem,
} from "../../modelSwitch.ts";
import type { ProjectionRecordFilter } from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  type PayloadRow,
  decodeRows,
  decodeTurnItemPayload,
  encodeIdList,
} from "../ProjectionSchemaCodecs.ts";

/** 构建压缩后增量读取所需的运行范围与命令提示词/错误查询。 */
export function makeCompactionReadQueries(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { CONVERSATION_INDEX_EXCLUDED_TYPES } = projectionQueries;

  /** 返回新消息需读取的近期运行 ID 列表；线程未发生过压缩时返回 null。 */
  const runIdsSinceLastCompaction = Effect.fn("ProjectionStore.runIdsSinceLastCompaction")(
    function* (
      threadId: ThreadId,
      keep: NonNullable<ProjectionRecordFilter["sinceLastCompaction"]>,
    ) {
      // 挂起队列可能乱序执行，因此结束晚于压缩请求时间的运行同样视为近期运行。
      const recent = yield* sql<{ readonly run_id: RunId }>`
        WITH compaction AS (
          SELECT run.ordinal, run.requested_at
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
          INNER JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          WHERE item.thread_id = ${threadId}
            AND item.type = 'compaction' AND item.status = 'completed'
            AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
            AND run.status <> 'rolled_back'
          ORDER BY item.ordinal DESC
          LIMIT 1
        )
        SELECT run.run_id
        FROM compaction
        INNER JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ${threadId}
        WHERE run.ordinal >= compaction.ordinal
          OR run.completed_at IS NULL
          OR run.completed_at >= compaction.requested_at
          OR run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        UNION
        SELECT message.run_id
        FROM compaction
        INNER JOIN orchestration_v2_projection_messages AS message
          ON message.message_id = ${keep.keepMessageId}
        WHERE message.thread_id = ${threadId} AND message.run_id IS NOT NULL
      `;
      // 压缩所属运行本身始终在结果中，因此空结果即代表线程从未压缩。
      return recent.length === 0 ? null : [...recent.map((row) => row.run_id), ...keep.keepRunIds];
    },
  );

  /**
   * 读取已压缩线程在命令处理中所需的错误项与提示词项：包含全部运行的失败错误，
   * 以及近期运行、重开上下文运行与回溯至模型切换锚点的提示词。
   */
  const commandTurnItems = Effect.fn("ProjectionStore.commandTurnItems")(function* (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    recentRunIds: ReadonlyArray<RunId>,
  ) {
    const errors = yield* sql<PayloadRow>`
      SELECT payload_json
      FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
      WHERE thread_id = ${threadId} AND type = 'error' AND status = 'failed'
    `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
    const readPrompts = (runIds: ReadonlyArray<string>) =>
      sql<PayloadRow>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
        WHERE thread_id = ${threadId} AND type = 'user_message'
          AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
    const read = new Set<string>(recentRunIds);
    for (const run of runs) if (run.freshContext === true) read.add(run.id);
    const prompts = yield* readPrompts([...read]);
    const shownMessageIds = new Set<string>();
    const showPrompts = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
      for (const item of items) {
        if (item.type === "user_message" && isShownUserMessageItem(item)) {
          shownMessageIds.add(item.messageId);
        }
      }
    };
    showPrompts(prompts);
    const newestFirst = runs
      .filter(isModelSwitchCandidate)
      .toSorted((left, right) => (runRanAfter(left, right) ? -1 : 1));
    // 批量翻倍扩张，避免无切换锚点的线程产生过多小查询。
    for (let start = 0, size = 1; start < newestFirst.length; start += size, size *= 2) {
      const batch = newestFirst.slice(start, start + size);
      const unread = batch.filter((run) => !read.has(run.id));
      if (unread.length > 0) {
        for (const run of unread) read.add(run.id);
        const more = yield* readPrompts(unread.map((run) => run.id));
        showPrompts(more);
        prompts.push(...more);
      }
      if (batch.some((run) => anchorsModelSwitch(run, shownMessageIds))) break;
    }
    return [...errors, ...prompts].toSorted(
      (left, right) =>
        left.ordinal - right.ordinal || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  });

  return {
    runIdsSinceLastCompaction,
    commandTurnItems,
  };
}
