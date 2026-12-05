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
  "prismux_chief_group_announce",
  "prismux_chief_publish_public_status",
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
    "Send an owner-scoped progress update, completion report, or local file/image attachments (up to 8 files) back to the owner's QQ DM or whitelisted email.",
  parameters: Schema.Struct({
    channel: Schema.Literals(["qq_private", "email"]),
    message: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4_000))),
    attachments: Schema.optional(
      Schema.Array(OutboundFileAttachmentSchema).check(Schema.isMaxLength(8)),
    ),
    recipient: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
    subject: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    inReplyTo: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    correlationId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  }),
  success: Schema.Struct({
    delivered: Schema.Boolean,
    channel: Schema.Literals(["qq_private", "email"]),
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

export const ChiefChannelToolkit = Toolkit.make(
  ChiefReplyChannelTool,
  ChiefCheckEmailTool,
  ChiefGroupAnnounceTool,
  ChiefPublishPublicStatusTool,
);
