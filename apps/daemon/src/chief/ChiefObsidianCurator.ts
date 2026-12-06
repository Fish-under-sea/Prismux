import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  buildObsidianCurationPrompt,
  parseAgentCurationJson,
  type ObsidianAgentCurator,
} from "@prismux/memory-core";
import {
  BRAND,
  CANONICAL_PROVIDER_DISPLAY_NAMES,
  DEFAULT_APP_VERSION,
  DEFAULT_CHIEF_SECRETARY_NAME,
  isAntigravityProvider,
  normalizeChiefProviderKind,
  type ChiefProviderKind,
} from "@prismux/protocol";
import { sanitizeChildEnv } from "../core/CoreServerSupervisor.js";
import type { AntigravityPolicyGuard } from "../security/AntigravityPolicyGuard.js";
import {
  findPackagedAntigravityCli,
  findPackagedDshDesktopCliAsync,
  getDefaultCliExtraDirs,
} from "../system/CliBinaryDiscovery.js";
import {
  buildSafeCliSpawnSpec,
  decodeWindowsProcessOutput,
  findExecutableOnPath,
} from "../system/WindowsEnvRefresh.js";
import type { ChiefSessionManager } from "./ChiefSessionManager.js";
import type { ChiefThreadManager } from "./ChiefThreadManager.js";

export interface ObsidianCuratorInvocation {
  readonly mode: "cli-stdin" | "acp-single-turn";
  readonly provider?: ChiefProviderKind;
  readonly policyApproved?: boolean;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly stdinPrompt?: string;
  readonly acpPrompt?: string;
  /** Optional concise prompt sent when ACP `session/resume` or `session/load` succeeds (maximizes KV cache hit). */
  readonly resumePrompt?: string;
  /** Optional provider ACP session ID to resume/load before falling back to `session/new`. */
  readonly resumeSessionId?: string;
  readonly model?: string;
  readonly envOverrides?: Record<string, string | undefined>;
  readonly cwd?: string;
  readonly label: string;
}

export interface CuratorRunOutcome {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  readonly exitCode?: number | null;
  readonly providerSessionId?: string | null;
  readonly resumed?: boolean;
}

export interface CreateChiefObsidianAgentCuratorOptions {
  readonly chiefManager?: ChiefThreadManager;
  readonly sessionManager?: ChiefSessionManager;
  readonly policyGuard?: AntigravityPolicyGuard;
  readonly enableLocalCli?: boolean;
  /** Optional dependency overrides for deterministic unit testing. */
  readonly resolveInvocation?: (input: {
    provider: ChiefProviderKind;
    prompt: string;
    model?: string;
    cwd: string;
  }) => Promise<ObsidianCuratorInvocation | { readonly unsupportedReason: string }>;
  readonly runCli?: (
    invocation: ObsidianCuratorInvocation,
    signal: AbortSignal,
  ) => Promise<CuratorRunOutcome>;
  readonly runAcp?: (
    invocation: ObsidianCuratorInvocation,
    signal: AbortSignal,
  ) => Promise<CuratorRunOutcome>;
}

const MAX_CAPTURED_OUTPUT_BYTES = 512 * 1024;
const MAX_CAPTURED_STDERR_BYTES = 8 * 1024;
const SAFE_CUSTOM_BINARY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function formatProviderDisplay(provider: ChiefProviderKind): string {
  switch (provider) {
    case "claude-code":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.claudeAgent;
    case "codex":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.codex;
    case "antigravity":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity;
    case "gemini":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.gemini;
    case "opencode":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.opencode;
    case "cursor":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.cursor;
    case "dsh":
      return "DSH";
    case "pi":
      return CANONICAL_PROVIDER_DISPLAY_NAMES.pi;
    case "acp":
      return "ACP";
    default:
      return provider;
  }
}

export function isSupportedObsidianCurationProvider(provider: ChiefProviderKind): boolean {
  return (
    provider === "claude-code" ||
    provider === "codex" ||
    provider === "gemini" ||
    provider === "opencode" ||
    provider === "dsh" ||
    provider === "antigravity" ||
    provider === "pi"
  );
}

function readJsonStringFieldSafe(filePath: string, field: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)[field];
      if (typeof value === "string" && value.trim().length > 0 && existsSync(value.trim())) {
        return value.trim();
      }
    }
  } catch {
    // Ignore malformed locator files
  }
  return undefined;
}

