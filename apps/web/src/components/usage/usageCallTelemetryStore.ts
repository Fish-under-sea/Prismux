import { useSyncExternalStore } from "react";

import { appBlobStorage, type BlobStorage } from "../../lib/blobStorage";
import { createSafeStorageAdapter } from "../../lib/storageFacade";
import { getDisplayModelName, type ModelEsque } from "../chat/providerIconUtils";

// oxlint-disable-next-line prismux/no-em-dash-copy -- tabular empty-metric placeholder for unmeasured numbers
const EMPTY_METRIC_DASH = "—";

export const MAX_USAGE_CALL_LOGS = 500;
export const USAGE_CALL_LOCAL_SNAPSHOT_MAX_ENTRIES = 100;
export const USAGE_CALL_LOCAL_SNAPSHOT_MAX_BYTES = 64 * 1024;
export const MAX_LIVE_TELEMETRY_THREADS = 50;
export const USAGE_CALL_PERSIST_DEBOUNCE_MS = 1_000;
export const USAGE_CALL_TELEMETRY_STORAGE_KEY = "prismux.usage.callTelemetry.v1";
export const USAGE_CALL_TELEMETRY_BLOB_KEY = "usage-telemetry:call-logs:v1";
const USAGE_CALL_TELEMETRY_BLOB_NAMESPACE = "usage-telemetry";

export type UsageCallStatus = "completed" | "streaming" | "interrupted" | "error";

export interface UsageCallLogRecord {
  readonly id: string;
  /** Epoch milliseconds when the model call started (or completed when transcript has a single timestamp). */
  readonly timestamp: number;
  readonly provider: string;
  readonly providerInstanceId?: string | undefined;
  readonly model: string;
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  /** Real time-to-first-token in milliseconds, or null when unavailable. */
  readonly ttftMs: number | null;
  /** Real post-TTFT decode duration in milliseconds, or null when unavailable. */
  readonly decodeMs?: number | null | undefined;
  /** Real total call duration in milliseconds, or null when unavailable. */
  readonly durationMs: number | null;
  /** Real output generation throughput in tokens/second, or null when unavailable. */
  readonly tps: number | null;
  /** Uncached prompt input tokens. */
  readonly inputTokens: number;
  /** Cached prompt read tokens. */
  readonly cachedInputTokens: number;
  /** Prompt cache creation / write tokens. */
  readonly cacheCreationTokens: number;
  /** Generated output tokens (including reasoning subset when reported). */
  readonly outputTokens: number;
  /** Optional reasoning / thinking output tokens subset of `outputTokens`. */
  readonly reasoningTokens?: number | undefined;
  /** Total processed tokens for this call. */
  readonly totalTokens: number;
  /** Actual cache hit rate in [0, 1], or null when no input tokens were processed. */
  readonly cacheHitRate: number | null;
  /** Optional context occupancy percentage (0..100+), or null when unknown. */
  readonly contextPercent?: number | null | undefined;
  readonly status: UsageCallStatus;
  readonly source: "live" | "backend";
}

/** Shape compatible with Spec 4B backend `callLogs` entries from UsageService. */
export interface BackendUsageCallLogLike {
  readonly id: string;
  readonly timestamp: number | string;
  readonly provider: string;
  readonly providerInstanceId?: string | null | undefined;
  readonly model: string;
  readonly threadId?: string | null | undefined;
  readonly turnId?: string | null | undefined;
  readonly ttftMs?: number | null | undefined;
  readonly ttft_ms?: number | null | undefined;
  readonly decodeMs?: number | null | undefined;
  readonly decode_ms?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly duration_ms?: number | null | undefined;
  readonly tps?: number | null | undefined;
  readonly tokensPerSecond?: number | null | undefined;
  readonly tokens_per_second?: number | null | undefined;
  readonly inputTokens?: number | null | undefined;
  readonly uncachedInputTokens?: number | null | undefined;
  readonly cachedInputTokens?: number | null | undefined;
  readonly cacheCreationTokens?: number | null | undefined;
  readonly cacheWriteTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly reasoningTokens?: number | null | undefined;
  readonly totalTokens?: number | null | undefined;
  readonly cacheHitRate?: number | null | undefined;
  readonly status?: UsageCallStatus | string | undefined;
}

export interface RecordModelCallTelemetryInput {
  readonly id?: string | undefined;
  readonly timestamp?: number | undefined;
  readonly provider: string;
  readonly providerInstanceId?: string | undefined;
  readonly model: string;
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly turnStartedAt?: number | null | undefined;
  readonly firstTokenAt?: number | null | undefined;
  readonly completedAt?: number | null | undefined;
  readonly ttftMs?: number | null | undefined;
  readonly decodeMs?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly tps?: number | null | undefined;
  readonly inputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  /** Alias accepted for convenience alongside `cacheCreationTokens`. */
  readonly cacheWriteTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly totalTokens?: number | undefined;
  readonly cacheHitRate?: number | null | undefined;
  readonly contextPercent?: number | null | undefined;
  readonly status?: UsageCallStatus | undefined;
}

export interface SessionLiveTelemetrySnapshot {
  readonly threadId: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly active: boolean;
  readonly turnStartedAt: number | null;
  readonly firstTokenAt: number | null;
  readonly ttftMs: number | null;
  readonly tps: number | null;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number | undefined;
  readonly totalTokens: number;
  /** Real cumulative tokens in this thread across recorded turns plus active in-flight turn. */
  readonly sessionTotalTokens: number;
  /** Actual cache hit rate in [0, 1] across this turn/session, or null when unmeasured. */
  readonly cacheHitRate: number | null;
  /** Context occupancy percentage (0..100+, may exceed 100), or null when unknown. */
  readonly contextPercent: number | null;
  readonly updatedAt: number;
}

export interface SessionLiveTelemetryPatch {
  readonly provider?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly active?: boolean | undefined;
  readonly turnStartedAt?: number | null | undefined;
  readonly firstTokenAt?: number | null | undefined;
  readonly ttftMs?: number | null | undefined;
  readonly tps?: number | null | undefined;
  readonly inputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly totalTokens?: number | undefined;
  readonly sessionTotalTokens?: number | undefined;
  readonly cacheHitRate?: number | null | undefined;
  readonly contextPercent?: number | null | undefined;
}

export interface UsageCallSummaryMetrics {
  readonly callCount: number;
  readonly ttftSampleCount: number;
  readonly avgTtftMs: number | null;
  readonly tpsSampleCount: number;
  readonly avgTps: number | null;
  readonly totalInputTokens: number;
  readonly totalCachedInputTokens: number;
  readonly totalCacheCreationTokens: number;
  readonly totalOutputTokens: number;
  readonly cacheHitRate: number | null;
}

