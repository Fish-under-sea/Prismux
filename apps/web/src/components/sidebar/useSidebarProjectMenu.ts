import { useGT } from "gt-react";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { m } from "../../i18n/messages";
import { scopeProjectRef, scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  primaryWorkspaceId,
  type ContextMenuSource,
  type ScopedProjectRef,
} from "@prismux/core-contracts";
import { useState } from "react";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import {
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { useProjectRemoval } from "../../hooks/useProjectRemoval";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { readEnvironmentScope } from "../../state/session";
import { useStableCallback } from "../../hooks/useStableCallback";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  computeAdjacentMoveTarget,
  isChiefWorkspaceGroup,
  isChiefWorkspacePath,
  isChiefWorkspaceProject,
  isDefaultLikeWorkspaceBranch,
  type SidebarWorkspaceGroup,
} from "./sidebarWorkspaceGrouping";
import { useRightPanelStore } from "../../rightPanelStore";
import type { SidebarSources } from "./useSidebarSources";
import type { SidebarThreadCommands } from "./useSidebarThreadCommands";
import type { SidebarProjectOrder } from "./useSidebarProjectOrder";
import type { SidebarWorkspaces } from "./useSidebarWorkspaces";

/** 构建项目与工作区菜单，按当前权限和排序范围执行操作。 */
export function useSidebarProjectMenu(
  sources: SidebarSources,
  commands: SidebarThreadCommands,
  order: SidebarProjectOrder,
  workspaces: SidebarWorkspaces,
) {
  const gt = useGT();
  const {
    isMobile,
    setOpenMobile,
    router,
    projectGroupingSettings,
    projects,
    handleNewThread,
    orcaCopy,
    copyPathToClipboard,
    useOrcaCompactTree,
    projectGroups,
  } = sources;
  const { navigateToThread } = commands;
  const {
    visibleWorkspaceKeysByProjectKey,
    commitWorkspaceReorder,
    projectHostKeyByProjectKey,
    flattenedPrimaryByProjectKey,
    commitProjectReorder,
  } = order;
  const { setRenamingWorkspace, setDeletingWorkspace, handleOpenCreateWorkspaceForGroup } =
    workspaces;

  const resetWorkspaceBranchCommand = useAtomCommand(projectEnvironment.resetWorkspaceBranch, {
    reportFailure: false,
  });
  const resetWorkspaceOrderInStore = useUiStateStore((store) => store.resetWorkspaceOrder);
  const [resettingBranchWorkspaceKey, setResettingBranchWorkspaceKey] = useState<string | null>(
    null,
  );

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const { canPinProjectGroup: canPinProject, setProjectGroupPinned } = useProjectPin();
  const { canRemoveProjectGroup, removeProjectGroup, canDeleteProjectGroup, deleteProjectGroup } =
    useProjectRemoval();
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    if (isMobile) setOpenMobile(false);
    void handleNewThread(scopeProjectRef(group.environmentId, group.id), {
      workspaceId: primaryWorkspaceId(group.id),
      worktreePath: null,
      envMode: "local",
      forceNew: true,
      ephemeral: true,
    });
  });

  const startThreadInWorkspace = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      workspace: SidebarWorkspaceGroup,
      forceNew: boolean = false,
    ) => {
      if (isMobile) setOpenMobile(false);
      const envId = workspace.environmentId ?? group.environmentId;
      const projId = workspace.projectId ?? group.id;
      void handleNewThread(scopeProjectRef(envId, projId), {
        workspaceId: workspace.workspaceId ?? primaryWorkspaceId(projId),
        worktreePath: workspace.worktreePath,
        ...(workspace.isPrimary ? {} : { branch: workspace.branch }),
        envMode: workspace.worktreePath ? "worktree" : "local",
        forceNew,
        ephemeral: true,
      });
    },
  );

  const handleResetPrimaryWorkspaceBranch = useStableCallback(
    (group: SidebarProjectSnapshot, workspace: SidebarWorkspaceGroup) => {
      if (!workspace.isPrimary || isChiefWorkspacePath(group.workspaceRoot)) return;
      const envId = workspace.environmentId ?? group.environmentId;
      const projId = workspace.projectId ?? group.id;
      const workspaceId = workspace.workspaceId ?? primaryWorkspaceId(projId);
      if (resettingBranchWorkspaceKey === workspace.workspaceKey) return;
      setResettingBranchWorkspaceKey(workspace.workspaceKey);
      void (async () => {
        try {
          const result = await resetWorkspaceBranchCommand({
            environmentId: envId,
            input: { workspaceId },
          });
          if (result._tag === "Failure") {
            if (!isAtomCommandInterrupted(result)) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: orcaCopy.workspaceBranchResetFailedTitle,
                  description:
                    thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                    gt("An error occurred."),
                }),
              );
            }
          } else {
            const nextBranch = result.value.branch?.trim() || "main";
            toastManager.add({
              type: "success",
              title: orcaCopy.workspaceBranchResetToast(nextBranch),
            });
          }
        } catch (error) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: orcaCopy.workspaceBranchResetFailedTitle,
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        setResettingBranchWorkspaceKey((current) =>
          current === workspace.workspaceKey ? null : current,
        );
      })();
    },
  );

  const handleWorkspaceCardContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      workspace: SidebarWorkspaceGroup,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      const envId = workspace.environmentId ?? group.environmentId;
      const workspaceId = workspace.workspaceId;
      const workspacePath = workspace.worktreePath ?? group.workspaceRoot;
      const primaryThread = workspace.threads[0] ?? null;
      const canOperate = readEnvironmentScope(envId, AuthOrchestrationOperateScope);
      const siblingWorkspaceKeys = visibleWorkspaceKeysByProjectKey.get(group.projectKey) ?? [];
      const moveUpTarget = computeAdjacentMoveTarget(
        siblingWorkspaceKeys,
        workspace.workspaceKey,
        "up",
      );
      const moveDownTarget = computeAdjacentMoveTarget(
        siblingWorkspaceKeys,
        workspace.workspaceKey,
        "down",
      );
      const hasManualWorkspaceOrder =
        (useUiStateStore.getState().workspaceOrderByProjectKey[group.projectKey]?.length ?? 0) > 0;
      const reorderWorkspaceMenuItems = [
        ...(siblingWorkspaceKeys.length > 1
          ? [
              {
                id: "move-workspace-up",
                label: orcaCopy.moveBranchUpAction,
                icon: "arrow-up" as const,
                disabled: moveUpTarget === null,
                separatorBefore: true,
              },
              {
                id: "move-workspace-down",
                label: orcaCopy.moveBranchDownAction,
                icon: "arrow-down" as const,
                disabled: moveDownTarget === null,
              },
            ]
          : []),
        ...(hasManualWorkspaceOrder
          ? [
              {
                id: "reset-workspace-order",
                label: orcaCopy.resetBranchOrderAction,
                icon: "rotate-ccw" as const,
                separatorBefore: siblingWorkspaceKeys.length <= 1,
              },
            ]
          : []),
      ];
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              {
                id: "new-session",
                label: gt("New session in workspace"),
                icon: "message-square-plus",
              },
              ...(workspace.isPrimary &&
              workspaceId !== null &&
              !isChiefWorkspacePath(group.workspaceRoot) &&
              workspace.branch &&
              !isDefaultLikeWorkspaceBranch(workspace.branch)
                ? [
                    {
                      id: "reset-default-branch",
                      label: orcaCopy.resetToDefaultBranchAction,
                      icon: "rotate-ccw" as const,
                      disabled: !canOperate,
                    },
                  ]
                : []),
              ...(workspaceId !== null
                ? [
                    {
                      id: "rename-workspace",
                      label: gt("Rename workspace"),
                      icon: "pencil",
                      disabled: !canOperate,
                    },
                  ]
                : []),
              ...(primaryThread
                ? [
                    {
                      id: "open-files",
                      label: orcaCopy.openWorkspaceFilesTooltip,
                      icon: "folder-tree",
                    },
                  ]
                : []),
              {
                id: "copy-workspace-path",
                label: gt("Copy workspace path"),
                icon: "copy",
              },
              ...reorderWorkspaceMenuItems,
              ...(workspaceId !== null
                ? [
                    {
                      id: "delete-workspace",
                      label: gt("Delete workspace"),
                      icon: "trash",
                      destructive: true,
                      separatorBefore: true,
                      disabled: isChiefWorkspacePath(group.workspaceRoot) || !canOperate,
                    },
                  ]
                : []),
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-session":
            startThreadInWorkspace(group, workspace, true);
            return;
          case "reset-default-branch":
            handleResetPrimaryWorkspaceBranch(group, workspace);
            return;
          case "rename-workspace":
            if (workspaceId !== null) {
              setRenamingWorkspace({
                environmentId: envId,
                workspaceId,
                title: workspace.title,
              });
            }
            return;
          case "open-files":
            if (primaryThread) {
              const targetRef = scopeThreadRef(primaryThread.environmentId, primaryThread.id);
              useRightPanelStore.getState().open(targetRef, "files");
              void navigateToThread(targetRef);
            }
            return;
          case "copy-workspace-path":
            copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "move-workspace-up":
            if (moveUpTarget) {
              commitWorkspaceReorder(
                group.projectKey,
                siblingWorkspaceKeys,
                workspace.workspaceKey,
                moveUpTarget.targetId,
                moveUpTarget.placement,
              );
            }
            return;
          case "move-workspace-down":
            if (moveDownTarget) {
              commitWorkspaceReorder(
                group.projectKey,
                siblingWorkspaceKeys,
                workspace.workspaceKey,
                moveDownTarget.targetId,
                moveDownTarget.placement,
              );
            }
            return;
          case "reset-workspace-order":
            resetWorkspaceOrderInStore(group.projectKey);
            return;
          case "delete-workspace":
            if (workspaceId !== null && !isChiefWorkspacePath(group.workspaceRoot)) {
              setDeletingWorkspace({
                environmentId: envId,
                workspaceId,
                title: workspace.title,
                isWorktree: workspace.kind === "worktree" && workspace.worktreePath !== null,
              });
            }
            return;
        }
      })();
    },
  );

  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const targetHostKey =
          projectHostKeyByProjectKey.get(group.projectKey) ?? String(group.environmentId);
        const flattenedPrimary = flattenedPrimaryByProjectKey.get(group.projectKey) ?? null;
        const flattenedPrimaryThread = flattenedPrimary?.threads[0] ?? null;
        const canOperatePrimary = readEnvironmentScope(
          flattenedPrimary?.environmentId ?? group.environmentId,
          AuthOrchestrationOperateScope,
        );
        const siblingGroups = useOrcaCompactTree
          ? projectGroups.filter(
              (entry) =>
                Boolean(entry.pinned) === Boolean(group.pinned) &&
                (projectHostKeyByProjectKey.get(entry.projectKey) ??
                  String(entry.environmentId)) === targetHostKey &&
                !isChiefWorkspacePath(entry.workspaceRoot) &&
                !(
                  entry.memberProjects.length > 0 &&
                  entry.memberProjects.every((member) => isChiefWorkspaceProject(member))
                ),
            )
          : projectGroups.filter(
              (entry) =>
                Boolean(entry.pinned) === Boolean(group.pinned) &&
                !isChiefWorkspacePath(entry.workspaceRoot) &&
                !(
                  entry.memberProjects.length > 0 &&
                  entry.memberProjects.every((member) => isChiefWorkspaceProject(member))
                ),
            );
        const siblingKeys = siblingGroups.map((entry) => entry.projectKey);
        const moveUpTarget = computeAdjacentMoveTarget(siblingKeys, group.projectKey, "up");
        const moveDownTarget = computeAdjacentMoveTarget(siblingKeys, group.projectKey, "down");
        const hasManualWorkspaceOrder =
          (useUiStateStore.getState().workspaceOrderByProjectKey[group.projectKey]?.length ?? 0) >
          0;
        const reorderMenuItems = [
          ...(siblingKeys.length > 1
            ? [
                {
                  id: "move-up",
                  label: gt("Move project up"),
                  icon: "arrow-up",
                  disabled: moveUpTarget === null,
                  separatorBefore: true,
                },
                {
                  id: "move-down",
                  label: gt("Move project down"),
                  icon: "arrow-down",
                  disabled: moveDownTarget === null,
                },
              ]
            : []),
          ...(hasManualWorkspaceOrder
            ? [
                {
                  id: "reset-workspace-order",
                  label: orcaCopy.resetBranchOrderAction,
                  icon: "rotate-ccw",
                  separatorBefore: siblingKeys.length <= 1,
                },
              ]
            : []),
        ];
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-workspace", label: orcaCopy.newWorkspaceTooltip, icon: "folder-plus" },
              {
                id: "new-thread",
                label: orcaCopy.newSessionInProjectRootMenuLabel,
                icon: "message-square-plus",
              },
              ...(flattenedPrimary &&
              flattenedPrimary.workspaceId !== null &&
              !isChiefWorkspacePath(group.workspaceRoot) &&
              flattenedPrimary.branch &&
              !isDefaultLikeWorkspaceBranch(flattenedPrimary.branch)
                ? [
                    {
                      id: "reset-default-branch",
                      label: orcaCopy.resetToDefaultBranchAction,
                      icon: "rotate-ccw" as const,
                      disabled: !canOperatePrimary,
                    },
                  ]
                : []),
              ...(flattenedPrimaryThread
                ? [
                    {
                      id: "open-files",
                      label: orcaCopy.openWorkspaceFilesTooltip,
                      icon: "folder-tree" as const,
                    },
                  ]
                : []),
              { id: "copy-path", label: gt("Copy path"), icon: "copy" },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt("Unpin project"), icon: "pin-off" }
                      : { id: "pin", label: gt("Pin project"), icon: "pin" },
                  ]
                : []),
              ...reorderMenuItems,
              {
                id: "project-settings",
                label: gt("Project settings"),
                icon: "settings",
                separatorBefore: reorderMenuItems.length > 0,
              },
              {
                id: "remove-project",
                label: gt("Remove project"),
                icon: "folder-minus",
                destructive: false,
                separatorBefore: true,
                disabled: !canRemoveProjectGroup(group),
              },
              ...(!group.isScratch && !isChiefWorkspaceGroup(group)
                ? [
                    {
                      id: "delete-project",
                      label: gt("Delete a project"),
                      icon: "trash",
                      destructive: true,
                      disabled: !canDeleteProjectGroup(group),
                    },
                  ]
                : []),
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-workspace":
            handleOpenCreateWorkspaceForGroup(group);

            return;
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "reset-default-branch":
            if (flattenedPrimary) {
              handleResetPrimaryWorkspaceBranch(group, flattenedPrimary);
            }
            return;
          case "open-files":
            if (flattenedPrimaryThread) {
              const targetRef = scopeThreadRef(
                flattenedPrimaryThread.environmentId,
                flattenedPrimaryThread.id,
              );
              useRightPanelStore.getState().open(targetRef, "files");
              void navigateToThread(targetRef);
            }
            return;
          case "copy-path":
            copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
            return;
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "move-up":
            if (moveUpTarget) {
              commitProjectReorder(group.projectKey, moveUpTarget.targetId, moveUpTarget.placement);
            }
            return;
          case "move-down":
            if (moveDownTarget) {
              commitProjectReorder(
                group.projectKey,
                moveDownTarget.targetId,
                moveDownTarget.placement,
              );
            }
            return;
          case "reset-workspace-order":
            resetWorkspaceOrderInStore(group.projectKey);
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
          case "remove-project":
            void removeProjectGroup(group);
            return;
          case "delete-project":
            void deleteProjectGroup(group);
            return;
        }
      })();
    },
  );

  const handlePinProjectGroup = useStableCallback((targetGroup: SidebarProjectSnapshot) => {
    setProjectGroupPinned(targetGroup, true);
  });

  const handleUnpinProjectGroup = useStableCallback((targetGroup: SidebarProjectSnapshot) => {
    setProjectGroupPinned(targetGroup, false);
  });

  return {
    resettingBranchWorkspaceKey,
    openProjectSettings,
    canPinProject,
    startThreadInProjectFolder,
    startThreadInWorkspace,
    handleResetPrimaryWorkspaceBranch,
    handleWorkspaceCardContextMenu,
    handleProjectFolderContextMenu,
    handlePinProjectGroup,
    handleUnpinProjectGroup,
  };
}

export type SidebarProjectMenu = ReturnType<typeof useSidebarProjectMenu>;
