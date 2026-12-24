import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ProjectIconOverride,
  ProjectId,
  WorkspaceId,
  WorkspaceKind,
} from "@prismux/core-contracts";
import { primaryWorkspaceId } from "@prismux/core-contracts";

import { resolveEnvironmentOptionLabel, type EnvMode } from "../BranchToolbar.logic";
import type { MessageResolver } from "../../i18n/messages";

export interface ComposerLocationEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly savedLabel: string;
  readonly runtimeLabel?: string | null | undefined;
  readonly isPrimary: boolean;
  readonly connected: boolean;
  readonly machine: EnvironmentMachineKind;
  readonly displayUrl?: string | null | undefined;
  readonly scratchWorkspaceRoot?: string | null | undefined;
}

export interface ComposerLocationProjectInput {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly faviconPath?: string | null | undefined;
  readonly projectIcon?: ProjectIconOverride | null | undefined;
  readonly archivedAt?: string | null | undefined;
}

export interface ComposerLocationWorkspaceInput {
  readonly id: WorkspaceId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly kind: WorkspaceKind;
  readonly title: string;
  readonly hasCustomTitle?: boolean | undefined;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly archivedAt?: string | null | undefined;
}

export interface ResolvedComposerHostDisplay {
  readonly environmentId: EnvironmentId | null;
  readonly displayLabel: string;
  readonly tooltip: string;
  readonly isPrimary: boolean;
  readonly connected: boolean;
  readonly machine: EnvironmentMachineKind;
  readonly options: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly isPrimary: boolean;
    readonly connected: boolean;
    readonly machine: EnvironmentMachineKind;
    readonly displayUrl: string | null;
  }[];
}

export interface ResolvedComposerProjectDisplay {
  readonly project: ComposerLocationProjectInput | null;
  readonly projectId: ProjectId | null;
  readonly environmentId: EnvironmentId | null;
  readonly displayLabel: string;
  readonly fullPath: string;
  readonly abbreviatedPath: string;
  readonly isHomeOrScratch: boolean;
}

export type ComposerWorkspaceDisplayKind =
  | "scratch"
  | "primary"
  | "worktree"
  | "logical"
  | "new-worktree";

export interface ResolvedComposerWorkspaceDisplay {
  readonly visible: boolean;
  readonly kind: ComposerWorkspaceDisplayKind;
  readonly workspaceId: WorkspaceId | null;
  readonly displayLabel: string;
  readonly fullPath: string;
  readonly abbreviatedPath: string;
  readonly projectId: ProjectId | null;
  readonly environmentId: EnvironmentId | null;
  readonly isHomeOrScratch: boolean;
  readonly envMode: EnvMode;
}

export interface ComposerBranchOption {
  readonly name: string;
  readonly current: boolean;
  readonly isRemote: boolean;
}

export interface ResolvedComposerBranchChipDisplay {
  readonly visible: boolean;
  readonly branchName: string | null;
  readonly displayLabel: string;
  readonly tooltip: string;
  readonly isWorktree: boolean;
  readonly envMode: EnvMode;
}

/**
 * Normalizes a Windows or POSIX filesystem path for equality comparison.
 */
export function normalizePathForComparison(rawPath: string | null | undefined): string {
  if (!rawPath) return "";
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "";
  const unified = trimmed.replaceAll("\\", "/");
  if (unified === "/" || /^[a-zA-Z]:\/$/.test(unified)) {
    return /^[a-zA-Z]:\//.test(unified) ? unified.toLowerCase() : unified;
  }
  const stripped = unified.replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(stripped) ? stripped.toLowerCase() : stripped;
}

/**
 * Extracts a concise folder name from a Windows or POSIX filesystem path.
 */
