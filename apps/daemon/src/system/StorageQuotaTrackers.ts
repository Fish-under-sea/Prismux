import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { daemonCollection } from "../storage/DaemonStateDb.js";
import { writeFileAtomic } from "../utils/atomicWrite.js";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function renameWithWinRetryAsync(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await NodeFSP.rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        NodeProcess.platform === "win32" &&
        attempt < 20 &&
        (code === "EBUSY" || code === "EPERM" || code === "EACCES")
      ) {
        await NodeTimersPromises.setTimeout(50);
        continue;
      }
      throw error;
    }
  }
}

async function readJsonProtectedAsync(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await NodeFSP.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    let time = Date.now();
    while (await pathExistsAsync(`${file}.corrupt-${time}`)) {
      time += 1;
    }
    const backup = `${file}.corrupt-${time}`;
    console.warn("JSON 文件损坏，正在备份到", backup);
    try {
      await renameWithWinRetryAsync(file, backup);
    } catch {
      // Best-effort backup move on corrupt JSON.
    }
    return undefined;
  }
}

export type StorageScope = "prismux" | "agent" | "project";
export type StorageSurgeLevel = "none" | "rising" | "surging";
export type AgentArtifactKey = "dsh" | "antigravity" | "codex" | "pi" | "claude" | "opencode";

export interface StorageSurgeEntry {
  id: string;
  scope: StorageScope;
  name: string;
  path: string;
  bytes: number;
  delta7dBytes: number;
  delta24hBytes: number;
  surgeLevel: StorageSurgeLevel;
  tier: "disposable" | "managed" | "protected";
  cleanable: boolean;
}

export interface StorageAutoCleanupConfig {
  stateDbWalMaintenance: boolean;
  orphanAttachmentRetentionDays: number;
  archivedArtifactRetentionDays: number;
  sessionMediaRetentionDays: number;
  autoCleanDisposableOverQuota: boolean;
  lastRunAt: string | null;
  lastRunFreedBytes: number;
  lastRunRemovedCount: number;
}

export interface RegisteredProjectInfo {
  projectId: string;
  title: string;
  workspaceRoot: string;
}

export interface StorageLocationSettingsSnapshot {
  worktreeLocationMode: "project-sibling" | "project-inside" | "custom" | "prismux-home";
  worktreesDirectory?: string;
  previousWorktreesDirectories: string[];
  artifactLocationMode: "project-sibling" | "project-inside" | "custom" | "prismux-home";
  artifactsDirectory?: string;
  previousArtifactsDirectories: string[];
}

export interface ThreadRetentionSnapshot {
  available: boolean;
  activeThreadIds: Set<string>;
  archivedThreadAtMs: Map<string, number>;
  deletedThreadIds: Set<string>;
}

export interface StorageDailySnapshot {
  date: string;
  entries: Record<string, number>;
}

export interface AgentDirectorySpec {
  key: AgentArtifactKey;
  id: string;
  name: string;
  roots: string[];
}

export const DEFAULT_AUTO_CLEANUP_CONFIG: StorageAutoCleanupConfig = {
  stateDbWalMaintenance: true,
  orphanAttachmentRetentionDays: 14,
  archivedArtifactRetentionDays: 30,
  sessionMediaRetentionDays: 14,
  autoCleanDisposableOverQuota: true,
  lastRunAt: null,
  lastRunFreedBytes: 0,
  lastRunRemovedCount: 0,
};

const MAX_SNAPSHOT_DAYS = 30;
const SURGING_MIN_BYTES = 50 * 1024 * 1024; // 50 MiB
const SURGING_RATIO_MIN_BYTES = 10 * 1024 * 1024; // 10 MiB
const SURGING_RATIO_THRESHOLD = 0.3;
const RISING_MIN_BYTES = 5 * 1024 * 1024; // 5 MiB
const RISING_RATIO_MIN_BYTES = 2 * 1024 * 1024; // 2 MiB
const RISING_RATIO_THRESHOLD = 0.2;

