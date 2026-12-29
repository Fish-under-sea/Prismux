import {
  isQueuedProviderThreadPlaceholder,
  type OrchestrationV2DomainEvent,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  type PayloadRow,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  encodeNodePayload,
  encodeProviderSessionPayload,
  encodeProviderThreadPayload,
  encodeProviderTurnPayload,
  encodeRunAttemptPayload,
  encodeRuntimeRequestPayload,
  encodeSubagentPayload,
} from "../ProjectionSchemaCodecs.ts";
import { attributePendingBackgroundTasks, upsertProviderTurn } from "../ProjectionState.ts";
import { formatOptionalTimestamp, type WriterEventContext } from "./writerHelpers.ts";

export type ExecutionEvent = Extract<
  OrchestrationV2DomainEvent,
  {
    readonly type:
      | "run-attempt.created"
      | "run-attempt.updated"
      | "node.updated"
      | "subagent.updated"
      | "provider-session.attached"
      | "provider-session.updated"
      | "provider-session.detached"
      | "provider-thread.updated"
      | "provider-turn.updated"
      | "runtime-request.updated";
  }
>;

/** 应用执行树与提供方会话/线程/轮次/运行时请求投影事件；返回值表示是否已顺带更新当前线程行。 */
export const applyExecutionEvent = Effect.fnUntraced(function* (
  { sql, batch, invalidate }: WriterEventContext,
  event: ExecutionEvent,
) {
  let updatedCurrentThread = false;
  switch (event.type) {
    case "run-attempt.created":
    case "run-attempt.updated": {
      const payloadJson = yield* encodeRunAttemptPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id,
          thread_id,
          run_id,
          attempt_ordinal,
          root_node_id,
          provider,
          provider_instance_id,
          provider_thread_id,
          provider_turn_id,
          status,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.threadId},
          ${event.payload.runId},
          ${event.payload.attemptOrdinal},
          ${event.payload.rootNodeId},
          ${event.payload.providerInstanceId},
          ${event.payload.providerInstanceId},
          ${event.payload.providerThreadId},
          ${event.payload.providerTurnId},
          ${event.payload.status},
          ${payloadJson}
        )
        ON CONFLICT(attempt_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          attempt_ordinal = excluded.attempt_ordinal,
          root_node_id = excluded.root_node_id,
          provider = excluded.provider,
          provider_instance_id = excluded.provider_instance_id,
          provider_thread_id = excluded.provider_thread_id,
          provider_turn_id = excluded.provider_turn_id,
          status = excluded.status,
          payload_json = excluded.payload_json
      `;
      break;
    }
    case "node.updated": {
      const payloadJson = yield* encodeNodePayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_nodes (
          node_id,
          thread_id,
          run_id,
          parent_node_id,
          root_node_id,
          kind,
          status,
          provider_thread_id,
          provider_turn_id,
          started_at,
          completed_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.runId},
          ${event.payload.parentNodeId},
          ${event.payload.rootNodeId},
          ${event.payload.kind},
          ${event.payload.status},
          ${event.payload.providerThreadId},
          ${event.payload.providerTurnId},
          ${formatOptionalTimestamp(event.payload.startedAt)},
          ${formatOptionalTimestamp(event.payload.completedAt)},
          ${payloadJson}
        )
        ON CONFLICT(node_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          parent_node_id = excluded.parent_node_id,
          root_node_id = excluded.root_node_id,
          kind = excluded.kind,
          status = excluded.status,
          provider_thread_id = excluded.provider_thread_id,
          provider_turn_id = excluded.provider_turn_id,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          payload_json = excluded.payload_json
      `;
      batch?.nodeReads.set(event.payload.id, payloadJson);
      break;
    }
    case "subagent.updated": {
      const payloadJson = yield* encodeSubagentPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id,
          thread_id,
          run_id,
          parent_node_id,
          provider,
          driver,
          provider_instance_id,
          provider_thread_id,
          child_thread_id,
          origin,
          status,
          started_at,
          completed_at,
          updated_at,
          completion_delivery_state,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.runId},
          ${event.payload.parentNodeId},
          ${event.payload.providerInstanceId},
          ${event.payload.driver},
          ${event.payload.providerInstanceId},
          ${event.payload.providerThreadId},
          ${event.payload.childThreadId},
          ${event.payload.origin},
          ${event.payload.status},
          ${formatOptionalTimestamp(event.payload.startedAt)},
          ${formatOptionalTimestamp(event.payload.completedAt)},
          ${DateTime.formatIso(event.payload.updatedAt)},
          ${event.payload.completionDelivery?.state ?? null},
          ${payloadJson}
        )
        ON CONFLICT(subagent_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          parent_node_id = excluded.parent_node_id,
          provider = excluded.provider,
          driver = excluded.driver,
          provider_instance_id = excluded.provider_instance_id,
          provider_thread_id = excluded.provider_thread_id,
          child_thread_id = excluded.child_thread_id,
          origin = excluded.origin,
          status = excluded.status,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          updated_at = excluded.updated_at,
          completion_delivery_state = COALESCE(
            excluded.completion_delivery_state,
            orchestration_v2_projection_subagents.completion_delivery_state
          ),
          payload_json = CASE
            WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
              AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS NOT NULL
            THEN json_set(
              excluded.payload_json,
              '$.completionDelivery',
              json_extract(
                orchestration_v2_projection_subagents.payload_json,
                '$.completionDelivery'
              )
            )
            ELSE excluded.payload_json
          END
      `;
      break;
    }
    case "provider-session.attached":
    case "provider-session.updated": {
      const payloadJson = yield* encodeProviderSessionPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id,
          thread_id,
          provider,
          driver,
          provider_instance_id,
          status,
          updated_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.threadId},
          ${event.payload.providerInstanceId},
          ${event.payload.driver},
          ${event.payload.providerInstanceId},
          ${event.payload.status},
          ${DateTime.formatIso(event.payload.updatedAt)},
          ${payloadJson}
        )
        ON CONFLICT(provider_session_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          provider = excluded.provider,
          driver = excluded.driver,
          provider_instance_id = excluded.provider_instance_id,
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `;
      if (event.type === "provider-session.attached") {
        yield* sql`
          INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
            provider_session_id,
            thread_id
          )
          VALUES (${event.payload.id}, ${event.threadId})
        `;
      }
      break;
    }
    case "provider-session.detached": {
      yield* sql`
        DELETE FROM orchestration_v2_projection_provider_session_bindings
        WHERE provider_session_id = ${event.payload.providerSessionId}
          AND thread_id = ${event.threadId}
      `;
      break;
    }
    case "provider-thread.updated": {
      const existingRows = (event.payload.pendingBackgroundTasks ?? []).some(
        (task) => task.runId === undefined,
      )
        ? yield* sql<PayloadRow>`
              SELECT payload_json
              FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id = ${event.payload.id}
              LIMIT 1
            `
        : [];
      const existing = existingRows[0];
      const payloadJson = yield* encodeProviderThreadPayload(
        attributePendingBackgroundTasks(
          event.payload,
          existing === undefined
            ? undefined
            : yield* decodeProviderThreadPayload(existing.payload_json),
          event.runId,
        ),
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id,
          thread_id,
          owner_node_id,
          provider,
          driver,
          provider_instance_id,
          provider_session_id,
          status,
          first_run_ordinal,
          last_run_ordinal,
          updated_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.appThreadId},
          ${event.payload.ownerNodeId},
          ${event.payload.providerInstanceId},
          ${event.payload.driver},
          ${event.payload.providerInstanceId},
          ${event.payload.providerSessionId},
          ${event.payload.status},
          ${event.payload.firstRunOrdinal},
          ${event.payload.lastRunOrdinal},
          ${DateTime.formatIso(event.payload.updatedAt)},
          ${payloadJson}
        )
        ON CONFLICT(provider_thread_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          owner_node_id = excluded.owner_node_id,
          provider = excluded.provider,
          driver = excluded.driver,
          provider_instance_id = excluded.provider_instance_id,
          provider_session_id = excluded.provider_session_id,
          status = excluded.status,
          first_run_ordinal = excluded.first_run_ordinal,
          last_run_ordinal = excluded.last_run_ordinal,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `;
      if (event.payload.appThreadId !== null && !isQueuedProviderThreadPlaceholder(event.payload)) {
        const target = event.payload.appThreadId;
        updatedCurrentThread = target === event.threadId;
        if (!updatedCurrentThread) invalidate(target);
        // 关联覆盖此前批次暂存的时间，当前线程保持事件时间，跨线程保持提供方时间。
        batch?.threadTouches.delete(target);
        const updatedAt = DateTime.formatIso(
          updatedCurrentThread ? event.occurredAt : event.payload.updatedAt,
        );
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET active_provider_thread_id = ${event.payload.id},
              updated_at = ${updatedAt},
              payload_json = json_set(payload_json, '$.activeProviderThreadId', ${event.payload.id}, '$.updatedAt', ${updatedAt})
          WHERE thread_id = ${target}
        `;
      }
      break;
    }
    case "provider-turn.updated": {
      const existingRows =
        event.payload.tokenUsage === undefined
          ? yield* sql<PayloadRow>`
              SELECT payload_json
              FROM orchestration_v2_projection_provider_turns
              WHERE provider_turn_id = ${event.payload.id}
              LIMIT 1
            `
          : [];
      const existing = existingRows[0];
      const providerTurn =
        existing === undefined
          ? event.payload
          : upsertProviderTurn(
              [yield* decodeProviderTurnPayload(existing.payload_json)],
              event.payload,
            )[0]!;
      const payloadJson = yield* encodeProviderTurnPayload(providerTurn);
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id,
          thread_id,
          provider_thread_id,
          node_id,
          run_attempt_id,
          ordinal,
          status,
          started_at,
          completed_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.threadId},
          ${providerTurn.providerThreadId},
          ${providerTurn.nodeId},
          ${providerTurn.runAttemptId},
          ${providerTurn.ordinal},
          ${providerTurn.status},
          ${formatOptionalTimestamp(event.payload.startedAt)},
          ${formatOptionalTimestamp(event.payload.completedAt)},
          ${payloadJson}
        )
        ON CONFLICT(provider_turn_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          provider_thread_id = excluded.provider_thread_id,
          node_id = excluded.node_id,
          run_attempt_id = excluded.run_attempt_id,
          ordinal = excluded.ordinal,
          status = excluded.status,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          payload_json = excluded.payload_json
      `;
      break;
    }
    case "runtime-request.updated": {
      const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id,
          thread_id,
          node_id,
          provider_turn_id,
          kind,
          status,
          created_at,
          resolved_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.threadId},
          ${event.payload.nodeId},
          ${event.payload.providerTurnId},
          ${event.payload.kind},
          ${event.payload.status},
          ${DateTime.formatIso(event.payload.createdAt)},
          ${formatOptionalTimestamp(event.payload.resolvedAt)},
          ${payloadJson}
        )
        ON CONFLICT(runtime_request_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          node_id = excluded.node_id,
          provider_turn_id = excluded.provider_turn_id,
          kind = excluded.kind,
          status = excluded.status,
          created_at = excluded.created_at,
          resolved_at = excluded.resolved_at,
          payload_json = excluded.payload_json
      `;
      break;
    }
  }
  return updatedCurrentThread;
});
