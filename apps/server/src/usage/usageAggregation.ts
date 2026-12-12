// @effect-diagnostics globalDate:off
import type {
  UsageBucket,
  UsageCallLog,
  UsageDay,
  UsageModelFilter,
  UsageModelSelector,
  UsageResolution,
  UsageTokenTotals,
} from "@prismux/core-contracts";

import { EMPTY_TOTALS, type UsageRecord } from "@prismux/provider-core/server/usage";
import {
  lookupRate,
  priceUsageInto,
  type MutablePricingOutput,
  type RateTable,
} from "./usagePricing.ts";

export const DEFAULT_MAX_USAGE_CALL_LOGS = 500;

export interface UsageRecordTiming {
  readonly ttftMs?: number | null | undefined;
  readonly decodeMs?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly durationIncludesNonDecode?: boolean | undefined;
}

/**
 * Computes actual cache hit rate in `[0, 1]` matching `UsageModelDialog` semantics
 * (cache writes count as misses), or `null` when total input tokens is `0`.
 */
export function computeUsageCacheHitRate(
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens = 0,
): number | null {
  const uncached =
    Number.isFinite(uncachedInputTokens) && uncachedInputTokens > 0 ? uncachedInputTokens : 0;
  const cached =
    Number.isFinite(cachedInputTokens) && cachedInputTokens > 0 ? cachedInputTokens : 0;
  const created =
    Number.isFinite(cacheCreationTokens) && cacheCreationTokens > 0 ? cacheCreationTokens : 0;
  const totalInput = uncached + cached + created;
  if (totalInput <= 0) return null;
  const ratio = Math.min(1, Math.max(0, cached / totalInput));
  return Math.round(ratio * 10_000) / 10_000;
}

const MIN_USAGE_DURATION_MS = 10;
const MIN_POST_TTFT_DECODE_MS = 50;
const MAX_POST_TTFT_TPS = 2_000;

/**
 * Computes real output throughput (`tok/s`):
 * 1. When authoritative `decodeMs` is present, uses `outputTokens / (decodeMs / 1000)` exclusively
 *    (returning `null` if invalid/micro-burst rather than fabricating from wall-clock `durationMs`).
 * 2. Otherwise (for single-step transcript records with pure step `durationMs`), uses post-TTFT
 *    generation duration when `durationMs > ttftMs`, falling back to full `durationMs` unless
 *    `options.allowDurationFallback === false` (e.g. wall-clock `live_turn` rows).
 */
export function computeUsageOutputTps(
  outputTokens: number,
  durationMs: number | null | undefined,
  ttftMs?: number | null | undefined,
  decodeMs?: number | null | undefined,
  options?: { readonly allowDurationFallback?: boolean },
): number | null {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  if (decodeMs !== null && decodeMs !== undefined) {
    if (!Number.isFinite(decodeMs) || decodeMs < MIN_POST_TTFT_DECODE_MS) {
      return null;
    }
    const decodeTps = outputTokens / (decodeMs / 1000);
    if (!Number.isFinite(decodeTps) || decodeTps <= 0 || decodeTps > MAX_POST_TTFT_TPS) {
      return null;
    }
    return Math.round(decodeTps * 100) / 100;
  }
  if (options?.allowDurationFallback === false) {
    return null;
  }
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < MIN_USAGE_DURATION_MS
  ) {
    return null;
  }
  const normalizedTtft =
    typeof ttftMs === "number" && Number.isFinite(ttftMs) && ttftMs >= 0 ? ttftMs : null;
  if (normalizedTtft !== null && durationMs > normalizedTtft) {
    const postTtftMs = durationMs - normalizedTtft;
    if (postTtftMs >= MIN_POST_TTFT_DECODE_MS) {
      const postTtftTps = outputTokens / (postTtftMs / 1000);
      if (Number.isFinite(postTtftTps) && postTtftTps <= MAX_POST_TTFT_TPS) {
        return Math.round(postTtftTps * 100) / 100;
      }
    }
  }
  const totalTps = outputTokens / (durationMs / 1000);
  if (!Number.isFinite(totalTps) || totalTps <= 0 || totalTps > MAX_POST_TTFT_TPS) return null;
  return Math.round(totalTps * 100) / 100;
}

