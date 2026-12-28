import * as NodeBuffer from "node:buffer";
import { allowApprovalBridge } from "../../plugins/ApprovalBridgePolicy.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

const { Buffer } = NodeBuffer;

import {
  type RouteHandler,
  isRecord,
  readJsonBody,
  writeJsonResponse,
  MAX_IMPORT_JSON_BODY_BYTES,
} from "./routeContext.js";
export const pluginRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/plugins/catalog") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const parsedReqUrl = new URL(req.url ?? "/v1/plugins/catalog", "http://127.0.0.1");
    const refreshParam = parsedReqUrl.searchParams.get("refresh");
    const refresh = refreshParam === "1" || refreshParam === "true";
    const result = await ctx.businessService.getPluginsCatalog(trustedCallerScope, { refresh });
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "GET" && pathname === "/v1/plugins/installed") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const result = await ctx.businessService.getPluginsInstalled(trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "GET" && pathname.startsWith("/v1/plugins/icon/")) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res, requestUrl, true);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const rawId = pathname.slice("/v1/plugins/icon/".length);
    let decodedId = rawId;
    try {
      decodedId = decodeURIComponent(rawId);
    } catch {
      throw new BusinessRouteError(400, "INVALID_PLUGIN_ID", "Malformed plugin id in icon URL.");
    }
    const icon = await ctx.businessService.getInstalledPluginIcon(decodedId, trustedCallerScope);
    res.writeHead(200, {
      "Content-Type": icon.contentType,
      "Content-Length": String(icon.bytes.byteLength),
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(icon.bytes);
    return true;
  }

  if (method === "GET" && pathname === "/v1/plugins/auto-upgrade/status") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const result = await ctx.businessService.getPluginAutoUpgradeStatus(trustedCallerScope);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "GET" && pathname === "/v1/plugins/logs") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const pluginIdParam = requestUrl.searchParams.get("pluginId");
    const limitParam = requestUrl.searchParams.get("limit");
    const parsedLimit =
      limitParam !== null && limitParam.trim().length > 0 ? Number.parseInt(limitParam, 10) : null;
    const result = await ctx.businessService.getPluginLogs(
      pluginIdParam,
      parsedLimit !== null && Number.isFinite(parsedLimit) ? parsedLimit : null,
      trustedCallerScope,
    );
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (
    method === "POST" &&
    (pathname === "/v1/plugins/install" ||
      pathname === "/v1/plugins/install-official" ||
      pathname === "/v1/plugins/install-npm")
  ) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (!ctx.businessService) {
      throw new BusinessRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "Business routes service is not configured.",
      );
    }
    const rawBody = await readJsonBody(req, MAX_IMPORT_JSON_BODY_BYTES);
    const normalizedBody =
      pathname === "/v1/plugins/install-official" && isRecord(rawBody)
        ? { ...rawBody, source: "official" }
        : pathname === "/v1/plugins/install-npm" && isRecord(rawBody)
          ? { ...rawBody, source: "npm" }
          : rawBody;
    const result = await ctx.businessService.installPlugin(normalizedBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (
    method === "POST" &&
    (pathname === "/v1/plugins/toggle" ||
      pathname === "/v1/plugins/enable" ||
      pathname === "/v1/plugins/disable")
  ) {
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
    const normalizedBody =
      pathname === "/v1/plugins/enable" && isRecord(rawBody)
        ? { ...rawBody, enabled: true }
        : pathname === "/v1/plugins/disable" && isRecord(rawBody)
          ? { ...rawBody, enabled: false }
          : rawBody;
    const result = await ctx.businessService.togglePlugin(normalizedBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/plugins/rollback") {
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
    const result = await ctx.businessService.rollbackPlugin(rawBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/plugins/uninstall") {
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
    const result = await ctx.businessService.uninstallPlugin(rawBody, trustedCallerScope);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (pathname.startsWith("/v1/plugins/runtime/")) {
    req.setTimeout(0);
    res.setTimeout(0);
    const upperMethod = method.toUpperCase();
    const runtimeMatch = /^\/v1\/plugins\/runtime\/([a-z0-9][a-z0-9._-]{0,63})(\/.*)$/i.exec(
      pathname,
    );
    const allowQueryTokenForPluginAsset =
      runtimeMatch !== null &&
      runtimeMatch[1] === "qq" &&
      runtimeMatch[2] === "/avatar" &&
      (upperMethod === "GET" || upperMethod === "HEAD");
    const trustedCallerScope = ctx.authenticateHttpRequest(
      req,
      res,
      allowQueryTokenForPluginAsset ? requestUrl : undefined,
      allowQueryTokenForPluginAsset,
    );
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      writeJsonResponse(res, 403, {
        ok: false,
        code: "FORBIDDEN_CALLER_SCOPE",
        error: "Only owner_chief scope may invoke plugin runtime routes.",
      });
      return true;
    }
    if (!runtimeMatch) {
      writeJsonResponse(res, 404, {
        ok: false,
        code: "PLUGIN_ROUTE_NOT_FOUND",
        error: `Invalid plugin runtime route "${pathname}".`,
      });
      return true;
    }
    const targetPluginId = runtimeMatch[1]!;
    const subPath = runtimeMatch[2]!;
    if (!ctx.pluginHost || !ctx.pluginHost.isMounted(targetPluginId)) {
      writeJsonResponse(res, 404, {
        ok: false,
        code: "PLUGIN_NOT_MOUNTED",
        error: `Plugin "${targetPluginId}" is not installed or not enabled.`,
      });
      return true;
    }
    if (
      upperMethod !== "GET" &&
      upperMethod !== "HEAD" &&
      upperMethod !== "POST" &&
      upperMethod !== "PUT" &&
      upperMethod !== "DELETE"
    ) {
      writeJsonResponse(res, 405, {
        ok: false,
        code: "METHOD_NOT_ALLOWED",
        error: `Method "${upperMethod}" is not supported for plugin runtime routes.`,
      });
      return true;
    }
    const canonicalPluginPath = `/plugins/${targetPluginId}${subPath}`;
    const matchMethod = upperMethod === "HEAD" ? "GET" : upperMethod;
    const matched = ctx.pluginHost.matchRoute(matchMethod, canonicalPluginPath);
    if (!matched || matched.pluginId !== targetPluginId || typeof matched.handler !== "function") {
      writeJsonResponse(res, 404, {
        ok: false,
        code: "PLUGIN_ROUTE_NOT_FOUND",
        error: `Route ${upperMethod} ${canonicalPluginPath} is not registered on plugin "${targetPluginId}".`,
      });
      return true;
    }
    const isApprovalRoute =
      targetPluginId === "atoll" &&
      ((upperMethod === "POST" && ["/sessions", "/ask", "/cancel"].includes(subPath)) ||
        (matchMethod === "GET" && subPath === "/status"));
    const approvalRecord = isApprovalRoute ? ctx.pluginHost.getRecord(targetPluginId) : undefined;
    if (isApprovalRoute && !allowApprovalBridge(approvalRecord)) {
      writeJsonResponse(res, 403, { ok: false, code: "PLUGIN_APPROVAL_DENIED" });
      return true;
    }
    const parsedBody =
      upperMethod === "POST" || upperMethod === "PUT" || upperMethod === "DELETE"
        ? await readJsonBody(req)
        : undefined;
    const queryRecord: Record<string, string> = {};
    for (const [k, v] of requestUrl.searchParams.entries()) {
      queryRecord[k] = v;
    }
    const routeHandler = matched.handler as (
      body: unknown,
      meta?: {
        method: string;
        pathname: string;
        pluginId: string;
        query: Record<string, string>;
        signal?: AbortSignal;
      },
    ) => Promise<unknown> | unknown;
    const controller = isApprovalRoute && subPath === "/ask" ? new AbortController() : undefined;
    const disconnected = () => controller?.abort();
    if (controller) res.once("close", disconnected);
    let output: unknown;
    try {
      if (res.destroyed) return true;
      output = await routeHandler(parsedBody, {
        method: upperMethod,
        pathname: canonicalPluginPath,
        pluginId: targetPluginId,
        query: queryRecord,
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (controller) res.off("close", disconnected);
    }
    if (res.destroyed) return true;
    // 等待期间若插件被停用、重载或替换，丢弃原实例的回复。
    if (
      isApprovalRoute &&
      (ctx.pluginHost.getRecord(targetPluginId) !== approvalRecord ||
        ctx.pluginHost.matchRoute(matchMethod, canonicalPluginPath) !== matched ||
        !allowApprovalBridge(approvalRecord))
    ) {
      writeJsonResponse(res, 409, { ok: false, code: "PLUGIN_APPROVAL_REVOKED" });
      return true;
    }
    // Keep Daemon's QqGroupPolicyStore synced immediately whenever the user saves QQ authorizedGroups.
    if (
      targetPluginId === "qq" &&
      upperMethod === "POST" &&
      subPath === "/config" &&
      ctx.qqGroupPolicyStore &&
      isRecord(parsedBody) &&
      Array.isArray(parsedBody["authorizedGroups"])
    ) {
      for (const rawGid of parsedBody["authorizedGroups"]) {
        if (typeof rawGid === "string" && /^\d{5,15}$/.test(rawGid.trim())) {
          ctx.qqGroupPolicyStore.upsertPolicy(rawGid.trim(), {});
        }
      }
    }
    if (
      isRecord(output) &&
      output["__binaryResponse"] === true &&
      Buffer.isBuffer(output["body"]) &&
      typeof output["contentType"] === "string"
    ) {
      const statusCode = typeof output["statusCode"] === "number" ? output["statusCode"] : 200;
      const rawBytes = output["body"];
      const cacheControl =
        typeof output["cacheControl"] === "string"
          ? output["cacheControl"]
          : "private, max-age=86400";
      res.writeHead(statusCode, {
        "Content-Type": output["contentType"],
        "Content-Length": String(rawBytes.length),
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
      });
      if (upperMethod === "HEAD") {
        res.end();
      } else {
        res.end(rawBytes);
      }
      return true;
    }
    if (
      isRecord(output) &&
      typeof output["statusCode"] === "number" &&
      "body" in output &&
      Object.keys(output).length <= 3
    ) {
      writeJsonResponse(res, output["statusCode"], output["body"]);
    } else {
      writeJsonResponse(res, 200, output ?? { ok: true });
    }
    return true;
  }

  return false;
};
