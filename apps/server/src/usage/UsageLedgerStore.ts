import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import {
  resolveUsageProviderKind,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type TurnTokenUsage,
  type UsageProviderKind,
  type UsageSpeedKind,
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
  readonly decodeMs?: number | null;
  readonly turnStartedAtMs?: number | null;
  readonly recordVersion?: number;
}

export interface UsageLedgerRecordRow extends UsageLedgerWriteRecord {
  readonly cacheCreation1hTokens: number;
  readonly firstSeenAtMs: number;
  readonly updatedAtMs: number;
  readonly recordVersion: number;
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
  readonly decode_ms: number | null;
  readonly turn_started_at_ms: number | null;
  readonly first_seen_at_ms: number;
  readonly updated_at_ms: number;
  readonly record_version: number;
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
  "acp",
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

export const CURRENT_USAGE_LEDGER_RECORD_VERSION = 2 as const;

const AGY_PLACEHOLDER_REPAIR_META_KEY = "agy_placeholder_repair_v1";
// 400 rows × 26 bind params = 10,400 params (well under SQLite's 32,766 variable limit).
const UPSERT_RECORDS_BATCH_SIZE = 400;
const UPSERT_SOURCES_BATCH_SIZE = 200;
const REPAIR_IN_BATCH_SIZE = 500;

const UPSERT_RECORD_ROW_PLACEHOLDERS = `(${Array.from({ length: 26 }, () => "?").join(",")})`;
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
    decode_ms,
    turn_started_at_ms,
    first_seen_at_ms,
    updated_at_ms,
    record_version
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
      WHEN length(excluded.session_id) > 0
        AND excluded.session_id NOT LIKE 'provider-session:%'
        AND (
          length(usage_ledger_records.session_id) = 0
          OR usage_ledger_records.session_id LIKE 'provider-session:%'
          OR (
            usage_ledger_records.thread_id IS NOT NULL
            AND usage_ledger_records.session_id = usage_ledger_records.thread_id
          )
        )
        THEN excluded.session_id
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
    timestamp_ms = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.timestamp_ms
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.timestamp_ms
      ELSE MIN(usage_ledger_records.timestamp_ms, excluded.timestamp_ms)
    END,
    model = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        AND excluded.model != 'unknown'
        AND excluded.model NOT LIKE 'antigravity-model-%'
        THEN excluded.model
      WHEN (usage_ledger_records.model = 'unknown' OR usage_ledger_records.model LIKE 'antigravity-model-%')
        AND excluded.model != 'unknown'
        AND excluded.model NOT LIKE 'antigravity-model-%'
        THEN excluded.model
      ELSE usage_ledger_records.model
    END,
    rate_model = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.rate_model
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.rate_model
      ELSE COALESCE(excluded.rate_model, usage_ledger_records.rate_model)
    END,
    catalog_display_name = COALESCE(
      usage_ledger_records.catalog_display_name,
      excluded.catalog_display_name
    ),
    uncached_input_tokens = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.uncached_input_tokens
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.uncached_input_tokens
      ELSE MAX(usage_ledger_records.uncached_input_tokens, excluded.uncached_input_tokens)
    END,
    cached_input_tokens = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.cached_input_tokens
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.cached_input_tokens
      ELSE MAX(usage_ledger_records.cached_input_tokens, excluded.cached_input_tokens)
    END,
    cache_creation_tokens = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.cache_creation_tokens
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.cache_creation_tokens
      ELSE MAX(usage_ledger_records.cache_creation_tokens, excluded.cache_creation_tokens)
    END,
    cache_creation_1h_tokens = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.cache_creation_1h_tokens
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.cache_creation_1h_tokens
      ELSE MAX(usage_ledger_records.cache_creation_1h_tokens, excluded.cache_creation_1h_tokens)
    END,
    output_tokens = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.output_tokens
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.output_tokens
      ELSE MAX(usage_ledger_records.output_tokens, excluded.output_tokens)
    END,
    reasoning_tokens = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.reasoning_tokens
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.reasoning_tokens
      ELSE MAX(usage_ledger_records.reasoning_tokens, excluded.reasoning_tokens)
    END,
    reported_cost_usd = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.reported_cost_usd
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.reported_cost_usd
      WHEN usage_ledger_records.reported_cost_usd IS NULL THEN excluded.reported_cost_usd
      WHEN excluded.reported_cost_usd IS NULL THEN usage_ledger_records.reported_cost_usd
      ELSE MAX(usage_ledger_records.reported_cost_usd, excluded.reported_cost_usd)
    END,
    speed = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN COALESCE(excluded.speed, usage_ledger_records.speed)
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.speed
      WHEN excluded.speed IS NOT NULL AND excluded.speed != 'standard' THEN excluded.speed
      ELSE COALESCE(usage_ledger_records.speed, excluded.speed)
    END,
    ttft_ms = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.ttft_ms
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.ttft_ms
      ELSE COALESCE(excluded.ttft_ms, usage_ledger_records.ttft_ms)
    END,
    duration_ms = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.duration_ms
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.duration_ms
      ELSE COALESCE(excluded.duration_ms, usage_ledger_records.duration_ms)
    END,
    decode_ms = CASE
      WHEN excluded.record_version > usage_ledger_records.record_version
        THEN excluded.decode_ms
      WHEN excluded.record_version < usage_ledger_records.record_version
        THEN usage_ledger_records.decode_ms
      ELSE COALESCE(excluded.decode_ms, usage_ledger_records.decode_ms)
    END,
    turn_started_at_ms = CASE
      WHEN excluded.record_version >= usage_ledger_records.record_version
        THEN COALESCE(excluded.turn_started_at_ms, usage_ledger_records.turn_started_at_ms)
      ELSE usage_ledger_records.turn_started_at_ms
    END,
    record_version = MAX(usage_ledger_records.record_version, excluded.record_version),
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
 * Maps any server provider driver kind / instanceId / ACP agentId to a schema-valid
 * `UsageProviderKind` (keeping `USAGE_CONTRACT_VERSION = 6` 100% backward compatible while
 * routing non-DSH ACP Registry agents cleanly into `"acp"` and retaining exact
 * `provider_instance_id` and `model` in the persistent ledger).
 */
export function mapDriverToUsageProvider(
  driver: string,
  providerInstanceId?: string,
  agentId?: string,
): UsageProviderKind {
  return resolveUsageProviderKind({ driver, providerInstanceId, agentId });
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
  > &
    Partial<Pick<OrchestrationV2ProviderTurn, "nativeThreadRef" | "model">>;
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
    input.providerTurn.model?.trim() ??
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
  const rawDecodeMs = toFiniteNullableNumber(usage.decodeMs);
  const decodeMs = rawDecodeMs !== null && rawDecodeMs > 0 ? rawDecodeMs : null;
  const durationMs =
    toFiniteNullableNumber(usage.modelDurationMs) ??
    (decodeMs !== null ? decodeMs + (ttftMs ?? 0) : null) ??
    (completedMs !== undefined && startedMs !== undefined && completedMs >= startedMs
      ? completedMs - startedMs
      : null);

  const sessionId =
    (input.nativeSessionId ?? "").trim() ||
    (input.providerTurn.nativeThreadRef?.nativeId ?? "").trim() ||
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
    decodeMs,
    turnStartedAtMs: startedMs !== undefined ? Math.trunc(startedMs) : null,
    recordVersion: CURRENT_USAGE_LEDGER_RECORD_VERSION,
  };
}

