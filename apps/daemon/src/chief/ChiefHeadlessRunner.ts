import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  BRAND,
  CANONICAL_PROVIDER_DISPLAY_NAMES,
  DEFAULT_APP_VERSION,
  isAntigravityProvider,
  isAntigravityThirdPartyModel,
  resolveCanonicalProviderDisplayName,
  type ChiefProviderKind,
  type QqGroupComplianceSnapshot,
} from "@prismux/protocol";
import type { AntigravityPolicyGuard } from "../security/AntigravityPolicyGuard.js";
import { sanitizeChildEnv } from "../core/CoreServerSupervisor.js";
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

export interface HeadlessChiefInvocation {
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

export interface HeadlessChiefRunOutcome {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  readonly exitCode?: number | null;
  readonly providerSessionId?: string | null;
  readonly resumed?: boolean;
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

export function isSupportedHeadlessChiefProvider(provider: ChiefProviderKind): boolean {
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

/**
 * Resolves a compliant engine for authorized QQ groups:
 * - Single-owner group mode (`ownerVerified && singleOwnerGroupMode`): personal subscriptions
 *   (AGY Google first-party, Pi, OpenCode, Gemini, Codex, Claude OAuth) pass directly without
 *   waiver because zero third-party users can trigger the model (no separate group agent needed!).
 * - Multi-user group mode: enforces `AGY_MULTI_USER_FORBIDDEN` for AGY / Google OAuth channels
 *   and waiver-gated Option A rules for external personal OAuth, routing to `qqGroupFallbackProvider`
 *   when configured cleanly.
 */
export function resolveCompliantQqGroupProvider(input: {
  readonly groupId: string;
  readonly activeProvider: ChiefProviderKind;
  readonly activeModel?: string | undefined;
  readonly fallbackProvider?: ChiefProviderKind | undefined;
  readonly fallbackModel?: string | undefined;
  readonly ownerVerified?: boolean | undefined;
  readonly singleOwnerGroupMode?: boolean | undefined;
  readonly requireHeadlessFallback?: boolean | undefined;
  readonly policyGuard?: Pick<AntigravityPolicyGuard, "evaluateDispatch"> | undefined;
}):
  | { readonly ok: true; readonly provider: ChiefProviderKind; readonly model: string | undefined }
  | { readonly ok: false; readonly error: string } {
  const isSingleOwner = input.ownerVerified === true && input.singleOwnerGroupMode === true;

  const checkBlocked = (
    provider: ChiefProviderKind,
    model: string | undefined,
  ): string | undefined => {
    if (isAntigravityProvider(provider)) {
      if (!isSingleOwner) {
        return "AGY_MULTI_USER_FORBIDDEN: 个人版 Antigravity（AGY）在群聊中仅限「白名单只有主人」单人免签使用，禁止向其他群友共享。如需回复他人，请在 Prismux 设置中配置「QQ 群聊独立合规引擎」（推荐 DSH / GEMINI_API_KEY / API-Key 模式）。";
      }
      if (input.policyGuard) {
        const decision = input.policyGuard.evaluateDispatch({
          callerKind: "secretary_qq",
          callerScope: `qq_group:${input.groupId}`,
          targetProvider: provider,
          ...(model ? { targetModelId: model } : {}),
          ownerVerified: true,
          singleOwnerGroupMode: true,
        });
        if (!decision.allowed) {
          return `${decision.reasonCode ?? decision.code ?? "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED"}: ${decision.reason}`;
        }
      } else if (isAntigravityThirdPartyModel(model)) {
        return `AGY_THIRD_PARTY_MODEL_LOCKED: Antigravity 内置第三方模型（${model}）默认锁定，请切换 Gemini 一方模型或在设置中签署风险免责。`;
      }
      return undefined;
    }
    if (input.policyGuard) {
      const decision = input.policyGuard.evaluateDispatch({
        callerKind: "secretary_qq",
        callerScope: `qq_group:${input.groupId}`,
        targetProvider: provider,
        ...(model ? { targetModelId: model } : {}),
        ownerVerified: isSingleOwner,
        ...(isSingleOwner ? { singleOwnerGroupMode: true } : {}),
      });
      if (!decision.allowed) {
        return `${decision.reasonCode ?? decision.code ?? "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED"}: ${decision.reason}`;
      }
    }
    return undefined;
  };

  const primaryError = checkBlocked(input.activeProvider, input.activeModel);
  if (primaryError === undefined) {
    return { ok: true, provider: input.activeProvider, model: input.activeModel };
  }
  const fallback = input.fallbackProvider;
  if (
    fallback &&
    (input.requireHeadlessFallback !== true || isSupportedHeadlessChiefProvider(fallback)) &&
    checkBlocked(fallback, input.fallbackModel) === undefined
  ) {
    return { ok: true, provider: fallback, model: input.fallbackModel };
  }
  return { ok: false, error: primaryError };
}

/**
 * Single source of truth for QQ group subscription compliance & responder allowlist lock state,
 * consumed uniformly by `GET /v1/chief/status`, QQ plugin governance API, Chief banner, and `/qq-groups`.
 */
export function evaluateQqGroupComplianceSnapshot(input: {
  readonly activeProvider: ChiefProviderKind;
  readonly activeModel?: string | undefined;
  readonly fallbackProvider?: ChiefProviderKind | undefined;
  readonly fallbackModel?: string | undefined;
  readonly policyGuard?: Pick<AntigravityPolicyGuard, "evaluateDispatch" | "getWaiver"> | undefined;
}): QqGroupComplianceSnapshot {
  const hasFallback =
    typeof input.fallbackProvider === "string" && input.fallbackProvider.trim().length > 0;
  const effectiveProvider = hasFallback ? input.fallbackProvider! : input.activeProvider;
  const effectiveModel = hasFallback ? input.fallbackModel : input.activeModel;
  const providerDisplay = resolveCanonicalProviderDisplayName(effectiveProvider);
  const waiver = input.policyGuard?.getWaiver();
  const waiverSigned = waiver?.signed === true;
  const allowExternalSubscriptionAgentsInSwarm =
    waiverSigned && waiver?.allowExternalSubscriptionAgentsInSwarm === true;

  if (input.policyGuard) {
    const multiUserDecision = input.policyGuard.evaluateDispatch({
      callerKind: "secretary_qq",
      callerScope: "qq_group:0",
      targetProvider: effectiveProvider,
      ...(effectiveModel ? { targetModelId: effectiveModel } : {}),
      ownerVerified: false,
      singleOwnerGroupMode: false,
    });
    const authMode = multiUserDecision.authMode ?? "unknown";
    const isPersonalSubscription =
      isAntigravityProvider(effectiveProvider) || authMode === "subscription_oauth";
    const isGooglePersonalSubscription =
      isAntigravityProvider(effectiveProvider) ||
      multiUserDecision.reasonCode === "AGY_MULTI_USER_FORBIDDEN";

    if (!isPersonalSubscription) {
      return {
        effectiveProvider,
        ...(effectiveModel ? { effectiveModel } : {}),
        usesFallbackEngine: hasFallback,
        authMode,
        isPersonalSubscription: false,
        isGooglePersonalSubscription: false,
        waiverSigned,
        allowExternalSubscriptionAgentsInSwarm,
        ownerOnlyLockRequired: false,
        canAddOtherResponders: true,
        summary: `${providerDisplay}（API / 本地合规引擎）· 支持全群与自定义白名单`,
      };
    }

    const ownerOnlyLockRequired = !multiUserDecision.allowed;
    return {
      effectiveProvider,
      ...(effectiveModel ? { effectiveModel } : {}),
      usesFallbackEngine: hasFallback,
      authMode: "subscription_oauth",
      isPersonalSubscription: true,
      isGooglePersonalSubscription,
      waiverSigned,
      allowExternalSubscriptionAgentsInSwarm,
      ownerOnlyLockRequired,
      canAddOtherResponders: !ownerOnlyLockRequired,
      ...(ownerOnlyLockRequired ? { multiUserBlockedReason: multiUserDecision.reason } : {}),
      summary: ownerOnlyLockRequired
        ? isGooglePersonalSubscription
          ? `${providerDisplay}（个人订阅 · 免签仅回复主人）· 如需回复群友请配置 API 群聊引擎`
          : `${providerDisplay}（个人订阅 · 未签协议仅回复主人）· 配置 API 引擎或签署协议后可添加他人`
        : `${providerDisplay}（个人订阅 · 已签协议解锁群聊白名单）`,
    };
  }

  const isAgy = isAntigravityProvider(effectiveProvider);
  if (isAgy) {
    return {
      effectiveProvider,
      ...(effectiveModel ? { effectiveModel } : {}),
      usesFallbackEngine: hasFallback,
      authMode: "subscription_oauth",
      isPersonalSubscription: true,
      isGooglePersonalSubscription: true,
      waiverSigned: false,
      allowExternalSubscriptionAgentsInSwarm: false,
      ownerOnlyLockRequired: true,
      canAddOtherResponders: false,
      multiUserBlockedReason:
        "AGY_MULTI_USER_FORBIDDEN: 个人版 Antigravity（AGY）在群聊中仅限「白名单只有主人」单人免签使用。",
      summary: `${providerDisplay}（个人订阅 · 免签仅回复主人）· 如需回复群友请配置 API 群聊引擎`,
    };
  }
  return {
    effectiveProvider,
    ...(effectiveModel ? { effectiveModel } : {}),
    usesFallbackEngine: hasFallback,
    authMode: "api_or_custom",
    isPersonalSubscription: false,
    isGooglePersonalSubscription: false,
    waiverSigned: false,
    allowExternalSubscriptionAgentsInSwarm: false,
    ownerOnlyLockRequired: false,
    canAddOtherResponders: true,
    summary: `${providerDisplay} · 支持全群与自定义白名单`,
  };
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

export function resolveDshHomeDirForHeadless(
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

function buildHeadlessChildEnv(
  envOverrides?: Record<string, string | undefined>,
): Record<string, string> {
  return applyExplicitEnvOverrides(sanitizeChildEnv(process.env), envOverrides);
}

/**
 * Resolves the concrete CLI or headless ACP invocation for any compatible Chief provider,
 * using `CliBinaryDiscovery` and `findExecutableOnPath` instead of hardcoded `.cmd` assumptions.
 */
export async function resolveHeadlessChiefInvocation(input: {
  readonly provider: ChiefProviderKind;
  readonly prompt: string;
  readonly model?: string;
  readonly cwd: string;
}): Promise<HeadlessChiefInvocation | { readonly unsupportedReason: string }> {
  const extraDirs = getDefaultCliExtraDirs();
  const display = formatProviderDisplay(input.provider);
  const model = input.model?.trim() || undefined;

  switch (input.provider) {
    case "claude-code": {
      const exe = findExecutableOnPath(["claude"], { extraDirs });
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到 ${display} CLI（claude）。`,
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
          unsupportedReason: `未在本机检测到 ${display} CLI（codex）。`,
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
          unsupportedReason: `未在本机检测到 ${display} CLI（gemini）。`,
        };
      }
      // Pass full prompt via stdin to avoid Windows 8191-character CLI argv limits.
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: [
          ...(model ? ["-m", model] : []),
          "-p",
          "请严格按照标准输入中的上下文与用户消息直接回复。",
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
          unsupportedReason: `未在本机检测到 ${display} CLI（opencode）。`,
        };
      }
      return {
        mode: "cli-stdin",
        executablePath: exe,
        args: [
          "run",
          ...(model ? ["--model", model] : []),
          "请严格按照标准输入中的上下文与用户消息直接回复。",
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
          unsupportedReason: `未在本机检测到 ${display} CLI（pi）。`,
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
      const dshHome = resolveDshHomeDirForHeadless(process.env);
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
        unsupportedReason: `未在本机检测到 ${display}（DeepSeek Harness）客户端或 CLI。`,
      };
    }

    case "antigravity": {
      // Strictly official unmodified `agy acp` binary.
      const exe = findExecutableOnPath(["agy"], { extraDirs }) ?? findPackagedAntigravityCli();
      if (!exe) {
        return {
          unsupportedReason: `未在本机检测到官方 ${display} CLI（agy）。`,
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
        unsupportedReason: `当前主秘书引擎 ${display} 暂不支持无头离线调用通道。`,
      };

    default: {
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
        unsupportedReason: `当前主秘书引擎 ${display} 暂未检测到可用的无头 CLI/ACP 通道。`,
      };
    }
  }
}

/**
 * Spawns a headless CLI safely with EPIPE-proof stdio guards and stdin prompt delivery.
 * Never throws unhandled stream errors even if the child exits immediately.
 */
export function runSafeCliCapture(
  invocation: HeadlessChiefInvocation,
  signal: AbortSignal,
): Promise<HeadlessChiefRunOutcome> {
  return new Promise((resolveOutcome) => {
    if (signal.aborted) {
      resolveOutcome({ ok: false, error: "已超时中止" });
      return;
    }

    let settled = false;
    const finish = (outcome: HeadlessChiefRunOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolveOutcome(outcome);
    };

    const childEnv = buildHeadlessChildEnv(invocation.envOverrides);
    const spec = buildSafeCliSpawnSpec(invocation.executablePath, invocation.args, {
      env: childEnv,
    });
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

    attachSafePipeErrorGuards(child);

    const onAbort = () => {
      killChildTreeSafe(child);
      finish({ ok: false, error: "执行超时" });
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
 * `initialize -> session/resume|load|new -> (optional session/set_model) -> session/prompt`.
 * Zero argv length limits, denies tool permission prompts, and guarantees EPIPE-safe cleanup.
 */
export function runHeadlessAcpSingleTurn(
  invocation: HeadlessChiefInvocation,
  signal: AbortSignal,
): Promise<HeadlessChiefRunOutcome> {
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
    const finish = (outcome: HeadlessChiefRunOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (child) {
        killChildTreeSafe(child);
      }
      resolveOutcome(outcome);
    };

    const childEnv = buildHeadlessChildEnv(invocation.envOverrides);
    const spec = buildSafeCliSpawnSpec(invocation.executablePath, invocation.args, {
      env: childEnv,
    });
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
      finish({ ok: false, error: "ACP 执行超时" });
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
      if (typeof msg["method"] === "string" && msg["id"] === undefined) {
        if (msg["method"] === "session/update" && !ignoringLoadReplay) {
          const chunk = extractAcpUpdateText(msg["params"]);
          if (chunk.length > 0 && collectedText.length < MAX_CAPTURED_OUTPUT_BYTES) {
            collectedText += chunk;
          }
        }
        return;
      }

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
            error: { code: -32601, message: "Method not supported in headless reply mode" },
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
