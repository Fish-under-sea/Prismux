import { OrchestratorMcpFailure } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as ChiefCompletionBridge from "../../../chief/ChiefCompletionBridge.ts";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChiefChannelToolkit } from "./tools.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const assertChiefSupervisorScope = Effect.fn("mcp.chief.assertSupervisorScope")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    scope.chiefEnabled === false ||
    scope.isChiefWorkspace !== true ||
    scope.thread === undefined ||
    scope.thread.subagent === true
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        scope.chiefEnabled === false
          ? "Chief Secretary subsystem is disabled; Chief channel tools are blocked."
          : "Chief channel tools are restricted strictly to the non-subagent Chief Secretary main thread.",
    });
  }
  return scope;
});

const requireDaemonClient = Effect.fn("mcp.chief.requireDaemonClient")(function* () {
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
    readonly getOwnerDaemonJson: NonNullable<
      MemoryDaemonClient.MemoryDaemonClientService["getOwnerDaemonJson"]
    >;
  };
});

export const layer = McpToolAccess.toLayer(ChiefChannelToolkit, {
  prismux_chief_reply_channel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const attachments = input.attachments ?? [];
      const voiceText = input.voiceText?.trim() ?? "";
      const isQqChannel = input.channel === "qq_private" || input.channel === "qq_group";
      const message =
        input.message?.trim() ||
        (input.voice === true && voiceText.length > 0
          ? voiceText
          : !isQqChannel && attachments.length > 0
            ? `已附上 ${attachments.length} 个文件，请查收。`
            : "");
      if (message.length === 0 && attachments.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            'Either "message", "voiceText" (with voice=true), or non-empty "attachments" is required.',
        });
      }
      if (input.channel === "qq_group") {
        const cleanGroupId = input.groupId?.trim() ?? "";
        if (!/^\d{5,15}$/.test(cleanGroupId)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: 'Field "groupId" (5-15 digits) is required when channel is "qq_group".',
          });
        }
      }
      const daemon = yield* requireDaemonClient();
      const res = yield* daemon.postOwnerDaemonJson(
        "/v1/chief/outbound",
        {
          channel: input.channel,
          ...(input.groupId !== undefined ? { groupId: input.groupId.trim() } : {}),
          message,
          ...(input.voice !== undefined ? { voice: input.voice } : {}),
          ...(voiceText.length > 0 ? { voiceText } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
          ...(input.forwardTitle !== undefined ? { forwardTitle: input.forwardTitle } : {}),
          ...(input.replyToMessageId !== undefined
            ? { replyToMessageId: input.replyToMessageId }
            : {}),
          ...(input.atUserId !== undefined ? { atUserId: input.atUserId } : {}),
          ...(input.recipient !== undefined ? { recipient: input.recipient } : {}),
          ...(input.subject !== undefined ? { subject: input.subject } : {}),
          ...(input.inReplyTo !== undefined ? { inReplyTo: input.inReplyTo } : {}),
          ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
        },
        {
          timeoutMs:
            attachments.length > 0 || input.deliveryMode === "forward" || input.voice === true
              ? 25_000
              : 10_000,
        },
      );
      const data = isRecord(res.data) ? res.data : {};
      if (!res.ok) {
        const errDetail =
          typeof data["error"] === "string"
            ? data["error"]
            : isRecord(data["error"]) && typeof data["error"]["message"] === "string"
              ? data["error"]["message"]
              : `Daemon outbound delivery failed (HTTP ${res.status || "unreachable"}).`;
        return {
          delivered: false,
          channel: input.channel,
          detail: errDetail,
        };
      }
      return {
        delivered: data["delivered"] !== false,
        channel: input.channel,
        detail:
          typeof data["detail"] === "string"
            ? data["detail"]
            : input.channel === "qq_private"
              ? "已推送至主人 QQ 私聊。"
              : input.channel === "qq_group"
                ? `已发送至授权 QQ 群 ${input.groupId ?? ""}。`
                : "已通过邮件回复主人。",
      };
    }),
  ),

  prismux_chief_check_email: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const daemon = yield* requireDaemonClient();
      const res = yield* daemon.postOwnerDaemonJson(
        "/v1/chief/email-check",
        {
          triggerPoll: input.triggerPoll === true,
          limit: input.limit ?? 10,
        },
        { timeoutMs: 10_000 },
      );
      const data = isRecord(res.data) ? res.data : {};
      if (!res.ok) {
        return {
          available: false,
          polled: false,
          intakeMode: "unknown",
          recentEmails: [],
          summary:
            typeof data["error"] === "string"
              ? data["error"]
              : "无法读取邮箱状态（请确认已启用邮箱通道）。",
        };
      }
      const rawEmails = Array.isArray(data["recentEmails"]) ? data["recentEmails"] : [];
      const recentEmails = rawEmails
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .map((item) => ({
          messageId: String(item["messageId"] ?? ""),
          from: String(item["from"] ?? ""),
          subject: String(item["subject"] ?? ""),
          receivedAt: String(item["receivedAt"] ?? ""),
          snippet: String(item["snippet"] ?? ""),
          status: String(item["status"] ?? "received"),
        }));
      return {
        available: data["available"] !== false,
        polled: data["polled"] === true,
        intakeMode: typeof data["intakeMode"] === "string" ? data["intakeMode"] : "unified_chief",
        recentEmails,
        summary:
          typeof data["summary"] === "string"
            ? data["summary"]
            : `共检索到 ${recentEmails.length} 封最近白名单邮件。`,
      };
    }),
  ),

  prismux_chief_enqueue_overnight_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const daemon = yield* requireDaemonClient();
      const scheduleKind = input.scheduleKind ?? "once";
      const source = input.source ?? (input.sourceMessageId ? "chief_email" : "chief_chat");
      const res = yield* daemon.postOwnerDaemonJson(
        "/v1/overnight/tasks",
        {
          title: input.title,
          prompt: input.prompt,
          ...(input.workspaceDir !== undefined ? { workspaceDir: input.workspaceDir } : {}),
          ...(input.provider !== undefined ? { provider: input.provider } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}),
          triggerMode: "scheduled",
          scheduleKind,
          source,
          ...(input.sourceMessageId !== undefined
            ? { sourceMessageId: input.sourceMessageId }
            : {}),
          sendEmailReport: input.sendEmailReport !== false,
          ...(input.reportRecipient !== undefined
            ? { reportRecipient: input.reportRecipient }
            : {}),
          enabled: true,
        },
        { timeoutMs: 10_000 },
      );
      const data = isRecord(res.data) ? res.data : {};
      if (!res.ok) {
        const errMsg =
          typeof data["error"] === "string"
            ? data["error"]
            : isRecord(data["error"]) && typeof data["error"]["message"] === "string"
              ? data["error"]["message"]
              : `写入夜间工场队列失败（HTTP ${res.status || "unreachable"}）。`;
        return {
          queued: false,
          title: input.title,
          scheduleKind,
          detail: errMsg,
        };
      }
      const taskObj = isRecord(data["task"]) ? data["task"] : {};
      const taskId = typeof taskObj["id"] === "string" ? taskObj["id"] : undefined;
      const deduplicated = data["deduplicated"] === true;
      return {
        queued: true,
        ...(deduplicated ? { deduplicated: true } : {}),
        ...(taskId ? { taskId } : {}),
        title: typeof taskObj["title"] === "string" ? taskObj["title"] : input.title,
        scheduleKind,
        detail: deduplicated
          ? `该邮件对应的夜间工场任务已存在队列中（${taskId ?? input.title}），已跳过重复入队。`
          : `已存入夜间工场队列（任务 ID：${taskId ?? "-"}，${scheduleKind === "once" ? "单次夜间执行" : "夜间窗口周期执行"}），到达夜间执行窗口后将自动在隔离 Worktree 中运行并回发早报。`,
      };
    }),
  ),

  prismux_chief_list_overnight_tasks: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const daemon = yield* requireDaemonClient();
      const [tasksRes, configRes] = yield* Effect.all([
        daemon.getOwnerDaemonJson("/v1/overnight/tasks", { timeoutMs: 8_000 }),
        daemon.getOwnerDaemonJson("/v1/overnight/config", { timeoutMs: 8_000 }),
      ]);
      const tasksData = isRecord(tasksRes.data) ? tasksRes.data : {};
      const configData = isRecord(configRes.data) ? configRes.data : {};
      const cfg = isRecord(configData["config"]) ? configData["config"] : {};
      const strategy = isRecord(cfg["strategy"]) ? cfg["strategy"] : {};
      const factoryEnabled = cfg["enabled"] === true;
      const startHour =
        typeof strategy["windowStartHour"] === "number" ? strategy["windowStartHour"] : 23;
      const endHour = typeof strategy["windowEndHour"] === "number" ? strategy["windowEndHour"] : 7;
      const windowLabel =
        strategy["allowAllDayExecution"] === true
          ? "全天可执行"
          : `${String(startHour).padStart(2, "0")}:00–${String(endHour).padStart(2, "0")}:00`;
      if (!tasksRes.ok) {
        return {
          available: false,
          factoryEnabled,
          windowLabel,
          tasks: [],
          summary: "暂时无法读取夜间工场任务队列。",
        };
      }
      const limit = input.limit ?? 20;
      const rawTasks = Array.isArray(tasksData["tasks"]) ? tasksData["tasks"] : [];
      const tasks = rawTasks
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .slice(0, limit)
        .map((item) => ({
          id: String(item["id"] ?? ""),
          title: String(item["title"] ?? ""),
          workspaceDir: String(item["workspaceDir"] ?? ""),
          provider: String(item["provider"] ?? ""),
          enabled: item["enabled"] !== false,
          triggerMode: String(item["triggerMode"] ?? "scheduled"),
          scheduleKind: String(item["scheduleKind"] ?? "once"),
          source: String(item["source"] ?? "manual"),
          lastRunStatus: typeof item["lastRunStatus"] === "string" ? item["lastRunStatus"] : null,
        }));
      const enabledCount = tasks.filter((t) => t.enabled).length;
      return {
        available: true,
        factoryEnabled,
        windowLabel,
        tasks,
        summary: `夜间工场当前${factoryEnabled ? "已开启" : "未开启"}（执行窗口：${windowLabel}），队列中共 ${tasks.length} 项任务（${enabledCount} 项待执行）。`,
      };
    }),
  ),

  prismux_chief_group_announce: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const daemon = yield* requireDaemonClient();
      const cleanGroupId = input.groupId.trim();
      if (!/^\d{5,15}$/.test(cleanGroupId)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Invalid QQ groupId "${cleanGroupId}". Expected 5-15 digits.`,
        });
      }
      const res = yield* daemon.postOwnerDaemonJson(
        `/v1/chief/qq-groups/${encodeURIComponent(cleanGroupId)}/announce`,
        {
          ...(input.title !== undefined ? { title: input.title } : {}),
          content: input.content,
          preferQqNotice: input.preferQqNotice !== false,
          createdBy: "chief_secretary",
        },
        { timeoutMs: 10_000 },
      );
      const data = isRecord(res.data) ? res.data : {};
      if (!res.ok) {
        return {
          published: false,
          groupId: cleanGroupId,
          mode: "failed",
          detail:
            typeof data["error"] === "string"
              ? data["error"]
              : `群公告发布失败（HTTP ${res.status || "unreachable"}）。`,
        };
      }
      return {
        published: data["published"] !== false,
        groupId: cleanGroupId,
        mode: typeof data["mode"] === "string" ? data["mode"] : "local_only",
        detail:
          typeof data["detail"] === "string" ? data["detail"] : "已向授权 QQ 群写入并播报公告。",
      };
    }),
  ),

  prismux_chief_publish_public_status: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const bridge = yield* ChiefCompletionBridge.ChiefCompletionBridge;
      const entry = yield* bridge.publishPublicStatus({
        id: input.id,
        title: input.title,
        stage: input.stage,
        status: input.status,
        publishedByOwner: true,
      });
      return {
        id: entry.id,
        title: entry.title,
        stage: entry.stage,
        status: entry.status,
        updatedAt: entry.updatedAt,
      };
    }),
  ),

  prismux_chief_qq_action: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* assertChiefSupervisorScope();
      const daemon = yield* requireDaemonClient();
      const res = yield* daemon.postOwnerDaemonJson(
        "/v1/chief/qq-action",
        {
          action: input.action,
          ...(input.groupId !== undefined ? { groupId: input.groupId.trim() } : {}),
          ...(input.userId !== undefined ? { userId: input.userId.trim() } : {}),
          ...(input.messageId !== undefined ? { messageId: input.messageId.trim() } : {}),
          ...(input.forwardId !== undefined ? { forwardId: input.forwardId.trim() } : {}),
          ...(input.count !== undefined ? { count: input.count } : {}),
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.filePath !== undefined ? { filePath: input.filePath } : {}),
          ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
          ...(input.emojiId !== undefined ? { emojiId: input.emojiId } : {}),
          ...(input.durationSeconds !== undefined
            ? { durationSeconds: input.durationSeconds }
            : {}),
          ...(input.enable !== undefined ? { enable: input.enable } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.nodes !== undefined ? { nodes: input.nodes } : {}),
        },
        {
          timeoutMs:
            input.action === "upload_group_file" || input.action === "send_forward_msg"
              ? 25_000
              : 12_000,
        },
      );
      const data = isRecord(res.data) ? res.data : {};
      const ok = res.ok && data["ok"] !== false;
      const unsupported = data["unsupported"] === true || res.status === 501;
      const detail = ok
        ? `QQ 原生动作 ${input.action} 执行成功。`
        : typeof data["error"] === "string"
          ? data["error"]
          : isRecord(data["error"]) && typeof data["error"]["message"] === "string"
            ? data["error"]["message"]
            : `QQ 原生动作 ${input.action} 执行失败（HTTP ${res.status || "unreachable"}）。`;
      return {
        ok,
        action: input.action,
        ...(unsupported ? { unsupported: true } : {}),
        ...(data["data"] !== undefined ? { data: data["data"] } : {}),
        detail,
      };
    }),
  ),
});
