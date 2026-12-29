import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { useGT } from "gt-react";
import { m } from "../../i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { selectProjectGroupingSettings } from "@prismux/client-runtime/state/project-grouping";
import { useUiStateStore } from "../../uiStateStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useClientSettings } from "../../hooks/useSettings";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironments, useEnvironmentIdentities } from "../../state/environments";
import { useProjects, useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { deriveProviderEntriesByEnvironment } from "../../providerInstances";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSidebar } from "../ui/sidebar";
import { readOrcaProjectsPrefs, type OrcaProjectsPrefs } from "./orcaProjects/orcaProjects.logic";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";
import type { SidebarProviderEntry } from "./SidebarThreadRow";

type SidebarConfiguredProviderEntry = SidebarProviderEntry & {
  readonly hasCustomDisplayName?: boolean | undefined;
};

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarConfiguredProviderEntry>,
  right: ReadonlyMap<string, SidebarConfiguredProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  const leftIter = left.entries();
  for (const [instanceId, entry] of right) {
    const leftStep = leftIter.next();
    if (leftStep.done) return false;
    const [leftInstanceId, other] = leftStep.value;
    if (
      leftInstanceId !== instanceId ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.hasCustomDisplayName !== entry.hasCustomDisplayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.acpCommandPath !== entry.acpCommandPath ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// 不同环境可能复用同一个默认实例标识，须按环境分别解析。
const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarConfiguredProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarConfiguredProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

export const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

// 索引独立构建，方便编译器复用未变化的映射。
function useSidebarLookups() {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigs();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
      ),
    ),
  );
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
  };
}

/** 集中订阅侧栏共用的项目、环境、偏好与导航入口，避免各个菜单重复订阅。 */
export function useSidebarSources() {
  const gt = useGT();
  const orcaCopy = useOrcaProjectsCopy();
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
  } = useSidebarLookups();
  const { environments: environmentPresentationsList } = useEnvironments();
  const router = useRouter();
  const { isMobile, setOpen, setOpenMobile, isIconRail, isTextHidden } = useSidebar();
  const railCompact = !isMobile && isIconRail;
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy path"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const useOrcaCompactTree = !boringSidebarEnabled;
  const newThreadContext = useHandleNewThread();
  // 行回调只捕获处理函数，避免因路由上下文变化而失效。
  const { handleNewThread } = newThreadContext;
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const persistedHostOrder = useUiStateStore((store) => store.hostOrder);
  const persistedWorkspaceOrderByProjectKey = useUiStateStore(
    (store) => store.workspaceOrderByProjectKey,
  );
  const [orcaPrefs, setOrcaPrefs] = useState<OrcaProjectsPrefs>(() => readOrcaProjectsPrefs());
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);

  return {
    orcaCopy,
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    environmentPresentationsList,
    router,
    isMobile,
    setOpen,
    setOpenMobile,
    isTextHidden,
    railCompact,
    projectGroupingSettings,
    copyPathToClipboard,
    useOrcaCompactTree,
    newThreadContext,
    handleNewThread,
    clearSelection,
    localLastVisitedAtById,
    setProjectExpanded,
    persistedHostOrder,
    persistedWorkspaceOrderByProjectKey,
    orcaPrefs,
    setOrcaPrefs,
    sidebarContentRef,
  };
}

export type SidebarSources = ReturnType<typeof useSidebarSources>;
