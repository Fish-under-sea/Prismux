import type {
  EnvironmentId,
  OrchestrationWorkspaceShell,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  ScopedProjectRef,
  WorkspaceId,
} from "@prismux/core-contracts";
import { primaryWorkspaceId } from "@prismux/core-contracts";
import { Atom } from "effect/reactivity";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual, parseProjectKey, projectKey } from "./entities.ts";
import type { EnvironmentWorkspace } from "./models.ts";
import { scopeWorkspace } from "./models.ts";

export interface ScopedWorkspaceRef {
  readonly environmentId: EnvironmentId;
  readonly workspaceId: WorkspaceId;
}

export function workspaceKey(ref: ScopedWorkspaceRef): string {
  return JSON.stringify([ref.environmentId, ref.workspaceId]);
}

export function parseWorkspaceKey(key: string): ScopedWorkspaceRef {
  const [environmentId, workspaceId] = JSON.parse(key) as [EnvironmentId, WorkspaceId];
  return { environmentId, workspaceId };
}

const EMPTY_WORKSPACES: ReadonlyArray<OrchestrationWorkspaceShell> = Object.freeze([]);
const EMPTY_WORKSPACE_INDEX: ReadonlyMap<WorkspaceId, OrchestrationWorkspaceShell> = new Map();

export function createEnvironmentWorkspaceAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
}) {
  // 旧服务端只发项目列表。线程更新复用该列表时，也复用合成的主工作区。
  const primaryWorkspaces = new WeakMap<
    OrchestrationV2ShellSnapshot["projects"],
    ReadonlyArray<OrchestrationWorkspaceShell>
  >();
  const environmentWorkspacesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<OrchestrationWorkspaceShell> => {
      const snapshot = get(input.snapshotAtom(environmentId));
      if (snapshot === null) return EMPTY_WORKSPACES;
      if (snapshot.workspaces !== undefined) return snapshot.workspaces;
      const cached = primaryWorkspaces.get(snapshot.projects);
      if (cached) return cached;
      const workspaces = snapshot.projects.map((project) => ({
        id: primaryWorkspaceId(project.id),
        projectId: project.id,
        kind: "primary" as const,
        title: project.title,
        hasCustomTitle: false,
        worktreePath: null,
        branch: null,
        baseRef: null,
        setupStatus: "ready" as const,
        setupCompletedAt: project.createdAt,
        taskFolderRoot: null,
        pinnedAt: null,
        archivedAt: project.archivedAt ?? null,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      }));
      primaryWorkspaces.set(snapshot.projects, workspaces);
      return workspaces;
    }).pipe(Atom.withLabel(`environment-workspaces:${environmentId}`)),
  );

  const environmentWorkspaceIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<WorkspaceId, OrchestrationWorkspaceShell> => {
      const workspaces = get(environmentWorkspacesAtom(environmentId));
      if (workspaces.length === 0) return EMPTY_WORKSPACE_INDEX;
      return new Map(workspaces.map((workspace) => [workspace.id, workspace] as const));
    }).pipe(Atom.withLabel(`environment-workspace-index:${environmentId}`)),
  );

  const workspaceAtomFamily = Atom.family((key: string) => {
    const ref = parseWorkspaceKey(key);
    let previousSource: OrchestrationWorkspaceShell | null = null;
    let previousValue: EnvironmentWorkspace | null = null;
    return Atom.make((get): EnvironmentWorkspace | null => {
      const source =
        get(environmentWorkspaceIndexAtom(ref.environmentId)).get(ref.workspaceId) ?? null;
      if (source === previousSource) return previousValue;
      previousSource = source;
      previousValue = source === null ? null : scopeWorkspace(ref.environmentId, source);
      return previousValue;
    }).pipe(Atom.withLabel(`environment-workspace:${key}`));
  });

  let previousWorkspaces: ReadonlyArray<EnvironmentWorkspace> = [];
  const workspacesAtom = Atom.make((get): ReadonlyArray<EnvironmentWorkspace> => {
    const next: EnvironmentWorkspace[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const list = get(environmentWorkspacesAtom(environmentId));
      for (const workspace of list) {
        const scoped = get(
          workspaceAtomFamily(workspaceKey({ environmentId, workspaceId: workspace.id })),
        );
        if (scoped !== null) next.push(scoped);
      }
    }
    if (arrayElementsEqual(previousWorkspaces, next)) {
      return previousWorkspaces;
    }
    previousWorkspaces = next;
    return previousWorkspaces;
  }).pipe(Atom.withLabel("environment-workspace-list"));

  const projectWorkspacesAtomFamily = Atom.family((key: string) => {
    const ref = parseProjectKey(key);
    let previous: ReadonlyArray<EnvironmentWorkspace> = [];
    return Atom.make((get): ReadonlyArray<EnvironmentWorkspace> => {
      const list = get(environmentWorkspacesAtom(ref.environmentId));
      const next: EnvironmentWorkspace[] = [];
      for (const workspace of list) {
        if (workspace.projectId !== ref.projectId) continue;
        const scoped = get(
          workspaceAtomFamily(
            workspaceKey({ environmentId: ref.environmentId, workspaceId: workspace.id }),
          ),
        );
        if (scoped !== null) next.push(scoped);
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-project-workspaces:${key}`));
  });

  return {
    environmentWorkspacesAtom,
    environmentWorkspaceIndexAtom,
    workspacesAtom,
    projectWorkspacesAtom: (ref: ScopedProjectRef) => projectWorkspacesAtomFamily(projectKey(ref)),
    workspaceAtom: (ref: ScopedWorkspaceRef) => workspaceAtomFamily(workspaceKey(ref)),
  };
}

export function resolveWorkspaceIdForThread(
  thread: {
    readonly projectId: ProjectId;
    readonly workspaceId?: WorkspaceId | null | undefined;
    readonly worktreePath: string | null;
  },
  projectWorkspaces?: ReadonlyArray<
    Pick<OrchestrationWorkspaceShell, "id" | "kind" | "worktreePath">
  >,
): WorkspaceId {
  if (thread.workspaceId) return thread.workspaceId;
  if (thread.worktreePath && projectWorkspaces) {
    const normalizedTarget = thread.worktreePath
      .trim()
      .replaceAll("\\", "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    const matched = projectWorkspaces.find((workspace) => {
      if (!workspace.worktreePath) return false;
      const normalized = workspace.worktreePath
        .trim()
        .replaceAll("\\", "/")
        .replace(/\/+$/, "")
        .toLowerCase();
      return normalized === normalizedTarget;
    });
    if (matched) return matched.id;
  }
  return primaryWorkspaceId(thread.projectId);
}
