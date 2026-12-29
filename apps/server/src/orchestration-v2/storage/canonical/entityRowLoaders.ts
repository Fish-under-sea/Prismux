import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "../../delegatedTaskMessage.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import { type PayloadRow, encodeIdList, matchesNothing } from "../ProjectionSchemaCodecs.ts";
import { type ReadScope, threadColumn } from "./readScopeBuilder.ts";

/** 按读取范围（全量 / 窗口 / 过滤 / 压缩）加载各类规范实体行的分域加载器集合。 */
export function makeEntityRowLoaders(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const {
    settledSubagent,
    unsettledSubagentRowids,
    todoListOfSettledRun,
    nodesOwningProviderThreads,
    presentedShellRunId,
  } = projectionQueries;

  const loadRunRows = ({
    threadId,
    window,
    filter,
    fields,
    latestTodoList,
    cohortRunIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("runs")) ||
    (window === undefined &&
      (matchesNothing(filter?.runIds) ||
        (matchesNothing(filter?.runStatuses) &&
          filter?.includeLatestRun !== true &&
          filter?.includeLatestExecutedRun !== true &&
          filter?.latestRunLimit === undefined)))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            WHERE ${threadColumn(
              sql,
              filter?.latestRunLimit === undefined && filter?.includeLatestExecutedRun !== true
                ? filter?.runIds
                : [],
            )} = ${threadId}
              ${filter?.runIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.runIds)}))`}
              ${
                filter?.latestRunLimit !== undefined
                  ? sql`AND run_id IN (
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                        ORDER BY ordinal DESC
                        LIMIT ${filter.latestRunLimit}
                      )
                      ${
                        filter.runStatuses === undefined
                          ? sql``
                          : sql`UNION
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))`
                      }
                    )
                    ORDER BY ordinal ASC`
                  : filter?.runStatuses === undefined
                    ? sql`ORDER BY ordinal ASC`
                    : filter.includeLatestRun !== true && filter.includeLatestExecutedRun !== true
                      ? // `+ordinal` 阻止 SQLite 遍历 (thread_id, ordinal) 全索引，确保走状态索引仅读匹配行。
                        sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    ORDER BY +ordinal ASC`
                      : filter.includeLatestExecutedRun === true
                        ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                      UNION
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status <> 'queued'
                          AND NOT (
                            status = 'cancelled'
                            AND json_extract(payload_json, '$.startedAt') IS NULL
                          )
                        -- latestExecutedRun: 按 runRanAfter 口径取最后结束的运行。
                        ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC,
                          run_id DESC
                        LIMIT 1
                      )
                    )
                    ORDER BY ordinal ASC`
                        : sql`AND (status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    OR run_id = (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NOT NULL)
                      ORDER BY ordinal DESC
                      LIMIT 1
                    ))
                    ORDER BY ordinal ASC`
              }
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND (status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null}
                ${
                  // 即使最新运行的条目落在窗口之外，也保留 Shell 呈现所需的最新运行。
                  window.anchorItemId === undefined && window.requiredRunId === undefined
                    ? sql`OR run_id = ${presentedShellRunId(sql`${threadId}`)}`
                    : sql``
                }
                -- 排队或取消的轮次不得遮蔽最近一次实际启动的会话。
                OR run_id = ${latestTodoList?.run_id ?? null}
                OR run_id = (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND provider_thread_id IS NOT NULL
                    AND json_extract(payload_json, '$.startedAt') IS NOT NULL
                    AND ${latestTodoList?.plan_id ?? null} IS NOT NULL
                  ORDER BY ordinal DESC
                  LIMIT 1
                ))
            ORDER BY ordinal ASC
          `;

  const loadAttemptRows = ({
    threadId,
    window,
    filter,
    fields,
    inRecentRuns,
    cohortRunIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("attempts")) ||
    (window === undefined && matchesNothing(filter?.attemptIds))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
            WHERE ${threadColumn(sql, filter?.attemptIds)} = ${threadId}
              ${filter?.attemptIds === undefined ? sql`` : sql`AND attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.attemptIds)}))`}
              ${inRecentRuns("run_id")}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds})))
            ORDER BY run_id ASC, attempt_ordinal ASC
          `;

  const loadNodeRows = ({
    threadId,
    window,
    filter,
    fields,
    inRecentRuns,
    recentRunIndex,
    cohortNodeIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("nodes")) ||
    (window === undefined && matchesNothing(filter?.nodeIds))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_nodes AS node
            WHERE ${
              filter?.omitSettledLeafNodes === true
                ? // 仅定位需要保留的节点；首条谓词须与迁移 083 的表达式索引保持一致。
                  sql`node.rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_nodes
                      ${recentRunIndex("nodes_thread_run_idx")}
                    WHERE thread_id = ${threadId}
                      AND (kind IN ('tool_call', 'assistant_message', 'reasoning')
                        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                        AND run_id IS NOT NULL) = 0
                      ${inRecentRuns("run_id")}
                    ${
                      filter.omitSettledSubagentRecords === true
                        ? // 子代理节点复用 subagent_id，两张索引覆盖全部所需列，避免回表读正文。
                          sql`EXCEPT
                    SELECT settled_node.rowid
                    FROM orchestration_v2_projection_subagents AS settled
                      INDEXED BY orchestration_v2_projection_subagents_thread_idx
                    CROSS JOIN orchestration_v2_projection_nodes AS settled_node
                      ON settled_node.node_id = settled.subagent_id
                    WHERE settled.thread_id = ${threadId}
                      AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})`
                        : sql``
                    }
                    UNION ALL
                    SELECT rowid FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
                      )
                      AND kind IN ('tool_call', 'assistant_message', 'reasoning')
                      AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  )`
                : sql`${threadColumn(sql, filter?.nodeIds, "node.thread_id")} = ${threadId}
                    ${inRecentRuns("node.run_id")}`
            }
              ${filter?.nodeIds === undefined ? sql`` : sql`AND node.node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))`}
            ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
          `
        : sql<PayloadRow & { readonly position: number }>`
            -- 保持保留节点 ID 列表为外层循环，按主键直接查找节点。
            SELECT node.payload_json, retained.key AS position
            FROM json_each(${cohortNodeIds}) AS retained
            CROSS JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.value
            WHERE node.thread_id = ${threadId}
          `.pipe(
            Effect.map((rows) => rows.toSorted((left, right) => left.position - right.position)),
          );

  const loadSubagentRows = ({
    threadId,
    window,
    filter,
    fields,
    cohortRunIds,
    cohortNodeIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("subagents")) ||
    (window === undefined &&
      matchesNothing(filter?.subagentIds, filter?.subagentRunIds, filter?.subagentChildThreadIds))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents AS subagent
            WHERE ${threadColumn(sql, filter?.subagentIds ?? filter?.subagentChildThreadIds)} = ${threadId}
              ${filter?.subagentIds === undefined ? sql`` : sql`AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentIds)}))`}
              ${filter?.subagentChildThreadIds === undefined ? sql`` : sql`AND child_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentChildThreadIds)}))`}
              ${filter?.subagentRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentRunIds)}))`}
              ${
                filter?.omitSettledSubagents === true
                  ? sql`AND subagent.rowid IN (${unsettledSubagentRowids(threadId)})`
                  : filter?.omitSettledSubagents !== undefined
                    ? sql`AND (
                      subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.omitSettledSubagents.except)}))
                      OR NOT ${settledSubagent(sql`subagent`)}
                    )`
                    : sql``
              }
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `;

  const loadProviderSessionRows = ({
    threadId,
    window,
    fields,
    cohortProviderThreadIds,
  }: ReadScope) =>
    fields !== undefined && !fields.includes("providerSessions")
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `
        : sql<PayloadRow>`
            SELECT DISTINCT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            LEFT JOIN orchestration_v2_projection_provider_threads AS threads
              ON threads.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
              AND (sessions.status IN ('starting','running','waiting')
                OR threads.provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds})))
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `;

  const loadProviderThreadRows = ({
    threadId,
    window,
    filter,
    fields,
    latestTodoList,
    cohortNodeIds,
    cohortProviderThreadIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("providerThreads")) ||
    (window === undefined && matchesNothing(filter?.providerThreadIds))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId}
               OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
               OR ${
                 filter?.omitSettledSubagentRecords === true
                   ? sql`provider_thread_id IN (
                 SELECT provider_thread_id
                 FROM orchestration_v2_projection_subagents
                 WHERE rowid IN (${unsettledSubagentRowids(threadId)})
                   AND provider_thread_id IS NOT NULL
               )
               OR (provider_session_id IN (
                   SELECT provider_session_id
                   FROM orchestration_v2_projection_provider_session_bindings
                   WHERE thread_id = ${threadId}
                 )
                 AND EXISTS (
                   SELECT 1 FROM orchestration_v2_projection_subagents AS owner
                   WHERE owner.provider_thread_id =
                       orchestration_v2_projection_provider_threads.provider_thread_id
                     AND owner.thread_id = ${threadId}
                 ))`
                   : sql`provider_thread_id IN (
                 SELECT provider_thread_id
                 FROM orchestration_v2_projection_subagents
                 WHERE thread_id = ${threadId}
                   AND provider_thread_id IS NOT NULL
               )`
               })
              ${filter?.providerThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              OR owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              OR (thread_id = ${threadId}
                AND provider_thread_id = ${latestTodoList?.provider_thread_id ?? null})
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `;

  const loadProviderTurnRows = ({
    threadId,
    window,
    filter,
    fields,
    recentRunIds,
    inRecentRuns,
    cohortNodeIds,
    cohortProviderTurnIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("providerTurns")) ||
    (window === undefined &&
      matchesNothing(
        filter?.providerTurnIds,
        filter?.providerTurnAttemptIds,
        filter?.providerTurnThreadIds,
      ))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_turns
            WHERE ${threadColumn(sql, filter?.providerTurnIds ?? filter?.providerTurnAttemptIds)} = ${threadId}
              ${filter?.providerTurnIds === undefined ? sql`` : sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnIds)}))`}
              ${
                recentRunIds === null
                  ? sql``
                  : sql`AND run_attempt_id IN (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE thread_id = ${threadId} ${inRecentRuns("run_id")})`
              }
              ${filter?.providerTurnAttemptIds === undefined ? sql`` : sql`AND run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnAttemptIds)}))`}
              ${filter?.providerTurnThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnThreadIds)}))`}
              ${
                filter?.latestProviderTurnUsageOnly === true
                  ? sql`AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
            ORDER BY julianday(json_extract(payload_json, '$.tokenUsage.updatedAt')) DESC,
              provider_thread_id ASC, ordinal ASC
            LIMIT 1`
                  : sql`ORDER BY provider_thread_id ASC, ordinal ASC`
              }
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId}
              AND (status IN ('starting','running','waiting')
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY provider_thread_id ASC, ordinal ASC
          `;

  const loadRuntimeRequestRows = ({
    threadId,
    window,
    filter,
    fields,
    cohortNodeIds,
    cohortProviderTurnIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("runtimeRequests")) ||
    (window === undefined && matchesNothing(filter?.runtimeRequestStatuses))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              ${filter?.runtimeRequestStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runtimeRequestStatuses)}))`}
            ORDER BY created_at ASC, runtime_request_id ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `;

  const loadMessageRows = ({
    threadId,
    window,
    filter,
    fields,
    recentRunIds,
    inRecentRuns,
    recentRunIndex,
    cohortMessageIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("messages")) ||
    (window === undefined &&
      matchesNothing(filter?.messageIds, filter?.messageRoles, filter?.messageRunIds))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_messages
            ${recentRunIndex("messages_run_idx")}
            WHERE ${recentRunIds === null ? threadColumn(sql, filter?.messageIds) : sql.literal("thread_id")} = ${threadId}
              ${inRecentRuns("run_id")}
              ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
              ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
              ${filter?.monitorNotificationsOnly === true ? sql`AND json_extract(payload_json, '$.notification.source.kind') = 'monitor'` : sql``}
              ${filter?.delegatedTaskMessagesOnly === true ? sql`AND ${sql.literal(DELEGATED_TASK_MESSAGE_CONDITION)}` : sql``}
              ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
            ORDER BY created_at ASC, message_id ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM (
              SELECT message.payload_json, message.created_at, message.message_id
              FROM json_each(${cohortMessageIds}) AS wanted
              CROSS JOIN orchestration_v2_projection_messages AS message
                ON message.message_id = wanted.value
              WHERE message.thread_id = ${threadId}
              UNION
              SELECT message.payload_json, message.created_at, message.message_id
              FROM orchestration_v2_projection_runs AS run
              CROSS JOIN orchestration_v2_projection_messages AS message
                ON message.run_id = run.run_id
              WHERE run.thread_id = ${threadId}
                AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND message.thread_id = ${threadId}
            )
            ORDER BY created_at ASC, message_id ASC
          `;

  const loadPlanRows = ({ threadId, window, fields, latestTodoList, cohortPlanIds }: ReadScope) =>
    fields !== undefined && !fields.includes("plans")
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_plans
            WHERE thread_id = ${threadId} ORDER BY plan_id ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_plans AS plan
            WHERE plan.thread_id = ${threadId}
              AND (
                (plan.status = 'active' AND NOT ${todoListOfSettledRun(sql`plan`)})
                OR plan.plan_id = ${latestTodoList?.plan_id ?? null}
                OR plan.plan_id IN (
                  SELECT value FROM json_each(${cohortPlanIds})
                )
              )
            ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
              THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
              plan_id = ${latestTodoList?.plan_id ?? null} ASC
          `;

  const loadCheckpointScopeRows = ({
    threadId,
    window,
    fields,
    cohortRunIds,
    cohortNodeIds,
  }: ReadScope) =>
    fields !== undefined && !fields.includes("checkpointScopes")
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR kind = 'manual')
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `;

  const loadCheckpointRows = ({
    threadId,
    window,
    fields,
    cohortRunIds,
    cohortNodeIds,
    cohortCheckpointIds,
  }: ReadScope) =>
    fields !== undefined && !fields.includes("checkpoints")
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','capturing')
                OR (run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready')
                OR checkpoint_id = (
                  SELECT checkpoint_id FROM orchestration_v2_projection_checkpoints
                  WHERE thread_id = ${threadId} AND status = 'ready'
                    AND app_run_ordinal IS NOT NULL
                  ORDER BY app_run_ordinal DESC LIMIT 1
                )
                OR checkpoint_id IN (SELECT value FROM json_each(${cohortCheckpointIds}))
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `;

  const loadContextHandoffRows = ({ threadId, window, fields, cohortHandoffIds }: ReadScope) =>
    fields !== undefined && !fields.includes("contextHandoffs")
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_handoffs
            WHERE thread_id = ${threadId} ORDER BY rowid ASC
          `
        : sql<PayloadRow>`
            -- 长线程移交正文可达数 MB，且下发前端时会裁去 history 与 delivery。
            SELECT json_remove(payload_json, '$.history', '$.delivery') AS payload_json
            FROM orchestration_v2_projection_context_handoffs AS handoff
            WHERE handoff.thread_id = ${threadId}
              AND (
                handoff.status IN ('pending', 'ready')
                OR handoff.context_handoff_id IN (
                  SELECT value FROM json_each(${cohortHandoffIds})
                )
              )
            ORDER BY rowid ASC
          `;

  const loadContextTransferRows = ({
    threadId,
    window,
    filter,
    fields,
    cohortRunIds,
    cohortHandoffIds,
  }: ReadScope) =>
    (fields !== undefined && !fields.includes("contextTransfers")) ||
    (window === undefined && matchesNothing(filter?.contextTransferStatuses))
      ? Effect.succeed([])
      : window === undefined
        ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_context_transfers
            WHERE ${
              filter?.contextTransferStatuses === undefined
                ? sql`(source_thread_id = ${threadId} OR target_thread_id = ${threadId})`
                : sql`rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                    UNION
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE target_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                  )`
            }
            ORDER BY rowid ASC
          `
        : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE (source_thread_id = ${threadId} OR target_thread_id = ${threadId})
              AND (status IN ('pending','running','waiting')
                OR target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR json_extract(payload_json, '$.contextHandoffId') IN
                  (SELECT value FROM json_each(${cohortHandoffIds})))
            ORDER BY rowid ASC
          `;

  return {
    loadRunRows,
    loadAttemptRows,
    loadNodeRows,
    loadSubagentRows,
    loadProviderSessionRows,
    loadProviderThreadRows,
    loadProviderTurnRows,
    loadRuntimeRequestRows,
    loadMessageRows,
    loadPlanRows,
    loadCheckpointScopeRows,
    loadCheckpointRows,
    loadContextHandoffRows,
    loadContextTransferRows,
  };
}
