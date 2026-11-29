import "../../index.css";

import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { WorkspaceTabBar } from "./WorkspaceTabBar";
import type { WorkspaceTab } from "./workspaceTabsStore";

function makeTabs(count: number): WorkspaceTab[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `tab-${index + 1}`,
    kind: "thread" as const,
    title: `会话标签 ${index + 1} · 工作区任务`,
    providerId: index % 2 === 0 ? "codex" : "claude-code",
    createdAt: index + 1,
    lastActiveAt: index + 1,
  }));
}

function makeNewTabPopover() {
  const noop = () => {};
  return {
    openTabs: [],
    historyThreads: [],
    agents: [],
    onActivateOpenTab: noop,
    onOpenHistoryThread: noop,
    onLaunchAgent: noop,
    onLaunchAgentInSplit: noop,
    onRunQuickTool: noop,
    onOpenUrl: noop,
    onOpenAgentSettings: noop,
  };
}

function TabBarHarness(props: {
  readonly initialTabs: ReadonlyArray<WorkspaceTab>;
  readonly initialActiveTabId?: string | null;
  readonly widthPx?: number;
  readonly isFocused?: boolean;
  readonly paneCount?: number;
  readonly onCloseTab?: (paneId: string, tabId: string) => void;
}) {
  const [tabs, setTabs] = useState<ReadonlyArray<WorkspaceTab>>(props.initialTabs);
  const [activeTabId, setActiveTabId] = useState<string | null>(
    props.initialActiveTabId ?? props.initialTabs[0]?.id ?? null,
  );
  const noop = () => {};

  return (
    <TooltipProvider>
      <div
        data-testid="tabbar-host"
        style={{ width: `${props.widthPx ?? 520}px` }}
        className="overflow-hidden border border-border bg-sidebar"
      >
        <WorkspaceTabBar
          pane={{
            id: "pane-main",
            tabIds: tabs.map((tab) => tab.id),
            activeTabId,
          }}
          tabs={tabs}
          isFocused={props.isFocused ?? true}
          paneCount={props.paneCount ?? 1}
          otherPaneIds={props.paneCount && props.paneCount > 1 ? ["pane-second"] : []}
          touchesTopEdge
          touchesLeftEdge
          touchesRightEdge
          newTabPopover={makeNewTabPopover()}
          onActivateTab={(_paneId, tabId) => setActiveTabId(tabId)}
          onCloseTab={props.onCloseTab ?? noop}
          onSplitPane={noop}
          onClosePane={noop}
          onMoveTabToPane={noop}
          onReorderTab={noop}
        />
      </div>

      {/* External test controls for driving programmatic active-tab switches & appends */}
      <div className="mt-2 flex flex-wrap gap-1">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            data-testid={`activate-${tab.id}`}
            onClick={() => setActiveTabId(tab.id)}
          >
            {tab.id}
          </button>
        ))}
        <button
          type="button"
          data-testid="append-and-activate-tab"
          onClick={() => {
            const nextIndex = tabs.length + 1;
            const nextTab: WorkspaceTab = {
              id: `tab-${nextIndex}`,
              kind: "thread",
              title: `新增会话 ${nextIndex} · 自动滚入`,
              providerId: "antigravity",
              createdAt: nextIndex,
              lastActiveAt: nextIndex,
            };
            setTabs((prev) => [...prev, nextTab]);
            setActiveTabId(nextTab.id);
          }}
        >
          append
        </button>
      </div>
    </TooltipProvider>
  );
}

function getEffectiveMaskImage(element: HTMLElement): string {
  const computed = getComputedStyle(element);
  return computed.maskImage && computed.maskImage !== "none"
    ? computed.maskImage
    : computed.webkitMaskImage || "none";
}

