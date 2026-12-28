import { type PluginQqNativeActionRequest } from "@prismux/protocol";
import type {
  ChiefApprovalRequestedPayload,
  ChiefApprovalResolvedPayload,
  ChiefTurnSettledPayload,
  ChiefUserInputRequestedPayload,
  ChiefUserInputResolvedPayload,
} from "../../chief/ChiefIngressDispatcher.js";
import {
  OutboundAttachmentSecurityError,
  validateOutboundAttachments,
} from "../../chief/OutboundAttachmentGuard.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import { type RouteHandler, isRecord, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const chiefQqRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "POST" && pathname === "/v1/chief/qq-action") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/qq-action.`,
      );
    }
    if (!ctx.chiefManager.isEnabled()) {
      writeJsonResponse(res, 409, {
        ok: false,
        error: { code: "CHIEF_DISABLED", message: "主秘书功能已关闭。" },
      });
      return true;
    }
    if (!ctx.onExecuteQqNativeAction) {
      writeJsonResponse(res, 503, {
        ok: false,
        error: "QQ 插件未在线或未注册原生动作能力。",
      });
      return true;
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const action = typeof body["action"] === "string" ? body["action"].trim() : "";
    if (!action) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", 'Field "action" is required.');
    }
    // If uploading a local file via native action, enforce identical non-sensitive validation!
    if (action === "upload_group_file" && typeof body["filePath"] === "string") {
      try {
        validateOutboundAttachments([{ path: body["filePath"] }], {
          channel: "qq_group",
          ownerVerified: true,
        });
      } catch (err: unknown) {
        if (err instanceof OutboundAttachmentSecurityError) {
          throw new BusinessRouteError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }
    const result = await ctx.onExecuteQqNativeAction(
      body as unknown as PluginQqNativeActionRequest,
    );
    writeJsonResponse(res, result.ok ? 200 : result.unsupported ? 501 : 502, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/turn-settled") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/turn-settled.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const settled = ctx.chiefIngress
      ? await ctx.chiefIngress.handleTurnSettled(body as unknown as ChiefTurnSettledPayload)
      : { pushed: false, detail: "ChiefIngressDispatcher is not initialized." };
    writeJsonResponse(res, 200, { ok: true, ...settled });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/approval-requested") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/approval-requested.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const result = ctx.chiefIngress
      ? await ctx.chiefIngress.handleApprovalRequested(
          body as unknown as ChiefApprovalRequestedPayload,
        )
      : {
          accepted: false,
          pushed: false,
          detail: "ChiefIngressDispatcher is not initialized.",
        };
    writeJsonResponse(res, 200, { ok: result.accepted, ...result });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/approval-resolved") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/approval-resolved.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const result = ctx.chiefIngress
      ? ctx.chiefIngress.handleApprovalResolved(body as unknown as ChiefApprovalResolvedPayload)
      : { removed: false };
    writeJsonResponse(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/approvals") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/approvals.`,
      );
    }
    writeJsonResponse(res, 200, {
      ok: true,
      approvals: ctx.chiefIngress?.listPendingApprovals() ?? [],
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/user-input-requested") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/user-input-requested.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const result = ctx.chiefIngress
      ? await ctx.chiefIngress.handleUserInputRequested(
          body as unknown as ChiefUserInputRequestedPayload,
        )
      : {
          accepted: false,
          pushed: false,
          detail: "ChiefIngressDispatcher is not initialized.",
        };
    writeJsonResponse(res, 200, { ok: result.accepted, ...result });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/user-input-resolved") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/user-input-resolved.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const result = ctx.chiefIngress
      ? ctx.chiefIngress.handleUserInputResolved(body as unknown as ChiefUserInputResolvedPayload)
      : { removed: false };
    writeJsonResponse(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/user-inputs") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/user-inputs.`,
      );
    }
    writeJsonResponse(res, 200, {
      ok: true,
      userInputs: ctx.chiefIngress?.listPendingUserInputs() ?? [],
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/subagent-settled") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/subagent-settled.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const rawTarget = isRecord(body["replyTarget"]) ? body["replyTarget"] : null;
    const replyTarget =
      rawTarget !== null
        ? {
            kind:
              rawTarget["kind"] === "qq_group" ||
              rawTarget["kind"] === "email" ||
              rawTarget["kind"] === "overnight_factory" ||
              rawTarget["kind"] === "desktop"
                ? (rawTarget["kind"] as "qq_group" | "email" | "overnight_factory" | "desktop")
                : ("qq_private" as const),
            targetId: typeof rawTarget["targetId"] === "string" ? rawTarget["targetId"] : undefined,
            messageId:
              typeof rawTarget["messageId"] === "string" ? rawTarget["messageId"] : undefined,
            senderId: typeof rawTarget["senderId"] === "string" ? rawTarget["senderId"] : undefined,
            groupName:
              typeof rawTarget["groupName"] === "string" ? rawTarget["groupName"] : undefined,
            recipient:
              typeof rawTarget["recipient"] === "string" ? rawTarget["recipient"] : undefined,
            subject: typeof rawTarget["subject"] === "string" ? rawTarget["subject"] : undefined,
            inReplyTo:
              typeof rawTarget["inReplyTo"] === "string" ? rawTarget["inReplyTo"] : undefined,
          }
        : undefined;
    const result = ctx.chiefIngress
      ? await ctx.chiefIngress.handleSubagentSettled({
          kind: typeof body["kind"] === "string" ? body["kind"] : undefined,
          parentThreadId:
            typeof body["parentThreadId"] === "string" ? body["parentThreadId"] : undefined,
          childThreadId:
            typeof body["childThreadId"] === "string" ? body["childThreadId"] : undefined,
          childProjectId:
            typeof body["childProjectId"] === "string" ? body["childProjectId"] : undefined,
          childProjectTitle:
            typeof body["childProjectTitle"] === "string" ? body["childProjectTitle"] : undefined,
          runId: typeof body["runId"] === "string" ? body["runId"] : undefined,
          taskId: typeof body["taskId"] === "string" ? body["taskId"] : undefined,
          title: typeof body["title"] === "string" ? body["title"] : null,
          status: typeof body["status"] === "string" ? body["status"] : undefined,
          summary: typeof body["summary"] === "string" ? body["summary"] : undefined,
          correlationId:
            typeof body["correlationId"] === "string" ? body["correlationId"] : undefined,
          source: typeof body["source"] === "string" ? body["source"] : undefined,
          replyTarget,
        })
      : { handled: true, pushed: false, detail: "Chief ingress unavailable." };
    writeJsonResponse(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/email-check") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/email-check.`,
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    if (!ctx.overnightService) {
      writeJsonResponse(res, 200, {
        ok: true,
        available: false,
        polled: false,
        intakeMode: "unified_chief",
        recentEmails: [],
        summary: "邮箱服务未启用。",
      });
      return true;
    }
    const resData = await ctx.overnightService.checkRecentEmailsForChief({
      triggerPoll: body["triggerPoll"] === true,
      limit: typeof body["limit"] === "number" ? body["limit"] : 10,
    });
    writeJsonResponse(res, 200, { ok: true, ...resData });
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/qq-groups") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/qq-groups.`,
      );
    }
    if (ctx.qqGroupPolicyStore) {
      const pluginGroups = ctx.getQqChannelStatus?.()?.authorizedGroups ?? [];
      for (const gid of pluginGroups) {
        if (typeof gid === "string" && /^\d{5,15}$/.test(gid.trim())) {
          ctx.qqGroupPolicyStore.upsertPolicy(gid.trim(), {});
        }
      }
    }
    writeJsonResponse(res, 200, {
      ok: true,
      groups: ctx.qqGroupPolicyStore?.listPolicies() ?? [],
    });
    return true;
  }

  const qqGroupPolicyMatch = /^\/v1\/chief\/qq-groups\/([^/]+)\/policy$/.exec(pathname);
  if (qqGroupPolicyMatch) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access QQ group policy.`,
      );
    }
    if (!ctx.qqGroupPolicyStore) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "QQ group policy store unavailable.",
      );
    }
    const groupId = decodeURIComponent(qqGroupPolicyMatch[1]!);
    if (method === "GET") {
      writeJsonResponse(res, 200, {
        ok: true,
        policy: ctx.qqGroupPolicyStore.getPolicy(groupId),
      });
      return true;
    }
    if (method === "PUT" || method === "POST") {
      const rawBody = await readJsonBody(req);
      const body = isRecord(rawBody) ? rawBody : {};
      const policy = ctx.qqGroupPolicyStore.upsertPolicy(groupId, {
        ...(typeof body["groupName"] === "string" ? { groupName: body["groupName"] } : {}),
        ...(typeof body["chatEnabled"] === "boolean" ? { chatEnabled: body["chatEnabled"] } : {}),
        ...(typeof body["allowAnnouncements"] === "boolean"
          ? { allowAnnouncements: body["allowAnnouncements"] }
          : {}),
        ...(typeof body["allowEssenceReference"] === "boolean"
          ? { allowEssenceReference: body["allowEssenceReference"] }
          : {}),
        ...(typeof body["allowReadOnlyProgressQuery"] === "boolean"
          ? { allowReadOnlyProgressQuery: body["allowReadOnlyProgressQuery"] }
          : {}),
      });
      writeJsonResponse(res, 200, { ok: true, policy });
      return true;
    }
    if (method === "DELETE") {
      const deleted = ctx.qqGroupPolicyStore.deletePolicy(groupId);
      writeJsonResponse(res, 200, { ok: true, deleted });
      return true;
    }
  }

  const qqGroupAnnounceMatch = /^\/v1\/chief\/qq-groups\/([^/]+)\/announce$/.exec(pathname);
  if (method === "POST" && qqGroupAnnounceMatch) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to publish QQ group announcements.`,
      );
    }
    const groupId = decodeURIComponent(qqGroupAnnounceMatch[1]!);
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const content = typeof body["content"] === "string" ? body["content"].trim() : "";
    if (content.length === 0) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", 'Field "content" is required.');
    }
    const title = typeof body["title"] === "string" ? body["title"].trim() : undefined;
    const preferQqNotice = body["preferQqNotice"] !== false;
    const createdBy =
      body["createdBy"] === "owner_qq" || body["createdBy"] === "chief_secretary"
        ? body["createdBy"]
        : "owner_desktop";

    let mode: "qq_notice" | "group_broadcast" | "local_only" = "local_only";
    let noticeId: string | undefined;
    let sendDetail = "已保存到本群本地公告库（QQ 插件当前未连接，上线后可随时重发）。";

    if (ctx.onSendQqGroupAnnouncement) {
      const pushed = await ctx.onSendQqGroupAnnouncement(groupId, content, {
        title,
        preferQqNotice,
      });
      if (pushed.ok) {
        mode = pushed.mode ?? "group_broadcast";
        noticeId = pushed.noticeId;
        sendDetail =
          mode === "qq_notice"
            ? "已同步发布为 QQ 群原生公告并归档到本地公告库。"
            : "已通过群消息播报并归档到本地公告库（NeroNet 未开 group-notice 或非管理员时的优雅降级）。";
      } else if (pushed.error) {
        sendDetail = `已归档到本地公告库；QQ 下发降级：${pushed.error}`;
      }
    }

    const entry = ctx.qqGroupPolicyStore?.addAnnouncement(groupId, {
      title,
      content,
      createdBy,
      syncedToQqNotice: mode === "qq_notice",
      qqNoticeId: noticeId,
    });

    if (ctx.memoryStore) {
      await ctx.memoryStore
        .upsert({
          namespace: `social/qq-group-${groupId}`,
          kind: "fact",
          title: `群公告 · ${title || "最新公告"}`,
          content,
          tags: ["群公告"],
          sourceRef: `qq-group-notice:${groupId}:${entry?.id ?? Date.now()}`,
          importance: 0.9,
          machineId: ctx.machineId,
        })
        .catch(() => undefined);
    }

    writeJsonResponse(res, 200, {
      ok: true,
      published: true,
      groupId,
      mode,
      noticeId,
      announcement: entry,
      detail: sendDetail,
    });
    return true;
  }

  const qqGroupAnnDeleteMatch = /^\/v1\/chief\/qq-groups\/([^/]+)\/announcements\/([^/]+)$/.exec(
    pathname,
  );
  if (method === "DELETE" && qqGroupAnnDeleteMatch) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to delete QQ group announcements.`,
      );
    }
    const groupId = decodeURIComponent(qqGroupAnnDeleteMatch[1]!);
    const annId = decodeURIComponent(qqGroupAnnDeleteMatch[2]!);
    const deleted = ctx.qqGroupPolicyStore?.deleteAnnouncement(groupId, annId) ?? false;
    writeJsonResponse(res, 200, { ok: true, deleted });
    return true;
  }

  return false;
};
