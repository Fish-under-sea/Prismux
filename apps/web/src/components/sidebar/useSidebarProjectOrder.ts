import { useGT } from "gt-react";
import type { EnvironmentWorkspace } from "@prismux/client-runtime/state/models";
import {
  primaryWorkspaceId,
  type ContextMenuSource,
  type EnvironmentId,
  resolveEnvironmentMachineKind,
} from "@prismux/core-contracts";
import { canCreateProjectInEnvironment } from "@prismux/client-runtime/operations/projects";
import { useEffect, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { settlePromise } from "@prismux/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { desktopLocalBackendId } from "../../connection/desktopLocal";
import { getProjectOrderKey } from "@prismux/client-runtime/state/project-grouping";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useWorkspaces } from "../../state/entities";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { OrcaEnvironmentOption } from "./orcaProjects/OrcaAddProjectMenu";
import { formatLocalEnvironmentDisplayLabel } from "./orcaProjects/orcaProjects.logic";
import { attachSidebarOrderDragGhost } from "./sidebarOrderDragMotion";
import {
  PRISMUX_SIDEBAR_HOST_DRAG_MIME,
  PRISMUX_SIDEBAR_PROJECT_DRAG_MIME,
  PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME,
  canDropSidebarHost,
  canDropSidebarProject,
  canDropSidebarWorkspace,
  canReorderSidebarProject,
  canReorderSidebarWorkspace,
  computeAdjacentMoveTarget,
  computeSidebarDropPlacement,
  computeSidebarWorkspaceDropPlacement,
  groupProjectFoldersByHost,
  isChiefWorkspacePath,
  isChiefWorkspaceProject,
  resolveWorkspaceDisplayLabel,
  type SidebarDropPlacement,
  type SidebarHostDescriptor,
  type SidebarWorkspaceGroup,
} from "./sidebarWorkspaceGrouping";
import type { SidebarSources } from "./useSidebarSources";
import type { SidebarThreadRows } from "./useSidebarThreadRows";

