// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,159}$/;
const WINDOWS_RESERVED_DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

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

/**
 * Safely deletes Claude Code local session transcript `<claudeHome>/projects/<project>/<sessionId>.jsonl`
 * (and companion subagent transcript directory `<sessionId>/`, if present).
 */
export function deleteClaudeLocalSession(
  claudeHome: string,
  sessionId: string,
): { readonly deleted: boolean; readonly deletedPaths: ReadonlyArray<string> } {
  const trimmedId = sessionId.trim();
  if (!isSafeSessionSegment(trimmedId)) {
    return { deleted: false, deletedPaths: [] };
  }
  const projectsRoot = NodePath.resolve(claudeHome, "projects");
  const realProjectsRoot = resolveRealDirectory(projectsRoot);
  if (realProjectsRoot === undefined) {
    return { deleted: false, deletedPaths: [] };
  }

  let projectEntries: ReadonlyArray<NodeFS.Dirent>;
  try {
    projectEntries = NodeFS.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return { deleted: false, deletedPaths: [] };
  }

  const deletedPaths: Array<string> = [];
  for (const entry of projectEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const projectDir = NodePath.resolve(projectsRoot, entry.name);
    if (!isPathStrictlyInside(projectsRoot, projectDir)) continue;
    const realProjectDir = resolveRealDirectory(projectDir);
    if (realProjectDir === undefined || !isPathStrictlyInside(realProjectsRoot, realProjectDir)) {
      continue;
    }

    let deletedTranscriptInProject = false;
    const transcriptFile = NodePath.resolve(projectDir, `${trimmedId}.jsonl`);
    if (isPathStrictlyInside(projectDir, transcriptFile)) {
      try {
        const stat = NodeFS.lstatSync(transcriptFile);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          const realFile = NodeFS.realpathSync(transcriptFile);
          if (isPathStrictlyInside(realProjectsRoot, realFile)) {
            NodeFS.unlinkSync(transcriptFile);
            deletedPaths.push(transcriptFile);
            deletedTranscriptInProject = true;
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
          if (isPathStrictlyInside(realProjectsRoot, realDir)) {
            NodeFS.rmSync(companionDir, { recursive: true, force: true });
            deletedPaths.push(companionDir);
          }
        }
      } catch {
        // Ignore when no companion directory exists.
      }
    }

    if (deletedPaths.length > 0) {
      tryRemoveEmptyDirInside(projectsRoot, projectDir);
    }
  }

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

function matchesCodexSessionFilename(filename: string, sessionId: string): boolean {
  if (!filename.endsWith(".jsonl")) return false;
  return filename === `${sessionId}.jsonl` || filename.endsWith(`-${sessionId}.jsonl`);
}

/**
 * Safely deletes local Codex rollout JSONL files for `sessionId` under `<codexSharedHome>/sessions`
 * and `<codexSharedHome>/archived_sessions` (bounded traversal, non-symlink & realpath guarded).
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
              if (isPathStrictlyInside(realRoot, realFile)) {
                NodeFS.unlinkSync(candidate);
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

  return { deleted: deletedPaths.length > 0, deletedPaths };
}

/**
 * Safely deletes a Pi Coding Agent `.jsonl` session file strictly contained within one of
 * `allowedSessionRoots`. Never follows symlinks or deletes outside the allowed roots.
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
    const realRoot = resolveRealDirectory(resolvedRoot);
    if (realRoot === undefined) continue;
    if (
      !isPathStrictlyInside(resolvedRoot, resolvedTarget) ||
      !isPathStrictlyInside(realRoot, realTarget)
    ) {
      continue;
    }
    try {
      NodeFS.unlinkSync(resolvedTarget);
      tryRemoveEmptyDirInside(resolvedRoot, NodePath.dirname(resolvedTarget));
      return { deleted: true, deletedPaths: [resolvedTarget] };
    } catch {
      return { deleted: false, deletedPaths: [] };
    }
  }

  return { deleted: false, deletedPaths: [] };
}
