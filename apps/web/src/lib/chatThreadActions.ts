import { scopeProjectRef } from "@prismux/client-runtime/environment";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/shell";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ScopedProjectRef,
  WorkspaceId,
} from "@prismux/core-contracts";
import type { ComposerThreadDraftState, DraftThreadEnvMode } from "../composerDraftStore";

type ComposerModelSelectionState = Pick<
  ComposerThreadDraftState,
  "activeProvider" | "modelSelectionByProvider" | "modelSelectionExplicit"
>;

interface ThreadContextLike {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  workspaceId?: WorkspaceId | null | undefined;
  worktreePath?: string | null | undefined;
  branch?: string | null | undefined;
  envMode?: DraftThreadEnvMode | undefined;
}

interface NewThreadHandler {
  (
    projectRef: ScopedProjectRef,
    options?: {
      workspaceId?: WorkspaceId | null;
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      forceNew?: boolean;
      ephemeral?: boolean;
    },
  ): Promise<unknown>;
}

export interface ChatThreadActionContext {
  readonly activeDraftThread: ThreadContextLike | null;
  readonly activeThread: ThreadContextLike | undefined;
  readonly defaultProjectRef: ScopedProjectRef | null;
  readonly handleNewThread: NewThreadHandler;
}

export function resolveNewDraftStartFromOrigin(input: {
  envMode: DraftThreadEnvMode;
  newWorktreesStartFromOrigin: boolean;
}): boolean {
  return input.envMode === "worktree" && input.newWorktreesStartFromOrigin;
}

export function resolveNewThreadModelSelectionOverride(input: {
  readonly projectDefaultSelection: ModelSelection | null;
  readonly carrySelection: ModelSelection | null;
  readonly carrySourceDraftId: string | null;
  readonly destinationDraftId: string;
}): ModelSelection | null {
  return (
    input.projectDefaultSelection ??
    (input.carrySourceDraftId === input.destinationDraftId ? null : input.carrySelection)
  );
}

export function hasExplicitComposerModelSelection(
  draft: ComposerModelSelectionState | null | undefined,
): boolean {
  const activeProvider = draft?.activeProvider;
  return (
    draft?.modelSelectionExplicit === true &&
    activeProvider !== null &&
    activeProvider !== undefined &&
    draft.modelSelectionByProvider[activeProvider] !== undefined
  );
}

export function threadHasStarted(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "itemCount" | "runtime"> | null | undefined,
): boolean {
  return Boolean(thread && (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime));
}

/**
 * A draft is seeded from sticky state, project defaults, prompt links, or a carried selection.
 * That seed is what an unstarted thread sends; once the thread has started, its own selection
 * wins unless the user picked a model or traits for it.
 */
export function draftModelSelectionApplies(
  draft: Pick<ComposerThreadDraftState, "modelSelectionExplicit"> | null | undefined,
  threadStarted: boolean,
): boolean {
  return !threadStarted || draft?.modelSelectionExplicit === true;
}

export function resolveThreadActionProjectRef(
  context: ChatThreadActionContext,
): ScopedProjectRef | null {
  if (context.activeThread) {
    return scopeProjectRef(context.activeThread.environmentId, context.activeThread.projectId);
  }
  if (context.activeDraftThread) {
    return scopeProjectRef(
      context.activeDraftThread.environmentId,
      context.activeDraftThread.projectId,
    );
  }
  return context.defaultProjectRef;
}

export async function startNewThreadFromContext(
  context: ChatThreadActionContext,
): Promise<boolean> {
  const projectRef = resolveThreadActionProjectRef(context);
  if (!projectRef) {
    return false;
  }

  // Inherit the active workspace so Ctrl+N creates a new session inside the current workspace
  // rather than silently jumping back to a different workspace.
  const activeSource = context.activeThread ?? context.activeDraftThread ?? null;
  const workspaceId = activeSource?.workspaceId ?? undefined;
  const worktreePath = activeSource?.worktreePath ?? undefined;
  const branch = activeSource?.branch ?? undefined;
  const envMode =
    activeSource?.envMode ??
    (worktreePath !== undefined ? (worktreePath ? "worktree" : "local") : undefined);

  const hasWorkspaceContext =
    workspaceId !== undefined || worktreePath !== undefined || branch !== undefined;

  if (hasWorkspaceContext) {
    await context.handleNewThread(projectRef, {
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(envMode !== undefined ? { envMode } : {}),
      ephemeral: true,
    });
  } else {
    await context.handleNewThread(projectRef, { ephemeral: true });
  }
  return true;
}
