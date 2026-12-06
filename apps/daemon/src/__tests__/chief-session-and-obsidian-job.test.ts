import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SqliteMemoryStore } from "@prismux/memory-core";
import {
  ChiefMemoryDreamEngine,
  denoiseMemoryText,
  detectExplicitMemoryIntent,
} from "../chief/ChiefMemoryDreamEngine.js";
import {
  ChiefSessionManager,
  DEFAULT_SINGLE_SESSION_TOKENS,
  MAX_SINGLE_SESSION_TOKENS,
  MIN_SINGLE_SESSION_TOKENS,
  normalizeChiefSessionClassification,
} from "../chief/ChiefSessionManager.js";
import { PrismuxDaemon } from "../index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("ChiefSessionManager, Explicit Memory Intent, Dream Engine & Background Obsidian Job", () => {
  it("enforces 100M-1000M single-session token threshold (default 300M) and cleans archives by age/count/disk instead of token total", async () => {
    const dir = makeTempDir("pmx-chief-sess-");
    let fakeNow = Date.parse("2026-12-01T10:00:00+08:00");
    const memoryStore = new SqliteMemoryStore({
      dbPath: join(dir, "memory.db"),
      machineId: "test-host",
      embeddingDimensions: 16,
      enableWal: true,
      loadVectorExtension: false,
      maintenanceIntervalMs: 0,
    });
    await memoryStore.initialize();

    try {
      const manager = new ChiefSessionManager({
        dataDir: dir,
        memoryStore,
        machineId: "test-host",
        now: () => fakeNow,
      });

      const defaultPolicy = manager.getPolicy();
      assert.equal(defaultPolicy.maxSessionTokens, DEFAULT_SINGLE_SESSION_TOKENS);
      assert.equal(defaultPolicy.maxSessionTokens, 300_000_000);
      assert.equal(defaultPolicy.dream.mode, "nightly");
      assert.equal(defaultPolicy.dream.nightlyTime, "04:00");

      // Clamp tests: below 100M clamps to 100M; above 1000M clamps to 1000M
      const clampedLow = manager.updatePolicy({ maxSessionTokens: 128_000 });
      assert.equal(clampedLow.maxSessionTokens, MIN_SINGLE_SESSION_TOKENS);
      const clampedHigh = manager.updatePolicy({ maxSessionTokens: 5_000_000_000 });
      assert.equal(clampedHigh.maxSessionTokens, MAX_SINGLE_SESSION_TOKENS);
      manager.updatePolicy({
        maxSessionTokens: 100_000_000,
        archiveRetentionDays: 30,
        maxArchivedSessions: 20,
      });

      // Reuse same session across multiple questions instead of 1 question = 1 session
      const r1 = await manager.resolveOrReuseSession({
        scopeKey: "chief:owner:qq_private",
        callerScope: "owner_chief",
        source: "qq_private",
        provider: "dsh",
        model: "deepseek-chat",
      });
      assert.equal(r1.reused, false);
      await manager.recordTurnPair({
        sessionId: r1.session.id,
        userContent: "第一轮问题：请帮我记录发布流程",
        assistantContent: "好的主人，发布流程采用标准四渠道核验。",
        provider: "dsh",
        model: "deepseek-chat",
        providerSessionId: "acp-sess-1",
        cacheReused: false,
        explicitTokens: 40_000_000,
      });

      fakeNow += 60_000;
      const r2 = await manager.resolveOrReuseSession({
        scopeKey: "chief:owner:qq_private",
        callerScope: "owner_chief",
        source: "qq_private",
        provider: "dsh",
        model: "deepseek-chat",
      });
      assert.equal(r2.reused, true);
      assert.equal(r2.session.id, r1.session.id);
      assert.equal(r2.session.providerSessionId, "acp-sess-1");

      await manager.recordTurnPair({
        sessionId: r2.session.id,
        userContent: "第二轮追问：记住我平时默认使用 PowerShell 7 执行命令",
        assistantContent: "记牢啦，后续默认使用 PowerShell 7。",
        provider: "dsh",
        model: "deepseek-chat",
        providerSessionId: "acp-sess-1",
        cacheReused: true,
        explicitTokens: 65_000_000,
      });

      // Now total tokens in r1 = 105M >= 100M -> next resolve rotates cleanly and distills natural memory
      fakeNow += 60_000;
      const r3 = await manager.resolveOrReuseSession({
        scopeKey: "chief:owner:qq_private",
        callerScope: "owner_chief",
        source: "qq_private",
        provider: "dsh",
        model: "deepseek-chat",
      });
      assert.equal(r3.reused, false);
      assert.equal(r3.rotatedFromSessionId, r1.session.id);

      const archivedOld = manager.getSessionDetail(r1.session.id);
      assert.equal(archivedOld?.status, "archived");
      assert.equal(archivedOld?.archiveReason, "token_limit");
      assert.equal(archivedOld?.cacheReuseCount, 1);
      assert.ok(archivedOld?.memoryDistilledEntryId);

      // Verify distilled memory is clean & natural (NO mechanical boilerplate header!)
      const distilledList = await memoryStore.listEntries("owner_chief", { limit: 10 });
      assert.ok(distilledList.length >= 1);
      assert.ok(!distilledList[0]!.content.includes("[会话自动归档沉淀"));

      // Verify maintenance sweep does NOT purge recent archive even with >100M tokens
      const sweepImmediate = await manager.runMaintenanceSweep();
      assert.equal(sweepImmediate.purgedCount, 0);
      assert.ok(manager.getSessionDetail(r1.session.id));

      // Advance clock past archiveRetentionDays (31 days) -> archive is now purged cleanly
      fakeNow += 31 * 24 * 3_600_000;
      const sweepExpired = await manager.runMaintenanceSweep();
      assert.equal(sweepExpired.purgedCount, 1);
      assert.equal(manager.getSessionDetail(r1.session.id), null);
    } finally {
      await memoryStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects explicit remember intent with 3-domain physical isolation and skips questions/negations", async () => {
    const dir = makeTempDir("pmx-chief-intent-");
    const memoryStore = new SqliteMemoryStore({
      dbPath: join(dir, "memory.db"),
      machineId: "test-host",
      embeddingDimensions: 16,
      enableWal: true,
      loadVectorExtension: false,
      maintenanceIntervalMs: 0,
    });
    await memoryStore.initialize();

    try {
      assert.equal(detectExplicitMemoryIntent("你还记得昨天的会议吗？"), null);
      assert.equal(detectExplicitMemoryIntent("不要记住这句测试内容"), null);

      const prefIntent = detectExplicitMemoryIntent(
        "猫猫请记住：以后发版本统一用 PowerShell 7 并优先跑全量单测",
      );
      assert.ok(prefIntent);
      assert.equal(prefIntent.kind, "preference");
      assert.ok(prefIntent.content.includes("PowerShell 7"));

      const manager = new ChiefSessionManager({
        dataDir: dir,
        memoryStore,
        machineId: "test-host",
      });

      const ownerEntry = await manager.captureExplicitUserMemory({
        callerScope: "owner_chief",
        message: "帮我记住我平时偏好简体中文和猫娘语气",
      });
      assert.equal(ownerEntry?.namespace, "private/chief");

      const groupEntry = await manager.captureExplicitUserMemory({
        callerScope: "qq_group:88888",
        message: "请记住本群每周五晚上八点例行同步进度",
      });
      assert.equal(groupEntry?.namespace, "social/qq-group-88888");

      // Physical isolation check: qq_group:88888 NEVER sees private/chief
      const groupVisible = await memoryStore.listEntries("qq_group:88888");
      assert.equal(groupVisible.length, 1);
      assert.equal(groupVisible[0]!.namespace, "social/qq-group-88888");
    } finally {
      await memoryStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("denoises all 3 problem classes, consolidates per-namespace clues, and enforces mutually exclusive nightly/idle dream schedules", async () => {
    // Pure unit checks for all 3 noise classes
    const denoised = denoiseMemoryText(
      "复盘记录：终端脚本规范",
      [
        "现象：之前使用旧方案 bat 脚本已弃用，历史方案失败导致乱码。",
        "病根：不要乱用默认旧终端。",
        "结局：日常命令统一使用 PowerShell 7 执行，避免使用 cmd 请改为 pwsh。",
      ].join("\n"),
    );
    assert.equal(denoised.shouldRemove, false);
    assert.ok(denoised.detectedCategories.includes("obsolete_history"));
    assert.ok(denoised.detectedCategories.includes("pure_negative_constraint"));
    assert.ok(denoised.detectedCategories.includes("mechanical_scaffold"));
    assert.equal(denoised.cleanedTitle, "终端脚本规范");
    assert.ok(!denoised.cleanedContent.includes("现象："));
    assert.ok(!denoised.cleanedContent.includes("病根："));
    assert.ok(!denoised.cleanedContent.includes("结局："));
    assert.ok(!denoised.cleanedContent.includes("已弃用"));
    assert.ok(!denoised.cleanedContent.includes("不要乱用默认旧终端"));
    assert.ok(denoised.cleanedContent.includes("PowerShell 7"));

    const pureNoise = denoiseMemoryText("旧日志", "该工具已废弃并已彻底移除。\n严禁使用旧路径。");
    assert.equal(pureNoise.shouldRemove, true);

    // End-to-end DreamEngine test with real SqliteMemoryStore & mutually exclusive schedules
    const dir = makeTempDir("pmx-chief-dream-");
    let fakeNow = new Date(2026, 11, 1, 3, 55, 0).getTime();
    let lastActivityAt: number | null = new Date(2026, 11, 1, 2, 0, 0).getTime();

    const memoryStore = new SqliteMemoryStore({
      dbPath: join(dir, "memory.db"),
      machineId: "test-host",
      embeddingDimensions: 16,
      enableWal: true,
      loadVectorExtension: false,
      maintenanceIntervalMs: 0,
    });
    await memoryStore.initialize();

    try {
      const sessionManager = new ChiefSessionManager({
        dataDir: dir,
        memoryStore,
        machineId: "test-host",
        now: () => fakeNow,
      });
      const dreamEngine = new ChiefMemoryDreamEngine({
        dataDir: dir,
        memoryStore,
        getPolicy: () => sessionManager.getDreamPolicy(),
        updateDreamPolicy: (patch) => sessionManager.updateDreamPolicy(patch),
        getLastActivityAt: () => lastActivityAt,
        now: () => fakeNow,
      });

      // Seed noisy + duplicate entries across two isolated namespaces
      await memoryStore.upsert({
        namespace: "private/chief",
        kind: "fact",
        title: "复盘记录：构建环境",
        content:
          "现象：旧路径 C:\\old 已删除。\n不要随便改系统配置。\n结局：发布包构建统一使用 Rust 1.99.1 与 Node 24。",
        importance: 0.7,
        machineId: "test-host",
      });
      await memoryStore.upsert({
        namespace: "private/chief",
        kind: "fact",
        title: "构建环境",
        content: "发布包构建统一使用 Rust 1.99.1 与 Node 24，npm 发布切换到 Node 22 LTS。",
        importance: 0.8,
        machineId: "test-host",
      });
      await memoryStore.upsert({
        namespace: "private/chief",
        kind: "episodic",
        title: "已废弃工具说明",
        content: "旧插件 fishdock-hook 已废弃并已彻底移除。严禁再安装。",
        importance: 0.4,
        machineId: "test-host",
      });
      await memoryStore.upsert({
        namespace: "social/qq-group-777",
        kind: "fact",
        title: "构建环境",
        content: "群内共享：每周五讨论构建环境。",
        importance: 0.6,
        machineId: "test-host",
      });

      // Default mode = nightly at 04:00: should NOT fire at 03:55
      assert.equal(await dreamEngine.evaluateScheduleTick(fakeNow), null);

      // Advance to 04:05 -> nightly dream fires once!
      fakeNow = new Date(2026, 11, 1, 4, 5, 0).getTime();
      const nightlyReport = await dreamEngine.evaluateScheduleTick(fakeNow);
      assert.ok(nightlyReport);
      assert.equal(nightlyReport.trigger, "nightly");
      assert.ok(nightlyReport.cleanedEntries >= 1);
      assert.equal(nightlyReport.removedNoiseEntries, 1);
      assert.equal(nightlyReport.mergedClusters, 1);
      assert.ok(nightlyReport.noiseCounts.obsoleteHistory >= 1);
      assert.ok(nightlyReport.noiseCounts.pureNegativeConstraint >= 1);
      assert.ok(nightlyReport.noiseCounts.mechanicalScaffold >= 1);

      // Same day 04:20 -> must NOT run a second time
      fakeNow = new Date(2026, 11, 1, 4, 20, 0).getTime();
      assert.equal(await dreamEngine.evaluateScheduleTick(fakeNow), null);

      // Verify per-namespace physical isolation: social/qq-group-777 stayed strictly separate from private/chief
      const chiefAfter = await memoryStore.listEntries("owner_chief", {
        namespaces: ["private/chief"],
      });
      assert.equal(chiefAfter.length, 1);
      assert.ok(chiefAfter[0]!.content.includes("Node 22 LTS"));
      assert.ok(!chiefAfter[0]!.content.includes("群内共享"));

      const groupAfter = await memoryStore.listEntries("qq_group:777");
      assert.equal(groupAfter.length, 1);
      assert.ok(groupAfter[0]!.content.includes("群内共享"));

      // Switch to mutually exclusive "idle" mode (08:00 - 23:00, idle 45m)
      dreamEngine.updatePolicy({
        mode: "idle",
        activeWindowStart: "08:00",
        activeWindowEnd: "23:00",
        idleTriggerMinutes: 45,
        idleCooldownMinutes: 60,
      });
      // Outside active window (05:30) -> must NOT fire
      lastActivityAt = new Date(2026, 11, 1, 4, 30, 0).getTime();
      assert.equal(
        await dreamEngine.evaluateScheduleTick(new Date(2026, 11, 1, 5, 30, 0).getTime()),
        null,
      );
      // Inside active window (10:20) with only 20 min idle -> must NOT fire
      lastActivityAt = new Date(2026, 11, 1, 10, 0, 0).getTime();
      assert.equal(
        await dreamEngine.evaluateScheduleTick(new Date(2026, 11, 1, 10, 20, 0).getTime()),
        null,
      );
      // Inside active window (10:50) with 50 min idle -> fires idle dream!
      const idleReport = await dreamEngine.evaluateScheduleTick(
        new Date(2026, 11, 1, 10, 50, 0).getTime(),
      );
      assert.ok(idleReport);
      assert.equal(idleReport.trigger, "idle");
    } finally {
      await memoryStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists background Obsidian import job & enforces owner_chief 403 isolation on HTTP routes", async () => {
    const dir = makeTempDir("pmx-daemon-http-");
    const vaultDir = join(dir, "vault");
    mkdirSync(vaultDir, { recursive: true });
    writeFileSync(
      join(vaultDir, "preferences.md"),
      "# 开发偏好\n\n日常开发在 Windows 下统一使用 PowerShell 7 和 pnpm 管理依赖。\n",
      "utf8",
    );

    const daemon = new PrismuxDaemon({
      headless: true,
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
      disableAutoUpdateCheck: true,
    });

    try {
      const ready = await daemon.start();
      const base = ready.httpUrl;
      const ownerToken = "test-owner-token-123456";
      const groupToken = "test-group-token-10086";
      daemon.pairingManager.registerScopedToken(ownerToken, "owner_chief", "test-owner");
      daemon.pairingManager.registerScopedToken(groupToken, "qq_group:10086", "test-group");

      // 1. Non-owner scope gets HTTP 403 on sessions & dream endpoints
      const forbiddenSessions = await fetch(`${base}/v1/chief/sessions`, {
        headers: { authorization: `Bearer ${groupToken}` },
      });
      assert.equal(forbiddenSessions.status, 403);
      const forbiddenDream = await fetch(`${base}/v1/chief/dream`, {
        headers: { authorization: `Bearer ${groupToken}` },
      });
      assert.equal(forbiddenDream.status, 403);

      // 2. Start background Obsidian job (structured local mode) & poll to completion
      const startRes = await fetch(`${base}/v1/memory/import-obsidian/plan/start`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          vaultPath: vaultDir,
          namespace: "private/chief",
          useAgentCuration: false,
        }),
      });
      assert.equal(startRes.status, 202);
      const started = (await startRes.json()) as { jobId?: string; status?: string };
      assert.ok(started.jobId);

      let finalJob: { status?: string; plan?: { items?: unknown[] } | null } = {};
      for (let i = 0; i < 40; i += 1) {
        const pollRes = await fetch(`${base}/v1/memory/import-obsidian/job`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        });
        assert.equal(pollRes.status, 200);
        finalJob = (await pollRes.json()) as typeof finalJob;
        if (finalJob.status === "completed" || finalJob.status === "failed") {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(finalJob.status, "completed");
      assert.ok((finalJob.plan?.items?.length ?? 0) >= 1);

      // 3. Verify Dream HTTP status + manual run + traceable session creation
      const dreamRunRes = await fetch(`${base}/v1/chief/dream/run`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(dreamRunRes.status, 200);
      const dreamRunBody = (await dreamRunRes.json()) as {
        ok: boolean;
        report?: { trigger?: string };
      };
      assert.equal(dreamRunBody.ok, true);
      assert.equal(dreamRunBody.report?.trigger, "manual");

      const sessionsRes = await fetch(`${base}/v1/chief/sessions`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(sessionsRes.status, 200);
      const sessionsBody = (await sessionsRes.json()) as {
        sessions: Array<{ source: string }>;
        policy: { maxSessionTokens: number; dream: { mode: string; nightlyTime: string } };
      };
      assert.equal(sessionsBody.policy.maxSessionTokens, 300_000_000);
      assert.equal(sessionsBody.policy.dream.mode, "nightly");
      assert.equal(sessionsBody.policy.dream.nightlyTime, "04:00");
      assert.ok(sessionsBody.sessions.some((s) => s.source === "obsidian_import"));
      assert.ok(sessionsBody.sessions.some((s) => s.source === "chief_dream"));
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("separates Chief Main Thread routed queue traces from isolated pool stats and migrates legacy chief-mail entries", () => {
    const dir = makeTempDir("prismux-chief-routing-split-");
    try {
      const manager = new ChiefSessionManager({
        dataDir: dir,
        machineId: "test-host",
      });

      // 1. Isolated background session (counted in pool stats)
      manager.upsertTraceSession({
        scopeKey: "obsidian:job:vault-1",
        callerScope: "owner_chief",
        source: "obsidian_import",
        routingMode: "isolated_session",
        title: "Obsidian 迁移 · vault-1",
        summary: "扫描 125 篇笔记",
        provider: "antigravity",
        status: "archived",
        turns: [
          { role: "user", content: "import vault", estimatedTokens: 120 },
          { role: "assistant", content: "done", estimatedTokens: 280 },
        ],
      });

      // 2. Email queue trace routed into Chief Main Thread (must be EXCLUDED from isolated pool stats)
      manager.upsertTraceSession({
        scopeKey: "chief-mail:run-1",
        callerScope: "owner_chief",
        source: "email",
        routingMode: "chief_main_thread",
        title: "邮件队列 · 回复：测试邮件",
        summary: "主秘书已通过邮件工具直接回复。",
        provider: "antigravity",
        status: "archived",
        turns: [
          { role: "user", content: "测试邮件", estimatedTokens: 500 },
          { role: "assistant", content: "已回复", estimatedTokens: 500 },
        ],
      });

      const storage = manager.getStorageSummary();
      assert.equal(storage.totalSessions, 1);
      assert.equal(storage.archivedCount, 1);
      assert.equal(storage.activeCount, 0);
      assert.equal(storage.totalTokens, 400);
      assert.equal(storage.chiefMainRoutedCount, 1);

      const isolatedList = manager.listSessions({ routingMode: "isolated_session" });
      assert.equal(isolatedList.sessions.length, 1);
      assert.equal(isolatedList.sessions[0]?.source, "obsidian_import");

      const routedList = manager.listSessions({ routingMode: "chief_main_thread" });
      assert.equal(routedList.sessions.length, 1);
      assert.equal(routedList.sessions[0]?.source, "email");

      // 3. Legacy persisted overnight_factory chief-mail classification migrates cleanly
      const legacy = normalizeChiefSessionClassification({
        source: "overnight_factory",
        scopeKey: "overnight:run-legacy-1",
        title: "夜间工场 · 回复：【区区】测试邮件",
        summary: "主秘书已通过工具回邮，异步收尾中。",
      });
      assert.equal(legacy.source, "email");
      assert.equal(legacy.routingMode, "chief_main_thread");
      assert.equal(legacy.title, "邮件队列 · 回复：【区区】测试邮件");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
