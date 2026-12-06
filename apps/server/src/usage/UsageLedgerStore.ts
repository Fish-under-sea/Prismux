import type {
  ModelSelection,
  OrchestrationV2ProviderTurn,
  TurnTokenUsage,
  UsageProviderKind,
  UsageSpeedKind,
} from "@prismux/core-contracts";
import type { UsageRecord } from "@prismux/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAntigravityPlaceholderModel } from "../provider/Drivers/antigravityModelCatalog.ts";
import type { CatalogDisplayNameLookup } from "./usageCatalogDisplayNames.ts";

export type UsageLedgerOrigin = "transcript" | "scan" | "live_turn" | "cache_backfill";

export interface UsageLedgerWriteRecord {
  readonly provider: UsageProviderKind;
  readonly recordKey: string;
  readonly sourceOrigin: UsageLedgerOrigin;
  readonly sessionId: string;
  readonly threadId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly sourceDir: string;
  readonly timestampMs: number;
  readonly model: string;
  readonly rateModel?: string | null;
  readonly catalogDisplayName?: string | null;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheCreation1hTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly reportedCostUsd?: number | null;
  readonly speed?: UsageSpeedKind | null;
  readonly ttftMs?: number | null;
  readonly durationMs?: number | null;
}

export interface UsageLedgerRecordRow extends UsageLedgerWriteRecord {
  readonly cacheCreation1hTokens: number;
  readonly firstSeenAtMs: number;
  readonly updatedAtMs: number;
}

export interface UsageLedgerSourceRow {
  readonly provider: UsageProviderKind;
  readonly resolvedHomePath: string;
  readonly hostId: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string | null;
  readonly lastSeenAtMs: number;
}

interface SqlUsageLedgerRecordRow {
  readonly provider: string;
  readonly record_key: string;
  readonly source_origin: string;
  readonly session_id: string;
  readonly thread_id: string | null;
  readonly provider_instance_id: string | null;
  readonly source_dir: string;
  readonly timestamp_ms: number;
  readonly model: string;
  readonly rate_model: string | null;
  readonly catalog_display_name: string | null;
  readonly uncached_input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_creation_tokens: number;
  readonly cache_creation_1h_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly reported_cost_usd: number | null;
  readonly speed: string | null;
  readonly ttft_ms: number | null;
  readonly duration_ms: number | null;
  readonly first_seen_at_ms: number;
  readonly updated_at_ms: number;
}

interface SqlUsageLedgerSourceRow {
  readonly provider: string;
  readonly resolved_home_path: string;
  readonly host_id: string;
  readonly volume_id: string;
  readonly physical_source_id: string | null;
  readonly last_seen_at_ms: number;
}

interface SqlProviderTurnBackfillRow {
  readonly provider_turn_id: string;
  readonly thread_id: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly turn_payload_json: string;
  readonly provider: string | null;
  readonly provider_session_id: string | null;
  readonly provider_thread_payload_json: string | null;
  readonly thread_payload_json: string | null;
}

const VALID_USAGE_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set<UsageProviderKind>([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "dsh",
]);

const VALID_SPEEDS: ReadonlySet<UsageSpeedKind> = new Set<UsageSpeedKind>([
  "standard",
  "fast",
  "ultrafast",
]);

const VALID_ORIGINS: ReadonlySet<UsageLedgerOrigin> = new Set<UsageLedgerOrigin>([
  "transcript",
  "scan",
  "live_turn",
  "cache_backfill",
]);

const AGY_PLACEHOLDER_REPAIR_META_KEY = "agy_placeholder_repair_v1";
// 500 rows × 23 bind params = 11,500 params (well under SQLite's 32,766 variable limit).
const UPSERT_RECORDS_BATCH_SIZE = 500;
const UPSERT_SOURCES_BATCH_SIZE = 200;
const REPAIR_IN_BATCH_SIZE = 500;

const UPSERT_RECORD_ROW_PLACEHOLDERS = `(${Array.from({ length: 23 }, () => "?").join(",")})`;
const UPSERT_SOURCE_ROW_PLACEHOLDERS = `(${Array.from({ length: 6 }, () => "?").join(",")})`;

const UPSERT_RECORDS_SQL_PREFIX = `
  INSERT INTO usage_ledger_records (
    provider,
    record_key,
    source_origin,
    session_id,
    thread_id,
    provider_instance_id,
    source_dir,
    timestamp_ms,
    model,
    rate_model,
    catalog_display_name,
    uncached_input_tokens,
    cached_input_tokens,
    cache_creation_tokens,
    cache_creation_1h_tokens,
    output_tokens,
    reasoning_tokens,
    reported_cost_usd,
    speed,
    ttft_ms,
    duration_ms,
    first_seen_at_ms,
    updated_at_ms
  ) VALUES `;

