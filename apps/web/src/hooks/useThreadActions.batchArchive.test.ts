import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_PRIMARY_PANE_ID,
  useWorkspaceTabsStore,
} from "../components/workspace/workspaceTabsStore";
import { toastManager } from "../components/ui/toast";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { threadEnvironment } from "../state/threads";
import { useThreadActions } from "./useThreadActions";

type MockShell = {
  id: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  title: string;
  createdAt: string;
  archivedAt: string | null;
  deletedAt: string | null;
  runtime: { status: string } | null;
  latestRun: null;
  lineage: {
    sideChat: boolean;
    relationshipToParent: "subagent" | null;
    parentThreadId: ThreadId | null;
  };
  hasActionableProposedPlan: boolean;
  hasPendingApprovals: boolean;
  hasPendingUserInput: boolean;
  pendingSubagentRequest: null;
  pendingGuestMessageCount: number;
  interactionMode: "default";
  blockedOnThreadWait: boolean;
  lastVisitedAt: string | null;
  pendingBackgroundTasks: number;
  pinnedAt: string | null;
  pinOrderKey: string | null;
  activeOrderKey: string | null;
  unsettledAt: string | null;
  snoozedUntil: string | null;
};

const state = vi.hoisted(() => ({
  shells: [] as MockShell[],
  operableEnvs: new Set<EnvironmentId>(),
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  archive: vi.fn(),
  unarchive: vi.fn(),
  handleNewThread: vi.fn(async () => ({ draftId: "draft-1", threadId: "draft-t1" })),
  router: {
    navigate: vi.fn(async () => {}),
    state: {
      location: { href: "/" },
      matches: [{ params: {} as Record<string, string> }],
    },
    history: {
      subscribe: () => () => {},
    },
  },
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => state.router }));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => state.handleNewThread }));
vi.mock("./useSettings", () => ({ useClientSettings: () => false }));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => vi.fn() }));
vi.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => vi.fn() }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: vi.fn(),
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: (envId: EnvironmentId, scope: unknown) =>
    scope === AuthOrchestrationOperateScope && state.operableEnvs.has(envId),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShells: () => state.shells,
  readThreadShell: (ref: { environmentId: EnvironmentId; threadId: ThreadId }) =>
    state.shells.find(
      (shell) => shell.environmentId === ref.environmentId && shell.id === ref.threadId,
    ) ?? null,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === threadEnvironment.archive) return state.archive;
    if (command === threadEnvironment.unarchive) return state.unarchive;
    return vi.fn();
  },
}));

const envLocal = EnvironmentId.make("local");
const envReadOnly = EnvironmentId.make("readonly");
const projectId = ProjectId.make("proj-1");

