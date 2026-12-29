import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";
import type * as NodeSqlite from "node:sqlite";
import {
  formatQqGroupNamespace,
  type CallerScope,
  type MemoryEntry,
  type MemoryKind,
  type MemoryNamespace,
} from "@prismux/protocol";
import { validateTrustedCallerScope } from "../CollectorAndGuard.js";
import { generateUlid } from "../ulid.js";
import { buildScopeClause } from "./memoryScopeSql.js";
import {
  buildFtsContent,
  normalizeMemoryTags,
  parseTagsJson,
  type PreparedUpsert,
} from "./memoryTextScoring.js";

export const MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024; // 64 MiB

export type DbRow = Record<string, NodeSqlite.SQLOutputValue>;

export type PrepareCachedFn = (
  db: NodeSqlite.DatabaseSync,
  sql: string,
) => NodeSqlite.StatementSync;

export interface RecallSnapshotRecord {
  sessionId: string;
  callerScope: CallerScope;
  queryText: string;
  frozenBlock: string;
  entriesJson: string;
  revisionsJson: string;
  createdAt: number;
  updatedAt: number;
}

/** 统计主库及 `-wal`/`-shm` 伴生文件的总磁盘字节数。 */
export function measureSqliteFootprintBytes(dbPath: string): number {
  if (dbPath === ":memory:") return 0;
  let total = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = NodeFS.statSync(candidate);
      if (st.isFile()) total += st.size;
    } catch {
      // 伴生文件可能尚未生成
    }
  }
  return total;
}

export function mapRowToMemoryEntry(row: DbRow): MemoryEntry {
  return {
    id: String(row.id),
    namespace: String(row.namespace) as MemoryNamespace,
    kind: String(row.kind) as MemoryKind,
    title: String(row.title),
    content: String(row.content),
    tags: parseTagsJson(row.tags_json),
    sourceRef:
      row.source_ref === null || row.source_ref === undefined ? null : String(row.source_ref),
    importance: Number(row.importance),
    machineId: String(row.machine_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt:
      row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

/** 在 `BEGIN IMMEDIATE` 事务中同步执行回调，异常时自动回滚并保留原始错误。 */
export function runInTransaction<T>(db: NodeSqlite.DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
    } catch {
      // 保留原始业务/SQLite 异常
    }
    throw error;
  }
}

/**
 * 配置 `memory.db` 运行期 PRAGMA（Win32 `mmap_size=0`、WAL、64 MiB journal 上限）
 * 并按 `PRAGMA user_version` 幂等初始化/迁移表与索引。
 */
export function initializeMemorySchema(
  db: NodeSqlite.DatabaseSync,
  enableWal: boolean,
): { incrementalEnabled: boolean } {
  db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  const incrementalEnabled = db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 2;
  const platform = NodeProcess.platform;
  if (platform === "win32") db.exec("PRAGMA mmap_size = 0;");
  if (platform === "darwin") db.exec("PRAGMA checkpoint_fullfsync = ON;");
  if (enableWal) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec(
    `PRAGMA journal_size_limit = ${MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES}; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;`,
  );

  // 已就绪的 v2 库且去重部分索引已存在时跳过 BEGIN IMMEDIATE 排他写锁，避免启动争用。
  const currentVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (currentVersion > 2) {
    throw new Error("记忆库版本高于当前支持的版本");
  }
  const hasDedupeIndex =
    currentVersion === 2 &&
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_entries_dedupe_active'",
      )
      .get() !== undefined;
  if (hasDedupeIndex) {
    return { incrementalEnabled };
  }

  runInTransaction(db, () => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version > 2) throw new Error("记忆库版本高于当前支持的版本");
    if (version < 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_entries (
          id TEXT PRIMARY KEY,
          namespace TEXT NOT NULL CHECK (
            namespace = 'private/chief'
            OR namespace LIKE 'workspace/%'
            OR namespace LIKE 'social/qq-group-%'
          ),
          kind TEXT NOT NULL CHECK (
            kind IN ('episodic', 'fact', 'preference', 'member_profile', 'handoff_note')
          ),
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          source_ref TEXT,
          importance REAL NOT NULL DEFAULT 0.5,
          machine_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_memory_ns_updated
          ON memory_entries(namespace, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_memory_active_updated
          ON memory_entries(updated_at DESC, id DESC)
          WHERE deleted_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_memory_deleted_at
          ON memory_entries(deleted_at)
          WHERE deleted_at IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_memory_ns_source_ref
          ON memory_entries(namespace, source_ref);

        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          id UNINDEXED,
          namespace UNINDEXED,
          title,
          content,
          tokenize = 'trigram'
        );

        CREATE TABLE IF NOT EXISTS memory_recall_snapshots (
          session_id TEXT NOT NULL,
          caller_scope TEXT NOT NULL,
          query_text TEXT NOT NULL,
          frozen_block TEXT NOT NULL,
          entries_json TEXT NOT NULL,
          revisions_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, caller_scope)
        );

        CREATE INDEX IF NOT EXISTS idx_memory_recall_updated
          ON memory_recall_snapshots(updated_at DESC);
      `);

      // 仅在接管未版本化的旧库时探测历史字段。
      const columns = db.prepare("PRAGMA table_info(memory_entries)").all() as Array<{
        name?: unknown;
      }>;
      const hasTagsColumn = columns.some((col) => col.name === "tags_json");
      if (!hasTagsColumn) {
        db.exec("ALTER TABLE memory_entries ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';");
      }

      db.exec("PRAGMA user_version=1");
    }
    if (version < 2) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_memory_ns_active_updated_id
          ON memory_entries(namespace, updated_at DESC, id DESC)
          WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_memory_ns_active_updated;
        PRAGMA user_version = 2;
      `);
    }

    // 幂等创建活跃条目精确去重部分复合索引，保持既有 user_version = 2 兼容契约不变。
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memory_entries_dedupe_active
        ON memory_entries(namespace, kind, title)
        WHERE deleted_at IS NULL;
    `);
  });

  return { incrementalEnabled };
}

/** 启动时确保向量虚表存在并剔除主表已软删或缺失的孤立向量。 */
export function ensureMemoryVecTable(
  db: NodeSqlite.DatabaseSync,
  embeddingDimensions: number,
): void {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[${embeddingDimensions}] distance_metric=cosine)`,
  );
  db.exec(
    "DELETE FROM memory_vec WHERE id NOT IN (SELECT id FROM memory_entries WHERE deleted_at IS NULL)",
  );
}

