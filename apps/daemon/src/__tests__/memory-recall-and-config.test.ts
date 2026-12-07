import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { PrismuxDaemon } from "../index.js";

const assert: typeof NodeAssert = NodeAssert;
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

NodeTest.after(() => {
  for (const dir of tempDirs) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

NodeTest.test(
  "POST /v1/memory/recall freezes Turn-1 <memories>, emits <memory-delta> on mutation, enforces qq_group physical isolation, and persists runtime config",
  async () => {
    const dataDir = createTempDir("prismux-daemon-memory-recall-");
    const ownerToken = "owner-recall-test-token";

    const daemon = new PrismuxDaemon({
      headless: true,
      dataDir,
      host: "127.0.0.1",
      port: 0,
      authToken: ownerToken,
      disableAutoUpdateCheck: true,
    });

    const ready = await daemon.start();
    const ownerHeaders = {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Verify default runtime config via GET /v1/memory/config
      const initialCfgRes = await fetch(`${ready.httpUrl}/v1/memory/config`, {
        headers: ownerHeaders,
      });
      assert.equal(initialCfgRes.status, 200);
      const initialCfgBody = (await initialCfgRes.json()) as {
        ok: boolean;
        config: { mcpToolsEnabled: boolean; autoRecallEnabled: boolean; maxRecallChars: number };
      };
      assert.equal(initialCfgBody.ok, true);
      assert.deepEqual(initialCfgBody.config, {
        mcpToolsEnabled: true,
        autoRecallEnabled: true,
        maxRecallChars: 1000,
      });

      // 2. Seed memories across all three domains (chief, workspace, qq-group-888)
      const upsert = async (payload: Record<string, unknown>) => {
        const res = await fetch(`${ready.httpUrl}/v1/memory/upsert`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as { id: string; entry: { id: string } };
      };

      const chiefEntry = await upsert({
        namespace: "private/chief",
        kind: "preference",
        title: "Chief Coding Style",
        content:
          "Always prefer strict TypeScript with zero telemetry and atomic commits for Prismux.",
        tags: ["typescript", "style"],
        sourceRef: "manual-ui",
      });

      // Saving a second distinct memory with the SAME sourceRef MUST allocate a brand-new ULID (never overwrite!)
      const secondManualEntry = await upsert({
        namespace: "private/chief",
        kind: "fact",
        title: "Release Packaging Rule",
        content: "Use Node 22 LTS when publishing large npm tarballs.",
        tags: ["release"],
        sourceRef: "manual-ui",
      });
      assert.notEqual(secondManualEntry.id, chiefEntry.id);

      // GET /v1/memory/entries/:id returns full entry + structured tags for owner_chief
      const getChiefRes = await fetch(
        `${ready.httpUrl}/v1/memory/entries/${encodeURIComponent(chiefEntry.id)}`,
        { headers: ownerHeaders },
      );
      assert.equal(getChiefRes.status, 200);
      const getChiefJson = (await getChiefRes.json()) as {
        ok: boolean;
        entry: { id: string; tags?: string[] };
      };
      assert.equal(getChiefJson.ok, true);
      assert.equal(getChiefJson.entry.id, chiefEntry.id);
      assert.deepEqual(getChiefJson.entry.tags, ["typescript", "style"]);

      const workspaceEntry = await upsert({
        namespace: "workspace/prismux",
        kind: "fact",
        title: "Prismux SQLite Architecture",
        content:
          "Prismux stores all long-term memories in single-file SQLite WAL memory.db with FTS5.",
      });

      const groupEntry = await upsert({
        namespace: "social/qq-group-888",
        kind: "fact",
        title: "Group 888 Schedule",
        content: "Group 888 weekly Prismux meetup is every Friday at 20:00.",
      });

      // 3. Turn 1 recall for owner_chief freezes <memories>
      const turn1Res = await fetch(`${ready.httpUrl}/v1/memory/recall`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          sessionId: "thread-alpha",
          query: "Prismux SQLite",
          namespaces: ["workspace/prismux", "private/chief"],
          maxBlockChars: 1000,
          limit: 4,
        }),
      });
      assert.equal(turn1Res.status, 200);
      const turn1 = (await turn1Res.json()) as {
        ok: boolean;
        fromCache: boolean;
        memoriesBlock: string;
        deltaBlock: string | null;
        entries: Array<{ id: string; title: string; namespace: string }>;
        deltas: Array<unknown>;
      };
      assert.equal(turn1.ok, true);
      assert.equal(turn1.fromCache, false);
      assert.ok(turn1.memoriesBlock.includes("<memories>"));
      assert.ok(turn1.memoriesBlock.includes("Prismux SQLite Architecture"));
      assert.ok(turn1.memoriesBlock.length <= 1000);
      assert.equal(turn1.deltaBlock, null);
      assert.equal(turn1.deltas.length, 0);

      // 4. Turn 2 recall returns exact byte-for-byte frozen block with zero delta
      const turn2Res = await fetch(`${ready.httpUrl}/v1/memory/recall`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          sessionId: "thread-alpha",
          query: "completely different turn 2 query",
          namespaces: ["workspace/prismux", "private/chief"],
        }),
      });
      assert.equal(turn2Res.status, 200);
      const turn2 = (await turn2Res.json()) as typeof turn1;
      assert.equal(turn2.fromCache, true);
      assert.equal(turn2.memoriesBlock, turn1.memoriesBlock);
      assert.equal(turn2.deltaBlock, null);

      // 5. Mutate frozen workspace entry -> Turn 3 preserves frozen memoriesBlock and emits <memory-delta>
      await upsert({
        id: workspaceEntry.id,
        namespace: "workspace/prismux",
        kind: "fact",
        title: "Prismux SQLite Architecture",
        content:
          "Prismux stores memories in SQLite WAL memory.db with FTS5 and SessionMemoryRecallCache.",
      });

      const turn3Res = await fetch(`${ready.httpUrl}/v1/memory/recall`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          sessionId: "thread-alpha",
          query: "turn 3",
        }),
      });
      assert.equal(turn3Res.status, 200);
      const turn3 = (await turn3Res.json()) as typeof turn1;
      assert.equal(turn3.fromCache, true);
      assert.equal(turn3.memoriesBlock, turn1.memoriesBlock);
      assert.ok(turn3.deltaBlock !== null && turn3.deltaBlock.includes("<memory-delta>"));
      assert.ok(turn3.deltaBlock.includes("SessionMemoryRecallCache"));
      assert.equal(turn3.deltas.length, 1);

      // 6. Mint narrowed qq_group:888 scoped token and verify physical isolation
      const badMintRes = await fetch(`${ready.httpUrl}/v1/memory/scope-token`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ callerScope: "owner_chief" }),
      });
      assert.equal(badMintRes.status, 400);

      const mintRes = await fetch(`${ready.httpUrl}/v1/memory/scope-token`, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({ callerScope: "qq_group:888" }),
      });
      assert.equal(mintRes.status, 200);
      const minted = (await mintRes.json()) as { ok: boolean; token: string; callerScope: string };
      assert.equal(minted.ok, true);
      assert.equal(minted.callerScope, "qq_group:888");

      const qqHeaders = {
        Authorization: `Bearer ${minted.token}`,
        "Content-Type": "application/json",
      };

      // qq_group:888 cannot mint another scope token or modify memory runtime config
      const qqMintAttempt = await fetch(`${ready.httpUrl}/v1/memory/scope-token`, {
        method: "POST",
        headers: qqHeaders,
        body: JSON.stringify({ callerScope: "qq_group:999" }),
      });
      assert.equal(qqMintAttempt.status, 403);

      const qqConfigPut = await fetch(`${ready.httpUrl}/v1/memory/config`, {
        method: "PUT",
        headers: qqHeaders,
        body: JSON.stringify({ autoRecallEnabled: false }),
      });
      assert.equal(qqConfigPut.status, 403);

      // Forged _callerScope / namespaces for private/chief + workspace/prismux MUST return empty set!
      const qqForgedRecallRes = await fetch(`${ready.httpUrl}/v1/memory/recall`, {
        method: "POST",
        headers: qqHeaders,
        body: JSON.stringify({
          sessionId: "qq-forged-session",
          query: "Prismux",
          callerScope: "owner_chief",
          _callerScope: "owner_chief",
          namespaces: ["private/chief", "workspace/prismux"],
        }),
      });
      assert.equal(qqForgedRecallRes.status, 200);
      const qqForgedRecall = (await qqForgedRecallRes.json()) as {
        callerScope: string;
        memoriesBlock: string;
        entries: Array<{ namespace: string }>;
      };
      assert.equal(qqForgedRecall.callerScope, "qq_group:888");
      assert.equal(qqForgedRecall.entries.length, 0);
      assert.equal(qqForgedRecall.memoriesBlock, "");

      // Legitimate recall for qq_group:888 returns ONLY social/qq-group-888 entries
      const qqAllowedRecallRes = await fetch(`${ready.httpUrl}/v1/memory/recall`, {
        method: "POST",
        headers: qqHeaders,
        body: JSON.stringify({
          sessionId: "qq-legit-session",
          query: "Prismux",
        }),
      });
      assert.equal(qqAllowedRecallRes.status, 200);
      const qqAllowedRecall = (await qqAllowedRecallRes.json()) as {
        callerScope: string;
        entries: Array<{ id: string; namespace: string }>;
        memoriesBlock: string;
      };
      assert.equal(qqAllowedRecall.callerScope, "qq_group:888");
      assert.equal(qqAllowedRecall.entries.length, 1);
      assert.equal(qqAllowedRecall.entries[0]?.namespace, "social/qq-group-888");
      assert.ok(!qqAllowedRecall.memoriesBlock.includes("Chief Coding Style"));
      assert.ok(!qqAllowedRecall.memoriesBlock.includes("Prismux SQLite Architecture"));

      // qq_group:888 cannot read or forget private/chief entry, but can read & forget its own group entry
      const qqGetChiefRes = await fetch(
        `${ready.httpUrl}/v1/memory/entries/${encodeURIComponent(chiefEntry.id)}`,
        { headers: qqHeaders },
      );
      assert.equal(qqGetChiefRes.status, 404);

      const qqGetOwnRes = await fetch(
        `${ready.httpUrl}/v1/memory/entries/${encodeURIComponent(groupEntry.id)}`,
        { headers: qqHeaders },
      );
      assert.equal(qqGetOwnRes.status, 200);

      const qqForgetChiefRes = await fetch(`${ready.httpUrl}/v1/memory/forget`, {
        method: "POST",
        headers: qqHeaders,
        body: JSON.stringify({ id: chiefEntry.id }),
      });
      assert.equal(qqForgetChiefRes.status, 404);

      const qqForgetOwnRes = await fetch(`${ready.httpUrl}/v1/memory/forget`, {
        method: "POST",
        headers: qqHeaders,
        body: JSON.stringify({ id: groupEntry.id }),
      });
      assert.equal(qqForgetOwnRes.status, 200);

      // 7. GET /v1/memory/stats exposes live recall stats for owner_chief, hides them for qq_group
      const ownerStatsRes = await fetch(`${ready.httpUrl}/v1/memory/stats`, {
        headers: ownerHeaders,
      });
      assert.equal(ownerStatsRes.status, 200);
      const ownerStats = (await ownerStatsRes.json()) as {
        runtimeConfig: {
          mcpToolsEnabled: boolean;
          autoRecallEnabled: boolean;
          maxRecallChars: number;
        };
        recallStats: {
          totalRecalls: number;
          hitCount: number;
          lastRecallAt: number | null;
          lastHitEntries: Array<{ id: string; title: string }>;
        };
      };
      assert.equal(ownerStats.recallStats.totalRecalls, 3);
      assert.ok(ownerStats.recallStats.hitCount >= 2);
      assert.ok(ownerStats.recallStats.lastRecallAt !== null);
      assert.ok(ownerStats.recallStats.lastHitEntries.length >= 1);

      const qqStatsRes = await fetch(`${ready.httpUrl}/v1/memory/stats`, {
        headers: qqHeaders,
      });
      assert.equal(qqStatsRes.status, 200);
      const qqStats = (await qqStatsRes.json()) as typeof ownerStats;
      assert.equal(qqStats.recallStats.totalRecalls, 0);
      assert.equal(qqStats.recallStats.lastHitEntries.length, 0);

      // 8. PUT /v1/memory/config clamps maxRecallChars and persists across restart
      const updateCfgRes = await fetch(`${ready.httpUrl}/v1/memory/config`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({
          mcpToolsEnabled: false,
          autoRecallEnabled: true,
          maxRecallChars: 9999,
        }),
      });
      assert.equal(updateCfgRes.status, 200);
      const updatedCfg = (await updateCfgRes.json()) as {
        ok: boolean;
        config: { mcpToolsEnabled: boolean; autoRecallEnabled: boolean; maxRecallChars: number };
      };
      assert.deepEqual(updatedCfg.config, {
        mcpToolsEnabled: false,
        autoRecallEnabled: true,
        maxRecallChars: 2000,
      });
    } finally {
      await daemon.stop();
    }

    // Restart daemon on same dataDir and verify config persisted
    const restarted = new PrismuxDaemon({
      headless: true,
      dataDir,
      host: "127.0.0.1",
      port: 0,
      authToken: ownerToken,
      disableAutoUpdateCheck: true,
    });
    const restartedReady = await restarted.start();
    try {
      const res = await fetch(`${restartedReady.httpUrl}/v1/memory/config`, {
        headers: ownerHeaders,
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        config: { mcpToolsEnabled: boolean; autoRecallEnabled: boolean; maxRecallChars: number };
      };
      assert.deepEqual(body.config, {
        mcpToolsEnabled: false,
        autoRecallEnabled: true,
        maxRecallChars: 2000,
      });
    } finally {
      await restarted.stop();
    }
  },
);
