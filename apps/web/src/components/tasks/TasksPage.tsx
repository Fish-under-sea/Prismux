import {
  groupIssues,
  holdIssuePages,
  type EnvironmentIssueEntry,
} from "@prismux/client-runtime/issue-list";
import { sortProjectsByGroupOrder } from "@prismux/client-runtime/state/project-grouping";
import { isScratchProject } from "@prismux/client-runtime/state/projects";
import type {
  EnvironmentId,
  IssueInvolvement,
  IssueListInput,
  IssueListState,
  IssueTrackerKind,
  ProjectId,
  PullRequestInvolvement,
  PullRequestListInput,
  PullRequestListState,
} from "@prismux/core-contracts";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  CalendarArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  FolderPlusIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { useIssueList } from "~/state/issues";
import { usePullRequestHostList } from "~/state/pullRequests";
import { useDebouncedValue } from "~/state/queries";
import { useUiStateStore } from "~/uiStateStore";
import { IssueDetailPanel } from "../issue/IssueDetailPanel";
import { IssueGlyph, IssueStateGlyph } from "../issue/issuePresentation";
import { issueFilterProjects, issueListTargets } from "../issue/issuesSearch.logic";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { PullRequestDetailPanel } from "../pullRequest/PullRequestDetailPanel";
import { pullRequestProjectKey } from "../pullRequest/PullRequestListFilters";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  PullRequestActorAvatar,
  PullRequestLabelChip,
} from "../pullRequest/pullRequestPresentation";
import type { EnvironmentPullRequestEntry } from "../pullRequest/pullRequestList.logic";
import { useLocation } from "@tanstack/react-router";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { requestOpenCreateWorkspace } from "../sidebar/prismuxSidebarQuickNav.logic";
import { isChiefWorkspaceProject } from "../sidebar/sidebarWorkspaceGrouping";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarInset } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  PrismuxStageFrame,
  useWorkspaceTopbarPortal,
} from "../workspace/WorkspaceTopbarPortalContext";
import {
  applyTasksQueryPatch,
  DEFAULT_ISSUES_QUERY,
  DEFAULT_PRS_QUERY,
  DEFAULT_TASKS_SORT_ORDER,
  formatRelativeTaskTime,
  groupTaskRowsByProject,
  normalizeSelectedTaskProjectKeys,
  orderProjectsBySidebarHosts,
  parseTasksQuery,
  readSelectedTaskProjectKeys,
  resolveTasksEmptyState,
  shouldRenderTaskProjectGroups,
  sortTaskPullRequestEntries,
  useTasksViewCopy,
  writeSelectedTaskProjectKeys,
  type TaskProjectGroup,
  type TaskProjectGroupMeta,
  type TasksInvolvementFilter,
  type TasksItemStateFilter,
  type TasksSortOrder,
  type TasksTabMode,
} from "./tasksView.logic";

const PAGE_LIMIT = 50;

type TasksInlineDetailTarget =
  | {
      readonly kind: "issue";
      readonly rowKey: string;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly tracker: IssueTrackerKind;
      readonly host?: string | undefined;
      readonly scope: string;
      readonly key: string;
      readonly displayKey: string;
      readonly title: string;
      readonly url?: string | undefined;
      readonly listEntry: EnvironmentIssueEntry | null;
    }
  | {
      readonly kind: "pr";
      readonly rowKey: string;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly host?: string | undefined;
      readonly repository: string;
      readonly number: number;
      readonly title: string;
      readonly url?: string | undefined;
      readonly listEntry: EnvironmentPullRequestEntry | null;
    };

function getTasksDetailShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

