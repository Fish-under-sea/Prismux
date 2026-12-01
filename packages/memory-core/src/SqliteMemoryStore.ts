import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementSync
} from "node:sqlite";
import {
  MEMORY_KINDS,
  formatQqGroupNamespace,
  isValidMemoryNamespace,
  parseQqGroupScope,
  type CallerScope,
  type MemoryEntry,
  type MemoryKind,
  type MemoryNamespace,
  type MemoryQueryHit,
  type MemoryQueryRequest,
  type MemoryQueryResponse,
  type MemoryUpsertInput
} from "@prismux/protocol";
import { validateTrustedCallerScope } from "./CollectorAndGuard.js";
import {
  loadSqliteVecExtension,
  type SqliteVecCandidateSource,
  type SqliteVecLoadStatus
} from "./sqliteVecResolver.js";
import type { ListEntriesOptions, MemoryStore, MemoryStoreConfig } from "./types.js";
import { generateUlid } from "./ulid.js";

const RRF_K = 60;
const SQLITE_VEC_MAX_K = 4096;
const SQLITE_IN_BATCH_SIZE = 900;
const MAX_PREPARED_STATEMENT_CACHE = 128;
export const MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_MAX_RECALL_SNAPSHOTS = 500;
export const DEFAULT_RECALL_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 1024;
export const DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h

export interface MemoryCompactOptions {
  /** Soft-deleted `memory_entries` older than this threshold are hard-purged (default: 30d). */
  tombstoneMaxAgeMs?: number;
  /** Maximum rows retained in `memory_recall_snapshots` (default: 500). */
  maxRecallSnapshots?: number;
  /** Age threshold for pruning `memory_recall_snapshots` (default: 30d). */
  recallSnapshotMaxAgeMs?: number;
  /** Max pages reclaimed per `PRAGMA incremental_vacuum(N)` call (default: 1024). */
  incrementalVacuumPages?: number;
  /** Injectable clock for deterministic tests. */
  nowMs?: number;
}

export interface MemoryCompactResult {
  purgedTombstones: number;
  trimmedRecallSnapshots: number;
  walCheckpointed: boolean;
  incrementalVacuumRan: boolean;
  bytesBefore: number;
  bytesAfter: number;
  freedBytes: number;
  durationMs: number;
}

export interface SqliteMemoryStoreConfig extends MemoryStoreConfig {
  /** Whether to attempt loading the `sqlite-vec` extension (default: true). */
  loadVectorExtension?: boolean;
  /** Optional explicit extension shared-library path override (for testing/packaging). */
  vectorExtensionPath?: string;
  /** Optional Electron `resourcesPath` override for packaged resource discovery & tests. */
  resourcesPath?: string | null;
  /** Whether to allow fallback `import("sqlite-vec")` lookup (default: true). */
  allowPackageImport?: boolean;
  /** Interval for daily unref'd background maintenance (default: 24h; 0 disables). */
  maintenanceIntervalMs?: number;
}

function measureSqliteFootprintBytes(dbPath: string): number {
  if (dbPath === ":memory:") return 0;
  let total = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = statSync(candidate);
      if (st.isFile()) total += st.size;
    } catch {
      // Sidecar files may not exist yet
    }
  }
  return total;
}

type DbRow = Record<string, SQLOutputValue>;

type ScopeClause =
  | {
      kind: "qq_group";
      groupId: string;
      sql: string;
      params: SQLInputValue[];
    }
  | {
      kind: "owner_chief";
      sql: string;
      params: SQLInputValue[];
    };

function mapRowToMemoryEntry(row: DbRow): MemoryEntry {
  return {
    id: String(row.id),
    namespace: String(row.namespace) as MemoryNamespace,
    kind: String(row.kind) as MemoryKind,
    title: String(row.title),
    content: String(row.content),
    sourceRef: row.source_ref === null || row.source_ref === undefined
      ? null
      : String(row.source_ref),
    importance: Number(row.importance),
    machineId: String(row.machine_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined
      ? null
      : Number(row.deleted_at)
  };
}

function toEmbeddingFloat32(
  embedding: Float32Array | number[],
  expectedDims: number
): Float32Array {
  const vec =
    embedding instanceof Float32Array
      ? new Float32Array(embedding)
      : Float32Array.from(embedding);

  if (vec.length !== expectedDims) {
    throw new RangeError(
      `Embedding dimension mismatch: expected ${expectedDims}, received ${vec.length}.`
    );
  }

  for (let i = 0; i < vec.length; i += 1) {
    if (!Number.isFinite(vec[i])) {
      throw new RangeError(`Embedding contains non-finite value at index ${i}.`);
    }
  }
  return vec;
}

function escapeLikePattern(term: string): string {
  return term
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

function quoteFts5Term(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function bm25ToPositiveScore(bm25Rank: number): number {
  if (!Number.isFinite(bm25Rank)) {
    return 0.5;
  }
  // FTS5 bm25() returns negative scores where more negative = stronger match.
  // Logistic transform maps (-inf, +inf) monotonically into (0, 1) with stronger matches -> closer to 1.
  const clamped = Math.max(-50, Math.min(50, bm25Rank));
  return 1 / (1 + Math.exp(clamped));
}

function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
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
      // Preserve the original failure.
    }
    throw error;
  }
}

/**
 * Single-file SQLite WAL + FTS5 (trigram) + sqlite-vec hybrid memory engine
 * with hardcoded SQL-level physical scope isolation.
 */
export class SqliteMemoryStore implements MemoryStore {
  readonly config: SqliteMemoryStoreConfig;
  private db: DatabaseSync | undefined;
  private readonly stmtCache = new Map<string, StatementSync>();
  private vecEnabled = false;
  private vecRowCountCache: number | null = null;
  private vecVersion: string | null = null;
  private vecExtensionPath: string | null = null;
  private vecSource: SqliteVecCandidateSource | null = null;
  private vecLoadError: string | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined;

