// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,159}$/;
const WINDOWS_RESERVED_DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const nodeRequire = NodeModule.createRequire(import.meta.url);

export function isPathStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = NodePath.resolve(parentDir);
  const resolvedCandidate = NodePath.resolve(candidatePath);
  const relative = NodePath.relative(resolvedParent, resolvedCandidate);
  return (
    relative.length > 0 &&
    relative !== "." &&
    !relative.startsWith("..") &&
    !NodePath.isAbsolute(relative)
  );
}

export function isSafeSessionSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 160 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes(":") &&
    !segment.includes("\0") &&
    !segment.endsWith(".") &&
    !segment.endsWith(" ") &&
    !WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(segment) &&
    SAFE_SESSION_ID_PATTERN.test(segment)
  );
}

function resolveRealDirectory(dirPath: string): string | undefined {
  try {
    const stat = NodeFS.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    return NodeFS.realpathSync(dirPath);
  } catch {
    return undefined;
  }
}

function tryRemoveEmptyDirInside(rootDir: string, candidateDir: string): void {
  if (!isPathStrictlyInside(rootDir, candidateDir)) return;
  try {
    const stat = NodeFS.lstatSync(candidateDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    NodeFS.rmdirSync(candidateDir);
  } catch {
    // Expected when directory is non-empty or already removed.
  }
}

function isRetryableWindowsLock(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY";
}

function syncSleepMs(ms: number): void {
  try {
    const buf = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buf), 0, 0, ms);
  } catch {
    // Fallback no-op when SharedArrayBuffer is unavailable.
  }
}

function removePathWithRetry(targetPath: string, recursive: boolean): boolean {
  const delays = [50, 150, 350] as const;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      if (recursive) {
        NodeFS.rmSync(targetPath, { recursive: true, force: true });
      } else {
        NodeFS.unlinkSync(targetPath);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return false;
      }
      if (attempt < delays.length && isRetryableWindowsLock(error)) {
        syncSleepMs(delays[attempt]!);
        continue;
      }
      return false;
    }
  }
  return false;
}

