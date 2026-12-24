import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@prismux/core-contracts";
import { GTProvider } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { SidebarPlaygroundCapsule } from "./SidebarPlaygroundCapsule";
import { TooltipProvider } from "../ui/tooltip";

function makeScratchThread(id: string, title: string): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-local"),
    projectId: ProjectId.make("proj-scratch"),
    title,
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: "D:/Harbor/07_Playground/scratch/2026-12-24-demo",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    session: null,
    latestRun: null,
    latestTurn: null,
    archivedAt: null,
    pinned: false,
    settled: false,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
  } as unknown as EnvironmentThreadShell;
}

describe("SidebarPlaygroundCapsule", () => {
  it("renders a visible non-Git Free Chat entry even when empty and exposes quick-start action", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <ul>
            <SidebarPlaygroundCapsule
              threads={[]}
              activeThreadKey={null}
              scratchAvailable
              initialExpanded
              onStartNewScratch={vi.fn()}
              onNavigateToThread={vi.fn()}
            />
          </ul>
        </TooltipProvider>
      </GTProvider>,
    );

    expect(html).toContain('data-testid="sidebar-playground-capsule"');
    expect(html).toContain("自由对话");
    expect(html).toContain("非 Git");
    expect(html).toContain('data-testid="sidebar-playground-new-btn"');
    expect(html).toContain('data-testid="sidebar-playground-empty-start-btn"');
  });

  it("renders scratch threads with promote-to-project and delete actions", () => {
    const thread = makeScratchThread("thread-scratch-1", "Quick prototype");
    const html = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <ul>
            <SidebarPlaygroundCapsule
              threads={[thread]}
              activeThreadKey={null}
              scratchAvailable
              initialExpanded
              onStartNewScratch={vi.fn()}
              onNavigateToThread={vi.fn()}
              canPromoteThread={() => true}
              onPromoteThread={vi.fn()}
              onDeleteThread={vi.fn()}
            />
          </ul>
        </TooltipProvider>
      </GTProvider>,
    );

    expect(html).toContain('data-testid="sidebar-playground-thread-thread-scratch-1"');
    expect(html).toContain("Quick prototype");
    expect(html).toContain('data-agent-logo-breathing="0"');
    expect(html).toContain('data-testid="sidebar-playground-promote-thread-scratch-1"');
    expect(html).toContain('data-testid="sidebar-playground-delete-thread-scratch-1"');

    // Completed scratch thread displays checkmark only without brand logo
    const completedThread = {
      ...makeScratchThread("thread-scratch-done", "Finished prototype"),
      latestRun: {
        id: "run-done",
        status: "completed",
        startedAt: "2026-12-24T00:00:00.000Z",
        completedAt: "2026-12-24T00:01:00.000Z",
      },
    } as unknown as EnvironmentThreadShell;
    const doneHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <ul>
            <SidebarPlaygroundCapsule
              threads={[completedThread]}
              activeThreadKey={null}
              scratchAvailable
              initialExpanded
              onStartNewScratch={vi.fn()}
              onNavigateToThread={vi.fn()}
            />
          </ul>
        </TooltipProvider>
      </GTProvider>,
    );
    expect(doneHtml).toContain('data-orca-status="done"');
    expect(doneHtml).not.toContain("data-agent-logo-breathing=");
  });

  it("renders nothing when scratch is unavailable and there are no threads", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <ul>
            <SidebarPlaygroundCapsule
              threads={[]}
              activeThreadKey={null}
              scratchAvailable={false}
              onStartNewScratch={vi.fn()}
              onNavigateToThread={vi.fn()}
            />
          </ul>
        </TooltipProvider>
      </GTProvider>,
    );

    expect(html).toBe("<ul></ul>");
  });
});
