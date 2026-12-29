import {
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_REASONING_SLIDER_CONFIG,
  DEFAULT_THINKING_INDICATOR_CONFIG,
  THINKING_GIF_MAX_STORED_BYTES,
  applyPrismuxAppearanceToDocument,
  bytesToBase64,
  installPrismuxFloatingScrollbars,
  installPrismuxShellCutout,
  normalizeAppearanceConfig,
  normalizeThinkingIndicatorConfig,
  resolveBasePolarity,
  setThemeModeWithGlassAutoWake,
  type AppearanceConfig,
  type DeepPartialAppearanceConfig,
  type ReasoningSliderConfig,
  type ThemeMode,
  type ThinkingGifOptimizationResult,
  type ThinkingGifResolvedUrls,
} from "@prismux/appearance";
import {
  installGlobalSeasonalBridge,
  refreshSeasonalClock,
  updateSeasonalAtmosphereConfig,
} from "./seasonal/seasonalSceneBridge";
import {
  createBlobUrlRegistry,
  type BlobUrlRegistry,
  type SystemFontsResult,
  type WallpaperHostAdapter,
  type WallpaperInventoryResult,
  type WallpaperItem,
  type WallpaperSettingsState,
  type WallpaperSettingsTabId,
  type WallpaperStore,
} from "@prismux/wallpaper";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import {
  setAppearanceMode,
  subscribeRenderedAppearance,
  syncBrowserChromeTheme,
} from "../hooks/useTheme";
import { shallow } from "zustand/vanilla/shallow";
import { useStableCallback } from "../hooks/useStableCallback";
import { useMediaQuery } from "../hooks/useMediaQuery";
import type { AppRouter } from "../router";
import {
  collectDirtyFieldPaths,
  isPlainRecord,
  shareAppearanceSections,
  mergeHydratedAppearanceConfig,
  mergeHydratedWallpaperPatch,
} from "./appearanceHydrateMerge";
import {
  prismuxDaemonClient,
  type DaemonConnectionInfo,
  type DaemonKillStalePtyResponse,
  type DaemonKillSystemPortResponse,
  type DaemonSystemResourcesResponse,
  type PrismuxDaemonClient,
} from "./daemonClient";
import {
  createPrismuxTelemetryMirror,
  PrismuxTelemetryProvider,
  useOptionalPrismuxTelemetry,
  usePrismuxTelemetry,
  type PrismuxTelemetryContextValue,
} from "./PrismuxTelemetryContext";
import {
  APPEARANCE_STORAGE_KEY,
  WALLPAPER_STORAGE_KEY,
  ACTIVE_WALLPAPER_ITEM_STORAGE_KEY,
  readLocalJson,
  writeLocalJson,
  sanitizeAppearanceForStorage,
  mapDaemonWallpaperItem,
  createWallpaperSelectionObserver,
  rehydrateCachedWallpaperItem,
  appearanceToWallpaperPatch,
  diffWallpaperToAppearance,
  extractAppearanceConfigFromDaemonPayload,
  createInitialWallpaperStore,
} from "./runtimeWallpaper";
import {
  CHIEF_SLOT_SYNC_EVENT,
  DEFAULT_CHIEF_SLOT_STATE,
  DEFAULT_UPDATER_BADGE,
  normalizeDialMode,
  deriveUpdaterBadgeFromPayload,
  normalizeChiefSlotFromDaemonResponse,
  type PrismuxChiefSlotState,
  type PrismuxDialMode,
  type PrismuxUpdaterBadgeState,
} from "./runtimeStatus";
import { createWindowActivity } from "./windowActivity";
import type { PortsScanState } from "./statusBar/portsPolling";

export type { PrismuxChiefSlotState, PrismuxDialMode, PrismuxUpdaterBadgeState };
export { useOptionalPrismuxTelemetry, usePrismuxTelemetry, type PrismuxTelemetryContextValue };

export interface PrismuxPortsPopoverRequest {
  readonly id: number;
  readonly workspace?: string | null;
}

export interface PrismuxRuntimeContextValue {
  daemon: PrismuxDaemonClient;
  daemonInfo: DaemonConnectionInfo;
  appearance: AppearanceConfig;
  setAppearance: (next: AppearanceConfig | ((prev: AppearanceConfig) => AppearanceConfig)) => void;
  setThemeMode: (mode: ThemeMode) => void;
  thinkingGifUrls: ThinkingGifResolvedUrls | null;
  uploadThinkingGif: (result: ThinkingGifOptimizationResult) => Promise<AppearanceConfig>;
  resetThinkingGif: () => Promise<AppearanceConfig>;
  wallpaperStore: WallpaperStore;
  wallpaperHost: WallpaperHostAdapter;
  occluded: boolean;
  systemFonts: string[];
  refreshSystemFonts: (forceRefresh?: boolean) => Promise<string[]>;
  chiefSlot: PrismuxChiefSlotState;
  chiefProvider: string;
  dialMode: PrismuxDialMode;
  refreshChief: () => Promise<PrismuxChiefSlotState | null>;
  switchChief: (next: {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    defaultEffort?: string;
    dialMode?: PrismuxDialMode;
    secretaryName?: string;
  }) => Promise<void>;
  portsState: PortsScanState;
  refreshSystemPorts: (workspace?: string) => Promise<void>;
  killSystemPort: (pid: number) => Promise<DaemonKillSystemPortResponse>;
  systemResources: DaemonSystemResourcesResponse | null;
  resourcesLoading: boolean;
  resourcesError: string | null;
  refreshSystemResources: () => Promise<void>;
  killStalePty: (sessionId: string) => Promise<DaemonKillStalePtyResponse>;
  updaterBadge: PrismuxUpdaterBadgeState;
  refreshUpdaterStatus: () => Promise<void>;
  portsPopoverRequest: PrismuxPortsPopoverRequest | null;
  requestOpenPortsPopover: (workspace?: string | null) => void;
}

export interface PrismuxActionsContextValue {
  readonly daemon: PrismuxDaemonClient;
  readonly wallpaperStore: WallpaperStore;
  readonly wallpaperHost: WallpaperHostAdapter;
  readonly setAppearance: PrismuxRuntimeContextValue["setAppearance"];
  readonly setThemeMode: PrismuxRuntimeContextValue["setThemeMode"];
  readonly uploadThinkingGif: PrismuxRuntimeContextValue["uploadThinkingGif"];
  readonly resetThinkingGif: PrismuxRuntimeContextValue["resetThinkingGif"];
  readonly refreshSystemFonts: PrismuxRuntimeContextValue["refreshSystemFonts"];
  readonly refreshChief: PrismuxRuntimeContextValue["refreshChief"];
  readonly switchChief: PrismuxRuntimeContextValue["switchChief"];
  readonly refreshSystemPorts: PrismuxRuntimeContextValue["refreshSystemPorts"];
  readonly killSystemPort: PrismuxRuntimeContextValue["killSystemPort"];
  readonly refreshSystemResources: PrismuxRuntimeContextValue["refreshSystemResources"];
  readonly killStalePty: PrismuxRuntimeContextValue["killStalePty"];
  readonly refreshUpdaterStatus: PrismuxRuntimeContextValue["refreshUpdaterStatus"];
  readonly requestOpenPortsPopover: PrismuxRuntimeContextValue["requestOpenPortsPopover"];
}