/** 优先按对齐 rowid 快速删除 FTS5 行，旧库未对齐时按需回退全表扫描清理。 */
export function deleteFtsEntry(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  id: string,
  entryRowid: NodeSqlite.SQLOutputValue | undefined,
  fallbackScanIfUnaligned: boolean,
): void {
  if (typeof entryRowid === "number" || typeof entryRowid === "bigint") {
    const aligned = prepareCached(db, "DELETE FROM memory_fts WHERE rowid = ? AND id = ?").run(
      entryRowid,
      id,
    );
    if (Number(aligned.changes) > 0) {
      return;
    }
  }
  if (fallbackScanIfUnaligned) {
    prepareCached(db, "DELETE FROM memory_fts WHERE id = ?").run(id);
  }
}

/** 优先按主表 rowid 对齐写入 FTS5；旧库 rowid 被占用时回退自动分配。 */
export function insertFtsEntry(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  entryRowid: NodeSqlite.SQLOutputValue | undefined,
  id: string,
  namespace: string,
  title: string,
  content: string,
): void {
  if (typeof entryRowid === "number" || typeof entryRowid === "bigint") {
    try {
      prepareCached(
        db,
        "INSERT INTO memory_fts (rowid, id, namespace, title, content) VALUES (?, ?, ?, ?, ?)",
      ).run(entryRowid, id, namespace, title, content);
      return;
    } catch {
      // 历史未对齐库可能在同一 FTS rowid 上存在其他条目，回退自动分配 rowid。
    }
  }
  prepareCached(
    db,
    "INSERT INTO memory_fts (id, namespace, title, content) VALUES (?, ?, ?, ?)",
  ).run(id, namespace, title, content);
}

