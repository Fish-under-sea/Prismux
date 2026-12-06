import type { ProviderInstanceId, UsageProviderKind } from "@prismux/core-contracts";
import {
  formatCount,
  formatDayShort,
  formatTokens,
  formatUsageCurrency,
  type UsageCurrency,
} from "@prismux/core-shared/usageFormat";
import type { DailyTotals, ProviderTotals } from "@prismux/core-shared/usageMerge";
import { T, useGT, useLocale } from "gt-react";
import { XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type { UsageChartMetric } from "./UsageProviderChart";
import {
  PROVIDER_PRESENTATION,
  resolveUsageProviderDisplay,
  useConfiguredUsageProviders,
} from "./usageProviders";

export const HEATMAP_LEVEL_STYLES = [
  {
    backgroundColor: "color-mix(in srgb, var(--foreground) 8%, var(--card))",
    borderColor: "transparent",
  },
  {
    backgroundColor:
      "color-mix(in srgb, var(--pmx-accent, var(--primary)) 26%, color-mix(in srgb, var(--foreground) 8%, var(--card)))",
    borderColor: "transparent",
  },
  {
    backgroundColor:
      "color-mix(in srgb, var(--pmx-accent, var(--primary)) 50%, color-mix(in srgb, var(--foreground) 8%, var(--card)))",
    borderColor: "transparent",
  },
  {
    backgroundColor:
      "color-mix(in srgb, var(--pmx-accent, var(--primary)) 75%, color-mix(in srgb, var(--foreground) 8%, var(--card)))",
    borderColor: "transparent",
  },
  {
    backgroundColor: "var(--pmx-accent, var(--primary))",
    borderColor: "transparent",
  },
] as const;

export interface HeatmapCellData {
  readonly day: string;
  readonly inRange: boolean;
  readonly value: number;
  readonly tokens: number;
  readonly costUsd: number;
  readonly level: 0 | 1 | 2 | 3 | 4;
  readonly entry: DailyTotals | undefined;
}

export interface HeatmapWeekColumn {
  readonly weekIndex: number;
  readonly cells: readonly HeatmapCellData[];
}

export interface HeatmapMonthLabel {
  readonly weekIndex: number;
  readonly label: string;
}

function parseUtcDay(day: string): Date {
  const [year = 1970, month = 1, date = 1] = day.split("-").map((part) => Number(part));
  return new Date(Date.UTC(year, month - 1, date));
}

function formatIsoUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** 0 = Monday .. 6 = Sunday */
function mondayBasedWeekday(date: Date): number {
  return (date.getUTCDay() + 6) % 7;
}

function formatMonthLabel(date: Date, locale: string): string {
  const intlLocale = locale === "en" ? "en-US" : locale;
  return new Intl.DateTimeFormat(intlLocale, {
    month: "short",
    timeZone: "UTC",
  }).format(date);
}

function formatDayWithYear(day: string, locale: string): string {
  const date = parseUtcDay(day);
  if (Number.isNaN(date.getTime())) return day;
  const intlLocale = locale === "en" ? "en-US" : locale;
  return new Intl.DateTimeFormat(intlLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function resolveHeatmapLevel(
  value: number,
  thresholds: readonly [number, number, number],
): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

export function buildHeatmapGrid(
  days: readonly string[],
  daily: readonly DailyTotals[],
  metric: UsageChartMetric,
  locale: string,
): {
  readonly weeks: readonly HeatmapWeekColumn[];
  readonly monthLabels: readonly HeatmapMonthLabel[];
} {
  if (days.length === 0) return { weeks: [], monthLabels: [] };

  const byDay = new Map<string, DailyTotals>(daily.map((entry) => [entry.day, entry]));
  const inRangeSet = new Set(days);
  const firstDate = parseUtcDay(days[0]!);
  const lastDate = parseUtcDay(days[days.length - 1]!);

  // Align start back to Monday and end forward to Sunday so every column is a clean Mon–Sun week.
  const alignedStart = new Date(firstDate.getTime());
  alignedStart.setUTCDate(alignedStart.getUTCDate() - mondayBasedWeekday(firstDate));
  const alignedEnd = new Date(lastDate.getTime());
  alignedEnd.setUTCDate(alignedEnd.getUTCDate() + (6 - mondayBasedWeekday(lastDate)));

  const nonZeroValues = days
    .map((day) => {
      const entry = byDay.get(day);
      if (entry === undefined) return 0;
      return metric === "cost" ? entry.costUsd : entry.totalTokens;
    })
    .filter((value) => value > 0)
    .toSorted((a, b) => a - b);

  const percentile = (ratio: number): number => {
    if (nonZeroValues.length === 0) return 0;
    const index = Math.min(
      nonZeroValues.length - 1,
      Math.max(0, Math.floor((nonZeroValues.length - 1) * ratio)),
    );
    return nonZeroValues[index] ?? 0;
  };
  const thresholds: readonly [number, number, number] = [
    percentile(0.25),
    percentile(0.55),
    percentile(0.82),
  ];

  const totalWeeks = Math.max(
    1,
    Math.ceil((alignedEnd.getTime() - alignedStart.getTime() + 86_400_000) / (7 * 86_400_000)),
  );
  const weeks: HeatmapWeekColumn[] = [];
  const monthLabels: HeatmapMonthLabel[] = [];
  let lastMonthKey = "";
  let lastLabelWeek = -4;

  const cursor = new Date(alignedStart.getTime());
  let weekIndex = 0;
  while (cursor.getTime() <= alignedEnd.getTime()) {
    const cells: HeatmapCellData[] = [];
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const iso = formatIsoUtcDay(cursor);
      const inRange = inRangeSet.has(iso);
      const entry = inRange ? byDay.get(iso) : undefined;
      const tokens = entry?.totalTokens ?? 0;
      const costUsd = entry?.costUsd ?? 0;
      const value = metric === "cost" ? costUsd : tokens;
      cells.push({
        day: iso,
        inRange,
        value,
        tokens,
        costUsd,
        level: inRange ? resolveHeatmapLevel(value, thresholds) : 0,
        entry,
      });

      const monthKey = `${cursor.getUTCFullYear()}-${cursor.getUTCMonth()}`;
      if (inRange && monthKey !== lastMonthKey) {
        // Avoid overlapping adjacent month labels and prevent right-edge clipping on the last column.
        if (weekIndex - lastLabelWeek >= 3 && totalWeeks - 1 - weekIndex >= 2) {
          monthLabels.push({
            weekIndex,
            label: formatMonthLabel(cursor, locale),
          });
          lastLabelWeek = weekIndex;
        }
        lastMonthKey = monthKey;
      }

      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    weeks.push({ weekIndex, cells });
    weekIndex += 1;
  }

  return { weeks, monthLabels };
}

export function UsageProviderLegend({
  providers,
  providerTotals,
  metric,
  currency,
  loadingProviders,
  providerEntries,
  providerOrder,
  onToggleProvider,
  hiddenProviders,
}: {
  readonly providers: readonly UsageProviderKind[];
  readonly providerTotals: readonly ProviderTotals[];
  readonly metric: UsageChartMetric;
  readonly currency: UsageCurrency;
  readonly loadingProviders?: ReadonlySet<UsageProviderKind> | undefined;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly providerOrder?: ReadonlyArray<ProviderInstanceId> | null | undefined;
  readonly onToggleProvider?: ((provider: UsageProviderKind) => void) | undefined;
  readonly hiddenProviders?: ReadonlySet<UsageProviderKind> | undefined;
}) {
  const locale = useLocale();
  const { getLabel, orderProviders } = useConfiguredUsageProviders({
    providerEntries,
    providerOrder,
  });
  const ordered = orderProviders(providers);
  const byProvider = new Map(providerTotals.map((entry) => [entry.provider, entry]));

  if (ordered.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
      {ordered.map((provider) => {
        const totals = byProvider.get(provider);
        const presentation = PROVIDER_PRESENTATION[provider];
        const resolved = resolveUsageProviderDisplay(provider, providerEntries);
        const label = getLabel(provider);
        const isLoading = loadingProviders?.has(provider) ?? false;
        const isHidden = hiddenProviders?.has(provider) ?? false;
        const formattedValue =
          metric === "cost"
            ? formatUsageCurrency(totals?.costUsd ?? 0, currency, locale)
            : formatTokens(totals?.totalTokens ?? 0);

        const content = (
          <>
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: presentation.color }}
            />
            <ProviderInstanceIcon
              driverKind={resolved.driverKind ?? presentation.driverKind}
              acpRegistryAgentId={resolved.acpRegistryAgentId ?? presentation.acpRegistryAgentId}
              acpRegistryIconUrl={resolved.acpRegistryIconUrl}
              instanceId={resolved.instanceId}
              displayName={label}
              iconClassName="size-3.5 shrink-0"
            />
            <span className="font-medium text-foreground">{label}</span>
            <span className={cn("text-muted-foreground tabular-nums", isLoading && "opacity-40")}>
              {formattedValue}
            </span>
          </>
        );

        if (onToggleProvider) {
          return (
            <button
              key={provider}
              type="button"
              onClick={() => onToggleProvider(provider)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 transition-opacity hover:bg-muted/60",
                isHidden && "opacity-40 line-through",
              )}
            >
              {content}
            </button>
          );
        }

        return (
          <span key={provider} className="inline-flex items-center gap-1.5">
            {content}
          </span>
        );
      })}
    </div>
  );
}