const AGENT_PROTECTED_NAME_RE =
  /^(?:auth|cred|credentials|secret|secrets|token|key|settings|config|skills|plugins|prompts|commands|extensions|agents|hooks|mcp|claude\.md|agents\.md|gemini\.md|memory|rules|profiles|bin|builtin|\.credentials\.json|models_cache\.json)$/i;

const AGENT_PROTECTED_EXT_RE = /\.(?:sqlite|sqlite3|db|key|enc|pem|toml|env)(?:-(?:wal|shm))?$/i;

export function normalizeFsKey(targetPath: string): string {
  const resolved = NodePath.resolve(targetPath);
  // oxlint-disable-next-line prismux/no-global-process-runtime -- @prismux/daemon is a standalone Node service outside the Effect HostProcess runtime
  return NodeOS.platform() === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Hardcoded server-side safety redline for third-party Agent home directories.
 * Credentials, configs, skills, plugins, prompts, rules, and SQLite databases are ALWAYS protected.
 */
export function isProtectedAgentPath(candidatePath: string, agentRoot: string): boolean {
  const resolvedTarget = NodePath.resolve(candidatePath);
  const resolvedRoot = NodePath.resolve(agentRoot);
  if (normalizeFsKey(resolvedTarget) === normalizeFsKey(resolvedRoot)) {
    return true;
  }
  const rel = NodePath.relative(resolvedRoot, resolvedTarget);
  if (rel === "" || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    return true;
  }
  const segments = rel.split(/[\\/]/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (
      AGENT_PROTECTED_NAME_RE.test(lower) ||
      AGENT_PROTECTED_EXT_RE.test(lower) ||
      lower.startsWith("auth.") ||
      lower.startsWith("settings.") ||
      lower.startsWith("config.") ||
      lower.startsWith("state_") ||
      lower.startsWith("goals_")
    ) {
      return true;
    }
  }
  return false;
}

export function defaultAgentSpecs(
  overrides?: Partial<Record<AgentArtifactKey, string | string[] | null>> | null,
): AgentDirectorySpec[] {
  if (overrides === null) {
    return [];
  }
  const home = NodeOS.homedir();
  const xdgConfig = NodeProcess.env["XDG_CONFIG_HOME"]?.trim() || NodePath.join(home, ".config");
  const xdgData =
    NodeProcess.env["XDG_DATA_HOME"]?.trim() || NodePath.join(home, ".local", "share");

  const defaults: Record<AgentArtifactKey, { id: string; name: string; roots: string[] }> = {
    dsh: {
      id: "agent:dsh",
      name: "DSH (~/.dsh)",
      roots: [NodePath.join(home, ".dsh")],
    },
    antigravity: {
      id: "agent:antigravity",
      name: "Antigravity (~/.gemini/antigravity/brain)",
      roots: [NodePath.join(home, ".gemini", "antigravity", "brain")],
    },
    codex: {
      id: "agent:codex",
      name: "Codex (~/.codex)",
      roots: [NodePath.join(home, ".codex")],
    },
    pi: {
      id: "agent:pi",
      name: "Pi (~/.pi)",
      roots: [NodePath.join(home, ".pi")],
    },
    claude: {
      id: "agent:claude",
      name: "Claude Code (~/.claude)",
      roots: [NodePath.join(home, ".claude")],
    },
    opencode: {
      id: "agent:opencode",
      name: "OpenCode (~/.local/share/opencode)",
      roots: [NodePath.join(xdgData, "opencode"), NodePath.join(xdgConfig, "opencode")],
    },
  };

  const keys: AgentArtifactKey[] = ["dsh", "antigravity", "codex", "pi", "claude", "opencode"];
  const specs: AgentDirectorySpec[] = [];
  for (const key of keys) {
    const base = defaults[key];
    const override = overrides?.[key];
    if (override === null) {
      continue;
    }
    const roots =
      override === undefined
        ? base.roots
        : (Array.isArray(override) ? override : [override])
            .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            .map((p) => NodePath.resolve(p));
    if (roots.length === 0) continue;
    specs.push({
      key,
      id: base.id,
      name: base.name,
      roots: roots.map((r) => NodePath.resolve(r)),
    });
  }
  return specs;
}

export interface AgentEntryClassification {
  tier: "disposable" | "managed" | "protected";
  cleanable: boolean;
  cleanAction?: "clean-agent-cache" | "clean-agent-managed";
  safetyNote: string;
}

const DISPOSABLE_NAMES_BY_AGENT: Record<AgentArtifactKey, ReadonlySet<string>> = {
  dsh: new Set([
    "logs",
    "log",
    "cache",
    "caches",
    "tmp",
    "temp",
    "debug",
    "shell-snapshots",
    "paste-cache",
    "backups",
    "recovery",
  ]),
  antigravity: new Set(["logs", "log", "cache", "tmp", "scratch"]),
  codex: new Set([
    "log",
    "logs",
    "tmp",
    "temp",
    "cache",
    "caches",
    "shell_snapshots",
    "shell-snapshots",
  ]),
  pi: new Set(["logs", "log", "cache", "caches", "tmp", "temp"]),
  claude: new Set([
    "debug",
    "paste-cache",
    "shell-snapshots",
    "file-history",
    "todos",
    "logs",
    "log",
    "cache",
    "tmp",
    "backups",
    "statsig",
  ]),
  opencode: new Set(["log", "logs", "cache", "caches", "tmp", "temp", "snapshot", "snapshots"]),
};

const MANAGED_NAMES_BY_AGENT: Record<AgentArtifactKey, ReadonlySet<string>> = {
  dsh: new Set([
    "sessions",
    "attachments",
    "whale-bubble-imgs",
    "history",
    "history.jsonl",
    "projects",
    "todos",
    "plans",
  ]),
  antigravity: new Set([]),
  codex: new Set(["sessions", "archived_sessions", "history.jsonl"]),
  pi: new Set(["sessions", "history", "history.jsonl"]),
  claude: new Set(["projects", "session-env", "plans", "history.jsonl"]),
  opencode: new Set(["storage", "sessions", "project"]),
};

export function classifyAgentTopLevelEntry(
  agentKey: AgentArtifactKey,
  entryName: string,
  entryPath: string,
  agentRoot: string,
  isConfigOnlyRoot: boolean,
): AgentEntryClassification {
  if (isConfigOnlyRoot || isProtectedAgentPath(entryPath, agentRoot)) {
    return {
      tier: "protected",
      cleanable: false,
      safetyNote: "核心凭据、配置、Skill 或数据库（硬编码只读保护）",
    };
  }
  const lower = entryName.toLowerCase();
  if (DISPOSABLE_NAMES_BY_AGENT[agentKey].has(lower)) {
    return {
      tier: "disposable",
      cleanable: true,
      cleanAction: "clean-agent-cache",
      safetyNote: "日志、调试缓存或临时快照（安全可一键清理，不影响会话和配置）",
    };
  }
  if (MANAGED_NAMES_BY_AGENT[agentKey].has(lower)) {
    return {
      tier: "managed",
      cleanable: true,
      cleanAction: "clean-agent-managed",
      safetyNote: "历史会话记录、附件或计划产物（需二次确认后清理）",
    };
  }
  return {
    tier: "protected",
    cleanable: false,
    safetyNote: "未分类 Agent 目录，默认受保护以防误删重要配置",
  };
}

/**
 * Checks whether a Git worktree has uncommitted changes.
 * Returns `true` (dirty / fail-closed) if changes exist OR if git cannot verify cleanly.
 */
export async function isGitWorktreeDirty(worktreePath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", worktreePath, "status", "--porcelain", "--untracked-files=normal"],
      { timeout: 4_000, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    return stdout.trim().length > 0;
  } catch {
    // If `.git` does not exist at all, it's a leftover plain directory rather than an active git repo.
    const dotGit = NodePath.join(worktreePath, ".git");
    if (!(await pathExistsAsync(dotGit))) {
      return false;
    }
    // Otherwise fail-closed to protect uncommitted work.
    return true;
  }
}

export async function readStorageLocationSettings(
  baseDir: string,
): Promise<StorageLocationSettingsSnapshot> {
  const fallback: StorageLocationSettingsSnapshot = {
    worktreeLocationMode: "project-sibling",
    previousWorktreesDirectories: [],
    artifactLocationMode: "project-sibling",
    previousArtifactsDirectories: [],
  };
  const candidates = [
    NodePath.join(baseDir, "userdata", "settings.json"),
    NodePath.join(baseDir, "settings.json"),
  ];
  for (const settingsPath of candidates) {
    try {
      const raw = await NodeFSP.readFile(settingsPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const validModes = new Set(["project-sibling", "project-inside", "custom", "prismux-home"]);
      const wtMode =
        typeof parsed["worktreeLocationMode"] === "string" &&
        validModes.has(parsed["worktreeLocationMode"])
          ? (parsed[
              "worktreeLocationMode"
            ] as StorageLocationSettingsSnapshot["worktreeLocationMode"])
          : "project-sibling";
      const artMode =
        typeof parsed["artifactLocationMode"] === "string" &&
        validModes.has(parsed["artifactLocationMode"])
          ? (parsed[
              "artifactLocationMode"
            ] as StorageLocationSettingsSnapshot["artifactLocationMode"])
          : "project-sibling";
      const wtDir =
        typeof parsed["worktreesDirectory"] === "string" &&
        parsed["worktreesDirectory"].trim().length > 0
          ? parsed["worktreesDirectory"].trim()
          : undefined;
      const artDir =
        typeof parsed["artifactsDirectory"] === "string" &&
        parsed["artifactsDirectory"].trim().length > 0
          ? parsed["artifactsDirectory"].trim()
          : undefined;
      const prevWt = Array.isArray(parsed["previousWorktreesDirectories"])
        ? parsed["previousWorktreesDirectories"].filter(
            (v): v is string => typeof v === "string" && v.trim().length > 0,
          )
        : [];
      const prevArt = Array.isArray(parsed["previousArtifactsDirectories"])
        ? parsed["previousArtifactsDirectories"].filter(
            (v): v is string => typeof v === "string" && v.trim().length > 0,
          )
        : [];
      return {
        worktreeLocationMode: wtMode,
        ...(wtDir !== undefined ? { worktreesDirectory: wtDir } : {}),
        previousWorktreesDirectories: prevWt,
        artifactLocationMode: artMode,
        ...(artDir !== undefined ? { artifactsDirectory: artDir } : {}),
        previousArtifactsDirectories: prevArt,
      };
    } catch {
      // try next candidate
    }
  }
  return fallback;
}

interface StorageConnection {
  coreServerUrl?: string;
  coreToken?: string;
}
export class StorageClient {
  private readonly url: string | undefined;
  private token: string | undefined;
  constructor(options: StorageConnection) {
    this.url = options.coreServerUrl;
    this.token = options.coreToken;
  }
  setToken(value: string) {
    this.token = value;
  }
  private async request(action: string) {
    if (!this.url || !this.token) return undefined;
    try {
      const url = new URL(this.url);
      if (url.protocol === "ws:") url.protocol = "http:";
      if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") return undefined;
      const res = await fetch(new URL("/api/internal/storage/" + action, url.origin), {
        method: action === "wal-checkpoint" ? "POST" : "GET",
        headers: { Authorization: "Bearer " + this.token },
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return undefined;
      }
      const body: unknown = await res.json();
      if (!body || typeof body !== "object") return undefined;
      const record = body as Record<string, unknown>;
      return record.ok === false ? undefined : record;
    } catch {
      return undefined;
    }
  }
  async projects(): Promise<RegisteredProjectInfo[]> {
    const data = await this.request("registered-projects");
    const projects = data?.projects ?? data;
    return Array.isArray(projects)
      ? projects.filter(
          (p): p is RegisteredProjectInfo =>
            typeof p?.projectId === "string" &&
            typeof p.title === "string" &&
            typeof p.workspaceRoot === "string",
        )
      : [];
  }
  async retention(): Promise<ThreadRetentionSnapshot> {
    const data = await this.request("thread-retention");
    const empty = {
      available: false,
      activeThreadIds: new Set<string>(),
      archivedThreadAtMs: new Map<string, number>(),
      deletedThreadIds: new Set<string>(),
    };
    const ids = (v: unknown): v is string[] =>
      Array.isArray(v) && v.every((id) => typeof id === "string" && id.length > 0);
    if (data?.available !== true || !ids(data.activeThreadIds) || !ids(data.deletedThreadIds))
      return empty;
    const archived = data.archivedThreadAtMs;
    if (!archived || typeof archived !== "object") return empty;
    for (const pair of Array.isArray(archived) ? archived : Object.entries(archived)) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string" || !Number.isFinite(pair[1]))
        return empty;
      empty.archivedThreadAtMs.set(pair[0], pair[1]);
    }
    return {
      ...empty,
      available: true,
      activeThreadIds: new Set(data.activeThreadIds),
      deletedThreadIds: new Set(data.deletedThreadIds),
    };
  }
  async checkpoint() {
    const data = await this.request("wal-checkpoint");
    return {
      found: data?.found === true,
      freedBytes: typeof data?.freedBytes === "number" ? data.freedBytes : 0,
      errors: Array.isArray(data?.errors)
        ? data.errors.filter((v): v is string => typeof v === "string")
        : [],
    };
  }
}

function getSnapshotsPath(baseDir: string): string {
  return NodePath.join(baseDir, "userdata", "storage-snapshots.json");
}

function getAutoCleanupConfigPath(baseDir: string): string {
  return NodePath.join(baseDir, "storage-auto-cleanup.json");
}

export function loadStorageSnapshots(baseDir: string): StorageDailySnapshot[] {
  const filePath = getSnapshotsPath(baseDir);

  try {
    const parsed = daemonCollection("storage_daily_snapshots", filePath);
    if (!Array.isArray(parsed)) return [];
    const out: StorageDailySnapshot[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { date?: unknown }).date === "string" &&
        (item as { entries?: unknown }).entries &&
        typeof (item as { entries?: unknown }).entries === "object"
      ) {
        const cleanEntries: Record<string, number> = {};
        for (const [k, v] of Object.entries(
          (item as { entries: Record<string, unknown> }).entries,
        )) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
            cleanEntries[k] = v;
          }
        }
        out.push({ date: (item as { date: string }).date, entries: cleanEntries });
      }
    }
    out.sort((a, b) => a.date.localeCompare(b.date));
    return out.slice(-MAX_SNAPSHOT_DAYS);
  } catch {
    return [];
  }
}

