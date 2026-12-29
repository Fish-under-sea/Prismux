import * as NodeProcess from "node:process";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { readJsonProtected } from "./VersionedJsonStore.js";

interface SyncState {
  lastSyncedEtag: string | null;
  lastSyncedAt: number;
  baseConfig: Record<string, unknown>;
}
const tables = [
  "storage_daily_snapshots",
  "qq_group_policies",
  "dispatch_tasks",
  "chief_dream_runs",
  "overnight_circuit_breaker",
] as const;
type Table = (typeof tables)[number];

const active = new Map<string, DaemonStateDb>();

function normalizeDirKey(dir: string): string {
  return NodeProcess.platform === "win32" ? dir.toLowerCase() : dir;
}

function decodeCollectionRows(table: Table, rows: ReadonlyArray<Record<string, unknown>>): unknown {
  const metaRow = rows[0];
  if (!metaRow || String(metaRow.id) !== "") {
    throw new Error(`守护进程状态表 ${table} 缺少集合元数据行`);
  }
  const { meta, order } = JSON.parse(String(metaRow.payload)) as {
    meta: Record<string, unknown>;
    order: string[];
  };
  const values = new Map(
    rows.slice(1).map((row) => [String(row.id), JSON.parse(String(row.payload)) as unknown]),
  );
  if (table === "qq_group_policies") {
    return {
      ...meta,
      groups: Object.fromEntries(order.map((key) => [key.slice(5), values.get(key)])),
    };
  }
  const items = order.map((key) => values.get(key));
  if (table === "storage_daily_snapshots") return items;
  if (table === "dispatch_tasks") return { ...meta, tasks: items };
  if (table === "chief_dream_runs") return { ...meta, history: items };
  return meta;
}

