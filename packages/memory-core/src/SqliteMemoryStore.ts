import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type {
  CallerScope,
  MemoryEntry,
  MemoryQueryRequest,
  MemoryQueryResponse,
  MemoryUpsertInput,
} from "@prismux/protocol";
import {
  loadSqliteVecExtension,
  type SqliteVecCandidateSource,
  type SqliteVecLoadStatus,
} from "./sqliteVecResolver.js";
import {
  DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS,
  backupTo as backupDatabaseTo,
  compact as compactMemoryDatabase,
  enableIncrementalAutoVacuum as enableIncrementalAutoVacuumOnDb,
  quickCheck as quickCheckDatabase,
  type MemoryCompactOptions,
  type MemoryCompactResult,
} from "./store/memoryMaintenance.js";
import {
  deleteRecallSnapshotRow,
  ensureMemoryVecTable,
  initializeMemorySchema,
  loadRecallSnapshotRow,
  runInTransaction,
  saveRecallSnapshotRow,
  softDeleteEntryRowInTransaction,
  upsertEntryRowInTransaction,
  type RecallSnapshotRecord,
} from "./store/memorySchema.js";
import { buildKindClause, buildScopeClause, enforceScopeFilter } from "./store/memoryScopeSql.js";
import {
  SQLITE_VEC_MAX_K,
  executeGetById,
  executeGetEntriesByIds,
  executeGetStats,
  executeLexicalQuery,
  executeListEntries,
  executeVectorQuery,
} from "./store/memorySearchExecutor.js";
import {
  fuseRrfHits,
  toEmbeddingFloat32,
  validateAndNormalizeUpsert,
} from "./store/memoryTextScoring.js";
import type { ListEntriesOptions, MemoryStore, MemoryStoreConfig } from "./types.js";

export {
  DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS,
  DEFAULT_INCREMENTAL_VACUUM_PAGES,
  DEFAULT_MAX_RECALL_SNAPSHOTS,
  DEFAULT_RECALL_SNAPSHOT_MAX_AGE_MS,
  DEFAULT_TOMBSTONE_MAX_AGE_MS,
  type MemoryCompactOptions,
  type MemoryCompactResult,
} from "./store/memoryMaintenance.js";
export { MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES } from "./store/memorySchema.js";
export { extractPrecisionQueryTerms, normalizeMemoryTags } from "./store/memoryTextScoring.js";

const MAX_PREPARED_STATEMENT_CACHE = 128;

export interface SqliteMemoryStoreConfig extends MemoryStoreConfig {
  /** 是否尝试加载 `sqlite-vec` 扩展（默认 true）。 */
  loadVectorExtension?: boolean;
  /** 可选显式动态库路径覆盖（测试或打包场景）。 */
  vectorExtensionPath?: string;
  /** 可选 Electron `resourcesPath` 覆盖。 */
  resourcesPath?: string | null;
  /** 是否允许回退 `import("sqlite-vec")` 解析（默认 true）。 */
  allowPackageImport?: boolean;
  /** 后台每日定期压缩维护间隔（默认 24 小时；0 表示禁用）。 */
  maintenanceIntervalMs?: number;
}

/**
 * 单文件 SQLite WAL + FTS5（trigram）+ sqlite-vec 混合记忆存储门面，
 * 负责连接生命周期、LRU 语句缓存、事务一致的向量计数维护与读写编排。
 */
export class SqliteMemoryStore implements MemoryStore {
  readonly config: SqliteMemoryStoreConfig;
  private db: NodeSqlite.DatabaseSync | undefined;
  private readonly stmtCache = new Map<string, NodeSqlite.StatementSync>();
  private incrementalEnabled = false;
  private vecEnabled = false;
  private vecRowCountCache: number | null = null;
  private vecVersion: string | null = null;
  private vecExtensionPath: string | null = null;
  private vecSource: SqliteVecCandidateSource | null = null;
  private vecLoadError: string | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined;
  private readonly prepareStmt = (
    db: NodeSqlite.DatabaseSync,
    sql: string,
  ): NodeSqlite.StatementSync => this.prepareCached(db, sql);
  private readonly readVecRowCount = (db: NodeSqlite.DatabaseSync): number =>
    this.getVecRowCount(db);

