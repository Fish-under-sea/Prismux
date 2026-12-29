import {
  normalizeAppearanceConfig,
  setThemeModeWithGlassAutoWake,
  type AppearanceConfig,
  type DeepPartialAppearanceConfig,
} from "@prismux/appearance";
import {
  createDefaultSettings,
  createWallpaperStore,
  normalizeWallpaperSettingsPatch,
  type BlobUrlRegistry,
  type UserPropDef,
  type UserPropType,
  type WallpaperItem,
  type WallpaperSettingsState,
  type WallpaperStore,
} from "@prismux/wallpaper";
import { getBrowserLocalStorage } from "../lib/storageFacade";
import { isPlainRecord, shareAppearanceSections } from "./appearanceHydrateMerge";
import type { DaemonWallpaperItemDto, PrismuxDaemonClient } from "./daemonClient";

export { APPEARANCE_STORAGE_KEY } from "../themeStorage";
export const WALLPAPER_STORAGE_KEY = "prismux.wallpaper.settings.v1";
export const ACTIVE_WALLPAPER_ITEM_STORAGE_KEY = "prismux.wallpaper.activeItem.v1";

const VALID_USER_PROP_TYPES = new Set<UserPropType>([
  "color",
  "bool",
  "slider",
  "combo",
  "text",
  "textinput",
  "file",
  "directory",
  "group",
  "other",
]);

export function readLocalJson<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = getBrowserLocalStorage()?.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function sanitizeAppearanceForStorage(
  cfg: AppearanceConfig,
  stripInlineBinary: boolean,
): AppearanceConfig {
  if (!stripInlineBinary) {
    return cfg;
  }
  const {
    inlineGifDataUrl: _gif,
    inlineStaticDataUrl: _png,
    ...cleanIndicator
  } = cfg.thinkingIndicator;
  return {
    ...cfg,
    thinkingIndicator: cleanIndicator,
  };
}

export function writeLocalJson(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    getBrowserLocalStorage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function clampInt(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(max, value)));
}

function normalizeUserProps(
  rawProps: DaemonWallpaperItemDto["userProperties"],
): UserPropDef[] | undefined {
  if (!Array.isArray(rawProps) || rawProps.length === 0) return undefined;
  return rawProps.map((prop) => {
    const ptype = VALID_USER_PROP_TYPES.has(prop.ptype as UserPropType)
      ? (prop.ptype as UserPropType)
      : "other";
    return {
      name: prop.name,
      ptype,
      text: prop.text,
      order: prop.order,
      value: prop.value,
      defaultValue: prop.defaultValue,
      overridden: prop.overridden,
      ...(prop.condition !== undefined ? { condition: prop.condition } : {}),
      ...(prop.min !== undefined ? { min: prop.min } : {}),
      ...(prop.max !== undefined ? { max: prop.max } : {}),
      ...(prop.step !== undefined ? { step: prop.step } : {}),
      ...(prop.options !== undefined ? { options: prop.options } : {}),
      ...(prop.fileType !== undefined ? { fileType: prop.fileType } : {}),
    };
  });
}

export function mapDaemonWallpaperItem(
  dto: DaemonWallpaperItemDto,
  daemon: PrismuxDaemonClient,
): WallpaperItem {
  const previewUrl = daemon.resolveMediaUrl(dto.previewUrl);
  const mediaUrl = daemon.resolveMediaUrl(dto.mediaUrl ?? dto.webEntryUrl ?? null);
  const userProperties = normalizeUserProps(dto.userProperties);
  return {
    id: dto.id,
    title: dto.title,
    type: dto.type,
    source: dto.source,
    previewUrl,
    mediaUrl,
    filePath: dto.filePath,
    ...(dto.dirPath !== undefined ? { dirPath: dto.dirPath } : {}),
    width: dto.width,
    height: dto.height,
    orientation: dto.orientation,
    contentRating: dto.contentRating,
    ...(userProperties !== undefined ? { userProperties } : {}),
    ...(dto.tags !== undefined ? { tags: dto.tags } : {}),
    ...(dto.schemeColor !== undefined ? { schemeColor: dto.schemeColor } : {}),
    ...(dto.builtinSceneId !== undefined ? { builtinSceneId: dto.builtinSceneId } : {}),
    ...(dto.sceneLiveSupported !== undefined ? { sceneLiveSupported: dto.sceneLiveSupported } : {}),
    ...(dto.webLiveSupported !== undefined ? { webLiveSupported: dto.webLiveSupported } : {}),
    ...(dto.fileSize !== undefined ? { fileSize: dto.fileSize } : {}),
    ...(dto.mtimeMs !== undefined ? { mtimeMs: dto.mtimeMs } : {}),
  };
}

