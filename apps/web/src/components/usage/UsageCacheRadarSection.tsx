import { ProviderDriverKind, type ScopedThreadRef } from "@prismux/core-contracts";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  formatTokens,
  formatUsageCurrency,
  type UsageCurrency,
} from "@prismux/core-shared/usageFormat";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ClockIcon,
  CrosshairIcon,
  ExternalLinkIcon,
  RadarIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useVisibleThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  formatContextBreakdownTokens,
  getSessionTelemetryDetail,
} from "../chat/sessionTelemetry.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  analyzeCacheAssassinEvents,
  CACHE_RADAR_TTL_OPTIONS,
  readStoredCacheRadarTtlMinutes,
  writeStoredCacheRadarTtlMinutes,
  type CacheAssassinCause,
  type CacheAssassinEvent,
  type CacheRadarTtlMinutes,
} from "./cacheAssassinRadar";
import { formatUsageModelDisplayName, type UsageCallLogRecord } from "./usageCallTelemetryStore";
import { resolveUsageProviderDisplay, useConfiguredUsageProviders } from "./usageProviders";

export const CACHE_RADAR_MESSAGES = {
  tabCacheRadar: msg("Cache Radar"),
  ttlThresholdLabel: msg("TTL window"),
  filterAllProviders: msg("All providers"),
  filterAllCauses: msg("All causes"),
  causePrefixDrift: msg("Prefix drift"),
  causeNativePrefix: msg("Tools / MCP prefix shift"),
  causeSystemPrefix: msg("System prompt shift"),
  causeCompaction: msg("Context compaction"),
  causeTtlExpired: msg("TTL expired"),
  causeModelSwitch: msg("Model switched"),
  kpiDropCount: msg("Cache drop events"),
  kpiActionableCount: msg("{count} preventable"),
  kpiEstimatedWaste: msg("Estimated extra spend"),
  kpiRewrittenTokens: msg("{tokens} tokens rewritten"),
  kpiTopSuspect: msg("Top suspect"),
  kpiNoSuspect: msg("Cache healthy"),
  emptyTitle: msg("No cache drop assassins caught in this window"),
  emptyDesc: msg(
    "Prompt cache hit rates stayed steady across recorded turns. Lower the TTL window or widen the time range if you want to inspect older sessions.",
  ),
  resetFilters: msg("Reset filters"),
  detailPrefixSegments: msg("Three-segment context snapshot"),
  detailSystemSegment: msg("System layer"),
  detailNativeSegment: msg("Native / Tools layer"),
  detailConversationSegment: msg("Conversation layer"),
  detailNoSegmentSnapshot: msg(
    "Live 3-segment context snapshot is only available for active threads in this session.",
  ),
  detailGap: msg("Turn gap"),
  detailRewritten: msg("Rewritten prefix"),
  detailCacheWrite: msg("Cache write"),
  detailAdviceHeading: msg("Recommended fix"),
  locateThread: msg("Open thread"),
  advicePrefixDrift: msg(
    "Avoid mutating dynamic timestamps, volatile memory headers, or earlier messages mid-session so the prompt prefix stays byte-identical.",
  ),
  adviceNativePrefix: msg(
    "Toggling MCP tools, skills, or workspace context mid-thread shifts the native prefix block. Keep tool schemas stable within a thread.",
  ),
  adviceSystemPrefix: msg(
    "Changes to system instructions, rules, or persona mid-thread invalidate the entire prompt cache prefix.",
  ),
  adviceCompaction: msg(
    "Context compaction rewrites conversation history and rebuilds cache from scratch; subsequent turns should warm back up.",
  ),
  adviceTtlExpired: msg(
    "Idle gap exceeded the upstream cache TTL window. This is a normal cache expiration rather than a broken prefix.",
  ),
  adviceModelSwitch: msg(
    "Switching provider or model mid-thread starts a cold cache on the target model. Stick to one model per long thread when possible.",
  ),
  inlineAlertPrefix: msg("Cache hit dropped"),
  inlineAlertAction: msg("Inspect Radar"),
} as const;

