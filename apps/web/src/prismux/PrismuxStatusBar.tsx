import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@prismux/client-runtime/environment";
import type { EnvironmentPresentationWithProviders } from "@prismux/client-runtime/state/presentation";
import { refreshUsageLimits } from "@prismux/client-runtime/state/usage";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type PrismuxKeepAwakeState,
  type ProviderInstanceId,
  type ServerProvider,
} from "@prismux/core-contracts";
import { useRouterState } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { CheckIcon, CoffeeIcon, CpuIcon, NetworkIcon, RefreshCwIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { Popover, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  getClientSettings,
  subscribeClientSettings,
  useUpdatePrimarySettings,
} from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { SeasonalStatusBarBadge } from "./seasonal/SeasonalStatusBarBuildup";
import { ensureLocalApi } from "~/localApi";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
  disambiguateProviderInstanceDisplayNames,
  orderProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { useProject, useQuietThreadProjection, useQuietThreadShells } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { runningThreadKeepAliveAtom } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolveThreadRouteRef } from "~/threadRoutes";
import { AgentBrandLogo } from "./agentBrand";
import type {
  DaemonOfficialQuotaSummaryResponse,
  DaemonSystemResourcesResponse,
} from "./daemonClient";
import {
  useOptionalPrismuxConnection,
  useOptionalPrismuxPortsPopoverRequest,
  useOptionalPrismuxUpdaterBadge,
  usePrismuxOccluded,
} from "./PrismuxRuntimeProvider";
import { useOptionalPrismuxTelemetry } from "./PrismuxTelemetryContext";
import {
  KeepAwakeStatusPopover,
  type KeepAwakeStatusPopoverProps,
} from "./statusBar/KeepAwakeStatusPopover";
import { INITIAL_PORTS_SCAN_STATE } from "./statusBar/portsPolling";
import { PortsStatusPopover } from "./statusBar/PortsStatusPopover";
import {
  aggregateQuotaSummary,
  buildQuotaStatusBarDisplay,
  detectCompletedAntigravityTurns,
  isAntigravityEnabledAndAuthenticated,
  isAntigravityQuotaAuthAllowed,
  isUpstreamProviderQuotaEligible,
  loadQuotaPreferences,
  saveQuotaPreferences,
  scheduleSwrQuotaFollowUp,
  shouldFetchAntigravityCreditsOnPopoverOpen,
  shouldRefreshAntigravityOnManualClick,
  shouldShowStatusBarQuota,
  shouldTriggerAntigravityColdStartFetch,
  type AgyTurnTrackerMemory,
  type DaemonOfficialQuotaCreditsResponse,
  type QuotaPreferences,
  type QuotaStatusSummary,
  type QuotaTone,
} from "./statusBar/quotaStatus.logic";
import { QuotaStatusPopover } from "./statusBar/QuotaStatusPopover";
import { ResourcesStatusPopover } from "./statusBar/ResourcesStatusPopover";
import {
  shouldOpenStatusBarContextMenu,
  STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS,
} from "./statusBar/statusBarContextMenuPolicy";
import {
  countActiveRunningThreads,
  deriveKeepAwakeState,
  loadKeepAwakeMode,
  PRISMUX_KEEP_AWAKE_SYNC_EVENT,
  resolveKeepAwakeLocale,
  saveKeepAwakeMode,
  type KeepAwakeMode,
} from "./statusBar/statusBarKeepAwake";
import {
  formatBytesCompact,
  formatCpuPercent,
  normalizeResourcesSummary,
} from "./statusBar/statusBarResources";
import { STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS } from "./statusBar/statusBarUsage";
import {
  DEFAULT_STATUS_BAR_VISIBILITY,
  loadStatusBarVisibility,
  saveStatusBarVisibility,
  STATUS_BAR_SEGMENT_IDS,
  toggleStatusBarSegment,
  type StatusBarSegmentId,
  type StatusBarVisibility,
} from "./statusBar/statusBarVisibility";
import { StatusBarPopoverPopup } from "./statusBar/StatusBarPopoverPopup";
import { UsageStatusSegment } from "./statusBar/UsageStatusSegment";
import { useResetCountdownClock } from "./statusBar/useResetCountdownClock";
import { usePrismuxTraySync } from "./usePrismuxTraySync";
import "./statusBar/statusBar.css";

export { STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS };
export const PRISMUX_STATUS_BAR_HEIGHT_PX = 20 as const;

const SEGMENT_LABELS = {
  usage: msg("Usage overview"),
  quota: msg("Live quota"),
  keepAwake: msg("Prevent computer sleep"),
  ports: msg("Listening ports indicator"),
  resources: msg("CPU / RAM breakdown"),
} satisfies Record<StatusBarSegmentId, ReturnType<typeof msg>>;