function isCacheableActiveWallpaperItem(item: WallpaperItem): boolean {
  if (!item.id || item.source === "builtin") return false;
  if (item.mediaUrl?.startsWith("blob:") || item.mediaUrl?.startsWith("data:")) return false;
  return true;
}

export function rehydrateCachedWallpaperItem(
  raw: unknown,
  daemon: PrismuxDaemonClient,
): WallpaperItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const type = raw.type;
  const source = raw.source;
  if (
    id.length === 0 ||
    (type !== "video" && type !== "image" && type !== "web" && type !== "scene") ||
    (source !== "steam" && source !== "custom")
  ) {
    return null;
  }
  const sceneLiveSupported = raw.sceneLiveSupported === true;
  const mediaUrl =
    type === "web"
      ? daemon.buildMediaUrl("web", id, "index.html")
      : type === "scene" && source === "steam" && sceneLiveSupported
        ? daemon.buildMediaUrl("scene", id, "index.html")
        : daemon.buildMediaUrl("media", id);
  const previewUrl =
    typeof raw.previewUrl === "string" && raw.previewUrl.length > 0
      ? daemon.buildMediaUrl("preview", id)
      : null;
  return {
    id,
    title: typeof raw.title === "string" ? raw.title : id,
    type,
    source,
    previewUrl,
    mediaUrl,
    filePath: typeof raw.filePath === "string" ? raw.filePath : null,
    ...(typeof raw.dirPath === "string" ? { dirPath: raw.dirPath } : {}),
    width: typeof raw.width === "number" ? raw.width : null,
    height: typeof raw.height === "number" ? raw.height : null,
    orientation:
      raw.orientation === "landscape" ||
      raw.orientation === "portrait" ||
      raw.orientation === "square"
        ? raw.orientation
        : "unknown",
    contentRating:
      raw.contentRating === "everyone" ||
      raw.contentRating === "pg13" ||
      raw.contentRating === "mature"
        ? raw.contentRating
        : "unrated",
    ...(sceneLiveSupported ? { sceneLiveSupported: true } : {}),
    ...(raw.webLiveSupported === true ? { webLiveSupported: true } : {}),
    ...(typeof raw.schemeColor === "string" ? { schemeColor: raw.schemeColor } : {}),
  };
}

