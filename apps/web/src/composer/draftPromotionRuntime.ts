import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@prismux/client-runtime/environment";
import type {
  EnvironmentShellState,
  EnvironmentThreadShell,
} from "@prismux/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadId,
  WorkspaceId,
} from "@prismux/core-contracts";
import { draftModelPickMatchesThread } from "@prismux/core-shared/model";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { waitForDraftHeroTransition } from "../components/chat/draftHeroTransition";
import { DraftId } from "../draftId";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../types";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  revokeDraftThreadPreviewUrls,
  shouldRemoveDraft,
  type ComposerThreadDraftState,
} from "./draftContextAttachments";

export const DraftThreadEnvModeSchema = Schema.Literals(["local", "worktree"]);
export type DraftThreadEnvMode = typeof DraftThreadEnvModeSchema.Type;

export interface DraftCheckoutPullRequest {
  readonly url: string;
  readonly branch: string;
}

export interface DraftSessionState {
  threadId: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  workspaceId?: WorkspaceId | null;
  logicalProjectKey: string;
  environmentSelection?: "auto" | "manual";
  loadBalancedEnvironmentId?: EnvironmentId | null;
  createdAt: string;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  branch: string | null;
  worktreePath: string | null;
  envMode: DraftThreadEnvMode;
  startFromOrigin: boolean;
  checkoutPullRequest?: DraftCheckoutPullRequest;
  worktreeRepositories?: ReadonlyArray<string>;
  ephemeral?: boolean;
  awaitingConversation?: boolean;
  promotedTo?: ScopedThreadRef | null;
}

export type DraftThreadState = DraftSessionState;

export interface ProjectDraftSession extends DraftSessionState {
  draftId: DraftId;
}

export function isDraftThreadPromoting(
  draftThread: Pick<DraftThreadState, "promotedTo"> | null | undefined,
): boolean {
  return draftThread?.promotedTo !== null && draftThread?.promotedTo !== undefined;
}

export function isEphemeralDraftSession(
  draftThread: Pick<DraftSessionState, "ephemeral" | "promotedTo"> | null | undefined,
  composerDraft: ComposerThreadDraftState | null | undefined,
): boolean {
  return (
    draftThread?.ephemeral === true &&
    !isDraftThreadPromoting(draftThread) &&
    !composerDraftHasUserContent(composerDraft)
  );
}

export function checkoutPullRequestUrlToLink(
  draft: Pick<DraftSessionState, "branch" | "checkoutPullRequest"> | null | undefined,
): string | null {
  const checkout = draft?.checkoutPullRequest;
  return checkout && draft.branch === checkout.branch ? checkout.url : null;
}

export function isComposerThreadKeyInUse(
  mappings: Record<string, string>,
  threadKey: string,
): boolean {
  return Object.values(mappings).includes(threadKey);
}

export function toProjectDraftSession(
  draftId: DraftId,
  draftSession: DraftSessionState,
): ProjectDraftSession {
  return {
    draftId,
    ...draftSession,
  };
}

export function worktreeRepositoriesEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((path, index) => path === right[index]);
}

export function resolveCheckoutPullRequest(
  existing: DraftThreadState | undefined,
  explicit: DraftCheckoutPullRequest | null | undefined,
  projectChanged: boolean,
): DraftCheckoutPullRequest | undefined {
  if (explicit !== undefined) return explicit ?? undefined;
  return projectChanged ? undefined : existing?.checkoutPullRequest;
}

export function checkoutPullRequestsEqual(
  left: DraftCheckoutPullRequest | undefined,
  right: DraftCheckoutPullRequest | undefined,
): boolean {
  return left === right || (left?.url === right?.url && left?.branch === right?.branch);
}

