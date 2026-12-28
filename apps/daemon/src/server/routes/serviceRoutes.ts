import { BusinessRouteError } from "../DaemonBusinessRoutes.js";
import { AgentAuxValidationError } from "../../agentAux/AgentAuxService.js";
import { handleQuotaRoute } from "../QuotaRoutes.js";

import { type RouteHandler, writeJsonResponse } from "./routeContext.js";
export const serviceRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/providers/probe") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" is not permitted to access /v1/providers/probe.`,
      );
    }
    if (!ctx.providerProbeService) {
      throw new BusinessRouteError(
        503,
        "PROVIDER_PROBE_UNAVAILABLE",
        "PrismuxProviderProbeService is not configured.",
      );
    }
    const providerParam = requestUrl.searchParams.get("provider");
    const hasProvidersParam = requestUrl.searchParams.has("providers");
    const providersParam = hasProvidersParam
      ? (requestUrl.searchParams.get("providers") ?? "")
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p.length > 0)
      : undefined;
    const refreshParam = requestUrl.searchParams.get("refresh")?.trim().toLowerCase();
    const forceParam = requestUrl.searchParams.get("force")?.trim().toLowerCase();
    const includeAllParam = requestUrl.searchParams.get("includeAll")?.trim().toLowerCase();
    const deepScanParam = requestUrl.searchParams.get("deepScan")?.trim().toLowerCase();
    const refresh =
      refreshParam === "1" ||
      refreshParam === "true" ||
      forceParam === "1" ||
      forceParam === "true";
    const includeAll = includeAllParam === "1" || includeAllParam === "true";
    const deepScan = deepScanParam === "1" || deepScanParam === "true";
    const result = await ctx.providerProbeService.probeAll({
      provider: providerParam,
      ...(providersParam !== undefined ? { providers: providersParam } : {}),
      ...(includeAll ? { includeAll: true } : {}),
      ...(deepScan ? { deepScan: true } : {}),
      refresh,
    });
    writeJsonResponse(res, 200, result);
    return true;
  }

  if (pathname.startsWith("/v1/quota/")) {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    const quotaResponse = await handleQuotaRoute(
      {
        method,
        pathname,
        searchParams: requestUrl.searchParams,
        callerScope: trustedCallerScope,
      },
      ctx.quotaService,
    );
    if (quotaResponse !== null) {
      writeJsonResponse(res, quotaResponse.statusCode, quotaResponse.payload);
      return true;
    }
  }

  if (method === "GET" && pathname === "/v1/agent-aux/inspect") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      writeJsonResponse(res, 403, {
        ok: false,
        error: {
          code: "FORBIDDEN_SCOPE",
          message: `Scope "${trustedCallerScope}" is not permitted to inspect agent aux state.`,
        },
      });
      return true;
    }
    try {
      const result = await ctx.agentAuxService.inspect({
        provider: requestUrl.searchParams.get("provider") ?? undefined,
        sessionId: requestUrl.searchParams.get("sessionId") ?? undefined,
        cwd: requestUrl.searchParams.get("cwd") ?? undefined,
        etag:
          requestUrl.searchParams.get("etag") ??
          (typeof req.headers["if-none-match"] === "string"
            ? req.headers["if-none-match"].replace(/^W\/|^"|"$/g, "")
            : undefined),
      });
      if (result.etag) {
        res.setHeader("ETag", result.etag);
      }
      writeJsonResponse(res, 200, result);
    } catch (err) {
      if (err instanceof AgentAuxValidationError) {
        writeJsonResponse(res, err.statusCode, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  if (method === "GET" && pathname === "/v1/agent-aux/events") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res, requestUrl, true);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      writeJsonResponse(res, 403, {
        ok: false,
        error: {
          code: "FORBIDDEN_SCOPE",
          message: `Scope "${trustedCallerScope}" is not permitted to stream agent aux events.`,
        },
      });
      return true;
    }
    const query = {
      provider: requestUrl.searchParams.get("provider") ?? undefined,
      sessionId: requestUrl.searchParams.get("sessionId") ?? undefined,
      cwd: requestUrl.searchParams.get("cwd") ?? undefined,
    };
    let initialSnapshot;
    try {
      initialSnapshot = await ctx.agentAuxService.inspect(query);
    } catch (err) {
      if (err instanceof AgentAuxValidationError) {
        writeJsonResponse(res, err.statusCode, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return true;
      }
      throw err;
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let closed = false;
    let eventSeq = 0;
    const sendSnapshot = (payload: unknown): void => {
      if (closed || res.writableEnded || res.destroyed) return;
      eventSeq += 1;
      try {
        res.write(`id: ${eventSeq}\nevent: snapshot\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        cleanup(false);
      }
    };

    const watcher = ctx.agentAuxService.getWatcher();
    const unsubscribe = watcher.subscribe(
      query,
      (snapshot) => {
        sendSnapshot(snapshot);
      },
      initialSnapshot.etag ?? "",
    );

    const keepaliveTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup(false);
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        cleanup(false);
      }
    }, 25_000);
    keepaliveTimer.unref?.();

    const cleanup = (immediate: boolean): void => {
      if (closed) return;
      closed = true;
      clearInterval(keepaliveTimer);
      unsubscribe(immediate);
      ctx.activeSseCleanups.delete(onServerShutdown);
      try {
        if (!res.writableEnded) {
          res.end();
        }
      } catch {
        // Ignore stream shutdown errors.
      }
    };
    const onServerShutdown = (): void => {
      cleanup(true);
    };

    ctx.activeSseCleanups.add(onServerShutdown);
    req.once("close", () => cleanup(false));
    req.once("aborted", () => cleanup(false));
    res.once("close", () => cleanup(false));
    res.once("error", () => cleanup(false));

    sendSnapshot(initialSnapshot);
    return true;
  }

  return false;
};
