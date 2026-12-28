import { parseScopedThreadKey, scopedThreadKey } from "@prismux/client-runtime/environment";
import type { LinkedThreadTarget } from "@prismux/client-runtime/linked-thread";
import { EnvironmentId, RunId, ThreadId, type ScopedThreadRef } from "@prismux/core-contracts";
import { msg } from "gt-react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  registerEnvironmentDataCleaner,
  scopedKeyBelongsToEnvironment,
} from "./connection/environmentCleanup";
import { m } from "./i18n/messages";
import {
  createDebouncedStateStorage,
  createMemoryStateStorage,
  getBrowserLocalStorage,
  subscribeStorageKey,
  toZustandStateStorage,
} from "./lib/storageFacade";
import { linkedThreadSurface } from "./linkedThreadSurface";
import { resolveConfiguredProviderLabel } from "./providerInstances";
import {
  DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER,
  loadRightPanelActivityOrder,
  moveStripActivityItems,
  normalizeRightPanelActivityOrder,
  partitionActivityBarOverflow,
  reorderRightPanelActivityItems,
  resolveRightPanelActivityBarLayout,
  RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEY,
  saveRightPanelActivityOrder,
  type ActivityBarLayoutItem,
  type ActivityOrderStorageLike,
  type RightPanelActivityBarLayout,
  type RightPanelActivityItemId,
} from "./rightPanel/activityBarLayout";
import { emitClosedPanelSurface } from "./rightPanel/closedSurfaceBus";
import {
  activated,
  attachmentSurface,
  browserSurface,
  EMPTY_THREAD_STATE,
  fileSurface,
  ISSUES_PANEL_REF,
  isPullRequestsPanelKey,
  issueSurface,
  MAX_DISMISSED_AGENT_AUX_ENTITY_IDS,
  mergeDismissedAgentAuxEntityIds,
  migratePersistedRightPanelState,
  normalizeRevealLine,
  pruneRightPanelThreadsLru,
  PULL_REQUESTS_PANEL_REF,
  pullRequestSurface,
  pullRequestSurfaceId,
  RIGHT_PANEL_MAX_PERSISTED_THREADS,
  RIGHT_PANEL_STORAGE_KEY,
  RIGHT_PANEL_STORAGE_VERSION,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectPaneOverviewOpen,
  selectSelectedRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadPanelVisibility,
  selectThreadRightPanelState,
  singletonSurface,
  terminalSurface,
  updateThread,
  updateThreadPanelVisibilityMap,
  upsertSurface,
  withoutReveal,
  type IssueSurface,
  type IssueSurfaceTarget,
  type PullRequestSurface,
  type ThreadPanelVisibility,
  type ThreadRightPanelState,
} from "./rightPanel/surfaceMutations";
import type { ThreadPanelPresentation } from "./rightPanelLayout";
import {
  decodeThreadSurface,
  RIGHT_PANEL_KINDS,
  threadSurface,
  type AgentAuxSurface,
  type AgentSessionSurface,
  type DeviceTabTarget,
  type OpenAgentAuxInput,
  type OpenAgentSessionInput,
  type OpenPlanInput,
  type PlanSurface,
  type PullRequestDetailTab,
  type RightPanelKind,
  type RightPanelSurface,
  type ThreadSurface,
} from "./rightPanelSurface";
import type { ChatFileAttachment } from "./types";

export {
  decodeThreadSurface,
  DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER,
  ISSUES_PANEL_REF,
  loadRightPanelActivityOrder,
  MAX_DISMISSED_AGENT_AUX_ENTITY_IDS,
  mergeDismissedAgentAuxEntityIds,
  migratePersistedRightPanelState,
  moveStripActivityItems,
  normalizeRightPanelActivityOrder,
  partitionActivityBarOverflow,
  PULL_REQUESTS_PANEL_REF,
  pullRequestSurface,
  pullRequestSurfaceId,
  reorderRightPanelActivityItems,
  resolveRightPanelActivityBarLayout,
  RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEY,
  RIGHT_PANEL_KINDS,
  RIGHT_PANEL_MAX_PERSISTED_THREADS,
  saveRightPanelActivityOrder,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectPaneOverviewOpen,
  selectSelectedRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadPanelVisibility,
  selectThreadRightPanelState,
  type ActivityBarLayoutItem,
  type ActivityOrderStorageLike,
  type AgentAuxSurface,
  type AgentSessionSurface,
  type DeviceTabTarget,
  type IssueSurface,
  type IssueSurfaceTarget,
  type OpenAgentAuxInput,
  type OpenAgentSessionInput,
  type OpenPlanInput,
  type PlanSurface,
  type PullRequestDetailTab,
  type PullRequestSurface,
  type RightPanelActivityBarLayout,
  type RightPanelActivityItemId,
  type RightPanelKind,
  type RightPanelSurface,
  type ThreadPanelVisibility,
  type ThreadRightPanelState,
  type ThreadSurface,
};

