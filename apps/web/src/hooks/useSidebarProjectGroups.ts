import { useMessages } from "gt-react";

import { orderItemsByPreferredIds, sortSidebarV2ProjectGroups } from "../components/Sidebar.logic";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@prismux/client-runtime/state/project-grouping";
import { desktopLocalBackendId, isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import {
  useEnvironmentIdentities,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../state/entities";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useClientSettings } from "./useSettings";

export function useSidebarProjectGroups() {
  const projects = useProjects();
  // Activity order lags a running thread's streaming ticks until its next
  // real change; reading every tick re-rendered the whole sidebar with it.
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const { environments: environmentPresentations } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolve = useMessages();
  const orderedProjects = orderItemsByPreferredIds({
    items: projects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const desktopLocalEnvIds = new Set<string>();
  const wslEnvIds = new Set<string>();
  for (const env of environmentPresentations) {
    if (isDesktopLocalConnectionTarget(env.entry.target)) {
      desktopLocalEnvIds.add(String(env.environmentId));
    }
    const backendId = desktopLocalBackendId(env.entry.target);
    if (backendId?.startsWith("wsl:") || /\bwsl\b/i.test(env.label)) {
      wslEnvIds.add(String(env.environmentId));
    }
  }
  const unsortedGroups = buildSidebarProjectSnapshots(
    {
      projects: sortOrder === "manual" ? orderedProjects : projects,
      groupScratchProjects: true,
      settings: groupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
      isDesktopLocalEnvironment: (environmentId) => desktopLocalEnvIds.has(String(environmentId)),
      isWslEnvironment: (environmentId) => wslEnvIds.has(String(environmentId)),
    },
    resolve,
  );
  return sortSidebarV2ProjectGroups(unsortedGroups, threads, sortOrder, delegatedUnderParent);
}