function openExternalSafely(url: string | null | undefined) {
  if (!url) return;
  const api = readLocalApi();
  if (api?.shell?.openExternal) {
    void api.shell.openExternal(url).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function GitHubMark({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={cn("size-3.5", className)}
    >
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.1.78-.25.78-.55 0-.27-.01-1.16-.02-2.11-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.16 1.18.92-.26 1.9-.38 2.88-.39.98.01 1.96.13 2.88.39 2.2-1.49 3.16-1.18 3.16-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.26 5.67.42.36.79 1.06.79 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.66.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

function PresetChip({
  label,
  active,
  onClick,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      data-pmx-work-panel-control={active ? undefined : "1"}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-all outline-none active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-primary/45 bg-primary/14 font-semibold text-foreground shadow-2xs"
          : "border-border/70 bg-card/85 text-muted-foreground shadow-2xs hover:bg-foreground/[0.06] hover:text-foreground",
      )}
    >
      {active ? (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
      ) : null}
      <span>{label}</span>
    </button>
  );
}

function TaskProjectGroupHeader({
  group,
  project,
  showEnvironmentLabel,
}: {
  readonly group: Pick<
    TaskProjectGroup<unknown>,
    "key" | "title" | "repoSlug" | "environmentLabel" | "rows"
  >;
  readonly project: ProjectFaviconProject | null;
  readonly showEnvironmentLabel: boolean;
}) {
  const showRepoSlug =
    group.repoSlug !== null &&
    group.repoSlug.trim().toLowerCase() !== group.title.trim().toLowerCase();
  return (
    <header
      data-testid={`tasks-project-group-header-${group.key}`}
      className="flex min-w-[660px] items-center justify-between gap-2.5 border-b border-border/60 bg-muted/55 px-3.5 py-2"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className="h-3.5 w-1 shrink-0 rounded-full bg-primary/75" />
        {project ? (
          <ProjectFavicon project={project} className="size-3.5 shrink-0" />
        ) : (
          <FolderGit2Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary/80" />
        )}
        <span className="truncate text-xs font-semibold tracking-tight text-foreground">
          {group.title}
        </span>
        {showRepoSlug ? (
          <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">
            {group.repoSlug}
          </span>
        ) : null}
        {showEnvironmentLabel && group.environmentLabel ? (
          <span className="shrink-0 rounded-full border border-border/60 bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {group.environmentLabel}
          </span>
        ) : null}
      </div>
      <span className="inline-flex shrink-0 items-center rounded-full border border-border/65 bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
        {group.rows.length}
      </span>
    </header>
  );
}

/**
 * 1:1 Orca-aligned "Tasks" (`任务面板`) aggregated GitHub Issues / PRs / Projects view,
 * rendered natively inside Prismux's concave-corner liquid glass stage frame.
 */
export const TasksPage = memo(function TasksPage() {
  const copy = useTasksViewCopy();
  const navigateToMainApp = useNavigateToMainApp();
  const topbarPortal = useWorkspaceTopbarPortal();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const sidebarProjectGroups = useSidebarProjectGroups();
  const persistedHostOrder = useUiStateStore((store) => store.hostOrder);
  const visibleThreads = useVisibleThreadShells();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const routeHash = useLocation({ select: (loc) => loc.hash });
  const initialTabFromHash: TasksTabMode =
    routeHash === "prs" || routeHash === "pull-requests"
      ? "prs"
      : routeHash === "projects"
        ? "projects"
        : "issues";
  const [tabMode, setTabMode] = useState<TasksTabMode>(initialTabFromHash);
  const [prevRouteHash, setPrevRouteHash] = useState<string>(routeHash);
  if (prevRouteHash !== routeHash) {
    setPrevRouteHash(routeHash);
    if (routeHash === "prs" || routeHash === "pull-requests") {
      setTabMode("prs");
    } else if (routeHash === "issues") {
      setTabMode("issues");
    } else if (routeHash === "projects") {
      setTabMode("projects");
    }
  }
  const [sortOrder, setSortOrder] = useState<TasksSortOrder>(DEFAULT_TASKS_SORT_ORDER);
  const [issueQuery, setIssueQuery] = useState<string>(DEFAULT_ISSUES_QUERY);
  const [prQuery, setPrQuery] = useState<string>(DEFAULT_PRS_QUERY);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [selectedDetail, setSelectedDetail] = useState<TasksInlineDetailTarget | null>(null);
  const [detailHistory, setDetailHistory] = useState<readonly TasksInlineDetailTarget[]>([]);
  const [detailMaximized, setDetailMaximized] = useState(false);
  const [persistedProjectKeys, setPersistedProjectKeys] = useState<readonly string[] | null>(() =>
    readSelectedTaskProjectKeys(),
  );

  const openInlineDetail = useCallback((next: TasksInlineDetailTarget, pushCurrent = false) => {
    setSelectedDetail((current) => {
      if (pushCurrent && current && current.rowKey !== next.rowKey) {
        setDetailHistory((stack) => [...stack.slice(-15), current]);
      } else if (!pushCurrent) {
        setDetailHistory([]);
      }
      return next;
    });
  }, []);

  const closeInlineDetail = useCallback(() => {
    setSelectedDetail(null);
    setDetailHistory([]);
    setDetailMaximized(false);
  }, []);

  const stepBackInlineDetail = useCallback(() => {
    setDetailHistory((stack) => {
      if (stack.length === 0) {
        setSelectedDetail(null);
        setDetailMaximized(false);
        return stack;
      }
      const previous = stack[stack.length - 1]!;
      setSelectedDetail(previous);
      return stack.slice(0, -1);
    });
  }, []);

  // Close detail first, or close Tasks with Escape when no input/dialog holds focus.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest(
            "[data-slot='dialog-popup'], [data-slot='menu-popup'], [data-slot='popover-popup']",
          ))
      ) {
        return;
      }
      if (projectPickerOpen || filterPopoverOpen) return;
      event.preventDefault();
      if (selectedDetail !== null) {
        closeInlineDetail();
        return;
      }
      void navigateToMainApp();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeInlineDetail, filterPopoverOpen, navigateToMainApp, projectPickerOpen, selectedDetail]);

  const activeProjects = useMemo(() => {
    const filtered = projects.filter(
      (project) =>
        project.archivedAt === null &&
        !isChiefWorkspaceProject(project) &&
        !isScratchProject(project, scratchWorkspaceRootFor(project.environmentId)),
    );
    const bySidebarGroupOrder = sortProjectsByGroupOrder(filtered, sidebarProjectGroups);
    return orderProjectsBySidebarHosts({
      projects: bySidebarGroupOrder,
      preferredHostOrder: persistedHostOrder,
      primaryEnvironmentId,
      environments: environments.map((env) => ({
        environmentId: env.environmentId,
        label: env.label,
        isConnected: env.connection.phase === "connected",
      })),
    });
  }, [
    environments,
    persistedHostOrder,
    primaryEnvironmentId,
    projects,
    scratchWorkspaceRootFor,
    sidebarProjectGroups,
  ]);

  const environmentLabels = useMemo(
    () => new Map(environments.map((env) => [env.environmentId, env.label] as const)),
    [environments],
  );

  const availableProjectKeys = useMemo(
    () => activeProjects.map((project) => pullRequestProjectKey(project)),
    [activeProjects],
  );

  const selectedProjectKeys = useMemo(
    () => normalizeSelectedTaskProjectKeys(availableProjectKeys, persistedProjectKeys),
    [availableProjectKeys, persistedProjectKeys],
  );

  const selectedProjectKeySet = useMemo(() => new Set(selectedProjectKeys), [selectedProjectKeys]);

  const selectedProjects = useMemo(
    () =>
      activeProjects.filter((project) => selectedProjectKeySet.has(pullRequestProjectKey(project))),
    [activeProjects, selectedProjectKeySet],
  );

  const activeProjectByKey = useMemo(
    () =>
      new Map(activeProjects.map((project) => [pullRequestProjectKey(project), project] as const)),
    [activeProjects],
  );

  const selectedProjectMetaByKey = useMemo(() => {
    const map = new Map<string, TaskProjectGroupMeta>();
    for (const project of activeProjects) {
      const key = pullRequestProjectKey(project);
      const repoSlug =
        project.repositoryIdentity?.displayName?.trim() ||
        project.repositoryIdentity?.canonicalKey?.trim() ||
        null;
      map.set(key, {
        projectKey: key,
        title: project.title,
        repoSlug,
        environmentLabel: environmentLabels.get(project.environmentId) ?? null,
      });
    }
    return map;
  }, [activeProjects, environmentLabels]);

  const hasMultipleEnvironments = environments.length > 1;

  const updateProjectSelection = (nextKeys: readonly string[]) => {
    setPersistedProjectKeys(nextKeys);
    writeSelectedTaskProjectKeys(nextKeys);
  };

  const toggleProjectKey = (key: string) => {
    const next = selectedProjectKeySet.has(key)
      ? selectedProjectKeys.filter((item) => item !== key)
      : [...selectedProjectKeys, key];
    updateProjectSelection(next);
  };

  const activeRawQuery = tabMode === "prs" ? prQuery : issueQuery;
  const setActiveRawQuery = (next: string) => {
    if (tabMode === "prs") {
      setPrQuery(next);
    } else {
      setIssueQuery(next);
    }
  };

  const parsedQuery = useMemo(
    () => parseTasksQuery(activeRawQuery, tabMode === "prs" ? "prs" : "issues"),
    [activeRawQuery, tabMode],
  );
  const debouncedText = useDebouncedValue(parsedQuery.text, 260);

  // Real Prismux Issue list query targets (only when tab is Issues and >=1 project selected).
  const issueCapableEnvs = useMemo(
    () => environments.filter((env) => env.serverConfig?.environment.capabilities.issues === true),
    [environments],
  );

  const hiddenProjectPairs = useMemo(() => {
    // Exclude every project outside the active selection (including archived, scratch, Chief, and
    // unchecked checkouts) so another checkout of the same repo never hijacks the server scope.
    const pairs: Array<readonly [EnvironmentId, ProjectId]> = [];
    for (const project of projects) {
      if (!selectedProjectKeySet.has(pullRequestProjectKey(project))) {
        pairs.push([project.environmentId, project.id] as const);
      }
    }
    return pairs;
  }, [projects, selectedProjectKeySet]);

  const selectedProjectByRepoSlug = useMemo(() => {
    const byEnvAndSlug = new Map<string, ProjectId>();
    for (const project of selectedProjects) {
      const displayName = project.repositoryIdentity?.displayName?.trim().toLowerCase();
      if (displayName) {
        byEnvAndSlug.set(`${project.environmentId}\u0000${displayName}`, project.id);
      }
      const canonical = project.repositoryIdentity?.canonicalKey?.trim().toLowerCase();
      if (canonical) {
        const slashIdx = canonical.indexOf("/");
        if (slashIdx > 0) {
          byEnvAndSlug.set(
            `${project.environmentId}\u0000${canonical.slice(slashIdx + 1)}`,
            project.id,
          );
        }
      }
    }
    return byEnvAndSlug;
  }, [selectedProjects]);

  const issueTargets = useMemo(() => {
    if (tabMode !== "issues" || selectedProjects.length === 0 || issueCapableEnvs.length === 0) {
      return [];
    }
    const issueState: IssueListState =
      parsedQuery.state === "closed" ? "closed" : parsedQuery.state === "all" ? "all" : "open";
    const issueInvolvement: IssueInvolvement =
      parsedQuery.involvement === "assigned" ||
      parsedQuery.involvement === "authored" ||
      parsedQuery.involvement === "mentioned"
        ? parsedQuery.involvement
        : "all";
    const listInput: IssueListInput = {
      state: issueState,
      involvement: issueInvolvement,
      limit: PAGE_LIMIT,
      sort: sortOrder,
      ...(debouncedText ? { query: debouncedText } : {}),
      ...(parsedQuery.labels.length > 0 ? { labels: [...parsedQuery.labels] } : {}),
      ...(parsedQuery.assignee ? { assignee: parsedQuery.assignee } : {}),
    };
    const filteredProjects = issueFilterProjects(
      activeProjects.filter((project) =>
        issueCapableEnvs.some((env) => env.environmentId === project.environmentId),
      ),
      environmentLabels,
    );
    if (filteredProjects.length === 0) return [];
    return issueListTargets(
      issueCapableEnvs.map((env) => env.environmentId),
      filteredProjects,
      hiddenProjectPairs.length > 0 ? hiddenProjectPairs : undefined,
      listInput,
    );
  }, [
    activeProjects,
    debouncedText,
    environmentLabels,
    hiddenProjectPairs,
    issueCapableEnvs,
    parsedQuery.assignee,
    parsedQuery.involvement,
    parsedQuery.labels,
    parsedQuery.state,
    selectedProjects.length,
    sortOrder,
    tabMode,
  ]);

  const issueList = useIssueList(issueTargets);
  const heldIssues = useMemo(
    () => holdIssuePages(issueList.answers, new Map()),
    [issueList.answers],
  );
  const issueRows = useMemo<readonly EnvironmentIssueEntry[]>(() => {
    if (selectedProjects.length === 0) return [];
    const groups = groupIssues(heldIssues, debouncedText, activeProjects, sortOrder);
    const matched: EnvironmentIssueEntry[] = [];
    for (const row of groups.flatMap((group) => group.rows)) {
      const directKey = pullRequestProjectKey({
        environmentId: row.environmentId,
        id: row.projectId,
      });
      if (selectedProjectKeySet.has(directKey)) {
        matched.push(row);
        continue;
      }
      const fallbackProjectId = selectedProjectByRepoSlug.get(
        `${row.environmentId}\u0000${row.scope.trim().toLowerCase()}`,
      );
      if (fallbackProjectId !== undefined) {
        matched.push({ ...row, projectId: fallbackProjectId });
      }
    }
    return matched;
  }, [
    activeProjects,
    debouncedText,
    heldIssues,
    selectedProjectByRepoSlug,
    selectedProjectKeySet,
    selectedProjects.length,
    sortOrder,
  ]);

  // Real Prismux Pull Request host query targets (only when tab is PRs and >=1 project selected).
  const prCapableEnvs = useMemo(
    () =>
      environments.filter(
        (env) => env.serverConfig?.environment.capabilities.pullRequests === true,
      ),
    [environments],
  );

  const prTargets = useMemo(() => {
    if (tabMode !== "prs" || selectedProjects.length === 0 || prCapableEnvs.length === 0) {
      return [];
    }
    const prState: PullRequestListState =
      parsedQuery.state === "merged" ||
      parsedQuery.state === "closed" ||
      parsedQuery.state === "all"
        ? parsedQuery.state
        : "open";
    const prInvolvement: PullRequestInvolvement =
      parsedQuery.involvement === "authored"
        ? "authored"
        : parsedQuery.involvement === "review-requested"
          ? "reviewing"
          : "all";
    const projectsByEnv = new Map<EnvironmentId, ProjectId[]>();
    for (const project of selectedProjects) {
      if (!prCapableEnvs.some((env) => env.environmentId === project.environmentId)) continue;
      const list = projectsByEnv.get(project.environmentId) ?? [];
      list.push(project.id);
      projectsByEnv.set(project.environmentId, list);
    }
    const targets: Array<{
      readonly environmentId: EnvironmentId;
      readonly input: PullRequestListInput;
    }> = [];
    for (const [environmentId, projectIds] of projectsByEnv.entries()) {
      targets.push({
        environmentId,
        input: {
          state: prState,
          involvement: prInvolvement,
          limit: PAGE_LIMIT,
          projectIds,
          ...(debouncedText ? { query: debouncedText } : {}),
        },
      });
    }
    return targets;
  }, [
    debouncedText,
    parsedQuery.involvement,
    parsedQuery.state,
    prCapableEnvs,
    selectedProjects,
    tabMode,
  ]);

  const prList = usePullRequestHostList(prTargets);
  const prRows = useMemo<readonly EnvironmentPullRequestEntry[]>(() => {
    if (selectedProjects.length === 0 || !prList.data) return [];
    const entries: EnvironmentPullRequestEntry[] = [];
    for (const entry of prList.data.entries) {
      const directKey = pullRequestProjectKey({
        environmentId: entry.environmentId,
        id: entry.projectId,
      });
      if (selectedProjectKeySet.has(directKey)) {
        entries.push(entry);
        continue;
      }
      const fallbackProjectId = selectedProjectByRepoSlug.get(
        `${entry.environmentId}\u0000${entry.repository.trim().toLowerCase()}`,
      );
      if (fallbackProjectId !== undefined) {
        entries.push({ ...entry, projectId: fallbackProjectId });
      }
    }
    const authorFilter = parsedQuery.author?.toLowerCase();
    const filtered = authorFilter
      ? entries.filter((entry) => entry.author?.login.toLowerCase().includes(authorFilter))
      : entries;
    return sortTaskPullRequestEntries(filtered, sortOrder);
  }, [
    parsedQuery.author,
    prList.data,
    selectedProjectByRepoSlug,
    selectedProjectKeySet,
    selectedProjects.length,
    sortOrder,
  ]);

  const activeErrorMessages = useMemo<readonly string[]>(() => {
    const messages: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (text: string | null | undefined) => {
      const trimmed = text?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      messages.push(trimmed);
    };
    if (tabMode === "issues") {
      pushUnique(issueList.error);
      for (const [, answer] of issueList.answers) {
        for (const err of answer.errors) {
          pushUnique(err.projectTitle ? `${err.projectTitle}: ${err.message}` : err.message);
        }
        for (const tracker of answer.trackers) {
          if (!tracker.configured && tracker.detail) {
            pushUnique(`${tracker.host}: ${tracker.detail}`);
          }
        }
      }
    } else if (tabMode === "prs") {
      pushUnique(prList.error?.message);
      for (const err of prList.data?.errors ?? []) {
        pushUnique(err.projectTitle ? `${err.projectTitle}: ${err.message}` : err.message);
      }
      for (const provider of prList.data?.providers ?? []) {
        if (!provider.configured && provider.detail) {
          pushUnique(`${provider.host}: ${provider.detail}`);
        }
      }
    }
    return messages;
  }, [issueList.answers, issueList.error, prList.data, prList.error, tabMode]);

  const handleRetryErrors = () => {
    if (tabMode === "issues") {
      issueList.retry();
      issueList.refresh();
    } else if (tabMode === "prs") {
      prList.retry();
      prList.refresh();
    }
  };

  const isBusy =
    (tabMode === "issues" && issueList.isPending) || (tabMode === "prs" && prList.isPending);

  const handleRefresh = () => {
    if (tabMode === "issues") {
      issueList.refresh();
    } else if (tabMode === "prs") {
      prList.refresh();
    }
  };

  const handleResetQuery = () => {
    setActiveRawQuery(tabMode === "prs" ? DEFAULT_PRS_QUERY : DEFAULT_ISSUES_QUERY);
  };

  const externalGitHubUrl = useMemo(() => {
    if (selectedProjects.length !== 1) return null;
    const only = selectedProjects[0]!;
    const slug = only.repositoryIdentity?.canonicalKey;
    if (!slug) return null;
    if (slug.startsWith("https://")) return slug;
    if (slug.includes("/")) return `https://github.com/${slug.replace(/^github\.com[:/]/, "")}`;
    return null;
  }, [selectedProjects]);

  const threadCountByProjectKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const thread of visibleThreads) {
      if (thread.archivedAt !== null || thread.lineage.parentThreadId !== null) continue;
      const key = pullRequestProjectKey({
        environmentId: thread.environmentId,
        id: thread.projectId,
      });
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [visibleThreads]);

  const sourceContextLabel =
    selectedProjects.length === 0
      ? copy.sourceSelectedProjects
      : selectedProjects.length === 1
        ? selectedProjects[0]!.title
        : copy.sourceProjectCount(selectedProjects.length);

  const projectPickerLabel =
    selectedProjects.length === 0
      ? copy.projectPickerEmpty
      : selectedProjects.length === activeProjects.length
        ? copy.projectPickerCount(selectedProjects.length, activeProjects.length)
        : selectedProjects.length === 1
          ? selectedProjects[0]!.title
          : copy.projectPickerCount(selectedProjects.length, activeProjects.length);

  const emptyState = resolveTasksEmptyState({
    selectedProjectCount: selectedProjects.length,
    totalProjectCount: activeProjects.length,
    copy,
  });

  const handleOpenIssueRow = (entry: EnvironmentIssueEntry) => {
    const rowKey = `issue:${entry.environmentId}:${entry.projectId}:${entry.scope}:${entry.key}`;
    openInlineDetail({
      kind: "issue",
      rowKey,
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      tracker: entry.tracker,
      host: entry.host,
      scope: entry.scope,
      key: entry.key,
      displayKey: entry.displayKey,
      title: entry.title,
      url: entry.url,
      listEntry: entry,
    });
  };

  const handleOpenPrRow = (entry: EnvironmentPullRequestEntry) => {
    const rowKey = `pr:${entry.environmentId}:${entry.projectId}:${entry.repository}:${entry.number}`;
    openInlineDetail({
      kind: "pr",
      rowKey,
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      host: entry.host,
      repository: entry.repository,
      number: entry.number,
      title: entry.title,
      url: entry.url,
      listEntry: entry,
    });
  };

  const tableGridClass = "grid-cols-[84px_minmax(220px,1fr)_128px_92px_104px_80px]";

  const applyFilterPatch = (
    patch: Partial<{
      readonly state: TasksItemStateFilter;
      readonly involvement: TasksInvolvementFilter;
    }>,
  ) => {
    const mode = tabMode === "prs" ? "prs" : "issues";
    setActiveRawQuery(applyTasksQueryPatch(activeRawQuery, mode, patch));
  };

  const issueProjectGroups = useMemo(
    () =>
      groupTaskRowsByProject({
        rows: issueRows,
        projectsByKey: selectedProjectMetaByKey,
        projectOrderKeys: availableProjectKeys,
        getRowProjectKey: (row) =>
          pullRequestProjectKey({ environmentId: row.environmentId, id: row.projectId }),
        getRowRepoSlug: (row) => row.scope,
      }),
    [availableProjectKeys, issueRows, selectedProjectMetaByKey],
  );

  const prProjectGroups = useMemo(
    () =>
      groupTaskRowsByProject({
        rows: prRows,
        projectsByKey: selectedProjectMetaByKey,
        projectOrderKeys: availableProjectKeys,
        getRowProjectKey: (row) =>
          pullRequestProjectKey({ environmentId: row.environmentId, id: row.projectId }),
        getRowRepoSlug: (row) => row.repository,
      }),
    [availableProjectKeys, prRows, selectedProjectMetaByKey],
  );

  const showIssueProjectGroups = shouldRenderTaskProjectGroups({
    selectedProjectCount: selectedProjects.length,
    groupCount: issueProjectGroups.length,
  });

  const showPrProjectGroups = shouldRenderTaskProjectGroups({
    selectedProjectCount: selectedProjects.length,
    groupCount: prProjectGroups.length,
  });

  const activeResultCount =
    tabMode === "projects"
      ? activeProjects.length
      : tabMode === "prs"
        ? prRows.length
        : issueRows.length;

  const renderIssueRow = (entry: EnvironmentIssueEntry) => {
    const rowKey = `issue:${entry.environmentId}:${entry.projectId}:${entry.scope}:${entry.key}`;
    const isOpen = entry.state.category === "open";
    const isSelected = selectedDetail?.rowKey === rowKey;
    return (
      <div
        key={rowKey}
        data-selected={isSelected ? "true" : "false"}
        onClick={() => handleOpenIssueRow(entry)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            handleOpenIssueRow(entry);
          }
        }}
        className={cn(
          "grid min-h-12 min-w-[660px] cursor-pointer items-center gap-3 px-3.5 py-2 text-xs transition-colors focus-visible:bg-accent/65 focus-visible:outline-none",
          isSelected ? "bg-primary/10 ring-1 ring-inset ring-primary/30" : "hover:bg-accent/55",
          tableGridClass,
        )}
      >
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-muted-foreground">
          <IssueStateGlyph state={entry.state} />
          <span className="truncate">{entry.displayKey}</span>
        </span>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold leading-snug text-foreground">
            {entry.title}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
            <span className="truncate font-mono">{entry.scope}</span>
            {entry.labels.slice(0, 3).map((label) => (
              <PullRequestLabelChip key={label.name} label={label} />
            ))}
          </div>
        </div>
        <div className="flex items-center gap-1.5 overflow-hidden">
          {entry.assignees.length > 0 ? (
            <span className="flex items-center -space-x-1">
              {entry.assignees.slice(0, 3).map((assignee) => (
                <PullRequestActorAvatar
                  key={assignee.login}
                  actor={assignee}
                  className="ring-1 ring-background"
                />
              ))}
            </span>
          ) : (
            <span className="text-[11px] text-placeholder">{copy.unassignedLabel}</span>
          )}
        </div>
        <div>
          <span
            className={cn(
              "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium",
              isOpen
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                : "bg-violet-500/15 text-violet-700 dark:text-violet-300",
            )}
          >
            {isOpen ? copy.statusOpen : copy.statusClosed}
          </span>
        </div>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {formatRelativeTaskTime(entry.updatedAt, copy.isZh)}
        </span>
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={(event) => {
              event.stopPropagation();
              handleOpenIssueRow(entry);
            }}
          >
            {copy.openDetailAction}
          </Button>
        </div>
      </div>
    );
  };

  const renderPrRow = (entry: EnvironmentPullRequestEntry) => {
    const rowKey = `pr:${entry.environmentId}:${entry.projectId}:${entry.repository}:${entry.number}`;
    const isMerged = entry.state === "merged";
    const isOpen = entry.state === "open";
    const isSelected = selectedDetail?.rowKey === rowKey;
    return (
      <div
        key={rowKey}
        data-selected={isSelected ? "true" : "false"}
        onClick={() => handleOpenPrRow(entry)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            handleOpenPrRow(entry);
          }
        }}
        className={cn(
          "grid min-h-12 min-w-[660px] cursor-pointer items-center gap-3 px-3.5 py-2 text-xs transition-colors focus-visible:bg-accent/65 focus-visible:outline-none",
          isSelected ? "bg-primary/10 ring-1 ring-inset ring-primary/30" : "hover:bg-accent/55",
          tableGridClass,
        )}
      >
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-muted-foreground">
          {isMerged ? (
            <PullRequestGlyph.merged className="size-3.5 shrink-0 text-violet-500" />
          ) : (
            <PullRequestGlyph.pullRequest
              className={cn("size-3.5 shrink-0", isOpen ? "text-emerald-500" : "text-rose-500")}
            />
          )}
          <span>#{entry.number}</span>
        </span>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold leading-snug text-foreground">
            {entry.title}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
            <span className="truncate font-mono">{entry.repository}</span>
            <span className="inline-flex items-center gap-0.5 truncate font-mono opacity-80">
              <GitBranchIcon className="size-3 shrink-0" />
              {entry.headBranch}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-1.5 overflow-hidden">
          {entry.author ? (
            <>
              <PullRequestActorAvatar actor={entry.author} />
              <span className="truncate text-[11px] text-muted-foreground">
                {entry.author.login}
              </span>
            </>
          ) : (
            <span className="text-[11px] text-placeholder">—</span>
          )}
        </div>
        <div>
          <span
            className={cn(
              "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium",
              isMerged
                ? "bg-violet-500/15 text-violet-700 dark:text-violet-300"
                : entry.isDraft
                  ? "bg-muted text-muted-foreground"
                  : isOpen
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-rose-500/15 text-rose-700 dark:text-rose-300",
            )}
          >
            {isMerged
              ? copy.statusMerged
              : entry.isDraft
                ? copy.statusDraft
                : isOpen
                  ? copy.statusOpen
                  : copy.statusClosed}
          </span>
        </div>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {formatRelativeTaskTime(entry.updatedAt, copy.isZh)}
        </span>
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={(event) => {
              event.stopPropagation();
              handleOpenPrRow(entry);
            }}
          >
            {copy.openDetailAction}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <SidebarInset className="h-dvh min-w-0 flex-1 overflow-hidden">
      <PrismuxStageFrame
        glassZone="workPanels"
        rightPanelOpen={topbarPortal.standaloneRightPanelOpen}
      >
        <div
          data-testid="prismux-tasks-page"
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* Unified Work-Panel Header Bar */}
          <header className="flex flex-none flex-wrap items-center justify-between gap-2.5 border-b border-border/65 px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-task-source="github"
                      aria-label={copy.githubSourceLabel}
                      aria-pressed="true"
                      onClick={() => setProjectPickerOpen(true)}
                      className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-primary/14 text-primary transition-colors hover:bg-primary/20 active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  }
                >
                  <GitHubMark className="size-4" />
                </TooltipTrigger>
                <TooltipPopup side="bottom" sideOffset={6}>
                  {copy.githubSourceLabel}
                </TooltipPopup>
              </Tooltip>

              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
                  {copy.pageTitle}
                </h1>
                {activeResultCount > 0 ? (
                  <span className="inline-flex shrink-0 items-center rounded-full border border-border/65 bg-muted/75 px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                    {activeResultCount}
                  </span>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => setProjectPickerOpen(true)}
                data-testid="tasks-source-summary"
                data-pmx-work-panel-control="1"
                className="inline-flex h-7 max-w-[min(360px,40vw)] cursor-pointer items-center gap-1.5 rounded-lg border border-border/75 bg-card px-2.5 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-accent hover:text-foreground active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="font-medium text-foreground">{copy.sourcePrefixGitHub}</span>
                <span aria-hidden="true" className="opacity-50">
                  ·
                </span>
                <span className="truncate">{sourceContextLabel}</span>
              </button>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <div
                role="tablist"
                aria-label={copy.pageTitle}
                data-slot="tabs-list"
                className="inline-flex items-center gap-0.5 rounded-lg border border-border/70 bg-muted/60 p-0.5 text-xs"
              >
                {(
                  [
                    { id: "issues", label: copy.tabIssues },
                    { id: "prs", label: copy.tabPrs },
                    { id: "projects", label: copy.tabProjects },
                  ] as const
                ).map((tab) => {
                  const active = tabMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-slot="tabs-trigger"
                      data-active={active ? "" : undefined}
                      data-testid={`tasks-tab-${tab.id}`}
                      onClick={() => {
                        setTabMode(tab.id);
                        if (tab.id === "projects") {
                          setDetailMaximized(false);
                        }
                      }}
                      className={cn(
                        "h-6 cursor-pointer rounded-md border border-transparent px-2.5 text-xs font-medium transition-all outline-none active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "bg-background font-semibold text-foreground shadow-xs"
                          : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Project source multi-select popover */}
              <Popover open={projectPickerOpen} onOpenChange={setProjectPickerOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      data-testid="tasks-project-picker-trigger"
                      data-pmx-work-panel-control="1"
                      className="inline-flex h-7 max-w-[220px] cursor-pointer items-center gap-1.5 rounded-lg border border-border/75 bg-card px-2.5 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-accent active:translate-y-px focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  }
                >
                  <FolderGit2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{projectPickerLabel}</span>
                  <ChevronDownIcon className="ml-0.5 size-3.5 shrink-0 text-muted-foreground" />
                </PopoverTrigger>
                <PopoverPopup side="bottom" align="end" sideOffset={6} className="w-72 p-1.5">
                  <div className="flex items-center justify-between border-b border-border/50 px-2 py-1.5">
                    <span className="text-[11px] font-semibold text-muted-foreground">
                      {copy.sourceSelectedProjects}
                    </span>
                    <div className="flex items-center gap-2 text-[11px]">
                      {activeProjects.length > 0 ? (
                        <>
                          <button
                            type="button"
                            onClick={() => updateProjectSelection(availableProjectKeys)}
                            className="cursor-pointer text-primary hover:underline"
                          >
                            {copy.selectAllProjects}
                          </button>
                          <button
                            type="button"
                            onClick={() => updateProjectSelection([])}
                            className="cursor-pointer text-muted-foreground hover:text-foreground"
                          >
                            {copy.clearSelection}
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="max-h-60 overflow-y-auto py-1">
                    {activeProjects.length === 0 ? (
                      <div className="px-2 py-4 text-center text-xs text-muted-foreground">
                        {copy.noProjectsConfiguredTitle}
                      </div>
                    ) : (
                      activeProjects.map((project) => {
                        const key = pullRequestProjectKey(project);
                        const checked = selectedProjectKeySet.has(key);
                        const envName = environmentLabels.get(project.environmentId);
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => toggleProjectKey(key)}
                            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent"
                          >
                            <span
                              className={cn(
                                "grid size-4 shrink-0 place-items-center rounded border transition-colors",
                                checked
                                  ? "border-primary bg-primary text-primary-foreground"
                                  : "border-border/80 bg-background",
                              )}
                            >
                              {checked ? <CheckIcon className="size-3" /> : null}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                              {project.title}
                            </span>
                            {envName ? (
                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                {envName}
                              </span>
                            ) : null}
                          </button>
                        );
                      })
                    )}
                  </div>
                  <div className="border-t border-border/50 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setProjectPickerOpen(false);
                        openCommandPalette({ open: "add-project" });
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <FolderPlusIcon className="size-3.5" />
                      <span>{copy.addProjectAction}</span>
                    </button>
                  </div>
                </PopoverPopup>
              </Popover>

              {/* External GitHub open button */}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        data-pmx-work-panel-control="1"
                        disabled={!externalGitHubUrl}
                        onClick={() => openExternalSafely(externalGitHubUrl)}
                        aria-label={
                          externalGitHubUrl
                            ? copy.openInGitHubTooltip
                            : copy.openInGitHubDisabledTooltip
                        }
                        className="size-7 rounded-lg border-border/75 bg-card text-foreground shadow-xs hover:bg-accent disabled:opacity-50"
                      >
                        <ExternalLinkIcon className="size-3.5" />
                      </Button>
                    </span>
                  }
                />
                <TooltipPopup side="bottom" sideOffset={6}>
                  {externalGitHubUrl ? copy.openInGitHubTooltip : copy.openInGitHubDisabledTooltip}
                </TooltipPopup>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-testid="tasks-close-button"
                      onClick={() => void navigateToMainApp()}
                      aria-label={copy.closeLabel}
                      className="size-7 rounded-md text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                    />
                  }
                >
                  <XIcon className="size-4" />
                </TooltipTrigger>
                <TooltipPopup side="bottom" sideOffset={6}>
                  {copy.closeTooltip}
                </TooltipPopup>
              </Tooltip>
            </div>
          </header>

          {/* Main Content Area (4px grid padding) */}
          <div className="flex min-h-0 flex-1 gap-3 overflow-hidden p-4">
            {/* Main Content: Projects Grid OR Joined Filter Chrome + Table Shell */}
            {!(selectedDetail !== null && detailMaximized) ? (
              tabMode === "projects" ? (
                <div
                  data-pmx-work-panel-card="1"
                  className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border/75 bg-card shadow-xs"
                >
                  {activeProjects.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
                      <span className="mb-3 grid size-11 place-items-center rounded-full bg-primary/14 text-primary">
                        <FolderGit2Icon className="size-5" aria-hidden="true" />
                      </span>
                      <p className="text-sm font-semibold text-foreground">
                        {copy.noProjectsConfiguredTitle}
                      </p>
                      <p className="mt-1.5 max-w-md text-[11.5px] font-normal leading-[1.5] text-muted-foreground">
                        {copy.noProjectsConfiguredDescription}
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-pmx-work-panel-control="1"
                        onClick={() => openCommandPalette({ open: "add-project" })}
                        className="mt-4 gap-1.5"
                      >
                        <FolderPlusIcon className="size-3.5" />
                        {copy.addProjectAction}
                      </Button>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 overflow-y-auto p-4 md:grid-cols-2 xl:grid-cols-3">
                      {activeProjects.map((project) => {
                        const key = pullRequestProjectKey(project);
                        const count = threadCountByProjectKey.get(key) ?? 0;
                        const envName = environmentLabels.get(project.environmentId);
                        return (
                          <div
                            key={key}
                            data-pmx-work-panel-control="1"
                            className="flex flex-col justify-between gap-3 rounded-xl border border-border/75 bg-card p-4 shadow-xs transition-colors hover:border-primary/45"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center justify-between gap-2">
                                <span className="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold tracking-tight text-foreground">
                                  <FolderGit2Icon className="size-4 shrink-0 text-primary/85" />
                                  <span className="truncate">{project.title}</span>
                                </span>
                                {envName ? (
                                  <span className="shrink-0 rounded-full border border-border/60 bg-muted/80 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                                    {envName}
                                  </span>
                                ) : null}
                              </div>
                              <p className="mt-1 truncate font-mono text-[11px] font-normal text-muted-foreground">
                                {project.repositoryIdentity?.canonicalKey ?? project.workspaceRoot}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-2.5 text-[11.5px]">
                              <span className="text-muted-foreground tabular-nums">
                                {copy.projectsLinkedThreads(count)}
                              </span>
                              <div className="flex items-center gap-1.5">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => {
                                    updateProjectSelection([key]);
                                    setTabMode("issues");
                                  }}
                                >
                                  {copy.projectsOpenIssues}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => {
                                    updateProjectSelection([key]);
                                    setTabMode("prs");
                                  }}
                                >
                                  {copy.projectsOpenPrs}
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  onClick={() => requestOpenCreateWorkspace()}
                                >
                                  <PlusIcon className="size-3" />
                                  {copy.projectsCreateWorkspace}
                                </Button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className={cn(
                    "flex min-h-0 flex-col overflow-hidden transition-[width,flex-basis] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
                    selectedDetail !== null
                      ? "hidden min-w-[340px] flex-[0.9] lg:flex"
                      : "min-w-0 flex-1",
                  )}
                >
                  {/* Filter Chrome (joined smoothly to table shell below, unified workPanels surface) */}
                  <div
                    data-testid="tasks-filter-chrome"
                    data-pmx-work-panel-card="1"
                    className="flex flex-none flex-col gap-2.5 rounded-t-xl border border-border/75 bg-card px-3.5 py-3"
                  >
                    {/* Preset Chips Row */}
                    {tabMode === "prs" ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="flex flex-wrap gap-1.5">
                          {(
                            [
                              { id: "open", label: copy.chipOpen },
                              { id: "merged", label: copy.chipMerged },
                              { id: "closed", label: copy.chipClosed },
                              { id: "all", label: copy.chipAll },
                            ] as const
                          ).map((chip) => (
                            <PresetChip
                              key={chip.id}
                              label={chip.label}
                              active={parsedQuery.state === chip.id}
                              onClick={() => applyFilterPatch({ state: chip.id })}
                            />
                          ))}
                        </div>
                        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border/60" />
                        <div className="flex flex-wrap gap-1.5">
                          {(
                            [
                              { id: "assigned", label: copy.chipAssignedToMe },
                              { id: "review-requested", label: copy.chipReviewRequested },
                              { id: "authored", label: copy.chipAuthoredByMe },
                            ] as const
                          ).map((chip) => (
                            <PresetChip
                              key={chip.id}
                              label={chip.label}
                              active={parsedQuery.involvement === chip.id}
                              onClick={() =>
                                applyFilterPatch({
                                  involvement:
                                    parsedQuery.involvement === chip.id ? "all" : chip.id,
                                })
                              }
                            />
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(
                          [
                            { id: "open", label: copy.chipOpen },
                            { id: "closed", label: copy.chipClosed },
                            { id: "all", label: copy.chipAll },
                          ] as const
                        ).map((chip) => (
                          <PresetChip
                            key={chip.id}
                            label={chip.label}
                            active={
                              parsedQuery.state === chip.id && parsedQuery.involvement === "all"
                            }
                            onClick={() => applyFilterPatch({ state: chip.id, involvement: "all" })}
                          />
                        ))}
                        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border/60" />
                        <PresetChip
                          label={copy.chipAssignedToMe}
                          active={parsedQuery.involvement === "assigned"}
                          onClick={() =>
                            applyFilterPatch({
                              state: parsedQuery.state,
                              involvement:
                                parsedQuery.involvement === "assigned" ? "all" : "assigned",
                            })
                          }
                        />
                      </div>
                    )}

                    {/* Filter Dropdown + Live Query Input + Create (+) + Refresh (↻) */}
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {(() => {
                        const activeFilterCount =
                          (parsedQuery.state !== "open" ? 1 : 0) +
                          (parsedQuery.involvement !== "all" ? 1 : 0) +
                          (sortOrder !== DEFAULT_TASKS_SORT_ORDER ? 1 : 0);
                        const stateOptions =
                          tabMode === "prs"
                            ? ([
                                { id: "open", label: copy.chipOpen },
                                { id: "merged", label: copy.chipMerged },
                                { id: "closed", label: copy.chipClosed },
                                { id: "all", label: copy.chipAll },
                              ] as const)
                            : ([
                                { id: "open", label: copy.chipOpen },
                                { id: "closed", label: copy.chipClosed },
                                { id: "all", label: copy.chipAll },
                              ] as const);
                        const involvementOptions =
                          tabMode === "prs"
                            ? ([
                                { id: "all", label: copy.chipAll },
                                { id: "assigned", label: copy.chipAssignedToMe },
                                { id: "authored", label: copy.chipAuthoredByMe },
                                { id: "review-requested", label: copy.chipReviewRequested },
                              ] as const)
                            : ([
                                { id: "all", label: copy.chipAll },
                                { id: "assigned", label: copy.chipAssignedToMe },
                                { id: "authored", label: copy.chipAuthoredByMe },
                                { id: "mentioned", label: copy.chipMentioned },
                              ] as const);
                        const sortOptions = [
                          {
                            id: "created",
                            label: copy.sortNewest,
                            Icon: CalendarArrowDownIcon,
                          },
                          {
                            id: "updated",
                            label: copy.sortRecentlyUpdated,
                            Icon: ClockIcon,
                          },
                        ] as const;

                        return (
                          <Popover open={filterPopoverOpen} onOpenChange={setFilterPopoverOpen}>
                            <PopoverTrigger
                              render={
                                <button
                                  type="button"
                                  data-testid="tasks-filters-dropdown"
                                  data-pmx-work-panel-control="1"
                                  className={cn(
                                    "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium shadow-2xs transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                                    activeFilterCount > 0
                                      ? "border-primary/45 bg-primary/12 text-foreground hover:bg-primary/16"
                                      : "border-border/75 bg-card text-foreground hover:bg-accent",
                                  )}
                                />
                              }
                            >
                              <SlidersHorizontalIcon className="size-3.5 text-muted-foreground" />
                              <span>{copy.filterDropdownLabel}</span>
                              {activeFilterCount > 0 ? (
                                <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-primary/18 px-1 text-3xs font-semibold text-primary tabular-nums">
                                  {activeFilterCount}
                                </span>
                              ) : null}
                              <ChevronDownIcon className="size-3 text-muted-foreground" />
                            </PopoverTrigger>
                            <PopoverPopup
                              side="bottom"
                              align="start"
                              sideOffset={6}
                              padding="none"
                              className="w-80 overflow-hidden"
                            >
                              <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-foreground/[0.025] px-3.5 py-2.5">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                  <SlidersHorizontalIcon
                                    className="size-3.5 text-primary"
                                    aria-hidden="true"
                                  />
                                  <span>{copy.filterDropdownLabel}</span>
                                </span>
                                {activeFilterCount > 0 ? (
                                  <button
                                    type="button"
                                    data-testid="tasks-filters-reset"
                                    onClick={() => {
                                      applyFilterPatch({ state: "open", involvement: "all" });
                                      setSortOrder(DEFAULT_TASKS_SORT_ORDER);
                                    }}
                                    className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
                                  >
                                    <RotateCcwIcon className="size-3" aria-hidden="true" />
                                    <span>{copy.filterResetAction}</span>
                                  </button>
                                ) : null}
                              </div>

                              <div className="flex flex-col gap-3 p-3.5 text-xs">
                                <div className="space-y-1.5">
                                  <div className="text-2xs font-medium tracking-wide text-muted-foreground">
                                    {copy.filterSectionState}
                                  </div>
                                  <div
                                    className={cn(
                                      "grid gap-1.5",
                                      tabMode === "prs" ? "grid-cols-4" : "grid-cols-3",
                                    )}
                                  >
                                    {stateOptions.map((opt) => {
                                      const active = parsedQuery.state === opt.id;
                                      return (
                                        <button
                                          key={opt.id}
                                          type="button"
                                          aria-pressed={active}
                                          onClick={() => applyFilterPatch({ state: opt.id })}
                                          className={cn(
                                            "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                            active
                                              ? "border-primary/45 bg-primary/14 font-semibold text-foreground shadow-2xs"
                                              : "border-border/55 bg-foreground/[0.03] font-medium text-muted-foreground hover:border-border hover:bg-foreground/[0.07] hover:text-foreground",
                                          )}
                                        >
                                          {active ? (
                                            <span
                                              aria-hidden="true"
                                              className="size-1.5 shrink-0 rounded-full bg-primary"
                                            />
                                          ) : null}
                                          <span>{opt.label}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>

                                <div className="space-y-1.5 border-t border-border/55 pt-3">
                                  <div className="text-2xs font-medium tracking-wide text-muted-foreground">
                                    {copy.filterSectionInvolvement}
                                  </div>
                                  <div className="grid grid-cols-2 gap-1.5">
                                    {involvementOptions.map((opt) => {
                                      const active = parsedQuery.involvement === opt.id;
                                      return (
                                        <button
                                          key={opt.id}
                                          type="button"
                                          aria-pressed={active}
                                          onClick={() => applyFilterPatch({ involvement: opt.id })}
                                          className={cn(
                                            "inline-flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-lg border px-2.5 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                            active
                                              ? "border-primary/45 bg-primary/14 font-semibold text-foreground shadow-2xs"
                                              : "border-border/55 bg-foreground/[0.03] font-medium text-muted-foreground hover:border-border hover:bg-foreground/[0.07] hover:text-foreground",
                                          )}
                                        >
                                          <span className="truncate">{opt.label}</span>
                                          {active ? (
                                            <CheckIcon
                                              className="size-3 shrink-0 text-primary"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>

                                <div className="space-y-1.5 border-t border-border/55 pt-3">
                                  <div className="text-2xs font-medium tracking-wide text-muted-foreground">
                                    {copy.filterSectionSort}
                                  </div>
                                  <div className="grid grid-cols-2 gap-1.5">
                                    {sortOptions.map((opt) => {
                                      const active = sortOrder === opt.id;
                                      const Icon = opt.Icon;
                                      return (
                                        <button
                                          key={opt.id}
                                          type="button"
                                          data-sort-option={opt.id}
                                          aria-pressed={active}
                                          onClick={() => setSortOrder(opt.id)}
                                          className={cn(
                                            "inline-flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-lg border px-2.5 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                            active
                                              ? "border-primary/45 bg-primary/14 font-semibold text-foreground shadow-2xs"
                                              : "border-border/55 bg-foreground/[0.03] font-medium text-muted-foreground hover:border-border hover:bg-foreground/[0.07] hover:text-foreground",
                                          )}
                                        >
                                          <span className="inline-flex min-w-0 items-center gap-1.5">
                                            <Icon
                                              className={cn(
                                                "size-3.5 shrink-0",
                                                active ? "text-primary" : "text-muted-foreground",
                                              )}
                                              aria-hidden="true"
                                            />
                                            <span className="truncate">{opt.label}</span>
                                          </span>
                                          {active ? (
                                            <CheckIcon
                                              className="size-3 shrink-0 text-primary"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              </div>
                            </PopoverPopup>
                          </Popover>
                        );
                      })()}

                      <div className="relative min-w-0 flex-1 basis-56">
                        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          ref={searchInputRef}
                          data-testid="tasks-query-input"
                          data-pmx-work-panel-control="1"
                          value={activeRawQuery}
                          onChange={(event) => setActiveRawQuery(event.target.value)}
                          placeholder={
                            tabMode === "prs"
                              ? copy.searchPrsPlaceholder
                              : copy.searchIssuesPlaceholder
                          }
                          className="h-8 rounded-md border-border/75 bg-card pr-8 pl-8 font-mono text-xs text-foreground shadow-xs"
                        />
                        {activeRawQuery.length > 0 ? (
                          <button
                            type="button"
                            aria-label={copy.clearSearchLabel}
                            onClick={handleResetQuery}
                            className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <XIcon className="size-3.5" />
                          </button>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                data-testid="tasks-create-button"
                                data-pmx-work-panel-control="1"
                                onClick={() => requestOpenCreateWorkspace()}
                                aria-label={copy.createTaskTooltip}
                                className="size-8 border-border/75 bg-card text-foreground shadow-xs hover:bg-accent"
                              />
                            }
                          >
                            <PlusIcon className="size-4" />
                          </TooltipTrigger>
                          <TooltipPopup side="bottom" sideOffset={6}>
                            {copy.createTaskTooltip}
                          </TooltipPopup>
                        </Tooltip>

                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                data-testid="tasks-refresh-button"
                                data-pmx-work-panel-control="1"
                                onClick={handleRefresh}
                                disabled={isBusy}
                                aria-busy={isBusy}
                                aria-label={
                                  isBusy ? copy.refreshingTasksTooltip : copy.refreshTasksTooltip
                                }
                                className="size-8 border-border/75 bg-card text-foreground shadow-xs hover:bg-accent"
                              />
                            }
                          >
                            {isBusy ? (
                              <LoaderCircleIcon className="size-4 animate-spin" />
                            ) : (
                              <RefreshCwIcon className="size-4" />
                            )}
                          </TooltipTrigger>
                          <TooltipPopup side="bottom" sideOffset={6}>
                            {isBusy ? copy.refreshingTasksTooltip : copy.refreshTasksTooltip}
                          </TooltipPopup>
                        </Tooltip>
                      </div>
                    </div>
                  </div>

                  {/* Joined Table Shell (rounded-t-none border-t-0, zero doubled seam) */}
                  <div
                    data-pmx-work-panel-card="1"
                    className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-xl border border-t-0 border-border/75 bg-card shadow-xs"
                  >
                    <div className="min-h-0 flex-1 overflow-auto">
                      {/* Sticky Table Header */}
                      <div
                        data-testid="tasks-table-header"
                        data-pmx-work-panel-control="1"
                        className={cn(
                          "sticky top-0 z-10 grid h-8 min-w-[660px] items-center gap-3 border-b border-border/70 bg-muted/85 px-3.5 text-[11px] font-semibold tracking-wider text-muted-foreground",
                          tableGridClass,
                        )}
                      >
                        <span>{copy.columnId}</span>
                        <span>{copy.columnTitleContext}</span>
                        <span>
                          {tabMode === "prs" ? copy.columnReviewers : copy.columnAssignees}
                        </span>
                        <span>{copy.columnStatus}</span>
                        <span>{copy.columnUpdated}</span>
                        <span />
                      </div>

                      {/* Actionable Error / Unconfigured Tracker Banner */}
                      {activeErrorMessages.length > 0 ? (
                        <div
                          role="alert"
                          data-testid="tasks-error-banner"
                          className="flex flex-wrap items-start justify-between gap-2.5 border-b border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-xs text-destructive"
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-2">
                            <AlertCircleIcon
                              aria-hidden="true"
                              className="mt-0.5 size-3.5 shrink-0"
                            />
                            <div className="min-w-0 space-y-0.5">
                              <p className="font-semibold">{copy.errorPrefix}</p>
                              {activeErrorMessages.map((msgText) => (
                                <p key={msgText} className="break-words text-[11.5px] opacity-90">
                                  {msgText}
                                </p>
                              ))}
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={isBusy}
                            onClick={handleRetryErrors}
                            className="shrink-0 border-destructive/40 text-destructive hover:bg-destructive/12"
                          >
                            {copy.retryAction}
                          </Button>
                        </div>
                      ) : null}

                      {/* Loading skeletons */}
                      {isBusy && (tabMode === "issues" ? issueRows.length : prRows.length) === 0 ? (
                        <div className="divide-y divide-border/40">
                          {Array.from({ length: 6 }).map((_, index) => (
                            <div
                              key={index}
                              className={cn(
                                "grid min-h-12 min-w-[660px] items-center gap-3 px-3 py-2.5",
                                tableGridClass,
                              )}
                            >
                              <div className="h-5 w-14 animate-pulse rounded bg-muted/70" />
                              <div className="space-y-1.5">
                                <div className="h-3.5 w-3/5 animate-pulse rounded bg-muted/70" />
                                <div className="h-3 w-2/5 animate-pulse rounded bg-muted/55" />
                              </div>
                              <div className="h-4 w-20 animate-pulse rounded bg-muted/55" />
                              <div className="h-5 w-14 animate-pulse rounded-full bg-muted/65" />
                              <div className="h-3 w-16 animate-pulse rounded bg-muted/55" />
                              <div className="h-6 w-12 animate-pulse rounded bg-muted/65" />
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {/* Empty State */}
                      {!isBusy &&
                      (tabMode === "issues" ? issueRows.length : prRows.length) === 0 ? (
                        <div
                          data-testid="tasks-empty-state"
                          className="flex min-h-[260px] flex-col items-center justify-center px-6 py-12 text-center"
                        >
                          <span className="mb-3 grid size-11 place-items-center rounded-full bg-primary/14 text-primary">
                            {tabMode === "prs" ? (
                              <PullRequestGlyph.pullRequest className="size-5" aria-hidden="true" />
                            ) : (
                              <GitHubMark className="size-5" />
                            )}
                          </span>
                          <p className="text-sm font-semibold text-foreground">
                            {emptyState.title}
                          </p>
                          <p className="mt-1.5 max-w-md text-[11.5px] font-normal leading-[1.5] text-muted-foreground">
                            {emptyState.description}
                          </p>
                          {emptyState.kind === "no-sources" ? (
                            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                              {activeProjects.length > 0 ? (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  data-pmx-work-panel-control="1"
                                  onClick={() => updateProjectSelection(availableProjectKeys)}
                                >
                                  {copy.selectAllProjects}
                                </Button>
                              ) : (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  data-pmx-work-panel-control="1"
                                  onClick={() => openCommandPalette({ open: "add-project" })}
                                  className="gap-1.5"
                                >
                                  <FolderPlusIcon className="size-3.5" />
                                  {copy.addProjectAction}
                                </Button>
                              )}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Real GitHub Issues Rows */}
                      {tabMode === "issues" && issueRows.length > 0 ? (
                        showIssueProjectGroups ? (
                          <div
                            data-testid="tasks-issue-project-groups"
                            className="flex flex-col gap-3.5 bg-muted/20 pb-3.5 pt-2.5"
                          >
                            {issueProjectGroups.map((group) => (
                              <section
                                key={group.key}
                                data-testid={`tasks-project-group-${group.key}`}
                                aria-label={group.title}
                                className="border-y border-border/75 bg-card/85 shadow-2xs"
                              >
                                <TaskProjectGroupHeader
                                  group={group}
                                  project={
                                    group.projectKey
                                      ? (activeProjectByKey.get(group.projectKey) ?? null)
                                      : null
                                  }
                                  showEnvironmentLabel={hasMultipleEnvironments}
                                />
                                <div className="divide-y divide-border/40">
                                  {group.rows.map((entry) => renderIssueRow(entry))}
                                </div>
                              </section>
                            ))}
                          </div>
                        ) : (
                          <div className="divide-y divide-border/40">
                            {issueRows.map((entry) => renderIssueRow(entry))}
                          </div>
                        )
                      ) : null}

                      {/* Real GitHub Pull Request Rows */}
                      {tabMode === "prs" && prRows.length > 0 ? (
                        showPrProjectGroups ? (
                          <div
                            data-testid="tasks-pr-project-groups"
                            className="flex flex-col gap-3.5 bg-muted/20 pb-3.5 pt-2.5"
                          >
                            {prProjectGroups.map((group) => (
                              <section
                                key={group.key}
                                data-testid={`tasks-project-group-${group.key}`}
                                aria-label={group.title}
                                className="border-y border-border/75 bg-card/85 shadow-2xs"
                              >
                                <TaskProjectGroupHeader
                                  group={group}
                                  project={
                                    group.projectKey
                                      ? (activeProjectByKey.get(group.projectKey) ?? null)
                                      : null
                                  }
                                  showEnvironmentLabel={hasMultipleEnvironments}
                                />
                                <div className="divide-y divide-border/40">
                                  {group.rows.map((entry) => renderPrRow(entry))}
                                </div>
                              </section>
                            ))}
                          </div>
                        ) : (
                          <div className="divide-y divide-border/40">
                            {prRows.map((entry) => renderPrRow(entry))}
                          </div>
                        )
                      ) : null}
                    </div>
                  </div>
                </div>
              )
            ) : null}

            {/* Integrated Inline Issue / Pull Request Detail Pane (never drops into legacy page) */}
            {selectedDetail !== null ? (
              <section
                aria-label={selectedDetail.title}
                data-testid="tasks-inline-detail-panel"
                data-pmx-work-panel-card="1"
                className={cn(
                  "flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/75 bg-card shadow-sm transition-all duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
                  detailMaximized ? "min-w-0 flex-1" : "min-w-0 flex-[1.15]",
                )}
              >
                <header className="flex flex-none items-center justify-between gap-2 border-b border-border/65 px-3 py-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {detailHistory.length > 0 ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              data-testid="tasks-detail-back-button"
                              onClick={stepBackInlineDetail}
                              aria-label={copy.detailBackAction}
                              className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                            />
                          }
                        >
                          <ArrowLeftIcon className="size-3.5" />
                        </TooltipTrigger>
                        <TooltipPopup side="bottom" sideOffset={6}>
                          {copy.detailBackAction}
                        </TooltipPopup>
                      </Tooltip>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={closeInlineDetail}
                        className="h-6 shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground lg:hidden"
                      >
                        <ArrowLeftIcon className="size-3.5" />
                        <span>{copy.detailBackToListAction}</span>
                      </Button>
                    )}

                    <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/14 text-primary">
                      {selectedDetail.kind === "pr" ? (
                        <PullRequestGlyph.pullRequest className="size-3.5" aria-hidden="true" />
                      ) : (
                        <IssueGlyph.issue className="size-3.5" aria-hidden="true" />
                      )}
                    </span>

                    <span className="shrink-0 font-mono text-xs font-semibold text-primary">
                      {selectedDetail.kind === "pr"
                        ? `#${selectedDetail.number}`
                        : selectedDetail.displayKey}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                      {selectedDetail.title}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {selectedDetail.url ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              data-testid="tasks-detail-external-button"
                              onClick={() => openExternalSafely(selectedDetail.url)}
                              aria-label={copy.openInGitHubTooltip}
                              className="size-6 text-muted-foreground hover:text-foreground"
                            />
                          }
                        >
                          <ExternalLinkIcon className="size-3.5" />
                        </TooltipTrigger>
                        <TooltipPopup side="bottom" sideOffset={6}>
                          {copy.openInGitHubTooltip}
                        </TooltipPopup>
                      </Tooltip>
                    ) : null}

                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            data-testid="tasks-detail-maximize-button"
                            onClick={() => setDetailMaximized((prev) => !prev)}
                            aria-label={
                              detailMaximized
                                ? copy.detailRestoreSplitTooltip
                                : copy.detailExpandTooltip
                            }
                            className="size-6 text-muted-foreground hover:text-foreground"
                          />
                        }
                      >
                        {detailMaximized ? (
                          <Minimize2Icon className="size-3.5" />
                        ) : (
                          <Maximize2Icon className="size-3.5" />
                        )}
                      </TooltipTrigger>
                      <TooltipPopup side="bottom" sideOffset={6}>
                        {detailMaximized
                          ? copy.detailRestoreSplitTooltip
                          : copy.detailExpandTooltip}
                      </TooltipPopup>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            data-testid="tasks-detail-close-button"
                            onClick={closeInlineDetail}
                            aria-label={copy.detailCloseAction}
                            className="size-6 text-muted-foreground hover:text-foreground"
                          />
                        }
                      >
                        <XIcon className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipPopup side="bottom" sideOffset={6}>
                        {copy.detailCloseTooltip}
                      </TooltipPopup>
                    </Tooltip>
                  </div>
                </header>

                <div className="min-h-0 flex-1 overflow-hidden">
                  {selectedDetail.kind === "issue" ? (
                    <IssueDetailPanel
                      key={selectedDetail.rowKey}
                      environmentId={selectedDetail.environmentId}
                      listEntry={selectedDetail.listEntry}
                      reference={{
                        projectId: selectedDetail.projectId,
                        tracker: selectedDetail.tracker,
                        ...(selectedDetail.host ? { host: selectedDetail.host } : {}),
                        scope: selectedDetail.scope,
                        key: selectedDetail.key,
                      }}
                      onSelectPullRequest={(ref) =>
                        openInlineDetail(
                          {
                            kind: "pr",
                            rowKey: `pr:${selectedDetail.environmentId}:${ref.projectId}:${ref.repository}:${ref.number}`,
                            environmentId: selectedDetail.environmentId,
                            projectId: ref.projectId,
                            ...(ref.host ? { host: ref.host } : {}),
                            repository: ref.repository,
                            number: ref.number,
                            title: `${ref.repository} #${ref.number}`,
                            listEntry: null,
                          },
                          true,
                        )
                      }
                      onSelectIssue={(ref) =>
                        openInlineDetail(
                          {
                            kind: "issue",
                            rowKey: `issue:${selectedDetail.environmentId}:${ref.projectId}:${ref.scope}:${ref.key}`,
                            environmentId: selectedDetail.environmentId,
                            projectId: ref.projectId,
                            tracker: ref.tracker as IssueTrackerKind,
                            ...(ref.host ? { host: ref.host } : {}),
                            scope: ref.scope,
                            key: ref.key,
                            displayKey: `#${ref.key}`,
                            title: `${ref.scope} #${ref.key}`,
                            url: ref.url,
                            listEntry: null,
                          },
                          true,
                        )
                      }
                    />
                  ) : (
                    <PullRequestDetailPanel
                      key={selectedDetail.rowKey}
                      getShortcutContext={getTasksDetailShortcutContext}
                      shortcutsEnabled
                      environmentId={selectedDetail.environmentId}
                      listEntry={selectedDetail.listEntry}
                      reference={{
                        projectId: selectedDetail.projectId,
                        repository: selectedDetail.repository,
                        number: selectedDetail.number,
                        ...(selectedDetail.host ? { host: selectedDetail.host } : {}),
                      }}
                      onSelectPullRequest={(ref) =>
                        openInlineDetail(
                          {
                            kind: "pr",
                            rowKey: `pr:${selectedDetail.environmentId}:${ref.projectId}:${ref.repository}:${ref.number}`,
                            environmentId: selectedDetail.environmentId,
                            projectId: ref.projectId,
                            ...(ref.host ? { host: ref.host } : {}),
                            repository: ref.repository,
                            number: ref.number,
                            title: `${ref.repository} #${ref.number}`,
                            listEntry: null,
                          },
                          true,
                        )
                      }
                      onActed={(_action, phase) => {
                        if (phase === "done") {
                          prList.refresh();
                        }
                      }}
                    />
                  )}
                </div>
              </section>
            ) : null}
          </div>
        </div>
      </PrismuxStageFrame>
    </SidebarInset>
  );
});