interface RightPanelStoreState {
  byThreadKey: Record<string, ThreadRightPanelState>;
  pendingMaximizeThreadKey: string | null;
  requestMaximize: (ref: ScopedThreadRef) => void;
  consumeMaximizeRequest: (ref: ScopedThreadRef) => boolean;
  threadPanelVisibilityByThreadKey: Record<string, ThreadPanelVisibility>;
  paneOverviewOpenByPaneId: Record<string, boolean>;
  setPaneOverviewOpen: (paneId: string, open: boolean) => void;
  togglePaneOverview: (paneId: string, fallbackOpen?: boolean) => void;
  clearPaneOverview: (paneId: string) => void;
  splitDockOpen: boolean;
  splitDockMaximized: boolean;
  splitGlobalWallpaperOpen: boolean;
  setSplitDockOpen: (open: boolean) => void;
  setSplitDockMaximized: (maximized: boolean) => void;
  setSplitGlobalWallpaperOpen: (open: boolean) => void;
  toggleSplitGlobalWallpaper: () => void;
  userActionRevisionByThreadKey: Record<string, number>;
  closeRevisionByThreadKey: Record<string, number>;
  knownAgentAuxEntityIdsByThreadKey: Record<string, readonly string[]>;
  syncKnownAgentAuxEntityIds: (ref: ScopedThreadRef, entityIds: readonly string[]) => void;
  dismissAgentAuxEntities: (
    ref: ScopedThreadRef,
    entityIds?: readonly string[],
    markUserClosed?: boolean,
  ) => void;
  getUserActionRevision: (ref: ScopedThreadRef) => number;
  markUserAction: (ref: ScopedThreadRef) => number;
  openProactive: (
    ref: ScopedThreadRef,
    request:
      | Extract<RightPanelSurface, { kind: "pull-request" | "pull-requests" }>
      | { kind: "diff"; turnId: RunId },
    expectedUserActionRevision: number,
    activateExisting?: boolean,
  ) => boolean;
  open: (
    ref: ScopedThreadRef,
    kind: Exclude<
      RightPanelKind,
      "file" | "terminal" | "pull-request" | "issue" | "thread" | "linked-thread"
    >,
  ) => void;
  openSessionAssets: (ref: ScopedThreadRef) => void;
  openPlan: (ref: ScopedThreadRef, input?: OpenPlanInput, automatic?: boolean) => boolean;
  openAgentSession: (ref: ScopedThreadRef, input: OpenAgentSessionInput) => string;
  updateAgentSession: (
    ref: ScopedThreadRef,
    surfaceId: string,
    patch: Partial<Omit<AgentSessionSurface, "id" | "kind">>,
  ) => void;
  openAgentAux: (ref: ScopedThreadRef, input: OpenAgentAuxInput, automatic?: boolean) => void;
  updateAgentAux: (
    ref: ScopedThreadRef,
    patch: Partial<Omit<AgentAuxSurface, "id" | "kind">>,
  ) => void;
  openThread: (ref: ScopedThreadRef, threadId: ThreadId) => void;
  openLinkedThread: (ref: ScopedThreadRef, target: LinkedThreadTarget) => void;
  setLinkedThreadTitle: (ref: ScopedThreadRef, surfaceId: string, title: string) => void;
  openDevice: (ref: ScopedThreadRef, target: DeviceTabTarget, automatic?: boolean) => void;
  openDevicePicker: (ref: ScopedThreadRef, automatic?: boolean) => void;
  renameDevice: (ref: ScopedThreadRef, surfaceId: string, title: string) => void;
  openBrowser: (ref: ScopedThreadRef, tabId: string | null) => void;
  openFile: (ref: ScopedThreadRef, relativePath: string, line?: number) => void;
  navigateFolder: (
    ref: ScopedThreadRef,
    surfaceId: string,
    relativePath: string,
    folderTrail: string,
    keepSource?: boolean,
  ) => void;
  openAttachment: (ref: ScopedThreadRef, attachment: ChatFileAttachment) => void;
  openPullRequest: (
    ref: ScopedThreadRef,
    target: {
      environmentId?: string;
      projectId: string;
      host?: string;
      repository: string;
      number: number;
      url?: string;
      revealUrl?: string;
      detailTab?: PullRequestDetailTab;
    },
  ) => void;
  openIssue: (ref: ScopedThreadRef, target: IssueSurfaceTarget) => void;
  setPullRequestDetailTab: (
    ref: ScopedThreadRef,
    surfaceId: string,
    detailTab: PullRequestDetailTab,
  ) => void;
  settlePullRequestReveal: (ref: ScopedThreadRef, surfaceId: string, revealUrl: string) => void;
  openTerminal: (ref: ScopedThreadRef, terminalId: string) => void;
  splitTerminal: (
    ref: ScopedThreadRef,
    surfaceId: string,
    terminalId: string,
    direction?: "horizontal" | "vertical",
  ) => void;
  activateTerminal: (ref: ScopedThreadRef, surfaceId: string, terminalId: string) => void;
  closeTerminal: (ref: ScopedThreadRef, surfaceId: string, terminalId: string) => void;
  activateSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  revealSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeSurface: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeOtherSurfaces: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeSurfacesToRight: (ref: ScopedThreadRef, surfaceId: string) => void;
  closeAllSurfaces: (ref: ScopedThreadRef) => void;
  moveSurface: (ref: ScopedThreadRef, surfaceId: string, toIndex: number) => void;
  reconcileBrowserSurfaces: (
    ref: ScopedThreadRef,
    tabIds: readonly string[],
    hiddenTabIds?: ReadonlySet<string>,
  ) => void;
  reconcileFileSurfaces: (ref: ScopedThreadRef, workspaceAvailable: boolean) => void;
  show: (ref: ScopedThreadRef) => void;
  close: (ref: ScopedThreadRef) => void;
  setMaximized: (ref: ScopedThreadRef, maximized: boolean) => void;
  toggleVisibility: (ref: ScopedThreadRef) => void;
  toggle: (
    ref: ScopedThreadRef,
    kind: Exclude<
      RightPanelKind,
      | "file"
      | "terminal"
      | "pull-request"
      | "issue"
      | "thread"
      | "linked-thread"
      | "agent-session"
      | "agent-aux"
    >,
  ) => void;
  setThreadPanelOpen: (
    ref: ScopedThreadRef,
    presentation: ThreadPanelPresentation,
    open: boolean,
  ) => void;
  toggleThreadPanel: (ref: ScopedThreadRef, presentation: ThreadPanelPresentation) => void;
  removeThread: (ref: ScopedThreadRef) => void;
  clearEnvironment: (environmentId: EnvironmentId) => void;
  activityBarOrder: RightPanelActivityItemId[];
  reorderActivityBar: (fromId: RightPanelActivityItemId, toId: RightPanelActivityItemId) => void;
  resetActivityBarOrder: () => void;
}

const rightPanelFallbackStorage = createMemoryStateStorage();
const rightPanelDebouncedStorage = createDebouncedStateStorage({
  baseStorage: {
    getItem: (name) => (getBrowserLocalStorage() ?? rightPanelFallbackStorage).getItem(name),
    setItem: (name, value) => {
      (getBrowserLocalStorage() ?? rightPanelFallbackStorage).setItem(name, value);
    },
    removeItem: (name) => {
      (getBrowserLocalStorage() ?? rightPanelFallbackStorage).removeItem(name);
    },
  },
  debounceMs: 200,
});

