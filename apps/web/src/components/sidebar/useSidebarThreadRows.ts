import type { EnvironmentServerConfig } from "@prismux/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  isThreadWorking,
} from "@prismux/client-runtime/state/thread-inbox";
import { sortSettledThreads } from "@prismux/client-runtime/state/thread-sort";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import { type EnvironmentId, ProjectId } from "@prismux/core-contracts";
import {
  resolveListedAncestorThreadRef,
  type OlderSettledScope,
} from "@prismux/client-runtime/state/threads";
import { useEffect, useState, useSyncExternalStore } from "react";
import { shortcutLabelForCommand, threadJumpCommandForIndex } from "../../keybindings";
import { pickableProjectGroups } from "@prismux/client-runtime/state/project-grouping";
import {
  resolveSidebarProjectScopeKeys,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../../uiStateStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useConnectedEnvironmentIds } from "../../state/environments";
import {
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useQuietThreadShells,
} from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentProjects } from "../../state/projects";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { resolveActiveThreadRouteRef } from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import {
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  groupSidebarThreadsByProject,
  partitionProjectFolderThreads,
  sidebarFolderExpansionKeys,
  orderItemsByPreferredIds,
  resolveSidebarThreadSection,
  resolveSidebarReorderableThreadKeys,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  type SidebarSection,
} from "../Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./routeReveal";
import { filterSidebarProjectThreads } from "./orcaProjects/orcaProjects.logic";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../../composerDraftStore";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import {
  groupDelegatedChildThreadsByParent,
  isDelegatedChildThreadActive,
  reconcileDelegatedTreeExpansionMap,
  resolveDelegatedTreeCollapseTiming,
  shouldDelegatedTreeAutoExpand,
  stabilizeDelegatedChildrenByParent,
  toggleDelegatedTreeExpansion,
  type DelegatedTreeExpansionEntry,
} from "./delegatedThreadTree.logic";
import { draftTerminalLabel, useDraftTerminalLabels, useSidebarDrafts } from "./SidebarDraftBlock";
import { isChiefWorkspacePath, isChiefWorkspaceProject } from "./sidebarWorkspaceGrouping";
import type { SidebarSources } from "./useSidebarSources";

const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];

const SETTLED_TAIL_INITIAL_COUNT = 10;
export const SETTLED_TAIL_PAGE_COUNT = 25;
const SETTLED_SHELF_EXPANDED_KEY = "prismux:sidebar:settled-expanded";
const WORKING_SHELF_EXPANDED_KEY = "prismux:sidebar:working-expanded";

const inboxReturns = createInboxReturnTracker();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // 排队和运行分组的宽限期依赖时钟，分钟刻度和收件箱过期事件都会触发重新分组。
  readonly clockKey: string;
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

export function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const NO_DRAGGED_ORDER: readonly string[] = [];
export const NO_DRAGGED_ORDERS: {
  readonly settledOrder: readonly string[];
  readonly activeOrder: readonly string[] | undefined;
} = { settledOrder: NO_DRAGGED_ORDER, activeOrder: undefined };

