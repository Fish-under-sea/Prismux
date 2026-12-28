import { scopedThreadKey, scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  EnvironmentId,
  PlanId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@prismux/core-contracts";
import { msg } from "gt-react";
import { m } from "../i18n/messages";
import { pruneRecordByLru } from "../lib/storageFacade";
import { decodeLinkedThreadSurface } from "../linkedThreadSurface";
import type { ThreadPanelPresentation } from "../rightPanelLayout";
import {
  decodeThreadSurface,
  RIGHT_PANEL_KINDS,
  type PullRequestDetailTab,
  type RightPanelKind,
  type RightPanelSurface,
} from "../rightPanelSurface";
import type { ChatFileAttachment } from "../types";

export const RIGHT_PANEL_STORAGE_KEY = "prismux:right-panel-state:v2";
export const RIGHT_PANEL_STORAGE_VERSION = 17;
export const RIGHT_PANEL_MAX_PERSISTED_THREADS = 100;
export const MAX_DISMISSED_AGENT_AUX_ENTITY_IDS = 200;

export const PULL_REQUESTS_PANEL_REF = scopeThreadRef(
  EnvironmentId.make("pull-requests-panel"),
  ThreadId.make("pull-requests-panel"),
);

export const ISSUES_PANEL_REF = scopeThreadRef(
  EnvironmentId.make("issues-panel"),
  ThreadId.make("issues-panel"),
);

export const isPullRequestsPanelKey = (threadKey: string) =>
  threadKey.endsWith(":pull-requests-panel") || threadKey.endsWith(":issues-panel");

export interface ThreadRightPanelState {
  isOpen: boolean;
  activeSurfaceId: string | null;
  surfaces: RightPanelSurface[];
  dismissedDeviceSurfaceIds?: string[];
  dismissedAgentAuxEntityIds?: string[];
  agentAuxUserClosed?: boolean;
  autoOpenedPlanIds?: string[];
  dismissedPlanIds?: string[];
  maximized?: true;
  proactiveDiffTurnId?: RunId;
}

export interface ThreadPanelVisibility {
  inlineOpen: boolean;
  popoverOpen: boolean;
}

export interface RightPanelStoreData {
  byThreadKey: Record<string, ThreadRightPanelState>;
  threadPanelVisibilityByThreadKey: Record<string, ThreadPanelVisibility>;
}

export const EMPTY_THREAD_STATE: ThreadRightPanelState = {
  isOpen: false,
  activeSurfaceId: null,
  surfaces: [],
};

export const DEFAULT_THREAD_PANEL_VISIBILITY: ThreadPanelVisibility = {
  inlineOpen: true,
  popoverOpen: false,
};

export function mergeDismissedAgentAuxEntityIds(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
  limit = MAX_DISMISSED_AGENT_AUX_ENTITY_IDS,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const append = (list: readonly string[] | undefined) => {
    if (!list) return;
    for (const raw of list) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  append(existing);
  append(incoming);
  if (limit <= 0) return [];
  return out.length > limit ? out.slice(out.length - limit) : out;
}

export const singletonSurface = (
  kind: Exclude<
    RightPanelKind,
    "file" | "preview" | "terminal" | "pull-request" | "issue" | "thread" | "linked-thread"
  >,
): RightPanelSurface => {
  switch (kind) {
    case "session-assets":
      return { id: "session-assets", kind };
    case "plan":
      return { id: "plan", kind };
    case "diff":
      return { id: "diff", kind };
    case "files":
      return { id: "files", kind };
    case "pull-request-empty":
      return { id: "pull-request:empty", kind };
    case "pull-requests":
      return { id: "pull-requests", kind };
    case "side-chat-empty":
      return { id: "side-chat:empty", kind };
    case "device":
      return { id: "device", kind };
    case "wallpaper":
      return { id: "wallpaper", kind };
    case "agent-session":
      return {
        id: `agent-session:${Date.now().toString(36)}`,
        kind: "agent-session",
        title: "Codex",
        providerId: "codex",
      };
    case "agent-aux":
      return {
        id: "agent-aux",
        kind: "agent-aux",
        title: m(msg("Agent collaboration")),
        auxKind: "provider-subagents",
      };
  }
};

export const browserSurface = (tabId: string | null): RightPanelSurface =>
  tabId
    ? { id: `browser:${tabId}`, kind: "preview", resourceId: tabId }
    : { id: "browser:new", kind: "preview", resourceId: null };

export const fileSurface = (
  relativePath: string,
  revealLine: number | null,
  revealRequestId: number,
): RightPanelSurface => ({
  id: `file:${relativePath}`,
  kind: "file",
  relativePath,
  revealLine,
  revealRequestId,
});

export const attachmentSurface = (attachment: ChatFileAttachment): RightPanelSurface => ({
  id: `attachment:${attachment.id}`,
  kind: "file",
  relativePath: attachment.name,
  revealLine: null,
  revealRequestId: 0,
  attachment,
});

export const terminalSurface = (terminalId: string): RightPanelSurface => ({
  id: `terminal:${terminalId}`,
  kind: "terminal",
  resourceId: terminalId,
  terminalIds: [terminalId],
  activeTerminalId: terminalId,
});

export type PullRequestSurface = Extract<RightPanelSurface, { kind: "pull-request" }>;

export function pullRequestSurfaceId(target: {
  environmentId?: string;
  projectId: string;
  host?: string;
  repository: string;
  number: number;
}): PullRequestSurface["id"] {
  const scope =
    target.environmentId === undefined ? "" : `${encodeURIComponent(target.environmentId)}:`;
  const host = target.host === undefined ? "" : `${encodeURIComponent(target.host.toLowerCase())}:`;
  return `pull-request:${scope}${encodeURIComponent(target.projectId)}:${host}${encodeURIComponent(target.repository)}:${target.number}`;
}

export type IssueSurface = Extract<RightPanelSurface, { kind: "issue" }>;

export interface IssueSurfaceTarget {
  environmentId?: string;
  projectId: string;
  tracker: string;
  host?: string;
  scope: string;
  key: string;
  url?: string;
}

export function issueSurfaceId(target: Omit<IssueSurfaceTarget, "url">): IssueSurface["id"] {
  const environment =
    target.environmentId === undefined ? "" : `${encodeURIComponent(target.environmentId)}:`;
  const host = target.host === undefined ? "" : `${encodeURIComponent(target.host.toLowerCase())}:`;
  return `issue:${environment}${encodeURIComponent(target.projectId)}:${target.tracker}:${host}${encodeURIComponent(target.scope.toLowerCase())}:${encodeURIComponent(target.key)}`;
}

export function issueSurface(target: IssueSurfaceTarget): IssueSurface {
  return {
    id: issueSurfaceId(target),
    kind: "issue",
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
    projectId: target.projectId,
    tracker: target.tracker,
    ...(typeof target.host === "string" ? { host: target.host.toLowerCase() } : {}),
    scope: target.scope,
    key: target.key,
    ...(typeof target.url === "string" ? { url: target.url } : {}),
  };
}

export function pullRequestSurface(target: {
  environmentId?: string;
  projectId: string;
  host?: string;
  repository: string;
  number: number;
  url?: string;
  detailTab?: PullRequestDetailTab;
}): PullRequestSurface {
  return {
    id: pullRequestSurfaceId(target),
    kind: "pull-request",
    ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
    projectId: target.projectId,
    ...(typeof target.host === "string" ? { host: target.host.toLowerCase() } : {}),
    repository: target.repository,
    number: target.number,
    ...(typeof target.url === "string" ? { url: target.url } : {}),
    ...(target.detailTab === undefined ? {} : { detailTab: target.detailTab }),
  };
}

export const withoutReveal = (surface: RightPanelSurface): RightPanelSurface => {
  if (surface.kind !== "pull-request" || surface.revealUrl === undefined) return surface;
  const { revealUrl: _pending, ...rest } = surface;
  return rest;
};

export const upsertSurface = (
  current: ThreadRightPanelState,
  surface: RightPanelSurface,
  activate = true,
): ThreadRightPanelState => ({
  ...current,
  isOpen: true,
  surfaces: current.surfaces.some((entry) => entry.id === surface.id)
    ? current.surfaces
    : [...current.surfaces, surface],
  activeSurfaceId: activate ? surface.id : current.activeSurfaceId,
});

export const activated = (
  current: ThreadRightPanelState,
  surfaceId: string,
): ThreadRightPanelState =>
  current.surfaces.some((surface) => surface.id === surfaceId)
    ? { ...current, isOpen: true, activeSurfaceId: surfaceId }
    : current;

export function normalizeRevealLine(line: number | undefined): number | null {
  if (line === undefined || !Number.isFinite(line)) return null;
  return Math.max(1, Math.trunc(line));
}

export const updateThreadStateMap = (
  byThreadKey: Record<string, ThreadRightPanelState>,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): Record<string, ThreadRightPanelState> => {
  const current = byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const next = updater(current);
  if (
    !next.isOpen &&
    next.activeSurfaceId === null &&
    next.surfaces.length === 0 &&
    !next.dismissedDeviceSurfaceIds?.length &&
    !next.dismissedAgentAuxEntityIds?.length &&
    !next.agentAuxUserClosed &&
    !next.autoOpenedPlanIds?.length &&
    !next.dismissedPlanIds?.length &&
    next.proactiveDiffTurnId === undefined
  ) {
    if (!(threadKey in byThreadKey)) return byThreadKey;
    const { [threadKey]: _removed, ...rest } = byThreadKey;
    return rest;
  }
  if (next === current) return byThreadKey;
  // Re-insert updated key at the tail so object iteration order reflects recency for LRU pruning.
  const { [threadKey]: _previous, ...rest } = byThreadKey;
  return { ...rest, [threadKey]: next };
};

export const updateThreadPanelVisibilityMap = (
  byThreadKey: Record<string, ThreadPanelVisibility>,
  threadKey: string,
  updater: (current: ThreadPanelVisibility) => ThreadPanelVisibility,
): Record<string, ThreadPanelVisibility> => {
  const current = byThreadKey[threadKey] ?? DEFAULT_THREAD_PANEL_VISIBILITY;
  const next = updater(current);
  if (next.inlineOpen && !next.popoverOpen) {
    if (!(threadKey in byThreadKey)) return byThreadKey;
    const { [threadKey]: _removed, ...rest } = byThreadKey;
    return rest;
  }
  if (next === current) return byThreadKey;
  const { [threadKey]: _previous, ...rest } = byThreadKey;
  return { ...rest, [threadKey]: next };
};

export const updateThread = (
  state: RightPanelStoreData,
  threadKey: string,
  updater: (current: ThreadRightPanelState) => ThreadRightPanelState,
): RightPanelStoreData => {
  const current = state.byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  const byThreadKey = updateThreadStateMap(state.byThreadKey, threadKey, updater);
  const next = byThreadKey[threadKey] ?? EMPTY_THREAD_STATE;
  let threadPanelVisibilityByThreadKey = state.threadPanelVisibilityByThreadKey;

  if (!current.isOpen && next.isOpen) {
    threadPanelVisibilityByThreadKey = updateThreadPanelVisibilityMap(
      threadPanelVisibilityByThreadKey,
      threadKey,
      (visibility) => (visibility.popoverOpen ? { ...visibility, popoverOpen: false } : visibility),
    );
  } else if (current.isOpen && !next.isOpen) {
    threadPanelVisibilityByThreadKey = updateThreadPanelVisibilityMap(
      threadPanelVisibilityByThreadKey,
      threadKey,
      (visibility) =>
        visibility.popoverOpen && !visibility.inlineOpen
          ? { ...visibility, inlineOpen: true }
          : visibility,
    );
  }

  return { byThreadKey, threadPanelVisibilityByThreadKey };
};

export function pruneRightPanelThreadsLru<T>(
  record: Record<string, T>,
  maxEntries: number = RIGHT_PANEL_MAX_PERSISTED_THREADS,
): Record<string, T> {
  return pruneRecordByLru(record, maxEntries);
}

export function migratePersistedRightPanelState(persistedState: unknown): RightPanelStoreData {
  if (!persistedState || typeof persistedState !== "object") {
    return { byThreadKey: {}, threadPanelVisibilityByThreadKey: {} };
  }
  const byThreadKey =
    "byThreadKey" in persistedState &&
    persistedState.byThreadKey &&
    typeof persistedState.byThreadKey === "object"
      ? Object.fromEntries(
          Object.entries(persistedState.byThreadKey as Record<string, ThreadRightPanelState>)
            .filter(([threadKey]) => !isPullRequestsPanelKey(threadKey))
            .map(([threadKey, threadState]) => {
              const validThreadState =
                threadState && typeof threadState === "object" ? threadState : null;
              const surfaces = Array.isArray(validThreadState?.surfaces)
                ? validThreadState.surfaces.flatMap<RightPanelSurface>((surface) => {
                    if (!surface || typeof surface !== "object") return [];
                    const kind = (surface as { kind?: string }).kind;
                    if (kind === "thread" || kind === "side-chat") {
                      const decoded = decodeThreadSurface(surface);
                      return decoded === null ? [] : [decoded];
                    }
                    if (!(RIGHT_PANEL_KINDS as ReadonlyArray<unknown>).includes(kind)) return [];
                    if (surface.kind === "linked-thread") {
                      const decoded = decodeLinkedThreadSurface(surface);
                      return decoded === null ? [] : [decoded];
                    }
                    if (
                      (surface.kind === "file" || surface.kind === "files") &&
                      "folderTrail" in surface &&
                      typeof surface.folderTrail !== "string"
                    ) {
                      const { folderTrail: _invalid, ...rest } = surface;
                      surface = rest;
                    }
                    if (surface.kind === "file") {
                      const revealLine =
                        typeof surface.revealLine === "number" &&
                        Number.isFinite(surface.revealLine)
                          ? Math.max(1, Math.trunc(surface.revealLine))
                          : null;
                      const revealRequestId =
                        typeof surface.revealRequestId === "number" &&
                        Number.isSafeInteger(surface.revealRequestId) &&
                        surface.revealRequestId >= 0
                          ? surface.revealRequestId
                          : 0;
                      return [{ ...surface, revealLine, revealRequestId }];
                    }
                    if (surface.kind === "pull-request") {
                      if (
                        typeof surface.projectId !== "string" ||
                        typeof surface.repository !== "string" ||
                        typeof surface.number !== "number" ||
                        !Number.isSafeInteger(surface.number) ||
                        surface.number < 1
                      ) {
                        return [];
                      }
                      const { environmentId, ...rest } = surface;
                      return [
                        pullRequestSurface({
                          ...rest,
                          ...(typeof environmentId === "string" ? { environmentId } : {}),
                        }),
                      ];
                    }
                    if (surface.kind === "issue") {
                      if (
                        typeof surface.projectId !== "string" ||
                        typeof surface.tracker !== "string" ||
                        typeof surface.scope !== "string" ||
                        typeof surface.key !== "string"
                      ) {
                        return [];
                      }
                      const { environmentId, ...rest } = surface;
                      return [
                        issueSurface({
                          ...rest,
                          ...(typeof environmentId === "string" ? { environmentId } : {}),
                        }),
                      ];
                    }
                    if (surface.kind === "agent-session") {
                      if (
                        typeof surface.id !== "string" ||
                        !surface.id.startsWith("agent-session:") ||
                        typeof surface.title !== "string" ||
                        typeof surface.providerId !== "string"
                      ) {
                        return [];
                      }
                      return [surface];
                    }
                    if (surface.kind === "agent-aux") {
                      if (
                        surface.id !== "agent-aux" ||
                        typeof surface.title !== "string" ||
                        typeof surface.auxKind !== "string"
                      ) {
                        return [];
                      }
                      const rawBrand = (surface as { providerBrand?: unknown }).providerBrand;
                      if (
                        rawBrand !== undefined &&
                        rawBrand !== null &&
                        typeof rawBrand !== "string"
                      ) {
                        const { providerBrand: _invalidBrand, ...rest } = surface;
                        return [rest];
                      }
                      return [surface];
                    }
                    if (surface.kind === "plan") {
                      if (surface.id !== "plan") return [];
                      const rawPlanId = (surface as { planId?: unknown }).planId;
                      const rawTitle = (surface as { title?: unknown }).title;
                      return [
                        {
                          id: "plan",
                          kind: "plan",
                          ...(typeof rawPlanId === "string" && rawPlanId.length > 0
                            ? { planId: PlanId.make(rawPlanId) }
                            : {}),
                          ...(typeof rawTitle === "string" && rawTitle.trim().length > 0
                            ? { title: rawTitle.trim() }
                            : {}),
                        },
                      ];
                    }
                    if (surface.kind !== "terminal") return [surface];
                    if (
                      !("resourceId" in surface) ||
                      typeof surface.resourceId !== "string" ||
                      surface.id !== `terminal:${surface.resourceId}`
                    ) {
                      return [];
                    }
                    const terminalIds =
                      "terminalIds" in surface && Array.isArray(surface.terminalIds)
                        ? [
                            ...new Set(
                              surface.terminalIds.filter(
                                (terminalId): terminalId is string =>
                                  typeof terminalId === "string",
                              ),
                            ),
                          ]
                        : [surface.resourceId];
                    const activeTerminalId =
                      "activeTerminalId" in surface &&
                      typeof surface.activeTerminalId === "string" &&
                      terminalIds.includes(surface.activeTerminalId)
                        ? surface.activeTerminalId
                        : (terminalIds[0] ?? surface.resourceId);
                    return [
                      {
                        ...surface,
                        terminalIds: terminalIds.length > 0 ? terminalIds : [surface.resourceId],
                        activeTerminalId,
                      },
                    ];
                  })
                : [];
              const savedActiveSurfaceId = validThreadState?.activeSurfaceId;
              const rawActiveSurfaceId =
                typeof savedActiveSurfaceId === "string" &&
                savedActiveSurfaceId.startsWith("side-chat:")
                  ? `thread:${savedActiveSurfaceId.slice("side-chat:".length)}`
                  : savedActiveSurfaceId;
              const persistedActiveSurfaceId = surfaces.some(
                (surface) => surface.id === rawActiveSurfaceId,
              )
                ? (rawActiveSurfaceId ?? null)
                : rawActiveSurfaceId === "pull-request"
                  ? (surfaces.find((surface) => surface.kind === "pull-request")?.id ?? null)
                  : null;
              const isOpen =
                surfaces.length > 0 &&
                (typeof validThreadState?.isOpen === "boolean"
                  ? validThreadState.isOpen
                  : persistedActiveSurfaceId !== null);
              const activeSurfaceId =
                persistedActiveSurfaceId ??
                (isOpen || rawActiveSurfaceId === "agents" ? (surfaces[0]?.id ?? null) : null);
              const dismissedAgentAuxEntityIds = Array.isArray(
                validThreadState?.dismissedAgentAuxEntityIds,
              )
                ? mergeDismissedAgentAuxEntityIds(
                    undefined,
                    validThreadState.dismissedAgentAuxEntityIds,
                  )
                : [];
              return [
                threadKey,
                {
                  isOpen,
                  surfaces,
                  activeSurfaceId,
                  ...(typeof validThreadState?.proactiveDiffTurnId === "string"
                    ? { proactiveDiffTurnId: RunId.make(validThreadState.proactiveDiffTurnId) }
                    : {}),
                  ...(Array.isArray(validThreadState?.dismissedDeviceSurfaceIds)
                    ? {
                        dismissedDeviceSurfaceIds:
                          validThreadState.dismissedDeviceSurfaceIds.filter(
                            (id): id is string => typeof id === "string",
                          ),
                      }
                    : {}),
                  ...(dismissedAgentAuxEntityIds.length > 0 ? { dismissedAgentAuxEntityIds } : {}),
                  ...(validThreadState?.agentAuxUserClosed === true
                    ? { agentAuxUserClosed: true }
                    : {}),
                  ...(Array.isArray(validThreadState?.autoOpenedPlanIds)
                    ? {
                        autoOpenedPlanIds: validThreadState.autoOpenedPlanIds
                          .filter((id): id is string => typeof id === "string" && id.length > 0)
                          .slice(-50),
                      }
                    : {}),
                  ...(Array.isArray(validThreadState?.dismissedPlanIds)
                    ? {
                        dismissedPlanIds: validThreadState.dismissedPlanIds
                          .filter((id): id is string => typeof id === "string" && id.length > 0)
                          .slice(-50),
                      }
                    : {}),
                  ...(validThreadState?.maximized === true ? { maximized: true as const } : {}),
                },
              ];
            }),
        )
      : {};
  const threadPanelVisibilityByThreadKey =
    "threadPanelVisibilityByThreadKey" in persistedState &&
    persistedState.threadPanelVisibilityByThreadKey &&
    typeof persistedState.threadPanelVisibilityByThreadKey === "object"
      ? Object.fromEntries(
          Object.entries(
            persistedState.threadPanelVisibilityByThreadKey as Record<string, unknown>,
          ).flatMap(([threadKey, value]) => {
            if (!value || typeof value !== "object" || !("inlineOpen" in value)) return [];
            return value.inlineOpen === false
              ? [[threadKey, { inlineOpen: false, popoverOpen: false }]]
              : [];
          }),
        )
      : {};
  return {
    byThreadKey: pruneRightPanelThreadsLru(byThreadKey),
    threadPanelVisibilityByThreadKey: pruneRightPanelThreadsLru(threadPanelVisibilityByThreadKey),
  };
}

export function selectThreadRightPanelState(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): ThreadRightPanelState {
  if (!ref) return EMPTY_THREAD_STATE;
  return byThreadKey[scopedThreadKey(ref)] ?? EMPTY_THREAD_STATE;
}

export function selectThreadPanelVisibility(
  byThreadKey: Record<string, ThreadPanelVisibility>,
  ref: ScopedThreadRef | null | undefined,
): ThreadPanelVisibility {
  if (!ref) return DEFAULT_THREAD_PANEL_VISIBILITY;
  return byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_THREAD_PANEL_VISIBILITY;
}

export function selectThreadPanelOpen(
  byThreadKey: Record<string, ThreadPanelVisibility>,
  ref: ScopedThreadRef | null | undefined,
  presentation: ThreadPanelPresentation,
): boolean {
  const visibility = selectThreadPanelVisibility(byThreadKey, ref);
  return presentation === "inline" ? visibility.inlineOpen : visibility.popoverOpen;
}

export function selectPaneOverviewOpen(
  paneOverviewOpenByPaneId: Readonly<Record<string, boolean>>,
  threadPanelVisibilityByThreadKey: Record<string, ThreadPanelVisibility>,
  paneId: string | null | undefined,
  ref: ScopedThreadRef | null | undefined,
  inSplit: boolean,
  defaultSplitOpen = true,
): boolean {
  if (inSplit && paneId) {
    const explicit = paneOverviewOpenByPaneId[paneId];
    if (explicit !== undefined) return explicit;
    return defaultSplitOpen;
  }
  return selectThreadPanelOpen(threadPanelVisibilityByThreadKey, ref, "inline");
}

export function selectActiveRightPanel(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelKind | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen) return null;
  return state.surfaces.find((surface) => surface.id === state.activeSurfaceId)?.kind ?? null;
}

export function selectActiveRightPanelSurface(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  if (!state.isOpen) return null;
  return selectSelectedRightPanelSurface(byThreadKey, ref);
}

export function selectSelectedRightPanelSurface(
  byThreadKey: Record<string, ThreadRightPanelState>,
  ref: ScopedThreadRef | null | undefined,
): RightPanelSurface | null {
  const state = selectThreadRightPanelState(byThreadKey, ref);
  return state.surfaces.find((surface) => surface.id === state.activeSurfaceId) ?? null;
}
