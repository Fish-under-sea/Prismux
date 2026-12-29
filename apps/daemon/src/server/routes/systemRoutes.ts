import { PortKillError } from "../../system/PortScannerService.js";
import { normalizeHostMetricsReport } from "../../system/ResourceMonitorService.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import { type RouteHandler, isRecord, readJsonBody, writeJsonResponse } from "./routeContext.js";
export const systemRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (
    (method === "GET" &&
      (pathname === "/v1/diagnostics/services" || pathname === "/v1/diagnostics")) ||
    (method === "POST" &&
      (pathname === "/v1/diagnostics/refresh" || pathname === "/v1/diagnostics/services/refresh"))
  ) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access ${pathname}.`,
      );
    }
    if (!ctx.diagnosticsService) {
      throw new BusinessRouteError(
        503,
        "DIAGNOSTICS_UNAVAILABLE",
        "ServiceDiagnosticsService is not configured.",
      );
    }
    const isRefreshPost = method === "POST";
    const forceParam = requestUrl.searchParams.get("force")?.trim().toLowerCase();
    const refreshParam = requestUrl.searchParams.get("refresh")?.trim().toLowerCase();
    const includeAllParam = requestUrl.searchParams.get("includeAll")?.trim().toLowerCase();
    const deepScanParam = requestUrl.searchParams.get("deepScan")?.trim().toLowerCase();
    const hasProvidersParam = requestUrl.searchParams.has("providers");
    const providersParam = hasProvidersParam
      ? (requestUrl.searchParams.get("providers") ?? "")
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p.length > 0)
      : undefined;
    const force =
      isRefreshPost ||
      forceParam === "1" ||
      forceParam === "true" ||
      refreshParam === "1" ||
      refreshParam === "true";
    const includeAll = includeAllParam === "1" || includeAllParam === "true";
    const deepScan = deepScanParam === "1" || deepScanParam === "true";
    const report = await ctx.diagnosticsService.runDiagnostics({
      force,
      ...(providersParam !== undefined ? { providers: providersParam } : {}),
      ...(includeAll ? { includeAll: true } : {}),
      ...(deepScan ? { deepScan: true } : {}),
    });
    writeJsonResponse(res, 200, report);
    return true;
  }

  if (method === "GET" && pathname === "/v1/system/ports") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/system/ports.`,
      );
    }
    if (!ctx.portScannerService) {
      throw new BusinessRouteError(
        503,
        "PORT_SCANNER_UNAVAILABLE",
        "PortScannerService is not configured.",
      );
    }
    const workspace = requestUrl.searchParams.get("workspace") ?? undefined;
    const scanned = await ctx.portScannerService.scanPorts(workspace);
    writeJsonResponse(res, 200, scanned);
    return true;
  }

  if (method === "POST" && pathname === "/v1/system/ports/kill") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to terminate system ports.`,
      );
    }
    if (!ctx.portScannerService) {
      throw new BusinessRouteError(
        503,
        "PORT_SCANNER_UNAVAILABLE",
        "PortScannerService is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      throw new PortKillError(400, "INVALID_PARAMS", "请求体必须是 JSON 对象。");
    }
    const signal = typeof rawBody["signal"] === "string" ? rawBody["signal"] : undefined;
    try {
      const result = await ctx.portScannerService.killPid(rawBody["pid"], signal);
      writeJsonResponse(res, 200, result);
    } catch (err) {
      if (err instanceof PortKillError) {
        writeJsonResponse(res, err.statusCode, {
          ok: false,
          pid: typeof rawBody["pid"] === "number" ? rawBody["pid"] : -1,
          killed: false,
          message: err.message,
          error: { code: err.code, message: err.message },
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  if (method === "GET" && pathname === "/v1/system/resources") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/system/resources.`,
      );
    }
    if (!ctx.resourceMonitorService) {
      throw new BusinessRouteError(
        503,
        "RESOURCE_MONITOR_UNAVAILABLE",
        "ResourceMonitorService is not configured.",
      );
    }
    const refreshParam =
      requestUrl.searchParams.get("refresh") ?? requestUrl.searchParams.get("force");
    const forceRefresh = refreshParam === "1" || refreshParam === "true" || refreshParam === "yes";
    const resources = await ctx.resourceMonitorService.getResources({ forceRefresh });
    writeJsonResponse(res, 200, resources);
    return true;
  }

  if (method === "GET" && pathname === "/v1/system/storage") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/system/storage.`,
      );
    }
    if (!ctx.storageQuotaService) {
      throw new BusinessRouteError(
        503,
        "STORAGE_QUOTA_UNAVAILABLE",
        "StorageQuotaService is not configured.",
      );
    }
    const refreshParam =
      requestUrl.searchParams.get("refresh") ?? requestUrl.searchParams.get("force");
    const refresh = refreshParam === "1" || refreshParam === "true" || refreshParam === "yes";
    const inventory = await ctx.storageQuotaService.getInventory({ refresh });
    writeJsonResponse(res, 200, inventory);
    return true;
  }

  if (method === "POST" && pathname === "/v1/system/storage/clean") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to clean local storage.`,
      );
    }
    if (!ctx.storageQuotaService) {
      throw new BusinessRouteError(
        503,
        "STORAGE_QUOTA_UNAVAILABLE",
        "StorageQuotaService is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const targetIds = Array.isArray(rawBody["targetIds"])
      ? rawBody["targetIds"].filter((v): v is string => typeof v === "string")
      : undefined;
    const actions = Array.isArray(rawBody["actions"])
      ? rawBody["actions"].filter((v): v is string => typeof v === "string")
      : undefined;
    const result = await ctx.storageQuotaService.clean({
      ...(targetIds !== undefined ? { targetIds } : {}),
      ...(actions !== undefined ? { actions } : {}),
    });
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "GET" && pathname === "/v1/system/storage/auto-cleanup") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access storage auto-cleanup settings.`,
      );
    }
    if (!ctx.storageQuotaService) {
      throw new BusinessRouteError(
        503,
        "STORAGE_QUOTA_UNAVAILABLE",
        "StorageQuotaService is not configured.",
      );
    }
    writeJsonResponse(res, 200, {
      ok: true,
      config: await ctx.storageQuotaService.getAutoCleanupConfig(),
    });
    return true;
  }

  if (method === "PUT" && pathname === "/v1/system/storage/auto-cleanup") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to update storage auto-cleanup settings.`,
      );
    }
    if (!ctx.storageQuotaService) {
      throw new BusinessRouteError(
        503,
        "STORAGE_QUOTA_UNAVAILABLE",
        "StorageQuotaService is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const patch = {
      ...(typeof rawBody["stateDbWalMaintenance"] === "boolean"
        ? { stateDbWalMaintenance: rawBody["stateDbWalMaintenance"] }
        : {}),
      ...(typeof rawBody["orphanAttachmentRetentionDays"] === "number"
        ? { orphanAttachmentRetentionDays: rawBody["orphanAttachmentRetentionDays"] }
        : {}),
      ...(typeof rawBody["archivedArtifactRetentionDays"] === "number"
        ? { archivedArtifactRetentionDays: rawBody["archivedArtifactRetentionDays"] }
        : {}),
      ...(typeof rawBody["sessionMediaRetentionDays"] === "number"
        ? { sessionMediaRetentionDays: rawBody["sessionMediaRetentionDays"] }
        : {}),
      ...(typeof rawBody["autoCleanDisposableOverQuota"] === "boolean"
        ? { autoCleanDisposableOverQuota: rawBody["autoCleanDisposableOverQuota"] }
        : {}),
    };
    const config = await ctx.storageQuotaService.updateAutoCleanupConfig(patch);
    writeJsonResponse(res, 200, { ok: true, config });
    return true;
  }

  if (method === "POST" && pathname === "/v1/system/storage/auto-cleanup/run") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to run storage auto-cleanup.`,
      );
    }
    if (!ctx.storageQuotaService) {
      throw new BusinessRouteError(
        503,
        "STORAGE_QUOTA_UNAVAILABLE",
        "StorageQuotaService is not configured.",
      );
    }
    const result = await ctx.storageQuotaService.runAutoCleanupNow();
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/resources/host-metrics") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access ${pathname}.`,
      );
    }
    const rawBody = await readJsonBody(req);
    if (ctx.businessService) {
      const result = ctx.businessService.ingestHostResourceMetrics(rawBody, trustedCallerScope);
      writeJsonResponse(res, 200, result);
      return true;
    }
    if (!ctx.resourceMonitorService) {
      throw new BusinessRouteError(
        503,
        "RESOURCE_MONITOR_UNAVAILABLE",
        "ResourceMonitorService is not configured.",
      );
    }
    const normalized = normalizeHostMetricsReport(rawBody);
    if (!normalized) {
      throw new BusinessRouteError(
        400,
        "INVALID_HOST_METRICS",
        "Request body must contain valid mainPid, electronProcesses, or coreServer metrics.",
      );
    }
    const result = ctx.resourceMonitorService.ingestHostMetrics(normalized);
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/v1/system/pty/kill") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to terminate PTY sessions.`,
      );
    }
    if (!ctx.resourceMonitorService) {
      throw new BusinessRouteError(
        503,
        "RESOURCE_MONITOR_UNAVAILABLE",
        "ResourceMonitorService is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      writeJsonResponse(res, 400, {
        ok: false,
        sessionId: "",
        killed: false,
        removed: false,
        message: "请求体必须是 JSON 对象。",
        error: { code: "INVALID_PARAMS", message: "请求体必须是 JSON 对象。" },
      });
      return true;
    }
    const signal = typeof rawBody["signal"] === "string" ? rawBody["signal"] : undefined;
    const outcome = await ctx.resourceMonitorService.killPtySession(rawBody["sessionId"], signal);
    writeJsonResponse(res, outcome.statusCode, {
      ...outcome.payload,
      ...(outcome.payload.ok
        ? {}
        : {
            error: {
              code: outcome.statusCode === 404 ? "PTY_NOT_FOUND" : "INVALID_PARAMS",
              message: outcome.payload.message,
            },
          }),
    });
    return true;
  }

  return false;
};
