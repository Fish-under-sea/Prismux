import { useClientSettings } from "../../hooks/useSettings";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { isChiefWorkspaceGroup } from "../sidebar/sidebarWorkspaceGrouping";

export function normalizeAndSortSettingsProjectGroups(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
): SidebarProjectSnapshot[] {
  return groups
    .map((group) =>
      isChiefWorkspaceGroup(group)
        ? { ...group, pinned: true, archived: false }
        : group,
    )
    .sort((a, b) => {
      const aChief = isChiefWorkspaceGroup(a);
      const bChief = isChiefWorkspaceGroup(b);
      if (aChief !== bChief) return aChief ? -1 : 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
}

export function useSettingsProjectGroups() {
  const projects = useProjects();
  // Avoid object selector identities that rebuild groups and every settings row on each write.
  const sidebarProjectGroupingMode = useClientSettings(
    (settings) => settings.sidebarProjectGroupingMode,
  );
  const sidebarProjectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const rawGroups = buildSidebarProjectSnapshots({
    projects,
    settings: { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides },
    primaryEnvironmentId,
    resolveEnvironmentLabel: (id) => labels.get(id) ?? null,
  });
  return normalizeAndSortSettingsProjectGroups(rawGroups);
}