export function scopedThreadRefsEqual(
  left: ScopedThreadRef | null | undefined,
  right: ScopedThreadRef | null | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

export function createDraftThreadState(
  projectRef: ScopedProjectRef,
  threadId: ThreadId,
  logicalProjectKey: string,
  existingThread: DraftThreadState | undefined,
  options?: {
    threadId?: ThreadId;
    workspaceId?: WorkspaceId | null;
    branch?: string | null;
    worktreePath?: string | null;
    createdAt?: string;
    envMode?: DraftThreadEnvMode;
    startFromOrigin?: boolean;
    runtimeMode?: RuntimeMode;
    interactionMode?: ProviderInteractionMode;
    environmentSelection?: "auto" | "manual";
    loadBalancedEnvironmentId?: EnvironmentId | null;
    checkoutPullRequest?: DraftCheckoutPullRequest | null;
    ephemeral?: boolean;
  },
): DraftThreadState {
  const projectChanged =
    existingThread !== undefined &&
    (existingThread.environmentId !== projectRef.environmentId ||
      existingThread.projectId !== projectRef.projectId);
  const nextWorktreePath =
    options?.worktreePath === undefined
      ? projectChanged
        ? null
        : (existingThread?.worktreePath ?? null)
      : (options.worktreePath ?? null);
  const nextWorkspaceId =
    options?.workspaceId === undefined
      ? projectChanged
        ? null
        : (existingThread?.workspaceId ?? null)
      : (options.workspaceId ?? null);
  const nextBranch =
    options?.branch === undefined
      ? projectChanged
        ? null
        : (existingThread?.branch ?? null)
      : (options.branch ?? null);
  const nextStartFromOrigin =
    options?.startFromOrigin === undefined
      ? (existingThread?.startFromOrigin ?? false)
      : options.startFromOrigin;
  const environmentSelection =
    options?.environmentSelection ?? existingThread?.environmentSelection;
  const checkoutPullRequest = resolveCheckoutPullRequest(
    existingThread,
    options?.checkoutPullRequest,
    projectChanged,
  );
  const nextEphemeral =
    options?.ephemeral !== undefined ? options.ephemeral : existingThread?.ephemeral;
  const nextAwaitingConversation =
    options?.ephemeral === true
      ? true
      : options?.ephemeral === false
        ? false
        : existingThread?.awaitingConversation;
  return {
    threadId,
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    ...(nextWorkspaceId !== null ? { workspaceId: nextWorkspaceId } : {}),
    logicalProjectKey,
    ...(environmentSelection ? { environmentSelection } : {}),
    ...(options?.loadBalancedEnvironmentId !== undefined
      ? { loadBalancedEnvironmentId: options.loadBalancedEnvironmentId }
      : existingThread?.loadBalancedEnvironmentId !== undefined
        ? {
            loadBalancedEnvironmentId: projectChanged
              ? null
              : existingThread.loadBalancedEnvironmentId,
          }
        : {}),
    createdAt: options?.createdAt ?? existingThread?.createdAt ?? new Date().toISOString(),
    runtimeMode: options?.runtimeMode ?? existingThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode:
      options?.interactionMode ?? existingThread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
    branch: nextBranch,
    worktreePath: nextWorktreePath,
    envMode:
      options?.envMode ?? (nextWorktreePath ? "worktree" : (existingThread?.envMode ?? "local")),
    startFromOrigin: nextStartFromOrigin,
    ...(checkoutPullRequest ? { checkoutPullRequest } : {}),
    ...(!projectChanged && existingThread?.worktreeRepositories !== undefined
      ? { worktreeRepositories: existingThread.worktreeRepositories }
      : {}),
    ...(nextEphemeral === true ? { ephemeral: true } : {}),
    ...(nextAwaitingConversation === true ? { awaitingConversation: true } : {}),
    promotedTo: null,
  };
}

export function draftThreadsEqual(
  left: DraftThreadState | undefined,
  right: DraftThreadState,
): boolean {
  return (
    !!left &&
    left.threadId === right.threadId &&
    left.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    (left.workspaceId ?? null) === (right.workspaceId ?? null) &&
    left.logicalProjectKey === right.logicalProjectKey &&
    left.environmentSelection === right.environmentSelection &&
    left.loadBalancedEnvironmentId === right.loadBalancedEnvironmentId &&
    left.createdAt === right.createdAt &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.envMode === right.envMode &&
    left.startFromOrigin === right.startFromOrigin &&
    checkoutPullRequestsEqual(left.checkoutPullRequest, right.checkoutPullRequest) &&
    worktreeRepositoriesEqual(left.worktreeRepositories, right.worktreeRepositories) &&
    (left.ephemeral === true) === (right.ephemeral === true) &&
    (left.awaitingConversation === true) === (right.awaitingConversation === true) &&
    scopedThreadRefsEqual(left.promotedTo, right.promotedTo)
  );
}

export interface DraftReferenceSlice {
  draftThreadsByThreadKey: Record<string, DraftThreadState>;
  draftsByThreadKey: Record<string, ComposerThreadDraftState>;
  logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string>;
}

export function removeDraftThreadReferences(
  state: DraftReferenceSlice,
  threadKey: string,
  composerDestination?: ScopedThreadRef,
  onRemovedDraft?: (draft: ComposerThreadDraftState) => void,
): DraftReferenceSlice {
  const nextLogicalMappings = Object.fromEntries(
    Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
      ([, draftThreadKey]) => draftThreadKey !== threadKey,
    ),
  ) as Record<string, string>;
  const { [threadKey]: _removedDraftThread, ...restDraftThreadsByThreadKey } =
    state.draftThreadsByThreadKey;
  const { [threadKey]: removedComposerDraft, ...restDraftsByThreadKey } = state.draftsByThreadKey;
  if (composerDestination && removedComposerDraft) {
    restDraftsByThreadKey[composerTargetKey(composerDestination)] = removedComposerDraft;
  } else if (removedComposerDraft) {
    revokeDraftThreadPreviewUrls(removedComposerDraft);
    onRemovedDraft?.(removedComposerDraft);
  }
  return {
    draftsByThreadKey: restDraftsByThreadKey,
    draftThreadsByThreadKey: restDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey: nextLogicalMappings,
  };
}