export function appearanceToWallpaperPatch(
  cfg: AppearanceConfig,
  current: WallpaperSettingsState,
): Partial<WallpaperSettingsState> {
  const patch: Partial<WallpaperSettingsState> = {};
  const setIfChanged = <K extends keyof WallpaperSettingsState>(
    key: K,
    nextVal: WallpaperSettingsState[K],
  ) => {
    if (current[key] !== nextVal) {
      patch[key] = nextVal;
    }
  };

  setIfChanged("themeMode", cfg.themeMode);
  if (
    current.glassColor.light !== cfg.glassColor ||
    current.glassColor.dark !== cfg.glassDarkColor
  ) {
    patch.glassColor = {
      light: cfg.glassColor,
      dark: cfg.glassDarkColor,
    };
  }
  setIfChanged("glassDarkSeparate", cfg.glassDarkSeparate);
  setIfChanged("glassAlpha", clampInt(100 - cfg.glassRegions.surface.op, 0, 100));
  setIfChanged("blur", clampInt(cfg.glassRegions.surface.blur, 0, 48));
  setIfChanged("glassFidelity", clampInt(cfg.glassFidelity, 0, 100));
  setIfChanged("thinkingMode", cfg.thinkingMode);
  setIfChanged("leftSidebarGlass", cfg.leftSidebarGlass);
  setIfChanged("titlebarGlass", cfg.titlebarGlass);
  setIfChanged("sidebarGlass", cfg.rightSidebarGlass);
  setIfChanged("sidebarFullClear", cfg.rightSidebarFullClear);

  const nextAccent = cfg.accentMode === "custom" ? cfg.accent : "";
  setIfChanged("accent", nextAccent);
  setIfChanged("uiColorCustom", cfg.uiColorCustom.enabled);
  setIfChanged("uiColorSend", cfg.uiColorCustom.send);
  setIfChanged("uiColorLink", cfg.uiColorCustom.link);
  setIfChanged("uiColorFileIcon", cfg.uiColorCustom.fileIcon);
  setIfChanged("uiColorTab", cfg.uiColorCustom.tab);
  setIfChanged("uiColorDeepDiving", cfg.uiColorCustom.deepDiving);
  setIfChanged("caretColor", cfg.caretColor);
  setIfChanged("globalFamily", cfg.typography.fontFamily);
  setIfChanged("terminalFamily", cfg.typography.codeFontFamily);

  const curColors = current.themeColors;
  if (
    curColors.primary.light !== cfg.typography.light.headingColor ||
    curColors.primary.dark !== cfg.typography.dark.headingColor ||
    curColors.secondary.light !== cfg.typography.light.textColor ||
    curColors.secondary.dark !== cfg.typography.dark.textColor ||
    curColors.muted.light !== cfg.typography.light.mutedColor ||
    curColors.muted.dark !== cfg.typography.dark.mutedColor
  ) {
    patch.themeColors = {
      primary: {
        light: cfg.typography.light.headingColor,
        dark: cfg.typography.dark.headingColor,
      },
      secondary: {
        light: cfg.typography.light.textColor,
        dark: cfg.typography.dark.textColor,
      },
      tertiary: { ...curColors.tertiary },
      muted: {
        light: cfg.typography.light.mutedColor,
        dark: cfg.typography.dark.mutedColor,
      },
    };
  }

  return patch;
}