export class DaemonStateDb {
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly dir: string;
  private readonly dirKey: string;
  /** 记录只读保留型损坏旧文件的 (mtimeMs:size) 指纹，避免反复复制生成无限 .corrupt-* 文件。 */
  private readonly corruptLegacyFingerprints = new Map<string, string>();
  private closed = false;
  constructor(root: string) {
    this.dir = NodePath.resolve(root, "data");
    this.dirKey = normalizeDirKey(this.dir);
    NodeFS.mkdirSync(this.dir, { recursive: true });
    const db = (this.db = new NodeSqlite.DatabaseSync(NodePath.join(this.dir, "daemon-state.db")));
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL;
 PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA journal_size_limit=67108864;`);
      if (NodeProcess.platform === "win32") db.exec("PRAGMA mmap_size=0");
      if (NodeProcess.platform === "darwin") db.exec("PRAGMA checkpoint_fullfsync=ON");
      const currentVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (currentVersion > 1) throw new Error("守护进程状态库版本过高");
      if (currentVersion === 0) {
        this.transaction(() => {
          const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
          if (version > 1) throw new Error("守护进程状态库版本过高");
          if (version === 0) {
            db.exec(
              `CREATE TABLE sync_channel_state(channel_kind TEXT PRIMARY KEY,last_synced_etag TEXT,last_synced_at INTEGER NOT NULL,base_config_json TEXT NOT NULL);`,
            );
            for (const table of tables)
              db.exec(
                `CREATE TABLE ${table}(bucket TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(bucket,id)) WITHOUT ROWID`,
              );
            db.exec("PRAGMA user_version=1");
          }
        });
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }
  static attach(root: string) {
    const dirKey = normalizeDirKey(NodePath.resolve(root, "data"));
    const previous = active.get(dirKey);
    if (previous) {
      previous.close();
    }
    const state = new DaemonStateDb(root);
    active.set(state.dirKey, state);
    return state;
  }
  static use<T>(root: string, fn: (state: DaemonStateDb) => T): T {
    const db = active.get(normalizeDirKey(NodePath.resolve(root, "data")));
    if (db && !db.closed) return fn(db);
    const standalone = new DaemonStateDb(root);
    try {
      return fn(standalone);
    } finally {
      standalone.close();
    }
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // 保留原始业务/SQLite 异常，避免二次 ROLLBACK 异常掩盖根因
        }
      }
      throw error;
    }
  }
  quickCheck() {
    return this.db.prepare("PRAGMA quick_check").get()?.quick_check === "ok";
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (active.get(this.dirKey) === this) active.delete(this.dirKey);
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch {
      // 忽略关闭阶段 checkpoint 争用，确保底层连接必然关闭
    } finally {
      this.db.close();
    }
  }
  readonly syncChannelState = {
    get: (kind: string): SyncState | undefined => {
      const row = this.db
        .prepare("SELECT * FROM sync_channel_state WHERE channel_kind=?")
        .get(kind);
      return row
        ? {
            lastSyncedEtag: row.last_synced_etag as string | null,
            lastSyncedAt: Number(row.last_synced_at),
            baseConfig: JSON.parse(String(row.base_config_json)) as Record<string, unknown>,
          }
        : undefined;
    },
    set: (kind: string, value: SyncState) => {
      this.db
        .prepare("INSERT OR REPLACE INTO sync_channel_state VALUES(?,?,?,?)")
        .run(kind, value.lastSyncedEtag, value.lastSyncedAt, JSON.stringify(value.baseConfig));
    },
  };

  // 元数据行同时标记已迁移的空集合，防止最后一项删除后再次导入旧文件。
  private save(table: Table, bucket: string, value: unknown) {
    const meta = Array.isArray(value)
      ? ({} as Record<string, unknown>)
      : { ...(value as Record<string, unknown>) };
    const rows = new Map<string, string>();
    let entries: unknown[] = [];
    if (table === "storage_daily_snapshots") {
      entries = Array.isArray(value) ? value : [];
    } else if (table === "qq_group_policies") {
      for (const [key, item] of Object.entries(meta.groups ?? {}))
        rows.set("item:" + key, JSON.stringify(item));
      delete meta.groups;
    } else if (table === "dispatch_tasks" || table === "chief_dream_runs") {
      const field = table === "dispatch_tasks" ? "tasks" : "history";
      entries = Array.isArray(meta[field]) ? meta[field] : [];
      delete meta[field];
    }
    for (const [i, item] of entries.entries()) {
      const record = item as Record<string, unknown> | null;
      const key = "item:" + String(record?.taskId ?? record?.date ?? record?.runId ?? i);
      rows.set(rows.has(key) ? `duplicate-${i}` : key, JSON.stringify(item));
    }
    rows.set("", JSON.stringify({ meta, order: [...rows.keys()] }));
    const remove = this.db.prepare(`DELETE FROM ${table} WHERE bucket=? AND id=?`);
    const upsert = this.db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?,?)`);
    for (const row of this.db
      .prepare(`SELECT id,payload FROM ${table} WHERE bucket=?`)
      .all(bucket)) {
      const id = String(row.id);
      if (!rows.has(id)) remove.run(bucket, id);
      else if (rows.get(id) === row.payload) rows.delete(id);
    }
    for (const [id, json] of rows) upsert.run(bucket, id, json);
  }
  collection(table: Table, path: string, value?: unknown): unknown {
    const bucket = NodePath.basename(path);
    if (value !== undefined) {
      return this.transaction(() => {
        this.save(table, bucket, value);
        return value;
      });
    }
    // 纯读路径直接无锁查询，避免高频读操作抢占 BEGIN IMMEDIATE 排他写锁。
    const rows = this.db
      .prepare(`SELECT id,payload FROM ${table} WHERE bucket=? ORDER BY id`)
      .all(bucket) as Array<Record<string, unknown>>;
    if (rows.length > 0) {
      return decodeCollectionRows(table, rows);
    }
    // 无旧 JSON 文件可迁移时直接返回 undefined，避免每次读空集合都抢排他写锁。
    let legacyStat: NodeFS.Stats;
    try {
      legacyStat = NodeFS.statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const legacyKey = `${table}:${normalizeDirKey(NodePath.resolve(path))}`;
    const legacyFingerprint = `${legacyStat.mtimeMs}:${legacyStat.size}`;
    if (
      table === "storage_daily_snapshots" &&
      this.corruptLegacyFingerprints.get(legacyKey) === legacyFingerprint
    ) {
      return undefined;
    }
    // 仅在首次懒迁移旧 JSON 文件时升级为 BEGIN IMMEDIATE 写事务，并二次校验防并发重复迁移。
    return this.transaction(() => {
      const lockedRows = this.db
        .prepare(`SELECT id,payload FROM ${table} WHERE bucket=? ORDER BY id`)
        .all(bucket) as Array<Record<string, unknown>>;
      if (lockedRows.length > 0) {
        return decodeCollectionRows(table, lockedRows);
      }
      // 旧快照归核心服务所有，损坏时仅在守护进程目录保留副本。
      const legacy = readJsonProtected(
        path,
        undefined,
        table === "storage_daily_snapshots" ? this.dir : undefined,
      );
      if (legacy != null) {
        this.corruptLegacyFingerprints.delete(legacyKey);
        this.save(table, bucket, legacy);
      } else if (table === "storage_daily_snapshots") {
        this.corruptLegacyFingerprints.set(legacyKey, legacyFingerprint);
      }
      return legacy;
    });
  }
}

export function daemonCollection(table: Table, path: string, value?: unknown) {
  const dir = NodePath.dirname(NodePath.resolve(path));
  const root = ["data", "userdata"].includes(NodePath.basename(dir)) ? NodePath.dirname(dir) : dir;
  return DaemonStateDb.use(root, (db) => db.collection(table, path, value));
}