function nonNegativeFinite(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function positiveOrZeroNullable(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function positiveNullable(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/**
 * Physical timing invariant: TTFT can never exceed total call duration (`ttftMs <= durationMs`).
 * Whenever both `ttftMs` and `durationMs` are known non-negative finite numbers and
 * `ttftMs > durationMs`, clamps `ttftMs` to `durationMs`.
 */
export function clampTtftToDuration(
  ttftMs: number | null | undefined,
  durationMs: number | null | undefined,
): number | null {
  const ttft = positiveOrZeroNullable(ttftMs);
  if (ttft === null) return null;
  const dur = positiveOrZeroNullable(durationMs);
  if (dur === null) return ttft;
  return Math.min(ttft, dur);
}

export interface UsageModelCatalogProviderLike {
  readonly models: ReadonlyArray<ModelEsque>;
  readonly driver?: string | undefined;
  readonly driverKind?: string | undefined;
  readonly instanceId?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly displayName?: string | undefined;
}

function parseUsageModelTuple(raw: string): readonly [string, string] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length >= 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      const route = parsed[0].trim();
      const slug = parsed[1].trim();
      if (slug.length > 0) {
        return [route, slug];
      }
      if (route.length > 0) {
        return [route, route];
      }
    }
  } catch {
    // Ignore malformed JSON-like strings and fall back to the original string.
  }
  return null;
}

function formatUnwrappedTupleFallback(route: string, slug: string): string {
  if (
    !slug.includes("/") &&
    !slug.includes("-") &&
    !/\d/.test(slug) &&
    route.length > 0 &&
    route.toLowerCase() !== slug.toLowerCase()
  ) {
    return `${route}/${slug}`;
  }
  return slug;
}

/**
 * Unwraps ACP tuple-encoded model slugs (e.g. `["magpie","group/deepseek"]` → `group/deepseek`)
 * into a clean readable slug without JSON brackets or quotes.
 */
export function unwrapUsageModelSlug(rawModel: string): string {
  const trimmed = (rawModel ?? "").trim();
  if (!trimmed) return "";
  const tuple = parseUsageModelTuple(trimmed);
  if (!tuple) return trimmed;
  return formatUnwrappedTupleFallback(tuple[0], tuple[1]);
}

function matchesPreferredProvider(
  entry: UsageModelCatalogProviderLike,
  preferredLower: string | null,
): boolean {
  if (!preferredLower) return false;
  const candidates = [entry.driver, entry.driverKind, entry.instanceId, entry.acpRegistryAgentId];
  for (const candidate of candidates) {
    if (candidate && candidate.trim().toLowerCase() === preferredLower) {
      return true;
    }
  }
  if (
    preferredLower === "dsh" &&
    (entry.acpRegistryAgentId?.trim().toLowerCase() === "dsh" ||
      entry.instanceId?.trim().toLowerCase().includes("dsh") ||
      entry.displayName?.trim().toLowerCase().includes("deepseek harness"))
  ) {
    return true;
  }
  return false;
}

/**
 * Formats a usage/telemetry model identifier into a clean human-friendly display name:
 * 1. Matches configured provider models by `slug` (raw or unwrapped tuple), `aliases`, or `name`.
 * 2. Safely unwraps JSON 2-element tuple strings like `["magpie","group/deepseek"]` so ugly
 *    JSON brackets/quotes never appear in Call Logs, `/usage`, or composer telemetry popovers.
 */
export function formatUsageModelDisplayName(
  rawModel: string,
  providerEntries?: ReadonlyArray<UsageModelCatalogProviderLike>,
  preferredProvider?: string | null,
): string {
  const trimmed = (rawModel ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "unknown") return "unknown";

  const tuple = parseUsageModelTuple(trimmed);
  const unwrapped = tuple ? tuple[1] : trimmed;
  const fallbackDisplay = tuple ? formatUnwrappedTupleFallback(tuple[0], tuple[1]) : trimmed;

  if (providerEntries && providerEntries.length > 0) {
    const candidateKeys = new Set<string>([
      trimmed.toLowerCase(),
      unwrapped.toLowerCase(),
      fallbackDisplay.toLowerCase(),
    ]);
    const preferredLower = preferredProvider?.trim().toLowerCase() ?? null;
    let fallbackMatch: string | null = null;

    for (const provider of providerEntries) {
      const providerMatches = matchesPreferredProvider(provider, preferredLower);
      for (const model of provider.models) {
        const slugLower = model.slug.trim().toLowerCase();
        const slugTuple = parseUsageModelTuple(model.slug);
        const slugUnwrappedLower = (slugTuple ? slugTuple[1] : model.slug).trim().toLowerCase();
        const nameLower = model.name.trim().toLowerCase();
        const aliasMatch =
          model.aliases?.some((alias) => {
            const aliasTrimmed = alias.trim().toLowerCase();
            const aliasUnwrapped = unwrapUsageModelSlug(alias).toLowerCase();
            return candidateKeys.has(aliasTrimmed) || candidateKeys.has(aliasUnwrapped);
          }) ?? false;

        if (
          !candidateKeys.has(slugLower) &&
          !candidateKeys.has(slugUnwrappedLower) &&
          !aliasMatch &&
          !candidateKeys.has(nameLower)
        ) {
          continue;
        }

        const friendlyRaw = getDisplayModelName(model);
        const friendly = unwrapUsageModelSlug(friendlyRaw) || friendlyRaw;
        if (providerMatches) return friendly;
        if (fallbackMatch === null) fallbackMatch = friendly;
      }
    }

    if (fallbackMatch !== null) return fallbackMatch;
  }

  return fallbackDisplay;
}

function normalizeCacheHitRateValue(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  // Support both 0..1 ratio (canonical) and accidental 0..100 percentage inputs cleanly.
  if (value > 1 && value <= 100) return Math.min(1, value / 100);
  return Math.min(1, value);
}

/**
 * Compute real cache hit rate in `[0, 1]`, or `null` when no input tokens were processed.
 * Cache writes count as misses because full input processing occurred.
 */
export function computeCacheHitRate(
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens = 0,
): number | null {
  const uncached = nonNegativeFinite(uncachedInputTokens);
  const cached = nonNegativeFinite(cachedInputTokens);
  const write = nonNegativeFinite(cacheCreationTokens);
  const totalInput = uncached + cached + write;
  if (totalInput <= 0) return null;
  return Math.min(1, Math.max(0, cached / totalInput));
}

const MIN_USAGE_DURATION_MS = 10;
const MIN_POST_TTFT_DECODE_MS = 50;
export const MAX_POST_TTFT_TPS = 2_000;
const MAX_DECODE_TO_DURATION_RATIO = 1.1;

/**
 * Resolves the guarded generation duration (`ms`) for `outputTokens`: prefers `decodeMs`
 * when `>= 50ms`, within `1.1x` of `durationMs`, and `<= 2,000 tok/s`, then `durationMs - ttftMs`,
 * then full `durationMs` (rejecting implausible micro-burst windows).
 */