export function diffWallpaperToAppearance(
  prevAppearance: AppearanceConfig,
  prevWs: WallpaperSettingsState,
  nextWs: WallpaperSettingsState,
): { changed: boolean; next: AppearanceConfig } {
  let changed = false;
  let next: AppearanceConfig = prevAppearance;

  if (nextWs.themeMode !== prevWs.themeMode && nextWs.themeMode !== next.themeMode) {
    next = setThemeModeWithGlassAutoWake(next, nextWs.themeMode);
    changed = true;
  }

  const surfaceOpChanged = nextWs.glassAlpha !== prevWs.glassAlpha;
  const surfaceBlurChanged = nextWs.blur !== prevWs.blur;
  if (surfaceOpChanged || surfaceBlurChanged) {
    const nextOp = clampInt(100 - nextWs.glassAlpha, 0, 100);
    const nextBlur = clampInt(nextWs.blur, 0, 40);
    if (next.glassRegions.surface.op !== nextOp || next.glassRegions.surface.blur !== nextBlur) {
      next = {
        ...next,
        glassPreset: next.glassPreset === "off" && next.themeMode !== "glass" ? "off" : "custom",
        glassRegions: {
          ...next.glassRegions,
          surface: { op: nextOp, blur: nextBlur },
        },
      };
      changed = true;
    }
  }

  if (
    nextWs.glassColor.light !== prevWs.glassColor.light ||
    nextWs.glassColor.dark !== prevWs.glassColor.dark ||
    nextWs.glassDarkSeparate !== prevWs.glassDarkSeparate
  ) {
    next = {
      ...next,
      glassColor: nextWs.glassColor.light || next.glassColor,
      glassDarkColor: nextWs.glassColor.dark || next.glassDarkColor,
      glassDarkSeparate: nextWs.glassDarkSeparate,
    };
    changed = true;
  }

  if (nextWs.glassFidelity !== prevWs.glassFidelity) {
    next = { ...next, glassFidelity: clampInt(nextWs.glassFidelity, 0, 100) };
    changed = true;
  }

  if (nextWs.thinkingMode !== prevWs.thinkingMode) {
    next = { ...next, thinkingMode: nextWs.thinkingMode };
    changed = true;
  }

  if (
    nextWs.leftSidebarGlass !== prevWs.leftSidebarGlass ||
    nextWs.titlebarGlass !== prevWs.titlebarGlass ||
    nextWs.sidebarGlass !== prevWs.sidebarGlass ||
    nextWs.sidebarFullClear !== prevWs.sidebarFullClear
  ) {
    next = {
      ...next,
      leftSidebarGlass: nextWs.leftSidebarGlass,
      titlebarGlass: nextWs.titlebarGlass,
      rightSidebarGlass: nextWs.sidebarGlass,
      rightSidebarFullClear: nextWs.sidebarFullClear,
    };
    changed = true;
  }

  if (nextWs.accent !== prevWs.accent) {
    next = {
      ...next,
      accentMode: nextWs.accent ? "custom" : "system",
      accent: nextWs.accent || next.accent,
    };
    changed = true;
  }

  if (
    nextWs.uiColorCustom !== prevWs.uiColorCustom ||
    nextWs.uiColorSend !== prevWs.uiColorSend ||
    nextWs.uiColorLink !== prevWs.uiColorLink ||
    nextWs.uiColorFileIcon !== prevWs.uiColorFileIcon ||
    nextWs.uiColorTab !== prevWs.uiColorTab ||
    nextWs.uiColorDeepDiving !== prevWs.uiColorDeepDiving
  ) {
    next = {
      ...next,
      uiColorCustom: {
        enabled: nextWs.uiColorCustom,
        send: nextWs.uiColorSend,
        link: nextWs.uiColorLink,
        fileIcon: nextWs.uiColorFileIcon,
        tab: nextWs.uiColorTab,
        deepDiving: nextWs.uiColorDeepDiving,
      },
    };
    changed = true;
  }

  if (nextWs.caretColor !== prevWs.caretColor) {
    next = { ...next, caretColor: nextWs.caretColor };
    changed = true;
  }

  if (
    nextWs.globalFamily !== prevWs.globalFamily ||
    nextWs.terminalFamily !== prevWs.terminalFamily ||
    nextWs.themeColors.primary.light !== prevWs.themeColors.primary.light ||
    nextWs.themeColors.primary.dark !== prevWs.themeColors.primary.dark ||
    nextWs.themeColors.secondary.light !== prevWs.themeColors.secondary.light ||
    nextWs.themeColors.secondary.dark !== prevWs.themeColors.secondary.dark ||
    nextWs.themeColors.muted.light !== prevWs.themeColors.muted.light ||
    nextWs.themeColors.muted.dark !== prevWs.themeColors.muted.dark
  ) {
    next = {
      ...next,
      typography: {
        ...next.typography,
        fontFamily: nextWs.globalFamily,
        codeFontFamily: nextWs.terminalFamily,
        light: {
          headingColor: nextWs.themeColors.primary.light,
          textColor: nextWs.themeColors.secondary.light,
          mutedColor: nextWs.themeColors.muted.light,
        },
        dark: {
          headingColor: nextWs.themeColors.primary.dark,
          textColor: nextWs.themeColors.secondary.dark,
          mutedColor: nextWs.themeColors.muted.dark,
        },
      },
    };
    changed = true;
  }

  const shared = changed
    ? shareAppearanceSections(prevAppearance, normalizeAppearanceConfig(next))
    : prevAppearance;
  return { changed: shared !== prevAppearance, next: shared };
}

