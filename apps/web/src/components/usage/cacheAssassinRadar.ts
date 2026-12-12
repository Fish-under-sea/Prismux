import type { SessionContextBreakdown } from "../chat/sessionTelemetry.logic";
import type { UsageCallLogRecord } from "./usageCallTelemetryStore";
import { OFFICIAL_MODEL_PRICING_PRESETS } from "./usagePricingPresets";

export type CacheRadarTtlMinutes = 5 | 15 | 60;

export const CACHE_RADAR_TTL_OPTIONS: readonly CacheRadarTtlMinutes[] = [5, 15, 60];
export const DEFAULT_CACHE_RADAR_TTL_MINUTES: CacheRadarTtlMinutes = 5;
export const CACHE_RADAR_TTL_STORAGE_KEY = "prismux:cache-radar-ttl-minutes:v1";

export type CacheAssassinCause =
  | "prefix-drift"
  | "native-prefix"
  | "system-prefix"
  | "compaction"
  | "ttl-expired"
  | "model-switch";

export interface CacheAssassinSegmentSnapshot {
  readonly systemTokens: number;
  readonly nativeTokens: number;
  readonly conversationTokens: number;
  readonly source: "live-breakdown" | "estimated";
}

export interface CacheAssassinEvent {
  readonly id: string;
  readonly timestamp: number;
  readonly provider: string;
  readonly providerInstanceId?: string | undefined;
  readonly model: string;
  readonly previousModel: string;
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly prevHitRate: number;
  readonly currentHitRate: number;
  readonly dropDelta: number;
  readonly gapMinutes: number | null;
  readonly rewrittenTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalPromptTokens: number;
  readonly estimatedWasteUsd: number;
  readonly pricingEstimated: boolean;
  readonly cause: CacheAssassinCause;
  readonly actionable: boolean;
  readonly segments: CacheAssassinSegmentSnapshot | null;
}

export interface CacheAssassinReport {
  readonly events: readonly CacheAssassinEvent[];
  readonly totalDropCount: number;
  readonly actionableDropCount: number;
  readonly totalWastedUsd: number;
  readonly totalRewrittenTokens: number;
  readonly topCause: CacheAssassinCause | null;
  readonly byCauseCounts: Readonly<Record<CacheAssassinCause, number>>;
}

export interface AnalyzeCacheAssassinOptions {
  readonly ttlMinutes?: CacheRadarTtlMinutes | undefined;
  readonly getThreadBreakdown?:
    | ((threadId: string) => SessionContextBreakdown | null | undefined)
    | undefined;
}

const MIN_PREV_HIT_RATE = 0.4;
const MIN_HIT_DROP_DELTA = 0.3;
const LARGE_CACHE_REWRITE_TOKENS = 20_000;
const LARGE_ZERO_HIT_PROMPT_TOKENS = 25_000;
/**
 * When at least 85% of the previous turn's entire prompt prefix was served from KV cache,
 * a lower headline `cached / total` ratio merely means the current step appended a large
 * new tool output / file read / attachment — NOT a prompt-cache drop.
 */
const HIGH_PREFIX_RETENTION_THRESHOLD = 0.85;
const FALLBACK_INPUT_PRICE_PER_M = 2.0;
const FALLBACK_CACHE_READ_PRICE_PER_M = 0.2;
const FALLBACK_CACHE_WRITE_PRICE_PER_M = 2.5;

export function readStoredCacheRadarTtlMinutes(): CacheRadarTtlMinutes {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return DEFAULT_CACHE_RADAR_TTL_MINUTES;
    }
    const raw = Number(window.localStorage.getItem(CACHE_RADAR_TTL_STORAGE_KEY));
    if (raw === 5 || raw === 15 || raw === 60) {
      return raw;
    }
  } catch {
    // Ignore storage read errors in restricted environments.
  }
  return DEFAULT_CACHE_RADAR_TTL_MINUTES;
}

export function writeStoredCacheRadarTtlMinutes(minutes: CacheRadarTtlMinutes): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(CACHE_RADAR_TTL_STORAGE_KEY, String(minutes));
    }
  } catch {
    // Ignore storage write errors in restricted environments.
  }
}