  constructor(config: SqliteMemoryStoreConfig) {
    if (!Number.isInteger(config.embeddingDimensions) || config.embeddingDimensions <= 0) {
      throw new RangeError(
        `Invalid embeddingDimensions: ${config.embeddingDimensions}; expected positive integer.`
      );
    }
    this.config = config;
  }

  isVectorSearchEnabled(): boolean {
    return this.vecEnabled;
  }

  getRetrievalMode(): "fts5+sqlite-vec" | "fts5-only" {
    return this.vecEnabled ? "fts5+sqlite-vec" : "fts5-only";
  }

  getVectorExtensionVersion(): string | null {
    return this.vecVersion;
  }

  getVectorExtensionPath(): string | null {
    return this.vecExtensionPath;
  }

  getVectorExtensionStatus(): SqliteVecLoadStatus {
    return {
      loaded: this.vecEnabled,
      mode: this.getRetrievalMode(),
      version: this.vecVersion,
      extensionPath: this.vecExtensionPath,
      source: this.vecSource,
      error: this.vecLoadError
    };
  }

  async initialize(): Promise<void> {
    if (this.db !== undefined) {
      return;
    }

    if (this.config.dbPath !== ":memory:") {
      mkdirSync(dirname(this.config.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.config.dbPath, { allowExtension: true });
    try {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      if (this.config.enableWal) {
        db.exec("PRAGMA journal_mode = WAL;");
      }
      db.exec(
        `PRAGMA journal_size_limit = ${MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES}; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;`
      );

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
          source_ref TEXT,
          importance REAL NOT NULL DEFAULT 0.5,
          machine_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_memory_ns_updated
          ON memory_entries(namespace, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_memory_ns_active_updated
          ON memory_entries(namespace, updated_at DESC)
          WHERE deleted_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_memory_active_updated
          ON memory_entries(updated_at DESC, id DESC)
          WHERE deleted_at IS NULL;

        CREATE INDEX IF NOT EXISTS idx_memory_ns_active_updated_id
          ON memory_entries(namespace, updated_at DESC, id DESC)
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

      this.vecEnabled = false;
      this.vecVersion = null;
      this.vecExtensionPath = null;
      this.vecSource = null;
      this.vecLoadError = null;
      if (this.config.loadVectorExtension !== false) {
        const vecLoad = await loadSqliteVecExtension(db, {
          ...(this.config.vectorExtensionPath !== undefined
            ? { explicitPath: this.config.vectorExtensionPath }
            : {}),
          ...(this.config.resourcesPath !== undefined
            ? { resourcesPath: this.config.resourcesPath }
            : {}),
          ...(this.config.allowPackageImport !== undefined
            ? { allowPackageImport: this.config.allowPackageImport }
            : {})
        });
        if (vecLoad.loaded) {
          try {
            db.exec(
              `CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[${this.config.embeddingDimensions}] distance_metric=cosine)`
            );
            this.vecEnabled = true;
            this.vecVersion = vecLoad.version;
            this.vecExtensionPath = vecLoad.extensionPath;
            this.vecSource = vecLoad.source;
            this.vecLoadError = null;
          } catch (error) {
            this.vecEnabled = false;
            this.vecVersion = null;
            this.vecExtensionPath = null;
            this.vecSource = null;
            this.vecLoadError = `创建 memory_vec 虚拟表失败：${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        } else {
          this.vecLoadError = vecLoad.error;
        }
      } else {
        this.vecLoadError = "已显式禁用 sqlite-vec 扩展加载（loadVectorExtension=false）。";
      }

      this.stmtCache.clear();
      this.vecRowCountCache = null;
      this.db = db;
      this.scheduleDailyMaintenance();
    } catch (error) {
      this.stmtCache.clear();
      this.vecRowCountCache = null;
      try {
        if (db.isOpen) {
          db.close();
        }
      } catch {
        // Ignore close error on failed initialization.
      }
      throw error;
    }
  }

  private prepareCached(db: DatabaseSync, sql: string): StatementSync {
    const cached = this.stmtCache.get(sql);
    if (cached !== undefined) {
      return cached;
    }
    if (this.stmtCache.size >= MAX_PREPARED_STATEMENT_CACHE) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.stmtCache.delete(oldestKey);
      }
    }
    const stmt = db.prepare(sql);
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  private deleteFtsEntry(
    db: DatabaseSync,
    id: string,
    entryRowid: SQLOutputValue | undefined,
    fallbackScanIfUnaligned: boolean
  ): void {
    if (
      typeof entryRowid === "number" ||
      typeof entryRowid === "bigint"
    ) {
      const aligned = this.prepareCached(
        db,
        "DELETE FROM memory_fts WHERE rowid = ? AND id = ?"
      ).run(entryRowid, id);
      if (Number(aligned.changes) > 0) {
        return;
      }
    }
    if (fallbackScanIfUnaligned) {
      this.prepareCached(db, "DELETE FROM memory_fts WHERE id = ?").run(id);
    }
  }

  private insertFtsEntry(
    db: DatabaseSync,
    entryRowid: SQLOutputValue | undefined,
    id: string,
    namespace: string,
    title: string,
    content: string
  ): void {
    if (
      typeof entryRowid === "number" ||
      typeof entryRowid === "bigint"
    ) {
      try {
        this.prepareCached(
          db,
          "INSERT INTO memory_fts (rowid, id, namespace, title, content) VALUES (?, ?, ?, ?, ?)"
        ).run(entryRowid, id, namespace, title, content);
        return;
      } catch {
        // Legacy unaligned memory.db may already hold a different row at this FTS rowid;
        // fall back cleanly to auto-assigned FTS rowid with zero schema migration.
      }
    }
    this.prepareCached(
      db,
      "INSERT INTO memory_fts (id, namespace, title, content) VALUES (?, ?, ?, ?)"
    ).run(id, namespace, title, content);
  }

  private validateAndNormalizeUpsert(
    input: MemoryUpsertInput,
    embedding?: Float32Array | number[]
  ): {
    input: MemoryUpsertInput;
    importance: number;
    sourceRef: string | null;
    normalizedEmbedding: Float32Array | undefined;
  } {
    if (!isValidMemoryNamespace(input.namespace)) {
      throw new Error(`Invalid memory namespace: "${input.namespace}"`);
    }
    if (!MEMORY_KINDS.includes(input.kind)) {
      throw new Error(`Invalid memory kind: "${input.kind}"`);
    }

    const importance = input.importance ?? 0.5;
    if (!Number.isFinite(importance)) {
      throw new RangeError(`Invalid memory importance: ${String(importance)}`);
    }

    const normalizedEmbedding =
      this.vecEnabled && embedding !== undefined
        ? toEmbeddingFloat32(embedding, this.config.embeddingDimensions)
        : undefined;

    const sourceRef =
      input.sourceRef === undefined || input.sourceRef === null || input.sourceRef.length === 0
        ? null
        : input.sourceRef;

    return { input, importance, sourceRef, normalizedEmbedding };
  }

  private upsertSingleInTransaction(
    db: DatabaseSync,
    prepared: {
      input: MemoryUpsertInput;
      importance: number;
      sourceRef: string | null;
      normalizedEmbedding: Float32Array | undefined;
    },
    now: number
  ): MemoryEntry {
    const { input, importance, sourceRef, normalizedEmbedding } = prepared;
    let existingRow: DbRow | undefined;

    if (input.id !== undefined && input.id.length > 0) {
      existingRow = this.prepareCached(
        db,
        "SELECT rowid, id, created_at, updated_at, deleted_at FROM memory_entries WHERE id = ? LIMIT 1"
      ).get(input.id);
    } else if (sourceRef !== null) {
      existingRow = this.prepareCached(
        db,
        "SELECT rowid, id, created_at, updated_at, deleted_at FROM memory_entries WHERE namespace = ? AND source_ref = ? LIMIT 1"
      ).get(input.namespace, sourceRef);
    }

    const id = existingRow
      ? String(existingRow.id)
      : input.id && input.id.length > 0
        ? input.id
        : generateUlid(now);
    const createdAt = existingRow ? Number(existingRow.created_at) : now;
    const updatedAt = existingRow
      ? Math.max(now, Number(existingRow.updated_at ?? existingRow.created_at))
      : now;

    const upsertedRow = this.prepareCached(
      db,
      `INSERT INTO memory_entries (
          id, namespace, kind, title, content, source_ref, importance, machine_id, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET
          namespace = excluded.namespace,
          kind = excluded.kind,
          title = excluded.title,
          content = excluded.content,
          source_ref = excluded.source_ref,
          importance = excluded.importance,
          machine_id = excluded.machine_id,
          updated_at = excluded.updated_at,
          deleted_at = NULL
        RETURNING rowid`
    ).get(
      id,
      input.namespace,
      input.kind,
      input.title,
      input.content,
      sourceRef,
      importance,
      input.machineId,
      createdAt,
      updatedAt
    );

    const entryRowid = upsertedRow?.rowid ?? existingRow?.rowid;

    if (existingRow !== undefined) {
      this.deleteFtsEntry(db, id, entryRowid, existingRow.deleted_at === null);
    }
    this.insertFtsEntry(
      db,
      entryRowid,
      id,
      input.namespace,
      input.title,
      input.content
    );

    if (this.vecEnabled) {
      if (existingRow !== undefined) {
        const delVec = this.prepareCached(
          db,
          "DELETE FROM memory_vec WHERE id = ?"
        ).run(id);
        if (this.vecRowCountCache !== null && Number(delVec.changes) > 0) {
          this.vecRowCountCache = Math.max(
            0,
            this.vecRowCountCache - Number(delVec.changes)
          );
        }
      }
      if (normalizedEmbedding !== undefined) {
        this.prepareCached(
          db,
          "INSERT INTO memory_vec (id, embedding) VALUES (?, ?)"
        ).run(id, normalizedEmbedding);
        if (this.vecRowCountCache !== null) {
          this.vecRowCountCache += 1;
        }
      }
    }

    return {
      id,
      namespace: input.namespace,
      kind: input.kind,
      title: input.title,
      content: input.content,
      sourceRef,
      importance,
      machineId: input.machineId,
      createdAt,
      updatedAt,
      deletedAt: null
    };
  }

  async upsert(
    input: MemoryUpsertInput,
    embedding?: Float32Array | number[]
  ): Promise<MemoryEntry> {
    const db = this.requireDb();
    const prepared = this.validateAndNormalizeUpsert(input, embedding);
    const now = Date.now();
    return runInTransaction(db, () =>
      this.upsertSingleInTransaction(db, prepared, now)
    );
  }

  /**
   * Atomically upserts a batch of memory entries inside a single SQLite transaction.
   * Avoids per-row WAL fsync overhead during Obsidian vault imports and bulk restores.
   */
  async upsertBatch(
    items: ReadonlyArray<{
      input: MemoryUpsertInput;
      embedding?: Float32Array | number[];
    }>
  ): Promise<MemoryEntry[]> {
    const db = this.requireDb();
    if (items.length === 0) {
      return [];
    }
    const preparedItems = items.map((item) =>
      this.validateAndNormalizeUpsert(item.input, item.embedding)
    );
    const now = Date.now();
    return runInTransaction(db, () => {
      const results: MemoryEntry[] = new Array(preparedItems.length);
      for (let i = 0; i < preparedItems.length; i += 1) {
        results[i] = this.upsertSingleInTransaction(db, preparedItems[i]!, now);
      }
      return results;
    });
  }

  async softDelete(id: string, deletedAt?: number): Promise<boolean> {
    const db = this.requireDb();
    const ts = deletedAt ?? Date.now();
    if (!Number.isFinite(ts)) {
      throw new RangeError(`Invalid deletedAt timestamp: ${String(deletedAt)}`);
    }

    return runInTransaction(db, () => {
      const existingRow = this.prepareCached(
        db,
        "SELECT rowid, deleted_at FROM memory_entries WHERE id = ? LIMIT 1"
      ).get(id);
      if (!existingRow || existingRow.deleted_at !== null) {
        return false;
      }

      const result = this.prepareCached(
        db,
        "UPDATE memory_entries SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL"
      ).run(ts, ts, id);

      if (Number(result.changes) <= 0) {
        return false;
      }

      this.deleteFtsEntry(db, id, existingRow.rowid, true);
      if (this.vecEnabled) {
        const delVec = this.prepareCached(
          db,
          "DELETE FROM memory_vec WHERE id = ?"
        ).run(id);
        if (this.vecRowCountCache !== null && Number(delVec.changes) > 0) {
          this.vecRowCountCache = Math.max(
            0,
            this.vecRowCountCache - Number(delVec.changes)
          );
        }
      }

      return true;
    });
  }

  async getById(
    id: string,
    trustedCallerScope: CallerScope
  ): Promise<MemoryEntry | null> {
    const db = this.requireDb();
    const scopeClause = this.buildScopeClause(trustedCallerScope);
    if (scopeClause === null) {
      return null;
    }

    const row = this.prepareCached(
      db,
      `SELECT id, namespace, kind, title, content, source_ref, importance, machine_id, created_at, updated_at, deleted_at
       FROM memory_entries m
       WHERE m.id = ? AND ${scopeClause.sql}
       LIMIT 1`
    ).get(id, ...scopeClause.params);

    if (!row) {
      return null;
    }
    const entry = mapRowToMemoryEntry(row);
    if (
      scopeClause.kind === "qq_group" &&
      entry.namespace !== formatQqGroupNamespace(scopeClause.groupId)
    ) {
      return null;
    }
    return entry;
  }

  /**
   * Batch-fetches active memory entries by ID under strict physical scope isolation.
   * Slices large ID arrays into batches of 900 to stay well below SQLite's 32,766 parameter limit.
   * For `qq_group:<gid>`, SQL unconditionally binds `namespace = 'social/qq-group-' || ? AND deleted_at IS NULL`.
   */
  async getEntriesByIds(
    ids: readonly string[],
    trustedCallerScope: CallerScope
  ): Promise<MemoryEntry[]> {
    const db = this.requireDb();
    const uniqueIds = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
    if (uniqueIds.length === 0) {
      return [];
    }

    const scopeClause = this.buildScopeClause(trustedCallerScope, undefined, false);
    if (scopeClause === null) {
      return [];
    }

    const entries: MemoryEntry[] = [];
    for (let offset = 0; offset < uniqueIds.length; offset += SQLITE_IN_BATCH_SIZE) {
      const batch = uniqueIds.slice(offset, offset + SQLITE_IN_BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(", ");
      const sql = `SELECT id, namespace, kind, title, content, source_ref, importance, machine_id, created_at, updated_at, deleted_at
         FROM memory_entries m
         WHERE m.id IN (${placeholders})
           AND ${scopeClause.sql}`;
      const stmt =
        batch.length === SQLITE_IN_BATCH_SIZE || batch.length <= 16
          ? this.prepareCached(db, sql)
          : db.prepare(sql);
      const rows = stmt.all(...batch, ...scopeClause.params);
      for (const row of rows) {
        entries.push(mapRowToMemoryEntry(row));
      }
    }

    if (scopeClause.kind === "qq_group") {
      const expectedNamespace = formatQqGroupNamespace(scopeClause.groupId);
      return entries.filter((entry) => entry.namespace === expectedNamespace);
    }
    return entries;
  }

  /**
   * Persists a session-level frozen prompt-cache recall snapshot keyed strictly by `(sessionId, callerScope)`.
   */
  saveRecallSnapshotRecord(record: {
    sessionId: string;
    callerScope: CallerScope;
    queryText: string;
    frozenBlock: string;
    entriesJson: string;
    revisionsJson: string;
    createdAt: number;
    updatedAt: number;
  }): void {
    const db = this.requireDb();
    const verifiedScope = validateTrustedCallerScope(record.callerScope);
    this.prepareCached(
      db,
      `INSERT INTO memory_recall_snapshots (
        session_id, caller_scope, query_text, frozen_block, entries_json, revisions_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, caller_scope) DO UPDATE SET
        query_text = excluded.query_text,
        frozen_block = excluded.frozen_block,
        entries_json = excluded.entries_json,
        revisions_json = excluded.revisions_json,
        updated_at = excluded.updated_at`
    ).run(
      record.sessionId,
      verifiedScope,
      record.queryText,
      record.frozenBlock,
      record.entriesJson,
      record.revisionsJson,
      record.createdAt,
      record.updatedAt
    );
  }

  /**
   * Loads a persisted recall snapshot strictly bound to `(sessionId, trustedCallerScope)`.
   */
  loadRecallSnapshotRecord(
    sessionId: string,
    trustedCallerScope: CallerScope
  ): {
    sessionId: string;
    callerScope: CallerScope;
    queryText: string;
    frozenBlock: string;
    entriesJson: string;
    revisionsJson: string;
    createdAt: number;
    updatedAt: number;
  } | null {
    const db = this.requireDb();
    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    const row = this.prepareCached(
      db,
      `SELECT session_id, caller_scope, query_text, frozen_block, entries_json, revisions_json, created_at, updated_at
       FROM memory_recall_snapshots
       WHERE session_id = ? AND caller_scope = ?
       LIMIT 1`
    ).get(sessionId, verifiedScope);
    if (!row) {
      return null;
    }
    return {
      sessionId: String(row.session_id),
      callerScope: validateTrustedCallerScope(String(row.caller_scope)),
      queryText: String(row.query_text),
      frozenBlock: String(row.frozen_block),
      entriesJson: String(row.entries_json),
      revisionsJson: String(row.revisions_json),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }

  deleteRecallSnapshotRecord(
    sessionId: string,
    trustedCallerScope: CallerScope
  ): boolean {
    const db = this.requireDb();
    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    const res = this.prepareCached(
      db,
      "DELETE FROM memory_recall_snapshots WHERE session_id = ? AND caller_scope = ?"
    ).run(sessionId, verifiedScope);
    return Number(res.changes) > 0;
  }

  async listEntries(
    trustedCallerScope: CallerScope,
    options?: ListEntriesOptions
  ): Promise<MemoryEntry[]> {
    const db = this.requireDb();
    const scopeClause = this.buildScopeClause(
      trustedCallerScope,
      options?.namespaces,
      options?.includeDeleted ?? false
    );
    if (scopeClause === null) {
      return [];
    }

    const kindClause = this.buildKindClause(options?.kinds);
    if (kindClause === null) {
      return [];
    }

    const limit = Math.max(1, Math.min(1000, Math.floor(options?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));

    const rows = this.prepareCached(
      db,
      `SELECT id, namespace, kind, title, content, source_ref, importance, machine_id, created_at, updated_at, deleted_at
       FROM memory_entries m
       WHERE ${scopeClause.sql}
         ${kindClause.sql}
       ORDER BY m.updated_at DESC, m.id DESC
       LIMIT ? OFFSET ?`
    ).all(...scopeClause.params, ...kindClause.params, limit, offset);

    const entries = rows.map(mapRowToMemoryEntry);
    if (scopeClause.kind === "qq_group") {
      const expectedNamespace = formatQqGroupNamespace(scopeClause.groupId);
      return entries.filter((entry) => entry.namespace === expectedNamespace);
    }
    return entries;
  }

  async query(
    request: MemoryQueryRequest,
    trustedCallerScope?: CallerScope,
    queryEmbedding?: Float32Array | number[]
  ): Promise<MemoryQueryResponse> {
    const db = this.requireDb();

    // Transport-injected trustedCallerScope always overrides payload-level fields.
    const rawScope =
      trustedCallerScope ??
      (request as { _callerScope?: CallerScope })._callerScope ??
      request.callerScope;
    const scopeClause = this.buildScopeClause(rawScope, request.namespaces);
    const mode = request.mode ?? "hybrid";
    const canRunVector =
      this.vecEnabled && queryEmbedding !== undefined && mode !== "fts";

    if (scopeClause === null) {
      return {
        hits: [],
        totalCandidates: 0,
        degradedToFtsOnly: !canRunVector
      };
    }

    const kindClause = this.buildKindClause(request.kinds);
    if (kindClause === null) {
      return {
        hits: [],
        totalCandidates: 0,
        degradedToFtsOnly: !canRunVector
      };
    }

    const limit = Math.max(1, Math.min(200, Math.floor(request.limit ?? 10)));
    const candidateLimit = Math.min(SQLITE_VEC_MAX_K, Math.max(limit * 10, 100));
    const cleanedQuery = request.query.replace(/\0/g, "").trim();

    let validatedQueryVec: Float32Array | undefined;
    if (canRunVector && queryEmbedding !== undefined) {
      validatedQueryVec = toEmbeddingFloat32(
        queryEmbedding,
        this.config.embeddingDimensions
      );
    }

    if (canRunVector && validatedQueryVec !== undefined) {
      const vecHits = this.executeVectorQuery(
        db,
        validatedQueryVec,
        scopeClause,
        kindClause,
        candidateLimit
      );

      if (mode === "vector" || cleanedQuery.length === 0) {
        const sliced = this.enforceScopeFilter(vecHits, scopeClause).slice(0, limit);
        return {
          hits: sliced,
          totalCandidates: vecHits.length,
          degradedToFtsOnly: false
        };
      }

      const ftsHits = this.executeLexicalQuery(
        db,
        cleanedQuery,
        scopeClause,
        kindClause,
        candidateLimit
      );

      const fused = this.fuseRrf(ftsHits, vecHits);
      const safeFused = this.enforceScopeFilter(fused, scopeClause);
      return {
        hits: safeFused.slice(0, limit),
        totalCandidates: safeFused.length,
        degradedToFtsOnly: false
      };
    }

    const lexicalHits =
      cleanedQuery.length > 0
        ? this.executeLexicalQuery(
            db,
            cleanedQuery,
            scopeClause,
            kindClause,
            candidateLimit
          )
        : [];
    const safeLexical = this.enforceScopeFilter(lexicalHits, scopeClause);

    return {
      hits: safeLexical.slice(0, limit),
      totalCandidates: safeLexical.length,
      degradedToFtsOnly: true
    };
  }

  private scheduleDailyMaintenance(): void {
    this.clearMaintenanceTimer();
    if (this.config.dbPath === ":memory:") {
      return;
    }
    const intervalMs =
      this.config.maintenanceIntervalMs ?? DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    this.maintenanceTimer = setInterval(() => {
      void this.compact().catch(() => {
        // Non-fatal background maintenance failure.
      });
    }, intervalMs);
    this.maintenanceTimer.unref?.();
  }

  private clearMaintenanceTimer(): void {
    if (this.maintenanceTimer !== undefined) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = undefined;
    }
  }

  /**
   * Performs safe, non-destructive SQLite maintenance on `memory.db`:
   * 1. Hard-purges soft-deleted `memory_entries` tombstones older than 30 days
   * 2. Trims `memory_recall_snapshots` to newest 500 rows & within 30 days
   * 3. Runs `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA incremental_vacuum(1024)`
   */
  async compact(options: MemoryCompactOptions = {}): Promise<MemoryCompactResult> {
    const db = this.requireDb();
    const startedAt = performance.now();
    const nowMs = options.nowMs ?? Date.now();
    const tombstoneMaxAgeMs = Math.max(
      0,
      options.tombstoneMaxAgeMs ?? DEFAULT_TOMBSTONE_MAX_AGE_MS
    );
    const maxRecallSnapshots = Math.max(
      0,
      Math.floor(options.maxRecallSnapshots ?? DEFAULT_MAX_RECALL_SNAPSHOTS)
    );
    const recallSnapshotMaxAgeMs = Math.max(
      0,
      options.recallSnapshotMaxAgeMs ?? DEFAULT_RECALL_SNAPSHOT_MAX_AGE_MS
    );
    const incrementalVacuumPages = Math.max(
      0,
      Math.floor(
        options.incrementalVacuumPages ?? DEFAULT_INCREMENTAL_VACUUM_PAGES
      )
    );

    const bytesBefore = measureSqliteFootprintBytes(this.config.dbPath);

    const { purgedTombstones, trimmedRecallSnapshots } = runInTransaction(db, () => {
      const tombstoneCutoff = nowMs - tombstoneMaxAgeMs;
      const expiredRows = this.prepareCached(
        db,
        "SELECT rowid, id FROM memory_entries WHERE deleted_at IS NOT NULL AND deleted_at < ?"
      ).all(tombstoneCutoff) as Array<{ rowid?: SQLOutputValue; id?: unknown }>;

      if (expiredRows.length > 0) {
        const deleteVecStatement = this.vecEnabled
          ? this.prepareCached(db, "DELETE FROM memory_vec WHERE id = ?")
          : null;
        for (const row of expiredRows) {
          if (typeof row.id !== "string" || row.id.length === 0) continue;
          this.deleteFtsEntry(db, row.id, row.rowid, false);
          deleteVecStatement?.run(row.id);
        }
        this.vecRowCountCache = null;
      }

      const purgedRes = this.prepareCached(
        db,
        "DELETE FROM memory_entries WHERE deleted_at IS NOT NULL AND deleted_at < ?"
      ).run(tombstoneCutoff);

      const snapshotCutoff = nowMs - recallSnapshotMaxAgeMs;
      const oldSnapshotsRes = this.prepareCached(
        db,
        "DELETE FROM memory_recall_snapshots WHERE updated_at < ?"
      ).run(snapshotCutoff);

      const overflowSnapshotsRes = this.prepareCached(
        db,
        `DELETE FROM memory_recall_snapshots
         WHERE rowid NOT IN (
           SELECT rowid FROM memory_recall_snapshots
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ?
         )`
      ).run(maxRecallSnapshots);

      return {
        purgedTombstones: Number(purgedRes.changes ?? 0),
        trimmedRecallSnapshots:
          Number(oldSnapshotsRes.changes ?? 0) +
          Number(overflowSnapshotsRes.changes ?? 0)
      };
    });

    let walCheckpointed = false;
    let incrementalVacuumRan = false;
    if (this.config.dbPath !== ":memory:") {
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        walCheckpointed = true;
      } catch {
        walCheckpointed = false;
      }
      if (incrementalVacuumPages > 0) {
        try {
          db.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages});`);
          incrementalVacuumRan = true;
        } catch {
          incrementalVacuumRan = false;
        }
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Ignore secondary checkpoint error
        }
      }
    } else if (incrementalVacuumPages > 0) {
      try {
        db.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages});`);
        incrementalVacuumRan = true;
      } catch {
        incrementalVacuumRan = false;
      }
    }

    const bytesAfter = measureSqliteFootprintBytes(this.config.dbPath);
    return {
      purgedTombstones,
      trimmedRecallSnapshots,
      walCheckpointed,
      incrementalVacuumRan,
      bytesBefore,
      bytesAfter,
      freedBytes: Math.max(0, bytesBefore - bytesAfter),
      durationMs: Math.max(0, Math.round(performance.now() - startedAt))
    };
  }

  async close(): Promise<void> {
    this.clearMaintenanceTimer();
    this.stmtCache.clear();
    this.vecRowCountCache = null;
    if (this.db !== undefined) {
      if (this.db.isOpen) {
        this.db.close();
      }
      this.db = undefined;
      this.vecEnabled = false;
      this.vecVersion = null;
      this.vecExtensionPath = null;
      this.vecSource = null;
      this.vecLoadError = null;
    }
  }

  private requireDb(): DatabaseSync {
    if (this.db === undefined || !this.db.isOpen) {
      throw new Error(
        "SqliteMemoryStore is not initialized. Call initialize() before querying or writing."
      );
    }
    return this.db;
  }

  private buildScopeClause(
    callerScope: CallerScope,
    requestedNamespaces?: MemoryNamespace[],
    includeDeleted = false
  ): ScopeClause | null {
    const verifiedScope = validateTrustedCallerScope(callerScope);
    const deletedFilter = includeDeleted ? "" : " AND m.deleted_at IS NULL";

    const groupId = parseQqGroupScope(verifiedScope);
    if (groupId !== null) {
      // Hardcoded physical SQL isolation: qq_group callers can NEVER query
      // private/chief, workspace/*, or other groups regardless of request.namespaces.
      return {
        kind: "qq_group",
        groupId,
        sql: `m.namespace = 'social/qq-group-' || ?${deletedFilter}`,
        params: [groupId]
      };
    }

    if (requestedNamespaces !== undefined && requestedNamespaces.length > 0) {
      const validNamespaces = [
        ...new Set(requestedNamespaces.filter((ns) => isValidMemoryNamespace(ns)))
      ];
      if (validNamespaces.length === 0) {
        return null;
      }
      const placeholders = validNamespaces.map(() => "?").join(", ");
      return {
        kind: "owner_chief",
        sql: `m.namespace IN (${placeholders})${deletedFilter}`,
        params: validNamespaces
      };
    }

    return {
      kind: "owner_chief",
      sql: includeDeleted ? "1 = 1" : "m.deleted_at IS NULL",
      params: []
    };
  }

  private buildKindClause(
    kinds?: MemoryKind[]
  ): { sql: string; params: SQLInputValue[] } | null {
    if (kinds === undefined || kinds.length === 0) {
      return { sql: "", params: [] };
    }
    const validKinds = [...new Set(kinds.filter((k) => MEMORY_KINDS.includes(k)))];
    if (validKinds.length === 0) {
      return null;
    }
    const placeholders = validKinds.map(() => "?").join(", ");
    return {
      sql: `AND m.kind IN (${placeholders})`,
      params: validKinds
    };
  }

  private executeLexicalQuery(
    db: DatabaseSync,
    cleanedQuery: string,
    scopeClause: ScopeClause,
    kindClause: { sql: string; params: SQLInputValue[] },
    candidateLimit: number
  ): MemoryQueryHit[] {
    const terms = cleanedQuery.split(/\s+/).filter((t) => t.length > 0);
    if (terms.length === 0) {
      return [];
    }

    const trigramTerms: string[] = [];
    const shortTerms: string[] = [];
    for (const term of terms) {
      if ([...term].length >= 3) {
        trigramTerms.push(term);
      } else {
        shortTerms.push(term);
      }
    }

    if (shortTerms.length === 0) {
      const quoted = trigramTerms.map(quoteFts5Term);
      const ftsSql = `SELECT
         m.id, m.namespace, m.kind, m.title, m.content, m.source_ref,
         m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
         bm25(memory_fts) AS bm25_rank
       FROM memory_fts
       INNER JOIN memory_entries m ON m.id = memory_fts.id
       WHERE memory_fts MATCH ?
         AND ${scopeClause.sql}
         ${kindClause.sql}
       ORDER BY bm25_rank ASC, m.importance DESC, m.updated_at DESC
       LIMIT ?`;
      const ftsStmt = this.prepareCached(db, ftsSql);
      const runFts = (matchExpr: string): DbRow[] =>
        ftsStmt.all(matchExpr, ...scopeClause.params, ...kindClause.params, candidateLimit);

      let rows = runFts(quoted.join(" AND "));
      if (rows.length === 0 && quoted.length > 1) {
        rows = runFts(quoted.join(" OR "));
      }

      return rows.map((row) => ({
        entry: mapRowToMemoryEntry(row),
        score: bm25ToPositiveScore(Number(row.bm25_rank)),
        matchSource: "fts"
      }));
    }

    // Hybrid mixed-length query (e.g. "AI 记忆检索", "Go 并发编程"):
    // narrow via FTS5 trigram index on >=3-codepoint terms and post-filter short terms via LIKE,
    // avoiding a full-table scan whenever any trigram term is present.
    if (trigramTerms.length > 0) {
      const quotedLong = trigramTerms.map(quoteFts5Term);
      const shortPredicates = shortTerms.map(
        () => "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\')"
      );
      const shortParams: SQLInputValue[] = [];
      for (const shortTerm of shortTerms) {
        const pattern = `%${escapeLikePattern(shortTerm)}%`;
        shortParams.push(pattern, pattern);
      }

      const mixedRows = this.prepareCached(
        db,
        `SELECT
           m.id, m.namespace, m.kind, m.title, m.content, m.source_ref,
           m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
           bm25(memory_fts) AS bm25_rank
         FROM memory_fts
         INNER JOIN memory_entries m ON m.id = memory_fts.id
         WHERE memory_fts MATCH ?
           AND (${shortPredicates.join(" AND ")})
           AND ${scopeClause.sql}
           ${kindClause.sql}
         ORDER BY bm25_rank ASC, m.importance DESC, m.updated_at DESC
         LIMIT ?`
      ).all(
        quotedLong.join(" AND "),
        ...shortParams,
        ...scopeClause.params,
        ...kindClause.params,
        candidateLimit
      );

      if (mixedRows.length > 0) {
        return mixedRows.map((row) => ({
          entry: mapRowToMemoryEntry(row),
          score: bm25ToPositiveScore(Number(row.bm25_rank)),
          matchSource: "fts"
        }));
      }
    }

    // Short-term fallback (< 3 Unicode codepoints): parameterized LIKE with ESCAPE '\'.
    const termPredicates = terms.map(
      () => "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\')"
    );
    const termParams: SQLInputValue[] = [];
    for (const term of terms) {
      const pattern = `%${escapeLikePattern(term)}%`;
      termParams.push(pattern, pattern);
    }

    const runLike = (joiner: "AND" | "OR"): DbRow[] => {
      const matchCountExpr =
        joiner === "OR"
          ? `(${termPredicates.map((p) => `CASE WHEN ${p} THEN 1 ELSE 0 END`).join(" + ")})`
          : `${terms.length}`;
      const selectParams = joiner === "OR" ? termParams : [];

      return this.prepareCached(
        db,
        `SELECT
           m.id, m.namespace, m.kind, m.title, m.content, m.source_ref,
           m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
           ${matchCountExpr} AS matched_terms
         FROM memory_entries m
         WHERE (${termPredicates.join(` ${joiner} `)})
           AND ${scopeClause.sql}
           ${kindClause.sql}
         ORDER BY matched_terms DESC, m.importance DESC, m.updated_at DESC
         LIMIT ?`
      ).all(
        ...selectParams,
        ...termParams,
        ...scopeClause.params,
        ...kindClause.params,
        candidateLimit
      );
    };

    let rows = runLike("AND");
    if (rows.length === 0 && terms.length > 1) {
      rows = runLike("OR");
    }

    return rows.map((row) => {
      const entry = mapRowToMemoryEntry(row);
      const matched = Number(row.matched_terms ?? 1);
      const termRatio = matched / terms.length;
      return {
        entry,
        score: Math.min(1, termRatio * 0.8 + Math.max(0, Math.min(1, entry.importance)) * 0.2),
        matchSource: "fts"
      };
    });
  }

  private getVecRowCount(db: DatabaseSync): number {
    if (this.vecRowCountCache !== null) {
      return this.vecRowCountCache;
    }
    const countRow = this.prepareCached(
      db,
      "SELECT COUNT(*) AS cnt FROM memory_vec"
    ).get();
    const total = Number(countRow?.cnt ?? 0);
    this.vecRowCountCache = total;
    return total;
  }

  private executeVectorQuery(
    db: DatabaseSync,
    queryVec: Float32Array,
    scopeClause: ScopeClause,
    kindClause: { sql: string; params: SQLInputValue[] },
    candidateLimit: number
  ): MemoryQueryHit[] {
    const totalVecRows = this.getVecRowCount(db);
    if (totalVecRows === 0) {
      return [];
    }

    const maxKnnK = Math.min(SQLITE_VEC_MAX_K, totalVecRows);
    const isUnfilteredOwner =
      scopeClause.kind === "owner_chief" &&
      scopeClause.params.length === 0 &&
      kindClause.params.length === 0;
    const initialKnnK = isUnfilteredOwner
      ? Math.min(maxKnnK, candidateLimit)
      : Math.min(maxKnnK, Math.max(candidateLimit * 4, 256));

    const knnStmt = this.prepareCached(
      db,
      `SELECT
         m.id, m.namespace, m.kind, m.title, m.content, m.source_ref,
         m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
         v.distance AS vec_distance
       FROM memory_vec v
       INNER JOIN memory_entries m ON m.id = v.id
       WHERE v.embedding MATCH ? AND v.k = ?
         AND ${scopeClause.sql}
         ${kindClause.sql}
       ORDER BY COALESCE(v.distance, 2.0) ASC, m.importance DESC, m.updated_at DESC
       LIMIT ?`
    );

    let rows = knnStmt.all(
      queryVec,
      initialKnnK,
      ...scopeClause.params,
      ...kindClause.params,
      candidateLimit
    );

    if (rows.length < candidateLimit && initialKnnK < maxKnnK) {
      rows = knnStmt.all(
        queryVec,
        maxKnnK,
        ...scopeClause.params,
        ...kindClause.params,
        candidateLimit
      );
    }

    // If the global vector index has >4096 rows (sqlite-vec k cap) and a tightly scoped
    // namespace filter left fewer rows than exist in that scope, scan ONLY the scoped subset.
    if (totalVecRows > SQLITE_VEC_MAX_K && rows.length < candidateLimit) {
      const scopedCountRow = this.prepareCached(
        db,
        `SELECT COUNT(*) AS cnt FROM memory_entries m WHERE ${scopeClause.sql} ${kindClause.sql}`
      ).get(...scopeClause.params, ...kindClause.params);
      const scopedActiveCount = Number(scopedCountRow?.cnt ?? 0);

      if (rows.length < Math.min(candidateLimit, scopedActiveCount)) {
        rows = this.prepareCached(
          db,
          `SELECT
             m.id, m.namespace, m.kind, m.title, m.content, m.source_ref,
             m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
             vec_distance_cosine(v.embedding, ?) AS vec_distance
           FROM memory_vec v
           INNER JOIN memory_entries m ON m.id = v.id
           WHERE ${scopeClause.sql}
             ${kindClause.sql}
           ORDER BY COALESCE(vec_distance, 2.0) ASC, m.importance DESC, m.updated_at DESC
           LIMIT ?`
        ).all(queryVec, ...scopeClause.params, ...kindClause.params, candidateLimit);
      }
    }

    return rows.map((row) => {
      const distance =
        row.vec_distance === null || row.vec_distance === undefined
          ? 2.0
          : Number(row.vec_distance);
      return {
        entry: mapRowToMemoryEntry(row),
        score: 1 / (1 + Math.max(0, distance)),
        matchSource: "vector"
      };
    });
  }

  private fuseRrf(
    ftsHits: MemoryQueryHit[],
    vecHits: MemoryQueryHit[]
  ): MemoryQueryHit[] {
    const fused = new Map<string, { entry: MemoryEntry; score: number }>();

    for (let i = 0; i < ftsHits.length; i += 1) {
      const hit = ftsHits[i]!;
      const rrfDelta = 1 / (RRF_K + (i + 1));
      const prev = fused.get(hit.entry.id);
      if (prev) {
        prev.score += rrfDelta;
      } else {
        fused.set(hit.entry.id, { entry: hit.entry, score: rrfDelta });
      }
    }

    for (let i = 0; i < vecHits.length; i += 1) {
      const hit = vecHits[i]!;
      const rrfDelta = 1 / (RRF_K + (i + 1));
      const prev = fused.get(hit.entry.id);
      if (prev) {
        prev.score += rrfDelta;
      } else {
        fused.set(hit.entry.id, { entry: hit.entry, score: rrfDelta });
      }
    }

    return [...fused.values()]
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        if (b.entry.importance !== a.entry.importance) {
          return b.entry.importance - a.entry.importance;
        }
        if (b.entry.updatedAt !== a.entry.updatedAt) {
          return b.entry.updatedAt - a.entry.updatedAt;
        }
        return a.entry.id.localeCompare(b.entry.id);
      })
      .map((item) => ({
        entry: item.entry,
        score: item.score,
        matchSource: "rrf"
      }));
  }

  private enforceScopeFilter(
    hits: MemoryQueryHit[],
    scopeClause: ScopeClause
  ): MemoryQueryHit[] {
    if (scopeClause.kind === "qq_group") {
      const expectedNamespace = formatQqGroupNamespace(scopeClause.groupId);
      return hits.filter((hit) => hit.entry.namespace === expectedNamespace);
    }
    return hits;
  }
}
