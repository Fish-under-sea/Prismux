import { unsentManualContinuationSource } from "@prismux/core-shared/orchestrationV2ManualContinuation";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "../../deferredCommandMessage.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
} from "../../ProjectionStoreErrors.ts";
import {
  inheritsForkConversation,
  type ProjectionRuntimeRecoveryState,
  type ProjectionStoreV2Shape,
} from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  type PayloadRow,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  decodeMessagePayload,
  decodeNodePayload,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRows,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeRuntimeRequestPayload,
  decodeSubagentPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  isProjectionStoreThreadNotFoundError,
} from "../ProjectionSchemaCodecs.ts";

/** 构建轮次启动上下文、启动历史与运行时恢复投影查询。 */
export function makeTurnAndRuntimeContext(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
  threadReader: Pick<ProjectionStoreV2Shape, "getThread">,
) {
  const { LIVE_NODES_INDEX } = projectionQueries;
  const { getThread } = threadReader;

  const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const runs = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} ORDER BY ordinal ASC
          `.pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const attempts = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId} ORDER BY run_id ASC, attempt_ordinal ASC
          `.pipe(Effect.flatMap(decodeRows(decodeRunAttemptPayload, threadId)));
          const nodes = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_nodes
            INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
            WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
          const subagents = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed' ORDER BY subagent_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          const providerThreads = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
          const providerTurns = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} ORDER BY provider_thread_id ASC, ordinal ASC
          `.pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
          const checkpointScopes = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
          const contextHandoffs = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_handoffs
            WHERE thread_id = ${threadId} ORDER BY rowid ASC
          `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
          const contextTransfers = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE (target_thread_id = ${threadId} AND type = 'fork')
              OR context_transfer_id IN (
                SELECT json_extract(payload_json, '$.transferId')
                FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
              )
            ORDER BY rowid ASC
          `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
          const turnItems = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
            WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
          const providerSessions = yield* sql<PayloadRow>`
            SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
          const run = runs.find((source) => source.id === runId);
          const unsentSource = unsentManualContinuationSource(run, {
            runs,
            attempts,
            providerTurns,
          });
          const messageIds = [run, unsentSource].flatMap((source) =>
            source === undefined ? [] : [source.userMessageId],
          );
          const messages = yield* sql<PayloadRow>`
            SELECT payload_json FROM (
              SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
              UNION
              SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
              WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
            ) ORDER BY created_at ASC, message_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
          const conversation = yield* sql<{ present: number }>`
            SELECT EXISTS(
              SELECT 1 FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND role = 'user'
                  AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                    OR json_array_length(payload_json, '$.attachments') > 0)
            ) AS present
          `;
          return {
            hasConversation:
              conversation[0]?.present === 1 ||
              inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
            thread,
            runs,
            attempts,
            nodes,
            subagents,
            providerSessions,
            providerThreads,
            providerTurns,
            messages,
            checkpointScopes,
            contextHandoffs,
            contextTransfers,
            turnItems,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
    "ProjectionStore.getTurnStartHistory",
  )(
    function* (threadId, runIds) {
      const rows = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND type IN ('user_message','assistant_message','command_execution','error',
            'run_interrupt_result','file_change','proposed_plan')
          AND ${runIds === undefined ? sql`1` : sql`run_id IN ${sql.in(runIds)}`}
        ORDER BY ordinal ASC, turn_item_id ASC
      `;
      return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
    },
    (effect, threadId, _runIds) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const getRuntimeRecoveryProjection: ProjectionStoreV2Shape["getRuntimeRecoveryProjection"] =
    Effect.fn("ProjectionStore.getRuntimeRecoveryProjection")(
      function* (threadId) {
        const queries = {
          runs: sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = ${threadId}
              AND (
                run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                OR run.run_id = (
                  SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
                  WHERE latest.thread_id = ${threadId}
                  ORDER BY latest.ordinal DESC LIMIT 1
                )
                OR run.run_id IN (
                  SELECT (
                    SELECT ended.run_id FROM orchestration_v2_projection_runs AS ended
                    WHERE ended.thread_id = ${threadId}
                      AND ended.provider_thread_id = roster.provider_thread_id
                      AND ended.status NOT IN (
                        'queued', 'preparing', 'starting', 'running', 'waiting', 'rolled_back'
                      )
                      AND NOT (
                        json_type(ended.payload_json, '$.startedAt') = 'null'
                        AND json_type(ended.payload_json, '$.restartContinuationOfRunId') IS NULL
                      )
                    ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                      ended.ordinal DESC
                    LIMIT 1
                  )
                  FROM orchestration_v2_projection_provider_threads AS roster
                  WHERE roster.thread_id = ${threadId}
                    AND CASE WHEN json_valid(roster.payload_json)
                      THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                )
                OR run.run_id IN (
                  SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${threadId}
                    AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND item.status IN ('pending', 'running', 'waiting')
                    AND item.run_id IS NOT NULL
                )
              )
            ORDER BY run.ordinal ASC
          `,
          attempts: sql<PayloadRow>`
            SELECT attempt.payload_json
            FROM orchestration_v2_projection_run_attempts AS attempt
            WHERE attempt.thread_id = ${threadId}
              AND attempt.run_id IN (
                SELECT run_id FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId}
                  AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              )
            ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
          `,
          nodes: sql<PayloadRow>`
            SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
              ${LIVE_NODES_INDEX}
            WHERE node.thread_id = ${threadId}
              AND node.status IN ('pending', 'starting', 'running', 'waiting')
              AND (
                (node.run_id IS NULL AND node.kind = 'root_turn')
                OR node.node_id IN (
                  SELECT node_id FROM orchestration_v2_projection_runtime_requests
                  WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                )
                OR node.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
                OR node.node_id IN (
                  SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${threadId}
                    AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND item.status IN ('pending', 'running', 'waiting')
                )
                OR node.node_id IN (
                  SELECT json_extract(item.payload_json, '$.subagentId')
                  FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                    AND item.status IN ('pending', 'running', 'waiting')
                )
                OR node.node_id IN (
                  SELECT subagent_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND origin = 'provider_native'
                    AND status IN ('pending', 'running', 'waiting')
                )
              )
            ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
          `,
          subagents: sql<PayloadRow>`
            SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
            WHERE subagent.thread_id = ${threadId}
              AND subagent.status IN ('pending', 'starting', 'running', 'waiting')
              AND (
                subagent.origin = 'provider_native'
                OR subagent.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
                OR subagent.subagent_id IN (
                  SELECT json_extract(item.payload_json, '$.subagentId')
                  FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                    AND item.status IN ('pending', 'running', 'waiting')
                )
              )
            ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
          `,
          providerSessions: sql<PayloadRow>`
            SELECT session.payload_json
            FROM orchestration_v2_projection_provider_sessions AS session
            WHERE (
                session.provider_session_id IN (
                  SELECT binding.provider_session_id
                  FROM orchestration_v2_projection_provider_session_bindings AS binding
                  WHERE binding.thread_id = ${threadId}
                )
                AND (
                  session.status NOT IN ('stopped', 'error')
                  OR (session.status = 'error' AND CASE WHEN json_valid(session.payload_json)
                    THEN json_array_length(session.payload_json, '$.extensionStatuses') > 0
                    ELSE 0 END)
                  OR session.provider_session_id IN (
                    SELECT provider_thread.provider_session_id
                    FROM orchestration_v2_projection_provider_threads AS provider_thread
                    WHERE provider_thread.provider_thread_id IN (
                      SELECT run.provider_thread_id
                      FROM orchestration_v2_projection_runs AS run
                      WHERE run.thread_id = ${threadId}
                        AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    )
                  )
                )
              )
              OR (
                session.thread_id = ${threadId}
                AND session.status NOT IN ('stopped', 'error')
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                  WHERE binding.provider_session_id = session.provider_session_id
                )
              )
            ORDER BY session.updated_at ASC, session.provider_session_id ASC
          `,
          providerThreads: sql<PayloadRow>`
            SELECT provider_thread.payload_json
            FROM orchestration_v2_projection_provider_threads AS provider_thread
            WHERE provider_thread.provider_thread_id IN (
                SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                WHERE thread_id = ${threadId}
                UNION
                SELECT owned.provider_thread_id
                FROM orchestration_v2_projection_provider_threads AS owned
                  INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                CROSS JOIN orchestration_v2_projection_nodes AS owner
                  ON owner.node_id = owned.owner_node_id
                WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
                UNION
                SELECT provider_thread_id FROM orchestration_v2_projection_subagents
                WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
                  AND origin = 'provider_native'
              )
              AND (
                provider_thread.status = 'active'
                OR CASE WHEN json_valid(provider_thread.payload_json)
                  THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                  ELSE 0 END
                OR provider_thread.provider_thread_id IN (
                  SELECT run.provider_thread_id FROM orchestration_v2_projection_runs AS run
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
                OR provider_thread.provider_thread_id IN (
                  SELECT item.provider_thread_id
                  FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${threadId}
                    AND item.status IN ('pending', 'running', 'waiting')
                )
                OR provider_thread.provider_thread_id IN (
                  SELECT run.provider_thread_id
                  FROM orchestration_v2_projection_turn_items AS item
                  JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                  WHERE item.thread_id = ${threadId}
                    AND item.status IN ('pending', 'running', 'waiting')
                )
              )
            ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
          `,
          providerTurns: sql<PayloadRow>`
            SELECT provider_turn.payload_json
            FROM orchestration_v2_projection_provider_turns AS provider_turn
            WHERE provider_turn.thread_id = ${threadId}
              AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
              AND (
                provider_turn.run_attempt_id IN (
                  SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                  WHERE thread_id = ${threadId}
                    AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    )
                )
                OR (
                  provider_turn.run_attempt_id IS NULL
                  AND provider_turn.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
                      AND run_id IS NULL
                      AND kind = 'root_turn'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              )
            ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
          `,
          runtimeRequests: sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId} AND status = 'pending'
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
          // CROSS JOIN 防止空运行集合回扫消息历史，由 run 索引限定每次查找。
          messages: sql<PayloadRow>`
            SELECT message.payload_json FROM orchestration_v2_projection_runs AS message_run
            CROSS JOIN orchestration_v2_projection_messages AS message
              INDEXED BY orchestration_v2_projection_messages_run_idx ON message.run_id = message_run.run_id
            WHERE message_run.thread_id = ${threadId}
              AND message_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              AND message.thread_id = ${threadId} AND message.streaming = 1
            ORDER BY message.created_at ASC, message.message_id ASC
          `,
          turnItems: sql<PayloadRow>`
            SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = ${threadId}
              AND item.status IN ('pending', 'running', 'waiting')
              AND (
                item.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
                OR item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                OR (
                  item.type = 'user_input_request'
                  AND json_extract(item.payload_json, '$.requestId') IN (
                    SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
                    WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                  )
                )
                OR (
                  item.run_id IS NULL
                  AND item.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
                      AND run_id IS NULL
                      AND kind = 'root_turn'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              )
            ORDER BY item.ordinal ASC, item.turn_item_id ASC
          `,
        };
        const sections = Object.entries(queries).map(
          ([section, query]) => sql`
            SELECT ${section} AS section, payload_json, row_number() OVER () AS position
            FROM (${query})
          `,
        );
        // 将线程主记录与 UNION ALL 子集合查询置于同一只读事务，确保单快照一致读，并在释放连接后再解码。
        const { threadRow, rows } = yield* sql.withTransaction(
          Effect.gen(function* () {
            const threadRows = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_threads
              WHERE thread_id = ${threadId}
            `;
            const foundThreadRow = threadRows[0];
            if (foundThreadRow === undefined) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            const sectionRows = yield* sql<PayloadRow & { readonly section: string }>`
              ${sql.join(" UNION ALL ", false)(sections)}
              ORDER BY section, position
            `;
            return { threadRow: foundThreadRow, rows: sectionRows };
          }),
        );
        const thread = yield* decodeThreadPayload(threadRow.payload_json);
        const readRows = (section: keyof typeof queries) =>
          rows.filter((row) => row.section === section);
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
          turnItems,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(readRows("runs")),
          decodeRows(decodeRunAttemptPayload, threadId)(readRows("attempts")),
          decodeRows(decodeNodePayload, threadId)(readRows("nodes")),
          decodeRows(decodeSubagentPayload, threadId)(readRows("subagents")),
          decodeRows(decodeProviderSessionPayload, threadId)(readRows("providerSessions")),
          decodeRows(decodeProviderThreadPayload, threadId)(readRows("providerThreads")),
          decodeRows(decodeProviderTurnPayload, threadId)(readRows("providerTurns")),
          decodeRows(decodeRuntimeRequestPayload, threadId)(readRows("runtimeRequests")),
          decodeRows(decodeMessagePayload, threadId)(readRows("messages")),
          decodeRows(decodeTurnItemPayload, threadId)(readRows("turnItems")),
        ]);
        return {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        } satisfies ProjectionRuntimeRecoveryState;
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

  return {
    getTurnStartContext,
    getTurnStartHistory,
    getRuntimeRecoveryProjection,
  };
}
