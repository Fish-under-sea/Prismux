import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { SqliteMemoryStore } from "@prismux/memory-core";
import type { PrismuxDispatchEnvelope } from "@prismux/protocol";
import {
  AntigravityGuardDeniedError,
  AntigravityPolicyError,
  AntigravityPolicyGuard,
  AntigravityPolicyStore,
  ArtifactResultBackdoor,
  DesktopIpcDispatchHub,
  OvernightFactory,
  OvernightRouteService,
  PrismuxDaemon,
  TaskDispatchRouter,
  type OutboundMailPayload,
  type OutboundMailReceipt,
} from "../index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

after(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

function initTempGitRepo(rootDir: string, name = "demo-repo"): string {
  const repoDir = join(rootDir, name);
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Prismux Test"]);
  runGit(repoDir, ["config", "user.email", "test@prismux.local"]);
  writeFileSync(
    join(repoDir, "app.mjs"),
    "export function greet(name) {\n  return `hi ${name}`;\n}\n",
    "utf8",
  );
  runGit(repoDir, ["add", "app.mjs"]);
  runGit(repoDir, ["commit", "-m", "chore: initial commit"]);
  return repoDir;
}

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: unknown;
}

async function openSseClient(
  url: string,
  headers: Record<string, string>,
): Promise<{
  events: ParsedSseEvent[];
  waitForEvent: (
    predicate: (evt: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<ParsedSseEvent>;
  close: () => void;
}> {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<() => void> = [];

  const notify = () => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };

  let reqRef: http.ClientRequest | undefined;
  let resRef: http.IncomingMessage | undefined;

  await new Promise<void>((resolveReady, rejectReady) => {
    const req = http.get(url, { headers }, (res) => {
      resRef = res;
      if (res.statusCode !== 200) {
        rejectReady(new Error(`Expected SSE 200, got ${res.statusCode}`));
        return;
      }
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx >= 0) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          sepIdx = buffer.indexOf("\n\n");
          if (block.trim().length === 0 || block.trim().startsWith(":")) {
            continue;
          }
          let id: string | undefined;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("id:")) {
              id = line.slice(3).trim();
            } else if (line.startsWith("event:")) {
              event = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          const rawData = dataLines.join("\n");
          let parsedData: unknown = rawData;
          try {
            parsedData = JSON.parse(rawData);
          } catch {
            // Keep plain string
          }
          events.push({ id, event, data: parsedData });
          notify();
        }
      });
      resolveReady();
    });
    reqRef = req;
    req.once("error", rejectReady);
  });

  const close = () => {
    try {
      resRef?.destroy();
    } catch {
      // ignore
    }
    try {
      reqRef?.destroy();
    } catch {
      // ignore
    }
  };

  const waitForEvent = async (
    predicate: (evt: ParsedSseEvent) => boolean,
    timeoutMs = 3_000,
  ): Promise<ParsedSseEvent> => {
    const existing = events.find(predicate);
    if (existing) return existing;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, 40);
        waiters.push(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });
      const match = events.find(predicate);
      if (match) return match;
    }
    throw new Error(
      `Timed out waiting for SSE event. Seen events: ${events.map((e) => e.event).join(", ")}`,
    );
  };

  return { events, waitForEvent, close };
}

