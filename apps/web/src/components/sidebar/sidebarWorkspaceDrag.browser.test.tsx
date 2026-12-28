import {
  presentThreadShell,
  type EnvironmentThreadShell,
  type EnvironmentWorkspace,
} from "@prismux/client-runtime/state/models";
import {
  EnvironmentId,
  primaryWorkspaceId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  WorkspaceId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import { GTProvider, initializeGT } from "gt-react";
import { useState, type DragEvent as ReactDragEvent } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { reorderWorkspaces, resetWorkspaceOrder, type UiState } from "../../uiStateStore";
import { TooltipProvider } from "../ui/tooltip";
import { SidebarWorkspaceCard } from "./SidebarWorkspaceCard";
import {
  canDropSidebarWorkspace,
  canReorderSidebarWorkspace,
  computeSidebarWorkspaceDropPlacement,
  groupProjectThreadsByWorkspace,
  PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME,
  type SidebarDropPlacement,
} from "./sidebarWorkspaceGrouping";

initializeGT({
  defaultLocale: "en",
  locales: ["en", "zh"],
});

const LOCAL_ENV = EnvironmentId.make("env-local");
const PROJ_ID = ProjectId.make("proj-prismux");
const PROJECT_KEY = `${LOCAL_ENV}:${PROJ_ID}`;
const PRIMARY_ID = primaryWorkspaceId(PROJ_ID);
const UI_ID = WorkspaceId.make("ws-ui-ux");
const QA_ID = WorkspaceId.make("ws-qa-build");
const API_ID = WorkspaceId.make("ws-api-core");
const IO_ID = WorkspaceId.make("ws-io-async");

function makeWorkspace(
  id: WorkspaceId,
  kind: EnvironmentWorkspace["kind"],
  title: string,
  branch: string,
  createdAt: string,
): EnvironmentWorkspace {
  return {
    environmentId: LOCAL_ENV,
    id,
    projectId: PROJ_ID,
    kind,
    title,
    worktreePath: kind === "primary" ? null : `/wt/${title.toLowerCase()}`,
    branch,
    pinnedAt: null,
    archivedAt: null,
    createdAt,
    updatedAt: createdAt,
  };
}

function makeThread(
  id: string,
  workspaceId: WorkspaceId,
  branch: string,
  updatedAt: string,
  status: "running" | "completed" = "completed",
): EnvironmentThreadShell {
  const base = makeThreadFixture({
    environmentId: LOCAL_ENV,
    projectId: PROJ_ID,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    },
  }).source;
  return presentThreadShell(LOCAL_ENV, {
    ...base,
    id: ThreadId.make(id),
    projectId: PROJ_ID,
    workspaceId,
    worktreePath: workspaceId === PRIMARY_ID ? null : `/wt/${branch}`,
    branch,
    title: `Session ${id}`,
    createdAt: DateTime.makeUnsafe("2026-12-20T08:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe(updatedAt),
    latestRunId: RunId.make(`run-${id}`),
    status,
  });
}

function makeInitialUiState(): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    hostOrder: [],
    workspaceOrderByProjectKey: {},
    sidebarProjectScopeKeys: [],
    threadLastVisitedAtById: {},
    threadChangedFilesExpandedById: {},
    threadMinimapBookmarksById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
  };
}

function createDragEvent(
  type: "dragstart" | "dragover" | "drop" | "dragend",
  dataTransfer: DataTransfer,
  clientY = 0,
): DragEvent {
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    clientY,
    dataTransfer,
  });
  return event;
}

