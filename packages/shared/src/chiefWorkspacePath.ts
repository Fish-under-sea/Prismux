/**
 * Single Source of Truth (SSOT) for identifying Prismux's dedicated Chief Secretary
 * supervisor workspace (`~/.prismux/chief-workspace` or `chief-ws-*` project ID).
 * Pure cross-platform helper (safe in browser, server, desktop, and ACP packages).
 */

export const CHIEF_WORKSPACE_DIR_NAME = "chief-workspace" as const;
export const CHIEF_WORKSPACE_ID_PREFIX = "chief-ws-" as const;

const CHIEF_WORKSPACE_PATH_RE = /(?:^|\/)chief-workspace$/i;

function normalizePurePath(rawPath: string | null | undefined): string {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "";
  return trimmed.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Returns true when `rawPath` points to Prismux's dedicated Chief Secretary workspace
 * (`~/.prismux/chief-workspace` or `<customHome>/chief-workspace`).
 */
export function isChiefWorkspacePath(
  rawPath: string | null | undefined,
  expectedChiefRoot?: string | null | undefined,
): boolean {
  const normalizedTarget = normalizePurePath(rawPath);
  if (normalizedTarget.length === 0) return false;
  if (expectedChiefRoot) {
    const normalizedExpected = normalizePurePath(expectedChiefRoot);
    if (normalizedExpected.length > 0 && normalizedTarget === normalizedExpected) {
      return true;
    }
  }
  return CHIEF_WORKSPACE_PATH_RE.test(normalizedTarget);
}

/**
 * Returns true when a project record/shell belongs to Prismux's dedicated Chief Secretary
 * workspace (either by reserved `chief-ws-*` ID prefix or by workspace path).
 */
export function isChiefWorkspaceProject(
  project:
    | {
        readonly id?: string | null | undefined;
        readonly workspaceRoot?: string | null | undefined;
        readonly cwd?: string | null | undefined;
      }
    | null
    | undefined,
  expectedChiefRoot?: string | null | undefined,
): boolean {
  if (!project) return false;
  if (typeof project.id === "string" && project.id.startsWith(CHIEF_WORKSPACE_ID_PREFIX)) {
    return true;
  }
  return isChiefWorkspacePath(project.workspaceRoot ?? project.cwd, expectedChiefRoot);
}