export interface UsageHeatmapProps {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly metric: UsageChartMetric;
  readonly currency: UsageCurrency;
  readonly providers: readonly UsageProviderKind[];
  readonly providerTotals: readonly ProviderTotals[];
  readonly loadingProviders?: ReadonlySet<UsageProviderKind> | undefined;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly totalSessions: number;
  readonly selectedDay?: string | null | undefined;
  readonly onSelectDay?: ((day: string | null) => void) | undefined;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly providerOrder?: ReadonlyArray<ProviderInstanceId> | null | undefined;
  readonly loading?: boolean | undefined;
}

export function UsageHeatmap({
  days,
  daily,
  metric,
  currency,
  providers,
  providerTotals,
  loadingProviders,
  totalTokens,
  totalCostUsd,
  totalSessions,
  selectedDay = null,
  onSelectDay,
  providerEntries,
  providerOrder,
  loading = false,
}: UsageHeatmapProps) {
  const gt = useGT();
  const locale = useLocale();
  const { getLabel, orderProviders } = useConfiguredUsageProviders({
    providerEntries,
    providerOrder,
  });
  const orderedProviders = orderProviders(providers);
  const { weeks, monthLabels } = buildHeatmapGrid(days, daily, metric, locale);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState<{
    readonly cell: HeatmapCellData;
    readonly left: number;
    readonly top: number;
  } | null>(null);

  const firstDay = days[0];
  const lastDay = days[days.length - 1];
  const dateRangeLabel =
    firstDay !== undefined && lastDay !== undefined
      ? gt("{start} – {end}", {
          start: formatDayWithYear(firstDay, locale),
          end: formatDayWithYear(lastDay, locale),
        })
      : "";

  const weekdayRows = [
    { id: "mon", label: gt("Mon") },
    { id: "tue", label: "" },
    { id: "wed", label: gt("Wed") },
    { id: "thu", label: "" },
    { id: "fri", label: gt("Fri") },
    { id: "sat", label: "" },
    { id: "sun", label: gt("Sun") },
  ] as const;

  const handleCellEnter = (event: React.MouseEvent<HTMLButtonElement>, cell: HeatmapCellData) => {
    const container = containerRef.current;
    if (container === null) return;
    const containerRect = container.getBoundingClientRect();
    const cellRect = event.currentTarget.getBoundingClientRect();
    const centerX = cellRect.left - containerRect.left + cellRect.width / 2;
    const topY = cellRect.top - containerRect.top;
    const tooltipWidth = 210;
    const left = Math.min(
      Math.max(8, centerX - tooltipWidth / 2),
      Math.max(8, containerRect.width - tooltipWidth - 8),
    );
    const top = topY > 110 ? topY - 8 : topY + cellRect.height + 8;
    setHovered({ cell, left, top });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-xs">
        {dateRangeLabel ? (
          <span className="font-medium text-foreground tabular-nums">{dateRangeLabel}</span>
        ) : null}
        <span className={cn("text-muted-foreground tabular-nums", loading && "opacity-40")}>
          {gt("{tokens} tokens · {sessions} sessions · {cost}", {
            tokens: formatTokens(totalTokens),
            sessions: formatCount(totalSessions, locale),
            cost: formatUsageCurrency(totalCostUsd, currency, locale),
          })}
        </span>
        {selectedDay ? (
          <button
            type="button"
            onClick={() => onSelectDay?.(null)}
            className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-2xs text-foreground transition-colors hover:bg-muted"
          >
            <span>{formatDayShort(selectedDay, locale)}</span>
            <XIcon className="size-3" aria-hidden />
          </button>
        ) : null}
      </div>

      <div
        ref={containerRef}
        className={cn(
          "relative overflow-x-auto pr-1 pb-1 transition-opacity",
          loading && "opacity-50",
        )}
        onMouseLeave={() => setHovered(null)}
      >
        <div className="inline-flex min-w-full flex-col gap-1.5">
          {/* Month axis */}
          <div className="flex items-end pl-9">
            <div
              className="grid flex-1 gap-0.75"
              style={{
                gridTemplateColumns: `repeat(${Math.max(1, weeks.length)}, minmax(10px, 1fr))`,
              }}
            >
              {weeks.map((week) => {
                const monthLabel = monthLabels.find((item) => item.weekIndex === week.weekIndex);
                return (
                  <span
                    key={week.weekIndex}
                    className="h-4 overflow-visible whitespace-nowrap text-3xs leading-4 text-muted-foreground select-none"
                  >
                    {monthLabel?.label ?? ""}
                  </span>
                );
              })}
            </div>
          </div>

          {/* Weekday axis + 7xN grid */}
          <div className="flex gap-2">
            <div className="grid w-7 shrink-0 grid-rows-7 gap-0.75 text-right text-3xs leading-none text-muted-foreground select-none">
              {weekdayRows.map((row) => (
                <span key={row.id} className="flex items-center justify-end pr-0.5">
                  {row.label}
                </span>
              ))}
            </div>

            <div
              className="grid flex-1 gap-0.75"
              style={{
                gridTemplateColumns: `repeat(${Math.max(1, weeks.length)}, minmax(10px, 1fr))`,
              }}
              role="grid"
              aria-label={gt("Usage heatmap")}
            >
              {weeks.map((week) => (
                <div key={week.weekIndex} className="grid grid-rows-7 gap-0.75" role="row">
                  {week.cells.map((cell) => {
                    const isSelected = selectedDay === cell.day;
                    const levelStyle = HEATMAP_LEVEL_STYLES[cell.level];
                    if (!cell.inRange) {
                      return (
                        <span
                          key={cell.day}
                          aria-hidden
                          className="aspect-square min-h-[10px] w-full rounded-[3px] bg-transparent"
                        />
                      );
                    }
                    return (
                      <button
                        key={cell.day}
                        type="button"
                        role="gridcell"
                        aria-label={gt("{day}: {tokens} tokens, {cost}", {
                          day: formatDayWithYear(cell.day, locale),
                          tokens: formatTokens(cell.tokens),
                          cost: formatUsageCurrency(cell.costUsd, currency, locale),
                        })}
                        aria-pressed={isSelected}
                        onMouseEnter={(event) => handleCellEnter(event, cell)}
                        onFocus={(event) => {
                          const container = containerRef.current;
                          if (container === null) return;
                          const containerRect = container.getBoundingClientRect();
                          const cellRect = event.currentTarget.getBoundingClientRect();
                          setHovered({
                            cell,
                            left: Math.max(8, cellRect.left - containerRect.left - 80),
                            top: Math.max(
                              8,
                              cellRect.top - containerRect.top + cellRect.height + 8,
                            ),
                          });
                        }}
                        onBlur={() => setHovered(null)}
                        onClick={() => onSelectDay?.(selectedDay === cell.day ? null : cell.day)}
                        className={cn(
                          "aspect-square min-h-[10px] w-full rounded-[3px] transition-[transform,filter] duration-100 hover:z-10 hover:brightness-120 hover:outline-1 hover:outline-foreground/65 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/70",
                          isSelected &&
                            "z-10 ring-2 ring-foreground/85 ring-offset-1 ring-offset-background",
                        )}
                        style={levelStyle}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>

        {hovered ? (
          <div
            className="surface-glass pointer-events-none absolute z-20 w-52 rounded-xl border border-border/60 px-2.5 py-2 text-xs shadow-lg"
            style={{
              left: `${hovered.left}px`,
              top: `${hovered.top}px`,
              transform: hovered.top > 90 ? "translateY(-100%)" : undefined,
            }}
          >
            <div className="mb-1 flex items-center justify-between gap-2 font-medium text-foreground">
              <span>{hovered.cell.day}</span>
              <span className="tabular-nums text-muted-foreground">
                {formatDayShort(hovered.cell.day, locale)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>
                <T>Tokens</T>
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {formatTokens(hovered.cell.tokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>
                <T>Cost</T>
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {formatUsageCurrency(hovered.cell.costUsd, currency, locale)}
              </span>
            </div>
            {hovered.cell.entry && orderedProviders.length > 0 ? (
              <div className="mt-1.5 space-y-0.5 border-t border-border/60 pt-1.5">
                {orderedProviders.map((provider) => {
                  const providerEntry = hovered.cell.entry?.byProvider.get(provider);
                  if (
                    !providerEntry ||
                    (providerEntry.totalTokens === 0 && providerEntry.costUsd === 0)
                  ) {
                    return null;
                  }
                  return (
                    <div
                      key={provider}
                      className="flex items-center justify-between gap-2 text-2xs"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                        <span
                          aria-hidden
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: PROVIDER_PRESENTATION[provider].color }}
                        />
                        <span className="truncate">{getLabel(provider)}</span>
                      </span>
                      <span className="shrink-0 text-foreground tabular-nums">
                        {metric === "cost"
                          ? formatUsageCurrency(providerEntry.costUsd, currency, locale)
                          : formatTokens(providerEntry.totalTokens)}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Footer: trend-chart-style provider legend on the left, accent intensity legend on the right */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <UsageProviderLegend
          providers={providers}
          providerTotals={providerTotals}
          metric={metric}
          currency={currency}
          loadingProviders={loadingProviders}
          providerEntries={providerEntries}
          providerOrder={providerOrder}
        />
        <div
          className="ms-auto flex shrink-0 items-center gap-1.5 text-3xs text-muted-foreground"
          aria-label={gt("Heatmap intensity legend")}
        >
          <span>
            <T>Less</T>
          </span>
          <div className="flex items-center gap-1">
            {([0, 1, 2, 3, 4] as const).map((level) => (
              <span
                key={`heatmap-level-${level}`}
                aria-hidden
                className="size-2.5 rounded-[2.5px]"
                style={HEATMAP_LEVEL_STYLES[level]}
              />
            ))}
          </div>
          <span>
            <T>More</T>
          </span>
        </div>
      </div>
    </div>
  );
}