describe("SidebarWorkspaceCard real DOM drag reorder & auto-bump suppression", () => {
  it("drags branches using shared drop indicators, locks order against later session activity, ignores child row/button drags, and restores auto-bump on reset", async () => {
    const persistedWorkspaces: EnvironmentWorkspace[] = [
      makeWorkspace(PRIMARY_ID, "primary", "主工作区", "main", "2026-12-20T08:00:00.000Z"),
      makeWorkspace(UI_ID, "worktree", "UI&UX", "prismux/ui-ux", "2026-12-20T08:01:00.000Z"),
      makeWorkspace(QA_ID, "worktree", "QA&Build", "prismux/qa-build", "2026-12-20T08:02:00.000Z"),
      makeWorkspace(API_ID, "worktree", "API&Core", "prismux/api-core", "2026-12-20T08:03:00.000Z"),
      makeWorkspace(IO_ID, "worktree", "IO&Async", "prismux/io-async", "2026-12-20T08:04:00.000Z"),
    ];

    const onStartDragSpy = vi.fn();

    function BranchOrderHarness() {
      const [uiState, setUiState] = useState<UiState>(() => makeInitialUiState());
      const [threads, setThreads] = useState<readonly EnvironmentThreadShell[]>(() => [
        makeThread("t-ui", UI_ID, "prismux/ui-ux", "2026-12-20T09:10:00.000Z"),
        makeThread("t-io", IO_ID, "prismux/io-async", "2026-12-20T08:50:00.000Z"),
      ]);
      const [draggedKey, setDraggedKey] = useState<string | null>(null);
      const [dropTarget, setDropTarget] = useState<{
        readonly workspaceKey: string;
        readonly placement: SidebarDropPlacement;
      } | null>(null);

      const workspaces = groupProjectThreadsByWorkspace(threads, {
        projectDisplayName: "Prismux",
        activeThreadKey: null,
        persistedWorkspaces,
        preferredWorkspaceOrder: uiState.workspaceOrderByProjectKey[PROJECT_KEY],
        environmentId: LOCAL_ENV,
        projectId: PROJ_ID,
      });
      const visibleKeys = workspaces.map((ws) => ws.workspaceKey);
      const canReorder = canReorderSidebarWorkspace(workspaces.length);

      return (
        <GTProvider locale="zh" translations={{}}>
          <TooltipProvider>
            <div>
              <button
                type="button"
                data-testid="trigger-api-activity"
                onClick={() => {
                  setThreads((prev) => [
                    ...prev,
                    makeThread(
                      "t-api-hot",
                      API_ID,
                      "prismux/api-core",
                      "2026-12-20T18:00:00.000Z",
                      "running",
                    ),
                  ]);
                }}
              >
                API activity
              </button>
              <button
                type="button"
                data-testid="reset-branch-order"
                onClick={() => {
                  setUiState((prev) => resetWorkspaceOrder(prev, PROJECT_KEY));
                }}
              >
                Reset order
              </button>
              <ul data-testid="workspace-list">
                {workspaces.map((workspace) => (
                  <SidebarWorkspaceCard
                    key={workspace.workspaceKey}
                    workspace={workspace}
                    isEmpty={workspace.threads.length === 0}
                    canReorder={canReorder}
                    isDragging={draggedKey === workspace.workspaceKey}
                    dropIndicator={
                      dropTarget?.workspaceKey === workspace.workspaceKey
                        ? dropTarget.placement
                        : null
                    }
                    onNewSession={vi.fn()}
                    onDragStartWorkspace={(event: ReactDragEvent<HTMLElement>) => {
                      onStartDragSpy(workspace.workspaceKey);
                      setDraggedKey(workspace.workspaceKey);
                      event.dataTransfer.setData(
                        PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME,
                        JSON.stringify({
                          projectKey: PROJECT_KEY,
                          workspaceKey: workspace.workspaceKey,
                        }),
                      );
                    }}
                    onDragOverWorkspace={(event: ReactDragEvent<HTMLElement>) => {
                      if (
                        !draggedKey ||
                        !canDropSidebarWorkspace(
                          { projectKey: PROJECT_KEY, workspaceKey: draggedKey },
                          { projectKey: PROJECT_KEY, workspaceKey: workspace.workspaceKey },
                        )
                      ) {
                        return;
                      }
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const placement = computeSidebarWorkspaceDropPlacement({
                        clientY: event.clientY,
                        rectTop: rect.top,
                        rectHeight: rect.height,
                        visibleWorkspaceKeys: visibleKeys,
                        draggedWorkspaceKey: draggedKey,
                        targetWorkspaceKey: workspace.workspaceKey,
                      });
                      setDropTarget({ workspaceKey: workspace.workspaceKey, placement });
                    }}
                    onDropWorkspace={(event: ReactDragEvent<HTMLElement>) => {
                      if (!draggedKey) return;
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const placement = computeSidebarWorkspaceDropPlacement({
                        clientY: event.clientY,
                        rectTop: rect.top,
                        rectHeight: rect.height,
                        visibleWorkspaceKeys: visibleKeys,
                        draggedWorkspaceKey: draggedKey,
                        targetWorkspaceKey: workspace.workspaceKey,
                      });
                      setUiState((prev) =>
                        reorderWorkspaces(
                          prev,
                          PROJECT_KEY,
                          visibleKeys,
                          draggedKey,
                          workspace.workspaceKey,
                          placement,
                        ),
                      );
                      setDraggedKey(null);
                      setDropTarget(null);
                    }}
                    onDragEndWorkspace={() => {
                      setDraggedKey(null);
                      setDropTarget(null);
                    }}
                  >
                    {workspace.threads.map((thread) => (
                      <li key={thread.id} className="list-none">
                        <div data-sidebar-row={`${LOCAL_ENV}:${thread.id}`} draggable>
                          {thread.title}
                        </div>
                      </li>
                    ))}
                  </SidebarWorkspaceCard>
                ))}
              </ul>
            </div>
          </TooltipProvider>
        </GTProvider>
      );
    }

    await using screen = await render(<BranchOrderHarness />, { router: false });

    const readRenderedOrder = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="sidebar-workspace-card"]'),
      ).map((el) => el.dataset.workspaceKey);

    // Default initial order: primary first, then UI&UX (09:10), IO&Async (08:50), API&Core (08:03), QA&Build (08:02).
    expect(readRenderedOrder()).toEqual([
      `${LOCAL_ENV}:${PRIMARY_ID}`,
      `${LOCAL_ENV}:${UI_ID}`,
      `${LOCAL_ENV}:${IO_ID}`,
      `${LOCAL_ENV}:${API_ID}`,
      `${LOCAL_ENV}:${QA_ID}`,
    ]);

    // 1. Starting drag on a child thread row or header action button MUST NOT trigger workspace drag.
    const childThreadRow = document.querySelector<HTMLElement>(
      `[data-sidebar-row="${LOCAL_ENV}:t-ui"]`,
    )!;
    await act(() => {
      childThreadRow.dispatchEvent(createDragEvent("dragstart", new DataTransfer()));
    });
    expect(onStartDragSpy).not.toHaveBeenCalled();

    const newSessionBtn = document.querySelector<HTMLElement>(
      `[data-workspace-key="${LOCAL_ENV}:${QA_ID}"] [data-testid="sidebar-workspace-new-session"]`,
    )!;
    await act(() => {
      newSessionBtn.dispatchEvent(createDragEvent("dragstart", new DataTransfer()));
    });
    expect(onStartDragSpy).not.toHaveBeenCalled();

    // 2. Drag QA&Build header above UI&UX card.
    const qaHeader = document.querySelector<HTMLElement>(
      `[data-workspace-key="${LOCAL_ENV}:${QA_ID}"] [data-testid="sidebar-workspace-header-row"]`,
    )!;
    const uiCard = document.querySelector<HTMLElement>(
      `[data-workspace-key="${LOCAL_ENV}:${UI_ID}"]`,
    )!;
    const uiRect = uiCard.getBoundingClientRect();
    const dt = new DataTransfer();

    await act(() => {
      qaHeader.dispatchEvent(createDragEvent("dragstart", dt));
    });
    expect(onStartDragSpy).toHaveBeenCalledWith(`${LOCAL_ENV}:${QA_ID}`);
    expect(
      document
        .querySelector(`[data-workspace-key="${LOCAL_ENV}:${QA_ID}"]`)
        ?.getAttribute("data-sidebar-dragging"),
    ).toBe("true");

    await act(() => {
      uiCard.dispatchEvent(createDragEvent("dragover", dt, uiRect.top + 2));
    });
    expect(
      document.querySelector('[data-testid="sidebar-workspace-drop-indicator-before"]'),
    ).not.toBeNull();

    await act(() => {
      uiCard.dispatchEvent(createDragEvent("drop", dt, uiRect.top + 2));
    });

    // QA&Build moved cleanly before UI&UX!
    expect(readRenderedOrder()).toEqual([
      `${LOCAL_ENV}:${PRIMARY_ID}`,
      `${LOCAL_ENV}:${QA_ID}`,
      `${LOCAL_ENV}:${UI_ID}`,
      `${LOCAL_ENV}:${IO_ID}`,
      `${LOCAL_ENV}:${API_ID}`,
    ]);

    // 3. Trigger brand-new hot running session inside API&Core (at the very bottom):
    //    MUST NOT auto-move API&Core upward!
    await userEvent.click(screen.getByTestId("trigger-api-activity"));
    expect(readRenderedOrder()).toEqual([
      `${LOCAL_ENV}:${PRIMARY_ID}`,
      `${LOCAL_ENV}:${QA_ID}`,
      `${LOCAL_ENV}:${UI_ID}`,
      `${LOCAL_ENV}:${IO_ID}`,
      `${LOCAL_ENV}:${API_ID}`,
    ]);

    // 4. Resetting branch order restores default auto-sorting so hot API&Core floats right beneath primary!
    await userEvent.click(screen.getByTestId("reset-branch-order"));
    expect(readRenderedOrder()).toEqual([
      `${LOCAL_ENV}:${PRIMARY_ID}`,
      `${LOCAL_ENV}:${API_ID}`,
      `${LOCAL_ENV}:${UI_ID}`,
      `${LOCAL_ENV}:${IO_ID}`,
      `${LOCAL_ENV}:${QA_ID}`,
    ]);
  });
});