export function extractPathBasename(rawPath: string | null | undefined): string {
  if (!rawPath) return "";
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "";
  if (trimmed === "~") return "~";
  const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
  if (withoutTrailing.length === 0) return "/";
  if (/^[a-zA-Z]:$/.test(withoutTrailing)) {
    return `${withoutTrailing}\\`;
  }
  const segments = withoutTrailing.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? withoutTrailing;
}

/**
 * Abbreviates a workspace path by replacing a matching home/scratch root prefix with `~`.
 */
export function abbreviateWorkspacePath(
  rawPath: string | null | undefined,
  homeRoot?: string | null | undefined,
): string {
  if (!rawPath) return "~";
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed === "~") return "~";

  if (homeRoot) {
    const normalizedPath = normalizePathForComparison(trimmed);
    const normalizedHome = normalizePathForComparison(homeRoot);
    if (normalizedHome.length > 1) {
      if (normalizedPath === normalizedHome) {
        return "~";
      }
      if (normalizedPath.startsWith(`${normalizedHome}/`)) {
        const suffix = trimmed
          .replaceAll("\\", "/")
          .replace(/\/+$/, "")
          .slice(homeRoot.trim().replaceAll("\\", "/").replace(/\/+$/, "").length);
        return `~${suffix}`;
      }
    }
  }

  const unixHomeMatch = /^(\/(?:Users|home)\/[^/]+)(\/.*)?$/.exec(trimmed);
  if (unixHomeMatch) {
    return unixHomeMatch[2] ? `~${unixHomeMatch[2]}` : "~";
  }
  const windowsHomeMatch = /^([a-zA-Z]:[\\/]Users[\\/][^\\/]+)([\\/].*)?$/i.exec(trimmed);
  if (windowsHomeMatch) {
    const suffix = windowsHomeMatch[2]?.replaceAll("\\", "/");
    return suffix ? `~${suffix}` : "~";
  }

  return trimmed;
}

/**
 * Resolves Pill 1: Machine environment / Host (e.g. `ROG-FISH`).
 */
