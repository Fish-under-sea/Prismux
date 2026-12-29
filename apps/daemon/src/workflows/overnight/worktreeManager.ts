import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";
import { BRAND } from "@prismux/protocol";
import { writeFileAtomic } from "../../utils/atomicWrite.js";
import {
  DEFAULT_STALE_FACTORY_WORKTREE_AGE_MS,
  type FactoryWorktreeLocationMode,
  type StaleFactoryWorktreesSweepResult,
} from "./types.js";

const WIN32_SWEEP_RM_RETRY_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
const WIN32_SWEEP_RM_MAX_ATTEMPTS = 5;
const WIN32_SWEEP_RM_BASE_DELAY_MS = 80;

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function rmEntryWithWin32Retry(targetPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await NodeFSP.rm(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === "ENOENT") {
        return;
      }
      if (
        NodeProcess.platform === "win32" &&
        code !== undefined &&
        WIN32_SWEEP_RM_RETRY_CODES.has(code) &&
        attempt < WIN32_SWEEP_RM_MAX_ATTEMPTS - 1
      ) {
        await NodeTimersPromises.setTimeout(WIN32_SWEEP_RM_BASE_DELAY_MS * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

export async function computeEntryBytesSafe(targetPath: string, depth = 0): Promise<number> {
  if (depth > 12) return 0;
  try {
    const st = await NodeFSP.lstat(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    const entries = await NodeFSP.readdir(targetPath);
    let total = 0;
    for (const entry of entries) {
      total += await computeEntryBytesSafe(NodePath.join(targetPath, entry), depth + 1);
    }
    return total;
  } catch {
    return 0;
  }
}

export async function readPrismuxWorktreeSettingsAsync(): Promise<{
  readonly mode: FactoryWorktreeLocationMode;
  readonly customDir: string;
}> {
  const home = NodeOS.homedir();
  const prismuxHome =
    NodeProcess.env["PRISMUX_HOME"]?.trim() || NodePath.join(home, `.${BRAND.appSlug}`);
  for (const candidate of [
    NodePath.join(prismuxHome, "userdata", "settings.json"),
    NodePath.join(prismuxHome, "dev", "settings.json"),
  ]) {
    let raw: string;
    try {
      raw = await NodeFSP.readFile(candidate, "utf8");
    } catch {
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const rawDir =
        typeof parsed["worktreesDirectory"] === "string" ? parsed["worktreesDirectory"].trim() : "";
      const rawMode = parsed["worktreeLocationMode"];
      const validMode =
        rawMode === "project-sibling" ||
        rawMode === "project-inside" ||
        rawMode === "prismux-home" ||
        rawMode === "custom"
          ? rawMode
          : null;
      return {
        mode: validMode ?? (rawDir !== "" ? "custom" : "project-sibling"),
        customDir: rawDir,
      };
    } catch {
      // Ignore unreadable settings and try fallback.
    }
  }
  return { mode: "project-sibling", customDir: "" };
}

export async function ensureInsideFactoryGitExcludeAsync(repoPath: string): Promise<void> {
  const gitEntry = NodePath.join(repoPath, ".git");
  const excludePath = NodePath.join(gitEntry, "info", "exclude");
  try {
    await NodeFSP.access(gitEntry);
  } catch {
    return;
  }
  try {
    let existing = "";
    try {
      existing = await NodeFSP.readFile(excludePath, "utf8");
    } catch (readErr) {
      if (getErrnoCode(readErr) !== "ENOENT") {
        return;
      }
    }
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (
      lines.includes("/.prismux/worktrees/") ||
      lines.includes(".prismux/worktrees/") ||
      lines.includes(".prismux/worktrees")
    ) {
      return;
    }
    await NodeFSP.mkdir(NodePath.dirname(excludePath), { recursive: true });
    const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
    await writeFileAtomic(
      excludePath,
      `${prefix}# Prismux managed worktrees\n/.prismux/worktrees/\n`,
    );
  } catch {
    // Best-effort local exclude write.
  }
}

/** Asynchronously resolves the factory worktree parent folder aligned with ServerSettings worktreeLocationMode. */
export async function resolveFactoryWorktreeRootForRepoAsync(repoPath: string): Promise<string> {
  const resolvedRepo = NodePath.resolve(repoPath);
  const repoName = NodePath.basename(resolvedRepo) || "workspace";
  const repoParent = NodePath.dirname(resolvedRepo);
  const home = NodeOS.homedir();
  const prismuxHome =
    NodeProcess.env["PRISMUX_HOME"]?.trim() || NodePath.join(home, `.${BRAND.appSlug}`);
  const defaultHomeWorktrees = NodePath.join(prismuxHome, "worktrees");
  const { mode, customDir } = await readPrismuxWorktreeSettingsAsync();

  if (mode === "custom" && customDir !== "") {
    const expanded =
      customDir.startsWith("~/") || customDir.startsWith("~\\")
        ? NodePath.join(home, customDir.slice(2))
        : customDir === "~"
          ? home
          : customDir;
    if (NodePath.isAbsolute(expanded)) {
      const resolvedCustom = NodePath.resolve(expanded);
      if (NodePath.dirname(resolvedCustom) !== resolvedCustom) {
        return NodePath.join(resolvedCustom, repoName, "factory-jobs");
      }
    }
  }
  if (mode === "prismux-home") {
    return NodePath.join(defaultHomeWorktrees, repoName, "factory-jobs");
  }
  if (mode === "project-inside" && repoParent !== resolvedRepo) {
    await ensureInsideFactoryGitExcludeAsync(resolvedRepo);
    return NodePath.join(resolvedRepo, ".prismux", "worktrees", "factory-jobs");
  }
  if (repoParent && repoParent !== resolvedRepo) {
    return NodePath.join(repoParent, ".prismux-worktrees", repoName, "factory-jobs");
  }
  return NodePath.join(defaultHomeWorktrees, repoName, "factory-jobs");
}

/** Non-blocking alias retained for export backwards compatibility (zero sync FS). */
export const resolveFactoryWorktreeRootForRepo = resolveFactoryWorktreeRootForRepoAsync;

/**
 * Sweeps crashed factory worktree directories older than `maxAgeMs` (default 24h)
 * across the base temp dir and any resolved `factory-jobs` roots without following symlinks.
 */
export async function sweepStaleFactoryWorktrees(
  options: {
    baseDir?: string;
    extraDirs?: readonly string[];
    maxAgeMs?: number;
    nowMs?: number;
  } = {},
): Promise<StaleFactoryWorktreesSweepResult> {
  const baseDir = NodePath.resolve(
    options.baseDir ?? NodePath.join(NodeOS.tmpdir(), `${BRAND.appSlug}-factory-worktrees`),
  );
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_STALE_FACTORY_WORKTREE_AGE_MS);
  const nowMs = options.nowMs ?? Date.now();
  const removedPaths: string[] = [];
  const errors: string[] = [];
  let freedBytes = 0;

  const seenDirs = new Set<string>();
  const dirsToScan: string[] = [];
  for (const rawDir of [baseDir, ...(options.extraDirs ?? [])]) {
    const resolvedDir = NodePath.resolve(rawDir);
    const key = NodeProcess.platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    dirsToScan.push(resolvedDir);
  }

  for (const scanDir of dirsToScan) {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(scanDir);
    } catch {
      continue;
    }

    for (const name of entries) {
      const fullPath = NodePath.join(scanDir, name);
      try {
        const st = await NodeFSP.lstat(fullPath);
        if (st.isSymbolicLink()) {
          continue;
        }
        if (nowMs - st.mtimeMs < maxAgeMs) {
          continue;
        }
        const bytes = st.isDirectory() ? await computeEntryBytesSafe(fullPath) : st.size;
        await rmEntryWithWin32Retry(fullPath);
        removedPaths.push(fullPath);
        freedBytes += bytes;
      } catch (err) {
        errors.push(`${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { scannedDir: baseDir, scannedDirs: dirsToScan, removedPaths, freedBytes, errors };
}

/** Discovers existing `factory-jobs` directories under Prismux's configured worktree roots. */
export async function discoverConfiguredFactoryJobDirs(
  repoPaths: Iterable<string>,
): Promise<string[]> {
  const dirs = new Set<string>();
  for (const repoPath of repoPaths) {
    if (repoPath.trim().length > 0) {
      dirs.add(await resolveFactoryWorktreeRootForRepoAsync(repoPath));
    }
  }
  const home = NodeOS.homedir();
  const prismuxHome =
    NodeProcess.env["PRISMUX_HOME"]?.trim() || NodePath.join(home, `.${BRAND.appSlug}`);
  const rootsToProbe = [NodePath.join(prismuxHome, "worktrees")];
  const { mode, customDir } = await readPrismuxWorktreeSettingsAsync();
  if (mode === "custom" && customDir !== "") {
    const expanded =
      customDir.startsWith("~/") || customDir.startsWith("~\\")
        ? NodePath.join(home, customDir.slice(2))
        : customDir === "~"
          ? home
          : customDir;
    if (NodePath.isAbsolute(expanded)) {
      rootsToProbe.push(NodePath.resolve(expanded));
    }
  }
  for (const root of rootsToProbe) {
    let repoDirs: string[];
    try {
      repoDirs = await NodeFSP.readdir(root);
    } catch {
      continue;
    }
    for (const entry of repoDirs) {
      const candidate = NodePath.join(root, entry, "factory-jobs");
      try {
        await NodeFSP.access(candidate);
        dirs.add(candidate);
      } catch {
        // Ignore missing or inaccessible factory-jobs directory.
      }
    }
  }
  return [...dirs];
}
