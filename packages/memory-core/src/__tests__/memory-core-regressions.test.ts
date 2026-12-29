import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import {
  formatFrozenMemoriesBlock,
  ScopedMemoryQueryCache,
  SessionMemoryRecallCache,
  SqliteMemoryStore,
} from "../index.js";

NodeTest.test(
  "vecRowCountCache 在 upsertBatch 事务回滚后保持准确且不短路后续向量检索",
  async (t) => {
    const store = new SqliteMemoryStore({
      dbPath: ":memory:",
      machineId: "vec-rollback-test",
      embeddingDimensions: 4,
      enableWal: false,
    });
    await store.initialize();
    t.after(() => store.close());

    NodeAssert.equal(store.isVectorSearchEnabled(), true);

    const groupScope = "qq_group:10001" as const;
    const ownEntry = await store.upsert(
      {
        namespace: "social/qq-group-10001",
        kind: "fact",
        title: "本群向量记忆",
        content: "本群已建索引的向量记录",
        machineId: "vec-rollback-test",
      },
      [1, 0, 0, 0],
      groupScope,
    );
    const otherGroupEntry = await store.upsert({
      namespace: "social/qq-group-20002",
      kind: "fact",
      title: "他群纯文本记忆",
      content: "不写向量以便本群唯一向量计数为 1",
      machineId: "vec-rollback-test",
    });

    // 先触发一次向量检索，使 vecRowCountCache 预热为 1。
    const beforeRollback = await store.query(
      { callerScope: groupScope, query: "", mode: "vector", limit: 5 },
      groupScope,
      [1, 0, 0, 0],
    );
    NodeAssert.equal(beforeRollback.hits.length, 1);
    NodeAssert.equal(beforeRollback.hits[0]?.entry.id, ownEntry.id);

    // 第 1 条无向量覆盖会先 DELETE memory_vec（若原地扣减会让缓存跌为 0），
    // 第 2 条越权覆盖他群 ID 触发整批回滚。
    await NodeAssert.rejects(
      store.upsertBatch(
        [
          {
            input: {
              id: ownEntry.id,
              namespace: "social/qq-group-10001",
              kind: "fact",
              title: "本群向量记忆",
              content: "尝试去掉向量但随后整批回滚",
              machineId: "vec-rollback-test",
            },
          },
          {
            input: {
              id: otherGroupEntry.id,
              namespace: "social/qq-group-10001",
              kind: "fact",
              title: "越权篡改他群",
              content: "应触发权限校验异常并回滚",
              machineId: "vec-rollback-test",
            },
          },
        ],
        groupScope,
      ),
      /权限/,
    );

    // 回滚后原有向量仍在库中，后续向量检索绝不能被脏缓存 0 短路。
    const afterRollback = await store.query(
      { callerScope: groupScope, query: "", mode: "vector", limit: 5 },
      groupScope,
      [1, 0, 0, 0],
    );
    NodeAssert.equal(afterRollback.degradedToFtsOnly, false);
    NodeAssert.equal(afterRollback.hits.length, 1);
    NodeAssert.equal(afterRollback.hits[0]?.entry.id, ownEntry.id);
    NodeAssert.equal(afterRollback.hits[0]?.entry.content, "本群已建索引的向量记录");

    // 反向场景：空向量表下批量写入新向量随后回滚，不得残留虚高缓存计数。
    const emptyStore = new SqliteMemoryStore({
      dbPath: ":memory:",
      machineId: "vec-rollback-empty",
      embeddingDimensions: 4,
      enableWal: false,
    });
    await emptyStore.initialize();
    t.after(() => emptyStore.close());

    const emptyProbe = await emptyStore.query(
      { callerScope: groupScope, query: "", mode: "vector", limit: 5 },
      groupScope,
      [1, 0, 0, 0],
    );
    NodeAssert.equal(emptyProbe.hits.length, 0);

    const forbiddenTarget = await emptyStore.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "私有记录",
      content: "禁止群聊越权覆写",
      machineId: "vec-rollback-empty",
    });

    await NodeAssert.rejects(
      emptyStore.upsertBatch(
        [
          {
            input: {
              namespace: "social/qq-group-10001",
              kind: "fact",
              title: "回滚新增向量",
              content: "此条随事务回滚不应入库",
              machineId: "vec-rollback-empty",
            },
            embedding: [1, 0, 0, 0],
          },
          {
            input: {
              id: forbiddenTarget.id,
              namespace: "social/qq-group-10001",
              kind: "fact",
              title: "越权覆写私有记忆",
              content: "触发事务回滚",
              machineId: "vec-rollback-empty",
            },
            embedding: [0, 1, 0, 0],
          },
        ],
        groupScope,
      ),
      /权限/,
    );

    const stillEmpty = await emptyStore.query(
      { callerScope: groupScope, query: "", mode: "vector", limit: 5 },
      groupScope,
      [1, 0, 0, 0],
    );
    NodeAssert.equal(stillEmpty.hits.length, 0);

    const realEntry = await emptyStore.upsert(
      {
        namespace: "social/qq-group-10001",
        kind: "fact",
        title: "回滚后正常写入",
        content: "验证回滚失效后仍能重新准确统计向量数",
        machineId: "vec-rollback-empty",
      },
      [1, 0, 0, 0],
      groupScope,
    );
    const recovered = await emptyStore.query(
      { callerScope: groupScope, query: "", mode: "vector", limit: 5 },
      groupScope,
      [1, 0, 0, 0],
    );
    NodeAssert.equal(recovered.hits.length, 1);
    NodeAssert.equal(recovered.hits[0]?.entry.id, realEntry.id);
  },
);