export function resolveDraggedOrders(input: {
  readonly drag: { readonly activeKey: string; readonly occurredAt: string };
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
}): typeof NO_DRAGGED_ORDERS {
  const { drag, threadByKey, settledThreads, activeThreads, workingShelfEnabled } = input;
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDERS;
  const others = (list: readonly EnvironmentThreadShell[]) =>
    list.filter((candidate) => threadShellKey(candidate) !== drag.activeKey);
  return {
    settledOrder: sortSettledThreads([
      ...others(settledThreads),
      applySidebarThreadDrop(thread, "settled", drag.occurredAt),
    ]).map(threadShellKey),
    activeOrder: workingShelfEnabled
      ? sortInboxThreadsByReturn(
          [...others(activeThreads), applySidebarThreadDrop(thread, "active", drag.occurredAt)],
          inboxReturns.returnedAt,
        ).map(threadShellKey)
      : undefined,
  };
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

// 独立缓存分组索引，避免其他侧栏状态变化时重建拖拽输入。
function useSidebarThreads(input: {
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  readonly departingThreadKey: string | null;
  // 简洁模式下，活动会话按项目顺序折叠进文件夹。
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  // 保留空文件夹，方便在筛选或置顶的项目中新建会话。
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups,
    keepEmptyFolders: keepEmpty,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  // 简洁模式已按文件夹分组，无需单独的运行中分区。
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null;
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const nowMinute = useNowMinute();
  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // 沿用原项目侧栏的展开状态。
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [settledTail, setSettledTail] = useState({
    scopeKey: projectScopeKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  });
  if (settledTail.scopeKey !== projectScopeKey) {
    setSettledTail({ scopeKey: projectScopeKey, count: SETTLED_TAIL_INITIAL_COUNT });
  }
  const settledVisibleCount =
    settledTail.scopeKey === projectScopeKey ? settledTail.count : SETTLED_TAIL_INITIAL_COUNT;

  const partition = partitionSidebarThreads({
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend: folderGroups !== null,
    clockKey: `${nowMinute}:${inboxReturnsVersion}`,
  });

  const { pinnedThreads, activeThreads, workingThreads, settledThreads } = partition;
  // 已整理会话分页加载，列表只展示已取回的数据。
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes([...serverConfigs.keys()], scopedProjectKeys),
    expanded: settledShelfExpanded,
    visibleCount: settledVisibleCount,
  });
  const listedSettledThreads = settledThreads.filter(olderSettledShelf.isListed);
  useOlderSettledShelfGrowth(olderSettledShelf, listedSettledThreads);
  const settledCount =
    settledThreads.length + olderSettledShelf.unloadedCount(partition.visibleThreads);
  const visibleSettledThreads = (() => {
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      shelfRouteThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === shelfRouteThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === shelfRouteThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible.length === settledThreads.length ? settledThreads : visible;
  })();
  const renderedSettledThreads = settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, shelfRouteThreadKey);
  const visibleWorkingThreads = workingShelfExpanded
    ? workingThreads
    : routeThreadOnly(workingThreads, routeRowThreadKey);
  const projectFolders =
    folderGroups === null
      ? null
      : groupSidebarThreadsByProject(folderGroups, activeThreads, keepEmpty)
          .filter(
            (folder) =>
              !isChiefWorkspacePath(folder.group.workspaceRoot) &&
              !(
                folder.group.memberProjects.length > 0 &&
                folder.group.memberProjects.every((member) => isChiefWorkspaceProject(member))
              ),
          )
          .map((folder) => {
            const collapsed = !resolveProjectExpanded(
              projectExpandedById,
              sidebarFolderExpansionKeys(folder.group),
            );
            const { threads, hiddenThreads } = partitionProjectFolderThreads(
              folder.threads,
              collapsed,
            );
            return {
              group: folder.group,
              collapsed,
              threads,
              hiddenThreads,
            };
          });
  const orderedThreads = [
    ...pinnedThreads,
    ...(projectFolders === null
      ? activeThreads
      : projectFolders.flatMap((folder) => folder.threads)),
    ...visibleWorkingThreads,
    ...renderedSettledThreads,
  ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [activeThreads, "active"],
    [workingThreads, "working"],
    [settledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  return {
    ...partition,
    threads,
    workingShelfEnabled,
    searchableThreads: [...pinnedThreads, ...activeThreads, ...workingThreads, ...settledThreads],
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: current.scopeKey,
        count: current.count + SETTLED_TAIL_PAGE_COUNT,
      })),
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    projectFolders,
    toggleProjectFolder: (group: SidebarProjectSnapshot) => {
      const keys = sidebarFolderExpansionKeys(group);
      setProjectExpanded(keys, !resolveProjectExpanded(projectExpandedById, keys));
    },
    visibleSettledThreads,
    renderedSettledThreads,
    visibleWorkingThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: pinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
    ),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const visible = filterSidebarV2VisibleThreads(threads, scopedProjectKeys, delegatedUnderParent);
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const settled: EnvironmentThreadShell[] = [];
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(projected);
    } else {
      const section = resolveSidebarThreadSection({
        settled: configLoaded && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "settled" ? settled : section === "pinned" ? pinned : inbox(thread)).push(
        thread,
      );
    }
  }
  // 可用状态只决定能否拖拽，各端排序必须保持一致。
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = sortActiveBySend
    ? sortWorkingThreadsBySend(active)
    : workingShelfEnabled
      ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
      : sortThreadsForSidebar(active);
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    workingThreads: sortWorkingThreadsBySend(working),
    settledThreads: sortSettledThreads(settled),
    visibleThreads: visible,
  };
}

