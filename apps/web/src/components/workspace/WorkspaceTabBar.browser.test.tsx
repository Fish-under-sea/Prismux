import "../../index.css";

import { Atom } from "effect/reactivity";
import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { useState } from "react";
import { flushSync } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry.js";
import { clearEnvironmentOwnedData } from "../../connection/environmentCleanup.js";
import { registerAllEnvironmentDataCleaners } from "../../connection/registerEnvironmentCleaners.js";
import { TooltipProvider } from "../ui/tooltip";
import { WorkspaceTabBar } from "./WorkspaceTabBar";
import {
  DEFAULT_PRIMARY_PANE_ID,
  useWorkspaceTabsStore,
  type WorkspaceTab,
} from "./workspaceTabsStore";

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
    quickLaunchAtom: Atom.make({ historyThreads: [], agents: [] }),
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
  it("触屏按下或键盘聚焦时预热目标会话，重复操作复用订阅", async () => {
    const environmentId = EnvironmentId.make("tab-bar");
    const tabs = makeTabs(3).map((tab) => ({
      ...tab,
      environmentId,
      threadId: ThreadId.make(tab.id),
    }));
    await using screen = await render(<TabBarHarness initialTabs={tabs} />);
    registerAllEnvironmentDataCleaners();
    using mount = vi.spyOn(appAtomRegistry, "mount").mockReturnValue(() => {});
    try {
      const second = screen.container.querySelector<HTMLElement>('[data-workspace-tab="tab-2"]')!;
      const third = screen.container.querySelector<HTMLElement>('[data-workspace-tab="tab-3"]')!;
      second.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }),
      );
      expect(mount).toHaveBeenCalledTimes(1);
      second.focus();
      expect(mount).toHaveBeenCalledTimes(1);
      third.focus();
      expect(mount).toHaveBeenCalledTimes(2);
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(third.dataset.active).toBe("true"));
    } finally {
      await clearEnvironmentOwnedData(environmentId);
    }
  });

  it("切换标签触发的连续横向滚动只更新边界，不逐次读取整个标签栏的布局", async () => {
    await using screen = await render(<TabBarHarness initialTabs={makeTabs(12)} widthPx={520} />);
    const viewport = screen.container.querySelector<HTMLElement>(
      "[data-workspace-tabstrip-viewport]",
    )!;
    await vi.waitFor(() => expect(viewport.dataset.canScrollRight).toBe("true"));
    const max = viewport.scrollWidth - viewport.clientWidth;
    using geometry = vi.spyOn(viewport, "getBoundingClientRect");
    using width = vi.spyOn(viewport, "scrollWidth", "get");
    using offset = vi.spyOn(viewport, "scrollLeft", "get");
    for (const x of [1, 2, 10, 60, max]) {
      viewport.scrollLeft = x;
      viewport.dispatchEvent(new Event("scroll"));
    }
    expect(geometry).not.toHaveBeenCalled();
    expect(width).not.toHaveBeenCalled();
    expect(offset).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(viewport.dataset.canScrollLeft).toBe("true");
      expect(viewport.dataset.canScrollRight).toBe("false");
    });
    viewport.scrollLeft = 2;
    await vi.waitFor(() => {
      expect(viewport.dataset.canScrollLeft).toBe("false");
      expect(viewport.dataset.canScrollRight).toBe("true");
    });
  });

  it("激活另一个标签时，在浏览器完成布局后再定位指示条", async () => {
    await using screen = await render(<TabBarHarness initialTabs={makeTabs(4)} />);
    const viewport = screen.container.querySelector<HTMLElement>(
      "[data-workspace-tabstrip-viewport]",
    )!;
    const next = screen.container.querySelector<HTMLElement>('[data-workspace-tab="tab-2"]')!;
    const activate = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="activate-tab-2"]',
    )!;
    using geometry = vi.spyOn(viewport, "getBoundingClientRect");
    using width = vi.spyOn(viewport, "scrollWidth", "get");
    flushSync(() => activate.click());
    expect(next.dataset.active).toBe("true");
    expect(geometry).not.toHaveBeenCalled();
    expect(width).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(geometry).toHaveBeenCalled());
  });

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

