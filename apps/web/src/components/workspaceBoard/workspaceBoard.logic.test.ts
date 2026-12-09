// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarStorageLike } from "../sidebar/prismuxSidebarQuickNav.logic";
import {
  buildWorkspaceBoardProjection,
  clearWorkspaceCardLaneOverride,
  countOpenPullRequests,
  DEFAULT_WORKSPACE_BOARD_STATE,
  EMPTY_WORKSPACE_BOARD_FILTERS,
  formatWorkspaceBoardModelLabel,
  getWorkspaceBoardCopy,
  inferWorkspaceBoardLane,
  isEligibleMissionControlThread,
  moveWorkspaceCardToLane,
  pinWorkspaceCard,
  readWorkspaceBoardState,
  removeWorkspaceCardState,
  resetWorkspaceLaneOverrides,
  resolveAttentionReason,
  resolveWorkspaceBoardLaneDisplay,
  togglePinWorkspaceCard,
  unpinWorkspaceCard,
  WORKSPACE_BOARD_LANE_ORDER,
  WORKSPACE_BOARD_LANES,
  WORKSPACE_BOARD_STORAGE_KEY,
  writeWorkspaceBoardState,
  type WorkspaceBoardCardInput,
} from "./workspaceBoard.logic";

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

function makeCard(
  overrides: Partial<WorkspaceBoardCardInput> & { readonly key: string },
): WorkspaceBoardCardInput {
  return {
    environmentId: "env-1",
    threadId: overrides.key,
    projectKey: "env-1:proj-1",
    projectTitle: "Prismux",
    environmentLabel: "Local",
    title: `Thread ${overrides.key}`,
    branch: "main",
    modelName: "claude-sonnet-4-6",
    updatedAt: "2026-12-09T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pinnedAt: null,
    isRunning: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasPendingSubagentRequest: false,
    hasActionableProposedPlan: false,
    hasPendingBackgroundTasks: false,
    pullRequestsCount: 0,
    ...overrides,
  };
}

