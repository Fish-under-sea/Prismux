import {
  type WallpaperImportRequest,
  type WallpaperRescanRequest,
} from "../../wallpapers/WallpaperMediaService.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import {
  type RouteHandler,
  RpcDispatchError,
  isRecord,
  WEB_WALLPAPER_AUTH_COOKIE,
  SCENE_WALLPAPER_AUTH_COOKIE,
  WEB_TOKEN_ROUTE_PREFIX,
  SCENE_TOKEN_ROUTE_PREFIX,
  parseWebTokenRoutePath,
  parseSceneTokenRoutePath,
  extractWebTokenRefererWallpaperId,
  readJsonBody,
  writeJsonResponse,
  MAX_IMPORT_JSON_BODY_BYTES,
} from "./routeContext.js";
export const wallpaperRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const rawPathPart = (req.url ?? "/").split("?")[0] ?? "/";
  if (
    rawPathPart.startsWith("/v1/wallpapers/") &&
    /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|\0/i.test(rawPathPart)
  ) {
    const parsedRawPathToken = rawPathPart.startsWith(WEB_TOKEN_ROUTE_PREFIX)
      ? parseWebTokenRoutePath(rawPathPart)
      : rawPathPart.startsWith(SCENE_TOKEN_ROUTE_PREFIX)
        ? parseSceneTokenRoutePath(rawPathPart)
        : null;
    const pathTokenScope =
      parsedRawPathToken !== null
        ? ctx.pairingManager.resolveTokenScope(parsedRawPathToken.token)
        : null;
    if (
      pathTokenScope === null &&
      ctx.authenticateHttpRequest(req, res, requestUrl, true) === null
    ) {
      return true;
    }
    writeJsonResponse(res, 403, {
      ok: false,
      error: {
        code: "PATH_TRAVERSAL_BLOCKED",
        message: "Path traversal is forbidden.",
      },
    });
    return true;
  }

  const pathname = requestUrl.pathname;

  if (method === "GET" && pathname === "/v1/wallpapers/inventory") {
    if (ctx.authenticateHttpRequest(req, res) === null) return true;
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    const advancedEngineEnabled = ctx.appearanceStore
      ? ctx.appearanceStore.get().config.wallpaper.advancedEngineEnabled
      : ctx.wallpaperService.isAdvancedEngineEnabled();
    let inventory = await ctx.wallpaperService.getInventory({
      advancedEngineEnabled,
    });
    if (ctx.appearanceStore?.isLegacyAdvancedEngineMigrationPending()) {
      const pendingWallpaper = ctx.appearanceStore.get().config.wallpaper;
      const selectedId = pendingWallpaper.selectedId;
      const matched = selectedId
        ? inventory.items.find(
            (item) => item.id === selectedId || `steam:${item.id}` === selectedId,
          )
        : undefined;
      const migratedToTrue = ctx.appearanceStore.resolveLegacyAdvancedEngineMigration(
        matched?.type ?? null,
      );
      if (migratedToTrue) {
        inventory = await ctx.wallpaperService.rescan({
          customDirs: pendingWallpaper.customDirs,
          steamRootOverride: pendingWallpaper.steamRootOverride,
          advancedEngineEnabled: true,
        });
      }
    }
    writeJsonResponse(res, 200, inventory);
    return true;
  }

  if (method === "POST" && pathname === "/v1/wallpapers/rescan") {
    if (ctx.authenticateHttpRequest(req, res) === null) return true;
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    const rescanReq: WallpaperRescanRequest = {};
    if (isRecord(rawBody)) {
      if (Array.isArray(rawBody["customDirs"])) {
        rescanReq.customDirs = rawBody["customDirs"].filter(
          (d): d is string => typeof d === "string",
        );
      }
      if (typeof rawBody["steamRootOverride"] === "string") {
        rescanReq.steamRootOverride = rawBody["steamRootOverride"];
      }
      if (typeof rawBody["advancedEngineEnabled"] === "boolean") {
        rescanReq.advancedEngineEnabled = rawBody["advancedEngineEnabled"];
      }
    }
    if (rescanReq.advancedEngineEnabled === undefined && ctx.appearanceStore) {
      rescanReq.advancedEngineEnabled =
        ctx.appearanceStore.get().config.wallpaper.advancedEngineEnabled;
    }
    const inventory = await ctx.wallpaperService.rescan(rescanReq);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, inventory);
    return true;
  }

  if (method === "POST" && pathname === "/v1/wallpapers/import") {
    if (ctx.authenticateHttpRequest(req, res) === null) return true;
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    const rawBody = await readJsonBody(req, MAX_IMPORT_JSON_BODY_BYTES);
    if (!isRecord(rawBody)) {
      throw new RpcDispatchError("invalid_params", "Import request body must be a JSON object.");
    }
    const importReq: WallpaperImportRequest = {
      ...(typeof rawBody["sourcePath"] === "string" ? { sourcePath: rawBody["sourcePath"] } : {}),
      ...(typeof rawBody["fileName"] === "string"
        ? { fileName: rawBody["fileName"] }
        : typeof rawBody["filename"] === "string"
          ? { fileName: rawBody["filename"] }
          : typeof rawBody["name"] === "string"
            ? { fileName: rawBody["name"] }
            : {}),
      ...(typeof rawBody["base64"] === "string"
        ? { base64: rawBody["base64"] }
        : typeof rawBody["dataBase64"] === "string"
          ? { base64: rawBody["dataBase64"] }
          : typeof rawBody["contentBase64"] === "string"
            ? { base64: rawBody["contentBase64"] }
            : {}),
      ...(typeof rawBody["title"] === "string" ? { title: rawBody["title"] } : {}),
    };
    const result = await ctx.wallpaperService.importWallpaper(importReq);
    ctx.diagnosticsService?.clearCache();
    writeJsonResponse(res, 200, { ok: true, ...result });
    return true;
  }

  if ((method === "GET" || method === "HEAD") && pathname.startsWith("/v1/wallpapers/preview/")) {
    if (ctx.authenticateHttpRequest(req, res, requestUrl, true) === null) {
      return true;
    }
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    const rawId = pathname.slice("/v1/wallpapers/preview/".length);
    await ctx.wallpaperService.servePreview(rawId, req, res);
    return true;
  }

  if ((method === "GET" || method === "HEAD") && pathname.startsWith("/v1/wallpapers/media/")) {
    if (ctx.authenticateHttpRequest(req, res, requestUrl, true) === null) {
      return true;
    }
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    const rawId = pathname.slice("/v1/wallpapers/media/".length);
    await ctx.wallpaperService.serveMedia(rawId, req, res);
    return true;
  }

  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/v1/wallpapers/web-t" || pathname.startsWith(WEB_TOKEN_ROUTE_PREFIX))
  ) {
    const parsed = parseWebTokenRoutePath(pathname);
    const trustedScope =
      parsed !== null ? ctx.pairingManager.resolveTokenScope(parsed.token) : null;
    if (parsed === null || trustedScope === null) {
      writeJsonResponse(res, 401, {
        ok: false,
        error: {
          code: "unauthorized",
          message: "Missing or invalid Bearer token.",
        },
      });
      return true;
    }
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    if (parsed.rawId.length === 0) {
      writeJsonResponse(res, 404, {
        ok: false,
        error: { code: "WALLPAPER_NOT_FOUND", message: "Missing wallpaper id." },
      });
      return true;
    }
    const advancedEngineEnabled = ctx.appearanceStore
      ? ctx.appearanceStore.get().config.wallpaper.advancedEngineEnabled
      : ctx.wallpaperService.isAdvancedEngineEnabled();
    if (advancedEngineEnabled && (await ctx.wallpaperService.isWebWallpaperId(parsed.rawId))) {
      ctx.lastWebWallpaperIdByToken.delete(parsed.token);
      ctx.lastWebWallpaperIdByToken.set(parsed.token, parsed.rawId);
      if (ctx.lastWebWallpaperIdByToken.size > 256) {
        const oldestToken = ctx.lastWebWallpaperIdByToken.keys().next().value;
        if (oldestToken !== undefined) {
          ctx.lastWebWallpaperIdByToken.delete(oldestToken);
        }
      }
    }
    const refererWallpaperId =
      extractWebTokenRefererWallpaperId(req, parsed.token) ??
      ctx.lastWebWallpaperIdByToken.get(parsed.token) ??
      null;
    await ctx.wallpaperService.serveWebAsset(parsed.rawId, parsed.relPath, req, res, {
      refererWallpaperId,
      advancedEngineEnabled,
    });
    return true;
  }

  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/v1/wallpapers/scene-t" || pathname.startsWith(SCENE_TOKEN_ROUTE_PREFIX))
  ) {
    const parsed = parseSceneTokenRoutePath(pathname);
    const trustedScope =
      parsed !== null ? ctx.pairingManager.resolveTokenScope(parsed.token) : null;
    if (parsed === null || trustedScope === null) {
      writeJsonResponse(res, 401, {
        ok: false,
        error: {
          code: "unauthorized",
          message: "Missing or invalid Bearer token.",
        },
      });
      return true;
    }
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    if (parsed.rawId.length === 0) {
      writeJsonResponse(res, 404, {
        ok: false,
        error: { code: "WALLPAPER_NOT_FOUND", message: "Missing wallpaper id." },
      });
      return true;
    }
    const advancedEngineEnabled = ctx.appearanceStore
      ? ctx.appearanceStore.get().config.wallpaper.advancedEngineEnabled
      : ctx.wallpaperService.isAdvancedEngineEnabled();
    await ctx.wallpaperService.serveSceneAsset(parsed.rawId, parsed.relPath, req, res, {
      advancedEngineEnabled,
    });
    return true;
  }

  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/v1/wallpapers/scene" || pathname.startsWith("/v1/wallpapers/scene/"))
  ) {
    if (ctx.authenticateHttpRequest(req, res, requestUrl, true) === null) {
      return true;
    }
    const sceneQueryToken = requestUrl.searchParams.get("token")?.trim();
    if (sceneQueryToken && sceneQueryToken.length > 0) {
      res.setHeader(
        "set-cookie",
        `${SCENE_WALLPAPER_AUTH_COOKIE}=${encodeURIComponent(sceneQueryToken)}; HttpOnly; SameSite=Lax; Path=/v1/wallpapers/scene/`,
      );
    }
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    const suffix = pathname.slice("/v1/wallpapers/scene/".length);
    const slashIdx = suffix.indexOf("/");
    const rawId = slashIdx >= 0 ? suffix.slice(0, slashIdx) : suffix;
    const relPath = slashIdx >= 0 ? suffix.slice(slashIdx + 1) : "";
    if (rawId.length === 0) {
      writeJsonResponse(res, 404, {
        ok: false,
        error: { code: "WALLPAPER_NOT_FOUND", message: "Missing wallpaper id." },
      });
      return true;
    }
    const advancedEngineEnabled = ctx.appearanceStore
      ? ctx.appearanceStore.get().config.wallpaper.advancedEngineEnabled
      : ctx.wallpaperService.isAdvancedEngineEnabled();
    await ctx.wallpaperService.serveSceneAsset(rawId, relPath, req, res, {
      advancedEngineEnabled,
    });
    return true;
  }

  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/v1/wallpapers/web" || pathname.startsWith("/v1/wallpapers/web/"))
  ) {
    if (ctx.authenticateHttpRequest(req, res, requestUrl, true) === null) {
      return true;
    }
    const webQueryToken = requestUrl.searchParams.get("token")?.trim();
    if (webQueryToken && webQueryToken.length > 0) {
      // Scope cookie strictly to /v1/wallpapers/web/ so relative subresources (JS/CSS/assets) inside
      // Steam Web wallpaper iframes authenticate seamlessly without exposing token to other routes.
      res.setHeader(
        "set-cookie",
        `${WEB_WALLPAPER_AUTH_COOKIE}=${encodeURIComponent(webQueryToken)}; HttpOnly; SameSite=Lax; Path=/v1/wallpapers/web/`,
      );
    }
    if (!ctx.wallpaperService) {
      throw new BusinessRouteError(
        503,
        "WALLPAPER_UNAVAILABLE",
        "WallpaperMediaService is not configured.",
      );
    }
    req.socket?.setTimeout?.(0);
    res.setTimeout?.(0);
    const suffix = pathname.slice("/v1/wallpapers/web/".length);
    const slashIdx = suffix.indexOf("/");
    const rawId = slashIdx >= 0 ? suffix.slice(0, slashIdx) : suffix;
    const relPath = slashIdx >= 0 ? suffix.slice(slashIdx + 1) : "";
    if (rawId.length === 0) {
      writeJsonResponse(res, 404, {
        ok: false,
        error: { code: "WALLPAPER_NOT_FOUND", message: "Missing wallpaper id." },
      });
      return true;
    }
    const advancedEngineEnabled = ctx.appearanceStore
      ? ctx.appearanceStore.get().config.wallpaper.advancedEngineEnabled
      : ctx.wallpaperService.isAdvancedEngineEnabled();
    await ctx.wallpaperService.serveWebAsset(rawId, relPath, req, res, {
      advancedEngineEnabled,
    });
    return true;
  }

  return false;
};
