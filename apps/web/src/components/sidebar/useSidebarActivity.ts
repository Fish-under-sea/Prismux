import { useGT } from "gt-react";
import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import { useEffect, useRef, useState } from "react";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { useUiStateStore } from "../../uiStateStore";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { registerCommands } from "../../shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { sidebarFolderExpansionKeys } from "../Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { toastManager } from "../ui/toast";
import {
  readSidebarProjectsSectionOpen,
  subscribeLocateActiveSidebarThread,
  subscribeOpenCreateWorkspace,
  writeSidebarProjectsSectionOpen,
} from "./prismuxSidebarQuickNav.logic";
import { formatAgentBrandName, resolveProviderEntryDisplayName } from "../../prismux/agentBrand";
import {
  areAllProjectsCollapsed,
  buildOrcaActivityItem,
  computeCollapseAllProjectsNextExpanded,
  createOrcaSidebarShortcutHandler,
  DEFAULT_ORCA_PROJECTS_PREFS,
  filterOrcaActivityItems,
  summarizeOrcaActivityBadge,
  writeOrcaProjectsPrefs,
  type OrcaActivityItem,
  type OrcaProjectsPrefs,
} from "./orcaProjects/orcaProjects.logic";
import { type SidebarSources, EMPTY_PROVIDER_ENTRIES } from "./useSidebarSources";
import { type SidebarThreadRows, threadShellKey } from "./useSidebarThreadRows";
import type { SidebarThreadCommands } from "./useSidebarThreadCommands";
import type { SidebarThreadDrag } from "./useSidebarThreadDrag";
import type { SidebarProjectOrder } from "./useSidebarProjectOrder";
import type { SidebarWorkspaces } from "./useSidebarWorkspaces";