describe("Multi-Agent Mission Control 3-lane logic", () => {
  it("defines 3 real execution lanes without any fake Todo column", () => {
    expect([...WORKSPACE_BOARD_LANE_ORDER]).toEqual(["running", "needs-attention", "ready"]);
    expect(WORKSPACE_BOARD_LANES.map((lane) => lane.label)).toEqual([
      "Running",
      "Needs you",
      "Ready to review",
    ]);
    expect(WORKSPACE_BOARD_LANES.map((lane) => lane.zhLabel)).toEqual([
      "运行中",
      "待我拍板",
      "最近产出",
    ]);
    expect(
      WORKSPACE_BOARD_LANES.map((lane) => resolveWorkspaceBoardLaneDisplay(lane, true)),
    ).toEqual([
      { primary: "运行中", secondary: "Running", accessibleLabel: "运行中 Running" },
      { primary: "待我拍板", secondary: "Needs you", accessibleLabel: "待我拍板 Needs you" },
      {
        primary: "最近产出",
        secondary: "Ready to review",
        accessibleLabel: "最近产出 Ready to review",
      },
    ]);

    const boardDir = NodePath.dirname(
      new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
    );
    const pageSrc = NodeFS.readFileSync(NodePath.join(boardDir, "WorkspaceBoardPage.tsx"), "utf8");
    expect(pageSrc).toContain("text-[13px] font-semibold text-foreground");
    expect(pageSrc).toContain("text-[11px] font-normal text-muted-foreground/55");

    expect(getWorkspaceBoardCopy("zh").title).toBe("实时指挥台");
    expect(getWorkspaceBoardCopy("zh").settleAction).toBe("收尾");
    expect(getWorkspaceBoardCopy("en").title).toBe("Mission Control");
    expect(getWorkspaceBoardCopy("en").settleAction).toBe("Settle");
  });

  it("counts ONLY open pull requests and ignores closed/merged/unsynced PRs", () => {
    expect(
      countOpenPullRequests([
        { snapshot: { state: "closed" } },
        { snapshot: { state: "merged" } },
        { snapshot: null },
      ]),
    ).toBe(0);
    expect(
      countOpenPullRequests([
        { snapshot: { state: "closed" } },
        { snapshot: { state: "open" } },
        { snapshot: { state: "merged" } },
      ]),
    ).toBe(1);
    expect(countOpenPullRequests(undefined)).toBe(0);
  });

  it("excludes Chief Secretary threads and settled quiet threads while keeping active threads and worktrees", () => {
    expect(
      isEligibleMissionControlThread({
        archivedAt: null,
        deletedAt: null,
        isChiefThread: true,
        visibleItemCount: 10,
        itemCount: 10,
        isRunning: true,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasPendingSubagentRequest: false,
        hasActionableProposedPlan: false,
        hasPendingBackgroundTasks: false,
        pullRequestsCount: 0,
        latestRunStatus: "completed",
        isWorktree: false,
      }),
    ).toBe(false);

    expect(
      isEligibleMissionControlThread({
        archivedAt: null,
        deletedAt: null,
        settledOverride: "settled",
        settledAt: "2026-12-09T10:00:00.000Z",
        visibleItemCount: 5,
        itemCount: 5,
        isRunning: false,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasPendingSubagentRequest: false,
        hasActionableProposedPlan: false,
        hasPendingBackgroundTasks: false,
        pullRequestsCount: 0,
        latestRunStatus: "completed",
        isWorktree: false,
      }),
    ).toBe(false);

    expect(
      isEligibleMissionControlThread({
        archivedAt: null,
        deletedAt: null,
        visibleItemCount: 0,
        itemCount: 0,
        isRunning: false,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasPendingSubagentRequest: false,
        hasActionableProposedPlan: false,
        hasPendingBackgroundTasks: false,
        pullRequestsCount: 0,
        latestRunStatus: null,
        isWorktree: false,
      }),
    ).toBe(false);

    expect(
      isEligibleMissionControlThread({
        archivedAt: null,
        deletedAt: null,
        visibleItemCount: 2,
        itemCount: 2,
        isRunning: false,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasPendingSubagentRequest: false,
        hasActionableProposedPlan: false,
        hasPendingBackgroundTasks: false,
        pullRequestsCount: 0,
        latestRunStatus: "completed",
        isWorktree: false,
      }),
    ).toBe(true);
  });

  it("prioritizes human blockers in needs-attention even if runtime is still active", () => {
    expect(
      inferWorkspaceBoardLane(
        makeCard({ key: "t-blocked", isRunning: true, hasPendingApprovals: true }),
      ),
    ).toBe("needs-attention");
    expect(inferWorkspaceBoardLane(makeCard({ key: "t-run", isRunning: true }))).toBe("running");
    expect(
      inferWorkspaceBoardLane(makeCard({ key: "t-sub", hasPendingSubagentRequest: true })),
    ).toBe("needs-attention");
    expect(inferWorkspaceBoardLane(makeCard({ key: "t-pr", pullRequestsCount: 1 }))).toBe(
      "needs-attention",
    );
    expect(inferWorkspaceBoardLane(makeCard({ key: "t-done", latestRunStatus: "completed" }))).toBe(
      "ready",
    );

    expect(
      resolveAttentionReason(
        makeCard({ key: "r1", hasPendingApprovals: true, pullRequestsCount: 2 }),
      ),
    ).toBe("approval");
    expect(resolveAttentionReason(makeCard({ key: "r2", pullRequestsCount: 1 }))).toBe("pr");
  });

  it("always excludes Chief cards, supports scope/activeOnly filters, arena sorting, and legacy v1 migration", () => {
    const cards: WorkspaceBoardCardInput[] = [
      makeCard({ key: "t-run", isRunning: true, updatedAt: "2026-12-09T10:01:00.000Z" }),
      makeCard({
        key: "t-chief",
        isChiefThread: true,
        hasPendingUserInput: true,
        updatedAt: "2026-12-09T10:02:00.000Z",
      }),
      makeCard({
        key: "t-attn",
        hasPendingApprovals: true,
        updatedAt: "2026-12-09T10:01:30.000Z",
      }),
      makeCard({
        key: "arena:1",
        kind: "arena",
        isWorktree: true,
        isRunning: true,
        updatedAt: "2026-12-09T09:50:00.000Z",
      }),
      makeCard({
        key: "t-ready",
        latestRunStatus: "completed",
        updatedAt: "2026-12-09T09:00:00.000Z",
      }),
    ];

    const proj = buildWorkspaceBoardProjection(
      cards,
      DEFAULT_WORKSPACE_BOARD_STATE,
      EMPTY_WORKSPACE_BOARD_FILTERS,
    );
    // Chief card is completely excluded from projection
    expect(proj.lanes["needs-attention"].map((c) => c.key)).toEqual(["t-attn"]);
    expect(proj.lanes.running.map((c) => c.key)).toEqual(["arena:1", "t-run"]);

    const activeOnlyProj = buildWorkspaceBoardProjection(cards, DEFAULT_WORKSPACE_BOARD_STATE, {
      ...EMPTY_WORKSPACE_BOARD_FILTERS,
      activeOnly: true,
    });
    expect(activeOnlyProj.lanes.ready).toHaveLength(0);

    // Legacy v1 localStorage migration
    const storage = createMemoryStorage();
    storage.setItem(
      "prismux.workspaceBoard.state.v1",
      JSON.stringify({
        laneOverrides: { a: "in-progress", b: "in-review", c: "done" },
        pinnedKeys: ["a"],
        unpinnedKeys: [],
        compactMode: true,
        showBranchBadge: false,
      }),
    );
    const migrated = readWorkspaceBoardState(storage);
    expect(migrated.laneOverrides).toEqual({ a: "running", b: "needs-attention", c: "ready" });
    expect(migrated.compactMode).toBe(true);
    expect(migrated.showBranchBadge).toBe(false);

    // State mutations round-trip cleanly
    let state = moveWorkspaceCardToLane(
      DEFAULT_WORKSPACE_BOARD_STATE,
      "t-ready",
      "running",
      "run-1",
    );
    state = pinWorkspaceCard(state, "t-ready");
    state = togglePinWorkspaceCard(state, "t-run", false);
    state = unpinWorkspaceCard(state, "t-ready");
    state = clearWorkspaceCardLaneOverride(state, "t-ready");
    state = resetWorkspaceLaneOverrides(state);
    state = removeWorkspaceCardState(state, "t-run");
    writeWorkspaceBoardState(state, storage);
    expect(storage.getItem(WORKSPACE_BOARD_STORAGE_KEY)).toBeTruthy();
    expect(formatWorkspaceBoardModelLabel('["group/GPT-5"]')).toBe("GPT-5");
  });
});