/** 在调用方开启的事务内写入单条记忆，仅返回向量行数增量，不提前改写内存缓存。 */
export function upsertEntryRowInTransaction(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  prepared: PreparedUpsert,
  now: number,
  vecEnabled: boolean,
  trustedCallerScope?: CallerScope,
): { entry: MemoryEntry; vecDelta: number } {
  const {
    input,
    cleanTitle,
    cleanContent,
    tags,
    importance,
    sourceRef,
    dedupeBySourceRef,
    normalizedEmbedding,
  } = prepared;
  const scope = trustedCallerScope === undefined ? undefined : buildScopeClause(trustedCallerScope);
  const requiredNamespace =
    scope?.kind === "qq_group" ? formatQqGroupNamespace(scope.groupId) : undefined;
  if (requiredNamespace !== undefined && input.namespace !== requiredNamespace) {
    throw new Error("没有写入该命名空间的权限");
  }

  let existingRow: DbRow | undefined;
  let matchedExactDuplicate = false;
  if (input.id !== undefined && input.id.trim().length > 0) {
    existingRow = prepareCached(
      db,
      "SELECT rowid, id, namespace, created_at, updated_at, deleted_at, tags_json, importance FROM memory_entries WHERE id = ? LIMIT 1",
    ).get(input.id.trim());
  } else if (dedupeBySourceRef && sourceRef !== null) {
    existingRow = prepareCached(
      db,
      "SELECT rowid, id, namespace, created_at, updated_at, deleted_at, tags_json, importance FROM memory_entries WHERE namespace = ? AND source_ref = ? AND deleted_at IS NULL LIMIT 1",
    ).get(input.namespace, sourceRef);
  } else {
    // 共享来源（如 thread/manual-ui）的不同记忆绝不互相覆盖，仅对完全相同的活跃副本去重。
    existingRow = prepareCached(
      db,
      "SELECT rowid, id, namespace, created_at, updated_at, deleted_at, tags_json, importance FROM memory_entries WHERE namespace = ? AND kind = ? AND title = ? AND content = ? AND deleted_at IS NULL LIMIT 1",
    ).get(input.namespace, input.kind, cleanTitle, cleanContent);
    matchedExactDuplicate = existingRow !== undefined;
  }

  if (
    requiredNamespace !== undefined &&
    existingRow &&
    existingRow.namespace !== requiredNamespace
  ) {
    throw new Error("没有覆盖该记忆的权限");
  }

  const explicitId = input.id?.trim();
  const id = existingRow
    ? String(existingRow.id)
    : explicitId && explicitId.length > 0
      ? explicitId
      : generateUlid(now);
  const createdAt = existingRow ? Number(existingRow.created_at) : now;
  const updatedAt = existingRow
    ? Math.max(now, Number(existingRow.updated_at ?? existingRow.created_at))
    : now;
  const existingTags = existingRow ? parseTagsJson(existingRow.tags_json) : [];
  const resolvedTags = matchedExactDuplicate
    ? normalizeMemoryTags([...existingTags, ...(tags ?? [])])
    : tags !== undefined
      ? tags
      : existingTags;
  const resolvedImportance = matchedExactDuplicate
    ? Math.max(importance, Number(existingRow?.importance ?? importance))
    : importance;

  const upsertedRow = prepareCached(
    db,
    `INSERT INTO memory_entries (
       id, namespace, kind, title, content, tags_json, source_ref, importance, machine_id, created_at, updated_at, deleted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(id) DO UPDATE SET
       namespace = excluded.namespace, kind = excluded.kind, title = excluded.title,
       content = excluded.content, tags_json = excluded.tags_json, source_ref = excluded.source_ref,
       importance = excluded.importance, machine_id = excluded.machine_id,
       updated_at = excluded.updated_at, deleted_at = NULL
     RETURNING rowid`,
  ).get(
    id,
    input.namespace,
    input.kind,
    cleanTitle,
    cleanContent,
    JSON.stringify(resolvedTags),
    sourceRef,
    resolvedImportance,
    input.machineId,
    createdAt,
    updatedAt,
  );

  const entryRowid = upsertedRow?.rowid ?? existingRow?.rowid;
  if (existingRow !== undefined) {
    deleteFtsEntry(db, prepareCached, id, entryRowid, existingRow.deleted_at === null);
  }
  insertFtsEntry(
    db,
    prepareCached,
    entryRowid,
    id,
    input.namespace,
    cleanTitle,
    buildFtsContent(cleanContent, resolvedTags),
  );

  let vecDelta = 0;
  if (vecEnabled) {
    if (existingRow !== undefined) {
      const delVec = prepareCached(db, "DELETE FROM memory_vec WHERE id = ?").run(id);
      vecDelta -= Number(delVec.changes);
    }
    if (normalizedEmbedding !== undefined) {
      prepareCached(db, "INSERT INTO memory_vec (id, embedding) VALUES (?, ?)").run(
        id,
        normalizedEmbedding,
      );
      vecDelta += 1;
    }
  }

  return {
    entry: {
      id,
      namespace: input.namespace,
      kind: input.kind,
      title: cleanTitle,
      content: cleanContent,
      tags: resolvedTags,
      sourceRef,
      importance: resolvedImportance,
      machineId: input.machineId,
      createdAt,
      updatedAt,
      deletedAt: null,
    },
    vecDelta,
  };
}