export function resolveDshHomeDirForCurator(
  env: Record<string, string | undefined>,
  homeDirOverride?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const explicit = env["DSH_HOME"]?.trim();
  if (explicit && existsSync(explicit)) {
    return explicit;
  }
  const home = homeDirOverride ?? homedir();
  const dotDsh = join(home, ".dsh");
  const configBaseDir =
    platform === "win32"
      ? env["APPDATA"]?.trim() || join(home, "AppData", "Roaming")
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : env["XDG_CONFIG_HOME"]?.trim() || join(home, ".config");

  const nextFolders = ["DSH NEXT", "DSH Desktop Beta", "DeepSeek Harness", "DSH"];
  for (const folder of nextFolders) {
    const loc1 = readJsonStringFieldSafe(
      join(configBaseDir, folder, "home", "desktop-next-location.json"),
      "home",
    );
    if (loc1) return loc1;
    const loc2 = readJsonStringFieldSafe(
      join(configBaseDir, folder, "home", "desktop-next-last-home.json"),
      "home",
    );
    if (loc2) return loc2;
  }
  for (const folder of ["DSH Desktop", "dsh-desktop"]) {
    const stable = readJsonStringFieldSafe(
      join(configBaseDir, folder, "data-directory", "state.json"),
      "activeHome",
    );
    if (stable) return stable;
  }
  const nextEnvHome = env["DSH_DESKTOP_NEXT_HOME"]?.trim();
  if (nextEnvHome && existsSync(nextEnvHome)) {
    return nextEnvHome;
  }
  if (existsSync(dotDsh)) {
    return dotDsh;
  }
  return undefined;
}

function summarizeErrorDetail(raw: string): string {
  const firstMeaningful = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstMeaningful) {
    return "";
  }
  return firstMeaningful.length > 160 ? `${firstMeaningful.slice(0, 157)}...` : firstMeaningful;
}

function killChildTreeSafe(child: ChildProcess): void {
  try {
    child.stdin?.destroy();
  } catch {
    // ignore stream destroy error
  }
  try {
    if (!child.killed && child.exitCode === null) {
      child.kill();
    }
  } catch {
    // ignore kill error
  }
}

function attachSafePipeErrorGuards(child: ChildProcess): void {
  child.stdin?.on("error", () => {
    // Prevent unhandled asynchronous EPIPE / ERR_STREAM_DESTROYED from crashing the daemon.
  });
  child.stdout?.on("error", () => {
    // Ignore transient pipe read errors on child exit.
  });
  child.stderr?.on("error", () => {
    // Ignore transient pipe read errors on child exit.
  });
}

export function applyExplicitEnvOverrides(
  baseEnv: Record<string, string>,
  envOverrides?: Record<string, string | undefined>,
): Record<string, string> {
  const merged = { ...baseEnv };
  if (envOverrides) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  merged["NO_COLOR"] = "1";
  merged["FORCE_COLOR"] = "0";
  return merged;
}

function buildCuratorChildEnv(
  envOverrides?: Record<string, string | undefined>,
): Record<string, string> {
  return applyExplicitEnvOverrides(sanitizeChildEnv(process.env), envOverrides);
}

/**
 * Resolves the concrete CLI or headless ACP invocation for any compatible Chief provider,
 * using `CliBinaryDiscovery` and `findExecutableOnPath` instead of hardcoded `.cmd` assumptions.
 */
