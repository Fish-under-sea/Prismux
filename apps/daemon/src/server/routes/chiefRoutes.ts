import {
  parseQqGroupScope,
  type CallerScope,
  type OutboundFileAttachment,
  type QqOutboundDeliveryMode,
} from "@prismux/protocol";
import { evaluateQqGroupComplianceSnapshot } from "../../chief/ChiefHeadlessRunner.js";
import type { ChiefSecretaryResponder } from "../../chief/ChiefSecretaryResponder.js";
import {
  OutboundAttachmentSecurityError,
  parseRawOutboundAttachments,
  validateOutboundAttachments,
} from "../../chief/OutboundAttachmentGuard.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import {
  type RouteHandler,
  isRecord,
  readJsonBody,
  writeJsonResponse,
  MAX_IMPORT_JSON_BODY_BYTES,
} from "./routeContext.js";
export const chiefRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/chief") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    writeJsonResponse(res, 200, ctx.businessService.getChiefStatus(trustedCallerScope));
    return true;
  }

  if ((method === "PUT" || method === "POST") && pathname === "/v1/chief/enabled") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to toggle /v1/chief/enabled.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    if (typeof body["enabled"] !== "boolean") {
      throw new BusinessRouteError(400, "INVALID_PARAMS", 'Field "enabled" (boolean) is required.');
    }
    const slot = ctx.chiefManager.setEnabled(body["enabled"]);
    ctx.onChiefEnabledChanged?.(slot.enabled !== false);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, {
      ok: true,
      enabled: slot.enabled !== false,
      slot,
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/switch") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const result = await ctx.businessService.switchChief(rawBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if ((method === "PUT" || method === "POST") && pathname === "/v1/chief/profile") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const result = await ctx.businessService.updateChiefProfile(rawBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/agents-md") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const result = ctx.businessService.getChiefAgentsMd(trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "PUT" && pathname === "/v1/chief/agents-md") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const result = ctx.businessService.saveChiefAgentsMd(rawBody, trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/reply") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.chiefResponder) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Chief Secretary responder is not configured.",
      );
    }
    const rawBody = await readJsonBody(req, MAX_IMPORT_JSON_BODY_BYTES);
    const body =
      typeof rawBody === "object" && rawBody !== null && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    if (!ctx.chiefManager.isEnabled()) {
      writeJsonResponse(res, 409, {
        ok: false,
        reply: "",
        error: "CHIEF_DISABLED: 主秘书功能已关闭。",
      });
      return true;
    }
    const requestedScope =
      typeof body["callerScope"] === "string" ? body["callerScope"].trim() : "";
    // Physical isolation: non-owner scopes can NEVER escalate; owner_chief may narrow to qq_group:<gid>.
    const effectiveScope: CallerScope =
      trustedCallerScope !== "owner_chief"
        ? trustedCallerScope
        : parseQqGroupScope(requestedScope) !== null
          ? (requestedScope as `qq_group:${string}`)
          : "owner_chief";
    const channelRaw = body["channel"];
    const channel =
      channelRaw === "qq_private" || channelRaw === "qq_group" ? channelRaw : "generic";
    // Transport-layer anti-spoofing: restricted `qq_group:<gid>` tokens can NEVER claim `ownerVerified=true`.
    const rawGroupContext = isRecord(body["groupContext"])
      ? (body["groupContext"] as Record<string, unknown>)
      : undefined;
    const verifiedOwnerFlag =
      trustedCallerScope === "owner_chief" &&
      (body["ownerVerified"] === true || rawGroupContext?.["ownerVerified"] === true);
    const sanitizedGroupContext = rawGroupContext
      ? ({
          ...rawGroupContext,
          ownerVerified: verifiedOwnerFlag,
        } as Parameters<ChiefSecretaryResponder["reply"]>[0]["groupContext"])
      : undefined;
    const result = await ctx.chiefResponder.reply({
      callerScope: effectiveScope,
      message: typeof body["message"] === "string" ? body["message"] : "",
      channel,
      ...(verifiedOwnerFlag ? { ownerVerified: true } : {}),
      ...(typeof body["senderId"] === "string" ? { senderId: body["senderId"] } : {}),
      ...(typeof body["senderName"] === "string" ? { senderName: body["senderName"] } : {}),
      ...(body["senderRole"] === "owner" ||
      body["senderRole"] === "admin" ||
      body["senderRole"] === "member"
        ? { senderRole: body["senderRole"] }
        : {}),
      ...(typeof body["groupId"] === "string" ? { groupId: body["groupId"] } : {}),
      ...(typeof body["messageId"] === "string" ? { messageId: body["messageId"] } : {}),
      ...(typeof body["correlationId"] === "string"
        ? { correlationId: body["correlationId"] }
        : {}),
      ...(typeof body["intent"] === "string" ? { intent: body["intent"] } : {}),
      ...(Array.isArray(body["attachments"])
        ? {
            attachments: body["attachments"] as Parameters<
              ChiefSecretaryResponder["reply"]
            >[0]["attachments"],
          }
        : {}),
      ...(Array.isArray(body["availableStickers"])
        ? {
            availableStickers: body["availableStickers"] as Parameters<
              ChiefSecretaryResponder["reply"]
            >[0]["availableStickers"],
          }
        : {}),
      ...(sanitizedGroupContext !== undefined ? { groupContext: sanitizedGroupContext } : {}),
    });
    const isPolicyBlocked =
      !result.ok &&
      typeof result.error === "string" &&
      (result.error.includes("AGY_UNATTENDED_FORBIDDEN") ||
        result.error.includes("AGY_MULTI_USER_FORBIDDEN") ||
        result.error.includes("AGY_THIRD_PARTY_MODEL_LOCKED") ||
        result.error.includes("ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED"));
    writeJsonResponse(res, result.ok ? 200 : isPolicyBlocked ? 403 : 502, result);
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/status") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/status.`,
      );
    }
    const slot = ctx.chiefManager.getSlot();
    const policy = ctx.chiefManager.getUnifiedPolicy();
    const serverStatus = ctx.coreChiefBridge?.isConfigured()
      ? await ctx.coreChiefBridge.getStatus()
      : null;
    const qqStatus = ctx.getQqChannelStatus?.() ?? {
      connected: false,
      authorizedGroupCount: ctx.qqGroupPolicyStore?.listPolicies().length ?? 0,
    };
    const overnightCfg = ctx.overnightService?.getConfig();
    const emailSummary = ctx.overnightService?.getFastEmailChannelSummary();
    const qqOwnerBound = Boolean(
      qqStatus.connected || (qqStatus.ownerQqId && qqStatus.ownerQqId.trim().length > 0),
    );
    const effectiveEmailIntakeMode =
      emailSummary?.intakeMode ??
      overnightCfg?.strategy.emailIntakeMode ??
      policy.channels.emailIntakeMode;
    const emailEnabled = emailSummary?.enabled ?? overnightCfg?.enabled === true;
    const emailConfigured = emailSummary?.configured === true;
    const qqGroupCompliance =
      ctx.getQqGroupCompliance?.() ??
      evaluateQqGroupComplianceSnapshot({
        activeProvider: slot.activeProvider,
        activeModel: slot.model,
        fallbackProvider: slot.qqGroupFallbackProvider,
        fallbackModel: slot.qqGroupFallbackModel,
      });
    writeJsonResponse(res, 200, {
      ok: true,
      enabled: ctx.chiefManager.isEnabled(),
      secretaryName: slot.secretaryName ?? "主秘书",
      avatarRevision: slot.avatarRevision ?? null,
      activeProvider: slot.activeProvider,
      ...(slot.model ? { model: slot.model } : {}),
      ...(slot.reasoningEffort ? { reasoningEffort: slot.reasoningEffort } : {}),
      dialMode: ctx.chiefManager.getDialMode(),
      serverEnvironmentId: serverStatus?.environmentId ?? slot.serverEnvironmentId,
      serverProjectId: serverStatus?.projectId ?? slot.serverProjectId,
      serverThreadId: serverStatus?.threadId ?? slot.serverThreadId,
      mainThreadRunning: serverStatus?.mainThreadRunning === true,
      activeSubagents: serverStatus?.activeSubagents ?? [],
      publicStatuses: serverStatus?.publicStatuses ?? [],
      maxConcurrentSubagents: policy.delegation.maxConcurrentSubagents,
      qqPrivateConnected: qqStatus.connected,
      qqOwnerBound,
      qqAuthorizedGroupCount: qqStatus.authorizedGroupCount,
      qqAuthorizedGroups: qqStatus.authorizedGroups ?? [],
      qqGroupCompliance,
      pendingApprovalCount: ctx.chiefIngress?.listPendingApprovals().length ?? 0,
      pendingUserInputCount: ctx.chiefIngress?.listPendingUserInputs().length ?? 0,
      ...(slot.qqGroupFallbackProvider
        ? { qqGroupFallbackProvider: slot.qqGroupFallbackProvider }
        : {}),
      emailEnabled,
      emailConfigured,
      ...(emailSummary?.address ? { emailAddress: emailSummary.address } : {}),
      ...(emailSummary?.provider ? { emailProvider: emailSummary.provider } : {}),
      emailIntakeMode: effectiveEmailIntakeMode,
      overnightEnabled: emailEnabled,
      channels: {
        qqPrivateConnected: qqStatus.connected,
        qqDmBound: qqOwnerBound,
        qqGroupCount: qqStatus.authorizedGroupCount,
        emailEnabled,
        emailConfigured,
        emailIntakeMode: effectiveEmailIntakeMode,
        mainThreadBusy: serverStatus?.mainThreadRunning === true,
      },
      pendingQueueDepth: ctx.chiefIngress?.getPendingQueueDepth() ?? 0,
      queue: ctx.chiefIngress?.getQueueSnapshot() ?? null,
      delegationPolicy: policy.delegation,
      channelPolicy: policy.channels,
      updatedAt: Date.now(),
    });
    return true;
  }

  const chiefSubagentDeleteMatch = /^\/v1\/chief\/subagents\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && chiefSubagentDeleteMatch?.[1]) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to delete chief subagents.`,
      );
    }
    let targetThreadId: string;
    try {
      targetThreadId = decodeURIComponent(chiefSubagentDeleteMatch[1]).trim();
    } catch {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Malformed subagent threadId.");
    }
    if (!targetThreadId) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Subagent threadId is required.");
    }
    const slot = ctx.chiefManager.getSlot();
    if (slot.serverThreadId && targetThreadId === slot.serverThreadId) {
      throw new BusinessRouteError(
        400,
        "CANNOT_DELETE_CHIEF_MAIN_THREAD",
        "主秘书持久主会话不可作为子代理删除。",
      );
    }
    if (!ctx.coreChiefBridge?.isConfigured()) {
      writeJsonResponse(res, 503, {
        ok: false,
        error: "核心编排服务端未连接，暂无法删除主秘书子代理。",
      });
      return true;
    }
    const result = await ctx.coreChiefBridge.deleteSubagent(targetThreadId);
    if (!result.ok) {
      const statusCode =
        result.status === 400 || result.status === 403 || result.status === 404
          ? result.status
          : 502;
      writeJsonResponse(res, statusCode, {
        ok: false,
        threadId: targetThreadId,
        error: result.error ?? "删除主秘书子代理失败。",
      });
      return true;
    }
    const serverStatus = await ctx.coreChiefBridge.getStatus().catch(() => null);
    writeJsonResponse(res, 200, {
      ok: true,
      threadId: targetThreadId,
      deleted: result.deleted !== false,
      alreadyDeleted: result.alreadyDeleted === true,
      ...(result.deletedThreadIds !== undefined
        ? { deletedThreadIds: result.deletedThreadIds }
        : {}),
      ...(serverStatus?.ok ? { activeSubagents: serverStatus.activeSubagents } : {}),
    });
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/queue") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/queue.`,
      );
    }
    writeJsonResponse(res, 200, {
      ok: true,
      queue: ctx.chiefIngress?.getQueueSnapshot() ?? null,
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/ensure") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/ensure.`,
      );
    }
    if (!ctx.chiefManager.isEnabled()) {
      writeJsonResponse(res, 409, {
        ok: false,
        error: { code: "CHIEF_DISABLED", message: "主秘书功能已关闭，已暂停主秘书会话确保。" },
      });
      return true;
    }
    if (!ctx.coreChiefBridge?.isConfigured()) {
      writeJsonResponse(res, 503, {
        ok: false,
        error: "核心编排服务端未连接，暂无法创建主秘书工作区会话。",
      });
      return true;
    }
    const slot = ctx.chiefManager.getSlot();
    const ensured = await ctx.coreChiefBridge.ensure({
      secretaryName: slot.secretaryName,
      provider: slot.activeProvider,
      model: slot.model,
      reasoningEffort: slot.reasoningEffort,
      workspaceRoot: ctx.chiefManager.workspacePath,
      preferredThreadId: slot.serverThreadId,
    });
    if (ensured.ok && ensured.projectId && ensured.threadId) {
      ctx.chiefManager.updateServerBinding({
        serverEnvironmentId: ensured.environmentId,
        serverProjectId: ensured.projectId,
        serverThreadId: ensured.threadId,
      });
    }
    writeJsonResponse(res, ensured.ok ? 200 : 502, ensured);
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/rotate") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/rotate.`,
      );
    }
    if (!ctx.chiefManager.isEnabled()) {
      writeJsonResponse(res, 409, {
        ok: false,
        error: { code: "CHIEF_DISABLED", message: "主秘书功能已关闭，已暂停主秘书会话轮转。" },
      });
      return true;
    }
    if (!ctx.coreChiefBridge?.isConfigured()) {
      writeJsonResponse(res, 503, {
        ok: false,
        error: "核心编排服务端未连接，暂无法轮转主秘书会话。",
      });
      return true;
    }
    const slot = ctx.chiefManager.getSlot();
    const rotated = await ctx.coreChiefBridge.rotate({
      secretaryName: slot.secretaryName,
      provider: slot.activeProvider,
      model: slot.model,
      reasoningEffort: slot.reasoningEffort,
      workspaceRoot: ctx.chiefManager.workspacePath,
      preferredThreadId: slot.serverThreadId,
    });
    if (rotated.ok && rotated.projectId && rotated.threadId) {
      ctx.chiefManager.updateServerBinding({
        serverEnvironmentId: rotated.environmentId,
        serverProjectId: rotated.projectId,
        serverThreadId: rotated.threadId,
      });
    }
    writeJsonResponse(res, rotated.ok ? 200 : 502, rotated);
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/policy") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to read /v1/chief/policy.`,
      );
    }
    writeJsonResponse(res, 200, {
      ok: true,
      policy: ctx.chiefManager.getUnifiedPolicy(),
    });
    return true;
  }

  if ((method === "PUT" || method === "POST") && pathname === "/v1/chief/policy") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to update /v1/chief/policy.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const updated = ctx.chiefManager.updateUnifiedPolicy({
      ...(isRecord(body["delegation"]) ? { delegation: body["delegation"] } : {}),
      ...(isRecord(body["channels"]) ? { channels: body["channels"] } : {}),
    });
    writeJsonResponse(res, 200, { ok: true, policy: updated });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/outbound") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/outbound.`,
      );
    }
    if (!ctx.chiefManager.isEnabled()) {
      writeJsonResponse(res, 409, {
        ok: false,
        delivered: false,
        error: { code: "CHIEF_DISABLED", message: "主秘书功能已关闭。" },
      });
      return true;
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const channel = body["channel"];
    const message = typeof body["message"] === "string" ? body["message"].trim() : "";
    const rawAttachments = parseRawOutboundAttachments(body["attachments"]);
    if (message.length === 0 && rawAttachments.length === 0) {
      throw new BusinessRouteError(
        400,
        "INVALID_PARAMS",
        'Either "message" or non-empty "attachments" is required.',
      );
    }
    if (channel === "qq_private") {
      const qqStatus = ctx.getQqChannelStatus?.();
      const targetId =
        (typeof body["targetId"] === "string" && body["targetId"].trim()) ||
        qqStatus?.ownerQqId ||
        "";
      if (!ctx.onSendQqPrivateMessage || !targetId) {
        writeJsonResponse(res, 503, {
          ok: false,
          delivered: false,
          error: "QQ 插件未在线或未绑定主人唯一 QQ 号。",
        });
        return true;
      }
      let validatedAttachments: OutboundFileAttachment[] = [];
      if (rawAttachments.length > 0) {
        try {
          const resolved = validateOutboundAttachments(rawAttachments, {
            channel: "qq_private",
          });
          validatedAttachments = resolved.map((item) => ({
            path: item.realPath,
            name: item.name,
            mimeType: item.mimeType,
            kind: item.kind,
          }));
        } catch (err: unknown) {
          if (err instanceof OutboundAttachmentSecurityError) {
            throw new BusinessRouteError(err.statusCode, err.code, err.message);
          }
          throw err;
        }
      }
      const rawDeliveryMode = body["deliveryMode"];
      const deliveryMode: QqOutboundDeliveryMode | undefined =
        rawDeliveryMode === "auto" ||
        rawDeliveryMode === "text" ||
        rawDeliveryMode === "forward" ||
        rawDeliveryMode === "card"
          ? rawDeliveryMode
          : undefined;
      const rawVoice = body["voice"] === true;
      const rawVoiceText =
        typeof body["voiceText"] === "string" && body["voiceText"].trim().length > 0
          ? body["voiceText"].trim().slice(0, 800)
          : undefined;
      const pushed = await ctx.onSendQqPrivateMessage(targetId, message, {
        ...(typeof body["correlationId"] === "string"
          ? { correlationId: body["correlationId"] }
          : {}),
        ...(typeof body["segmented"] === "boolean" ? { segmented: body["segmented"] } : {}),
        ...(typeof body["replyToMessageId"] === "string"
          ? { replyToMessageId: body["replyToMessageId"] }
          : {}),
        ...(deliveryMode !== undefined ? { deliveryMode } : {}),
        ...(typeof body["forwardTitle"] === "string" ? { forwardTitle: body["forwardTitle"] } : {}),
        ...(rawVoice ? { voice: true } : {}),
        ...(rawVoiceText !== undefined ? { voiceText: rawVoiceText } : {}),
        ...(validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}),
        source: "chief_outbound",
      });
      writeJsonResponse(res, pushed.ok ? 200 : 502, {
        ok: pushed.ok,
        delivered: pushed.ok,
        detail: pushed.ok
          ? validatedAttachments.length > 0
            ? `已推送消息及 ${validatedAttachments.length} 个附件至主人 QQ 私聊。`
            : "已推送至主人 QQ 私聊。"
          : (pushed.error ?? "QQ 私聊推送失败。"),
        ...(pushed.error ? { error: pushed.error } : {}),
      });
      return true;
    }
    if (channel === "qq_group") {
      const rawGroupId =
        (typeof body["groupId"] === "string" && body["groupId"].trim()) ||
        (typeof body["targetId"] === "string" && body["targetId"].trim()) ||
        "";
      if (!/^\d{5,15}$/.test(rawGroupId)) {
        throw new BusinessRouteError(
          400,
          "INVALID_PARAMS",
          'Valid numeric "groupId" (5-15 digits) is required for channel "qq_group".',
        );
      }
      if (!ctx.onSendQqGroupMessage) {
        writeJsonResponse(res, 503, {
          ok: false,
          delivered: false,
          error: "QQ 插件未在线或未注册群聊发送能力。",
        });
        return true;
      }
      let validatedAttachments: OutboundFileAttachment[] = [];
      if (rawAttachments.length > 0) {
        try {
          // `trustedCallerScope === "owner_chief"` is already enforced at route entry.
          const resolved = validateOutboundAttachments(rawAttachments, {
            channel: "qq_group",
            ownerVerified: true,
          });
          validatedAttachments = resolved.map((item) => ({
            path: item.realPath,
            name: item.name,
            mimeType: item.mimeType,
            kind: item.kind,
          }));
        } catch (err: unknown) {
          if (err instanceof OutboundAttachmentSecurityError) {
            throw new BusinessRouteError(err.statusCode, err.code, err.message);
          }
          throw err;
        }
      }
      const rawDeliveryMode = body["deliveryMode"];
      const deliveryMode: QqOutboundDeliveryMode | undefined =
        rawDeliveryMode === "auto" ||
        rawDeliveryMode === "text" ||
        rawDeliveryMode === "forward" ||
        rawDeliveryMode === "card"
          ? rawDeliveryMode
          : undefined;
      const rawVoice = body["voice"] === true;
      const rawVoiceText =
        typeof body["voiceText"] === "string" && body["voiceText"].trim().length > 0
          ? body["voiceText"].trim().slice(0, 800)
          : undefined;
      const pushed = await ctx.onSendQqGroupMessage(rawGroupId, message, {
        ...(typeof body["correlationId"] === "string"
          ? { correlationId: body["correlationId"] }
          : {}),
        ...(typeof body["segmented"] === "boolean" ? { segmented: body["segmented"] } : {}),
        ...(typeof body["replyToMessageId"] === "string"
          ? { replyToMessageId: body["replyToMessageId"] }
          : {}),
        ...(typeof body["atUserId"] === "string" ? { atUserId: body["atUserId"] } : {}),
        ...(deliveryMode !== undefined ? { deliveryMode } : {}),
        ...(typeof body["forwardTitle"] === "string" ? { forwardTitle: body["forwardTitle"] } : {}),
        ...(rawVoice ? { voice: true } : {}),
        ...(rawVoiceText !== undefined ? { voiceText: rawVoiceText } : {}),
        ...(validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}),
        ownerAuthorized: true,
        source: "chief_outbound",
      });
      writeJsonResponse(res, pushed.ok ? 200 : 502, {
        ok: pushed.ok,
        delivered: pushed.ok,
        detail: pushed.ok
          ? validatedAttachments.length > 0
            ? `已向授权 QQ 群 ${rawGroupId} 发送消息及 ${validatedAttachments.length} 个附件。`
            : `已向授权 QQ 群 ${rawGroupId} 发送消息。`
          : (pushed.error ?? "QQ 群消息发送失败。"),
        ...(pushed.error ? { error: pushed.error } : {}),
      });
      return true;
    }
    if (channel === "email") {
      if (!ctx.overnightService) {
        writeJsonResponse(res, 503, {
          ok: false,
          delivered: false,
          error: "邮箱通道服务未初始化。",
        });
        return true;
      }
      const sent = await ctx.overnightService.sendChiefOutboundEmail({
        recipient: typeof body["recipient"] === "string" ? body["recipient"] : undefined,
        subject: typeof body["subject"] === "string" ? body["subject"] : undefined,
        text: message,
        inReplyTo: typeof body["inReplyTo"] === "string" ? body["inReplyTo"] : undefined,
        ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
        isToolInitiated: true,
      });
      writeJsonResponse(res, sent.ok ? 200 : 502, {
        ok: sent.ok,
        delivered: sent.ok,
        detail: sent.ok
          ? rawAttachments.length > 0
            ? `已发送回复邮件（含 ${rawAttachments.length} 个附件）给主人。`
            : "已发送回复邮件给主人。"
          : (sent.error ?? "邮件发送失败。"),
        ...(sent.error ? { error: sent.error } : {}),
      });
      return true;
    }
    throw new BusinessRouteError(
      400,
      "INVALID_PARAMS",
      'Channel must be "qq_private", "qq_group", or "email".',
    );
  }

  return false;
};
