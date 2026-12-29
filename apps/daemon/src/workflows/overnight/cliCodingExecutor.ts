import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { CANONICAL_PROVIDER_DISPLAY_NAMES, isAntigravityProvider } from "@prismux/protocol";
import { sanitizeChildEnv } from "../../core/CoreServerSupervisor.js";
import {
  findPackagedAntigravityCliAsync,
  getDefaultCliExtraDirs,
} from "../../system/CliBinaryDiscovery.js";
import {
  buildSafeCliSpawnSpec,
  decodeWindowsProcessOutput,
  findExecutableOnPathAsync,
} from "../../system/WindowsEnvRefresh.js";
import {
  OvernightTaskCancelledError,
  type CodingAgentExecutionContext,
  type CodingAgentExecutionResult,
  type CodingAgentExecutor,
  type DefaultOvernightCodingExecutorOptions,
  type FactoryCommandResult,
  type OvernightCliAgentPlan,
} from "./types.js";

const TASKKILL_TIMEOUT_MS = 5_000;

const DEFAULT_PLACEHOLDER_MODELS = new Set([
  "",
  "default",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "opencode-default",
  "dsh-default",
  "antigravity-commander",
]);

function normalizeExecutorProvider(raw: string | undefined): string {
  const lower = (raw ?? "codex").trim().toLowerCase();
  if (isAntigravityProvider(lower)) {
    return "antigravity";
  }
  if (
    lower === "claude" ||
    lower === "claude-code" ||
    lower === "claude_agent" ||
    lower === "claudeagent"
  ) {
    return "claudeAgent";
  }
  if (lower === "codex" || lower === "openai-codex") return "codex";
  if (lower === "opencode" || lower === "open-code") return "opencode";
  if (lower === "gemini" || lower === "gemini-cli" || lower === "gemini-api") return "gemini";
  if (lower === "dsh" || lower === "dsh-next") return "dsh";
  return raw?.trim() || "codex";
}