export function extractAppearanceConfigFromDaemonPayload(
  raw: Record<string, unknown>,
  fallback: AppearanceConfig,
): {
  appearance: AppearanceConfig;
  wallpaperPatch: Partial<WallpaperSettingsState> | null;
  wallpaperMigrated: boolean;
} {
  const { ok: _ok, recoveredFromCorruption: _recovered, wallpaper, ...rest } = raw;
  const appearance = normalizeAppearanceConfig(rest as DeepPartialAppearanceConfig, fallback);
  if (!isPlainRecord(wallpaper)) {
    return { appearance, wallpaperPatch: null, wallpaperMigrated: false };
  }
  const rawPatch = wallpaper as Partial<WallpaperSettingsState>;
  const wallpaperPatch = normalizeWallpaperSettingsPatch(rawPatch);
  const wallpaperMigrated =
    wallpaperPatch.wallpaperOpacity !== rawPatch.wallpaperOpacity ||
    wallpaperPatch.scrim !== rawPatch.scrim ||
    wallpaperPatch.selectedId !== rawPatch.selectedId;
  return { appearance, wallpaperPatch, wallpaperMigrated };
}

export function createInitialWallpaperStore(appearance: AppearanceConfig): WallpaperStore {
  const rawCachedWs = readLocalJson<Partial<WallpaperSettingsState>>(WALLPAPER_STORAGE_KEY);
  const cachedWs = rawCachedWs ? normalizeWallpaperSettingsPatch(rawCachedWs) : null;
  const baseDefaults = createDefaultSettings();
  const mergedInitial: WallpaperSettingsState = {
    ...baseDefaults,
    ...cachedWs,
    glassColor: {
      ...baseDefaults.glassColor,
      ...cachedWs?.glassColor,
    },
    glassSurfacePolicy: {
      ...baseDefaults.glassSurfacePolicy,
      ...cachedWs?.glassSurfacePolicy,
    },
    themeColors: {
      primary: {
        ...baseDefaults.themeColors.primary,
        ...cachedWs?.themeColors?.primary,
      },
      secondary: {
        ...baseDefaults.themeColors.secondary,
        ...cachedWs?.themeColors?.secondary,
      },
      tertiary: {
        ...baseDefaults.themeColors.tertiary,
        ...cachedWs?.themeColors?.tertiary,
      },
      muted: {
        ...baseDefaults.themeColors.muted,
        ...cachedWs?.themeColors?.muted,
      },
    },
  };
  const syncedPatch = appearanceToWallpaperPatch(appearance, mergedInitial);
  const initialSettings: WallpaperSettingsState = {
    ...mergedInitial,
    ...syncedPatch,
  };
  return createWallpaperStore({
    settings: initialSettings,
    includeBuiltins: false,
  });
}

/** 选中项或库存变动时才查找媒体。普通窗口事件不扫描库存，也不重写缓存。 */
export function createWallpaperSelectionObserver(store: WallpaperStore, blobs: BlobUrlRegistry) {
  let previous = store.getSnapshot();
  return (snapshot: ReturnType<WallpaperStore["getSnapshot"]>) => {
    const {
      wallpapers,
      retainedWallpaper,
      settings: { selectedId },
    } = snapshot;
    const inventoryChanged = previous.wallpapers !== wallpapers;
    const selectionChanged =
      inventoryChanged ||
      previous.settings.selectedId !== selectedId ||
      previous.retainedWallpaper !== retainedWallpaper;
    previous = snapshot;
    if (inventoryChanged) blobs.reconcile(wallpapers);
    if (!selectionChanged || !selectedId) return;
    const item =
      wallpapers.find((entry) => entry.id === selectedId) ??
      (retainedWallpaper?.id === selectedId ? retainedWallpaper : null);
    if (item && isCacheableActiveWallpaperItem(item)) {
      writeLocalJson(ACTIVE_WALLPAPER_ITEM_STORAGE_KEY, item);
    }
  };
}
