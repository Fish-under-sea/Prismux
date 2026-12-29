import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { BASELINE_MIGRATION_ID, isFreshEmptyDatabase } from "./BaselineSchema.ts";
import { BUILD_MIGRATION_HEAD, databaseMigrationHead } from "./databaseMigrationHead.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

/**
 * 规范化 SQL 语句中的空白字符，同时严格保留单引号/双引号字符串字面量内部字符
 * （避免破坏 FTS5 触发器与部分索引内含的 Unicode 空白字符字面量）。
 */
function normalizeSqlPreserveLiterals(input: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let pendingSpace = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (input[i + 1] === "'") {
          out += input[i + 1]!;
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') {
        if (input[i + 1] === '"') {
          out += input[i + 1]!;
          i += 1;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      if (pendingSpace && out.length > 0) out += " ";
      pendingSpace = false;
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      if (pendingSpace && out.length > 0) out += " ";
      pendingSpace = false;
      inDouble = true;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length > 0) {
      out += " ";
    }
    pendingSpace = false;
    out += ch;
  }

  return out.trim().replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/\s+,/g, ",");
}

function extractCheckClauses(tableSql: string): ReadonlyArray<string> {
  const normalized = normalizeSqlPreserveLiterals(tableSql);
  const checks: string[] = [];
  const regex = /\bCHECK\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(normalized)) !== null) {
    let depth = 0;
    let inSingle = false;
    const start = match.index;
    let end = normalized.length;
    for (let i = start; i < normalized.length; i += 1) {
      const ch = normalized[i]!;
      if (inSingle) {
        if (ch === "'") {
          if (normalized[i + 1] === "'") {
            i += 1;
          } else {
            inSingle = false;
          }
        }
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === "(") depth += 1;
      if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    checks.push(normalized.slice(start, end));
  }
  return checks.toSorted();
}

const FTS_SHADOW_PREFIX = "orchestration_v2_message_search_";

const captureSchemaSnapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const master = yield* sql<{
    readonly type: string;
    readonly name: string;
    readonly tbl_name: string;
    readonly sql: string | null;
  }>`
    SELECT type, name, tbl_name, sql
    FROM sqlite_master
    ORDER BY type, name
  `;

  const allTableNames = master.filter((row) => row.type === "table").map((row) => row.name);
  const allViewNames = master.filter((row) => row.type === "view").map((row) => row.name);

  const tables: Record<
    string,
    {
      readonly columns: ReadonlyArray<Record<string, unknown>>;
      readonly foreignKeys: ReadonlyArray<Record<string, unknown>>;
      readonly indexSpecs: ReadonlyArray<{
        readonly origin: string;
        readonly unique: number;
        readonly partial: number;
        readonly name: string | null;
        readonly columns: ReadonlyArray<Record<string, unknown>>;
      }>;
      readonly withoutRowid: boolean;
      readonly autoincrement: boolean;
      readonly isVirtual: boolean;
      readonly virtualSql: string | null;
      readonly checkClauses: ReadonlyArray<string>;
    }
  > = {};

  for (const row of master) {
    if (row.type !== "table") continue;
    if (row.name.startsWith("sqlite_") || row.name.startsWith(FTS_SHADOW_PREFIX)) continue;

    const rawSql = row.sql ?? "";
    const cols = yield* sql.unsafe<Record<string, unknown>>(
      `PRAGMA table_xinfo("${row.name.replaceAll('"', '""')}")`,
    );
    const fks = yield* sql.unsafe<Record<string, unknown>>(
      `PRAGMA foreign_key_list("${row.name.replaceAll('"', '""')}")`,
    );
    const idxs = yield* sql.unsafe<{
      readonly seq: number;
      readonly name: string;
      readonly unique: number;
      readonly origin: string;
      readonly partial: number;
    }>(`PRAGMA index_list("${row.name.replaceAll('"', '""')}")`);

    const indexSpecs = [];
    for (const idx of idxs) {
      const idxCols = yield* sql.unsafe<Record<string, unknown>>(
        `PRAGMA index_xinfo("${idx.name.replaceAll('"', '""')}")`,
      );
      indexSpecs.push({
        origin: idx.origin,
        unique: idx.unique,
        partial: idx.partial,
        // sqlite_autoindex 编号取决于表内约束定义顺序，显式索引名必须严格对齐
        name: idx.origin === "c" ? idx.name : null,
        columns: idxCols,
      });
    }
    indexSpecs.sort((a, b) =>
      JSON.stringify([a.origin, a.name, a.unique, a.partial, a.columns]).localeCompare(
        JSON.stringify([b.origin, b.name, b.unique, b.partial, b.columns]),
      ),
    );

    const isVirtual = /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(rawSql.trim());
    tables[row.name] = {
      columns: cols,
      foreignKeys: [...fks].toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      indexSpecs,
      withoutRowid: /\bWITHOUT\s+ROWID\b/i.test(rawSql),
      autoincrement: /\bAUTOINCREMENT\b/i.test(rawSql),
      isVirtual,
      virtualSql: isVirtual ? normalizeSqlPreserveLiterals(rawSql) : null,
      checkClauses: extractCheckClauses(rawSql),
    };
  }

  const explicitIndexes = master
    .filter((row) => row.type === "index" && row.sql !== null)
    .map((row) => ({
      name: row.name,
      tbl_name: row.tbl_name,
      sql: normalizeSqlPreserveLiterals(row.sql!),
    }));

  const explicitIndexCreationOrder = (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND sql IS NOT NULL
      ORDER BY rowid
    `).map((row) => row.name);

  const triggers = master
    .filter((row) => row.type === "trigger")
    .map((row) => ({
      name: row.name,
      tbl_name: row.tbl_name,
      sql: normalizeSqlPreserveLiterals(row.sql ?? ""),
    }));

  const migrations = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;

  const nonEmptyBusinessTables: Array<{ readonly table: string; readonly count: number }> = [];
  for (const name of allTableNames) {
    if (
      name.startsWith("sqlite_") ||
      name === "effect_sql_migrations" ||
      name === "orchestration_v2_message_search" ||
      name.startsWith(FTS_SHADOW_PREFIX)
    ) {
      continue;
    }
    const [row] = yield* sql.unsafe<{ readonly count: number }>(
      `SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`,
    );
    if ((row?.count ?? 0) > 0) {
      nonEmptyBusinessTables.push({ table: name, count: row!.count });
    }
  }

  const metadataRows = yield* sql<{
    readonly projection_name: string;
    readonly schema_version: number;
    readonly last_sequence: number;
    readonly updated_at: string;
  }>`
    SELECT projection_name, schema_version, last_sequence, updated_at
    FROM orchestration_v2_projection_metadata
    ORDER BY projection_name
  `;

  const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
  const fkCheck = yield* sql`PRAGMA foreign_key_check`;

  return {
    allTableNames,
    allViewNames,
    tables,
    explicitIndexes,
    explicitIndexCreationOrder,
    triggers,
    migrations: migrations.map((row) => [row.migration_id, row.name] as const),
    nonEmptyBusinessTables,
    metadata: metadataRows.map((row) => ({
      projection_name: row.projection_name,
      schema_version: row.schema_version,
      last_sequence: row.last_sequence,
      hasIsoTimestamp: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.updated_at),
    })),
    integrity: integrity.map((row) => row.integrity_check),
    fkViolations: fkCheck.length,
  };
});

describe("SQLite v1.1 基线快照与 001..112 增量迁移双轨等价性", () => {
  it("BASELINE_MIGRATION_ID 锚定在有效迁移清单中", () => {
    const manifestIds = migrationManifest.map(([id]) => id);
    assert.include(manifestIds, BASELINE_MIGRATION_ID);
    assert.strictEqual(BASELINE_MIGRATION_ID, 112);
    assert.isAtLeast(BUILD_MIGRATION_HEAD, BASELINE_MIGRATION_ID);
  });

  it.effect(
    "全新空库走基线快照与从 001 串行跑到 112 的 Schema、索引、触发器、外键与迁移账本 100% 一致",
    () =>
      Effect.gen(function* () {
        const incremental = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON;`;
          const executed = yield* runMigrations({
            toMigrationInclusive: BASELINE_MIGRATION_ID,
            skipBaseline: true,
          });
          const snapshot = yield* captureSchemaSnapshot;
          return { executed, snapshot };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

        const baseline = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON;`;
          const executed = yield* runMigrations({
            toMigrationInclusive: BASELINE_MIGRATION_ID,
          });
          const snapshot = yield* captureSchemaSnapshot;
          return { executed, snapshot };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

        assert.deepStrictEqual(baseline.executed, incremental.executed);
        assert.deepStrictEqual(baseline.snapshot.allTableNames, incremental.snapshot.allTableNames);
        assert.deepStrictEqual(baseline.snapshot.allViewNames, incremental.snapshot.allViewNames);
        assert.deepStrictEqual(baseline.snapshot.tables, incremental.snapshot.tables);
        assert.deepStrictEqual(
          baseline.snapshot.explicitIndexes,
          incremental.snapshot.explicitIndexes,
        );
        assert.deepStrictEqual(
          baseline.snapshot.explicitIndexCreationOrder,
          incremental.snapshot.explicitIndexCreationOrder,
        );
        assert.deepStrictEqual(baseline.snapshot.triggers, incremental.snapshot.triggers);
        assert.deepStrictEqual(baseline.snapshot.migrations, incremental.snapshot.migrations);
        assert.deepStrictEqual(
          baseline.snapshot.nonEmptyBusinessTables,
          incremental.snapshot.nonEmptyBusinessTables,
        );
        assert.deepStrictEqual(baseline.snapshot.metadata, incremental.snapshot.metadata);
        assert.deepStrictEqual(baseline.snapshot.integrity, ["ok"]);
        assert.strictEqual(baseline.snapshot.fkViolations, 0);
        assert.deepStrictEqual(
          baseline.snapshot.migrations,
          migrationManifest.filter(([id]) => id <= BASELINE_MIGRATION_ID),
        );
      }),
  );

  it.effect("持久化文件库经 SqlitePersistence 初始化后保持增量 auto_vacuum 与完整等价性", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const baselineDbPath = path.join(dir, "baseline.sqlite");
      const incrementalDbPath = path.join(dir, "incremental.sqlite");

      const baselineSnapshot = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const autoVacuum = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
        assert.strictEqual(autoVacuum[0]?.auto_vacuum, 2);
        return yield* captureSchemaSnapshot;
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(baselineDbPath)));

      const incrementalSnapshot = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON;`;
        yield* runMigrations({ skipBaseline: true });
        return yield* captureSchemaSnapshot;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: incrementalDbPath })));

      assert.deepStrictEqual(baselineSnapshot, incrementalSnapshot);
      assert.strictEqual(databaseMigrationHead(baselineDbPath), BUILD_MIGRATION_HEAD);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([54, 69, 111])(
    "老库从迁移 %s 平滑增量升级至 head 后与新库基线 100% 等价",
    (fromId) =>
      Effect.gen(function* () {
        const upgraded = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON;`;
          yield* runMigrations({ toMigrationInclusive: fromId });
          const delta = yield* runMigrations();
          const snapshot = yield* captureSchemaSnapshot;
          return { delta, snapshot };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

        const fresh = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA foreign_keys = ON;`;
          yield* runMigrations();
          return yield* captureSchemaSnapshot;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

        assert.deepStrictEqual(
          upgraded.delta,
          migrationManifest.filter(([id]) => id > fromId),
        );
        assert.deepStrictEqual(upgraded.snapshot, fresh);
      }),
  );

  it.effect("空库边界：仅有空 effect_sql_migrations 表可安全走基线，且重检零写锁", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE "effect_sql_migrations" (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, migrationManifest);

      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("非空未记账库：已有业务表时绝不误走基线", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE custom_orphan_table (id TEXT PRIMARY KEY)`;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, migrationManifest);
      const custom = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'custom_orphan_table'
      `;
      assert.strictEqual(custom.length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("基线建库后的 FTS5 搜索触发器、计数级联触发器与外键级联均正常工作", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON;`;
      yield* runMigrations();

      const now = "2026-12-29T00:00:00.000Z";
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode,
          interaction_mode, created_at, updated_at, payload_json
        )
        VALUES ('t-1', 'p-1', 'Baseline Thread', 'codex', 'full-access', 'default', ${now}, ${now}, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        )
        VALUES ('r-1', 't-1', 1, 'codex', 'completed', ${now}, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES (
          'm-1', 't-1', 'r-1', 'assistant', 0, ${now}, ${now},
          '{"text":"Baseline snapshot keeps sqlite_master identical"}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES ('ti-1', 't-1', 'r-1', 1, 'assistant_message', 'completed', ${now}, '{}')
      `;

      const ftsHits = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM orchestration_v2_message_search
        WHERE orchestration_v2_message_search MATCH '"identical"'
      `;
      assert.strictEqual(ftsHits.length, 1);

      const turnCounts = yield* sql<{ readonly item_count: number }>`
        SELECT item_count FROM orchestration_v2_projection_turn_item_counts
        WHERE thread_id = 't-1' AND run_key = 'r-1'
      `;
      assert.deepStrictEqual(turnCounts, [{ item_count: 1 }]);

      const threadCounts = yield* sql<{ readonly item_count: number }>`
        SELECT item_count FROM orchestration_v2_projection_thread_item_counts
        WHERE thread_id = 't-1'
      `;
      assert.deepStrictEqual(threadCounts, [{ item_count: 1 }]);

      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
          model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, last_run_status, run_count
        )
        VALUES (
          'task-1', 'T', 'P', 1, '{}', 'p-1', '{}', '{}', 'full-access', 'default',
          'user', 'server', ${now}, ${now}, 'idle', 0
        )
      `;
      yield* sql`
        INSERT INTO scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id, expires_at)
        VALUES ('task-1', 'rk-1', 'del-1', 999999)
      `;
      yield* sql`DELETE FROM scheduled_tasks WHERE task_id = 'task-1'`;
      const remainingReplays = yield* sql`SELECT * FROM scheduled_task_webhook_replay_keys`;
      assert.strictEqual(remainingReplays.length, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("并发双连接同时初始化同一空库文件时通过事务内二次校验安全退避且零报错", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sharedDbPath = path.join(dir, "concurrent-baseline.sqlite");

      const runOnce = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA busy_timeout = 5000;`;
        yield* sql`PRAGMA foreign_keys = ON;`;
        return yield* runMigrations();
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: sharedDbPath, writerWorker: true })),
      );

      const [first, second] = yield* Effect.all([runOnce, runOnce], { concurrency: "unbounded" });
      const counts = [first.length, second.length].toSorted((a, b) => a - b);
      assert.deepStrictEqual(counts, [0, migrationManifest.length]);

      const snapshot = yield* captureSchemaSnapshot.pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: sharedDbPath, readonly: true })),
      );
      assert.deepStrictEqual(snapshot.migrations, migrationManifest);
      assert.deepStrictEqual(snapshot.integrity, ["ok"]);
      assert.strictEqual(snapshot.fkViolations, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("GLOB 'sqlite_*' 不会把以 sqlite 开头的用户表误判为空库，且纯空库确走基线直出", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.strictEqual(yield* isFreshEmptyDatabase(sql), true);
      yield* sql`CREATE TABLE sqlitefoo (id INTEGER PRIMARY KEY)`;
      assert.strictEqual(yield* isFreshEmptyDatabase(sql), false);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
