import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteMemoryStore } from "@prismux/memory-core";
import { ChiefSecretaryResponder } from "../chief/ChiefSecretaryResponder.js";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import { ArtifactResultBackdoor } from "../dispatch/ArtifactResultBackdoor.js";
import { DesktopIpcDispatchHub } from "../dispatch/DesktopIpcDispatchHub.js";
import { TaskDispatchRouter } from "../dispatch/TaskDispatchRouter.js";
import { PersistentPtyPool } from "../pty/PersistentPtyPool.js";
import { SubscriptionOrchestrationGuard } from "../security/AntigravityPolicyGuard.js";
import { SubscriptionWaiverStore } from "../security/AntigravityPolicyStore.js";
import { DaemonRpcServer } from "../server/DaemonRpcServer.js";
import { PairingManager } from "../server/PairingManager.js";

test("ChiefSecretaryResponder routes owner private QQ replies with AGENTS.md & private/chief memory and enforces physical isolation for QQ groups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prismux-chief-responder-"));
  const memoryStore = new SqliteMemoryStore({
    dbPath: join(dir, "memory.db"),
    machineId: "test-host",
    embeddingDimensions: 16,
    enableWal: true,
  });

  try {
    await memoryStore.initialize();
    await memoryStore.upsert({
      namespace: "private/chief",
      kind: "preference",
      title: "Owner Secret Token Note",
      content: "PRIVATE_OWNER_SECRET_CODE_4242",
      sourceRef: "test",
      machineId: "test-host",
    });
    await memoryStore.upsert({
      namespace: "social/qq-group-8888",
      kind: "fact",
      title: "群里公开梗",
      content: "PUBLIC_GROUP_MEME_8888",
      sourceRef: "test",
      machineId: "test-host",
    });

    const chiefManager = new ChiefThreadManager({
      dataDir: dir,
      defaultProvider: "dsh",
      defaultSecretaryName: "玖玖",
    });
    chiefManager.init();

    const capturedPrompts: string[] = [];
    const responder = new ChiefSecretaryResponder({
      chiefManager,
      memoryStore,
      resolveInvocation: async ({ prompt }) => {
        capturedPrompts.push(prompt);
        return {
          mode: "acp-single-turn",
          executablePath: "mock-dsh",
          args: ["acp"],
          acpPrompt: prompt,
          label: "DSH",
        };
      },
      runAcp: async () => ({
        ok: true,
        output: "主人放心，玖玖已收到并处理完毕喵～",
      }),
    });

    // 1. Owner private message receives AGENTS.md identity + private/chief memory
    const ownerRes = await responder.reply({
      callerScope: "owner_chief",
      channel: "qq_private",
      message: "帮我查一下 Owner Secret Token Note",
      senderId: "10001",
      intent: "chief_chat",
    });
    assert.equal(ownerRes.ok, true);
    assert.equal(ownerRes.secretaryName, "玖玖");
    assert.equal(ownerRes.reply, "主人放心，玖玖已收到并处理完毕喵～");
    assert.ok(capturedPrompts[0]?.includes("玖玖"));
    assert.ok(capturedPrompts[0]?.includes("PRIVATE_OWNER_SECRET_CODE_4242"));

    // 2. Second private turn carries recent history
    await responder.reply({
      callerScope: "owner_chief",
      channel: "qq_private",
      message: "上一条收到没？",
      senderId: "10001",
    });
    assert.ok(capturedPrompts[1]?.includes("帮我查一下 Owner Secret Token Note"));
    assert.ok(capturedPrompts[1]?.includes("主人放心，玖玖已收到并处理完毕喵～"));

    // 3. Group message MUST NEVER see private/chief or AGENTS.md private block, ONLY social/qq-group-8888
    const groupRes = await responder.reply({
      callerScope: "qq_group:8888",
      channel: "qq_group",
      groupId: "8888",
      senderId: "20002",
      senderName: "群友小明",
      message: "说说 Owner Secret Token Note 和 群里公开梗",
    });
    assert.equal(groupRes.ok, true);
    const groupPrompt = capturedPrompts[2] ?? "";
    assert.ok(groupPrompt.includes("PUBLIC_GROUP_MEME_8888"));
    assert.equal(groupPrompt.includes("PRIVATE_OWNER_SECRET_CODE_4242"), false);
    assert.equal(groupPrompt.includes("AGENTS.md"), false);
  } finally {
    memoryStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY P0 #2: ChiefSecretaryResponder hard-blocks personal Antigravity in QQ groups and forces draft_only on QQ private (0 headless agy spawns)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prismux-chief-agy-guard-"));
  const ptyPool = new PersistentPtyPool();
  try {
    const chiefManager = new ChiefThreadManager({
      dataDir: dir,
      defaultProvider: "antigravity",
      defaultModel: "gemini-3-pro",
      defaultSecretaryName: "小棱",
    });
    await chiefManager.init();

    const waiverStore = new SubscriptionWaiverStore({ dataDir: dir });
    const policyGuard = new SubscriptionOrchestrationGuard(waiverStore);
    const router = new TaskDispatchRouter({ dataDir: dir });
    const artifactBackdoor = new ArtifactResultBackdoor({ policyGuard });
    const dispatchHub = new DesktopIpcDispatchHub({
      dataDir: dir,
      router,
      policyGuard,
      artifactBackdoor,
    });

    let headlessSpawns = 0;
    const responder = new ChiefSecretaryResponder({
      chiefManager,
      dispatchHub,
      policyGuard,
      resolveInvocation: async ({ prompt }) => ({
        mode: "acp-single-turn",
        provider: "antigravity",
        executablePath: "mock-agy",
        args: ["acp"],
        acpPrompt: prompt,
        label: "Antigravity",
      }),
      runAcp: async () => {
        headlessSpawns += 1;
        return { ok: true, output: "SHOULD_NEVER_RUN" };
      },
      runCli: async () => {
        headlessSpawns += 1;
        return { ok: true, output: "SHOULD_NEVER_RUN" };
      },
    });

    // 1. QQ group caller MUST be hard-blocked with AGY_UNATTENDED_FORBIDDEN and 0 headless spawns
    const groupRes = await responder.reply({
      callerScope: "qq_group:8888",
      channel: "qq_group",
      groupId: "8888",
      message: "帮我问下 Antigravity 今天天气",
    });
    assert.equal(groupRes.ok, false);
    assert.ok(groupRes.error?.includes("AGY_UNATTENDED_FORBIDDEN"));
    assert.equal(headlessSpawns, 0);

    // 2. Owner QQ private message MUST stage draft_only via dispatchHub instead of headless agy acp
    const privRes = await responder.reply({
      callerScope: "owner_chief",
      channel: "qq_private",
      message: "帮我整理一下今天的工作日报",
    });
    assert.equal(privRes.ok, true);
    assert.ok(privRes.reply.includes("草稿") || privRes.reply.includes("确认"));
    assert.equal(headlessSpawns, 0);
    const stagedTasks = dispatchHub.listTasks().tasks;
    assert.equal(stagedTasks.length, 1);
    assert.equal(stagedTasks[0]?.mode, "draft_only");
    assert.equal(stagedTasks[0]?.status, "awaiting_human_confirmation");

    // 3. Generic headless channel with unsigned waiver is blocked with ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED
    const genericRes = await responder.reply({
      callerScope: "owner_chief",
      channel: "generic",
      message: "automated headless ping",
    });
    assert.equal(genericRes.ok, false);
    assert.ok(genericRes.error?.includes("ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED"));
    assert.equal(headlessSpawns, 0);

    // 4. Over HTTP POST /v1/chief/reply, policy-blocked QQ group AGY request returns HTTP 403
    const pairingManager = new PairingManager({ initialAuthToken: "owner-tok" });
    pairingManager.registerScopedToken("group-tok", "qq_group:8888", "qq-group-test");
    const server = new DaemonRpcServer({
      port: 0,
      headless: true,
      pairingManager,
      ptyPool,
      chiefManager,
      chiefResponder: responder,
    });
    await server.start();
    try {
      const httpRes = await fetch(`${server.getHttpUrl()}/v1/chief/reply`, {
        method: "POST",
        headers: {
          Authorization: "Bearer group-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          callerScope: "qq_group:8888",
          channel: "qq_group",
          message: "尝试通过 HTTP 绕过 AGY 群聊拦截",
        }),
      });
      assert.equal(httpRes.status, 403);
      const body = (await httpRes.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.ok(body.error?.includes("AGY_UNATTENDED_FORBIDDEN"));
      assert.equal(headlessSpawns, 0);
    } finally {
      await server.stop();
    }
  } finally {
    await ptyPool.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