  constructor(config: SqliteMemoryStoreConfig) {
    if (!Number.isInteger(config.embeddingDimensions) || config.embeddingDimensions <= 0) {
      throw new RangeError(
        `Invalid embeddingDimensions: ${config.embeddingDimensions}; expected positive integer.`,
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
      error: this.vecLoadError,
    };
  }

  async initialize(): Promise<void> {
    if (this.db !== undefined) return;
    if (this.config.dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(this.config.dbPath), { recursive: true });
    }

    const db = new NodeSqlite.DatabaseSync(this.config.dbPath, { allowExtension: true });
    try {
      const schemaState = initializeMemorySchema(db, this.config.enableWal);
      this.incrementalEnabled = schemaState.incrementalEnabled;
      this.resetVecStatus();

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
            : {}),
        });
        if (vecLoad.loaded) {
          try {
            ensureMemoryVecTable(db, this.config.embeddingDimensions);
            this.vecEnabled = true;
            this.vecVersion = vecLoad.version;
            this.vecExtensionPath = vecLoad.extensionPath;
            this.vecSource = vecLoad.source;
            this.vecLoadError = null;
          } catch (error) {
            this.resetVecStatus();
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
        if (db.isOpen) db.close();
      } catch {
        // 忽略初始化失败后的关闭异常
      }
      throw error;
    }
  }

  private resetVecStatus(): void {
    this.vecEnabled = false;
    this.vecVersion = null;
    this.vecExtensionPath = null;
    this.vecSource = null;
    this.vecLoadError = null;
  }

  /** 带真实 LRU 刷新语义的预编译语句缓存，避免动态 IN 语句挤出热点固定语句。 */
  private prepareCached(db: NodeSqlite.DatabaseSync, sql: string): NodeSqlite.StatementSync {
    const cached = this.stmtCache.get(sql);
    if (cached !== undefined) {
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, cached);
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

  private getVecRowCount(db: NodeSqlite.DatabaseSync): number {
    if (this.vecRowCountCache !== null) {
      return this.vecRowCountCache;
    }
    const countRow = this.prepareCached(db, "SELECT COUNT(*) AS cnt FROM memory_vec").get();
    const total = Number(countRow?.cnt ?? 0);
    this.vecRowCountCache = total;
    return total;
  }

  private runVecWriteTransaction<T>(
    fn: (db: NodeSqlite.DatabaseSync) => { value: T; vecDelta: number },
  ): T {
    const db = this.requireDb();
    try {
      const { value, vecDelta } = runInTransaction(db, () => fn(db));
      if (this.vecRowCountCache !== null && vecDelta !== 0) {
        this.vecRowCountCache = Math.max(0, this.vecRowCountCache + vecDelta);
      }
      return value;
    } catch (error) {
      this.vecRowCountCache = null;
      throw error;
    }
  }

  async upsert(
    input: MemoryUpsertInput,
    embedding?: Float32Array | number[],
    trustedCallerScope?: CallerScope,
  ): Promise<MemoryEntry> {
    this.requireDb();
    const prepared = validateAndNormalizeUpsert(
      input,
      embedding,
      this.vecEnabled,
      this.config.embeddingDimensions,
    );
    const now = Date.now();
    return this.runVecWriteTransaction((db) => {
      const res = upsertEntryRowInTransaction(
        db,
        this.prepareStmt,
        prepared,
        now,
        this.vecEnabled,
        trustedCallerScope,
      );
      return { value: res.entry, vecDelta: res.vecDelta };
    });
  }

  /** 在单个事务内原子批量写入，仅在提交成功后更新向量计数，回滚时自动失效缓存。 */
  async upsertBatch(
    items: ReadonlyArray<{ input: MemoryUpsertInput; embedding?: Float32Array | number[] }>,
    trustedCallerScope?: CallerScope,
  ): Promise<MemoryEntry[]> {
    this.requireDb();
    if (items.length === 0) return [];
    const preparedItems = items.map((item) =>
      validateAndNormalizeUpsert(
        item.input,
        item.embedding,
        this.vecEnabled,
        this.config.embeddingDimensions,
      ),
    );
    const now = Date.now();
    return this.runVecWriteTransaction((db) => {
      const value: MemoryEntry[] = new Array(preparedItems.length);
      let vecDelta = 0;
      for (let i = 0; i < preparedItems.length; i += 1) {
        const res = upsertEntryRowInTransaction(
          db,
          this.prepareStmt,
          preparedItems[i]!,
          now,
          this.vecEnabled,
          trustedCallerScope,
        );
        value[i] = res.entry;
        vecDelta += res.vecDelta;
      }
      return { value, vecDelta };
    });
  }

  async softDelete(
    id: string,
    deletedAt?: number,
    trustedCallerScope?: CallerScope,
  ): Promise<boolean> {
    this.requireDb();
    const ts = deletedAt ?? Date.now();
    if (!Number.isFinite(ts)) {
      throw new RangeError(`Invalid deletedAt timestamp: ${String(deletedAt)}`);
    }
    return this.runVecWriteTransaction((db) => {
      const res = softDeleteEntryRowInTransaction(
        db,
        this.prepareStmt,
        id,
        ts,
        this.vecEnabled,
        trustedCallerScope,
      );
      return { value: res.deleted, vecDelta: res.vecDelta };
    });
  }

  async getById(id: string, trustedCallerScope: CallerScope): Promise<MemoryEntry | null> {
    return executeGetById(this.requireDb(), this.prepareStmt, id, trustedCallerScope);
  }

  async getEntriesByIds(
    ids: readonly string[],
    trustedCallerScope: CallerScope,
  ): Promise<MemoryEntry[]> {
    return executeGetEntriesByIds(this.requireDb(), this.prepareStmt, ids, trustedCallerScope);
  }

  saveRecallSnapshotRecord(record: RecallSnapshotRecord): void {
    saveRecallSnapshotRow(this.requireDb(), this.prepareStmt, record);
  }

  loadRecallSnapshotRecord(
    sessionId: string,
    trustedCallerScope: CallerScope,
  ): RecallSnapshotRecord | null {
    return loadRecallSnapshotRow(this.requireDb(), this.prepareStmt, sessionId, trustedCallerScope);
  }

  deleteRecallSnapshotRecord(sessionId: string, trustedCallerScope: CallerScope): boolean {
    return deleteRecallSnapshotRow(
      this.requireDb(),
      this.prepareStmt,
      sessionId,
      trustedCallerScope,
    );
  }

  async listEntries(
    trustedCallerScope: CallerScope,
    options?: ListEntriesOptions,
  ): Promise<MemoryEntry[]> {
    return executeListEntries(this.requireDb(), this.prepareStmt, trustedCallerScope, options);
  }

  async getStats(trustedCallerScope: CallerScope): Promise<{
    totalEntries: number;
    byNamespace: Record<string, number>;
    byKind: Record<string, number>;
    latestUpdatedAt: number | null;
  }> {
    return executeGetStats(this.requireDb(), this.prepareStmt, trustedCallerScope);
  }

  async query(
    request: MemoryQueryRequest,
    trustedCallerScope?: CallerScope,
    queryEmbedding?: Float32Array | number[],
  ): Promise<MemoryQueryResponse> {
    const db = this.requireDb();
    // 传输层注入的 trustedCallerScope 始终覆盖载荷中的任何 scope 字段。
    const rawScope =
      trustedCallerScope ??
      (request as { _callerScope?: CallerScope })._callerScope ??
      request.callerScope;
    const scopeClause = buildScopeClause(rawScope, request.namespaces);
    const mode = request.mode ?? "hybrid";
    const canRunVector = this.vecEnabled && queryEmbedding !== undefined && mode !== "fts";

    if (scopeClause === null) {
      return { hits: [], totalCandidates: 0, degradedToFtsOnly: !canRunVector };
    }
    const kindClause = buildKindClause(request.kinds);
    if (kindClause === null) {
      return { hits: [], totalCandidates: 0, degradedToFtsOnly: !canRunVector };
    }

    const limit = Math.max(1, Math.min(200, Math.floor(request.limit ?? 10)));
    const candidateLimit = Math.min(SQLITE_VEC_MAX_K, Math.max(limit * 10, 100));
    const cleanedQuery = request.query.replace(/\0/g, "").trim();

    if (canRunVector && queryEmbedding !== undefined) {
      const validatedQueryVec = toEmbeddingFloat32(queryEmbedding, this.config.embeddingDimensions);
      const vecHits = executeVectorQuery(
        db,
        this.prepareStmt,
        this.readVecRowCount,
        validatedQueryVec,
        scopeClause,
        kindClause,
        candidateLimit,
      );
      if (mode === "vector" || cleanedQuery.length === 0) {
        return {
          hits: enforceScopeFilter(vecHits, scopeClause).slice(0, limit),
          totalCandidates: vecHits.length,
          degradedToFtsOnly: false,
        };
      }
      const ftsHits = executeLexicalQuery(
        db,
        this.prepareStmt,
        cleanedQuery,
        scopeClause,
        kindClause,
        candidateLimit,
      );
      const safeFused = enforceScopeFilter(fuseRrfHits(ftsHits, vecHits), scopeClause);
      return {
        hits: safeFused.slice(0, limit),
        totalCandidates: safeFused.length,
        degradedToFtsOnly: false,
      };
    }

    const lexicalHits =
      cleanedQuery.length > 0
        ? executeLexicalQuery(
            db,
            this.prepareStmt,
            cleanedQuery,
            scopeClause,
            kindClause,
            candidateLimit,
          )
        : [];
    const safeLexical = enforceScopeFilter(lexicalHits, scopeClause);
    return {
      hits: safeLexical.slice(0, limit),
      totalCandidates: safeLexical.length,
      degradedToFtsOnly: true,
    };
  }

  private scheduleDailyMaintenance(): void {
    this.clearMaintenanceTimer();
    if (this.config.dbPath === ":memory:") return;
    const intervalMs = this.config.maintenanceIntervalMs ?? DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.maintenanceTimer = setInterval(() => {
      void this.compact().catch(() => {
        // 后台定期压缩失败不阻塞主流程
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

  async compact(options: MemoryCompactOptions = {}): Promise<MemoryCompactResult> {
    return compactMemoryDatabase(
      {
        db: this.requireDb(),
        dbPath: this.config.dbPath,
        vecEnabled: this.vecEnabled,
        incrementalEnabled: this.incrementalEnabled,
        prepareCached: this.prepareStmt,
        invalidateVecRowCount: () => {
          this.vecRowCountCache = null;
        },
      },
      options,
    );
  }

  enableIncrementalAutoVacuum(): void {
    this.incrementalEnabled = enableIncrementalAutoVacuumOnDb(this.requireDb());
  }

  quickCheck(): { ok: boolean; messages: string[] } {
    return quickCheckDatabase(this.requireDb());
  }

  async backupTo(destPath: string): Promise<void> {
    backupDatabaseTo(this.requireDb(), destPath);
  }

  async close(): Promise<void> {
    this.clearMaintenanceTimer();
    this.stmtCache.clear();
    this.vecRowCountCache = null;
    if (this.db !== undefined) {
      if (this.db.isOpen) this.db.close();
      this.db = undefined;
      this.resetVecStatus();
    }
  }

  private requireDb(): NodeSqlite.DatabaseSync {
    if (this.db === undefined || !this.db.isOpen) {
      throw new Error(
        "SqliteMemoryStore is not initialized. Call initialize() before querying or writing.",
      );
    }
    return this.db;
  }
}
