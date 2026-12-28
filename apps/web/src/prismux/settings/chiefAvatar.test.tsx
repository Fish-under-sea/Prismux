import { ThreadId } from "@prismux/core-contracts";
import { Atom } from "effect/reactivity";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, ...props }: { children?: unknown; [key: string]: unknown }) => (
    <a {...props}>{children as never}</a>
  ),
}));

import {
  SidebarChiefWorkspaceCapsule,
  type ChiefStatusSnapshotLite,
} from "../../components/sidebar/SidebarChiefWorkspaceCapsule";
import { WorkspaceTabBar } from "../../components/workspace/WorkspaceTabBar";
import type { WorkspacePane, WorkspaceTab } from "../../components/workspace/workspaceTabsStore";
import {
  emitChiefAvatarUpdated,
  isChiefSessionTab,
  isChiefSessionThreadId,
  resetLastKnownChiefAvatarForTests,
} from "../ChiefSecretaryAvatar";
import { prismuxDaemonClient } from "../daemonClient";
import { PrismuxChiefStatusPill, resetLastKnownChiefSlotForTests } from "../PrismuxChiefStatusPill";
import { ChiefIdentityAndAgentsMdSection } from "./ChiefIdentityAndAgentsMdSection";
import {
  AVATAR_CROP_CIRCLE_DIAMETER_PX,
  clampAvatarCropOffset,
  computeAvatarSourceCropRect,
  computeBaseCoverSize,
  validateAvatarImageFile,
} from "./chiefAvatarCrop.logic";
import {
  SettingsPluginSidebarFooter,
  type SidebarFooterPluginEntry,
} from "./plugins/SettingsPluginSidebarFooter";

beforeAll(() => {
  initializeGT({ defaultLocale: "zh", locales: ["zh", "en"] });
});

afterEach(() => {
  resetLastKnownChiefAvatarForTests();
  resetLastKnownChiefSlotForTests();
});

describe("Chief Secretary circular avatar crop logic", () => {
  it("validates allowed raster image formats and rejects SVG/empty/oversized files", () => {
    expect(validateAvatarImageFile({ name: "cat.png", type: "image/png", size: 2048 }).ok).toBe(
      true,
    );
    expect(validateAvatarImageFile({ name: "cat.webp", type: "image/webp", size: 4096 }).ok).toBe(
      true,
    );
    expect(validateAvatarImageFile({ name: "xss.svg", type: "image/svg+xml", size: 1024 }).ok).toBe(
      false,
    );
    expect(validateAvatarImageFile({ name: "empty.png", type: "image/png", size: 0 }).ok).toBe(
      false,
    );
    expect(
      validateAvatarImageFile({ name: "huge.png", type: "image/png", size: 20 * 1024 * 1024 }).ok,
    ).toBe(false);
  });

  it("computes cover dimensions and clamps pan offsets strictly inside the circular crop frame", () => {
    const landscape = computeBaseCoverSize({ width: 800, height: 400 }, 200);
    expect(landscape.height).toBe(200);
    expect(landscape.width).toBe(400);

    const portrait = computeBaseCoverSize({ width: 400, height: 800 }, 200);
    expect(portrait.width).toBe(200);
    expect(portrait.height).toBe(400);

    // At zoom=1 on 800x400, maxOffsetX = (400 - 200)/2 = 100, maxOffsetY = 0
    const clamped = clampAvatarCropOffset({
      offsetX: 999,
      offsetY: -50,
      zoom: 1,
      natural: { width: 800, height: 400 },
      circleDiameter: 200,
    });
    expect(clamped).toEqual({ offsetX: 100, offsetY: 0 });

    // Centered crop on 800x400 at zoom=1 captures the middle 400x400 square
    const centeredRect = computeAvatarSourceCropRect({
      natural: { width: 800, height: 400 },
      transform: { zoom: 1, offsetX: 0, offsetY: 0 },
      circleDiameter: AVATAR_CROP_CIRCLE_DIAMETER_PX,
    });
    expect(Math.round(centeredRect.sx)).toBe(200);
    expect(Math.round(centeredRect.sy)).toBe(0);
    expect(Math.round(centeredRect.sw)).toBe(400);
    expect(Math.round(centeredRect.sh)).toBe(400);

    // Zooming 2x halves the cropped source region
    const zoomedRect = computeAvatarSourceCropRect({
      natural: { width: 800, height: 800 },
      transform: { zoom: 2, offsetX: 0, offsetY: 0 },
      circleDiameter: 200,
    });
    expect(Math.round(zoomedRect.sx)).toBe(200);
    expect(Math.round(zoomedRect.sy)).toBe(200);
    expect(Math.round(zoomedRect.sw)).toBe(400);
    expect(Math.round(zoomedRect.sh)).toBe(400);
  });
});

