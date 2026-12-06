import { scopeThreadRef } from "@prismux/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@prismux/core-contracts";

import { composerDraftHasUserContent, type DraftId } from "../../composerDraftStore";
export {
  isEphemeralDraftAwaitingConversation,
  isIsolatedEphemeralDraftSession,
  shouldPersistStickyModelForTarget,
} from "../../lib/ephemeralDraftIsolation";
import {
  findFirstLeafPaneId,
  isEphemeralDraftTab,
  isUnusedDraftTab,
  listLeafPaneIds,
  type WorkspaceDraftStateLookup,
  type WorkspaceTab,
  type WorkspaceTabsStateData,
} from "./workspaceTabsStore";

export interface StartupTabRestoreInput {
  readonly tabsState: Pick<
    WorkspaceTabsStateData,
    "layout" | "panes" | "tabs" | "primaryPaneId" | "focusedPaneId"
  >;
  readonly draftLookup: WorkspaceDraftStateLookup;
  /** Live non-deleted, non-hidden thread keys formatted as `${environmentId}:${threadId}`. */
  readonly liveThreadKeys: ReadonlySet<string>;
  /** Environments whose live thread list is authoritative (so missing threads are confirmed dead). */
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** Whether all enabled environments have settled their initial bootstrap attempt. */
  readonly allBootstrapped: boolean;
  /** Optional direct shell existence check (covers threads not yet in visible list, e.g. quiet shells). */
  readonly hasLiveThreadShell?: (ref: ScopedThreadRef) => boolean;
}

export type StartupWorkspaceRestorePlan =
  | {
      readonly kind: "wait";
      readonly deadThreadTabIds: ReadonlyArray<string>;
      readonly staleDraftTabIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "fresh-landing";
      readonly deadThreadTabIds: ReadonlyArray<string>;
      readonly staleDraftTabIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "restore-thread";
      readonly threadRef: ScopedThreadRef;
      readonly targetTabId: string;
      readonly promoteDraftId?: DraftId | undefined;
      readonly preserveToolTabId?: string | undefined;
      readonly deadThreadTabIds: ReadonlyArray<string>;
      readonly staleDraftTabIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "restore-draft";
      readonly draftId: DraftId;
      readonly targetTabId: string;
      readonly deadThreadTabIds: ReadonlyArray<string>;
      readonly staleDraftTabIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "restore-standalone-tool";
      readonly targetTabId: string;
      readonly deadThreadTabIds: ReadonlyArray<string>;
      readonly staleDraftTabIds: ReadonlyArray<string>;
    };

let pendingStartupPreservedToolTabId: string | null = null;

/**
 * Records a restored tool tab ID in the primary pane whose active state must NOT be stolen
 * by `WorkspaceSplitContainer`'s very first route sync for its backing host thread.
 */
export function markStartupPreservedToolTabId(tabId: string | null): void {
  pendingStartupPreservedToolTabId = tabId;
}

/**
 * Consumes the one-shot startup tool tab preservation marker when the primary pane's current
 * active tab still matches it.
 */
export function consumeStartupPreservedToolTabId(activeTabId: string | null): boolean {
  if (!pendingStartupPreservedToolTabId) return false;
  const matched = activeTabId !== null && pendingStartupPreservedToolTabId === activeTabId;
  pendingStartupPreservedToolTabId = null;
  return matched;
}

export function peekStartupPreservedToolTabId(): string | null {
  return pendingStartupPreservedToolTabId;
}

function threadKeyOf(ref: ScopedThreadRef): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

function isThreadKnownLive(
  ref: ScopedThreadRef,
  liveThreadKeys: ReadonlySet<string>,
  hasLiveThreadShell?: (ref: ScopedThreadRef) => boolean,
): boolean {
  if (liveThreadKeys.has(threadKeyOf(ref))) return true;
  return hasLiveThreadShell?.(ref) === true;
}

function isThreadConfirmedDead(
  ref: ScopedThreadRef,
  liveThreadKeys: ReadonlySet<string>,
  liveEnvironmentIds: ReadonlySet<EnvironmentId>,
  hasLiveThreadShell?: (ref: ScopedThreadRef) => boolean,
): boolean {
  if (isThreadKnownLive(ref, liveThreadKeys, hasLiveThreadShell)) {
    return false;
  }
  // Only declare a thread missing when its owning environment has an authoritative live snapshot;
  // offline / disconnected remote environments keep their tabs intact.
  return liveEnvironmentIds.has(ref.environmentId);
}