export async function resolveObsidianCuratorInvocation(input: {
  readonly provider: ChiefProviderKind;
  readonly prompt: string;
  readonly model?: string;
  readonly cwd: string;
}): Promise<ObsidianCuratorInvocation | { readonly unsupportedReason: string }> {
  const extraDirs = getDefaultCliExtraDirs();
  const display = formatProviderDisplay(input.provider);
  const model = input.model?.trim() || undefined;

  switch (input.provider) {
    case "claude-code": {
      const exe = findExecutableOnPath(["claude"], { extraDirs });
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到 ${display} CLI（claude），已自动降级为本地结构化语义提炼。`,
        };
      }
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: [
          "-p",
          "--output-format",
          "text",
          "--no-session-persistence",
          ...(model ? ["--model", model] : []),
        ],
        stdinPrompt: input.prompt,
        cwd: input.cwd,
        label: display,
      };
    }

    case "codex": {
      const exe = findExecutableOnPath(["codex"], { extraDirs });
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到 ${display} CLI（codex），已自动降级为本地结构化语义提炼。`,
        };
      }
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: ["exec", "--skip-git-repo-check", ...(model ? ["-m", model] : []), "-"],
        stdinPrompt: input.prompt,
        cwd: input.cwd,
        label: display,
      };
    }

    case "gemini": {
      const exe = findExecutableOnPath(["gemini"], { extraDirs });
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到 ${display} CLI（gemini），已自动降级为本地结构化语义提炼。`,
        };
      }
      // Pass large vault prompt via stdin to avoid Windows 8191-character CLI argv limits.
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: [
          ...(model ? ["-m", model] : []),
          "-p",
          "请严格按标准输入中的 Obsidian 笔记摘要完成整理，并仅输出符合要求的 JSON 数组。",
        ],
        stdinPrompt: input.prompt,
        cwd: input.cwd,
        label: display,
      };
    }

    case "opencode": {
      const exe = findExecutableOnPath(["opencode"], { extraDirs });
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到 ${display} CLI（opencode），已自动降级为本地结构化语义提炼。`,
        };
      }
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: [
          "run",
          ...(model ? ["--model", model] : []),
          "请严格按标准输入中的 Obsidian 笔记摘要完成整理，并仅输出符合要求的 JSON 数组。",
        ],
        stdinPrompt: input.prompt,
        cwd: input.cwd,
        label: display,
      };
    }

    case "pi": {
      const exe = findExecutableOnPath(["pi"], { extraDirs });
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到 ${display} CLI（pi），已自动降级为本地结构化语义提炼。`,
        };
      }
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: ["-p", ...(model ? ["--model", model] : [])],
        stdinPrompt: input.prompt,
        cwd: input.cwd,
        label: display,
      };
    }

    case "dsh": {
      const standalone = findExecutableOnPath(["dsh"], { extraDirs });
      const dshHome = resolveDshHomeDirForCurator(process.env);
      if (standalone) {
        return {
          mode: "acp-single-turn",
          executablePath: standalone,
          args: ["acp"],
          acpPrompt: input.prompt,
          ...(model ? { model } : {}),
          envOverrides: {
            DSH_DESKTOP_DEFAULT_PROFILE: undefined,
            ...(dshHome ? { DSH_HOME: dshHome } : {}),
          },
          cwd: input.cwd,
          label: display,
        };
      }
      const packaged = await findPackagedDshDesktopCliAsync();
      if (packaged) {
        return {
          mode: "acp-single-turn",
          executablePath: packaged.executablePath,
          args: ["--expose-internals", packaged.bootstrapPath, "acp"],
          acpPrompt: input.prompt,
          ...(model ? { model } : {}),
          envOverrides: {
            ELECTRON_RUN_AS_NODE: "1",
            DSH_DESKTOP_DEFAULT_PROFILE: undefined,
            ...(dshHome ? { DSH_HOME: dshHome } : {}),
          },
          cwd: input.cwd,
          label: display,
        };
      }
      return {
        unsupportedReason: `未在本机检测到 ${display}（DeepSeek Harness）客户端或 CLI，已自动降级为本地结构化语义提炼。`,
      };
    }

    case "antigravity": {
      // Strictly official `agy acp` binary; Obsidian curation is user-triggered only (never cron/unattended).
      const exe = findExecutableOnPath(["agy"], { extraDirs }) ?? findPackagedAntigravityCli();
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到官方 ${display} CLI（agy），已自动降级为本地结构化语义提炼。`,
        };
      }
      return {
        mode: "acp-single-turn",
        provider: "antigravity",
        executablePath: exe,
        args: ["acp"],
        acpPrompt: input.prompt,
        ...(model ? { model } : {}),
        cwd: input.cwd,
        label: display,
      };
    }

    case "cursor":
      return {
        unsupportedReason: `当前主秘书引擎 ${display} 暂不支持无头离线策展通道，已自动降级为本地结构化语义提炼。`,
      };

    default: {
      // Generic / custom ACP provider fallback: if a matching binary exists on PATH, try headless `acp`.
      if (SAFE_CUSTOM_BINARY_RE.test(input.provider)) {
        const exe = findExecutableOnPath([input.provider], { extraDirs });
        if (exe) {
          return {
            mode: "acp-single-turn",
            executablePath: exe,
            args: ["acp"],
            acpPrompt: input.prompt,
            ...(model ? { model } : {}),
            cwd: input.cwd,
            label: display,
          };
        }
      }
      return {
        unsupportedReason: `当前主秘书引擎 ${display} 暂未检测到可用的离线 CLI/ACP 策展通道，已自动降级为本地结构化语义提炼。`,
      };
    }
  }
}