describe("Chief avatar surface separation: sidebar + tab + QQBOT synced, topbar pill retains harness icon", () => {
  it("recognizes Chief session threads and tabs without false positives on regular threads", () => {
    expect(isChiefSessionThreadId("chief-main-86d6b874")).toBe(true);
    expect(isChiefSessionThreadId("thread-regular-1", "thread-chief-custom")).toBe(false);
    expect(isChiefSessionThreadId("thread-chief-custom", "thread-chief-custom")).toBe(true);
    expect(
      isChiefSessionTab({
        kind: "thread",
        threadId: "chief-main-abc",
        title: "区区 · 持久主对话",
      }),
    ).toBe(true);
    expect(
      isChiefSessionTab({
        kind: "thread",
        threadId: "thread-normal-1",
        title: "重构热力图组件",
      }),
    ).toBe(false);
    expect(
      isChiefSessionTab({
        kind: "terminal",
        threadId: "chief-main-abc",
        title: "PowerShell",
      }),
    ).toBe(false);
  });

  it("renders circular ChiefSecretaryAvatar (never harness AgentBrandLogo) on SidebarChiefWorkspaceCapsule", () => {
    const snapshot: ChiefStatusSnapshotLite = {
      secretaryName: "区区",
      provider: "antigravity",
      model: "gemini-3-pro",
      serverEnvironmentId: "primary",
      serverProjectId: "proj-chief",
      serverThreadId: "chief-main-86d6b874",
      activeSubagents: [],
    };
    const html = renderToStaticMarkup(
      <SidebarChiefWorkspaceCapsule
        activeThreadId="chief-main-86d6b874"
        onNavigateToThread={() => undefined}
        initialStatusOverride={snapshot}
      />,
    );
    expect(html).toContain('data-pmx-chief-avatar="true"');
    expect(html).toContain("rounded-full");
    expect(html).not.toContain("pmx-agent-brand-logo");
  });

  it("renders circular ChiefSecretaryAvatar on Chief session tabs while preserving harness AgentBrandLogo on regular project tabs", () => {
    const chiefTab: WorkspaceTab = {
      id: "tab-chief",
      kind: "thread",
      title: "区区 · 持久主对话",
      providerId: "antigravity",
      threadId: ThreadId.make("chief-main-86d6b874"),
      createdAt: 1,
      lastActiveAt: 1,
    };
    const regularTab: WorkspaceTab = {
      id: "tab-regular",
      kind: "thread",
      title: "修复用量统计热力图",
      providerId: "codex",
      threadId: ThreadId.make("thread-regular-123"),
      createdAt: 2,
      lastActiveAt: 2,
    };
    const pane: WorkspacePane = {
      id: "pane-main",
      tabIds: [chiefTab.id, regularTab.id],
      activeTabId: chiefTab.id,
    };

    const html = renderToStaticMarkup(
      <WorkspaceTabBar
        pane={pane}
        tabs={[chiefTab, regularTab]}
        isFocused
        paneCount={1}
        otherPaneIds={[]}
        touchesTopEdge
        touchesLeftEdge
        touchesRightEdge
        newTabPopover={{
          openTabs: [],
          quickLaunchAtom: Atom.make({ historyThreads: [], agents: [] }),
          onActivateOpenTab: () => undefined,
          onOpenHistoryThread: () => undefined,
          onLaunchAgent: () => undefined,
          onRunQuickTool: () => undefined,
          onOpenUrl: () => undefined,
          onOpenAgentSettings: () => undefined,
        }}
        onActivateTab={() => undefined}
        onCloseTab={() => undefined}
        onSplitPane={() => undefined}
        onClosePane={() => undefined}
        onMoveTabToPane={() => undefined}
        onReorderTab={() => undefined}
      />,
    );

    // Split markup per tab so we verify each tab's leading icon independently
    const chiefIdx = html.indexOf('data-workspace-tab="tab-chief"');
    const regularIdx = html.indexOf('data-workspace-tab="tab-regular"');
    expect(chiefIdx).toBeGreaterThan(-1);
    expect(regularIdx).toBeGreaterThan(chiefIdx);

    const chiefSegment = html.slice(chiefIdx, regularIdx);
    const regularSegment = html.slice(regularIdx);

    // Chief tab shows circular Chief avatar and NO harness AgentBrandLogo
    expect(chiefSegment).toContain('data-pmx-chief-avatar="true"');
    expect(chiefSegment).toContain("rounded-full");
    expect(chiefSegment).not.toContain("pmx-agent-brand-logo");

    // Regular project tab preserves its harness AgentBrandLogo and does NOT use Chief avatar
    expect(regularSegment).toContain("pmx-agent-brand-logo");
    expect(regularSegment).not.toContain('data-pmx-chief-avatar="true"');
  });

  it("syncs custom Chief avatar URL onto the QQBOT sidebar footer card", () => {
    const spy = vi
      .spyOn(prismuxDaemonClient, "buildChiefAvatarUrl")
      .mockImplementation((rev) =>
        rev ? `http://127.0.0.1:49200/v1/chief/avatar?v=${rev}&token=tok` : null,
      );
    try {
      emitChiefAvatarUpdated("rev-sync-1234");
      const qqEntries: SidebarFooterPluginEntry[] = [
        {
          pluginId: "prismux-plugin-qq",
          version: "0.4.1-rc.2",
          title: "QQBOT",
          subtitle: "WSL2 · 3922300018",
          icon: "prismux-app",
          routePath: "/settings/plugin/qq",
        },
      ];
      const html = renderToStaticMarkup(
        <GTProvider locale="zh" translations={{}}>
          <SettingsPluginSidebarFooter
            pathname="/settings/memory"
            compactRail={false}
            entriesOverride={qqEntries}
          />
        </GTProvider>,
      );
      expect(html).toContain('data-pmx-qqbot-synced-avatar="true"');
      expect(html).toContain('data-pmx-chief-avatar-custom="1"');
      expect(html).toContain(
        "http://127.0.0.1:49200/v1/chief/avatar?v=rev-sync-1234&amp;token=tok",
      );
      expect(html).toContain("rounded-full");
    } finally {
      spy.mockRestore();
    }
  });

  it("STRICTLY preserves harness AgentBrandLogo and online state on topbar PrismuxChiefStatusPill even when custom avatar is set", () => {
    emitChiefAvatarUpdated("rev-custom-9999");
    const html = renderToStaticMarkup(
      <PrismuxChiefStatusPill
        provider="antigravity"
        model="gemini-3-pro"
        secretaryName="区区"
        online
      />,
    );
    expect(html).toContain('data-pmx-chief-badge=""');
    expect(html).toContain('data-pmx-chief-online="1"');
    expect(html).toContain("pmx-agent-brand-logo");
    expect(html).toContain("区区");
    expect(html).not.toContain('data-pmx-chief-avatar="true"');
  });

  it("renders the circular Chief avatar import setting row inside ChiefIdentityAndAgentsMdSection", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <ChiefIdentityAndAgentsMdSection
          daemon={{ requestJson: () => Promise.resolve({} as never) }}
          secretaryName="区区"
          agentsMdPath="~/.prismux/chief/AGENTS.md"
          activeProvider="antigravity"
          activeProviderLabel="Antigravity"
          activeModel="gemini-3-pro"
          activeEffort="high"
          activeDialMode="agent"
        />
      </GTProvider>,
    );
    expect(html).toContain('id="chief-avatar"');
    expect(html).toContain("主秘书头像");
    expect(html).toContain("导入并划分圆形头像");
    expect(html).toContain('data-pmx-chief-avatar="true"');
  });
});
