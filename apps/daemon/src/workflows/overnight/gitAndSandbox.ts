import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeTimersPromises from "node:timers/promises";
import { BRAND } from "@prismux/protocol";
import { sanitizeChildEnv } from "../../core/CoreServerSupervisor.js";
import { splitCommandLine, type LifecycleHookBus } from "../../hooks/LifecycleHookBus.js";
import type {
  SandboxIsolationSpec,
  WorktreeSandbox,
  WorktreeSandboxPolicy,
} from "../../sandbox/WorktreeSandbox.js";
import { writeFileAtomic } from "../../utils/atomicWrite.js";
import {
  OvernightTaskCancelledError,
  type CodingAgentExecutionContext,
  type FactoryChangedFileStat,
  type FactoryCommandResult,
} from "./types.js";

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const TASKKILL_TIMEOUT_MS = 5_000;
const WIN32_RM_RETRY_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
const WIN32_RM_MAX_ATTEMPTS = 8;
const WIN32_RM_BASE_DELAY_MS = 100;

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function pathAccessibleAsync(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function buildGitEnv(): Record<string, string> {
  return {
    ...sanitizeChildEnv(NodeProcess.env),
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
}

function killProcessTreeBestEffort(
  child: NodeChildProcess.ChildProcess,
  posixSignal: NodeJS.Signals = "SIGTERM",
): void {
  const pid = child.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    try {
      child.kill(posixSignal);
    } catch {
      // Process already exited.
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
          // Only fall back to direct child.kill AFTER taskkill finishes so taskkill /T
          // can walk the full parent-child tree before the root process disappears.
          if (err || (child.exitCode === null && child.signalCode === null)) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already exited.
            }
          }
        },
      );
      killer.unref?.();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
    return;
  }

  // POSIX: kill entire process group (-pid) first, falling back to direct pid.
  try {
    NodeProcess.kill(-pid, posixSignal);
  } catch {
    try {
      NodeProcess.kill(pid, posixSignal);
    } catch {
      // Process already exited.
    }
  }

  if (posixSignal !== "SIGKILL") {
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
}

