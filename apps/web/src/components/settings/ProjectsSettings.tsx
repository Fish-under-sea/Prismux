import { EnvironmentId } from "@prismux/core-contracts";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, LayersIcon, LockIcon, PinIcon } from "lucide-react";

import { ProjectFavicon } from "../ProjectFavicon";
import { isChiefWorkspaceGroup } from "../sidebar/sidebarWorkspaceGrouping";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";
import { NewProjectsSettingsSection } from "./ProjectDefaultsSettings";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsSegmentedTabs, type SettingsSegmentedTabItem } from "./SettingsSegmentedTabs";
import { SettingsPageContainer } from "./settingsLayout";
import { ALL_ENVIRONMENTS_VALUE, selectEnvironmentAxis } from "./settingsScopeAxis";

export const PROJECTS_TAB_IDS = {
  projects: "projects",
  archived: "archived",
} as const;

export const PROJECTS_TAB_HASH_ANCHORS = {
  projects: [
    "projects",
    "new-projects",
    "new-projects-directory",
    "scratch-directory",
    "add-project-starts-in",
    "ghq-clone-layout",
    "project-overview",
    "project-defaults",
    "project-actions",
    "project-repositories",
  ] as const,
  archived: ["archived", "archived-threads", "archive"] as const,
} as const;

export function ProjectsSettings() {
  const gt = useGT();
  const { search: value, scope, groups, selectScope } = useSettingsScope();
  const selectedGroup = value.project
    ? (groups.find((group) => group.projectKey === value.project) ?? null)
    : null;
  const isSelectedChief = isChiefWorkspaceGroup(selectedGroup);
  const clearProjectScope = () =>
    selectScope({ project: undefined, machine: undefined, checkout: undefined });

  const unavailableContent =
    scope.kind === "unavailable" ? (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm text-muted-foreground">{scope.message}</p>
        <div className="flex flex-wrap items-center gap-2">
          {value.project ? (
            <Button
              variant="outline"
              size="xs"
              data-testid="projects-settings-back-btn"
              onClick={clearProjectScope}
            >
              <ArrowLeftIcon />
              <span>返回全部项目</span>
            </Button>
          ) : null}
          {value.machine || value.checkout ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => selectScope(selectEnvironmentAxis(value, ALL_ENVIRONMENTS_VALUE))}
            >
              <LayersIcon />
              <T>Show all environments</T>
            </Button>
          ) : null}
        </div>
      </div>
    ) : null;
  // Keep the panel mounted so it can follow members when regrouping changes the project key.
  const projectScope =
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    (scope.kind === "unavailable" &&
      (scope.reason === "project-missing" || scope.reason === "checkout-missing"));

  const selectedProjectHeader =
    value.project && projectScope ? (
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-foreground/[0.025] px-3 py-2 dark:bg-white/[0.03]">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="projects-settings-back-btn"
            onClick={clearProjectScope}
          >
            <ArrowLeftIcon className="size-3.5" />
            <span>返回全部项目</span>
          </Button>
          {selectedGroup ? (
            <div className="flex min-w-0 items-center gap-2">
              <ProjectFavicon project={selectedGroup} className="size-4 shrink-0" />
              <span className="truncate text-sm font-medium text-foreground">
                {selectedGroup.displayName}
              </span>
              {isSelectedChief ? (
                <Badge variant="info" size="sm" className="shrink-0">
                  <PinIcon className="size-2.5" />
                  <LockIcon className="size-2.5" />
                  主秘书工作区 · 已锁定
                </Badge>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    ) : null;

  const projectsTabContent =
    value.project && projectScope ? (
      <div
        id="projects"
        className="flex flex-col gap-5 [&_[data-settings-page-scroll]]:flex-none [&_[data-settings-page-scroll]]:overflow-visible [&_[data-settings-page-scroll]]:[mask-image:none] [&_[data-settings-page-scroll]]:[-webkit-mask-image:none] [&_[data-settings-page-scroll]]:[scrollbar-gutter:auto] [&_[data-settings-page-scroll]>div]:max-w-none [&_[data-settings-page-scroll]>div]:p-0"
      >
        <ProjectSettingsPanel
          projectKey={value.project}
          environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
          checkoutKey={value.checkout ?? null}
          unavailable={unavailableContent}
        />
      </div>
    ) : unavailableContent ? (
      <div id="projects">{unavailableContent}</div>
    ) : (
      <div id="projects" className="flex flex-col gap-7">
        <NewProjectsSettingsSection />
        <SettingsScopeNotice target="project" inline>
          {gt("Choose a project to manage its name, icon, checkouts and actions.")}
        </SettingsScopeNotice>
      </div>
    );

  const tabs: ReadonlyArray<SettingsSegmentedTabItem> = [
    {
      id: PROJECTS_TAB_IDS.projects,
      label: gt("Project configuration"),
      hashAnchors: PROJECTS_TAB_HASH_ANCHORS.projects,
      content: projectsTabContent,
    },
    {
      id: PROJECTS_TAB_IDS.archived,
      label: gt("Archived threads"),
      hashAnchors: PROJECTS_TAB_HASH_ANCHORS.archived,
      content: (
        <div id="archived" className="flex flex-col gap-7">
          <ArchivedThreadsPanel embedded />
        </div>
      ),
    },
  ];

  return (
    <SettingsPageContainer>
      {selectedProjectHeader}
      <SettingsSegmentedTabs
        tabs={tabs}
        defaultTabId={PROJECTS_TAB_IDS.projects}
        ariaLabel={gt("Projects and archive settings sections")}
      />
    </SettingsPageContainer>
  );
}
