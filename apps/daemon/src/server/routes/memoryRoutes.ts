import { handleMemoryExtraRoute } from "../../memory/MemoryHttpHandlers.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import { type RouteHandler, isRecord, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const memoryRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/memory/stats") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const rawStats = await ctx.businessService.getMemoryStats(trustedCallerScope);
    const stats = ctx.memoryHttpService
      ? ctx.memoryHttpService.enrichStatsPayload(rawStats, trustedCallerScope)
      : rawStats;
    writeJsonResponse(res, 200, stats);
    return true;
  }

  if (
    await handleMemoryExtraRoute({
      method,
      pathname,
      req,
      res,
      memoryHttpService: ctx.memoryHttpService,
      authenticate: () => ctx.authenticateHttpRequest(req, res),
      readJsonBody: () => readJsonBody(req),
      writeJson: (statusCode, payload) => writeJsonResponse(res, statusCode, payload),
      onMutated: () => ctx.diagnosticsService?.clearCache(),
    })
  ) {
    return true;
  }

  if (method === "POST" && pathname === "/v1/memory/search") {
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
    const result = await ctx.businessService.searchMemory(rawBody, trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  const memoryEntryMatch = /^\/v1\/memory\/entries\/([^/]+)$/.exec(pathname);
  if (method === "GET" && memoryEntryMatch?.[1]) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.memoryStore) {
      throw new BusinessRouteError(503, "MEMORY_UNAVAILABLE", "Memory store is not configured.");
    }
    let entryId: string;
    try {
      entryId = decodeURIComponent(memoryEntryMatch[1]).trim();
    } catch {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Malformed memory entry id.");
    }
    if (entryId.length === 0) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Memory entry id is required.");
    }
    const entry = await ctx.memoryStore.getById(entryId, trustedCallerScope);
    if (entry === null || entry.deletedAt != null) {
      throw new BusinessRouteError(
        404,
        "MEMORY_NOT_FOUND",
        `Memory entry "${entryId}" was not found in caller scope "${trustedCallerScope}".`,
      );
    }
    writeJsonResponse(res, 200, { ok: true, entry });
    return true;
  }

  if (method === "DELETE" && memoryEntryMatch?.[1]) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    let entryId: string;
    try {
      entryId = decodeURIComponent(memoryEntryMatch[1]);
    } catch {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Malformed memory entry id.");
    }
    const result = await ctx.businessService.deleteMemoryEntry(entryId, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/memory/delete") {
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
    const entryId = isRecord(rawBody) ? rawBody["id"] : undefined;
    const result = await ctx.businessService.deleteMemoryEntry(entryId, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  return false;
};
