import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@prismux/client-runtime/environment";
import type {
  DeviceServiceState,
  EnvironmentId,
  PreviewSessionSnapshot,
  ScopedThreadRef,
  ThreadId,
} from "@prismux/core-contracts";
import { AsyncResult } from "effect/reactivity";

import { getClientSettings } from "../../hooks/useSettings";
import {
  previewMiniPlayerSourceKey,
  type PreviewMiniPlayerSource,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import {
  previewStateAtom,
  previewThreadRefsAtom,
  type ThreadPreviewState,
} from "../../previewStateStore";
import { browserSurface } from "../../rightPanel/surfaceMutations";
import {
  type DeviceTabTarget,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deviceEnvironment } from "../../state/device";
import { readEnvironmentSupportsServerBrowser } from "../../state/entities";
import { environmentSummaries } from "../../state/presentation";
import { resolveFocusedSplitRightPanelContext } from "../workspace/splitPaneIsolation.logic";
import {
  getLiveComposerDraftStateLookup,
  useWorkspaceTabsStore,
} from "../workspace/workspaceTabsStore";

/** 后台线程只更新自己的页签，避免替当前分屏展开共用侧栏。 */
function showSplitDock(threadRef: ScopedThreadRef): void {
  const workspace = useWorkspaceTabsStore.getState();
  if (workspace.layout.type === "split") {
    const focused = resolveFocusedSplitRightPanelContext({
      ...workspace,
      draftLookup: getLiveComposerDraftStateLookup(),
    });
    if (focused.threadKey !== scopedThreadKey(threadRef)) return;
  }
  const panel = useRightPanelStore.getState();
  panel.setSplitGlobalWallpaperOpen(false);
  panel.setSplitDockOpen(true);
}

/** 只自动展示新页签。已有页签可能刚被用户收起，只有强制请求才能再次展开。 */
export function revealServerTabs(
  threadRef: ScopedThreadRef,
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
  options: { readonly autoShowFloatingPreview: boolean },
): void {
  if (!readEnvironmentSupportsServerBrowser(threadRef.environmentId)) return;
  const panel = useRightPanelStore.getState();
  const { surfaces } = selectThreadRightPanelState(panel.byThreadKey, threadRef);
  const tabIds = new Set(
    surfaces.flatMap((surface) =>
      surface.kind === "preview" && surface.resourceId ? [surface.resourceId] : [],
    ),
  );
  const existingCount = tabIds.size;
  let target: string | undefined;
  for (const session of sessions) {
    if (session.runtime !== "server" || session.reveal !== true) continue;
    const force = session.revealRequest?.force === true;
    if (!force && (!options.autoShowFloatingPreview || tabIds.has(session.tabId))) continue;
    tabIds.add(session.tabId);
    target = session.tabId;
  }
  if (!target) return;
  const miniPlayer = usePreviewMiniPlayerStore.getState();
  const source = miniPlayer.byThreadKey[scopedThreadKey(threadRef)]?.source;
  if (source?.kind === "browser" && source.tabId === target) miniPlayer.close(threadRef);
  // 仅补齐本批新增的页签，完整列表同步时再清理失效会话。
  if (tabIds.size !== existingCount) panel.reconcileBrowserSurfaces(threadRef, [...tabIds]);
  panel.revealSurface(threadRef, browserSurface(target).id);
  showSplitDock(threadRef);
}

/**
 * Keeps a thread's browser panel tabs and floating browser in step with its
 * preview sessions. Server-hosted sessions are only complete once the first
 * list has loaded; before that, a missing session is not a closed one.
 */
export function followPreviewSessions(threadRef: ScopedThreadRef, state: ThreadPreviewState): void {
  if (readEnvironmentSupportsServerBrowser(threadRef.environmentId) && !state.listLoaded) return;
  const sessions = Object.values(state.sessions);
  useRightPanelStore.getState().reconcileBrowserSurfaces(
    threadRef,
    sessions.map((session) => session.tabId),
    new Set(
      sessions
        .filter((session) => session.runtime === "server" && session.reveal === false)
        .map((session) => session.tabId),
    ),
  );
  const miniPlayer = usePreviewMiniPlayerStore.getState();
  const source = miniPlayer.byThreadKey[scopedThreadKey(threadRef)]?.source;
  if (source?.kind === "browser" && !state.sessions[source.tabId]) miniPlayer.close(threadRef);
}

/**
 * Server tabs that are new, or carry a new reveal request, since `previous`.
 * Nothing is fresh until the first list has loaded: that list is the baseline,
 * so a reload never reopens previews the user dismissed. A tab this client was
 * closing comes back without a reveal if the close fails.
 */
function freshlyRevealedServerTabs(
  previous: ThreadPreviewState,
  next: ThreadPreviewState,
): ReadonlyArray<PreviewSessionSnapshot> {
  if (!previous.listLoaded || previous.sessions === next.sessions) return [];
  return Object.values(next.sessions).filter((session) => {
    if (session.runtime !== "server" || session.reveal !== true) return false;
    if (previous.suppressedTabIds.has(session.tabId)) return false;
    const before = previous.sessions[session.tabId];
    const requested = session.revealRequest;
    return requested ? before?.revealRequest?.id !== requested.id : before === undefined;
  });
}

function followThread(threadKey: string, threadRef: ScopedThreadRef): () => void {
  const atom = previewStateAtom(threadKey);
  let previous = appAtomRegistry.get(atom);
  return appAtomRegistry.subscribe(atom, (next) => {
    const before = previous;
    previous = next;
    // 先根据原有页签判断是否展示，避免把刚同步的新会话当成用户已收起的旧页签。
    const revealed = freshlyRevealedServerTabs(before, next);
    if (revealed.length > 0) {
      revealServerTabs(threadRef, revealed, {
        autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      });
    }
    if (before.sessions !== next.sessions || before.listLoaded !== next.listLoaded) {
      followPreviewSessions(threadRef, next);
    }
  });
}

// 同一请求只展示一次，旧会话按打开时间区分。显式隐藏不能吞掉同一时刻的普通打开。
const sessionKey = (session: DeviceServiceState["sessions"][number]) =>
  `${session.threadId}:${session.hostId}:${session.deviceId}:${session.revealRequest?.id ?? session.openedAt}:${session.reveal === false}`;

/**
 * Per environment: the device sessions seen in the last snapshot. The first
 * snapshot is a baseline, so persisted tabs restore themselves and existing
 * sessions never resurrect tabs the user closed. Baselines outlive a
 * disconnect, so a device an agent opened during the gap still shows.
 */
const deviceSessionBaselines = new Map<EnvironmentId, ReadonlySet<string>>();
const deviceBootingBaselines = new Map<EnvironmentId, ReadonlySet<string>>();
// 服务端先移除启动记录再发布就绪会话，跨过中间快照保留每个线程最后一次强制展示。
const pendingBootReveals = new Map<string, { id: string; userActionRevision: number }>();

const bootingKey = (device: NonNullable<DeviceServiceState["bootingDevices"]>[number]) =>
  `${device.threadId}:${device.hostId}:${device.id}:${device.revealRequest?.id ?? ""}:${device.reveal === false}`;

function hasLiveSession(
  state: DeviceServiceState,
  threadId: ThreadId,
  target: { readonly hostId: string; readonly deviceId: string },
): boolean {
  return state.sessions.some(
    (session) =>
      session.threadId === threadId &&
      session.hostId === target.hostId &&
      session.deviceId === target.deviceId,
  );
}

/** 手机与浏览器共用侧栏，窄屏由布局层切换为抽屉。缺少设备摘要的会话等待下次同步。 */
export function applyDeviceSnapshot(
  environmentId: EnvironmentId,
  state: DeviceServiceState,
  options: { readonly sheetLayout?: boolean; readonly autoShowFloatingPreview: boolean },
): void {
  const deviceFor = (session: DeviceServiceState["sessions"][number]) =>
    state.devices.find((entry) => entry.hostId === session.hostId && entry.id === session.deviceId);

  const miniPlayer = usePreviewMiniPlayerStore.getState();
  for (const [threadKey, entry] of Object.entries(miniPlayer.byThreadKey)) {
    if (entry.source.kind !== "device") continue;
    const ref = parseScopedThreadKey(threadKey);
    if (ref?.environmentId === environmentId && !hasLiveSession(state, ref.threadId, entry.source))
      miniPlayer.close(ref);
  }

  const previousBooting = deviceBootingBaselines.get(environmentId);
  const currentBooting = state.bootingDevices ?? [];
  deviceBootingBaselines.set(environmentId, new Set(currentBooting.map(bootingKey)));
  if (previousBooting) {
    for (const booting of currentBooting) {
      if (booting.reveal === false || previousBooting.has(bootingKey(booting))) continue;
      const forcedRequest = booting.revealRequest?.force ? booting.revealRequest : undefined;
      if (!forcedRequest && !options.autoShowFloatingPreview) continue;
      const threadRef = scopeThreadRef(environmentId, booting.threadId);
      const threadKey = scopedThreadKey(threadRef);
      const rightPanel = useRightPanelStore.getState();
      const threadPanel = rightPanel.byThreadKey[threadKey];
      // 加载页没有具体设备目标，打开前先按同一设备标识检查用户关闭记录。
      const surfaceId = previewMiniPlayerSourceKey({
        kind: "device",
        ...booting,
        deviceId: booting.id,
      });
      const source = usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source;
      const matchesBooting = (target: DeviceTabTarget) =>
        target.hostId === booting.hostId &&
        (target.deviceId === booting.id || target.name === booting.name);
      const existing = threadPanel?.surfaces.find(
        (surface) =>
          surface.kind === "device" &&
          (surface.target === undefined || matchesBooting(surface.target)),
      );
      if (forcedRequest) {
        if (pendingBootReveals.get(threadKey)?.id === forcedRequest.id) continue;
        pendingBootReveals.set(threadKey, {
          id: forcedRequest.id,
          userActionRevision: rightPanel.getUserActionRevision(threadRef),
        });
        // 名称只用于避免抢回小窗，移除小窗要等主机和设备 ID 都匹配。
        if (source?.kind === "device" && previewMiniPlayerSourceKey(source) === surfaceId)
          miniPlayer.close(threadRef);
      } else if (
        existing ||
        (source?.kind === "device" && matchesBooting(source)) ||
        threadPanel?.dismissedDeviceSurfaceIds?.includes(surfaceId)
      ) {
        continue;
      }
      if (existing) rightPanel.revealSurface(threadRef, existing.id);
      else rightPanel.openDevicePicker(threadRef, true);
      showSplitDock(threadRef);
    }
  }

  const previous = deviceSessionBaselines.get(environmentId);
  deviceSessionBaselines.set(
    environmentId,
    new Set(
      state.sessions
        .filter((session) => previous?.has(sessionKey(session)) || deviceFor(session) !== undefined)
        .map(sessionKey),
    ),
  );
  if (!previous) return;
  for (const session of state.sessions) {
    if (session.reveal === false || previous.has(sessionKey(session))) continue;
    const device = deviceFor(session);
    if (!device) continue;
    const forceReveal = session.revealRequest?.force === true;
    if (!forceReveal && !options.autoShowFloatingPreview) continue;
    const threadRef = scopeThreadRef(environmentId, session.threadId);
    const target = {
      hostId: session.hostId,
      deviceId: session.deviceId,
      platform: device.platform,
      name: device.name,
    };
    const threadKey = scopedThreadKey(threadRef);
    const rightPanel = useRightPanelStore.getState();
    const pending = pendingBootReveals.get(threadKey);
    if (pending && pending.id === session.revealRequest?.id) {
      pendingBootReveals.delete(threadKey);
      if (pending.userActionRevision !== rightPanel.getUserActionRevision(threadRef)) continue;
    }
    const source = usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source;
    if (
      source?.kind === "device" &&
      source.hostId === session.hostId &&
      source.deviceId === session.deviceId
    ) {
      if (!forceReveal) continue;
      miniPlayer.close(threadRef);
    }
    const current = rightPanel.byThreadKey[threadKey];
    if (!forceReveal && current) {
      const existing = current.surfaces.some(
        (surface) =>
          surface.kind === "device" &&
          (surface.target
            ? surface.target.hostId === session.hostId &&
              surface.target.deviceId === session.deviceId
            : !current.isOpen || current.activeSurfaceId !== surface.id),
      );
      if (existing) continue;
    }
    // 先走自动展示，避免把后台会话误记为当前分屏的手动操作。
    rightPanel.openDevice(threadRef, target, true);
    const next = useRightPanelStore.getState().byThreadKey[threadKey];
    if (next !== current && next?.isOpen) {
      showSplitDock(threadRef);
    } else if (forceReveal) {
      // 仅当用户曾关闭此设备、自动展示被拦截时，强制请求才需要清除关闭记录。
      rightPanel.openDevice(threadRef, target, false);
    }
  }
}

/**
 * Floats a device panel tab over chat. A tab whose device session already
 * ended has nothing to stream, so it only closes the panel. Before the first
 * device snapshot the tab floats, and that snapshot closes it if needed.
 */
export function floatDeviceSurface(
  threadRef: ScopedThreadRef,
  source: Extract<PreviewMiniPlayerSource, { kind: "device" }>,
  state: DeviceServiceState | null,
): void {
  if (state !== null && !hasLiveSession(state, threadRef.threadId, source)) return;
  usePreviewMiniPlayerStore.getState().open(threadRef, source);
}

export function resetDeviceSessionBaselinesForTests(): void {
  deviceSessionBaselines.clear();
  deviceBootingBaselines.clear();
  pendingBootReveals.clear();
}

function watchEnvironmentDevices(environmentId: EnvironmentId): () => void {
  return appAtomRegistry.subscribe(
    deviceEnvironment.state({ environmentId, input: {} }),
    (result) => {
      const state = AsyncResult.getOrElse(result, () => null);
      if (state === null) return;
      applyDeviceSnapshot(environmentId, state, {
        autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      });
    },
    { immediate: true },
  );
}

/**
 * Follows every thread's browser previews and every connected environment's
 * device sessions for the life of the page, not just the open thread's: an
 * agent in a background thread can open either.
 */
export function startAgentOpenedPreviews(): () => void {
  const followed = new Map<string, () => void>();
  const followNewThreads = (refs: ReadonlyMap<string, ScopedThreadRef>) => {
    for (const [threadKey, stop] of followed) {
      if (refs.has(threadKey)) continue;
      stop();
      followed.delete(threadKey);
    }
    for (const [threadKey, threadRef] of refs) {
      if (!followed.has(threadKey)) followed.set(threadKey, followThread(threadKey, threadRef));
    }
  };
  const stopIndex = appAtomRegistry.subscribe(previewThreadRefsAtom, followNewThreads, {
    immediate: true,
  });
  const watchedEnvironments = new Map<EnvironmentId, () => void>();
  const watchConnectedEnvironments = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    for (const [environmentId, stop] of watchedEnvironments) {
      if (environmentIds.includes(environmentId)) continue;
      stop();
      watchedEnvironments.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watchedEnvironments.has(environmentId)) {
        watchedEnvironments.set(environmentId, watchEnvironmentDevices(environmentId));
      }
    }
  };
  const stopEnvironments = appAtomRegistry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    watchConnectedEnvironments,
    { immediate: true },
  );
  return () => {
    stopIndex();
    stopEnvironments();
    for (const stop of followed.values()) stop();
    for (const stop of watchedEnvironments.values()) stop();
  };
}
