import type { OrchestrationV2DomainEvent } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { readableSearchText } from "../../messageSearchIndex.ts";
import { boundCheckpoint, boundTurnItem } from "../PayloadTruncation.ts";
import {
  booleanInt,
  encodeCheckpointPayload,
  encodeCheckpointScopePayload,
  encodeContextHandoffPayload,
  encodeContextTransferPayload,
  encodeMessagePayload,
  encodePayloadTimestamp,
  encodePlanPayload,
  encodeTurnItemPayload,
} from "../ProjectionSchemaCodecs.ts";
import { isInlineWorkOutput } from "./writerHelpers.ts";

export type ContentAndCheckpointEvent = Extract<
  OrchestrationV2DomainEvent,
  {
    readonly type:
      | "message.updated"
      | "plan.updated"
      | "turn-item.updated"
      | "checkpoint-scope.created"
      | "checkpoint.captured"
      | "checkpoint.rollback-requested"
      | "context-handoff.updated"
      | "context-transfer.created"
      | "context-transfer.updated";
  }
>;

/** 应用消息、计划、时间线条目、检查点及上下文移交/转移投影事件。 */
export const applyContentAndCheckpointEvent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: ContentAndCheckpointEvent,
) {
  switch (event.type) {
    case "message.updated": {
      const payloadJson = yield* encodeMessagePayload(event.payload);
      const createdAt = yield* encodePayloadTimestamp(event.payload.createdAt);
      const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id,
          thread_id,
          run_id,
          node_id,
          role,
          streaming,
          created_at,
          updated_at,
          payload_json,
          search_text
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.runId},
          ${event.payload.nodeId},
          ${event.payload.role},
          ${booleanInt(event.payload.streaming)},
          ${createdAt},
          ${updatedAt},
          ${payloadJson},
          ${readableSearchText(event.payload.text)}
        )
        ON CONFLICT(message_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          node_id = excluded.node_id,
          role = excluded.role,
          streaming = excluded.streaming,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json,
          search_text = excluded.search_text
      `;
      return;
    }
    case "plan.updated": {
      const payloadJson = yield* encodePlanPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_plans (
          plan_id,
          thread_id,
          run_id,
          node_id,
          kind,
          status,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.runId},
          ${event.payload.nodeId},
          ${event.payload.kind},
          ${event.payload.status},
          ${payloadJson}
        )
        ON CONFLICT(plan_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          node_id = excluded.node_id,
          kind = excluded.kind,
          status = excluded.status,
          payload_json = excluded.payload_json
      `;
      return;
    }
    case "turn-item.updated": {
      const payloadJson = yield* encodeTurnItemPayload(boundTurnItem(event.payload));
      const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id,
          thread_id,
          run_id,
          node_id,
          provider_thread_id,
          provider_turn_id,
          parent_item_id,
          ordinal,
          type,
          status,
          updated_at,
          payload_json,
          inline_work_output
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.runId},
          ${event.payload.nodeId},
          ${event.payload.providerThreadId},
          ${event.payload.providerTurnId},
          ${event.payload.parentItemId},
          ${event.payload.ordinal},
          ${event.payload.type},
          ${event.payload.status},
          ${updatedAt},
          ${payloadJson},
          ${event.payload.type === "dynamic_tool" && isInlineWorkOutput(payloadJson) ? 1 : 0}
        )
        ON CONFLICT(turn_item_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          node_id = excluded.node_id,
          provider_thread_id = excluded.provider_thread_id,
          provider_turn_id = excluded.provider_turn_id,
          parent_item_id = excluded.parent_item_id,
          ordinal = excluded.ordinal,
          type = excluded.type,
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json,
          inline_work_output = excluded.inline_work_output
      `;
      return;
    }
    case "checkpoint-scope.created": {
      const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_checkpoint_scopes (
          scope_id,
          thread_id,
          run_id,
          node_id,
          provider_thread_id,
          kind,
          ordinal_within_parent,
          advances_app_run_count,
          created_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.runId},
          ${event.payload.nodeId},
          ${event.payload.providerThreadId},
          ${event.payload.kind},
          ${event.payload.ordinalWithinParent},
          ${booleanInt(event.payload.advancesAppRunCount)},
          ${DateTime.formatIso(event.payload.createdAt)},
          ${payloadJson}
        )
        ON CONFLICT(scope_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          run_id = excluded.run_id,
          node_id = excluded.node_id,
          provider_thread_id = excluded.provider_thread_id,
          kind = excluded.kind,
          ordinal_within_parent = excluded.ordinal_within_parent,
          advances_app_run_count = excluded.advances_app_run_count,
          created_at = excluded.created_at,
          payload_json = excluded.payload_json
      `;
      return;
    }
    case "checkpoint.captured": {
      const payloadJson = yield* encodeCheckpointPayload(boundCheckpoint(event.payload));
      yield* sql`
        INSERT INTO orchestration_v2_projection_checkpoints (
          checkpoint_id,
          thread_id,
          scope_id,
          run_id,
          node_id,
          ordinal_within_scope,
          app_run_ordinal,
          status,
          captured_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.scopeId},
          ${event.payload.runId},
          ${event.payload.nodeId},
          ${event.payload.ordinalWithinScope},
          ${event.payload.appRunOrdinal},
          ${event.payload.status},
          ${DateTime.formatIso(event.payload.capturedAt)},
          ${payloadJson}
        )
        ON CONFLICT(checkpoint_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          scope_id = excluded.scope_id,
          run_id = excluded.run_id,
          node_id = excluded.node_id,
          ordinal_within_scope = excluded.ordinal_within_scope,
          app_run_ordinal = excluded.app_run_ordinal,
          status = excluded.status,
          captured_at = excluded.captured_at,
          payload_json = excluded.payload_json
      `;
      return;
    }
    case "checkpoint.rollback-requested":
      return;
    case "context-handoff.updated": {
      const payloadJson = yield* encodeContextHandoffPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_context_handoffs (
          context_handoff_id,
          thread_id,
          target_run_id,
          to_provider_thread_id,
          strategy,
          status,
          updated_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.targetRunId},
          ${event.payload.toProviderThreadId},
          ${event.payload.strategy},
          ${event.payload.status},
          ${DateTime.formatIso(event.payload.updatedAt)},
          ${payloadJson}
        )
        ON CONFLICT(context_handoff_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          target_run_id = excluded.target_run_id,
          to_provider_thread_id = excluded.to_provider_thread_id,
          strategy = excluded.strategy,
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `;
      return;
    }
    case "context-transfer.created":
    case "context-transfer.updated": {
      const payloadJson = yield* encodeContextTransferPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id,
          source_thread_id,
          target_thread_id,
          target_run_id,
          type,
          status,
          updated_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.sourceThreadId},
          ${event.payload.targetThreadId},
          ${event.payload.targetRunId},
          ${event.payload.type},
          ${event.payload.status},
          ${DateTime.formatIso(event.payload.updatedAt)},
          ${payloadJson}
        )
        ON CONFLICT(context_transfer_id)
        DO UPDATE SET
          source_thread_id = excluded.source_thread_id,
          target_thread_id = excluded.target_thread_id,
          target_run_id = excluded.target_run_id,
          type = excluded.type,
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `;
      return;
    }
  }
});