const CAUSE_ORDER: readonly CacheAssassinCause[] = [
  "prefix-drift",
  "native-prefix",
  "system-prefix",
  "compaction",
  "ttl-expired",
  "model-switch",
];

const timeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatRadarTimestamp(
  timestamp: number,
  locale: string,
  timeZone: string | undefined,
  hour12: boolean,
): string {
  const intlLocale = !locale || locale === "en" ? "en-US" : locale;
  const key = `${intlLocale}|${timeZone ?? ""}|${hour12 ? "12" : "24"}`;
  let formatter = timeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlLocale, {
      ...(timeZone ? { timeZone } : {}),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(hour12 ? { hour12: true } : { hourCycle: "h23" }),
    });
    if (timeFormatters.size >= 24) timeFormatters.clear();
    timeFormatters.set(key, formatter);
  }
  return formatter.format(new Date(timestamp));
}

export function resolveCacheCauseMessage(cause: CacheAssassinCause) {
  switch (cause) {
    case "prefix-drift":
      return CACHE_RADAR_MESSAGES.causePrefixDrift;
    case "native-prefix":
      return CACHE_RADAR_MESSAGES.causeNativePrefix;
    case "system-prefix":
      return CACHE_RADAR_MESSAGES.causeSystemPrefix;
    case "compaction":
      return CACHE_RADAR_MESSAGES.causeCompaction;
    case "ttl-expired":
      return CACHE_RADAR_MESSAGES.causeTtlExpired;
    case "model-switch":
      return CACHE_RADAR_MESSAGES.causeModelSwitch;
  }
}

function resolveCacheCauseAdvice(cause: CacheAssassinCause) {
  switch (cause) {
    case "prefix-drift":
      return CACHE_RADAR_MESSAGES.advicePrefixDrift;
    case "native-prefix":
      return CACHE_RADAR_MESSAGES.adviceNativePrefix;
    case "system-prefix":
      return CACHE_RADAR_MESSAGES.adviceSystemPrefix;
    case "compaction":
      return CACHE_RADAR_MESSAGES.adviceCompaction;
    case "ttl-expired":
      return CACHE_RADAR_MESSAGES.adviceTtlExpired;
    case "model-switch":
      return CACHE_RADAR_MESSAGES.adviceModelSwitch;
  }
}

function resolveCauseBadgeVariant(cause: CacheAssassinCause): "error" | "warning" | "outline" {
  if (cause === "prefix-drift" || cause === "system-prefix") return "error";
  if (cause === "native-prefix" || cause === "compaction") return "warning";
  return "outline";
}

