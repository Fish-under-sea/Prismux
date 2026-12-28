import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import { type RouteHandler, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const updaterRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "PUT" && pathname === "/v1/updater/policy") {
    if (ctx.authenticateHttpRequest(req, res) === null) return true;
    const rawBody = await readJsonBody(req);
    const result = await ctx.executeUpdaterSetPolicy(rawBody);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (pathname.startsWith("/v1/cli-updates/")) {
    if (!ctx.cliUpdateRouteService) {
      throw new BusinessRouteError(
        503,
        "CLI_UPDATES_UNAVAILABLE",
        "CliUpdateService is not configured.",
      );
    }
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;

    if (method === "GET" && pathname === "/v1/cli-updates/check") {
      const result = await ctx.cliUpdateRouteService.handleCheck(requestUrl.searchParams);
      writeJsonResponse(res, result.statusCode, result.payload);
      return true;
    }
    if (method === "POST" && pathname === "/v1/cli-updates/install") {
      const rawBody = await readJsonBody(req);
      const result = await ctx.cliUpdateRouteService.handleInstall(rawBody, trustedCallerScope);
      writeJsonResponse(res, result.statusCode, result.payload);
      return true;
    }
  }

  return false;
};
