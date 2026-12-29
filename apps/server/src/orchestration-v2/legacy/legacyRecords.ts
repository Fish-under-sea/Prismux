import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../../sourceControl/threadPullRequests.ts";
import {
  ChatAttachment,
  OrchestrationMessageContext,
  DEFAULT_MODEL,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationV2AppThread,
  OrchestrationV2AppThreadJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  TurnItemId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** 旧会话只在导入时转换成 V2 事件。预览、完整历史和重试共用同一组稳定标识。 */
export const IMPORT_EVENT_PREFIX = "migration:v1";
export const importedMessageEventId = (messageId: string) =>
  EventId.make(`${IMPORT_EVENT_PREFIX}:message:${messageId}`);
export const importedTurnItemId = (messageId: string) =>
  TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${messageId}`);

export interface LegacyThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly model_selection_json: string | null;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly branch: string | null;
  readonly worktree_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly settled_override: string | null;
  readonly settled_at: string | null;
  readonly unsettled_at: string | null;
  readonly snoozed_until: string | null;
  readonly snoozed_at: string | null;
  readonly pinned_at: string | null;
  readonly auto_settle_disabled_at: string | null;
  readonly pin_order_key: string | null;
  readonly pull_requests_json: string;
  readonly linked_pull_request_json: string | null;
  readonly branch_pull_request_json: string | null;
  readonly active_order_key: string | null;
  readonly deleted_at: string | null;
}

export interface LegacyRepairRow extends LegacyThreadRow {
  readonly payload_json: string;
}

export interface LegacyMessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachments_json: string | null;
  readonly context_json?: string | null;
  readonly is_streaming: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly ordinal: number;
}

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeAttachments = Schema.decodeUnknownOption(Schema.Array(ChatAttachment));
const decodePullRequests = Schema.decodeUnknownOption(Schema.Array(ThreadPullRequestLink));
const decodeLinkedPullRequest = Schema.decodeUnknownOption(ThreadLinkedPullRequest);
const decodeStoredThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeMessageContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function modelSelectionFor(row: LegacyThreadRow) {
  const decoded =
    row.model_selection_json === null
      ? Option.none()
      : decodeModelSelection(parseJson(row.model_selection_json));
  return Option.getOrElse(decoded, () => ({
    instanceId: ProviderInstanceId.make("codex"),
    model: DEFAULT_MODEL,
  }));
}

function attachmentsFor(row: LegacyMessageRow) {
  if (row.attachments_json === null) return [];
  return Option.getOrElse(decodeAttachments(parseJson(row.attachments_json)), () => []);
}

function contextFor(row: LegacyMessageRow) {
  if (!row.context_json) return undefined;
  return Option.getOrUndefined(decodeMessageContext(parseJson(row.context_json)));
}

function linkedPullRequestFor(row: LegacyThreadRow) {
  if (row.linked_pull_request_json === null) return null;
  return Option.getOrNull(decodeLinkedPullRequest(parseJson(row.linked_pull_request_json)));
}

function branchPullRequestFor(row: LegacyThreadRow) {
  if (row.branch_pull_request_json === null) return null;
  return Option.getOrNull(decodeLinkedPullRequest(parseJson(row.branch_pull_request_json)));
}

function runtimeModeFor(value: string): OrchestrationV2AppThread["runtimeMode"] {
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function interactionModeFor(value: string): OrchestrationV2AppThread["interactionMode"] {
  return value === "plan" ? "plan" : "default";
}

function settledOverrideFor(value: string | null): OrchestrationV2AppThread["settledOverride"] {
  return value === "settled" || value === "active" ? value : null;
}

// 旧表可能含有无法解析的时间戳，改用备用时间以免中断整个导入。
function dateTimeOr(value: string | null, fallback: DateTime.Utc): DateTime.Utc {
  return value === null ? fallback : Option.getOrElse(DateTime.make(value), () => fallback);
}

// 即使标记时间损坏也保留该标记，避免意外恢复已归档或已删除的线程。
function nullableDateTime(value: string | null, fallback: DateTime.Utc): DateTime.Utc | null {
  return value === null ? null : dateTimeOr(value, fallback);
}

export function importedThread(
  row: LegacyThreadRow,
  importedAt: DateTime.Utc,
): OrchestrationV2AppThread {
  const createdAt = dateTimeOr(row.created_at, dateTimeOr(row.updated_at, importedAt));
  const updatedAt = dateTimeOr(row.updated_at, createdAt);
  const threadId = ThreadId.make(row.thread_id);
  const modelSelection = modelSelectionFor(row);
  const branch = row.branch?.trim() || null;
  const worktreePath = row.worktree_path?.trim() || null;
  const pullRequests = Option.getOrElse(
    decodePullRequests(parseJson(row.pull_requests_json)),
    () => [],
  );
  const linkedPullRequest = linkedPullRequestFor(row);
  const legacyLink = threadPullRequestsOf({ linkedPullRequest })[0];
  const importedPullRequests =
    legacyLink !== undefined &&
    !pullRequests.some((link) => threadPullRequestKeysEqual(link, legacyLink))
      ? [...pullRequests, legacyLink]
      : pullRequests;
  return {
    createdBy: "system",
    creationSource: "server",
    id: threadId,
    projectId: ProjectId.make(row.project_id),
    title: row.title.trim() === "" ? "Untitled thread" : row.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: runtimeModeFor(row.runtime_mode),
    interactionMode: interactionModeFor(row.interaction_mode),
    branch,
    worktreePath,
    linkedPullRequest,
    pullRequests: importedPullRequests,
    branchPullRequest: branchPullRequestFor(row),
    activeOrderKey: row.active_order_key?.trim() || null,
    activeProviderThreadId: null,
    historyOrigin: "v1_import",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt,
    updatedAt,
    archivedAt: nullableDateTime(row.archived_at, updatedAt),
    settledOverride: settledOverrideFor(row.settled_override),
    settledAt: nullableDateTime(row.settled_at, updatedAt),
    unsettledAt: nullableDateTime(row.unsettled_at, updatedAt),
    snoozedUntil: nullableDateTime(row.snoozed_until, updatedAt),
    snoozedAt: nullableDateTime(row.snoozed_at, updatedAt),
    pinnedAt: nullableDateTime(row.pinned_at, updatedAt),
    autoSettleDisabledAt: nullableDateTime(row.auto_settle_disabled_at, updatedAt),
    pinOrderKey: row.pin_order_key?.trim() || null,
    lastVisitedAt: null,
    deletedAt: nullableDateTime(row.deleted_at, updatedAt),
  };
}

/** 只修复旧版本缺失的字段，不能覆盖用户后来明确清空或修改的值。 */
export function repairImportedThread(
  row: LegacyRepairRow,
  now: DateTime.Utc,
): OrchestrationV2AppThread | undefined {
  const decoded = decodeStoredThread(row.payload_json);
  if (Option.isNone(decoded)) return undefined;
  const current = decoded.value;
  const legacy = importedThread(row, now);
  const legacyPullRequests = legacy.pullRequests ?? [];
  return {
    ...current,
    pinnedAt: current.pinnedAt === undefined ? legacy.pinnedAt : current.pinnedAt,
    autoSettleDisabledAt:
      current.autoSettleDisabledAt === undefined
        ? legacy.autoSettleDisabledAt
        : current.autoSettleDisabledAt,
    pinOrderKey: current.pinOrderKey === undefined ? legacy.pinOrderKey : current.pinOrderKey,
    snoozedUntil: current.snoozedUntil === undefined ? legacy.snoozedUntil : current.snoozedUntil,
    snoozedAt: current.snoozedAt === undefined ? legacy.snoozedAt : current.snoozedAt,
    unsettledAt: current.unsettledAt === undefined ? legacy.unsettledAt : current.unsettledAt,
    linkedPullRequest:
      current.linkedPullRequest === undefined
        ? legacy.linkedPullRequest
        : current.linkedPullRequest,
    pullRequests:
      current.pullRequests === undefined
        ? current.linkedPullRequest === null
          ? []
          : legacyPullRequests.length > 0
            ? legacyPullRequests
            : threadPullRequestsOf({
                linkedPullRequest:
                  current.linkedPullRequest === undefined
                    ? legacy.linkedPullRequest
                    : current.linkedPullRequest,
              })
        : current.pullRequests,
    branchPullRequest:
      current.branchPullRequest === undefined
        ? legacy.branchPullRequest
        : current.branchPullRequest,
    activeOrderKey:
      current.activeOrderKey === undefined ? legacy.activeOrderKey : current.activeOrderKey,
  };
}

export function messageEvents(
  row: LegacyMessageRow,
  importedAt: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const threadId = ThreadId.make(row.thread_id);
  const messageId = MessageId.make(row.message_id);
  const createdAt = dateTimeOr(row.created_at, dateTimeOr(row.updated_at, importedAt));
  const updatedAt = dateTimeOr(row.updated_at, createdAt);
  const attachments = attachmentsFor(row);
  const context = contextFor(row);
  const message: OrchestrationV2ConversationMessage = {
    createdBy: row.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId,
    runId: null,
    nodeId: null,
    role: row.role,
    text: row.text,
    ...(context !== undefined ? { context } : {}),
    attachments,
    streaming: false,
    createdAt,
    updatedAt,
  };
  const baseTurnItem = {
    id: importedTurnItemId(row.message_id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: row.ordinal,
    status: row.is_streaming === 1 ? ("interrupted" as const) : ("completed" as const),
    title: null,
    startedAt: createdAt,
    completedAt: updatedAt,
    updatedAt,
  };
  const turnItem: OrchestrationV2TurnItem =
    row.role === "user"
      ? {
          ...baseTurnItem,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: row.text,
          ...(context !== undefined ? { context } : {}),
          attachments,
        }
      : {
          ...baseTurnItem,
          type: "assistant_message",
          messageId,
          text: row.text,
          ...(context !== undefined ? { context } : {}),
          streaming: false,
        };
  return [
    {
      id: importedMessageEventId(row.message_id),
      type: "message.updated",
      threadId,
      occurredAt: updatedAt,
      payload: message,
    },
    {
      id: EventId.make(turnItem.id),
      type: "turn-item.updated",
      threadId,
      occurredAt: updatedAt,
      payload: turnItem,
    },
  ];
}