/** 管理机器、项目与工作区的可见顺序及原生拖拽。 */
export function useSidebarProjectOrder(sources: SidebarSources, rows: SidebarThreadRows) {
  const gt = useGT();
  const {
    projectGroups,
    persistedHostOrder,
    orcaPrefs,
    environmentPresentationsList,
    orcaCopy,
    serverConfigs,
    newThreadContext,
    useOrcaCompactTree,
    persistedWorkspaceOrderByProjectKey,
    localLastVisitedAtById,
  } = sources;
  const { projectFolders, routeRowThreadKey } = rows;

  const allWorkspaces = useWorkspaces();
  const persistedProjectOrder = useUiStateStore((store) => store.projectOrder);
  const reorderProjectsInStore = useUiStateStore((store) => store.reorderProjects);
  const reorderHostsInStore = useUiStateStore((store) => store.reorderHosts);
  const resetHostOrderInStore = useUiStateStore((store) => store.resetHostOrder);
  const reorderWorkspacesInStore = useUiStateStore((store) => store.reorderWorkspaces);
  const sidebarProjectSortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  type SidebarOrderDragState =
    | {
        readonly kind: "project";
        readonly projectKey: string;
        readonly environmentId: EnvironmentId;
        readonly hostKey?: string | undefined;
        readonly pinned: boolean;
      }
    | { readonly kind: "host"; readonly hostKey: string }
    | {
        readonly kind: "workspace";
        readonly projectKey: string;
        readonly workspaceKey: string;
      };
  type SidebarOrderDropTarget =
    | {
        readonly kind: "project";
        readonly projectKey: string;
        readonly placement: SidebarDropPlacement;
      }
    | {
        readonly kind: "host";
        readonly hostKey: string;
        readonly placement: SidebarDropPlacement;
      }
    | {
        readonly kind: "workspace";
        readonly projectKey: string;
        readonly workspaceKey: string;
        readonly placement: SidebarDropPlacement;
      };
  const [sidebarOrderDrag, setSidebarOrderDrag] = useState<SidebarOrderDragState | null>(null);
  const [sidebarOrderDropTarget, setSidebarOrderDropTarget] =
    useState<SidebarOrderDropTarget | null>(null);
  const sidebarOrderDragRef = useRef<SidebarOrderDragState | null>(null);
  const clearSidebarOrderDrag = useStableCallback(() => {
    sidebarOrderDragRef.current = null;
    setSidebarOrderDrag(null);
    setSidebarOrderDropTarget(null);
  });
  const startSidebarOrderDrag = useStableCallback((next: SidebarOrderDragState) => {
    sidebarOrderDragRef.current = next;
    setSidebarOrderDrag(next);
  });
  const draggingOrder = sidebarOrderDrag !== null;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 原生拖拽移出项目树后仍需接收 dragend，拖拽结束及卸载时解除监听。
  useEffect(() => {
    if (!draggingOrder) return;
    window.addEventListener("dragend", clearSidebarOrderDrag);
    return () => window.removeEventListener("dragend", clearSidebarOrderDrag);
  }, [draggingOrder, clearSidebarOrderDrag]);

  const orcaEnvironments: readonly OrcaEnvironmentOption[] = (() => {
    const list = environmentPresentationsList.map((env): OrcaEnvironmentOption => {
      const isPrimary = env.entry.target._tag === "PrimaryConnectionTarget";
      const platformOs = env.serverConfig?.environment.platform.os ?? null;
      const backendId = desktopLocalBackendId(env.entry.target);
      const isWsl = backendId?.startsWith("wsl:") === true || /\bwsl\b/i.test(env.label);
      return {
        environmentId: env.environmentId,
        rawLabel: env.label,
        displayLabel: formatLocalEnvironmentDisplayLabel({
          rawLabel: env.label,
          platformOs,
          isPrimary,
          isWsl,
          isZh: orcaCopy.isZh,
        }),
        machine: resolveEnvironmentMachineKind(env.serverConfig),
        isPrimary,
        isConnected: canCreateProjectInEnvironment(env.connection.phase),
        platformOs,
        addProjectBaseDirectory: env.serverConfig?.settings.addProjectBaseDirectory ?? null,
        newProjectsRoot: env.serverConfig?.newProjectsRoot ?? null,
        ghqCloneLayout: env.serverConfig?.settings.ghqCloneLayout === true,
      };
    });
    list.sort((left, right) => {
      if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
      if (left.isConnected !== right.isConnected) return left.isConnected ? -1 : 1;
      return left.displayLabel.localeCompare(right.displayLabel);
    });
    return list;
  })();

  const sidebarHostDescriptors: readonly SidebarHostDescriptor[] = (() => {
    const envTargetById = new Map(
      environmentPresentationsList.map((env) => [env.environmentId, env] as const),
    );
    return orcaEnvironments.map((env) => {
      const presentation = envTargetById.get(env.environmentId);
      const backendId = presentation ? desktopLocalBackendId(presentation.entry.target) : null;
      const isWsl =
        backendId?.startsWith("wsl:") === true ||
        /\bwsl\b/i.test(env.rawLabel) ||
        /\bwsl\b/i.test(env.displayLabel);
      return {
        environmentId: env.environmentId,
        label: env.displayLabel,
        hostname: serverConfigs.get(env.environmentId)?.hostname ?? null,
        machine: env.machine,
        isPrimary: env.isPrimary,
        isConnected: env.isConnected,
        isWsl,
      };
    });
  })();

  const workspacesByProjectKey = (() => {
    const byEnvProj = new Map<string, EnvironmentWorkspace[]>();
    for (const workspace of allWorkspaces) {
      if (workspace.archivedAt !== null) continue;
      const key = `${workspace.environmentId}:${workspace.projectId}`;
      const list = byEnvProj.get(key);
      if (list) list.push(workspace);
      else byEnvProj.set(key, [workspace]);
    }
    const result = new Map<string, readonly EnvironmentWorkspace[]>();
    for (const group of projectGroups) {
      const collected: EnvironmentWorkspace[] = [];
      for (const ref of group.memberProjectRefs) {
        const matched = byEnvProj.get(`${ref.environmentId}:${ref.projectId}`);
        if (matched) collected.push(...matched);
      }
      if (collected.length > 0) {
        result.set(group.projectKey, collected);
      }
    }
    return result;
  })();

  const activeWorkspaceKey = (() => {
    const active = newThreadContext.activeThread ?? newThreadContext.activeDraftThread ?? null;
    if (!active) return null;
    const workspaceId = active.workspaceId ?? primaryWorkspaceId(active.projectId);
    return `${active.environmentId}:${workspaceId}`;
  })();

  const orcaHostGroups =
    useOrcaCompactTree && projectFolders !== null
      ? groupProjectFoldersByHost({
          folders: projectFolders,
          hosts: sidebarHostDescriptors,
          preferredHostOrder: persistedHostOrder,
          preferredWorkspaceOrderByProjectKey: persistedWorkspaceOrderByProjectKey,
          activeThreadKey: routeRowThreadKey,
          activeWorkspaceKey,
          workspacesByProjectKey,
          localLastVisitedAtById,
        })
      : null;

  const visibleHostGroupIds = orcaHostGroups?.map((host) => host.hostKey) ?? [];
  const projectHostKeyByProjectKey = new Map<string, string>();
  const flattenedPrimaryByProjectKey = new Map<string, SidebarWorkspaceGroup>();
  const visibleWorkspaceKeysByProjectKey = new Map<string, readonly string[]>();
  const knownWorkspaceKeysByProjectKey = new Map<string, readonly string[]>();
  if (orcaHostGroups) {
    for (const hostGroup of orcaHostGroups) {
      for (const entry of hostGroup.folders) {
        const projectKey = entry.folder.group.projectKey;
        projectHostKeyByProjectKey.set(projectKey, hostGroup.hostKey);
        if (entry.flattened && entry.primaryWorkspace) {
          flattenedPrimaryByProjectKey.set(projectKey, entry.primaryWorkspace);
        }
        const visibleKeys = entry.workspaces.map((ws) => ws.workspaceKey);
        visibleWorkspaceKeysByProjectKey.set(projectKey, visibleKeys);
        const persistedKeys = (workspacesByProjectKey.get(projectKey) ?? []).map(
          (ws) => `${ws.environmentId}:${ws.id}`,
        );
        knownWorkspaceKeysByProjectKey.set(projectKey, [
          ...new Set([...visibleKeys, ...persistedKeys]),
        ]);
      }
    }
  }

  const projectOrderKeysOfGroup = (group: SidebarProjectSnapshot): string[] =>
    group.memberProjects.length > 0
      ? group.memberProjects.map(getProjectOrderKey)
      : [getProjectOrderKey(group)];
  const commitProjectReorder = useStableCallback(
    (draggedProjectKey: string, targetProjectKey: string, placement: SidebarDropPlacement) => {
      const groups = projectGroups;
      const draggedGroup = groups.find((entry) => entry.projectKey === draggedProjectKey);
      const targetGroup = groups.find((entry) => entry.projectKey === targetProjectKey);
      if (
        !draggedGroup ||
        !targetGroup ||
        Boolean(draggedGroup.pinned) !== Boolean(targetGroup.pinned) ||
        draggedProjectKey === targetProjectKey
      ) {
        return;
      }
      const visibleOrderKeys = groups.flatMap(projectOrderKeysOfGroup);
      const visibleSet = new Set(visibleOrderKeys);
      const fullCurrentOrder = [
        ...visibleOrderKeys,
        ...persistedProjectOrder.filter((key) => !visibleSet.has(key)),
      ];
      reorderProjectsInStore(
        fullCurrentOrder,
        projectOrderKeysOfGroup(draggedGroup),
        projectOrderKeysOfGroup(targetGroup),
        placement,
      );
      if (sidebarProjectSortOrder !== "manual") {
        void updateClientSettings({ sidebarProjectSortOrder: "manual" });
      }
    },
  );
  const commitHostReorder = useStableCallback(
    (
      visibleHostIds: readonly string[],
      draggedHostId: string,
      targetHostId: string,
      placement: SidebarDropPlacement,
    ) => {
      if (!canDropSidebarHost(draggedHostId, targetHostId)) return;
      const visibleSet = new Set(visibleHostIds);
      const fullCurrentOrder = [
        ...visibleHostIds,
        ...persistedHostOrder.filter((id) => !visibleSet.has(id)),
      ];
      reorderHostsInStore(fullCurrentOrder, draggedHostId, targetHostId, placement);
    },
  );
  const commitWorkspaceReorder = useStableCallback(
    (
      projectKey: string,
      visibleWorkspaceKeys: readonly string[],
      draggedWorkspaceKey: string,
      targetWorkspaceKey: string,
      placement: SidebarDropPlacement,
    ) => {
      if (
        !canDropSidebarWorkspace(
          { projectKey, workspaceKey: draggedWorkspaceKey },
          { projectKey, workspaceKey: targetWorkspaceKey },
        )
      ) {
        return;
      }
      const hasThreadFilter =
        orcaPrefs.unreadOnly || orcaPrefs.hideAutomationCreated || orcaPrefs.hideCliCreated;
      const knownWorkspaceKeys = hasThreadFilter
        ? undefined
        : knownWorkspaceKeysByProjectKey.get(projectKey);
      reorderWorkspacesInStore(
        projectKey,
        visibleWorkspaceKeys,
        draggedWorkspaceKey,
        targetWorkspaceKey,
        placement,
        knownWorkspaceKeys,
      );
    },
  );

  const handleHostGroupContextMenu = useStableCallback(
    (hostKey: string, position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api || visibleHostGroupIds.length < 2) return;
      const moveUpTarget = computeAdjacentMoveTarget(visibleHostGroupIds, hostKey, "up");
      const moveDownTarget = computeAdjacentMoveTarget(visibleHostGroupIds, hostKey, "down");
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              {
                id: "move-host-up",
                label: gt("Move machine up"),
                icon: "arrow-up",
                disabled: moveUpTarget === null,
              },
              {
                id: "move-host-down",
                label: gt("Move machine down"),
                icon: "arrow-down",
                disabled: moveDownTarget === null,
              },
              ...(persistedHostOrder.length > 0
                ? [
                    {
                      id: "reset-host-order",
                      label: gt("Reset machine order"),
                      icon: "rotate-ccw",
                      separatorBefore: true,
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
          case "move-host-up":
            if (moveUpTarget) {
              commitHostReorder(
                visibleHostGroupIds,
                hostKey,
                moveUpTarget.targetId,
                moveUpTarget.placement,
              );
            }
            return;
          case "move-host-down":
            if (moveDownTarget) {
              commitHostReorder(
                visibleHostGroupIds,
                hostKey,
                moveDownTarget.targetId,
                moveDownTarget.placement,
              );
            }
            return;
          case "reset-host-order":
            resetHostOrderInStore();
            return;
        }
      })();
    },
  );
  const handleHostDragStart = useStableCallback(
    (hostKey: string, event: ReactDragEvent<HTMLElement>) => {
      const next: SidebarOrderDragState = { kind: "host", hostKey };
      startSidebarOrderDrag(next);

      setSidebarOrderDropTarget(null);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(PRISMUX_SIDEBAR_HOST_DRAG_MIME, hostKey);
      event.dataTransfer.setData("text/plain", hostKey);
    },
  );
  const handleHostDragOver = useStableCallback(
    (hostKey: string, event: ReactDragEvent<HTMLElement>) => {
      const active = sidebarOrderDragRef.current;
      if (!active || active.kind !== "host" || !canDropSidebarHost(active.hostKey, hostKey)) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const placement = computeSidebarDropPlacement(event.clientY, rect.top, rect.height);
      setSidebarOrderDropTarget((prev) =>
        prev?.kind === "host" && prev.hostKey === hostKey && prev.placement === placement
          ? prev
          : { kind: "host", hostKey, placement },
      );
    },
  );
  const handleHostDragLeave = useStableCallback(
    (hostKey: string, event: ReactDragEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setSidebarOrderDropTarget((prev) =>
        prev?.kind === "host" && prev.hostKey === hostKey ? null : prev,
      );
    },
  );
  const handleHostDrop = useStableCallback(
    (hostKey: string, event: ReactDragEvent<HTMLElement>) => {
      const active = sidebarOrderDragRef.current;
      const draggedHostId =
        active?.kind === "host"
          ? active.hostKey
          : event.dataTransfer.getData(PRISMUX_SIDEBAR_HOST_DRAG_MIME);
      if (!canDropSidebarHost(draggedHostId, hostKey)) {
        clearSidebarOrderDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const placement = computeSidebarDropPlacement(event.clientY, rect.top, rect.height);
      commitHostReorder(visibleHostGroupIds, draggedHostId, hostKey, placement);
      clearSidebarOrderDrag();
    },
  );
  const handleProjectDragStart = useStableCallback(
    (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => {
      const hostScoped = useOrcaCompactTree && orcaHostGroups !== null;
      const groupHostKey =
        projectHostKeyByProjectKey.get(group.projectKey) ?? String(group.environmentId);
      const pinnedCountInScope = projectGroups.filter(
        (entry) =>
          entry.pinned &&
          (!hostScoped ||
            (projectHostKeyByProjectKey.get(entry.projectKey) ?? String(entry.environmentId)) ===
              groupHostKey) &&
          !isChiefWorkspacePath(entry.workspaceRoot) &&
          !(
            entry.memberProjects.length > 0 &&
            entry.memberProjects.every((member) => isChiefWorkspaceProject(member))
          ),
      ).length;
      if (
        !canReorderSidebarProject({
          pinned: group.pinned,
          pinnedCount: pinnedCountInScope,
        })
      ) {
        event.preventDefault();
        return;
      }
      const next: SidebarOrderDragState = {
        kind: "project",
        projectKey: group.projectKey,
        environmentId: group.environmentId,
        hostKey: groupHostKey,
        pinned: group.pinned,
      };
      startSidebarOrderDrag(next);

      setSidebarOrderDropTarget(null);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(
        PRISMUX_SIDEBAR_PROJECT_DRAG_MIME,
        JSON.stringify({
          projectKey: group.projectKey,
          environmentId: group.environmentId,
          hostKey: groupHostKey,
          pinned: group.pinned,
        }),
      );
      event.dataTransfer.setData("text/plain", group.displayName);
      attachSidebarOrderDragGhost(event, {
        badgeText: group.pinned ? orcaCopy.pinnedDragBadge : orcaCopy.reorderDragBadge,
        labelText: group.displayName,
      });
    },
  );
  const handleProjectDragOver = useStableCallback(
    (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => {
      const active = sidebarOrderDragRef.current;
      const targetHostKey =
        projectHostKeyByProjectKey.get(group.projectKey) ?? String(group.environmentId);
      if (
        !active ||
        active.kind !== "project" ||
        !canDropSidebarProject(
          active,
          { ...group, hostKey: targetHostKey },
          useOrcaCompactTree && orcaHostGroups !== null,
        )
      ) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const placement = computeSidebarDropPlacement(event.clientY, rect.top, rect.height);
      setSidebarOrderDropTarget((prev) =>
        prev?.kind === "project" &&
        prev.projectKey === group.projectKey &&
        prev.placement === placement
          ? prev
          : { kind: "project", projectKey: group.projectKey, placement },
      );
    },
  );
  const handleProjectDragLeave = useStableCallback(
    (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setSidebarOrderDropTarget((prev) =>
        prev?.kind === "project" && prev.projectKey === group.projectKey ? null : prev,
      );
    },
  );
  const handleProjectDrop = useStableCallback(
    (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => {
      const active = sidebarOrderDragRef.current;
      let dragged: {
        projectKey: string;
        environmentId: string;
        hostKey?: string | undefined;
        pinned?: boolean | undefined;
      } | null =
        active?.kind === "project"
          ? {
              projectKey: active.projectKey,
              environmentId: String(active.environmentId),
              hostKey: active.hostKey,
              pinned: active.pinned,
            }
          : null;
      if (!dragged) {
        const raw = event.dataTransfer.getData(PRISMUX_SIDEBAR_PROJECT_DRAG_MIME);
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as {
              projectKey?: string;
              environmentId?: string;
              hostKey?: string;
              pinned?: boolean;
            };
            if (parsed.projectKey && parsed.environmentId) {
              const matchedGroup = projectGroups.find(
                (entry) => entry.projectKey === parsed.projectKey,
              );
              dragged = {
                projectKey: parsed.projectKey,
                environmentId: parsed.environmentId,
                hostKey: parsed.hostKey,
                pinned: parsed.pinned ?? matchedGroup?.pinned ?? false,
              };
            }
          } catch {
            dragged = null;
          }
        }
      }
      const targetHostKey =
        projectHostKeyByProjectKey.get(group.projectKey) ?? String(group.environmentId);
      if (
        !dragged ||
        !canDropSidebarProject(
          dragged,
          { ...group, hostKey: targetHostKey },
          useOrcaCompactTree && orcaHostGroups !== null,
        )
      ) {
        clearSidebarOrderDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const placement = computeSidebarDropPlacement(event.clientY, rect.top, rect.height);
      commitProjectReorder(dragged.projectKey, group.projectKey, placement);
      clearSidebarOrderDrag();
    },
  );
  const handleWorkspaceDragStart = useStableCallback(
    (projectKey: string, workspace: SidebarWorkspaceGroup, event: ReactDragEvent<HTMLElement>) => {
      const visibleWorkspaceKeys = visibleWorkspaceKeysByProjectKey.get(projectKey) ?? [];
      if (!canReorderSidebarWorkspace(visibleWorkspaceKeys.length)) {
        event.preventDefault();
        return;
      }
      const next: SidebarOrderDragState = {
        kind: "workspace",
        projectKey,
        workspaceKey: workspace.workspaceKey,
      };
      startSidebarOrderDrag(next);

      setSidebarOrderDropTarget(null);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(
        PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME,
        JSON.stringify({
          projectKey,
          workspaceKey: workspace.workspaceKey,
        }),
      );
      const dragLabel = resolveWorkspaceDisplayLabel(workspace);
      event.dataTransfer.setData("text/plain", dragLabel);
      attachSidebarOrderDragGhost(event, {
        badgeText: orcaCopy.reorderDragBadge,
        labelText: dragLabel,
      });
    },
  );
  const handleWorkspaceDragOver = useStableCallback(
    (projectKey: string, workspace: SidebarWorkspaceGroup, event: ReactDragEvent<HTMLElement>) => {
      const active = sidebarOrderDragRef.current;
      if (
        !active ||
        active.kind !== "workspace" ||
        !canDropSidebarWorkspace(active, {
          projectKey,
          workspaceKey: workspace.workspaceKey,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const visibleWorkspaceKeys = visibleWorkspaceKeysByProjectKey.get(projectKey) ?? [];
      const placement = computeSidebarWorkspaceDropPlacement({
        clientY: event.clientY,
        rectTop: rect.top,
        rectHeight: rect.height,
        visibleWorkspaceKeys,
        draggedWorkspaceKey: active.workspaceKey,
        targetWorkspaceKey: workspace.workspaceKey,
      });
      setSidebarOrderDropTarget((prev) =>
        prev?.kind === "workspace" &&
        prev.projectKey === projectKey &&
        prev.workspaceKey === workspace.workspaceKey &&
        prev.placement === placement
          ? prev
          : {
              kind: "workspace",
              projectKey,
              workspaceKey: workspace.workspaceKey,
              placement,
            },
      );
    },
  );
  const handleWorkspaceDragLeave = useStableCallback(
    (projectKey: string, workspace: SidebarWorkspaceGroup, event: ReactDragEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setSidebarOrderDropTarget((prev) =>
        prev?.kind === "workspace" &&
        prev.projectKey === projectKey &&
        prev.workspaceKey === workspace.workspaceKey
          ? null
          : prev,
      );
    },
  );
  const handleWorkspaceDrop = useStableCallback(
    (projectKey: string, workspace: SidebarWorkspaceGroup, event: ReactDragEvent<HTMLElement>) => {
      const active = sidebarOrderDragRef.current;
      let dragged: {
        projectKey: string;
        workspaceKey: string;
      } | null =
        active?.kind === "workspace"
          ? {
              projectKey: active.projectKey,
              workspaceKey: active.workspaceKey,
            }
          : null;
      if (!dragged) {
        const raw = event.dataTransfer.getData(PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME);
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as {
              projectKey?: string;
              workspaceKey?: string;
            };
            if (parsed.projectKey && parsed.workspaceKey) {
              dragged = {
                projectKey: parsed.projectKey,
                workspaceKey: parsed.workspaceKey,
              };
            }
          } catch {
            dragged = null;
          }
        }
      }
      if (
        !dragged ||
        !canDropSidebarWorkspace(dragged, {
          projectKey,
          workspaceKey: workspace.workspaceKey,
        })
      ) {
        clearSidebarOrderDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const visibleWorkspaceKeys = visibleWorkspaceKeysByProjectKey.get(projectKey) ?? [];
      const placement = computeSidebarWorkspaceDropPlacement({
        clientY: event.clientY,
        rectTop: rect.top,
        rectHeight: rect.height,
        visibleWorkspaceKeys,
        draggedWorkspaceKey: dragged.workspaceKey,
        targetWorkspaceKey: workspace.workspaceKey,
      });
      commitWorkspaceReorder(
        projectKey,
        visibleWorkspaceKeys,
        dragged.workspaceKey,
        workspace.workspaceKey,
        placement,
      );
      clearSidebarOrderDrag();
    },
  );

  return {
    sidebarOrderDrag,
    sidebarOrderDropTarget,
    clearSidebarOrderDrag,
    orcaEnvironments,
    workspacesByProjectKey,
    orcaHostGroups,
    projectHostKeyByProjectKey,
    flattenedPrimaryByProjectKey,
    visibleWorkspaceKeysByProjectKey,
    handleHostGroupContextMenu,
    handleHostDragStart,
    handleHostDragOver,
    handleHostDragLeave,
    handleHostDrop,
    handleProjectDragStart,
    handleProjectDragOver,
    handleProjectDragLeave,
    handleProjectDrop,
    handleWorkspaceDragStart,
    handleWorkspaceDragOver,
    handleWorkspaceDragLeave,
    handleWorkspaceDrop,
    commitProjectReorder,
    commitWorkspaceReorder,
  };
}

export type SidebarProjectOrder = ReturnType<typeof useSidebarProjectOrder>;