export function resolveEffectiveDecodeDurationMs(
  outputTokens: number,
  durationMs: number | null | undefined,
  ttftMs?: number | null | undefined,
  decodeMs?: number | null | undefined,
  options?: { readonly allowDurationFallback?: boolean | undefined },
): number | null {
  const out = nonNegativeFinite(outputTokens);
  if (out <= 0) return null;
  const dur = positiveNullable(durationMs);
  const explicitDecode = positiveNullable(decodeMs);
  if (
    explicitDecode !== null &&
    explicitDecode >= MIN_POST_TTFT_DECODE_MS &&
    (dur === null || explicitDecode <= dur * MAX_DECODE_TO_DURATION_RATIO)
  ) {
    const decodeTps = out / (explicitDecode / 1000);
    if (Number.isFinite(decodeTps) && decodeTps <= MAX_POST_TTFT_TPS) {
      return explicitDecode;
    }
  }
  if (options?.allowDurationFallback === false) return null;
  if (dur === null || dur < MIN_USAGE_DURATION_MS) return null;
  const ttft = positiveOrZeroNullable(ttftMs);
  if (ttft !== null && dur > ttft) {
    const postTtftMs = dur - ttft;
    if (postTtftMs >= MIN_POST_TTFT_DECODE_MS) {
      const postTtftTps = out / (postTtftMs / 1000);
      if (Number.isFinite(postTtftTps) && postTtftTps <= MAX_POST_TTFT_TPS) {
        return postTtftMs;
      }
    }
  }
  const totalTps = out / (dur / 1000);
  if (Number.isFinite(totalTps) && totalTps > 0 && totalTps <= MAX_POST_TTFT_TPS) {
    return dur;
  }
  return null;
}

/**
 * Compute real output generation throughput (`tok/s`), or `null` when real timing or output
 * token count is missing or implies an implausible buffered micro-burst (`> 2,000 tok/s`).
 */
export function computeOutputTps(
  outputTokens: number,
  durationMs: number | null | undefined,
  ttftMs?: number | null | undefined,
  decodeMs?: number | null | undefined,
  options?: { readonly allowDurationFallback?: boolean | undefined },
): number | null {
  const out = nonNegativeFinite(outputTokens);
  const effectiveMs = resolveEffectiveDecodeDurationMs(out, durationMs, ttftMs, decodeMs, options);
  if (effectiveMs === null) return null;
  const tps = out / (effectiveMs / 1000);
  return Number.isFinite(tps) && tps > 0 ? tps : null;
}

/**
 * Accepts an explicit/persisted `tps` only when `<= MAX_POST_TTFT_TPS`; otherwise self-heals
 * by recomputing from real `outputTokens` and guarded timing windows. When `respectExplicitNull`
 * is enabled and `rawTps === null`, honors the authoritative null without inventing a rate.
 */
export function sanitizeOutputTps(
  rawTps: number | null | undefined,
  outputTokens: number,
  durationMs: number | null | undefined,
  ttftMs?: number | null | undefined,
  decodeMs?: number | null | undefined,
  options?: {
    readonly respectExplicitNull?: boolean | undefined;
    readonly allowDurationFallback?: boolean | undefined;
  },
): number | null {
  if (rawTps === null && options?.respectExplicitNull === true) {
    return null;
  }
  const candidate = positiveNullable(rawTps);
  if (candidate !== null && candidate <= MAX_POST_TTFT_TPS) {
    return candidate;
  }
  return computeOutputTps(outputTokens, durationMs, ttftMs, decodeMs, options);
}

export function formatTtft(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return EMPTY_METRIC_DASH;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return EMPTY_METRIC_DASH;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatTps(tps: number | null | undefined): string {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return EMPTY_METRIC_DASH;
  const rounded = tps >= 100 ? Math.round(tps).toString() : tps.toFixed(1);
  return `${rounded} tok/s`;
}

export function formatCacheHitRate(rate: number | null | undefined): string {
  const normalized = normalizeCacheHitRateValue(rate);
  if (normalized === null) return EMPTY_METRIC_DASH;
  const pct = normalized * 100;
  if (pct === 0) return "0%";
  if (pct >= 99.95) return "100%";
  return `${pct >= 10 ? pct.toFixed(1) : pct.toFixed(1)}%`;
}

function normalizeStatus(status: string | undefined): UsageCallStatus {
  if (
    status === "completed" ||
    status === "streaming" ||
    status === "interrupted" ||
    status === "error"
  ) {
    return status;
  }
  return "completed";
}

/**
 * Normalize runtime provider driver ids (e.g. `claudeAgent`) to canonical `UsageProviderKind`
 * keys (`claude`, `codex`, `antigravity`, etc.) so live telemetry and backend transcript
 * `callLogs` deduplicate and share provider filters cleanly.
 */
export function normalizeUsageProviderKey(provider: string | null | undefined): string {
  const trimmed = (provider ?? "").trim();
  if (!trimmed) return "unknown";
  const lowered = trimmed.toLowerCase();
  if (lowered === "claudeagent" || lowered === "claude-agent" || lowered === "claude_agent") {
    return "claude";
  }
  if (
    lowered === "dsh" ||
    lowered === "dsh-acp" ||
    lowered === "dsh_acp" ||
    lowered === "dsh-cli" ||
    lowered === "dsh_cli" ||
    lowered === "deepseek-harness" ||
    lowered === "deepseek_harness" ||
    lowered === "deepseek harness" ||
    lowered === "deepseekharness"
  ) {
    return "dsh";
  }
  if (
    lowered === "acp" ||
    lowered === "acpregistry" ||
    lowered === "acp-registry" ||
    lowered === "acp_registry"
  ) {
    return "acp";
  }
  return trimmed;
}

function parseTimestampMs(raw: number | string | undefined, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function isValidPersistedRecord(value: unknown): value is UsageCallLogRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    r.id.length > 0 &&
    typeof r.timestamp === "number" &&
    Number.isFinite(r.timestamp) &&
    typeof r.provider === "string" &&
    typeof r.model === "string"
  );
}

interface TelemetryStoreState {
  logs: readonly UsageCallLogRecord[];
  liveByThread: Readonly<Record<string, SessionLiveTelemetrySnapshot>>;
}

let hydrated = false;
let seqCounter = 0;
let state: TelemetryStoreState = {
  logs: [],
  liveByThread: {},
};
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function parsePersistedUsageCallLogs(raw: string): readonly UsageCallLogRecord[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: UsageCallLogRecord[] = [];
    for (const item of parsed) {
      if (!isValidPersistedRecord(item)) continue;
      const durationMs = positiveOrZeroNullable(item.durationMs);
      const ttftMs = clampTtftToDuration(item.ttftMs, durationMs);
      const decodeMs = positiveNullable(item.decodeMs);
      const outputTokens = nonNegativeFinite(item.outputTokens);
      const providerInstanceId =
        typeof item.providerInstanceId === "string" && item.providerInstanceId.trim().length > 0
          ? item.providerInstanceId.trim()
          : undefined;
      valid.push({
        id: item.id,
        timestamp: item.timestamp,
        provider: normalizeUsageProviderKey(item.provider),
        ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
        model: unwrapUsageModelSlug(item.model) || item.model,
        threadId: typeof item.threadId === "string" ? item.threadId : undefined,
        turnId: typeof item.turnId === "string" ? item.turnId : undefined,
        ttftMs,
        ...(decodeMs !== null ? { decodeMs } : {}),
        durationMs,
        tps: sanitizeOutputTps(item.tps, outputTokens, durationMs, ttftMs, decodeMs, {
          respectExplicitNull: item.tps === null,
          allowDurationFallback: item.tps !== null,
        }),
        inputTokens: nonNegativeFinite(item.inputTokens),
        cachedInputTokens: nonNegativeFinite(item.cachedInputTokens),
        cacheCreationTokens: nonNegativeFinite(item.cacheCreationTokens),
        outputTokens,
        ...(typeof item.reasoningTokens === "number" &&
        Number.isFinite(item.reasoningTokens) &&
        item.reasoningTokens > 0
          ? { reasoningTokens: nonNegativeFinite(item.reasoningTokens) }
          : {}),
        totalTokens: nonNegativeFinite(item.totalTokens),
        cacheHitRate: normalizeCacheHitRateValue(item.cacheHitRate),
        contextPercent:
          typeof item.contextPercent === "number" && Number.isFinite(item.contextPercent)
            ? item.contextPercent
            : undefined,
        status: normalizeStatus(item.status),
        source: item.source === "backend" ? "backend" : "live",
      });
      if (valid.length >= MAX_USAGE_CALL_LOGS) break;
    }
    return valid;
  } catch {
    return [];
  }
}