function isTabStaleOnStartup(tab: WorkspaceTab, draftLookup: WorkspaceDraftStateLookup): boolean {
  if (tab.kind === "agent") {
    return !tab.threadId && !tab.draftId;
  }
  if (tab.kind !== "draft") {
    return false;
  }
  if (isEphemeralDraftTab(tab, draftLookup)) {
    return true;
  }
  if (!tab.draftId) {
    return true;
  }
  const promoted =
    draftLookup.getPromotedDraftRedirect?.(tab.draftId) ??
    draftLookup.getDraftSession(tab.draftId)?.promotedTo ??
    null;
  if (promoted) {
    return false;
  }
  const session = draftLookup.getDraftSession(tab.draftId);
  if (!session) {
    // Draft session did not survive reload (e.g. had no user content).
    return true;
  }
  // Unpinned empty drafts that never produced user input or a conversation are not restored as historical tabs.
  return !tab.pinned && isUnusedDraftTab(tab, draftLookup);
}

/**
 * Fast check used on startup to determine whether the persisted workspace contains any non-stale
 * historical tabs that could be restored instead of opening a fresh blank landing screen.
 */
export function hasPersistedHistoricalTabs(
  tabsState: Pick<WorkspaceTabsStateData, "layout" | "panes" | "tabs" | "primaryPaneId">,
  draftLookup: WorkspaceDraftStateLookup,
): boolean {
  for (const paneId of listLeafPaneIds(tabsState.layout)) {
    const pane = tabsState.panes[paneId];
    if (!pane) continue;
    for (const tabId of pane.tabIds) {
      const tab = tabsState.tabs[tabId];
      if (tab && !isTabStaleOnStartup(tab, draftLookup)) {
        return true;
      }
    }
  }
  return false;
}

function pickPaneCandidateTabs(
  tabsState: Pick<WorkspaceTabsStateData, "layout" | "panes" | "tabs" | "primaryPaneId">,
  excludedTabIds: ReadonlySet<string>,
): ReadonlyArray<WorkspaceTab> {
  const leafIds = listLeafPaneIds(tabsState.layout);
  const primaryPaneId = tabsState.panes[tabsState.primaryPaneId]
    ? tabsState.primaryPaneId
    : findFirstLeafPaneId(tabsState.layout);
  const orderedPaneIds = [primaryPaneId, ...leafIds.filter((id) => id !== primaryPaneId)];

  const result: WorkspaceTab[] = [];
  for (const paneId of orderedPaneIds) {
    const pane = tabsState.panes[paneId];
    if (!pane) continue;
    const survivingIds = pane.tabIds.filter(
      (id) => !excludedTabIds.has(id) && Boolean(tabsState.tabs[id]),
    );
    if (survivingIds.length === 0) continue;
    if (pane.activeTabId && survivingIds.includes(pane.activeTabId)) {
      const active = tabsState.tabs[pane.activeTabId];
      if (active) result.push(active);
    }
    const rest = survivingIds
      .filter((id) => id !== pane.activeTabId)
      .map((id) => tabsState.tabs[id]!)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    result.push(...rest);
  }
  return result;
}

/**
 * Resolves startup landing on `/`: restores unclosed historical tabs (pruning confirmed-dead
 * live threads and stale empty drafts) or falls back to `fresh-landing` when none remain.
 */
