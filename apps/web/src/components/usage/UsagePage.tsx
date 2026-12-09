import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@prismux/core-shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@prismux/core-contracts";
import {
  ActivityIcon,
  BarChart3Icon,
  CalendarIcon,
  CircleAlertIcon,
  ChevronDownIcon,
  Grid3x3Icon,
  HelpCircleIcon,
  InfoIcon,
  ListFilterIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { settlePromise } from "@prismux/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { refreshUsageLimits } from "@prismux/client-runtime/state/usage";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageLoadingState,
} from "@prismux/client-runtime/state/usage-progress";

import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
} from "@prismux/core-shared/usageMerge";

import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import { useUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDateTimeShort,
  formatDayShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsageCurrency,
  makeWindow,
  type UsageCurrency,
} from "@prismux/core-shared/usageFormat";
import {
  formatUsageContractMismatch,
  usageSourceMessages,
} from "@prismux/core-shared/usageFormatCopy";
import { InlineButton } from "../ui/button";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Skeleton } from "../ui/skeleton";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { UsageLimitsSection } from "./UsageLimits";
import { UsageHeatmap, UsageProviderLegend } from "./UsageHeatmap";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageProviderChart } from "./UsageProviderChart";
import { SpeedPremium, UsageModelDialog } from "./UsageModelDialog";
import { UsageShareBar } from "./UsageShareBar";
import {
  costTypeSegments,
  modelShare,
  sortModelsByTokens,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  type UsageMetric,
} from "./usageShortcuts";
import {
  formatUsageModelDisplayName,
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
  resolveUsageProviderDisplay,
  resolveVisibleUsageProviders,
  useConfiguredUsageProviders,
} from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsageChartViewMode,
  type UsagePagePreferences,
} from "./usagePagePreferences";
import { USAGE_CALL_LOG_MESSAGES, UsageCallLogsSection } from "./UsageCallLogsSection";
import { CACHE_RADAR_MESSAGES, UsageCacheRadarSection } from "./UsageCacheRadarSection";
import {
  analyzeCacheAssassinEvents,
  isCacheRadarHashActive,
  readStoredCacheRadarTtlMinutes,
} from "./cacheAssassinRadar";
import {
  computeUsageCallSummaryMetrics,
  formatCacheHitRate,
  formatTps,
  formatTtft,
  useUsageCallLogs,
  type BackendUsageCallLogLike,
} from "./usageCallTelemetryStore";

