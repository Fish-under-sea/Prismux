import { parseRawOutboundAttachments } from "../../chief/OutboundAttachmentGuard.js";
import { BusinessRouteError } from "../business/errors.js";

import { type RouteHandler, isRecord, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const overnightRouteDelegate: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (pathname.startsWith("/v1/overnight/")) {
    if (!ctx.overnightService) {
      throw new BusinessRouteError(
        503,
        "OVERNIGHT_UNAVAILABLE",
        "OvernightRouteService is not configured.",
      );
    }
    if (method === "GET" && pathname === "/v1/overnight/oauth/gmail/callback") {
      const callbackRes = await ctx.overnightService.handleGmailOAuthCallback(
        requestUrl.searchParams,
      );
      res.writeHead(callbackRes.statusCode, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(callbackRes.html);
      return true;
    }

    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;

    if (method === "GET" && pathname === "/v1/overnight/config") {
      const refreshFlag = requestUrl.searchParams.get("refresh");
      const forceProbe = refreshFlag === "1" || refreshFlag === "true";
      const snapshot = await ctx.overnightService.getConfigSnapshot(trustedCallerScope, {
        forceProbe,
      });
      writeJsonResponse(res, 200, snapshot);
      return true;
    }
    if (method === "GET" && pathname === "/v1/overnight/status") {
      const refreshFlag = requestUrl.searchParams.get("refresh");
      const forceProbe = refreshFlag === "1" || refreshFlag === "true";
      const status = await ctx.overnightService.getStatusSnapshot(trustedCallerScope, {
        forceProbe,
      });
      writeJsonResponse(res, 200, status);
      return true;
    }
    if (method === "PUT" && pathname === "/v1/overnight/config") {
      const rawBody = await readJsonBody(req);
      const snapshot = await ctx.overnightService.updateConfig(rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, snapshot);
      return true;
    }
    if (
      method === "POST" &&
      (pathname === "/v1/overnight/test-mail" || pathname === "/v1/overnight/test-connection")
    ) {
      const rawBody = await readJsonBody(req);
      const result = await ctx.overnightService.testMailConnection(rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/send-test-report") {
      const rawBody = await readJsonBody(req);
      const result = await ctx.overnightService.sendTestMorningReport(rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/email-check") {
      if (trustedCallerScope !== "owner_chief") {
        throw new BusinessRouteError(
          403,
          "FORBIDDEN_SCOPE",
          `Scope "${trustedCallerScope}" is not permitted to access /v1/overnight/email-check.`,
        );
      }
      const rawBody = await readJsonBody(req);
      const body = isRecord(rawBody) ? rawBody : {};
      const result = await ctx.overnightService.checkStandaloneEmails({
        refresh: body["refresh"] !== false,
        limit: typeof body["limit"] === "number" ? body["limit"] : 10,
      });
      writeJsonResponse(res, 200, { ok: true, ...result });
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/email-send") {
      if (trustedCallerScope !== "owner_chief") {
        throw new BusinessRouteError(
          403,
          "FORBIDDEN_SCOPE",
          `Scope "${trustedCallerScope}" is not permitted to access /v1/overnight/email-send.`,
        );
      }
      const rawBody = await readJsonBody(req);
      const body = isRecord(rawBody) ? rawBody : {};
      const subject = typeof body["subject"] === "string" ? body["subject"].trim() : "";
      const text = typeof body["text"] === "string" ? body["text"].trim() : "";
      const rawAttachments = parseRawOutboundAttachments(body["attachments"]);
      if (!subject || (!text && rawAttachments.length === 0)) {
        throw new BusinessRouteError(
          400,
          "INVALID_PARAMS",
          'Fields "subject" and "text" (or non-empty "attachments") are required.',
        );
      }
      const sent = await ctx.overnightService.sendStandaloneEmail({
        recipient: typeof body["recipient"] === "string" ? body["recipient"] : undefined,
        subject,
        text: text || `已附上 ${rawAttachments.length} 个文件，请查收。`,
        inReplyTo: typeof body["inReplyTo"] === "string" ? body["inReplyTo"] : undefined,
        ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
      });
      writeJsonResponse(res, sent.ok ? 200 : 502, {
        ok: sent.ok,
        delivered: sent.ok,
        ...(sent.recipient ? { recipient: sent.recipient } : {}),
        detail: sent.ok
          ? `已发送邮件至 ${sent.recipient ?? "默认收件人"}。`
          : (sent.error ?? "邮件发送失败。"),
        ...(sent.error ? { error: sent.error } : {}),
      });
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/poll-now") {
      const rawBody = await readJsonBody(req);
      const result = await ctx.overnightService.pollNow(rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "GET" && pathname === "/v1/overnight/email-inbox") {
      const limitParam = requestUrl.searchParams.get("limit");
      const parsedLimit =
        limitParam !== null && limitParam.trim().length > 0
          ? Number.parseInt(limitParam, 10)
          : null;
      const result = ctx.overnightService.getEmailInbox(
        parsedLimit !== null && Number.isFinite(parsedLimit) ? parsedLimit : null,
        trustedCallerScope,
      );
      writeJsonResponse(res, 200, result);
      return true;
    }
    const overnightEmailInboxDeleteMatch = /^\/v1\/overnight\/email-inbox\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && overnightEmailInboxDeleteMatch?.[1]) {
      const result = ctx.overnightService.deleteEmailInboxRecord(
        decodeURIComponent(overnightEmailInboxDeleteMatch[1]),
        trustedCallerScope,
      );
      await ctx.overnightService.flushPersistence();
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/run-now") {
      const rawBody = await readJsonBody(req);
      const result = await ctx.overnightService.runManualTask(rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/circuit-breaker/reset") {
      const result = ctx.overnightService.resetCircuitBreaker(trustedCallerScope);
      await ctx.overnightService.flushPersistence();
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "GET" && pathname === "/v1/overnight/tasks") {
      const result = ctx.overnightService.listTasks(trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/tasks") {
      const rawBody = await readJsonBody(req);
      const result = ctx.overnightService.createTask(rawBody, trustedCallerScope);
      await ctx.overnightService.flushPersistence();
      writeJsonResponse(res, 201, result);
      return true;
    }
    const taskRunMatch = /^\/v1\/overnight\/tasks\/([^/]+)\/run$/.exec(pathname);
    if (method === "POST" && taskRunMatch?.[1]) {
      const rawBody = await readJsonBody(req);
      const result = await ctx.overnightService.runTaskById(
        decodeURIComponent(taskRunMatch[1]),
        rawBody,
        trustedCallerScope,
      );
      writeJsonResponse(res, 200, result);
      return true;
    }
    const taskItemMatch = /^\/v1\/overnight\/tasks\/([^/]+)$/.exec(pathname);
    if (taskItemMatch?.[1]) {
      const taskId = decodeURIComponent(taskItemMatch[1]);
      if (method === "PUT") {
        const rawBody = await readJsonBody(req);
        const result = ctx.overnightService.updateTask(taskId, rawBody, trustedCallerScope);
        await ctx.overnightService.flushPersistence();
        writeJsonResponse(res, 200, result);
        return true;
      }
      if (method === "DELETE") {
        const result = ctx.overnightService.deleteTask(taskId, trustedCallerScope);
        await ctx.overnightService.flushPersistence();
        writeJsonResponse(res, 200, result);
        return true;
      }
    }
    if (method === "GET" && pathname === "/v1/overnight/runs") {
      const limitParam = requestUrl.searchParams.get("limit");
      const parsedLimit =
        limitParam !== null && limitParam.trim().length > 0
          ? Number.parseInt(limitParam, 10)
          : null;
      const result = ctx.overnightService.getRuns(
        parsedLimit !== null && Number.isFinite(parsedLimit) ? parsedLimit : null,
        trustedCallerScope,
      );
      writeJsonResponse(res, 200, result);
      return true;
    }
    const runActionMatch = /^\/v1\/overnight\/runs\/([^/]+)\/(cancel|retry)$/.exec(pathname);
    if (method === "POST" && runActionMatch?.[1] && runActionMatch[2]) {
      const runId = decodeURIComponent(runActionMatch[1]);
      if (runActionMatch[2] === "cancel") {
        const result = ctx.overnightService.cancelRun(runId, trustedCallerScope);
        await ctx.overnightService.flushPersistence();
        writeJsonResponse(res, 200, result);
        return true;
      }
      const rawBody = await readJsonBody(req);
      const result = await ctx.overnightService.retryRun(runId, rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    const runItemMatch = /^\/v1\/overnight\/runs\/([^/]+)$/.exec(pathname);
    if (runItemMatch?.[1]) {
      const runId = decodeURIComponent(runItemMatch[1]);
      if (method === "GET") {
        const result = ctx.overnightService.getRunById(runId, trustedCallerScope);
        writeJsonResponse(res, 200, result);
        return true;
      }
      if (method === "DELETE") {
        const result = ctx.overnightService.deleteRun(runId, trustedCallerScope);
        await ctx.overnightService.flushPersistence();
        writeJsonResponse(res, 200, result);
        return true;
      }
    }
    if (method === "POST" && pathname === "/v1/overnight/oauth/gmail/start") {
      const rawBody = await readJsonBody(req);
      const origin = ctx.boundPort !== undefined ? ctx.getHttpUrl() : requestUrl.origin;
      const result = await ctx.overnightService.startGmailOAuth(
        rawBody,
        trustedCallerScope,
        origin,
      );
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/overnight/oauth/gmail/disconnect") {
      const result = await ctx.overnightService.disconnectGmail(trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
  }

  if (pathname.startsWith("/v1/email/")) {
    if (!ctx.overnightService) {
      throw new BusinessRouteError(
        503,
        "EMAIL_CHANNEL_UNAVAILABLE",
        "Email channel service is not configured.",
      );
    }
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;

    if (method === "GET" && pathname === "/v1/email/inbox") {
      const limitParam = requestUrl.searchParams.get("limit");
      const parsedLimit =
        limitParam !== null && limitParam.trim().length > 0
          ? Number.parseInt(limitParam, 10)
          : null;
      const result = ctx.overnightService.getEmailInbox(
        parsedLimit !== null && Number.isFinite(parsedLimit) ? parsedLimit : null,
        trustedCallerScope,
      );
      writeJsonResponse(res, 200, result);
      return true;
    }
    const emailInboxDeleteMatch = /^\/v1\/email\/inbox\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && emailInboxDeleteMatch?.[1]) {
      const result = ctx.overnightService.deleteEmailInboxRecord(
        decodeURIComponent(emailInboxDeleteMatch[1]),
        trustedCallerScope,
      );
      await ctx.overnightService.flushPersistence();
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (method === "POST" && pathname === "/v1/email/poll-now") {
      const rawBody = await readJsonBody(req);
      const body = isRecord(rawBody) ? rawBody : {};
      const result = await ctx.overnightService.pollNow(
        { ...body, emailOnly: true, scheduledEmailOnly: true },
        trustedCallerScope,
      );
      writeJsonResponse(res, 200, result);
      return true;
    }
  }

  return false;
};