function readOptionalTiming(
  record: UsageRecord,
  explicit?: UsageRecordTiming,
): {
  readonly ttftMs: number | null;
  readonly decodeMs: number | null;
  readonly durationMs: number | null;
  readonly durationIncludesNonDecode: boolean;
} {
  const extended = record as UsageRecord & UsageRecordTiming;
  const rawTtft = explicit?.ttftMs ?? extended.ttftMs;
  const rawDecode = explicit?.decodeMs ?? extended.decodeMs;
  const rawDuration = explicit?.durationMs ?? extended.durationMs;
  const durationMs =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.round(rawDuration * 100) / 100
      : null;
  const decodeMs =
    typeof rawDecode === "number" && Number.isFinite(rawDecode) && rawDecode > 0
      ? Math.round(rawDecode * 100) / 100
      : null;
  const rawNormalizedTtft =
    typeof rawTtft === "number" && Number.isFinite(rawTtft) && rawTtft >= 0
      ? Math.round(rawTtft * 100) / 100
      : null;
  const ttftMs =
    rawNormalizedTtft === null
      ? null
      : durationMs === null
        ? rawNormalizedTtft
        : Math.min(rawNormalizedTtft, durationMs);
  const durationIncludesNonDecode =
    explicit?.durationIncludesNonDecode === true || extended.durationIncludesNonDecode === true;
  return { ttftMs, decodeMs, durationMs, durationIncludesNonDecode };
}

export function buildUsageCallLog(input: {
  readonly record: UsageRecord;
  readonly id: string;
  readonly costUsd: number;
  readonly timing?: UsageRecordTiming | undefined;
  readonly resolvedThreadId?: string | undefined;
}): UsageCallLog {
  const { record, id, costUsd, timing, resolvedThreadId } = input;
  const { ttftMs, decodeMs, durationMs, durationIncludesNonDecode } = readOptionalTiming(
    record,
    timing,
  );
  const inputTokens = Math.max(0, Math.trunc(record.totals.uncachedInputTokens));
  const cachedInputTokens = Math.max(0, Math.trunc(record.totals.cachedInputTokens));
  const cacheCreationTokens = Math.max(0, Math.trunc(record.totals.cacheCreationTokens));
  const outputTokens = Math.max(0, Math.trunc(record.totals.outputTokens));
  const reasoningTokens = Math.max(0, Math.trunc(record.totals.reasoningTokens));
  const tps = computeUsageOutputTps(outputTokens, durationMs, ttftMs, decodeMs, {
    allowDurationFallback: !durationIncludesNonDecode,
  });
  const cacheHitRate = computeUsageCacheHitRate(
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
  );
  const threadId = resolvedThreadId?.trim() || record.sessionId.trim();
  const providerInstanceId = (
    record as UsageRecord & { readonly providerInstanceId?: string | null }
  ).providerInstanceId?.trim();
  return {
    id,
    timestamp: new Date(record.timestampMs).toISOString(),
    provider: record.provider,
    model: record.model,
    ...(providerInstanceId && providerInstanceId.length > 0 ? { providerInstanceId } : {}),
    ...(threadId.length > 0 ? { threadId } : {}),
    ttftMs,
    decodeMs,
    durationMs,
    tps,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    cacheHitRate,
    costUsd: roundUsd(costUsd),
    speed: record.speed,
  };
}

