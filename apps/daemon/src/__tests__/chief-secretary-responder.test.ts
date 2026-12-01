import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteMemoryStore } from "@prismux/memory-core";
import { ChiefSecretaryResponder } from "../chief/ChiefSecretaryResponder.js";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";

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
