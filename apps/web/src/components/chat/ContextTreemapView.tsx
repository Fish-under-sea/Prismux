import { useMemo } from "react";

import { cn } from "~/lib/utils";
import type { SessionTelemetryCopy } from "./sessionTelemetry.copy";
import {
  formatContextBreakdownTokens,
  type ContextBarTone,
  type ContextBreakdownCategory,
} from "./sessionTelemetry.logic";

export interface TreemapTileRect {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly percent: number | null;
  readonly color: string;
  readonly isFree: boolean;
  /** Percentages in [0, 100] inside the treemap canvas. */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface WeightedNode {
  readonly category: ContextBreakdownCategory;
  readonly area: number;
}

function worstAspectRatio(row: ReadonlyArray<WeightedNode>, shortSide: number): number {
  if (row.length === 0 || shortSide <= 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  let minArea = Number.POSITIVE_INFINITY;
  let maxArea = 0;
  for (const node of row) {
    sum += node.area;
    if (node.area < minArea) minArea = node.area;
    if (node.area > maxArea) maxArea = node.area;
  }
  if (sum <= 0 || minArea <= 0) return Number.POSITIVE_INFINITY;
  const sideSq = shortSide * shortSide;
  return Math.max((sideSq * maxArea) / (sum * sum), (sum * sum) / (sideSq * minArea));
}

/**
 * Pure squarified treemap layout (Bruls, Huizing, van Wijk) returning percentage rectangles [0..100].
 * Active categories are laid out descending by token weight; remaining free space is placed last.
 */
export function computeSquarifiedTreemap(
  categories: readonly ContextBreakdownCategory[],
  width = 100,
  height = 100,
): readonly TreemapTileRect[] {
  const active = categories
    .filter((cat) => cat.group !== "free" && cat.tokens > 0)
    .toSorted((a, b) => b.tokens - a.tokens);
  const free = categories.find((cat) => cat.group === "free" && cat.tokens > 0);
  const ordered = free ? [...active, free] : active;
  if (ordered.length === 0) return [];

  const totalTokens = ordered.reduce((acc, cat) => acc + cat.tokens, 0);
  if (totalTokens <= 0) return [];

  const totalArea = width * height;
  const remaining: WeightedNode[] = ordered.map((category) => ({
    category,
    area: (category.tokens / totalTokens) * totalArea,
  }));

  const rects: TreemapTileRect[] = [];
  let rx = 0;
  let ry = 0;
  let rw = width;
  let rh = height;

  const commitRow = (row: ReadonlyArray<WeightedNode>, horizontal: boolean) => {
    const rowArea = row.reduce((acc, n) => acc + n.area, 0);
    if (rowArea <= 0) return;
    if (horizontal) {
      // Lay tiles horizontally across a top strip of height = rowArea / rw
      const stripH = rw > 0 ? rowArea / rw : 0;
      let cx = rx;
      for (const node of row) {
        const tileW = stripH > 0 ? node.area / stripH : 0;
        rects.push({
          key: node.category.key,
          label: node.category.label,
          tokens: node.category.tokens,
          percent: node.category.percent,
          color: node.category.color,
          isFree: node.category.group === "free",
          x: cx,
          y: ry,
          w: tileW,
          h: stripH,
        });
        cx += tileW;
      }
      ry += stripH;
      rh = Math.max(0, rh - stripH);
    } else {
      // Lay tiles vertically down a left strip of width = rowArea / rh
      const stripW = rh > 0 ? rowArea / rh : 0;
      let cy = ry;
      for (const node of row) {
        const tileH = stripW > 0 ? node.area / stripW : 0;
        rects.push({
          key: node.category.key,
          label: node.category.label,
          tokens: node.category.tokens,
          percent: node.category.percent,
          color: node.category.color,
          isFree: node.category.group === "free",
          x: rx,
          y: cy,
          w: stripW,
          h: tileH,
        });
        cy += tileH;
      }
      rx += stripW;
      rw = Math.max(0, rw - stripW);
    }
  };

  let idx = 0;
  while (idx < remaining.length) {
    const horizontal = rh > rw;
    const shortSide = Math.max(0.001, Math.min(rw, rh));
    const row: WeightedNode[] = [remaining[idx]!];
    idx += 1;
    let currentWorst = worstAspectRatio(row, shortSide);

    while (idx < remaining.length) {
      const candidate = remaining[idx]!;
      const nextRow = [...row, candidate];
      const nextWorst = worstAspectRatio(nextRow, shortSide);
      if (nextWorst <= currentWorst) {
        row.push(candidate);
        currentWorst = nextWorst;
        idx += 1;
      } else {
        break;
      }
    }
    commitRow(row, horizontal);
  }

  return rects;
}

export function ContextTreemapView({
  categories,
  tone,
  maxTokens,
  highlightedCategoryKey,
  selectedFilterKey,
  onHoverCategory,
  onSelectCategory,
  copy,
  className,
}: {
  readonly categories: readonly ContextBreakdownCategory[];
  readonly tone: ContextBarTone;
  readonly maxTokens: number | null;
  readonly highlightedCategoryKey: string | null;
  readonly selectedFilterKey: string | null;
  readonly onHoverCategory: (key: string | null) => void;
  readonly onSelectCategory: (key: string) => void;
  readonly copy: SessionTelemetryCopy;
  readonly className?: string | undefined;
}) {
  const tiles = useMemo(() => computeSquarifiedTreemap(categories, 100, 100), [categories]);

  if (tiles.length === 0) {
    return (
      <div
        data-context-treemap="true"
        data-context-vial-tone={tone}
        className={cn(
          "flex h-[126px] w-full items-center justify-center rounded-lg border border-dashed border-border/70 bg-foreground/3 text-xs text-muted-foreground dark:border-white/12 dark:bg-white/[0.03]",
          className,
        )}
      >
        {copy.contextWaitingData}
      </div>
    );
  }

  return (
    <div
      data-context-treemap="true"
      data-context-vial-tone={tone}
      className={cn(
        "relative h-[132px] w-full overflow-hidden rounded-lg border border-border/70 bg-foreground/[0.04] p-[3px] select-none dark:border-white/12 dark:bg-white/[0.04]",
        className,
      )}
    >
      <div className="relative size-full">
        {tiles.map((tile) => {
          const displayLabel = copy.formatContextCategoryLabel(tile.key, tile.label);
          const tokensText = formatContextBreakdownTokens(tile.tokens);
          const pctText = tile.percent !== null ? `${tile.percent.toFixed(1)}%` : null;
          const isHighlighted = highlightedCategoryKey === tile.key;
          const isSelected = selectedFilterKey === tile.key;
          const isDimmed =
            (highlightedCategoryKey !== null &&
              highlightedCategoryKey !== "free" &&
              !isHighlighted) ||
            (selectedFilterKey !== null && !tile.isFree && !isSelected);
          const showFullText = tile.w >= 19 && tile.h >= 28;
          const showCompactText = !showFullText && tile.w >= 11 && tile.h >= 19;
          const title = pctText
            ? `${displayLabel} · ${tokensText} (${pctText})`
            : `${displayLabel} · ${tokensText}`;

          if (tile.isFree) {
            return (
              <div
                key={tile.key}
                data-context-treemap-tile={tile.key}
                data-highlighted={isHighlighted ? "true" : "false"}
                title={title}
                onPointerEnter={() => onHoverCategory(tile.key)}
                onPointerLeave={() => onHoverCategory(null)}
                className={cn(
                  "pmx-treemap-free-tile absolute flex flex-col justify-between overflow-hidden rounded-[6px] border border-dashed border-border/80 px-2 py-1.5 text-left transition-[opacity,border-color] duration-150 motion-reduce:transition-none dark:border-white/16",
                  isHighlighted && "border-foreground/45 dark:border-white/40",
                )}
                style={{
                  left: `calc(${tile.x.toFixed(3)}% + 1.5px)`,
                  top: `calc(${tile.y.toFixed(3)}% + 1.5px)`,
                  width: `calc(${tile.w.toFixed(3)}% - 3px)`,
                  height: `calc(${tile.h.toFixed(3)}% - 3px)`,
                }}
              >
                {showFullText ? (
                  <>
                    <span className="truncate text-2xs font-medium text-muted-foreground">
                      {copy.contextFreeSpaceLabel}
                    </span>
                    <span className="truncate text-xs font-semibold tabular-nums text-foreground/80">
                      {tokensText}
                    </span>
                  </>
                ) : showCompactText ? (
                  <span className="truncate text-2xs font-medium tabular-nums text-muted-foreground">
                    {tokensText}
                  </span>
                ) : null}
              </div>
            );
          }

          return (
            <button
              key={tile.key}
              type="button"
              data-context-treemap-tile={tile.key}
              data-highlighted={isHighlighted ? "true" : "false"}
              data-selected={isSelected ? "true" : "false"}
              title={title}
              aria-label={title}
              onPointerEnter={() => onHoverCategory(tile.key)}
              onPointerLeave={() => onHoverCategory(null)}
              onClick={() => onSelectCategory(tile.key)}
              className={cn(
                "pmx-treemap-active-tile absolute flex flex-col justify-between overflow-hidden rounded-[6px] border px-2 py-1.5 text-left transition-[opacity,filter,transform,box-shadow] duration-150 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none",
                isHighlighted && "z-10 brightness-110 shadow-sm",
                isSelected && "z-10 ring-1 ring-foreground/60 dark:ring-white/75",
                isDimmed && "opacity-45",
              )}
              style={{
                left: `calc(${tile.x.toFixed(3)}% + 1.5px)`,
                top: `calc(${tile.y.toFixed(3)}% + 1.5px)`,
                width: `calc(${tile.w.toFixed(3)}% - 3px)`,
                height: `calc(${tile.h.toFixed(3)}% - 3px)`,
                backgroundColor: `color-mix(in srgb, ${tile.color} 22%, var(--pmx-treemap-tile-base))`,
                borderColor: `color-mix(in srgb, ${tile.color} 52%, transparent)`,
              }}
            >
              {showFullText ? (
                <>
                  <span className="flex min-w-0 items-center gap-1">
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: tile.color }}
                    />
                    <span className="truncate text-2xs font-semibold text-foreground">
                      {displayLabel}
                    </span>
                  </span>
                  <span className="flex items-baseline justify-between gap-1 tabular-nums">
                    <span className="truncate text-xs font-bold text-foreground">{tokensText}</span>
                    {pctText ? (
                      <span className="shrink-0 text-2xs text-muted-foreground">{pctText}</span>
                    ) : null}
                  </span>
                </>
              ) : showCompactText ? (
                <span className="flex min-w-0 items-center gap-1">
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tile.color }}
                  />
                  <span className="truncate text-2xs font-semibold tabular-nums text-foreground">
                    {tokensText}
                  </span>
                </span>
              ) : null}
            </button>
          );
        })}

        {/* Auto-compact reference threshold indicator at 80% capacity when maxTokens is known */}
        {maxTokens !== null && maxTokens > 0 ? (
          <div
            aria-hidden="true"
            data-context-autocompact-line="true"
            title={`${copy.contextAutoCompactLabel} (80%)`}
            className="pointer-events-none absolute inset-y-0 left-[80%] z-20 border-l border-dashed border-amber-500/55 dark:border-amber-400/55"
          />
        ) : null}
      </div>
    </div>
  );
}