const automaticUpdate = (
  state: RightPanelStoreState,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Partial<RightPanelStoreState> => ({
  ...updateThread(state, threadKey, updater),
});

const panelHosts = new Map<string, ScopedThreadRef>();

export function hostRightPanel(guest: ScopedThreadRef, host: ScopedThreadRef): () => void {
  const guestKey = scopedThreadKey(guest);
  panelHosts.set(guestKey, host);
  return () => {
    if (panelHosts.get(guestKey) === host) panelHosts.delete(guestKey);
  };
}

export function rightPanelHostRef(ref: ScopedThreadRef): ScopedThreadRef {
  return panelHosts.get(scopedThreadKey(ref)) ?? ref;
}

const userAction = (
  state: RightPanelStoreState,
  guestKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
  closesView = false,
  revealsView = !closesView,
): Partial<RightPanelStoreState> => {
  const host = panelHosts.get(guestKey);
  const threadKey = host === undefined ? guestKey : scopedThreadKey(host);
  return userActionOnThread(state, threadKey, updater, closesView, revealsView);
};

const userActionOnThread = (
  state: RightPanelStoreState,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
  closesView: boolean,
  revealsView: boolean,
): Partial<RightPanelStoreState> => {
  const before = state.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const knownAuxEntityIds = state.knownAgentAuxEntityIdsByThreadKey[threadKey] ?? [];
  const updated = updateThread(state, threadKey, (current) => {
    const next = updater(current);
    if (next === current) return current;
    let resolved = next;
    const removedDevices = current.surfaces.filter(
      (surface) =>
        surface.kind === "device" && !next.surfaces.some((entry) => entry.id === surface.id),
    );
    if (removedDevices.length > 0) {
      resolved = {
        ...resolved,
        dismissedDeviceSurfaceIds: [
          ...new Set([
            ...(resolved.dismissedDeviceSurfaceIds ?? []),
            ...removedDevices.map((surface) => surface.id),
          ]),
        ],
      };
    }

    const beforeHadAux = current.surfaces.some((surface) => surface.id === "agent-aux");
    const afterHasAux = resolved.surfaces.some((surface) => surface.id === "agent-aux");
    const userDismissedAgentAux =
      (beforeHadAux && !afterHasAux) ||
      (current.isOpen &&
        current.activeSurfaceId === "agent-aux" &&
        (!resolved.isOpen || resolved.activeSurfaceId !== "agent-aux")) ||
      (beforeHadAux && current.isOpen && !resolved.isOpen);

    if (userDismissedAgentAux) {
      const mergedDismissed = mergeDismissedAgentAuxEntityIds(
        resolved.dismissedAgentAuxEntityIds,
        knownAuxEntityIds,
      );
      resolved = {
        ...resolved,
        agentAuxUserClosed: true,
        ...(mergedDismissed.length > 0 ? { dismissedAgentAuxEntityIds: mergedDismissed } : {}),
      };
    } else if (
      !closesView &&
      revealsView &&
      resolved.isOpen &&
      resolved.activeSurfaceId === "agent-aux" &&
      resolved.agentAuxUserClosed
    ) {
      const { agentAuxUserClosed: _cleared, ...rest } = resolved;
      resolved = rest;
    }

    const beforePlanSurface = current.surfaces.find(
      (surface): surface is PlanSurface => surface.kind === "plan",
    );
    const afterHasPlan = resolved.surfaces.some((surface) => surface.kind === "plan");
    const userDismissedPlan =
      beforePlanSurface !== undefined &&
      (!afterHasPlan || (current.isOpen && current.activeSurfaceId === "plan" && !resolved.isOpen));
    if (userDismissedPlan && beforePlanSurface.planId !== undefined) {
      const planIdStr = String(beforePlanSurface.planId);
      const nextDismissed = [...new Set([...(resolved.dismissedPlanIds ?? []), planIdStr])].slice(
        -50,
      );
      resolved = {
        ...resolved,
        dismissedPlanIds: nextDismissed,
      };
    }

    return resolved;
  });
  const after = updated.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const activeAfter = after.surfaces.find((surface) => surface.id === after.activeSurfaceId);
  const hasThreadScopedSurfaceAfter =
    after.isOpen && activeAfter !== undefined && activeAfter.kind !== "wallpaper";
  const threadSurfaceChanged =
    !before.isOpen ||
    before.activeSurfaceId !== after.activeSurfaceId ||
    before.surfaces.length !== after.surfaces.length;
  const openedThreadScopedSurface =
    !closesView &&
    hasThreadScopedSurfaceAfter &&
    (threadSurfaceChanged ||
      (revealsView && (!state.splitDockOpen || state.splitGlobalWallpaperOpen)));
  const closedThreadPanel = before.isOpen && !after.isOpen;

  return {
    ...updated,
    ...(openedThreadScopedSurface
      ? { splitDockOpen: true, splitGlobalWallpaperOpen: false }
      : closedThreadPanel && !state.splitGlobalWallpaperOpen
        ? { splitDockOpen: false, splitDockMaximized: false }
        : {}),
    userActionRevisionByThreadKey: {
      ...state.userActionRevisionByThreadKey,
      [threadKey]: (state.userActionRevisionByThreadKey[threadKey] ?? 0) + 1,
    },
    ...(closesView
      ? {
          closeRevisionByThreadKey: {
            ...state.closeRevisionByThreadKey,
            [threadKey]: (state.closeRevisionByThreadKey[threadKey] ?? 0) + 1,
          },
        }
      : {}),
  };
};

const closeAction = (
  state: RightPanelStoreState,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Partial<RightPanelStoreState> => userAction(state, threadKey, updater, true);

function filterRecordExcludingEnvironment<T>(
  record: Record<string, T>,
  environmentId: EnvironmentId,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [threadKey, value] of Object.entries(record)) {
    if (scopedKeyBelongsToEnvironment(threadKey, environmentId)) {
      changed = true;
      continue;
    }
    next[threadKey] = value;
  }
  return changed ? next : record;
}

export const useRightPanelStore = create<RightPanelStoreState>()(
  persist(
    (set, get) => ({
      byThreadKey: {},
      pendingMaximizeThreadKey: null,
      requestMaximize: (ref) => set({ pendingMaximizeThreadKey: scopedThreadKey(ref) }),
      consumeMaximizeRequest: (ref) => {
        if (get().pendingMaximizeThreadKey !== scopedThreadKey(ref)) return false;
        set({ pendingMaximizeThreadKey: null });
        return true;
      },
      threadPanelVisibilityByThreadKey: {},
      paneOverviewOpenByPaneId: {},
      setPaneOverviewOpen: (paneId, open) =>
        set((state) => {
          if (state.paneOverviewOpenByPaneId[paneId] === open) return state;
          return {
            paneOverviewOpenByPaneId: {
              ...state.paneOverviewOpenByPaneId,
              [paneId]: open,
            },
          };
        }),
      togglePaneOverview: (paneId, fallbackOpen = true) =>
        set((state) => {
          const current = state.paneOverviewOpenByPaneId[paneId] ?? fallbackOpen;
          return {
            paneOverviewOpenByPaneId: {
              ...state.paneOverviewOpenByPaneId,
              [paneId]: !current,
            },
          };
        }),
      clearPaneOverview: (paneId) =>
        set((state) => {
          if (!(paneId in state.paneOverviewOpenByPaneId)) return state;
          const { [paneId]: _removed, ...rest } = state.paneOverviewOpenByPaneId;
          return { paneOverviewOpenByPaneId: rest };
        }),
      splitDockOpen: false,
      splitDockMaximized: false,
      splitGlobalWallpaperOpen: false,
      setSplitDockOpen: (open) =>
        set((state) =>
          state.splitDockOpen === open && (open || !state.splitDockMaximized)
            ? state
            : {
                splitDockOpen: open,
                ...(open ? {} : { splitDockMaximized: false }),
              },
        ),
      setSplitDockMaximized: (maximized) =>
        set((state) =>
          state.splitDockMaximized === maximized ? state : { splitDockMaximized: maximized },
        ),
      setSplitGlobalWallpaperOpen: (open) =>
        set((state) =>
          state.splitGlobalWallpaperOpen === open
            ? state
            : {
                splitGlobalWallpaperOpen: open,
                ...(open ? { splitDockOpen: true, splitDockMaximized: false } : {}),
              },
        ),
      toggleSplitGlobalWallpaper: () =>
        set((state) =>
          state.splitGlobalWallpaperOpen
            ? {
                splitGlobalWallpaperOpen: false,
                splitDockOpen: false,
                splitDockMaximized: false,
              }
            : {
                splitGlobalWallpaperOpen: true,
                splitDockOpen: true,
                splitDockMaximized: false,
              },
        ),
      userActionRevisionByThreadKey: {},
      closeRevisionByThreadKey: {},
      knownAgentAuxEntityIdsByThreadKey: {},
      syncKnownAgentAuxEntityIds: (ref, entityIds) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const normalized = mergeDismissedAgentAuxEntityIds(undefined, entityIds);
          const existing = state.knownAgentAuxEntityIdsByThreadKey[threadKey];
          if (normalized.length === 0) {
            if (!existing) return state;
            const { [threadKey]: _removed, ...rest } = state.knownAgentAuxEntityIdsByThreadKey;
            return { knownAgentAuxEntityIdsByThreadKey: rest };
          }
          if (
            existing &&
            existing.length === normalized.length &&
            existing.every((id, index) => id === normalized[index])
          ) {
            return state;
          }
          return {
            knownAgentAuxEntityIdsByThreadKey: {
              ...state.knownAgentAuxEntityIdsByThreadKey,
              [threadKey]: normalized,
            },
          };
        }),
      dismissAgentAuxEntities: (ref, entityIds, markUserClosed = true) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const snapshot =
            entityIds !== undefined
              ? entityIds
              : (state.knownAgentAuxEntityIdsByThreadKey[threadKey] ?? []);
          return automaticUpdate(state, threadKey, (current) => {
            const merged = mergeDismissedAgentAuxEntityIds(
              current.dismissedAgentAuxEntityIds,
              snapshot,
            );
            const nextUserClosed = markUserClosed ? true : current.agentAuxUserClosed;
            const prevDismissed = current.dismissedAgentAuxEntityIds ?? [];
            const dismissedUnchanged =
              merged.length === prevDismissed.length &&
              merged.every((id, idx) => id === prevDismissed[idx]);
            if (dismissedUnchanged && nextUserClosed === current.agentAuxUserClosed) {
              return current;
            }
            return {
              ...current,
              ...(merged.length > 0 ? { dismissedAgentAuxEntityIds: merged } : {}),
              ...(nextUserClosed ? { agentAuxUserClosed: true } : {}),
            };
          });
        }),
      getUserActionRevision: (ref) =>
        get().userActionRevisionByThreadKey[scopedThreadKey(ref)] ?? 0,
      markUserAction: (ref) => {
        const revision = get().getUserActionRevision(ref) + 1;
        set((state) => ({
          userActionRevisionByThreadKey: {
            ...state.userActionRevisionByThreadKey,
            [scopedThreadKey(ref)]: revision,
          },
        }));
        return revision;
      },
      openProactive: (ref, request, expectedUserActionRevision, activateExisting = false) => {
        let opened = false;
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (request.kind === "diff") {
            const current = selectThreadRightPanelState(state.byThreadKey, ref);
            if (current.proactiveDiffTurnId === request.turnId) return state;
            const activePanel = selectActiveRightPanel(state.byThreadKey, ref);
            const pullRequestActive =
              activePanel === "pull-request" || activePanel === "pull-requests";
            opened =
              (state.userActionRevisionByThreadKey[threadKey] ?? 0) ===
                expectedUserActionRevision &&
              activePanel !== "diff" &&
              !pullRequestActive;
            return automaticUpdate(state, threadKey, (thread) => ({
              ...(opened ? upsertSurface(thread, singletonSurface("diff")) : thread),
              proactiveDiffTurnId: request.turnId,
            }));
          }
          if (
            (state.userActionRevisionByThreadKey[threadKey] ?? 0) !== expectedUserActionRevision
          ) {
            return state;
          }
          if (
            !activateExisting &&
            selectThreadRightPanelState(state.byThreadKey, ref).surfaces.some(
              (entry) => entry.id === request.id,
            )
          ) {
            return state;
          }
          opened = true;
          return automaticUpdate(state, threadKey, (current) => upsertSurface(current, request));
        });
        return opened;
      },
      open: (ref, kind) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            if (kind === "preview") {
              const existing = current.surfaces.find((surface) => surface.kind === "preview");
              return upsertSurface(current, existing ?? browserSurface(null));
            }
            return upsertSurface(current, singletonSurface(kind));
          }),
        ),
      openSessionAssets: (ref) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            upsertSurface(current, singletonSurface("session-assets")),
          ),
        ),
      openPlan: (ref, input, automatic = false) => {
        let opened = false;
        set((state) =>
          (automatic ? automaticUpdate : userAction)(state, scopedThreadKey(ref), (current) => {
            const planIdStr = input?.planId !== undefined ? String(input.planId) : undefined;
            if (automatic && planIdStr !== undefined) {
              if (
                current.dismissedPlanIds?.includes(planIdStr) ||
                current.autoOpenedPlanIds?.includes(planIdStr)
              ) {
                return current;
              }
            }
            opened = true;
            const nextSurface: PlanSurface = {
              id: "plan",
              kind: "plan",
              ...(input?.planId !== undefined ? { planId: input.planId } : {}),
              ...(input?.title?.trim() ? { title: input.title.trim() } : {}),
              ...(input?.artifactKind !== undefined ? { artifactKind: input.artifactKind } : {}),
              ...(input?.walkthroughMarkdown !== undefined
                ? { walkthroughMarkdown: input.walkthroughMarkdown }
                : {}),
            };
            const exists = current.surfaces.some((entry) => entry.id === "plan");
            const nextAutoOpened =
              automatic && planIdStr !== undefined
                ? [...new Set([...(current.autoOpenedPlanIds ?? []), planIdStr])].slice(-50)
                : current.autoOpenedPlanIds;
            const nextDismissed =
              !automatic && planIdStr !== undefined && current.dismissedPlanIds
                ? current.dismissedPlanIds.filter((id) => id !== planIdStr)
                : current.dismissedPlanIds;
            const { dismissedPlanIds: _prevDismissed, ...baseCurrent } = current;
            return {
              ...baseCurrent,
              isOpen: true,
              activeSurfaceId: "plan",
              surfaces: exists
                ? current.surfaces.map((entry) => (entry.id === "plan" ? nextSurface : entry))
                : [...current.surfaces, nextSurface],
              ...(nextAutoOpened && nextAutoOpened.length > 0
                ? { autoOpenedPlanIds: nextAutoOpened }
                : {}),
              ...(nextDismissed && nextDismissed.length > 0
                ? { dismissedPlanIds: nextDismissed }
                : {}),
            };
          }),
        );
        return opened;
      },
      openAgentSession: (ref, input) => {
        const surfaceId: `agent-session:${string}` =
          input.id ??
          (`agent-session:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}` as const);
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            if (input.environmentId && input.threadId) {
              const existingByThread = current.surfaces.find(
                (entry): entry is AgentSessionSurface =>
                  entry.kind === "agent-session" &&
                  entry.environmentId === input.environmentId &&
                  entry.threadId === input.threadId,
              );
              if (existingByThread) {
                return {
                  ...current,
                  isOpen: true,
                  activeSurfaceId: existingByThread.id,
                };
              }
            }
            const nextSurface: AgentSessionSurface = {
              id: surfaceId,
              kind: "agent-session",
              title:
                input.title.trim() ||
                resolveConfiguredProviderLabel(
                  input.instanceId ?? input.providerId,
                  input.providerEntries ?? [],
                ),
              providerId: input.providerId,
              ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
              ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            };
            const exists = current.surfaces.some((entry) => entry.id === surfaceId);
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: surfaceId,
              surfaces: exists
                ? current.surfaces.map((entry) => (entry.id === surfaceId ? nextSurface : entry))
                : [...current.surfaces, nextSurface],
            };
          }),
        );
        return surfaceId;
      },
      updateAgentSession: (ref, surfaceId, patch) =>
        set((state) =>
          userAction(
            state,
            scopedThreadKey(ref),
            (current) => {
              let changed = false;
              const surfaces = current.surfaces.map((surface) => {
                if (surface.id !== surfaceId || surface.kind !== "agent-session") {
                  return surface;
                }
                changed = true;
                return {
                  ...surface,
                  ...(patch.title !== undefined ? { title: patch.title } : {}),
                  ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
                  ...(patch.instanceId !== undefined ? { instanceId: patch.instanceId } : {}),
                  ...(patch.model !== undefined ? { model: patch.model } : {}),
                  ...(patch.environmentId !== undefined
                    ? { environmentId: patch.environmentId }
                    : {}),
                  ...(patch.threadId !== undefined ? { threadId: patch.threadId } : {}),
                };
              });
              return changed ? { ...current, surfaces } : current;
            },
            false,
            false,
          ),
        ),
      openAgentAux: (ref, input, automatic = false) =>
        set((state) =>
          (automatic ? automaticUpdate : userAction)(state, scopedThreadKey(ref), (current) => {
            const nextSurface: AgentAuxSurface = {
              id: "agent-aux",
              kind: "agent-aux",
              title: input.title.trim() || m(msg("Agent collaboration")),
              auxKind: input.auxKind,
              ...(input.provider !== undefined ? { provider: input.provider } : {}),
              ...(input.providerBrand !== undefined ? { providerBrand: input.providerBrand } : {}),
              ...(input.activeCount !== undefined ? { activeCount: input.activeCount } : {}),
            };
            const exists = current.surfaces.some((entry) => entry.id === "agent-aux");
            const { agentAuxUserClosed: _cleared, ...restCurrent } = current;
            return {
              ...restCurrent,
              isOpen: true,
              activeSurfaceId: "agent-aux",
              surfaces: exists
                ? current.surfaces.map((entry) => (entry.id === "agent-aux" ? nextSurface : entry))
                : [...current.surfaces, nextSurface],
            };
          }),
        ),
      updateAgentAux: (ref, patch) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface): surface is AgentAuxSurface =>
              surface.id === "agent-aux" && surface.kind === "agent-aux",
          );
          if (!existing) return state;
          const nextTitle =
            patch.title !== undefined ? patch.title.trim() || existing.title : existing.title;
          const nextAuxKind = patch.auxKind !== undefined ? patch.auxKind : existing.auxKind;
          const nextProvider = patch.provider !== undefined ? patch.provider : existing.provider;
          const nextProviderBrand =
            patch.providerBrand !== undefined ? patch.providerBrand : existing.providerBrand;
          const nextActiveCount =
            patch.activeCount !== undefined ? patch.activeCount : existing.activeCount;
          if (
            nextTitle === existing.title &&
            nextAuxKind === existing.auxKind &&
            nextProvider === existing.provider &&
            nextProviderBrand === existing.providerBrand &&
            nextActiveCount === existing.activeCount
          ) {
            return state;
          }
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === "agent-aux" && surface.kind === "agent-aux"
                ? {
                    ...surface,
                    title: nextTitle,
                    auxKind: nextAuxKind,
                    ...(nextProvider !== undefined ? { provider: nextProvider } : {}),
                    ...(nextProviderBrand !== undefined
                      ? { providerBrand: nextProviderBrand }
                      : {}),
                    ...(nextActiveCount !== undefined ? { activeCount: nextActiveCount } : {}),
                  }
                : surface,
            ),
          }));
        }),
      openDevice: (ref, target, automatic = false) =>
        set((state) =>
          (automatic ? automaticUpdate : userAction)(state, scopedThreadKey(ref), (current) => {
            const id =
              `device:${encodeURIComponent(target.hostId)}:${encodeURIComponent(target.deviceId)}` as const;
            if (automatic && current.dismissedDeviceSurfaceIds?.includes(id)) return current;
            const surface: RightPanelSurface = { id, kind: "device", target };
            const existing = current.surfaces.find((entry) => entry.id === id);
            const surfaces = existing
              ? current.surfaces.filter((entry) => entry.id !== "device")
              : current.surfaces.map((entry) => (entry.id === "device" ? surface : entry));
            return upsertSurface(
              {
                ...current,
                surfaces,
                dismissedDeviceSurfaceIds: (current.dismissedDeviceSurfaceIds ?? []).filter(
                  (entry) => entry !== id,
                ),
              },
              existing ?? surface,
            );
          }),
        ),
      openDevicePicker: (ref, automatic = false) =>
        set((state) =>
          (automatic ? automaticUpdate : userAction)(state, scopedThreadKey(ref), (current) => {
            const existing = current.surfaces.find((entry) => entry.kind === "device");
            return upsertSurface(current, existing ?? singletonSurface("device"));
          }),
        ),
      openThread: (ref, threadId) =>
        set((state) =>
          rightPanelHostRef(ref).threadId === threadId
            ? state
            : userAction(state, scopedThreadKey(ref), (current) => {
                const withoutEmptySideChat = current.surfaces.filter(
                  (surface) => surface.kind !== "side-chat-empty",
                );
                return upsertSurface(
                  { ...current, surfaces: withoutEmptySideChat },
                  threadSurface(threadId),
                );
              }),
        ),
      openLinkedThread: (ref, target) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = linkedThreadSurface(target);
            const next = upsertSurface(current, surface);
            return {
              ...next,
              surfaces: next.surfaces.map((entry) =>
                entry.id === surface.id && entry.kind === "linked-thread"
                  ? { ...surface, title: surface.title ?? entry.title }
                  : entry,
              ),
            };
          }),
        ),
      setLinkedThreadTitle: (ref, surfaceId, title) =>
        set((state) => {
          const threadKey = scopedThreadKey(rightPanelHostRef(ref));
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface) => surface.id === surfaceId,
          );
          if (existing?.kind !== "linked-thread" || existing.title === title) return state;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId && surface.kind === "linked-thread"
                ? { ...surface, title }
                : surface,
            ),
          }));
        }),
      renameDevice: (ref, surfaceId, title) =>
        set((state) =>
          userAction(
            state,
            scopedThreadKey(ref),
            (current) => ({
              ...current,
              surfaces: current.surfaces.map((surface) =>
                surface.id === surfaceId && surface.kind === "device"
                  ? {
                      ...surface,
                      title:
                        title.trim() ||
                        surface.target?.name ||
                        m(msg("Device", { $context: "a simulator or emulator" })),
                    }
                  : surface,
              ),
            }),
            false,
            false,
          ),
        ),
      openBrowser: (ref, tabId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = browserSurface(tabId);
            const withoutPlaceholder = tabId
              ? current.surfaces.filter((entry) => entry.id !== "browser:new")
              : current.surfaces;
            return upsertSurface({ ...current, surfaces: withoutPlaceholder }, surface);
          }),
        ),
      openPullRequest: (ref, target) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = pullRequestSurface(target);
            const withoutEmptyPullRequest = current.surfaces.filter(
              (entry) => entry.kind !== "pull-request-empty",
            );
            const next = upsertSurface({ ...current, surfaces: withoutEmptyPullRequest }, surface);
            const { url, revealUrl } = target;
            if (!url && !revealUrl) return next;
            return {
              ...next,
              surfaces: next.surfaces.map((entry) => {
                if (entry.id !== surface.id || entry.kind !== "pull-request") return entry;
                const { revealUrl: _previous, ...rest } = entry;
                return { ...rest, ...surface, ...(revealUrl ? { revealUrl } : {}) };
              }),
            };
          }),
        ),
      openIssue: (ref, target) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const surface = issueSurface(target);
            const next = upsertSurface(current, surface);
            return target.url
              ? {
                  ...next,
                  surfaces: next.surfaces.map((entry) =>
                    entry.id === surface.id ? surface : entry,
                  ),
                }
              : next;
          }),
        ),
      setPullRequestDetailTab: (ref, surfaceId, detailTab) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface) => surface.id === surfaceId,
          );
          if (existing?.kind !== "pull-request" || (existing.detailTab ?? "summary") === detailTab)
            return state;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId && surface.kind === "pull-request"
                ? { ...surface, detailTab }
                : surface,
            ),
          }));
        }),
      settlePullRequestReveal: (ref, surfaceId, revealUrl) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          const existing = state.byThreadKey[threadKey]?.surfaces.find(
            (surface) => surface.id === surfaceId,
          );
          if (existing?.kind !== "pull-request" || existing.revealUrl !== revealUrl) return state;
          return automaticUpdate(state, threadKey, (current) => ({
            ...current,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId ? withoutReveal(surface) : surface,
            ),
          }));
        }),
      openFile: (ref, requestedPath, line) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            if (requestedPath === ".") {
              return upsertSurface(current, singletonSurface("files"));
            }
            const relativePath = /^[A-Za-z]:\/+$/.test(requestedPath)
              ? requestedPath
              : requestedPath.replace(/\/+$/, "") || requestedPath;
            const withoutStandaloneExplorer = current.surfaces.filter(
              (surface) => surface.kind !== "files",
            );
            const surfaceId = `file:${relativePath}` as const;
            const existing = withoutStandaloneExplorer.find(
              (surface): surface is Extract<RightPanelSurface, { kind: "file" }> =>
                surface.id === surfaceId && surface.kind === "file",
            );
            const surface = fileSurface(
              relativePath,
              normalizeRevealLine(line),
              (existing?.revealRequestId ?? 0) + 1,
            );
            return {
              ...current,
              isOpen: true,
              activeSurfaceId: surface.id,
              surfaces: existing
                ? withoutStandaloneExplorer.map((entry) =>
                    entry.id === surface.id ? surface : entry,
                  )
                : [...withoutStandaloneExplorer, surface],
            };
          }),
        ),
      navigateFolder: (ref, surfaceId, relativePath, folderTrail, keepSource = false) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0) return current;
            const trail = folderTrail === relativePath ? {} : { folderTrail };
            const target: RightPanelSurface =
              relativePath === ""
                ? { ...singletonSurface("files"), ...trail }
                : { ...fileSurface(relativePath, null, 1), ...trail };
            const source = current.surfaces[index]!;
            const existing = current.surfaces.some(
              (surface, i) => i !== index && surface.id === target.id,
            );
            const surfaces = current.surfaces.flatMap((surface, i) => {
              if (i === index) {
                const kept = keepSource ? [source] : [];
                return existing ? kept : [...kept, target];
              }
              return !existing && target.kind === "file" && surface.kind === "files"
                ? []
                : [surface];
            });
            return { ...current, isOpen: true, activeSurfaceId: target.id, surfaces };
          }),
        ),
      openAttachment: (ref, attachment) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const withoutStandaloneExplorer = current.surfaces.filter(
              (surface) => surface.kind !== "files",
            );
            return upsertSurface(
              { ...current, surfaces: withoutStandaloneExplorer },
              attachmentSurface(attachment),
            );
          }),
        ),
      openTerminal: (ref, terminalId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            upsertSurface(current, terminalSurface(terminalId)),
          ),
        ),
      splitTerminal: (ref, surfaceId, terminalId, direction = "horizontal") =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => ({
            ...current,
            isOpen: true,
            activeSurfaceId: surfaceId,
            surfaces: current.surfaces.map((surface) => {
              if (surface.id !== surfaceId || surface.kind !== "terminal") return surface;
              const { splitDirection: _splitDirection, ...baseSurface } = surface;
              return {
                ...baseSurface,
                terminalIds: surface.terminalIds.includes(terminalId)
                  ? surface.terminalIds
                  : [...surface.terminalIds, terminalId],
                activeTerminalId: terminalId,
                ...(direction === "vertical" ? { splitDirection: "vertical" as const } : {}),
              };
            }),
          })),
        ),
      activateTerminal: (ref, surfaceId, terminalId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => ({
            ...current,
            activeSurfaceId: surfaceId,
            surfaces: current.surfaces.map((surface) =>
              surface.id === surfaceId &&
              surface.kind === "terminal" &&
              surface.terminalIds.includes(terminalId)
                ? { ...surface, activeTerminalId: terminalId }
                : surface,
            ),
          })),
        ),
      closeTerminal: (ref, surfaceId, terminalId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            const surface = current.surfaces.find(
              (entry) => entry.id === surfaceId && entry.kind === "terminal",
            );
            if (!surface || surface.kind !== "terminal") return current;
            const terminalIds = surface.terminalIds.filter((id) => id !== terminalId);
            if (terminalIds.length === 0) {
              const index = current.surfaces.findIndex((entry) => entry.id === surfaceId);
              const surfaces = current.surfaces.filter((entry) => entry.id !== surfaceId);
              const fallback = surfaces[Math.min(index, surfaces.length - 1)] ?? null;
              return {
                ...current,
                isOpen: surfaces.length > 0 && current.isOpen,
                surfaces,
                activeSurfaceId:
                  current.activeSurfaceId === surfaceId
                    ? (fallback?.id ?? null)
                    : current.activeSurfaceId,
              };
            }
            return {
              ...current,
              surfaces: current.surfaces.map((entry) =>
                entry.id === surfaceId && entry.kind === "terminal"
                  ? {
                      ...entry,
                      terminalIds,
                      activeTerminalId:
                        entry.activeTerminalId === terminalId
                          ? (terminalIds.at(-1) ?? terminalIds[0]!)
                          : entry.activeTerminalId,
                    }
                  : entry,
              ),
            };
          }),
        ),
      activateSurface: (ref, surfaceId) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => activated(current, surfaceId)),
        ),
      revealSurface: (ref, surfaceId) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => activated(current, surfaceId)),
        ),
      closeSurface: (ref, surfaceId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0) return current;
            const surfaces = current.surfaces.filter((surface) => surface.id !== surfaceId);
            const next = {
              ...current,
              isOpen: surfaces.length > 0 && current.isOpen,
              surfaces,
            };
            if (current.activeSurfaceId !== surfaceId) {
              return next;
            }
            const fallback = surfaces[Math.min(index, surfaces.length - 1)] ?? null;
            return {
              ...next,
              activeSurfaceId: fallback?.id ?? null,
            };
          }),
        ),
      closeOtherSurfaces: (ref, surfaceId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            const surface = current.surfaces.find((entry) => entry.id === surfaceId);
            if (!surface || current.surfaces.length === 1) return current;
            return {
              ...current,
              isOpen: true,
              surfaces: [surface],
              activeSurfaceId: surface.id,
            };
          }),
        ),
      closeSurfacesToRight: (ref, surfaceId) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) => {
            const index = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (index < 0 || index === current.surfaces.length - 1) return current;
            const surfaces = current.surfaces.slice(0, index + 1);
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            return {
              ...current,
              surfaces,
              activeSurfaceId: activeStillExists ? current.activeSurfaceId : surfaceId,
            };
          }),
        ),
      closeAllSurfaces: (ref) =>
        set((state) =>
          closeAction(state, scopedThreadKey(ref), (current) =>
            current.surfaces.length === 0
              ? current
              : { ...current, isOpen: false, surfaces: [], activeSurfaceId: null },
          ),
        ),
      moveSurface: (ref, surfaceId, toIndex) =>
        set((state) =>
          updateThread(state, scopedThreadKey(ref), (current) => {
            const fromIndex = current.surfaces.findIndex((surface) => surface.id === surfaceId);
            if (fromIndex < 0 || fromIndex === toIndex) return current;
            const surfaces = [...current.surfaces];
            surfaces.splice(toIndex, 0, ...surfaces.splice(fromIndex, 1));
            return { ...current, surfaces };
          }),
        ),
      reconcileBrowserSurfaces: (ref, tabIds, hiddenTabIds) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            const validIds = new Set(tabIds.map((tabId) => `browser:${tabId}`));
            const kept = current.surfaces.filter(
              (surface) =>
                surface.kind !== "preview" ||
                (surface.id !== "browser:new" && validIds.has(surface.id)),
            );
            const knownIds = new Set(kept.map((surface) => surface.id));
            const added = tabIds
              .filter((tabId) => !knownIds.has(`browser:${tabId}`) && !hiddenTabIds?.has(tabId))
              .map((tabId) => browserSurface(tabId));
            const surfaces = [...kept, ...added];
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            const fallbackBrowser = surfaces.find((surface) => surface.kind === "preview");
            const closedLastSessionTab =
              surfaces.length === 0 &&
              current.surfaces.some((surface) => surface.kind === "preview" && surface.resourceId);
            return {
              ...current,
              isOpen: closedLastSessionTab ? false : current.isOpen,
              surfaces,
              activeSurfaceId: activeStillExists
                ? current.activeSurfaceId
                : (fallbackBrowser?.id ?? surfaces[0]?.id ?? null),
            };
          }),
        ),
      reconcileFileSurfaces: (ref, workspaceAvailable) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            if (workspaceAvailable) return current;
            const surfaces = current.surfaces.filter(
              (surface) =>
                surface.kind !== "files" &&
                (surface.kind !== "file" || surface.attachment !== undefined),
            );
            if (surfaces.length === current.surfaces.length) return current;
            const activeStillExists = surfaces.some(
              (surface) => surface.id === current.activeSurfaceId,
            );
            return {
              ...current,
              isOpen: surfaces.length > 0 ? current.isOpen : false,
              surfaces,
              activeSurfaceId: activeStillExists
                ? current.activeSurfaceId
                : (surfaces.at(-1)?.id ?? null),
            };
          }),
        ),
      show: (ref) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            current.isOpen ? current : { ...current, isOpen: true },
          ),
        ),
      close: (ref) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) =>
            current.isOpen ? { ...current, isOpen: false } : current,
          ),
        ),
      setMaximized: (ref, maximized) =>
        set((state) =>
          automaticUpdate(state, scopedThreadKey(ref), (current) => {
            if ((current.maximized ?? false) === maximized) return current;
            const { maximized: _maximized, ...rest } = current;
            return maximized ? { ...rest, maximized: true } : rest;
          }),
        ),
      toggleVisibility: (ref) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => ({
            ...current,
            isOpen: !current.isOpen,
          })),
        ),
      toggle: (ref, kind) =>
        set((state) =>
          userAction(state, scopedThreadKey(ref), (current) => {
            const active = current.surfaces.find(
              (surface) => surface.id === current.activeSurfaceId,
            );
            if (current.isOpen && active?.kind === kind) {
              return { ...current, isOpen: false };
            }
            if (kind === "preview") {
              const existing = current.surfaces.find((surface) => surface.kind === "preview");
              return upsertSurface(current, existing ?? browserSurface(null));
            }
            return upsertSurface(current, singletonSurface(kind));
          }),
        ),
      setThreadPanelOpen: (ref, presentation, open) =>
        set((state) => ({
          threadPanelVisibilityByThreadKey: updateThreadPanelVisibilityMap(
            state.threadPanelVisibilityByThreadKey,
            scopedThreadKey(ref),
            (visibility) => {
              const key = presentation === "inline" ? "inlineOpen" : "popoverOpen";
              return visibility[key] === open ? visibility : { ...visibility, [key]: open };
            },
          ),
        })),
      toggleThreadPanel: (ref, presentation) =>
        set((state) => ({
          threadPanelVisibilityByThreadKey: updateThreadPanelVisibilityMap(
            state.threadPanelVisibilityByThreadKey,
            scopedThreadKey(ref),
            (visibility) =>
              presentation === "inline"
                ? { ...visibility, inlineOpen: !visibility.inlineOpen }
                : { ...visibility, popoverOpen: !visibility.popoverOpen },
          ),
        })),
      removeThread: (ref) =>
        set((state) => {
          const threadKey = scopedThreadKey(ref);
          if (
            !(threadKey in state.byThreadKey) &&
            !(threadKey in state.threadPanelVisibilityByThreadKey) &&
            !(threadKey in state.userActionRevisionByThreadKey) &&
            !(threadKey in state.closeRevisionByThreadKey) &&
            !(threadKey in state.knownAgentAuxEntityIdsByThreadKey)
          ) {
            return state;
          }
          const { [threadKey]: _removed, ...byThreadKey } = state.byThreadKey;
          const { [threadKey]: _visibility, ...threadPanelVisibilityByThreadKey } =
            state.threadPanelVisibilityByThreadKey;
          const { [threadKey]: _revision, ...userActionRevisionByThreadKey } =
            state.userActionRevisionByThreadKey;
          const { [threadKey]: _closeRevision, ...closeRevisionByThreadKey } =
            state.closeRevisionByThreadKey;
          const { [threadKey]: _knownAux, ...knownAgentAuxEntityIdsByThreadKey } =
            state.knownAgentAuxEntityIdsByThreadKey;
          return {
            byThreadKey,
            threadPanelVisibilityByThreadKey,
            userActionRevisionByThreadKey,
            closeRevisionByThreadKey,
            knownAgentAuxEntityIdsByThreadKey,
          };
        }),
      clearEnvironment: (environmentId) => {
        for (const [guestKey, hostRef] of panelHosts.entries()) {
          if (
            scopedKeyBelongsToEnvironment(guestKey, environmentId) ||
            hostRef.environmentId === environmentId
          ) {
            panelHosts.delete(guestKey);
          }
        }
        set((state) => {
          const byThreadKey = filterRecordExcludingEnvironment(state.byThreadKey, environmentId);
          const threadPanelVisibilityByThreadKey = filterRecordExcludingEnvironment(
            state.threadPanelVisibilityByThreadKey,
            environmentId,
          );
          const userActionRevisionByThreadKey = filterRecordExcludingEnvironment(
            state.userActionRevisionByThreadKey,
            environmentId,
          );
          const closeRevisionByThreadKey = filterRecordExcludingEnvironment(
            state.closeRevisionByThreadKey,
            environmentId,
          );
          const knownAgentAuxEntityIdsByThreadKey = filterRecordExcludingEnvironment(
            state.knownAgentAuxEntityIdsByThreadKey,
            environmentId,
          );
          const pendingMaximizeThreadKey =
            state.pendingMaximizeThreadKey &&
            scopedKeyBelongsToEnvironment(state.pendingMaximizeThreadKey, environmentId)
              ? null
              : state.pendingMaximizeThreadKey;
          if (
            byThreadKey === state.byThreadKey &&
            threadPanelVisibilityByThreadKey === state.threadPanelVisibilityByThreadKey &&
            userActionRevisionByThreadKey === state.userActionRevisionByThreadKey &&
            closeRevisionByThreadKey === state.closeRevisionByThreadKey &&
            knownAgentAuxEntityIdsByThreadKey === state.knownAgentAuxEntityIdsByThreadKey &&
            pendingMaximizeThreadKey === state.pendingMaximizeThreadKey
          ) {
            return state;
          }
          return {
            byThreadKey,
            threadPanelVisibilityByThreadKey,
            userActionRevisionByThreadKey,
            closeRevisionByThreadKey,
            knownAgentAuxEntityIdsByThreadKey,
            pendingMaximizeThreadKey,
          };
        });
        rightPanelDebouncedStorage.flush();
      },
      activityBarOrder: loadRightPanelActivityOrder(),
      reorderActivityBar: (fromId, toId) =>
        set((state) => {
          const next = reorderRightPanelActivityItems(state.activityBarOrder, fromId, toId);
          saveRightPanelActivityOrder(next);
          return { activityBarOrder: next };
        }),
      resetActivityBarOrder: () =>
        set(() => {
          const next = [...DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER];
          saveRightPanelActivityOrder(next);
          return { activityBarOrder: next };
        }),
    }),
    {
      name: RIGHT_PANEL_STORAGE_KEY,
      version: RIGHT_PANEL_STORAGE_VERSION,
      storage: createJSONStorage(() => toZustandStateStorage(rightPanelDebouncedStorage)),
      partialize: (state) => ({
        byThreadKey: pruneRightPanelThreadsLru(
          Object.fromEntries(
            Object.entries(state.byThreadKey).flatMap(([threadKey, threadState]) =>
              isPullRequestsPanelKey(threadKey)
                ? []
                : [
                    [
                      threadKey,
                      { ...threadState, surfaces: threadState.surfaces.map(withoutReveal) },
                    ],
                  ],
            ),
          ),
          RIGHT_PANEL_MAX_PERSISTED_THREADS,
        ),
        threadPanelVisibilityByThreadKey: pruneRightPanelThreadsLru(
          Object.fromEntries(
            Object.entries(state.threadPanelVisibilityByThreadKey).flatMap(
              ([threadKey, visibility]) =>
                visibility.inlineOpen
                  ? []
                  : [[threadKey, { inlineOpen: false, popoverOpen: false }]],
            ),
          ),
          RIGHT_PANEL_MAX_PERSISTED_THREADS,
        ),
      }),
      migrate: migratePersistedRightPanelState,
    },
  ),
);

