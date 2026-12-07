import { type ProviderInstanceId } from "@prismux/core-contracts";
import { formatTokens } from "@prismux/core-shared/usageFormat";
import { msg, useLocale, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "lucide-react";
import { Fragment, useState } from "react";

import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  clampTtftToDuration,
  formatCacheHitRate,
  formatDurationMs,
  formatTps,
  formatTtft,
  formatUsageModelDisplayName,
  type UsageCallLogRecord,
  type UsageCallStatus,
} from "./usageCallTelemetryStore";
import { resolveUsageProviderDisplay, useConfiguredUsageProviders } from "./usageProviders";

// oxlint-disable-next-line prismux/no-em-dash-copy -- tabular empty-cell placeholder for missing call log values
const EMPTY_CELL_DASH = "—";

export const CALL_LOGS_PAGE_SIZE = 50;

export type CallLogsSortField = "timestamp" | "ttftMs" | "tps" | "cacheHitRate";
export type CallLogsSortDirection = "asc" | "desc";

export const USAGE_CALL_LOG_MESSAGES = {
  avgTtft: msg("Avg TTFT"),
  avgSpeed: msg("Avg speed"),
  cacheHitRate: msg("Cache hit rate"),
  tabCallLogs: msg("Call Logs"),
  filterAllProviders: msg("All providers"),
  filterAllModels: msg("All models"),
  sortBy: msg("Sort by"),
  sortTime: msg("Time"),
  sortTtft: msg("TTFT"),
  sortTps: msg("Speed (TPS)"),
  sortCacheHit: msg("Cache hit"),
  sortDescending: msg("Descending"),
  sortAscending: msg("Ascending"),
  colTime: msg("Time"),
  colModelProvider: msg("Model / Provider"),
  colTtft: msg("TTFT"),
  colTps: msg("Speed"),
  colTokens: msg("Input / Cache R / Cache W / Output"),
  colCacheHit: msg("Cache hit"),
  colDurationStatus: msg("Duration / Status"),
  statusCompleted: msg("Completed"),
  statusStreaming: msg("Streaming"),
  statusInterrupted: msg("Interrupted"),
  statusError: msg("Error"),
  sourceLive: msg("Live capture"),
  sourceBackend: msg("Local transcript"),
  acpAgent: msg("ACP Agent"),
  detailModel: msg("Model"),
  detailCallId: msg("Call ID"),
  detailSource: msg("Source"),
  detailThreadId: msg("Thread ID"),
  detailInputTokens: msg("Uncached input"),
  detailCacheReadTokens: msg("Cache read"),
  detailCacheWriteTokens: msg("Cache write"),
  detailOutputTokens: msg("Output tokens"),
  detailTotalTokens: msg("Total tokens"),
  detailContextPercent: msg("Context usage"),
  emptyCallLogs: msg(
    "No model call logs in this window yet. Real TTFT, speed (TPS), and cache hit rate will be recorded locally during chat turns.",
  ),
  resetFilters: msg("Reset filters"),
  previousPage: msg("Previous page"),
  nextPage: msg("Next page"),
} as const;

export interface FilterAndSortCallLogsOptions {
  readonly provider?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly sortField: CallLogsSortField;
  readonly sortDirection: CallLogsSortDirection;
}

/** Pure filter + sort helper for Usage Call Logs (null metrics always sort to the bottom). */
export function filterAndSortCallLogs(
  logs: readonly UsageCallLogRecord[],
  options: FilterAndSortCallLogsOptions,
): readonly UsageCallLogRecord[] {
  const providerFilter = options.provider && options.provider !== "all" ? options.provider : null;
  const modelFilter = options.model && options.model !== "all" ? options.model : null;

  const filtered = logs.filter((log) => {
    if (providerFilter && log.provider !== providerFilter) return false;
    if (modelFilter) {
      const displayModel = formatUsageModelDisplayName(
        log.model,
        options.providerEntries,
        log.provider,
      );
      if (log.model !== modelFilter && displayModel !== modelFilter) return false;
    }
    return true;
  });

  const dir = options.sortDirection === "asc" ? 1 : -1;

  return filtered.toSorted((left, right) => {
    if (options.sortField === "timestamp") {
      return (left.timestamp - right.timestamp) * dir;
    }
    const leftVal =
      options.sortField === "ttftMs"
        ? clampTtftToDuration(left.ttftMs, left.durationMs)
        : left[options.sortField];
    const rightVal =
      options.sortField === "ttftMs"
        ? clampTtftToDuration(right.ttftMs, right.durationMs)
        : right[options.sortField];
    if (leftVal === null && rightVal === null) {
      return right.timestamp - left.timestamp;
    }
    if (leftVal === null) return 1;
    if (rightVal === null) return -1;
    if (leftVal === rightVal) {
      return right.timestamp - left.timestamp;
    }
    return (leftVal - rightVal) * dir;
  });
}

const callTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getCallTimeFormatter(
  locale: string,
  timeZone: string | undefined,
  hour12: boolean,
): Intl.DateTimeFormat {
  const intlLocale = !locale || locale === "en" ? "en-US" : locale;
  const key = `${intlLocale}|${timeZone ?? ""}|${hour12 ? "12" : "24"}`;
  let formatter = callTimeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(intlLocale, {
      ...(timeZone ? { timeZone } : {}),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      ...(hour12 ? { hour12: true } : { hourCycle: "h23" }),
    });
    if (callTimeFormatters.size >= 24) callTimeFormatters.clear();
    callTimeFormatters.set(key, formatter);
  }
  return formatter;
}

/**
 * Format an individual model call timestamp with real month/day and exact `HH:mm:ss` time
 * (never truncating to `:00` hourly buckets).
 */
export function formatCallTimestamp(
  timestamp: number,
  timeZone: string,
  hour12: boolean,
  locale: string,
): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return EMPTY_CELL_DASH;
  try {
    return getCallTimeFormatter(locale, timeZone || undefined, hour12).format(date);
  } catch {
    try {
      return getCallTimeFormatter(locale, undefined, hour12).format(date);
    } catch {
      return date.toLocaleString(locale);
    }
  }
}

export interface UsageCallLogsSectionProps {
  readonly logs: readonly UsageCallLogRecord[];
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly providerOrder?: ReadonlyArray<ProviderInstanceId> | null | undefined;
}

