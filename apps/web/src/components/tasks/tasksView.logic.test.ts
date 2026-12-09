import { describe, expect, it } from "vite-plus/test";

import type { SidebarStorageLike } from "../sidebar/prismuxSidebarQuickNav.logic";
import {
  applyTasksQueryPatch,
  buildTasksQuery,
  DEFAULT_ISSUES_QUERY,
  DEFAULT_PRS_QUERY,
  DEFAULT_TASKS_SORT_ORDER,
  formatRelativeTaskTime,
  getTasksViewCopy,
  groupTaskRowsByProject,
  normalizeSelectedTaskProjectKeys,
  orderProjectsBySidebarHosts,
  parseTasksQuery,
  readSelectedTaskProjectKeys,
  resolveTasksEmptyState,
  shouldRenderTaskProjectGroups,
  sortTaskPullRequestEntries,
  TASKS_SELECTED_PROJECTS_STORAGE_KEY,
  TASKS_SORT_OPTION_IDS,
  writeSelectedTaskProjectKeys,
  type TaskProjectGroupMeta,
} from "./tasksView.logic";

function createMemoryStorage(): SidebarStorageLike & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe("Orca-aligned Tasks view pure logic", () => {
  it("parses default GitHub issue and PR queries and preserves quoted labels and free text", () => {
    expect(parseTasksQuery(DEFAULT_ISSUES_QUERY, "issues")).toEqual({
      kind: "issue",
      state: "open",
      involvement: "all",
      labels: [],
      author: null,
      assignee: null,
      text: "",
    });

    expect(parseTasksQuery(DEFAULT_PRS_QUERY, "prs")).toEqual({
      kind: "pr",
      state: "open",
      involvement: "all",
      labels: [],
      author: null,
      assignee: null,
      text: "",
    });

    expect(
      parseTasksQuery(
        'is:issue is:open assignee:@me label:"good first issue" label:bug glass corner',
        "issues",
      ),
    ).toEqual({
      kind: "issue",
      state: "open",
      involvement: "assigned",
      labels: ["good first issue", "bug"],
      author: null,
      assignee: null,
      text: "glass corner",
    });

    expect(
      parseTasksQuery("is:pr is:merged review-requested:@me author:octocat refactor", "prs"),
    ).toEqual({
      kind: "pr",
      state: "merged",
      involvement: "review-requested",
      labels: [],
      author: "octocat",
      assignee: null,
      text: "refactor",
    });

    // `is:all` and `state:all` must be consumed as state tokens rather than leaking into free text.
    expect(parseTasksQuery("is:pr is:all", "prs")).toEqual({
      kind: "pr",
      state: "all",
      involvement: "all",
      labels: [],
      author: null,
      assignee: null,
      text: "",
    });

    expect(parseTasksQuery("is:issue state:all glass", "issues")).toEqual({
      kind: "issue",
      state: "all",
      involvement: "all",
      labels: [],
      author: null,
      assignee: null,
      text: "glass",
    });
  });

  it("serializes and patches query chips cleanly without dropping existing free text or labels", () => {
    expect(
      buildTasksQuery({
        mode: "issues",
        state: "open",
        involvement: "assigned",
        labels: ["good first issue"],
        text: "sidebar",
      }),
    ).toBe('is:issue is:open assignee:@me label:"good first issue" sidebar');

    const withAssigned = applyTasksQueryPatch("is:issue is:open auth", "issues", {
      involvement: "assigned",
    });
    expect(withAssigned).toBe("is:issue is:open assignee:@me auth");

    const toggledBack = applyTasksQueryPatch(withAssigned, "issues", {
      involvement: "all",
    });
    expect(toggledBack).toBe("is:issue is:open auth");

    const prMerged = applyTasksQueryPatch(DEFAULT_PRS_QUERY, "prs", {
      state: "merged",
      involvement: "review-requested",
    });
    expect(prMerged).toBe("is:pr is:merged review-requested:@me");
  });

  it("persists and normalizes selected project sources and resolves Orca empty states", () => {
    const storage = createMemoryStorage();
    expect(readSelectedTaskProjectKeys(storage)).toBeNull();

    // Unset storage selects all available projects by default, or empty if none exist.
    expect(normalizeSelectedTaskProjectKeys([], null)).toEqual([]);
    expect(normalizeSelectedTaskProjectKeys(["p1", "p2"], null)).toEqual(["p1", "p2"]);

    // Explicit empty selection persists cleanly and triggers the Orca no-sources empty state.
    writeSelectedTaskProjectKeys([], storage);
    expect(storage.data.get(TASKS_SELECTED_PROJECTS_STORAGE_KEY)).toBe("[]");
    expect(readSelectedTaskProjectKeys(storage)).toEqual([]);
    expect(normalizeSelectedTaskProjectKeys(["p1", "p2"], [])).toEqual([]);

    // Persisted selection prunes removed projects, and falls back to all available projects if every
    // previously selected project has since been removed or excluded.
    writeSelectedTaskProjectKeys(["p2", "deleted"], storage);
    expect(
      normalizeSelectedTaskProjectKeys(["p1", "p2"], readSelectedTaskProjectKeys(storage)),
    ).toEqual(["p2"]);
    expect(normalizeSelectedTaskProjectKeys(["p1", "p2"], ["deleted-only"])).toEqual(["p1", "p2"]);

    const zhCopy = getTasksViewCopy("zh");
    const enCopy = getTasksViewCopy("en");
    expect(zhCopy.pageTitle).toBe("任务面板");
    expect(zhCopy.closeLabel).toBe("关闭任务面板");
    expect(zhCopy.tabIssues).toBe("Issue");
    expect(zhCopy.tabPrs).toBe("PR");
    expect(zhCopy.searchIssuesPlaceholder).toContain("Issue");
    expect(zhCopy.searchIssuesPlaceholder).not.toContain("议题");
    expect(zhCopy.projectsOpenIssues).toBe("查看 Issue");
    expect(zhCopy.noProjectsConfiguredDescription).not.toContain("议题");
    expect(enCopy.pageTitle).toBe("Tasks");
    expect(enCopy.tabIssues).toBe("Issue");
    expect(enCopy.tabPrs).toBe("PR");
    expect(
      resolveTasksEmptyState({
        selectedProjectCount: 0,
        totalProjectCount: 0,
        copy: zhCopy,
      }),
    ).toEqual({
      kind: "no-sources",
      title: "未选择项目来源",
      description: "请至少选择一个项目来源，让 Prismux 知道要从哪个主机/账户获取任务。",
    });
    expect(
      resolveTasksEmptyState({
        selectedProjectCount: 1,
        totalProjectCount: 1,
        copy: enCopy,
      }).kind,
    ).toBe("no-matches");
  });

  it("formats relative task timestamps cleanly in zh and en", () => {
    const now = Date.parse("2026-11-24T12:00:00.000Z");
    expect(formatRelativeTaskTime("2026-11-24T11:59:45.000Z", true, now)).toBe("刚刚");
    expect(formatRelativeTaskTime("2026-11-24T11:55:00.000Z", true, now)).toBe("5 分钟前");
    expect(formatRelativeTaskTime("2026-11-24T09:00:00.000Z", false, now)).toBe("3h ago");
    expect(formatRelativeTaskTime("2026-11-21T12:00:00.000Z", false, now)).toBe("3d ago");
    expect(formatRelativeTaskTime(null, true, now)).toBe("—");
  });

  it("groups multi-project issues/PRs by project while omitting projects with zero rows", () => {
    const projectsByKey = new Map<string, TaskProjectGroupMeta>([
      [
        "env:wallpaper",
        {
          projectKey: "env:wallpaper",
          title: "dsh-wallpaper-engine",
          repoSlug: "elysia395/dsh-wallpaper-engine",
          environmentLabel: "Local",
        },
      ],
      [
        "env:dsh-fish",
        {
          projectKey: "env:dsh-fish",
          title: "dsh-fish",
          repoSlug: "Fish-under-sea/dsh-fish",
          environmentLabel: "Local",
        },
      ],
      [
        "env:empty-project",
        {
          projectKey: "env:empty-project",
          title: "FISH-Dock",
          repoSlug: "Fish-under-sea/FISH-Dock",
          environmentLabel: "Local",
        },
      ],
    ]);

    const rows = [
      { id: "#518", projectKey: "env:wallpaper", repo: "elysia395/dsh-wallpaper-engine" },
      { id: "#517", projectKey: "env:wallpaper", repo: "elysia395/dsh-wallpaper-engine" },
      { id: "#2", projectKey: "env:dsh-fish", repo: "Fish-under-sea/dsh-fish" },
      { id: "#442", projectKey: "env:wallpaper", repo: "elysia395/dsh-wallpaper-engine" },
    ];

    const grouped = groupTaskRowsByProject({
      rows,
      projectsByKey,
      getRowProjectKey: (row) => row.projectKey,
      getRowRepoSlug: (row) => row.repo,
    });

    // Empty project `FISH-Dock` must NOT produce an empty section.
    expect(grouped.map((g) => g.title)).toEqual(["dsh-wallpaper-engine", "dsh-fish"]);
    expect(grouped[0]?.rows.map((r) => r.id)).toEqual(["#518", "#517", "#442"]);
    expect(grouped[1]?.rows.map((r) => r.id)).toEqual(["#2"]);

    // Fallback when a row's projectKey is not in projectsByKey groups cleanly by repoSlug.
    const fallbackGrouped = groupTaskRowsByProject({
      rows: [{ id: "#9", projectKey: "env:unknown", repo: "owner/orphan-repo" }],
      projectsByKey,
      getRowProjectKey: (row) => row.projectKey,
      getRowRepoSlug: (row) => row.repo,
    });
    expect(fallbackGrouped).toHaveLength(1);
    expect(fallbackGrouped[0]?.title).toBe("orphan-repo");
    expect(fallbackGrouped[0]?.repoSlug).toBe("owner/orphan-repo");

    // Empty rows produce zero groups.
    expect(
      groupTaskRowsByProject({
        rows: [],
        projectsByKey,
        getRowProjectKey: () => "",
        getRowRepoSlug: () => "",
      }),
    ).toEqual([]);

    // Grouping display gate: enabled for multi-project selection (with >= 1 non-empty group) or >1 groups.
    expect(shouldRenderTaskProjectGroups({ selectedProjectCount: 1, groupCount: 1 })).toBe(false);
    expect(shouldRenderTaskProjectGroups({ selectedProjectCount: 3, groupCount: 2 })).toBe(true);
    expect(shouldRenderTaskProjectGroups({ selectedProjectCount: 3, groupCount: 1 })).toBe(true);
    expect(shouldRenderTaskProjectGroups({ selectedProjectCount: 1, groupCount: 2 })).toBe(true);
    expect(shouldRenderTaskProjectGroups({ selectedProjectCount: 3, groupCount: 0 })).toBe(false);
  });

  it("orders Issue/PR project groups and multi-host project lists strictly by Sidebar order", () => {
    const projectsByKey = new Map<string, TaskProjectGroupMeta>([
      [
        "env:wallpaper",
        {
          projectKey: "env:wallpaper",
          title: "maomao-wallpaper-engine",
          repoSlug: "elysia395/dsh-wallpaper-engine",
          environmentLabel: "ROG-FISH",
        },
      ],
      [
        "env:fish-dock",
        {
          projectKey: "env:fish-dock",
          title: "FISH-Dock",
          repoSlug: "Fish-under-sea/FISH-Dock",
          environmentLabel: "ROG-FISH",
        },
      ],
      [
        "env:dsh-fish",
        {
          projectKey: "env:dsh-fish",
          title: "dsh-fish",
          repoSlug: "Fish-under-sea/dsh-fish",
          environmentLabel: "ROG-FISH",
        },
      ],
    ]);

    // Even when `dsh-fish` has the newest row first, groups MUST follow Sidebar order
    // (`maomao-wallpaper-engine` -> `dsh-fish`, omitting empty `FISH-Dock`).
    const rows = [
      { id: "#2", projectKey: "env:dsh-fish", repo: "Fish-under-sea/dsh-fish" },
      { id: "#517", projectKey: "env:wallpaper", repo: "elysia395/dsh-wallpaper-engine" },
      { id: "#518", projectKey: "env:wallpaper", repo: "elysia395/dsh-wallpaper-engine" },
      { id: "#9", projectKey: "env:orphan", repo: "owner/orphan-repo" },
    ];
    const grouped = groupTaskRowsByProject({
      rows,
      projectsByKey,
      projectOrderKeys: ["env:wallpaper", "env:fish-dock", "env:dsh-fish"],
      getRowProjectKey: (row) => row.projectKey,
      getRowRepoSlug: (row) => row.repo,
    });
    expect(grouped.map((g) => g.title)).toEqual([
      "maomao-wallpaper-engine",
      "dsh-fish",
      "orphan-repo",
    ]);
    expect(grouped[0]?.rows.map((r) => r.id)).toEqual(["#517", "#518"]);
    expect(grouped[1]?.rows.map((r) => r.id)).toEqual(["#2"]);

    // Multi-host ordering respects Sidebar's preferredHostOrder, then primaryEnvironmentId,
    // preserving each host's internal pinned/manual project order.
    const multiHostOrdered = orderProjectsBySidebarHosts({
      projects: [
        { id: "remote-1", environmentId: "ssh-1" },
        { id: "local-pinned", environmentId: "local" },
        { id: "remote-2", environmentId: "ssh-1" },
        { id: "local-second", environmentId: "local" },
      ],
      preferredHostOrder: ["ssh-1", "local"],
      primaryEnvironmentId: "local",
      environments: [
        { environmentId: "local", label: "Local", isConnected: true },
        { environmentId: "ssh-1", label: "SSH Box", isConnected: true },
      ],
    });
    expect(multiHostOrdered.map((p) => p.id)).toEqual([
      "remote-1",
      "remote-2",
      "local-pinned",
      "local-second",
    ]);

    const defaultPrimaryFirst = orderProjectsBySidebarHosts({
      projects: [
        { id: "remote-1", environmentId: "ssh-1" },
        { id: "local-pinned", environmentId: "local" },
        { id: "local-second", environmentId: "local" },
      ],
      preferredHostOrder: [],
      primaryEnvironmentId: "local",
      environments: [
        { environmentId: "ssh-1", label: "A-Remote", isConnected: true },
        { environmentId: "local", label: "Z-Local", isConnected: true },
      ],
    });
    expect(defaultPrimaryFirst.map((p) => p.id)).toEqual([
      "local-pinned",
      "local-second",
      "remote-1",
    ]);
  });

  it("defaults sort order to newest created first and sorts PR entries by created vs updated", () => {
    expect(DEFAULT_TASKS_SORT_ORDER).toBe("created");
    expect(TASKS_SORT_OPTION_IDS).toEqual(["created", "updated"]);

    const entries = [
      {
        id: "older-recently-updated",
        createdAt: "2026-12-01T10:00:00Z",
        updatedAt: "2026-12-09T12:00:00Z",
      },
      {
        id: "newest-created",
        createdAt: "2026-12-08T10:00:00Z",
        updatedAt: "2026-12-08T11:00:00Z",
      },
    ];

    expect(sortTaskPullRequestEntries(entries, "created").map((e) => e.id)).toEqual([
      "newest-created",
      "older-recently-updated",
    ]);
    expect(sortTaskPullRequestEntries(entries, "updated").map((e) => e.id)).toEqual([
      "older-recently-updated",
      "newest-created",
    ]);
  });
});
