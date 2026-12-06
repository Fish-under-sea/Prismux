import { OrchestratorMcpFailure } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { EmailToolkit } from "./tools.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const assertEmailMcpScope = Effect.fn("mcp.email.assertScope")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    scope.emailMcpEnabled !== true ||
    scope.thread === undefined ||
    scope.thread.subagent === true
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Email MCP tools require the Prismux Email channel to be enabled and cannot be called by delegated subagents.",
    });
  }
  return scope;
});

const requireDaemonClient = Effect.fn("mcp.email.requireDaemonClient")(function* () {
  const client = yield* MemoryDaemonClient.MemoryDaemonClient;
  if (!client.isConfigured() || client.postOwnerDaemonJson === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Prismux Daemon loopback bridge is not configured on this server.",
    });
  }
  return client as MemoryDaemonClient.MemoryDaemonClientService & {
    readonly postOwnerDaemonJson: NonNullable<
      MemoryDaemonClient.MemoryDaemonClientService["postOwnerDaemonJson"]
    >;
  };
});

export const layer = McpToolAccess.toLayer(EmailToolkit, {
  prismux_email_check: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertEmailMcpScope();
      const daemon = yield* requireDaemonClient();
      const res = yield* daemon.postOwnerDaemonJson(
        "/v1/overnight/email-check",
        {
          refresh: input.refresh !== false,
          limit: input.limit ?? 10,
        },
        { timeoutMs: 15_000 },
      );
      const data = isRecord(res.data) ? res.data : {};
      if (!res.ok) {
        return {
          available: false,
          refreshed: false,
          provider: "unknown",
          messages: [],
          summary:
            typeof data["error"] === "string"
              ? data["error"]
              : "无法读取邮箱（请确认已在 Prismux 邮箱管理中启用并完成配置）。",
        };
      }
      const rawMessages = Array.isArray(data["messages"]) ? data["messages"] : [];
      const messages = rawMessages
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .map((item) => ({
          messageId: String(item["messageId"] ?? ""),
          from: String(item["from"] ?? ""),
          subject: String(item["subject"] ?? ""),
          receivedAt: String(item["receivedAt"] ?? ""),
          snippet: String(item["snippet"] ?? ""),
          attachmentCount:
            typeof item["attachmentCount"] === "number" && Number.isFinite(item["attachmentCount"])
              ? item["attachmentCount"]
              : 0,
        }));
      return {
        available: data["available"] !== false,
        refreshed: data["refreshed"] === true,
        provider: typeof data["provider"] === "string" ? data["provider"] : "unknown",
        ...(typeof data["address"] === "string" && data["address"].trim().length > 0
          ? { address: data["address"].trim() }
          : {}),
        messages,
        summary:
          typeof data["summary"] === "string"
            ? data["summary"]
            : `共读取到 ${messages.length} 封邮件。`,
      };
    }),
  ),

  prismux_email_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertEmailMcpScope();
      const attachments = input.attachments ?? [];
      const daemon = yield* requireDaemonClient();
      const res = yield* daemon.postOwnerDaemonJson(
        "/v1/overnight/email-send",
        {
          ...(input.recipient !== undefined ? { recipient: input.recipient } : {}),
          subject: input.subject,
          text: input.text,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(input.inReplyTo !== undefined ? { inReplyTo: input.inReplyTo } : {}),
        },
        { timeoutMs: attachments.length > 0 ? 30_000 : 15_000 },
      );
      const data = isRecord(res.data) ? res.data : {};
      if (!res.ok) {
        const errDetail =
          typeof data["error"] === "string"
            ? data["error"]
            : isRecord(data["error"]) && typeof data["error"]["message"] === "string"
              ? data["error"]["message"]
              : `邮件发送失败（HTTP ${res.status || "unreachable"}）。`;
        return {
          delivered: false,
          detail: errDetail,
        };
      }
      return {
        delivered: data["delivered"] !== false,
        ...(typeof data["recipient"] === "string" && data["recipient"].trim().length > 0
          ? { recipient: data["recipient"].trim() }
          : {}),
        detail:
          typeof data["detail"] === "string" ? data["detail"] : "已通过配置的邮箱通道发送邮件。",
      };
    }),
  ),
});
