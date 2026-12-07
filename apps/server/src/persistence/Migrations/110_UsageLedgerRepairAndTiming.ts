import { resolveUsageProviderKind, type UsageProviderKind } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface LiveTurnLedgerRow {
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

interface ProviderTurnProjectionRow {
  readonly provider_turn_id: string;
  readonly started_at: string | null;
  readonly turn_payload_json: string;
  readonly pth_provider: string | null;
  readonly pth_payload_json: string | null;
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

function readNestedNativeId(payload: Record<string, unknown> | null): string | null {
  if (payload === null) return null;
  const nativeThreadRef = payload.nativeThreadRef;
  if (typeof nativeThreadRef === "object" && nativeThreadRef !== null) {
    const nativeId = (nativeThreadRef as { readonly nativeId?: unknown }).nativeId;
    if (typeof nativeId === "string" && nativeId.trim().length > 0) {
      return nativeId.trim();
    }
  }
  return null;
}

function parseIsoMillis(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function isPlaceholderSessionId(sessionId: string, threadId: string | null): boolean {
  const trimmed = sessionId.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith("provider-session:")) return true;
  if (threadId !== null && trimmed === threadId.trim()) return true;
  return false;
}

function extractProviderTurnIdFromRecordKey(
  recordKey: string,
  providerInstanceId: string | null,
): string | null {
  if (!recordKey.startsWith("live:")) return null;
  if (providerInstanceId !== null && providerInstanceId.length > 0) {
    const exactPrefix = `live:${providerInstanceId}:`;
    if (recordKey.startsWith(exactPrefix)) {
      const candidate = recordKey.slice(exactPrefix.length);
      if (candidate.length > 0) return candidate;
    }
  }
  const lastColon = recordKey.lastIndexOf(":");
  if (lastColon <= 4 || lastColon >= recordKey.length - 1) return null;
  return recordKey.slice(lastColon + 1);
}

function shouldRemapOrphanDshInstance(instanceId: string): boolean {
  const lower = instanceId.trim().toLowerCase();
  if (lower.length === 0) return false;
  if (lower === "dsh" || lower.includes("deepseek") || /(?:^|[:\-_])dsh(?:$|[:\-_])/u.test(lower)) {
    return false;
  }
  return (
    lower.startsWith("acp:") ||
    lower.startsWith("acp-") ||
    lower.startsWith("claude") ||
    lower.startsWith("codex") ||
    lower.startsWith("antigravity") ||
    lower === "agy" ||
    lower.startsWith("opencode") ||
    lower.startsWith("pi:") ||
    lower === "pi"
  );
}

/**
 * Lossless self-healing upgrade for `usage_ledger_records`:
 * 1. Adds `decode_ms`, `turn_started_at_ms`, and `record_version` columns idempotently.
 * 2. Repairs historical `live_turn` rows using persisted V2 provider-turn/thread projections:
 *    - replaces placeholder `provider-session:...` / `thread_id` `session_id` with real `nativeThreadRef.nativeId`;
 *    - backfills `turn_started_at_ms` and `decode_ms`;
 *    - restores misrouted non-DSH rows (previously defaulted to `"dsh"`) to their canonical provider (`"acp"` / native family).
 * 3. Removes redundant `live_turn` rows already covered by granular `transcript`/`scan`/`cache_backfill` rows
 *    for the same `(provider, session_id)` while preserving 100% of deleted-session `v1` history.
 * 4. Clears physically impossible legacy timings (e.g. `ttft_ms > duration_ms`, negative or zero durations).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const existingColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(usage_ledger_records)
  `;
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

  const liveTurnRows = yield* sql<LiveTurnLedgerRow>`
    SELECT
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
    FROM usage_ledger_records
    WHERE source_origin = 'live_turn'
  `;

  if (liveTurnRows.length > 0) {
    const turnRows = yield* sql<ProviderTurnProjectionRow>`
      SELECT
        pt.provider_turn_id,
        pt.started_at,
        pt.payload_json AS turn_payload_json,
        pth.provider AS pth_provider,
        pth.payload_json AS pth_payload_json
      FROM orchestration_v2_projection_provider_turns pt
      LEFT JOIN orchestration_v2_projection_provider_threads pth
        ON pth.provider_thread_id = pt.provider_thread_id
      WHERE pt.payload_json LIKE '%turnTokenUsage%'
    `.pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<ProviderTurnProjectionRow>)));

    const turnsById = new Map<string, ProviderTurnProjectionRow>();
    for (const turn of turnRows) {
      turnsById.set(turn.provider_turn_id, turn);
    }

    for (const row of liveTurnRows) {
      const turnId = extractProviderTurnIdFromRecordKey(row.record_key, row.provider_instance_id);
      const projection = turnId !== null ? turnsById.get(turnId) : undefined;
      const turnPayload = parseJsonSafe(projection?.turn_payload_json);
      const pthPayload = parseJsonSafe(projection?.pth_payload_json);

      const pthDriver =
        typeof pthPayload?.driver === "string" && pthPayload.driver.trim().length > 0
          ? pthPayload.driver.trim()
          : undefined;
      const instanceId =
        (typeof pthPayload?.providerInstanceId === "string" &&
          pthPayload.providerInstanceId.trim()) ||
        row.provider_instance_id?.trim() ||
        projection?.pth_provider?.trim() ||
        "";

      let repairedProvider: UsageProviderKind | string = row.provider;
      if (pthDriver !== undefined) {
        repairedProvider = resolveUsageProviderKind({
          driver: pthDriver,
          providerInstanceId: instanceId,
        });
      } else if (row.provider === "dsh" && shouldRemapOrphanDshInstance(instanceId)) {
        repairedProvider = resolveUsageProviderKind({
          driver: "acpRegistry",
          providerInstanceId: instanceId,
        });
      }

      const nativeId = readNestedNativeId(turnPayload) ?? readNestedNativeId(pthPayload);
      const repairedSessionId =
        nativeId !== null && isPlaceholderSessionId(row.session_id, row.thread_id)
          ? nativeId
          : row.session_id;

      const startedAtMs = parseIsoMillis(projection?.started_at);
      const repairedTurnStartedAtMs = row.turn_started_at_ms ?? startedAtMs;

      const turnUsage =
        typeof turnPayload?.turnTokenUsage === "object" && turnPayload.turnTokenUsage !== null
          ? (turnPayload.turnTokenUsage as Record<string, unknown>)
          : null;
      const rawDecodeMs = turnUsage?.decodeMs;
      const extractedDecodeMs =
        typeof rawDecodeMs === "number" && Number.isFinite(rawDecodeMs) && rawDecodeMs > 0
          ? rawDecodeMs
          : null;
      const repairedDecodeMs = row.decode_ms ?? extractedDecodeMs;

      const turnModel =
        typeof turnPayload?.model === "string" && turnPayload.model.trim().length > 0
          ? turnPayload.model.trim()
          : null;
      const repairedModel = row.model === "unknown" && turnModel !== null ? turnModel : row.model;

      const providerChanged = repairedProvider !== row.provider;
      const fieldsChanged =
        repairedSessionId !== row.session_id ||
        repairedTurnStartedAtMs !== row.turn_started_at_ms ||
        repairedDecodeMs !== row.decode_ms ||
        repairedModel !== row.model;

      if (providerChanged) {
        yield* sql`
          INSERT OR IGNORE INTO usage_ledger_records (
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
          ) VALUES (
            ${repairedProvider},
            ${row.record_key},
            ${row.source_origin},
            ${repairedSessionId},
            ${row.thread_id},
            ${row.provider_instance_id},
            ${row.source_dir},
            ${row.timestamp_ms},
            ${repairedModel},
            ${row.rate_model},
            ${row.catalog_display_name},
            ${row.uncached_input_tokens},
            ${row.cached_input_tokens},
            ${row.cache_creation_tokens},
            ${row.cache_creation_1h_tokens},
            ${row.output_tokens},
            ${row.reasoning_tokens},
            ${row.reported_cost_usd},
            ${row.speed},
            ${row.ttft_ms},
            ${row.duration_ms},
            ${repairedDecodeMs},
            ${repairedTurnStartedAtMs},
            ${row.first_seen_at_ms},
            ${row.updated_at_ms},
            ${row.record_version}
          )
        `;
        yield* sql`
          DELETE FROM usage_ledger_records
          WHERE provider = ${row.provider}
            AND record_key = ${row.record_key}
        `;
      } else if (fieldsChanged) {
        yield* sql`
          UPDATE usage_ledger_records
          SET
            session_id = ${repairedSessionId},
            turn_started_at_ms = ${repairedTurnStartedAtMs},
            decode_ms = ${repairedDecodeMs},
            model = ${repairedModel}
          WHERE provider = ${row.provider}
            AND record_key = ${row.record_key}
        `;
      }
    }
  }

  // Prune redundant live_turn rows once their repaired (provider, session_id) already has
  // authoritative granular transcript/scan/cache_backfill rows. Deleted-session v1 rows are untouched.
  yield* sql`
    DELETE FROM usage_ledger_records
    WHERE source_origin = 'live_turn'
      AND length(session_id) > 0
      AND EXISTS (
        SELECT 1
        FROM usage_ledger_records g
        WHERE g.provider = usage_ledger_records.provider
          AND g.session_id = usage_ledger_records.session_id
          AND g.source_origin IN ('transcript', 'scan', 'cache_backfill')
      )
  `;

  // Clear physically impossible legacy timings without dropping any token counts.
  yield* sql`
    UPDATE usage_ledger_records
    SET ttft_ms = NULL, duration_ms = NULL, decode_ms = NULL
    WHERE ttft_ms IS NOT NULL
      AND duration_ms IS NOT NULL
      AND ttft_ms > duration_ms
  `;
  yield* sql`
    UPDATE usage_ledger_records
    SET ttft_ms = NULL
    WHERE ttft_ms IS NOT NULL AND ttft_ms < 0
  `;
  yield* sql`
    UPDATE usage_ledger_records
    SET duration_ms = NULL
    WHERE duration_ms IS NOT NULL AND duration_ms <= 0
  `;
  yield* sql`
    UPDATE usage_ledger_records
    SET decode_ms = NULL
    WHERE decode_ms IS NOT NULL AND decode_ms <= 0
  `;
});