function formatHitPct(rate: number): string {
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`;
}

function formatGapMinutes(gapMinutes: number | null, gt: ReturnType<typeof useGT>): string {
  if (gapMinutes === null || !Number.isFinite(gapMinutes)) return "--";
  if (gapMinutes < 1) {
    return gt("{seconds}s", { seconds: Math.max(1, Math.round(gapMinutes * 60)) });
  }
  if (gapMinutes < 60) {
    return gt("{minutes}m", { minutes: Math.round(gapMinutes) });
  }
  return gt("{hours}h", { hours: Number((gapMinutes / 60).toFixed(1)) });
}

export interface UsageCacheRadarSectionProps {
  readonly logs: readonly UsageCallLogRecord[];
  readonly currency: UsageCurrency;
  readonly timeZone?: string | undefined;
  readonly hour12: boolean;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly providerOrder?: ReadonlyArray<string> | null | undefined;
  readonly onTtlChange?: ((minutes: CacheRadarTtlMinutes) => void) | undefined;
}

export function UsageCacheRadarSection({
  logs,
  currency,
  timeZone,
  hour12,
  providerEntries: providerEntriesProp,
  providerOrder: providerOrderProp,
  onTtlChange,
}: UsageCacheRadarSectionProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const navigate = useNavigate();
  const configuredProviders = useConfiguredUsageProviders();
  const providerEntries = providerEntriesProp ?? configuredProviders.entries;
  const providerOrder = providerOrderProp ?? configuredProviders.providerOrder ?? [];
  const visibleThreads = useVisibleThreadShells();

  const [ttlMinutes, setTtlMinutes] = useState<CacheRadarTtlMinutes>(() =>
    readStoredCacheRadarTtlMinutes(),
  );
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [causeFilter, setCauseFilter] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const report = analyzeCacheAssassinEvents(logs, {
    ttlMinutes,
    getThreadBreakdown: (threadId) => getSessionTelemetryDetail(threadId)?.contextBreakdown ?? null,
  });

  const providerOptions = Array.from(new Set(report.events.map((event) => event.provider))).sort(
    (a, b) => {
      const idxA = providerOrder.indexOf(a);
      const idxB = providerOrder.indexOf(b);
      if (idxA >= 0 && idxB >= 0) return idxA - idxB;
      if (idxA >= 0) return -1;
      if (idxB >= 0) return 1;
      return a.localeCompare(b);
    },
  );

  const filteredEvents = report.events.filter((event) => {
    if (providerFilter !== "all" && event.provider !== providerFilter) return false;
    if (causeFilter !== "all" && event.cause !== causeFilter) return false;
    return true;
  });

  const hasActiveFilter = providerFilter !== "all" || causeFilter !== "all";
  const formatCurrency = (usd: number) => formatUsageCurrency(usd, currency, locale);

  const threadLookup = new Map<string, { readonly ref: ScopedThreadRef; readonly title: string }>();
  for (const shell of visibleThreads) {
    threadLookup.set(shell.id, {
      ref: scopeThreadRef(shell.environmentId, shell.id),
      title: shell.title,
    });
  }

  const handleSelectTtl = (minutes: CacheRadarTtlMinutes) => {
    setTtlMinutes(minutes);
    writeStoredCacheRadarTtlMinutes(minutes);
    onTtlChange?.(minutes);
  };

  const handleOpenThread = (event: CacheAssassinEvent) => {
    if (!event.threadId) return;
    const match = threadLookup.get(event.threadId);
    if (!match) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(match.ref),
    });
  };

  const selectedProviderDisplay =
    providerFilter !== "all" ? resolveUsageProviderDisplay(providerFilter, providerEntries) : null;

  return (
    <div id="cache-radar" data-testid="usage-cache-radar-section" className="flex flex-col gap-3.5">
      {/* KPI summary cards */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="flex flex-col justify-between gap-1 rounded-xl border border-border/70 bg-background/55 px-3.5 py-3 [[data-pmx-glass='1']_&]:bg-background/35">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{m(CACHE_RADAR_MESSAGES.kpiDropCount)}</span>
            <RadarIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
          </div>
          <div className="flex items-baseline gap-2 tabular-nums">
            <span className="text-xl font-semibold tracking-tight text-foreground">
              {report.totalDropCount}
            </span>
            {report.actionableDropCount > 0 ? (
              <Badge variant="error" size="sm">
                {gt("{count} preventable", { count: report.actionableDropCount })}
              </Badge>
            ) : null}
          </div>
        </div>

        <div className="flex flex-col justify-between gap-1 rounded-xl border border-border/70 bg-background/55 px-3.5 py-3 [[data-pmx-glass='1']_&]:bg-background/35">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{m(CACHE_RADAR_MESSAGES.kpiEstimatedWaste)}</span>
            <AlertTriangleIcon
              className={cn(
                "size-3.5 shrink-0",
                report.totalWastedUsd > 0 ? "text-destructive" : "text-muted-foreground",
              )}
              aria-hidden
            />
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 tabular-nums">
            <span className="text-xl font-semibold tracking-tight text-foreground">
              {formatCurrency(report.totalWastedUsd)}
            </span>
            <span className="text-2xs text-muted-foreground">
              {gt("{tokens} tokens rewritten", {
                tokens: formatTokens(report.totalRewrittenTokens),
              })}
            </span>
          </div>
        </div>

        <div className="flex flex-col justify-between gap-1 rounded-xl border border-border/70 bg-background/55 px-3.5 py-3 [[data-pmx-glass='1']_&]:bg-background/35">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{m(CACHE_RADAR_MESSAGES.kpiTopSuspect)}</span>
            <CrosshairIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </div>
          <div className="flex items-center gap-2">
            {report.topCause ? (
              <>
                <Badge variant={resolveCauseBadgeVariant(report.topCause)} size="sm">
                  {m(resolveCacheCauseMessage(report.topCause))}
                </Badge>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {report.byCauseCounts[report.topCause]} / {report.totalDropCount}
                </span>
              </>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                <ShieldCheckIcon className="size-4 text-primary" aria-hidden />
                {m(CACHE_RADAR_MESSAGES.kpiNoSuspect)}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Filter & TTL toolbar (strictly Prismux tri-mode Select + segmented pills) */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={providerFilter} onValueChange={(next) => setProviderFilter(next ?? "all")}>
            <SelectTrigger
              size="sm"
              aria-label={m(CACHE_RADAR_MESSAGES.filterAllProviders)}
              className="w-auto min-w-36"
            >
              <SelectValue>
                {selectedProviderDisplay ? (
                  <span className="inline-flex items-center gap-1.5">
                    <ProviderInstanceIcon
                      driverKind={
                        selectedProviderDisplay.driverKind ?? ProviderDriverKind.make("acpRegistry")
                      }
                      displayName={selectedProviderDisplay.label}
                      acpRegistryAgentId={selectedProviderDisplay.acpRegistryAgentId}
                      acpRegistryIconUrl={selectedProviderDisplay.acpRegistryIconUrl}
                      instanceId={selectedProviderDisplay.instanceId}
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate">{selectedProviderDisplay.label}</span>
                  </span>
                ) : (
                  m(CACHE_RADAR_MESSAGES.filterAllProviders)
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              <SelectItem value="all">{m(CACHE_RADAR_MESSAGES.filterAllProviders)}</SelectItem>
              {providerOptions.map((provider) => {
                const display = resolveUsageProviderDisplay(provider, providerEntries);
                return (
                  <SelectItem key={provider} value={provider}>
                    <span className="inline-flex items-center gap-2">
                      <ProviderInstanceIcon
                        driverKind={display.driverKind ?? ProviderDriverKind.make("acpRegistry")}
                        displayName={display.label}
                        acpRegistryAgentId={display.acpRegistryAgentId}
                        acpRegistryIconUrl={display.acpRegistryIconUrl}
                        instanceId={display.instanceId}
                        className="size-3.5 shrink-0"
                      />
                      <span>{display.label}</span>
                    </span>
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>

          <Select value={causeFilter} onValueChange={(next) => setCauseFilter(next ?? "all")}>
            <SelectTrigger
              size="sm"
              aria-label={m(CACHE_RADAR_MESSAGES.filterAllCauses)}
              className="w-auto min-w-38"
            >
              <SelectValue>
                {causeFilter === "all"
                  ? m(CACHE_RADAR_MESSAGES.filterAllCauses)
                  : m(resolveCacheCauseMessage(causeFilter as CacheAssassinCause))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              <SelectItem value="all">{m(CACHE_RADAR_MESSAGES.filterAllCauses)}</SelectItem>
              {CAUSE_ORDER.map((cause) => (
                <SelectItem key={cause} value={cause}>
                  <span className="inline-flex items-center justify-between gap-3">
                    <span>{m(resolveCacheCauseMessage(cause))}</span>
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {report.byCauseCounts[cause]}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          {hasActiveFilter ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setProviderFilter("all");
                setCauseFilter("all");
              }}
            >
              <RotateCcwIcon className="size-3" aria-hidden />
              {m(CACHE_RADAR_MESSAGES.resetFilters)}
            </Button>
          ) : null}
        </div>

        {/* Configurable TTL threshold (5m / 15m / 60m) */}
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground">
            <ClockIcon className="size-3.5 shrink-0" aria-hidden />
            {m(CACHE_RADAR_MESSAGES.ttlThresholdLabel)}
          </span>
          <div
            role="group"
            aria-label={m(CACHE_RADAR_MESSAGES.ttlThresholdLabel)}
            data-testid="cache-radar-ttl-selector"
            className="pmx-usage-control-pill inline-flex h-7 items-center gap-0.5 rounded-lg p-0.5"
          >
            {CACHE_RADAR_TTL_OPTIONS.map((option) => {
              const active = ttlMinutes === option;
              return (
                <button
                  key={option}
                  type="button"
                  data-ttl-option={option}
                  aria-pressed={active}
                  onClick={() => handleSelectTtl(option)}
                  className={cn(
                    "inline-flex h-full cursor-pointer items-center rounded-md px-2 text-2xs font-medium tabular-nums transition-colors",
                    active
                      ? "bg-foreground/[0.14] text-foreground shadow-2xs"
                      : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                  )}
                >
                  {option}m
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Events list or clean empty state */}
      {filteredEvents.length === 0 ? (
        <div
          data-testid="cache-radar-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/75 bg-background/40 px-6 py-10 text-center"
        >
          <ShieldCheckIcon className="size-7 text-primary/80" aria-hidden />
          <p className="text-sm font-medium text-foreground">
            {m(CACHE_RADAR_MESSAGES.emptyTitle)}
          </p>
          <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
            {m(CACHE_RADAR_MESSAGES.emptyDesc)}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filteredEvents.map((event) => {
            const expanded = expandedId === event.id;
            const providerDisplay = resolveUsageProviderDisplay(
              event.provider,
              providerEntries,
              event.providerInstanceId,
            );
            const displayModel = formatUsageModelDisplayName(
              event.model,
              providerEntries,
              event.provider,
            );
            const matchedThread = event.threadId ? threadLookup.get(event.threadId) : undefined;
            return (
              <article
                key={event.id}
                data-testid="cache-radar-event-row"
                data-cause={event.cause}
                className="overflow-hidden rounded-xl border border-border/70 bg-background/55 transition-colors hover:border-border [[data-pmx-glass='1']_&]:bg-background/35"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpandedId((prev) => (prev === event.id ? null : event.id))}
                  className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <ProviderInstanceIcon
                      driverKind={
                        providerDisplay.driverKind ?? ProviderDriverKind.make("acpRegistry")
                      }
                      displayName={providerDisplay.label}
                      acpRegistryAgentId={providerDisplay.acpRegistryAgentId}
                      acpRegistryIconUrl={providerDisplay.acpRegistryIconUrl}
                      instanceId={providerDisplay.instanceId}
                      className="size-4 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {displayModel}
                        </span>
                        <Badge variant={resolveCauseBadgeVariant(event.cause)} size="sm">
                          {m(resolveCacheCauseMessage(event.cause))}
                        </Badge>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground tabular-nums">
                        <span>
                          {formatRadarTimestamp(event.timestamp, locale, timeZone, hour12)}
                        </span>
                        <span aria-hidden>·</span>
                        <span>
                          {m(CACHE_RADAR_MESSAGES.detailGap)}:{" "}
                          {formatGapMinutes(event.gapMinutes, gt)}
                        </span>
                        {matchedThread ? (
                          <>
                            <span aria-hidden>·</span>
                            <span className="max-w-44 truncate">{matchedThread.title}</span>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-3 tabular-nums">
                    <div className="inline-flex items-center gap-1 rounded-md border border-destructive/25 bg-destructive/8 px-2 py-0.5 text-xs font-medium text-destructive">
                      <span>{formatHitPct(event.prevHitRate)}</span>
                      <ArrowRightIcon className="size-3 shrink-0" aria-hidden />
                      <span>{formatHitPct(event.currentHitRate)}</span>
                    </div>
                    <div className="min-w-16 text-right">
                      <div className="text-xs font-semibold text-foreground">
                        +{formatCurrency(event.estimatedWasteUsd)}
                      </div>
                      <div className="text-2xs text-muted-foreground">
                        {formatTokens(event.rewrittenTokens)} tok
                      </div>
                    </div>
                    <ChevronDownIcon
                      className={cn(
                        "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                        expanded && "rotate-180",
                      )}
                      aria-hidden
                    />
                  </div>
                </button>

                {expanded ? (
                  <div className="flex flex-col gap-3 border-t border-border/60 bg-muted/20 px-3.5 py-3 text-xs">
                    {/* 3-segment context attribution + rewrite metrics */}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      {event.segments ? (
                        <>
                          <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                            <div className="text-2xs text-muted-foreground">
                              {m(CACHE_RADAR_MESSAGES.detailSystemSegment)}
                            </div>
                            <div className="mt-0.5 font-semibold text-foreground tabular-nums">
                              {formatContextBreakdownTokens(event.segments.systemTokens)}
                            </div>
                          </div>
                          <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                            <div className="text-2xs text-muted-foreground">
                              {m(CACHE_RADAR_MESSAGES.detailNativeSegment)}
                            </div>
                            <div className="mt-0.5 font-semibold text-foreground tabular-nums">
                              {formatContextBreakdownTokens(event.segments.nativeTokens)}
                            </div>
                          </div>
                          <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                            <div className="text-2xs text-muted-foreground">
                              {m(CACHE_RADAR_MESSAGES.detailConversationSegment)}
                            </div>
                            <div className="mt-0.5 font-semibold text-foreground tabular-nums">
                              {formatContextBreakdownTokens(event.segments.conversationTokens)}
                            </div>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                            <div className="text-2xs text-muted-foreground">
                              {m(CACHE_RADAR_MESSAGES.detailRewritten)}
                            </div>
                            <div className="mt-0.5 font-semibold text-foreground tabular-nums">
                              {formatTokens(event.rewrittenTokens)}
                            </div>
                          </div>
                          <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                            <div className="text-2xs text-muted-foreground">
                              {m(CACHE_RADAR_MESSAGES.detailCacheWrite)}
                            </div>
                            <div className="mt-0.5 font-semibold text-foreground tabular-nums">
                              {formatTokens(event.cacheWriteTokens)}
                            </div>
                          </div>
                          <div className="rounded-lg border border-border/60 bg-background/60 px-2.5 py-2">
                            <div className="text-2xs text-muted-foreground">
                              {m(CACHE_RADAR_MESSAGES.detailGap)}
                            </div>
                            <div className="mt-0.5 font-semibold text-foreground tabular-nums">
                              {formatGapMinutes(event.gapMinutes, gt)}
                            </div>
                          </div>
                        </>
                      )}
                    </div>

                    {!event.segments ? (
                      <p className="text-2xs text-muted-foreground">
                        {m(CACHE_RADAR_MESSAGES.detailNoSegmentSnapshot)}
                      </p>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-2xs font-semibold text-foreground">
                          {m(CACHE_RADAR_MESSAGES.detailAdviceHeading)}
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {m(resolveCacheCauseAdvice(event.cause))}
                        </p>
                      </div>
                      {matchedThread ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => handleOpenThread(event)}
                          className="shrink-0"
                        >
                          <ExternalLinkIcon className="size-3" aria-hidden />
                          {m(CACHE_RADAR_MESSAGES.locateThread)}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