export interface PrismuxThinkingIndicatorSlice {
  readonly thinkingIndicator: AppearanceConfig["thinkingIndicator"];
  readonly thinkingGifUrls: ThinkingGifResolvedUrls | null;
}

export interface PrismuxChiefSlotSlice {
  readonly chiefSlot: PrismuxChiefSlotState;
  readonly chiefProvider: string;
  readonly dialMode: PrismuxDialMode;
}

type PrismuxConnection = Pick<PrismuxRuntimeContextValue, "daemon" | "daemonInfo">;

interface PrismuxWindowActivity {
  readonly occluded: boolean;
  readonly immediate: boolean;
  readonly refresh: () => Promise<boolean>;
}

const PrismuxConnectionContext = createContext<PrismuxConnection | null>(null);
const PrismuxPortsPopoverContext = createContext<PrismuxPortsPopoverRequest | null>(null);
const PrismuxWindowActivityContext = createContext<PrismuxWindowActivity | null>(null);
const PrismuxGlassContext = createContext(false);
const PrismuxAppearanceContext = createContext<AppearanceConfig | null>(null);
const PrismuxActionsContext = createContext<PrismuxActionsContextValue | null>(null);
const PrismuxThinkingIndicatorContext = createContext<PrismuxThinkingIndicatorSlice | null>(null);
const PrismuxReasoningSliderContext = createContext<ReasoningSliderConfig | null>(null);
const PrismuxUpdaterBadgeContext = createContext<PrismuxUpdaterBadgeState | null>(null);
const PrismuxChiefSlotContext = createContext<PrismuxChiefSlotSlice | null>(null);

const DAEMON_SAVE_DEBOUNCE_MS = 320;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Unexpected FileReader result"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

type PrismuxTelemetryMirror = ReturnType<typeof createPrismuxTelemetryMirror>;

function withBooleanRefGuard(ref: { current: boolean }, fn: () => void): void {
  ref.current = true;
  try {
    fn();
  } finally {
    ref.current = false;
  }
}

async function waitForDaemonReady(args: {
  readonly initialInfo: DaemonConnectionInfo;
  readonly prismuxBridge: NonNullable<NonNullable<Window["desktopBridge"]>["prismux"]> | undefined;
  readonly isCancelled: () => boolean;
}): Promise<DaemonConnectionInfo> {
  let info = args.initialInfo;
  let wakePush: ((pushed: DaemonConnectionInfo) => void) | null = null;
  const unsubscribeReady =
    typeof args.prismuxBridge?.onDaemonReady === "function"
      ? args.prismuxBridge.onDaemonReady((pushed) => {
          if (!pushed?.ready || !pushed.baseUrl) return;
          const seeded = prismuxDaemonClient.seedConnectionInfo(pushed);
          wakePush?.(seeded);
        })
      : undefined;
  try {
    const maxRetries = 60;
    for (
      let attempt = 0;
      attempt < maxRetries && !args.isCancelled() && !info.ready;
      attempt += 1
    ) {
      const delayMs = attempt < 20 ? 60 : attempt < 40 ? 120 : 250;
      const pushedInfo = await new Promise<DaemonConnectionInfo | null>((resolve) => {
        const timer = setTimeout(() => {
          wakePush = null;
          resolve(null);
        }, delayMs);
        wakePush = (seeded) => {
          clearTimeout(timer);
          wakePush = null;
          resolve(seeded);
        };
      });
      if (args.isCancelled()) return info;
      info = pushedInfo ?? (await prismuxDaemonClient.getConnectionInfo(true));
    }
    return info;
  } finally {
    wakePush = null;
    unsubscribeReady?.();
  }
}

type PrismuxRuntimeContextBase = Omit<
  PrismuxRuntimeContextValue,
  "portsState" | "systemResources" | "resourcesLoading" | "resourcesError"
>;

function buildPrismuxRuntimeContextValue(
  base: PrismuxRuntimeContextBase,
  telemetryMirror: PrismuxTelemetryMirror,
): PrismuxRuntimeContextValue {
  return {
    ...base,
    get portsState() {
      return telemetryMirror.portsState;
    },
    get systemResources() {
      return telemetryMirror.systemResources;
    },
    get resourcesLoading() {
      return telemetryMirror.resourcesLoading;
    },
    get resourcesError() {
      return telemetryMirror.resourcesError;
    },
  };
}

function PrismuxRuntimeContextBridge({
  base,
  telemetryMirror,
  children,
}: {
  readonly base: PrismuxRuntimeContextBase;
  readonly telemetryMirror: PrismuxTelemetryMirror;
  readonly children: ReactNode;
}) {
  const value = buildPrismuxRuntimeContextValue(base, telemetryMirror);
  return (
    <PrismuxAppearanceContext.Provider value={base.appearance}>
      <PrismuxPortsPopoverContext.Provider value={base.portsPopoverRequest}>
        <PrismuxRuntimeContext.Provider value={value}>{children}</PrismuxRuntimeContext.Provider>
      </PrismuxPortsPopoverContext.Provider>
    </PrismuxAppearanceContext.Provider>
  );
}

const PrismuxRuntimeContext = createContext<PrismuxRuntimeContextValue | null>(null);

export interface PrismuxRuntimeProviderProps {
  readonly router?: AppRouter;
  readonly children: ReactNode;
}

function syncHostPolarity(cfg: AppearanceConfig) {
  setAppearanceMode(resolveBasePolarity(cfg));
}

function resolveThinkingGifUrls(
  indicator: AppearanceConfig["thinkingIndicator"],
  ready: boolean,
): ThinkingGifResolvedUrls | null {
  if (indicator.inlineGifDataUrl) {
    return {
      animatedUrl: indicator.inlineGifDataUrl,
      staticUrl: indicator.inlineStaticDataUrl || indicator.inlineGifDataUrl,
    };
  }
  if (ready && indicator.revision && !indicator.revision.startsWith("inline-")) {
    return prismuxDaemonClient.buildThinkingGifUrls(indicator.revision);
  }
  return null;
}