export function solidifyEphemeralDraftThreadsInState<
  T extends Pick<DraftReferenceSlice, "draftsByThreadKey" | "draftThreadsByThreadKey">,
>(prevState: T, partial: Partial<T>): Partial<T> {
  if (partial.draftsByThreadKey === undefined && partial.draftThreadsByThreadKey === undefined) {
    return partial;
  }
  const draftsByThreadKey = partial.draftsByThreadKey ?? prevState.draftsByThreadKey;
  const draftThreadsByThreadKey =
    partial.draftThreadsByThreadKey ?? prevState.draftThreadsByThreadKey;
  let nextDraftThreads: Record<string, DraftThreadState> | null = null;
  for (const [key, session] of Object.entries(draftThreadsByThreadKey)) {
    const promoting = isDraftThreadPromoting(session);
    if (session.ephemeral !== true && !(promoting && session.awaitingConversation === true)) {
      continue;
    }
    if (promoting) {
      if (nextDraftThreads === null) {
        nextDraftThreads = { ...draftThreadsByThreadKey };
      }
      const {
        ephemeral: _ephemeral,
        awaitingConversation: _awaitingConversation,
        ...solidified
      } = session;
      nextDraftThreads[key] = solidified;
    } else if (session.ephemeral === true && composerDraftHasUserContent(draftsByThreadKey[key])) {
      if (nextDraftThreads === null) {
        nextDraftThreads = { ...draftThreadsByThreadKey };
      }
      const { ephemeral: _ephemeral, ...solidified } = session;
      nextDraftThreads[key] = solidified;
    }
  }
  if (nextDraftThreads === null) {
    return partial;
  }
  return {
    ...partial,
    draftThreadsByThreadKey: nextDraftThreads,
  };
}

export type DraftPromotionShell = Pick<EnvironmentThreadShell, "latestRun" | "latestUserMessageAt">;