interface WakeLockSentinelLike {
  readonly released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
  removeEventListener?: (type: "release", listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  readonly wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
}

const RESOURCES_OPEN_POLL_MS = 3_000;
const RESOURCES_IDLE_POLL_MS = 15_000;
const RESOURCES_EARLY_WARMUP_MS = 1_200;

function quotaMiniBarColorClass(tone: QuotaTone): string {
  switch (tone) {
    case "critical":
      return "bg-[#ef4444]";
    case "warning":
      return "bg-[#f59e0b]";
    default:
      return "bg-[#22c55e]";
  }
}

// 浏览器可能在失焦时释放唤醒锁，重新可见后按需申请，卸载后不再接收迟到的结果。
function holdWebWakeLock(onChange: (active: boolean) => void) {
  const wakeLock =
    typeof navigator !== "undefined"
      ? (navigator as unknown as NavigatorWithWakeLock).wakeLock
      : undefined;
  if (!wakeLock?.request) return;
  const controller = new AbortController();
  const { signal } = controller;
  let current: WakeLockSentinelLike | undefined;
  let pending = false;

  const request = async () => {
    if (
      signal.aborted ||
      document.visibilityState === "hidden" ||
      pending ||
      (current && !current.released)
    )
      return;
    pending = true;
    try {
      const sentinel = await wakeLock.request("screen");
      if (signal.aborted) {
        void sentinel.release().catch(() => {});
        return;
      }
      current = sentinel;
      onChange(true);
      sentinel.addEventListener?.("release", () => {
        if (sentinel !== current) return;
        current = undefined;
        onChange(false);
      });
    } catch {
      if (!signal.aborted) onChange(false);
    } finally {
      pending = false;
    }
  };

  document.addEventListener("visibilitychange", request, { signal });
  void request();
  return () => {
    controller.abort();
    const sentinel = current;
    current = undefined;
    if (sentinel && !sentinel.released) void sentinel.release().catch(() => {});
    onChange(false);
  };
}

// Chromium 默认将 React 滚轮事件视作被动监听，横向滚动需要可取消的原生监听。
function bindStatusBarWheel(el: HTMLDivElement | null) {
  if (!el) return;
  const handleWheel = (event: WheelEvent) => {
    if (event.ctrlKey) return;
    if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    if (el.scrollWidth <= el.clientWidth + 1) return;
    let delta = event.deltaY;
    if (event.deltaMode === 1) delta *= 16;
    if (event.deltaMode === 2) delta *= el.clientWidth;
    const prevLeft = el.scrollLeft;
    el.scrollLeft += delta;
    if (el.scrollLeft !== prevLeft) {
      event.preventDefault();
    }
  };
  el.addEventListener("wheel", handleWheel, { passive: false });
  return () => {
    el.removeEventListener("wheel", handleWheel);
  };
}

function collectStatusBarProviders(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
) {
  const providersList: ServerProvider[] = [];
  const configuredEntries: ProviderInstanceEntry[] = [];
  const mergedOrder: ProviderInstanceId[] = [];
  const seenOrderIds = new Set<ProviderInstanceId>();
  for (const presentation of presentations.values()) {
    const config = presentation.serverConfig;
    const providers = config?.providers;
    const providerOrder = config?.settings?.providerOrder;
    if (Array.isArray(providerOrder)) {
      for (const id of providerOrder) {
        if (!seenOrderIds.has(id)) {
          seenOrderIds.add(id);
          mergedOrder.push(id);
        }
      }
    }
    if (Array.isArray(providers)) {
      providersList.push(...providers);
      const derived = deriveProviderInstanceEntries(providers);
      const branded = config?.settings
        ? brandProviderInstanceEntries(derived, config.settings)
        : derived;
      const ordered = orderProviderInstanceEntries(branded, providerOrder);
      configuredEntries.push(...disambiguateProviderInstanceDisplayNames(ordered));
    }
  }
  return {
    allProviders: providersList,
    statusBarProviderDisplayOptions: {
      entries: configuredEntries,
      providerOrder: mergedOrder,
    },
  };
}

function collectQuotaResetTimes(
  allProviders: readonly ServerProvider[],
  daemonQuota: DaemonOfficialQuotaSummaryResponse | null,
) {
  const times: number[] = [];
  const agyAllowed = isAntigravityQuotaAuthAllowed(allProviders);
  const agySnapshot = daemonQuota?.antigravity;
  const agyWindows =
    agyAllowed && agySnapshot?.status === "ok" && agySnapshot.available
      ? agySnapshot.windows
      : undefined;
  if (Array.isArray(agyWindows)) {
    for (const win of agyWindows) {
      if (typeof win.resetAtMs === "number" && Number.isFinite(win.resetAtMs)) {
        times.push(win.resetAtMs);
      } else if (typeof win.resetAtIso === "string" && win.resetAtIso.trim()) {
        const parsed = Date.parse(win.resetAtIso);
        if (Number.isFinite(parsed)) {
          times.push(parsed);
        }
      }
    }
  }
  for (const provider of allProviders) {
    if (provider.driver === "antigravity" || !isUpstreamProviderQuotaEligible(provider)) {
      continue;
    }
    const rawWindows = provider.usageLimits?.windows;
    if (!Array.isArray(rawWindows)) continue;
    for (const win of rawWindows) {
      if (typeof win.resetsAt === "string" && win.resetsAt.trim()) {
        const parsed = Date.parse(win.resetsAt);
        if (Number.isFinite(parsed)) {
          times.push(parsed);
        }
      }
    }
  }
  return times;
}

function latestQuotaRefresh(quotaSummary: QuotaStatusSummary, quotaLastRefreshedAt: number | null) {
  let latest: number | null = quotaSummary.fetchedAt;
  for (const agent of quotaSummary.availableAgents) {
    if (
      agent.fetchedAt !== null &&
      Number.isFinite(agent.fetchedAt) &&
      (latest === null || agent.fetchedAt > latest)
    ) {
      latest = agent.fetchedAt;
    }
  }
  if (quotaLastRefreshedAt !== null && (latest === null || quotaLastRefreshedAt > latest)) {
    latest = quotaLastRefreshedAt;
  }
  return latest;
}

function latestResourceSnapshot(
  liveResources: DaemonSystemResourcesResponse | null,
  ctxRes: DaemonSystemResourcesResponse | null,
) {
  if (!liveResources) return ctxRes;
  if (!ctxRes) return liveResources;
  const liveTs = liveResources.collectedAt ?? liveResources.sampledAt ?? 0;
  const ctxTs = ctxRes.collectedAt ?? ctxRes.sampledAt ?? 0;
  return liveTs >= ctxTs ? liveResources : ctxRes;
}

// 仅弹层需要写入主环境设置，避免环境发现和权限变化触发整条状态栏重渲染。
function KeepAwakeSettingsPopover({ onSelectMode, ...props }: KeepAwakeStatusPopoverProps) {
  const updatePrimarySettings = useUpdatePrimarySettings();
  function handleSelectMode(nextMode: KeepAwakeMode) {
    onSelectMode(nextMode);
    try {
      updatePrimarySettings({ keepAwakeWhileAgentsWork: nextMode !== "off" });
    } catch {
      // 主环境不可用时保留本机已选的防休眠模式。
    }
  }
  return <KeepAwakeStatusPopover {...props} onSelectMode={handleSelectMode} />;
}

export interface PrismuxStatusBarProps {
  /** Optional initial daemon quota snapshot (primarily for deterministic UI tests). */
  readonly initialDaemonQuota?: DaemonOfficialQuotaSummaryResponse | null | undefined;
}

export function PrismuxStatusBar({ initialDaemonQuota = null }: PrismuxStatusBarProps = {}) {
  const resolve = useMessages();
  usePrismuxTraySync();
  const connection = useOptionalPrismuxConnection();
  const daemonReady = Boolean(connection?.daemonInfo.ready);
  const daemonClient = connection?.daemon ?? null;
  const occluded = usePrismuxOccluded();
  const portsPopoverRequest = useOptionalPrismuxPortsPopoverRequest();
  const installState = useOptionalPrismuxUpdaterBadge()?.installState;
  const telemetry = useOptionalPrismuxTelemetry();
  const setSystemResourcesSnapshot = telemetry?.setSystemResourcesSnapshot;
  const setPortsPopoverOpen = telemetry?.setPortsPopoverOpen;
  const refreshSystemResourcesAction = telemetry?.refreshSystemResources;
  const refreshSystemPortsAction = telemetry?.refreshSystemPorts;
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  const [visibility, setVisibility] = useState<StatusBarVisibility>(() =>
    loadStatusBarVisibility(),
  );
  const [quotaPrefs, setQuotaPrefs] = useState<QuotaPreferences>(() => loadQuotaPreferences());
  const [usageOpen, setUsageOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [quotaPopoverSession, setQuotaPopoverSession] = useState(0);
  const [keepAwakeOpen, setKeepAwakeOpen] = useState(false);
  const [manualPortsOpen, setManualPortsOpen] = useState(false);
  const [dismissedPortsRequestId, setDismissedPortsRequestId] = useState<number>();
  const externalPortsRequest =
    portsPopoverRequest?.id !== dismissedPortsRequestId ? portsPopoverRequest : null;
  const portsOpen = manualPortsOpen || externalPortsRequest !== null;
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const [keepAwakeMode, setKeepAwakeMode] = useState<KeepAwakeMode>(() => loadKeepAwakeMode());
  const [keepAwakeNativeState, setKeepAwakeNativeState] = useState<PrismuxKeepAwakeState | null>(
    null,
  );
  const [keepAwakeError, setKeepAwakeError] = useState<string | null>(null);
  const [webWakeLockActive, setWebWakeLockActive] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ readonly x: number; readonly y: number } | null>(
    null,
  );
  const [liveResources, setLiveResources] = useState<DaemonSystemResourcesResponse | null>(null);
  const [manualResourcesLoading, setManualResourcesLoading] = useState(false);
  const [liveResourcesError, setLiveResourcesError] = useState<string | null>(null);
  const [daemonQuota, setDaemonQuota] = useState<DaemonOfficialQuotaSummaryResponse | null>(
    initialDaemonQuota,
  );
  const daemonQuotaRef = useRef<DaemonOfficialQuotaSummaryResponse | null>(initialDaemonQuota);
  const [agyCredits, setAgyCredits] = useState<DaemonOfficialQuotaCreditsResponse | null>(null);
  const agyCreditsRef = useRef<DaemonOfficialQuotaCreditsResponse | null>(null);
  const [agyCreditsLoading, setAgyCreditsLoading] = useState(false);
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [quotaLastRefreshedAt, setQuotaLastRefreshedAt] = useState<number | null>(null);
  const [quotaMinuteTick, setQuotaMinuteTick] = useState<number>(() => Date.now());
  const quotaOpenRef = useRef<boolean>(false);
  const agyQuotaInflightRef = useRef<Promise<void> | null>(null);
  const agyCreditsInflightRef = useRef<Promise<void> | null>(null);
  const agyQuotaRequestGenRef = useRef<number>(0);
  const agyCreditsRequestGenRef = useRef<number>(0);
  const agyColdStartFetchedRef = useRef<boolean>(false);
  const agyTurnMemoryRef = useRef<AgyTurnTrackerMemory | null>(null);
  const prevAgyAuthAllowedRef = useRef<boolean | null>(null);
  const prevNonAgyProviderAuthSignatureRef = useRef<string | null>(null);

  // Resolve current route thread & workspace root without touching ChatView.
  const routeParams = useRouterState({
    select: (state) => {
      const params = state.matches.at(-1)?.params as
        | Partial<Record<"environmentId" | "threadId", string | undefined>>
        | undefined;
      return {
        environmentId: params?.environmentId ?? "",
        threadId: params?.threadId ?? "",
      };
    },
    structuralSharing: true,
  });
  const activeThreadRef = resolveThreadRouteRef(routeParams);
  const serverThreadProjection = useQuietThreadProjection(activeThreadRef);
  const serverProjection = serverThreadProjection?.projection ?? null;
  const activeProjectRef =
    serverProjection && activeThreadRef
      ? scopeProjectRef(activeThreadRef.environmentId, serverProjection.thread.projectId)
      : null;
  const activeProject = useProject(activeProjectRef);
  const activeWorkspaceRoot =
    externalPortsRequest?.workspace ??
    serverProjection?.thread.worktreePath ??
    activeProject?.workspaceRoot ??
    null;

  // Quiet thread shells across environments (held through streaming ticks) to detect interactive AGY turn completion.
  const threadShells = useQuietThreadShells();

  // Collect providers & configured SSOT branding/order across connected environments.
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { allProviders, statusBarProviderDisplayOptions } =
    collectStatusBarProviders(presentations);

  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const quotaResetTimes = collectQuotaResetTimes(allProviders, daemonQuota);

  // Boundary-scheduled countdown clock (Orca `useResetCountdownClock`): ticks only at exact reset boundaries while popover is open.
  const resetClockNow = useResetCountdownClock(quotaOpen, quotaResetTimes);
  const quotaNow = Math.max(resetClockNow, quotaMinuteTick);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 额度弹层开启时维护分钟时钟，关闭后释放定时器。
  useEffect(() => {
    quotaOpenRef.current = quotaOpen;
    if (!quotaOpen) return;
    const timer = setInterval(() => {
      setQuotaMinuteTick(Date.now());
    }, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, [quotaOpen]);

  const quotaSummary = aggregateQuotaSummary(
    daemonQuota,
    allProviders,
    quotaNow,
    agyCredits,
    statusBarProviderDisplayOptions,
  );
  const effectiveQuotaLastRefreshedAt = latestQuotaRefresh(quotaSummary, quotaLastRefreshedAt);
  const quotaDisplay = buildQuotaStatusBarDisplay(quotaSummary, quotaPrefs);
  const showQuotaCapsule =
    shouldShowStatusBarQuota(quotaSummary, visibility.quota) && quotaDisplay !== null;

  // Close the quota popover cleanly if all authenticated providers log out or lose live quota.
  if (!showQuotaCapsule && quotaOpen) {
    setQuotaOpen(false);
  }

  // Prefer whichever resources snapshot is newer between telemetry context and live status-bar sampling.
  const effectiveResources = latestResourceSnapshot(
    liveResources,
    telemetry?.systemResources ?? null,
  );

  const resourcesSummary = normalizeResourcesSummary(effectiveResources);

  // Track active coding agent / streaming threads across all connected environments + daemon busy state.
  const activeThreadCount = useAtomValue(runningThreadKeepAliveAtom, countActiveRunningThreads);
  const clientLanguageSetting = useSyncExternalStore(
    subscribeClientSettings,
    () => getClientSettings().language,
    () => "zh",
  );
  const keepAwakeLocale = resolveKeepAwakeLocale(clientLanguageSetting);
  const daemonTaskBusy =
    installState === "downloading" ||
    installState === "extracting" ||
    installState === "verifying" ||
    installState === "installing";
  const hasDesktopKeepAwake =
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.prismux?.setKeepAwake === "function";

  const keepAwakeState = deriveKeepAwakeState({
    mode: keepAwakeMode,
    activeThreadCount,
    activeAgentProcessCount: resourcesSummary.activeAgentCount,
    daemonTaskBusy,
    desktopBridgeAvailable: hasDesktopKeepAwake,
    nativeActive: keepAwakeNativeState ? keepAwakeNativeState.active : null,
    webWakeLockActive,
    locale: keepAwakeLocale,
  });

  const shouldPreventSleep = keepAwakeState.shouldPreventSleep;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 将防休眠策略同步到 Electron 电源管理或浏览器屏幕唤醒锁。
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
    if (bridge && typeof bridge.setKeepAwake === "function") {
      const controller = new AbortController();
      void bridge.setKeepAwake(shouldPreventSleep).then(
        (nextState) => {
          if (controller.signal.aborted) return;
          setKeepAwakeNativeState(nextState);
          setKeepAwakeError(null);
        },
        (err: unknown) => {
          if (controller.signal.aborted) return;
          setKeepAwakeError(err instanceof Error ? err.message : String(err));
        },
      );
      return () => controller.abort();
    }
    if (shouldPreventSleep) return holdWebWakeLock(setWebWakeLockActive);
  }, [shouldPreventSleep]);

  function handleSelectKeepAwakeMode(nextMode: KeepAwakeMode) {
    setKeepAwakeMode(nextMode);
    saveKeepAwakeMode(nextMode);
    setKeepAwakeError(null);
  }

  // Stay in sync when `/settings/maintenance` toggles `keepAwakeWhileAgentsWork`.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- cross-surface Keep-Awake single-source-of-truth listener
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeepAwakeSync = (event: Event) => {
      const nextMode = (event as CustomEvent<KeepAwakeMode>).detail;
      if (nextMode === "on" || nextMode === "agent" || nextMode === "off") {
        setKeepAwakeMode(nextMode);
      }
    };
    window.addEventListener(PRISMUX_KEEP_AWAKE_SYNC_EVENT, onKeepAwakeSync);
    return () => {
      window.removeEventListener(PRISMUX_KEEP_AWAKE_SYNC_EVENT, onKeepAwakeSync);
    };
  }, []);

  function handleKeepAwakeOpenChange(open: boolean) {
    setKeepAwakeOpen(open);
    if (!open) return;
    setUsageOpen(false);
    setQuotaOpen(false);
    const bridge = typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
    if (bridge && typeof bridge.getKeepAwakeState === "function") {
      void bridge
        .getKeepAwakeState()
        .then((nextState) => {
          setKeepAwakeNativeState(nextState);
          setKeepAwakeError(null);
        })
        .catch(() => {});
    }
  }

  const fetchLiveResources = useStableCallback(
    async (options: { forceRefresh: boolean; showSpinner: boolean }) => {
      if (!daemonReady) return;
      if (options.showSpinner) {
        setManualResourcesLoading(true);
      }
      try {
        if (typeof daemonClient?.fetchSystemResources === "function") {
          const res = await daemonClient.fetchSystemResources(options.forceRefresh);
          if (setSystemResourcesSnapshot) {
            setSystemResourcesSnapshot(res);
          } else {
            setLiveResources(res);
          }
          setLiveResourcesError(null);
        } else {
          await refreshSystemResourcesAction?.();
          setLiveResourcesError(null);
        }
      } catch (err) {
        if (options.showSpinner) {
          setLiveResourcesError(err instanceof Error ? err.message : String(err));
        }
      }
      if (options.showSpinner) {
        setManualResourcesLoading(false);
      }
    },
  );

  // Silent live resource polling: ONLY runs when `visibility.resources` is enabled OR Resources popover is open
  // (3s while popover open, 15s while segment visible, completely stopped when hidden/disabled/occluded).
  const shouldPollResources = visibility.resources || resourcesOpen;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 资源区可见时按弹层状态切换采样频率，切后台立即停止预热与轮询。
  useEffect(() => {
    if (!daemonReady || occluded || !shouldPollResources) return;
    let cancelled = false;

    const silentPoll = () => {
      if (cancelled || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
        return;
      }
      void fetchLiveResources({ forceRefresh: false, showSpinner: false });
    };

    // Fast follow-up right after daemon boot so post-warmup Electron & CPU% deltas appear within ~1.2s.
    const warmupTimer = setTimeout(silentPoll, RESOURCES_EARLY_WARMUP_MS);
    const intervalMs = resourcesOpen ? RESOURCES_OPEN_POLL_MS : RESOURCES_IDLE_POLL_MS;
    const pollTimer = setInterval(silentPoll, intervalMs);

    return () => {
      cancelled = true;
      clearTimeout(warmupTimer);
      clearInterval(pollTimer);
    };
  }, [fetchLiveResources, resourcesOpen, daemonReady, occluded, shouldPollResources]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 端口弹层可见时提高守护进程扫描频率，侧栏的新请求额外扫描指定工作区。
  useEffect(() => {
    if (!portsOpen) return;
    setPortsPopoverOpen?.(true);
    if (externalPortsRequest)
      void refreshSystemPortsAction?.(externalPortsRequest.workspace ?? undefined);
    return () => setPortsPopoverOpen?.(false);
  }, [portsOpen, externalPortsRequest, refreshSystemPortsAction, setPortsPopoverOpen]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 右键菜单显示期间监听窗口外部点击和 Escape，关闭时退订。
  useEffect(() => {
    if (!contextMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (contextMenuRef.current?.contains(event.target as Node)) return;
      setContextMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [contextMenu]);

  function handleToggleSegment(segment: StatusBarSegmentId) {
    setVisibility((prev) => {
      const next = toggleStatusBarSegment(prev, segment);
      saveStatusBarVisibility(next);
      return next;
    });
  }

  function handleResetVisibility() {
    setVisibility({ ...DEFAULT_STATUS_BAR_VISIBILITY });
    saveStatusBarVisibility(DEFAULT_STATUS_BAR_VISIBILITY);
    setContextMenu(null);
  }

  function handleQuotaPrefsChange(next: QuotaPreferences) {
    setQuotaPrefs(next);
    saveQuotaPreferences(next);
  }

  const agyEnabledAndAuthenticated = isAntigravityEnabledAndAuthenticated(allProviders);
  const agyAuthAllowed = isAntigravityQuotaAuthAllowed(allProviders);

  // AGY-ONLY lazy `/v1/quota/summary` fetcher (never spawns `/credits`, never touches Codex/Claude).
  const fetchAntigravityQuotaSummary = useStableCallback(async (force: boolean = false) => {
    if (!daemonReady || !daemonClient) return;
    const hasFetchMethod = typeof daemonClient?.fetchQuotaSummary === "function";
    const hasRequestJson = typeof daemonClient?.requestJson === "function";
    if (!hasFetchMethod && !hasRequestJson) return;
    if (agyQuotaInflightRef.current && !force) {
      await agyQuotaInflightRef.current;
      return;
    }
    const requestGen = ++agyQuotaRequestGenRef.current;
    const applySummarySnapshot = (snapshot: DaemonOfficialQuotaSummaryResponse) => {
      daemonQuotaRef.current = snapshot;
      setDaemonQuota(snapshot);
      setQuotaMinuteTick(Date.now());
      if (!snapshot.antigravity.available || snapshot.antigravity.status !== "ok") {
        agyCreditsRef.current = null;
        setAgyCredits(null);
      }
    };
    // Use SWR fast-return when refreshing a previously populated non-forced snapshot so cached quota renders immediately.
    const requestPromise =
      !force && daemonQuotaRef.current !== null && hasRequestJson
        ? daemonClient.requestJson<DaemonOfficialQuotaSummaryResponse>("/v1/quota/summary?swr=1")
        : hasFetchMethod
          ? daemonClient.fetchQuotaSummary(force)
          : daemonClient.requestJson<DaemonOfficialQuotaSummaryResponse>(
              force ? "/v1/quota/summary?force=1" : "/v1/quota/summary",
            );
    const run = requestPromise.then(
      (snapshot) => {
        if (requestGen !== agyQuotaRequestGenRef.current) return;
        applySummarySnapshot(snapshot);
        if (hasRequestJson) {
          void scheduleSwrQuotaFollowUp({
            force,
            payload: snapshot,
            endpoint: "/v1/quota/summary",
            requestGen,
            getCurrentGen: () => agyQuotaRequestGenRef.current,
            requestJson: (path) => daemonClient.requestJson(path),
            onFresh: applySummarySnapshot,
          });
        }
      },
      () => {
        // Keep last-known cached quota visible on transient errors so the open popover never snaps shut.
      },
    );
    agyQuotaInflightRef.current = run;
    await run.finally(() => {
      if (agyQuotaInflightRef.current === run) {
        agyQuotaInflightRef.current = null;
      }
    });
  });

  // AGY-ONLY on-demand `/v1/quota/credits` fetcher (invoked ONLY when user opens QuotaStatusPopover or manually refreshes while open).
  const fetchAntigravityCredits = useStableCallback(async (force: boolean = false) => {
    if (!daemonReady || !daemonClient) return;
    if (typeof daemonClient?.requestJson !== "function") return;
    if (agyCreditsInflightRef.current && !force) {
      await agyCreditsInflightRef.current;
      return;
    }
    const requestGen = ++agyCreditsRequestGenRef.current;
    const applyCreditsSnapshot = (credits: DaemonOfficialQuotaCreditsResponse) => {
      if (credits.status === "unauthenticated" || credits.status === "not_installed") {
        agyQuotaRequestGenRef.current += 1;
        daemonQuotaRef.current = null;
        agyCreditsRef.current = null;
        setDaemonQuota(null);
        setAgyCredits(null);
        agyColdStartFetchedRef.current = false;
        return;
      }
      agyCreditsRef.current = credits;
      setAgyCredits(credits);
    };
    setAgyCreditsLoading(true);
    const suffix = force ? "?force=1" : agyCreditsRef.current !== null ? "?swr=1" : "";
    const run = daemonClient
      .requestJson<DaemonOfficialQuotaCreditsResponse>(`/v1/quota/credits${suffix}`)
      .then(
        (credits) => {
          if (requestGen !== agyCreditsRequestGenRef.current) return;
          applyCreditsSnapshot(credits);
          void scheduleSwrQuotaFollowUp({
            force,
            payload: credits,
            endpoint: "/v1/quota/credits",
            requestGen,
            getCurrentGen: () => agyCreditsRequestGenRef.current,
            requestJson: (path) => daemonClient.requestJson(path),
            onFresh: applyCreditsSnapshot,
          });
        },
        () => {
          // Credits hydration is best-effort; never disrupt `/usage` display.
        },
      )
      .finally(() => {
        if (requestGen === agyCreditsRequestGenRef.current) {
          setAgyCreditsLoading(false);
        }
      });
    agyCreditsInflightRef.current = run;
    await run.finally(() => {
      if (agyCreditsInflightRef.current === run) {
        agyCreditsInflightRef.current = null;
      }
    });
  });

  // Upstream non-AGY providers (Claude Code / Codex / OpenCode / DSH): 100% unchanged real-time refresh.
  const refreshUpstreamProvidersQuota = useStableCallback(async () => {
    const tasks: Array<Promise<unknown>> = [];
    for (const [environmentId, presentation] of presentations) {
      if (presentation.connection.phase !== "connected" || presentation.serverConfig === null) {
        continue;
      }
      tasks.push(
        refreshUsageLimits(
          environmentId,
          () => refreshProviders({ environmentId, input: {} }),
          false,
        ),
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  });

  // Trigger 3 (Manual user refresh click): refreshes upstream providers + AGY `/v1/quota/summary?force=1`
  // in parallel ONLY if AGY is enabled & authenticated. If the popover is open and `/usage` succeeds,
  // hydrates `/v1/quota/credits?force=1` sequentially afterward (never concurrently with `/usage`).
  const handleRefreshQuota = async (_force = true) => {
    setQuotaRefreshing(true);
    await Promise.resolve()
      .then(async () => {
        const shouldRefreshAgy = daemonReady && shouldRefreshAntigravityOnManualClick(allProviders);
        const tasks: Array<Promise<unknown>> = [refreshUpstreamProvidersQuota()];
        if (shouldRefreshAgy) {
          tasks.push(
            fetchAntigravityQuotaSummary(true).then(() => {
              const latest = daemonQuotaRef.current;
              if (
                quotaOpenRef.current &&
                latest?.antigravity.available &&
                latest.antigravity.status === "ok"
              ) {
                return fetchAntigravityCredits(true);
              }
              return undefined;
            }),
          );
        }
        await Promise.allSettled(tasks);
        const refreshedAt = Date.now();
        setQuotaMinuteTick(refreshedAt);
        setQuotaLastRefreshedAt(refreshedAt);
      })
      .finally(() => {
        setQuotaRefreshing(false);
      });
  };

  // Immediate AGY logout/disable cache clearing + Trigger 1 (Cold Start Once when AGY is enabled & authenticated).
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- Synchronizes local Daemon AGY quota cache with live auth state and performs one-shot cold start fetch.
  useEffect(() => {
    const prevAllowed = prevAgyAuthAllowedRef.current;
    prevAgyAuthAllowedRef.current = agyAuthAllowed;

    if (!agyAuthAllowed) {
      agyColdStartFetchedRef.current = false;
      agyQuotaRequestGenRef.current += 1;
      agyCreditsRequestGenRef.current += 1;
      const hasFrontendAgyCache = daemonQuotaRef.current !== null || agyCreditsRef.current !== null;
      const clearFrontendAgyCache = () => {
        if (daemonQuotaRef.current !== null) {
          daemonQuotaRef.current = null;
          setDaemonQuota(null);
        }
        if (agyCreditsRef.current !== null) {
          agyCreditsRef.current = null;
          setAgyCredits(null);
        }
      };
      if (prevAllowed === true && daemonReady && typeof daemonClient?.requestJson === "function") {
        void daemonClient
          .requestJson("/v1/quota/invalidate", { method: "POST" })
          .catch(() => {})
          .finally(clearFrontendAgyCache);
      } else if (hasFrontendAgyCache) {
        queueMicrotask(clearFrontendAgyCache);
      }
      return;
    }

    if (!agyEnabledAndAuthenticated) {
      agyColdStartFetchedRef.current = false;
      return;
    }

    if (
      shouldTriggerAntigravityColdStartFetch({
        daemonReady,
        hasTriggeredColdStart: agyColdStartFetchedRef.current,
        upstreamProviders: allProviders,
      })
    ) {
      agyColdStartFetchedRef.current = true;
      void fetchAntigravityQuotaSummary(false);
    }
  }, [
    prevAgyAuthAllowedRef,
    agyAuthAllowed,
    agyEnabledAndAuthenticated,
    allProviders,
    fetchAntigravityQuotaSummary,
    daemonClient,
    daemonReady,
  ]);

  // Trigger 2 (After Human AGY Turn Ends): detect interactive desktop AGY thread finishing a turn
  // (running/streaming -> completed/idle) and trigger a single lazy `/v1/quota/summary?force=1`.
  // Strictly ignores Codex, Claude Code, OpenCode, DSH, and non-interactive subagent threads.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- Triggers external Daemon AGY quota refresh strictly when an interactive AGY thread completes a turn.
  useEffect(() => {
    const result = detectCompletedAntigravityTurns(
      agyTurnMemoryRef.current,
      threadShells.map((shell) => ({
        key: `${shell.environmentId}:${shell.id}`,
        providerInstanceId: shell.providerInstanceId,
        runtimeProviderInstanceId: shell.runtime?.providerInstanceId ?? null,
        modelInstanceId: shell.modelSelection?.instanceId ?? null,
        status: shell.runtime?.status ?? shell.source.status,
        latestRunStatus: shell.latestRun?.status ?? null,
        isInteractive:
          isListedThreadLineage(shell.lineage) &&
          shell.archivedAt === null &&
          shell.deletedAt === null,
      })),
      allProviders,
    );
    agyTurnMemoryRef.current = result.memory;

    if (result.shouldRefreshAntigravityQuota && agyEnabledAndAuthenticated && daemonReady) {
      void fetchAntigravityQuotaSummary(true);
    }
  }, [
    agyEnabledAndAuthenticated,
    allProviders,
    fetchAntigravityQuotaSummary,
    daemonReady,
    threadShells,
  ]);

  // Preserve real-time upstream refresh when non-AGY providers (Claude Code / Codex / etc.) change auth/enabled state.
  const nonAgyProviderAuthSignature = allProviders
    .filter((provider) => provider.driver !== "antigravity")
    .map(
      (provider) =>
        `${provider.instanceId}:${provider.driver}:${provider.enabled ? 1 : 0}:${provider.installed === false ? 0 : 1}:${provider.status}:${provider.auth?.status ?? "none"}`,
    )
    .sort()
    .join("|");

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- Refreshes external upstream Codex/Claude usage limits when non-AGY provider auth state changes.
  useEffect(() => {
    const prevSignature = prevNonAgyProviderAuthSignatureRef.current;
    prevNonAgyProviderAuthSignatureRef.current = nonAgyProviderAuthSignature;
    if (prevSignature === null || prevSignature === nonAgyProviderAuthSignature) {
      return;
    }
    if (!occluded) {
      void refreshUpstreamProvidersQuota();
    }
  }, [nonAgyProviderAuthSignature, refreshUpstreamProvidersQuota, occluded]);

  function handleContextMenuCapture(event: ReactMouseEvent<HTMLElement>) {
    if (!shouldOpenStatusBarContextMenu(event.target)) {
      return;
    }
    event.preventDefault();
    const menuWidth = 192;
    const menuHeight = 180;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    const x = Math.max(8, Math.min(event.clientX, vw - menuWidth - 8));
    const y = Math.max(8, Math.min(event.clientY - menuHeight, vh - menuHeight - 8));
    setContextMenu({ x, y });
  }

  function setPortsOpen(open: boolean) {
    setManualPortsOpen(open);
    if (!open) setDismissedPortsRequestId(portsPopoverRequest?.id);
  }

  const handleUsageOpenChange = useStableCallback((open: boolean) => {
    setUsageOpen(open);
    if (open) {
      setQuotaOpen(false);
      quotaOpenRef.current = false;
      setKeepAwakeOpen(false);
      setPortsOpen(false);
      setResourcesOpen(false);
      setQuotaMinuteTick(Date.now());
    }
  });

  const handleQuotaOpenChange = (open: boolean) => {
    setQuotaOpen(open);
    quotaOpenRef.current = open;
    if (open) {
      setQuotaPopoverSession((seq) => seq + 1);
      setUsageOpen(false);
      setKeepAwakeOpen(false);
      setPortsOpen(false);
      setResourcesOpen(false);
      const openedAt = Date.now();
      setQuotaMinuteTick(openedAt);
      // On-demand `/v1/quota/credits`: hydrate credit balance ONLY when user opens
      // QuotaStatusPopover and AGY is authenticated; skip redundant re-fetches while fresh.
      const existingCredits = agyCreditsRef.current;
      const creditsStillFresh =
        existingCredits !== null &&
        existingCredits.available &&
        existingCredits.cacheTtlMs > 0 &&
        openedAt - existingCredits.fetchedAt < existingCredits.cacheTtlMs;
      if (
        !creditsStillFresh &&
        daemonReady &&
        shouldFetchAntigravityCreditsOnPopoverOpen(allProviders, daemonQuota)
      ) {
        void fetchAntigravityCredits(false);
      }
    }
  };

  function handlePortsOpenChange(open: boolean) {
    setPortsOpen(open);
    if (open) {
      setUsageOpen(false);
      setQuotaOpen(false);
    }
  }

  function handleResourcesOpenChange(open: boolean) {
    setResourcesOpen(open);
    if (open) {
      setUsageOpen(false);
      setQuotaOpen(false);
      void fetchLiveResources({ forceRefresh: false, showSpinner: false });
    }
  }

  function handleOpenPortUrl(url: string) {
    try {
      const api = ensureLocalApi();
      void api.shell.openExternal(url).catch(() => {
        window.open(url, "_blank", "noopener,noreferrer");
      });
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  const activePortsState = telemetry?.portsState;
  const portsCount = activePortsState?.ports.length ?? 0;

  const effectiveResourcesLoading = manualResourcesLoading || Boolean(telemetry?.resourcesLoading);
  const effectiveResourcesError = liveResourcesError ?? telemetry?.resourcesError ?? null;

  return (
    <footer
      role="contentinfo"
      aria-label={resolve(msg("Prismux status bar"))}
      data-prismux-status-bar="true"
      data-pmx-glass-zone="shellFrame"
      onContextMenuCapture={handleContextMenuCapture}
      className={cn(
        "relative z-[45] flex h-[var(--pmx-status-bar-height,20px)] w-full shrink-0 select-none items-center overflow-clip [overflow-clip-margin:12px] leading-none text-foreground",
        // Monolithic shellFrame surface: solid bg-sidebar in non-glass modes, delegated to glass bridge in Liquid Glass mode.
        "bg-sidebar [[data-pmx-glass='1']_&]:bg-transparent",
        "[@media(prefers-reduced-transparency:reduce)]:bg-sidebar [@media(prefers-reduced-transparency:reduce)]:backdrop-blur-none",
        "[html[data-prismux-gpu='0']_&]:bg-sidebar [html[data-prismux-gpu='0']_&]:backdrop-blur-none",
      )}
    >
      <div
        ref={bindStatusBarWheel}
        data-testid="prismux-status-bar-strip"
        className="flex h-full min-w-0 flex-1 items-center justify-between gap-1.5 overflow-x-auto overflow-y-hidden px-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {/* Left Zone: Local Token Usage Overview + Standalone Official Quota Pill */}
        <div className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {visibility.usage ? (
            <UsageStatusSegment
              allProviders={allProviders}
              statusBarProviderDisplayOptions={statusBarProviderDisplayOptions}
              daemonClient={daemonReady ? daemonClient : null}
              occluded={occluded}
              quotaNow={quotaNow}
              usageOpen={usageOpen}
              onOpenChange={handleUsageOpenChange}
            />
          ) : null}

          {showQuotaCapsule && quotaDisplay ? (
            <div
              data-testid="status-bar-quota-capsule"
              className="inline-flex h-4 min-w-0 max-w-full items-center overflow-hidden rounded-sm transition-colors hover:bg-accent/70"
            >
              <Popover open={quotaOpen} onOpenChange={handleQuotaOpenChange}>
                <Tooltip disabled={quotaOpen}>
                  <PopoverTrigger
                    render={
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            data-testid="status-bar-quota-trigger"
                            data-quota-bar-mode={quotaPrefs.viewMode}
                            data-quota-percent-mode={quotaPrefs.percentMode}
                            aria-label={resolve(
                              msg("Open live quota details: {quota}", {
                                quota: quotaDisplay.fullText,
                              }),
                            )}
                            className={cn(
                              "inline-flex h-4 min-w-0 max-w-full cursor-pointer items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-l-sm pl-1.5 pr-1 font-medium tabular-nums active:translate-y-px focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                              quotaDisplay.tone === "critical"
                                ? "text-(--pmx-status-critical)"
                                : quotaDisplay.tone === "warning"
                                  ? "text-(--pmx-status-warning)"
                                  : "text-foreground",
                            )}
                          />
                        }
                      />
                    }
                  >
                    <span className="shrink-0 text-muted-foreground">
                      {quotaDisplay.modePrefix}
                    </span>
                    <span className="inline-flex min-w-0 items-center gap-1.5 overflow-hidden">
                      {quotaDisplay.segments.map((segment, segIndex) => (
                        <span
                          key={segment.agentId}
                          data-testid={`status-bar-quota-segment-${segment.agentId}`}
                          className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap"
                        >
                          {segIndex > 0 ? (
                            <span aria-hidden className="shrink-0 text-muted-foreground/50">
                              |
                            </span>
                          ) : null}
                          <AgentBrandLogo provider={segment.brandProvider} size={11} />
                          {quotaDisplay.viewMode === "detailed" ? (
                            <span
                              aria-hidden
                              data-testid={`status-bar-quota-minibar-${segment.agentId}`}
                              className="inline-flex h-[5px] w-9 shrink-0 overflow-hidden rounded-full bg-black/[0.14] dark:bg-white/[0.16] [[data-pmx-glass='1']_&]:bg-white/20 [html:not(.dark)[data-pmx-glass='1']_&]:bg-black/15"
                            >
                              <span
                                data-testid={`status-bar-quota-minibar-fill-${segment.agentId}`}
                                className={cn(
                                  "block h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none",
                                  quotaMiniBarColorClass(segment.tone),
                                )}
                                style={{ width: `${segment.barWidthPercent}%` }}
                              />
                            </span>
                          ) : null}
                          <span className="inline-flex min-w-0 items-center gap-1 overflow-hidden">
                            {segment.windows.map((win, winIndex) => (
                              <span
                                key={win.id}
                                data-testid={`status-bar-quota-window-${win.id}`}
                                className="inline-flex shrink-0 items-center gap-1"
                              >
                                {winIndex > 0 ? (
                                  <span aria-hidden className="text-muted-foreground/60">
                                    ·
                                  </span>
                                ) : null}
                                <span
                                  className={cn(
                                    win.tone === "critical"
                                      ? "text-(--pmx-status-critical)"
                                      : win.tone === "warning"
                                        ? "text-(--pmx-status-warning)"
                                        : undefined,
                                  )}
                                >
                                  {win.text}
                                </span>
                              </span>
                            ))}
                          </span>
                        </span>
                      ))}
                    </span>
                  </PopoverTrigger>
                  <TooltipPopup>{quotaDisplay.fullText}</TooltipPopup>
                </Tooltip>
                <StatusBarPopoverPopup align="start">
                  <QuotaStatusPopover
                    key={quotaPopoverSession}
                    summary={quotaSummary}
                    prefs={quotaPrefs}
                    onPrefsChange={handleQuotaPrefsChange}
                    now={quotaNow}
                    lastRefreshedAt={effectiveQuotaLastRefreshedAt}
                    loading={quotaRefreshing}
                    creditsLoading={agyCreditsLoading}
                    onRefresh={handleRefreshQuota}
                    embeddedInPopover
                  />
                </StatusBarPopoverPopup>
              </Popover>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-testid="status-bar-quota-refresh"
                      aria-label={resolve(msg("Refresh live quota now"))}
                      disabled={quotaRefreshing}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleRefreshQuota(true);
                      }}
                      className="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-r-sm text-muted-foreground transition-colors hover:text-foreground disabled:cursor-wait focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                    >
                      <RefreshCwIcon
                        aria-hidden
                        className={cn("size-[11px] shrink-0", quotaRefreshing && "animate-spin")}
                      />
                    </button>
                  }
                />
                <TooltipPopup>{resolve(msg("Refresh live quota now"))}</TooltipPopup>
              </Tooltip>
            </div>
          ) : null}
        </div>

        {/* Right Zone: Seasonal Micro-Badge + Keep Awake Capsule + Ports Capsule + CPU/RAM Capsule */}
        <div className="flex h-full shrink-0 items-center gap-1">
          <SeasonalStatusBarBadge />
          {visibility.keepAwake ? (
            <Popover open={keepAwakeOpen} onOpenChange={handleKeepAwakeOpenChange}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-testid="status-bar-keep-awake-trigger"
                    data-keep-awake-mode={keepAwakeState.mode}
                    data-keep-awake-active={
                      keepAwakeState.shouldPreventSleep && keepAwakeState.effectiveActive
                        ? "true"
                        : "false"
                    }
                    aria-label={keepAwakeState.ariaLabel}
                    className={cn(
                      "inline-flex h-4 cursor-pointer items-center gap-1 rounded-sm px-1.5 font-medium transition-colors hover:bg-accent/70 active:translate-y-px focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      keepAwakeState.visualTone === "active"
                        ? "text-(--pmx-status-warning)"
                        : keepAwakeState.visualTone === "standby"
                          ? "text-foreground/85"
                          : "text-muted-foreground",
                    )}
                  />
                }
              >
                <CoffeeIcon
                  aria-hidden
                  className={cn(
                    "size-[11px] shrink-0 transition-colors",
                    keepAwakeState.visualTone === "active"
                      ? "text-(--pmx-status-awake-icon)"
                      : keepAwakeState.visualTone === "standby"
                        ? "text-foreground/75"
                        : "text-muted-foreground",
                  )}
                />
                <span>{keepAwakeState.pillLabel}</span>
                <span
                  aria-hidden
                  data-testid="status-bar-keep-awake-dot"
                  data-pmx-awake-indicator={keepAwakeState.visualTone}
                  className={cn(
                    "size-1.5 shrink-0 rounded-full transition-all",
                    keepAwakeState.visualTone === "active"
                      ? "bg-(--pmx-status-awake-dot)"
                      : keepAwakeState.visualTone === "standby"
                        ? "bg-muted-foreground/60"
                        : "bg-muted-foreground/35",
                  )}
                />
              </PopoverTrigger>
              <StatusBarPopoverPopup align="end">
                <KeepAwakeSettingsPopover
                  state={keepAwakeState}
                  onSelectMode={handleSelectKeepAwakeMode}
                  blockerId={keepAwakeNativeState?.blockerId ?? null}
                  error={keepAwakeError}
                  embeddedInPopover
                />
              </StatusBarPopoverPopup>
            </Popover>
          ) : null}

          {visibility.ports ? (
            <Popover open={portsOpen} onOpenChange={handlePortsOpenChange}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-testid="status-bar-ports-trigger"
                    aria-label={resolve(
                      msg("Local listening ports: {count}", { count: portsCount }),
                    )}
                    className={cn(
                      "inline-flex h-4 cursor-pointer items-center gap-1 rounded-sm px-1.5 font-medium tabular-nums transition-colors hover:bg-accent/70 active:translate-y-px focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      portsCount > 0 ? "text-foreground" : "text-muted-foreground",
                    )}
                  />
                }
              >
                <NetworkIcon
                  aria-hidden
                  className={cn(
                    "size-[11px] shrink-0",
                    portsCount > 0 && "text-(--pmx-status-ports)",
                  )}
                />
                <span>{resolve(msg("Ports ({count})", { count: portsCount }))}</span>
              </PopoverTrigger>
              <StatusBarPopoverPopup align="end">
                <PortsStatusPopover
                  state={activePortsState ?? INITIAL_PORTS_SCAN_STATE}
                  activeWorkspaceRoot={activeWorkspaceRoot}
                  daemonReady={daemonReady}
                  onRefresh={() =>
                    refreshSystemPortsAction?.(activeWorkspaceRoot ?? undefined) ??
                    Promise.resolve()
                  }
                  onKillPort={(pid) =>
                    telemetry
                      ? telemetry.killSystemPort(pid)
                      : Promise.resolve({ ok: false, error: resolve(msg("Daemon not connected")) })
                  }
                  onOpenUrl={handleOpenPortUrl}
                  embeddedInPopover
                />
              </StatusBarPopoverPopup>
            </Popover>
          ) : null}

          {visibility.resources ? (
            <Popover open={resourcesOpen} onOpenChange={handleResourcesOpenChange}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-testid="status-bar-resources-trigger"
                    aria-label={resolve(msg("Open CPU and memory usage breakdown"))}
                    className="inline-flex h-4 cursor-pointer items-center gap-1 rounded-sm px-1.5 font-medium text-foreground tabular-nums transition-colors hover:bg-accent/70 active:translate-y-px focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  />
                }
              >
                <CpuIcon aria-hidden className="size-[11px] shrink-0 text-muted-foreground" />
                <span>
                  CPU {formatCpuPercent(resourcesSummary.cpuPercent)} ·{" "}
                  {formatBytesCompact(resourcesSummary.memoryBytes)}
                </span>
              </PopoverTrigger>
              <StatusBarPopoverPopup align="end">
                <ResourcesStatusPopover
                  raw={effectiveResources}
                  loading={effectiveResourcesLoading}
                  error={effectiveResourcesError}
                  daemonReady={daemonReady}
                  configuredProviderEntries={statusBarProviderDisplayOptions.entries}
                  onRefresh={() => fetchLiveResources({ forceRefresh: true, showSpinner: true })}
                  onKillPty={async (sessionId) => {
                    if (!telemetry) {
                      return { ok: false, sessionId, error: resolve(msg("Daemon not connected")) };
                    }
                    const res = await telemetry.killStalePty(sessionId);
                    void fetchLiveResources({ forceRefresh: false, showSpinner: false });
                    return res;
                  }}
                  embeddedInPopover
                />
              </StatusBarPopoverPopup>
            </Popover>
          ) : null}
        </div>
      </div>

      {/* Right-click segment visibility menu */}
      {contextMenu ? (
        <div
          ref={contextMenuRef}
          {...STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS}
          role="menu"
          aria-label={resolve(msg("Status bar visibility settings"))}
          data-testid="prismux-status-bar-context-menu"
          data-pmx-glass-zone="overlays"
          data-pmx-status-popover="1"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 w-48 overflow-hidden rounded-xl border border-border bg-popover bg-clip-padding p-1 text-xs text-popover-foreground shadow-xl"
        >
          <div className="px-2 py-1 text-2xs font-semibold text-muted-foreground">
            {resolve(msg("Status bar visibility"))}
          </div>
          {STATUS_BAR_SEGMENT_IDS.map((segmentId) => {
            const checked = visibility[segmentId];
            return (
              <button
                key={segmentId}
                type="button"
                role="menuitemcheckbox"
                aria-checked={checked}
                onClick={() => handleToggleSegment(segmentId)}
                className="flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <span>{resolve(SEGMENT_LABELS[segmentId])}</span>
                <span
                  aria-hidden
                  className={cn(
                    "inline-flex size-3.5 items-center justify-center rounded-xs border",
                    checked
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background",
                  )}
                >
                  {checked ? <CheckIcon className="size-2.5" /> : null}
                </span>
              </button>
            );
          })}
          <div className="my-1 border-t border-border/70" />
          <button
            type="button"
            role="menuitem"
            onClick={handleResetVisibility}
            className="flex w-full cursor-pointer items-center justify-center rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            {resolve(msg("Show all segments"))}
          </button>
        </div>
      ) : null}
    </footer>
  );
}