function makeShell(
  id: string,
  overrides: Partial<MockShell> = {},
): MockShell {
  return {
    id: ThreadId.make(id),
    environmentId: envLocal,
    projectId,
    title: `Thread ${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    runtime: null,
    latestRun: null,
    lineage: { sideChat: false, relationshipToParent: null, parentThreadId: null },
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    interactionMode: "default",
    blockedOnThreadWait: false,
    lastVisitedAt: null,
    pendingBackgroundTasks: 0,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    unsettledAt: null,
    snoozedUntil: null,
    ...overrides,
  };
}

describe("useThreadActions.archiveThreadsBatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.operableEnvs = new Set([envLocal]);
    state.confirm.mockResolvedValue(true);
    state.archive.mockResolvedValue({ _tag: "Success", value: undefined });
    state.unarchive.mockResolvedValue({ _tag: "Success", value: undefined });
    state.router.state.location.href = "/";
    state.router.state.matches[0]!.params = {};
    state.shells = [];
    useWorkspaceTabsStore.setState(useWorkspaceTabsStore.getInitialState(), true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips running & unauthorized threads, cascades archivable delegated children, closes tabs, refreshes once, navigates once, and emits one summary toast with batch Undo", async () => {
    const t1 = makeShell("settled-1");
    const t2 = makeShell("settled-2");
    const tRunning = makeShell("settled-running", { runtime: { status: "running" } });
    const tReadOnly = makeShell("settled-readonly", { environmentId: envReadOnly });
    const childArchivable = makeShell("child-idle", {
      lineage: { sideChat: false, relationshipToParent: "subagent", parentThreadId: t1.id },
    });
    const childRunning = makeShell("child-running", {
      runtime: { status: "running" },
      lineage: { sideChat: false, relationshipToParent: "subagent", parentThreadId: t1.id },
    });
    state.shells = [t1, t2, tRunning, tReadOnly, childArchivable, childRunning];

    // Current route is t1; open tabs for t1 (pinned) and t2
    state.router.state.location.href = `/${envLocal}/${t1.id}`;
    state.router.state.matches[0]!.params = { environmentId: envLocal, threadId: t1.id };
    const tabsStore = useWorkspaceTabsStore.getState();
    const tab1 = tabsStore.openTab({
      kind: "thread",
      title: t1.title,
      environmentId: envLocal,
      threadId: t1.id,
      pinned: true,
      reuseExisting: false,
    });
    const tab2 = tabsStore.openTab({
      kind: "thread",
      title: t2.title,
      environmentId: envLocal,
      threadId: t2.id,
      reuseExisting: false,
    });

    const toastAddSpy = vi.spyOn(toastManager, "add").mockReturnValue("batch-toast-1");
    const toastCloseSpy = vi.spyOn(toastManager, "close").mockImplementation(() => {});

    const result = await useThreadActions().archiveThreadsBatch(
      [
        { environmentId: envLocal, threadId: t1.id },
        { environmentId: envLocal, threadId: t2.id },
        { environmentId: envLocal, threadId: tRunning.id },
        { environmentId: envReadOnly, threadId: tReadOnly.id },
      ],
      { hiddenSettledCount: 7 },
    );

    // Confirmation mentions currently loaded 2 threads + 7 unloaded + 1 delegated child
    expect(state.confirm).toHaveBeenCalledOnce();
    const confirmMessage = state.confirm.mock.calls[0]?.[0] as unknown as string;
    expect(confirmMessage).toContain("2 currently loaded settled threads");
    expect(confirmMessage).toContain("7 older unloaded threads");
    expect(confirmMessage).toContain("1 delegated subagent thread");

    expect(result.cancelled).toBe(false);
    expect(result.skippedRunningCount).toBe(2); // tRunning + childRunning
    expect(result.skippedUnauthorizedCount).toBe(1); // tReadOnly
    expect(result.failed).toHaveLength(0);
    expect(result.archived.map((ref) => ref.threadId)).toEqual([
      childArchivable.id,
      t1.id,
      t2.id,
    ]);

    // Archived mutations called only for the 3 eligible threads
    expect(state.archive).toHaveBeenCalledTimes(3);
    // Refreshed archived list ONCE for envLocal
    expect(refreshArchivedThreadsForEnvironment).toHaveBeenCalledTimes(1);
    expect(refreshArchivedThreadsForEnvironment).toHaveBeenCalledWith(envLocal);
    // Navigated ONCE off t1
    expect(state.handleNewThread).toHaveBeenCalledTimes(1);
    // Closed both workspace tabs (including pinned t1)
    const remainingTabIds = useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds;
    expect(remainingTabIds).not.toContain(tab1);
    expect(remainingTabIds).not.toContain(tab2);

    // Emitted EXACTLY ONE summary toast with an Undo button
    expect(toastAddSpy).toHaveBeenCalledTimes(1);
    const toastArgs = toastAddSpy.mock.calls[0]![0] as {
      title: string;
      description?: string;
      actionProps?: { children: string; onClick?: () => void };
    };
    expect(toastArgs.title).toBe("Archived 2 settled threads");
    expect(toastArgs.description).toContain("1 delegated subagent thread");
    expect(toastArgs.actionProps?.children).toBe("Undo");

    // Clicking Undo restores ALL 3 archived threads in one click, refreshes once, and navigates back to t1
    vi.mocked(refreshArchivedThreadsForEnvironment).mockClear();
    toastArgs.actionProps?.onClick?.();
    await vi.waitFor(() => {
      expect(state.unarchive).toHaveBeenCalledTimes(3);
      expect(refreshArchivedThreadsForEnvironment).toHaveBeenCalledTimes(1);
      expect(state.router.navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "/$environmentId/$threadId",
          params: { environmentId: envLocal, threadId: t1.id },
        }),
      );
    });
    expect(toastCloseSpy).toHaveBeenCalledWith("batch-toast-1");
  });

  it("cancels cleanly without archiving or emitting toasts when user declines confirmation", async () => {
    const t1 = makeShell("settled-1");
    state.shells = [t1];
    state.confirm.mockResolvedValue(false);
    const toastAddSpy = vi.spyOn(toastManager, "add").mockReturnValue("toast");

    const result = await useThreadActions().archiveThreadsBatch([
      { environmentId: envLocal, threadId: t1.id },
    ]);

    expect(result.cancelled).toBe(true);
    expect(result.archived).toHaveLength(0);
    expect(state.archive).not.toHaveBeenCalled();
    expect(toastAddSpy).not.toHaveBeenCalled();
  });

  it("summarizes partial failures into one error toast while preserving Undo for succeeded threads", async () => {
    const t1 = makeShell("settled-ok");
    const t2 = makeShell("settled-fail");
    state.shells = [t1, t2];
    state.archive
      .mockResolvedValueOnce({ _tag: "Success", value: undefined })
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("Disk busy")) });

    const toastAddSpy = vi.spyOn(toastManager, "add").mockReturnValue("toast");

    const result = await useThreadActions().archiveThreadsBatch(
      [
        { environmentId: envLocal, threadId: t1.id },
        { environmentId: envLocal, threadId: t2.id },
      ],
      { skipConfirm: true },
    );

    expect(result.archived.map((r) => r.threadId)).toEqual([t1.id]);
    expect(result.failed).toHaveLength(1);
    expect(toastAddSpy).toHaveBeenCalledTimes(2);
    expect(toastAddSpy.mock.calls[0]![0]).toMatchObject({
      type: "success",
      title: "Archived 1 settled thread",
    });
    expect(toastAddSpy.mock.calls[1]![0]).toMatchObject({
      type: "error",
      title: "Failed to archive 1 thread",
      description: "Disk busy",
    });
  });
});