NodeTest.test(
  "SessionMemoryRecallCache 重启后已 invalidated/expired 记忆不误报复活，但真实更新后可重新激活",
  async (t) => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-restart-term-"));
    const dbPath = NodePath.join(tempRoot, "data", "memory.db");
    const store1 = new SqliteMemoryStore({
      dbPath,
      machineId: "restart-test",
      embeddingDimensions: 4,
      enableWal: true,
      loadVectorExtension: false,
    });
    const store2 = new SqliteMemoryStore({
      dbPath,
      machineId: "restart-test",
      embeddingDimensions: 4,
      enableWal: true,
      loadVectorExtension: false,
    });
    t.after(async () => {
      await store2.close();
      await store1.close();
      await NodeFSP.rm(tempRoot, { recursive: true, force: true });
    });

    await store1.initialize();

    const invalidatedEntry = await store1.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "将失效的规则",
      content: "Prismux 重启终态测试条目 A 原始版本。",
      machineId: "restart-test",
    });
    const expiredEntry = await store1.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "将过期的规则",
      content: "Prismux 重启终态测试条目 B 原始版本。",
      machineId: "restart-test",
    });

    const cache1 = new SessionMemoryRecallCache(store1);
    const turn1 = await cache1.recall(
      { sessionId: "sess-restart-terminal", query: "重启终态测试", limit: 10 },
      "owner_chief",
    );
    NodeAssert.equal(turn1.entries.length, 2);
    const frozenBlock = turn1.memoriesBlock;

    cache1.invalidateMemory(invalidatedEntry.id);
    cache1.setMemoryValidUntil(expiredEntry.id, 1_000);

    const turn2 = await cache1.recall(
      { sessionId: "sess-restart-terminal", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(turn2.memoriesBlock, frozenBlock);
    NodeAssert.equal(turn2.deltas.length, 2);
    const turn2ById = new Map(turn2.deltas.map((d) => [d.id, d.changeType]));
    NodeAssert.equal(turn2ById.get(invalidatedEntry.id), "invalidated");
    NodeAssert.equal(turn2ById.get(expiredEntry.id), "expired");

    await store1.close();

    // 模拟进程重启：重新打开 SQLite 并创建全新空的 SessionMemoryRecallCache 实例。
    await store2.initialize();

    const cache2 = new SessionMemoryRecallCache(store2);
    const afterRestartUnchanged = await cache2.recall(
      { sessionId: "sess-restart-terminal", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(afterRestartUnchanged.fromCache, true);
    NodeAssert.equal(afterRestartUnchanged.memoriesBlock, frozenBlock);
    NodeAssert.equal(afterRestartUnchanged.deltas.length, 0);
    NodeAssert.equal(afterRestartUnchanged.deltaBlock, null);

    // 真实修改库内内容后，应正常重新激活并输出 updated delta。
    await store2.upsert({
      id: invalidatedEntry.id,
      namespace: "private/chief",
      kind: "fact",
      title: "将失效的规则",
      content: "Prismux 重启终态测试条目 A 重新激活的新内容。",
      machineId: "restart-test",
    });
    await store2.upsert({
      id: expiredEntry.id,
      namespace: "private/chief",
      kind: "fact",
      title: "将过期的规则",
      content: "Prismux 重启终态测试条目 B 重新激活的新内容。",
      machineId: "restart-test",
    });

    const afterRealUpdate = await cache2.recall(
      { sessionId: "sess-restart-terminal", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(afterRealUpdate.memoriesBlock, frozenBlock);
    NodeAssert.equal(afterRealUpdate.deltas.length, 2);
    for (const delta of afterRealUpdate.deltas) {
      NodeAssert.equal(delta.changeType, "updated");
      NodeAssert.ok(delta.updatedContent?.includes("重新激活的新内容"));
    }

    // 重新激活后下一轮无新改动时不应重复推送 delta。
    const steadyAfterReactivation = await cache2.recall(
      { sessionId: "sess-restart-terminal", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(steadyAfterReactivation.deltas.length, 0);
    NodeAssert.equal(steadyAfterReactivation.deltaBlock, null);

    // 兼容历史快照（旧版持久化时将 invalidated 的 updatedAt/contentHash 写成了 null）。
    const legacyEntry = await store2.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "旧快照兼容条目",
      content: "旧版本持久化终态记录",
      machineId: "restart-test",
    });
    const legacyTurn1 = await cache2.recall(
      { sessionId: "sess-legacy-null", query: "旧版本持久化终态记录" },
      "owner_chief",
    );
    const rawSnap = store2.loadRecallSnapshotRecord("sess-legacy-null", "owner_chief");
    NodeAssert.ok(rawSnap !== null);
    store2.saveRecallSnapshotRecord({
      ...rawSnap,
      revisionsJson: JSON.stringify({
        [legacyEntry.id]: {
          status: "invalidated",
          updatedAt: null,
          contentHash: null,
          title: legacyEntry.title,
          visibleText: legacyEntry.content,
        },
      }),
    });
    const cache3 = new SessionMemoryRecallCache(store2);
    const legacyAfterRestart = await cache3.recall(
      { sessionId: "sess-legacy-null", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(legacyAfterRestart.memoriesBlock, legacyTurn1.memoriesBlock);
    NodeAssert.equal(legacyAfterRestart.deltas.length, 0);
    NodeAssert.equal(legacyAfterRestart.deltaBlock, null);
  },
);

NodeTest.test("ScopedMemoryQueryCache 单字中文与英文查询互不撞键串结果", () => {
  const qcache = new ScopedMemoryQueryCache<{ id: string }>({
    maxSize: 32,
    ttlSeconds: 300,
  });

  NodeAssert.equal(qcache.normalize("A"), "a");
  NodeAssert.equal(qcache.normalize("C"), "c");
  NodeAssert.equal(qcache.normalize("我"), "我");
  NodeAssert.equal(qcache.normalize("你"), "你");
  NodeAssert.equal(qcache.normalize("B A"), "a b");
  NodeAssert.equal(qcache.normalize("   "), "");
  NodeAssert.equal(qcache.normalize("a Prismux test"), "prismux test");

  qcache.put("A", [{ id: "res-A" }], "owner_chief");
  qcache.put("C", [{ id: "res-C" }], "owner_chief");
  qcache.put("我", [{ id: "res-wo" }], "owner_chief");
  qcache.put("你", [{ id: "res-ni" }], "owner_chief");

  NodeAssert.deepEqual(qcache.get("A", "owner_chief"), [{ id: "res-A" }]);
  NodeAssert.deepEqual(qcache.get("a", "owner_chief"), [{ id: "res-A" }]);
  NodeAssert.deepEqual(qcache.get("C", "owner_chief"), [{ id: "res-C" }]);
  NodeAssert.deepEqual(qcache.get("我", "owner_chief"), [{ id: "res-wo" }]);
  NodeAssert.deepEqual(qcache.get("你", "owner_chief"), [{ id: "res-ni" }]);
  NodeAssert.equal(qcache.get("Z", "owner_chief"), null);
  NodeAssert.equal(qcache.get("他", "owner_chief"), null);
  NodeAssert.equal(qcache.get("   ", "owner_chief"), null);
});

NodeTest.test(
  "generations 超过 512 个其他并发会话活动时，在途 prepareSessionRecall -> commit() 仍成功提交",
  async (t) => {
    const store = new SqliteMemoryStore({
      dbPath: ":memory:",
      machineId: "gen-evict-test",
      embeddingDimensions: 4,
      enableWal: false,
      loadVectorExtension: false,
    });
    await store.initialize();
    t.after(() => store.close());

    const entry = await store.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "长轮次记忆",
      content: "Prismux 长轮次并发代际保护测试内容。",
      machineId: "gen-evict-test",
    });

    const cache = new SessionMemoryRecallCache(store);

    // 1. Turn-1 在途 prepare 期间经历 600 个其他会话活跃，commit 仍必须成功。
    const inFlightTurn1 = await cache.prepareSessionRecall(
      { sessionId: "long-turn-session", query: "并发代际保护" },
      "owner_chief",
    );
    NodeAssert.equal(inFlightTurn1.fromCache, false);
    NodeAssert.equal(inFlightTurn1.entries.length, 1);

    for (let i = 0; i < 600; i += 1) {
      await cache.recall({ sessionId: `other-sess-${i}`, query: "并发代际保护" }, "owner_chief");
    }

    NodeAssert.equal(inFlightTurn1.commit(), true);
    const persisted = cache.getSnapshot("long-turn-session", "owner_chief");
    NodeAssert.ok(persisted !== null);
    NodeAssert.equal(persisted.frozenBlock, inFlightTurn1.memoriesBlock);

    // 2. 增量 delta 在途 prepare 期间同样经历 600 个其他会话活跃，commit 仍成功推进游标。
    await store.upsert({
      id: entry.id,
      namespace: "private/chief",
      kind: "fact",
      title: "长轮次记忆",
      content: "Prismux 长轮次并发代际保护更新后内容。",
      machineId: "gen-evict-test",
    });
    const inFlightDelta = await cache.prepareSessionRecall(
      { sessionId: "long-turn-session", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(inFlightDelta.fromCache, true);
    NodeAssert.equal(inFlightDelta.deltas.length, 1);

    for (let i = 0; i < 600; i += 1) {
      await cache.recall({ sessionId: `other-delta-${i}`, query: "并发代际保护" }, "owner_chief");
    }

    NodeAssert.equal(inFlightDelta.commit(), true);
    const followUp = await cache.recall(
      { sessionId: "long-turn-session", query: "anything" },
      "owner_chief",
    );
    NodeAssert.equal(followUp.deltas.length, 0);

    // 3. 若期间发生了 resetSessionRecall，旧在途准备依然必须被拒绝提交。
    const resetVictim = await cache.prepareSessionRecall(
      { sessionId: "long-turn-session", query: "anything" },
      "owner_chief",
    );
    cache.resetSessionRecall("long-turn-session", "owner_chief");
    for (let i = 0; i < 600; i += 1) {
      await cache.recall({ sessionId: `other-reset-${i}`, query: "并发代际保护" }, "owner_chief");
    }
    NodeAssert.equal(resetVictim.commit(), false);
  },
);

NodeTest.test(
  "idx_memory_entries_dedupe_active 索引在新库与既有 v2 库均幂等创建且 EXPLAIN QUERY PLAN 命中",
  async (t) => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-dedupe-idx-"));
    const dbPath = NodePath.join(tempRoot, "memory.db");
    t.after(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));

    const store = new SqliteMemoryStore({
      dbPath,
      machineId: "dedupe-idx-test",
      embeddingDimensions: 4,
      enableWal: true,
      loadVectorExtension: false,
    });
    await store.initialize();
    await store.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "索引命中标题",
      content: "验证精确去重查询命中部分复合索引。",
      machineId: "dedupe-idx-test",
    });
    await store.close();

    const assertDedupePlan = (targetPath: string): void => {
      const db = new NodeSqlite.DatabaseSync(targetPath, { readOnly: true });
      try {
        NodeAssert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        const idx = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_entries_dedupe_active'",
          )
          .get();
        NodeAssert.ok(idx !== undefined, "缺少 idx_memory_entries_dedupe_active 索引");

        const plan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT rowid, id, namespace, created_at, updated_at, deleted_at, tags_json, importance FROM memory_entries WHERE namespace = 'private/chief' AND kind = 'fact' AND title = '索引命中标题' AND content = '验证精确去重查询命中部分复合索引。' AND deleted_at IS NULL LIMIT 1",
          )
          .all() as Array<{ detail?: string }>;
        NodeAssert.ok(
          plan.some((row) => String(row.detail ?? "").includes("idx_memory_entries_dedupe_active")),
          `预期 EXPLAIN QUERY PLAN 命中 idx_memory_entries_dedupe_active，实际：${JSON.stringify(plan)}`,
        );
      } finally {
        db.close();
      }
    };

    assertDedupePlan(dbPath);

    // 模拟既有 user_version = 2 的老库（尚无 idx_memory_entries_dedupe_active），重新初始化后应幂等补齐。
    const raw = new NodeSqlite.DatabaseSync(dbPath);
    try {
      raw.exec("DROP INDEX idx_memory_entries_dedupe_active;");
      NodeAssert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, 2);
    } finally {
      raw.close();
    }

    const reopened = new SqliteMemoryStore({
      dbPath,
      machineId: "dedupe-idx-test",
      embeddingDimensions: 4,
      enableWal: true,
      loadVectorExtension: false,
    });
    await reopened.initialize();
    await reopened.close();

    assertDedupePlan(dbPath);
  },
);

