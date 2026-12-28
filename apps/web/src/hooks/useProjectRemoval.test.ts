import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@prismux/core-contracts";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_PRIMARY_PANE_ID,
  useWorkspaceTabsStore,
} from "../components/workspace/workspaceTabsStore";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { projectEnvironment } from "../state/projects";
import { closeWorkspaceTabsForRemovedProject, useProjectRemoval } from "./useProjectRemoval";

const state = vi.hoisted(() => ({
  projects: [] as Array<{
    id: ProjectId;
    environmentId: EnvironmentId;
    title: string;
    workspaceRoot: string;
    archivedAt?: string | null;
  }>,
  threads: [] as Array<{
    id: ThreadId;
    environmentId: EnvironmentId;
    projectId: ProjectId;
    title: string;
    worktreePath: string | null;
    archivedAt: string | null;
    deletedAt: string | null;
    lineage: {
      sideChat: boolean;
      relationshipToParent: string | null;
      parentThreadId: ThreadId | null;
    };
  }>,
  operableEnvs: new Set<EnvironmentId>(),
  deleteProject: vi.fn(),
  confirm: vi.fn(),
  releaseUploads: vi.fn(),
  handleNewThread: vi.fn(),
  router: {
    navigate: vi.fn(async () => {}),
    state: {
      location: { href: "/", pathname: "/" },
      matches: [{ params: {} as Record<string, string> }],
    },
  },
}));

vi.mock("@tanstack/react-router", () => ({ useRouter: () => state.router }));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => state.handleNewThread,
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseProjectDraftUploads: (...args: unknown[]) => state.releaseUploads(...args),
}));
vi.mock("../components/files/projectFilesQueryState", () => ({
  clearProjectFileQueryDataForWorkspace: vi.fn(),
}));
vi.mock("../state/olderSettledShelf", () => ({
  readUnloadedThreadCount: () => 0,
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => state.projects,
  readProjects: () => state.projects,
  readThreadShells: () => state.threads,
  readThreadShell: (ref: { environmentId: EnvironmentId; threadId: ThreadId }) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  waitForProjectRemoval: async () => true,
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: (envId: EnvironmentId, scope: unknown) =>
    scope === AuthOrchestrationOperateScope && state.operableEnvs.has(envId),
  useEnvironmentsWithScope: (
    entries: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
    scope: unknown,
  ) =>
    new Set(
      entries
        .map((entry) => entry.environmentId)
        .filter(
          (envId) => scope === AuthOrchestrationOperateScope && state.operableEnvs.has(envId),
        ),
    ),
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) =>
    command === projectEnvironment.delete ? state.deleteProject : vi.fn(),
}));

const envId = EnvironmentId.make("local");
const projAId = ProjectId.make("proj-a");
const projBId = ProjectId.make("proj-b");
const threadAId = ThreadId.make("thread-a");
const threadBId = ThreadId.make("thread-b");

function makeGroup(
  projectId: ProjectId,
  title: string,
  workspaceRoot: string,
): SidebarProjectSnapshot {
  const member = {
    id: projectId,
    environmentId: envId,
    title,
    workspaceRoot,
    physicalProjectKey: `${envId}:${workspaceRoot}`,
    environmentLabel: "Local",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    isScratch: false,
  };
  return {
    id: projectId,
    environmentId: envId,
    projectKey: `project:${projectId}`,
    displayName: title,
    title,
    workspaceRoot,
    pinned: false,
    archived: false,
    memberProjects: [member],
  } as unknown as SidebarProjectSnapshot;
}

