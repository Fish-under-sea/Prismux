import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Pure additive persistent usage ledger schema (`statev2.sqlite`).
 * Zero existing tables are altered and zero cascading foreign keys bind rows to `thread_id`,
 * so deleting a thread or its native session files never erases historical token/cost totals.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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
});
