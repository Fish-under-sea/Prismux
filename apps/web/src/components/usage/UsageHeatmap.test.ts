import { describe, expect, it } from "vite-plus/test";
import { enumerateDays } from "@prismux/core-shared/usageFormat";
import type { DailyTotals } from "@prismux/core-shared/usageMerge";

import {
  HEATMAP_LEVEL_STYLES,
  buildHeatmapGrid,
  resolveHeatmapLevel,
} from "./UsageHeatmap";

function makeDailyEntry(day: string, totalTokens: number, costUsd: number): DailyTotals {
  return {
    day,
    totalTokens,
    costUsd,
    byProvider: new Map(),
  };
}

describe("UsageHeatmap helpers", () => {
  it("aligns a 53-week range into Mon-Sun week columns with month labels and intensity levels", () => {
    const days = enumerateDays("2025-12-01", "2026-12-06");
    const daily = [
      makeDailyEntry("2026-04-10", 1_000, 0.2),
      makeDailyEntry("2026-06-15", 50_000, 3.5),
      makeDailyEntry("2026-09-20", 250_000, 12.0),
      makeDailyEntry("2026-12-05", 1_200_000, 58.0),
    ];

    const { weeks, monthLabels } = buildHeatmapGrid(days, daily, "tokens", "en");
    expect(weeks.length).toBeGreaterThanOrEqual(53);
    for (const week of weeks) {
      expect(week.cells).toHaveLength(7);
    }
    expect(monthLabels.length).toBeGreaterThanOrEqual(10);

    const flat = weeks.flatMap((week) => week.cells);
    const peakCell = flat.find((cell) => cell.day === "2026-12-05");
    const quietCell = flat.find((cell) => cell.day === "2026-01-05");
    expect(peakCell?.level).toBe(4);
    expect(quietCell?.level).toBe(0);
    expect(resolveHeatmapLevel(0, [10, 50, 100])).toBe(0);
    expect(resolveHeatmapLevel(10, [10, 50, 100])).toBe(1);
    expect(resolveHeatmapLevel(200, [10, 50, 100])).toBe(4);
  });

  it("derives all active heatmap intensity levels from the host --pmx-accent variable without hardcoded colors", () => {
    expect(HEATMAP_LEVEL_STYLES).toHaveLength(5);
    for (const style of HEATMAP_LEVEL_STYLES.slice(1)) {
      expect(style.backgroundColor).toContain("--pmx-accent");
      expect(style.backgroundColor).not.toMatch(/#[0-9a-f]{3,8}/i);
    }
  });
});
