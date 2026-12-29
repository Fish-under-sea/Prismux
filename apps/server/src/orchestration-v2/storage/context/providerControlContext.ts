import type { OrchestrationV2Run } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProjectionStoreV2Shape } from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  type PayloadRow,
  controlReadError,
  decodeMessagePayload,
  decodeNodePayload,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRows,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeTurnItemPayload,
} from "../ProjectionSchemaCodecs.ts";
import type { makeThreadReadRepository } from "../ThreadReadRepository.ts";

/** 构建提供方控制上下文、运行中轮次上下文与运行时响应上下文查询。 */
export function makeProviderControlContext(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
  threadReadRepository: Pick<
    ReturnType<typeof makeThreadReadRepository>,
    "getThread" | "requireThread" | "getRuntimeRequest"
  >,
) {
  const { nodesOwningProviderThreads } = projectionQueries;
  const { getThread, requireThread, getRuntimeRequest } = threadReadRepository;

  const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
    threadId,
    target,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
            sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id = ${target.providerThreadId} AND (
                thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId})
              )`,
            sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
            target.attemptId === undefined
              ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
              : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
                WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
            target.messageId === undefined
              ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
              : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
          ]);
          const providerThread =
            threadRows[0] === undefined
              ? undefined
              : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
          const providerTurn =
            turnRows[0] === undefined
              ? undefined
              : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
          const attempt =
            attemptRows[0] === undefined
              ? undefined
              : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
          const message =
            messageRows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(messageRows[0].payload_json);
          let run: OrchestrationV2Run | undefined;
          if (target.messageId !== undefined && providerTurn !== undefined) {
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.activeAttemptId') IS ${providerTurn.runAttemptId}
              ORDER BY ordinal ASC LIMIT 1`;
            if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
          }
          return { providerThread, providerTurn, attempt, message, run };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
          const run =
            rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
          if (run === undefined) return { run, providerThread: undefined, providerTurn: undefined };
          const threadRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
          const turnRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE provider_thread_id = ${run.providerThreadId}
              AND run_attempt_id = ${run.activeAttemptId}
              AND node_id = ${run.rootNodeId}
              AND status = 'running'`;
          return {
            run,
            providerThread:
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
            providerTurn:
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
    threadId,
    targetInstanceId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const sessionRows = yield* sql<PayloadRow>`
            SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
            JOIN orchestration_v2_projection_provider_session_bindings AS binding
              ON binding.provider_session_id = session.provider_session_id
            WHERE binding.thread_id = ${threadId}
            ORDER BY session.updated_at ASC, session.provider_session_id ASC
          `;
          const threadRows =
            targetInstanceId === undefined
              ? []
              : yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${thread.activeProviderThreadId}
               OR provider_thread_id = (
                 SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                 WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                   AND provider_instance_id = ${targetInstanceId}
                 ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
               )
            ORDER BY updated_at ASC, provider_thread_id ASC
          `;
          return {
            thread,
            providerSessions: yield* decodeRows(
              decodeProviderSessionPayload,
              threadId,
            )(sessionRows),
            providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
    threadId,
    requestId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const request = yield* getRuntimeRequest(threadId, requestId);
          if (request === undefined)
            return { request, node: undefined, item: undefined, session: undefined };
          const nodeRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
          const itemRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
              AND json_extract(payload_json, '$.requestId') = ${requestId}
            ORDER BY ordinal ASC LIMIT 1`;
          const sessionRows =
            request.responseCapability.type !== "live"
              ? []
              : yield* sql<PayloadRow>`
            SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
            JOIN orchestration_v2_projection_provider_session_bindings AS binding
              ON binding.provider_session_id = session.provider_session_id
            WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
          return {
            request,
            node:
              nodeRows[0] === undefined
                ? undefined
                : yield* decodeNodePayload(nodeRows[0].payload_json),
            item:
              itemRows[0] === undefined
                ? undefined
                : yield* decodeTurnItemPayload(itemRows[0].payload_json),
            session:
              sessionRows[0] === undefined
                ? undefined
                : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  return {
    getProviderControlContext,
    getRunningTurnContext,
    getThreadProviderContext,
    getRuntimeResponseContext,
  };
}
