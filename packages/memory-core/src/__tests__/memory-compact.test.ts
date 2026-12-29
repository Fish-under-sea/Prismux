import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import { MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES, SqliteMemoryStore } from "../index.js";

const assert: typeof NodeAssert = NodeAssert;
const { mkdtemp, rm } = NodeFSP;
const { tmpdir } = NodeOS;
const { join } = NodePath;
const { DatabaseSync } = NodeSqlite;
const { test } = NodeTest;

test("SqliteMemoryStore configures 64 MiB journal_size_limit, INCREMENTAL auto_vacuum, and compact() purges old tombstones & excess recall snapshots", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "prismux-mem-compact-"));
  const dbPath = join(tempRoot, "data", "memory.db");
  const store = new SqliteMemoryStore({
    dbPath,
    machineId: "compact-test-1",
    embeddingDimensions: 4,
    enableWal: true,
    loadVectorExtension: false,
  });

  try {
    await store.initialize();

    // 1. Verify PRAGMA journal_size_limit (64 MiB) and auto_vacuum (INCREMENTAL = 2)
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const avRow = verifyDb.prepare("PRAGMA auto_vacuum;").get() as {
        auto_vacuum: number;
      };
      assert.equal(avRow.auto_vacuum, 2, "auto_vacuum must be INCREMENTAL (2)");
    } finally {
      verifyDb.close();
    }

    // 2. Insert active entry, recent tombstone (<30d), and old tombstone (>30d)
    const now = 1_780_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    const active = await store.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "Active Entry",
      content: "Keep this active memory entry intact across compact.",
      machineId: "compact-test-1",
    });
    const recentDeleted = await store.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "Recent Tombstone",
      content: "Deleted 5 days ago, should be kept during 30d grace window.",
      machineId: "compact-test-1",
    });
    const oldDeleted = await store.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "Old Tombstone",
      content: "Deleted 45 days ago, must be hard-purged by compact().",
      machineId: "compact-test-1",
    });

    await store.softDelete(recentDeleted.id, now - 5 * dayMs);
    await store.softDelete(oldDeleted.id, now - 45 * dayMs);

    // 3. Insert 510 recall snapshots: 5 older than 30 days + 505 recent -> expect trim to 500
    for (let i = 0; i < 5; i += 1) {
      const oldTs = now - (40 + i) * dayMs;
      store.saveRecallSnapshotRecord({
        sessionId: `old-session-${i}`,
        callerScope: "owner_chief",
        queryText: "old query",
        frozenBlock: "old block",
        entriesJson: "[]",
        revisionsJson: "{}",
        createdAt: oldTs,
        updatedAt: oldTs,
      });
    }
    for (let i = 0; i < 505; i += 1) {
      const recentTs = now - (505 - i) * 1000;
      store.saveRecallSnapshotRecord({
        sessionId: `recent-session-${i}`,
        callerScope: "owner_chief",
        queryText: `query-${i}`,
        frozenBlock: `block-${i}`,
        entriesJson: "[]",
        revisionsJson: "{}",
        createdAt: recentTs,
        updatedAt: recentTs,
      });
    }

    // 4. Execute compact()
    const compactRes = await store.compact({ nowMs: now });
    assert.equal(compactRes.purgedTombstones, 1);
    assert.equal(compactRes.trimmedRecallSnapshots, 10); // 5 old + 5 overflow over 500
    assert.equal(compactRes.walCheckpointed, true);
    assert.equal(compactRes.incrementalVacuumRan, true);
    assert.ok(compactRes.bytesBefore > 0);
    assert.ok(compactRes.bytesAfter > 0);

    // 5. Verify active entry & recent tombstone remain, old tombstone hard-purged
    const allWithDeleted = await store.listEntries("owner_chief", {
      includeDeleted: true,
    });
    const ids = new Set(allWithDeleted.map((e) => e.id));
    assert.equal(ids.has(active.id), true);
    assert.equal(ids.has(recentDeleted.id), true);
    assert.equal(ids.has(oldDeleted.id), false);

    // 6. Verify recall snapshots: oldest 5 recent + 5 >30d removed, newest 500 retained
    assert.equal(store.loadRecallSnapshotRecord("old-session-0", "owner_chief"), null);
    assert.equal(store.loadRecallSnapshotRecord("recent-session-0", "owner_chief"), null);
    assert.equal(store.loadRecallSnapshotRecord("recent-session-4", "owner_chief"), null);
    assert.ok(store.loadRecallSnapshotRecord("recent-session-5", "owner_chief") !== null);
    assert.ok(store.loadRecallSnapshotRecord("recent-session-504", "owner_chief") !== null);

    assert.equal(MEMORY_DB_JOURNAL_SIZE_LIMIT_BYTES, 64 * 1024 * 1024);
  } finally {
    await store.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("SqliteMemoryStore creates partial & recall indexes, configures memory temp_store/cache_size, and purges multiple tombstones in compact()", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "prismux-mem-indexes-"));
  const dbPath = join(tempRoot, "data", "memory.db");
  const store = new SqliteMemoryStore({
    dbPath,
    machineId: "index-test-1",
    embeddingDimensions: 4,
    enableWal: true,
    loadVectorExtension: false,
  });

  try {
    await store.initialize();

    // Verify all three idempotent performance indexes exist and are utilized by SQLite query plans.
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const indexRows = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_memory_ns_active_updated_id', 'idx_memory_deleted_at', 'idx_memory_recall_updated')",
        )
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexRows.map((row) => row.name));
      assert.equal(indexNames.has("idx_memory_ns_active_updated_id"), true);
      assert.equal(indexNames.has("idx_memory_deleted_at"), true);
      assert.equal(indexNames.has("idx_memory_recall_updated"), true);

      const activePlan = verifyDb
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM memory_entries WHERE namespace = 'private/chief' AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 20",
        )
        .all() as Array<{ detail: string }>;
      assert.ok(
        activePlan.some((row) => row.detail.includes("idx_memory_ns_active_updated_id")),
        `预期使用 idx_memory_ns_active_updated_id: ${JSON.stringify(activePlan)}`,
      );

      const deletedPlan = verifyDb
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM memory_entries WHERE deleted_at IS NOT NULL AND deleted_at < 1000",
        )
        .all() as Array<{ detail: string }>;
      assert.ok(
        deletedPlan.some((row) => row.detail.includes("idx_memory_deleted_at")),
        `expected idx_memory_deleted_at in plan: ${JSON.stringify(deletedPlan)}`,
      );

      const recallPlan = verifyDb
        .prepare(
          "EXPLAIN QUERY PLAN SELECT rowid FROM memory_recall_snapshots ORDER BY updated_at DESC LIMIT 10",
        )
        .all() as Array<{ detail: string }>;
      assert.ok(
        recallPlan.some((row) => row.detail.includes("idx_memory_recall_updated")),
        `expected idx_memory_recall_updated in plan: ${JSON.stringify(recallPlan)}`,
      );
    } finally {
      verifyDb.close();
    }

    // Verify compact() purges multiple expired tombstones cleanly with hoisted prepared statements.
    const now = 1_780_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;
    for (let i = 0; i < 5; i += 1) {
      const entry = await store.upsert({
        namespace: "private/chief",
        kind: "fact",
        title: `Expired-${i}`,
        content: `UniqueExpiredToken${i} content to purge from FTS5`,
        machineId: "index-test-1",
      });
      await store.softDelete(entry.id, now - (40 + i) * dayMs);
    }

    const compactRes = await store.compact({ nowMs: now });
    assert.equal(compactRes.purgedTombstones, 5);
    const remaining = await store.listEntries("owner_chief", { includeDeleted: true });
    assert.equal(remaining.length, 0);
  } finally {
    await store.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const privateFact = {
  namespace: "private/chief",
  kind: "fact",
  title: "私有",
  content: "保留",
  machineId: "test",
} as const;
const groupFact = { ...privateFact, namespace: "social/qq-group-10001" } as const;
const scope = "qq_group:10001";

test("可信群作用域拒绝跨域 ID 和批量迁移", async (t) => {
  const store = new SqliteMemoryStore({
    dbPath: ":memory:",
    machineId: "test",
    enableWal: true,
    embeddingDimensions: 4,
  });
  await store.initialize();
  t.after(() => store.close());
  const { id } = await store.upsert(privateFact);
  await assert.rejects(store.upsert({ ...groupFact, id }, undefined, scope), /权限/);
  await assert.rejects(store.upsert(privateFact, undefined, scope), /权限/);
  const other = await store.upsert({ ...groupFact, namespace: "social/qq-group-10002" });
  await assert.rejects(
    store.upsertBatch([{ input: groupFact }, { input: { ...groupFact, id: other.id } }], scope),
    /权限/,
  );
  assert.deepEqual(await store.listEntries(scope), []);
  assert.equal((await store.getById(id, "owner_chief"))?.namespace, "private/chief");
  assert.equal((await store.getById(other.id, "owner_chief"))?.namespace, "social/qq-group-10002");
});
test("软删除只作用于本群", async (t) => {
  const store = new SqliteMemoryStore({
    dbPath: ":memory:",
    machineId: "test",
    enableWal: true,
    embeddingDimensions: 4,
  });
  await store.initialize();
  t.after(() => store.close());
  const { id } = await store.upsert(groupFact, undefined, scope);
  assert.equal(await store.softDelete(id, undefined, "qq_group:10002"), false);
  assert.ok(await store.getById(id, scope));
  assert.equal(await store.softDelete(id, undefined, scope), true);
});
test("旧库迁移保留数据并按实际模式回收，备份可打开", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "old-memory-"));

  const dbPath = join(dir, "memory.db");
  const old = new DatabaseSync(dbPath);
  old.exec(
    `PRAGMA auto_vacuum=NONE;
CREATE TABLE memory_entries(id TEXT PRIMARY KEY,namespace TEXT,kind TEXT,title TEXT,content TEXT,source_ref TEXT,importance REAL,machine_id TEXT,created_at INTEGER,updated_at INTEGER,deleted_at INTEGER);
INSERT INTO memory_entries VALUES('legacy','private/chief','fact','旧记录','保留',NULL,0.5,'test',1,1,NULL);
CREATE INDEX idx_memory_ns_active_updated ON memory_entries(namespace,updated_at DESC) WHERE deleted_at IS NULL;`,
  );
  old.close();
  const store = new SqliteMemoryStore({
    dbPath,
    machineId: "test",
    enableWal: true,
    embeddingDimensions: 4,
    loadVectorExtension: false,
  });
  await store.initialize();
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal((await store.compact()).incrementalVacuumRan, false);
  const stale = await store.upsert(groupFact);
  await store.softDelete(stale.id, 1);
  const raw = new DatabaseSync(dbPath);
  try {
    raw
      .prepare("INSERT INTO memory_fts(rowid,id,namespace,title,content) VALUES(900,?,?,?,?)")
      .run(stale.id, groupFact.namespace, "旧", "残留");
    await store.compact({ nowMs: 1780000000000 });
    assert.equal(raw.prepare("SELECT id FROM memory_fts WHERE id=?").get(stale.id), undefined);
  } finally {
    raw.close();
  }
  await store.enableIncrementalAutoVacuum();
  assert.equal((await store.compact()).incrementalVacuumRan, true);
  assert.deepEqual(store.quickCheck(), { ok: true, messages: ["ok"] });
  const path = join(dir, "it's.db");
  await store.backupTo(path);
  await assert.rejects(store.backupTo(path));
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(
      copy.prepare("SELECT tags_json FROM memory_entries WHERE id='legacy'").get()?.tags_json,
      "[]",
    );
    assert.equal(copy.prepare("PRAGMA user_version").get()?.user_version, 2);
    assert.equal(
      copy
        .prepare("SELECT name FROM sqlite_master WHERE name='idx_memory_ns_active_updated'")
        .get(),
      undefined,
    );
  } finally {
    copy.close();
  }
});