function killAgentProcessTreeBestEffort(child: NodeChildProcess.ChildProcess): void {
  const pid = child.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore kill failure.
    }
    return;
  }

  if (NodeProcess.platform === "win32") {
    try {
      const killer = NodeChildProcess.execFile(
        "taskkill",
        ["/pid", String(pid), "/T", "/F"],
        {
          windowsHide: true,
          timeout: TASKKILL_TIMEOUT_MS,
          env: sanitizeChildEnv(NodeProcess.env),
        },
        (err) => {
          // Defer direct child.kill until taskkill completes so taskkill /T sees the entire tree.
          if (err || (child.exitCode === null && child.signalCode === null)) {
            try {
              child.kill("SIGTERM");
            } catch {
              // Process already exited.
            }
          }
        },
      );
      killer.unref?.();
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
    }
    return;
  }

  try {
    NodeProcess.kill(-pid, "SIGTERM");
  } catch {
    try {
      NodeProcess.kill(pid, "SIGTERM");
    } catch {
      // Process already exited.
    }
  }
  const escalateTimer = setTimeout(() => {
    try {
      NodeProcess.kill(-pid, "SIGKILL");
    } catch {
      try {
        NodeProcess.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }, 500);
  escalateTimer.unref?.();
}

export function buildOvernightCliAgentPlan(
  provider: string,
  modelId: string | undefined,
  prompt: string,
  options?: { timeoutMs?: number },
): OvernightCliAgentPlan {
  const canonical = normalizeExecutorProvider(provider);
  const effectiveModel =
    modelId && !DEFAULT_PLACEHOLDER_MODELS.has(modelId.trim()) ? modelId.trim() : undefined;

  switch (canonical) {
    case "antigravity": {
      // 2026-12-01 Section 6: unmodified local official `agy -p` headless execution with hard timeout & sandbox.
      const printTimeoutSec = Math.max(
        30,
        Math.min(3600, Math.ceil((options?.timeoutMs ?? 15 * 60 * 1000) / 1000)),
      );
      return {
        commands: ["agy"],
        args: [
          "-p",
          "--output-format",
          "text",
          "--mode",
          "accept-edits",
          "--sandbox",
          "--print-timeout",
          `${printTimeoutSec}s`,
          ...(effectiveModel ? ["--model", effectiveModel] : []),
        ],
        stdinPrompt: prompt,
        providerLabel: CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity,
      };
    }
    case "claudeAgent":
      return {
        commands: ["claude"],
        args: [
          "-p",
          "--permission-mode",
          "acceptEdits",
          "--output-format",
          "text",
          ...(effectiveModel ? ["--model", effectiveModel] : []),
        ],
        stdinPrompt: prompt,
        providerLabel: CANONICAL_PROVIDER_DISPLAY_NAMES.claudeAgent,
      };
    case "opencode":
      return {
        commands: ["opencode"],
        args: ["run", ...(effectiveModel ? ["--model", effectiveModel] : []), prompt],
        providerLabel: CANONICAL_PROVIDER_DISPLAY_NAMES.opencode,
      };
    case "gemini":
      return {
        commands: ["gemini"],
        args: [...(effectiveModel ? ["-m", effectiveModel] : []), "-p", prompt],
        providerLabel: CANONICAL_PROVIDER_DISPLAY_NAMES.gemini,
      };
    case "dsh":
      return {
        commands: ["dsh"],
        args: ["run", ...(effectiveModel ? ["--model", effectiveModel] : []), prompt],
        providerLabel: `${CANONICAL_PROVIDER_DISPLAY_NAMES.dsh} (dsh)`,
      };
    case "codex":
    default:
      return {
        commands: ["codex"],
        args: [
          "exec",
          "--full-auto",
          "--skip-git-repo-check",
          ...(effectiveModel ? ["-m", effectiveModel] : []),
          "-",
        ],
        stdinPrompt: prompt,
        providerLabel: CANONICAL_PROVIDER_DISPLAY_NAMES.codex,
      };
  }
}

export function buildOvernightAgentPrompt(ctx: CodingAgentExecutionContext): string {
  const memoryLines =
    ctx.memoryHits.length > 0
      ? ctx.memoryHits
          .slice(0, 6)
          .map((h) => `- [${h.entry.namespace}] ${h.entry.title}: ${h.entry.content.slice(0, 260)}`)
      : [];

  const parts: string[] = [
    `你正在 Prismux 夜间全自动工场的隔离 Git Worktree 分支（${ctx.branchName}）中工作。`,
    `工作目录：${ctx.worktreePath}`,
    `安全红线：仅修改当前工作目录内的文件，禁止执行 git push 或修改工作目录外的文件。`,
    "",
    `## 任务目标`,
    `主题：${ctx.email.subject || ctx.handoff.summary.goal}`,
    ctx.cleanedEmailText || ctx.handoff.continuationPrompt,
  ];

  if (memoryLines.length > 0) {
    parts.push("", "## 相关历史记忆参考", ...memoryLines);
  }
  if (ctx.testCommand.trim().length > 0) {
    parts.push("", `## 验收命令`, `完成后将执行验收命令：\`${ctx.testCommand}\``);
  }
  if (ctx.lastTestFailure) {
    parts.push(
      "",
      `## 上一轮（第 ${ctx.attempt - 1} 轮）验收失败日志，请定位并修复`,
      ctx.lastTestFailure.slice(0, 4000),
    );
  }
  parts.push("", "请直接完成改动并在最后给出简洁的中文成果总结（1-3 句话）。");
  return parts.join("\n");
}

export function defaultSpawnAgentCli(input: {
  executablePath: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  stdinPrompt?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onLine?: (line: string, level: "info" | "warn" | "error") => void;
}): Promise<FactoryCommandResult> {
  return new Promise<FactoryCommandResult>((resolveResult, rejectResult) => {
    if (input.signal?.aborted) {
      rejectResult(new OvernightTaskCancelledError());
      return;
    }

    const spec = buildSafeCliSpawnSpec(input.executablePath, input.args, {
      env: input.env,
    });

    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutLineBuf = "";
    let stderrLineBuf = "";

    const child = NodeChildProcess.spawn(spec.file, spec.args, {
      cwd: input.cwd,
      env: { ...spec.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: [input.stdinPrompt !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      detached: NodeProcess.platform !== "win32",
    });

    const cleanupListeners = () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    };

    const terminateChildTree = () => {
      killAgentProcessTreeBestEffort(child);
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors.
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      terminateChildTree();
      rejectResult(new OvernightTaskCancelledError());
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      terminateChildTree();
      rejectResult(
        new Error(`代理 CLI 执行超时（超过 ${Math.round(input.timeoutMs / 1000)} 秒）。`),
      );
    }, input.timeoutMs);

    const flushLines = (chunk: Buffer | string, isErr: boolean): string => {
      const text = decodeWindowsProcessOutput(chunk);
      if (isErr) {
        stderrLineBuf += text;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? "";
        for (const l of lines) {
          const trimmed = l.trim();
          if (trimmed) input.onLine?.(trimmed.slice(0, 300), "warn");
        }
      } else {
        stdoutLineBuf += text;
        const lines = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = lines.pop() ?? "";
        for (const l of lines) {
          const trimmed = l.trim();
          if (trimmed) input.onLine?.(trimmed.slice(0, 300), "info");
        }
      }
      return text;
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = flushLines(chunk, false);
      if (stdout.length < 512 * 1024) stdout += text;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = flushLines(chunk, true);
      if (stderr.length < 512 * 1024) stderr += text;
    });

    child.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rejectResult(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (stdoutLineBuf.trim()) input.onLine?.(stdoutLineBuf.trim().slice(0, 300), "info");
      if (stderrLineBuf.trim()) input.onLine?.(stderrLineBuf.trim().slice(0, 300), "warn");
      const combinedOutput = [stdout.trim(), stderr.trim()].filter((s) => s.length > 0).join("\n");
      resolveResult({
        exitCode: code ?? 1,
        stdout,
        stderr,
        combinedOutput,
      });
    });

    child.stdin?.on("error", () => {
      // Ignore asynchronous EPIPE / stream errors when child exits quickly during stdin write.
    });
    child.stdout?.on("error", () => {
      // Ignore transient pipe read errors on child exit.
    });
    child.stderr?.on("error", () => {
      // Ignore transient pipe read errors on child exit.
    });

    if (input.stdinPrompt !== undefined) {
      try {
        child.stdin?.write(input.stdinPrompt, "utf8");
        child.stdin?.end();
      } catch {
        // Ignore EPIPE if child exits quickly.
      }
    }
  });
}

