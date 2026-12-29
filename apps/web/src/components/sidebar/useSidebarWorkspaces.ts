import { useGT } from "gt-react";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { m } from "../../i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { scopeProjectRef, scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  DEFAULT_SERVER_SETTINGS,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  primaryWorkspaceId,
  type EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ScopedProjectRef,
  type WorkspaceId,
} from "@prismux/core-contracts";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
} from "@prismux/client-runtime/state/projects";
import { createModelSelection } from "@prismux/core-shared/model";
import { resolveProjectSettings } from "@prismux/core-shared/projectSettings";
import { applyDefaultReasoningEffortToSelection } from "../../modelSelection";
import { useState } from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { isElectron } from "../../env";
import { newProjectId, newWorkspaceId } from "~/lib/utils";
import { readLocalApi } from "../../localApi";
import {
  desktopLocalBackendId,
  isDesktopLocalConnectionTarget,
} from "../../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../../connection/useDesktopLocalBootstraps";
import {
  applyWslEnvironmentConfiguration,
  parseWslUncPath,
  resolveProjectPickerTarget,
  resolveWslProjectSelection,
} from "../../wslPaths";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useNewProject } from "../../hooks/useNewProject";
import { closeWorkspaceTabsForThreads } from "../../lib/ephemeralNewThread";
import { useClientSettings } from "../../hooks/useSettings";
import { readEnvironmentProviders } from "../../state/environments";
import { waitForProject } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { readEnvironmentScope } from "../../state/session";
import { sidebarFolderExpansionKeys } from "../Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { OpenCreateWorkspaceRequest } from "./prismuxSidebarQuickNav.logic";
import { formatAgentBrandName } from "../../prismux/agentBrand";
import {
  buildWorkspaceAgentOptions,
  sameWorkspaceAgentCatalog,
  type CreateWorkspacePayload,
  type OrcaWorkspaceAgentOption,
  type WorkspaceAgentSelectionCatalog,
} from "./orcaProjects/orcaProjects.logic";
import { useComposerDraftStore } from "../../composerDraftStore";
import { isChiefWorkspaceGroup } from "./sidebarWorkspaceGrouping";
import {
  isWorkspaceBoardLaneId,
  moveWorkspaceCardToLane,
  readWorkspaceBoardState,
  writeWorkspaceBoardState,
} from "../workspaceBoard/workspaceBoard.logic";
import type { SidebarSources } from "./useSidebarSources";
import type { SidebarThreadRows } from "./useSidebarThreadRows";
import type { SidebarProjectOrder } from "./useSidebarProjectOrder";

// 按环境比较创建工作区用的代理目录，过滤 checkedAt 心跳，保留顺序、图标、就绪状态和模型更新。
const sidebarWorkspaceAgentCatalogAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const serverConfigs = get(environmentPresentations.serverConfigsAtom);
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, WorkspaceAgentSelectionCatalog>>(),
  );
  const next = new Map<EnvironmentId, WorkspaceAgentSelectionCatalog>();
  let changed = previous === null || previous.size !== serverConfigs.size;
  for (const [environmentId, config] of serverConfigs) {
    const catalog = buildWorkspaceAgentOptions({
      providers: providersByEnvironment.get(environmentId) ?? [],
      settings: config.settings,
    });
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameWorkspaceAgentCatalog(prior, catalog)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, catalog);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-workspace-agent-catalog"));

export const FALLBACK_WORKSPACE_AGENT_OPTIONS: readonly OrcaWorkspaceAgentOption[] = [
  {
    id: "antigravity:",
    providerInstanceId: "antigravity",
    driverKind: "antigravity",
    model: "",
    displayName: formatAgentBrandName("antigravity"),
    modelLabel: "",
    online: true,
  },
  {
    id: "codex:",
    providerInstanceId: "codex",
    driverKind: "codex",
    model: "",
    displayName: formatAgentBrandName("codex"),
    modelLabel: "",
    online: true,
  },
  {
    id: "claudeAgent:",
    providerInstanceId: "claudeAgent",
    driverKind: "claudeAgent",
    model: "",
    displayName: formatAgentBrandName("claudeAgent"),
    modelLabel: "",
    online: true,
  },
];