/** 聚合代理活动，连接列表定位、分组折叠与工作区快捷操作。 */
export function useSidebarActivity(
  sources: SidebarSources,
  rows: SidebarThreadRows,
  commands: SidebarThreadCommands,
  drag: SidebarThreadDrag,
  order: SidebarProjectOrder,
  workspaces: SidebarWorkspaces,
) {
  const gt = useGT();
  const {
    providerEntriesByEnvironment,
    projectDisplayNameByKey,
    localLastVisitedAtById,
    orcaPrefs,
    setOrcaPrefs,
    projectGroups,
    setProjectExpanded,
    orcaCopy,
    sidebarContentRef,
  } = sources;
  const {
    listedThreads,
    projectFolders,
    routeRowThreadKey,
    sectionByThreadKey,
    workingShelfExpanded,
    toggleWorkingShelf,
    settledShelfExpanded,
    toggleSettledShelf,
    routeThreadKey,
  } = rows;
  const { settleThreads } = commands;
  const { threadListRef } = drag;
  const { projectHostKeyByProjectKey } = order;
  const { handleOpenCreateWorkspace } = workspaces;

  const visitThreadCommand = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const [collapsedHostKeys, setCollapsedHostKeys] = useState<ReadonlySet<string>>(() => new Set());
  const toggleHostGroupCollapsed = (hostKey: string) => {
    setCollapsedHostKeys((prev) => {
      const next = new Set(prev);
      if (next.has(hostKey)) {
        next.delete(hostKey);
      } else {
        next.add(hostKey);
      }
      return next;
    });
  };
  const activitySearchInputRef = useRef<HTMLInputElement>(null);
  const [activitySearchQuery, setActivitySearchQuery] = useState("");
  const markThreadVisitedLocal = useUiStateStore((store) => store.markThreadVisited);
  const [projectsSectionOpen, setProjectsSectionOpen] = useState<boolean>(() =>
    readSidebarProjectsSectionOpen(),
  );
  const [activityViewActive, setActivityViewActive] = useState(false);

  const orcaActivityItems: readonly OrcaActivityItem[] = (() => {
    return listedThreads.map((thread) => {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const envProviders =
        providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES;
      const providerEntry =
        envProviders.get(thread.modelSelection?.instanceId ?? thread.providerInstanceId) ?? null;
      const projectName =
        projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? "";
      return buildOrcaActivityItem({
        thread,
        localLastVisitedAt: localLastVisitedAtById[key],
        projectName,
        providerDriverKind: providerEntry?.driverKind ?? null,
        providerLabel: providerEntry
          ? resolveProviderEntryDisplayName(providerEntry)
          : formatAgentBrandName(thread.providerInstanceId),
      });
    });
  })();

  const orcaActivityBadge = (() => {
    const scopeFiltered = filterOrcaActivityItems(
      orcaActivityItems,
      { ...orcaPrefs, unreadOnly: false },
      "",
    );
    return summarizeOrcaActivityBadge(scopeFiltered);
  })();

  const handleUpdateOrcaPrefs = useStableCallback((patch: Partial<OrcaProjectsPrefs>) => {
    setOrcaPrefs((prev) => {
      const next: OrcaProjectsPrefs = { ...prev, ...patch };
      writeOrcaProjectsPrefs(next);
      return next;
    });
  });

  const handleResetOrcaActivityFilters = useStableCallback(() => {
    setActivitySearchQuery("");
    handleUpdateOrcaPrefs({
      unreadOnly: DEFAULT_ORCA_PROJECTS_PREFS.unreadOnly,
      hideAutomationCreated: DEFAULT_ORCA_PROJECTS_PREFS.hideAutomationCreated,
      hideCliCreated: DEFAULT_ORCA_PROJECTS_PREFS.hideCliCreated,
    });
  });

  const handleToggleProjectsOpen = useStableCallback(() => {
    setProjectsSectionOpen((prev) => {
      const next = !prev;
      writeSidebarProjectsSectionOpen(next);
      return next;
    });
  });

  const canToggleAllProjects =
    (projectFolders !== null && projectFolders.length > 0) || projectGroups.length > 0;
  const allProjectsCollapsed =
    projectFolders !== null && projectFolders.length > 0
      ? areAllProjectsCollapsed(projectFolders)
      : !projectsSectionOpen;

  const handleToggleCollapseAllProjects = useStableCallback(() => {
    if (projectFolders !== null && projectFolders.length > 0) {
      const nextExpanded = computeCollapseAllProjectsNextExpanded(projectFolders);
      if (nextExpanded && !projectsSectionOpen) {
        setProjectsSectionOpen(true);
        writeSidebarProjectsSectionOpen(true);
      }
      for (const folder of projectFolders) {
        setProjectExpanded(sidebarFolderExpansionKeys(folder.group), nextExpanded);
      }
      return;
    }
    if (projectGroups.length > 0) {
      const nextExpanded = !projectsSectionOpen;
      setProjectsSectionOpen(nextExpanded);
      writeSidebarProjectsSectionOpen(nextExpanded);
      for (const group of projectGroups) {
        setProjectExpanded(sidebarFolderExpansionKeys(group), nextExpanded);
      }
      return;
    }
    const nextExpanded = !projectsSectionOpen;
    setProjectsSectionOpen(nextExpanded);
    writeSidebarProjectsSectionOpen(nextExpanded);
  });

  const handleToggleActivityView = useStableCallback(() => {
    setActivityViewActive((prev) => {
      const next = !prev;
      if (next && !projectsSectionOpen) {
        setProjectsSectionOpen(true);
        writeSidebarProjectsSectionOpen(true);
      }
      if (next && orcaPrefs.showSearch) {
        requestAnimationFrame(() => activitySearchInputRef.current?.focus());
      }
      return next;
    });
  });

  const handleMarkItemRead = useStableCallback((item: OrcaActivityItem) => {
    const nowIso = new Date().toISOString();
    markThreadVisitedLocal(item.key, nowIso);
    void visitThreadCommand({
      environmentId: item.thread.environmentId,
      input: { threadId: item.thread.id, visitedAt: nowIso },
    });
  });

  const handleMarkAllActivityRead = useStableCallback(() => {
    const unreadItems = orcaActivityItems.filter((item) => item.isUnread);
    if (unreadItems.length === 0) return;
    const nowIso = new Date().toISOString();
    for (const item of unreadItems) {
      markThreadVisitedLocal(item.key, nowIso);
      void visitThreadCommand({
        environmentId: item.thread.environmentId,
        input: { threadId: item.thread.id, visitedAt: nowIso },
      });
    }
    toastManager.add({
      type: "success",
      title: orcaCopy.markedAllReadToast(unreadItems.length),
    });
  });

  const handleClearCompletedActivities = useStableCallback(() => {
    const clearableKeys = orcaActivityItems
      .filter((item) => item.isCompleted && item.thread.settledOverride !== "settled")
      .map((item) => item.key);
    if (clearableKeys.length === 0) return;
    settleThreads(clearableKeys);
    toastManager.add({
      type: "success",
      title: orcaCopy.clearedCompletedToast(clearableKeys.length),
    });
  });

  const handleLocateCurrentThread = useStableCallback(() => {
    if (!routeRowThreadKey) {
      toastManager.add({
        type: "info",
        title: gt("No active thread to locate"),
      });
      return;
    }
    if (!projectsSectionOpen) {
      setProjectsSectionOpen(true);
      writeSidebarProjectsSectionOpen(true);
    }
    if (activityViewActive) {
      setActivityViewActive(false);
    }
    const targetSection = sectionByThreadKey.get(routeRowThreadKey);
    if (targetSection === "working" && !workingShelfExpanded) toggleWorkingShelf();
    if (targetSection === "settled" && !settledShelfExpanded) toggleSettledShelf();
    if (projectFolders !== null) {
      for (const folder of projectFolders) {
        const containsRoute =
          folder.threads.some((t) => threadShellKey(t) === routeRowThreadKey) ||
          folder.hiddenThreads.some((t) => threadShellKey(t) === routeRowThreadKey);
        if (containsRoute) {
          const folderHostKey =
            projectHostKeyByProjectKey.get(folder.group.projectKey) ??
            String(folder.group.environmentId);
          if (collapsedHostKeys.has(folderHostKey)) {
            setCollapsedHostKeys((prev) => {
              const next = new Set(prev);
              next.delete(folderHostKey);
              return next;
            });
          }
          if (folder.collapsed) {
            setProjectExpanded(sidebarFolderExpansionKeys(folder.group), true);
          }
          break;
        }
      }
    }
    requestAnimationFrame(() => {
      const listRoot = threadListRef.current ?? sidebarContentRef.current;
      if (!listRoot) return;
      const rows = listRoot.querySelectorAll<HTMLElement>("[data-sidebar-row]");
      let fallbackRow: HTMLElement | null = null;
      for (const row of rows) {
        if (routeThreadKey !== null && row.dataset.sidebarRow === routeThreadKey) {
          row.scrollIntoView({ block: "center", behavior: "smooth" });
          row.focus({ preventScroll: true });
          return;
        }
        if (row.dataset.sidebarRow === routeRowThreadKey) {
          fallbackRow = row;
        }
      }
      if (fallbackRow) {
        fallbackRow.scrollIntoView({ block: "center", behavior: "smooth" });
        fallbackRow.focus({ preventScroll: true });
      }
    });
  });

  // Ctrl+N 仍由当前工作区创建会话，此处只接管折叠项目与新建工作区。
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 侧栏挂载期间连接全局快捷键、工具栏定位和工作区看板入口。
  useEffect(() => {
    const onOrcaShortcutKeyDown = createOrcaSidebarShortcutHandler({
      isCommandPaletteOpen,
      isModelPickerOpen,
      onToggleCollapseAllProjects: handleToggleCollapseAllProjects,
      onOpenCreateWorkspace: () => handleOpenCreateWorkspace(),
      getKeybindings: () => appAtomRegistry.get(primaryServerKeybindingsAtom),
    });
    const unregisterShortcuts = registerCommands(
      {},
      {
        capture: true,
        onKeyDown: (event) =>
          !event.isComposing && event.keyCode !== 229 && onOrcaShortcutKeyDown(event),
      },
    );

    const unsubscribeLocate = subscribeLocateActiveSidebarThread(handleLocateCurrentThread);
    const unsubscribeWorkspace = subscribeOpenCreateWorkspace(handleOpenCreateWorkspace);
    return () => {
      unregisterShortcuts();
      unsubscribeLocate();
      unsubscribeWorkspace();
    };
  }, [handleLocateCurrentThread, handleOpenCreateWorkspace, handleToggleCollapseAllProjects]);

  return {
    collapsedHostKeys,
    toggleHostGroupCollapsed,
    activitySearchInputRef,
    activitySearchQuery,
    setActivitySearchQuery,
    projectsSectionOpen,
    activityViewActive,
    orcaActivityItems,
    orcaActivityBadge,
    handleUpdateOrcaPrefs,
    handleResetOrcaActivityFilters,
    handleToggleProjectsOpen,
    canToggleAllProjects,
    allProjectsCollapsed,
    handleToggleCollapseAllProjects,
    handleToggleActivityView,
    handleMarkItemRead,
    handleMarkAllActivityRead,
    handleClearCompletedActivities,
  };
}

export type SidebarActivity = ReturnType<typeof useSidebarActivity>;