NodeTest.test(
  "回归 6：resetSessionRecall 后历经 600+ 会话驱逐再重启同会话，旧幽灵 commit 绝不发生 ABA 覆写",
  async (t) => {
    const store = new SqliteMemoryStore({
      dbPath: ":memory:",
      machineId: "aba-test",
      embeddingDimensions: 4,
      enableWal: false,
      loadVectorExtension: false,
    });
    await store.initialize();
    t.after(() => store.close());

    await store.upsert({
      namespace: "private/chief",
      kind: "fact",
      title: "ABA 防护条目",
      content: "验证全局单调代际序列防止旧快照覆写新会话。",
      machineId: "aba-test",
    });

    const cache = new SessionMemoryRecallCache(store);
    const oldPrepared = await cache.prepareSessionRecall(
      { sessionId: "sess-aba", query: "ABA 防护", limit: 5 },
      "owner_chief",
    );
    cache.resetSessionRecall("sess-aba", "owner_chief");

    // 制造 600 个其他会话触发 generations 裁剪淘汰 sess-aba
    for (let i = 0; i < 600; i += 1) {
      cache.resetSessionRecall(`sess-evict-${i}`, "owner_chief");
    }

    const freshPrepared = await cache.prepareSessionRecall(
      { sessionId: "sess-aba", query: "ABA 防护", limit: 5 },
      "owner_chief",
    );

    // 旧幽灵快照即使延迟提交，因全局单调代际已演进，必须返回 false
    NodeAssert.equal(oldPrepared.commit(), false);
    NodeAssert.equal(freshPrepared.commit(), true);
  },
);

NodeTest.test(
  "回归 7：formatFrozenMemoriesBlock 在含 XML 特殊字符执行 cut 截断时严格不突破 maxBlockChars 预算",
  () => {
    const maxBlockChars = 240;
    const { block, visibleEntries } = formatFrozenMemoriesBlock(
      [
        {
          id: "01J00000000000000000000001",
          namespace: "private/chief",
          kind: "fact",
          title: "XML 转义预算",
          content: "<script>&\"'<<<>>>&&&".repeat(20),
          updatedAt: 1000,
          contentHash: "abc123",
        },
      ],
      maxBlockChars,
    );
    NodeAssert.ok(
      block.length <= maxBlockChars,
      `预期块长度 <= ${maxBlockChars}，实际为 ${block.length}`,
    );
    NodeAssert.equal(visibleEntries[0]?.cut, true);
  },
);
