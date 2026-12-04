import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  SidebarChiefWorkspaceCapsule,
  type ChiefStatusSnapshotLite,
} from "./SidebarChiefWorkspaceCapsule";
import {
  formatChiefWorkspaceCapsuleTitle,
  isChiefWorkspacePath,
} from "./sidebarWorkspaceGrouping";

describe("SidebarChiefWorkspaceCapsule & chief workspace path helpers", () => {
  it("recognizes ~/.prismux/chief-workspace paths across Windows and POSIX without false positives", () => {
    expect(isChiefWorkspacePath("C:\\Users\\Fish\\.prismux\\chief-workspace")).toBe(true);
    expect(isChiefWorkspacePath("C:/Users/Fish/.prismux/chief-workspace/")).toBe(true);
    expect(isChiefWorkspacePath("/home/fish/.prismux/chief-workspace")).toBe(true);
    expect(isChiefWorkspacePath("D:\\Fish-code\\AGY\\Prismux")).toBe(false);
    expect(isChiefWorkspacePath(null)).toBe(false);
  });

  it("formats default and custom secretary names accurately", () => {
    expect(formatChiefWorkspaceCapsuleTitle(null)).toBe("秘书的工作区");
    expect(formatChiefWorkspaceCapsuleTitle("主秘书")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceCapsuleTitle("兰度若")).toBe("兰度若的工作区");
  });

  it("renders unified expandable capsule with right-aligned count pill, persistent main session row, and active subagents", () => {
    const snapshot: ChiefStatusSnapshotLite = {
      secretaryName: "兰度若",
      provider: "antigravity",
      model: "gemini-3-pro",
      serverEnvironmentId: "primary",
      serverProjectId: "proj-chief",
      serverThreadId: "thread-chief-1",
      activeSubagents: [
        { threadId: "sub-1", title: "修复登录竞态", status: "running", provider: "codex" },
        { threadId: "sub-2", title: "补单测", status: "running", provider: "claude-code" },
      ],
    };

    const defaultCollapsedHtml = renderToStaticMarkup(
      <SidebarChiefWorkspaceCapsule
        activeThreadId="thread-chief-1"
        onNavigateToThread={() => undefined}
        initialStatusOverride={snapshot}
      />,
    );
    expect(defaultCollapsedHtml).toContain('data-testid="sidebar-chief-workspace-capsule"');
    expect(defaultCollapsedHtml).toContain("兰度若的工作区");
    // 1 persistent main thread + 2 active subagents = 3
    expect(defaultCollapsedHtml).toContain(">3<");
    expect(defaultCollapsedHtml).toContain("ml-auto");
    // Default collapsed on initial load (persisted via prismux:sidebar:chief-expanded)
    expect(defaultCollapsedHtml).toContain('aria-expanded="false"');
    expect(defaultCollapsedHtml).toContain('data-open="false"');

    const expandedHtml = renderToStaticMarkup(
      <SidebarChiefWorkspaceCapsule
        activeThreadId="thread-chief-1"
        onNavigateToThread={() => undefined}
        initialStatusOverride={snapshot}
        initialExpanded={true}
      />,
    );
    // Unified click-to-expand semantics (matches SidebarHostGroupCapsule) without chevron arrow
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('data-open="true"');
    expect(expandedHtml).toContain('data-testid="sidebar-chief-main-thread-trigger"');
    expect(expandedHtml).toContain("兰度若 · 持久主会话");
    expect(expandedHtml).toContain('data-testid="sidebar-chief-active-subagents"');

    const disabledHtml = renderToStaticMarkup(
      <SidebarChiefWorkspaceCapsule
        activeThreadId="thread-chief-1"
        onNavigateToThread={() => undefined}
        initialStatusOverride={{ ...snapshot, enabled: false }}
      />,
    );
    expect(disabledHtml).toBe("");
  });
});
