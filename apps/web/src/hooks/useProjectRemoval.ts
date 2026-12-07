import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@prismux/client-runtime/environment";
import { planProjectRemoval } from "@prismux/client-runtime/state/projects";
import { mapAtomCommandResult, settlePromise } from "@prismux/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@prismux/core-contracts";
import { useRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { clearDraftSendState } from "../components/chat/draftSendState";
import { disarmFreshSession } from "../components/chat/freshSessionArms";
import { clearProjectFileQueryDataForWorkspace } from "../components/files/projectFilesQueryState";
import { isChiefWorkspaceProject } from "../components/sidebar/sidebarWorkspaceGrouping";
import { toastManager } from "../components/ui/toast";
import { useWorkspaceTabsStore } from "../components/workspace/workspaceTabsStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { getActiveLocale, m as resolveMessage } from "../i18n/messages";
import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { closeWorkspaceTabsForThread } from "../lib/ephemeralNewThread";
import { clearThreadTerminalFocus } from "../lib/terminalFocus";
import { readLocalApi } from "../localApi";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import type { SidebarProjectGroupMember, SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import {
  readProjects,
  readThreadShell,
  readThreadShells,
  useProjects,
  useThreadShells,
  waitForProjectRemoval,
} from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentsWithScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../threadRoutes";
import { useNewThreadHandler } from "./useHandleNewThread";
import { checkProjectAccess, reportProjectFailure } from "./useProjectGroupUpdate";

export interface ProjectRemovalInput {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
  readonly group: Pick<SidebarProjectSnapshot, "displayName" | "memberProjects"> & {
    readonly projectKey?: string | undefined;
  };
  readonly allMembers?: ReadonlyArray<SidebarProjectGroupMember> | undefined;
  readonly hasOtherMembers?: boolean | undefined;
  /**
   * When `true`, permanently deletes BOTH the Prismux project record AND the project's
   * physical folder on disk (irreversible). Defaults to `false` (remove record only).
   */
  readonly deleteFolderOnDisk?: boolean | undefined;
  /**
   * Caller-specific navigation when the entire group has been removed (e.g. returning to
   * `/settings/projects` in settings). When omitted, safely navigates away from the removed
   * project/thread/draft to another surviving session or default draft.
   */
  readonly onWholeGroupRemoved?: (() => void) | undefined;
}

export interface ProjectRemovalOutcome {
  readonly removed: boolean;
  readonly isWholeGroup: boolean;
  readonly removedMemberKeys: ReadonlySet<string>;
}

/**
 * Closes all open workspace tabs bound to threads or drafts of removed project members,
 * including pinned tabs and embedded tool panes (`terminal` / `diff` / `files` / `browser`)
 * hosted on those threads.
 */
export function closeWorkspaceTabsForRemovedProject(input: {
  readonly removedThreadRefs: ReadonlyArray<ScopedThreadRef>;
  readonly removedDraftIds: ReadonlySet<string>;
}): void {
  const removedThreadKeys = new Set<string>();
  for (const threadRef of input.removedThreadRefs) {
    removedThreadKeys.add(scopedThreadKey(threadRef));
    closeWorkspaceTabsForThread(threadRef, { includePinned: true });
  }

  const tabsStore = useWorkspaceTabsStore.getState();
  const tabIdsToClose: string[] = [];
  for (const tab of Object.values(tabsStore.tabs)) {
    if (tab.kind === "draft" && tab.draftId && input.removedDraftIds.has(tab.draftId)) {
      tabIdsToClose.push(tab.id);
      continue;
    }
    if (tab.hostThreadRef && removedThreadKeys.has(scopedThreadKey(tab.hostThreadRef))) {
      tabIdsToClose.push(tab.id);
      continue;
    }
    if (
      tab.environmentId &&
      tab.threadId &&
      removedThreadKeys.has(scopedThreadKey(scopeThreadRef(tab.environmentId, tab.threadId)))
    ) {
      tabIdsToClose.push(tab.id);
    }
  }
  for (const tabId of tabIdsToClose) {
    tabsStore.closeTab(tabId);
  }
}

/**
 * Single Source of Truth (SSOT) hook for safely removing a project group or individual checkouts
 * without ever deleting files on disk. Shared by `ProjectSettingsPanel` and `Sidebar`.
 */
export function useProjectRemoval() {
  const projects = useProjects();
  const threads = useThreadShells();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });

  const environmentRefs = [...new Set(projects.map((project) => project.environmentId))].map(
    (environmentId) => ({ environmentId }),
  );
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environmentRefs,
    AuthOrchestrationOperateScope,
  );

  const canRemoveProjectMembers = (
    members: ReadonlyArray<Pick<SidebarProjectGroupMember, "environmentId">>,
  ): boolean =>
    members.length > 0 &&
    members.every((member) => operableEnvironmentIds.has(member.environmentId));

  const canRemoveProjectGroup = (group: {
    readonly memberProjects: ReadonlyArray<Pick<SidebarProjectGroupMember, "environmentId">>;
  }): boolean => canRemoveProjectMembers(group.memberProjects);

  const canDeleteProjectMembers = (
    members: ReadonlyArray<
      Pick<SidebarProjectGroupMember, "environmentId" | "workspaceRoot" | "isScratch">
    >,
  ): boolean =>
    members.length > 0 &&
    members.every(
      (member) =>
        !member.isScratch &&
        !isChiefWorkspaceProject(member) &&
        operableEnvironmentIds.has(member.environmentId),
    );

  const canDeleteProjectGroup = (group: {
    readonly isScratch?: boolean | undefined;
    readonly memberProjects: ReadonlyArray<
      Pick<SidebarProjectGroupMember, "environmentId" | "workspaceRoot" | "isScratch">
    >;
  }): boolean => !group.isScratch && canDeleteProjectMembers(group.memberProjects);

  const removeProjectMembers = async (
    input: ProjectRemovalInput,
  ): Promise<ProjectRemovalOutcome> => {
    const {
      members,
      group,
      hasOtherMembers = false,
      deleteFolderOnDisk = false,
      onWholeGroupRemoved,
    } = input;
    const allMembers = input.allMembers ?? group.memberProjects;
    const isZh = getActiveLocale().toLowerCase().startsWith("zh");
    const failureTitle = deleteFolderOnDisk
      ? isZh
        ? "删除项目失败"
        : "Failed to delete project"
      : resolveMessage(msg("Failed to remove project"));

    if (
      deleteFolderOnDisk &&
      members.some((member) => member.isScratch || isChiefWorkspaceProject(member))
    ) {
      toastManager.add({
        type: "warning",
        title: isZh ? "受保护的工作区不可删除磁盘目录" : "Protected workspace cannot be deleted",
        description: isZh
          ? "秘书专属工作区与临时工作区受系统保护，不允许删除其磁盘文件夹。"
          : "Chief secretary and scratch workspaces are protected and cannot be deleted from disk.",
      });
      return { removed: false, isWholeGroup: false, removedMemberKeys: new Set() };
    }

    if (checkProjectAccess(members, failureTitle)) {
      return { removed: false, isWholeGroup: false, removedMemberKeys: new Set() };
    }
    const api = readLocalApi();
    if (!api) {
      return { removed: false, isWholeGroup: false, removedMemberKeys: new Set() };
    }

    const unloadedThreadCount = readUnloadedThreadCount(members, threads);
    const { projectThreads, isWholeGroup, confirmationMessage: baseConfirmation } =
      planProjectRemoval(
        {
          members,
          groupMemberCount: group.memberProjects.length,
          hasOtherMembers,
          displayName: group.displayName,
          threads,
          unloadedThreadCount,
        },
        resolveMessage,
      );
    const totalThreads = projectThreads.length + unloadedThreadCount;
    const folderPaths = [...new Set(members.map((member) => member.workspaceRoot))];
    const confirmationMessage = deleteFolderOnDisk
      ? isZh
        ? [
            `确定彻底删除项目「${group.displayName}」及其磁盘文件夹吗？`,
            `此操作将永久删除以下本地文件夹中的全部文件（不会进入回收站，且无法恢复）：`,
            ...folderPaths.map((folder) => `• ${folder}`),
            ...(totalThreads > 0
              ? [`同时将删除该项目下的 ${totalThreads} 个会话记录。`]
              : []),
          ].join("\n")
        : [
            `Permanently delete project "${group.displayName}" and its folder on disk?`,
            "This will permanently delete all files in the following local folder(s) (bypasses Trash/Recycle Bin and cannot be undone):",
            ...folderPaths.map((folder) => `• ${folder}`),
            ...(totalThreads > 0
              ? [`This will also delete ${totalThreads} thread(s) in this project.`]
              : []),
          ].join("\n")
      : baseConfirmation;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(confirmationMessage, {
        variant: "destructive",
        ...(deleteFolderOnDisk ? { initialFocus: "cancel" as const } : {}),
      }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) {
      return { removed: false, isWholeGroup, removedMemberKeys: new Set() };
    }
    if (checkProjectAccess(members, failureTitle)) {
      return { removed: false, isWholeGroup, removedMemberKeys: new Set() };
    }

    const draftStore = useComposerDraftStore.getState();
    const removedMemberKeys = new Set(
      members.map((member) => scopedProjectKey(scopeProjectRef(member.environmentId, member.id))),
    );
    const remainingMember = allMembers.find(
      (candidate) =>
        !members.some(
          (member) =>
            member.environmentId === candidate.environmentId && member.id === candidate.id,
        ),
    );

    // Snapshot route context before deletions and draft cleanup clear entity stores.
    const requestingRouteHref = router.state.location.href;
    const currentPathname = router.state.location.pathname;
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const currentRouteTarget = resolveThreadRouteTarget(currentRouteParams);
    let wasOnRemovedProjectRoute = false;
    if (currentRouteTarget?.kind === "server") {
      const routeThread =
        projectThreads.find(
          (candidate) =>
            candidate.environmentId === currentRouteTarget.threadRef.environmentId &&
            candidate.id === currentRouteTarget.threadRef.threadId,
        ) ?? readThreadShell(currentRouteTarget.threadRef);
      if (
        routeThread &&
        removedMemberKeys.has(
          scopedProjectKey(scopeProjectRef(routeThread.environmentId, routeThread.projectId)),
        )
      ) {
        wasOnRemovedProjectRoute = true;
      }
    } else if (currentRouteTarget?.kind === "draft" && !remainingMember) {
      const draftSession = draftStore.getDraftSession(currentRouteTarget.draftId);
      if (
        draftSession &&
        removedMemberKeys.has(
          scopedProjectKey(scopeProjectRef(draftSession.environmentId, draftSession.projectId)),
        )
      ) {
        wasOnRemovedProjectRoute = true;
      }
    } else if (
      isWholeGroup &&
      !hasOtherMembers &&
      group.projectKey &&
      currentPathname.startsWith("/projects/")
    ) {
      const routeProjectKey =
        typeof (currentRouteParams as Record<string, unknown>).projectKey === "string"
          ? ((currentRouteParams as Record<string, unknown>).projectKey as string)
          : null;
      if (routeProjectKey === group.projectKey) {
        wasOnRemovedProjectRoute = true;
      }
    }

    const removedThreadRefs: ScopedThreadRef[] = [];
    const removedDraftIds = new Set<string>();

    for (const member of members) {
      if (checkProjectAccess([member], failureTitle)) {
        return { removed: false, isWholeGroup, removedMemberKeys };
      }
      const memberThreads = projectThreads.filter(
        (thread) => thread.environmentId === member.environmentId && thread.projectId === member.id,
      );
      const result = mapAtomCommandResult(
        await deleteProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            force: true,
            ...(deleteFolderOnDisk ? { deleteFolderOnDisk: true } : {}),
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        reportProjectFailure(
          deleteFolderOnDisk
            ? isZh
              ? `删除项目「${member.title}」失败`
              : `Failed to delete "${member.title}"`
            : resolveMessage(msg('Failed to remove "{title}"', { title: member.title })),
          result,
        );
        return { removed: false, isWholeGroup, removedMemberKeys };
      }

      const projectRef = scopeProjectRef(member.environmentId, member.id);
      await waitForProjectRemoval(projectRef);
      clearProjectFileQueryDataForWorkspace(member.environmentId, member.workspaceRoot);

      const memberThreadRefs = memberThreads.map((thread) =>
        scopeThreadRef(thread.environmentId, thread.id),
      );
      releaseProjectDraftUploads(projectRef, memberThreadRefs);

      for (const thread of memberThreads) {
        const ref = scopeThreadRef(thread.environmentId, thread.id);
        const threadKey = scopedThreadKey(ref);
        removedThreadRefs.push(ref);
        clearThreadPreviewState(ref);
        clearDraftSendState(threadKey);
        clearThreadTerminalFocus(ref);
        disarmFreshSession(threadKey);
        useRightPanelStore.getState().removeThread(ref);
        useDiffPanelStore.getState().removeThread(ref);
        usePreviewMiniPlayerStore.getState().removeThread(ref);
        if (thread.worktreePath) {
          clearProjectFileQueryDataForWorkspace(thread.environmentId, thread.worktreePath);
        }
      }

      const projectDraftThread = draftStore.getDraftThreadByProjectRef(projectRef);
      if (projectDraftThread && remainingMember) {
        draftStore.setDraftThreadContext(projectDraftThread.draftId, {
          projectRef: scopeProjectRef(remainingMember.environmentId, remainingMember.id),
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
        });
      } else if (projectDraftThread) {
        removedDraftIds.add(projectDraftThread.draftId);
        draftStore.clearDraftThread(projectDraftThread.draftId);
        clearDraftSendState(projectDraftThread.draftId);
        disarmFreshSession(projectDraftThread.draftId);
        const draftRouteKey = scopedThreadKey(
          scopeThreadRef(projectDraftThread.environmentId, projectDraftThread.threadId),
        );
        clearDraftSendState(draftRouteKey);
        disarmFreshSession(draftRouteKey);
      }

      // Also clear any additional draft sessions bound to this removed member when no checkout remains.
      if (!remainingMember && draftStore.draftThreadsByThreadKey) {
        for (const [draftKey, draftState] of Object.entries(draftStore.draftThreadsByThreadKey)) {
          if (
            draftState.environmentId !== member.environmentId ||
            draftState.projectId !== member.id
          ) {
            continue;
          }
          removedDraftIds.add(draftKey);
          draftStore.clearDraftThread(
            draftKey as Parameters<typeof draftStore.clearDraftThread>[0],
          );
          clearDraftSendState(draftKey);
          disarmFreshSession(draftKey);
        }
      }

      draftStore.clearProjectDraftThreadId(projectRef);
    }

    closeWorkspaceTabsForRemovedProject({
      removedThreadRefs,
      removedDraftIds,
    });

    if (onWholeGroupRemoved) {
      if (isWholeGroup && !hasOtherMembers) {
        onWholeGroupRemoved();
      }
    } else if (wasOnRemovedProjectRoute && router.state.location.href === requestingRouteHref) {
      const survivingThread = readThreadShells().find(
        (candidate) =>
          candidate.archivedAt === null &&
          candidate.deletedAt == null &&
          candidate.lineage.sideChat !== true &&
          candidate.lineage.relationshipToParent !== "subagent" &&
          !removedMemberKeys.has(
            scopedProjectKey(scopeProjectRef(candidate.environmentId, candidate.projectId)),
          ),
      );
      if (survivingThread) {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(survivingThread.environmentId, survivingThread.id),
          ),
          replace: true,
        });
      } else {
        const survivingProject = readProjects().find(
          (candidate) =>
            candidate.archivedAt == null &&
            !removedMemberKeys.has(
              scopedProjectKey(scopeProjectRef(candidate.environmentId, candidate.id)),
            ),
        );
        if (survivingProject) {
          void handleNewThread(
            scopeProjectRef(survivingProject.environmentId, survivingProject.id),
            {
              replace: true,
              ephemeral: true,
            },
          );
        } else {
          void router.navigate({ to: "/", replace: true });
        }
      }
    }

    return {
      removed: true,
      isWholeGroup,
      removedMemberKeys,
    };
  };

  const removeProjectGroup = (
    group: SidebarProjectSnapshot,
    options?: { readonly onWholeGroupRemoved?: (() => void) | undefined },
  ) =>
    removeProjectMembers({
      members: group.memberProjects,
      group,
      allMembers: group.memberProjects,
      hasOtherMembers: false,
      ...(options?.onWholeGroupRemoved ? { onWholeGroupRemoved: options.onWholeGroupRemoved } : {}),
    });

  const deleteProjectMembers = (
    input: Omit<ProjectRemovalInput, "deleteFolderOnDisk">,
  ): Promise<ProjectRemovalOutcome> =>
    removeProjectMembers({
      ...input,
      deleteFolderOnDisk: true,
    });

  const deleteProjectGroup = (
    group: SidebarProjectSnapshot,
    options?: { readonly onWholeGroupRemoved?: (() => void) | undefined },
  ) =>
    deleteProjectMembers({
      members: group.memberProjects,
      group,
      allMembers: group.memberProjects,
      hasOtherMembers: false,
      ...(options?.onWholeGroupRemoved ? { onWholeGroupRemoved: options.onWholeGroupRemoved } : {}),
    });

  return {
    canRemoveProjectMembers,
    canRemoveProjectGroup,
    canDeleteProjectMembers,
    canDeleteProjectGroup,
    removeProjectMembers,
    removeProjectGroup,
    deleteProjectMembers,
    deleteProjectGroup,
  };
}