export async function recordDailyStorageSnapshot(
  baseDir: string,
  nowMs: number,
  currentEntries: Record<string, number>,
  existingSnapshots?: StorageDailySnapshot[],
): Promise<StorageDailySnapshot[]> {
  const dateKey = new Date(nowMs).toISOString().slice(0, 10);
  const history = [...(existingSnapshots ?? loadStorageSnapshots(baseDir))];
  const existingIdx = history.findIndex((snap) => snap.date === dateKey);
  const nextSnap: StorageDailySnapshot = { date: dateKey, entries: currentEntries };
  if (existingIdx >= 0) {
    history[existingIdx] = nextSnap;
  } else {
    history.push(nextSnap);
  }
  history.sort((a, b) => a.date.localeCompare(b.date));
  const trimmed = history.slice(-MAX_SNAPSHOT_DAYS);
  if (await pathExistsAsync(baseDir)) {
    try {
      daemonCollection("storage_daily_snapshots", getSnapshotsPath(baseDir), trimmed);
    } catch {
      // non-fatal on read-only fs
    }
  }
  return trimmed;
}

export function computeNodeSurgeDelta(
  nodeId: string,
  currentBytes: number,
  todayDateKey: string,
  snapshots: readonly StorageDailySnapshot[],
): { delta24hBytes: number; delta7dBytes: number; surgeLevel: StorageSurgeLevel } {
  const past = snapshots.filter((s) => s.date < todayDateKey);
  if (past.length === 0) {
    return { delta24hBytes: 0, delta7dBytes: 0, surgeLevel: "none" };
  }
  const latestPast = past[past.length - 1]!;
  const todayMs = Date.parse(`${todayDateKey}T00:00:00.000Z`);
  const sevenDaysAgoMs = todayMs - 7 * 24 * 60 * 60 * 1000;
  let baseline7dSnap = past[0]!;
  for (const snap of past) {
    const snapMs = Date.parse(`${snap.date}T00:00:00.000Z`);
    if (Number.isFinite(snapMs) && snapMs >= sevenDaysAgoMs) {
      baseline7dSnap = snap;
      break;
    }
  }

  const prev24h = latestPast.entries[nodeId] ?? currentBytes;
  const prev7d = baseline7dSnap.entries[nodeId] ?? 0;
  const delta24hBytes = Math.max(0, currentBytes - prev24h);
  const delta7dBytes = Math.max(0, currentBytes - prev7d);

  let surgeLevel: StorageSurgeLevel = "none";
  if (
    delta7dBytes >= SURGING_MIN_BYTES ||
    (delta7dBytes >= SURGING_RATIO_MIN_BYTES &&
      prev7d > 0 &&
      delta7dBytes / prev7d >= SURGING_RATIO_THRESHOLD)
  ) {
    surgeLevel = "surging";
  } else if (
    delta7dBytes >= RISING_MIN_BYTES ||
    (delta7dBytes >= RISING_RATIO_MIN_BYTES &&
      prev7d > 0 &&
      delta7dBytes / prev7d >= RISING_RATIO_THRESHOLD)
  ) {
    surgeLevel = "rising";
  }
  return { delta24hBytes, delta7dBytes, surgeLevel };
}