/**
 * Spawns a headless CLI safely with EPIPE-proof stdio guards and stdin prompt delivery.
 * Never throws unhandled stream errors even if the child exits immediately.
 */
export function runSafeCliCapture(
  invocation: ObsidianCuratorInvocation,
  signal: AbortSignal,
): Promise<CuratorRunOutcome> {
  return new Promise((resolveOutcome) => {
    if (signal.aborted) {
      resolveOutcome({ ok: false, error: "已超时中止" });
      return;
    }

    let settled = false;
    const finish = (outcome: CuratorRunOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolveOutcome(outcome);
    };

    const childEnv = buildCuratorChildEnv(invocation.envOverrides);
    const spec = buildSafeCliSpawnSpec(invocation.executablePath, invocation.args, {
      env: childEnv,
    });
    // Re-apply explicit overrides (e.g. ELECTRON_RUN_AS_NODE=1 for packaged DSH Electron-as-Node CLI)
    // because buildSafeCliSpawnSpec sanitizes host Electron vars by default.
    const spawnEnv = applyExplicitEnvOverrides(spec.env, invocation.envOverrides);

    let child: ChildProcess;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: invocation.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
    } catch (error: unknown) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    // CRITICAL: attach error listeners BEFORE any write/end to prevent unhandled EPIPE daemon crashes.
    attachSafePipeErrorGuards(child);

    const onAbort = () => {
      killChildTreeSafe(child);
      finish({ ok: false, error: "策展执行超时" });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_CAPTURED_OUTPUT_BYTES) {
        stdout += decodeWindowsProcessOutput(chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_CAPTURED_STDERR_BYTES) {
        stderr += decodeWindowsProcessOutput(chunk);
      }
    });

    child.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });

    child.on("close", (code) => {
      if (code !== 0) {
        const detail = summarizeErrorDetail(stderr) || summarizeErrorDetail(stdout);
        finish({
          ok: false,
          exitCode: code,
          error: detail ? `退出码 ${code ?? "null"}：${detail}` : `退出码 ${code ?? "null"}`,
        });
        return;
      }
      if (stdout.trim().length === 0) {
        const detail = summarizeErrorDetail(stderr);
        finish({
          ok: false,
          exitCode: 0,
          error: detail ? `返回空输出：${detail}` : "返回空输出",
        });
        return;
      }
      finish({ ok: true, exitCode: 0, output: stdout });
    });

    try {
      const stdinPrompt = invocation.stdinPrompt ?? "";
      if (stdinPrompt.length > 0 && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(stdinPrompt, "utf8");
      }
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Synchronous write error ignored; close/error handlers settle cleanly.
    }
  });
}

function extractAcpUpdateText(params: unknown): string {
  if (!params || typeof params !== "object") return "";
  const record = params as Record<string, unknown>;
  const update = record["update"];
  if (!update || typeof update !== "object") return "";
  const u = update as Record<string, unknown>;
  if (u["sessionUpdate"] !== "agent_message_chunk") return "";
  const content = u["content"];
  if (content && typeof content === "object") {
    const c = content as Record<string, unknown>;
    if (c["type"] === "text" && typeof c["text"] === "string") {
      return c["text"];
    }
  }
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (p["type"] === "text" && typeof p["text"] === "string") {
          out += p["text"];
        }
      }
    }
    return out;
  }
  return "";
}

/**
 * Lightweight single-turn headless ACP JSON-RPC 2.0 stdio client:
 * `initialize -> session/new -> (optional session/set_model) -> session/prompt`.
 * Zero argv length limits, denies tool permission prompts, and guarantees EPIPE-safe cleanup.
 */