export function UsageCallLogsSection({
  logs,
  timeZone,
  hour12,
  providerEntries,
  providerOrder,
}: UsageCallLogsSectionProps) {
  const m = useMessages();
  const locale = useLocale();
  const { entries: configuredEntries, orderProviders } = useConfiguredUsageProviders({
    providerEntries,
    providerOrder,
  });
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [modelFilter, setModelFilter] = useState<string>("all");
  const [sortField, setSortField] = useState<CallLogsSortField>("timestamp");
  const [sortDirection, setSortDirection] = useState<CallLogsSortDirection>("desc");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [page, setPage] = useState<number>(1);

  const availableProviders = (() => {
    const set = new Set<string>();
    for (const log of logs) set.add(log.provider);
    return orderProviders(Array.from(set).toSorted());
  })();

  const availableModels = (() => {
    const set = new Set<string>();
    for (const log of logs) {
      if (providerFilter !== "all" && log.provider !== providerFilter) continue;
      const displayModel = formatUsageModelDisplayName(log.model, configuredEntries, log.provider);
      if (displayModel) set.add(displayModel);
    }
    return Array.from(set).toSorted();
  })();

  const visibleLogs = filterAndSortCallLogs(logs, {
    provider: providerFilter,
    model: modelFilter,
    providerEntries: configuredEntries,
    sortField,
    sortDirection,
  });
  const totalPages = Math.max(1, Math.ceil(visibleLogs.length / CALL_LOGS_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageStartIndex = (currentPage - 1) * CALL_LOGS_PAGE_SIZE;
  const pagedLogs = visibleLogs.slice(pageStartIndex, pageStartIndex + CALL_LOGS_PAGE_SIZE);
  const fallbackAcpLabel = m(USAGE_CALL_LOG_MESSAGES.acpAgent);

  const hasActiveFilter = providerFilter !== "all" || modelFilter !== "all";

  const statusLabel = (status: UsageCallStatus): string => {
    switch (status) {
      case "streaming":
        return m(USAGE_CALL_LOG_MESSAGES.statusStreaming);
      case "interrupted":
        return m(USAGE_CALL_LOG_MESSAGES.statusInterrupted);
      case "error":
        return m(USAGE_CALL_LOG_MESSAGES.statusError);
      default:
        return m(USAGE_CALL_LOG_MESSAGES.statusCompleted);
    }
  };

  const statusBadgeClass = (status: UsageCallStatus): string => {
    switch (status) {
      case "error":
        return "bg-destructive/15 text-destructive border-destructive/30";
      case "interrupted":
        return "bg-warning/15 text-warning-foreground border-warning/30";
      case "streaming":
        return "bg-primary/15 text-primary border-primary/30";
      default:
        return "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border-emerald-500/25";
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid="usage-call-logs-section">
      {/* Filter & Sort toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={providerFilter}
            onValueChange={(next) => {
              if (typeof next !== "string") return;
              setProviderFilter(next);
              setModelFilter("all");
              setPage(1);
            }}
          >
            <SelectTrigger
              size="compact"
              aria-label={m(USAGE_CALL_LOG_MESSAGES.filterAllProviders)}
              className="w-auto min-w-28 max-w-48"
            >
              <SelectValue>
                {providerFilter === "all"
                  ? m(USAGE_CALL_LOG_MESSAGES.filterAllProviders)
                  : resolveUsageProviderDisplay(providerFilter, configuredEntries, fallbackAcpLabel)
                      .label}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value="all">{m(USAGE_CALL_LOG_MESSAGES.filterAllProviders)}</SelectItem>
              {availableProviders.map((provider) => (
                <SelectItem key={provider} value={provider}>
                  {resolveUsageProviderDisplay(provider, configuredEntries, fallbackAcpLabel).label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select
            value={modelFilter}
            onValueChange={(next) => {
              if (typeof next !== "string") return;
              setModelFilter(next);
              setPage(1);
            }}
          >
            <SelectTrigger
              size="compact"
              aria-label={m(USAGE_CALL_LOG_MESSAGES.filterAllModels)}
              className="w-auto min-w-32 max-w-60"
            >
              <SelectValue>
                {modelFilter === "all" ? m(USAGE_CALL_LOG_MESSAGES.filterAllModels) : modelFilter}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value="all">{m(USAGE_CALL_LOG_MESSAGES.filterAllModels)}</SelectItem>
              {availableModels.map((model) => (
                <SelectItem key={model} value={model}>
                  {model}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          {hasActiveFilter ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setProviderFilter("all");
                setModelFilter("all");
                setPage(1);
              }}
            >
              {m(USAGE_CALL_LOG_MESSAGES.resetFilters)}
            </Button>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{m(USAGE_CALL_LOG_MESSAGES.sortBy)}:</span>
          <Select
            value={sortField}
            onValueChange={(next) => {
              if (typeof next !== "string") return;
              setSortField(next as CallLogsSortField);
            }}
          >
            <SelectTrigger
              size="compact"
              aria-label={m(USAGE_CALL_LOG_MESSAGES.sortBy)}
              className="w-auto min-w-24"
            >
              <SelectValue>
                {sortField === "timestamp"
                  ? m(USAGE_CALL_LOG_MESSAGES.sortTime)
                  : sortField === "ttftMs"
                    ? m(USAGE_CALL_LOG_MESSAGES.sortTtft)
                    : sortField === "tps"
                      ? m(USAGE_CALL_LOG_MESSAGES.sortTps)
                      : m(USAGE_CALL_LOG_MESSAGES.sortCacheHit)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="timestamp">{m(USAGE_CALL_LOG_MESSAGES.sortTime)}</SelectItem>
              <SelectItem value="ttftMs">{m(USAGE_CALL_LOG_MESSAGES.sortTtft)}</SelectItem>
              <SelectItem value="tps">{m(USAGE_CALL_LOG_MESSAGES.sortTps)}</SelectItem>
              <SelectItem value="cacheHitRate">
                {m(USAGE_CALL_LOG_MESSAGES.sortCacheHit)}
              </SelectItem>
            </SelectPopup>
          </Select>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label={
              sortDirection === "desc"
                ? m(USAGE_CALL_LOG_MESSAGES.sortDescending)
                : m(USAGE_CALL_LOG_MESSAGES.sortAscending)
            }
            onClick={() => setSortDirection((prev) => (prev === "desc" ? "asc" : "desc"))}
          >
            {sortDirection === "desc" ? (
              <ArrowDownIcon className="size-3.5" aria-hidden />
            ) : (
              <ArrowUpIcon className="size-3.5" aria-hidden />
            )}
          </Button>
        </div>
      </div>

      {/* Responsive Call Logs table */}
      <div
        className="overflow-x-auto rounded-lg border border-border/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        role="region"
        aria-label={m(USAGE_CALL_LOG_MESSAGES.tabCallLogs)}
        tabIndex={0}
      >
        <table className="w-full text-xs whitespace-nowrap">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-right text-muted-foreground">
              <th className="py-2 pr-2 pl-2.5 text-left font-medium">
                {m(USAGE_CALL_LOG_MESSAGES.colTime)}
              </th>
              <th className="py-2 px-3 text-left font-medium">
                {m(USAGE_CALL_LOG_MESSAGES.colModelProvider)}
              </th>
              <th className="py-2 px-3 font-medium">{m(USAGE_CALL_LOG_MESSAGES.colTtft)}</th>
              <th className="py-2 px-3 font-medium">{m(USAGE_CALL_LOG_MESSAGES.colTps)}</th>
              <th className="hidden py-2 px-3 font-medium md:table-cell">
                {m(USAGE_CALL_LOG_MESSAGES.colTokens)}
              </th>
              <th className="py-2 px-3 font-medium">{m(USAGE_CALL_LOG_MESSAGES.colCacheHit)}</th>
              <th className="py-2 pr-3 pl-3 font-medium">
                {m(USAGE_CALL_LOG_MESSAGES.colDurationStatus)}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50 tabular-nums">
            {visibleLogs.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-4 py-8 text-center whitespace-normal text-muted-foreground"
                >
                  {m(USAGE_CALL_LOG_MESSAGES.emptyCallLogs)}
                </td>
              </tr>
            ) : (
              pagedLogs.map((log) => {
                const isExpanded = expandedId === log.id;
                const providerInfo = resolveUsageProviderDisplay(
                  log.providerInstanceId ?? log.provider,
                  configuredEntries,
                  fallbackAcpLabel,
                );
                const displayModel = formatUsageModelDisplayName(
                  log.model,
                  configuredEntries,
                  log.provider,
                );
                const clampedTtftMs = clampTtftToDuration(log.ttftMs, log.durationMs);
                return (
                  <Fragment key={log.id}>
                    <tr
                      className={cn(
                        "cursor-pointer text-right transition-colors hover:bg-muted/40",
                        isExpanded && "bg-muted/35",
                      )}
                      onClick={() => setExpandedId(isExpanded ? null : log.id)}
                    >
                      <td className="py-2 pr-2 pl-2.5 text-left text-muted-foreground">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={(event) => {
                            event.stopPropagation();
                            setExpandedId(isExpanded ? null : log.id);
                          }}
                          className="inline-flex items-center gap-1.5 text-left text-muted-foreground outline-none focus-visible:underline"
                        >
                          {isExpanded ? (
                            <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
                          ) : (
                            <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden />
                          )}
                          <span>
                            {formatCallTimestamp(log.timestamp, timeZone, hour12, locale)}
                          </span>
                        </button>
                      </td>
                      <td className="py-2 px-3 text-left">
                        <div className="flex items-center gap-2">
                          {providerInfo.driverKind ? (
                            <ProviderInstanceIcon
                              driverKind={providerInfo.driverKind}
                              acpRegistryAgentId={providerInfo.acpRegistryAgentId}
                              acpRegistryIconUrl={providerInfo.acpRegistryIconUrl}
                              instanceId={providerInfo.instanceId}
                              displayName={providerInfo.label}
                              iconClassName="size-3.5 shrink-0"
                            />
                          ) : null}
                          <span className="max-w-44 truncate font-medium text-foreground">
                            {displayModel}
                          </span>
                          <span className="text-2xs text-muted-foreground">
                            {providerInfo.label}
                          </span>
                        </div>
                      </td>
                      <td className="py-2 px-3 text-foreground">{formatTtft(clampedTtftMs)}</td>
                      <td className="py-2 px-3 text-foreground">{formatTps(log.tps)}</td>
                      <td className="hidden py-2 px-3 text-muted-foreground md:table-cell">
                        <span>{formatTokens(log.inputTokens)}</span>
                        <span className="mx-1 opacity-45">/</span>
                        <span className="text-foreground">
                          {formatTokens(log.cachedInputTokens)}
                        </span>
                        <span className="mx-1 opacity-45">/</span>
                        <span>{formatTokens(log.cacheCreationTokens)}</span>
                        <span className="mx-1 opacity-45">/</span>
                        <span className="text-foreground">{formatTokens(log.outputTokens)}</span>
                      </td>
                      <td className="py-2 px-3 text-foreground">
                        {formatCacheHitRate(log.cacheHitRate)}
                      </td>
                      <td className="py-2 pr-3 pl-3">
                        <div className="inline-flex items-center justify-end gap-2">
                          <span className="text-muted-foreground">
                            {formatDurationMs(log.durationMs)}
                          </span>
                          <span
                            className={cn(
                              "inline-flex items-center rounded-full border px-1.5 py-0.5 text-3xs font-medium leading-none",
                              statusBadgeClass(log.status),
                            )}
                          >
                            {statusLabel(log.status)}
                          </span>
                        </div>
                      </td>
                    </tr>

                    {isExpanded ? (
                      <tr className="bg-muted/20 text-left">
                        <td colSpan={7} className="px-4 py-3 whitespace-normal">
                          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-2xs sm:grid-cols-4">
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailModel)}
                              </dt>
                              <dd className="truncate font-medium text-foreground">
                                {displayModel}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailCallId)}
                              </dt>
                              <dd className="truncate font-mono text-foreground">{log.id}</dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailSource)}
                              </dt>
                              <dd className="text-foreground">
                                {log.source === "live"
                                  ? m(USAGE_CALL_LOG_MESSAGES.sourceLive)
                                  : m(USAGE_CALL_LOG_MESSAGES.sourceBackend)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailThreadId)}
                              </dt>
                              <dd className="truncate font-mono text-foreground">
                                {log.threadId ?? EMPTY_CELL_DASH}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailContextPercent)}
                              </dt>
                              <dd className="text-foreground">
                                {typeof log.contextPercent === "number"
                                  ? `${log.contextPercent.toFixed(1)}%`
                                  : EMPTY_CELL_DASH}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailInputTokens)}
                              </dt>
                              <dd className="text-foreground">
                                {log.inputTokens.toLocaleString(locale)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailCacheReadTokens)}
                              </dt>
                              <dd className="text-foreground">
                                {log.cachedInputTokens.toLocaleString(locale)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailCacheWriteTokens)}
                              </dt>
                              <dd className="text-foreground">
                                {log.cacheCreationTokens.toLocaleString(locale)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">
                                {m(USAGE_CALL_LOG_MESSAGES.detailOutputTokens)} /{" "}
                                {m(USAGE_CALL_LOG_MESSAGES.detailTotalTokens)}
                              </dt>
                              <dd className="text-foreground">
                                {log.outputTokens.toLocaleString(locale)} /{" "}
                                {log.totalTokens.toLocaleString(locale)}
                              </dd>
                            </div>
                          </dl>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 ? (
        <div
          data-testid="usage-call-logs-pagination"
          className="flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums"
        >
          <span>
            {pageStartIndex + 1}–{Math.min(pageStartIndex + pagedLogs.length, visibleLogs.length)} /{" "}
            {visibleLogs.length}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={currentPage <= 1}
              aria-label={m(USAGE_CALL_LOG_MESSAGES.previousPage)}
              onClick={() => setPage((prev) => Math.max(1, prev - 1))}
            >
              <ChevronLeftIcon className="size-3.5" aria-hidden />
            </Button>
            <span className="min-w-12 text-center font-mono text-foreground">
              {currentPage} / {totalPages}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              disabled={currentPage >= totalPages}
              aria-label={m(USAGE_CALL_LOG_MESSAGES.nextPage)}
              onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
            >
              <ChevronRightIcon className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