/**
 * Default production CodingAgentExecutor for Daemon Overnight Factory runs.
 * Invokes the configured compliant local Coding Agent CLI (Codex / Claude Code / OpenCode / Gemini / DSH)
 * headlessly inside the isolated git worktree while preserving native CLI identity and stripping Electron env.
 */
export function createDefaultOvernightCodingExecutor(
  options: DefaultOvernightCodingExecutorOptions = {},
): CodingAgentExecutor {
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 15 * 60 * 1000);
  const findExec =
    options.findExecutable ??
    ((cmds: readonly string[]) =>
      findExecutableOnPathAsync(cmds, { extraDirs: getDefaultCliExtraDirs() }));
  const spawnRunner = options.spawnRunner ?? defaultSpawnAgentCli;

  return async (ctx: CodingAgentExecutionContext): Promise<CodingAgentExecutionResult> => {
    if (ctx.signal?.aborted) {
      throw new OvernightTaskCancelledError();
    }
    const provider = normalizeExecutorProvider(ctx.routedProvider);
    const effectiveTimeoutMs = Math.max(5_000, ctx.timeoutMs ?? timeoutMs);
    const prompt = buildOvernightAgentPrompt(ctx);
    const plan = buildOvernightCliAgentPlan(provider, ctx.routedModelId, prompt, {
      timeoutMs: effectiveTimeoutMs,
    });

    const executablePath =
      (await findExec(plan.commands)) ??
      (provider === "antigravity" ? await findPackagedAntigravityCliAsync() : null);
    if (!executablePath) {
      throw new Error(
        `未在系统 PATH 中检测到 ${plan.providerLabel} CLI（${plan.commands.join(" / ")}）。请先安装并登录对应 CLI，或在执行策略中切换为已安装的合规执行代理。`,
      );
    }

    ctx.onLog?.(
      `启动 ${plan.providerLabel}（${NodePath.basename(executablePath)}）于隔离工作树（第 ${ctx.attempt}/${ctx.maxAttempts} 轮）...`,
      "info",
    );

    const runRes = await spawnRunner({
      executablePath,
      args: plan.args,
      cwd: ctx.worktreePath,
      env: ctx.isolationSpec.env,
      ...(plan.stdinPrompt !== undefined ? { stdinPrompt: plan.stdinPrompt } : {}),
      timeoutMs: effectiveTimeoutMs,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      onLine: (line, level) => ctx.onLog?.(line, level),
    });

    if (runRes.exitCode !== 0) {
      const tail = (runRes.stderr || runRes.stdout).trim().slice(-600);
      throw new Error(
        `${plan.providerLabel} 执行返回非零退出码 (${runRes.exitCode})${tail ? `：${tail}` : ""}`,
      );
    }

    const summaryLines = runRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const tailSummary = summaryLines.slice(-3).join(" ").slice(0, 320);

    return {
      summary: tailSummary || `${plan.providerLabel} 已在隔离分支 ${ctx.branchName} 完成任务执行。`,
      tokenStats: {
        provider,
        ...(ctx.routedModelId ? { model: ctx.routedModelId } : {}),
      },
    };
  };
}
