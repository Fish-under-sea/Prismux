import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import { type RouteHandler, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const syncRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/sync/status") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const result = await ctx.businessService.getSyncStatus(trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if ((method === "PUT" || method === "POST") && pathname === "/v1/sync/config") {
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
    const result = await ctx.businessService.updateSyncConfig(rawBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/sync/now") {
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
    const result = await ctx.businessService.triggerSyncNow(rawBody, trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/sync/test") {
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
    const result = await ctx.businessService.testSyncConnection(rawBody, trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  return false;
};
