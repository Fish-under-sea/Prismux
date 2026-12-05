import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterEach, describe, test } from "node:test";
import {
  detectGeminiRateLimitError,
  parseGeminiHeadlessJsonOutput,
  resolveObsidianCuratorInvocation,
  runSafeCliCapture,
  type HeadlessCliPurpose,
  type ObsidianCuratorInvocation,
} from "../chief/ChiefObsidianCurator.js";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import { GroupChatWorkerPool } from "../chief/GroupChatWorkerPool.js";
import { SubscriptionOrchestrationGuard } from "../security/AntigravityPolicyGuard.js";
import { SubscriptionWaiverStore } from "../security/AntigravityPolicyStore.js";
import {
  AUTH_LABEL_GEMINI_OFFICIAL_OAUTH,
  PrismuxProviderProbeService,
  classifyProviderAuth,
} from "../system/PrismuxProviderProbeService.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Module 3: Official Google Gemini CLI first-class daemon integration", () => {
  test("resolveObsidianCuratorInvocation separates qq_group_chat / headless_task from Obsidian JSON hardcoding", async () => {
    const fakeBinDir = createTempDir("prismux-gemini-bins-");
    const workDir = createTempDir("prismux-gemini-cwd-");
    const ext = process.platform === "win32" ? ".cmd" : "";
    for (const bin of ["gemini", "opencode"]) {
      writeFileSync(
        join(fakeBinDir, `${bin}${ext}`),
        process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n",
        { mode: 0o755 },
      );
    }

    const origPath = process.env["PATH"];
    process.env["PATH"] = `${fakeBinDir}${process.platform === "win32" ? ";" : ":"}${origPath ?? ""}`;
    try {
      // 1. qq_group_chat with "auto" omits -m, avoids Obsidian JSON directive, enables json output + fallbackArgs
      const groupAuto = await resolveObsidianCuratorInvocation({
        provider: "gemini",
        prompt: "群友问今天天气怎么样",
        model: "auto",
        cwd: workDir,
        purpose: "qq_group_chat",
      });
      assert.equal("unsupportedReason" in groupAuto, false);
      if (!("unsupportedReason" in groupAuto)) {
        assert.equal(groupAuto.mode, "cli-stdin");
        assert.equal(groupAuto.outputParser, "gemini-json");
        assert.equal(groupAuto.args.includes("-m"), false, "auto model must omit -m flag");
        assert.equal(groupAuto.args.includes("--output-format"), true);
        assert.equal(groupAuto.args.includes("json"), true);
        assert.ok(groupAuto.fallbackArgs && !groupAuto.fallbackArgs.includes("--output-format"));
        const pIdx = groupAuto.args.indexOf("-p");
        assert.ok(pIdx >= 0);
        const directive = groupAuto.args[pIdx + 1] ?? "";
        assert.equal(directive.includes("Obsidian"), false);
        assert.equal(directive.includes("JSON 数组"), false);
        assert.equal(directive.includes("不要调用任何文件或终端工具"), true);
      }

      // 2. qq_group_chat with explicit Gemini 4 model passes -m gemini-4-pro verbatim
      const groupG4 = await resolveObsidianCuratorInvocation({
        provider: "gemini",
        prompt: "群友聊架构",
        model: "gemini-4-pro",
        cwd: workDir,
        purpose: "qq_group_chat",
      });
      assert.equal("unsupportedReason" in groupG4, false);
      if (!("unsupportedReason" in groupG4)) {
        assert.equal(groupG4.args[0], "-m");
        assert.equal(groupG4.args[1], "gemini-4-pro");
      }

      // 3. Default purpose ("obsidian_curation") preserves backward-compatible Obsidian JSON directive
      const obsidianInv = await resolveObsidianCuratorInvocation({
        provider: "gemini",
        prompt: "Obsidian vault batch",
        cwd: workDir,
      });
      assert.equal("unsupportedReason" in obsidianInv, false);
      if (!("unsupportedReason" in obsidianInv)) {
        const pIdx = obsidianInv.args.indexOf("-p");
        assert.ok((obsidianInv.args[pIdx + 1] ?? "").includes("Obsidian"));
      }

      // 4. opencode also honors qq_group_chat directive (no Obsidian leak)
      const opencodeGroup = await resolveObsidianCuratorInvocation({
        provider: "opencode",
        prompt: "群聊测试",
        cwd: workDir,
        purpose: "qq_group_chat",
      });
      assert.equal("unsupportedReason" in opencodeGroup, false);
      if (!("unsupportedReason" in opencodeGroup)) {
        assert.equal(opencodeGroup.args.join(" ").includes("Obsidian"), false);
      }
    } finally {
      process.env["PATH"] = origPath;
    }
  });

  test("parseGeminiHeadlessJsonOutput & runSafeCliCapture support JSON stats, legacy fallbackArgs, and 429 detection", async () => {
    const parsed = parseGeminiHeadlessJsonOutput(
      [
        "Loaded cached credentials.",
        JSON.stringify({
          session_id: "gem-sess-42",
          response: "今天天气不错，适合写代码～",
          stats: {
            models: {
              "gemini-4-flash": {
                tokens: { prompt: 120, candidates: 35, cached: 80, total: 155 },
              },
            },
          },
        }),
      ].join("\n"),
    );
    assert.ok(parsed);
    assert.equal(parsed.response, "今天天气不错，适合写代码～");
    assert.equal(parsed.sessionId, "gem-sess-42");
    assert.equal(parsed.usage?.model, "gemini-4-flash");
    assert.equal(parsed.usage?.inputTokens, 120);
    assert.equal(parsed.usage?.outputTokens, 35);
    assert.equal(parsed.usage?.cachedInputTokens, 80);

    assert.equal(parseGeminiHeadlessJsonOutput("plain text reply"), null);

    const rl = detectGeminiRateLimitError("HTTP 429 RESOURCE_EXHAUSTED: retry in 2s");
    assert.equal(rl.rateLimited, true);
    assert.equal(rl.retryAfterMs, 2_000);

    // Real child-process test: simulate older gemini CLI rejecting `--output-format json`,
    // verifying `runSafeCliCapture` automatically retries with `fallbackArgs`.
    const scriptDir = createTempDir("prismux-gemini-mock-cli-");
    const mockScript = join(scriptDir, "mock-gemini.mjs");
    writeFileSync(
      mockScript,
      [
        "const args = process.argv.slice(2);",
        "if (args.includes('--output-format')) {",
        "  process.stderr.write('Unknown argument: output-format\\n');",
        "  process.exit(2);",
        "}",
        "if (args.includes('--trigger-429')) {",
        "  process.stderr.write('Error 429 RESOURCE_EXHAUSTED: quota exceeded, retry in 1s\\n');",
        "  process.exit(1);",
        "}",
        "process.stdout.write('纯文本降级回复成功');",
      ].join("\n"),
      "utf8",
    );

    const fallbackInv: ObsidianCuratorInvocation = {
      mode: "cli-stdin",
      provider: "gemini",
      purpose: "qq_group_chat",
      executablePath: process.execPath,
      args: [mockScript, "-p", "hi", "--output-format", "json"],
      fallbackArgs: [mockScript, "-p", "hi"],
      outputParser: "gemini-json",
      stdinPrompt: "hello",
      cwd: scriptDir,
      label: "Gemini CLI",
    };
    const fallbackOutcome = await runSafeCliCapture(fallbackInv, new AbortController().signal);
    assert.equal(fallbackOutcome.ok, true);
    assert.equal(fallbackOutcome.output, "纯文本降级回复成功");

    const rateLimitOutcome = await runSafeCliCapture(
      {
        mode: "cli-stdin",
        provider: "gemini",
        executablePath: process.execPath,
        args: [mockScript, "--trigger-429"],
        stdinPrompt: "hello",
        cwd: scriptDir,
        label: "Gemini CLI",
      },
      new AbortController().signal,
    );
    assert.equal(rateLimitOutcome.ok, false);
    assert.equal(rateLimitOutcome.rateLimited, true);
    assert.equal(rateLimitOutcome.retryAfterMs, 1_000);
  });

  test("GroupChatWorkerPool routes AGY primary -> compliant Gemini CLI with qq_group_chat purpose and 429 exponential backoff", async () => {
    const dataDir = createTempDir("prismux-group-gemini-");
    const chiefManager = new ChiefThreadManager({ dataDir, defaultProvider: "antigravity" });
    await chiefManager.init();
    chiefManager.updateProfile({
      qqGroupFallbackProvider: "gemini",
      qqGroupFallbackModel: "gemini-4-flash",
    });

    const seenPurposes: Array<HeadlessCliPurpose | undefined> = [];
    let cliAttempts = 0;

    const pool = new GroupChatWorkerPool({
      chiefManager,
      debounceMs: 0,
      geminiRateLimitRetryDelaysMs: [5, 10],
      resolveInvocation: async (input) => {
        seenPurposes.push(input.purpose);
        return {
          mode: "cli-stdin",
          provider: input.provider,
          purpose: input.purpose,
          executablePath: "gemini",
          args: ["-m", input.model ?? "auto", "-p", "group", "--output-format", "json"],
          outputParser: "gemini-json",
          stdinPrompt: input.prompt,
          cwd: input.cwd,
          label: "Gemini CLI",
        };
      },
      runCli: async () => {
        cliAttempts += 1;
        if (cliAttempts <= 2) {
          return {
            ok: false,
            exitCode: 1,
            error: "退出码 1：429 RESOURCE_EXHAUSTED quota exceeded",
            rateLimited: true,
          };
        }
        return {
          ok: true,
          exitCode: 0,
          output: "哈哈收到啦，今天大家状态都不错～",
        };
      },
    });

    const reply = await pool.enqueue({
      callerScope: "qq_group:888001",
      channel: "qq_group",
      groupId: "888001",
      senderId: "10001",
      senderName: "群友A",
      message: "大家晚上好呀",
    });

    assert.equal(reply.ok, true);
    assert.equal(reply.provider, "gemini");
    assert.equal(reply.model, "gemini-4-flash");
    assert.equal(reply.reply, "哈哈收到啦，今天大家状态都不错～");
    assert.equal(cliAttempts, 3, "should retry twice on 429 and succeed on 3rd attempt");
    assert.deepEqual(seenPurposes, ["qq_group_chat"]);

    // Exhausted 429 should return a concise, user-friendly Chinese diagnostic (no raw stack spam)
    const exhaustedPool = new GroupChatWorkerPool({
      chiefManager,
      debounceMs: 0,
      geminiRateLimitRetryDelaysMs: [5, 10],
      resolveInvocation: async (input) => ({
        mode: "cli-stdin",
        provider: input.provider,
        executablePath: "gemini",
        args: ["-p", "group"],
        stdinPrompt: input.prompt,
        cwd: input.cwd,
        label: "Gemini CLI",
      }),
      runCli: async () => ({
        ok: false,
        exitCode: 1,
        error: "429 RESOURCE_EXHAUSTED: rate limit reached",
        rateLimited: true,
      }),
    });

    const exhaustedReply = await exhaustedPool.enqueue({
      callerScope: "qq_group:888002",
      channel: "qq_group",
      groupId: "888002",
      senderId: "10002",
      senderName: "群友B",
      message: "还在吗",
    });
    assert.equal(exhaustedReply.ok, false);
    assert.ok(exhaustedReply.error?.includes("429 RESOURCE_EXHAUSTED"));
    assert.ok(exhaustedReply.error?.includes("指数退避重试"));
  });

  test("PrismuxProviderProbeService detects ~/.gemini OAuth existence without reading tokens and passes SubscriptionOrchestrationGuard without waiver", () => {
    const fakeHome = createTempDir("prismux-gemini-oauth-home-");
    const geminiDir = join(fakeHome, ".gemini");
    mkdirSync(geminiDir, { recursive: true });
    // Sentinel content that must NEVER be read or leaked in any snapshot field.
    const secretSentinel = "SUPER_SECRET_OAUTH_REFRESH_TOKEN_DO_NOT_READ";
    writeFileSync(join(geminiDir, "oauth_creds.json"), secretSentinel, "utf8");

    const classified = classifyProviderAuth({
      providerId: "gemini",
      installed: true,
      homeDir: fakeHome,
      env: {},
      platform: process.platform,
    });
    assert.equal(classified.authMode, "api_or_custom");
    assert.equal(classified.authSource, "official_oauth");
    assert.equal(classified.authLabel, AUTH_LABEL_GEMINI_OFFICIAL_OAUTH);
    assert.equal(classified.explicitlyUnauthenticated, false);
    assert.equal(JSON.stringify(classified).includes(secretSentinel), false);

    // Verify SubscriptionOrchestrationGuard allows official Gemini CLI in swarm/cross-agent/group
    // without requiring Switch B waiver!
    const dataDir = createTempDir("prismux-gemini-guard-");
    const waiverStore = new SubscriptionWaiverStore({ dataDir });
    const probeService = new PrismuxProviderProbeService({
      homeDir: fakeHome,
      env: {},
      locateExecutable: (cmd) => (cmd === "gemini" ? "/usr/local/bin/gemini" : null),
    });
    const guard = new SubscriptionOrchestrationGuard({ store: waiverStore, probeService });

    const swarmDecision = guard.evaluateDispatch({
      callerKind: "swarm",
      targetProvider: "gemini",
      callerScope: "owner_chief",
    });
    assert.equal(swarmDecision.allowed, true);
    assert.equal(swarmDecision.mode, "send");

    const groupDecision = guard.evaluateDispatch({
      callerKind: "secretary_qq",
      targetProvider: "gemini",
      callerScope: "qq_group:999111",
    });
    assert.equal(groupDecision.allowed, true);
    assert.equal(groupDecision.mode, "send");
  });
});