function clampDays(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(365, Math.round(value)));
}

export async function loadAutoCleanupConfig(baseDir: string): Promise<StorageAutoCleanupConfig> {
  const filePath = getAutoCleanupConfigPath(baseDir);
  try {
    const raw = await readJsonProtectedAsync(filePath);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ...DEFAULT_AUTO_CLEANUP_CONFIG };
    }
    const parsed = raw as Record<string, unknown>;
    return {
      stateDbWalMaintenance:
        typeof parsed["stateDbWalMaintenance"] === "boolean"
          ? parsed["stateDbWalMaintenance"]
          : DEFAULT_AUTO_CLEANUP_CONFIG.stateDbWalMaintenance,
      orphanAttachmentRetentionDays: clampDays(
        parsed["orphanAttachmentRetentionDays"],
        DEFAULT_AUTO_CLEANUP_CONFIG.orphanAttachmentRetentionDays,
      ),
      archivedArtifactRetentionDays: clampDays(
        parsed["archivedArtifactRetentionDays"],
        DEFAULT_AUTO_CLEANUP_CONFIG.archivedArtifactRetentionDays,
      ),
      sessionMediaRetentionDays: clampDays(
        parsed["sessionMediaRetentionDays"],
        DEFAULT_AUTO_CLEANUP_CONFIG.sessionMediaRetentionDays,
      ),
      autoCleanDisposableOverQuota:
        typeof parsed["autoCleanDisposableOverQuota"] === "boolean"
          ? parsed["autoCleanDisposableOverQuota"]
          : DEFAULT_AUTO_CLEANUP_CONFIG.autoCleanDisposableOverQuota,
      lastRunAt: typeof parsed["lastRunAt"] === "string" ? parsed["lastRunAt"] : null,
      lastRunFreedBytes:
        typeof parsed["lastRunFreedBytes"] === "number" &&
        Number.isFinite(parsed["lastRunFreedBytes"])
          ? Math.max(0, parsed["lastRunFreedBytes"])
          : 0,
      lastRunRemovedCount:
        typeof parsed["lastRunRemovedCount"] === "number" &&
        Number.isFinite(parsed["lastRunRemovedCount"])
          ? Math.max(0, parsed["lastRunRemovedCount"])
          : 0,
    };
  } catch {
    return { ...DEFAULT_AUTO_CLEANUP_CONFIG };
  }
}

export async function saveAutoCleanupConfig(
  baseDir: string,
  config: StorageAutoCleanupConfig,
): Promise<StorageAutoCleanupConfig> {
  if (await pathExistsAsync(baseDir)) {
    try {
      await writeFileAtomic(
        getAutoCleanupConfigPath(baseDir),
        `${JSON.stringify(config, null, 2)}\n`,
      );
    } catch {
      // non-fatal
    }
  }
  return config;
}
