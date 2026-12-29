import type { OrchestrationV2DomainEvent, ThreadId } from "@prismux/core-contracts";
import { MCP_APP_LEGACY_OUTPUT_KEY, MCP_APP_OUTPUT_KEY } from "@prismux/core-shared/mcpApp";
import * as DateTime from "effect/DateTime";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { ProviderBatchProjection } from "../ProjectionBatchState.ts";

/** 这些事件会直接重写线程行，因此不需要在末尾再追加 `updated_at` 触碰。 */
export const THREAD_NON_TOUCH_EVENT_TYPES: ReadonlySet<OrchestrationV2DomainEvent["type"]> =
  new Set<OrchestrationV2DomainEvent["type"]>([
    "thread.created",
    "thread.archived",
    "thread.unarchived",
    "thread.deleted",
    "thread.settled",
    "thread.unsettled",
    "thread.snoozed",
    "thread.unsnoozed",
    "thread.auto-settle-set",
    "thread.pinned",
    "thread.unpinned",
    "thread.pin-reordered",
    "thread.active-reordered",
    "thread.tags-updated",
    "thread.visited",
    "thread.visit-recorded",
    "thread.marked-unread",
    "thread.metadata-updated",
    "thread.pull-request-synced",
    "thread.issue-synced",
    "thread.pull-request-link-updated",
    "thread.runtime-mode-updated",
    "thread.interaction-mode-updated",
    "thread.model-selection-updated",
    "thread.provider-switched",
    "thread.guest-share-updated",
  ]);

export function formatOptionalTimestamp(value: DateTime.Utc | null | undefined): string | null {
  return value == null ? null : DateTime.formatIso(value);
}

// 客户端内联渲染的动态工具输出（HTML、MCP 应用、查看图片、委派任务、发送给用户的消息），
// 对应工作分组不参与延后折叠；与迁移 095 的 LIKE 回填口径一致。
const INLINE_WORK_OUTPUT = new RegExp(
  `htmlRender|${MCP_APP_OUTPUT_KEY}|${MCP_APP_LEGACY_OUTPUT_KEY}|"viewedImagePath"|sentMessage`,
  "i",
);
const TOOL_NAME_PREFIX = /"toolName":"/i;
const INLINE_TOOL_NAME = /(?:delegate.task|send.to.user)"/is;

export const isInlineWorkOutput = (payloadJson: string): boolean => {
  if (INLINE_WORK_OUTPUT.test(payloadJson)) return true;
  const toolName = TOOL_NAME_PREFIX.exec(payloadJson);
  return (
    toolName !== null &&
    INLINE_TOOL_NAME.test(payloadJson.slice(toolName.index + toolName[0].length))
  );
};

export const keepRecordedRunField = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  path: string,
) => sql`
  CASE
    WHEN json_type(excluded.payload_json, ${path}) IS NULL
      AND json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
    THEN json_set(
      ${payload},
      ${path},
      json_extract(orchestration_v2_projection_runs.payload_json, ${path})
    )
    ELSE ${payload}
  END
`;

export const keepRecordedRunOutput = (sql: SqlClient.SqlClient, payload: Statement.Fragment) => sql`
  CASE
    WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.output') IS NOT NULL
    THEN json_set(
      ${payload},
      '$.output',
      json_extract(orchestration_v2_projection_runs.payload_json, '$.output')
    )
    ELSE ${payload}
  END
`;

export interface WriterEventContext {
  readonly sql: SqlClient.SqlClient;
  readonly batch: ProviderBatchProjection | undefined;
  readonly invalidate: (threadId: ThreadId) => void;
}