function StoreBackedTabBarHarness(props: {
  readonly widthPx?: number;
  readonly onHostDoubleClick?: () => void;
}) {
  const layout = useWorkspaceTabsStore((state) => state.layout);
  const panes = useWorkspaceTabsStore((state) => state.panes);
  const tabs = useWorkspaceTabsStore((state) => state.tabs);
  const tabGroups = useWorkspaceTabsStore((state) => state.tabGroups);
  const focusedPaneId = useWorkspaceTabsStore((state) => state.focusedPaneId);
  const paneIds = Object.keys(panes);
  const pane = panes[DEFAULT_PRIMARY_PANE_ID] ?? panes[paneIds[0]!]!;
  const paneTabs = pane.tabIds.map((id) => tabs[id]).filter((t): t is WorkspaceTab => Boolean(t));

  return (
    <TooltipProvider>
      <div
        data-testid="store-tabbar-host"
        style={{ width: `${props.widthPx ?? 640}px` }}
        onDoubleClick={props.onHostDoubleClick}
        className="overflow-hidden border border-border bg-sidebar"
      >
        <WorkspaceTabBar
          pane={pane}
          tabs={paneTabs}
          tabGroups={tabGroups}
          isFocused={focusedPaneId === pane.id}
          paneCount={paneIds.length}
          otherPaneIds={paneIds.filter((id) => id !== pane.id)}
          touchesTopEdge
          touchesLeftEdge
          touchesRightEdge
          newTabPopover={makeNewTabPopover()}
          onActivateTab={(pId, tabId) => useWorkspaceTabsStore.getState().activateTab(pId, tabId)}
          onCloseTab={(pId, tabId) => useWorkspaceTabsStore.getState().closeTab(tabId, pId)}
          onSplitPane={(pId, dir) => useWorkspaceTabsStore.getState().splitPane(pId, dir)}
          onMoveTabToNewSplit={(tId, fromId, dir) =>
            useWorkspaceTabsStore.getState().moveTabToNewSplit(tId, fromId, dir)
          }
          onClosePane={(pId) => useWorkspaceTabsStore.getState().closePane(pId)}
          onMoveTabToPane={(tId, fromId, toId, idx) =>
            useWorkspaceTabsStore.getState().moveTabToPane(tId, fromId, toId, idx)
          }
          onReorderTab={(pId, tabId, targetIndex) =>
            useWorkspaceTabsStore.getState().reorderTab(pId, tabId, targetIndex)
          }
          onDropItemIntoPane={(payload, targetPaneId, zone) =>
            useWorkspaceTabsStore.getState().dropItemIntoPane(payload, targetPaneId, zone)
          }
          onCreateTabGroup={(pId, tabIds, options) =>
            useWorkspaceTabsStore.getState().createTabGroup(pId, tabIds, options)
          }
          onUpdateTabGroup={(gId, patch) =>
            useWorkspaceTabsStore.getState().updateTabGroup(gId, patch)
          }
          onToggleTabGroupCollapsed={(gId) =>
            useWorkspaceTabsStore.getState().toggleTabGroupCollapsed(gId)
          }
          onAddTabToGroup={(tId, gId, insertIndex) =>
            useWorkspaceTabsStore.getState().addTabToGroup(tId, gId, insertIndex)
          }
          onRemoveTabFromGroup={(tId) => useWorkspaceTabsStore.getState().removeTabFromGroup(tId)}
          onUngroupTabGroup={(gId) => useWorkspaceTabsStore.getState().ungroupTabGroup(gId)}
          onCloseTabGroup={(gId) => useWorkspaceTabsStore.getState().closeTabGroup(gId)}
          onReorderTabGroup={(pId, gId, targetIndex) =>
            useWorkspaceTabsStore.getState().reorderTabGroup(pId, gId, targetIndex)
          }
          onMoveTabGroupToPane={(gId, fromId, toId, insertIndex) =>
            useWorkspaceTabsStore.getState().moveTabGroupToPane(gId, fromId, toId, insertIndex)
          }
          onOpenTabInGroup={(gId, pId) =>
            useWorkspaceTabsStore.getState().openTabInGroup(
              gId,
              {
                kind: "terminal",
                title: "组内终端",
                reuseExisting: false,
              },
              pId,
            )
          }
        />
      </div>
      <div data-testid="layout-type" data-value={layout.type} data-pane-count={paneIds.length} />
    </TooltipProvider>
  );
}

function seedStoreTabs(count: number): string[] {
  const store = useWorkspaceTabsStore.getState();
  store.resetWorkspace();
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(
      store.openTab({
        kind: "thread",
        title: `标签 ${i + 1}`,
        providerId: i % 2 === 0 ? "codex" : "claudeAgent",
        reuseExisting: false,
      }),
    );
  }
  store.activateTab(DEFAULT_PRIMARY_PANE_ID, ids[0]!);
  return ids;
}

