import type * as NodeSqlite from "node:sqlite";
import {
  deleteFtsEntry,
  measureSqliteFootprintBytes,
  runInTransaction,
  type PrepareCachedFn,
} from "./memorySchema.js";

export const DEFAULT_TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
export const DEFAULT_MAX_RECALL_SNAPSHOTS = 500;
export const DEFAULT_RECALL_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 1024;
export const DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 小时

export interface MemoryCompactOptions {
  /** 软删除墓碑超过该时长后物理清理（默认 30 天）。 */
  tombstoneMaxAgeMs?: number;
  /** `memory_recall_snapshots` 最多保留条数（默认 500）。 */
  maxRecallSnapshots?: number;
  /** `memory_recall_snapshots` 过期裁剪阈值（默认 30 天）。 */
  recallSnapshotMaxAgeMs?: number;
  /** 单次 `PRAGMA incremental_vacuum(N)` 最多回收页数（默认 1024）。 */
  incrementalVacuumPages?: number;
  /** 可注入时钟用于确定性单测。 */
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

export interface MemoryCompactContext {
  db: NodeSqlite.DatabaseSync;
  dbPath: string;
  vecEnabled: boolean;
  incrementalEnabled: boolean;
  prepareCached: PrepareCachedFn;
  invalidateVecRowCount: () => void;
}

/** 清理超期软删除墓碑与冗余快照，并执行 WAL 截断及增量页回收。 */
export function compact(
  context: MemoryCompactContext,
  options: MemoryCompactOptions = {},
): MemoryCompactResult {
  const { db, dbPath, vecEnabled, incrementalEnabled, prepareCached, invalidateVecRowCount } =
    context;
  const startedAt = performance.now();
  const nowMs = options.nowMs ?? Date.now();
  const tombstoneMaxAgeMs = Math.max(0, options.tombstoneMaxAgeMs ?? DEFAULT_TOMBSTONE_MAX_AGE_MS);
  const maxRecallSnapshots = Math.max(
    0,
    Math.floor(options.maxRecallSnapshots ?? DEFAULT_MAX_RECALL_SNAPSHOTS),
  );
  const recallSnapshotMaxAgeMs = Math.max(
    0,
    options.recallSnapshotMaxAgeMs ?? DEFAULT_RECALL_SNAPSHOT_MAX_AGE_MS,
  );
  const incrementalVacuumPages = Math.max(
    0,
    Math.floor(options.incrementalVacuumPages ?? DEFAULT_INCREMENTAL_VACUUM_PAGES),
  );

  const bytesBefore = measureSqliteFootprintBytes(dbPath);
  let touchedVecRows = false;

  let purgedTombstones = 0;
  let trimmedRecallSnapshots = 0;
  try {
    const res = runInTransaction(db, () => {
      const tombstoneCutoff = nowMs - tombstoneMaxAgeMs;
      const expiredRows = prepareCached(
        db,
        "SELECT rowid, id FROM memory_entries WHERE deleted_at IS NOT NULL AND deleted_at < ?",
      ).all(tombstoneCutoff) as Array<{ rowid?: NodeSqlite.SQLOutputValue; id?: unknown }>;

      if (expiredRows.length > 0) {
        const deleteVecStatement = vecEnabled
          ? prepareCached(db, "DELETE FROM memory_vec WHERE id = ?")
          : null;
        for (const row of expiredRows) {
          if (typeof row.id !== "string" || row.id.length === 0) continue;
          deleteFtsEntry(db, prepareCached, row.id, row.rowid, true);
          deleteVecStatement?.run(row.id);
        }
        if (vecEnabled) {
          touchedVecRows = true;
        }
      }

      const purgedRes = prepareCached(
        db,
        "DELETE FROM memory_entries WHERE deleted_at IS NOT NULL AND deleted_at < ?",
      ).run(tombstoneCutoff);

      const snapshotCutoff = nowMs - recallSnapshotMaxAgeMs;
      const oldSnapshotsRes = prepareCached(
        db,
        "DELETE FROM memory_recall_snapshots WHERE updated_at < ?",
      ).run(snapshotCutoff);

      const overflowSnapshotsRes = prepareCached(
        db,
        `DELETE FROM memory_recall_snapshots
         WHERE rowid NOT IN (
           SELECT rowid FROM memory_recall_snapshots
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ?
         )`,
      ).run(maxRecallSnapshots);

      return {
        purgedTombstones: Number(purgedRes.changes ?? 0),
        trimmedRecallSnapshots:
          Number(oldSnapshotsRes.changes ?? 0) + Number(overflowSnapshotsRes.changes ?? 0),
      };
    });
    purgedTombstones = res.purgedTombstones;
    trimmedRecallSnapshots = res.trimmedRecallSnapshots;
  } finally {
    if (touchedVecRows) {
      invalidateVecRowCount();
    }
  }

  let walCheckpointed = false;
  let incrementalVacuumRan = false;
  if (dbPath !== ":memory:") {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      walCheckpointed = true;
    } catch {
      walCheckpointed = false;
    }
    if (incrementalEnabled && incrementalVacuumPages > 0) {
      try {
        db.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages});`);
        incrementalVacuumRan = true;
      } catch {
        incrementalVacuumRan = false;
      }
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // 忽略二次 checkpoint 非致命异常
      }
    }
  } else if (incrementalEnabled && incrementalVacuumPages > 0) {
    try {
      db.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages});`);
      incrementalVacuumRan = true;
    } catch {
      incrementalVacuumRan = false;
    }
  }

  const bytesAfter = measureSqliteFootprintBytes(dbPath);
  return {
    purgedTombstones,
    trimmedRecallSnapshots,
    walCheckpointed,
    incrementalVacuumRan,
    bytesBefore,
    bytesAfter,
    freedBytes: Math.max(0, bytesBefore - bytesAfter),
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}

/** 对旧库触发一次全量整理，使 `PRAGMA auto_vacuum = INCREMENTAL` 真正生效。 */
export function enableIncrementalAutoVacuum(db: NodeSqlite.DatabaseSync): boolean {
  db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
  return db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 2;
}

export function quickCheck(db: NodeSqlite.DatabaseSync): { ok: boolean; messages: string[] } {
  const messages = db
    .prepare("PRAGMA quick_check(1)")
    .all()
    .map((row) => String(row.quick_check));
  return { ok: messages.length === 1 && messages[0] === "ok", messages };
}

/** 通过 SQLite 原生热备语法生成一致性单文件备份，拒绝内存或 URI 路径。 */
export function backupTo(db: NodeSqlite.DatabaseSync, destPath: string): void {
  if (
    !destPath.trim() ||
    destPath.includes("\0") ||
    destPath === ":memory:" ||
    /^file:/i.test(destPath)
  ) {
    throw new Error("无效的备份路径");
  }
  db.prepare("VACUUM INTO ?").run(destPath);
}