function loadFromStorage(): readonly UsageCallLogRecord[] {
  if (typeof globalThis.localStorage === "undefined") return [];
  try {
    const raw = globalThis.localStorage.getItem(USAGE_CALL_TELEMETRY_STORAGE_KEY);
    if (!raw) return [];
    return parsePersistedUsageCallLogs(raw);
  } catch {
    return [];
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPersistLogs: readonly UsageCallLogRecord[] | null = null;
let unloadFlushInstalled = false;
let blobHydrationStarted = false;

function serializeBoundedLocalSnapshot(
  logs: readonly UsageCallLogRecord[],
  maxEntries = USAGE_CALL_LOCAL_SNAPSHOT_MAX_ENTRIES,
  maxBytes = USAGE_CALL_LOCAL_SNAPSHOT_MAX_BYTES,
): string {
  let limit = Math.min(logs.length, maxEntries);
  let serialized = JSON.stringify(logs.slice(0, limit));
  while (serialized.length > maxBytes && limit > 1) {
    limit = Math.max(1, Math.floor(limit * 0.6));
    serialized = JSON.stringify(logs.slice(0, limit));
  }
  return serialized;
}

function writeLogsToStorage(logs: readonly UsageCallLogRecord[]): void {
  const boundedFull = logs.slice(0, MAX_USAGE_CALL_LOGS);
  if (typeof globalThis.localStorage !== "undefined") {
    const safeStorage = createSafeStorageAdapter(globalThis.localStorage, {
      onQuotaExceeded: () => serializeBoundedLocalSnapshot(boundedFull, 25, 16 * 1024),
    });
    safeStorage.setItem(
      USAGE_CALL_TELEMETRY_STORAGE_KEY,
      serializeBoundedLocalSnapshot(boundedFull),
    );
  }
  if (appBlobStorage.isPersistent()) {
    void appBlobStorage.put(USAGE_CALL_TELEMETRY_BLOB_KEY, JSON.stringify(boundedFull), {
      namespace: USAGE_CALL_TELEMETRY_BLOB_NAMESPACE,
      mimeType: "application/json",
    });
  }
}

export async function hydrateUsageCallLogsFromBlobStorage(
  blobStore: BlobStorage = appBlobStorage,
): Promise<readonly UsageCallLogRecord[]> {
  ensureHydrated();
  const raw = await blobStore.getString(USAGE_CALL_TELEMETRY_BLOB_KEY);
  if (!raw) {
    if (state.logs.length > 0) {
      await blobStore.put(
        USAGE_CALL_TELEMETRY_BLOB_KEY,
        JSON.stringify(state.logs.slice(0, MAX_USAGE_CALL_LOGS)),
        {
          namespace: USAGE_CALL_TELEMETRY_BLOB_NAMESPACE,
          mimeType: "application/json",
        },
      );
    }
    return state.logs;
  }
  const fromBlob = parsePersistedUsageCallLogs(raw);
  if (fromBlob.length === 0) {
    return state.logs;
  }
  const byId = new Map<string, UsageCallLogRecord>();
  for (const record of fromBlob) {
    byId.set(record.id, record);
  }
  for (const record of state.logs) {
    byId.set(record.id, record);
  }
  const merged = [...byId.values()]
    .toSorted((left, right) => right.timestamp - left.timestamp)
    .slice(0, MAX_USAGE_CALL_LOGS);
  state = { ...state, logs: merged };
  notifyListeners();
  return merged;
}

/** Immediately flushes any pending debounced `localStorage` persistence write. */
export function flushUsageCallLogsPersistence(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (pendingPersistLogs !== null) {
    const toWrite = pendingPersistLogs;
    pendingPersistLogs = null;
    writeLogsToStorage(toWrite);
  }
}

function ensureUnloadFlushInstalled(): void {
  if (
    unloadFlushInstalled ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  unloadFlushInstalled = true;
  window.addEventListener("pagehide", flushUsageCallLogsPersistence);
  window.addEventListener("beforeunload", flushUsageCallLogsPersistence);
}

function persistLogsDebounced(logs: readonly UsageCallLogRecord[]): void {
  if (typeof globalThis.localStorage === "undefined") return;
  ensureUnloadFlushInstalled();
  pendingPersistLogs = logs;
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const toWrite = pendingPersistLogs;
    pendingPersistLogs = null;
    if (toWrite !== null) {
      writeLogsToStorage(toWrite);
    }
  }, USAGE_CALL_PERSIST_DEBOUNCE_MS);
}

function pruneLiveByThreadLru(
  liveByThread: Readonly<Record<string, SessionLiveTelemetrySnapshot>>,
  keepThreadId?: string,
): Readonly<Record<string, SessionLiveTelemetrySnapshot>> {
  const keys = Object.keys(liveByThread);
  if (keys.length <= MAX_LIVE_TELEMETRY_THREADS) {
    return liveByThread;
  }
  const sorted = keys
    .map((key) => liveByThread[key]!)
    .toSorted((a, b) => {
      if (keepThreadId) {
        if (a.threadId === keepThreadId) return -1;
        if (b.threadId === keepThreadId) return 1;
      }
      if (a.active !== b.active) return a.active ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, MAX_LIVE_TELEMETRY_THREADS);
  const pruned: Record<string, SessionLiveTelemetrySnapshot> = {};
  for (const snapshot of sorted) {
    pruned[snapshot.threadId] = snapshot;
  }
  return pruned;
}

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  const loaded = loadFromStorage();
  if (loaded.length > 0) {
    state = { ...state, logs: loaded };
  }
  if (!blobHydrationStarted && appBlobStorage.isPersistent()) {
    blobHydrationStarted = true;
    void hydrateUsageCallLogsFromBlobStorage(appBlobStorage).catch(() => undefined);
  }
}

/** Re-hydrate persisted call logs from `localStorage` (enforcing timing & model invariants). */
export function reloadUsageCallLogsFromStorage(): readonly UsageCallLogRecord[] {
  hydrated = true;
  const loaded = loadFromStorage();
  state = { ...state, logs: loaded };
  notifyListeners();
  return loaded;
}

function subscribeTelemetry(listener: () => void): () => void {
  ensureHydrated();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getTelemetryState(): TelemetryStoreState {
  ensureHydrated();
  return state;
}

const SERVER_EMPTY_LOGS: readonly UsageCallLogRecord[] = [];
const SERVER_EMPTY_LIVE: SessionLiveTelemetrySnapshot | null = null;

function sumThreadTokens(logs: readonly UsageCallLogRecord[], threadId: string): number {
  let total = 0;
  for (const log of logs) {
    if (log.threadId === threadId) {
      total += log.totalTokens;
    }
  }
  return total;
}

/**
 * Record (or upsert by `id` / `turnId`) a real model call telemetry entry into the
 * bounded 500-entry persistent store and refresh the thread's live telemetry snapshot.
 */
export function recordModelCallTelemetry(input: RecordModelCallTelemetryInput): UsageCallLogRecord {
  ensureHydrated();
  const now = Date.now();
  const turnStartedAt = positiveNullable(input.turnStartedAt);
  const firstTokenAt = positiveNullable(input.firstTokenAt);
  const completedAt = positiveNullable(input.completedAt);

  const timestamp = positiveNullable(input.timestamp) ?? turnStartedAt ?? completedAt ?? now;

  const derivedDurationMs =
    input.durationMs !== undefined
      ? positiveOrZeroNullable(input.durationMs)
      : turnStartedAt !== null && completedAt !== null && completedAt >= turnStartedAt
        ? completedAt - turnStartedAt
        : null;

  const rawTtftMs =
    input.ttftMs !== undefined
      ? positiveOrZeroNullable(input.ttftMs)
      : turnStartedAt !== null && firstTokenAt !== null && firstTokenAt >= turnStartedAt
        ? firstTokenAt - turnStartedAt
        : null;

  const derivedTtftMs = clampTtftToDuration(rawTtftMs, derivedDurationMs);

  const inputTokens = nonNegativeFinite(input.inputTokens);
  const cachedInputTokens = nonNegativeFinite(input.cachedInputTokens);
  const cacheCreationTokens = nonNegativeFinite(
    input.cacheCreationTokens ?? input.cacheWriteTokens,
  );
  const outputTokens = nonNegativeFinite(input.outputTokens);
  const reasoningTokens = nonNegativeFinite(input.reasoningTokens);
  const computedTotal = inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
  const totalTokens = Math.max(nonNegativeFinite(input.totalTokens), computedTotal);

  const decodeMs = positiveNullable(input.decodeMs);
  const derivedTps = sanitizeOutputTps(
    input.tps,
    outputTokens,
    derivedDurationMs,
    derivedTtftMs,
    decodeMs,
    {
      respectExplicitNull: input.tps === null,
      allowDurationFallback: input.tps !== null,
    },
  );

  const derivedCacheHitRate =
    input.cacheHitRate !== undefined
      ? normalizeCacheHitRateValue(input.cacheHitRate)
      : computeCacheHitRate(inputTokens, cachedInputTokens, cacheCreationTokens);

  const resolvedId =
    input.id?.trim() ||
    (input.turnId ? `turn:${input.turnId}` : `call:${timestamp}:${++seqCounter}`);
  const providerInstanceId = input.providerInstanceId?.trim() || undefined;

  const record: UsageCallLogRecord = {
    id: resolvedId,
    timestamp,
    provider: normalizeUsageProviderKey(input.provider),
    ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
    model: unwrapUsageModelSlug(input.model) || "unknown",
    threadId: input.threadId,
    turnId: input.turnId,
    ttftMs: derivedTtftMs,
    ...(decodeMs !== null ? { decodeMs } : {}),
    durationMs: derivedDurationMs,
    tps: derivedTps,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
    cacheHitRate: derivedCacheHitRate,
    contextPercent:
      typeof input.contextPercent === "number" && Number.isFinite(input.contextPercent)
        ? input.contextPercent
        : undefined,
    status: normalizeStatus(input.status),
    source: "live",
  };

  const withoutExisting = state.logs.filter((entry) => entry.id !== record.id);
  const nextLogs = [record, ...withoutExisting]
    .toSorted((a, b) => b.timestamp - a.timestamp)
    .slice(0, MAX_USAGE_CALL_LOGS);

  let nextLiveByThread = state.liveByThread;
  if (record.threadId) {
    const prev = state.liveByThread[record.threadId];
    const threadTotal = sumThreadTokens(nextLogs, record.threadId);
    nextLiveByThread = pruneLiveByThreadLru(
      {
        ...state.liveByThread,
        [record.threadId]: {
          threadId: record.threadId,
          provider: record.provider,
          model: record.model,
          active: record.status === "streaming",
          turnStartedAt: turnStartedAt ?? prev?.turnStartedAt ?? timestamp,
          firstTokenAt: firstTokenAt ?? prev?.firstTokenAt ?? null,
          ttftMs: record.ttftMs ?? prev?.ttftMs ?? null,
          tps: record.tps ?? prev?.tps ?? null,
          inputTokens: record.inputTokens,
          cachedInputTokens: record.cachedInputTokens,
          cacheCreationTokens: record.cacheCreationTokens,
          outputTokens: record.outputTokens,
          ...(record.reasoningTokens ? { reasoningTokens: record.reasoningTokens } : {}),
          totalTokens: record.totalTokens,
          sessionTotalTokens: Math.max(threadTotal, record.totalTokens),
          cacheHitRate: record.cacheHitRate ?? prev?.cacheHitRate ?? null,
          contextPercent:
            record.contextPercent !== undefined
              ? (record.contextPercent ?? null)
              : (prev?.contextPercent ?? null),
          updatedAt: now,
        },
      },
      record.threadId,
    );
  }

  state = {
    logs: nextLogs,
    liveByThread: nextLiveByThread,
  };
  persistLogsDebounced(nextLogs);
  notifyListeners();
  return record;
}

/**
 * Update in-flight live telemetry for a chat thread (TTFT, streaming TPS, live token counters,
 * context %) without creating duplicate persisted call log rows on every chunk.
 */
export function updateSessionLiveTelemetry(
  threadId: string,
  patch: SessionLiveTelemetryPatch,
): SessionLiveTelemetrySnapshot {
  ensureHydrated();
  const now = Date.now();
  const prev = state.liveByThread[threadId];

  const turnStartedAt =
    patch.turnStartedAt !== undefined ? patch.turnStartedAt : (prev?.turnStartedAt ?? null);
  const firstTokenAt =
    patch.firstTokenAt !== undefined ? patch.firstTokenAt : (prev?.firstTokenAt ?? null);

  const inputTokens =
    patch.inputTokens !== undefined
      ? nonNegativeFinite(patch.inputTokens)
      : (prev?.inputTokens ?? 0);
  const cachedInputTokens =
    patch.cachedInputTokens !== undefined
      ? nonNegativeFinite(patch.cachedInputTokens)
      : (prev?.cachedInputTokens ?? 0);
  const cacheCreationTokens =
    patch.cacheCreationTokens !== undefined || patch.cacheWriteTokens !== undefined
      ? nonNegativeFinite(patch.cacheCreationTokens ?? patch.cacheWriteTokens)
      : (prev?.cacheCreationTokens ?? 0);
  const outputTokens =
    patch.outputTokens !== undefined
      ? nonNegativeFinite(patch.outputTokens)
      : (prev?.outputTokens ?? 0);
  const reasoningTokens =
    patch.reasoningTokens !== undefined
      ? nonNegativeFinite(patch.reasoningTokens)
      : (prev?.reasoningTokens ?? 0);

  const computedTurnTotal = inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
  const totalTokens =
    patch.totalTokens !== undefined
      ? Math.max(nonNegativeFinite(patch.totalTokens), computedTurnTotal)
      : Math.max(prev?.totalTokens ?? 0, computedTurnTotal);

  const ttftMs =
    patch.ttftMs !== undefined
      ? positiveOrZeroNullable(patch.ttftMs)
      : turnStartedAt !== null && firstTokenAt !== null && firstTokenAt >= turnStartedAt
        ? firstTokenAt - turnStartedAt
        : (prev?.ttftMs ?? null);

  const candidateLiveTps = patch.tps !== undefined ? positiveNullable(patch.tps) : null;
  const tps =
    patch.tps !== undefined
      ? candidateLiveTps !== null && candidateLiveTps <= MAX_POST_TTFT_TPS
        ? candidateLiveTps
        : null
      : (prev?.tps ?? null);

  const cacheHitRate =
    patch.cacheHitRate !== undefined
      ? normalizeCacheHitRateValue(patch.cacheHitRate)
      : (computeCacheHitRate(inputTokens, cachedInputTokens, cacheCreationTokens) ??
        prev?.cacheHitRate ??
        null);

  const recordedThreadTotal = sumThreadTokens(state.logs, threadId);
  const sessionTotalTokens =
    patch.sessionTotalTokens !== undefined
      ? nonNegativeFinite(patch.sessionTotalTokens)
      : Math.max(recordedThreadTotal, totalTokens, prev?.sessionTotalTokens ?? 0);

  const nextSnapshot: SessionLiveTelemetrySnapshot = {
    threadId,
    provider: patch.provider !== undefined ? patch.provider : (prev?.provider ?? null),
    model: patch.model !== undefined ? patch.model : (prev?.model ?? null),
    active: patch.active !== undefined ? patch.active : (prev?.active ?? false),
    turnStartedAt,
    firstTokenAt,
    ttftMs,
    tps,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
    sessionTotalTokens,
    cacheHitRate,
    contextPercent:
      patch.contextPercent !== undefined
        ? patch.contextPercent === null
          ? null
          : Number.isFinite(patch.contextPercent)
            ? patch.contextPercent
            : null
        : (prev?.contextPercent ?? null),
    updatedAt: now,
  };

  state = {
    ...state,
    liveByThread: pruneLiveByThreadLru(
      {
        ...state.liveByThread,
        [threadId]: nextSnapshot,
      },
      threadId,
    ),
  };
  notifyListeners();
  return nextSnapshot;
}

export function clearSessionLiveTelemetry(threadId: string): void {
  ensureHydrated();
  if (!(threadId in state.liveByThread)) return;
  const nextLive = { ...state.liveByThread };
  delete nextLive[threadId];
  state = { ...state, liveByThread: nextLive };
  notifyListeners();
}

export function clearUsageCallLogs(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  pendingPersistLogs = null;
  hydrated = true;
  blobHydrationStarted = false;
  state = { logs: [], liveByThread: {} };
  if (typeof globalThis.localStorage !== "undefined") {
    try {
      globalThis.localStorage.removeItem(USAGE_CALL_TELEMETRY_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  void appBlobStorage.delete(USAGE_CALL_TELEMETRY_BLOB_KEY).catch(() => undefined);
  notifyListeners();
}

export function getRecordedUsageCallLogs(): readonly UsageCallLogRecord[] {
  return getTelemetryState().logs;
}

export function getSessionLiveTelemetry(
  threadId: string | null | undefined,
): SessionLiveTelemetrySnapshot | null {
  if (!threadId) return null;
  return getTelemetryState().liveByThread[threadId] ?? null;
}

/** Normalize a backend Spec 4B `callLogs` item into a `UsageCallLogRecord`. */
export function normalizeBackendUsageCallLog(raw: BackendUsageCallLogLike): UsageCallLogRecord {
  const timestamp = parseTimestampMs(raw.timestamp, Date.now());
  const inputTokens = nonNegativeFinite(raw.uncachedInputTokens ?? raw.inputTokens);
  const cachedInputTokens = nonNegativeFinite(raw.cachedInputTokens);
  const cacheCreationTokens = nonNegativeFinite(raw.cacheCreationTokens ?? raw.cacheWriteTokens);
  const outputTokens = nonNegativeFinite(raw.outputTokens);
  const reasoningTokens = nonNegativeFinite(raw.reasoningTokens);
  const computedTotal = inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
  const totalTokens = Math.max(nonNegativeFinite(raw.totalTokens), computedTotal);
  const durationMs = positiveNullable(raw.durationMs ?? raw.duration_ms);
  const ttftMs = clampTtftToDuration(raw.ttftMs ?? raw.ttft_ms, durationMs);
  const decodeMs = positiveNullable(raw.decodeMs ?? raw.decode_ms);
  const rawTps = raw.tps ?? raw.tokensPerSecond ?? raw.tokens_per_second;
  const hasExplicitNullTps =
    raw.tps === null && raw.tokensPerSecond === undefined && raw.tokens_per_second === undefined;
  const tps = sanitizeOutputTps(rawTps, outputTokens, durationMs, ttftMs, decodeMs, {
    respectExplicitNull: hasExplicitNullTps,
    allowDurationFallback: !hasExplicitNullTps,
  });
  const cacheHitRate =
    raw.cacheHitRate !== undefined && raw.cacheHitRate !== null
      ? normalizeCacheHitRateValue(raw.cacheHitRate)
      : computeCacheHitRate(inputTokens, cachedInputTokens, cacheCreationTokens);
  const providerInstanceId =
    typeof raw.providerInstanceId === "string" && raw.providerInstanceId.trim().length > 0
      ? raw.providerInstanceId.trim()
      : undefined;

  return {
    id: raw.id,
    timestamp,
    provider: normalizeUsageProviderKey(raw.provider),
    ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
    model: unwrapUsageModelSlug(raw.model) || raw.model,
    threadId: raw.threadId ?? undefined,
    turnId: raw.turnId ?? undefined,
    ttftMs,
    ...(decodeMs !== null ? { decodeMs } : {}),
    durationMs,
    tps,
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
    cacheHitRate,
    status: normalizeStatus(raw.status),
    source: "backend",
  };
}

const NULL_BACKEND_LOGS_CACHE_KEY: object = Object.freeze({});
const mergedUsageCallLogsCache = new WeakMap<
  readonly UsageCallLogRecord[],
  WeakMap<object, readonly UsageCallLogRecord[]>
>();

/**
 * Merges live call logs with backend transcript logs, deduplicating matching calls and
 * memoizing by `(localLogs, backendLogs)` reference identity via WeakMap.
 */
function mergeUsageTokenChannels(
  primary: Pick<
    UsageCallLogRecord,
    "inputTokens" | "cachedInputTokens" | "cacheCreationTokens" | "outputTokens" | "totalTokens"
  >,
  secondary: Pick<
    UsageCallLogRecord,
    "inputTokens" | "cachedInputTokens" | "cacheCreationTokens" | "outputTokens" | "totalTokens"
  >,
): {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
} {
  const pHasCacheSplit = primary.cachedInputTokens > 0 || primary.cacheCreationTokens > 0;
  const sHasCacheSplit = secondary.cachedInputTokens > 0 || secondary.cacheCreationTokens > 0;
  const pTotalInput = primary.inputTokens + primary.cachedInputTokens + primary.cacheCreationTokens;
  const sTotalInput =
    secondary.inputTokens + secondary.cachedInputTokens + secondary.cacheCreationTokens;

  let inputTokens: number;
  let cachedInputTokens: number;
  let cacheCreationTokens: number;

  if (!pHasCacheSplit && sHasCacheSplit && sTotalInput >= Math.floor(pTotalInput * 0.95)) {
    // Primary had unsplit input (cached=0); adopt secondary's coherent cache split so we never
    // cross-max unsplit inputTokens with cachedInputTokens and double-count cached tokens.
    inputTokens = secondary.inputTokens;
    cachedInputTokens = secondary.cachedInputTokens;
    cacheCreationTokens = secondary.cacheCreationTokens;
  } else if (pHasCacheSplit && !sHasCacheSplit && pTotalInput >= Math.floor(sTotalInput * 0.95)) {
    inputTokens = primary.inputTokens;
    cachedInputTokens = primary.cachedInputTokens;
    cacheCreationTokens = primary.cacheCreationTokens;
  } else if (pHasCacheSplit && sHasCacheSplit) {
    if (sTotalInput > pTotalInput) {
      inputTokens = secondary.inputTokens;
      cachedInputTokens = secondary.cachedInputTokens;
      cacheCreationTokens = secondary.cacheCreationTokens;
    } else if (pTotalInput > sTotalInput) {
      inputTokens = primary.inputTokens;
      cachedInputTokens = primary.cachedInputTokens;
      cacheCreationTokens = primary.cacheCreationTokens;
    } else {
      inputTokens = Math.min(primary.inputTokens, secondary.inputTokens);
      cachedInputTokens = Math.max(primary.cachedInputTokens, secondary.cachedInputTokens);
      cacheCreationTokens = Math.max(primary.cacheCreationTokens, secondary.cacheCreationTokens);
    }
  } else {
    inputTokens = Math.max(primary.inputTokens, secondary.inputTokens);
    cachedInputTokens = Math.max(primary.cachedInputTokens, secondary.cachedInputTokens);
    cacheCreationTokens = Math.max(primary.cacheCreationTokens, secondary.cacheCreationTokens);
  }

  const outputTokens = Math.max(primary.outputTokens, secondary.outputTokens);
  const channelTotal = inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
  const totalTokens =
    channelTotal > 0 ? channelTotal : Math.max(primary.totalTokens, secondary.totalTokens);
  const cacheHitRate = computeCacheHitRate(inputTokens, cachedInputTokens, cacheCreationTokens);
  return {
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    totalTokens,
    cacheHitRate,
  };
}

export function mergeUsageCallLogs(
  localLogs: readonly UsageCallLogRecord[],
  backendLogs?: readonly BackendUsageCallLogLike[] | null,
): readonly UsageCallLogRecord[] {
  const backendKey: object =
    backendLogs && backendLogs.length > 0 ? backendLogs : NULL_BACKEND_LOGS_CACHE_KEY;
  let byBackend = mergedUsageCallLogsCache.get(localLogs);
  const cached = byBackend?.get(backendKey);
  if (cached !== undefined) {
    return cached;
  }

  const byId = new Map<string, UsageCallLogRecord>();
  // Map-indexed bucket lookup keyed by `${provider}\0${outputTokens}` gives O(N + M) dedupe
  // instead of O(N * M) full-table scans on every render.
  const liveBuckets = new Map<
    string,
    Array<{ readonly key: string; readonly unwrappedModel: string }>
  >();

  for (const log of localLogs) {
    const clampedTtftMs = clampTtftToDuration(log.ttftMs, log.durationMs);
    const cleanedModel = unwrapUsageModelSlug(log.model) || log.model;
    const entry =
      clampedTtftMs === log.ttftMs && cleanedModel === log.model
        ? log
        : { ...log, ttftMs: clampedTtftMs, model: cleanedModel };
    byId.set(log.id, entry);
    if (entry.source === "live") {
      const bucketKey = `${entry.provider}\0${entry.outputTokens}`;
      const bucket = liveBuckets.get(bucketKey);
      const item = { key: log.id, unwrappedModel: unwrapUsageModelSlug(entry.model) };
      if (bucket) {
        bucket.push(item);
      } else {
        liveBuckets.set(bucketKey, [item]);
      }
    }
  }

  if (backendLogs && backendLogs.length > 0) {
    const backendStepsByProviderModel = new Map<
      string,
      Array<{ readonly timestamp: number; readonly outputTokens: number }>
    >();
    const backendStepsByProvider = new Map<
      string,
      Array<{ readonly timestamp: number; readonly outputTokens: number }>
    >();

    for (const raw of backendLogs) {
      if (!raw || typeof raw.id !== "string" || !raw.id) continue;
      const normalized = normalizeBackendUsageCallLog(raw);
      if (normalized.outputTokens > 0) {
        const sample = { timestamp: normalized.timestamp, outputTokens: normalized.outputTokens };
        const pmKey = `${normalized.provider}\0${unwrapUsageModelSlug(normalized.model).toLowerCase()}`;
        const pmList = backendStepsByProviderModel.get(pmKey);
        if (pmList) pmList.push(sample);
        else backendStepsByProviderModel.set(pmKey, [sample]);
        const pList = backendStepsByProvider.get(normalized.provider);
        if (pList) pList.push(sample);
        else backendStepsByProvider.set(normalized.provider, [sample]);
      }
      const existing = byId.get(normalized.id);
      if (existing) {
        const mergedDurationMs = existing.durationMs ?? normalized.durationMs;
        const mergedDecodeMs = existing.decodeMs ?? normalized.decodeMs ?? null;
        const mergedTtftMs = clampTtftToDuration(
          existing.ttftMs ?? normalized.ttftMs,
          mergedDurationMs,
        );
        const mergedChannels = mergeUsageTokenChannels(existing, normalized);
        const rawMergedTps = existing.tps ?? normalized.tps;
        const mergedTps = sanitizeOutputTps(
          rawMergedTps,
          mergedChannels.outputTokens,
          mergedDurationMs,
          mergedTtftMs,
          mergedDecodeMs,
          {
            respectExplicitNull: rawMergedTps === null && mergedDecodeMs === null,
            allowDurationFallback: rawMergedTps !== null && mergedDecodeMs === null,
          },
        );
        const mergedInstanceId = existing.providerInstanceId ?? normalized.providerInstanceId;
        byId.set(normalized.id, {
          ...normalized,
          ...(mergedInstanceId !== undefined ? { providerInstanceId: mergedInstanceId } : {}),
          ttftMs: mergedTtftMs,
          ...(mergedDecodeMs !== null ? { decodeMs: mergedDecodeMs } : {}),
          durationMs: mergedDurationMs,
          tps: mergedTps,
          inputTokens: mergedChannels.inputTokens,
          cachedInputTokens: mergedChannels.cachedInputTokens,
          cacheCreationTokens: mergedChannels.cacheCreationTokens,
          outputTokens: mergedChannels.outputTokens,
          totalTokens: mergedChannels.totalTokens,
          cacheHitRate: mergedChannels.cacheHitRate,
          contextPercent: existing.contextPercent ?? normalized.contextPercent,
          source: existing.source,
        });
        continue;
      }

      // Deduplicate live vs backend records that represent the same turn within 15s (O(1) bucket scan)
      const bucketKey = `${normalized.provider}\0${normalized.outputTokens}`;
      const candidates = liveBuckets.get(bucketKey);
      let matchedKey: string | null = null;
      if (candidates && candidates.length > 0) {
        const normalizedModel = unwrapUsageModelSlug(normalized.model);
        for (const item of candidates) {
          const candidate = byId.get(item.key);
          if (!candidate || candidate.source !== "live") continue;
          if (
            Math.abs(candidate.timestamp - normalized.timestamp) <= 15_000 &&
            (item.unwrappedModel === normalizedModel ||
              (candidate.outputTokens > 0 && candidate.totalTokens === normalized.totalTokens))
          ) {
            matchedKey = item.key;
            break;
          }
        }
      }
      if (matchedKey !== null) {
        const live = byId.get(matchedKey)!;
        const mergedDurationMs = live.durationMs ?? normalized.durationMs;
        const mergedDecodeMs = live.decodeMs ?? normalized.decodeMs ?? null;
        const mergedTtftMs = clampTtftToDuration(
          live.ttftMs ?? normalized.ttftMs,
          mergedDurationMs,
        );
        const mergedChannels = mergeUsageTokenChannels(live, normalized);
        const rawMergedTps = live.tps ?? normalized.tps;
        const mergedTps = sanitizeOutputTps(
          rawMergedTps,
          mergedChannels.outputTokens,
          mergedDurationMs,
          mergedTtftMs,
          mergedDecodeMs,
          {
            respectExplicitNull: rawMergedTps === null && mergedDecodeMs === null,
            allowDurationFallback: rawMergedTps !== null && mergedDecodeMs === null,
          },
        );
        const mergedInstanceId = live.providerInstanceId ?? normalized.providerInstanceId;
        byId.set(matchedKey, {
          ...live,
          ...(mergedInstanceId !== undefined ? { providerInstanceId: mergedInstanceId } : {}),
          ttftMs: mergedTtftMs,
          ...(mergedDecodeMs !== null ? { decodeMs: mergedDecodeMs } : {}),
          durationMs: mergedDurationMs,
          tps: mergedTps,
          inputTokens: mergedChannels.inputTokens,
          cachedInputTokens: mergedChannels.cachedInputTokens,
          cacheCreationTokens: mergedChannels.cacheCreationTokens,
          outputTokens: mergedChannels.outputTokens,
          totalTokens: mergedChannels.totalTokens,
          cacheHitRate: mergedChannels.cacheHitRate,
        });
      } else {
        byId.set(normalized.id, normalized);
      }
    }

    // Suppress coarse multi-step localStorage `live` turn summaries when granular backend step
    // records already cover that turn's window & output tokens.
    for (const [id, record] of byId) {
      if (record.source !== "live" || record.outputTokens <= 0) continue;
      const modelSlug = unwrapUsageModelSlug(record.model).toLowerCase();
      const steps =
        (modelSlug && modelSlug !== "unknown"
          ? backendStepsByProviderModel.get(`${record.provider}\0${modelSlug}`)
          : undefined) ?? backendStepsByProvider.get(record.provider);
      if (!steps || steps.length === 0) continue;
      const spanMs = Math.max(record.durationMs ?? 0, 15_000);
      const winStart = record.timestamp - spanMs - 5_000;
      const winEnd = record.timestamp + spanMs + 15_000;
      let coveredOutput = 0;
      let coveredCount = 0;
      for (const step of steps) {
        if (step.timestamp >= winStart && step.timestamp <= winEnd) {
          coveredOutput += step.outputTokens;
          coveredCount += 1;
        }
      }
      if (coveredCount >= 2 && coveredOutput >= Math.floor(record.outputTokens * 0.75)) {
        byId.delete(id);
      }
    }
  }
  const merged = Array.from(byId.values())
    .toSorted((a, b) => b.timestamp - a.timestamp)
    .slice(0, MAX_USAGE_CALL_LOGS);

  if (!byBackend) {
    byBackend = new WeakMap<object, readonly UsageCallLogRecord[]>();
    mergedUsageCallLogsCache.set(localLogs, byBackend);
  }
  byBackend.set(backendKey, merged);
  return merged;
}

/**
 * Compute real aggregated summary metrics (average TTFT, average TPS, actual cache hit rate)
 * strictly from measured non-null samples. Never fabricates timing metrics when absent.
 */
export function computeUsageCallSummaryMetrics(
  logs: readonly UsageCallLogRecord[],
  fallbackTotals?: {
    readonly uncachedInputTokens: number;
    readonly cachedInputTokens: number;
    readonly cacheCreationTokens?: number | undefined;
    readonly outputTokens?: number | undefined;
  } | null,
): UsageCallSummaryMetrics {
  let ttftSum = 0;
  let ttftCount = 0;
  let tpsSum = 0;
  let tpsCount = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalCacheCreate = 0;
  let totalOutput = 0;

  for (const log of logs) {
    if (log.ttftMs !== null && Number.isFinite(log.ttftMs)) {
      ttftSum += log.ttftMs;
      ttftCount += 1;
    }
    if (log.tps !== null && Number.isFinite(log.tps) && log.tps > 0) {
      tpsSum += log.tps;
      tpsCount += 1;
    }
    totalInput += log.inputTokens;
    totalCached += log.cachedInputTokens;
    totalCacheCreate += log.cacheCreationTokens;
    totalOutput += log.outputTokens;
  }

  let cacheHitRate = computeCacheHitRate(totalInput, totalCached, totalCacheCreate);
  if (cacheHitRate === null && fallbackTotals) {
    cacheHitRate = computeCacheHitRate(
      fallbackTotals.uncachedInputTokens,
      fallbackTotals.cachedInputTokens,
      fallbackTotals.cacheCreationTokens ?? 0,
    );
  }

  return {
    callCount: logs.length,
    ttftSampleCount: ttftCount,
    avgTtftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
    tpsSampleCount: tpsCount,
    avgTps: tpsCount > 0 ? tpsSum / tpsCount : null,
    totalInputTokens: totalInput,
    totalCachedInputTokens: totalCached,
    totalCacheCreationTokens: totalCacheCreate,
    totalOutputTokens: totalOutput,
    cacheHitRate,
  };
}

/** Subscribe to all merged model call logs (local live store + optional backend `callLogs`). */
export function useUsageCallLogs(
  backendLogs?: readonly BackendUsageCallLogLike[] | null,
): readonly UsageCallLogRecord[] {
  const localLogs = useSyncExternalStore(
    subscribeTelemetry,
    () => getTelemetryState().logs,
    () => SERVER_EMPTY_LOGS,
  );
  return mergeUsageCallLogs(localLogs, backendLogs);
}

/** Subscribe to real-time per-thread telemetry (for composer footer bar & live turn readouts). */
export function useSessionLiveTelemetry(
  threadId: string | null | undefined,
): SessionLiveTelemetrySnapshot | null {
  return useSyncExternalStore(
    subscribeTelemetry,
    () => (threadId ? (getTelemetryState().liveByThread[threadId] ?? null) : null),
    () => SERVER_EMPTY_LIVE,
  );
}