export function PrismuxRuntimeProvider({ router, children }: PrismuxRuntimeProviderProps) {
  const [daemonInfo, setDaemonInfo] = useState<DaemonConnectionInfo>(() =>
    prismuxDaemonClient.getCachedConnectionInfo(),
  );

  const [appearance, setAppearanceState] = useState<AppearanceConfig>(() => {
    const cached = readLocalJson<DeepPartialAppearanceConfig>(APPEARANCE_STORAGE_KEY);
    return normalizeAppearanceConfig(cached, DEFAULT_APPEARANCE_CONFIG);
  });

  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [chiefSlot, setChiefSlot] = useState<PrismuxChiefSlotState>(DEFAULT_CHIEF_SLOT_STATE);
  const chiefProvider = chiefSlot.provider;
  const dialMode = chiefSlot.dialMode;
  const chiefSlotRef = useRef<PrismuxChiefSlotState>(chiefSlot);
  const chiefSyncSeqRef = useRef<number>(0);
  const broadcastingChiefRef = useRef<boolean>(false);
  const [telemetryMirror] = useState(() => createPrismuxTelemetryMirror());
  const [updaterBadge, setUpdaterBadge] = useState<PrismuxUpdaterBadgeState>(DEFAULT_UPDATER_BADGE);
  const [portsPopoverRequest, setPortsPopoverRequest] = useState<PrismuxPortsPopoverRequest | null>(
    null,
  );
  const portsRequestSeqRef = useRef<number>(0);
  const reducedTransparency = useMediaQuery("(prefers-reduced-transparency: reduce)");
  const [gpuAvailable, setGpuAvailable] = useState(true);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 只有桌面主进程能异步推送 GPU 状态，卸载时必须退订 IPC。
  useEffect(() => {
    if (typeof window === "undefined") return;
    return window.desktopBridge?.onGpuCompositingChange?.(setGpuAvailable);
  }, []);

  const appearanceRef = useRef<AppearanceConfig>(appearance);

  const daemonReadyRef = useRef<boolean>(daemonInfo.ready);

  const hydratedFromDaemonRef = useRef<boolean>(false);
  const dirtyAppearancePathsRef = useRef<Set<string>>(new Set());
  const dirtyWallpaperPathsRef = useRef<Set<string>>(new Set());
  const syncingRef = useRef<boolean>(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleDaemonSave = useStableCallback(
    (nextAppearance: AppearanceConfig, nextWallpaper: WallpaperSettingsState) => {
      const hasDiskBackedThinkingGif =
        Boolean(nextAppearance.thinkingIndicator.revision) &&
        !nextAppearance.thinkingIndicator.revision.startsWith("inline-");
      const storageSafeAppearance = sanitizeAppearanceForStorage(
        nextAppearance,
        daemonReadyRef.current || hasDiskBackedThinkingGif,
      );
      writeLocalJson(APPEARANCE_STORAGE_KEY, storageSafeAppearance);
      writeLocalJson(WALLPAPER_STORAGE_KEY, nextWallpaper);
      if (!daemonReadyRef.current || !hydratedFromDaemonRef.current) {
        return;
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        void prismuxDaemonClient
          .saveAppearance({
            ...sanitizeAppearanceForStorage(nextAppearance, true),
            wallpaper: nextWallpaper,
          })
          .catch(() => {
            // Preserve local persistence even if daemon is restarting.
          });
      }, DAEMON_SAVE_DEBOUNCE_MS);
    },
  );

  const [wallpaperStore] = useState<WallpaperStore>(() => createInitialWallpaperStore(appearance));
  const lastSyncedWallpaperRef = useRef<WallpaperSettingsState | null>(null);

  const wallpaperActive = useSyncExternalStore(
    wallpaperStore.subscribe,
    () => Boolean(wallpaperStore.getSnapshot().settings.selectedId),
    () => Boolean(wallpaperStore.getServerSnapshot().settings.selectedId),
  );
  const [activity] = useState(() => createWindowActivity(wallpaperStore));
  const visibility = useSyncExternalStore(
    activity.subscribe,
    activity.getSnapshot,
    activity.getServerSnapshot,
  );
  const occluded = visibility !== "visible";
  const activityValue: PrismuxWindowActivity = {
    occluded,
    immediate: visibility === "hidden",
    refresh: activity.refresh,
  };
  const connection: PrismuxConnection = { daemon: prismuxDaemonClient, daemonInfo };
  const glassActive = appearance.themeMode === "glass" && appearance.glassPreset !== "off";

  const commitAppearance = (
    nextOrUpdater: AppearanceConfig | ((prev: AppearanceConfig) => AppearanceConfig),
    options?: { syncPolarity?: boolean },
  ) => {
    const prev = appearanceRef.current;
    const rawNext = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
    const normalized = shareAppearanceSections(prev, normalizeAppearanceConfig(rawNext));
    if (normalized === prev) {
      if (options?.syncPolarity) syncHostPolarity(prev);
      return;
    }
    if (!hydratedFromDaemonRef.current) {
      for (const path of collectDirtyFieldPaths(prev, normalized)) {
        dirtyAppearancePathsRef.current.add(path);
      }
    }
    appearanceRef.current = normalized;
    setAppearanceState(normalized);

    if (
      options?.syncPolarity ||
      normalized.themeMode !== prev.themeMode ||
      normalized.glassBasePolarity !== prev.glassBasePolarity
    ) {
      syncHostPolarity(normalized);
    }

    if (!syncingRef.current) {
      withBooleanRefGuard(syncingRef, () => {
        const currentWs = wallpaperStore.getSnapshot().settings;
        const patch = appearanceToWallpaperPatch(normalized, currentWs);
        if (Object.keys(patch).length > 0) {
          wallpaperStore.updateSettings(patch);
          const nextWs = wallpaperStore.getSnapshot().settings;
          if (!hydratedFromDaemonRef.current) {
            for (const path of collectDirtyFieldPaths(currentWs, nextWs)) {
              dirtyWallpaperPathsRef.current.add(path);
            }
          }
        }
        lastSyncedWallpaperRef.current = wallpaperStore.getSnapshot().settings;
      });
    }

    scheduleDaemonSave(normalized, wallpaperStore.getSnapshot().settings);
  };

  const setAppearance = (
    next: AppearanceConfig | ((prev: AppearanceConfig) => AppearanceConfig),
  ) => {
    commitAppearance(next);
  };

  const setThemeMode = useStableCallback((mode: ThemeMode) => {
    commitAppearance((prev) => setThemeModeWithGlassAutoWake(prev, mode), {
      syncPolarity: true,
    });
  });

  const thinkingGifUrls = resolveThinkingGifUrls(appearance.thinkingIndicator, daemonInfo.ready);

  const uploadThinkingGif = async (
    result: ThinkingGifOptimizationResult,
  ): Promise<AppearanceConfig> => {
    const gifBase64 = bytesToBase64(result.gifBytes);
    const staticPngBase64 = bytesToBase64(result.staticPngBytes);
    const info = await prismuxDaemonClient
      .getConnectionInfo()
      .catch(() => prismuxDaemonClient.getCachedConnectionInfo());

    if (info.ready) {
      const res = await prismuxDaemonClient.uploadThinkingGif({
        gifBase64,
        staticPngBase64,
        width: result.width,
        height: result.height,
        originalWidth: result.originalWidth,
        originalHeight: result.originalHeight,
        originalBytes: result.originalBytes,
        optimizedBytes: result.optimizedBytes,
        frameCount: result.frameCount,
        pixelCrisp: result.pixelCrisp,
        displaySizePx: appearanceRef.current.thinkingIndicator.displaySizePx,
      });
      const resolvedRevision =
        (typeof res.revision === "string" && res.revision.trim()) ||
        (typeof res.meta?.revision === "string" && res.meta.revision.trim()) ||
        (typeof res.thinkingIndicator?.revision === "string" &&
          res.thinkingIndicator.revision.trim()) ||
        `rev-${Date.now().toString(36)}`;
      const {
        inlineGifDataUrl: _gif,
        inlineStaticDataUrl: _png,
        ...restIndicator
      } = appearanceRef.current.thinkingIndicator;
      const nextConfig = normalizeAppearanceConfig({
        ...appearanceRef.current,
        thinkingIndicator: normalizeThinkingIndicatorConfig({
          ...restIndicator,
          mode: "custom",
          pixelCrisp: result.pixelCrisp,
          revision: resolvedRevision,
          width: result.width,
          height: result.height,
          originalWidth: result.originalWidth,
          originalHeight: result.originalHeight,
          originalBytes: result.originalBytes,
          optimizedBytes: result.optimizedBytes,
          frameCount: result.frameCount,
        }),
      });
      commitAppearance(nextConfig);
      return nextConfig;
    }

    if (result.gifBytes.length > THINKING_GIF_MAX_STORED_BYTES) {
      throw new Error(
        `压缩后的 GIF 体积（${Math.round(result.gifBytes.length / 1024)} KB）超过离线存储上限（${Math.round(THINKING_GIF_MAX_STORED_BYTES / 1024)} KB）。`,
      );
    }

    // Pure-Web offline fallback: bounded compressed data URLs only when Daemon is unavailable.
    const nextConfig = normalizeAppearanceConfig({
      ...appearanceRef.current,
      thinkingIndicator: normalizeThinkingIndicatorConfig({
        ...appearanceRef.current.thinkingIndicator,
        mode: "custom",
        pixelCrisp: result.pixelCrisp,
        revision: `inline-${Date.now().toString(36)}`,
        width: result.width,
        height: result.height,
        originalWidth: result.originalWidth,
        originalHeight: result.originalHeight,
        originalBytes: result.originalBytes,
        optimizedBytes: result.optimizedBytes,
        frameCount: result.frameCount,
        inlineGifDataUrl: `data:image/gif;base64,${gifBase64}`,
        inlineStaticDataUrl: `data:image/png;base64,${staticPngBase64}`,
      }),
    });
    commitAppearance(nextConfig);
    return nextConfig;
  };

  const resetThinkingGif = async (): Promise<AppearanceConfig> => {
    if (daemonReadyRef.current) {
      await prismuxDaemonClient.deleteThinkingGif().catch(() => undefined);
    }
    const prevDisplaySizePx = appearanceRef.current.thinkingIndicator.displaySizePx;
    const nextConfig = normalizeAppearanceConfig({
      ...appearanceRef.current,
      thinkingIndicator: {
        ...DEFAULT_THINKING_INDICATOR_CONFIG,
        displaySizePx: prevDisplaySizePx,
      },
    });
    commitAppearance(nextConfig);
    return nextConfig;
  };

  const [offlineWallpaperBlobs] = useState<BlobUrlRegistry>(() => createBlobUrlRegistry());
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 订阅独立壁纸库，统一持久化共享配置和回收离线媒体 URL。
  useEffect(() => {
    if (lastSyncedWallpaperRef.current === null) {
      lastSyncedWallpaperRef.current = wallpaperStore.getSnapshot().settings;
    }
    const selection = createWallpaperSelectionObserver(wallpaperStore, offlineWallpaperBlobs);
    const unsubscribe = wallpaperStore.subscribe(() => {
      const snap = wallpaperStore.getSnapshot();
      const nextWs = snap.settings;
      selection(snap);

      if (syncingRef.current) {
        lastSyncedWallpaperRef.current = nextWs;
        return;
      }

      const prevWs = lastSyncedWallpaperRef.current ?? nextWs;
      if (nextWs === prevWs) {
        return;
      }
      if (!hydratedFromDaemonRef.current) {
        for (const path of collectDirtyFieldPaths(prevWs, nextWs)) {
          dirtyWallpaperPathsRef.current.add(path);
        }
      }
      lastSyncedWallpaperRef.current = nextWs;

      const prevAppearance = appearanceRef.current;
      const { changed, next: nextAppearance } = diffWallpaperToAppearance(
        prevAppearance,
        prevWs,
        nextWs,
      );
      if (changed) {
        if (!hydratedFromDaemonRef.current) {
          for (const path of collectDirtyFieldPaths(prevAppearance, nextAppearance)) {
            dirtyAppearancePathsRef.current.add(path);
          }
        }
        const themeChanged =
          nextAppearance.themeMode !== prevAppearance.themeMode ||
          nextAppearance.glassBasePolarity !== prevAppearance.glassBasePolarity;
        appearanceRef.current = nextAppearance;
        setAppearanceState(nextAppearance);
        if (themeChanged) {
          syncHostPolarity(nextAppearance);
        }
      }

      scheduleDaemonSave(appearanceRef.current, nextWs);
    });
    return () => {
      unsubscribe();
      offlineWallpaperBlobs.revokeAll();
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      wallpaperStore.dispose();
    };
  }, [offlineWallpaperBlobs, scheduleDaemonSave, wallpaperStore]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 首帧同步根节点明暗和单层遮罩，卸载时释放 DOM 观察器。
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    syncHostPolarity(appearanceRef.current);
    const cutout = installPrismuxShellCutout(document);
    return () => cutout.dispose();
  }, []);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 在首帧后挂载浮动滚动条及其指针监听。
  useEffect(() => {
    if (typeof document === "undefined") return;
    const scrollbars = installPrismuxFloatingScrollbars(document);
    return () => scrollbars.dispose();
  }, []);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 在浏览器绘制前写入根节点外观、背景和启动标志。
  useLayoutEffect(() => {
    applyPrismuxAppearanceToDocument(appearance, {
      wallpaperActive,
      gpuAvailable,
      reducedTransparency,
      syncDarkClass: false,
    });
    if (typeof window !== "undefined") {
      const hostWin = window as unknown as {
        __pmxCinematicBootSplash?: boolean;
        __pmxSkipBootSplash?: boolean;
      };
      hostWin.__pmxCinematicBootSplash = appearance.enableCinematicBootSplash;
      hostWin.__pmxSkipBootSplash = appearance.skipBootSplash;
    }
    syncBrowserChromeTheme();
    // Defense-in-depth for Issue #4: in non-glass Light/Dark modes, Prismux's
    // syncBrowserChromeTheme() stamps an inline background-color on html/body
    // that would hide the Z-0 wallpaper stage. Clear it whenever wallpaper is active.
    if (wallpaperActive && !reducedTransparency && typeof document !== "undefined") {
      document.documentElement.style.removeProperty("background-color");
      document.body?.style.removeProperty("background-color");
    }
  }, [appearance, gpuAvailable, reducedTransparency, wallpaperActive]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 监听宿主主题写入，保留编辑器预览并重新应用强调色。
  useEffect(() => {
    return subscribeRenderedAppearance(() => {
      if (typeof document === "undefined") return;
      if (document.documentElement.dataset?.themeId === "__preview") return;
      const wallpaperActive = Boolean(wallpaperStore.getSnapshot().settings.selectedId);
      applyPrismuxAppearanceToDocument(appearanceRef.current, {
        wallpaperActive,
        gpuAvailable,
        reducedTransparency,
        syncDarkClass: false,
      });
    });
  }, [gpuAvailable, reducedTransparency, wallpaperStore]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 仅在壁纸可见时观察宿主追加的内联底色。
  useEffect(() => {
    if (!wallpaperActive || reducedTransparency || typeof document === "undefined") {
      return;
    }
    const stripInlineBackground = () => {
      if (document.documentElement.style.getPropertyValue("background-color")) {
        document.documentElement.style.removeProperty("background-color");
      }
      if (document.body?.style.getPropertyValue("background-color")) {
        document.body.style.removeProperty("background-color");
      }
    };
    stripInlineBackground();
    if (typeof MutationObserver === "undefined") {
      return;
    }
    const observer = new MutationObserver(() => {
      stripInlineBackground();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });
    if (document.body) {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["style"],
      });
    }
    return () => {
      observer.disconnect();
    };
  }, [reducedTransparency, wallpaperActive]);

  const refreshSystemFonts = async (forceRefresh = false): Promise<string[]> => {
    try {
      const response = await prismuxDaemonClient.getSystemFonts(forceRefresh);
      const fonts = Array.isArray(response?.fonts) ? response.fonts : [];
      setSystemFonts(fonts);
      return fonts;
    } catch {
      return [];
    }
  };

  const broadcastChiefSlot = (slot: PrismuxChiefSlotState) => {
    if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
    withBooleanRefGuard(broadcastingChiefRef, () => {
      window.dispatchEvent(
        new CustomEvent(CHIEF_SLOT_SYNC_EVENT, {
          detail: {
            provider: slot.provider,
            model: slot.model,
            reasoningEffort: slot.reasoningEffort,
            dialMode: slot.dialMode,
            secretaryName: slot.secretaryName,
            avatarRevision: slot.avatarRevision,
            agentsMdPath: slot.agentsMdPath,
            threadId: slot.threadId,
            serverThreadId: slot.serverThreadId,
          },
        }),
      );
    });
  };

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 接收其他页面和窗口发出的主秘书切换事件，卸载时退订。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleChiefSlotUpdated = (event: Event) => {
      if (broadcastingChiefRef.current) return;
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!isPlainRecord(detail)) return;
      const nextProvider =
        typeof detail.provider === "string" && detail.provider.trim().length > 0
          ? detail.provider.trim()
          : null;
      if (!nextProvider) return;
      chiefSyncSeqRef.current += 1;
      const prev = chiefSlotRef.current;
      const next: PrismuxChiefSlotState = {
        provider: nextProvider,
        model:
          detail.model !== undefined
            ? typeof detail.model === "string" && detail.model.trim().length > 0
              ? detail.model.trim()
              : null
            : prev.model,
        reasoningEffort:
          detail.reasoningEffort !== undefined
            ? typeof detail.reasoningEffort === "string" && detail.reasoningEffort.trim().length > 0
              ? detail.reasoningEffort.trim()
              : null
            : prev.reasoningEffort,
        dialMode: detail.dialMode ? normalizeDialMode(detail.dialMode) : prev.dialMode,
        secretaryName:
          detail.secretaryName !== undefined
            ? typeof detail.secretaryName === "string" && detail.secretaryName.trim().length > 0
              ? detail.secretaryName.trim()
              : null
            : prev.secretaryName,
        avatarRevision:
          detail.avatarRevision !== undefined
            ? typeof detail.avatarRevision === "string" && detail.avatarRevision.trim().length > 0
              ? detail.avatarRevision.trim()
              : null
            : prev.avatarRevision,
        agentsMdPath:
          detail.agentsMdPath !== undefined
            ? typeof detail.agentsMdPath === "string" && detail.agentsMdPath.trim().length > 0
              ? detail.agentsMdPath.trim()
              : null
            : prev.agentsMdPath,
        threadId:
          typeof detail.threadId === "string" && detail.threadId.trim().length > 0
            ? detail.threadId.trim()
            : prev.threadId,
        serverThreadId:
          detail.serverThreadId !== undefined
            ? typeof detail.serverThreadId === "string" && detail.serverThreadId.trim().length > 0
              ? detail.serverThreadId.trim()
              : null
            : prev.serverThreadId,
        hydrated: true,
      };
      if (shallow(prev, next)) return;
      chiefSlotRef.current = next;
      setChiefSlot(next);
    };
    window.addEventListener(CHIEF_SLOT_SYNC_EVENT, handleChiefSlotUpdated);
    return () => {
      window.removeEventListener(CHIEF_SLOT_SYNC_EVENT, handleChiefSlotUpdated);
    };
  }, []);

  const refreshChief = useStableCallback(async (): Promise<PrismuxChiefSlotState | null> => {
    const seq = ++chiefSyncSeqRef.current;
    try {
      const chief = await prismuxDaemonClient.getChief();
      if (seq !== chiefSyncSeqRef.current) {
        return chiefSlotRef.current;
      }
      const normalized = normalizeChiefSlotFromDaemonResponse(chief, chiefSlotRef.current);
      chiefSlotRef.current = normalized;
      setChiefSlot(normalized);
      broadcastChiefSlot(normalized);
      return normalized;
    } catch {
      return null;
    }
  });

  const switchChief = async (next: {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    defaultEffort?: string;
    dialMode?: PrismuxDialMode;
    secretaryName?: string;
  }): Promise<void> => {
    const seq = ++chiefSyncSeqRef.current;
    const prev = chiefSlotRef.current;
    const targetProvider = next.provider?.trim() || prev.provider;
    const targetDialMode = next.dialMode ?? prev.dialMode;
    const targetEffort =
      next.reasoningEffort !== undefined
        ? next.reasoningEffort.trim()
        : next.defaultEffort !== undefined
          ? next.defaultEffort.trim()
          : undefined;
    const optimistic: PrismuxChiefSlotState = {
      ...prev,
      provider: targetProvider,
      ...(next.model !== undefined ? { model: next.model.trim() || null } : {}),
      ...(targetEffort !== undefined ? { reasoningEffort: targetEffort || null } : {}),
      dialMode: targetDialMode,
      ...(next.secretaryName !== undefined
        ? { secretaryName: next.secretaryName.trim() || null }
        : {}),
      hydrated: true,
    };
    chiefSlotRef.current = optimistic;
    setChiefSlot(optimistic);
    broadcastChiefSlot(optimistic);
    try {
      const res = await prismuxDaemonClient.switchChief({
        provider: targetProvider,
        ...(next.model !== undefined ? { model: next.model.trim() } : {}),
        ...(targetEffort !== undefined
          ? { reasoningEffort: targetEffort, defaultEffort: targetEffort }
          : {}),
        dialMode: targetDialMode,
        ...(next.secretaryName !== undefined ? { secretaryName: next.secretaryName.trim() } : {}),
      });
      if (seq !== chiefSyncSeqRef.current) {
        return;
      }
      const normalized = normalizeChiefSlotFromDaemonResponse(res, optimistic);
      chiefSlotRef.current = normalized;
      setChiefSlot(normalized);
      broadcastChiefSlot(normalized);
    } catch {
      // Keep optimistic UI state when daemon is offline or restarting.
    }
  };

  const navigateToSettings = useStableCallback(
    (section: WallpaperSettingsTabId | "extensions" | "") => {
      const isAppearanceTarget = section === "appearance" || section === "extensions";
      const targetPath = isAppearanceTarget ? "/settings/appearance" : "/settings/wallpaper";
      const hash = section === "extensions" ? "appearance-extensions" : undefined;
      const search = section && !isAppearanceTarget ? ({ tab: section } as never) : undefined;
      if (router) {
        void router.navigate({
          to: targetPath as never,
          ...(search ? { search } : {}),
          ...(hash ? { hash } : {}),
        });
        return;
      }
      if (typeof window !== "undefined") {
        const query = section && !isAppearanceTarget ? `?tab=${encodeURIComponent(section)}` : "";
        const hashSuffix = hash ? `#${hash}` : "";
        window.location.hash = `#${targetPath}${query}${hashSuffix}`;
      }
    },
  );

  const lastSyncedWallpaperQueryRef = useRef<{
    steamRootOverride: string | undefined;
    customDir: string | undefined;
  }>({
    steamRootOverride: undefined,
    customDir: undefined,
  });

  const [wallpaperHost] = useState<WallpaperHostAdapter>(() => {
    const fetchInventory = async (opts?: {
      forceRefresh?: boolean;
      steamRootOverride?: string;
      customDir?: string;
    }): Promise<WallpaperInventoryResult> => {
      const info = await prismuxDaemonClient.getConnectionInfo(
        Boolean(opts?.forceRefresh) || !daemonReadyRef.current,
      );
      daemonReadyRef.current = info.ready;
      setDaemonInfo((prev) => (shallow(prev, info) ? prev : info));
      if (!info.ready) {
        return {
          wallpapers: [],
          steamRoots: [],
          customDir: opts?.customDir ?? "",
          error: null,
        };
      }
      try {
        const normalizedSteamOverride =
          opts?.steamRootOverride !== undefined ? opts.steamRootOverride.trim() : undefined;
        const normalizedCustomDir =
          opts?.customDir !== undefined ? opts.customDir.trim() : undefined;
        const steamOverrideChanged =
          normalizedSteamOverride !== undefined &&
          normalizedSteamOverride !== lastSyncedWallpaperQueryRef.current.steamRootOverride;
        const customDirChanged =
          normalizedCustomDir !== undefined &&
          normalizedCustomDir !== lastSyncedWallpaperQueryRef.current.customDir;
        const shouldRescan =
          Boolean(opts?.forceRefresh) || steamOverrideChanged || customDirChanged;
        const customDirs =
          normalizedCustomDir === undefined
            ? undefined
            : normalizedCustomDir.length > 0
              ? [normalizedCustomDir]
              : [];
        const res = shouldRescan
          ? await prismuxDaemonClient.rescanWallpapers(customDirs, normalizedSteamOverride)
          : await prismuxDaemonClient.getWallpaperInventory();
        if (normalizedSteamOverride !== undefined) {
          lastSyncedWallpaperQueryRef.current.steamRootOverride = normalizedSteamOverride;
        }
        if (normalizedCustomDir !== undefined) {
          lastSyncedWallpaperQueryRef.current.customDir = normalizedCustomDir;
        } else if (typeof res?.customWallpaperDir === "string") {
          lastSyncedWallpaperQueryRef.current.customDir = res.customWallpaperDir.trim();
        }
        const items = Array.isArray(res?.items)
          ? res.items.map((item) => mapDaemonWallpaperItem(item, prismuxDaemonClient))
          : [];
        return {
          wallpapers: items,
          steamRoots: Array.isArray(res?.steamRoots) ? res.steamRoots : [],
          customDir: typeof res?.customWallpaperDir === "string" ? res.customWallpaperDir : "",
          error: null,
        };
      } catch (err) {
        return {
          wallpapers: [],
          steamRoots: [],
          customDir: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const pickLocalFiles = async (): Promise<WallpaperItem[]> => {
      const bridge = typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
      if (!bridge || typeof bridge.pickWallpaperFiles !== "function") {
        return [];
      }
      const paths = await bridge.pickWallpaperFiles();
      if (!Array.isArray(paths) || paths.length === 0) {
        return [];
      }
      const imported: WallpaperItem[] = [];
      for (const filePath of paths) {
        try {
          const res = await prismuxDaemonClient.importWallpaperFile(filePath);
          if (res?.item) {
            imported.push(mapDaemonWallpaperItem(res.item, prismuxDaemonClient));
          }
        } catch {
          // Continue importing remaining selected files.
        }
      }
      if (imported.length > 0) {
        await wallpaperStore.refreshLibrary(adapter, false);
      }
      return imported;
    };

    const importLocalFiles = async (files: FileList | File[]): Promise<WallpaperItem[]> => {
      const list = Array.from(files);
      if (list.length === 0) return [];
      const info = await prismuxDaemonClient.getConnectionInfo();
      const imported: WallpaperItem[] = [];

      for (const file of list) {
        if (info.ready) {
          try {
            const base64 = await readFileAsBase64(file);
            const res = await prismuxDaemonClient.importWallpaperFile({
              fileName: file.name,
              base64,
            });
            if (res?.item) {
              imported.push(mapDaemonWallpaperItem(res.item, prismuxDaemonClient));
            }
          } catch {
            // Skip failed item while preserving others.
          }
        } else {
          const isVideo = file.type.startsWith("video/");
          const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const blobUrl = URL.createObjectURL(file);
          offlineWallpaperBlobs.track(id, blobUrl);
          imported.push({
            id,
            title: file.name.replace(/\.[^.]+$/, ""),
            type: isVideo ? "video" : "image",
            source: "custom",
            previewUrl: isVideo ? null : blobUrl,
            mediaUrl: blobUrl,
            filePath: null,
            width: null,
            height: null,
            orientation: "unknown",
            contentRating: "everyone",
          });
        }
      }
      return imported;
    };

    const selectDirectory = async (): Promise<string | null> => {
      const bridge = typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
      if (!bridge || typeof bridge.pickWallpaperDirectory !== "function") {
        return null;
      }
      return bridge.pickWallpaperDirectory();
    };

    const querySystemFonts = async (forceRefresh?: boolean): Promise<SystemFontsResult> => {
      try {
        const res = await prismuxDaemonClient.getSystemFonts(Boolean(forceRefresh));
        const fonts = Array.isArray(res?.fonts) ? res.fonts : [];
        setSystemFonts(fonts);
        return {
          fonts,
          approximate: Boolean(res?.approximate),
          error: null,
        };
      } catch (err) {
        return {
          fonts: [],
          approximate: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const adapter: WallpaperHostAdapter = {
      listWallpapers: fetchInventory,
      refreshSteamLibrary: (steamRootOverride) =>
        fetchInventory({
          forceRefresh: true,
          ...(steamRootOverride !== undefined ? { steamRootOverride } : {}),
        }),
      pickLocalFiles,
      importLocalFiles,
      selectDirectory,
      openSettingsSection: navigateToSettings,
      querySystemFonts,
      saveSettings: (settings) => {
        scheduleDaemonSave(appearanceRef.current, settings);
      },
      appearanceBridge: {
        onThemeModeChange: (mode) => {
          setThemeMode(mode);
        },
      },
    };

    return adapter;
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 启动后连接守护进程并合并期间的本地编辑，卸载时取消待处理的回调。
  useEffect(() => {
    const hydration = new AbortController();
    const { signal } = hydration;
    const hydrate = async () => {
      const prismuxBridge =
        typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
      const hasDesktopBridge = typeof prismuxBridge?.getDaemonInfo === "function";

      let info = await prismuxDaemonClient.getConnectionInfo(true);
      // Wait for Daemon /health via instant IPC push (onDaemonReady) raced with a fast adaptive
      // fallback poll so wallpaper & appearance hydration start within milliseconds of readiness.
      if (!info.ready && hasDesktopBridge) {
        info = await waitForDaemonReady({
          initialInfo: info,
          prismuxBridge,
          isCancelled: () => signal.aborted,
        });
      }

      if (signal.aborted) return;
      setDaemonInfo((prev) => (shallow(prev, info) ? prev : info));
      daemonReadyRef.current = info.ready;

      if (!info.ready) {
        hydratedFromDaemonRef.current = true;
        return;
      }

      // Fast-path seed: if localStorage already has the active wallpaper metadata for the
      // currently selectedId, hydrate it immediately with the fresh Daemon baseUrl/token so
      // WallpaperStage starts rendering at t = daemonReady + ~5ms before inventory scan finishes.
      const preSnap = wallpaperStore.getSnapshot();
      const preSelectedId = preSnap.settings.selectedId;
      let startedParallelInventoryRefresh = false;
      if (preSelectedId && preSnap.wallpapers.length === 0) {
        const cachedActiveRaw = readLocalJson<unknown>(ACTIVE_WALLPAPER_ITEM_STORAGE_KEY);
        const seededActive = rehydrateCachedWallpaperItem(cachedActiveRaw, prismuxDaemonClient);
        if (seededActive && seededActive.id === preSelectedId) {
          wallpaperStore.setWallpapers([seededActive]);
        }
        // Start full inventory fetch in parallel with /v1/appearance instead of waiting serially.
        startedParallelInventoryRefresh = true;
        void wallpaperStore.refreshLibrary(wallpaperHost, false);
      }

      // 1. Hydrate appearance + wallpaper settings from Daemon without clobbering startup user edits.
      let hydratedSuccessfully = false;
      let migratedWallpaperConfig = false;
      const hadStartupDirtyEdits = () =>
        dirtyAppearancePathsRef.current.size > 0 || dirtyWallpaperPathsRef.current.size > 0;
      let shouldPersistStartupEdits = false;
      try {
        const raw = await prismuxDaemonClient.getAppearance();
        if (!signal.aborted && isPlainRecord(raw)) {
          hydratedSuccessfully = true;
          const {
            appearance: remoteAppearance,
            wallpaperPatch,
            wallpaperMigrated,
          } = extractAppearanceConfigFromDaemonPayload(raw, appearanceRef.current);
          migratedWallpaperConfig = wallpaperMigrated;
          shouldPersistStartupEdits = hadStartupDirtyEdits();
          withBooleanRefGuard(syncingRef, () => {
            const mergedAppearance = shareAppearanceSections(
              appearanceRef.current,
              mergeHydratedAppearanceConfig(
                remoteAppearance,
                appearanceRef.current,
                dirtyAppearancePathsRef.current,
              ),
            );
            appearanceRef.current = mergedAppearance;
            setAppearanceState(mergedAppearance);
            syncHostPolarity(mergedAppearance);

            const currentWs = wallpaperStore.getSnapshot().settings;
            const safeWallpaperPatch = mergeHydratedWallpaperPatch(
              wallpaperPatch,
              currentWs,
              dirtyWallpaperPathsRef.current,
            );
            const mergedPatch: Partial<WallpaperSettingsState> = {
              ...safeWallpaperPatch,
              ...appearanceToWallpaperPatch(mergedAppearance, {
                ...currentWs,
                ...safeWallpaperPatch,
              }),
            };
            if (Object.keys(mergedPatch).length > 0) {
              wallpaperStore.updateSettings(mergedPatch);
            }
            lastSyncedWallpaperRef.current = wallpaperStore.getSnapshot().settings;
            writeLocalJson(APPEARANCE_STORAGE_KEY, mergedAppearance);
            writeLocalJson(WALLPAPER_STORAGE_KEY, wallpaperStore.getSnapshot().settings);
          });
        }
      } catch {
        // Keep local cache and retain dirty startup edits if daemon appearance endpoint isn't ready yet.
      }
      if (signal.aborted) return;

      if (hydratedSuccessfully) {
        hydratedFromDaemonRef.current = true;
        const shouldFlushBackToDaemon =
          migratedWallpaperConfig || shouldPersistStartupEdits || hadStartupDirtyEdits();
        dirtyAppearancePathsRef.current.clear();
        dirtyWallpaperPathsRef.current.clear();

        // Persist self-healed legacy wallpaper values or startup user edits made before hydration settled.
        if (shouldFlushBackToDaemon) {
          scheduleDaemonSave(appearanceRef.current, wallpaperStore.getSnapshot().settings);
        }
      }

      // 2. Hydrate chief thread status immediately; ensure wallpaper inventory is hydrated when
      // selectedId changed or was not already started in parallel above.
      const snap = wallpaperStore.getSnapshot();
      const activeSelectedId = snap.settings.selectedId;
      const needsImmediateWallpaperInventory =
        Boolean(activeSelectedId) && !snap.wallpapers.some((item) => item.id === activeSelectedId);
      if (needsImmediateWallpaperInventory) {
        if (!startedParallelInventoryRefresh || !snap.loading) {
          void wallpaperStore.refreshLibrary(wallpaperHost, false);
        }
      } else if (!startedParallelInventoryRefresh) {
        const scheduleDeferredLibraryRefresh = () => {
          if (signal.aborted) return;
          void wallpaperStore.refreshLibrary(wallpaperHost, false);
        };
        if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
          const handle = window.requestIdleCallback(scheduleDeferredLibraryRefresh, {
            timeout: 5_000,
          });
          signal.addEventListener("abort", () => window.cancelIdleCallback?.(handle), {
            once: true,
          });
        } else {
          const timer = setTimeout(scheduleDeferredLibraryRefresh, 5_000);
          signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
        }
      }

      void refreshChief();
    };

    // 在启动动画揭幕后挂载壁纸。动画被意外中断时仍能按时唤起守护进程。
    if (
      typeof document !== "undefined" &&
      document.documentElement?.dataset?.pmxBootSplashActive === "1"
    ) {
      const kick = () => {
        window.removeEventListener("prismux:boot-splash-complete", kick);
        clearTimeout(fallbackTimer);
        if (!signal.aborted) void hydrate();
      };
      const fallbackTimer = setTimeout(kick, 4_500);
      window.addEventListener("prismux:boot-splash-complete", kick, { once: true, signal });
      signal.addEventListener("abort", () => clearTimeout(fallbackTimer), { once: true });
    } else {
      void hydrate();
    }
    return () => hydration.abort();
  }, [refreshChief, scheduleDaemonSave, wallpaperHost, wallpaperStore]);

  const refreshSystemPorts = (workspace?: string): Promise<void> =>
    telemetryMirror.refreshSystemPorts(workspace);

  const killSystemPort = (pid: number): Promise<DaemonKillSystemPortResponse> =>
    telemetryMirror.killSystemPort(pid);

  const refreshSystemResources = (): Promise<void> => telemetryMirror.refreshSystemResources();

  const killStalePty = (sessionId: string): Promise<DaemonKillStalePtyResponse> =>
    telemetryMirror.killStalePty(sessionId);

  const refreshUpdaterStatus = async (): Promise<void> => {
    if (!daemonReadyRef.current) return;
    try {
      const status = await prismuxDaemonClient.fetchUpdaterStatus();
      setUpdaterBadge((prev) => deriveUpdaterBadgeFromPayload(status, prev));
    } catch {
      // Ignore transient updater poll failures.
    }
  };

  const requestOpenPortsPopover = (workspace?: string | null) => {
    portsRequestSeqRef.current += 1;
    setPortsPopoverRequest({
      id: portsRequestSeqRef.current,
      ...(workspace !== undefined ? { workspace } : {}),
    });
  };

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 连接时读取更新进度并订阅 SSE，断开连接时立即释放。
  useEffect(() => {
    if (!daemonInfo.ready) return;
    let cancelled = false;

    void prismuxDaemonClient
      .fetchUpdaterStatus()
      .then((status) => {
        if (cancelled) return;
        setUpdaterBadge((prev) => deriveUpdaterBadgeFromPayload(status, prev));
      })
      .catch(() => {});

    const unsubscribe = prismuxDaemonClient.subscribeUpdaterEvents((evt) => {
      if (cancelled) return;
      if (isPlainRecord(evt.data)) {
        const payload = isPlainRecord(evt.data.status) ? evt.data.status : evt.data;
        setUpdaterBadge((prev) => deriveUpdaterBadgeFromPayload(payload, prev));
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [daemonInfo.ready]);

  const contextBase: PrismuxRuntimeContextBase = {
    daemon: prismuxDaemonClient,
    daemonInfo,
    appearance,
    setAppearance,
    setThemeMode,
    thinkingGifUrls,
    uploadThinkingGif,
    resetThinkingGif,
    wallpaperStore,
    wallpaperHost,
    occluded,
    systemFonts,
    refreshSystemFonts,
    chiefSlot,
    chiefProvider,
    dialMode,
    refreshChief,
    switchChief,
    refreshSystemPorts,
    killSystemPort,
    refreshSystemResources,
    killStalePty,
    updaterBadge,
    refreshUpdaterStatus,
    portsPopoverRequest,
    requestOpenPortsPopover,
  };

  const actionsContextValue: PrismuxActionsContextValue = {
    daemon: prismuxDaemonClient,
    wallpaperStore,
    wallpaperHost,
    setAppearance,
    setThemeMode,
    uploadThinkingGif,
    resetThinkingGif,
    refreshSystemFonts,
    refreshChief,
    switchChief,
    refreshSystemPorts,
    killSystemPort,
    refreshSystemResources,
    killStalePty,
    refreshUpdaterStatus,
    requestOpenPortsPopover,
  };

  const thinkingIndicatorSlice: PrismuxThinkingIndicatorSlice = {
    thinkingIndicator: appearance.thinkingIndicator,
    thinkingGifUrls,
  };

  const reasoningSliderSlice: ReasoningSliderConfig =
    appearance.reasoningSlider ?? DEFAULT_REASONING_SLIDER_CONFIG;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 将外观配置同步到宿主和插件共用的节气桥。
  useEffect(() => {
    installGlobalSeasonalBridge();
    updateSeasonalAtmosphereConfig(appearance.seasonalAtmosphere);
  }, [appearance.seasonalAtmosphere]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 仅在前台维持跨日节气时钟，恢复时立即校准。
  useEffect(() => {
    if (typeof window === "undefined" || occluded) return;
    refreshSeasonalClock();
    const timer = window.setInterval(() => {
      refreshSeasonalClock();
    }, 15 * 60_000);
    return () => window.clearInterval(timer);
  }, [occluded]);

  const chiefSlotSlice: PrismuxChiefSlotSlice = {
    chiefSlot,
    chiefProvider,
    dialMode,
  };

  return (
    <PrismuxConnectionContext.Provider value={connection}>
      <PrismuxWindowActivityContext.Provider value={activityValue}>
        <PrismuxGlassContext.Provider value={glassActive}>
          <PrismuxActionsContext.Provider value={actionsContextValue}>
            <PrismuxThinkingIndicatorContext.Provider value={thinkingIndicatorSlice}>
              <PrismuxReasoningSliderContext.Provider value={reasoningSliderSlice}>
                <PrismuxUpdaterBadgeContext.Provider value={updaterBadge}>
                  <PrismuxChiefSlotContext.Provider value={chiefSlotSlice}>
                    <PrismuxRuntimeContextBridge
                      base={contextBase}
                      telemetryMirror={telemetryMirror}
                    >
                      <PrismuxTelemetryProvider
                        daemonReady={daemonInfo.ready}
                        occluded={occluded}
                        mirror={telemetryMirror}
                      >
                        {children}
                      </PrismuxTelemetryProvider>
                    </PrismuxRuntimeContextBridge>
                  </PrismuxChiefSlotContext.Provider>
                </PrismuxUpdaterBadgeContext.Provider>
              </PrismuxReasoningSliderContext.Provider>
            </PrismuxThinkingIndicatorContext.Provider>
          </PrismuxActionsContext.Provider>
        </PrismuxGlassContext.Provider>
      </PrismuxWindowActivityContext.Provider>
    </PrismuxConnectionContext.Provider>
  );
}

export function useOptionalPrismuxPortsPopoverRequest(): PrismuxPortsPopoverRequest | null {
  return useContext(PrismuxPortsPopoverContext);
}

export function useOptionalPrismuxConnection(): PrismuxConnection | null {
  return useContext(PrismuxConnectionContext);
}

export function usePrismuxConnection(): PrismuxConnection {
  const connection = useOptionalPrismuxConnection();
  if (!connection) throw new Error("守护进程连接需要在 PrismuxRuntimeProvider 内使用");
  return connection;
}

export function usePrismuxOccluded(): boolean {
  return useContext(PrismuxWindowActivityContext)?.occluded ?? false;
}

export function usePrismuxGlassActive(): boolean {
  return useContext(PrismuxGlassContext);
}

/** 外观设置仅跟踪配置与动图地址，避免因遮挡、端口和资源采样重绘。 */
export function usePrismuxAppearanceRuntime() {
  const appearance = useContext(PrismuxAppearanceContext);
  const actions = useOptionalPrismuxActions();
  const thinking = useOptionalPrismuxThinkingIndicator();
  if (!appearance || !actions || !thinking) {
    throw new Error("外观设置需要在 PrismuxRuntimeProvider 内使用");
  }
  return { ...actions, appearance, thinkingGifUrls: thinking.thinkingGifUrls };
}

export function usePrismuxWallpaperRuntime() {
  const connection = useOptionalPrismuxConnection();
  const activity = useContext(PrismuxWindowActivityContext);
  const actions = useOptionalPrismuxActions();
  if (!connection || !activity || !actions) {
    throw new Error("壁纸需要在 PrismuxRuntimeProvider 内使用");
  }
  const { wallpaperStore, wallpaperHost } = actions;
  return { ...connection, wallpaperStore, wallpaperHost, ...activity };
}

export function useOptionalPrismuxActions(): PrismuxActionsContextValue | null {
  return useContext(PrismuxActionsContext);
}

export function useOptionalPrismuxThinkingIndicator(): PrismuxThinkingIndicatorSlice | null {
  return useContext(PrismuxThinkingIndicatorContext);
}

export function useOptionalPrismuxReasoningSlider(): ReasoningSliderConfig | null {
  return useContext(PrismuxReasoningSliderContext);
}

export function useOptionalPrismuxUpdaterBadge(): PrismuxUpdaterBadgeState | null {
  return useContext(PrismuxUpdaterBadgeContext);
}

export function useOptionalPrismuxChiefSlot(): PrismuxChiefSlotSlice | null {
  return useContext(PrismuxChiefSlotContext);
}

export function useOptionalPrismuxRuntime(): PrismuxRuntimeContextValue | null {
  return useContext(PrismuxRuntimeContext);
}

export function usePrismuxRuntime(): PrismuxRuntimeContextValue {
  const ctx = useContext(PrismuxRuntimeContext);
  if (!ctx) {
    throw new Error("usePrismuxRuntime must be used inside <PrismuxRuntimeProvider />");
  }
  return ctx;
}
