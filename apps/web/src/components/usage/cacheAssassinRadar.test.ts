import { describe, expect, it } from "vite-plus/test";

import type { SessionContextBreakdown } from "../chat/sessionTelemetry.logic";
import type { UsageCallLogRecord } from "./usageCallTelemetryStore";
import {
  analyzeCacheAssassinEvents,
  detectLatestThreadCacheDrop,
  estimateCacheDropWasteUsd,
} from "./cacheAssassinRadar";

function makeLog(overrides: Partial<UsageCallLogRecord> = {}): UsageCallLogRecord {
  const inputTokens = overrides.inputTokens ?? 2_000;
  const cachedInputTokens = overrides.cachedInputTokens ?? 48_000;
  const cacheCreationTokens = overrides.cacheCreationTokens ?? 0;
  const outputTokens = overrides.outputTokens ?? 600;
  const totalInput = inputTokens + cachedInputTokens + cacheCreationTokens;
  return {
    id: overrides.id ?? `log-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: overrides.timestamp ?? 1_765_000_000_000,
    provider: overrides.provider ?? "claude",
    model: overrides.model ?? "claude-sonnet-4-5",
    threadId: overrides.threadId ?? "thread-1",
    turnId: overrides.turnId ?? "turn-1",
    ttftMs: overrides.ttftMs ?? 420,
    durationMs: overrides.durationMs ?? 2_200,
    tps: overrides.tps ?? 64,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    totalTokens: totalInput + outputTokens,
    cacheHitRate:
      overrides.cacheHitRate !== undefined
        ? overrides.cacheHitRate
        : totalInput > 0
          ? cachedInputTokens / totalInput
          : null,
    status: overrides.status ?? "completed",
    source: overrides.source ?? "live",
  };
}

describe("cacheAssassinRadar", () => {
  it("flags a short-gap prefix drift drop as actionable and estimates wasted USD", () => {
    const t0 = 1_765_000_000_000;
    const logs = [
      makeLog({
        id: "t1",
        timestamp: t0,
        inputTokens: 4_000,
        cachedInputTokens: 46_000,
        cacheHitRate: 0.92,
      }),
      makeLog({
        id: "t2",
        timestamp: t0 + 90_000,
        inputTokens: 52_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 52_000,
        cacheHitRate: 0,
      }),
    ];

    const report = analyzeCacheAssassinEvents(logs, { ttlMinutes: 5 });
    expect(report.totalDropCount).toBe(1);
    expect(report.actionableDropCount).toBe(1);
    expect(report.topCause).toBe("prefix-drift");
    expect(report.events[0]?.cause).toBe("prefix-drift");
    expect(report.events[0]?.prevHitRate).toBeCloseTo(0.92, 2);
    expect(report.events[0]?.currentHitRate).toBe(0);
    expect(report.totalWastedUsd).toBeGreaterThan(0);
  });

  it("reclassifies the same gap according to configurable TTL threshold (5m vs 15m vs 60m)", () => {
    const t0 = 1_765_000_000_000;
    const logs = [
      makeLog({ id: "t1", timestamp: t0, inputTokens: 5_000, cachedInputTokens: 45_000 }),
      makeLog({
        id: "t2",
        timestamp: t0 + 8 * 60_000,
        inputTokens: 50_000,
        cachedInputTokens: 0,
      }),
    ];

    const report5m = analyzeCacheAssassinEvents(logs, { ttlMinutes: 5 });
    expect(report5m.events[0]?.cause).toBe("ttl-expired");
    expect(report5m.actionableDropCount).toBe(0);

    const report15m = analyzeCacheAssassinEvents(logs, { ttlMinutes: 15 });
    expect(report15m.events[0]?.cause).toBe("prefix-drift");
    expect(report15m.actionableDropCount).toBe(1);

    const report60m = analyzeCacheAssassinEvents(logs, { ttlMinutes: 60 });
    expect(report60m.events[0]?.cause).toBe("prefix-drift");
  });

  it("attributes model switches, compactions, and heavy native-layer prefix shifts", () => {
    const t0 = 1_765_000_000_000;
    const nativeBreakdown: SessionContextBreakdown = {
      source: "transcript-estimate",
      usedTokens: 60_000,
      maxTokens: 200_000,
      usedPercent: 30,
      remainingTokens: 140_000,
      remainingPercent: 70,
      compactionCount: 0,
      summary: { systemTokens: 4_000, nativeTokens: 18_000, conversationTokens: 38_000 },
      categories: [],
      items: [],
      hasFullHistorySummary: false,
      activeWindowTurnCount: 3,
      fullHistoryTurnCount: 3,
    };

    const logs = [
      // Thread A: model switch
      makeLog({ id: "a1", threadId: "a", timestamp: t0, model: "gemini-4-neon" }),
      makeLog({
        id: "a2",
        threadId: "a",
        timestamp: t0 + 60_000,
        model: "gemini-4-carbon",
        inputTokens: 40_000,
        cachedInputTokens: 0,
      }),
      // Thread B: compaction (total prompt shrinks > 35%)
      makeLog({
        id: "b1",
        threadId: "b",
        timestamp: t0,
        inputTokens: 10_000,
        cachedInputTokens: 90_000,
      }),
      makeLog({
        id: "b2",
        threadId: "b",
        timestamp: t0 + 60_000,
        inputTokens: 28_000,
        cachedInputTokens: 0,
      }),
      // Thread C: heavy native tools layer
      makeLog({
        id: "c1",
        threadId: "c",
        timestamp: t0,
        inputTokens: 5_000,
        cachedInputTokens: 55_000,
      }),
      makeLog({
        id: "c2",
        threadId: "c",
        timestamp: t0 + 60_000,
        inputTokens: 60_000,
        cachedInputTokens: 0,
      }),
    ];

    const report = analyzeCacheAssassinEvents(logs, {
      ttlMinutes: 15,
      getThreadBreakdown: (id) => (id === "c" ? nativeBreakdown : null),
    });

    const byThread = new Map(report.events.map((event) => [event.threadId, event.cause]));
    expect(byThread.get("a")).toBe("model-switch");
    expect(byThread.get("b")).toBe("compaction");
    expect(byThread.get("c")).toBe("native-prefix");
  });

  it("detectLatestThreadCacheDrop only triggers when the latest turn dropped", () => {
    const t0 = 1_765_000_000_000;
    const recoveredLogs = [
      makeLog({
        id: "r1",
        threadId: "t",
        timestamp: t0,
        inputTokens: 3_000,
        cachedInputTokens: 47_000,
      }),
      makeLog({
        id: "r2",
        threadId: "t",
        timestamp: t0 + 30_000,
        inputTokens: 50_000,
        cachedInputTokens: 0,
      }),
      makeLog({
        id: "r3",
        threadId: "t",
        timestamp: t0 + 60_000,
        inputTokens: 4_000,
        cachedInputTokens: 50_000,
      }),
    ];
    expect(detectLatestThreadCacheDrop(recoveredLogs, "t")).toBeNull();

    const droppedLogs = recoveredLogs.slice(0, 2);
    const latest = detectLatestThreadCacheDrop(droppedLogs, "t");
    expect(latest).not.toBeNull();
    expect(latest?.cause).toBe("prefix-drift");
  });

  it("estimates waste using official pricing presets or safe fallback rates", () => {
    const known = estimateCacheDropWasteUsd("gemini-4-neon", 100_000, 0);
    expect(known.pricingEstimated).toBe(false);
    expect(known.usd).toBeCloseTo(0.285, 3);

    const unknown = estimateCacheDropWasteUsd("custom-local-model-xyz", 100_000, 0);
    expect(unknown.pricingEstimated).toBe(true);
    expect(unknown.usd).toBeGreaterThan(0);
  });
});