/** 管理项目导入、克隆与工作区的创建、重命名和删除。 */
export function useSidebarWorkspaces(
  sources: SidebarSources,
  rows: SidebarThreadRows,
  order: SidebarProjectOrder,
) {
  const gt = useGT();
  const {
    serverConfigs,
    projects,
    isMobile,
    setOpenMobile,
    handleNewThread,
    orcaCopy,
    environmentPresentationsList,
    router,
    projectGroups,
    setProjectExpanded,
    newThreadContext,
  } = sources;
  const { threads } = rows;
  const { orcaEnvironments } = order;

  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const createWorkspaceCommand = useAtomCommand(projectEnvironment.createWorkspace, {
    reportFailure: false,
  });
  const updateWorkspaceCommand = useAtomCommand(projectEnvironment.updateWorkspace, {
    reportFailure: false,
  });
  const deleteWorkspaceCommand = useAtomCommand(projectEnvironment.deleteWorkspace, {
    reportFailure: false,
  });
  const startProjectClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const createNewProject = useNewProject();
  const desktopLocalBootstraps = useDesktopLocalBootstraps();
  const [selectedAddProjectEnvId, setSelectedAddProjectEnvId] = useState<EnvironmentId | null>(
    null,
  );
  const [cloneDialogEnvId, setCloneDialogEnvId] = useState<EnvironmentId | null>(null);
  const [createProjectDialogEnvId, setCreateProjectDialogEnvId] = useState<EnvironmentId | null>(
    null,
  );
  const [browseFolderDialogEnvId, setBrowseFolderDialogEnvId] = useState<EnvironmentId | null>(
    null,
  );
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const [createWorkspaceRequest, setCreateWorkspaceRequest] =
    useState<OpenCreateWorkspaceRequest | null>(null);
  const [renamingWorkspace, setRenamingWorkspace] = useState<{
    readonly environmentId: EnvironmentId;
    readonly workspaceId: WorkspaceId;
    readonly title: string;
  } | null>(null);
  const [deletingWorkspace, setDeletingWorkspace] = useState<{
    readonly environmentId: EnvironmentId;
    readonly workspaceId: WorkspaceId;
    readonly title: string;
    readonly isWorktree: boolean;
  } | null>(null);

  const effectiveAddProjectEnvId =
    selectedAddProjectEnvId ??
    orcaEnvironments.find((env) => env.isConnected)?.environmentId ??
    orcaEnvironments[0]?.environmentId ??
    null;

  const workspaceAgentCatalogByEnvironment = useAtomValue(sidebarWorkspaceAgentCatalogAtom);
  const legacyFavorites = useClientSettings((settings) => settings.favorites);
  const legacyProviderModelPreferences = useClientSettings(
    (settings) => settings.providerModelPreferences,
  );
  const legacyModelPreferences = {
    favorites: legacyFavorites,
    providerModelPreferences: legacyProviderModelPreferences,
  };

  const agentOptionsByEnvironment = new Map<EnvironmentId, readonly OrcaWorkspaceAgentOption[]>(
    [...workspaceAgentCatalogByEnvironment].map(
      ([envId, catalog]) => [envId, catalog.options] as const,
    ),
  );

  const defaultAgentByEnvironment = new Map<EnvironmentId, OrcaWorkspaceAgentOption | null>(
    [...workspaceAgentCatalogByEnvironment].map(
      ([envId, catalog]) => [envId, catalog.effectiveDefaultAgent] as const,
    ),
  );

  const resolveWorkspaceAgentCatalog = useStableCallback(
    (input: {
      readonly environmentId: EnvironmentId | null;
      readonly projectId: ProjectId | null;
    }): WorkspaceAgentSelectionCatalog | null => {
      if (!input.environmentId) return null;
      const providers = readEnvironmentProviders(input.environmentId) ?? [];
      const envSettings = serverConfigs.get(input.environmentId)?.settings ?? null;
      if (providers.length === 0) {
        return workspaceAgentCatalogByEnvironment.get(input.environmentId) ?? null;
      }
      return buildWorkspaceAgentOptions({
        providers,
        settings: envSettings,
        legacyModelPreferences,
        projectId: input.projectId,
      });
    },
  );

  const addLocalFolderPathAsProject = useStableCallback(
    async (input: { readonly environmentId: EnvironmentId; readonly path: string }) => {
      const cwd = input.path.trim();
      if (!cwd) return false;
      const existing = findProjectByPath(
        projects.filter((candidate) => candidate.environmentId === input.environmentId),
        cwd,
      );
      if (existing) {
        if (existing.archivedAt !== null) {
          await updateProject({
            environmentId: existing.environmentId,
            input: { projectId: existing.id, archived: false },
          });
        }
        if (isMobile) setOpenMobile(false);
        await handleNewThread(scopeProjectRef(existing.environmentId, existing.id), {
          workspaceId: primaryWorkspaceId(existing.id),
          worktreePath: null,
          envMode: "local",
          ephemeral: true,
        });
        return true;
      }
      if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Cannot add project"),
            description: gt("This connection cannot add projects."),
          }),
        );
        return false;
      }
      const projectId = newProjectId();
      const result = await createProject({
        environmentId: input.environmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(cwd),
          workspaceRoot: cwd,
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: null,
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to add project"),
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      }
      if (isMobile) setOpenMobile(false);
      await handleNewThread(scopeProjectRef(input.environmentId, projectId), {
        ephemeral: true,
      });
      return true;
    },
  );

  const handleBrowseFolder = useStableCallback((environmentId: EnvironmentId | null) => {
    const targetEnvId = environmentId ?? effectiveAddProjectEnvId;
    if (!targetEnvId) {
      toastManager.add({ type: "error", title: orcaCopy.environmentUnavailable });
      return;
    }
    const targetEnv = orcaEnvironments.find((env) => env.environmentId === targetEnvId) ?? null;
    const targetPresentation =
      environmentPresentationsList.find((env) => env.environmentId === targetEnvId) ?? null;
    const desktopInstanceId = targetPresentation
      ? desktopLocalBackendId(targetPresentation.entry.target)
      : null;
    const isDesktopLocal =
      targetPresentation !== null &&
      isDesktopLocalConnectionTarget(targetPresentation.entry.target);
    const api = readLocalApi();
    if (isElectron && api && (targetEnv?.isPrimary || isDesktopLocal)) {
      void (async () => {
        const primaryEnvId =
          environmentPresentationsList.find(
            (env) => env.entry.target._tag === "PrimaryConnectionTarget",
          )?.environmentId ?? null;
        const desktopWslState =
          targetEnv?.isPrimary && targetEnv.platformOs?.toLowerCase().includes("linux")
            ? ((await window.desktopBridge?.getWslState().catch(() => null)) ?? null)
            : null;
        const pickerTargetEnvironmentId = resolveProjectPickerTarget({
          browseEnvironmentId: targetEnvId,
          primaryEnvironmentId: primaryEnvId,
          desktopInstanceId,
          wslConfiguration: desktopWslState,
        });
        const pickerOptions = {
          ...(targetEnv?.addProjectBaseDirectory
            ? { initialPath: targetEnv.addProjectBaseDirectory }
            : {}),
          ...(pickerTargetEnvironmentId ? { targetEnvironmentId: pickerTargetEnvironmentId } : {}),
        };
        const picked = await api.dialogs.pickFolder(
          Object.keys(pickerOptions).length > 0 ? pickerOptions : undefined,
        );
        if (!picked) return;
        if (parseWslUncPath(picked)) {
          const wslState =
            desktopWslState ??
            (await window.desktopBridge?.getWslState().catch(() => null)) ??
            null;
          let primaryRunningDistro: string | null = null;
          try {
            primaryRunningDistro =
              window.desktopBridge
                ?.getLocalEnvironmentBootstraps()
                .find((bootstrap) => bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID)
                ?.runningDistro ?? null;
          } catch {}
          const selection = resolveWslProjectSelection(
            picked,
            applyWslEnvironmentConfiguration(
              environmentPresentationsList.flatMap((environment) => {
                const backendId = desktopLocalBackendId(environment.entry.target);
                if (!backendId) return [];
                const bootstrap = desktopLocalBootstraps.find(
                  (candidate) => candidate.httpBaseUrl === environment.displayUrl,
                );
                return [
                  {
                    environmentId: environment.environmentId,
                    backendId,
                    runningDistro: bootstrap?.runningDistro ?? null,
                  },
                ];
              }),
              primaryEnvId,
              wslState,
              primaryRunningDistro,
            ),
          );
          if (selection) {
            await addLocalFolderPathAsProject({
              environmentId: selection.environmentId,
              path: selection.linuxPath,
            });
            return;
          }
        }
        await addLocalFolderPathAsProject({ environmentId: targetEnvId, path: picked });
      })();
      return;
    }
    setBrowseFolderDialogEnvId(targetEnvId);
  });

  const handleOpenCloneDialog = useStableCallback((environmentId: EnvironmentId | null) => {
    const targetEnvId = environmentId ?? effectiveAddProjectEnvId;
    if (!targetEnvId) {
      toastManager.add({ type: "error", title: orcaCopy.environmentUnavailable });
      return;
    }
    setCloneDialogEnvId(targetEnvId);
  });

  const handleOpenCreateProjectDialog = useStableCallback((environmentId: EnvironmentId | null) => {
    const targetEnvId = environmentId ?? effectiveAddProjectEnvId;
    if (!targetEnvId) {
      toastManager.add({ type: "error", title: orcaCopy.environmentUnavailable });
      return;
    }
    setCreateProjectDialogEnvId(targetEnvId);
  });

  const handlePickParentFolder = useStableCallback(
    async (initialPath?: string): Promise<string | null> => {
      const api = readLocalApi();
      if (!isElectron || !api) return null;
      const trimmed = initialPath?.trim();
      return api.dialogs
        .pickFolder(trimmed ? { initialPath: trimmed } : undefined)
        .catch(() => null);
    },
  );

  const handleSubmitCloneProject = useStableCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly remoteUrl: string;
      readonly destinationPath: string;
    }): Promise<boolean> => {
      if (
        !readEnvironmentScope(input.environmentId, AuthSourceControlWriteScope) ||
        !readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Clone unavailable"),
            description: gt(
              "This connection needs permission to write source control and add projects.",
            ),
          }),
        );
        return false;
      }
      const projectId = newProjectId();
      const result = await startProjectClone({
        environmentId: input.environmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(input.destinationPath),
          createdAt: new Date().toISOString(),
          remoteUrl: input.remoteUrl,
          destinationPath: input.destinationPath,
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Clone failed"),
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      }
      const projectRef = scopeProjectRef(input.environmentId, result.value.projectId);
      await waitForProject(projectRef, 3_000).catch(() => null);
      if (isMobile) setOpenMobile(false);
      void handleNewThread(projectRef, { ephemeral: true });
      return true;
    },
  );

  const handleSubmitCreateProject = useStableCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly parentDir: string | null;
      readonly initGit: boolean;
    }): Promise<boolean> => {
      const customParent = input.parentDir?.trim() ?? "";
      return createNewProject({
        environmentId: input.environmentId,
        name: input.name,
        parentDirectory: customParent.length > 0 ? customParent : null,
        initGit: input.initGit,
        publishTo: null,
      });
    },
  );

  const handleOpenCreateWorkspace = useStableCallback((request?: OpenCreateWorkspaceRequest) => {
    setCreateWorkspaceRequest(request ?? null);
    setCreateWorkspaceOpen(true);
  });

  const handleOpenCreateWorkspaceForGroup = useStableCallback(
    (targetGroup: SidebarProjectSnapshot) => {
      handleOpenCreateWorkspace({
        projectKey: targetGroup.projectKey,
      });
    },
  );

  const handleCreateWorkspaceDialogOpenChange = useStableCallback((nextOpen: boolean) => {
    setCreateWorkspaceOpen(nextOpen);
    if (!nextOpen) setCreateWorkspaceRequest(null);
  });

  const handleOpenProviderSettings = useStableCallback(() => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({ to: "/settings/providers" });
  });

  const handleSubmitCreateWorkspace = useStableCallback(
    async (
      payload: CreateWorkspacePayload,
      resolvedAgent: OrcaWorkspaceAgentOption | null,
    ): Promise<boolean> => {
      const targetEnvId = payload.environmentId as EnvironmentId;
      const group =
        projectGroups.find(
          (candidate) =>
            candidate.projectKey === payload.projectKey && !isChiefWorkspaceGroup(candidate),
        ) ?? null;
      if (!group) return false;
      const memberOnEnv = group.memberProjects.find(
        (member) => member.environmentId === targetEnvId,
      );
      const targetProjectRef: ScopedProjectRef = memberOnEnv
        ? scopeProjectRef(memberOnEnv.environmentId, memberOnEnv.id)
        : scopeProjectRef(group.environmentId, group.id);

      if (!readEnvironmentScope(targetProjectRef.environmentId, AuthOrchestrationOperateScope)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Cannot create workspace"),
            description: gt("This connection cannot create workspaces."),
          }),
        );
        return false;
      }

      const workspaceId = newWorkspaceId();
      const created = await createWorkspaceCommand({
        environmentId: targetProjectRef.environmentId,
        input: {
          workspaceId,
          projectId: targetProjectRef.projectId,
          kind: payload.workspaceKind,
          ...(payload.workspaceName ? { title: payload.workspaceName } : {}),
          ...(payload.branch ? { baseRef: payload.branch } : {}),
        },
      });
      if (created._tag === "Failure") {
        if (!isAtomCommandInterrupted(created)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Could not create workspace"),
              description:
                thrownErrorMessage(squashAtomCommandFailure(created), m) ??
                gt("An error occurred."),
            }),
          );
        }
        return false;
      }

      // 高并发输出会阻塞事件队列，直接使用创建响应中的持久化记录。
      const createdWorkspace = created.value;
      const resolvedWorkspaceId = createdWorkspace.id;
      const resolvedTitle =
        createdWorkspace.title?.trim() || payload.workspaceName || group.displayName;
      const resolvedWorktreePath = createdWorkspace.worktreePath ?? null;
      const resolvedBranch = createdWorkspace.branch ?? payload.branch ?? null;

      // 展开目标项目，让新工作区立即可见。
      setProjectExpanded(sidebarFolderExpansionKeys(group), true);

      // 从工作区看板创建时，将新工作区归入对应泳道。
      const requestedLane = createWorkspaceRequest?.targetLane;
      if (requestedLane && isWorkspaceBoardLaneId(requestedLane)) {
        const boardState = readWorkspaceBoardState();
        const cardKey = `${targetProjectRef.environmentId}:${resolvedWorkspaceId}`;
        writeWorkspaceBoardState(moveWorkspaceCardToLane(boardState, cardKey, requestedLane));
      }

      if (payload.createMore) {
        toastManager.add({
          type: "success",
          title: orcaCopy.workspaceCreatedToast(resolvedTitle),
        });
        return true;
      }

      const explicitModelSelection =
        resolvedAgent && resolvedAgent.model.length > 0
          ? createModelSelection(
              ProviderInstanceId.make(resolvedAgent.providerInstanceId),
              resolvedAgent.model,
            )
          : null;

      const opened = await handleNewThread(targetProjectRef, {
        workspaceId: resolvedWorkspaceId,
        worktreePath: resolvedWorktreePath,
        branch: resolvedBranch,
        envMode: resolvedWorktreePath ? "worktree" : "local",
        forceNew: true,
        ephemeral: true,
        ...(payload.initialPrompt ? { prompt: payload.initialPrompt } : {}),
      });
      if (opened && explicitModelSelection) {
        const targetServerConfig = serverConfigs.get(targetProjectRef.environmentId);
        const targetProviders = readEnvironmentProviders(targetProjectRef.environmentId) ?? [];
        const targetSettings = targetServerConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
        const targetDefaultEffort = resolveProjectSettings(
          targetSettings,
          targetProjectRef.projectId,
        ).settings.defaultReasoningEffort;
        const withEffort = applyDefaultReasoningEffortToSelection(
          explicitModelSelection,
          targetProviders,
          targetDefaultEffort,
        );
        useComposerDraftStore
          .getState()
          .setModelSelection(opened.draftId, withEffort, { replaceOptions: true });
      }
      setCreateWorkspaceRequest(null);
      if (isMobile) setOpenMobile(false);
      return true;
    },
  );

  const handleRenameWorkspaceSubmit = useStableCallback(
    async (nextTitle: string): Promise<boolean> => {
      if (!renamingWorkspace) return false;
      const result = await updateWorkspaceCommand({
        environmentId: renamingWorkspace.environmentId,
        input: {
          workspaceId: renamingWorkspace.workspaceId,
          title: nextTitle,
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Could not rename workspace"),
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      }
      toastManager.add({
        type: "success",
        title: orcaCopy.workspaceRenamedToast(nextTitle),
      });
      return true;
    },
  );

  const handleDeleteWorkspaceConfirm = useStableCallback(async (): Promise<boolean> => {
    if (!deletingWorkspace) return false;
    const target = deletingWorkspace;
    // 删除工作区前先原子关闭其下属会话的打开标签页与空分屏，立即卸载 ChatView 并释放 git status 订阅
    const memberThreadRefs = threads
      .filter(
        (thread) =>
          thread.environmentId === target.environmentId &&
          thread.workspaceId === target.workspaceId,
      )
      .map((thread) => scopeThreadRef(thread.environmentId, thread.id));
    if (memberThreadRefs.length > 0) {
      closeWorkspaceTabsForThreads(memberThreadRefs, { includePinned: true });
    }
    const result = await deleteWorkspaceCommand({
      environmentId: target.environmentId,
      input: {
        workspaceId: target.workspaceId,
        removeWorktree: target.isWorktree,
        force: target.isWorktree,
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Could not delete workspace"),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
          }),
        );
      }
      return false;
    }
    toastManager.add({
      type: "success",
      title: orcaCopy.workspaceDeletedToast(target.title),
    });
    return true;
  });

  const createWorkspaceProjectOptions = projectGroups.filter(
    (group) => !group.archived && !group.isScratch && !isChiefWorkspaceGroup(group),
  );

  const defaultCreateWorkspaceProjectKey = (() => {
    if (
      createWorkspaceRequest?.projectKey &&
      createWorkspaceProjectOptions.some(
        (group) => group.projectKey === createWorkspaceRequest.projectKey,
      )
    ) {
      return createWorkspaceRequest.projectKey;
    }
    const activeThread = newThreadContext.activeThread ?? newThreadContext.activeDraftThread;
    if (activeThread) {
      const matched = createWorkspaceProjectOptions.find((group) =>
        group.memberProjectRefs.some(
          (ref) =>
            ref.environmentId === activeThread.environmentId &&
            ref.projectId === activeThread.projectId,
        ),
      );
      if (matched) return matched.projectKey;
    }
    if (newThreadContext.defaultProjectRef) {
      const matched = createWorkspaceProjectOptions.find((group) =>
        group.memberProjectRefs.some(
          (ref) =>
            ref.environmentId === newThreadContext.defaultProjectRef?.environmentId &&
            ref.projectId === newThreadContext.defaultProjectRef?.projectId,
        ),
      );
      if (matched) return matched.projectKey;
    }
    return createWorkspaceProjectOptions[0]?.projectKey ?? null;
  })();

  const cloneDialogEnv =
    orcaEnvironments.find((env) => env.environmentId === cloneDialogEnvId) ?? null;
  const createProjectDialogEnv =
    orcaEnvironments.find((env) => env.environmentId === createProjectDialogEnvId) ?? null;
  const browseFolderDialogEnv =
    orcaEnvironments.find((env) => env.environmentId === browseFolderDialogEnvId) ?? null;

  return {
    setSelectedAddProjectEnvId,
    cloneDialogEnvId,
    setCloneDialogEnvId,
    createProjectDialogEnvId,
    setCreateProjectDialogEnvId,
    browseFolderDialogEnvId,
    setBrowseFolderDialogEnvId,
    createWorkspaceOpen,
    renamingWorkspace,
    setRenamingWorkspace,
    deletingWorkspace,
    setDeletingWorkspace,
    effectiveAddProjectEnvId,
    agentOptionsByEnvironment,
    defaultAgentByEnvironment,
    resolveWorkspaceAgentCatalog,
    addLocalFolderPathAsProject,
    handleBrowseFolder,
    handleOpenCloneDialog,
    handleOpenCreateProjectDialog,
    handlePickParentFolder,
    handleSubmitCloneProject,
    handleSubmitCreateProject,
    handleOpenCreateWorkspace,
    handleOpenCreateWorkspaceForGroup,
    handleCreateWorkspaceDialogOpenChange,
    handleOpenProviderSettings,
    handleSubmitCreateWorkspace,
    handleRenameWorkspaceSubmit,
    handleDeleteWorkspaceConfirm,
    createWorkspaceProjectOptions,
    defaultCreateWorkspaceProjectKey,
    cloneDialogEnv,
    createProjectDialogEnv,
    browseFolderDialogEnv,
  };
}

export type SidebarWorkspaces = ReturnType<typeof useSidebarWorkspaces>;
