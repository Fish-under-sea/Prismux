import type { ThreadId } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import {
  DEFERRED_WORK_ITEM_TYPES,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_MAX_RAW_TURNS,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "../../threadHistoryPaging.ts";
import type { ProjectionWindow } from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";

/** 构建线程窗口快照筛选所需的 SQL CTE 与锚点/尾部裁剪查询。 */
export function makeWindowSelectionSql(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { CONVERSATION_INDEX_EXCLUDED_TYPES } = projectionQueries;

  const eligibleRows = (threadId: ThreadId, window: ProjectionWindow) => sql`
    WITH eligible AS NOT MATERIALIZED (
      SELECT item.rowid AS item_rowid, item.payload_json, item.ordinal, item.turn_item_id,
        item.run_id, item.node_id, item.type, item.status, item.inline_work_output,
        run.status AS run_status,
        attempt.attempt_id, attempt.status AS attempt_status
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = item.run_id
      LEFT JOIN orchestration_v2_projection_nodes AS node
        ON ${window.deferWork ? 1 : 0} = 1 AND node.node_id = item.node_id
      LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
        ON ${window.deferWork ? 1 : 0} = 1 AND attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )
      WHERE item.thread_id = ${threadId}
        AND item.ordinal <= COALESCE(
          (
            SELECT ordinal
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId}
              AND turn_item_id = ${window.anchorItemId ?? null}
            LIMIT 1
          ),
          9223372036854775807
        )
        -- Fork 边界过滤已回滚运行，同时保持未送达的排队输入不可见。
        AND (
          ${window.requiredRunId ?? null} IS NOT NULL
          OR run.status IS NULL
          OR run.status <> 'rolled_back'
        )
        AND NOT (
          item.type = 'user_message'
          AND (
            COALESCE(run.status IN ('queued', 'cancelled'), 0)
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
          -- SQLite 在 NOT 下不保证 AND 短路，须显式阻止它解析每一条工具输出。
          AND CASE WHEN item.type = 'user_message'
            THEN json_extract(item.payload_json, '$.inputIntent') END = 'queued_turn'
        )
        AND (
          ${window.requiredRunId ?? null} IS NULL
          OR (
            item.run_id IS NULL
            AND EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_threads AS source_thread
              WHERE source_thread.thread_id = item.thread_id
                AND json_extract(source_thread.payload_json, '$.historyOrigin') = 'v1_import'
            )
          )
          OR (
            run.ordinal <= (
              SELECT required_run.ordinal
              FROM orchestration_v2_projection_runs AS required_run
              WHERE required_run.thread_id = item.thread_id
                AND required_run.run_id = ${window.requiredRunId ?? null}
              LIMIT 1
            )
            AND NOT COALESCE(
              run.status = 'rolled_back'
                AND julianday(run.completed_at) < julianday(${
                  window.forkCreatedAt === undefined
                    ? null
                    : DateTime.formatIso(window.forkCreatedAt)
                }),
              0
            )
          )
        )
        AND NOT (
          item.type = 'run_interrupt_result'
          AND EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_run_attempts AS attempt
            WHERE attempt.run_id = item.run_id
              AND attempt.root_node_id = item.node_id
              AND attempt.status = 'superseded'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items AS request
            WHERE request.thread_id = item.thread_id
              AND request.run_id = item.run_id
              AND request.type = 'run_interrupt_request'
          )
        )
    )`;

  // 独立解析锚点，避免重复展开 CTE 触发 SQLite 子查询上限。
  const windowAnchors = (
    eligible: Statement.Fragment,
    window: ProjectionWindow,
    threadId: ThreadId,
  ) => sql<{ readonly ordinal: number; readonly latest: number | null }>`
    ${eligible}, run_starts AS (
      SELECT start.ordinal, start.type
      FROM orchestration_v2_projection_runs AS recent_run
      CROSS JOIN eligible AS start ON start.item_rowid = (
        SELECT first_input.rowid
        FROM orchestration_v2_projection_turn_items AS first_input
        WHERE first_input.run_id = recent_run.run_id
          AND first_input.type IN ('user_message', 'notification')
        ORDER BY first_input.ordinal
        LIMIT 1
      )
      WHERE recent_run.thread_id = ${threadId}
        AND recent_run.ordinal <= COALESCE(
          (
            SELECT anchor_run.ordinal
            FROM orchestration_v2_projection_turn_items AS anchor_item
            JOIN orchestration_v2_projection_runs AS anchor_run
              ON anchor_run.run_id = anchor_item.run_id
            WHERE anchor_item.thread_id = ${threadId}
              AND anchor_item.turn_item_id = ${window.anchorItemId ?? null}
            LIMIT 1
          ),
          9223372036854775807
        )
        AND ${window.userTurnLimit ?? null} IS NOT NULL
      ORDER BY recent_run.ordinal DESC
      LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
    ), turn_anchors AS (
      SELECT ordinal, payload_json
      FROM (
        SELECT ordinal, payload_json
        FROM eligible
        WHERE type = 'user_message'
          AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
          AND ${window.userTurnLimit ?? null} IS NOT NULL
        ORDER BY ordinal DESC
        LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
      )
      UNION ALL
      SELECT ordinal, NULL FROM run_starts WHERE type = 'notification'
      ORDER BY ordinal DESC
      LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
    ), user_anchors AS (
      SELECT ordinal
      FROM turn_anchors
      WHERE json_extract(payload_json, '$.createdBy') = 'user'
      ORDER BY ordinal DESC
      LIMIT ${(window.userTurnLimit ?? 0) + 2}
    ), boundary AS (
      SELECT CASE
        WHEN COUNT(*) >= ${(window.userTurnLimit ?? 0) + 2} THEN MIN(ordinal)
        WHEN (SELECT COUNT(*) FROM turn_anchors) >= ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
          THEN (SELECT MIN(ordinal) FROM turn_anchors)
        ELSE 0
      END AS ordinal
      FROM user_anchors
    )
    SELECT ordinal, (SELECT MAX(ordinal) FROM user_anchors) AS latest FROM boundary
  `;

  // 共享窗口尾边界计算，确保计数已丢弃祖先时与正文读取的位置一致。
  const windowTail = (
    threadId: ThreadId,
    window: ProjectionWindow,
    eligible: Statement.Fragment,
    boundary: { readonly ordinal: number; readonly latest: number | null },
  ) => {
    const tailRows = Math.max(window.rowLimit, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
    return sql<{
      readonly ordinal: number | null;
      readonly long_turn: number;
    }>`
      ${eligible}, live_run AS (
        SELECT live.run_id FROM orchestration_v2_projection_runs AS live
        WHERE live.thread_id = ${threadId}
          AND live.status IN ('queued','preparing','starting','running','waiting')
          AND ${window.requiredRunId ?? null} IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_run_attempts
            WHERE run_id = live.run_id AND status = 'superseded'
          )
        ORDER BY +live.ordinal ASC LIMIT 1
      ), visible_tail AS (
        SELECT ordinal FROM (
          SELECT ordinal FROM eligible
          WHERE ordinal >= ${boundary.ordinal}
            AND type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
          ORDER BY ordinal DESC
          LIMIT ${tailRows}
        )
        UNION
        SELECT ordinal FROM (
          SELECT live_item.ordinal
          FROM orchestration_v2_projection_turn_items AS live_item
          -- 一元加号保持命中运行索引，按 ordinal 倒序在达到 limit 时提前停止扫描。
          WHERE live_item.run_id = (SELECT run_id FROM live_run)
            AND +live_item.thread_id = ${threadId}
            AND live_item.ordinal >= ${boundary.ordinal}
            AND live_item.ordinal <= COALESCE(
              (
                SELECT ordinal FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId}
                  AND turn_item_id = ${window.anchorItemId ?? null}
                LIMIT 1
              ),
              9223372036854775807
            )
          ORDER BY live_item.ordinal DESC
          LIMIT ${tailRows}
        )
        ORDER BY ordinal DESC
        LIMIT ${tailRows}
      ), turn AS (
        SELECT (
          SELECT COUNT(*) FROM visible_tail WHERE ordinal >= ${boundary.latest}
        ) > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} AS long_turn
      ), tail AS (
        SELECT visible_tail.ordinal FROM visible_tail
        ORDER BY visible_tail.ordinal DESC
        LIMIT 1 OFFSET (
          SELECT MAX(CASE WHEN long_turn THEN ${window.rowLimit} ELSE ${tailRows} END, 1) - 1
          FROM turn
        )
      ), tail_runs AS (
        SELECT DISTINCT item.run_id
        FROM tail CROSS JOIN eligible AS item
        WHERE item.ordinal >= tail.ordinal AND item.run_id IS NOT NULL
      )
      SELECT MIN(MIN(CASE
        WHEN (
          SELECT status FROM orchestration_v2_projection_runs
          WHERE run_id = tail_runs.run_id
        ) IS NOT 'completed' AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts
          WHERE run_id = tail_runs.run_id AND status = 'superseded'
        ) THEN tail.ordinal
        ELSE COALESCE(
          (
            SELECT start.ordinal FROM eligible AS start
            WHERE start.run_id = tail_runs.run_id AND start.type = 'user_message'
              AND start.ordinal <= tail.ordinal
            ORDER BY start.ordinal DESC LIMIT 1
          ),
          (
            SELECT MIN(first.ordinal) FROM orchestration_v2_projection_turn_items AS first
            WHERE first.thread_id = ${threadId} AND first.run_id = tail_runs.run_id
          ),
          tail.ordinal
        )
      END, tail.ordinal)) AS ordinal, (SELECT long_turn FROM turn) AS long_turn
      FROM tail LEFT JOIN tail_runs
    `;
  };

  const retainedWindowRows = Effect.fn("ProjectionStore.retainedWindowRows")(function* (
    threadId: ThreadId,
    window: ProjectionWindow,
  ) {
    const eligible = eligibleRows(threadId, window);
    const anchors = yield* windowAnchors(eligible, window, threadId);
    const boundary = anchors[0]!;
    // 非法或负数的 rowLimit 会导致 SQLite LIMIT 与 tailRows 不一致，此时沿用原起点。
    const tail =
      window.deferWork === true &&
      boundary.latest !== null &&
      Number.isSafeInteger(window.rowLimit) &&
      window.rowLimit >= 0
        ? (yield* windowTail(threadId, window, eligible, boundary))[0]
        : undefined;
    const longTurn = tail?.long_turn === 1;
    const workStart = Math.max(boundary.ordinal, tail?.ordinal ?? 0);
    return sql`
      ${eligible}, blocked_runs AS MATERIALIZED (
        SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND run_id IS NOT NULL
          AND ${window.deferWork ? 1 : 0} = 1
          AND run_id IN (
            SELECT run_id FROM eligible
            WHERE ordinal >= ${workStart} AND run_id IS NOT NULL
              AND (run_status = 'completed' OR attempt_status = 'superseded')
          )
          AND (type IN ('run_interrupt_request', 'run_interrupt_result')
            OR (type = 'error' AND status = 'failed' AND parent_item_id IS NULL))
      ), work_segments AS (
        SELECT item_rowid, ordinal, turn_item_id, run_id, type, attempt_id,
          MAX(CASE WHEN type = 'user_message' THEN ordinal ELSE 0 END)
            OVER (PARTITION BY run_id ORDER BY ordinal) AS segment,
          CASE WHEN status = 'completed' AND (run_status = 'completed' OR attempt_status = 'superseded')
            AND type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
            AND inline_work_output = 0
            AND run_id NOT IN (SELECT run_id FROM blocked_runs)
            THEN 1 ELSE 0 END AS can_defer
        FROM eligible AS item
        WHERE ${window.deferWork ? 1 : 0} = 1
          AND ${boundary.latest === null ? 0 : 1} = 1
          AND ordinal >= ${workStart}
      ), deferred_work AS (
        SELECT run_id, segment, attempt_id, MIN(ordinal) AS first_ordinal,
          MAX(ordinal) AS last_ordinal, COUNT(*) AS item_count
        FROM work_segments WHERE can_defer = 1
        GROUP BY run_id, segment, attempt_id HAVING COUNT(*) > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
      ), window_items AS NOT MATERIALIZED (
        SELECT item_rowid, ordinal, turn_item_id, run_id, type
        FROM eligible WHERE ${window.deferWork ? 1 : 0} = 0
          OR ${boundary.latest === null ? 1 : 0} = 1
        UNION ALL
        SELECT item.item_rowid, item.ordinal, item.turn_item_id, item.run_id, item.type
        FROM work_segments item LEFT JOIN deferred_work deferred
          ON deferred.run_id = item.run_id AND deferred.segment = item.segment
          AND deferred.attempt_id IS item.attempt_id
        WHERE item.can_defer = 0 OR deferred.run_id IS NULL OR item.ordinal = deferred.first_ordinal
      ), latest_user_turn AS (
        SELECT COUNT(*) AS row_count
        FROM (
          SELECT 1
          FROM window_items
          WHERE ordinal >= ${boundary.latest}
          LIMIT ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1}
        )
      ), selected AS (
        SELECT item_rowid, ordinal, turn_item_id, run_id, type
        FROM window_items
        WHERE ordinal >= ${boundary.ordinal}
        ORDER BY ordinal DESC, turn_item_id DESC
        -- 此处与 latest_user_turn 的所有 LIMIT 均须 <= tailRows，避免丢失 workStart 之前的行。
        LIMIT CASE
          WHEN ${window.rowLimit} = 0 THEN 0
          WHEN ${longTurn ? 1 : 0} = 1 THEN ${window.rowLimit}
          WHEN (SELECT row_count FROM latest_user_turn)
            BETWEEN 1 AND ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems}
            THEN ${THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT}
          ELSE ${window.rowLimit}
        END
      ), retained AS MATERIALIZED (
        SELECT item_rowid, ordinal, turn_item_id FROM selected
        UNION
        SELECT request.rowid AS item_rowid, request.ordinal, request.turn_item_id
        FROM orchestration_v2_projection_turn_items AS request
        WHERE request.run_id IN (
            SELECT run_id FROM selected
            WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
          )
          AND request.type = 'run_interrupt_request'
        UNION
        SELECT latest.item_rowid, latest.ordinal, latest.turn_item_id
        FROM (
          SELECT rowid AS item_rowid, ordinal, turn_item_id
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND ${window.anchorItemId ?? null} IS NULL
            AND ${window.requiredRunId ?? null} IS NULL
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 1
        ) AS latest
        ORDER BY ordinal ASC, turn_item_id ASC
      )
    `;
  });

  return {
    eligibleRows,
    windowAnchors,
    windowTail,
    retainedWindowRows,
  };
}
