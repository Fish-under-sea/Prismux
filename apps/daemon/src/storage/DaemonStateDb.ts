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
export class DaemonStateDb {
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly dir: string;
  private closed = false;
  constructor(root: string) {
    this.dir = NodePath.resolve(root, "data");
    NodeFS.mkdirSync(this.dir, { recursive: true });
    const db = (this.db = new NodeSqlite.DatabaseSync(NodePath.join(this.dir, "daemon-state.db")));
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL;
 PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA journal_size_limit=67108864;`);
      if (NodeProcess.platform === "win32") db.exec("PRAGMA mmap_size=0");
      if (NodeProcess.platform === "darwin") db.exec("PRAGMA checkpoint_fullfsync=ON");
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
    } catch (error) {
      db.close();
      throw error;
    }
  }
  static attach(root: string) {
    const state = new DaemonStateDb(root);
    active.set(state.dir, state);
    return state;
  }
  static use<T>(root: string, fn: (state: DaemonStateDb) => T): T {
    const db = active.get(NodePath.resolve(root, "data"));
    if (db) return fn(db);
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
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  quickCheck() {
    return this.db.prepare("PRAGMA quick_check").get()?.quick_check === "ok";
  }
  close() {
    if (this.closed) return;
    if (active.get(this.dir) === this) active.delete(this.dir);
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } finally {
      this.db.close();
      this.closed = true;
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
    return this.transaction(() => {
      if (value !== undefined) {
        this.save(table, bucket, value);
        return value;
      }
      const rows = this.db
        .prepare(`SELECT id,payload FROM ${table} WHERE bucket=? ORDER BY id`)
        .all(bucket);
      if (!rows.length) {
        // 旧快照归核心服务所有，损坏时仅在守护进程目录保留副本。
        const legacy = readJsonProtected(
          path,
          undefined,
          table === "storage_daily_snapshots" ? this.dir : undefined,
        );
        if (legacy != null) this.save(table, bucket, legacy);
        return legacy;
      }
      const { meta, order } = JSON.parse(String(rows[0]!.payload)) as {
        meta: Record<string, unknown>;
        order: string[];
      };
      const values = new Map(
        rows.slice(1).map((row) => [String(row.id), JSON.parse(String(row.payload)) as unknown]),
      );
      if (table === "qq_group_policies")
        return {
          ...meta,
          groups: Object.fromEntries(order.map((key) => [key.slice(5), values.get(key)])),
        };
      const items = order.map((key) => values.get(key));
      if (table === "storage_daily_snapshots") return items;
      if (table === "dispatch_tasks") return { ...meta, tasks: items };
      if (table === "chief_dream_runs") return { ...meta, history: items };
      return meta;
    });
  }
}

export function daemonCollection(table: Table, path: string, value?: unknown) {
  const dir = NodePath.dirname(NodePath.resolve(path));
  const root = ["data", "userdata"].includes(NodePath.basename(dir)) ? NodePath.dirname(dir) : dir;
  return DaemonStateDb.use(root, (db) => db.collection(table, path, value));
}