async function rmWorktreeDirWithWin32Retry(worktreePath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await NodeFSP.rm(worktreePath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === "ENOENT") {
        return;
      }
      if (
        NodeProcess.platform === "win32" &&
        code !== undefined &&
        WIN32_RM_RETRY_CODES.has(code) &&
        attempt < WIN32_RM_MAX_ATTEMPTS - 1
      ) {
        await NodeTimersPromises.setTimeout(WIN32_RM_BASE_DELAY_MS * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

export function runGit(
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number },
): Promise<string> {
  const timeoutMs = Math.max(1_000, options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);

  return new Promise<string>((resolveGit, rejectGit) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = NodeChildProcess.spawn("git", args, {
      cwd,
      env: buildGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: NodeProcess.platform !== "win32",
    });

    const destroyStreams = () => {
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy failures.
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTreeBestEffort(child, "SIGKILL");
      destroyStreams();
      rejectGit(new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms in "${cwd}".`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      stdoutBytes += buf.byteLength;
      if (stdoutBytes > GIT_MAX_BUFFER_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          killProcessTreeBestEffort(child, "SIGKILL");
          destroyStreams();
          rejectGit(
            new Error(`git ${args[0] ?? ""} stdout exceeded ${GIT_MAX_BUFFER_BYTES} bytes.`),
          );
        }
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (stderrBytes < GIT_MAX_BUFFER_BYTES) {
        stderrBytes += buf.byteLength;
        stderrChunks.push(buf);
      }
    });

    child.stdout?.on("error", () => {
      // Ignore transient stream errors after termination.
    });
    child.stderr?.on("error", () => {
      // Ignore transient stream errors after termination.
    });

    child.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectGit(err);
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      if (code === 0) {
        resolveGit(stdout);
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      const reason = signal ? `signal=${signal}` : `code=${code ?? 1}`;
      rejectGit(new Error(`git ${args[0] ?? ""} failed (${reason})${stderr ? `: ${stderr}` : ""}`));
    });
  });
}

export async function buildGitCommitArgs(worktreePath: string, message: string): Promise<string[]> {
  let hasName = false;
  let hasEmail = false;
  try {
    const configRaw = await runGit(worktreePath, [
      "config",
      "--get-regexp",
      "^user\\.(name|email)$",
    ]);
    for (const line of configRaw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (
        trimmed.startsWith("user.name ") &&
        trimmed.slice("user.name ".length).trim().length > 0
      ) {
        hasName = true;
      } else if (
        trimmed.startsWith("user.email ") &&
        trimmed.slice("user.email ".length).trim().length > 0
      ) {
        hasEmail = true;
      }
    }
  } catch {
    hasName = false;
    hasEmail = false;
  }

  const args: string[] = [];
  if (!hasName) {
    args.push("-c", `user.name=${BRAND.appName} Overnight Factory`);
  }
  if (!hasEmail) {
    args.push("-c", `user.email=factory@${BRAND.appSlug}.local`);
  }
  args.push("commit", "-m", message);
  return args;
}

export async function collectGitChangedPaths(worktreePath: string): Promise<string[]> {
  const raw = await runGit(worktreePath, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
  ]);

  const tokens = raw.split("\0").filter((t) => t.length > 0);
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) {
      continue;
    }
    const statusCode = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath.length > 0) {
      files.push(filePath);
    }
    // Renamed or copied porcelain -z entries have an extra old-path token immediately after.
    if (statusCode.includes("R") || statusCode.includes("C")) {
      i += 1;
    }
  }
  return [...new Set(files)];
}

export async function collectDiffStats(worktreePath: string): Promise<FactoryChangedFileStat[]> {
  const [numstatRaw, nameStatusRaw] = await Promise.all([
    runGit(worktreePath, ["diff", "--numstat", "HEAD~1"]),
    runGit(worktreePath, ["diff", "--name-status", "HEAD~1"]),
  ]);

  const statusByPath = new Map<string, FactoryChangedFileStat["status"]>();
  for (const line of nameStatusRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parts = trimmed.split("\t");
    const code = parts[0]?.[0] ?? "M";
    const filePath = parts[parts.length - 1] ?? "";
    if (filePath.length === 0) {
      continue;
    }
    const mapped: FactoryChangedFileStat["status"] =
      code === "A" ? "added" : code === "D" ? "deleted" : code === "R" ? "renamed" : "modified";
    statusByPath.set(filePath, mapped);
  }

  const stats: FactoryChangedFileStat[] = [];
  for (const line of numstatRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parts = trimmed.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const addStr = parts[0]!;
    const delStr = parts[1]!;
    const filePath = parts.slice(2).join("\t");
    const additions = /^\d+$/.test(addStr) ? Number.parseInt(addStr, 10) : 0;
    const deletions = /^\d+$/.test(delStr) ? Number.parseInt(delStr, 10) : 0;
    stats.push({
      path: filePath,
      status: statusByPath.get(filePath) ?? "modified",
      additions,
      deletions,
    });
  }
  return stats;
}

const repoWorktreeLocks = new Map<string, Promise<void>>();

async function withRepoWorktreeLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key =
    NodeProcess.platform === "win32"
      ? NodePath.resolve(repoPath).toLowerCase()
      : NodePath.resolve(repoPath);
  const previous = repoWorktreeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  repoWorktreeLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (repoWorktreeLocks.get(key) === chained) {
      repoWorktreeLocks.delete(key);
    }
  }
}

export async function removeWorktree(repoPath: string, worktreePath: string): Promise<void> {
  return withRepoWorktreeLock(repoPath, async () => {
    let gitRemoveErr: unknown;
    try {
      await runGit(repoPath, ["worktree", "remove", "--force", worktreePath]);
    } catch (err) {
      gitRemoveErr = err;
    }

    let fallbackRmErr: unknown;
    if (await pathAccessibleAsync(worktreePath)) {
      try {
        await rmWorktreeDirWithWin32Retry(worktreePath);
      } catch (err) {
        fallbackRmErr = err;
      }
    }

    try {
      await runGit(repoPath, ["worktree", "prune"]);
    } catch {
      // Ignore prune failures.
    }

    if (fallbackRmErr !== undefined) {
      throw fallbackRmErr;
    }
    if (gitRemoveErr !== undefined && (await pathAccessibleAsync(worktreePath))) {
      throw gitRemoveErr;
    }
  });
}

export async function doesGitBranchExist(repoPath: string, branchName: string): Promise<boolean> {
  try {
    await runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
    return true;
  } catch {
    return false;
  }
}

export async function prepareIsolatedFactoryWorktree(input: {
  readonly repoPath: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly onWorktreeCreated: () => void;
}): Promise<{ readonly baseBranch: string; readonly baseCommitSha: string }> {
  return withRepoWorktreeLock(input.repoPath, async () => {
    const [rawBaseBranch, rawBaseCommitSha] = await Promise.all([
      runGit(input.repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
      runGit(input.repoPath, ["rev-parse", "HEAD"]),
    ]);
    const baseBranch = rawBaseBranch.trim();
    const baseCommitSha = rawBaseCommitSha.trim();

    await NodeFSP.mkdir(NodePath.dirname(input.worktreePath), { recursive: true });
    await runGit(input.repoPath, [
      "worktree",
      "add",
      "-b",
      input.branchName,
      input.worktreePath,
      "HEAD",
    ]);
    input.onWorktreeCreated();

    const activeWorktreeBranch = (
      await runGit(input.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])
    ).trim();
    if (
      activeWorktreeBranch === "main" ||
      activeWorktreeBranch === "master" ||
      activeWorktreeBranch !== input.branchName
    ) {
      throw new Error(
        `Safety check failed: worktree branch "${activeWorktreeBranch}" must equal isolated branch "${input.branchName}" and never mutate main/master.`,
      );
    }

    return { baseBranch, baseCommitSha };
  });
}

export function createWorktreeSandboxTools(input: {
  readonly worktreePath: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly sandbox: WorktreeSandbox;
  readonly policy: WorktreeSandboxPolicy;
  readonly isolationSpec: SandboxIsolationSpec;
  readonly hookBus: LifecycleHookBus;
  readonly testTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly now: () => number;
}): CodingAgentExecutionContext["tools"] {
  const resolveWorktreeTarget = (filePath: string): string =>
    NodePath.isAbsolute(filePath)
      ? NodePath.resolve(filePath)
      : NodePath.resolve(input.worktreePath, filePath);

  return {
    readFile: async (filePath: string): Promise<string> => {
      const resolved = resolveWorktreeTarget(filePath);
      const pre = await input.hookBus.emit({
        event: "PreToolUse",
        sessionId: input.sessionId,
        threadId: input.threadId,
        permissionMode: "auto",
        toolName: "read_file",
        toolInput: { filePath: resolved },
        timestamp: input.now(),
      });
      if (pre.decision === "block") {
        throw new Error(pre.feedback ?? `PreToolUse blocked read_file on ${resolved}`);
      }
      const content = await NodeFSP.readFile(resolved, "utf8");
      await input.hookBus.emit({
        event: "PostToolUse",
        sessionId: input.sessionId,
        threadId: input.threadId,
        permissionMode: "auto",
        toolName: "read_file",
        toolInput: { filePath: resolved },
        toolOutput: { bytes: Buffer.byteLength(content, "utf8") },
        timestamp: input.now(),
      });
      return content;
    },
    assertWriteAllowed: (filePath: string): void => {
      const resolved = resolveWorktreeTarget(filePath);
      input.sandbox.assertWriteTargetAllowed(input.policy, resolved);
    },
    isWriteAllowed: (filePath: string): boolean => {
      const resolved = resolveWorktreeTarget(filePath);
      return input.sandbox.isWriteTargetAllowed(input.policy, resolved);
    },
    writeFile: async (filePath: string, content: string): Promise<string> => {
      const resolved = resolveWorktreeTarget(filePath);
      await input.sandbox.assertWriteTargetAllowedAsync(input.policy, resolved);
      const pre = await input.hookBus.emit({
        event: "PreToolUse",
        sessionId: input.sessionId,
        threadId: input.threadId,
        permissionMode: "auto",
        toolName: "write_file",
        toolInput: { filePath: resolved, bytes: Buffer.byteLength(content) },
        timestamp: input.now(),
      });
      if (pre.decision === "block") {
        throw new Error(pre.feedback ?? `PreToolUse blocked write_file on ${resolved}`);
      }
      await NodeFSP.mkdir(NodePath.dirname(resolved), { recursive: true });
      await writeFileAtomic(resolved, content);
      await input.hookBus.emit({
        event: "PostToolUse",
        sessionId: input.sessionId,
        threadId: input.threadId,
        permissionMode: "auto",
        toolName: "write_file",
        toolInput: { filePath: resolved },
        toolOutput: { written: true },
        timestamp: input.now(),
      });
      return resolved;
    },
    runCommand: async (command: string): Promise<FactoryCommandResult> => {
      const pre = await input.hookBus.emit({
        event: "PreToolUse",
        sessionId: input.sessionId,
        threadId: input.threadId,
        permissionMode: "auto",
        toolName: "run_command",
        toolInput: { command },
        timestamp: input.now(),
      });
      if (pre.decision === "block") {
        throw new Error(pre.feedback ?? `PreToolUse blocked command: ${command}`);
      }
      const cmdResult = await executeSandboxedCommand(
        command,
        input.worktreePath,
        input.isolationSpec.env,
        input.testTimeoutMs,
        input.signal,
      );
      await input.hookBus.emit({
        event: "PostToolUse",
        sessionId: input.sessionId,
        threadId: input.threadId,
        permissionMode: "auto",
        toolName: "run_command",
        toolInput: { command },
        toolOutput: { exitCode: cmdResult.exitCode },
        timestamp: input.now(),
      });
      return cmdResult;
    },
  };
}

export async function executeSandboxedCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FactoryCommandResult> {
  if (signal?.aborted) {
    throw new OvernightTaskCancelledError();
  }
  const hasShellMeta = /[|&;<>`$\n]/.test(command);
  let executable = command;
  let args: string[] = [];
  let useShell = hasShellMeta;

  if (!hasShellMeta) {
    const parsed = splitCommandLine(command);
    if (parsed.length === 0 || parsed[0] === undefined) {
      throw new Error("Command line cannot be empty.");
    }
    executable = parsed[0];
    args = parsed.slice(1);
    if (
      NodeProcess.platform === "win32" &&
      NodePath.isAbsolute(executable) &&
      !(await pathAccessibleAsync(executable))
    ) {
      let candidate = executable;
      for (let i = 1; i < parsed.length; i += 1) {
        candidate = `${candidate} ${parsed[i]!}`;
        if (await pathAccessibleAsync(candidate)) {
          executable = candidate;
          args = parsed.slice(i + 1);
          break;
        }
      }
    }
    if (
      NodeProcess.platform === "win32" &&
      (/\.(?:cmd|bat)$/i.test(executable) ||
        ["npm", "pnpm", "npx", "yarn"].includes(executable.toLowerCase()))
    ) {
      useShell = true;
      executable = command;
      args = [];
    }
  }

  const childEnv: Record<string, string> = sanitizeChildEnv(env);
  // Prevent Node's `node --test` recursion guard from silently skipping isolated worktree tests
  // when OvernightFactory itself is executed inside a parent `node --test` process.
  delete childEnv.NODE_TEST_CONTEXT;

  return new Promise<FactoryCommandResult>((resolveResult, rejectResult) => {
    if (signal?.aborted) {
      rejectResult(new OvernightTaskCancelledError());
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const stdoutDec = new NodeStringDecoder.StringDecoder("utf8");
    const stderrDec = new NodeStringDecoder.StringDecoder("utf8");

    const child = NodeChildProcess.spawn(executable, args, {
      cwd,
      env: childEnv,
      shell: useShell,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: NodeProcess.platform !== "win32",
    });

    const terminateChildTree = () => {
      killProcessTreeBestEffort(child, "SIGTERM");
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy failures.
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateChildTree();
      rejectResult(new OvernightTaskCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      terminateChildTree();
      rejectResult(new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stdoutDec.write(chunk);
      if (stdout.length < 512 * 1024) {
        stdout += text;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stderrDec.write(chunk);
      if (stderr.length < 512 * 1024) {
        stderr += text;
      }
    });

    child.stdout?.on("error", () => {
      // Ignore transient pipe errors on termination.
    });
    child.stderr?.on("error", () => {
      // Ignore transient pipe errors on termination.
    });

    child.once("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      rejectResult(err);
    });

    child.once("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      stdout += stdoutDec.end();
      stderr += stderrDec.end();
      const combinedOutput = [stdout.trim(), stderr.trim()].filter((s) => s.length > 0).join("\n");
      resolveResult({
        exitCode: code ?? 1,
        stdout,
        stderr,
        combinedOutput,
      });
    });
  });
}
