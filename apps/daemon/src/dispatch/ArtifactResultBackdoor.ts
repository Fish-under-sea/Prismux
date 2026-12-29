import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeProcess from "node:process";
import type {
  AntigravityGuardDecision,
  DispatchArtifactDiffStats,
  DispatchTaskArtifact,
} from "@prismux/protocol";
import {
  AntigravityGuardDeniedError,
  AntigravityPolicyGuard,
} from "../security/AntigravityPolicyGuard.js";
import { sanitizeChildEnv } from "../core/CoreServerSupervisor.js";

const GIT_INSPECTION_TIMEOUT_MS = 15_000;
const GIT_INSPECTION_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface ArtifactExtractionInput {
  taskId: string;
  threadId: string;
  workspacePath: string;
  finalAssistantText?: string;
  modifiedFiles?: readonly string[];
  diffStats?: DispatchArtifactDiffStats;
  provider?: string;
  modelId?: string;
  branchName?: string;
  commitSha?: string;
  testPassed?: boolean;
  baseRef?: string;
  skipGitInspection?: boolean;
}

export interface ArtifactResultBackdoorOptions {
  policyGuard?: AntigravityPolicyGuard;
  now?: () => number;
}

interface GitDiffSnapshot {
  modifiedFiles: string[];
  diffStats: DispatchArtifactDiffStats;
}

const TASKKILL_TIMEOUT_MS = 5_000;