// en-CA gives ISO-ordered parts in the requested zone; Date getters are host-local.
function makeDayFormatter(timeZone: string): (timestampMs: number) => string {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  // Cache quarter-hour slots to avoid per-record Intl calls; fixed-offset midnight can split slots and needs exact formatting.
  const days = new Map<number, string | null>();
  return (timestampMs) => {
    const slot = Math.floor(timestampMs / QUARTER_HOUR_MS);
    let day = days.get(slot);
    if (day === undefined) {
      const first = format.format(new Date(slot * QUARTER_HOUR_MS));
      const last = format.format(new Date((slot + 1) * QUARTER_HOUR_MS - 1));
      day = first === last ? first : null;
      days.set(slot, day);
    }
    return day ?? format.format(new Date(timestampMs));
  };
}

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface MutableCategoryCost {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

interface MutableBucket {
  totals: { -readonly [K in keyof UsageTokenTotals]: number };
  costUsd: number;
  cacheSavingsUsd: number;
  categoryCostUsd: MutableCategoryCost | null;
  fastCostUsd: number;
  ultrafastCostUsd: number;
  speedPremiumUsd: number;
  records: number;
  unpricedRecords: number;
  unpricedTokens: number;
  providerReportedRecords: number;
  sessions: Set<string>;
}

export interface AggregateOptions {
  readonly timeZone: string;
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly rates: RateTable;
  readonly priceOverrides?: RateTable;
  readonly modelAliases?: ReadonlyMap<string, string>;
  readonly rateModel?: (provider: UsageRecord["provider"], model: string) => string | undefined;
  /** Optional secondary catalog display-name resolver (`provider`, `model` -> e.g. `GLM5.4-Max · 付费组`). */
  readonly catalogDisplayName?: (
    provider: UsageRecord["provider"],
    model: string,
  ) => string | undefined;
  readonly modelFilter?: UsageModelFilter;
  readonly resolution?: UsageResolution;
  readonly sinceTimeMs?: number;
  readonly untilTimeMs?: number;
  /** Maximum number of newest call-level entries returned in `callLogs` (defaults to 500; 0 disables). */
  readonly maxCallLogs?: number;
}

export function resolveModelAliases(
  aliases: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const models = Object.keys(aliases);
  const memo = new Map<string, string | null>();
  for (const model of models) {
    if (memo.has(model)) continue;
    const path: string[] = [];
    let target = model;
    while (Object.hasOwn(aliases, target) && !memo.has(target)) {
      path.push(target);
      // Null marks both the active walk and paths that end in a cycle.
      memo.set(target, null);
      target = aliases[target]!;
    }
    const terminal = Object.hasOwn(aliases, target) ? (memo.get(target) ?? null) : target;
    for (const alias of path) memo.set(alias, terminal);
  }

  const resolved = new Map<string, string>();
  for (const model of models) {
    const target = memo.get(model);
    if (target !== null && target !== undefined) resolved.set(model, target);
  }
  return resolved;
}

/** Matches original IDs, so an alias cannot pull excluded usage into a kept model. */
function keepsUsageRecord(filter: UsageModelFilter | undefined, record: UsageRecord): boolean {
  if (filter === undefined) return true;
  const model = record.model.trim();
  const matches = (selector: UsageModelSelector) =>
    selector.model === model &&
    (selector.provider === undefined || selector.provider === record.provider);
  return (filter.include?.some(matches) ?? true) && !(filter.exclude?.some(matches) ?? false);
}

const selectorKey = (selector: UsageModelSelector) =>
  JSON.stringify([selector.provider ?? null, selector.model]);

const canonicalSelectors = (selectors: readonly UsageModelSelector[]) =>
  [...new Map(selectors.map((selector) => [selectorKey(selector), selector]))]
    // Code-unit order, so servers in different locales echo the same form.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, selector]) => selector);

/** Equal filters get one form, so they share scans and clients can compare echoed filters. */
export function canonicalModelFilter(
  filter: UsageModelFilter | undefined,
): UsageModelFilter | undefined {
  if (filter === undefined) return undefined;
  const exclude = filter.exclude?.length ? canonicalSelectors(filter.exclude) : undefined;
  if (filter.include === undefined && exclude === undefined) return undefined;
  return {
    ...(filter.include === undefined ? {} : { include: canonicalSelectors(filter.include) }),
    ...(exclude === undefined ? {} : { exclude }),
  };
}

export interface AggregateResult {
  readonly buckets: readonly UsageBucket[];
  readonly callLogs: readonly UsageCallLog[];
  readonly duplicatesDropped: number;
  readonly outOfWindow: number;
}

/**
 * Partial copies share a billed message's key: keep each token channel's maximum and the larger
 * reported cost, and the first copy's time, model, session and speed so it stays in its bucket.
 */
export function mergeUsageCopies(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  const ttftMs =
    held.ttftMs === undefined
      ? copy.ttftMs
      : copy.ttftMs === undefined
        ? held.ttftMs
        : Math.min(held.ttftMs, copy.ttftMs);
  const decodeMs =
    held.decodeMs === undefined
      ? copy.decodeMs
      : copy.decodeMs === undefined
        ? held.decodeMs
        : Math.max(held.decodeMs, copy.decodeMs);
  const durationMs =
    held.durationMs === undefined
      ? copy.durationMs
      : copy.durationMs === undefined
        ? held.durationMs
        : Math.max(held.durationMs, copy.durationMs);
  if (
    b.uncachedInputTokens <= a.uncachedInputTokens &&
    b.cachedInputTokens <= a.cachedInputTokens &&
    b.cacheCreationTokens <= a.cacheCreationTokens &&
    b.outputTokens <= a.outputTokens &&
    b.reasoningTokens <= a.reasoningTokens &&
    (copy.cacheCreation1hTokens ?? 0) <= (held.cacheCreation1hTokens ?? 0) &&
    reportedCostUsd === held.reportedCostUsd &&
    ttftMs === held.ttftMs &&
    decodeMs === held.decodeMs &&
    durationMs === held.durationMs
  ) {
    return held;
  }
  const cacheCreation1hTokens = Math.max(
    held.cacheCreation1hTokens ?? 0,
    copy.cacheCreation1hTokens ?? 0,
  );
  return {
    ...held,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(decodeMs !== undefined ? { decodeMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

/**
 * Grok reports each turn once, complete, so real copies are equal. A larger one is a deleted
 * transcript's pre-v17 maximum over turns that shared a prompt id, whichever source it came from.
 */
function smallestGrokCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.min(held.reportedCostUsd, copy.reportedCostUsd);
  const ttftMs = held.ttftMs ?? copy.ttftMs;
  const decodeMs = held.decodeMs ?? copy.decodeMs;
  const durationMs = held.durationMs ?? copy.durationMs;
  return {
    ...held,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(decodeMs !== undefined ? { decodeMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    totals: {
      uncachedInputTokens: Math.min(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.min(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.min(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.min(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.min(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

interface Contribution {
  record: UsageRecord;
  timing: UsageRecordTiming | undefined;
  /** Null when the first copy fell outside the window. */
  readonly bucket: MutableBucket | null;
}

interface PendingCallLogCandidate {
  readonly timestampMs: number;
  readonly seq: number;
  readonly record: UsageRecord;
  readonly costUsd: number;
  readonly timing: UsageRecordTiming | undefined;
  entry?: UsageCallLog;
}

function mergeRecordTiming(
  held: UsageRecordTiming | undefined,
  incoming: UsageRecordTiming | undefined,
): UsageRecordTiming | undefined {
  if (incoming === undefined) return held;
  if (held === undefined) return incoming;
  return {
    ttftMs: held.ttftMs ?? incoming.ttftMs,
    decodeMs: held.decodeMs ?? incoming.decodeMs,
    durationMs: held.durationMs ?? incoming.durationMs,
    durationIncludesNonDecode:
      held.durationIncludesNonDecode === true && incoming.durationIncludesNonDecode === true
        ? true
        : undefined,
  };
}

/** Deduplicates across the whole scan; Claude copies records into resumed/forked transcripts. */
export class UsageAggregator {
  readonly #buckets = new Map<string, MutableBucket>();
  readonly #seen = new Map<string, Contribution>();
  readonly #sessionThreadIds = new Map<string, string>();
  readonly #callLogCandidates: PendingCallLogCandidate[] = [];
  readonly #callLogOccurrences = new Map<string, number>();
  readonly #maxCallLogs: number;
  #callLogSeq = 0;
  #candidatesMonotonicAsc = true;
  #lastCandidateTimestampMs = -Infinity;
  #minKeptCallLogTimestampMs = -Infinity;
  readonly #toDay: (timestampMs: number) => string;
  readonly #hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null;
  readonly #options: AggregateOptions;
  #lastBucket: {
    readonly day: string;
    readonly hourIndex: number;
    readonly provider: string;
    readonly model: string;
    readonly source: string;
    readonly bucket: MutableBucket;
  } | null = null;
  readonly #pricingOut: MutablePricingOutput = {
    costUsd: 0,
    costSource: "unpriced",
    hasCategoryCost: false,
    inputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    outputCost: 0,
    speedPremiumUsd: 0,
    cacheSavingsUsd: 0,
  };
  #duplicatesDropped = 0;
  #outOfWindow = 0;

  constructor(options: AggregateOptions) {
    this.#options = options;
    this.#maxCallLogs = Math.max(0, Math.trunc(options.maxCallLogs ?? DEFAULT_MAX_USAGE_CALL_LOGS));
    this.#toDay = makeDayFormatter(options.timeZone);
    if (options.resolution === "hour") {
      if (options.sinceTimeMs === undefined || options.untilTimeMs === undefined) {
        throw new Error("Hourly usage aggregation requires exact time bounds");
      }
      this.#hourlyWindow = {
        sinceTimeMs: options.sinceTimeMs,
        untilTimeMs: options.untilTimeMs,
      };
    } else {
      this.#hourlyWindow = null;
    }
  }

  add(input: UsageRecord, sourcePath?: string, timing?: UsageRecordTiming): boolean {
    if (!keepsUsageRecord(this.#options.modelFilter, input)) return false;
    const record = this.#mapModel(input);
    if (record.dedupeKey !== null) {
      const held = this.#seen.get(record.dedupeKey);
      if (held !== undefined) {
        this.#duplicatesDropped += 1;
        if (held.bucket !== null) {
          held.record =
            record.provider === "grok"
              ? smallestGrokCopy(held.record, record)
              : mergeUsageCopies(held.record, record);
          held.timing = mergeRecordTiming(held.timing, timing);
        }
        return false;
      }
    }

    const bucket = this.#placeInWindow(record, sourcePath ?? "");
    if (record.dedupeKey !== null) this.#seen.set(record.dedupeKey, { record, timing, bucket });
    if (bucket === null) {
      this.#outOfWindow += 1;
      return false;
    }
    // Keyed usage is counted in finish(), once all its copies are merged.
    if (record.dedupeKey === null) this.#accumulate(bucket, record, timing);
    if (record.sessionId.length > 0) bucket.sessions.add(record.sessionId);
    return true;
  }

  #placeInWindow(record: UsageRecord, source: string): MutableBucket | null {
    if (
      this.#hourlyWindow !== null &&
      (record.timestampMs < this.#hourlyWindow.sinceTimeMs ||
        record.timestampMs >= this.#hourlyWindow.untilTimeMs)
    ) {
      return null;
    }

    const day = this.#toDay(record.timestampMs);
    if (
      this.#hourlyWindow === null &&
      (day < this.#options.sinceDay || day > this.#options.untilDay)
    ) {
      return null;
    }

    const hourIndex =
      this.#hourlyWindow === null
        ? -1
        : Math.floor((record.timestampMs - this.#hourlyWindow.sinceTimeMs) / HOUR_MS);
    return this.#bucketFor(day, hourIndex, record.provider, record.model, source);
  }

  #callLogId(record: UsageRecord): string {
    const dedupe = record.dedupeKey?.trim();
    const base =
      dedupe && dedupe.length > 0
        ? `${record.provider}:${dedupe}`
        : `${record.provider}:${record.sessionId.trim() || "-"}:${record.timestampMs}:${record.model}:${record.totals.uncachedInputTokens}:${record.totals.cachedInputTokens}:${record.totals.cacheCreationTokens}:${record.totals.outputTokens}`;
    const occurrence = (this.#callLogOccurrences.get(base) ?? 0) + 1;
    this.#callLogOccurrences.set(base, occurrence);
    return occurrence === 1 ? base : `${base}#${occurrence}`;
  }

  /**
   * Associates a provider-native `sessionId` with its canonical Prismux `threadId` so
   * `callLogs` align with live desktop threads (enabling Cache Radar thread navigation & live breakdown).
   */
  registerSessionThreadId(
    provider: UsageRecord["provider"],
    sessionId: string,
    threadId: string | null | undefined,
  ): void {
    const cleanSession = sessionId.trim();
    const cleanThread = threadId?.trim() ?? "";
    if (cleanSession.length === 0 || cleanThread.length === 0) return;
    this.#sessionThreadIds.set(`${provider}\0${cleanSession}`, cleanThread);
  }

  #resolveCallLogThreadId(record: UsageRecord): string | undefined {
    const sessionId = record.sessionId.trim();
    if (sessionId.length === 0) return undefined;
    return this.#sessionThreadIds.get(`${record.provider}\0${sessionId}`) ?? sessionId;
  }

  #materializeCandidate(candidate: PendingCallLogCandidate): UsageCallLog {
    const resolvedThreadId = this.#resolveCallLogThreadId(candidate.record);
    if (candidate.entry === undefined) {
      candidate.entry = buildUsageCallLog({
        record: candidate.record,
        id: this.#callLogId(candidate.record),
        costUsd: candidate.costUsd,
        timing: candidate.timing,
        resolvedThreadId,
      });
    } else if (
      resolvedThreadId !== undefined &&
      resolvedThreadId.length > 0 &&
      candidate.entry.threadId !== resolvedThreadId
    ) {
      candidate.entry = {
        ...candidate.entry,
        threadId: resolvedThreadId,
      };
    }
    return candidate.entry;
  }

  #trimTieFlood(): void {
    // Pathological case: >4K candidates tied at the exact cutoff timestamp; resolve via materialized IDs.
    if (!this.#candidatesMonotonicAsc) {
      this.#callLogCandidates.sort((a, b) => a.seq - b.seq);
    }
    for (let i = 0; i < this.#callLogCandidates.length; i += 1) {
      this.#materializeCandidate(this.#callLogCandidates[i]!);
    }
    this.#callLogCandidates.sort(
      (a, b) => b.timestampMs - a.timestampMs || a.entry!.id.localeCompare(b.entry!.id),
    );
    if (this.#callLogCandidates.length > this.#maxCallLogs) {
      this.#callLogCandidates.length = this.#maxCallLogs;
    }
    this.#candidatesMonotonicAsc = false;
    if (this.#callLogCandidates.length === this.#maxCallLogs && this.#maxCallLogs > 0) {
      this.#minKeptCallLogTimestampMs = this.#callLogCandidates[this.#maxCallLogs - 1]!.timestampMs;
    }
  }

  #pruneCallLogCandidates(finalPass: boolean): void {
    const n = this.#callLogCandidates.length;
    if (n <= this.#maxCallLogs || this.#maxCallLogs === 0) return;

    if (this.#candidatesMonotonicAsc) {
      const cutoffTs = this.#callLogCandidates[n - this.#maxCallLogs]!.timestampMs;
      let keepFrom = n - this.#maxCallLogs;
      while (keepFrom > 0 && this.#callLogCandidates[keepFrom - 1]!.timestampMs >= cutoffTs) {
        keepFrom -= 1;
      }
      if (keepFrom > 0) {
        this.#callLogCandidates.splice(0, keepFrom);
        this.#minKeptCallLogTimestampMs = cutoffTs;
        return;
      }
      if (!finalPass) {
        this.#trimTieFlood();
      }
      return;
    }

    this.#callLogCandidates.sort((a, b) => b.timestampMs - a.timestampMs || a.seq - b.seq);
    const cutoffTs = this.#callLogCandidates[this.#maxCallLogs - 1]!.timestampMs;
    let keepEnd = this.#maxCallLogs;
    while (
      keepEnd < this.#callLogCandidates.length &&
      this.#callLogCandidates[keepEnd]!.timestampMs >= cutoffTs
    ) {
      keepEnd += 1;
    }
    this.#callLogCandidates.length = keepEnd;
    this.#minKeptCallLogTimestampMs = cutoffTs;
    if (!finalPass && keepEnd > this.#maxCallLogs * 4) {
      this.#trimTieFlood();
    }
  }

  #finalizeCallLogs(): UsageCallLog[] {
    if (this.#callLogCandidates.length === 0 || this.#maxCallLogs === 0) return [];
    this.#pruneCallLogCandidates(true);
    if (!this.#candidatesMonotonicAsc) {
      this.#callLogCandidates.sort((a, b) => a.seq - b.seq);
    }
    for (let i = 0; i < this.#callLogCandidates.length; i += 1) {
      this.#materializeCandidate(this.#callLogCandidates[i]!);
    }
    this.#callLogCandidates.sort(
      (a, b) => b.timestampMs - a.timestampMs || a.entry!.id.localeCompare(b.entry!.id),
    );
    const limit = Math.min(this.#callLogCandidates.length, this.#maxCallLogs);
    const result = new Array<UsageCallLog>(limit);
    for (let i = 0; i < limit; i += 1) {
      result[i] = this.#callLogCandidates[i]!.entry!;
    }
    return result;
  }

  #accumulate(bucket: MutableBucket, record: UsageRecord, timing?: UsageRecordTiming): void {
    const inlineCatalogName = (record as UsageRecord & { readonly catalogDisplayName?: string })
      .catalogDisplayName;
    const fallbackCatalogName =
      inlineCatalogName === undefined
        ? this.#options.catalogDisplayName?.(record.provider, record.model)
        : undefined;
    const priced = this.#pricingOut;
    priceUsageInto(
      this.#options.rates,
      record,
      priced,
      this.#options.priceOverrides,
      fallbackCatalogName,
    );

    const totals = bucket.totals;
    totals.uncachedInputTokens += record.totals.uncachedInputTokens;
    totals.cachedInputTokens += record.totals.cachedInputTokens;
    totals.cacheCreationTokens += record.totals.cacheCreationTokens;
    totals.outputTokens += record.totals.outputTokens;
    totals.reasoningTokens += record.totals.reasoningTokens;
    bucket.costUsd += priced.costUsd;
    if (priced.hasCategoryCost) {
      const sum = bucket.categoryCostUsd;
      if (sum === null) {
        bucket.categoryCostUsd = {
          input: priced.inputCost,
          cacheRead: priced.cacheReadCost,
          cacheWrite: priced.cacheWriteCost,
          output: priced.outputCost,
        };
      } else {
        sum.input += priced.inputCost;
        sum.cacheRead += priced.cacheReadCost;
        sum.cacheWrite += priced.cacheWriteCost;
        sum.output += priced.outputCost;
      }
    }
    if (record.speed === "fast") bucket.fastCostUsd += priced.costUsd;
    if (record.speed === "ultrafast") bucket.ultrafastCostUsd += priced.costUsd;
    bucket.speedPremiumUsd += priced.speedPremiumUsd;
    bucket.cacheSavingsUsd += priced.cacheSavingsUsd;
    bucket.records += 1;
    if (priced.costSource === "unpriced") {
      bucket.unpricedRecords += 1;
      bucket.unpricedTokens +=
        record.totals.uncachedInputTokens +
        record.totals.cachedInputTokens +
        record.totals.cacheCreationTokens +
        record.totals.outputTokens;
    }
    if (priced.costSource === "providerReported") bucket.providerReportedRecords += 1;

    if (this.#maxCallLogs > 0 && record.timestampMs >= this.#minKeptCallLogTimestampMs) {
      if (record.timestampMs < this.#lastCandidateTimestampMs) {
        this.#candidatesMonotonicAsc = false;
      }
      this.#lastCandidateTimestampMs = record.timestampMs;
      this.#callLogCandidates.push({
        timestampMs: record.timestampMs,
        seq: this.#callLogSeq++,
        record,
        costUsd: priced.costUsd,
        timing,
      });
      if (this.#callLogCandidates.length > this.#maxCallLogs * 4) {
        this.#pruneCallLogCandidates(false);
      }
    }
  }

  // Aliases use the target's rate. Only an unpriced target goes through the provider's own rate naming.
  #mapModel(record: UsageRecord): UsageRecord {
    const model = this.#options.modelAliases?.get(record.model);
    if (model === undefined) return record;
    const { rateModel: _rateModel, ...rest } = record;
    const rateModel =
      lookupRate(this.#options.rates, model) === null
        ? this.#options.rateModel?.(record.provider, model)
        : undefined;
    return rateModel === undefined ? { ...rest, model } : { ...rest, model, rateModel };
  }

  // Time-ordered records usually reuse the previous bucket; avoid rebuilding its key.
  #bucketFor(
    day: string,
    hourIndex: number,
    provider: string,
    model: string,
    source: string,
  ): MutableBucket {
    const last = this.#lastBucket;
    if (
      last !== null &&
      last.day === day &&
      last.hourIndex === hourIndex &&
      last.provider === provider &&
      last.model === model &&
      last.source === source
    ) {
      return last.bucket;
    }
    const window = this.#hourlyWindow;
    const hourStart =
      window === null ? "" : new Date(window.sinceTimeMs + hourIndex * HOUR_MS).toISOString();
    const key = `${day}\u0000${hourStart}\u0000${provider}\u0000${model}\u0000${source}`;
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        totals: { ...EMPTY_TOTALS },
        costUsd: 0,
        cacheSavingsUsd: 0,
        categoryCostUsd: null,
        fastCostUsd: 0,
        ultrafastCostUsd: 0,
        speedPremiumUsd: 0,
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
        providerReportedRecords: 0,
        sessions: new Set<string>(),
      };
      this.#buckets.set(key, bucket);
    }
    this.#lastBucket = { day, hourIndex, provider, model, source, bucket };
    return bucket;
  }

  finish(): AggregateResult {
    for (const { record, timing, bucket } of this.#seen.values()) {
      if (bucket !== null) this.#accumulate(bucket, record, timing);
    }
    this.#seen.clear();
    const callLogs = this.#finalizeCallLogs();
    const buckets: UsageBucket[] = [];
    for (const [key, bucket] of this.#buckets) {
      const [day = "", hourStart = "", provider = "", model = "", sourcePath = ""] =
        key.split("\u0000");
      const category = bucket.categoryCostUsd;
      const fastCostUsd = roundUsd(bucket.fastCostUsd);
      const ultrafastCostUsd = roundUsd(bucket.ultrafastCostUsd);
      const speedPremiumUsd = roundUsd(bucket.speedPremiumUsd);
      buckets.push({
        day: day as UsageDay,
        ...(hourStart === "" ? {} : { hourStart }),
        provider: provider as UsageBucket["provider"],
        model,
        ...(sourcePath === "" ? {} : { sourcePath }),
        totals: { ...bucket.totals },
        costUsd: bucket.costUsd,
        cacheSavingsUsd: bucket.cacheSavingsUsd,
        ...(category === null
          ? {}
          : {
              categoryCostUsd: {
                input: roundUsd(category.input),
                cacheRead: roundUsd(category.cacheRead),
                cacheWrite: roundUsd(category.cacheWrite),
                output: roundUsd(category.output),
              },
            }),
        ...(fastCostUsd === 0 ? {} : { fastCostUsd }),
        ...(ultrafastCostUsd === 0 ? {} : { ultrafastCostUsd }),
        ...(speedPremiumUsd === 0 ? {} : { speedPremiumUsd }),
        costSource: resolveCostSource(bucket),
        records: bucket.records,
        unpricedRecords: bucket.unpricedRecords,
        unpricedTokens: bucket.unpricedTokens,
        sessions: bucket.sessions.size,
      });
    }
    buckets.sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        (a.hourStart ?? "").localeCompare(b.hourStart ?? "") ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );

    return {
      buckets,
      callLogs,
      duplicatesDropped: this.#duplicatesDropped,
      outOfWindow: this.#outOfWindow,
    };
  }
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function resolveCostSource(bucket: MutableBucket): UsageBucket["costSource"] {
  if (bucket.unpricedRecords === bucket.records) return "unpriced";
  if (bucket.providerReportedRecords === bucket.records) return "providerReported";
  return "modelPriced";
}