function normalizeModelSlug(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

function resolveModelPricingUsd(model: string): {
  readonly inputPerM: number;
  readonly cacheReadPerM: number;
  readonly cacheWritePerM: number;
  readonly estimated: boolean;
} {
  const normalized = normalizeModelSlug(model);
  if (normalized) {
    const exact = OFFICIAL_MODEL_PRICING_PRESETS.find(
      (preset) => normalizeModelSlug(preset.model) === normalized,
    );
    const matched =
      exact ??
      OFFICIAL_MODEL_PRICING_PRESETS.find((preset) => {
        const presetSlug = normalizeModelSlug(preset.model);
        return normalized.includes(presetSlug) || presetSlug.includes(normalized);
      });
    if (matched) {
      const inputPerM = matched.usd.inputCostPerMillionTokens;
      const cacheReadPerM = matched.usd.cacheReadCostPerMillionTokens ?? inputPerM * 0.1;
      const cacheWritePerM = matched.usd.cacheWriteCostPerMillionTokens ?? inputPerM * 1.25;
      return { inputPerM, cacheReadPerM, cacheWritePerM, estimated: false };
    }
  }
  return {
    inputPerM: FALLBACK_INPUT_PRICE_PER_M,
    cacheReadPerM: FALLBACK_CACHE_READ_PRICE_PER_M,
    cacheWritePerM: FALLBACK_CACHE_WRITE_PRICE_PER_M,
    estimated: true,
  };
}

/** Estimates extra USD cost paid when prompt tokens miss cache and rewrite prefix. */
export function estimateCacheDropWasteUsd(
  model: string,
  uncachedInputTokens: number,
  cacheWriteTokens: number,
): { readonly usd: number; readonly pricingEstimated: boolean } {
  const pricing = resolveModelPricingUsd(model);
  const safeUncached = Math.max(0, uncachedInputTokens);
  const safeWrite = Math.max(0, cacheWriteTokens);
  const uncachedDelta = Math.max(0, pricing.inputPerM - pricing.cacheReadPerM);
  const writeDelta = Math.max(0, pricing.cacheWritePerM - pricing.cacheReadPerM);
  const usd = (safeUncached * uncachedDelta + safeWrite * writeDelta) / 1_000_000;
  return {
    usd: Number.isFinite(usd) && usd > 0 ? usd : 0,
    pricingEstimated: pricing.estimated,
  };
}

function resolvePromptTokens(log: UsageCallLogRecord): number {
  return (
    Math.max(0, log.inputTokens) +
    Math.max(0, log.cachedInputTokens) +
    Math.max(0, log.cacheCreationTokens)
  );
}

function resolveHitRate(log: UsageCallLogRecord): number | null {
  const total = resolvePromptTokens(log);
  if (total <= 0) return null;
  if (typeof log.cacheHitRate === "number" && Number.isFinite(log.cacheHitRate)) {
    const normalized = log.cacheHitRate > 1 ? log.cacheHitRate / 100 : log.cacheHitRate;
    return Math.max(0, Math.min(1, normalized));
  }
  return Math.max(0, Math.min(1, Math.max(0, log.cachedInputTokens) / total));
}

function resolveSegmentsSnapshot(
  breakdown: SessionContextBreakdown | null | undefined,
): CacheAssassinSegmentSnapshot | null {
  if (!breakdown || breakdown.source === "empty") return null;
  const { systemTokens, nativeTokens, conversationTokens } = breakdown.summary;
  if (systemTokens + nativeTokens + conversationTokens <= 0) return null;
  return {
    systemTokens,
    nativeTokens,
    conversationTokens,
    source: breakdown.source === "transcript-estimate" ? "estimated" : "live-breakdown",
  };
}

function classifyCacheDropCause(input: {
  readonly prev: UsageCallLogRecord;
  readonly curr: UsageCallLogRecord;
  readonly prevTotalPrompt: number;
  readonly currTotalPrompt: number;
  readonly gapMinutes: number | null;
  readonly ttlMinutes: CacheRadarTtlMinutes;
  readonly segments: CacheAssassinSegmentSnapshot | null;
}): CacheAssassinCause {
  if (
    input.prev.provider !== input.curr.provider ||
    normalizeModelSlug(input.prev.model) !== normalizeModelSlug(input.curr.model)
  ) {
    return "model-switch";
  }

  if (input.gapMinutes !== null && input.gapMinutes >= input.ttlMinutes) {
    return "ttl-expired";
  }

  if (
    input.prevTotalPrompt >= LARGE_CACHE_REWRITE_TOKENS &&
    input.currTotalPrompt > 0 &&
    input.currTotalPrompt < input.prevTotalPrompt * 0.65
  ) {
    return "compaction";
  }

  if (input.segments) {
    const segTotal =
      input.segments.systemTokens + input.segments.nativeTokens + input.segments.conversationTokens;
    if (segTotal > 0) {
      const nativeRatio = input.segments.nativeTokens / segTotal;
      const systemRatio = input.segments.systemTokens / segTotal;
      if (nativeRatio >= 0.18 && input.segments.nativeTokens >= 3_000) {
        return "native-prefix";
      }
      if (systemRatio >= 0.2 && input.segments.systemTokens >= 4_000) {
        return "system-prefix";
      }
    }
  }

  return "prefix-drift";
}

function createEmptyCauseCounts(): Record<CacheAssassinCause, number> {
  return {
    "prefix-drift": 0,
    "native-prefix": 0,
    "system-prefix": 0,
    compaction: 0,
    "ttl-expired": 0,
    "model-switch": 0,
  };
}

/** Scans per-thread call logs to detect sudden prompt-cache drops and attribute root causes. */
export function analyzeCacheAssassinEvents(
  logs: readonly UsageCallLogRecord[],
  options: AnalyzeCacheAssassinOptions = {},
): CacheAssassinReport {
  const ttlMinutes = options.ttlMinutes ?? DEFAULT_CACHE_RADAR_TTL_MINUTES;
  const groups = new Map<string, UsageCallLogRecord[]>();

  for (const log of logs) {
    if (resolvePromptTokens(log) <= 0) continue;
    const threadKey = log.threadId?.trim();
    // Never lump unrelated threads lacking a `threadId` into a shared provider:model bucket;
    // starting a fresh conversation after a warm thread is NOT a cache drop.
    if (!threadKey) continue;
    const key = `thread:${threadKey}`;
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(log);
  }

  const events: CacheAssassinEvent[] = [];

  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    const ordered = bucket.toSorted((a, b) => a.timestamp - b.timestamp);

    for (let i = 1; i < ordered.length; i += 1) {
      const prev = ordered[i - 1]!;
      const curr = ordered[i]!;
      const next = ordered[i + 1];
      const prevHitRate = resolveHitRate(prev);
      const currHitRate = resolveHitRate(curr);
      if (prevHitRate === null || currHitRate === null) continue;

      const prevTotalPrompt = resolvePromptTokens(prev);
      const currTotalPrompt = resolvePromptTokens(curr);
      const dropDelta = prevHitRate - currHitRate;

      // Invariant 1: If the prior turn's prompt prefix was retained (>= 85% cache read of
      // `prevTotalPrompt`), the headline hit rate only dipped because this turn appended a
      // large new tool result or file read — cache stayed healthy, so never flag a drop.
      const prefixRetentionRate =
        prevTotalPrompt > 0 ? Math.max(0, curr.cachedInputTokens) / prevTotalPrompt : 0;
      if (prefixRetentionRate >= HIGH_PREFIX_RETENTION_THRESHOLD) {
        continue;
      }

      const isSharpDrop = prevHitRate >= MIN_PREV_HIT_RATE && dropDelta >= MIN_HIT_DROP_DELTA;
      const isHeavyRewrite =
        curr.cacheCreationTokens >= LARGE_CACHE_REWRITE_TOKENS && currHitRate < 0.35;
      const isZeroHitAfterWarm =
        prevTotalPrompt >= 8_000 &&
        currHitRate <= 0.05 &&
        currTotalPrompt >= LARGE_ZERO_HIT_PROMPT_TOKENS;

      if (!isSharpDrop && !isHeavyRewrite && !isZeroHitAfterWarm) continue;

      const gapMs = curr.timestamp >= prev.timestamp ? curr.timestamp - prev.timestamp : null;
      const gapMinutes = gapMs !== null ? gapMs / 60_000 : null;

      // Invariant 2: Filter upstream gateway telemetry glitches where one step omits
      // `cacheReadTokens` (`cached=0, write=0`) and the immediate next step reports combined
      // cache-read tokens covering both steps (`next.cached >= 0.85 * (prev + curr)`).
      if (
        next !== undefined &&
        curr.cachedInputTokens === 0 &&
        curr.cacheCreationTokens === 0 &&
        curr.provider === prev.provider &&
        next.provider === curr.provider &&
        normalizeModelSlug(curr.model) === normalizeModelSlug(prev.model) &&
        normalizeModelSlug(next.model) === normalizeModelSlug(curr.model) &&
        next.timestamp >= curr.timestamp &&
        next.timestamp - curr.timestamp <= ttlMinutes * 60_000 &&
        next.cachedInputTokens >= (prevTotalPrompt + currTotalPrompt) * 0.85
      ) {
        continue;
      }

      const breakdown = curr.threadId ? options.getThreadBreakdown?.(curr.threadId) : null;
      const segments = resolveSegmentsSnapshot(breakdown);
      const cause = classifyCacheDropCause({
        prev,
        curr,
        prevTotalPrompt,
        currTotalPrompt,
        gapMinutes,
        ttlMinutes,
        segments,
      });

      const rewrittenTokens = Math.max(0, curr.inputTokens) + Math.max(0, curr.cacheCreationTokens);
      const waste = estimateCacheDropWasteUsd(
        curr.model,
        Math.max(0, curr.inputTokens),
        Math.max(0, curr.cacheCreationTokens),
      );
      // Routine TTL expiration, intentional model switches, and normal context compaction
      // are expected lifecycle events rather than preventable prefix-drift bugs.
      const actionable =
        cause !== "ttl-expired" && cause !== "model-switch" && cause !== "compaction";

      events.push({
        id: `${curr.id}:drop`,
        timestamp: curr.timestamp,
        provider: curr.provider,
        ...(curr.providerInstanceId ? { providerInstanceId: curr.providerInstanceId } : {}),
        model: curr.model,
        previousModel: prev.model,
        ...(curr.threadId ? { threadId: curr.threadId } : {}),
        ...(curr.turnId ? { turnId: curr.turnId } : {}),
        prevHitRate,
        currentHitRate: currHitRate,
        dropDelta: Math.max(0, dropDelta),
        gapMinutes,
        rewrittenTokens,
        cacheWriteTokens: Math.max(0, curr.cacheCreationTokens),
        totalPromptTokens: currTotalPrompt,
        estimatedWasteUsd: waste.usd,
        pricingEstimated: waste.pricingEstimated,
        cause,
        actionable,
        segments,
      });
    }
  }

  events.sort((a, b) => b.timestamp - a.timestamp);

  const byCauseCounts = createEmptyCauseCounts();
  let totalWastedUsd = 0;
  let totalRewrittenTokens = 0;
  let actionableDropCount = 0;

  for (const event of events) {
    byCauseCounts[event.cause] += 1;
    totalWastedUsd += event.estimatedWasteUsd;
    totalRewrittenTokens += event.rewrittenTokens;
    if (event.actionable) actionableDropCount += 1;
  }

  let topCause: CacheAssassinCause | null = null;
  let topCount = 0;
  for (const cause of Object.keys(byCauseCounts) as CacheAssassinCause[]) {
    const count = byCauseCounts[cause];
    if (count > topCount) {
      topCount = count;
      topCause = cause;
    }
  }

  return {
    events,
    totalDropCount: events.length,
    actionableDropCount,
    totalWastedUsd,
    totalRewrittenTokens,
    topCause,
    byCauseCounts,
  };
}

/** Returns a CacheAssassinEvent only if the thread's latest recorded turn suffered a cache drop. */
export function detectLatestThreadCacheDrop(
  logs: readonly UsageCallLogRecord[],
  threadId: string | null | undefined,
  options: AnalyzeCacheAssassinOptions = {},
): CacheAssassinEvent | null {
  if (!threadId) return null;
  const threadLogs = logs
    .filter((log) => log.threadId === threadId && resolvePromptTokens(log) > 0)
    .toSorted((a, b) => a.timestamp - b.timestamp);
  if (threadLogs.length < 2) return null;
  const latestPair = threadLogs.slice(-2);
  const report = analyzeCacheAssassinEvents(latestPair, options);
  return report.events[0] ?? null;
}

export function isCacheRadarHashActive(): boolean {
  if (typeof globalThis.window === "undefined") return false;
  const hash = globalThis.window.location.hash.toLowerCase();
  const search = globalThis.window.location.search.toLowerCase();
  return (
    hash === "#cache-radar" ||
    hash === "#radar" ||
    search.includes("tab=cache-radar") ||
    search.includes("tab=radar")
  );
}