function buildGitInspectionEnv(): Record<string, string> {
  return {
    ...sanitizeChildEnv(NodeProcess.env),
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
}

function killGitProcessTreeBestEffort(child: NodeChildProcess.ChildProcess): void {
  const pid = child.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    try {
      child.kill("SIGKILL");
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
  if (pid > 1 && pid !== NodeProcess.pid) {
    try {
      NodeProcess.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Process group may already have exited; fall back to direct pid.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

function runGitSafe(cwd: string, args: string[]): string | null {
  try {
    return NodeChildProcess.execFileSync("git", args, {
      cwd,
      env: buildGitInspectionEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: GIT_INSPECTION_TIMEOUT_MS,
      maxBuffer: GIT_INSPECTION_MAX_BUFFER_BYTES,
    });
  } catch {
    return null;
  }
}

function runGitSafeAsync(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    const finish = (value: string | null) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    let child: ReturnType<typeof NodeChildProcess.spawn>;
    try {
      child = NodeChildProcess.spawn("git", args, {
        cwd,
        env: buildGitInspectionEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: NodeProcess.platform !== "win32",
      });
    } catch {
      finish(null);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      stdoutBytes += buf.length;
      if (stdoutBytes > GIT_INSPECTION_MAX_BUFFER_BYTES) {
        overflowed = true;
        killGitProcessTreeBestEffort(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stdout?.on("error", () => {
      // Ignore pipe teardown errors.
    });
    child.stderr?.resume();
    child.stderr?.on("error", () => {
      // Ignore pipe teardown errors.
    });

    const timeoutGuard = setTimeout(() => {
      timedOut = true;
      killGitProcessTreeBestEffort(child);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy failures.
      }
      finish(null);
    }, GIT_INSPECTION_TIMEOUT_MS);
    timeoutGuard.unref?.();

    child.once("error", () => {
      clearTimeout(timeoutGuard);
      finish(null);
    });

    child.once("close", (code) => {
      clearTimeout(timeoutGuard);
      if (timedOut || overflowed || code !== 0) {
        finish(null);
        return;
      }
      finish(Buffer.concat(stdoutChunks).toString("utf8"));
    });
  });
}

function parseNumstatOutput(raw: string): {
  files: string[];
  insertions: number;
  deletions: number;
} {
  const files: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts[0]!;
    const delRaw = parts[1]!;
    const filePath = parts.slice(2).join("\t").trim();
    if (filePath.length > 0) {
      files.push(filePath);
    }
    if (/^\d+$/.test(addRaw)) {
      insertions += Number.parseInt(addRaw, 10);
    }
    if (/^\d+$/.test(delRaw)) {
      deletions += Number.parseInt(delRaw, 10);
    }
  }
  return { files, insertions, deletions };
}

function parsePorcelainUntracked(raw: string): string[] {
  const files: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    const pathPart = line.slice(3).trim();
    if (status === "??" && pathPart.length > 0) {
      files.push(pathPart);
    }
  }
  return files;
}

function inspectWorkspaceGitDiff(workspacePath: string, baseRef?: string): GitDiffSnapshot | null {
  if (!workspacePath || !NodeFS.existsSync(workspacePath)) {
    return null;
  }
  const inside = runGitSafe(workspacePath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    return null;
  }

  // 1. Inspect uncommitted working-tree + staged diff against HEAD (or empty index).
  const workingNumstat =
    runGitSafe(workspacePath, ["diff", "--numstat", "HEAD"]) ??
    runGitSafe(workspacePath, ["diff", "--numstat"]) ??
    "";
  const parsedWorking = parseNumstatOutput(workingNumstat);

  const porcelain =
    runGitSafe(workspacePath, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain=v1",
      "-uall",
    ]) ?? "";
  const untracked = parsePorcelainUntracked(porcelain);

  const combinedFiles = Array.from(new Set([...parsedWorking.files, ...untracked]));
  if (combinedFiles.length > 0 || parsedWorking.insertions > 0 || parsedWorking.deletions > 0) {
    return {
      modifiedFiles: combinedFiles,
      diffStats: {
        filesChanged: combinedFiles.length,
        insertions: parsedWorking.insertions,
        deletions: parsedWorking.deletions,
      },
    };
  }

  // 2. If working tree is clean, inspect committed changes against baseRef (or HEAD~1).
  const refToDiff = baseRef?.trim() || "HEAD~1";
  const commitNumstat = runGitSafe(workspacePath, ["diff", "--numstat", refToDiff, "HEAD"]);
  if (commitNumstat !== null && commitNumstat.trim().length > 0) {
    const parsedCommit = parseNumstatOutput(commitNumstat);
    const commitFiles = Array.from(new Set(parsedCommit.files));
    return {
      modifiedFiles: commitFiles,
      diffStats: {
        filesChanged: commitFiles.length,
        insertions: parsedCommit.insertions,
        deletions: parsedCommit.deletions,
      },
    };
  }

  return {
    modifiedFiles: [],
    diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
  };
}

async function inspectWorkspaceGitDiffAsync(
  workspacePath: string,
  baseRef?: string,
): Promise<GitDiffSnapshot | null> {
  if (!workspacePath) {
    return null;
  }
  try {
    await NodeFSP.access(workspacePath);
  } catch {
    return null;
  }

  const inside = await runGitSafeAsync(workspacePath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") {
    return null;
  }

  // 1. Inspect uncommitted working-tree + staged diff and untracked files in parallel
  // so daemon event loop stays 100% non-blocking and halves Windows process spawn latency.
  const [headNumstat, porcelainRaw] = await Promise.all([
    runGitSafeAsync(workspacePath, ["diff", "--numstat", "HEAD"]),
    runGitSafeAsync(workspacePath, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain=v1",
      "-uall",
    ]),
  ]);
  const workingNumstat =
    headNumstat ?? (await runGitSafeAsync(workspacePath, ["diff", "--numstat"])) ?? "";
  const parsedWorking = parseNumstatOutput(workingNumstat);
  const untracked = parsePorcelainUntracked(porcelainRaw ?? "");

  const combinedFiles = Array.from(new Set([...parsedWorking.files, ...untracked]));
  if (combinedFiles.length > 0 || parsedWorking.insertions > 0 || parsedWorking.deletions > 0) {
    return {
      modifiedFiles: combinedFiles,
      diffStats: {
        filesChanged: combinedFiles.length,
        insertions: parsedWorking.insertions,
        deletions: parsedWorking.deletions,
      },
    };
  }

  // 2. If working tree is clean, inspect committed changes against baseRef (or HEAD~1).
  const refToDiff = baseRef?.trim() || "HEAD~1";
  const commitNumstat = await runGitSafeAsync(workspacePath, [
    "diff",
    "--numstat",
    refToDiff,
    "HEAD",
  ]);
  if (commitNumstat !== null && commitNumstat.trim().length > 0) {
    const parsedCommit = parseNumstatOutput(commitNumstat);
    const commitFiles = Array.from(new Set(parsedCommit.files));
    return {
      modifiedFiles: commitFiles,
      diffStats: {
        filesChanged: commitFiles.length,
        insertions: parsedCommit.insertions,
        deletions: parsedCommit.deletions,
      },
    };
  }

  return {
    modifiedFiles: [],
    diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
  };
}

function resolveExplicitFiles(modifiedFiles: readonly string[] | undefined): string[] | undefined {
  if (modifiedFiles === undefined) {
    return undefined;
  }
  return Array.from(
    new Set(modifiedFiles.map((file) => file.trim()).filter((file) => file.length > 0)),
  );
}

function shouldInspectGit(
  input: ArtifactExtractionInput,
  explicitFiles: string[] | undefined,
): boolean {
  if (input.skipGitInspection === true) {
    return false;
  }
  // Short-circuit: when caller supplies both non-empty modifiedFiles and diffStats,
  // git snapshot values would be discarded completely — skip spawning 3-4 git processes.
  if (explicitFiles !== undefined && explicitFiles.length > 0 && input.diffStats !== undefined) {
    return false;
  }
  return true;
}

function condenseAssistantText(rawText: string | undefined): string {
  if (!rawText) {
    return "";
  }
  const withoutCodeFences = rawText.replace(/```[\s\S]*?```/g, " ").trim();
  const lines = withoutCodeFences
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\d.\s]+/, "").trim())
    .filter((line) => line.length > 0);
  const firstMeaningful = lines.slice(0, 2).join("；");
  const normalized = firstMeaningful.replace(/\s+/g, " ").trim();
  if (normalized.length <= 180) {
    return normalized;
  }
  return `${normalized.slice(0, 177)}...`;
}