/** 在事务内软删除单条记忆并同步清理 FTS5 与向量记录，返回向量行数增量。 */
export function softDeleteEntryRowInTransaction(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  id: string,
  deletedAt: number,
  vecEnabled: boolean,
  trustedCallerScope?: CallerScope,
): { deleted: boolean; vecDelta: number } {
  const scopeClause = buildScopeClause(
    trustedCallerScope === undefined ? "owner_chief" : trustedCallerScope,
  );
  if (!scopeClause) return { deleted: false, vecDelta: 0 };
  const existingRow = prepareCached(
    db,
    `UPDATE memory_entries AS m SET deleted_at = ?, updated_at = ? WHERE id = ? AND ${scopeClause.sql} RETURNING rowid`,
  ).get(deletedAt, deletedAt, id, ...scopeClause.params);
  if (!existingRow) return { deleted: false, vecDelta: 0 };
  deleteFtsEntry(db, prepareCached, id, existingRow.rowid, true);
  let vecDelta = 0;
  if (vecEnabled) {
    const delVec = prepareCached(db, "DELETE FROM memory_vec WHERE id = ?").run(id);
    vecDelta -= Number(delVec.changes);
  }
  return { deleted: true, vecDelta };
}

export function saveRecallSnapshotRow(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  record: RecallSnapshotRecord,
): void {
  const verifiedScope = validateTrustedCallerScope(record.callerScope);
  prepareCached(
    db,
    `INSERT INTO memory_recall_snapshots (
       session_id, caller_scope, query_text, frozen_block, entries_json, revisions_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, caller_scope) DO UPDATE SET
       query_text = excluded.query_text, frozen_block = excluded.frozen_block,
       entries_json = excluded.entries_json, revisions_json = excluded.revisions_json,
       updated_at = excluded.updated_at`,
  ).run(
    record.sessionId,
    verifiedScope,
    record.queryText,
    record.frozenBlock,
    record.entriesJson,
    record.revisionsJson,
    record.createdAt,
    record.updatedAt,
  );
}

export function loadRecallSnapshotRow(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  sessionId: string,
  trustedCallerScope: CallerScope,
): RecallSnapshotRecord | null {
  const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
  const row = prepareCached(
    db,
    `SELECT session_id, caller_scope, query_text, frozen_block, entries_json, revisions_json, created_at, updated_at
     FROM memory_recall_snapshots WHERE session_id = ? AND caller_scope = ? LIMIT 1`,
  ).get(sessionId, verifiedScope);
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    callerScope: validateTrustedCallerScope(String(row.caller_scope)),
    queryText: String(row.query_text),
    frozenBlock: String(row.frozen_block),
    entriesJson: String(row.entries_json),
    revisionsJson: String(row.revisions_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function deleteRecallSnapshotRow(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  sessionId: string,
  trustedCallerScope: CallerScope,
): boolean {
  const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
  const res = prepareCached(
    db,
    "DELETE FROM memory_recall_snapshots WHERE session_id = ? AND caller_scope = ?",
  ).run(sessionId, verifiedScope);
  return Number(res.changes) > 0;
}
