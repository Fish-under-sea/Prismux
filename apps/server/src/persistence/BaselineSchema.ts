import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { BASELINE_INDEX_DDLS } from "./baseline/indexes.ts";
import { createBaselineSearchAndTriggers } from "./baseline/searchAndTriggers.ts";
import { BASELINE_TABLE_DDLS } from "./baseline/tables.ts";

/**
 * `v1.1` 基线快照所覆盖的最终迁移编号（等价于顺序执行 001..112 后的完整空库状态）。
 * 未来新增 113+ 迁移时，全新空库自动先一步落地 112 基线，再无缝叠加 113+ 增量迁移。
 */
export const BASELINE_MIGRATION_ID = 112;

/**
 * 判断当前数据库是否为可安全走基线快照的「纯空库」：
 * - 不存在除 `sqlite_*` 与 `effect_sql_migrations` 之外的任何用户表、视图或触发器；
 * - 若 `effect_sql_migrations` 表已预先存在（例如前一次迁移在建表后尚未提交即中断），其记录数必须为 0。
 */
export const isFreshEmptyDatabase = Effect.fn("BaselineSchema.isFreshEmptyDatabase")(function* (
  sql: SqlClient.SqlClient,
) {
  const userObjects = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type IN ('table', 'view', 'trigger')
      AND name NOT GLOB 'sqlite_*'
      AND name <> 'effect_sql_migrations'
    LIMIT 1
  `;
  if (userObjects.length > 0) return false;

  const ledgerTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (ledgerTable.length === 0) return true;

  const [ledgerCount] = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM effect_sql_migrations
  `;
  return (ledgerCount?.count ?? 0) === 0;
});

/**
 * 在单一 SQLite 事务内原子初始化 v1.1 基线 Schema、索引、FTS5 与触发器、初始元数据行，
 * 并按升序写入 1..BASELINE_MIGRATION_ID 全部迁移账本记录。
 *
 * 事务内二次检查空库状态：若并发进程已抢先建库，则返回 `false` 交由上层平滑转入增量/校验路径，
 * 避免多进程首次冷启动时的 TOCTOU 冲突。
 */
export const applyBaselineSchema = Effect.fn("BaselineSchema.apply")(function* (
  sql: SqlClient.SqlClient,
  baselineEntries: ReadonlyArray<readonly [id: number, name: string]>,
) {
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!(yield* isFreshEmptyDatabase(sql))) {
        return false;
      }

      // 与 effect/sql/Migrator 完全一致的迁移账本表定义（确保 sqlite_master 精确对齐）
      yield* sql`
        CREATE TABLE IF NOT EXISTS "effect_sql_migrations" (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;

      for (const ddl of BASELINE_TABLE_DDLS) {
        yield* sql.unsafe(ddl);
      }

      for (const ddl of BASELINE_INDEX_DDLS) {
        yield* sql.unsafe(ddl);
      }

      yield* createBaselineSearchAndTriggers(sql);

      // 与 Migration 055 Foundation.ts 完全一致的唯一业务初始种子行
      yield* sql`
        INSERT OR IGNORE INTO orchestration_v2_projection_metadata (
          projection_name,
          schema_version,
          last_sequence,
          updated_at
        )
        VALUES (
          'thread-projections',
          1,
          0,
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        )
      `;

      for (const [id, name] of baselineEntries) {
        yield* sql`
          INSERT INTO "effect_sql_migrations" (migration_id, name)
          VALUES (${id}, ${name})
        `;
      }

      return true;
    }),
  );
});