/** The sidebar's scope per environment: the scoped projects there, or every project. */
function olderSettledScopes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  scopedProjectKeys: ReadonlySet<string> | null,
): ReadonlyArray<OlderSettledScope> {
  if (scopedProjectKeys === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId) => {
    const prefix = `${environmentId}:`;
    const projectIds = [...scopedProjectKeys].flatMap((key) =>
      key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection =
    thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // 整理会话也会触发取消置顶，整个移动完成前保留预览字段和排序时间。
    if (canonicalSection === optimisticDrop.section && thread.pinnedAt == null) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

/** 按范围、路由和委派关系计算可见行，给列表、快捷键和拖拽提供同一份索引。 */
export function useSidebarThreadRows(routeReveal: SidebarRouteReveal, sources: SidebarSources) {
  const {
    clearSelection,
    sidebarContentRef,
    projectGroups,
    projectGroupingSettings,
    projects,
    orcaPrefs,
    localLastVisitedAtById,
    serverConfigs,
    useOrcaCompactTree,
  } = sources;

  const delegatedUnderParent = useDelegatedUnderParent();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const workStepsDisplay = useClientSettings((s) => s.workStepsDisplay);
  const workStepsCollapseTiming = useClientSettings((s) => s.workStepsCollapseTiming);
  // 设置或用量弹窗开启时，仍以背后的会话为当前会话。
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );

  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // 服务器确认落点前保留拖放预览，避免新的拖动覆盖它。
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  // 切换项目范围后可能存在隐藏的选中项，且复用的视口不会自动回到顶部。
  const setProjectScopeKeys = (keys: readonly string[]) => {
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  // 所有快照就绪后，丢失或归档的项目按全部项目显示。保留原来的键，等待项目恢复。
  const scopeGroups = pickableProjectGroups(projectGroups);
  const archivedProjectKeys = new Set(
    projectGroups.filter((project) => project.archived).map((project) => project.projectKey),
  );
  const chosenProjectScopeKeys = resolveSidebarProjectScopeKeys({
    groups: projectGroups,
    keys: persistedProjectScopeKeys,
    settings: projectGroupingSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  }).filter((key) => !archivedProjectKeys.has(key));
  const chosenProjectGroups = scopeGroups.filter((project) =>
    chosenProjectScopeKeys.includes(project.projectKey),
  );
  const chosenScopeProjectKeys =
    chosenProjectGroups.length === 0
      ? null
      : new Set(
          chosenProjectGroups.flatMap((project) =>
            project.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          ),
        );
  const threads = useQuietThreadShells();
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const chiefProjectKeys = new Set(
    projects
      .filter((project) => isChiefWorkspaceProject(project))
      .map((project) => `${project.environmentId}:${project.id}`),
  );
  const filteredProjectThreads = filterSidebarProjectThreads(
    listedThreads.filter(
      (thread) =>
        !thread.id.startsWith("chief-main-") &&
        !chiefProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
    ),
    orcaPrefs,
    localLastVisitedAtById,
  );
  const rawDelegatedChildrenByParent = groupDelegatedChildThreadsByParent(listedThreads);
  const [stableDelegatedChildrenByParent, setStableDelegatedChildrenByParent] = useState<
    ReadonlyMap<string, readonly EnvironmentThreadShell[]>
  >(() => rawDelegatedChildrenByParent);
  const delegatedChildrenByParent = stabilizeDelegatedChildrenByParent(
    stableDelegatedChildrenByParent,
    rawDelegatedChildrenByParent,
  );
  if (delegatedChildrenByParent !== stableDelegatedChildrenByParent) {
    setStableDelegatedChildrenByParent(delegatedChildrenByParent);
  }
  const delegatedChildByKey = (() => {
    const map = new Map<string, EnvironmentThreadShell>();
    for (const children of delegatedChildrenByParent.values()) {
      for (const child of children) {
        map.set(threadShellKey(child), child);
      }
    }
    return map;
  })();
  const listedThreadByKey = new Map(
    listedThreads.map((thread) => [threadShellKey(thread), thread] as const),
  );
  const delegatedCollapseTiming = resolveDelegatedTreeCollapseTiming({
    workStepsDisplay,
    workStepsCollapseTiming,
  });
  const delegatedChildRunningByParent = (() => {
    const map = new Map<string, boolean>();
    for (const [parentKey, children] of delegatedChildrenByParent) {
      map.set(
        parentKey,
        children.some((child) =>
          isDelegatedChildThreadActive(child, localLastVisitedAtById[threadShellKey(child)]),
        ),
      );
    }
    return map;
  })();
  const delegatedAutoExpandByParent = (() => {
    const map = new Map<string, boolean>();
    for (const [parentKey, children] of delegatedChildrenByParent) {
      map.set(
        parentKey,
        shouldDelegatedTreeAutoExpand({
          parent: listedThreadByKey.get(parentKey),
          children,
          collapseTiming: delegatedCollapseTiming,
          localLastVisitedAtById,
        }),
      );
    }
    return map;
  })();
  const [delegatedExpansionByParent, setDelegatedExpansionByParent] = useState<
    ReadonlyMap<string, DelegatedTreeExpansionEntry>
  >(() => new Map());
  const reconciledDelegatedExpansion = reconcileDelegatedTreeExpansionMap(
    delegatedExpansionByParent,
    delegatedAutoExpandByParent,
  );
  if (reconciledDelegatedExpansion !== delegatedExpansionByParent) {
    setDelegatedExpansionByParent(reconciledDelegatedExpansion);
  }
  const handleToggleDelegatedTree = useStableCallback((parentKey: string) => {
    const shouldAutoExpand = delegatedAutoExpandByParent.get(parentKey) ?? false;
    setDelegatedExpansionByParent((current) =>
      toggleDelegatedTreeExpansion(current, parentKey, shouldAutoExpand),
    );
  });
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  // 首次发送草稿时原地切换会话标识，从其他入口打开已提交草稿时仍按重定向定位。
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;

  // 历史记录、命令面板和链接都能打开被筛选掉的会话。首帧先扩展范围，再由活动行的 ref 滚动定位。
  const { widensScope: revealWidensScope } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRowThreadKey,
    routeKeyInPlace,
    isSearching: false,
    scopedProjectKeys: chosenScopeProjectKeys,
    delegatedUnderParent,
    findThread: (key) => threads.find((candidate) => threadShellKey(candidate) === key),
  });
  const projectScopeKeys = revealWidensScope ? [] : chosenProjectScopeKeys;
  const projectScopeKey = projectScopeKeys.length === 0 ? null : projectScopeKeys.join("\n");
  // 项目分组仅在此处可用，因此跨导航入口的范围变更在此统一落盘。
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 同步因路由定位而扩展的项目范围到持久化设置，并清理失效选择。
  useEffect(() => {
    if (!revealWidensScope) return;
    clearSelection();
    setPersistedProjectScopeKeys([]);
  }, [clearSelection, revealWidensScope, setPersistedProjectScopeKeys]);
  const revealActiveRow = useActiveRowReveal(routeReveal, routeRowThreadKey, routeKeyInPlace);
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const scopedProjectGroups = revealWidensScope ? [] : chosenProjectGroups;
  const scopedProjectKeys = revealWidensScope ? null : chosenScopeProjectKeys;
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (
        draftTerminalLabel(session, draftTerminalLabels) === null &&
        !composerDraftHasUserContent(store.draftsByThreadKey[draftKey])
      ) {
        continue;
      }
      if (
        scopedProjectKeys !== null &&
        !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  });

  const {
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    workingThreads,
    settledThreads,
    searchableThreads,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    projectFolders,
    toggleProjectFolder,
    visibleSettledThreads,
    renderedSettledThreads,
    visibleWorkingThreads,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
  } = useSidebarThreads({
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads: filteredProjectThreads,
    delegatedUnderParent,
    routeRowThreadKey,
    departingThreadKey,
    folderGroups:
      scopedProjectGroups.length === 0
        ? // An archived project keeps a folder for its active threads, below the rest.
          [...scopeGroups, ...projectGroups.filter((project) => project.archived)]
        : scopedProjectGroups,
    keepEmptyFolders: (group) =>
      scopedProjectGroups.length > 0 ||
      (group.pinned && !group.archived) ||
      (useOrcaCompactTree && !group.archived && !group.isScratch),
  });

  // 扫选和菜单确认可能跨越多次流式更新。只有异步回调才读取最新已提交的索引。
  const rowState = {
    orderedThreadKeys,
    threadByKey,
    delegatedChildrenByParent,
    delegatedChildByKey,
    settledThreadKeys,
    sectionByThreadKey,
  };
  const readRowState = useStableCallback(() => rowState);

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
  );
  // 草稿位于会话上方，跳转和遍历也应先命中草稿。
  const listedDraftIds = draftIds;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const orderedRowKeys = [...draftIdByRowKey.keys(), ...orderedThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();
  // 服务器追上预览后立即释放临时排序，同一帧显示最终顺序。
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys,
      activeKeys,
    })
  ) {
    setOptimisticDrop(null);
  }

  return {
    keybindings,
    optimisticDrop,
    setOptimisticDrop,
    routeThreadRef,
    routeThreadKey,
    setProjectScopeKeys,
    threads,
    listedThreads,
    delegatedChildrenByParent,
    delegatedChildRunningByParent,
    delegatedAutoExpandByParent,
    reconciledDelegatedExpansion,
    handleToggleDelegatedTree,
    routeRowThreadKey,
    projectScopeKeys,
    revealActiveRow,
    departRouteThread,
    stayOnRouteThread,
    scopedProjectGroups,
    routeDraftIdForRows,
    draftTerminalLabels,
    visibleDraftSessionCount,
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    workingThreads,
    settledThreads,
    searchableThreads,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    projectFolders,
    toggleProjectFolder,
    visibleSettledThreads,
    renderedSettledThreads,
    visibleWorkingThreads,
    threadByKey,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
    readRowState,
    draftIds,
    routeDraftComposer,
    listedDraftIds,
    draftIdByRowKey,
    orderedRowKeys,
    routeRowKey,
    jumpLabelByKey,
  };
}

export type SidebarThreadRows = ReturnType<typeof useSidebarThreadRows>;