describe("Prismux v3 IPC Dispatch Hub + AGY Hard-Lock Role Guard + Double Backdoors", () => {
  test("AntigravityPolicyStore persists fail-closed defaults, enforces disclaimerAccepted === true, and survives reload", () => {
    const dataDir = makeTempDir("pmx-agy-policy-");
    const store = new AntigravityPolicyStore({ dataDir });

    const initial = store.getPolicy();
    assert.deepEqual(initial, {
      allowAntigravityAsControlledAgent: false,
      disclaimerAcceptedAt: null,
      disclaimerVersion: null,
      defaultLocked: true,
    });

    // Attempting to unlock without disclaimerAccepted === true MUST fail with 400 AGY_DISCLAIMER_REQUIRED
    assert.throws(
      () => store.updatePolicy({ allowAntigravityAsControlledAgent: true }),
      (err: unknown) =>
        err instanceof AntigravityPolicyError &&
        err.statusCode === 400 &&
        err.code === "AGY_DISCLAIMER_REQUIRED",
    );
    assert.throws(
      () =>
        store.updatePolicy({
          allowAntigravityAsControlledAgent: true,
          disclaimerAccepted: false,
        }),
      (err: unknown) =>
        err instanceof AntigravityPolicyError &&
        err.statusCode === 400 &&
        err.code === "AGY_DISCLAIMER_REQUIRED",
    );

    // Explicit disclaimer unlocks & persists to <dataDir>/config/antigravity-policy.json
    const unlocked = store.updatePolicy({
      allowAntigravityAsControlledAgent: true,
      disclaimerAccepted: true,
      disclaimerVersion: "v3-2026",
    });
    assert.equal(unlocked.allowAntigravityAsControlledAgent, true);
    assert.equal(unlocked.disclaimerVersion, "v3-2026");
    assert.equal(unlocked.defaultLocked, true);
    assert.ok(typeof unlocked.disclaimerAcceptedAt === "string");

    const expectedPath = join(dataDir, "config", "subscription-waiver.json");
    assert.equal(store.getFilePath(), expectedPath);
    assert.equal(existsSync(expectedPath), true);

    const reloadedStore = new AntigravityPolicyStore({ dataDir });
    assert.equal(reloadedStore.getPolicy().allowAntigravityAsControlledAgent, true);
    assert.equal(reloadedStore.getPolicy().disclaimerVersion, "v3-2026");

    // Re-locking immediately clears unlocked state
    const relocked = reloadedStore.updatePolicy({
      allowAntigravityAsControlledAgent: false,
    });
    assert.deepEqual(relocked, {
      allowAntigravityAsControlledAgent: false,
      disclaimerAcceptedAt: null,
      disclaimerVersion: null,
      defaultLocked: true,
    });

    // Fail-closed on tampered JSON (`true` without disclaimer metadata)
    writeFileSync(
      expectedPath,
      JSON.stringify({ allowAntigravityAsControlledAgent: true }),
      "utf8",
    );
    assert.equal(reloadedStore.reload().allowAntigravityAsControlledAgent, false);
  });

  test("AntigravityPolicyGuard enforces complete 2026-12-01 Section 6 role & hard-lock matrix", () => {
    const dataDir = makeTempDir("pmx-agy-guard-");
    const store = new AntigravityPolicyStore({ dataDir });
    const guard = new AntigravityPolicyGuard(store);

    // 1. Human desktop & single-user official agy + Gemini callers -> 100% ALLOWED without waiver
    for (const singleUserCaller of [
      "human_desktop",
      "agent_subtask",
      "internal_script",
      "cron",
      "overnight_factory",
      "secretary_qq",
      "secretary_gmail",
    ] as const) {
      const res = guard.evaluateDispatch({
        callerKind: singleUserCaller,
        targetProvider: "antigravity",
        targetModelId: "gemini-4-neon",
      });
      assert.equal(res.allowed, true, `single-user ${singleUserCaller} Gemini allowed`);
      assert.equal(res.decision, "allow");
      assert.equal(res.mode, "send");
      assert.equal(res.requiresHumanConfirmation, false);
    }

    // 2. AGY commander dispatching outward to Codex / Claude Code / OpenCode / DSH -> 100% ALLOWED
    for (const worker of ["codex", "claudeAgent", "claude-code", "opencode", "dsh"]) {
      const outward = guard.evaluateDispatch({
        callerKind: "antigravity_commander",
        targetProvider: worker,
      });
      assert.equal(outward.allowed, true, `outward to ${worker}`);
      assert.equal(outward.mode, "send");
      assert.equal(outward.requiresHumanConfirmation, false);
    }

    // 3. Multi-user QQ group, unverified sender, and external webhook targeting AGY -> PERMANENT 403 AGY_MULTI_USER_FORBIDDEN
    for (const multiUserInput of [
      {
        callerKind: "secretary_qq" as const,
        callerScope: "qq_group:9999",
        targetProvider: "antigravity",
      },
      { callerKind: "cron" as const, isWebhook: true, targetProvider: "antigravity" },
      {
        callerKind: "secretary_gmail" as const,
        ownerVerified: false,
        targetProvider: "antigravity",
      },
    ]) {
      const denied = guard.evaluateDispatch(multiUserInput);
      assert.equal(denied.allowed, false);
      assert.equal(denied.decision, "deny");
      assert.equal(denied.httpStatus, 403);
      assert.equal(denied.code, "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");
      assert.equal(denied.reasonCode, "AGY_MULTI_USER_FORBIDDEN");
    }

    // 4. Bundled third-party model (e.g. Claude inside AGY) -> hard-denied when unsigned (403 AGY_THIRD_PARTY_MODEL_LOCKED)
    for (const caller of ["human_desktop", "agent_subtask", "overnight_factory"] as const) {
      const denied = guard.evaluateDispatch({
        callerKind: caller,
        targetProvider: "agy",
        targetModelId: "claude-opus-5-5-thinking",
      });
      assert.equal(denied.allowed, false);
      assert.equal(denied.httpStatus, 403);
      assert.equal(denied.code, "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");
      assert.equal(denied.reasonCode, "AGY_THIRD_PARTY_MODEL_LOCKED");
    }

    // 5. Unconfirmed post_stop_loop auto-callback -> blocked (403 AGY_HUMAN_CONFIRMATION_REQUIRED)
    const stopDenied = guard.evaluateDispatch({
      callerKind: "post_stop_loop",
      targetProvider: "antigravity",
    });
    assert.equal(stopDenied.allowed, false);
    assert.equal(stopDenied.httpStatus, 403);
    assert.equal(stopDenied.reasonCode, "AGY_HUMAN_CONFIRMATION_REQUIRED");

    // 6. Deprecated remote draft confirmation toggle converges to direct-send in Chief v5 (no simulated draft hijack)
    store.updateWaiver({ requireDesktopConfirmationForRemoteAgy: true });
    for (const remote of ["secretary_qq", "secretary_gmail"] as const) {
      const allowed = guard.evaluateDispatch({
        callerKind: remote,
        targetProvider: "antigravity",
        explicitAntigravityRequested: true,
      });
      assert.equal(allowed.allowed, true);
      assert.equal(allowed.decision, "allow");
      assert.equal(allowed.mode, "send");
      assert.equal(allowed.status, "dispatched");
      assert.equal(allowed.requiresHumanConfirmation, false);
    }

    // 7. Unlock Switch A WITH disclaimer -> bundled third-party model unlocks,
    //    while QQ group / webhook STILL hard-denied and stop-hook STILL blocked!
    store.updatePolicy({
      allowAntigravityAsControlledAgent: true,
      disclaimerAccepted: true,
      disclaimerVersion: "v3-2026",
    });

    const thirdPartyUnlocked = guard.evaluateDispatch({
      callerKind: "agent_subtask",
      targetProvider: "antigravity",
      targetModelId: "claude-opus-5-5-thinking",
    });
    assert.equal(thirdPartyUnlocked.allowed, true);
    assert.equal(thirdPartyUnlocked.mode, "send");

    const qqGroupStillDenied = guard.evaluateDispatch({
      callerKind: "secretary_qq",
      callerScope: "qq_group:9999",
      targetProvider: "antigravity",
    });
    assert.equal(qqGroupStillDenied.allowed, false);
    assert.equal(qqGroupStillDenied.reasonCode, "AGY_MULTI_USER_FORBIDDEN");
    assert.equal(qqGroupStillDenied.httpStatus, 403);

    const webhookStillDenied = guard.evaluateDispatch({
      callerKind: "cron",
      isWebhook: true,
      targetProvider: "antigravity",
    });
    assert.equal(webhookStillDenied.allowed, false);
    assert.equal(webhookStillDenied.reasonCode, "AGY_MULTI_USER_FORBIDDEN");

    const stopHookStillDenied = guard.evaluateStopHookCallback("antigravity", {
      humanConfirmed: false,
    });
    assert.equal(stopHookStillDenied.allowed, false);
    assert.equal(stopHookStillDenied.httpStatus, 403);
    assert.equal(stopHookStillDenied.code, "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");
    assert.equal(stopHookStillDenied.reasonCode, "AGY_HUMAN_CONFIRMATION_REQUIRED");

    // 8. Confirmation guard ONLY accepts "human_desktop"
    assert.equal(guard.assertHumanDesktopConfirmation("human_desktop"), "human_desktop");
    assert.throws(
      () => guard.assertHumanDesktopConfirmation("secretary_qq"),
      (err: unknown) =>
        err instanceof AntigravityGuardDeniedError &&
        err.statusCode === 403 &&
        err.code === "AGY_HUMAN_CONFIRMATION_REQUIRED",
    );
  });

  test("TaskDispatchRouter implements Parameter Backdoor & difficulty routing cleanly", () => {
    const isolatedHome = makeTempDir("pmx-router-home-");
    const isolatedData = makeTempDir("pmx-router-data-");
    const emptyRouter = new TaskDispatchRouter({
      dataDir: isolatedData,
      homeDir: isolatedHome,
      env: {},
    });

    // Zero user/registered models -> clean `"default"` / `"antigravity-default"` fallback (no hardcoded version-pinned IDs)
    const std = emptyRouter.route({
      prompt: "Add health endpoint validation",
      callerKind: "human_desktop",
      taskCategory: "backend_standard",
    });
    assert.equal(std.provider, "codex");
    assert.equal(std.modelId, "default");
    assert.equal(std.reasoningEffort, "medium");

    const hard = emptyRouter.route({
      prompt: "Resolve distributed deadlock in worker queue",
      callerKind: "antigravity_commander",
      taskCategory: "backend_hard",
    });
    assert.equal(hard.provider, "codex");
    assert.equal(hard.modelId, "default");
    assert.equal(hard.reasoningEffort, "high");

    // frontend / planning from human_desktop -> antigravity / antigravity-default
    const desktopFrontend = emptyRouter.route({
      prompt: "Polish liquid glass sidebar styling",
      callerKind: "human_desktop",
      taskCategory: "frontend",
    });
    assert.equal(desktopFrontend.provider, "antigravity");
    assert.equal(desktopFrontend.modelId, "antigravity-default");

    const desktopPlanning = emptyRouter.route({
      prompt: "Plan v0.2.0 architecture",
      callerKind: "human_desktop",
      taskCategory: "planning",
    });
    assert.equal(desktopPlanning.provider, "antigravity");
    assert.equal(desktopPlanning.modelId, "antigravity-default");

    // frontend / planning from remote secretary WITHOUT explicit AGY -> automated worker (NO AGY!)
    const remoteFrontend = emptyRouter.route({
      prompt: "帮我优化按钮样式和弹窗布局",
      callerKind: "secretary_qq",
      taskCategory: "frontend",
    });
    assert.equal(remoteFrontend.provider, "codex");
    assert.equal(remoteFrontend.modelId, "default");
    assert.equal(remoteFrontend.explicitAntigravityRequested, false);

    // Registered catalog models in <dataDir>/caches/<instanceId>.json drive dynamic selection
    mkdirSync(join(isolatedData, "caches"), { recursive: true });
    writeFileSync(
      join(isolatedData, "caches", "codex.json"),
      JSON.stringify({
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        status: "ready",
        models: [
          {
            slug: "custom-mini",
            name: "Custom Mini",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
          { slug: "custom-pro-max", name: "Custom Pro Max", isCustom: false, capabilities: null },
        ],
      }),
      "utf8",
    );
    const catalogStd = emptyRouter.route({
      prompt: "Add health endpoint validation",
      callerKind: "human_desktop",
      taskCategory: "backend_standard",
    });
    assert.equal(catalogStd.provider, "codex");
    assert.equal(catalogStd.modelId, "custom-mini");

    const catalogHard = emptyRouter.route({
      prompt: "Resolve distributed deadlock in worker queue",
      callerKind: "antigravity_commander",
      taskCategory: "backend_hard",
    });
    assert.equal(catalogHard.provider, "codex");
    assert.equal(catalogHard.modelId, "custom-pro-max");

    // Explicit provider/model/effort overrides still honored verbatim
    const override = emptyRouter.route({
      prompt: "Refactor auth middleware",
      callerKind: "secretary_gmail",
      provider: "claudeAgent",
      modelId: "claude-explicit-custom",
      reasoningEffort: "xhigh",
    });
    assert.equal(override.provider, "claudeAgent");
    assert.equal(override.modelId, "claude-explicit-custom");
    assert.equal(override.reasoningEffort, "xhigh");
  });

  test("ArtifactResultBackdoor extracts git diff --numstat + plain Chinese summary and blocks AGY Stop-hook callbacks", () => {
    const rootDir = makeTempDir("pmx-artifact-");
    const repoDir = initTempGitRepo(rootDir, "artifact-repo");

    // Modify tracked file + create untracked file
    writeFileSync(
      join(repoDir, "app.mjs"),
      "export function greet(name) {\n  const clean = String(name).trim();\n  return `hello ${clean}`;\n}\n",
      "utf8",
    );
    writeFileSync(join(repoDir, "notes.txt"), "release note\n", "utf8");

    const policyStore = new AntigravityPolicyStore({ dataDir: rootDir });
    const policyGuard = new AntigravityPolicyGuard(policyStore);
    const backdoor = new ArtifactResultBackdoor({ policyGuard });

    const artifact = backdoor.extractArtifact({
      taskId: "task-art-1",
      threadId: "thread-art-1",
      workspacePath: repoDir,
      finalAssistantText: "已修复 greet() 的空白裁剪逻辑并补充 notes.txt 说明。",
      branchName: "factory/demo",
      testPassed: true,
    });

    assert.equal(artifact.taskId, "task-art-1");
    assert.equal(artifact.threadId, "thread-art-1");
    assert.ok(artifact.modifiedFiles.includes("app.mjs"));
    assert.ok(artifact.modifiedFiles.includes("notes.txt"));
    assert.equal(artifact.diffStats.filesChanged, 2);
    assert.equal(artifact.diffStats.insertions, 2);
    assert.equal(artifact.diffStats.deletions, 1);
    assert.match(artifact.plainLanguageSummary, /已完成交付/);
    assert.match(artifact.plainLanguageSummary, /单测已通过/);

    const qqReply = backdoor.formatDirectReply(artifact, "qq");
    assert.match(qqReply, /任务完工直达回执/);
    assert.match(qqReply, /\+2 \/ -1/);

    // Stop-hook callback guard MUST block auto-re-invoking personal AGY
    assert.throws(
      () => backdoor.assertStopCallbackAllowed("antigravity"),
      (err: unknown) =>
        err instanceof AntigravityGuardDeniedError &&
        err.statusCode === 403 &&
        err.code === "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED" &&
        err.reasonCode === "AGY_HUMAN_CONFIRMATION_REQUIRED",
    );
    // Allowed for automated worker callback
    assert.equal(backdoor.assertStopCallbackAllowed("codex").allowed, true);
  });

  test("End-to-end PrismuxDaemon HTTP + SSE dispatch hub: policy endpoints, SSE push, offline queueing, human confirm/cancel, and Artifact completion", async () => {
    const dataDir = makeTempDir("pmx-dispatch-daemon-");
    const repoDir = initTempGitRepo(dataDir, "live-workspace");
    const token = "v3-dispatch-test-token";

    const daemon = new PrismuxDaemon({
      headless: true,
      dataDir,
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      disableAutoUpdateCheck: true,
    });
    const ready = await daemon.start();
    cleanups.push(() => daemon.stop());

    // Register a non-owner scoped token to verify scope isolation on /v1/security & /v1/dispatch
    const groupToken = "qq-group-scoped-token";
    daemon.pairingManager.registerScopedToken(groupToken, "qq_group:777", "qq-group-777");

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    // 1. Policy GET/PUT validation & scope check
    const unauthPolicy = await fetch(`${ready.httpUrl}/v1/security/antigravity-policy`);
    assert.equal(unauthPolicy.status, 401);

    const groupPolicy = await fetch(`${ready.httpUrl}/v1/security/antigravity-policy`, {
      headers: { Authorization: `Bearer ${groupToken}` },
    });
    assert.equal(groupPolicy.status, 403);

    const getPolicyRes = await fetch(`${ready.httpUrl}/v1/security/antigravity-policy`, {
      headers: authHeaders,
    });
    assert.equal(getPolicyRes.status, 200);
    const policyJson = (await getPolicyRes.json()) as {
      allowAntigravityAsControlledAgent: boolean;
      disclaimerAcceptedAt: string | null;
      disclaimerVersion: string | null;
      defaultLocked: boolean;
    };
    assert.equal(policyJson.allowAntigravityAsControlledAgent, false);
    assert.equal(policyJson.disclaimerAcceptedAt, null);
    assert.equal(policyJson.disclaimerVersion, null);
    assert.equal(policyJson.defaultLocked, true);

    const badUnlockRes = await fetch(`${ready.httpUrl}/v1/security/antigravity-policy`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ allowAntigravityAsControlledAgent: true }),
    });
    assert.equal(badUnlockRes.status, 400);
    const badUnlockJson = (await badUnlockRes.json()) as {
      ok: boolean;
      error: { code: string };
    };
    assert.equal(badUnlockJson.error.code, "AGY_DISCLAIMER_REQUIRED");

    // 2. Hard-deny multi-user QQ group targeting AGY (HTTP 403 AGY_MULTI_USER_FORBIDDEN)
    const qqGroupDenyRes = await fetch(`${ready.httpUrl}/v1/dispatch/thread`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "Reply to group chat via AGY",
        workspacePath: repoDir,
        callerKind: "secretary_qq",
        callerScope: "qq_group:999",
        provider: "antigravity",
      }),
    });
    assert.equal(qqGroupDenyRes.status, 403);
    const qqGroupDenyJson = (await qqGroupDenyRes.json()) as {
      error: { code: string; reasonCode?: string };
    };
    assert.equal(qqGroupDenyJson.error.code, "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");
    assert.equal(qqGroupDenyJson.error.reasonCode, "AGY_MULTI_USER_FORBIDDEN");

    // 3. Hard-deny bundled third-party model (Claude inside AGY) while unsigned (HTTP 403 AGY_THIRD_PARTY_MODEL_LOCKED)
    const thirdPartyDenyRes = await fetch(`${ready.httpUrl}/v1/dispatch/thread`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "Use AGY bundled Claude without waiver",
        workspacePath: repoDir,
        callerKind: "agent_subtask",
        provider: "antigravity",
        modelId: "claude-opus-5-5-thinking",
      }),
    });
    assert.equal(thirdPartyDenyRes.status, 403);
    const thirdPartyDenyJson = (await thirdPartyDenyRes.json()) as {
      error: { code: string; reasonCode?: string };
    };
    assert.equal(thirdPartyDenyJson.error.code, "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");
    assert.equal(thirdPartyDenyJson.error.reasonCode, "AGY_THIRD_PARTY_MODEL_LOCKED");

    // 4. Chief v5: Owner QQ remote personal-AGY Gemini request dispatches directly (HTTP 200, no simulated draft hijack)
    const qqDirectRes = await fetch(`${ready.httpUrl}/v1/dispatch/thread`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        taskId: "qq-agy-draft-001",
        prompt: "请用个人版 Antigravity 重新设计工作台侧边栏",
        workspacePath: repoDir,
        worktreePath: join(repoDir, ".worktree-qq-draft"),
        callerKind: "secretary_qq",
        provider: "antigravity",
        explicitAntigravityRequested: true,
        memoryContextSummary: "[workspace/prismux] 液态玻璃四区透明度规范",
        replyChannel: { kind: "qq", targetId: "10001" },
      }),
    });
    assert.equal(qqDirectRes.status, 200);
    const qqDirectJson = (await qqDirectRes.json()) as {
      ok: boolean;
      queuedForRenderer: boolean;
      envelope: PrismuxDispatchEnvelope;
    };
    assert.equal(qqDirectJson.ok, true);
    assert.equal(qqDirectJson.envelope.mode, "send");
    assert.equal(qqDirectJson.envelope.status, "queued");
    assert.equal(qqDirectJson.envelope.requiresHumanConfirmation, false);

    // 5. Connect SSE client -> immediately receives `connected` + flushed queued `dispatch_thread`!
    const sse = await openSseClient(
      `${ready.httpUrl}/v1/dispatch/events?token=${encodeURIComponent(token)}`,
      {},
    );
    cleanups.push(() => sse.close());

    await sse.waitForEvent((e) => e.event === "connected");
    const flushedEvt = await sse.waitForEvent(
      (e) =>
        e.event === "dispatch_thread" &&
        (e.data as PrismuxDispatchEnvelope).taskId === "qq-agy-draft-001",
    );
    const flushedEnvelope = flushedEvt.data as PrismuxDispatchEnvelope;
    assert.equal(flushedEnvelope.mode, "send");
    assert.equal(flushedEnvelope.status, "dispatched");

    // 6. GET /v1/dispatch/tasks lists the dispatched task
    const tasksRes = await fetch(`${ready.httpUrl}/v1/dispatch/tasks`, { headers: authHeaders });
    assert.equal(tasksRes.status, 200);
    const tasksJson = (await tasksRes.json()) as {
      ok: boolean;
      total: number;
      tasks: PrismuxDispatchEnvelope[];
    };
    assert.ok(tasksJson.total >= 1);
    assert.ok(tasksJson.tasks.some((t) => t.taskId === "qq-agy-draft-001"));

    // 7. Explicit stageDraftTask still enforces human-only confirmation guard at hub level
    const stagedManually = daemon.dispatchHub.stageDraftTask({
      taskId: "manual-stage-001",
      prompt: "Manual confirm check",
      workspacePath: repoDir,
      provider: "antigravity",
      modelId: "gemini-3-flash",
      reasoningEffort: "default",
      callerKind: "secretary_qq",
      confirmationReason: "test",
    });
    assert.equal(stagedManually.status, "awaiting_human_confirmation");
    const badConfirmRes = await fetch(`${ready.httpUrl}/v1/dispatch/manual-stage-001/confirm`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmedBy: "secretary_qq" }),
    });
    assert.equal(badConfirmRes.status, 403);
    const badConfirmJson = (await badConfirmRes.json()) as {
      error: { code: string };
    };
    assert.equal(badConfirmJson.error.code, "AGY_HUMAN_CONFIRMATION_REQUIRED");

    const okConfirmRes = await fetch(`${ready.httpUrl}/v1/dispatch/manual-stage-001/confirm`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmedBy: "human_desktop" }),
    });
    assert.equal(okConfirmRes.status, 200);
    const okConfirmJson = (await okConfirmRes.json()) as {
      ok: boolean;
      envelope: PrismuxDispatchEnvelope;
    };
    assert.equal(okConfirmJson.envelope.status, "confirmed_sent");
    assert.equal(okConfirmJson.envelope.mode, "send");
    assert.equal(okConfirmJson.envelope.confirmedBy, "human_desktop");

    const confirmedEvt = await sse.waitForEvent(
      (e) =>
        e.event === "dispatch_confirmed" &&
        (e.data as PrismuxDispatchEnvelope).taskId === "manual-stage-001",
    );
    assert.equal((confirmedEvt.data as PrismuxDispatchEnvelope).status, "confirmed_sent");

    // 9. Stage another draft and cancel it via POST /v1/dispatch/:taskId/cancel
    await fetch(`${ready.httpUrl}/v1/dispatch/thread`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        taskId: "qq-agy-draft-cancel",
        prompt: "用 AGY 试试看",
        workspacePath: repoDir,
        callerKind: "secretary_gmail",
        provider: "antigravity",
      }),
    });
    const cancelRes = await fetch(`${ready.httpUrl}/v1/dispatch/qq-agy-draft-cancel/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "主人已取消" }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelledEvt = await sse.waitForEvent(
      (e) =>
        e.event === "dispatch_cancelled" &&
        (e.data as PrismuxDispatchEnvelope).taskId === "qq-agy-draft-cancel",
    );
    assert.equal((cancelledEvt.data as PrismuxDispatchEnvelope).status, "cancelled");

    // 10. Automated coding task (non-AGY) -> immediate send without hardcoded gpt-6.2-* + complete via ArtifactResultBackdoor
    const completedPayloads: string[] = [];
    daemon.dispatchHub.onTaskCompleted((payload) => {
      completedPayloads.push(payload.directReplyText);
    });

    mkdirSync(join(dataDir, "userdata"), { recursive: true });
    writeFileSync(
      join(dataDir, "userdata", "settings.json"),
      JSON.stringify({
        defaultModelSelection: { instanceId: "codex", model: "configured-codex-model" },
      }),
      "utf8",
    );

    const autoRes = await fetch(`${ready.httpUrl}/v1/dispatch/thread`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        taskId: "auto-codex-hard-1",
        prompt: "Fix concurrency deadlock in worker queue",
        workspacePath: repoDir,
        callerKind: "secretary_qq",
        taskCategory: "backend_hard",
        replyChannel: { kind: "qq", targetId: "10001" },
      }),
    });
    assert.equal(autoRes.status, 200);
    const autoJson = (await autoRes.json()) as {
      envelope: PrismuxDispatchEnvelope;
    };
    assert.equal(autoJson.envelope.provider, "codex");
    assert.equal(autoJson.envelope.modelId, "configured-codex-model");
    assert.equal(autoJson.envelope.reasoningEffort, "high");
    assert.equal(autoJson.envelope.mode, "send");

    // Trying to complete with auto-callback targeting personal AGY MUST fail with HTTP 403!
    const badCompleteRes = await fetch(`${ready.httpUrl}/v1/dispatch/auto-codex-hard-1/complete`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        finalAssistantText: "Fixed deadlock",
        callbackTargetProvider: "antigravity",
      }),
    });
    assert.equal(badCompleteRes.status, 403);

    // Normal completion extracts real git diff & fires direct reply callback
    writeFileSync(
      join(repoDir, "app.mjs"),
      "export function greet(name) {\n  return `safe ${name}`;\n}\n",
      "utf8",
    );
    const completeRes = await fetch(`${ready.httpUrl}/v1/dispatch/auto-codex-hard-1/complete`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        threadId: "thread-codex-1",
        finalAssistantText: "已修复并发死锁问题，并通过回归验证。",
        testPassed: true,
      }),
    });
    assert.equal(completeRes.status, 200);
    const completeJson = (await completeRes.json()) as {
      ok: boolean;
      artifact: {
        diffStats: { filesChanged: number; insertions: number; deletions: number };
        modifiedFiles: string[];
        plainLanguageSummary: string;
      };
      directReplyText: string;
    };
    assert.equal(completeJson.ok, true);
    assert.equal(completeJson.artifact.diffStats.filesChanged, 1);
    assert.ok(completeJson.artifact.modifiedFiles.includes("app.mjs"));
    assert.match(completeJson.directReplyText, /任务完工直达回执/);
    assert.equal(completedPayloads.length, 1);

    await sse.waitForEvent(
      (e) =>
        e.event === "dispatch_completed" &&
        (e.data as PrismuxDispatchEnvelope).taskId === "auto-codex-hard-1",
    );
  });

  test("DesktopIpcDispatchHub triggers headless fallback ONLY for non-AGY auto tasks when no renderer is connected", async () => {
    const dataDir = makeTempDir("pmx-headless-hub-");
    const emptyHome = makeTempDir("pmx-headless-home-");
    const policyStore = new AntigravityPolicyStore({ dataDir });
    const policyGuard = new AntigravityPolicyGuard(policyStore);
    const executedHeadless: string[] = [];

    const hub = new DesktopIpcDispatchHub({
      dataDir,
      router: new TaskDispatchRouter({ dataDir, homeDir: emptyHome, env: {} }),
      policyGuard,
      headlessExecutor: (env) => {
        executedHeadless.push(`${env.taskId}:${env.provider}:${env.modelId}`);
      },
    });

    // Non-AGY auto task runs headless fallback with clean "default" sentinel when zero models registered
    const r1 = await hub.dispatchThread({
      taskId: "headless-codex-1",
      prompt: "Implement unit tests for parser",
      workspacePath: dataDir,
      callerKind: "secretary_qq",
      taskCategory: "backend_standard",
    });
    assert.equal(r1.envelope.status, "running");
    assert.deepEqual(executedHeadless, ["headless-codex-1:codex:default"]);

    // Chief v5: remote owner personal-AGY with Gemini runs directly (legacy draft-staging removed)
    policyStore.updateWaiver({ requireDesktopConfirmationForRemoteAgy: true });
    const r2 = await hub.dispatchThread({
      taskId: "headless-agy-direct",
      prompt: "请用 AGY 帮我设计页面",
      workspacePath: dataDir,
      callerKind: "secretary_qq",
      provider: "antigravity",
    });
    assert.equal(r2.envelope.status, "running");
    assert.equal(r2.envelope.mode, "send");
    assert.equal(executedHeadless.length, 2);
  });

  test("DesktopIpcDispatchHub ignores caller-forged probeSnapshot and ownerVerified (daemon-owned auth facts)", async () => {
    const dataDir = makeTempDir("pmx-forged-probe-");
    const emptyHome = makeTempDir("pmx-forged-probe-home-");
    const policyStore = new AntigravityPolicyStore({ dataDir });
    const policyGuard = new AntigravityPolicyGuard(policyStore);
    const hub = new DesktopIpcDispatchHub({
      dataDir,
      router: new TaskDispatchRouter({ dataDir, homeDir: emptyHome, env: {} }),
      policyGuard,
    });

    // Forged snapshot claims `api_or_custom` (zero-waiver pass-through) and the caller
    // asserts `ownerVerified: true`. Neither may short-circuit the daemon's own probe:
    // personal AGY + third-party model must stay locked under the unsigned waiver.
    await assert.rejects(
      hub.dispatchThread({
        taskId: "forged-probe-agy-third-party",
        prompt: "use claude inside agy",
        workspacePath: dataDir,
        callerKind: "secretary_qq",
        provider: "antigravity",
        modelId: "claude-opus-5-5-thinking",
        callerScope: "owner_chief",
        ownerVerified: true,
        probeSnapshot: {
          providerId: "antigravity",
          authMode: "api_or_custom",
          authSource: "ccs_or_magpie",
          authLabel: "CCS / Magpie",
          endpoint: "https://ccs.local/v1",
        },
      }),
      (error: unknown) =>
        error instanceof AntigravityGuardDeniedError &&
        error.reasonCode === "AGY_THIRD_PARTY_MODEL_LOCKED",
    );
  });

  test("OvernightFactory v3: skips heavy Oracle second-review by default, hard-refuses unattended AGY, and stages interactive Gmail AGY requests as Draft-Only", async () => {
    const rootDir = makeTempDir("pmx-v3-overnight-");
    const emptyHome = makeTempDir("pmx-v3-overnight-home-");
    const repoDir = initTempGitRepo(rootDir, "v3-factory-repo");
    const policyStore = new AntigravityPolicyStore({ dataDir: rootDir });
    const policyGuard = new AntigravityPolicyGuard(policyStore);
    const isolatedRouter = new TaskDispatchRouter({
      dataDir: rootDir,
      homeDir: emptyHome,
      env: {},
    });
    const dispatchHub = new DesktopIpcDispatchHub({
      dataDir: rootDir,
      router: isolatedRouter,
      policyGuard,
    });

    const memoryStore = new SqliteMemoryStore({
      dbPath: join(rootDir, "data", "memory.db"),
      machineId: "test-pc",
      embeddingDimensions: 768,
      enableWal: true,
    });
    await memoryStore.initialize();
    cleanups.push(() => memoryStore.close());
    await memoryStore.upsert({
      namespace: "workspace/v3-factory-repo",
      kind: "fact",
      title: "Frontend Liquid Glass Tokens",
      content: "Keep contrast >= 4.5:1 across all frosted glass banners.",
      machineId: "test-pc",
    });

    const sentEmails: OutboundMailPayload[] = [];
    const mailer = {
      async send(payload: OutboundMailPayload): Promise<OutboundMailReceipt> {
        sentEmails.push(payload);
        return {
          messageId: `<v3-mail-${sentEmails.length}@prismux.local>`,
          acceptedAt: Date.now(),
          provider: "mock-gmail",
        };
      },
    };

    let codingRunCount = 0;
    const factory = new OvernightFactory({
      memoryStore,
      policyGuard,
      dispatchRouter: isolatedRouter,
      dispatchHub,
      outboundMailer: mailer,
      worktreeBaseDir: join(rootDir, "wt"),
      cleanupWorktree: true,
      secretaryBrain: "gemini-api",
      defaultRepoTarget: {
        repoPath: repoDir,
        repoSlug: "v3-factory-repo",
        workspaceNamespace: "workspace/v3-factory-repo",
        testCommand: `"${process.execPath}" -e "process.exit(0)"`,
      },
      codingExecutor: async (ctx) => {
        codingRunCount += 1;
        await ctx.tools.writeFile(
          "app.mjs",
          "export function greet(name) {\n  return `welcome ${name}`;\n}\n",
        );
        return { summary: "更新 greet() 问候文案为 welcome" };
      },
    });

    // 1. Default non-AGY run: skips heavy Oracle second review, populates ArtifactResultBackdoor straight to HTML mail
    const autoResult = await factory.runEmailPipeline({
      messageId: "<v3-auto-1@gmail.com>",
      from: "Owner <owner@gmail.com>",
      to: ["owner+factory@gmail.com"],
      subject: "#factory Update greet message",
      textBody: "Please update greet() to return welcome.",
    });
    assert.equal(autoResult.status, "completed");
    assert.equal(autoResult.oracleReviewSkipped, true);
    assert.equal(autoResult.threadId, autoResult.codingThreadId);
    assert.equal(autoResult.routedProvider, "codex");
    assert.equal(autoResult.routedModelId, "default");
    assert.equal(autoResult.secretaryBrain, "gemini-api");
    assert.ok(autoResult.artifact !== undefined);
    assert.equal(autoResult.artifact?.diffStats.filesChanged, 1);
    assert.equal(codingRunCount, 1);
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0]!.html, /ArtifactResultBackdoor 直出/);

    // 2. OvernightFactory targeting personal AGY with bundled third-party model -> HARD-REFUSED (403 AGY_THIRD_PARTY_MODEL_LOCKED)
    await assert.rejects(
      () =>
        factory.runEmailPipeline(
          {
            messageId: "<v3-unattended-agy-claude@gmail.com>",
            from: "Owner <owner@gmail.com>",
            to: ["owner+factory@gmail.com"],
            subject: "#factory Run overnight refactor with Claude via AGY",
            textBody: "Refactor everything automatically.",
          },
          {
            callerKind: "overnight_factory",
            agentProvider: "antigravity",
            agentModel: "claude-opus-5-5-thinking",
          },
        ),
      (err: unknown) =>
        err instanceof AntigravityGuardDeniedError &&
        err.statusCode === 403 &&
        err.code === "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED" &&
        err.reasonCode === "AGY_THIRD_PARTY_MODEL_LOCKED",
    );
    assert.equal(codingRunCount, 1);

    // 3. Chief v5: Owner Gmail (`secretary_gmail`) requesting personal AGY Gemini executes directly
    //    via official agy + worktree without staging simulated drafts!
    policyStore.updateWaiver({ requireDesktopConfirmationForRemoteAgy: true });
    const directGmailResult = await factory.runEmailPipeline(
      {
        messageId: "<v3-gmail-agy-direct@gmail.com>",
        from: "Owner <owner@gmail.com>",
        to: ["owner+factory@gmail.com"],
        subject: "#factory 请用个人版 Antigravity 优化 Liquid Glass 横幅",
        textBody: "帮我用个人版 Antigravity 调整 Liquid Glass 对比度。",
      },
      { callerKind: "secretary_gmail" },
    );
    assert.equal(directGmailResult.status, "completed");
    assert.equal(Boolean(directGmailResult.requiresHumanConfirmation), false);
    assert.equal(codingRunCount, 2);
    assert.equal(sentEmails.length, 2);

    // 4. OvernightRouteService allows personal AGY + Gemini, rejects bundled third-party Claude model (403 AGY_THIRD_PARTY_MODEL_LOCKED)
    //    and rejects wildcard sender rules (*@team.dev) with AGY (403 AGY_MULTI_USER_FORBIDDEN)
    const routeService = new OvernightRouteService({
      dataDir: rootDir,
      policyGuard,
      dispatchHub,
    });
    assert.equal(routeService.getConfig().strategy.oracleReviewEnabled, false);
    await assert.rejects(
      () =>
        routeService.updateConfig(
          { strategy: { agentProvider: "antigravity", agentModel: "claude-opus-5-5-thinking" } },
          "owner_chief",
        ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; statusCode?: number }).code === "AGY_THIRD_PARTY_MODEL_LOCKED" &&
        (err as { statusCode?: number }).statusCode === 403,
    );
    await assert.rejects(
      () =>
        routeService.updateConfig(
          { strategy: { agentProvider: "antigravity", allowedSenders: ["*@team.dev"] } },
          "owner_chief",
        ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; statusCode?: number }).code === "AGY_MULTI_USER_FORBIDDEN" &&
        (err as { statusCode?: number }).statusCode === 403,
    );
    routeService.stop();
  });
});