export function resolveDraftPromotionNavigationTarget(input: {
  serverThreadRef: ScopedThreadRef | null;
  serverThread: DraftPromotionShell | null | undefined;
  backgroundSubmissionPending: boolean;
}): ScopedThreadRef | null {
  if (input.backgroundSubmissionPending) {
    return null;
  }
  const latestRun = input.serverThread?.latestRun ?? null;
  const runStarted = latestRun?.startedAt != null;
  const startupStopped =
    latestRun?.status === "failed" ||
    latestRun?.status === "interrupted" ||
    latestRun?.status === "cancelled";
  const messagePersisted = input.serverThread?.latestUserMessageAt != null;
  return runStarted || startupStopped || messagePersisted ? input.serverThreadRef : null;
}

export interface DraftPromotionStoreAdapter {
  getState: () => {
    draftsByThreadKey: Record<string, ComposerThreadDraftState>;
    draftThreadsByThreadKey: Record<string, DraftThreadState>;
    backgroundSubmissionThreadKeys: Record<string, true>;
    markDraftThreadPromoting: (draftId: DraftId, promotedTo?: ScopedThreadRef) => void;
  };
  setState: (
    updater: (state: { draftsByThreadKey: Record<string, ComposerThreadDraftState> }) => {
      draftsByThreadKey: Record<string, ComposerThreadDraftState>;
    },
  ) => void;
  subscribe: (
    listener: (
      state: {
        draftsByThreadKey: Record<string, ComposerThreadDraftState>;
        draftThreadsByThreadKey: Record<string, DraftThreadState>;
        backgroundSubmissionThreadKeys: Record<string, true>;
      },
      previous: {
        draftsByThreadKey: Record<string, ComposerThreadDraftState>;
        draftThreadsByThreadKey: Record<string, DraftThreadState>;
        backgroundSubmissionThreadKeys: Record<string, true>;
      },
    ) => void,
  ) => () => void;
  finalizePromotedDraftThreadByRef: (ref: ScopedThreadRef) => void;
}

export function subscribeComposerDraftModelReconciliationRuntime(
  store: DraftPromotionStoreAdapter,
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    readonly shellStateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, unknown>>;
    readonly pendingThreadIdsAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ReadonlySet<ThreadId>>;
  },
): () => void {
  const draftsAtom = Atom.make<
    Pick<
      ReturnType<DraftPromotionStoreAdapter["getState"]>,
      "draftsByThreadKey" | "draftThreadsByThreadKey"
    >
  >(store.getState());
  const unsubscribeDrafts = store.subscribe((state) => input.registry.set(draftsAtom, state));
  const threadKeysAtom = Atom.map(
    input.threadRefsAtom,
    (refs) => new Set(refs.map(scopedThreadKey)),
  );
  const matchesAtom = Atom.make((get) => {
    const state = get(draftsAtom);
    const threadKeys = get(threadKeysAtom);
    const matches: Array<readonly [string, ComposerThreadDraftState]> = [];
    for (const [key, draft] of Object.entries(state.draftsByThreadKey)) {
      if (state.draftThreadsByThreadKey[key] || draft.activeProvider === null) continue;
      const ref = parseScopedThreadKey(key);
      const pick = draft.modelSelectionByProvider[draft.activeProvider];
      if (!ref || !pick || !threadKeys.has(key)) continue;
      const thread = get(input.threadShellAtom(ref));
      if (!thread || !draftModelPickMatchesThread(pick, thread.modelSelection)) continue;
      if (get(input.pendingThreadIdsAtom(ref.environmentId)).has(ref.threadId)) continue;
      const shell = AsyncResult.getOrElse(get(input.shellStateAtom(ref.environmentId)), () => null);
      if (shell?.status !== "live") continue;
      const authoritativeThread = Option.getOrNull(shell.snapshot)?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      );
      if (
        authoritativeThread &&
        draftModelPickMatchesThread(pick, authoritativeThread.modelSelection)
      ) {
        matches.push([key, draft]);
      }
    }
    return matches;
  });
  const unsubscribeMatches = input.registry.subscribe(
    matchesAtom,
    (matches) => {
      if (matches.length === 0) return;
      store.setState((state) => {
        const drafts = { ...state.draftsByThreadKey };
        for (const [key, matchedDraft] of matches) {
          if (drafts[key] !== matchedDraft) continue;
          const { modelSelectionExplicit: _explicit, ...retained } = matchedDraft;
          const draft = { ...retained, activeProvider: null, modelSelectionByProvider: {} };
          if (shouldRemoveDraft(draft)) delete drafts[key];
          else drafts[key] = draft;
        }
        return { draftsByThreadKey: drafts };
      });
    },
    { immediate: true },
  );
  return () => {
    unsubscribeMatches();
    unsubscribeDrafts();
  };
}