function extractBackendCallLogs(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly BackendUsageCallLogLike[] {
  const collected: BackendUsageCallLogLike[] = [];
  for (const env of environments) {
    const summary = env.summary as
      | (UsageSummary & { readonly callLogs?: readonly BackendUsageCallLogLike[] | undefined })
      | null;
    const rawLogs = summary?.callLogs;
    if (!Array.isArray(rawLogs)) continue;
    for (const entry of rawLogs) {
      if (!entry || hiddenProviders.has(entry.provider as UsageProviderKind)) continue;
      collected.push(entry);
    }
  }
  return collected;
}

function resolveWindowStartMs(window: UsageSummaryInput): number | null {
  if (window.sinceTime) {
    const parsed = Date.parse(window.sinceTime);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (window.sinceDay) {
    const parsed = Date.parse(`${window.sinceDay}T00:00:00`);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isCallLogsHashActive(): boolean {
  if (typeof globalThis.window === "undefined") return false;
  const hash = globalThis.window.location.hash.toLowerCase();
  const search = globalThis.window.location.search.toLowerCase();
  return hash === "#calls" || hash === "#call-logs" || search.includes("tab=calls");
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

function usageLoading(
  showingKept: boolean,
  selectedEnvironments: Parameters<typeof usageLoadingState>[0],
  refreshingUsage: boolean,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  if (showingKept) {
    return { partial: true, everyProvider: true, providers: new Set<UsageProviderKind>() };
  }
  const state = usageLoadingState(selectedEnvironments, refreshingUsage);
  const providers = new Set([...state.providers].filter((p) => !hiddenProviders.has(p)));
  return {
    partial: state.everyProvider || providers.size > 0,
    everyProvider: state.everyProvider,
    providers,
  };
}

/** Keep dialog selection outside UsagePage so opening/closing rerenders only its host. */
const selectedUsageModelKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("usage:selected-model-key"),
);

function selectUsageModel(key: string | null): void {
  appAtomRegistry.set(selectedUsageModelKeyAtom, key);
}

function UsageModelDialogHost({
  models,
  onSetPrice,
  ...dialogProps
}: Omit<Parameters<typeof UsageModelDialog>[0], "model" | "onSetPrice" | "onClose"> & {
  readonly models: MergedUsage["models"];
  readonly onSetPrice: (model: string) => void;
}) {
  const selectedKey = useAtomValue(selectedUsageModelKeyAtom);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears the shared selected-model atom on unmount
  useEffect(() => () => selectUsageModel(null), []);
  const model =
    selectedKey === null
      ? undefined
      : models.find((candidate) => `${candidate.provider}:${candidate.model}` === selectedKey);
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      {...dialogProps}
      model={model}
      onSetPrice={() => {
        selectUsageModel(null);
        onSetPrice(model.model);
      }}
      onClose={() => selectUsageModel(null)}
    />
  );
}

export function UsagePage() {
  const [preferences, setPreferences] = useState<UsagePagePreferences>(() => {
    const saved = readUsagePagePreferences();
    if ((isCallLogsHashActive() || isCacheRadarHashActive()) && saved.metric === "limits") {
      return { ...saved, metric: "tokens" };
    }
    return saved;
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut
      ? gt("{label} ({shortcut})", { label: m(option.label), shortcut })
      : m(option.label);
  };
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: preferences.windowDays,
    window: makeWindow(
      preferences.windowDays,
      undefined,
      preferences.windowDays === 1 ? "hour" : "day",
    ),
  }));
  const [heatmapWindow, setHeatmapWindow] = useState(() => makeWindow(371, undefined, "day"));
  const metric = preferences.metric;
  const [lastStatsMetric, setLastStatsMetric] = useState<"tokens" | "cost">(() =>
    metric === "cost" ? "cost" : "tokens",
  );
  const currency: UsageCurrency = preferences.currency ?? "USD";
  const chartView: UsageChartViewMode = preferences.chartView ?? "heatmap";
  const showingLimits = metric === "limits";
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsRefreshSignal, setLimitsRefreshSignal] = useState(0);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const {
    merged: answeredUsage,
    environments,
    selectedEnvironments,
    shown,
    isPartial,
    refresh,
  } = useUsage(window, selectedEnvironmentIds, hiddenProviders);
  const heatmapEnabled = !showingLimits && chartView === "heatmap";
  const heatmapUsage = useUsage(heatmapWindow, selectedEnvironmentIds, hiddenProviders, {
    enabled: heatmapEnabled,
  });
  const merged = shown?.merged ?? answeredUsage;
  const shownWindow = shown?.window ?? window;
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && !showingLimits;
  const showingKept = shown !== null && shown.window !== window;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const { entries: configuredProviderEntries, providerOrder: configuredProviderOrder } =
    useConfiguredUsageProviders();
  const unfilteredUsageTotals = selectedEnvironments.flatMap((environment) =>
    (environment.summary?.buckets ?? []).map((bucket) => ({
      provider: bucket.provider,
      totalTokens: bucket.records,
      costUsd: bucket.costUsd,
    })),
  );
  const availableLimitDrivers = Array.from(presentationsWithProviders, ([id, presentation]) => {
    if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
    const config = presentation.serverConfig;
    if (!config) return [];
    const enabledDrivers = new Set(
      config.providers
        .filter((provider) => provider.enabled !== false && provider.installed !== false)
        .map((provider) => provider.driver),
    );
    const drivers = config.providers
      .filter(
        (provider) =>
          provider.usageLimits != null &&
          provider.enabled !== false &&
          provider.installed !== false,
      )
      .map((provider) => provider.driver);
    const pooledDrivers =
      config.usageLimitSources?.flatMap((source) =>
        source.accounts
          .filter((account) => enabledDrivers.has(account.driver))
          .map((account) => account.driver),
      ) ?? [];
    return [...drivers, ...pooledDrivers];
  }).flat();
  const availableProviders = resolveVisibleUsageProviders({
    configuredEntries: configuredProviderEntries,
    providerOrder: configuredProviderOrder,
    usageTotals: unfilteredUsageTotals,
    limitDrivers: availableLimitDrivers,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };
  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    setWindowSelection({
      days,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") setLimitsNow(Date.now());
    else setLastStatsMetric(nextMetric);
    updatePreferences({ metric: nextMetric });
  };
  const selectCurrency = (nextCurrency: UsageCurrency) => {
    updatePreferences({ currency: nextCurrency });
  };
  const selectChartView = (nextChartView: UsageChartViewMode) => {
    updatePreferences({ chartView: nextChartView });
  };
  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () => refreshProviders({ environmentId, input: {} }),
              automatic,
            );
          }
        }),
      ),
    ).then((result) => {
      setLimitsNow(Date.now());
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });
  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!metricOption && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
    if (periodOption && !showingLimits) selectWindow(periodOption.days);
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- window capture keydown listener for usage metric and period shortcuts
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  const refreshWindow = () => {
    if (refreshingRef.current) return;

    if (showingLimits) {
      refreshingRef.current = true;
      setIsRefreshing(true);
      setLimitsRefreshSignal((prev) => prev + 1);
      void refreshLimits().finally(() => {
        refreshingRef.current = false;
        setIsRefreshing(false);
      });
      return;
    }
    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    const refreshes: Promise<unknown>[] = [refresh(nextWindow)];
    if (heatmapEnabled) {
      const nextHeatmapWindow = makeWindow(371, undefined, "day");
      if (
        nextHeatmapWindow.sinceDay !== heatmapWindow.sinceDay ||
        nextHeatmapWindow.untilDay !== heatmapWindow.untilDay
      ) {
        setHeatmapWindow(nextHeatmapWindow);
      }
      refreshes.push(heatmapUsage.refresh(nextHeatmapWindow));
    }
    void Promise.allSettled(refreshes).finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };
  const connectedLimitsEnvironments = [...presentations]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" &&
        presentation.serverConfig !== null &&
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
    )
    .map(([environmentId]) => environmentId)
    .sort()
    .join(",");
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- refreshes provider limits from the server when the connected environment set changes
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);

  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const heatmapShownWindow = heatmapUsage.shown?.window ?? heatmapWindow;
  const heatmapDays = enumerateDays(heatmapShownWindow.sinceDay, heatmapShownWindow.untilDay);
  const heatmapMerged = heatmapUsage.shown?.merged ?? merged;
  const hours =
    shownWindow.sinceTime === undefined || shownWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(shownWindow.sinceTime, shownWindow.untilTime);
  const showChatGptSharing =
    !hiddenProviders.has("codex") &&
    [...presentationsWithProviders].some(
      ([id, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
        (presentation.serverConfig?.providers ?? []).some(usesChatGptSharing),
    );

  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? gt("{start} to {end}", {
          start: formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone, hour12, locale),
          end: formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone, hour12, locale),
        })
      : gt("{start} to {end}", {
          start: formatDayShort(shownWindow.sinceDay, locale),
          end: formatDayShort(shownWindow.untilDay, locale),
        });
  const windowOptionLabel = WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label;
  const topbarContent = (
    <div className="flex w-full min-w-0 items-center justify-between gap-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <BarChart3Icon className="size-4.25 shrink-0 text-foreground/85" aria-hidden />
        <h1 className="truncate text-base font-semibold tracking-tight text-foreground">
          <T>Usage statistics</T>
        </h1>
        <Popover>
          <PopoverTrigger
            openOnHover
            render={
              <button
                type="button"
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
            aria-label={gt("Usage statistics info")}
          >
            <HelpCircleIcon className="size-3.5" aria-hidden />
          </PopoverTrigger>
          <PopoverPopup side="bottom" align="start" tooltipStyle>
            <T>
              Aggregates local and connected environment transcripts and call logs. Switch between
              53-week heatmap and trend chart views, or inspect provider limits.
            </T>
          </PopoverPopup>
        </Popover>
      </div>

      <div className="ms-auto flex shrink-0 items-center gap-2">
        <div className="inline-flex h-8 items-center overflow-hidden rounded-lg border border-foreground/[0.12] bg-foreground/[0.04]">
          <button
            type="button"
            onClick={refreshWindow}
            aria-label={showingLimits ? gt("Refresh limits") : gt("Refresh usage")}
            aria-busy={isRefreshing}
            disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
            className="inline-flex h-full items-center gap-1.5 px-2.5 text-xs text-foreground/90 transition-colors hover:bg-foreground/[0.07] hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
          >
            <RefreshIcon size="xs" refreshing={isRefreshing} />
            <span className="hidden whitespace-nowrap sm:inline">
              {isRefreshing ? gt("Syncing…") : gt("Just synced")}
            </span>
          </button>
          <span aria-hidden className="h-4 w-px bg-foreground/[0.12]" />
          <button
            type="button"
            onClick={() => setPriceDialog({})}
            aria-label={gt("Custom model prices")}
            title={gt("Custom model prices")}
            className="inline-flex size-8 items-center justify-center text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
          >
            <SlidersHorizontalIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <AppRouteModal label={gt("Usage")}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/usage-header flex min-h-13 shrink-0 items-center gap-1.5 border-b border-foreground/[0.08] ps-5 pe-3">
          {topbarContent}
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="full" className="gap-3.5 px-4 pt-3.5 pb-6 sm:px-5">
            <div className="flex flex-col gap-3.5">
              {/* Second Row: Capsule Filter Strip (matching HTML shell) */}
              <div className="flex flex-wrap items-center gap-2">
                {!showingLimits ? (
                  <>
                    <Menu>
                      <MenuTrigger
                        render={
                          <button
                            type="button"
                            className="pmx-usage-control-pill inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/[0.2] hover:bg-foreground/[0.06]"
                          />
                        }
                        aria-label={gt("Usage period")}
                      >
                        <CalendarIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="whitespace-nowrap">
                          {windowOptionLabel ? m(windowOptionLabel) : `${windowDays}d`}
                        </span>
                        <ChevronDownIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      </MenuTrigger>
                      <MenuPopup align="start">
                        <MenuRadioGroup
                          value={String(windowDays)}
                          onValueChange={(value) => selectWindow(Number(value))}
                        >
                          {WINDOW_OPTIONS.map((option) => (
                            <MenuRadioItem
                              key={option.days}
                              value={String(option.days)}
                              title={shortcutTitle(option)}
                            >
                              {m(option.label)}
                            </MenuRadioItem>
                          ))}
                        </MenuRadioGroup>
                      </MenuPopup>
                    </Menu>
                    <span aria-hidden className="h-4 w-px bg-foreground/[0.12]" />
                  </>
                ) : null}

                <UsageProviderPillBar
                  availableProviders={availableProviders}
                  hiddenProviders={hiddenProviders}
                  onChange={(next) => updatePreferences({ hiddenProviders: next })}
                />

                <UsageEnvironmentFilter
                  environments={environments}
                  selectedEnvironments={selectedEnvironments}
                  selectedEnvironmentIds={selectedEnvironmentIds}
                  onSelectionChange={setSelectedEnvironmentIds}
                  availableProviders={availableProviders}
                  hiddenProviders={hiddenProviders}
                  onHiddenProvidersChange={(next) => updatePreferences({ hiddenProviders: next })}
                  showUsageStatus={!showingLimits}
                  refreshing={refreshingUsage}
                  isPartial={isPartial}
                  duplicateSources={merged.duplicateSources}
                  contractMismatches={merged.contractMismatches}
                  onOpenModelPrices={() => setPriceDialog({})}
                />

                <div className="ms-auto flex items-center gap-2.5">
                  {!showingLimits ? (
                    <span className="hidden text-xs text-muted-foreground tabular-nums xl:inline">
                      {windowLabel}
                    </span>
                  ) : null}
                  <div
                    role="group"
                    aria-label={gt("Usage mode")}
                    className="pmx-usage-control-pill inline-flex h-8 items-center gap-0.5 rounded-lg p-0.75"
                  >
                    <button
                      type="button"
                      onClick={() => selectMetric(lastStatsMetric)}
                      aria-pressed={!showingLimits}
                      title={shortcutTitle(
                        METRIC_OPTIONS.find((option) => option.value === lastStatsMetric) ??
                          METRIC_OPTIONS[0]!,
                      )}
                      className={cn(
                        "inline-flex h-full items-center rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
                        !showingLimits
                          ? "bg-foreground/[0.13] text-foreground shadow-2xs"
                          : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                      )}
                    >
                      <T>Usage statistics</T>
                    </button>
                    <button
                      type="button"
                      onClick={() => selectMetric("limits")}
                      aria-pressed={showingLimits}
                      title={shortcutTitle(
                        METRIC_OPTIONS.find((option) => option.value === "limits") ??
                          METRIC_OPTIONS[2]!,
                      )}
                      className={cn(
                        "inline-flex h-full items-center rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
                        showingLimits
                          ? "bg-foreground/[0.13] text-foreground shadow-2xs"
                          : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                      )}
                    >
                      <T>Limits</T>
                    </button>
                  </div>
                </div>
              </div>

              {selectedEnvironments.length === 0 ? (
                <div className="pmx-step-card pmx-usage-card rounded-xl px-5 py-10 text-center text-sm text-muted-foreground">
                  {environments.length === 0
                    ? showingLimits
                      ? gt("Connect an environment to see limits.")
                      : gt("Connect an environment to see usage.")
                    : showingLimits
                      ? gt("Select an environment to see limits.")
                      : gt("Select an environment to see usage.")}
                </div>
              ) : showingLimits ? (
                <div className="pmx-step-card pmx-usage-card rounded-xl p-4 sm:p-5">
                  <UsageLimitsSection
                    selectedEnvironmentIds={selectedEnvironmentIds}
                    hiddenProviders={hiddenProviders}
                    now={limitsNow}
                    refreshSignal={limitsRefreshSignal}
                  />
                </div>
              ) : shown === null ? (
                <UsageSkeleton />
              ) : !canReadDiagnostics ? (
                <div className="pmx-step-card pmx-usage-card space-y-2 rounded-xl py-12 text-center text-sm text-muted-foreground">
                  {selectedEnvironments.map((environment) => (
                    <p key={environment.environmentId}>
                      {selectedEnvironments.length > 1
                        ? gt("{environment}: {error}", {
                            environment: environment.label,
                            error: environment.error,
                          })
                        : environment.error}
                    </p>
                  ))}
                </div>
              ) : (
                <UsageOverview
                  merged={merged}
                  shownWindow={shownWindow}
                  hour12={hour12}
                  days={days}
                  hours={hours}
                  heatmapDays={heatmapDays}
                  heatmapMerged={heatmapMerged}
                  heatmapPending={heatmapEnabled && heatmapUsage.isPending}
                  showingKept={showingKept}
                  metric={metric === "tokens" ? "tokens" : "cost"}
                  currency={currency}
                  chartView={chartView}
                  onSelectMetric={selectMetric}
                  onSelectCurrency={selectCurrency}
                  onSelectChartView={selectChartView}
                  selectedEnvironments={selectedEnvironments}
                  availableProviders={availableProviders}
                  hiddenProviders={hiddenProviders}
                  refreshingUsage={refreshingUsage}
                  showChatGptSharing={showChatGptSharing}
                  onSelectModel={selectUsageModel}
                />
              )}
            </div>
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {showingLimits ? null : (
        <UsageModelDialogHost
          models={merged.models}
          environments={selectedEnvironments}
          metric={metric === "tokens" ? "tokens" : "cost"}
          currency={currency}
          chartWindow={{
            days,
            hours,
            resolution: shownHourly ? "hour" : "day",
            timeZone: shownWindow.timeZone,
            referenceTime: shownWindow.untilTime,
            hour12,
          }}
          onSetPrice={(model) => setPriceDialog({ model })}
        />
      )}
      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          currency={currency}
          onCurrencyChange={selectCurrency}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </AppRouteModal>
  );
}