function pruneJsonlSessionLines(filePath: string, sessionId: string): boolean {
  try {
    const stat = NodeFS.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    let removed = false;
    const kept: Array<string> = [];
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let match = false;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (
          parsed.sessionId === sessionId ||
          parsed.session_id === sessionId ||
          parsed.id === sessionId ||
          parsed.threadId === sessionId ||
          parsed.thread_id === sessionId
        ) {
          match = true;
        }
      } catch {
        match = false;
      }
      if (match) {
        removed = true;
      } else {
        kept.push(line);
      }
    }
    if (!removed) return false;
    const nextContent = kept.length > 0 ? `${kept.join("\n")}\n` : "";
    const tempPath = `${filePath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tempPath, nextContent, "utf8");
    NodeFS.renameSync(tempPath, filePath);
    return true;
  } catch {
    return false;
  }
}

function pruneClaudeSessionsIndex(indexPath: string, sessionId: string): boolean {
  try {
    const stat = NodeFS.lstatSync(indexPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const parsed = JSON.parse(NodeFS.readFileSync(indexPath, "utf8")) as unknown;
    let mutated = false;
    if (Array.isArray(parsed)) {
      const next = parsed.filter((item) => {
        const rec = item as Record<string, unknown> | null;
        const match = rec?.sessionId === sessionId || rec?.id === sessionId;
        if (match) mutated = true;
        return !match;
      });
      if (mutated) {
        const tempPath = `${indexPath}.${process.pid}.tmp`;
        NodeFS.writeFileSync(tempPath, JSON.stringify(next, null, 2), "utf8");
        NodeFS.renameSync(tempPath, indexPath);
      }
      return mutated;
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { entries?: unknown }).entries)
    ) {
      const container = parsed as { entries: Array<Record<string, unknown>> };
      const nextEntries = container.entries.filter((item) => {
        const match = item?.sessionId === sessionId || item?.id === sessionId;
        if (match) mutated = true;
        return !match;
      });
      if (mutated) {
        const tempPath = `${indexPath}.${process.pid}.tmp`;
        NodeFS.writeFileSync(
          tempPath,
          JSON.stringify({ ...container, entries: nextEntries }, null, 2),
          "utf8",
        );
        NodeFS.renameSync(tempPath, indexPath);
      }
      return mutated;
    }
    return false;
  } catch {
    return false;
  }
}

function deleteSessionRowsFromSqlite(
  dbPath: string,
  sessionId: string,
  candidateTables: ReadonlyArray<{
    readonly table: string;
    readonly columns: ReadonlyArray<string>;
  }>,
): boolean {
  try {
    const stat = NodeFS.lstatSync(dbPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const sqlite = nodeRequire("node:sqlite") as {
      DatabaseSync: new (path: string) => {
        prepare: (sql: string) => {
          all: (...args: unknown[]) => Array<Record<string, unknown>>;
          run: (...args: unknown[]) => { changes?: number };
        };
        close: () => void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath);
    let mutated = false;
    try {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => String(row.name)),
      );
      for (const candidate of candidateTables) {
        if (!tables.has(candidate.table)) continue;
        const cols = new Set(
          db
            .prepare(`PRAGMA table_info("${candidate.table}")`)
            .all()
            .map((row) => String(row.name)),
        );
        for (const col of candidate.columns) {
          if (!cols.has(col)) continue;
          const res = db
            .prepare(`DELETE FROM "${candidate.table}" WHERE "${col}" = ?`)
            .run(sessionId);
          if ((res.changes ?? 0) > 0) {
            mutated = true;
          }
        }
      }
    } finally {
      db.close();
    }
    return mutated;
  } catch {
    return false;
  }
}

/**
 * Safely deletes Claude Code local session transcript `<claudeHome>/projects/<project>/<sessionId>.jsonl`,
 * companion subagent directory `<sessionId>/`, `sessions-index.json` entry, `history.jsonl` lines,
 * and companion `debug/<sessionId>.txt` / `todos/<sessionId>*` artifacts.
 */
export function deleteClaudeLocalSession(
  claudeHome: string,
  sessionId: string,
): { readonly deleted: boolean; readonly deletedPaths: ReadonlyArray<string> } {
  const trimmedId = sessionId.trim();
  if (!isSafeSessionSegment(trimmedId)) {
    return { deleted: false, deletedPaths: [] };
  }
  const deletedPaths: Array<string> = [];
  const projectsRoot = NodePath.resolve(claudeHome, "projects");
  const realProjectsRoot = resolveRealDirectory(projectsRoot);

  if (realProjectsRoot !== undefined) {
    let projectEntries: ReadonlyArray<NodeFS.Dirent> = [];
    try {
      projectEntries = NodeFS.readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      projectEntries = [];
    }

    for (const entry of projectEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const projectDir = NodePath.resolve(projectsRoot, entry.name);
      if (!isPathStrictlyInside(projectsRoot, projectDir)) continue;
      const realProjectDir = resolveRealDirectory(projectDir);
      if (realProjectDir === undefined || !isPathStrictlyInside(realProjectsRoot, realProjectDir)) {
        continue;
      }

      let deletedTranscriptInProject = false;
      let deletedInProject = false;
      const transcriptFile = NodePath.resolve(projectDir, `${trimmedId}.jsonl`);
      if (isPathStrictlyInside(projectDir, transcriptFile)) {
        try {
          const stat = NodeFS.lstatSync(transcriptFile);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            const realFile = NodeFS.realpathSync(transcriptFile);
            if (
              isPathStrictlyInside(realProjectsRoot, realFile) &&
              removePathWithRetry(transcriptFile, false)
            ) {
              deletedPaths.push(transcriptFile);
              deletedTranscriptInProject = true;
              deletedInProject = true;
            }
          }
        } catch {
          // Missing or unreadable — continue scanning sibling project directories.
        }
      }

      const companionDir = NodePath.resolve(projectDir, trimmedId);
      if (deletedTranscriptInProject && isPathStrictlyInside(projectDir, companionDir)) {
        try {
          const stat = NodeFS.lstatSync(companionDir);
          if (!stat.isSymbolicLink() && stat.isDirectory()) {
            const realDir = NodeFS.realpathSync(companionDir);
            if (
              isPathStrictlyInside(realProjectsRoot, realDir) &&
              removePathWithRetry(companionDir, true)
            ) {
              deletedPaths.push(companionDir);
              deletedInProject = true;
            }
          }
        } catch {
          // Ignore when no companion directory exists.
        }
      }

      const sessionsIndexPath = NodePath.resolve(projectDir, "sessions-index.json");
      if (
        isPathStrictlyInside(projectDir, sessionsIndexPath) &&
        pruneClaudeSessionsIndex(sessionsIndexPath, trimmedId)
      ) {
        deletedPaths.push(sessionsIndexPath);
        deletedInProject = true;
      }

      if (deletedInProject) {
        tryRemoveEmptyDirInside(projectsRoot, projectDir);
      }
    }
  }

  // Prune `<claudeHome>/history.jsonl` and clean companion debug/todos files.
  const realClaudeHome = resolveRealDirectory(claudeHome);
  if (realClaudeHome !== undefined) {
    const historyFile = NodePath.resolve(claudeHome, "history.jsonl");
    if (
      isPathStrictlyInside(claudeHome, historyFile) &&
      pruneJsonlSessionLines(historyFile, trimmedId)
    ) {
      deletedPaths.push(historyFile);
    }

    const debugDir = NodePath.resolve(claudeHome, "debug");
    if (resolveRealDirectory(debugDir) !== undefined) {
      const debugFile = NodePath.resolve(debugDir, `${trimmedId}.txt`);
      if (isPathStrictlyInside(debugDir, debugFile)) {
        try {
          const stat = NodeFS.lstatSync(debugFile);
          if (!stat.isSymbolicLink() && stat.isFile() && removePathWithRetry(debugFile, false)) {
            deletedPaths.push(debugFile);
          }
        } catch {
          // ignore
        }
      }
    }

    const todosDir = NodePath.resolve(claudeHome, "todos");
    if (resolveRealDirectory(todosDir) !== undefined) {
      try {
        for (const entry of NodeFS.readdirSync(todosDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || !entry.isFile()) continue;
          if (entry.name === `${trimmedId}.json` || entry.name.startsWith(`${trimmedId}-`)) {
            const todoFile = NodePath.resolve(todosDir, entry.name);
            if (isPathStrictlyInside(todosDir, todoFile) && removePathWithRetry(todoFile, false)) {
              deletedPaths.push(todoFile);
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

function matchesCodexSessionFilename(filename: string, sessionId: string): boolean {
  for (const ext of [".jsonl", ".jsonl.zst", ".jsonl.zstd"] as const) {
    if (!filename.endsWith(ext)) continue;
    const stem = filename.slice(0, -ext.length);
    if (stem === sessionId || stem.endsWith(`-${sessionId}`) || stem.endsWith(`_${sessionId}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Safely deletes local Codex rollout files (`.jsonl` / `.jsonl.zst` / `*_rolloutId`) under
 * `<codexSharedHome>/sessions` & `archived_sessions`, and prunes `session_index.jsonl` and
 * `state_5.sqlite` entries when present.
 */