export function runHeadlessAcpSingleTurn(
  invocation: ObsidianCuratorInvocation,
  signal: AbortSignal,
): Promise<CuratorRunOutcome> {
  return new Promise((resolveOutcome) => {
    if (signal.aborted) {
      resolveOutcome({ ok: false, error: "已超时中止" });
      return;
    }

    // Defense-in-depth: never spawn headless personal Antigravity (`agy acp`)
    // without an explicit policy-approved token from `AntigravityPolicyGuard`.
    if (
      invocation.policyApproved !== true &&
      ((invocation.provider !== undefined && isAntigravityProvider(invocation.provider)) ||
        isAntigravityProvider(invocation.label))
    ) {
      resolveOutcome({
        ok: false,
        error:
          "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED: 无头启动 Antigravity（agy acp）必须先通过订阅编排策略守卫放行。",
      });
      return;
    }

    let settled = false;
    let child: ChildProcess | undefined;
    const finish = (outcome: CuratorRunOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (child) {
        killChildTreeSafe(child);
      }
      resolveOutcome(outcome);
    };

    const childEnv = buildCuratorChildEnv(invocation.envOverrides);
    const spec = buildSafeCliSpawnSpec(invocation.executablePath, invocation.args, {
      env: childEnv,
    });
    // Re-apply explicit overrides (e.g. ELECTRON_RUN_AS_NODE=1 for packaged DSH Desktop CLI)
    // after buildSafeCliSpawnSpec strips inherited host Electron variables.
    const spawnEnv = applyExplicitEnvOverrides(spec.env, invocation.envOverrides);

    try {
      child = spawn(spec.file, spec.args, {
        cwd: invocation.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
    } catch (error: unknown) {
      finish({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    attachSafePipeErrorGuards(child);

    const onAbort = () => {
      finish({ ok: false, error: "ACP 策展执行超时" });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const sendRpc = (payload: Record<string, unknown>): boolean => {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return false;
      }
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
        return true;
      } catch {
        return false;
      }
    };

    const INIT_ID = 1;
    const RESUME_SESSION_ID = 20;
    const NEW_SESSION_ID = 2;
    const SET_MODEL_ID = 3;
    const PROMPT_ID = 4;

    let sessionId: string | null = null;
    let usedResume = false;
    let ignoringLoadReplay = false;
    let lineBuffer = "";
    let collectedText = "";
    let stderr = "";

    const requestNewSession = () => {
      usedResume = false;
      ignoringLoadReplay = false;
      const sent = sendRpc({
        jsonrpc: "2.0",
        id: NEW_SESSION_ID,
        method: "session/new",
        params: {
          cwd: invocation.cwd ?? process.cwd(),
          mcpServers: [],
        },
      });
      if (!sent) {
        finish({ ok: false, error: "ACP session/new 写入失败" });
      }
    };

    const dispatchPrompt = () => {
      if (!sessionId) {
        finish({ ok: false, error: "ACP 会话创建未返回 sessionId" });
        return;
      }
      ignoringLoadReplay = false;
      const promptText =
        usedResume &&
        typeof invocation.resumePrompt === "string" &&
        invocation.resumePrompt.length > 0
          ? invocation.resumePrompt
          : (invocation.acpPrompt ?? "");
      const sent = sendRpc({
        jsonrpc: "2.0",
        id: PROMPT_ID,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: promptText }],
        },
      });
      if (!sent) {
        finish({ ok: false, error: "ACP 写入 prompt 失败（进程已提前退出）" });
      }
    };

    const proceedWithSession = (sid: string) => {
      sessionId = sid;
      if (invocation.model) {
        const sent = sendRpc({
          jsonrpc: "2.0",
          id: SET_MODEL_ID,
          method: "session/set_model",
          params: { sessionId: sid, modelId: invocation.model },
        });
        if (!sent) {
          dispatchPrompt();
        }
      } else {
        dispatchPrompt();
      }
    };

    const handleRpcMessage = (msg: Record<string, unknown>) => {
      // Handle incoming agent notifications (`session/update`).
      if (typeof msg["method"] === "string" && msg["id"] === undefined) {
        if (msg["method"] === "session/update" && !ignoringLoadReplay) {
          const chunk = extractAcpUpdateText(msg["params"]);
          if (chunk.length > 0 && collectedText.length < MAX_CAPTURED_OUTPUT_BYTES) {
            collectedText += chunk;
          }
        }
        return;
      }

      // Handle server-to-client requests cleanly (reject permission prompts since curation is pure text).
      if (typeof msg["method"] === "string" && msg["id"] !== undefined) {
        if (msg["method"] === "session/request_permission") {
          sendRpc({
            jsonrpc: "2.0",
            id: msg["id"],
            result: { outcome: { outcome: "cancelled" } },
          });
        } else {
          sendRpc({
            jsonrpc: "2.0",
            id: msg["id"],
            error: { code: -32601, message: "Method not supported in headless curation mode" },
          });
        }
        return;
      }

      const id = msg["id"];
      const rpcError = msg["error"] as { message?: unknown } | undefined;
      const result = msg["result"] as Record<string, unknown> | undefined;

      if (id === INIT_ID) {
        if (rpcError) {
          finish({
            ok: false,
            error: `ACP initialize 失败：${typeof rpcError.message === "string" ? rpcError.message : "未知错误"}`,
          });
          return;
        }
        const wantedResumeId = invocation.resumeSessionId?.trim();
        if (wantedResumeId) {
          const caps =
            result &&
            typeof result["agentCapabilities"] === "object" &&
            result["agentCapabilities"] !== null
              ? (result["agentCapabilities"] as Record<string, unknown>)
              : null;
          const sessionCaps =
            caps &&
            typeof caps["sessionCapabilities"] === "object" &&
            caps["sessionCapabilities"] !== null
              ? (caps["sessionCapabilities"] as Record<string, unknown>)
              : null;
          const supportsResume =
            sessionCaps?.["resume"] !== undefined && sessionCaps?.["resume"] !== null;
          const supportsLoad = caps?.["loadSession"] === true;

          if (supportsResume || supportsLoad) {
            usedResume = true;
            ignoringLoadReplay = !supportsResume && supportsLoad;
            const method = supportsResume ? "session/resume" : "session/load";
            const sent = sendRpc({
              jsonrpc: "2.0",
              id: RESUME_SESSION_ID,
              method,
              params: {
                sessionId: wantedResumeId,
                cwd: invocation.cwd ?? process.cwd(),
                mcpServers: [],
              },
            });
            if (sent) {
              return;
            }
          }
        }
        requestNewSession();
        return;
      }

      if (id === RESUME_SESSION_ID) {
        ignoringLoadReplay = false;
        if (rpcError) {
          // Stale or unsupported resume session ID: fall back seamlessly to a fresh session/new.
          requestNewSession();
          return;
        }
        const resumedSid =
          typeof result?.["sessionId"] === "string" && result["sessionId"].trim().length > 0
            ? result["sessionId"].trim()
            : (invocation.resumeSessionId?.trim() ?? null);
        if (!resumedSid) {
          requestNewSession();
          return;
        }
        proceedWithSession(resumedSid);
        return;
      }

      if (id === NEW_SESSION_ID) {
        if (rpcError) {
          finish({
            ok: false,
            error: `ACP session/new 失败：${typeof rpcError.message === "string" ? rpcError.message : "未知错误"}`,
          });
          return;
        }
        const sid = typeof result?.["sessionId"] === "string" ? result["sessionId"] : null;
        if (!sid) {
          finish({ ok: false, error: "ACP session/new 未返回有效 sessionId" });
          return;
        }
        proceedWithSession(sid);
        return;
      }

      if (id === SET_MODEL_ID) {
        // Best-effort model switch: proceed to prompt even if agent does not implement set_model.
        dispatchPrompt();
        return;
      }

      if (id === PROMPT_ID) {
        if (rpcError) {
          finish({
            ok: false,
            error: `ACP 推理失败：${typeof rpcError.message === "string" ? rpcError.message : "未知错误"}`,
          });
          return;
        }
        if (collectedText.trim().length > 0) {
          finish({
            ok: true,
            exitCode: 0,
            output: collectedText,
            providerSessionId: sessionId,
            resumed: usedResume,
          });
        } else {
          finish({ ok: false, exitCode: 0, error: "ACP 返回空内容" });
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      lineBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || !trimmed.startsWith("{")) continue;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            handleRpcMessage(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore non-JSON log lines emitted on stdout by some ACP wrappers.
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_CAPTURED_STDERR_BYTES) {
        stderr += decodeWindowsProcessOutput(chunk);
      }
    });

    child.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });

    child.on("close", (code) => {
      if (settled) return;
      if (collectedText.trim().length > 0 && code === 0) {
        finish({
          ok: true,
          exitCode: 0,
          output: collectedText,
          providerSessionId: sessionId,
          resumed: usedResume,
        });
        return;
      }
      const detail = summarizeErrorDetail(stderr);
      finish({
        ok: false,
        exitCode: code,
        error: detail
          ? `ACP 进程提前退出（代码 ${code ?? "null"}）：${detail}`
          : `ACP 进程提前退出（代码 ${code ?? "null"}）`,
      });
    });

    const sentInit = sendRpc({
      jsonrpc: "2.0",
      id: INIT_ID,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: {
          name: BRAND.appSlug,
          title: BRAND.appName,
          version: DEFAULT_APP_VERSION,
        },
        clientCapabilities: {},
      },
    });
    if (!sentInit) {
      finish({ ok: false, error: "无法向 ACP 进程写入初始化握手消息" });
    }
  });
}

