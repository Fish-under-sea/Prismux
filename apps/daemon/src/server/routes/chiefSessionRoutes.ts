import {
  CHIEF_SESSION_SOURCES,
  type ChiefSessionSource,
  type ChiefSessionStatus,
} from "@prismux/protocol";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import { type RouteHandler, isRecord, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const chiefSessionRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/chief/dream") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/dream.`,
      );
    }
    if (!ctx.chiefDreamEngine) {
      throw new BusinessRouteError(
        503,
        "CHIEF_DREAM_UNAVAILABLE",
        "ChiefMemoryDreamEngine is not configured.",
      );
    }
    writeJsonResponse(res, 200, ctx.chiefDreamEngine.getStatus());
    return true;
  }

  if ((method === "PUT" || method === "POST") && pathname === "/v1/chief/dream/policy") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to modify /v1/chief/dream/policy.`,
      );
    }
    if (!ctx.chiefDreamEngine) {
      throw new BusinessRouteError(
        503,
        "CHIEF_DREAM_UNAVAILABLE",
        "ChiefMemoryDreamEngine is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const policy = ctx.chiefDreamEngine.updatePolicy(rawBody);
    writeJsonResponse(res, 200, {
      ok: true,
      policy,
      status: ctx.chiefDreamEngine.getStatus(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/dream/run") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to trigger /v1/chief/dream/run.`,
      );
    }
    if (!ctx.chiefDreamEngine) {
      throw new BusinessRouteError(
        503,
        "CHIEF_DREAM_UNAVAILABLE",
        "ChiefMemoryDreamEngine is not configured.",
      );
    }
    const report = await ctx.chiefDreamEngine.runDreamCycle("manual");
    writeJsonResponse(res, 200, {
      ok: true,
      report,
      status: ctx.chiefDreamEngine.getStatus(),
    });
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/sessions/policy") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/chief/sessions/policy.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    writeJsonResponse(res, 200, {
      ok: true,
      policy: ctx.chiefSessionManager.getPolicy(),
      storage: ctx.chiefSessionManager.getStorageSummary(),
    });
    return true;
  }

  if ((method === "PUT" || method === "POST") && pathname === "/v1/chief/sessions/policy") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to modify /v1/chief/sessions/policy.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const policy = ctx.chiefSessionManager.updatePolicy(rawBody);
    writeJsonResponse(res, 200, {
      ok: true,
      policy,
      storage: ctx.chiefSessionManager.getStorageSummary(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/sessions/cleanup") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to trigger /v1/chief/sessions/cleanup.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    const sweep = await ctx.chiefSessionManager.runMaintenanceSweep();
    writeJsonResponse(res, 200, {
      ok: true,
      sweep,
      storage: ctx.chiefSessionManager.getStorageSummary(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/v1/chief/sessions/batch-delete") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to delete sessions.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const body = isRecord(rawBody) ? rawBody : {};
    const ids = Array.isArray(body["ids"])
      ? body["ids"].filter((id): id is string => typeof id === "string")
      : undefined;
    const scopeRaw = body["scope"];
    const scope =
      scopeRaw === "archived" || scopeRaw === "all" || scopeRaw === "by_source"
        ? scopeRaw
        : undefined;
    const sourceRaw = body["source"];
    const source =
      typeof sourceRaw === "string" &&
      (CHIEF_SESSION_SOURCES as readonly string[]).includes(sourceRaw)
        ? (sourceRaw as ChiefSessionSource)
        : undefined;
    const deleted = await ctx.chiefSessionManager.deleteSessions({
      ...(ids ? { ids } : {}),
      ...(scope ? { scope } : {}),
      ...(source ? { source } : {}),
    });
    writeJsonResponse(res, 200, {
      ok: true,
      ...deleted,
      storage: ctx.chiefSessionManager.getStorageSummary(),
    });
    return true;
  }

  if (method === "GET" && pathname === "/v1/chief/sessions") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to list /v1/chief/sessions.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    const statusParam = requestUrl.searchParams.get("status")?.trim();
    const status: "all" | ChiefSessionStatus =
      statusParam === "active" || statusParam === "archived" ? statusParam : "all";
    const sourceParam = requestUrl.searchParams.get("source")?.trim();
    const source: "all" | ChiefSessionSource =
      sourceParam && (CHIEF_SESSION_SOURCES as readonly string[]).includes(sourceParam)
        ? (sourceParam as ChiefSessionSource)
        : "all";
    const routingModeParam = requestUrl.searchParams.get("routingMode")?.trim();
    const routingMode =
      routingModeParam === "chief_main_thread" || routingModeParam === "isolated_session"
        ? routingModeParam
        : "all";
    const query = requestUrl.searchParams.get("q") ?? requestUrl.searchParams.get("query") ?? "";
    const limitRaw = requestUrl.searchParams.get("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 200;
    const list = ctx.chiefSessionManager.listSessions({
      status,
      source,
      routingMode,
      query,
      limit: Number.isFinite(limit) ? limit : 200,
    });
    writeJsonResponse(res, 200, list);
    return true;
  }

  const chiefSessionActionMatch = /^\/v1\/chief\/sessions\/([^/]+)\/(archive|activate)$/.exec(
    pathname,
  );
  if (method === "POST" && chiefSessionActionMatch?.[1] && chiefSessionActionMatch[2]) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to mutate chief sessions.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(chiefSessionActionMatch[1]);
    } catch {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Malformed session id.");
    }
    const action = chiefSessionActionMatch[2];
    const updated =
      action === "archive"
        ? await ctx.chiefSessionManager.archiveSession(sessionId, "manual")
        : ctx.chiefSessionManager.activateSession(sessionId);
    if (!updated) {
      throw new BusinessRouteError(404, "SESSION_NOT_FOUND", `未找到会话：${sessionId}`);
    }
    writeJsonResponse(res, 200, {
      ok: true,
      session: updated,
      storage: ctx.chiefSessionManager.getStorageSummary(),
    });
    return true;
  }

  const chiefSessionIdMatch = /^\/v1\/chief\/sessions\/([^/]+)$/.exec(pathname);
  if ((method === "GET" || method === "DELETE") && chiefSessionIdMatch?.[1]) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access chief sessions.`,
      );
    }
    if (!ctx.chiefSessionManager) {
      throw new BusinessRouteError(
        503,
        "CHIEF_SESSIONS_UNAVAILABLE",
        "ChiefSessionManager is not configured.",
      );
    }
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(chiefSessionIdMatch[1]);
    } catch {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Malformed session id.");
    }
    if (method === "GET") {
      const detail = ctx.chiefSessionManager.getSessionDetail(sessionId);
      if (!detail) {
        throw new BusinessRouteError(404, "SESSION_NOT_FOUND", `未找到会话：${sessionId}`);
      }
      writeJsonResponse(res, 200, { ok: true, session: detail });
      return true;
    }
    const result = await ctx.chiefSessionManager.deleteSession(sessionId);
    if (!result.deleted) {
      throw new BusinessRouteError(404, "SESSION_NOT_FOUND", `未找到会话：${sessionId}`);
    }
    writeJsonResponse(res, 200, {
      ok: true,
      id: sessionId,
      ...result,
      storage: ctx.chiefSessionManager.getStorageSummary(),
    });
    return true;
  }

  return false;
};