/**
 * Artifact & Result Backdoor:
 * Extracts structured deliverables directly on Stop hook / task completion without triggering
 * a heavy Oracle second-review LLM pass, and enforces that Stop hooks NEVER auto-re-invoke
 * personal Antigravity (AGY) without human confirmation.
 */
export class ArtifactResultBackdoor {
  private readonly policyGuard: AntigravityPolicyGuard;
  private readonly now: () => number;

  constructor(options: ArtifactResultBackdoorOptions = {}) {
    this.policyGuard = options.policyGuard ?? new AntigravityPolicyGuard();
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * @deprecated Use {@link extractArtifactAsync} instead. Retained solely for legacy synchronous unit tests.
   */
  extractArtifact(input: ArtifactExtractionInput): DispatchTaskArtifact {
    const explicitFiles = resolveExplicitFiles(input.modifiedFiles);
    const gitSnapshot = shouldInspectGit(input, explicitFiles)
      ? inspectWorkspaceGitDiff(input.workspacePath, input.baseRef)
      : null;

    return this.buildArtifactFromSnapshot(input, explicitFiles, gitSnapshot);
  }

  /**
   * Non-blocking async variant of `extractArtifact()` that runs Git diff/status inspection
   * via async `execFile` + `Promise.all`, keeping the daemon event loop responsive.
   */
  async extractArtifactAsync(input: ArtifactExtractionInput): Promise<DispatchTaskArtifact> {
    const explicitFiles = resolveExplicitFiles(input.modifiedFiles);
    const gitSnapshot = shouldInspectGit(input, explicitFiles)
      ? await inspectWorkspaceGitDiffAsync(input.workspacePath, input.baseRef)
      : null;

    return this.buildArtifactFromSnapshot(input, explicitFiles, gitSnapshot);
  }

  private buildArtifactFromSnapshot(
    input: ArtifactExtractionInput,
    explicitFiles: string[] | undefined,
    gitSnapshot: GitDiffSnapshot | null,
  ): DispatchTaskArtifact {
    const modifiedFiles =
      explicitFiles !== undefined && explicitFiles.length > 0
        ? explicitFiles
        : (gitSnapshot?.modifiedFiles ?? explicitFiles ?? []);

    const diffStats: DispatchArtifactDiffStats =
      input.diffStats !== undefined
        ? {
            filesChanged: Math.max(0, Math.trunc(input.diffStats.filesChanged)),
            insertions: Math.max(0, Math.trunc(input.diffStats.insertions)),
            deletions: Math.max(0, Math.trunc(input.diffStats.deletions)),
          }
        : gitSnapshot !== null
          ? {
              filesChanged: Math.max(modifiedFiles.length, gitSnapshot.diffStats.filesChanged),
              insertions: gitSnapshot.diffStats.insertions,
              deletions: gitSnapshot.diffStats.deletions,
            }
          : {
              filesChanged: modifiedFiles.length,
              insertions: 0,
              deletions: 0,
            };

    const finalAssistantText = (input.finalAssistantText ?? "").trim();
    const headline = condenseAssistantText(finalAssistantText);

    const testBadge =
      input.testPassed === true
        ? "，单测已通过"
        : input.testPassed === false
          ? "，单测存在失败项需排查"
          : "";
    const branchBadge = input.branchName ? `（分支 ${input.branchName}）` : "";
    const diffClause =
      diffStats.filesChanged > 0
        ? `共改动 ${diffStats.filesChanged} 个文件（+${diffStats.insertions}/-${diffStats.deletions} 行）`
        : "未产生文件变更";

    const plainLanguageSummary = headline
      ? `已完成交付${branchBadge}：${headline}；${diffClause}${testBadge}。`
      : `任务 ${input.taskId} 已完成交付${branchBadge}：${diffClause}${testBadge}。`;

    return {
      taskId: input.taskId,
      threadId: input.threadId,
      workspacePath: input.workspacePath,
      finalAssistantText,
      modifiedFiles,
      diffStats,
      plainLanguageSummary,
      extractedAt: new Date(this.now()).toISOString(),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      ...(input.testPassed !== undefined ? { testPassed: input.testPassed } : {}),
    };
  }

  /**
   * Formats a plain-Chinese direct reply ready for QQ / Gmail / Desktop commander UI,
   * skipping any heavy Oracle second-review pass.
   */
  formatDirectReply(
    artifact: DispatchTaskArtifact,
    channel: "qq" | "gmail" | "desktop" = "qq",
  ): string {
    const filePreview =
      artifact.modifiedFiles.length > 0
        ? artifact.modifiedFiles.slice(0, 6).join("、") +
          (artifact.modifiedFiles.length > 6 ? ` 等共 ${artifact.modifiedFiles.length} 个文件` : "")
        : "无文件变更";

    const statsLine = `变更统计：${artifact.diffStats.filesChanged} 个文件（+${artifact.diffStats.insertions} / -${artifact.diffStats.deletions}）`;
    const fileLine = `涉及文件：${filePreview}`;
    const branchLine = artifact.branchName ? `交付分支：${artifact.branchName}` : undefined;

    if (channel === "qq") {
      return [
        `【任务完工直达回执】${artifact.plainLanguageSummary}`,
        statsLine,
        fileLine,
        ...(branchLine ? [branchLine] : []),
      ].join("\n");
    }

    return [
      artifact.plainLanguageSummary,
      statsLine,
      fileLine,
      ...(branchLine ? [branchLine] : []),
    ].join("\n");
  }

  /**
   * Evaluates whether a Stop-hook completion may trigger an automated follow-up callback.
   * Personal Antigravity (AGY) is NEVER permitted to be auto-re-invoked on Stop hook
   * without explicit human confirmation.
   */
  evaluateStopCallback(
    targetProvider: string,
    options?: { humanConfirmed?: boolean },
  ): AntigravityGuardDecision {
    return this.policyGuard.evaluateStopHookCallback(targetProvider, options);
  }

  assertStopCallbackAllowed(
    targetProvider: string,
    options?: { humanConfirmed?: boolean },
  ): AntigravityGuardDecision {
    const decision = this.evaluateStopCallback(targetProvider, options);
    if (!decision.allowed) {
      throw new AntigravityGuardDeniedError(
        decision.code ?? "AGY_CONTROLLED_AGENT_LOCKED",
        decision.reason,
        decision,
      );
    }
    return decision;
  }
}