const UPSERT_RECORDS_SQL_SUFFIX = `
  ON CONFLICT(provider, record_key) DO UPDATE SET
    source_origin = CASE
      WHEN usage_ledger_records.source_origin IN ('transcript', 'scan')
        THEN usage_ledger_records.source_origin
      WHEN excluded.source_origin IN ('transcript', 'scan')
        THEN excluded.source_origin
      ELSE usage_ledger_records.source_origin
    END,
    session_id = CASE
      WHEN length(usage_ledger_records.session_id) > 0
        THEN usage_ledger_records.session_id
      ELSE excluded.session_id
    END,
    thread_id = COALESCE(usage_ledger_records.thread_id, excluded.thread_id),
    provider_instance_id = COALESCE(
      usage_ledger_records.provider_instance_id,
      excluded.provider_instance_id
    ),
    source_dir = CASE
      WHEN usage_ledger_records.source_dir NOT LIKE 'ledger://%'
        AND length(usage_ledger_records.source_dir) > 0
        THEN usage_ledger_records.source_dir
      ELSE excluded.source_dir
    END,
    timestamp_ms = MIN(usage_ledger_records.timestamp_ms, excluded.timestamp_ms),
    model = CASE
      WHEN (usage_ledger_records.model = 'unknown' OR usage_ledger_records.model LIKE 'antigravity-model-%')
        AND excluded.model != 'unknown'
        AND excluded.model NOT LIKE 'antigravity-model-%'
        THEN excluded.model
      ELSE usage_ledger_records.model
    END,
    rate_model = COALESCE(excluded.rate_model, usage_ledger_records.rate_model),
    catalog_display_name = COALESCE(
      usage_ledger_records.catalog_display_name,
      excluded.catalog_display_name
    ),
    uncached_input_tokens = MAX(
      usage_ledger_records.uncached_input_tokens,
      excluded.uncached_input_tokens
    ),
    cached_input_tokens = MAX(
      usage_ledger_records.cached_input_tokens,
      excluded.cached_input_tokens
    ),
    cache_creation_tokens = MAX(
      usage_ledger_records.cache_creation_tokens,
      excluded.cache_creation_tokens
    ),
    cache_creation_1h_tokens = MAX(
      usage_ledger_records.cache_creation_1h_tokens,
      excluded.cache_creation_1h_tokens
    ),
    output_tokens = MAX(usage_ledger_records.output_tokens, excluded.output_tokens),
    reasoning_tokens = MAX(
      usage_ledger_records.reasoning_tokens,
      excluded.reasoning_tokens
    ),
    reported_cost_usd = CASE
      WHEN usage_ledger_records.reported_cost_usd IS NULL THEN excluded.reported_cost_usd
      WHEN excluded.reported_cost_usd IS NULL THEN usage_ledger_records.reported_cost_usd
      ELSE MAX(usage_ledger_records.reported_cost_usd, excluded.reported_cost_usd)
    END,
    speed = CASE
      WHEN excluded.speed IS NOT NULL AND excluded.speed != 'standard' THEN excluded.speed
      ELSE COALESCE(usage_ledger_records.speed, excluded.speed)
    END,
    ttft_ms = COALESCE(excluded.ttft_ms, usage_ledger_records.ttft_ms),
    duration_ms = COALESCE(excluded.duration_ms, usage_ledger_records.duration_ms),
    updated_at_ms = excluded.updated_at_ms`;

function buildUpsertRecordsSql(rowCount: number): string {
  return `${UPSERT_RECORDS_SQL_PREFIX}${Array.from(
    { length: rowCount },
    () => UPSERT_RECORD_ROW_PLACEHOLDERS,
  ).join(",")}${UPSERT_RECORDS_SQL_SUFFIX}`;
}

const UPSERT_RECORDS_FULL_BATCH_SQL = buildUpsertRecordsSql(UPSERT_RECORDS_BATCH_SIZE);

const UPSERT_SOURCES_SQL_PREFIX = `
  INSERT INTO usage_ledger_sources (
    provider,
    resolved_home_path,
    host_id,
    volume_id,
    physical_source_id,
    last_seen_at_ms
  ) VALUES `;

const UPSERT_SOURCES_SQL_SUFFIX = `
  ON CONFLICT(provider, resolved_home_path) DO UPDATE SET
    host_id = excluded.host_id,
    volume_id = CASE
      WHEN length(excluded.volume_id) > 0 THEN excluded.volume_id
      ELSE usage_ledger_sources.volume_id
    END,
    physical_source_id = COALESCE(
      excluded.physical_source_id,
      usage_ledger_sources.physical_source_id
    ),
    last_seen_at_ms = MAX(usage_ledger_sources.last_seen_at_ms, excluded.last_seen_at_ms)`;

function buildUpsertSourcesSql(rowCount: number): string {
  return `${UPSERT_SOURCES_SQL_PREFIX}${Array.from(
    { length: rowCount },
    () => UPSERT_SOURCE_ROW_PLACEHOLDERS,
  ).join(",")}${UPSERT_SOURCES_SQL_SUFFIX}`;
}

const UPSERT_SOURCES_FULL_BATCH_SQL = buildUpsertSourcesSql(UPSERT_SOURCES_BATCH_SIZE);