useRightPanelStore.subscribe((next, previous) => {
  if (next.closeRevisionByThreadKey === previous.closeRevisionByThreadKey) return;
  for (const [threadKey, revision] of Object.entries(next.closeRevisionByThreadKey)) {
    if (revision === previous.closeRevisionByThreadKey[threadKey]) continue;
    const threadRef = parseScopedThreadKey(threadKey);
    if (!threadRef) continue;
    const before = previous.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
    const after = next.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
    const removed = before.surfaces.filter(
      (surface) => !after.surfaces.some((entry) => entry.id === surface.id),
    );
    const closedInOrder = [
      ...removed.filter((surface) => surface.id !== before.activeSurfaceId),
      ...removed.filter((surface) => surface.id === before.activeSurfaceId),
    ];
    for (const surface of closedInOrder.map(withoutReveal)) {
      if (
        surface.kind === "terminal" ||
        surface.kind === "agent-session" ||
        surface.kind === "agent-aux" ||
        surface.kind === "pull-request-empty" ||
        surface.kind === "side-chat-empty" ||
        (surface.kind === "preview" && surface.resourceId !== null)
      )
        continue;
      emitClosedPanelSurface({ threadRef, surface });
    }
  }
});

subscribeStorageKey(RIGHT_PANEL_STORAGE_KEY, () => {
  void useRightPanelStore.persist.rehydrate();
});

export function clearRightPanelEnvironment(environmentId: EnvironmentId): void {
  useRightPanelStore.getState().clearEnvironment(environmentId);
}

registerEnvironmentDataCleaner("rightPanelStore", clearRightPanelEnvironment);
