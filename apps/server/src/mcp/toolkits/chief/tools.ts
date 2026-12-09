import {
  clampedPositiveInt,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ChiefCompletionBridge from "../../../chief/ChiefCompletionBridge.ts";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const CHIEF_CHANNEL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "prismux_chief_reply_channel",
  "prismux_chief_check_email",
  "prismux_chief_enqueue_overnight_task",
  "prismux_chief_list_overnight_tasks",
  "prismux_chief_group_announce",
  "prismux_chief_publish_public_status",
  "prismux_chief_qq_action",
]);

const sharedDependencies = [
  McpInvocationContext.McpInvocationContext,
  MemoryDaemonClient.MemoryDaemonClient,
  ChiefCompletionBridge.ChiefCompletionBridge,
  ThreadManagementService.ThreadManagementService,
] as const;

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDependencies],
};

const OutboundFileAttachmentSchema = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  mimeType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  kind: Schema.optional(Schema.Literals(["auto", "image", "file", "video", "audio"])),
});

export const ChiefReplyChannelTool = Tool.make("prismux_chief_reply_channel", {
  ...shared,
  description:
    "Send an owner-authorized reply, QQ native voice bubble via the user's configured QQ plugin TTS (`voice: true`), completion report, merged-forward chat record (`deliveryMode: 'forward'`), or non-sensitive local file/photo attachments (up to 8 files) to the owner's QQ DM, an authorized QQ group, or whitelisted email.",
  parameters: Schema.Struct({
    channel: Schema.Literals(["qq_private", "qq_group", "email"]),
    groupId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
    message: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8_000))),
    voice: Schema.optional(Schema.Boolean),
    voiceText: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(800))),
    attachments: Schema.optional(
      Schema.Array(OutboundFileAttachmentSchema).check(Schema.isMaxLength(8)),
    ),
    deliveryMode: Schema.optional(Schema.Literals(["auto", "text", "forward", "card"])),
    forwardTitle: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    replyToMessageId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    atUserId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
    recipient: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
    subject: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    inReplyTo: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    correlationId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  }),
  success: Schema.Struct({
    delivered: Schema.Boolean,
    channel: Schema.Literals(["qq_private", "qq_group", "email"]),
    detail: Schema.String,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

export const ChiefCheckEmailTool = Tool.make("prismux_chief_check_email", {
  ...shared,
  description:
    "Check recent whitelisted owner emails or trigger a fast non-blocking email inbox poll.",
  parameters: Schema.Struct({
    triggerPoll: Schema.optional(Schema.Boolean),
    limit: Schema.optional(clampedPositiveInt(20)),
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    polled: Schema.Boolean,
    intakeMode: Schema.String,
    recentEmails: Schema.Array(
      Schema.Struct({
        messageId: Schema.String,
        from: Schema.String,
        subject: Schema.String,
        receivedAt: Schema.String,
        snippet: Schema.String,
        status: Schema.String,
      }),
    ),
    summary: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

export const ChiefGroupAnnounceTool = Tool.make("prismux_chief_group_announce", {
  ...shared,
  description:
    "Publish an owner-authorized announcement to a whitelisted QQ group (falls back cleanly to group broadcast if NeroNet group-notice is disabled).",
  parameters: Schema.Struct({
    groupId: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    content: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
    preferQqNotice: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    published: Schema.Boolean,
    groupId: Schema.String,
    mode: Schema.String,
    detail: Schema.String,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

export const ChiefPublishPublicStatusTool = Tool.make("prismux_chief_publish_public_status", {
  ...shared,
  description:
    "Publish or update a sanitized public progress card that opt-in QQ groups may read without exposing private paths, code, or logs.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    stage: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    status: Schema.Literals(["queued", "running", "completed", "blocked"]),
  }),
  success: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    stage: Schema.String,
    status: Schema.Literals(["queued", "running", "completed", "blocked"]),
    updatedAt: Schema.Number,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

const QqForwardNodeSchema = Schema.Struct({
  senderName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  senderId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4_000))),
  imagePath: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
});

export const ChiefQqActionTool = Tool.make("prismux_chief_qq_action", {
  ...shared,
  description:
    "Execute an owner-authorized native OneBot v11 QQ action (fetch quoted/forwarded messages, group history, group/member/friend info, poke, emoji reaction, essence pin/unpin, recall, group file upload, merged forward chat record, or group moderation).",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "get_msg",
      "get_forward_msg",
      "get_group_msg_history",
      "get_group_info",
      "get_group_member_list",
      "get_group_member_info",
      "get_friend_list",
      "get_stranger_info",
      "delete_msg",
      "set_essence_msg",
      "delete_essence_msg",
      "send_poke",
      "set_msg_emoji_like",
      "set_group_card",
      "set_group_ban",
      "set_group_whole_ban",
      "upload_group_file",
      "send_forward_msg",
    ]),
    groupId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
    userId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
    messageId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    forwardId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    count: Schema.optional(clampedPositiveInt(50)),
    text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    filePath: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
    fileName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    emojiId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
    durationSeconds: Schema.optional(Schema.Number),
    enable: Schema.optional(Schema.Boolean),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    nodes: Schema.optional(Schema.Array(QqForwardNodeSchema).check(Schema.isMaxLength(25))),
  }),
  success: Schema.Struct({
    ok: Schema.Boolean,
    action: Schema.String,
    unsupported: Schema.optional(Schema.Boolean),
    data: Schema.optional(Schema.Unknown),
    detail: Schema.String,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

export const ChiefEnqueueOvernightTaskTool = Tool.make("prismux_chief_enqueue_overnight_task", {
  ...shared,
  description:
    "Enqueue an overnight/deferred coding or research task into the Prismux Nightly Factory queue (used when the owner sends an email or chat message requesting overnight/nighttime/scheduled-night execution, or tagged with #factory).",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
    workspaceDir: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
    provider: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    model: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    verifyCommand: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    scheduleKind: Schema.optional(Schema.Literals(["once", "recurring"])),
    source: Schema.optional(Schema.Literals(["chief_email", "chief_chat"])),
    sourceMessageId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    sendEmailReport: Schema.optional(Schema.Boolean),
    reportRecipient: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
  }),
  success: Schema.Struct({
    queued: Schema.Boolean,
    deduplicated: Schema.optional(Schema.Boolean),
    taskId: Schema.optional(Schema.String),
    title: Schema.String,
    scheduleKind: Schema.String,
    detail: Schema.String,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

export const ChiefListOvernightTasksTool = Tool.make("prismux_chief_list_overnight_tasks", {
  ...shared,
  description:
    "List tasks currently queued in Prismux Nightly Factory along with the factory enabled status and scheduled night window.",
  parameters: Schema.Struct({
    limit: Schema.optional(clampedPositiveInt(30)),
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    factoryEnabled: Schema.Boolean,
    windowLabel: Schema.String,
    tasks: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        workspaceDir: Schema.String,
        provider: Schema.String,
        enabled: Schema.Boolean,
        triggerMode: Schema.String,
        scheduleKind: Schema.String,
        source: Schema.String,
        lastRunStatus: Schema.NullOr(Schema.String),
      }),
    ),
    summary: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefWorkspaceOnly);

export const ChiefChannelToolkit = Toolkit.make(
  ChiefReplyChannelTool,
  ChiefCheckEmailTool,
  ChiefEnqueueOvernightTaskTool,
  ChiefListOvernightTasksTool,
  ChiefGroupAnnounceTool,
  ChiefPublishPublicStatusTool,
  ChiefQqActionTool,
);