describe("useProjectRemoval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.operableEnvs = new Set([envId]);
    state.projects = [
      {
        id: projAId,
        environmentId: envId,
        title: "Alpha",
        workspaceRoot: "/work/alpha",
        archivedAt: null,
      },
      {
        id: projBId,
        environmentId: envId,
        title: "Beta",
        workspaceRoot: "/work/beta",
        archivedAt: null,
      },
    ];
    state.threads = [
      {
        id: threadAId,
        environmentId: envId,
        projectId: projAId,
        title: "Alpha thread",
        worktreePath: null,
        archivedAt: null,
        deletedAt: null,
        lineage: { sideChat: false, relationshipToParent: null, parentThreadId: null },
      },
      {
        id: threadBId,
        environmentId: envId,
        projectId: projBId,
        title: "Beta thread",
        worktreePath: null,
        archivedAt: null,
        deletedAt: null,
        lineage: { sideChat: false, relationshipToParent: null, parentThreadId: null },
      },
    ];
    state.deleteProject.mockResolvedValue(AsyncResult.success(undefined));
    state.confirm.mockResolvedValue(true);
    state.router.state.location.href = `/${envId}/${threadAId}`;
    state.router.state.location.pathname = `/${envId}/${threadAId}`;
    state.router.state.matches[0]!.params = {
      environmentId: envId,
      threadId: threadAId,
    };
    useWorkspaceTabsStore.setState(useWorkspaceTabsStore.getInitialState(), true);
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("closes thread, pinned, draft, and hosted tool tabs for removed projects while preserving other projects' tabs", () => {
    const store = useWorkspaceTabsStore.getState();
    const draftA = DraftId.make("draft-a");
    const draftB = DraftId.make("draft-b");

    const tabThreadA = store.openTab({
      kind: "thread",
      title: "Alpha thread",
      environmentId: envId,
      threadId: threadAId,
      pinned: true,
      reuseExisting: false,
    });
    const tabToolA = store.openTab({
      kind: "terminal",
      title: "Alpha terminal",
      hostThreadRef: { environmentId: envId, threadId: threadAId },
      reuseExisting: false,
    });
    const tabDraftA = store.openTab({
      kind: "draft",
      title: "Alpha draft",
      draftId: draftA,
      reuseExisting: false,
    });
    const tabThreadB = store.openTab({
      kind: "thread",
      title: "Beta thread",
      environmentId: envId,
      threadId: threadBId,
      reuseExisting: false,
    });
    const tabDraftB = store.openTab({
      kind: "draft",
      title: "Beta draft",
      draftId: draftB,
      reuseExisting: false,
    });

    closeWorkspaceTabsForRemovedProject({
      removedThreadRefs: [{ environmentId: envId, threadId: threadAId }],
      removedDraftIds: new Set([draftA]),
    });

    const remainingIds = useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds;
    expect(remainingIds).not.toContain(tabThreadA);
    expect(remainingIds).not.toContain(tabToolA);
    expect(remainingIds).not.toContain(tabDraftA);
    expect(remainingIds).toContain(tabThreadB);
    expect(remainingIds).toContain(tabDraftB);
  });

  it("disables removal when the environment is read-only", () => {
    state.operableEnvs.clear();
    const { canRemoveProjectGroup } = useProjectRemoval();
    expect(canRemoveProjectGroup(makeGroup(projAId, "Alpha", "/work/alpha"))).toBe(false);
  });

  it("confirms destructively, deletes registration without touching disk, closes open tabs, and navigates safely off the removed project", async () => {
    const store = useWorkspaceTabsStore.getState();
    const tabA = store.openTab({
      kind: "thread",
      title: "Alpha thread",
      environmentId: envId,
      threadId: threadAId,
      reuseExisting: false,
    });
    const tabB = store.openTab({
      kind: "thread",
      title: "Beta thread",
      environmentId: envId,
      threadId: threadBId,
      reuseExisting: false,
    });

    const { canRemoveProjectGroup, removeProjectGroup } = useProjectRemoval();
    const groupA = makeGroup(projAId, "Alpha", "/work/alpha");
    expect(canRemoveProjectGroup(groupA)).toBe(true);

    const outcome = await removeProjectGroup(groupA);
    expect(outcome.removed).toBe(true);
    expect(state.confirm).toHaveBeenCalledWith(expect.any(String), { variant: "destructive" });
    expect(state.deleteProject).toHaveBeenCalledExactlyOnceWith({
      environmentId: envId,
      input: { projectId: projAId, force: true },
    });

    const remainingTabIds = useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds;
    expect(remainingTabIds).not.toContain(tabA);
    expect(remainingTabIds).toContain(tabB);

    expect(state.router.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/$environmentId/$threadId",
        params: { environmentId: envId, threadId: threadBId },
        replace: true,
      }),
    );
  });

  it("移除前读取最新会话列表，包含侧边栏渲染之后创建的会话", async () => {
    const { removeProjectGroup } = useProjectRemoval();
    state.threads = [...state.threads, { ...state.threads[0]!, id: ThreadId.make("new-thread") }];
    state.confirm.mockResolvedValue(false);
    await removeProjectGroup(makeGroup(projAId, "Alpha", "/work/alpha"));
    expect(state.confirm).toHaveBeenCalledWith(expect.stringContaining("2"), {
      variant: "destructive",
    });
    expect(state.deleteProject).not.toHaveBeenCalled();
  });

  it("aborts cleanly without deleting or navigating when confirmation is cancelled", async () => {
    state.confirm.mockResolvedValue(false);
    const { removeProjectGroup } = useProjectRemoval();
    const outcome = await removeProjectGroup(makeGroup(projAId, "Alpha", "/work/alpha"));
    expect(outcome.removed).toBe(false);
    expect(state.deleteProject).not.toHaveBeenCalled();
    expect(state.router.navigate).not.toHaveBeenCalled();
  });
});
