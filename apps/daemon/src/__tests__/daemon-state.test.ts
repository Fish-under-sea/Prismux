import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { DaemonStateDb } from "../storage/DaemonStateDb.js";
import { VersionedJsonStore } from "../storage/VersionedJsonStore.js";
import { writeFileAtomicSync } from "../utils/atomicWrite.js";
import { ensureMasterKeyPersisted } from "../index.js";
import { StorageClient } from "../system/StorageQuotaTrackers.js";
NodeTest.test("原子写失败清理、主密钥竞争与配置损坏保护", async (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "daemon-state-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const file = NodePath.join(root, "config");
  writeFileAtomicSync(file, "{");
  NodeAssert.throws(() => writeFileAtomicSync(file, "覆盖", { exclusive: true }), {
    code: "EEXIST",
  });
  NodeAssert.deepEqual(NodeFS.readdirSync(root), ["config"]);
  const store = new VersionedJsonStore(file, 1, [(v) => ({ n: Number(v) })]);
  NodeAssert.equal(store.read(), undefined);
  NodeAssert.ok(NodeFS.readdirSync(root).some((f) => f.startsWith("config.corrupt-")));
  writeFileAtomicSync(file, "1");
  NodeAssert.deepEqual(store.read(), { n: 1 });
  await Promise.all([store.write({ n: 2 }), store.write({ n: 3 })]);
  NodeAssert.deepEqual(store.read(), { n: 3, schemaVersion: 1 });
  const first = ensureMasterKeyPersisted(root, Buffer.alloc(32, 1));
  NodeAssert.deepEqual(ensureMasterKeyPersisted(root, Buffer.alloc(32, 2)), first);
  NodeAssert.deepEqual(first, NodeFS.readFileSync(NodePath.join(root, "credentials-master.key")));
});
NodeTest.test("状态库按通道持久化，离线时不访问核心数据库", async (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "daemon-state-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const db = new DaemonStateDb(root);
  const state = { lastSyncedEtag: "v1", lastSyncedAt: 42, baseConfig: { n: 1 } };
  db.syncChannelState.set("s3", state);
  NodeAssert.ok(db.quickCheck());
  db.close();
  const next = new DaemonStateDb(root);
  try {
    NodeAssert.deepEqual(next.syncChannelState.get("s3"), state);
    NodeAssert.equal(next.syncChannelState.get("github"), undefined);
  } finally {
    next.close();
  }
  const client = new StorageClient({});
  NodeAssert.deepEqual(await client.projects(), []);
  NodeAssert.equal((await client.retention()).available, false);
  NodeAssert.equal((await client.checkpoint()).found, false);
  NodeAssert.doesNotMatch(
    NodeFS.readFileSync(new URL("../system/StorageQuotaTrackers.js", import.meta.url), "utf8"),
    /DatabaseSync|node:sqlite|wal_checkpoint/,
  );
});

NodeTest.test("五类旧账本按原顺序无损导入，清空后不会复活旧 JSON", (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "daemon-state-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const fixtures = [
    [
      "storage_daily_snapshots",
      "storage-snapshots.json",
      [{ date: "2026-01-01", entries: { n: 42 } }],
      [],
    ],
    [
      "dispatch_tasks",
      "dispatch-tasks.json",
      { schemaVersion: 1, tasks: [{ taskId: "z" }, { taskId: "a" }] },
      { schemaVersion: 1, tasks: [] },
    ],
    [
      "chief_dream_runs",
      "chief-dream-state.json",
      {
        schemaVersion: 1,
        lastRunAt: 42,
        history: [
          { runId: "z", startedAt: 42 },
          { runId: "a", startedAt: 42 },
        ],
      },
      { schemaVersion: 1, history: [] },
    ],
    [
      "qq_group_policies",
      "qq-group-policies.json",
      { schemaVersion: 1, groups: { "12345": { chatEnabled: false } } },
      { schemaVersion: 1, groups: {} },
    ],
    ["overnight_circuit_breaker", "overnight-circuit-breaker.json", { count: 2 }, { count: 0 }],
  ] as const;
  for (const [table, file, legacy, cleared] of fixtures) {
    const path = NodePath.join(
      root,
      table === "storage_daily_snapshots" ? "userdata" : "data",
      file,
    );
    writeFileAtomicSync(path, JSON.stringify(legacy));
    const load = () => DaemonStateDb.use(root, (db) => db.collection(table, path));
    NodeAssert.deepEqual(load(), legacy);
    NodeAssert.deepEqual(load(), legacy);
    DaemonStateDb.use(root, (db) => db.collection(table, path, cleared));
    NodeAssert.deepEqual(load(), cleared);
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), JSON.stringify(legacy));
  }
});

NodeTest.test("损坏的首席会话配置备份后恢复，重启仍使用同一线程", async (t) => {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "daemon-chief-"));
  t.after(() => NodeFS.rmSync(dataDir, { recursive: true, force: true }));
  const manager = new ChiefThreadManager({ dataDir });
  writeFileAtomicSync(manager.slotFilePath, "{");
  const first = await manager.init();
  NodeAssert.equal((await new ChiefThreadManager({ dataDir }).init()).threadId, first.threadId);
  NodeAssert.ok(
    NodeFS.readdirSync(dataDir).some((f) =>
      f.startsWith(NodePath.basename(manager.slotFilePath) + ".corrupt-"),
    ),
  );
});