/**
 * Creates a daemon-side Agent curator that invokes the active Chief Agent via either
 * EPIPE-safe stdin CLI (`claude-code` / `codex` / `gemini` / `opencode` / `pi`) or
 * lightweight headless single-turn ACP (`dsh` / `antigravity` / custom ACP),
 * returning structured diagnostic warnings on failure so `planObsidianImport` degrades cleanly
 * without ever crashing the daemon.
 */
export function createChiefObsidianAgentCurator(
  options: CreateChiefObsidianAgentCuratorOptions = {},
): ObsidianAgentCurator {
  const resolveInv = options.resolveInvocation ?? resolveObsidianCuratorInvocation;
  const runCli = options.runCli ?? runSafeCliCapture;
  const runAcp = options.runAcp ?? runHeadlessAcpSingleTurn;

  return async ({
    vaultPath,
    defaultNamespace,
    notes,
    provider,
    model,
    jobId,
    batchIndex,
    totalBatches,
    signal,
  }) => {
    const slot = options.chiefManager ? safeGetSlot(options.chiefManager) : null;
    const secretaryName = slot?.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME;
    const resolvedProvider: ChiefProviderKind =
      normalizeChiefProviderKind(provider) ?? slot?.activeProvider ?? "claude-code";
    const resolvedModel = model?.trim() || slot?.model;
    const display = formatProviderDisplay(resolvedProvider);
    const curatorLabel = `${secretaryName} · ${display}`;

    if (
      options.enableLocalCli === false ||
      process.env["PRISMUX_DISABLE_OBSIDIAN_CLI_CURATOR"] === "1"
    ) {
      return null;
    }

    let policyApproved = false;
    if (isAntigravityProvider(resolvedProvider)) {
      if (!options.policyGuard) {
        return {
          items: [],
          curatorLabel,
          warnings: [
            `ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED: 使用 ${display} 执行无头 Obsidian 策展前需通过订阅编排策略守卫并签署免责协议（/settings/providers#subscription-risk-waiver），已自动降级为本地结构化语义提炼。`,
          ],
        };
      }
      const guardDecision = options.policyGuard.evaluateDispatch({
        callerKind: "internal_script",
        targetProvider: resolvedProvider,
        ...(resolvedModel ? { targetModelId: resolvedModel } : {}),
        callerScope: "owner_chief",
        ownerVerified: true,
      });
      if (!guardDecision.allowed || guardDecision.mode !== "send") {
        return {
          items: [],
          curatorLabel,
          warnings: [
            `${guardDecision.code ?? "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED"}: ${guardDecision.reason}，已自动降级为本地结构化语义提炼。`,
          ],
        };
      }
      policyApproved = true;
    }

    const prompt = buildObsidianCurationPrompt({
      secretaryName,
      defaultNamespace,
      notes,
    });

    const invocationOrUnsupported = await resolveInv({
      provider: resolvedProvider,
      prompt,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      cwd: existsSync(vaultPath) ? vaultPath : process.cwd(),
    });

    if ("unsupportedReason" in invocationOrUnsupported) {
      return {
        items: [],
        curatorLabel,
        warnings: [invocationOrUnsupported.unsupportedReason],
      };
    }

    // Reuse a single tracked secretary session across all batches of the same Obsidian job
    // so multi-batch curation maximizes KV cache hits and stays fully traceable/deletable.
    let trackedSessionId: string | null = null;
    let resumeProviderSessionId: string | undefined;
    if (options.sessionManager) {
      const scopeKey = jobId
        ? `obsidian:job:${jobId}`
        : `obsidian:vault:${vaultPath.trim().toLowerCase()}`;
      const resolvedSession = await options.sessionManager.resolveOrReuseSession({
        scopeKey,
        callerScope: "owner_chief",
        source: "obsidian_import",
        secretaryName,
        provider: resolvedProvider,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        titleHint: `Obsidian 迁移 · ${vaultPath.split(/[\\/]/).filter(Boolean).pop() || vaultPath}`,
        workspacePath: vaultPath,
        externalRefId: jobId ?? null,
      });
      trackedSessionId = resolvedSession.session.id;
      if (resolvedSession.reused && resolvedSession.session.providerSessionId) {
        resumeProviderSessionId = resolvedSession.session.providerSessionId;
      }
    }

    const batchTag =
      typeof batchIndex === "number" && typeof totalBatches === "number"
        ? `第 ${batchIndex + 1}/${totalBatches} 批（${notes.length} 篇笔记）`
        : `${notes.length} 篇笔记`;

    const effectiveInvocation: ObsidianCuratorInvocation = {
      ...invocationOrUnsupported,
      ...(policyApproved && invocationOrUnsupported.policyApproved !== true
        ? { policyApproved: true }
        : {}),
      ...(resumeProviderSessionId && invocationOrUnsupported.mode === "acp-single-turn"
        ? {
            resumeSessionId: resumeProviderSessionId,
            resumePrompt: `继续按同一输出 JSON 规则整理下一批笔记（${batchTag}），仅输出合法 JSON：\n${prompt.slice(Math.max(0, prompt.indexOf("待整理笔记摘要：")))}`,
          }
        : {}),
    };

    const outcome =
      effectiveInvocation.mode === "acp-single-turn"
        ? await runAcp(effectiveInvocation, signal)
        : await runCli(effectiveInvocation, signal);

    if (!outcome.ok || !outcome.output) {
      if (options.sessionManager && trackedSessionId) {
        await options.sessionManager.recordTurnPair({
          sessionId: trackedSessionId,
          userContent: `[Obsidian 整理 · ${batchTag}] 目录：${vaultPath}`,
          assistantContent: `策展失败并回退：${outcome.error ?? "无有效输出"}`,
          provider: resolvedProvider,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          providerSessionId: outcome.providerSessionId ?? null,
          cacheReused: outcome.resumed === true,
        });
      }
      const reason = outcome.error
        ? `主秘书引擎 ${display} 策展失败（${outcome.error}），已自动降级为本地结构化语义提炼。`
        : `主秘书引擎 ${display} 策展暂不可用，已自动降级为本地结构化语义提炼。`;
      return {
        items: [],
        curatorLabel,
        warnings: [reason],
        ...(trackedSessionId ? { sessionId: trackedSessionId } : {}),
      };
    }

    const proposals = parseAgentCurationJson(outcome.output);
    if (options.sessionManager && trackedSessionId) {
      await options.sessionManager.recordTurnPair({
        sessionId: trackedSessionId,
        userContent: `[Obsidian 整理 · ${batchTag}] 目录：${vaultPath}，样本：${notes
          .slice(0, 5)
          .map((n) => n.sourceFile)
          .join(", ")}`,
        assistantContent: proposals
          ? `提炼完成：产出 ${proposals.length} 条候选记忆（${proposals
              .slice(0, 4)
              .map((p) => p.title)
              .join("；")}）`
          : `返回内容未能解析为结构化 JSON，已触发本地回退。`,
        provider: resolvedProvider,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        providerSessionId: outcome.providerSessionId ?? null,
        cacheReused: outcome.resumed === true,
      });
    }

    if (!proposals || proposals.length === 0) {
      return {
        items: [],
        curatorLabel,
        warnings: [
          `主秘书引擎 ${display} 返回内容未包含可解析的结构化 JSON 记忆条目，已自动降级为本地结构化语义提炼。`,
        ],
        ...(trackedSessionId ? { sessionId: trackedSessionId } : {}),
      };
    }

    return {
      items: proposals,
      curatorLabel,
      ...(trackedSessionId ? { sessionId: trackedSessionId } : {}),
    };
  };
}

function safeGetSlot(chiefManager: ChiefThreadManager) {
  try {
    return chiefManager.getSlot();
  } catch {
    return null;
  }
}