function parseTranslateX(transformValue: string): number | null {
  if (!transformValue || transformValue === "none") return null;
  const matrixMatch = /^matrix\(([^)]+)\)$/.exec(transformValue);
  if (matrixMatch) {
    const parts = matrixMatch[1]!.split(",").map((part) => Number.parseFloat(part.trim()));
    return Number.isFinite(parts[4]) ? parts[4]! : null;
  }
  const matrix3dMatch = /^matrix3d\(([^)]+)\)$/.exec(transformValue);
  if (matrix3dMatch) {
    const parts = matrix3dMatch[1]!.split(",").map((part) => Number.parseFloat(part.trim()));
    return Number.isFinite(parts[12]) ? parts[12]! : null;
  }
  return null;
}

function stubReducedMotion(reduced: boolean): Disposable {
  const originalMatchMedia = window.matchMedia.bind(window);
  const spy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    if (query.includes("prefers-reduced-motion")) {
      return {
        matches: reduced,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return originalMatchMedia(query);
  });
  return {
    [Symbol.dispose]() {
      spy.mockRestore();
    },
  };
}

describe("WorkspaceTabBar smooth horizontal scroll (browser)", () => {
  it("keeps + adjacent without scroll arrows or edge mask when tabs fit, and pins + with on-demand arrows and edge feathering when overflowing", async () => {
    await page.viewport(1280, 720);
    // 1. Non-overflowing: 2 tabs fit easily inside 680px.
    await using shortScreen = await render(
      <TabBarHarness initialTabs={makeTabs(2)} widthPx={680} />,
    );

    const shortViewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    );
    expect(shortViewport).not.toBeNull();

    await vi.waitFor(() => {
      expect(shortViewport!.getAttribute("data-can-scroll-left")).toBe("false");
      expect(shortViewport!.getAttribute("data-can-scroll-right")).toBe("false");
    });

    expect(getEffectiveMaskImage(shortViewport!)).toBe("none");
    const shortLeftBtn = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tabstrip-scroll-left="pane-main"]',
    )!;
    const shortRightBtn = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tabstrip-scroll-right="pane-main"]',
    )!;
    expect(shortLeftBtn.getAttribute("aria-hidden")).toBe("true");
    expect(shortRightBtn.getAttribute("aria-hidden")).toBe("true");
    expect(getComputedStyle(shortLeftBtn).visibility).toBe("hidden");
    expect(getComputedStyle(shortRightBtn).visibility).toBe("hidden");
    expect(shortScreen.getByRole("button", { name: "向左滚动标签页" }).query()).toBeNull();
    expect(shortScreen.getByRole("button", { name: "向右滚动标签页" }).query()).toBeNull();

    // `+` button stays right next to the 2nd tab (not pushed far away across empty titlebar).
    const tab2Rect = document
      .querySelector<HTMLElement>('[data-workspace-tab="tab-2"]')!
      .getBoundingClientRect();
    const shortPlusRect = document
      .querySelector<HTMLElement>('[data-workspace-new-tab-trigger="pane-main"]')!
      .getBoundingClientRect();
    expect(shortPlusRect.left - tab2Rect.right).toBeLessThan(24);
    expect(shortPlusRect.left).toBeGreaterThanOrEqual(tab2Rect.right - 1);

    // Vertical wheel does not preventDefault when non-overflowing.
    const idleWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
    });
    shortViewport!.dispatchEvent(idleWheel);
    expect(idleWheel.defaultPrevented).toBe(false);

    await shortScreen.unmount();

    // 2. Overflowing: 12 tabs inside 520px container.
    await using overflowScreen = await render(
      <TabBarHarness initialTabs={makeTabs(12)} widthPx={520} />,
    );

    const hostBar = document.querySelector<HTMLElement>('[data-workspace-tabbar="pane-main"]')!;
    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    const leftBtn = overflowScreen.getByRole("button", { name: "向左滚动标签页" });
    const rightBtn = overflowScreen.getByRole("button", { name: "向右滚动标签页" });
    const plusBtn = overflowScreen.getByRole("button", { name: "新建标签页" });

    await vi.waitFor(() => {
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth + 200);
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("false");
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });

    // At start: only right scroll button is visible; right edge is feathered, left edge stays sharp.
    const leftBtnDom = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tabstrip-scroll-left="pane-main"]',
    )!;
    const rightBtnDom = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tabstrip-scroll-right="pane-main"]',
    )!;
    expect(leftBtnDom.getAttribute("aria-hidden")).toBe("true");
    expect(overflowScreen.getByRole("button", { name: "向左滚动标签页" }).query()).toBeNull();
    await expect.element(rightBtn).toBeVisible();
    await expect.element(plusBtn).toBeVisible();

    const startMask = getEffectiveMaskImage(viewport);
    const transparentLeftPattern = /(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))\s+0(?:px)?/;
    const transparentRightPattern = /(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))\s+100%/;
    expect(startMask).toContain("linear-gradient");
    expect(startMask).not.toMatch(transparentLeftPattern);
    expect(startMask).toMatch(transparentRightPattern);

    // `+` button is pinned inside the tab bar bounds and never scrolled off-screen.
    const barRect = hostBar.getBoundingClientRect();
    const plusRect = plusBtn.element().getBoundingClientRect();
    expect(plusRect.left).toBeGreaterThanOrEqual(barRect.left);
    expect(plusRect.right).toBeLessThanOrEqual(barRect.right + 1);
    expect(plusRect.width).toBeGreaterThan(16);

    // Click right arrow -> smooth scroll advances scrollLeft and reveals left arrow + dual-side mask.
    await userEvent.click(rightBtn);
    await vi.waitFor(() => {
      expect(viewport.scrollLeft).toBeGreaterThan(100);
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("true");
    });
    await expect.element(leftBtn).toBeVisible();

    const middleMask = getEffectiveMaskImage(viewport);
    expect(middleMask).toContain("linear-gradient");
    expect(middleMask).toMatch(transparentLeftPattern);
    expect(middleMask).toMatch(transparentRightPattern);

    // Scroll all the way to the right end -> right arrow hides, left edge remains feathered, right stays sharp.
    viewport.scrollLeft = viewport.scrollWidth;
    viewport.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("true");
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("false");
    });
    await expect.element(leftBtn).toBeVisible();
    expect(rightBtnDom.getAttribute("aria-hidden")).toBe("true");
    expect(overflowScreen.getByRole("button", { name: "向右滚动标签页" }).query()).toBeNull();
    const endMask = getEffectiveMaskImage(viewport);
    expect(endMask).toMatch(transparentLeftPattern);
    expect(endMask).not.toMatch(transparentRightPattern);

    // Click left arrow -> smoothly scrolls back left and re-enables right arrow.
    const beforeLeftClick = viewport.scrollLeft;
    await userEvent.click(leftBtn);
    await vi.waitFor(() => {
      expect(viewport.scrollLeft).toBeLessThan(beforeLeftClick - 80);
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });
    await expect.element(rightBtn).toBeVisible();
  });

  it("converts vertical mouse wheel into kinetic smooth horizontal scrolling while passing horizontal trackpad gestures through", async () => {
    await page.viewport(1280, 720);
    using _reducedMotion = stubReducedMotion(false);
    await using _screen = await render(<TabBarHarness initialTabs={makeTabs(12)} widthPx={520} />);

    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });

    // Rapid consecutive vertical wheel ticks accumulate smoothly via rAF inertia.
    const tick1 = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
      deltaX: 0,
    });
    const tick2 = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
      deltaX: 0,
    });
    viewport.dispatchEvent(tick1);
    viewport.dispatchEvent(tick2);

    expect(tick1.defaultPrevented).toBe(true);
    expect(tick2.defaultPrevented).toBe(true);

    await vi.waitFor(() => {
      expect(viewport.scrollLeft).toBeGreaterThanOrEqual(235);
      expect(viewport.scrollLeft).toBeLessThanOrEqual(245);
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("true");
    });

    // Horizontal trackpad gesture (|deltaX| >= |deltaY|) is NOT intercepted.
    const trackpadEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: 90,
      deltaY: 12,
    });
    viewport.dispatchEvent(trackpadEvent);
    expect(trackpadEvent.defaultPrevented).toBe(false);
  });

  it("auto-scrolls far-away active or newly appended tabs into the clear safe viewport and slides the GPU active indicator", async () => {
    await page.viewport(1280, 720);
    using _reducedMotion = stubReducedMotion(false);
    await using screen = await render(<TabBarHarness initialTabs={makeTabs(12)} widthPx={520} />);

    const hostBar = document.querySelector<HTMLElement>('[data-workspace-tabbar="pane-main"]')!;
    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    const indicator = document.querySelector<HTMLElement>(
      '[data-workspace-active-indicator="pane-main"]',
    )!;
    expect(indicator).not.toBeNull();

    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
      expect(indicator.getAttribute("data-visible")).toBe("true");
    });

    const initialIndicatorX = parseTranslateX(getComputedStyle(indicator).transform);
    expect(initialIndicatorX).not.toBeNull();

    // Activate far-right tab-11 -> smoothly brings it completely inside the viewport with edge clearance.
    await userEvent.click(screen.getByTestId("activate-tab-11"));
    const tab11 = document.querySelector<HTMLElement>('[data-workspace-tab="tab-11"]')!;

    await vi.waitFor(() => {
      const vpRect = viewport.getBoundingClientRect();
      const t11Rect = tab11.getBoundingClientRect();
      expect(t11Rect.left).toBeGreaterThanOrEqual(vpRect.left + 20);
      expect(t11Rect.right).toBeLessThanOrEqual(vpRect.right - 20);
    });

    // Sliding GPU indicator moved to tab-11's offsetLeft + 8.
    await vi.waitFor(() => {
      const movedX = parseTranslateX(getComputedStyle(indicator).transform);
      expect(movedX).not.toBeNull();
      expect(Math.abs(movedX! - (tab11.offsetLeft + 8))).toBeLessThanOrEqual(2);
    });

    // Append new tab-13 and activate it -> auto-scrolls to end so tab-13 and `+` are both cleanly visible.
    await userEvent.click(screen.getByTestId("append-and-activate-tab"));
    await vi.waitFor(() => {
      const tab13 = document.querySelector<HTMLElement>('[data-workspace-tab="tab-13"]');
      expect(tab13).not.toBeNull();
      const vpRect = viewport.getBoundingClientRect();
      const t13Rect = tab13!.getBoundingClientRect();
      expect(t13Rect.left).toBeGreaterThanOrEqual(vpRect.left);
      expect(t13Rect.right).toBeLessThanOrEqual(vpRect.right + 1);
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("false");
    });

    const plusRect = screen
      .getByRole("button", { name: "新建标签页" })
      .element()
      .getBoundingClientRect();
    const barRect = hostBar.getBoundingClientRect();
    expect(plusRect.right).toBeLessThanOrEqual(barRect.right + 1);

    // Switch back to tab-1 -> scrolls back to 0 so left edge becomes crisp again.
    await userEvent.click(screen.getByTestId("activate-tab-1"));
    await vi.waitFor(() => {
      expect(viewport.scrollLeft).toBeLessThanOrEqual(1);
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("false");
    });
  });

  it("respects prefers-reduced-motion: reduce with synchronous wheel scroll, non-animated reveal, and motion-reduce utility guards", async () => {
    await page.viewport(1280, 720);
    using _reducedMotion = stubReducedMotion(true);
    await using screen = await render(<TabBarHarness initialTabs={makeTabs(12)} widthPx={520} />);

    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    const indicator = document.querySelector<HTMLElement>(
      '[data-workspace-active-indicator="pane-main"]',
    )!;

    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });

    const rightBtn = screen.getByRole("button", { name: "向右滚动标签页" });
    await expect.element(rightBtn).toBeVisible();
    const rightBtnEl = rightBtn.element();

    // Motion-reduce transition guard classes are present on indicator and scroll controls.
    expect(indicator.className).toContain("motion-reduce:transition-none");
    expect(rightBtnEl.className).toContain("motion-reduce:transition-none");

    // Vertical wheel applies scrollLeft immediately synchronously with zero rAF inertia lag.
    const wheelEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 160,
      deltaX: 0,
    });
    viewport.dispatchEvent(wheelEvent);
    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(Math.round(viewport.scrollLeft)).toBe(160);

    // Clicking scroll button uses behavior: "auto" (instant step) under reduced motion.
    const scrollBySpy = vi.spyOn(viewport, "scrollBy");
    await userEvent.click(screen.getByRole("button", { name: "向右滚动标签页" }));
    expect(scrollBySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        behavior: "auto",
      }),
    );

    // Activating far-off tab-12 reveals it without smooth scroll animation.
    const scrollToSpy = vi.spyOn(viewport, "scrollTo");
    await userEvent.click(screen.getByTestId("activate-tab-12"));
    await vi.waitFor(() => {
      const tab12 = document.querySelector<HTMLElement>('[data-workspace-tab="tab-12"]')!;
      const vpRect = viewport.getBoundingClientRect();
      const t12Rect = tab12.getBoundingClientRect();
      expect(t12Rect.right).toBeLessThanOrEqual(vpRect.right + 1);
    });
    const scrollToCalls: ReadonlyArray<ReadonlyArray<unknown>> = scrollToSpy.mock.calls;
    for (const [arg] of scrollToCalls) {
      if (typeof arg === "object" && arg !== null && "behavior" in arg) {
        expect((arg as ScrollToOptions).behavior).not.toBe("smooth");
      }
    }
  });

  it("preserves middle-click close, drag-region no-drag safety, and zero nested backdrop-filter in liquid glass / split focus states", async () => {
    await page.viewport(1280, 720);
    const hadDark = document.documentElement.classList.contains("dark");
    const prevGlass = document.documentElement.getAttribute("data-pmx-glass");
    document.documentElement.classList.add("dark");
    document.documentElement.setAttribute("data-pmx-glass", "1");
    using _restoreTheme = {
      [Symbol.dispose]() {
        if (!hadDark) document.documentElement.classList.remove("dark");
        if (prevGlass === null) document.documentElement.removeAttribute("data-pmx-glass");
        else document.documentElement.setAttribute("data-pmx-glass", prevGlass);
      },
    };
    const onCloseTab = vi.fn();

    await using focusedScreen = await render(
      <TabBarHarness
        initialTabs={makeTabs(10)}
        widthPx={520}
        isFocused
        paneCount={2}
        onCloseTab={onCloseTab}
      />,
    );

    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });

    // Scroll into the middle so both left and right scroll buttons are visible simultaneously.
    viewport.scrollLeft = 180;
    viewport.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("true");
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });

    const leftBtn = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tabstrip-scroll-left="pane-main"]',
    )!;
    const rightBtn = document.querySelector<HTMLButtonElement>(
      '[data-workspace-tabstrip-scroll-right="pane-main"]',
    )!;
    const activeTab = document.querySelector<HTMLElement>(
      '[data-workspace-tab="tab-1"][data-active="true"]',
    )!;

    expect(leftBtn.className).toContain("[-webkit-app-region:no-drag]");
    expect(rightBtn.className).toContain("[-webkit-app-region:no-drag]");

    // Zero nested backdrop-filter inside shellFrame under Liquid Glass mode.
    expect(getComputedStyle(leftBtn).backdropFilter).toBe("none");
    expect(getComputedStyle(rightBtn).backdropFilter).toBe("none");
    expect(getComputedStyle(activeTab).backdropFilter).toBe("none");

    activeTab.dispatchEvent(
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(onCloseTab).toHaveBeenCalledWith("pane-main", "tab-1");

    await focusedScreen.unmount();

    // Unfocused split pane in light liquid glass also enforces zero nested backdrop-filter.
    document.documentElement.classList.remove("dark");
    await using _unfocusedScreen = await render(
      <TabBarHarness initialTabs={makeTabs(10)} widthPx={520} isFocused={false} paneCount={2} />,
    );
    const unfocusedActiveTab = document.querySelector<HTMLElement>(
      '[data-workspace-tab="tab-1"][data-active="true"]',
    )!;
    expect(getComputedStyle(unfocusedActiveTab).backdropFilter).toBe("none");
  });
});