function parseRgb(color: string): [number, number, number] {
  const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(color);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function contrastFromComputed(fg: string, bg: string): number {
  const lum = (rgb: [number, number, number]) => {
    const ch = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
  };
  const l1 = lum(parseRgb(fg));
  const l2 = lum(parseRgb(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("WorkspaceTabBar browser-grade tab groups & drag-drop (browser)", () => {
  it("supports zero-delay left-click expand/collapse, anti-bounce double-click without titlebar bubble, unified right-click/keyboard manage popover, and zero chevron or false overflow arrow", async () => {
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

    const [t1, t2, t3] = seedStoreTabs(3);
    const groupId = useWorkspaceTabsStore
      .getState()
      .createTabGroup(DEFAULT_PRIMARY_PANE_ID, [t1!, t2!], {
        title: "前端组",
        color: "blue",
      })!;

    const onTabBarDblClick = vi.fn();
    await using screen = await render(
      <StoreBackedTabBarHarness widthPx={720} onHostDoubleClick={onTabBarDblClick} />,
    );

    // 1. Expanded group renders badge, continuous top color line, and WCAG >= 4.5:1 capsule contrast with zero nested blur
    const badge = document.querySelector<HTMLButtonElement>(
      `[data-workspace-tab-group-badge="${groupId}"]`,
    )!;
    const topLine = document.querySelector<HTMLElement>(
      `[data-workspace-tab-group-line="${groupId}"]`,
    )!;
    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    const indicator = document.querySelector<HTMLElement>(
      '[data-workspace-active-indicator="pane-main"]',
    )!;
    expect(badge).not.toBeNull();
    expect(topLine).not.toBeNull();
    expect(badge.getAttribute("data-collapsed")).toBe("false");
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(badge.textContent).toContain("前端组");
    expect(getComputedStyle(badge).backdropFilter).toBe("none");
    expect(badge.className).toContain("[-webkit-app-region:no-drag]");
    // Active indicator is isolated inside an overflow-hidden clipping layer so shrinking never widens scrollWidth.
    expect(indicator.parentElement?.className).toContain("overflow-hidden");

    const badgeStyle = getComputedStyle(badge);
    expect(
      contrastFromComputed(badgeStyle.color, badgeStyle.backgroundColor),
    ).toBeGreaterThanOrEqual(4.5);

    const groupWrapperRect = document
      .querySelector<HTMLElement>(`[data-workspace-tab-group="${groupId}"]`)!
      .getBoundingClientRect();
    const topLineRect = topLine.getBoundingClientRect();
    expect(topLineRect.width).toBeGreaterThan(groupWrapperRect.width - 16);

    // 2. Left-click expanded badge collapses group -> pill retains active dot & count, has NO trailing chevron, and NEVER triggers false `>` overflow button
    useWorkspaceTabsStore.getState().activateTab(DEFAULT_PRIMARY_PANE_ID, t2!);
    await userEvent.click(badge);
    const collapsedBtn = await vi.waitFor(() => {
      const collapsedBadge = document.querySelector<HTMLButtonElement>(
        `[data-workspace-tab-group-badge="${groupId}"]`,
      );
      expect(collapsedBadge?.getAttribute("data-collapsed")).toBe("true");
      expect(collapsedBadge?.getAttribute("aria-expanded")).toBe("false");
      expect(collapsedBadge?.getAttribute("data-has-active-tab")).toBe("true");
      expect(collapsedBadge?.textContent).toContain("· 2");
      expect(document.querySelector(`[data-workspace-tab="${t1}"]`)).toBeNull();
      expect(document.querySelector(`[data-workspace-tab="${t3}"]`)).not.toBeNull();
      expect(
        document.querySelector(`[data-workspace-tab-group-active-dot="${groupId}"]`),
      ).not.toBeNull();
      return collapsedBadge!;
    });
    // Zero chevron icon inside collapsed capsule (only stacked tab preview icons exist inside the icon stack)
    expect(collapsedBtn.querySelector("svg.lucide-chevron-down")).toBeNull();
    // Zero false overflow arrow after collapsing from rightmost grouped tab
    await vi.waitFor(() => {
      expect(viewport.getAttribute("data-can-scroll-left")).toBe("false");
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("false");
      const rightBtn = document.querySelector<HTMLButtonElement>(
        '[data-workspace-tabstrip-scroll-right="pane-main"]',
      )!;
      expect(rightBtn.getAttribute("aria-hidden")).toBe("true");
    });

    // 3. Right-click collapsed capsule opens unified vertical-stripe Popover portaled to document.body
    collapsedBtn.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: collapsedBtn.getBoundingClientRect().left + 12,
        clientY: collapsedBtn.getBoundingClientRect().top + 10,
      }),
    );

    const popover = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-popover="${groupId}"]`,
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(document.querySelector(`[data-workspace-tabbar="pane-main"]`)!.contains(popover)).toBe(
      false,
    );
    const stripe = document.querySelector<HTMLElement>(
      `[data-workspace-tab-group-popover-stripe="${groupId}"]`,
    )!;
    expect(stripe).not.toBeNull();
    expect(stripe.getBoundingClientRect().height).toBeGreaterThan(80);
    // Unified panel has inline title input + 8 colors + member list + bottom actions (with "展开分组" & "关闭整组")
    expect(
      document.querySelector(`[data-workspace-tab-group-title-input="${groupId}"]`),
    ).not.toBeNull();
    expect(document.querySelectorAll("[data-workspace-tab-group-color-option]").length).toBe(8);
    expect(
      document.querySelector('[data-workspace-tab-group-action="toggle-collapse"]')?.textContent,
    ).toContain("展开分组");
    expect(
      document.querySelector('[data-workspace-tab-group-action="close-group"]'),
    ).not.toBeNull();

    // Inline rename & change color to emerald directly in unified popover
    const titleInput = document.querySelector<HTMLInputElement>(
      `[data-workspace-tab-group-title-input="${groupId}"]`,
    )!;
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "核心发布组");
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-workspace-tab-group-color-option="emerald"]')!,
    );
    await vi.waitFor(() => {
      expect(collapsedBtn.textContent).toContain("核心发布组");
      expect(collapsedBtn.getAttribute("data-group-color")).toBe("emerald");
    });

    // Activate t1 inside unified popover (also closes popover)
    const rowT1 = document.querySelector<HTMLElement>(
      `[data-workspace-tab-group-popover-tab="${t1}"] button`,
    )!;
    await userEvent.click(rowT1);
    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]?.activeTabId).toBe(t1);
      expect(document.querySelector(`[data-workspace-tab-group-popover="${groupId}"]`)).toBeNull();
    });

    // Re-open unified popover via Shift+F10 keyboard shortcut and add new tab in group, then close it via row ×
    collapsedBtn.focus();
    collapsedBtn.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector(`[data-workspace-tab-group-popover="${groupId}"]`),
      ).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-workspace-tab-group-action="new-tab"]')!,
    );
    await vi.waitFor(() => {
      expect(collapsedBtn.textContent).toContain("· 3");
    });

    const addedTabId = useWorkspaceTabsStore
      .getState()
      .panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds.find((id) => id !== t1 && id !== t2 && id !== t3)!;
    collapsedBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(
        document.querySelector(`[data-workspace-tab-group-popover-close-tab="${addedTabId}"]`),
      ).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-popover-close-tab="${addedTabId}"]`,
      )!,
    );
    await vi.waitFor(() => {
      expect(collapsedBtn.textContent).toContain("· 2");
    });

    // Dismiss popover before testing click / double-click expand & collapse
    await userEvent.click(screen.getByTestId("store-tabbar-host"), { position: { x: 2, y: 2 } });
    await vi.waitFor(() => {
      expect(document.querySelector(`[data-workspace-tab-group-popover="${groupId}"]`)).toBeNull();
    });

    // 4. Left-click collapsed pill immediately expands the group (no popover opens!)
    await userEvent.click(collapsedBtn);
    await vi.waitFor(() => {
      const expanded = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-badge="${groupId}"]`,
      );
      expect(expanded?.getAttribute("data-collapsed")).toBe("false");
      expect(document.querySelector(`[data-workspace-tab="${t1}"]`)).not.toBeNull();
      expect(document.querySelector(`[data-workspace-tab-group-popover="${groupId}"]`)).toBeNull();
    });

    // 5. Real double-click on expanded badge stably collapses without bouncing back OR bubbling dblclick to host titlebar
    onTabBarDblClick.mockClear();
    const expandedBadgeForDbl = document.querySelector<HTMLButtonElement>(
      `[data-workspace-tab-group-badge="${groupId}"]`,
    )!;
    await userEvent.dblClick(expandedBadgeForDbl);
    await vi.waitFor(() => {
      const current = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-badge="${groupId}"]`,
      );
      expect(current?.getAttribute("data-collapsed")).toBe("true");
      expect(document.querySelector(`[data-workspace-tab="${t1}"]`)).toBeNull();
    });
    expect(onTabBarDblClick).not.toHaveBeenCalled();

    // 6. Real double-click on collapsed pill stably expands without bouncing back OR bubbling dblclick
    const collapsedForDbl = document.querySelector<HTMLButtonElement>(
      `[data-workspace-tab-group-badge="${groupId}"]`,
    )!;
    await userEvent.dblClick(collapsedForDbl);
    await vi.waitFor(() => {
      const current = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-badge="${groupId}"]`,
      );
      expect(current?.getAttribute("data-collapsed")).toBe("false");
      expect(document.querySelector(`[data-workspace-tab="${t1}"]`)).not.toBeNull();
    });
    expect(onTabBarDblClick).not.toHaveBeenCalled();

    // 7. Synthetic bare dblclick after 350ms cooldown still collapses cleanly
    using _advanceNow = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
    const expandedForBareDbl = document.querySelector<HTMLButtonElement>(
      `[data-workspace-tab-group-badge="${groupId}"]`,
    )!;
    const bareDblEvent = new MouseEvent("dblclick", { bubbles: true, cancelable: true });
    expandedForBareDbl.dispatchEvent(bareDblEvent);
    expect(bareDblEvent.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      const current = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-badge="${groupId}"]`,
      );
      expect(current?.getAttribute("data-collapsed")).toBe("true");
    });
    expect(onTabBarDblClick).not.toHaveBeenCalled();
  });

  it("supports real drag-and-drop 3-state intent (group merge, before/after reorder, badge drop, group badge drag) and triggers overflow scroll with many tabs", async () => {
    await page.viewport(1280, 720);
    const tabIds = seedStoreTabs(14);
    const [t1, t2, t3, t4, t5] = tabIds;

    await using _screen = await render(<StoreBackedTabBarHarness widthPx={520} />);

    // 1. Overflow horizontal scroll automatically activates with 14 tabs
    const viewport = document.querySelector<HTMLDivElement>(
      '[data-workspace-tabstrip-viewport="pane-main"]',
    )!;
    await vi.waitFor(() => {
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth + 200);
      expect(viewport.getAttribute("data-can-scroll-right")).toBe("true");
    });

    // 2. Drag t2 onto center 50% of t1 -> shows data-drop-intent="group" and merges [t1, t2] into a new group
    const elT1 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t1}"]`)!;
    const elT2 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t2}"]`)!;
    const dtMerge = new DataTransfer();
    const t1Rect = elT1.getBoundingClientRect();
    const centerX = t1Rect.left + t1Rect.width * 0.5;
    const centerY = t1Rect.top + t1Rect.height * 0.5;

    elT2.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dtMerge }),
    );
    elT1.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: centerX,
        clientY: centerY,
        dataTransfer: dtMerge,
      }),
    );
    await vi.waitFor(() => {
      expect(elT1.getAttribute("data-drop-intent")).toBe("group");
    });
    elT1.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: centerX,
        clientY: centerY,
        dataTransfer: dtMerge,
      }),
    );
    elT2.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dtMerge }),
    );

    let createdGroupId = "";
    await vi.waitFor(() => {
      const groupIds = Object.keys(useWorkspaceTabsStore.getState().tabGroups);
      expect(groupIds).toHaveLength(1);
      createdGroupId = groupIds[0]!;
      expect(useWorkspaceTabsStore.getState().tabs[t1!]?.groupId).toBe(createdGroupId);
      expect(useWorkspaceTabsStore.getState().tabs[t2!]?.groupId).toBe(createdGroupId);
    });

    // 3. Drag t3 directly onto the group badge -> t3 joins the group
    const badgeEl = document.querySelector<HTMLElement>(
      `[data-workspace-tab-group-badge="${createdGroupId}"]`,
    )!;
    const elT3 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t3}"]`)!;
    const badgeRect = badgeEl.getBoundingClientRect();
    const dtBadge = new DataTransfer();
    elT3.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dtBadge }),
    );
    badgeEl.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: badgeRect.left + badgeRect.width / 2,
        clientY: badgeRect.top + badgeRect.height / 2,
        dataTransfer: dtBadge,
      }),
    );
    badgeEl.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: badgeRect.left + badgeRect.width / 2,
        clientY: badgeRect.top + badgeRect.height / 2,
        dataTransfer: dtBadge,
      }),
    );
    elT3.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dtBadge }),
    );

    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().tabs[t3!]?.groupId).toBe(createdGroupId);
    });

    // 4. Drag t4 onto right 90% of t5 -> shows data-drop-intent="after" + drop-line and moves t4 after t5
    const elT4 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t4}"]`)!;
    const elT5 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t5}"]`)!;
    const t5Rect = elT5.getBoundingClientRect();
    const dtAfter = new DataTransfer();
    elT4.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dtAfter }),
    );
    elT5.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: t5Rect.left + t5Rect.width * 0.9,
        clientY: t5Rect.top + t5Rect.height * 0.5,
        dataTransfer: dtAfter,
      }),
    );
    await vi.waitFor(() => {
      expect(elT5.getAttribute("data-drop-intent")).toBe("after");
      expect(document.querySelector('[data-workspace-tab-drop-line="after"]')).not.toBeNull();
    });
    elT5.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: t5Rect.left + t5Rect.width * 0.9,
        clientY: t5Rect.top + t5Rect.height * 0.5,
        dataTransfer: dtAfter,
      }),
    );
    elT4.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dtAfter }),
    );

    await vi.waitFor(() => {
      const order = useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds;
      expect(order.indexOf(t4!)).toBeGreaterThan(order.indexOf(t5!));
    });

    // 5. Drag the group badge onto right edge of t5 -> entire group [t1, t2, t3] moves together after t5
    const latestBadge = document.querySelector<HTMLElement>(
      `[data-workspace-tab-group-badge="${createdGroupId}"]`,
    )!;
    const latestT5 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t5}"]`)!;
    const latestT5Rect = latestT5.getBoundingClientRect();
    const dtGroupMove = new DataTransfer();
    latestBadge.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dtGroupMove }),
    );
    latestT5.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: latestT5Rect.left + latestT5Rect.width * 0.9,
        clientY: latestT5Rect.top + latestT5Rect.height * 0.5,
        dataTransfer: dtGroupMove,
      }),
    );
    latestT5.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: latestT5Rect.left + latestT5Rect.width * 0.9,
        clientY: latestT5Rect.top + latestT5Rect.height * 0.5,
        dataTransfer: dtGroupMove,
      }),
    );
    latestBadge.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dtGroupMove }),
    );

    await vi.waitFor(() => {
      const order = useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds;
      expect(order.indexOf(t1!)).toBeGreaterThan(order.indexOf(t5!));
      expect(order.indexOf(t2!)).toBe(order.indexOf(t1!) + 1);
      expect(order.indexOf(t3!)).toBe(order.indexOf(t2!) + 1);
    });

    // 6. Dragging near the right 36px edge of overflowing viewport triggers smooth rAF horizontal auto-scroll
    viewport.scrollLeft = 0;
    const vpRect = viewport.getBoundingClientRect();
    const dtEdgeScroll = new DataTransfer();
    elT4.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dtEdgeScroll }),
    );
    viewport.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: vpRect.right - 8,
        clientY: vpRect.top + vpRect.height / 2,
        dataTransfer: dtEdgeScroll,
      }),
    );
    await vi.waitFor(() => {
      expect(viewport.scrollLeft).toBeGreaterThan(10);
    });
    elT4.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dtEdgeScroll }),
    );

    // 7. Drag t4 onto left 10% of t5 -> shows data-drop-intent="before" + drop-line and moves t4 before t5
    const t5ForBefore = document.querySelector<HTMLElement>(`[data-workspace-tab="${t5}"]`)!;
    const t5BeforeRect = t5ForBefore.getBoundingClientRect();
    const dtBefore = new DataTransfer();
    elT4.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dtBefore }),
    );
    t5ForBefore.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: t5BeforeRect.left + t5BeforeRect.width * 0.1,
        clientY: t5BeforeRect.top + t5BeforeRect.height * 0.5,
        dataTransfer: dtBefore,
      }),
    );
    await vi.waitFor(() => {
      expect(t5ForBefore.getAttribute("data-drop-intent")).toBe("before");
      expect(document.querySelector('[data-workspace-tab-drop-line="before"]')).not.toBeNull();
    });
    t5ForBefore.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: t5BeforeRect.left + t5BeforeRect.width * 0.1,
        clientY: t5BeforeRect.top + t5BeforeRect.height * 0.5,
        dataTransfer: dtBefore,
      }),
    );
    elT4.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dtBefore }),
    );
    await vi.waitFor(() => {
      const order = useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]!.tabIds;
      expect(order.indexOf(t4!)).toBeLessThan(order.indexOf(t5!));
    });
  });

  it("opens tab context menu & badge edit popover via Portal, prevents click-through, supports split/group actions, and enforces no-drag safety", async () => {
    await page.viewport(1280, 720);
    const [t1, t2, t3] = seedStoreTabs(3);

    await using _screen = await render(<StoreBackedTabBarHarness widthPx={720} />);

    // 1. Right-click t2 -> opens context menu via Portal without activating t2 (t1 remains active!)
    const elT2 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t2}"]`)!;
    const t2Rect = elT2.getBoundingClientRect();
    elT2.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: t2Rect.left + 20,
        clientY: t2Rect.top + 10,
      }),
    );

    const contextMenu = await vi.waitFor(() => {
      const menu = document.querySelector<HTMLElement>(`[data-workspace-tab-context-menu="${t2}"]`);
      expect(menu).not.toBeNull();
      return menu!;
    });
    expect(
      document.querySelector(`[data-workspace-tabbar="pane-main"]`)!.contains(contextMenu),
    ).toBe(false);
    expect(useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]?.activeTabId).toBe(t1);

    // Click "添加到新建组" -> t2 becomes grouped without activating t2
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-workspace-tab-menu-action="new-group"]')!,
    );
    let createdGroupId = "";
    await vi.waitFor(() => {
      const gid = useWorkspaceTabsStore.getState().tabs[t2!]?.groupId;
      expect(gid).toBeTruthy();
      createdGroupId = gid!;
      expect(useWorkspaceTabsStore.getState().panes[DEFAULT_PRIMARY_PANE_ID]?.activeTabId).toBe(t1);
    });

    // Right-click t1 -> hover "添加到现有组" and add t1 into t2's group, then remove t1 via "移出分组"
    const elT1 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t1}"]`)!;
    elT1.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: elT1.getBoundingClientRect().left + 12,
        clientY: elT1.getBoundingClientRect().top + 10,
      }),
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-workspace-tab-menu-action="add-to-existing-group"]'),
      ).not.toBeNull();
    });
    await userEvent.hover(
      document.querySelector<HTMLElement>(
        '[data-workspace-tab-menu-action="add-to-existing-group"]',
      )!,
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector(`[data-workspace-tab-menu-add-to-group="${createdGroupId}"]`),
      ).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector<HTMLElement>(
        `[data-workspace-tab-menu-add-to-group="${createdGroupId}"]`,
      )!,
    );
    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().tabs[t1!]?.groupId).toBe(createdGroupId);
    });

    const elT1Grouped = document.querySelector<HTMLElement>(`[data-workspace-tab="${t1}"]`)!;
    elT1Grouped.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: elT1Grouped.getBoundingClientRect().left + 12,
        clientY: elT1Grouped.getBoundingClientRect().top + 10,
      }),
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-workspace-tab-menu-action="remove-from-group"]'),
      ).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-workspace-tab-menu-action="remove-from-group"]')!,
    );
    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().tabs[t1!]?.groupId).toBeUndefined();
    });

    // 2. Right-click expanded group badge -> opens unified manage popover (with member list & "收起分组") and verifies `取消分组`
    const groupBadge = document.querySelector<HTMLElement>(
      `[data-workspace-tab-group-badge="${createdGroupId}"]`,
    )!;
    expect(groupBadge.className).toContain("[-webkit-app-region:no-drag]");
    groupBadge.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: groupBadge.getBoundingClientRect().left + 8,
        clientY: groupBadge.getBoundingClientRect().top + 8,
      }),
    );

    await vi.waitFor(() => {
      expect(
        document.querySelector(`[data-workspace-tab-group-popover="${createdGroupId}"]`),
      ).not.toBeNull();
      expect(
        document.querySelector(`[data-workspace-tab-group-popover-tab="${t2}"]`),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-workspace-tab-group-action="toggle-collapse"]')?.textContent,
      ).toContain("收起分组");
    });
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-workspace-tab-group-action="ungroup"]')!,
    );
    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().tabGroups[createdGroupId]).toBeUndefined();
      expect(useWorkspaceTabsStore.getState().tabs[t2!]?.groupId).toBeUndefined();
    });

    // 3. Right-click t3 -> click "左右分屏" splits pane into 2 panes
    const elT3 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t3}"]`)!;
    elT3.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: elT3.getBoundingClientRect().left + 12,
        clientY: elT3.getBoundingClientRect().top + 10,
      }),
    );
    await vi.waitFor(() => {
      expect(document.querySelector(`[data-workspace-tab-context-menu="${t3}"]`)).not.toBeNull();
    });
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-workspace-tab-menu-action="split-right"]')!,
    );
    await vi.waitFor(() => {
      expect(Object.keys(useWorkspaceTabsStore.getState().panes)).toHaveLength(2);
    });

    // 4. Verify interactive tabbar nodes carry [-webkit-app-region:no-drag]
    const plusTrigger = document.querySelector<HTMLElement>(
      '[data-workspace-new-tab-trigger="pane-main"]',
    )!;
    const stripShell = document.querySelector<HTMLElement>(
      '[data-workspace-tabstrip-shell="pane-main"]',
    )!;
    const controlsWrap = document.querySelector<HTMLElement>(
      '[data-workspace-split-controls="pane-main"]',
    )!;
    expect(plusTrigger.className).toContain("[-webkit-app-region:no-drag]");
    expect(stripShell.className).toContain("[-webkit-app-region:no-drag]");
    expect(controlsWrap.className).toContain("[-webkit-app-region:no-drag]");
  });

  it("keeps the active bottom indicator strictly within active tab bounds (explicit width, no scaleX) and supports effortless group splitting via live dropzone and collapsed popover", async () => {
    await page.viewport(1280, 720);
    const [t1, t2, t3] = seedStoreTabs(3);
    const groupId = useWorkspaceTabsStore
      .getState()
      .createTabGroup(DEFAULT_PRIMARY_PANE_ID, [t1!, t2!], { title: "", color: "blue" });
    expect(groupId).toBeTruthy();

    await using _screen = await render(<StoreBackedTabBarHarness widthPx={720} />);

    // 1. Active indicator stays strictly within the active grouped tab (t1) with explicit px width (never overflows into t2)
    const indicator = document.querySelector<HTMLElement>(
      '[data-workspace-active-indicator="pane-main"]',
    )!;
    const elT1 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t1}"]`)!;
    const elT2 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t2}"]`)!;
    await vi.waitFor(() => {
      expect(indicator.getAttribute("data-visible")).toBe("true");
      const indRect = indicator.getBoundingClientRect();
      const t1Rect = elT1.getBoundingClientRect();
      const t2Rect = elT2.getBoundingClientRect();
      expect(indRect.width).toBeGreaterThan(20);
      expect(indRect.left).toBeGreaterThanOrEqual(t1Rect.left - 1);
      expect(indRect.right).toBeLessThanOrEqual(t1Rect.right + 1);
      expect(indRect.right).toBeLessThan(t2Rect.left + 1);
      expect(indicator.style.transform).not.toContain("scaleX");
    });

    // 2. Activate ungrouped tab (t3) -> indicator stays strictly within t3 bounds
    const elT3 = document.querySelector<HTMLElement>(`[data-workspace-tab="${t3}"]`)!;
    await userEvent.click(elT3);
    await vi.waitFor(() => {
      const indRect = indicator.getBoundingClientRect();
      const t3Rect = elT3.getBoundingClientRect();
      expect(indRect.left).toBeGreaterThanOrEqual(t3Rect.left - 1);
      expect(indRect.right).toBeLessThanOrEqual(t3Rect.right + 1);
    });

    // 3. Collapse the group -> redesigned collapsed pill shows active dot cleanly without double dots,
    //    and right-clicking the pill -> clicking "移出分组" inside the unified popover immediately splits t1 out of the group!
    useWorkspaceTabsStore.getState().activateTab(DEFAULT_PRIMARY_PANE_ID, t1!);
    useWorkspaceTabsStore.getState().toggleTabGroupCollapsed(groupId!);
    const collapsedBadge = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-badge="${groupId}"]`,
      );
      expect(el?.getAttribute("data-collapsed")).toBe("true");
      return el!;
    });
    expect(
      collapsedBadge.querySelectorAll(`[data-workspace-tab-group-active-dot="${groupId}"]`).length,
    ).toBe(1);

    collapsedBadge.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: collapsedBadge.getBoundingClientRect().left + 10,
        clientY: collapsedBadge.getBoundingClientRect().top + 10,
      }),
    );
    const ungroupRowBtn = await vi.waitFor(() => {
      const btn = document.querySelector<HTMLElement>(
        `[data-workspace-tab-group-popover-ungroup-tab="${t1}"]`,
      );
      expect(btn).not.toBeNull();
      return btn!;
    });
    await userEvent.click(ungroupRowBtn);
    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().tabs[t1!]?.groupId).toBeUndefined();
      expect(useWorkspaceTabsStore.getState().tabs[t2!]?.groupId).toBe(groupId);
    });

    // 4. Expand group again and drag t2 onto the live "移出分组" drop zone to ungroup effortlessly
    useWorkspaceTabsStore.getState().toggleTabGroupCollapsed(groupId!);
    const elT2Expanded = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-workspace-tab="${t2}"]`);
      expect(el).not.toBeNull();
      return el!;
    });
    const dt = new DataTransfer();
    elT2Expanded.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
    const dropZone = await vi.waitFor(() => {
      const zone = document.querySelector<HTMLElement>(
        '[data-workspace-tab-ungroup-dropzone="pane-main"]',
      );
      expect(zone).not.toBeNull();
      return zone!;
    });
    dropZone.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
    dropZone.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
    elT2Expanded.dispatchEvent(new DragEvent("dragend", { bubbles: true }));

    await vi.waitFor(() => {
      expect(useWorkspaceTabsStore.getState().tabs[t2!]?.groupId).toBeUndefined();
    });
  });
});