export function resolveComposerHostDisplay(input: {
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly environments: readonly ComposerLocationEnvironmentInput[];
  readonly fallbackLocalLabel?: string;
  readonly resolveMessage?: MessageResolver;
}): ResolvedComposerHostDisplay {
  const options = input.environments
    .map((env) => ({
      environmentId: env.environmentId,
      label: resolveEnvironmentOptionLabel(
        {
          isPrimary: env.isPrimary,
          environmentId: env.environmentId,
          runtimeLabel: env.runtimeLabel ?? null,
          savedLabel: env.savedLabel,
        },
        input.resolveMessage,
      ),
      isPrimary: env.isPrimary,
      connected: env.connected,
      machine: env.machine,
      displayUrl: env.displayUrl ?? null,
    }))
    .toSorted((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

  const active =
    (input.activeEnvironmentId
      ? options.find((option) => option.environmentId === input.activeEnvironmentId)
      : null) ??
    options.find((option) => option.isPrimary) ??
    options[0] ??
    null;

  if (!active) {
    const fallbackLabel = input.fallbackLocalLabel ?? "This device";
    return {
      environmentId: input.activeEnvironmentId,
      displayLabel: fallbackLabel,
      tooltip: fallbackLabel,
      isPrimary: true,
      connected: true,
      machine: "desktop",
      options,
    };
  }

  const tooltip =
    !active.isPrimary && active.displayUrl
      ? `${active.label} (${active.displayUrl})`
      : active.label;

  return {
    environmentId: active.environmentId,
    displayLabel: active.label,
    tooltip,
    isPrimary: active.isPrimary,
    connected: active.connected,
    machine: active.machine,
    options,
  };
}

/**
 * Resolves Pill 2: Project (always displays project name & icon; `~` in Scratch / No project mode).
 */
export function resolveComposerProjectDisplay(input: {
  readonly activeProject: ComposerLocationProjectInput | null;
  readonly scratchWorkspaceRoot: string | null;
  readonly isScratch: boolean;
  readonly scratchLabel?: string | undefined;
}): ResolvedComposerProjectDisplay {
  const { activeProject, scratchWorkspaceRoot } = input;
  const projectMatchesScratch =
    activeProject !== null &&
    scratchWorkspaceRoot !== null &&
    normalizePathForComparison(activeProject.workspaceRoot) ===
      normalizePathForComparison(scratchWorkspaceRoot);

  const isHomeOrScratch = activeProject === null || input.isScratch || projectMatchesScratch;
  if (isHomeOrScratch) {
    const rawPath = activeProject?.workspaceRoot ?? scratchWorkspaceRoot ?? "~";
    const resolvedScratchLabel = input.scratchLabel?.trim() || "~";
    return {
      project: null,
      projectId: activeProject?.id ?? null,
      environmentId: activeProject?.environmentId ?? null,
      displayLabel: resolvedScratchLabel,
      fullPath: rawPath,
      abbreviatedPath: abbreviateWorkspacePath(rawPath, scratchWorkspaceRoot),
      isHomeOrScratch: true,
    };
  }

  const projectRoot = activeProject.workspaceRoot;
  const abbreviated = abbreviateWorkspacePath(projectRoot, scratchWorkspaceRoot);
  const label =
    abbreviated === "~"
      ? input.scratchLabel?.trim() || "~"
      : activeProject.title.trim() || extractPathBasename(projectRoot) || "~";

  return {
    project: activeProject,
    projectId: activeProject.id,
    environmentId: activeProject.environmentId,
    displayLabel: label,
    fullPath: projectRoot,
    abbreviatedPath: abbreviated,
    isHomeOrScratch: abbreviated === "~",
  };
}

/**
 * Resolves Pill 3: Workspace inside the active project (`Primary workspace`, Worktree, or Logical workspace).
 */
export function resolveComposerWorkspaceDisplay(input: {
  readonly activeProject: ComposerLocationProjectInput | null;
  readonly activeWorkspace?: ComposerLocationWorkspaceInput | null | undefined;
  readonly activeWorktreePath: string | null;
  readonly draftEnvMode: EnvMode | null;
  readonly isDraft: boolean;
  readonly scratchWorkspaceRoot: string | null;
  readonly isScratch: boolean;
  readonly labels?: {
    readonly primaryWorkspace?: string;
    readonly newWorktree?: string;
  };
}): ResolvedComposerWorkspaceDisplay {
  const primaryLabel = input.labels?.primaryWorkspace ?? "Primary workspace";
  const newWorktreeLabel = input.labels?.newWorktree ?? "New worktree";
  const projectDisplay = resolveComposerProjectDisplay({
    activeProject: input.activeProject,
    scratchWorkspaceRoot: input.scratchWorkspaceRoot,
    isScratch: input.isScratch,
  });

  if (projectDisplay.isHomeOrScratch || input.activeProject === null) {
    return {
      visible: false,
      kind: "scratch",
      workspaceId: null,
      displayLabel: "~",
      fullPath: projectDisplay.fullPath,
      abbreviatedPath: projectDisplay.abbreviatedPath,
      projectId: projectDisplay.projectId,
      environmentId: projectDisplay.environmentId,
      isHomeOrScratch: true,
      envMode: "local",
    };
  }

  const ws = input.activeWorkspace ?? null;
  if (ws !== null) {
    const resolvedPath = ws.worktreePath ?? input.activeProject.workspaceRoot;
    if (ws.kind === "primary") {
      return {
        visible: true,
        kind: "primary",
        workspaceId: ws.id,
        displayLabel: ws.hasCustomTitle ? ws.title : primaryLabel,
        fullPath: resolvedPath,
        abbreviatedPath: abbreviateWorkspacePath(resolvedPath, input.scratchWorkspaceRoot),
        projectId: input.activeProject.id,
        environmentId: input.activeProject.environmentId,
        isHomeOrScratch: false,
        envMode: "local",
      };
    }
    if (ws.kind === "logical") {
      return {
        visible: true,
        kind: "logical",
        workspaceId: ws.id,
        displayLabel: ws.title,
        fullPath: resolvedPath,
        abbreviatedPath: abbreviateWorkspacePath(resolvedPath, input.scratchWorkspaceRoot),
        projectId: input.activeProject.id,
        environmentId: input.activeProject.environmentId,
        isHomeOrScratch: false,
        envMode: "local",
      };
    }
    return {
      visible: true,
      kind: "worktree",
      workspaceId: ws.id,
      displayLabel: ws.title || extractPathBasename(resolvedPath) || primaryLabel,
      fullPath: resolvedPath,
      abbreviatedPath: abbreviateWorkspacePath(resolvedPath, input.scratchWorkspaceRoot),
      projectId: input.activeProject.id,
      environmentId: input.activeProject.environmentId,
      isHomeOrScratch: false,
      envMode: "worktree",
    };
  }

  if (input.activeWorktreePath && input.activeWorktreePath.trim().length > 0) {
    const worktreeName =
      extractPathBasename(input.activeWorktreePath) ||
      input.activeProject.title.trim() ||
      extractPathBasename(input.activeProject.workspaceRoot) ||
      primaryLabel;
    return {
      visible: true,
      kind: "worktree",
      workspaceId: null,
      displayLabel: worktreeName,
      fullPath: input.activeWorktreePath,
      abbreviatedPath: abbreviateWorkspacePath(
        input.activeWorktreePath,
        input.scratchWorkspaceRoot,
      ),
      projectId: input.activeProject.id,
      environmentId: input.activeProject.environmentId,
      isHomeOrScratch: false,
      envMode: "worktree",
    };
  }

  if (input.isDraft && input.draftEnvMode === "worktree") {
    return {
      visible: true,
      kind: "new-worktree",
      workspaceId: null,
      displayLabel: newWorktreeLabel,
      fullPath: input.activeProject.workspaceRoot,
      abbreviatedPath: projectDisplay.abbreviatedPath,
      projectId: input.activeProject.id,
      environmentId: input.activeProject.environmentId,
      isHomeOrScratch: false,
      envMode: "worktree",
    };
  }

  return {
    visible: true,
    kind: "primary",
    workspaceId: primaryWorkspaceId(input.activeProject.id),
    displayLabel: primaryLabel,
    fullPath: input.activeProject.workspaceRoot,
    abbreviatedPath: projectDisplay.abbreviatedPath,
    projectId: input.activeProject.id,
    environmentId: input.activeProject.environmentId,
    isHomeOrScratch: false,
    envMode: "local",
  };
}

/**
 * Resolves Pill 4: Git branch pill (purely displays the branch name without mixing checkout/workspace copy).
 */
export function resolveComposerBranchChipDisplay(input: {
  readonly activeBranch: string | null | undefined;
  readonly envMode: EnvMode;
  readonly hasWorktreePath: boolean;
  readonly isHomeOrScratch: boolean;
  readonly isGitRepo: boolean;
  readonly detachedHeadLabel?: string;
}): ResolvedComposerBranchChipDisplay {
  const trimmedBranch = input.activeBranch?.trim() ?? "";
  const branchName = trimmedBranch.length > 0 ? trimmedBranch : null;
  const isWorktree = input.hasWorktreePath || input.envMode === "worktree";

  const visible =
    !input.isHomeOrScratch &&
    (branchName !== null ||
      input.isGitRepo ||
      input.hasWorktreePath ||
      input.envMode === "worktree");

  const displayLabel = branchName ?? input.detachedHeadLabel ?? "HEAD";

  return {
    visible,
    branchName,
    displayLabel,
    tooltip: branchName ?? displayLabel,
    isWorktree,
    envMode: isWorktree ? "worktree" : "local",
  };
}