/**
 * Converts a `UsageLedgerRecordRow` back into a `UsageRecord` accepted by `UsageAggregator`.
 */
export function ledgerRowToUsageRecord(row: UsageLedgerRecordRow): UsageRecord & {
  readonly catalogDisplayName?: string;
  readonly providerInstanceId?: string;
  readonly durationIncludesNonDecode?: boolean;
} {
  const hasDecodeMs =
    row.decodeMs !== null &&
    row.decodeMs !== undefined &&
    Number.isFinite(row.decodeMs) &&
    row.decodeMs > 0;
  return {
    provider: row.provider,
    timestampMs: row.timestampMs,
    model: row.model,
    ...(row.rateModel ? { rateModel: row.rateModel } : {}),
    ...(row.catalogDisplayName ? { catalogDisplayName: row.catalogDisplayName } : {}),
    ...(row.providerInstanceId ? { providerInstanceId: row.providerInstanceId } : {}),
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
    ...(hasDecodeMs ? { decodeMs: row.decodeMs } : {}),
    ...(row.durationMs !== null && row.durationMs !== undefined
      ? { durationMs: row.durationMs }
      : {}),
    ...(row.sourceOrigin === "live_turn" && !hasDecodeMs
      ? { durationIncludesNonDecode: true }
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
    decodeMs: toFiniteNullableNumber(row.decode_ms),
    turnStartedAtMs: toFiniteNullableNumber(row.turn_started_at_ms),
    firstSeenAtMs: row.first_seen_at_ms,
    updatedAtMs: row.updated_at_ms,
    recordVersion:
      typeof row.record_version === "number" && Number.isFinite(row.record_version)
        ? Math.trunc(row.record_version)
        : 1,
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
    (row.provider ?? "acp");
  const driver =
    (typeof providerThreadPayload?.driver === "string" && providerThreadPayload.driver.trim()) ||
    (typeof (turnPayload.nativeThreadRef as { readonly driver?: unknown } | null | undefined)
      ?.driver === "string" &&
      (turnPayload.nativeThreadRef as { readonly driver: string }).driver.trim()) ||
    (typeof (
      providerThreadPayload?.nativeThreadRef as { readonly driver?: unknown } | null | undefined
    )?.driver === "string" &&
      (providerThreadPayload!.nativeThreadRef as { readonly driver: string }).driver.trim()) ||
    (row.provider ?? instanceId).trim() ||
    "acp";
  const provider = mapDriverToUsageProvider(driver, instanceId);

  const turnNativeId =
    typeof (turnPayload.nativeThreadRef as { readonly nativeId?: unknown } | null | undefined)
      ?.nativeId === "string"
      ? (turnPayload.nativeThreadRef as { readonly nativeId: string }).nativeId.trim()
      : "";
  const threadNativeId =
    typeof (
      providerThreadPayload?.nativeThreadRef as { readonly nativeId?: unknown } | null | undefined
    )?.nativeId === "string"
      ? (providerThreadPayload!.nativeThreadRef as { readonly nativeId: string }).nativeId.trim()
      : "";
  const sessionId =
    turnNativeId ||
    threadNativeId ||
    (typeof providerThreadPayload?.nativeSessionId === "string" &&
      providerThreadPayload.nativeSessionId.trim()) ||
    (row.provider_session_id?.trim() ?? "") ||
    row.thread_id;

  const rawModel =
    usage.models?.find((m) => m.trim().length > 0)?.trim() ??
    (typeof turnPayload.model === "string" && turnPayload.model.trim().length > 0
      ? turnPayload.model.trim()
      : undefined) ??
    (typeof modelSelection?.model === "string" && modelSelection.model.trim().length > 0
      ? modelSelection.model.trim()
      : undefined) ??
    "unknown";
  const model = normalizeModelForLedger(provider, rawModel || "unknown");

  const startedMs = parseIsoToMillis(row.started_at);
  const completedMs = parseIsoToMillis(row.completed_at);
  const timestampMs = completedMs ?? startedMs ?? fallbackTimestampMs;
  const ttftMs = toFiniteNullableNumber(usage.ttftMs);
  const rawDecodeMs = toFiniteNullableNumber(usage.decodeMs);
  const decodeMs = rawDecodeMs !== null && rawDecodeMs > 0 ? rawDecodeMs : null;
  const durationMs =
    toFiniteNullableNumber(usage.modelDurationMs) ??
    (decodeMs !== null ? decodeMs + (ttftMs ?? 0) : null) ??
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
    ttftMs,
    durationMs,
    decodeMs,
    turnStartedAtMs: startedMs !== null ? Math.trunc(startedMs) : null,
    recordVersion: CURRENT_USAGE_LEDGER_RECORD_VERSION,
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
    readonly pruneStaleSessionRecords: (input: {
      readonly provider: UsageProviderKind;
      readonly sessionIds: ReadonlyArray<string>;
      readonly minRecordVersion: number;
    }) => Effect.Effect<number>;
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
          decode_ms REAL,
          turn_started_at_ms INTEGER,
          first_seen_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          record_version INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (provider, record_key)
        ) WITHOUT ROWID
      `;
      const existingColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(usage_ledger_records)
      `.pipe(NodeSqliteClient.readOnly);
      const columnNames = new Set(existingColumns.map((column) => column.name));
      if (!columnNames.has("decode_ms")) {
        yield* sql`ALTER TABLE usage_ledger_records ADD COLUMN decode_ms REAL`;
      }
      if (!columnNames.has("turn_started_at_ms")) {
        yield* sql`ALTER TABLE usage_ledger_records ADD COLUMN turn_started_at_ms INTEGER`;
      }
      if (!columnNames.has("record_version")) {
        yield* sql`
          ALTER TABLE usage_ledger_records
          ADD COLUMN record_version INTEGER NOT NULL DEFAULT 1
        `;
      }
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
          const params = new Array<string | number | null>(count * 26);
          let p = 0;
          for (let i = offset; i < end; i += 1) {
            const record = records[i]!;
            const normalizedModel = normalizeModelForLedger(record.provider, record.model);
            const rateModel = record.rateModel?.trim() || null;
            const catalogDisplayName = record.catalogDisplayName?.trim() || null;
            const speed = record.speed ?? "standard";
            const rawDecodeMs = toFiniteNullableNumber(record.decodeMs);
            const decodeMs = rawDecodeMs !== null && rawDecodeMs > 0 ? rawDecodeMs : null;
            const rawTurnStarted = toFiniteNullableNumber(record.turnStartedAtMs);
            const turnStartedAtMs = rawTurnStarted !== null ? Math.trunc(rawTurnStarted) : null;
            const recordVersion =
              typeof record.recordVersion === "number" &&
              Number.isFinite(record.recordVersion) &&
              record.recordVersion >= 1
                ? Math.trunc(record.recordVersion)
                : CURRENT_USAGE_LEDGER_RECORD_VERSION;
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
            params[p++] = decodeMs;
            params[p++] = turnStartedAtMs;
            params[p++] = now;
            params[p++] = now;
            params[p++] = recordVersion;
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
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SqlUsageLedgerSourceRow>)),
    );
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
        r.decode_ms,
        r.turn_started_at_ms,
        r.first_seen_at_ms,
        r.updated_at_ms,
        r.record_version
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
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SqlUsageLedgerRecordRow>)),
    );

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
      NodeSqliteClient.readOnly,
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
        NodeSqliteClient.readOnly,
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
        NodeSqliteClient.readOnly,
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
        NodeSqliteClient.readOnly,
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

  const pruneStaleSessionRecords = Effect.fn("UsageLedgerStore.pruneStaleSessionRecords")(
    function* (input: {
      readonly provider: UsageProviderKind;
      readonly sessionIds: ReadonlyArray<string>;
      readonly minRecordVersion: number;
    }) {
      const uniqueSessions = [...new Set(input.sessionIds.map((id) => id.trim()).filter(Boolean))];
      if (uniqueSessions.length === 0) return 0;
      yield* ensureTables;
      const minVersion = Math.max(1, Math.trunc(input.minRecordVersion));
      let removed = 0;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            for (let offset = 0; offset < uniqueSessions.length; offset += REPAIR_IN_BATCH_SIZE) {
              const slice = uniqueSessions.slice(offset, offset + REPAIR_IN_BATCH_SIZE);
              const placeholders = slice.map(() => "?").join(",");
              const countRows = yield* sql
                .unsafe<{ readonly cnt: number }>(
                  `SELECT COUNT(*) AS cnt FROM usage_ledger_records WHERE provider = ? AND source_origin IN ('scan', 'cache_backfill') AND record_version < ? AND session_id IN (${placeholders})`,
                  [input.provider, minVersion, ...slice],
                )
                .pipe(NodeSqliteClient.readOnly);
              const toDelete = countRows[0]?.cnt ?? 0;
              if (toDelete > 0) {
                yield* sql.unsafe(
                  `DELETE FROM usage_ledger_records WHERE provider = ? AND source_origin IN ('scan', 'cache_backfill') AND record_version < ? AND session_id IN (${placeholders})`,
                  [input.provider, minVersion, ...slice],
                );
                removed += toDelete;
              }
            }
          }),
        )
        .pipe(Effect.ignoreCause);
      return removed;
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
    pruneStaleSessionRecords,
    getMeta,
    setMeta,
  } as const;
});

export const layer = Layer.effect(UsageLedgerStore, make);
