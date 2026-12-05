import {
  clampedPositiveInt,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const EMAIL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "prismux_email_check",
  "prismux_email_send",
]);

const sharedDependencies = [
  McpInvocationContext.McpInvocationContext,
  MemoryDaemonClient.MemoryDaemonClient,
  ThreadManagementService.ThreadManagementService,
] as const;

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDependencies],
};

export const EmailCheckTool = Tool.make("prismux_email_check", {
  ...shared,
  description:
    "Check recent emails from the configured Prismux mailbox (pure read-only mailbox check; works in regular conversations even when the Chief Secretary subsystem is disabled).",
  parameters: Schema.Struct({
    refresh: Schema.optional(Schema.Boolean),
    limit: Schema.optional(clampedPositiveInt(20)),
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    refreshed: Schema.Boolean,
    provider: Schema.String,
    address: Schema.optional(Schema.String),
    messages: Schema.Array(
      Schema.Struct({
        messageId: Schema.String,
        from: Schema.String,
        subject: Schema.String,
        receivedAt: Schema.String,
        snippet: Schema.String,
        attachmentCount: Schema.Number,
      }),
    ),
    summary: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.emailMcpOnly);

const OutboundEmailAttachmentSchema = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  mimeType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  kind: Schema.optional(Schema.Literals(["auto", "image", "file", "video", "audio"])),
});

export const EmailSendTool = Tool.make("prismux_email_send", {
  ...shared,
  description:
    "Send an email (optionally with up to 8 local file attachments) via the configured Prismux mailbox (works in regular conversations even when the Chief Secretary subsystem is disabled).",
  parameters: Schema.Struct({
    recipient: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
    subject: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
    attachments: Schema.optional(
      Schema.Array(OutboundEmailAttachmentSchema).check(Schema.isMaxLength(8)),
    ),
    inReplyTo: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  }),
  success: Schema.Struct({
    delivered: Schema.Boolean,
    recipient: Schema.optional(Schema.String),
    detail: Schema.String,
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.emailMcpOnly);

export const EmailToolkit = Toolkit.make(EmailCheckTool, EmailSendTool);
