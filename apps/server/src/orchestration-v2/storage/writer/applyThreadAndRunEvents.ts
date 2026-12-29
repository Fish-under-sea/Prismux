import {
  applyOrchestrationV2ThreadVisit,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { applyThreadPullRequestLinkUpdate } from "../../../sourceControl/threadPullRequests.ts";
import type { ProjectionStoreV2Shape } from "../ProjectionContracts.ts";
import {
  encodeRestartCancelledBackgroundWork,
  encodeRunOutput,
  encodeRunPayload,
  encodeThreadPayload,
} from "../ProjectionSchemaCodecs.ts";
import {
  formatOptionalTimestamp,
  keepRecordedRunField,
  keepRecordedRunOutput,
} from "./writerHelpers.ts";

export type ThreadAndRunEvent = Extract<
  OrchestrationV2DomainEvent,
  {
    readonly type:
      | "thread.pull-request-link-updated"
      | "thread.visit-recorded"
      | "thread.created"
      | "thread.archived"
      | "thread.unarchived"
      | "thread.deleted"
      | "thread.settled"
      | "thread.unsettled"
      | "thread.snoozed"
      | "thread.unsnoozed"
      | "thread.auto-settle-set"
      | "thread.pinned"
      | "thread.unpinned"
      | "thread.pin-reordered"
      | "thread.active-reordered"
      | "thread.tags-updated"
      | "thread.visited"
      | "thread.marked-unread"
      | "thread.metadata-updated"
      | "thread.pull-request-synced"
      | "thread.issue-synced"
      | "thread.runtime-mode-updated"
      | "thread.interaction-mode-updated"
      | "thread.model-selection-updated"
      | "thread.provider-switched"
      | "thread.guest-share-updated"
      | "run.created"
      | "run.updated"
      | "run.background-work-cancelled"
      | "run.output-submitted";
  }
>;

const upsertThreadRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: OrchestrationV2AppThread,
) {
  const payloadJson = yield* encodeThreadPayload(thread);
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      workspace_id,
      title,
      default_provider,
      provider_instance_id,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    )
    VALUES (
      ${thread.id},
      ${thread.projectId},
      ${thread.workspaceId ?? null},
      ${thread.title},
      ${thread.providerInstanceId},
      ${thread.providerInstanceId},
      ${thread.runtimeMode},
      ${thread.interactionMode},
      ${thread.activeProviderThreadId},
      ${DateTime.formatIso(thread.createdAt)},
      ${DateTime.formatIso(thread.updatedAt)},
      ${formatOptionalTimestamp(thread.archivedAt)},
      ${formatOptionalTimestamp(thread.deletedAt)},
      ${payloadJson}
    )
    ON CONFLICT(thread_id)
    DO UPDATE SET
      project_id = excluded.project_id,
      workspace_id = excluded.workspace_id,
      title = excluded.title,
      default_provider = excluded.default_provider,
      provider_instance_id = excluded.provider_instance_id,
      runtime_mode = excluded.runtime_mode,
      interaction_mode = excluded.interaction_mode,
      active_provider_thread_id = excluded.active_provider_thread_id,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      archived_at = excluded.archived_at,
      deleted_at = excluded.deleted_at,
      payload_json = excluded.payload_json
  `;
});

export const applyThreadAndRunEvent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  getThread: ProjectionStoreV2Shape["getThread"],
  event: ThreadAndRunEvent,
) {
  switch (event.type) {
    case "thread.pull-request-link-updated": {
      const thread = yield* getThread(event.threadId);
      yield* upsertThreadRow(sql, applyThreadPullRequestLinkUpdate(thread, event.payload));
      return;
    }
    case "thread.visit-recorded": {
      const thread = yield* getThread(event.threadId);
      yield* upsertThreadRow(sql, applyOrchestrationV2ThreadVisit(thread, event.payload));
      return;
    }
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.visited":
    case "thread.marked-unread":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated": {
      yield* upsertThreadRow(sql, event.payload);
      return;
    }
    case "run.created":
    case "run.updated": {
      const payloadJson = yield* encodeRunPayload(event.payload);
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id,
          thread_id,
          ordinal,
          provider,
          provider_instance_id,
          provider_thread_id,
          status,
          requested_at,
          completed_at,
          payload_json
        )
        VALUES (
          ${event.payload.id},
          ${event.payload.threadId},
          ${event.payload.ordinal},
          ${event.payload.providerInstanceId},
          ${event.payload.providerInstanceId},
          ${event.payload.providerThreadId},
          ${event.payload.status},
          ${DateTime.formatIso(event.payload.requestedAt)},
          ${formatOptionalTimestamp(event.payload.completedAt)},
          ${payloadJson}
        )
        ON CONFLICT(run_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          ordinal = excluded.ordinal,
          provider = excluded.provider,
          provider_instance_id = excluded.provider_instance_id,
          provider_thread_id = excluded.provider_thread_id,
          status = excluded.status,
          requested_at = excluded.requested_at,
          completed_at = excluded.completed_at,
          payload_json = ${keepRecordedRunOutput(
            sql,
            keepRecordedRunField(
              sql,
              keepRecordedRunField(sql, sql`excluded.payload_json`, "$.delegatedCompletion"),
              "$.restartCancelledBackgroundWork",
            ),
          )}
      `;
      return;
    }
    case "run.background-work-cancelled": {
      // 仅局部更新该字段，避免覆盖并发的生命周期写入。
      const workJson = yield* encodeRestartCancelledBackgroundWork(
        event.payload.restartCancelledBackgroundWork,
      );
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(
          payload_json,
          '$.restartCancelledBackgroundWork',
          json(${workJson})
        )
        WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
      `;
      return;
    }
    case "run.output-submitted": {
      // 仅局部更新该字段，避免覆盖并发的生命周期写入。
      const outputJson = yield* encodeRunOutput(event.payload.output);
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.output', json(${outputJson}))
        WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
      `;
      return;
    }
  }
});