export function deleteCodexLocalSession(
  codexSharedHome: string,
  sessionId: string,
): { readonly deleted: boolean; readonly deletedPaths: ReadonlyArray<string> } {
  const trimmedId = sessionId.trim();
  if (!isSafeSessionSegment(trimmedId)) {
    return { deleted: false, deletedPaths: [] };
  }

  const roots = [
    NodePath.resolve(codexSharedHome, "sessions"),
    NodePath.resolve(codexSharedHome, "archived_sessions"),
  ];
  const deletedPaths: Array<string> = [];

  for (const root of roots) {
    const realRoot = resolveRealDirectory(root);
    if (realRoot === undefined) continue;

    const visit = (currentDir: string, depth: number): void => {
      if (depth > 4) return;
      let entries: ReadonlyArray<NodeFS.Dirent>;
      try {
        entries = NodeFS.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const candidate = NodePath.resolve(currentDir, entry.name);
        if (!isPathStrictlyInside(root, candidate)) continue;
        if (entry.isDirectory()) {
          const realSub = resolveRealDirectory(candidate);
          if (realSub !== undefined && isPathStrictlyInside(realRoot, realSub)) {
            visit(candidate, depth + 1);
            tryRemoveEmptyDirInside(root, candidate);
          }
        } else if (entry.isFile() && matchesCodexSessionFilename(entry.name, trimmedId)) {
          try {
            const stat = NodeFS.lstatSync(candidate);
            if (!stat.isSymbolicLink() && stat.isFile()) {
              const realFile = NodeFS.realpathSync(candidate);
              if (
                isPathStrictlyInside(realRoot, realFile) &&
                removePathWithRetry(candidate, false)
              ) {
                deletedPaths.push(candidate);
              }
            }
          } catch {
            // Best-effort per file.
          }
        }
      }
    };

    visit(root, 0);
  }

  const realHome = resolveRealDirectory(codexSharedHome);
  if (realHome !== undefined) {
    const sessionIndex = NodePath.resolve(codexSharedHome, "session_index.jsonl");
    if (
      isPathStrictlyInside(codexSharedHome, sessionIndex) &&
      pruneJsonlSessionLines(sessionIndex, trimmedId)
    ) {
      deletedPaths.push(sessionIndex);
    }
    const stateDb = NodePath.resolve(codexSharedHome, "state_5.sqlite");
    if (
      isPathStrictlyInside(codexSharedHome, stateDb) &&
      deleteSessionRowsFromSqlite(stateDb, trimmedId, [
        { table: "threads", columns: ["id", "thread_id", "rollout_id"] },
        { table: "sessions", columns: ["id", "session_id", "thread_id"] },
        { table: "rollouts", columns: ["id", "thread_id", "rollout_id"] },
      ])
    ) {
      deletedPaths.push(stateDb);
    }
  }

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

/**
 * Safely deletes local Antigravity conversation storage (`conversations/<id>.db*` / `.pb`,
 * `brain/<id>/`, `annotations/<id>.pbtxt`) when ACP `session/delete` is unsupported or offline.
 */
export function deleteAntigravityLocalSession(
  antigravityHome: string,
  sessionId: string,
): { readonly deleted: boolean; readonly deletedPaths: ReadonlyArray<string> } {
  const trimmedId = sessionId.trim();
  if (!isSafeSessionSegment(trimmedId)) {
    return { deleted: false, deletedPaths: [] };
  }
  const realHome = resolveRealDirectory(antigravityHome);
  if (realHome === undefined) {
    return { deleted: false, deletedPaths: [] };
  }
  const deletedPaths: Array<string> = [];

  const conversationsDir = NodePath.resolve(antigravityHome, "conversations");
  const realConvDir = resolveRealDirectory(conversationsDir);
  if (realConvDir !== undefined && isPathStrictlyInside(realHome, realConvDir)) {
    for (const suffix of [".db", ".db-wal", ".db-shm", ".pb"] as const) {
      const target = NodePath.resolve(conversationsDir, `${trimmedId}${suffix}`);
      if (!isPathStrictlyInside(conversationsDir, target)) continue;
      try {
        const stat = NodeFS.lstatSync(target);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          const realTarget = NodeFS.realpathSync(target);
          if (isPathStrictlyInside(realConvDir, realTarget) && removePathWithRetry(target, false)) {
            deletedPaths.push(target);
          }
        }
      } catch {
        // ignore missing suffix
      }
    }
  }

  const brainDir = NodePath.resolve(antigravityHome, "brain");
  const realBrainDir = resolveRealDirectory(brainDir);
  if (realBrainDir !== undefined && isPathStrictlyInside(realHome, realBrainDir)) {
    const targetDir = NodePath.resolve(brainDir, trimmedId);
    if (isPathStrictlyInside(brainDir, targetDir)) {
      try {
        const stat = NodeFS.lstatSync(targetDir);
        if (!stat.isSymbolicLink() && stat.isDirectory()) {
          const realTarget = NodeFS.realpathSync(targetDir);
          if (
            isPathStrictlyInside(realBrainDir, realTarget) &&
            removePathWithRetry(targetDir, true)
          ) {
            deletedPaths.push(targetDir);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  const annotationsDir = NodePath.resolve(antigravityHome, "annotations");
  const realAnnDir = resolveRealDirectory(annotationsDir);
  if (realAnnDir !== undefined && isPathStrictlyInside(realHome, realAnnDir)) {
    const target = NodePath.resolve(annotationsDir, `${trimmedId}.pbtxt`);
    if (isPathStrictlyInside(annotationsDir, target)) {
      try {
        const stat = NodeFS.lstatSync(target);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          const realTarget = NodeFS.realpathSync(target);
          if (isPathStrictlyInside(realAnnDir, realTarget) && removePathWithRetry(target, false)) {
            deletedPaths.push(target);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

/**
 * Safely deletes local OpenCode session files (`storage/session/<project>/<id>.json`,
 * `storage/message/<id>/`, and rows in `opencode.db`) as an offline fallback.
 */
export function deleteOpenCodeLocalSession(
  openCodeDataDir: string,
  sessionId: string,
): { readonly deleted: boolean; readonly deletedPaths: ReadonlyArray<string> } {
  const trimmedId = sessionId.trim();
  if (!isSafeSessionSegment(trimmedId)) {
    return { deleted: false, deletedPaths: [] };
  }
  const realRoot = resolveRealDirectory(openCodeDataDir);
  if (realRoot === undefined) {
    return { deleted: false, deletedPaths: [] };
  }
  const deletedPaths: Array<string> = [];

  const sessionStorageDir = NodePath.resolve(openCodeDataDir, "storage", "session");
  const realSessionStorageDir = resolveRealDirectory(sessionStorageDir);
  if (
    realSessionStorageDir !== undefined &&
    isPathStrictlyInside(realRoot, realSessionStorageDir)
  ) {
    try {
      for (const entry of NodeFS.readdirSync(sessionStorageDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          const projectSub = NodePath.resolve(sessionStorageDir, entry.name);
          const target = NodePath.resolve(projectSub, `${trimmedId}.json`);
          if (isPathStrictlyInside(projectSub, target)) {
            try {
              const st = NodeFS.lstatSync(target);
              if (!st.isSymbolicLink() && st.isFile() && removePathWithRetry(target, false)) {
                deletedPaths.push(target);
              }
            } catch {
              // ignore
            }
          }
        } else if (entry.isFile() && entry.name === `${trimmedId}.json`) {
          const target = NodePath.resolve(sessionStorageDir, entry.name);
          if (
            isPathStrictlyInside(sessionStorageDir, target) &&
            removePathWithRetry(target, false)
          ) {
            deletedPaths.push(target);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const messageDir = NodePath.resolve(openCodeDataDir, "storage", "message", trimmedId);
  if (isPathStrictlyInside(openCodeDataDir, messageDir)) {
    try {
      const st = NodeFS.lstatSync(messageDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const realMsgDir = NodeFS.realpathSync(messageDir);
        if (isPathStrictlyInside(realRoot, realMsgDir) && removePathWithRetry(messageDir, true)) {
          deletedPaths.push(messageDir);
        }
      }
    } catch {
      // ignore
    }
  }

  const dbPath = NodePath.resolve(openCodeDataDir, "opencode.db");
  if (
    isPathStrictlyInside(openCodeDataDir, dbPath) &&
    deleteSessionRowsFromSqlite(dbPath, trimmedId, [
      { table: "message", columns: ["session_id", "sessionID"] },
      { table: "part", columns: ["session_id", "sessionID"] },
      { table: "session", columns: ["id"] },
    ])
  ) {
    deletedPaths.push(dbPath);
  }

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

/**
 * Safely deletes a Pi Coding Agent `.jsonl` session file strictly contained within one of
 * `allowedSessionRoots`. Compares canonicalized `realpathSync` on both sides so Windows directory
 * junctions / symlinks in parent home paths still resolve accurately without weakening containment.
 */
export function deletePiLocalSession(
  allowedSessionRoots: ReadonlyArray<string>,
  sessionFilePath: string,
): { readonly deleted: boolean; readonly deletedPaths: ReadonlyArray<string> } {
  const trimmedPath = sessionFilePath.trim();
  const baseName = NodePath.basename(trimmedPath);
  if (
    trimmedPath.length === 0 ||
    !trimmedPath.endsWith(".jsonl") ||
    baseName.includes(":") ||
    WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(baseName)
  ) {
    return { deleted: false, deletedPaths: [] };
  }
  const resolvedTarget = NodePath.resolve(trimmedPath);

  let targetStat: NodeFS.Stats;
  let realTarget: string;
  try {
    targetStat = NodeFS.lstatSync(resolvedTarget);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      return { deleted: false, deletedPaths: [] };
    }
    realTarget = NodeFS.realpathSync(resolvedTarget);
  } catch {
    return { deleted: false, deletedPaths: [] };
  }

  for (const root of allowedSessionRoots) {
    const resolvedRoot = NodePath.resolve(root);
    let realRoot: string;
    try {
      const rootStat = NodeFS.statSync(resolvedRoot);
      if (!rootStat.isDirectory()) continue;
      realRoot = NodeFS.realpathSync(resolvedRoot);
    } catch {
      continue;
    }
    if (!isPathStrictlyInside(realRoot, realTarget)) {
      continue;
    }
    if (removePathWithRetry(realTarget, false)) {
      tryRemoveEmptyDirInside(realRoot, NodePath.dirname(realTarget));
      return { deleted: true, deletedPaths: [resolvedTarget] };
    }
  }

  return { deleted: false, deletedPaths: [] };
}
