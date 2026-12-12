import { describe, expect, it } from "vite-plus/test";
import chatViewSource from "../ChatView.tsx?raw";
import composerSource from "../chat/ChatComposer.tsx?raw";
import selectSource from "../ui/select.tsx?raw";
import headerSource from "./SplitArenaHeaderBar.tsx?raw";
import dialogSource from "./SplitArenaLaunchDialog.tsx?raw";
import actionsSource from "./useSplitArenaActions.ts?raw";
import launcherSource from "./useSplitArenaLauncher.ts?raw";
import splitContainerSource from "./WorkspaceSplitContainer.tsx?raw";
import splitRightDockSource from "./WorkspaceSplitRightPanelDock.tsx?raw";

describe("SplitArenaLaunchDialog structural & tri-mode UI invariants", () => {
  it("uses Prismux tri-mode Select and Textarea primitives instead of raw HTML select/textarea", () => {
    expect(dialogSource).toContain("SelectTrigger");
    expect(dialogSource).toContain("SelectPopup");
    expect(dialogSource).toContain("SelectGroup");
    expect(dialogSource).toContain("SelectItem");
    expect(dialogSource).toContain("Textarea");
    expect(dialogSource).not.toMatch(/<select[\s>]/);
    expect(dialogSource).not.toMatch(/<option[\s>]/);
    expect(dialogSource).not.toMatch(/<textarea[\s>]/);
  });

  it("renders ProviderInstanceIcon (for DSH & ACP brand fidelity) instead of bare AgentBrandLogo", () => {
    expect(dialogSource).toContain("ProviderInstanceIcon");
    expect(dialogSource).toContain("acpRegistryAgentId");
    expect(dialogSource).not.toContain("AgentBrandLogo");
    expect(headerSource).toContain("ProviderInstanceIcon");
    expect(headerSource).not.toContain("AgentBrandLogo");
  });

  it("keeps SelectPopup scroll arrows non-occluding without 200% popover masks", () => {
    expect(selectSource).not.toContain("before:h-[200%]");
    expect(selectSource).not.toContain("before:from-50%");
  });

  it("supports dynamic 2–4 competitor slots (up to 2×2 grid) with non-wrapping titles and branch sub-rows", () => {
    expect(dialogSource).toContain("SPLIT_ARENA_MAX_COMPETITORS");
    expect(dialogSource).toContain('data-split-arena-add-slot="1"');
    expect(dialogSource).toContain("data-split-arena-remove-slot={slotId}");
    expect(dialogSource).toContain("data-split-arena-competitor={slotId}");
    expect(dialogSource).toContain("data-split-arena-model-select={slotId}");
    expect(dialogSource).toContain("whitespace-nowrap text-xs font-semibold text-foreground");
    expect(dialogSource).toContain('gt("Competitor A · Left")');
    expect(dialogSource).toContain('gt("Competitor B · Right")');
    expect(dialogSource).toContain('gt("Competitor A · Top Left")');
    expect(dialogSource).toContain('gt("Competitor D · Bottom Right")');
    expect(dialogSource).toContain('gt("2×2 Grid")');
    expect(dialogSource).toContain('gt("Swap A / B")');
  });

  it("replaces the Composer Swords icon with an 'Adopt this branch' action inside active Arena threads", () => {
    const topTrayStart = composerSource.indexOf('data-pmx-composer-top-tray="1"');
    const innerCardStart = composerSource.indexOf('data-pmx-composer-inner-card="1"');
    const adoptBtnIdx = composerSource.indexOf('data-composer-arena-adopt-button="true"');
    const splitArenaBtnIdx = composerSource.indexOf('data-composer-split-arena-button="true"');
    const collabIdx = composerSource.indexOf("<ComposerCollaboratorsPopover");

    expect(topTrayStart).toBeGreaterThan(-1);
    expect(innerCardStart).toBeGreaterThan(topTrayStart);
    expect(adoptBtnIdx).toBeGreaterThan(topTrayStart);
    expect(splitArenaBtnIdx).toBeGreaterThan(adoptBtnIdx);
    expect(splitArenaBtnIdx).toBeLessThan(collabIdx);
    expect(collabIdx).toBeLessThan(innerCardStart);

    const adoptSnippet = composerSource.slice(adoptBtnIdx, splitArenaBtnIdx);
    expect(adoptSnippet).toContain("GitMergeIcon");
    expect(adoptSnippet).toContain('gt("Adopt this branch")');

    const triggerSnippet = composerSource.slice(splitArenaBtnIdx, collabIdx);
    expect(triggerSnippet).toContain("SwordsIcon");
    expect(triggerSnippet).not.toContain('gt("Split Arena")');

    // Guard against React Error #185 (Maximum update depth exceeded):
    // Zustand selectors MUST subscribe to stable `state.sessionsById` instead of calling
    // `findActiveArenaForThread(...)` (which returns a fresh object literal) inside the selector.
    expect(composerSource).toContain("useSplitArenaStore((state) => state.sessionsById)");
    expect(composerSource).not.toMatch(
      /useSplitArenaStore\(\s*\(state\)\s*=>\s*findActiveArenaForThread\(/,
    );
  });

  it("fuses SplitArenaHeaderBar seamlessly with bottom 14px stage corners without shellFrame tint seams and uses branch-suffix adopt buttons", () => {
    const renderNodeIdx = splitContainerSource.indexOf(
      "{renderNode(layout, ROOT_SPLIT_PANE_EDGES)}",
    );
    const arenaBarIdx = splitContainerSource.indexOf(
      "{isSplitWorkspace ? <SplitArenaHeaderBar /> : null}",
    );
    expect(renderNodeIdx).toBeGreaterThan(-1);
    expect(arenaBarIdx).toBeGreaterThan(renderNodeIdx);
    expect(splitContainerSource).toContain("hasBottomDock: hasBottomArenaDock");

    // Outer dock wrapper stays transparent without shellFrame so zero vertical seam forms against Sidebar
    expect(headerSource).toContain('data-split-arena-dock="1"');
    expect(headerSource).not.toContain('data-pmx-glass-zone="shellFrame"');
    expect(headerSource).toContain('data-pmx-glass-zone="workPanels"');
    expect(headerSource).toContain("rounded-t-none rounded-b-[var(--pmx-inner-stage-radius,14px)]");
    expect(headerSource).toContain("[[data-pmx-glass='1']_&]:surface-glass");
    expect(headerSource).not.toContain("bg-background/75");
    expect(headerSource).not.toContain("backdrop-blur-md");

    // Dynamic branch-suffix adopt buttons instead of fixed Left/Right labels, without narrow truncation
    expect(headerSource).toContain("formatArenaBranchSuffix");
    expect(headerSource).toContain('gt("Adopt {branch}", { branch: branchSuffix })');
    expect(headerSource).not.toContain('gt("Adopt Left")');
    expect(headerSource).not.toContain('gt("Adopt Right")');
    expect(headerSource).not.toContain("max-w-48");
    expect(headerSource).not.toContain("max-w-28");

    // Continue Duel button & follow-up broadcast action for multi-round Arena duels
    expect(headerSource).toContain('data-split-arena-continue="1"');
    expect(headerSource).toContain('gt("Continue Duel")');
    expect(headerSource).toContain("continueArenaRound");
    expect(actionsSource).toContain("const continueArenaRound = async");
    expect(actionsSource).toContain("threadEnvironment.startTurn");
  });

  it("suppresses automatic floating Overview and proactive right-panel popups for active Split Arena panes", () => {
    expect(launcherSource).toContain("rightPanelStore.setPaneOverviewOpen(paneId, false)");
    expect(splitContainerSource).toContain("isPaneOrThreadInActiveArena");
    expect(splitRightDockSource).toContain("isPaneOrThreadInActiveArena");
    expect(chatViewSource).toContain("isPaneOrThreadInActiveArena");
    expect(chatViewSource).toContain("!isArenaCompetitorThread");
  });

  it("reclaims eliminated/discarded Arena competitor workspaces, worktrees, threads, and tabs completely without leaving orphaned empty workspace shells", () => {
    expect(actionsSource).toContain("projectEnvironment.deleteWorkspace");
    expect(actionsSource).toContain("removeWorktree: true");
    expect(actionsSource).toContain("force: true");
    expect(actionsSource).toContain("resolveArenaCompetitorWorkspaceId");
    expect(actionsSource).toContain("closeCompetitorTabs");
    // 竞技场放弃必须先原子关闭分屏与标签并 dismissArena，再走后台顺序清理，防止卡死 UI 与 Git 锁竞争
    const closeIdx = actionsSource.indexOf("closeCompetitorsUiAtomically(competitors, keepPaneId)");
    const dismissIdx = actionsSource.indexOf("dismissArena(arena.id)", closeIdx);
    const bgCleanupIdx = actionsSource.indexOf(
      "runSequentialBackgroundCleanup(arena, cleanupTargets)",
      closeIdx,
    );
    expect(closeIdx).toBeGreaterThan(-1);
    expect(dismissIdx).toBeGreaterThan(closeIdx);
    expect(bgCleanupIdx).toBeGreaterThan(dismissIdx);
  });

  it("renders non-thread route panels visibly in split view while preserving the split grid", () => {
    expect(splitContainerSource).toContain("shouldShowSplitRouteOverlay");
    expect(splitContainerSource).toContain('data-workspace-split-route-overlay="1"');
    expect(splitContainerSource).toContain("splitDockMaximized || showSplitRouteOverlay");
  });
});