export function subscribeDraftThreadPromotionRuntime(
  store: DraftPromotionStoreAdapter,
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<DraftPromotionShell | null>;
  },
): () => void {
  const promotionSlices = (state: {
    draftThreadsByThreadKey: Record<string, DraftThreadState>;
    backgroundSubmissionThreadKeys: Record<string, true>;
  }) => ({
    draftThreadsByThreadKey: state.draftThreadsByThreadKey,
    backgroundSubmissionThreadKeys: state.backgroundSubmissionThreadKeys,
  });
  const draftsAtom = Atom.make(promotionSlices(store.getState()));
  const unsubscribeDrafts = store.subscribe((state, previous) => {
    if (
      state.draftThreadsByThreadKey === previous.draftThreadsByThreadKey &&
      state.backgroundSubmissionThreadKeys === previous.backgroundSubmissionThreadKeys
    ) {
      return;
    }
    input.registry.set(draftsAtom, promotionSlices(state));
  });
  const threadKeysAtom = Atom.map(
    input.threadRefsAtom,
    (refs) => new Set(refs.map(scopedThreadKey)),
  );
  const milestonesAtom = Atom.make((get) => {
    const state = get(draftsAtom);
    const threadKeys = get(threadKeysAtom);
    const arrived: Array<readonly [DraftId, ScopedThreadRef]> = [];
    const owned: Array<readonly [DraftId, ScopedThreadRef]> = [];
    for (const [draftId, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
      const ref =
        draftThread.promotedTo ?? scopeThreadRef(draftThread.environmentId, draftThread.threadId);
      const threadKey = scopedThreadKey(ref);
      if (!threadKeys.has(threadKey)) continue;
      if (!draftThread.promotedTo) {
        arrived.push([DraftId.make(draftId), ref]);
        continue;
      }
      const target = resolveDraftPromotionNavigationTarget({
        serverThreadRef: ref,
        serverThread: get(input.threadShellAtom(ref)),
        backgroundSubmissionPending: state.backgroundSubmissionThreadKeys[threadKey] === true,
      });
      if (target) owned.push([DraftId.make(draftId), target]);
    }
    return { arrived, owned };
  });
  let disposed = false;
  const finalizing = new Set<DraftId>();
  const unsubscribeMilestones = input.registry.subscribe(
    milestonesAtom,
    ({ arrived, owned }) => {
      const currentStore = store.getState();
      for (const [draftId, ref] of arrived) {
        currentStore.markDraftThreadPromoting(draftId, ref);
      }
      for (const [draftId, ref] of owned) {
        if (finalizing.has(draftId)) continue;
        finalizing.add(draftId);
        void waitForDraftHeroTransition().then(() => {
          finalizing.delete(draftId);
          if (disposed) return;
          const current = store.getState().draftThreadsByThreadKey[draftId];
          if (!current || !scopedThreadRefsEqual(current.promotedTo, ref)) return;
          store.finalizePromotedDraftThreadByRef(ref);
        });
      }
    },
    { immediate: true },
  );
  return () => {
    disposed = true;
    unsubscribeMilestones();
    unsubscribeDrafts();
  };
}