export function resolveStartupWorkspaceRestorePlan(
  input: StartupTabRestoreInput,
): StartupWorkspaceRestorePlan {
  const { tabsState, draftLookup, liveThreadKeys, liveEnvironmentIds, allBootstrapped } = input;
  const deadThreadTabIds: string[] = [];
  const staleDraftTabIds: string[] = [];

  for (const paneId of listLeafPaneIds(tabsState.layout)) {
    const pane = tabsState.panes[paneId];
    if (!pane) continue;
    for (const tabId of pane.tabIds) {
      const tab = tabsState.tabs[tabId];
      if (!tab) continue;
      if (isTabStaleOnStartup(tab, draftLookup)) {
        staleDraftTabIds.push(tabId);
        continue;
      }
      if (tab.kind === "thread" && tab.environmentId && tab.threadId) {
        const ref = scopeThreadRef(tab.environmentId, tab.threadId);
        if (
          isThreadConfirmedDead(ref, liveThreadKeys, liveEnvironmentIds, input.hasLiveThreadShell)
        ) {
          deadThreadTabIds.push(tabId);
        }
      } else if (tab.kind === "draft" && tab.draftId) {
        const promoted =
          draftLookup.getPromotedDraftRedirect?.(tab.draftId) ??
          draftLookup.getDraftSession(tab.draftId)?.promotedTo ??
          null;
        if (
          promoted &&
          isThreadConfirmedDead(
            promoted,
            liveThreadKeys,
            liveEnvironmentIds,
            input.hasLiveThreadShell,
          )
        ) {
          deadThreadTabIds.push(tabId);
        }
      }
    }
  }

  const excluded = new Set([...deadThreadTabIds, ...staleDraftTabIds]);
  const candidates = pickPaneCandidateTabs(tabsState, excluded);
  if (candidates.length === 0) {
    return {
      kind: "fresh-landing",
      deadThreadTabIds,
      staleDraftTabIds,
    };
  }

  const primaryCandidate = candidates[0]!;

  if (
    primaryCandidate.kind === "thread" &&
    primaryCandidate.environmentId &&
    primaryCandidate.threadId
  ) {
    const ref = scopeThreadRef(primaryCandidate.environmentId, primaryCandidate.threadId);
    const knownLive = isThreadKnownLive(ref, liveThreadKeys, input.hasLiveThreadShell);
    if (!knownLive && !allBootstrapped) {
      return { kind: "wait", deadThreadTabIds, staleDraftTabIds };
    }
    return {
      kind: "restore-thread",
      threadRef: ref,
      targetTabId: primaryCandidate.id,
      deadThreadTabIds,
      staleDraftTabIds,
    };
  }

  if (primaryCandidate.kind === "draft" && primaryCandidate.draftId) {
    const promoted =
      draftLookup.getPromotedDraftRedirect?.(primaryCandidate.draftId) ??
      draftLookup.getDraftSession(primaryCandidate.draftId)?.promotedTo ??
      null;
    if (promoted) {
      const knownLive = isThreadKnownLive(promoted, liveThreadKeys, input.hasLiveThreadShell);
      if (!knownLive && !allBootstrapped) {
        return { kind: "wait", deadThreadTabIds, staleDraftTabIds };
      }
      return {
        kind: "restore-thread",
        threadRef: promoted,
        targetTabId: primaryCandidate.id,
        promoteDraftId: primaryCandidate.draftId,
        deadThreadTabIds,
        staleDraftTabIds,
      };
    }
    return {
      kind: "restore-draft",
      draftId: primaryCandidate.draftId,
      targetTabId: primaryCandidate.id,
      deadThreadTabIds,
      staleDraftTabIds,
    };
  }

  // Tool tab (terminal / diff / browser / simulator / files / related / device / side-chat):
  // Find a live backing thread so the route hydrates its workspace context while keeping the
  // user's exact pre-close tool tab active in the primary pane.
  const explicitHostRef =
    primaryCandidate.hostThreadRef ??
    (primaryCandidate.environmentId && primaryCandidate.threadId
      ? scopeThreadRef(primaryCandidate.environmentId, primaryCandidate.threadId)
      : null);

  if (explicitHostRef) {
    const hostKnownLive = isThreadKnownLive(
      explicitHostRef,
      liveThreadKeys,
      input.hasLiveThreadShell,
    );
    const hostConfirmedDead = isThreadConfirmedDead(
      explicitHostRef,
      liveThreadKeys,
      liveEnvironmentIds,
      input.hasLiveThreadShell,
    );
    if (!hostKnownLive && !hostConfirmedDead && !allBootstrapped) {
      return { kind: "wait", deadThreadTabIds, staleDraftTabIds };
    }
    if (!hostConfirmedDead) {
      return {
        kind: "restore-thread",
        threadRef: explicitHostRef,
        targetTabId: primaryCandidate.id,
        preserveToolTabId: primaryCandidate.id,
        deadThreadTabIds,
        staleDraftTabIds,
      };
    }
  }

  const fallbackThreadTab = candidates.find(
    (candidate) => candidate.kind === "thread" && candidate.environmentId && candidate.threadId,
  );
  if (fallbackThreadTab && fallbackThreadTab.environmentId && fallbackThreadTab.threadId) {
    const ref = scopeThreadRef(fallbackThreadTab.environmentId, fallbackThreadTab.threadId);
    if (!isThreadKnownLive(ref, liveThreadKeys, input.hasLiveThreadShell) && !allBootstrapped) {
      return { kind: "wait", deadThreadTabIds, staleDraftTabIds };
    }
    return {
      kind: "restore-thread",
      threadRef: ref,
      targetTabId: primaryCandidate.id,
      preserveToolTabId: primaryCandidate.id,
      deadThreadTabIds,
      staleDraftTabIds,
    };
  }

  return {
    kind: "restore-standalone-tool",
    targetTabId: primaryCandidate.id,
    deadThreadTabIds,
    staleDraftTabIds,
  };
}

/**
 * Helper exported for tests & diagnostics: checks whether a persisted draft has real content
 * worth restoring if it was explicitly opened as a non-ephemeral draft tab.
 */
export { composerDraftHasUserContent };