function UsageOverview({
  merged,
  shownWindow,
  hour12,
  days,
  hours,
  heatmapDays,
  heatmapMerged,
  heatmapPending,
  showingKept,
  metric,
  currency,
  chartView,
  onSelectMetric,
  onSelectCurrency,
  onSelectChartView,
  selectedEnvironments,
  availableProviders,
  hiddenProviders,
  refreshingUsage,
  showChatGptSharing,
  onSelectModel,
}: {
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly hour12: boolean;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly heatmapDays: readonly string[];
  readonly heatmapMerged: MergedUsage;
  readonly heatmapPending: boolean;
  readonly showingKept: boolean;
  readonly metric: "tokens" | "cost";
  readonly currency: UsageCurrency;
  readonly chartView: UsageChartViewMode;
  readonly onSelectMetric: (metric: UsageMetric) => void;
  readonly onSelectCurrency: (currency: UsageCurrency) => void;
  readonly onSelectChartView: (view: UsageChartViewMode) => void;
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly availableProviders: readonly UsageProviderKind[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly refreshingUsage: boolean;
  readonly showChatGptSharing: boolean;
  readonly onSelectModel: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const formatCurrency = (value: number) => formatUsageCurrency(value, currency, locale);
  const {
    entries: configuredProviderEntries,
    providerOrder: configuredProviderOrder,
    getLabel: getConfiguredProviderLabel,
  } = useConfiguredUsageProviders();
  const [breakdown, setBreakdown] = useState<"model" | "time" | "calls" | "radar">(() =>
    isCacheRadarHashActive() ? "radar" : isCallLogsHashActive() ? "calls" : "model",
  );
  const [radarTtlMinutes, setRadarTtlMinutes] = useState(() => readStoredCacheRadarTtlMinutes());
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [selectedHeatmapDay, setSelectedHeatmapDay] = useState<string | null>(null);
  const shownHourly = shownWindow.resolution === "hour";
  const backendCallLogs = extractBackendCallLogs(selectedEnvironments, hiddenProviders);
  const mergedCallLogs = useUsageCallLogs(backendCallLogs);
  const availableProviderSet = new Set<UsageProviderKind>(availableProviders);
  const windowSinceMs = resolveWindowStartMs(shownWindow);
  const windowCallLogs = mergedCallLogs.filter((log) => {
    if (hiddenProviders.has(log.provider as UsageProviderKind)) return false;
    if (
      log.source === "live" &&
      availableProviderSet.size > 0 &&
      !availableProviderSet.has(log.provider as UsageProviderKind)
    ) {
      return false;
    }
    if (windowSinceMs !== null && log.timestamp < windowSinceMs) return false;
    return true;
  });
  const callSummary = computeUsageCallSummaryMetrics(windowCallLogs, {
    uncachedInputTokens: merged.uncachedInputTokens,
    cachedInputTokens: merged.cachedInputTokens,
    cacheCreationTokens: merged.cacheCreationTokens,
    outputTokens: merged.outputTokens,
  });
  const cacheRadarActionableCount = analyzeCacheAssassinEvents(windowCallLogs, {
    ttlMinutes: radarTtlMinutes,
  }).actionableDropCount;
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  // Copy the primitive; JSX reads of loading.partial would merge all derivations into one compiler cache
  // scope.
  const loadingPartial = loading.partial === true;
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithData = new Set(providersWithUsage(merged.providers));
  // Only loading.providers excludes hidden providers without data. Filter a fresh array so the compiler can
  // cache independently.
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) => providersWithData.has(provider) || loading.providers.has(provider),
  );
  const chartLoadingProviders = new Set(
    activeProviders.filter((provider) => loadingProviders.has(provider)),
  );
  const sourceMessages = usageSourceMessages(
    selectedEnvironments.flatMap(
      (environment) =>
        environment.summary?.sources.filter(
          (source) => !hiddenProviders.has(source.fingerprint.provider),
        ) ?? [],
    ),
    m,
  );
  const breakdownPeriods: readonly (DailyTotals | HourlyTotals)[] = (
    shownHourly ? merged.hourly : merged.daily
  ).toReversed();
  const breakdownModels =
    breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(merged.models)
      : merged.models;
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);
  const heatmapProvidersWithData = new Set(providersWithUsage(heatmapMerged.providers));
  const heatmapActiveProviders = [...PROVIDER_ORDER].filter(
    (provider) =>
      heatmapProvidersWithData.has(provider) ||
      providersWithData.has(provider) ||
      loading.providers.has(provider),
  );
  const heatmapRankedProviders = rankProvidersByMetric(
    heatmapActiveProviders,
    heatmapMerged.providers,
    metric,
  );
  const sessionSummaryText = gt(
    "{count, plural, one {{formatted} session} other {{formatted} sessions}}",
    {
      count: merged.sessions,
      formatted: formatCount(merged.sessions, locale),
    },
  );

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-4">
      {sourceMessages.map((message) => (
        <p key={message} className="mb-2 text-sm text-muted-foreground">
          {message}
        </p>
      ))}

      {/* Unified tri-mode hero card: 4 KPI tabs in requested order + collapsible detail drawer + Heatmap/Trend switcher */}
      <section className="pmx-step-card pmx-usage-card overflow-hidden rounded-xl shadow-xs">
        {/* Top 4-column KPI header: 真实 token 消耗 | 缓存命中率 | 平均速度 | 总成本 */}
        <div className="relative border-b border-foreground/[0.08]">
          <div className="grid grid-cols-2 lg:grid-cols-4">
            {/* 1. True token usage */}
            <button
              type="button"
              onClick={() => onSelectMetric("tokens")}
              aria-pressed={metric === "tokens"}
              className="group relative flex min-w-0 flex-col gap-1.5 px-5 py-4 text-left transition-colors hover:bg-foreground/[0.03] focus-visible:bg-foreground/[0.05] focus-visible:outline-none"
            >
              <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">
                  <T>True token usage</T>
                </span>
                <span className={cn("shrink-0 text-3xs tabular-nums", figureClass(loadingPartial))}>
                  {sessionSummaryText}
                </span>
              </span>
              <span
                className={cn(
                  "text-2xl font-semibold tracking-tight text-foreground tabular-nums sm:text-3xl",
                  figureClass(loadingPartial),
                )}
              >
                {formatTokens(merged.totalTokens)}
              </span>
              {metric === "tokens" ? (
                <span
                  aria-hidden
                  className="absolute inset-x-0 bottom-0 h-0.5"
                  style={{ backgroundColor: "var(--pmx-accent, var(--primary))" }}
                />
              ) : null}
            </button>

            {/* 2. Cache hit rate */}
            <button
              type="button"
              onClick={() => setDetailsExpanded((open) => !open)}
              aria-expanded={detailsExpanded}
              className="group relative flex min-w-0 flex-col gap-1.5 border-l border-foreground/[0.07] px-5 py-4 text-left transition-colors hover:bg-foreground/[0.03] focus-visible:bg-foreground/[0.05] focus-visible:outline-none"
            >
              <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">{m(USAGE_CALL_LOG_MESSAGES.cacheHitRate)}</span>
                {merged.costQuality.cacheSavingsUsd > 0 ? (
                  <span
                    className={cn("shrink-0 text-3xs tabular-nums", figureClass(loadingPartial))}
                  >
                    {gt("Saved {amount}", {
                      amount: formatCurrency(merged.costQuality.cacheSavingsUsd),
                    })}
                  </span>
                ) : null}
              </span>
              <span
                className={cn(
                  "text-2xl font-semibold tracking-tight text-foreground tabular-nums sm:text-3xl",
                  figureClass(loadingPartial),
                )}
              >
                {formatCacheHitRate(callSummary.cacheHitRate)}
              </span>
            </button>

            {/* 3. Average speed */}
            <button
              type="button"
              onClick={() => setDetailsExpanded((open) => !open)}
              aria-expanded={detailsExpanded}
              className="group relative flex min-w-0 flex-col gap-1.5 border-t border-foreground/[0.07] px-5 py-4 text-left transition-colors hover:bg-foreground/[0.03] focus-visible:bg-foreground/[0.05] focus-visible:outline-none lg:border-t-0 lg:border-l"
            >
              <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">{m(USAGE_CALL_LOG_MESSAGES.avgSpeed)}</span>
                {callSummary.avgTtftMs !== null ? (
                  <span
                    className={cn("shrink-0 text-3xs tabular-nums", figureClass(loadingPartial))}
                  >
                    {gt("TTFT {duration}", { duration: formatTtft(callSummary.avgTtftMs) })}
                  </span>
                ) : null}
              </span>
              <span
                className={cn(
                  "text-2xl font-semibold tracking-tight text-foreground tabular-nums sm:text-3xl",
                  figureClass(loadingPartial),
                )}
              >
                {formatTps(callSummary.avgTps)}
              </span>
            </button>

            {/* 4. Total cost */}
            <div
              role="button"
              tabIndex={0}
              onClick={() => onSelectMetric("cost")}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectMetric("cost");
                }
              }}
              aria-pressed={metric === "cost"}
              className="group relative flex min-w-0 cursor-pointer flex-col gap-1.5 border-t border-l border-foreground/[0.07] px-5 py-4 text-left transition-colors hover:bg-foreground/[0.03] focus-visible:bg-foreground/[0.05] focus-visible:outline-none lg:border-t-0"
            >
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1 truncate">
                  <span className="truncate">
                    <T>Total cost</T>
                  </span>
                  {merged.costQuality.unpricedShare > 0 ? (
                    <Popover>
                      <PopoverTrigger
                        openOnHover
                        render={<InlineButton tone="muted" />}
                        aria-label={gt("Unpriced usage details")}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <InfoIcon className="size-3" aria-hidden />
                      </PopoverTrigger>
                      <PopoverPopup side="top" tooltipStyle>
                        <T>
                          API estimate excludes{" "}
                          <Var>{formatPercent(merged.costQuality.unpricedShare)}</Var> unpriced
                          records.
                        </T>
                      </PopoverPopup>
                    </Popover>
                  ) : null}
                </span>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectCurrency(currency === "USD" ? "CNY" : "USD");
                  }}
                  aria-label={
                    currency === "USD"
                      ? gt("Switch display currency to CNY")
                      : gt("Switch display currency to USD")
                  }
                  className="shrink-0 rounded-md border border-foreground/[0.14] bg-foreground/[0.05] px-1.5 py-0.5 text-3xs font-medium text-foreground transition-colors hover:bg-foreground/[0.1]"
                >
                  {currency === "CNY" ? "CNY ¥" : "USD $"}
                </button>
              </div>
              <span
                className={cn(
                  "text-2xl font-semibold tracking-tight text-foreground tabular-nums sm:text-3xl",
                  figureClass(loadingPartial),
                )}
              >
                {formatCurrency(merged.costUsd)}
              </span>
              {metric === "cost" ? (
                <span
                  aria-hidden
                  className="absolute inset-x-0 bottom-0 h-0.5"
                  style={{ backgroundColor: "var(--pmx-accent, var(--primary))" }}
                />
              ) : null}
            </div>
          </div>

          {/* Center chevron drawer button */}
          <button
            type="button"
            onClick={() => setDetailsExpanded((open) => !open)}
            aria-expanded={detailsExpanded}
            aria-label={detailsExpanded ? gt("Collapse usage totals") : gt("Expand usage totals")}
            className="absolute bottom-0 left-1/2 z-10 flex size-6 -translate-x-1/2 translate-y-1/2 items-center justify-center rounded-full border border-foreground/[0.14] bg-card text-muted-foreground shadow-sm transition-colors hover:bg-foreground/[0.12] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <ChevronDownIcon
              className={cn(
                "size-3.5 transition-transform duration-200",
                detailsExpanded && "rotate-180",
              )}
              aria-hidden
            />
          </button>
        </div>

        {/* Collapsible details drawer: provider cards + full 8 totals + type/speed share bars */}
        {detailsExpanded ? (
          <div className="flex flex-col gap-5 border-b border-foreground/[0.08] bg-background/35 px-5 py-5">
            {showChatGptSharing ? (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  <T>ChatGPT shared usage</T>
                </span>
                <ChatGptUsageButton size="xs" />
              </div>
            ) : null}

            {rankedProviders.length > 0 ? (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {rankedProviders.map((provider) => {
                  const totals = merged.providers.find((entry) => entry.provider === provider);
                  const share =
                    metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
                  const providerSessions = totals?.sessions ?? 0;
                  const sessionLabel = gt(
                    "{count, plural, one {{formatted} session} other {{formatted} sessions}}",
                    { count: providerSessions, formatted: formatCount(providerSessions, locale) },
                  );
                  const providerLoading = loadingProviders.has(provider);
                  const awaitingData = providerLoading && !providersWithData.has(provider);
                  return (
                    <div
                      key={provider}
                      className="flex flex-col gap-1 rounded-xl border border-border/60 bg-background/50 px-3 py-2.5"
                    >
                      <dl className="flex items-baseline justify-between gap-2">
                        <dt className="flex min-w-0 items-center gap-1.5 text-xs text-foreground">
                          <span
                            aria-hidden
                            className="size-2 shrink-0 rounded-full"
                            style={{
                              backgroundColor: PROVIDER_PRESENTATION[provider].color,
                            }}
                          />
                          <ProviderMark
                            provider={provider}
                            entries={configuredProviderEntries}
                            className="size-3.5"
                          />
                          <span className="truncate font-medium">
                            {getConfiguredProviderLabel(provider)}
                          </span>
                        </dt>
                        <dd
                          className={cn(
                            "shrink-0 text-xs font-medium text-foreground tabular-nums",
                            figureClass(providerLoading),
                          )}
                        >
                          {awaitingData
                            ? "-"
                            : metric === "cost"
                              ? formatCurrency(totals?.costUsd ?? 0)
                              : formatTokens(totals?.totalTokens ?? 0)}
                        </dd>
                      </dl>
                      <p
                        className={cn(
                          "text-3xs text-muted-foreground tabular-nums",
                          figureClass(providerLoading),
                          awaitingData && "invisible",
                        )}
                      >
                        {metric === "cost"
                          ? gt("{share} of cost · {tokens} tokens", {
                              share: formatPercent(share),
                              tokens: formatTokens(totals?.totalTokens ?? 0),
                            })
                          : gt("{share} of tokens · {cost}", {
                              share: formatPercent(share),
                              cost: formatCurrency(totals?.costUsd ?? 0),
                            })}
                        {` · ${sessionLabel}`}
                      </p>
                    </div>
                  );
                })}
              </div>
            ) : null}

            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
              <Metric
                loading={loadingPartial}
                label={gt("Processed tokens")}
                value={formatTokens(merged.totalTokens)}
              />
              <Metric
                loading={loadingPartial}
                label={gt("Cached input")}
                value={formatTokens(merged.cachedInputTokens)}
              />
              <Metric
                loading={loadingPartial}
                label={gt("Uncached input")}
                value={formatTokens(merged.uncachedInputTokens)}
              />
              <Metric
                loading={loadingPartial}
                label={gt("Output", { $context: "output tokens" })}
                value={formatTokens(merged.outputTokens)}
              />
              <Metric
                loading={loadingPartial}
                label={gt("Cache savings")}
                value={formatCurrency(merged.costQuality.cacheSavingsUsd)}
              />
              <Metric
                loading={loadingPartial}
                label={m(USAGE_CALL_LOG_MESSAGES.avgTtft)}
                value={formatTtft(callSummary.avgTtftMs)}
              />
              <Metric
                loading={loadingPartial}
                label={m(USAGE_CALL_LOG_MESSAGES.avgSpeed)}
                value={formatTps(callSummary.avgTps)}
              />
              <Metric
                loading={loadingPartial}
                label={m(USAGE_CALL_LOG_MESSAGES.cacheHitRate)}
                value={formatCacheHitRate(callSummary.cacheHitRate)}
              />
            </dl>

            {merged.totalTokens > 0 ? (
              <div
                className={cn(
                  "grid gap-x-10 gap-y-6 border-t border-border/50 pt-4 lg:grid-cols-2",
                  figureClass(loadingPartial),
                )}
              >
                <UsageShareBar
                  label={gt("Tokens by type")}
                  segments={tokenTypeSegments(merged)}
                  format={formatTokens}
                />
                {merged.costUsd > 0 ? (
                  <UsageShareBar
                    label={gt("Cost by type")}
                    segments={costTypeSegments(merged.categoryCost)}
                    format={formatCurrency}
                  />
                ) : null}
                {merged.speedCost.fast + merged.speedCost.ultrafast > 0 ? (
                  <UsageShareBar
                    label={gt("Cost by speed")}
                    segments={speedCostSegments(merged.speedCost)}
                    format={formatCurrency}
                    aside={
                      <SpeedPremium premiumUsd={merged.speedCost.premium} currency={currency} />
                    }
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Visualization body: Heatmap <-> Trend chart */}
        <div className="flex flex-col gap-4 px-5 pt-5 pb-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <h2 className="text-sm font-medium text-foreground">
                {chartView === "heatmap"
                  ? gt("Usage heatmap")
                  : shownHourly
                    ? metric === "tokens"
                      ? gt("Hourly processed tokens")
                      : gt("Hourly cost")
                    : metric === "tokens"
                      ? gt("Daily processed tokens")
                      : gt("Daily cost")}
              </h2>
              {chartView === "heatmap" ? (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Daily usage over the last 53 weeks; color intensity follows your theme accent.
                  </T>
                </p>
              ) : null}
            </div>
            <div
              role="group"
              aria-label={gt("Usage chart view")}
              className="inline-flex h-8 items-center gap-0.5 rounded-lg border border-foreground/[0.12] bg-background/45 p-0.75"
            >
              <button
                type="button"
                onClick={() => onSelectChartView("heatmap")}
                aria-pressed={chartView === "heatmap"}
                className={cn(
                  "inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
                  chartView === "heatmap"
                    ? "bg-foreground/[0.13] text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                )}
              >
                <Grid3x3Icon className="size-3.5" aria-hidden />
                <T>Heatmap</T>
              </button>
              <button
                type="button"
                onClick={() => onSelectChartView("trend")}
                aria-pressed={chartView === "trend"}
                className={cn(
                  "inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
                  chartView === "trend"
                    ? "bg-foreground/[0.13] text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                )}
              >
                <ActivityIcon className="size-3.5" aria-hidden />
                <T>Trend</T>
              </button>
            </div>
          </div>

          {chartView === "heatmap" ? (
            <UsageHeatmap
              days={heatmapDays}
              daily={heatmapMerged.daily}
              metric={metric}
              currency={currency}
              providers={heatmapRankedProviders}
              providerTotals={heatmapMerged.providers}
              loadingProviders={chartLoadingProviders}
              totalTokens={heatmapMerged.totalTokens}
              totalCostUsd={heatmapMerged.costUsd}
              totalSessions={heatmapMerged.sessions}
              selectedDay={selectedHeatmapDay}
              onSelectDay={(day) => {
                setSelectedHeatmapDay(day);
                if (day !== null && breakdown === "calls") {
                  setBreakdown("time");
                }
              }}
              providerEntries={configuredProviderEntries}
              providerOrder={configuredProviderOrder}
              loading={loadingPartial || heatmapPending}
            />
          ) : (
            <div className="flex flex-col gap-3">
              <UsageProviderChart
                providers={activeProviders}
                loadingProviders={chartLoadingProviders}
                days={days}
                daily={merged.daily}
                hours={hours}
                hourly={merged.hourly}
                metric={metric}
                currency={currency}
                referenceTime={shownWindow.untilTime}
                resolution={shownHourly ? "hour" : "day"}
                timeZone={shownWindow.timeZone}
                hour12={hour12}
                providerEntries={configuredProviderEntries}
                providerOrder={configuredProviderOrder}
              />
              <div className="pt-1">
                <UsageProviderLegend
                  providers={rankedProviders}
                  providerTotals={merged.providers}
                  metric={metric}
                  currency={currency}
                  loadingProviders={chartLoadingProviders}
                  providerEntries={configuredProviderEntries}
                  providerOrder={configuredProviderOrder}
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Secondary Breakdown Card (matching HTML dual-card shell) */}
      <section className="pmx-step-card pmx-usage-card flex flex-col gap-3.5 rounded-xl p-4 shadow-xs sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">
            <T>Breakdown</T>
          </h2>
          <div
            role="group"
            aria-label={gt("Usage breakdown")}
            className="pmx-usage-control-pill inline-flex h-8 items-center gap-0.5 rounded-lg p-0.75"
          >
            {(
              [
                { value: "model", label: gt("Model") },
                { value: "time", label: shownHourly ? gt("Hour") : gt("Day") },
                { value: "calls", label: m(USAGE_CALL_LOG_MESSAGES.tabCallLogs) },
                { value: "radar", label: m(CACHE_RADAR_MESSAGES.tabCacheRadar) },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setBreakdown(option.value)}
                aria-pressed={breakdown === option.value}
                className={cn(
                  "inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
                  breakdown === option.value
                    ? "bg-foreground/[0.13] text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                )}
              >
                <span>{option.label}</span>
                {option.value === "radar" && cacheRadarActionableCount > 0 ? (
                  <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-destructive/15 px-1 text-3xs font-semibold text-destructive tabular-nums">
                    {cacheRadarActionableCount}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        </div>

        {breakdown === "radar" ? (
          <UsageCacheRadarSection
            logs={windowCallLogs}
            currency={currency}
            timeZone={shownWindow.timeZone}
            hour12={hour12}
            providerEntries={configuredProviderEntries}
            providerOrder={configuredProviderOrder ?? undefined}
            onTtlChange={setRadarTtlMinutes}
          />
        ) : breakdown === "calls" ? (
          <UsageCallLogsSection
            logs={windowCallLogs}
            timeZone={shownWindow.timeZone}
            hour12={hour12}
            providerEntries={configuredProviderEntries}
            providerOrder={configuredProviderOrder}
          />
        ) : breakdown === "model" ? (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-right text-xs text-muted-foreground">
                <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
                <th className="w-full py-2 text-left font-normal">
                  <T>Model</T>
                </th>
                <th className="py-2 pl-6 font-normal">
                  <T>Cost</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                  <T context="column heading, percentage share">Share</T>
                </th>
                <th className="py-2 pr-2 pl-6 font-normal">
                  <T>Tokens</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {breakdownModels.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-muted-foreground">
                    <T>No activity in this window.</T>
                  </td>
                </tr>
              ) : (
                breakdownModels.map((model, index) => {
                  const key = `${model.provider}:${model.model}`;
                  const value = metric === "tokens" ? model.totalTokens : model.costUsd;
                  const hasBar = value > 0 && breakdownPeak > 0;
                  const share = modelShare(model, metric === "tokens" ? "tokens" : "cost");
                  const rowFigures = figureClass(loadingProviders.has(model.provider));
                  const displayModelName = formatUsageModelDisplayName(
                    model.model,
                    configuredProviderEntries,
                    model.provider,
                  );
                  return (
                    <tr
                      key={key}
                      className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                    >
                      <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                      <td className="py-2.5 text-left whitespace-normal">
                        <button
                          type="button"
                          onClick={() => onSelectModel(key)}
                          className={cn(
                            "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                            !hasBar && "py-1",
                          )}
                        >
                          <ProviderMark
                            provider={model.provider}
                            entries={configuredProviderEntries}
                            className="size-3.5"
                          />
                          {displayModelName}
                        </button>
                        {hasBar ? (
                          <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `max(0.5rem, ${(value / breakdownPeak) * 100}%)`,
                                backgroundColor: PROVIDER_PRESENTATION[model.provider].color,
                              }}
                            />
                          </div>
                        ) : null}
                      </td>
                      <td className={cn("py-2.5 pl-6 text-foreground", rowFigures)}>
                        {isModelCostUnknown(model) ? (
                          <span className="text-muted-foreground">
                            <T>Unpriced</T>
                          </span>
                        ) : (
                          formatCurrency(model.costUsd)
                        )}
                      </td>
                      <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                        {share === null ? "" : formatPercent(share)}
                      </td>
                      <td className={cn("py-2.5 pr-2 pl-6", rowFigures)}>
                        {formatTokens(model.totalTokens)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        ) : (
          <div
            className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt("Usage breakdown by time")}
            tabIndex={0}
          >
            <table className="w-full text-sm whitespace-nowrap">
              <colgroup>
                <col className="w-2/5" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pl-2 font-normal">{shownHourly ? gt("Hour") : gt("Day")}</th>
                  {activeProviders.map((provider) => (
                    <th key={provider} className="py-2 pl-4 text-right font-normal">
                      {getConfiguredProviderLabel(provider)}
                    </th>
                  ))}
                  <th className="py-2 pl-4 text-right font-normal">
                    <T>Total</T>
                  </th>
                  <th className="py-2 pr-2 pl-4 text-right font-normal">
                    <T>Tokens</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {breakdownPeriods.length === 0 ? (
                  <tr>
                    <td
                      colSpan={activeProviders.length + 3}
                      className="py-6 text-center text-muted-foreground"
                    >
                      <T>No activity in this window.</T>
                    </td>
                  </tr>
                ) : (
                  breakdownPeriods.map((period) => {
                    const isSelectedDay =
                      !("hourStart" in period) &&
                      selectedHeatmapDay !== null &&
                      period.day === selectedHeatmapDay;
                    return (
                      <tr
                        key={"hourStart" in period ? period.hourStart : period.day}
                        className={cn(
                          "border-b border-border/50 transition-colors hover:bg-muted/50",
                          isSelectedDay && "bg-muted/60",
                        )}
                      >
                        <td className="py-2 pl-2 text-foreground">
                          {"hourStart" in period
                            ? formatHourShort(
                                period.hourStart,
                                shownWindow.timeZone,
                                hour12,
                                locale,
                              )
                            : formatDayShort(period.day, locale)}
                        </td>
                        {activeProviders.map((provider) => (
                          <td
                            key={provider}
                            className={cn(
                              "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                              figureClass(loadingProviders.has(provider)),
                            )}
                          >
                            {formatCurrency(period.byProvider.get(provider)?.costUsd ?? 0)}
                          </td>
                        ))}
                        <td
                          className={cn(
                            "py-2 pl-4 text-right text-foreground tabular-nums",
                            figureClass(loadingPartial),
                          )}
                        >
                          {formatCurrency(period.costUsd)}
                        </td>
                        <td
                          className={cn(
                            "py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums",
                            figureClass(loadingPartial),
                          )}
                        >
                          {formatTokens(period.totalTokens)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ProviderMark({
  provider,
  entries,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly entries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  const resolved = resolveUsageProviderDisplay(provider, entries);
  return (
    <ProviderInstanceIcon
      driverKind={resolved.driverKind ?? presentation.driverKind}
      acpRegistryAgentId={resolved.acpRegistryAgentId ?? presentation.acpRegistryAgentId}
      acpRegistryIconUrl={resolved.acpRegistryIconUrl}
      instanceId={resolved.instanceId}
      displayName={resolved.label}
      iconClassName={className}
    />
  );
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function Metric({
  label,
  value,
  loading,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn("text-base font-medium text-foreground tabular-nums", figureClass(loading))}
      >
        {value}
      </dd>
    </div>
  );
}

function UsageCoverageNotice({
  environments,
  duplicateSources,
  contractMismatches,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
}) {
  const gt = useGT();
  const m = useMessages();
  const failed = environments.filter((environment) => environment.error !== null);
  const mismatchByEnvironment = new Map(
    contractMismatches.map((mismatch) => [mismatch.environmentId, mismatch]),
  );
  const incompatible = environments.flatMap((environment) => {
    const mismatch = mismatchByEnvironment.get(environment.environmentId);
    return mismatch === undefined ? [] : [{ environment, mismatch }];
  });
  if (failed.length === 0 && incompatible.length === 0 && duplicateSources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
      {failed.map((environment) => (
        <span key={environment.label}>
          {gt("{environment}: {error}", {
            environment: environment.label,
            error: environment.error,
          })}
        </span>
      ))}
      {incompatible.map(({ environment, mismatch }) => (
        <span key={environment.environmentId}>
          {formatUsageContractMismatch(environment.label, mismatch, m)}
        </span>
      ))}
      {duplicateSources.length > 0 ? (
        <span>
          {gt("Counted once across environments sharing a transcript directory: {sources}", {
            sources: duplicateSources.join(", "),
          })}
        </span>
      ) : null}
    </div>
  );
}

function UsageProviderPillBar({
  availableProviders,
  hiddenProviders,
  onChange,
}: {
  readonly availableProviders: readonly UsageProviderKind[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const gt = useGT();
  const { entries: configuredProviderEntries, getLabel: getConfiguredProviderLabel } =
    useConfiguredUsageProviders();
  const visible = availableProviders.filter((provider) => !hiddenProviders.has(provider));
  const allVisible = visible.length === availableProviders.length;
  const focusedProvider = visible.length === 1 ? visible[0] : null;

  return (
    <div
      role="group"
      aria-label={gt("Provider filter")}
      className="pmx-usage-control-pill inline-flex h-8 items-center gap-0.5 rounded-lg p-0.75"
    >
      <button
        type="button"
        onClick={() => onChange([])}
        aria-pressed={allVisible}
        className={cn(
          "inline-flex h-full items-center rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
          allVisible
            ? "bg-foreground/[0.13] text-foreground shadow-2xs"
            : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
        )}
      >
        <T>All</T>
      </button>
      {availableProviders.map((provider) => {
        const label = getConfiguredProviderLabel(provider);
        const isFocused = focusedProvider === provider;
        const isHidden = hiddenProviders.has(provider);
        return (
          <button
            key={provider}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={isFocused}
            onClick={() => {
              if (isFocused) {
                onChange([]);
              } else {
                onChange(availableProviders.filter((entry) => entry !== provider));
              }
            }}
            className={cn(
              "inline-flex size-6.5 items-center justify-center rounded-md transition-all",
              isFocused
                ? "bg-foreground/[0.14] text-foreground shadow-2xs"
                : "text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground",
              isHidden && "opacity-35 hover:opacity-80",
            )}
          >
            <ProviderMark
              provider={provider}
              entries={configuredProviderEntries}
              className="size-3.5"
            />
          </button>
        );
      })}
    </div>
  );
}

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  availableProviders,
  hiddenProviders,
  onHiddenProvidersChange,
  showUsageStatus,
  refreshing,
  isPartial,
  duplicateSources,
  contractMismatches,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly availableProviders: readonly UsageProviderKind[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onHiddenProvidersChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
  readonly showUsageStatus: boolean;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { entries: configuredProviderEntries, getLabel: getConfiguredProviderLabel } =
    useConfiguredUsageProviders();
  const allSelected = selectedEnvironmentIds === null;
  const visibleProviders = availableProviders.filter((provider) => !hiddenProviders.has(provider));
  const allProvidersVisible = visibleProviders.length === availableProviders.length;
  const label =
    allSelected && allProvidersVisible
      ? gt("Environments / providers")
      : !allSelected
        ? selectedEnvironments.length === 1
          ? selectedEnvironments[0]!.label
          : gt("{count, plural, one {{count} environments} other {{count} environments}}", {
              count: selectedEnvironments.length,
            })
        : visibleProviders.length === 0
          ? gt("No providers")
          : visibleProviders.length === 1
            ? getConfiguredProviderLabel(visibleProviders[0]!)
            : gt("{count, plural, one {{count} providers} other {{count} providers}}", {
                count: visibleProviders.length,
              });
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            className="pmx-usage-control-pill inline-flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/[0.2] hover:bg-foreground/[0.06]"
          />
        }
      >
        {showUsageStatus && hasIssue ? (
          <CircleAlertIcon
            className="size-3.5 shrink-0 text-warning-foreground"
            aria-label={gt("Some environments could not report usage")}
          />
        ) : (
          <ListFilterIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="truncate">{label}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        {environments.map((environment) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const progress = usageEnvironmentProgress(environment, refreshing);
          const status =
            environment.error !== null
              ? gt("Unavailable")
              : environment.summary !== null &&
                  !isCompatibleUsageContractVersion(
                    environment.summary.contractVersion,
                    USAGE_CONTRACT_VERSION,
                  )
                ? gt("Update required")
                : !environment.isConnected
                  ? gt("Connecting…")
                  : progress.phase === "loading"
                    ? gt("Scanning…")
                    : progress.phase === "stale"
                      ? gt("Refreshing…")
                      : progress.phase === "partway"
                        ? updatingProvidersLabel(progress.providers, getConfiguredProviderLabel, m)
                        : gt("Ready", { $context: "environment usage status" });
          return (
            <MenuCheckboxItem
              key={environment.environmentId}
              checked={checked}
              closeOnClick={false}
              onCheckedChange={(nextChecked) => {
                const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                if (nextChecked) next.add(environment.environmentId);
                else next.delete(environment.environmentId);
                onSelectionChange(next.size === environments.length ? null : next);
              }}
            >
              <span className="flex min-w-0 items-center gap-3">
                <span className="min-w-0 flex-1 truncate">{environment.label}</span>
                {showUsageStatus ? (
                  <span
                    className={cn(
                      "shrink-0 text-xs text-muted-foreground",
                      environment.error !== null && "text-destructive",
                    )}
                  >
                    {status}
                  </span>
                ) : null}
              </span>
            </MenuCheckboxItem>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>No environments connected.</T>
          </p>
        ) : null}
        <MenuSeparator />
        <MenuCheckboxItem
          checked={allProvidersVisible}
          closeOnClick={false}
          onCheckedChange={(checked) =>
            onHiddenProvidersChange(checked ? [] : [...availableProviders])
          }
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        {availableProviders.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onHiddenProvidersChange(
                availableProviders.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark
                provider={provider}
                entries={configuredProviderEntries}
                className="size-3.5"
              />
              <span className="truncate">{getConfiguredProviderLabel(provider)}</span>
            </span>
          </MenuCheckboxItem>
        ))}
        {showUsageStatus && isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>Totals are partial while selected environments scan.</T>
          </p>
        ) : null}
        {showUsageStatus ? (
          <UsageCoverageNotice
            environments={selectedEnvironments}
            duplicateSources={duplicateSources}
            contractMismatches={contractMismatches}
          />
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function UsageSkeleton() {
  return (
    <div className="flex flex-col gap-3.5">
      <section className="pmx-step-card pmx-usage-card overflow-hidden rounded-xl">
        <div className="grid grid-cols-2 border-b border-foreground/[0.08] lg:grid-cols-4">
          {[0, 1, 2, 3].map((slot) => (
            <div key={slot} className="flex flex-col gap-2 px-5 py-4">
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-8 w-28" />
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-3 px-5 py-5">
          <div className="flex items-center justify-between gap-3">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-7 w-32" />
          </div>
          <Skeleton className="h-36 w-full" />
        </div>
      </section>

      <section className="pmx-step-card pmx-usage-card flex flex-col gap-3 rounded-xl p-4 sm:p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">
            <T>Breakdown</T>
          </h2>
          <Skeleton shape="card" className="h-7 w-36" />
        </div>
        <Skeleton className="h-44" />
      </section>
    </div>
  );
}
