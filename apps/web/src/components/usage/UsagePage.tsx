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
  CircleAlertIcon,
  ChevronDownIcon,
  Grid3x3Icon,
  InfoIcon,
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
import { Button, InlineButton } from "../ui/button";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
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
  ACTIVE_USAGE_PROVIDER_ORDER,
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

function isUsageMetric(value: string | null | undefined): value is UsageMetric {
  return METRIC_OPTIONS.some((option) => option.value === value);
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
    if (isCallLogsHashActive() && saved.metric === "limits") {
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
  const currency: UsageCurrency = preferences.currency ?? "USD";
  const chartView: UsageChartViewMode = preferences.chartView ?? "heatmap";
  const showingLimits = metric === "limits";
  const [isRefreshing, setIsRefreshing] = useState(false);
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
  const metricOptionLabel = METRIC_OPTIONS.find((option) => option.value === metric)?.label;
  const topbarContent = (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 @4xl/usage-header:flex">
      <WorkspaceBreadcrumb ariaLabel={gt("Usage breadcrumb")} className="min-w-0">
        <WorkspaceBreadcrumbItem>
          <h1>
            <T>Usage</T>
          </h1>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem className="min-w-10 shrink">
          <UsageEnvironmentFilter
            environments={environments}
            selectedEnvironments={selectedEnvironments}
            selectedEnvironmentIds={selectedEnvironmentIds}
            onSelectionChange={setSelectedEnvironmentIds}
            showUsageStatus={!showingLimits}
            refreshing={refreshingUsage}
            isPartial={isPartial}
            duplicateSources={merged.duplicateSources}
            contractMismatches={merged.contractMismatches}
            onOpenModelPrices={() => setPriceDialog({})}
          />
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current className="min-w-10">
          <UsageProviderFilter
            availableProviders={availableProviders}
            hiddenProviders={hiddenProviders}
            onChange={(next) => updatePreferences({ hiddenProviders: next })}
          />
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {!showingLimits ? (
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground @7xl/usage-header:block">
          {windowLabel}
        </span>
      ) : null}
      <div className="ms-auto hidden shrink-0 items-center justify-end gap-2 @4xl/usage-header:flex">
        {/* Limits are always current, so they have no period. The period sits before the metric
            tabs so dropping it never moves them. */}
        {showingLimits ? null : (
          <ToggleGroup
            aria-label={gt("Usage period")}
            variant="segmented"
            value={[String(windowDays)]}
            onValueChange={(next) => {
              const value = next[0];
              if (value) selectWindow(Number(value));
            }}
          >
            {WINDOW_OPTIONS.map((option) => (
              <Toggle key={option.days} value={String(option.days)} title={shortcutTitle(option)}>
                {m(option.label)}
              </Toggle>
            ))}
          </ToggleGroup>
        )}
        <ToggleGroup
          aria-label={gt("Usage metric")}
          variant="segmented"
          value={[metric]}
          onValueChange={(next) => {
            const value = next[0];
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          {METRIC_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
              {m(option.label)}
            </Toggle>
          ))}
        </ToggleGroup>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt("Refresh limits") : gt("Refresh usage")}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
      <div className="ms-auto flex shrink-0 items-center justify-end gap-1 @4xl/usage-header:hidden">
        {showingLimits ? null : (
          <Select value={String(windowDays)} onValueChange={(value) => selectWindow(Number(value))}>
            <SelectTrigger
              aria-label={gt("Usage period")}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{windowOptionLabel && m(windowOptionLabel)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {WINDOW_OPTIONS.map((option) => (
                <SelectItem
                  key={option.days}
                  value={String(option.days)}
                  title={shortcutTitle(option)}
                >
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Select
          value={metric}
          onValueChange={(value) => {
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          <SelectTrigger
            aria-label={gt("Usage metric")}
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>{metricOptionLabel && m(metricOptionLabel)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {METRIC_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} title={shortcutTitle(option)}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt("Refresh limits") : gt("Refresh usage")}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
    </div>
  );

  return (
    <AppRouteModal label={gt("Usage")}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/usage-header flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          {topbarContent}
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {selectedEnvironments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? showingLimits
                    ? gt("Connect an environment to see limits.")
                    : gt("Connect an environment to see usage.")
                  : showingLimits
                    ? gt("Select an environment to see limits.")
                    : gt("Select an environment to see usage.")}
              </p>
            ) : showingLimits ? (
              <UsageLimitsSection
                selectedEnvironmentIds={selectedEnvironmentIds}
                hiddenProviders={hiddenProviders}
                now={limitsNow}
              />
            ) : shown === null ? (
              <UsageSkeleton />
            ) : !canReadDiagnostics ? (
              <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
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
  const [breakdown, setBreakdown] = useState<"model" | "time" | "calls">(() =>
    isCallLogsHashActive() ? "calls" : "model",
  );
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
    <div aria-busy={loadingPartial} className="flex flex-col gap-6">
      {sourceMessages.map((message) => (
        <p key={message} className="mb-4 text-sm text-muted-foreground">
          {message}
        </p>
      ))}

      {/* Unified dark/glass hero card: 4 KPI tabs in requested order + collapsible detail drawer + Heatmap/Trend switcher */}
      <section className="overflow-hidden rounded-2xl border border-border/75 bg-card/65 shadow-xs backdrop-blur-sm">
        {/* Top 4-column KPI header: 真实 token 消耗 | 缓存命中率 | 平均速度 | 总成本 */}
        <div className="relative border-b border-border/70">
          <div className="grid grid-cols-2 lg:grid-cols-4">
            {/* 1. True token usage */}
            <button
              type="button"
              onClick={() => onSelectMetric("tokens")}
              aria-pressed={metric === "tokens"}
              className="group relative flex min-w-0 flex-col gap-1.5 px-5 py-4 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/35 focus-visible:outline-none"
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
              className="group relative flex min-w-0 flex-col gap-1.5 border-l border-border/50 px-5 py-4 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/35 focus-visible:outline-none"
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
              className="group relative flex min-w-0 flex-col gap-1.5 border-t border-border/50 px-5 py-4 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/35 focus-visible:outline-none lg:border-t-0 lg:border-l"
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
              className="group relative flex min-w-0 cursor-pointer flex-col gap-1.5 border-t border-l border-border/50 px-5 py-4 text-left transition-colors hover:bg-muted/30 focus-visible:bg-muted/35 focus-visible:outline-none lg:border-t-0"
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
                  className="shrink-0 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-3xs font-medium text-foreground transition-colors hover:bg-muted"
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
            className="absolute bottom-0 left-1/2 z-10 flex size-6 -translate-x-1/2 translate-y-1/2 items-center justify-center rounded-full border border-border/80 bg-background text-muted-foreground shadow-xs transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
          <div className="flex flex-col gap-5 border-b border-border/70 bg-muted/15 px-5 py-5">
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
            <ToggleGroup
              aria-label={gt("Usage chart view")}
              variant="segmented"
              value={[chartView]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "heatmap" || value === "trend") onSelectChartView(value);
              }}
            >
              <Toggle value="heatmap">
                <Grid3x3Icon className="size-3.5" aria-hidden />
                <T>Heatmap</T>
              </Toggle>
              <Toggle value="trend">
                <ActivityIcon className="size-3.5" aria-hidden />
                <T>Trend</T>
              </Toggle>
            </ToggleGroup>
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

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Breakdown</T>
          </h2>
          <ToggleGroup
            aria-label={gt("Usage breakdown")}
            variant="segmented"
            value={[breakdown]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "model" || value === "time" || value === "calls") {
                setBreakdown(value);
              }
            }}
          >
            {(
              [
                { value: "model", label: gt("Model") },
                { value: "time", label: shownHourly ? gt("Hour") : gt("Day") },
                { value: "calls", label: m(USAGE_CALL_LOG_MESSAGES.tabCallLogs) },
              ] as const
            ).map((option) => (
              <Toggle key={option.value} value={option.value}>
                {option.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>

        {breakdown === "calls" ? (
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

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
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
  readonly showUsageStatus: boolean;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { getLabel: getConfiguredProviderLabel } = useConfiguredUsageProviders();
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? gt("All environments")
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : gt("{count, plural, one {{count} environments} other {{count} environments}}", {
          count: selectedEnvironments.length,
        });
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-environment min-w-0 max-w-full">
        <WorkspaceBreadcrumbText>{label}</WorkspaceBreadcrumbText>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {showUsageStatus && hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label={gt("Some environments could not report usage")}
            />
          ) : (
            <ChevronDownIcon
              className="size-3.5 opacity-60 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100"
              aria-hidden
            />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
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

function UsageProviderFilter({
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
  const label = allVisible
    ? gt("All providers")
    : visible.length === 0
      ? gt("No providers")
      : visible.length === 1
        ? getConfiguredProviderLabel(visible[0]!)
        : gt("{count, plural, one {{count} providers} other {{count} providers}}", {
            count: visible.length,
          });

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-provider min-w-0 max-w-full">
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={allVisible}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : [...availableProviders])}
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {availableProviders.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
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
      </MenuPopup>
    </Menu>
  );
}

const SKELETON_PROVIDER_SLOTS = ACTIVE_USAGE_PROVIDER_ORDER.slice(0, 4);

function UsageSkeleton() {
  const gt = useGT();
  return (
    <>
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-10 w-36" />
            <Skeleton className="h-4 w-32" />
          </div>
          {SKELETON_PROVIDER_SLOTS.map((provider) => (
            <div key={provider} className="flex flex-col gap-1">
              <div className="flex min-h-5 items-center justify-between gap-4">
                <span className="flex items-center gap-2">
                  <Skeleton shape="pill" className="size-2 shrink-0" />
                  <Skeleton shape="pill" className="size-4 shrink-0" />
                  <Skeleton className="h-3.5 w-20" />
                </span>
                <Skeleton className="h-3.5 w-14" />
              </div>
              <Skeleton className="h-4 w-36" />
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-3">
          <Skeleton className="h-5 w-24" />
          <div className="flex flex-col gap-1">
            <Skeleton className="ml-16 h-56" />
            <Skeleton className="ml-16 h-4" />
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <MetricSkeletons
          labels={[
            gt("Processed tokens"),
            gt("Cached input"),
            gt("Uncached input"),
            gt("Output", { $context: "output tokens" }),
            gt("Cache savings"),
          ]}
        />
      </section>

      <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-2" />
          <Skeleton className="h-4 w-72" />
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Breakdown</T>
          </h2>
          <Skeleton shape="card" className="h-7 w-28" />
        </div>
        <Skeleton className="h-44" />
      </section>
    </>
  );
}

function MetricSkeletons({ labels }: { readonly labels: readonly string[] }) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
      {labels.map((label) => (
        <div key={label} className="flex flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">{label}</span>
          <Skeleton className="h-6 w-16" />
        </div>
      ))}
    </div>
  );
}
