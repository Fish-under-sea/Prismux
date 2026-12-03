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

  it("renders top-level capsule with live secretary name and active subagent badge", () => {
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

    const html = renderToStaticMarkup(
      <SidebarChiefWorkspaceCapsule
        activeThreadId="thread-chief-1"
        onNavigateToThread={() => undefined}
        initialStatusOverride={snapshot}
      />,
    );
    expect(html).toContain('data-testid="sidebar-chief-workspace-capsule"');
    expect(html).toContain("兰度若的工作区");
    expect(html).toContain(">2<");
    expect(html).toContain("ml-auto");
    // Must not render the removed right-side dropdown chevron toggle
    expect(html).not.toContain("aria-expanded");
    expect(html).toContain('data-testid="sidebar-chief-active-subagents"');
  });
});