function toNonNegativeInt(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function toFiniteNullableNumber(value: number | undefined | null): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

/**
 * Maps any server provider driver kind / instanceId to a schema-valid `UsageProviderKind`
 * (keeping `USAGE_CONTRACT_VERSION = 6` 100% backward compatible while retaining exact
 * `provider_instance_id` and `model` in the persistent ledger for all ACP Registry agents).
 */
export function mapDriverToUsageProvider(
  driver: string,
  providerInstanceId?: string,
): UsageProviderKind {
  const normalizedDriver = driver.trim().toLowerCase();
  if (normalizedDriver === "claudeagent" || normalizedDriver === "claude") return "claude";
  if (normalizedDriver === "codex") return "codex";
  if (normalizedDriver === "antigravity" || normalizedDriver === "agy") return "antigravity";
  if (normalizedDriver === "opencode") return "opencode";
  if (normalizedDriver === "pi") return "pi";
  if (normalizedDriver === "cursor") return "cursor";
  if (normalizedDriver === "grok") return "grok";
  if (normalizedDriver === "muse") return "muse";
  if (normalizedDriver === "dsh") return "dsh";

  const instanceLower = (providerInstanceId ?? "").trim().toLowerCase();
  if (instanceLower.startsWith("claude")) return "claude";
  if (instanceLower.startsWith("codex")) return "codex";
  if (instanceLower.startsWith("antigravity") || instanceLower === "agy") return "antigravity";
  if (instanceLower.startsWith("opencode")) return "opencode";
  if (instanceLower.startsWith("pi:") || instanceLower === "pi") return "pi";
  if (instanceLower.startsWith("cursor")) return "cursor";
  if (instanceLower.startsWith("grok")) return "grok";
  if (instanceLower.startsWith("muse")) return "muse";
  // ACP Registry agents (dsh / deepseek-harness / kimi / gemini / glm / qwen / etc.)
  return "dsh";
}

function normalizeModelForLedger(provider: UsageProviderKind, rawModel: string): string {
  const trimmed = rawModel.trim();
  if (trimmed.length === 0) return "unknown";
  if (provider === "antigravity") {
    const resolved = resolveAntigravityPlaceholderModel(trimmed);
    if (resolved !== null) return resolved;
  }
  return trimmed;
}

function parseIsoToMillis(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractTurnTokenUsage(value: unknown): TurnTokenUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as Record<string, unknown>;
  if (rec.localCommand === true) return null;
  const inputTokens =
    typeof rec.inputTokens === "number" && Number.isFinite(rec.inputTokens) ? rec.inputTokens : 0;
  const outputTokens =
    typeof rec.outputTokens === "number" && Number.isFinite(rec.outputTokens)
      ? rec.outputTokens
      : 0;
  const cachedInputTokens =
    typeof rec.cachedInputTokens === "number" && Number.isFinite(rec.cachedInputTokens)
      ? rec.cachedInputTokens
      : 0;
  const cacheCreationTokens =
    typeof rec.cacheCreationTokens === "number" && Number.isFinite(rec.cacheCreationTokens)
      ? rec.cacheCreationTokens
      : 0;
  if (inputTokens + outputTokens + cachedInputTokens + cacheCreationTokens <= 0) {
    return null;
  }
  return rec as unknown as TurnTokenUsage;
}

/**
 * Builds a persistent `live_turn` ledger record from a terminal `OrchestrationV2ProviderTurn`.
 * Respects `TurnTokenUsage` semantics where `inputTokens` is inclusive of cache reads/writes.
 */
export function buildLiveTurnLedgerRecord(input: {
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly nativeSessionId?: string | null;
  readonly providerSessionId?: string | null;
  readonly threadId?: string | null;
  readonly providerTurn: Pick<
    OrchestrationV2ProviderTurn,
    "id" | "startedAt" | "completedAt" | "turnTokenUsage"
  >;
  readonly modelSelection?: Pick<ModelSelection, "instanceId" | "model"> | undefined;
  readonly catalogDisplayName?: string | null | undefined;
  readonly sourceDir?: string | undefined;
  readonly fallbackTimestampMs?: number | undefined;
}): UsageLedgerWriteRecord | null {
  const usage = extractTurnTokenUsage(input.providerTurn.turnTokenUsage);
  if (usage === null) return null;

  const provider = mapDriverToUsageProvider(input.driver, input.providerInstanceId);
  const totalInput = toNonNegativeInt(usage.inputTokens);
  const cachedInput = toNonNegativeInt(usage.cachedInputTokens);
  const cacheCreation = toNonNegativeInt(usage.cacheCreationTokens);
  const uncachedInput = Math.max(0, totalInput - cachedInput - cacheCreation);
  const output = toNonNegativeInt(usage.outputTokens);
  const reasoning = Math.min(output, toNonNegativeInt(usage.reasoningTokens));
  if (uncachedInput + cachedInput + cacheCreation + output <= 0) {
    return null;
  }

  const rawModel =
    usage.models?.find((m) => m.trim().length > 0)?.trim() ??
    input.modelSelection?.model?.trim() ??
    "unknown";
  const model = normalizeModelForLedger(provider, rawModel);

  const completedMs = input.providerTurn.completedAt
    ? DateTime.toEpochMillis(input.providerTurn.completedAt)
    : undefined;
  const startedMs = input.providerTurn.startedAt
    ? DateTime.toEpochMillis(input.providerTurn.startedAt)
    : undefined;
  const timestampMs = completedMs ?? startedMs ?? input.fallbackTimestampMs ?? 0;

  const ttftMs = toFiniteNullableNumber(usage.ttftMs);
  const decodeMs = toFiniteNullableNumber(usage.decodeMs);
  const durationMs =
    toFiniteNullableNumber(usage.modelDurationMs) ??
    (decodeMs !== null ? decodeMs + (ttftMs ?? 0) : null) ??
    (completedMs !== undefined && startedMs !== undefined && completedMs >= startedMs
      ? completedMs - startedMs
      : null);

  const sessionId =
    (input.nativeSessionId ?? "").trim() ||
    (input.providerSessionId ?? "").trim() ||
    (input.threadId ?? "").trim();
  const instanceId = input.providerInstanceId.trim() || provider;
  const sourceDir = (input.sourceDir ?? "").trim() || `ledger://${instanceId}`;
  const catalogDisplayName = input.catalogDisplayName?.trim() || null;

  return {
    provider,
    recordKey: `live:${instanceId}:${input.providerTurn.id}`,
    sourceOrigin: "live_turn",
    sessionId,
    threadId: input.threadId ?? null,
    providerInstanceId: instanceId,
    sourceDir,
    timestampMs: Math.trunc(timestampMs),
    model,
    rateModel: null,
    catalogDisplayName,
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cachedInput,
    cacheCreationTokens: cacheCreation,
    cacheCreation1hTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
    reportedCostUsd: null,
    speed: "standard",
    ttftMs,
    durationMs,
  };
}

/**
 * Converts a `UsageLedgerRecordRow` back into a `UsageRecord` accepted by `UsageAggregator`.
 */
export function ledgerRowToUsageRecord(
  row: UsageLedgerRecordRow,
): UsageRecord & { readonly catalogDisplayName?: string } {
  return {
    provider: row.provider,
    timestampMs: row.timestampMs,
    model: row.model,
    ...(row.rateModel ? { rateModel: row.rateModel } : {}),
    ...(row.catalogDisplayName ? { catalogDisplayName: row.catalogDisplayName } : {}),
    sessionId: row.sessionId,
    totals: {
      uncachedInputTokens: row.uncachedInputTokens,
      cachedInputTokens: row.cachedInputTokens,
      cacheCreationTokens: row.cacheCreationTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
    },
    ...(row.cacheCreation1hTokens > 0 ? { cacheCreation1hTokens: row.cacheCreation1hTokens } : {}),
    reportedCostUsd: row.reportedCostUsd ?? null,
    speed: row.speed ?? "standard",
    dedupeKey: row.recordKey,
    ...(row.ttftMs !== null && row.ttftMs !== undefined ? { ttftMs: row.ttftMs } : {}),
    ...(row.durationMs !== null && row.durationMs !== undefined
      ? { durationMs: row.durationMs }
      : {}),
  };
}

function decodeSqlRecordRow(row: SqlUsageLedgerRecordRow): UsageLedgerRecordRow | null {
  if (!VALID_USAGE_PROVIDERS.has(row.provider as UsageProviderKind)) return null;
  const origin: UsageLedgerOrigin = VALID_ORIGINS.has(row.source_origin as UsageLedgerOrigin)
    ? (row.source_origin as UsageLedgerOrigin)
    : "scan";
  const speed: UsageSpeedKind | null =
    row.speed !== null && VALID_SPEEDS.has(row.speed as UsageSpeedKind)
      ? (row.speed as UsageSpeedKind)
      : null;
  const provider = row.provider as UsageProviderKind;
  return {
    provider,
    recordKey: row.record_key,
    sourceOrigin: origin,
    sessionId: row.session_id,
    threadId: row.thread_id,
    providerInstanceId: row.provider_instance_id,
    sourceDir: row.source_dir,
    timestampMs: row.timestamp_ms,
    model: normalizeModelForLedger(provider, row.model),
    rateModel: row.rate_model,
    catalogDisplayName: row.catalog_display_name,
    uncachedInputTokens: toNonNegativeInt(row.uncached_input_tokens),
    cachedInputTokens: toNonNegativeInt(row.cached_input_tokens),
    cacheCreationTokens: toNonNegativeInt(row.cache_creation_tokens),
    cacheCreation1hTokens: toNonNegativeInt(row.cache_creation_1h_tokens),
    outputTokens: toNonNegativeInt(row.output_tokens),
    reasoningTokens: toNonNegativeInt(row.reasoning_tokens),
    reportedCostUsd: toFiniteNullableNumber(row.reported_cost_usd),
    speed,
    ttftMs: toFiniteNullableNumber(row.ttft_ms),
    durationMs: toFiniteNullableNumber(row.duration_ms),
    firstSeenAtMs: row.first_seen_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function parseJsonSafe(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildRecordFromProviderTurnSqlRow(
  row: SqlProviderTurnBackfillRow,
  fallbackTimestampMs: number,
  catalogLookup?: CatalogDisplayNameLookup,
): UsageLedgerWriteRecord | null {
  const turnPayload = parseJsonSafe(row.turn_payload_json);
  if (turnPayload === null) return null;
  const usage = extractTurnTokenUsage(turnPayload.turnTokenUsage);
  if (usage === null) return null;

  const providerThreadPayload = parseJsonSafe(row.provider_thread_payload_json);
  const threadPayload = parseJsonSafe(row.thread_payload_json);
  const rawModelSelection = threadPayload?.modelSelection;
  const modelSelection =
    typeof rawModelSelection === "object" && rawModelSelection !== null
      ? (rawModelSelection as { readonly instanceId?: unknown; readonly model?: unknown })
      : undefined;

  const instanceId =
    (typeof providerThreadPayload?.providerInstanceId === "string" &&
      providerThreadPayload.providerInstanceId.trim()) ||
    (typeof modelSelection?.instanceId === "string" && modelSelection.instanceId.trim()) ||
    (row.provider ?? "dsh");
  const driver = (row.provider ?? instanceId).trim() || "dsh";
  const provider = mapDriverToUsageProvider(driver, instanceId);

  const sessionId =
    (typeof providerThreadPayload?.nativeSessionId === "string" &&
      providerThreadPayload.nativeSessionId.trim()) ||
    (row.provider_session_id?.trim() ?? "") ||
    row.thread_id;

  const rawModel =
    usage.models?.find((m) => m.trim().length > 0)?.trim() ??
    (typeof modelSelection?.model === "string" ? modelSelection.model.trim() : "") ??
    "unknown";
  const model = normalizeModelForLedger(provider, rawModel || "unknown");

  const startedMs = parseIsoToMillis(row.started_at);
  const completedMs = parseIsoToMillis(row.completed_at);
  const timestampMs = completedMs ?? startedMs ?? fallbackTimestampMs;
  const durationMs =
    toFiniteNullableNumber(usage.modelDurationMs) ??
    (completedMs !== null && startedMs !== null && completedMs >= startedMs
      ? completedMs - startedMs
      : null);

  const totalInput = toNonNegativeInt(usage.inputTokens);
  const cachedInput = toNonNegativeInt(usage.cachedInputTokens);
  const cacheCreation = toNonNegativeInt(usage.cacheCreationTokens);
  const uncachedInput = Math.max(0, totalInput - cachedInput - cacheCreation);
  const output = toNonNegativeInt(usage.outputTokens);
  const reasoning = Math.min(output, toNonNegativeInt(usage.reasoningTokens));
  if (uncachedInput + cachedInput + cacheCreation + output <= 0) return null;

  const catalogDisplayName = catalogLookup?.get(provider, model) ?? null;

  return {
    provider,
    recordKey: `live:${instanceId}:${row.provider_turn_id}`,
    sourceOrigin: "live_turn",
    sessionId,
    threadId: row.thread_id,
    providerInstanceId: instanceId,
    sourceDir: `ledger://${instanceId}`,
    timestampMs: Math.trunc(timestampMs),
    model,
    rateModel: null,
    catalogDisplayName,
    uncachedInputTokens: uncachedInput,
    cachedInputTokens: cachedInput,
    cacheCreationTokens: cacheCreation,
    cacheCreation1hTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
    reportedCostUsd: null,
    speed: "standard",
    ttftMs: toFiniteNullableNumber(usage.ttftMs),
    durationMs,
  };
}

export class UsageLedgerStore extends Context.Service<
  UsageLedgerStore,
  {
    readonly upsertRecords: (
      records: ReadonlyArray<UsageLedgerWriteRecord>,
    ) => Effect.Effect<number>;
    readonly upsertSources: (sources: ReadonlyArray<UsageLedgerSourceRow>) => Effect.Effect<void>;
    readonly listSources: () => Effect.Effect<ReadonlyArray<UsageLedgerSourceRow>>;
    readonly queryWindow: (input: {
      readonly sinceMs: number;
      readonly untilMs: number;
    }) => Effect.Effect<ReadonlyArray<UsageLedgerRecordRow>>;
    readonly repairAntigravityPlaceholders: () => Effect.Effect<number>;
    readonly backfillFromProviderTurns: (
      catalogLookup?: CatalogDisplayNameLookup,
    ) => Effect.Effect<number>;
    readonly flushThreadProviderTurns: (
      threadId: string,
      catalogLookup?: CatalogDisplayNameLookup,
    ) => Effect.Effect<number>;
    readonly getMeta: (key: string) => Effect.Effect<string | null>;
    readonly setMeta: (key: string, value: string) => Effect.Effect<void>;
  }
>()("@prismux/server/usage/UsageLedgerStore") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Idempotent table check so isolated SQLite tests work even without running all 108 migrations.
  const ensureTables = yield* Effect.cached(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS usage_ledger_records (
          provider TEXT NOT NULL,
          record_key TEXT NOT NULL,
          source_origin TEXT NOT NULL,
          session_id TEXT NOT NULL,
          thread_id TEXT,
          provider_instance_id TEXT,
          source_dir TEXT NOT NULL,
          timestamp_ms INTEGER NOT NULL,
          model TEXT NOT NULL,
          rate_model TEXT,
          catalog_display_name TEXT,
          uncached_input_tokens INTEGER NOT NULL,
          cached_input_tokens INTEGER NOT NULL,
          cache_creation_tokens INTEGER NOT NULL,
          cache_creation_1h_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL,
          reasoning_tokens INTEGER NOT NULL,
          reported_cost_usd REAL,
          speed TEXT,
          ttft_ms REAL,
          duration_ms REAL,
          first_seen_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (provider, record_key)
        ) WITHOUT ROWID
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS idx_usage_ledger_records_ts_provider
        ON usage_ledger_records (timestamp_ms, provider)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS idx_usage_ledger_records_session
        ON usage_ledger_records (provider, session_id, source_origin)
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS idx_usage_ledger_records_model_ts
        ON usage_ledger_records (model, timestamp_ms)
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS usage_ledger_sources (
          provider TEXT NOT NULL,
          resolved_home_path TEXT NOT NULL,
          host_id TEXT NOT NULL,
          volume_id TEXT NOT NULL,
          physical_source_id TEXT,
          last_seen_at_ms INTEGER NOT NULL,
          PRIMARY KEY (provider, resolved_home_path)
        ) WITHOUT ROWID
      `;
      yield* sql`
        CREATE TABLE IF NOT EXISTS usage_ledger_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )
      `;
    }).pipe(Effect.ignoreCause),
  );

  const upsertRecords = Effect.fn("UsageLedgerStore.upsertRecords")(function* (
    records: ReadonlyArray<UsageLedgerWriteRecord>,
  ) {
    if (records.length === 0) return 0;
    yield* ensureTables;
    const now = yield* Clock.currentTimeMillis;

    const writeBatch = sql.withTransaction(
      Effect.gen(function* () {
        for (let offset = 0; offset < records.length; offset += UPSERT_RECORDS_BATCH_SIZE) {
          const end = Math.min(records.length, offset + UPSERT_RECORDS_BATCH_SIZE);
          const count = end - offset;
          const params = new Array<string | number | null>(count * 23);
          let p = 0;
          for (let i = offset; i < end; i += 1) {
            const record = records[i]!;
            const normalizedModel = normalizeModelForLedger(record.provider, record.model);
            const rateModel = record.rateModel?.trim() || null;
            const catalogDisplayName = record.catalogDisplayName?.trim() || null;
            const speed = record.speed ?? "standard";
            params[p++] = record.provider;
            params[p++] = record.recordKey;
            params[p++] = record.sourceOrigin;
            params[p++] = record.sessionId;
            params[p++] = record.threadId ?? null;
            params[p++] = record.providerInstanceId ?? null;
            params[p++] = record.sourceDir;
            params[p++] = Math.trunc(record.timestampMs);
            params[p++] = normalizedModel;
            params[p++] = rateModel;
            params[p++] = catalogDisplayName;
            params[p++] = toNonNegativeInt(record.uncachedInputTokens);
            params[p++] = toNonNegativeInt(record.cachedInputTokens);
            params[p++] = toNonNegativeInt(record.cacheCreationTokens);
            params[p++] = toNonNegativeInt(record.cacheCreation1hTokens);
            params[p++] = toNonNegativeInt(record.outputTokens);
            params[p++] = toNonNegativeInt(record.reasoningTokens);
            params[p++] = toFiniteNullableNumber(record.reportedCostUsd);
            params[p++] = speed;
            params[p++] = toFiniteNullableNumber(record.ttftMs);
            params[p++] = toFiniteNullableNumber(record.durationMs);
            params[p++] = now;
            params[p++] = now;
          }
          const statement =
            count === UPSERT_RECORDS_BATCH_SIZE
              ? UPSERT_RECORDS_FULL_BATCH_SQL
              : buildUpsertRecordsSql(count);
          yield* sql.unsafe(statement, params);
        }
      }),
    );

    return yield* writeBatch.pipe(
      Effect.as(records.length),
      Effect.catchCause((cause) =>
        Effect.logWarning("usage-ledger.upsert-records-failed", {
          count: records.length,
          cause,
        }).pipe(Effect.as(0)),
      ),
    );
  });

  const upsertSources = Effect.fn("UsageLedgerStore.upsertSources")(function* (
    sources: ReadonlyArray<UsageLedgerSourceRow>,
  ) {
    if (sources.length === 0) return;
    yield* ensureTables;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (let offset = 0; offset < sources.length; offset += UPSERT_SOURCES_BATCH_SIZE) {
            const end = Math.min(sources.length, offset + UPSERT_SOURCES_BATCH_SIZE);
            const count = end - offset;
            const params = new Array<string | number | null>(count * 6);
            let p = 0;
            for (let i = offset; i < end; i += 1) {
              const source = sources[i]!;
              params[p++] = source.provider;
              params[p++] = source.resolvedHomePath;
              params[p++] = source.hostId;
              params[p++] = source.volumeId;
              params[p++] = source.physicalSourceId ?? null;
              params[p++] = Math.trunc(source.lastSeenAtMs);
            }
            const statement =
              count === UPSERT_SOURCES_BATCH_SIZE
                ? UPSERT_SOURCES_FULL_BATCH_SQL
                : buildUpsertSourcesSql(count);
            yield* sql.unsafe(statement, params);
          }
        }),
      )
      .pipe(Effect.ignoreCause);
  });

  const listSources = Effect.fn("UsageLedgerStore.listSources")(function* () {
    yield* ensureTables;
    const rows = yield* sql<SqlUsageLedgerSourceRow>`
      SELECT provider, resolved_home_path, host_id, volume_id, physical_source_id, last_seen_at_ms
      FROM usage_ledger_sources
    `.pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SqlUsageLedgerSourceRow>)));
    const result: Array<UsageLedgerSourceRow> = [];
    for (const row of rows) {
      if (!VALID_USAGE_PROVIDERS.has(row.provider as UsageProviderKind)) continue;
      result.push({
        provider: row.provider as UsageProviderKind,
        resolvedHomePath: row.resolved_home_path,
        hostId: row.host_id,
        volumeId: row.volume_id,
        physicalSourceId: row.physical_source_id,
        lastSeenAtMs: row.last_seen_at_ms,
      });
    }
    return result;
  });

  const queryWindow = Effect.fn("UsageLedgerStore.queryWindow")(function* (input: {
    readonly sinceMs: number;
    readonly untilMs: number;
  }) {
    yield* ensureTables;
    const rows = yield* sql<SqlUsageLedgerRecordRow>`
      SELECT
        r.provider,
        r.record_key,
        r.source_origin,
        r.session_id,
        r.thread_id,
        r.provider_instance_id,
        r.source_dir,
        r.timestamp_ms,
        r.model,
        r.rate_model,
        r.catalog_display_name,
        r.uncached_input_tokens,
        r.cached_input_tokens,
        r.cache_creation_tokens,
        r.cache_creation_1h_tokens,
        r.output_tokens,
        r.reasoning_tokens,
        r.reported_cost_usd,
        r.speed,
        r.ttft_ms,
        r.duration_ms,
        r.first_seen_at_ms,
        r.updated_at_ms
      FROM usage_ledger_records r
      WHERE r.timestamp_ms >= ${Math.trunc(input.sinceMs)}
        AND r.timestamp_ms < ${Math.trunc(input.untilMs)}
        AND (
          r.source_origin != 'live_turn'
          OR r.session_id = ''
          OR NOT EXISTS (
            SELECT 1
            FROM usage_ledger_records g
            WHERE g.provider = r.provider
              AND g.session_id = r.session_id
              AND g.source_origin IN ('transcript', 'scan', 'cache_backfill')
          )
        )
      ORDER BY r.timestamp_ms ASC, r.provider ASC, r.record_key ASC
    `.pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SqlUsageLedgerRecordRow>)));

    const decoded: Array<UsageLedgerRecordRow> = [];
    for (const row of rows) {
      const parsed = decodeSqlRecordRow(row);
      if (parsed !== null) decoded.push(parsed);
    }
    return decoded;
  });

  const getMeta = Effect.fn("UsageLedgerStore.getMeta")(function* (key: string) {
    yield* ensureTables;
    const rows = yield* sql<{ readonly value: string }>`
      SELECT value FROM usage_ledger_meta WHERE key = ${key}
    `.pipe(
      Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<{ readonly value: string }>)),
    );
    return rows[0]?.value ?? null;
  });

  const setMeta = Effect.fn("UsageLedgerStore.setMeta")(function* (key: string, value: string) {
    yield* ensureTables;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO usage_ledger_meta (key, value, updated_at_ms)
      VALUES (${key}, ${value}, ${now})
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at_ms = excluded.updated_at_ms
    `.pipe(Effect.catchCause(() => Effect.void));
  });

  const repairAntigravityPlaceholders = Effect.fn("UsageLedgerStore.repairAntigravityPlaceholders")(
    function* () {
      yield* ensureTables;
      const rows = yield* sql<{ readonly record_key: string; readonly model: string }>`
        SELECT record_key, model
        FROM usage_ledger_records
        WHERE provider = 'antigravity'
          AND model LIKE 'antigravity-model-%'
      `.pipe(
        Effect.catchCause(() =>
          Effect.succeed(
            [] as ReadonlyArray<{ readonly record_key: string; readonly model: string }>,
          ),
        ),
      );
      if (rows.length === 0) {
        const already = yield* getMeta(AGY_PLACEHOLDER_REPAIR_META_KEY);
        if (already === null) yield* setMeta(AGY_PLACEHOLDER_REPAIR_META_KEY, "0");
        return 0;
      }

      const now = yield* Clock.currentTimeMillis;
      let repaired = 0;
      const keysByResolved = new Map<string, Array<string>>();
      let totalUpdates = 0;
      for (const row of rows) {
        const resolved = resolveAntigravityPlaceholderModel(row.model);
        if (resolved !== null && resolved !== row.model) {
          let group = keysByResolved.get(resolved);
          if (group === undefined) {
            group = [];
            keysByResolved.set(resolved, group);
          }
          group.push(row.record_key);
          totalUpdates += 1;
        }
      }
      if (totalUpdates > 0) {
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              for (const [resolved, recordKeys] of keysByResolved) {
                for (let offset = 0; offset < recordKeys.length; offset += REPAIR_IN_BATCH_SIZE) {
                  const slice = recordKeys.slice(offset, offset + REPAIR_IN_BATCH_SIZE);
                  const placeholders = slice.map(() => "?").join(",");
                  yield* sql.unsafe(
                    `UPDATE usage_ledger_records SET model = ?, updated_at_ms = ? WHERE provider = 'antigravity' AND record_key IN (${placeholders})`,
                    [resolved, now, ...slice],
                  );
                }
              }
            }),
          )
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                repaired = totalUpdates;
              }),
            ),
            Effect.ignoreCause,
          );
      }
      yield* setMeta(AGY_PLACEHOLDER_REPAIR_META_KEY, String(repaired));
      return repaired;
    },
  );

  const backfillFromProviderTurns = Effect.fn("UsageLedgerStore.backfillFromProviderTurns")(
    function* (catalogLookup?: CatalogDisplayNameLookup) {
      yield* ensureTables;
      const rows = yield* sql<SqlProviderTurnBackfillRow>`
        SELECT
          pt.provider_turn_id,
          pt.thread_id,
          pt.started_at,
          pt.completed_at,
          pt.payload_json AS turn_payload_json,
          pth.provider,
          pth.provider_session_id,
          pth.payload_json AS provider_thread_payload_json,
          th.payload_json AS thread_payload_json
        FROM orchestration_v2_projection_provider_turns pt
        LEFT JOIN orchestration_v2_projection_provider_threads pth
          ON pth.provider_thread_id = pt.provider_thread_id
        LEFT JOIN orchestration_v2_projection_threads th
          ON th.thread_id = pt.thread_id
        WHERE pt.status IN ('completed', 'failed', 'interrupted', 'cancelled')
          AND pt.payload_json LIKE '%turnTokenUsage%'
      `.pipe(
        Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SqlProviderTurnBackfillRow>)),
      );

      const fallbackTimestampMs = yield* Clock.currentTimeMillis;
      const batch: Array<UsageLedgerWriteRecord> = [];
      for (const row of rows) {
        const record = buildRecordFromProviderTurnSqlRow(row, fallbackTimestampMs, catalogLookup);
        if (record !== null) batch.push(record);
      }
      if (batch.length === 0) return 0;
      return yield* upsertRecords(batch);
    },
  );

  const flushThreadProviderTurns = Effect.fn("UsageLedgerStore.flushThreadProviderTurns")(
    function* (threadId: string, catalogLookup?: CatalogDisplayNameLookup) {
      yield* ensureTables;
      const rows = yield* sql<SqlProviderTurnBackfillRow>`
        SELECT
          pt.provider_turn_id,
          pt.thread_id,
          pt.started_at,
          pt.completed_at,
          pt.payload_json AS turn_payload_json,
          pth.provider,
          pth.provider_session_id,
          pth.payload_json AS provider_thread_payload_json,
          th.payload_json AS thread_payload_json
        FROM orchestration_v2_projection_provider_turns pt
        LEFT JOIN orchestration_v2_projection_provider_threads pth
          ON pth.provider_thread_id = pt.provider_thread_id
        LEFT JOIN orchestration_v2_projection_threads th
          ON th.thread_id = pt.thread_id
        WHERE pt.thread_id = ${threadId}
          AND pt.payload_json LIKE '%turnTokenUsage%'
      `.pipe(
        Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SqlProviderTurnBackfillRow>)),
      );

      const fallbackTimestampMs = yield* Clock.currentTimeMillis;
      const batch: Array<UsageLedgerWriteRecord> = [];
      for (const row of rows) {
        const record = buildRecordFromProviderTurnSqlRow(row, fallbackTimestampMs, catalogLookup);
        if (record !== null) batch.push(record);
      }
      if (batch.length === 0) return 0;
      return yield* upsertRecords(batch);
    },
  );

  return {
    upsertRecords,
    upsertSources,
    listSources,
    queryWindow,
    repairAntigravityPlaceholders,
    backfillFromProviderTurns,
    flushThreadProviderTurns,
    getMeta,
    setMeta,
  } as const;
});

export const layer = Layer.effect(UsageLedgerStore, make);
