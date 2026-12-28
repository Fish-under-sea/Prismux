import {
  handleThinkingGifHttpRoute,
  isThinkingGifRoute,
} from "../../appearance/ThinkingGifAssetStore.js";
import {
  handleChiefAvatarHttpRoute,
  isChiefAvatarRoute,
} from "../../chief/ChiefAvatarAssetStore.js";
import { BusinessRouteError } from "../DaemonBusinessRoutes.js";

import {
  type RouteHandler,
  RpcDispatchError,
  isRecord,
  readJsonBody,
  writeJsonResponse,
} from "./routeContext.js";
export const appearanceRoutes: RouteHandler = async (ctx, req, res, method, requestUrl) => {
  const pathname = requestUrl.pathname;
  if (method === "GET" && pathname === "/v1/system/fonts") {
    if (ctx.authenticateHttpRequest(req, res) === null) return true;
    const forceRefresh =
      requestUrl.searchParams.get("refresh") === "true" ||
      requestUrl.searchParams.get("force") === "true";
    const result = await ctx.fontService.listFonts(forceRefresh);
    writeJsonResponse(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "GET" && pathname === "/v1/appearance") {
    if (ctx.authenticateHttpRequest(req, res) === null) return true;
    if (!ctx.appearanceStore) {
      throw new BusinessRouteError(
        503,
        "APPEARANCE_UNAVAILABLE",
        "AppearanceConfigStore is not configured.",
      );
    }
    if (ctx.wallpaperService && ctx.appearanceStore.isLegacyAdvancedEngineMigrationPending()) {
      const pendingWallpaper = ctx.appearanceStore.get().config.wallpaper;
      const selectedId = pendingWallpaper.selectedId;
      let matchedType: "image" | "video" | "web" | "scene" | null = null;
      if (selectedId) {
        const probeInventory = await ctx.wallpaperService.getInventory({
          advancedEngineEnabled: false,
        });
        const matched = probeInventory.items.find(
          (item) => item.id === selectedId || `steam:${item.id}` === selectedId,
        );
        matchedType = matched?.type ?? null;
      }
      const migratedToTrue = ctx.appearanceStore.resolveLegacyAdvancedEngineMigration(matchedType);
      if (migratedToTrue) {
        await ctx.wallpaperService.rescan({
          customDirs: pendingWallpaper.customDirs,
          steamRootOverride: pendingWallpaper.steamRootOverride,
          advancedEngineEnabled: true,
        });
      }
    }
    const loaded = ctx.appearanceStore.get();
    writeJsonResponse(res, 200, {
      ok: true,
      ...loaded.config,
      recoveredFromCorruption: loaded.recoveredFromCorruption,
    });
    return true;
  }

  if (method === "PUT" && pathname === "/v1/appearance") {
    const trustedCallerScope = ctx.authenticateHttpRequest(req, res);
    if (trustedCallerScope === null) return true;
    if (trustedCallerScope !== "owner_chief") {
      throw new BusinessRouteError(
        403,
        "FORBIDDEN_SCOPE",
        `Scope "${trustedCallerScope}" cannot modify appearance settings.`,
      );
    }
    if (!ctx.appearanceStore) {
      throw new BusinessRouteError(
        503,
        "APPEARANCE_UNAVAILABLE",
        "AppearanceConfigStore is not configured.",
      );
    }
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      throw new RpcDispatchError("invalid_params", "Appearance payload must be a JSON object.");
    }
    const prevWallpaper = ctx.appearanceStore.get().config.wallpaper;
    const updated = ctx.appearanceStore.update(rawBody);
    const nextWallpaper = updated.wallpaper;
    const customDirsChanged =
      prevWallpaper.customDirs.length !== nextWallpaper.customDirs.length ||
      prevWallpaper.customDirs.some((dir, idx) => dir !== nextWallpaper.customDirs[idx]);
    const steamRootChanged = prevWallpaper.steamRootOverride !== nextWallpaper.steamRootOverride;
    const advancedEngineChanged =
      prevWallpaper.advancedEngineEnabled !== nextWallpaper.advancedEngineEnabled;
    if (ctx.wallpaperService && (customDirsChanged || steamRootChanged || advancedEngineChanged)) {
      await ctx.wallpaperService.rescan({
        customDirs: nextWallpaper.customDirs,
        steamRootOverride: nextWallpaper.steamRootOverride,
        advancedEngineEnabled: nextWallpaper.advancedEngineEnabled,
      });
    }
    writeJsonResponse(res, 200, { ok: true, ...updated });
    return true;
  }

  if (isThinkingGifRoute(pathname)) {
    return await handleThinkingGifHttpRoute({
      req,
      res,
      method,
      pathname,
      appearanceStore: ctx.appearanceStore,
      authenticate: (allowQueryToken) =>
        ctx.authenticateHttpRequest(req, res, requestUrl, allowQueryToken),
    });
  }

  if (isChiefAvatarRoute(pathname)) {
    return await handleChiefAvatarHttpRoute({
      req,
      res,
      method,
      pathname,
      chiefManager: ctx.chiefManager,
      authenticate: (allowQueryToken) =>
        ctx.authenticateHttpRequest(req, res, requestUrl, allowQueryToken),
    });
  }

  return false;
};
