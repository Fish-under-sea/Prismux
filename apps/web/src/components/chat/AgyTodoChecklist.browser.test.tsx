import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { ComposerSeasonalFrameOverlay } from "~/prismux/seasonal/ComposerSeasonalFrameOverlay";
import { ComposerSeasonalPropStage } from "~/prismux/seasonal/ComposerSeasonalPropStage";
import {
  getSeasonalBridgeState,
  updateSeasonalAtmosphereConfig,
} from "~/prismux/seasonal/seasonalSceneBridge";
import { AgyTodoChecklist } from "./AgyTodoChecklist";
import {
  AGY_TODO_AUTO_DISMISS_COMPLETED_MS,
  AGY_TODO_DISMISS_ANIMATION_MS,
  clearTodoDisclosureStoreForTests,
} from "./AgyTodoChecklist.logic";

function checklist(readingHistory = false, completed = false) {
  return (
    <AgyTodoChecklist
      threadKey="thread"
      readingHistory={readingHistory}
      isTurnWorking={!completed}
      turnItem={{
        type: "todo_list",
        id: "todo",
        runId: "run",
        planId: "plan",
        steps: Array.from({ length: 5 }, (_, i) => ({
          id: String(i),
          text: `步骤 ${i + 1}`,
          status: completed ? "completed" : i === 0 ? "running" : "pending",
        })),
      }}
      className="mb-2"
    />
  );
}

function disclosureScope() {
  return { [Symbol.dispose]: clearTodoDisclosureStoreForTests };
}

async function settleDisclosure(dock: HTMLElement) {
  await Promise.all(
    dock
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => {})),
  );
}

describe("输入区任务清单", () => {
  it("上滑时暂时收起，到底恢复展开，手动收起优先", async () => {
    using _scope = disclosureScope();
    await using screen = await render(checklist(), { router: false });
    const toggle = screen.container.querySelector<HTMLButtonElement>("[data-agy-todo-toggle]")!;
    const expanded = () => toggle.getAttribute("aria-expanded");
    expect(expanded()).toBe("true");
    await screen.rerender(checklist(true));
    expect(expanded()).toBe("false");
    await screen.rerender(checklist());
    expect(expanded()).toBe("true");
    await act(() => toggle.click());
    await screen.rerender(checklist(true));
    await screen.rerender(checklist());
    expect(expanded()).toBe("false");
    await act(() => toggle.click());
    await screen.rerender(checklist(true));
    expect(expanded()).toBe("false");
    await act(() => toggle.click());
    expect(expanded()).toBe("true");
    await screen.rerender(checklist());
    await screen.rerender(checklist(true));
    expect(expanded()).toBe("false");
  });

  it("收放各只改变一次输入区高度，避免逐帧调整时间线", async () => {
    using _scope = disclosureScope();
    await using screen = await render(checklist(), { router: false });
    const dock = screen.container.querySelector<HTMLElement>('[data-agy-todo-checklist="dock"]')!;
    const toggle = dock.querySelector<HTMLButtonElement>("[data-agy-todo-toggle]")!;
    const fullHeight = dock.offsetHeight;
    const heights = new Set([fullHeight]);
    const observer = new ResizeObserver(() => heights.add(dock.offsetHeight));
    observer.observe(dock);
    try {
      for (const open of [false, true]) {
        await act(() => toggle.click());
        const target = dock.offsetHeight;
        await settleDisclosure(dock);
        expect(dock.offsetHeight).toBe(target);
        expect(dock.scrollHeight).toBe(target);
        expect(target === fullHeight).toBe(open);
        heights.add(target);
      }
      expect(heights.size).toBe(2);
    } finally {
      observer.disconnect();
    }
  });

  it("快速反向切换与减少动效下，折叠区不拦截时间线点击", async () => {
    using _scope = disclosureScope();
    await using screen = await render(
      <div style={{ position: "relative", height: 360, width: 340 }}>
        <div data-timeline="" className="absolute inset-0" />
        <div className="absolute inset-x-0 bottom-0">{checklist()}</div>
      </div>,
      { router: false },
    );
    const dock = screen.container.querySelector<HTMLElement>('[data-agy-todo-checklist="dock"]')!;
    const toggle = dock.querySelector<HTMLButtonElement>("[data-agy-todo-toggle]")!;
    const { x, y } = dock.getBoundingClientRect();
    await act(() => toggle.click());
    await act(() => toggle.click());
    const root = document.documentElement;
    const original = root.dataset.pmxReducedMotion;
    try {
      root.dataset.pmxReducedMotion = "1";
      await act(() => toggle.click());
      expect(document.elementFromPoint(x + 10, y + 10)).toBe(
        screen.container.querySelector("[data-timeline]"),
      );
      const header = toggle.getBoundingClientRect();
      expect(toggle.contains(document.elementFromPoint(header.x + 10, header.y + 10))).toBe(true);
      expect(getComputedStyle(dock.querySelector("[data-disclosure-panel]")!).visibility).toBe(
        "hidden",
      );
    } finally {
      if (original === undefined) delete root.dataset.pmxReducedMotion;
      else root.dataset.pmxReducedMotion = original;
    }
  });

  it("在完成倒计时内手动收起，后续更新和回到底部都不撑开清单", async () => {
    using _scope = disclosureScope();
    await using screen = await render(checklist(false, true), { router: false });
    const toggle = screen.container.querySelector<HTMLButtonElement>("[data-agy-todo-toggle]")!;
    await act(() => toggle.click());
    expect(toggle.ariaExpanded).toBe("true");
    await act(() => toggle.click());
    expect(toggle.ariaExpanded).toBe("false");
    await screen.rerender(checklist(true, true));
    await screen.rerender(checklist(false, true));
    expect(toggle.ariaExpanded).toBe("false");
  });

  it("悬停后只走剩余倒计时，展开的卡片保持原位淡出", async () => {
    using _scope = disclosureScope();
    using _timers = fakeTimers();
    await using screen = await render(checklist(), { router: false });
    await screen.rerender(checklist(false, true));
    const dock = screen.container.querySelector<HTMLElement>('[data-agy-todo-checklist="dock"]')!;
    const height = dock.offsetHeight;
    expect(dock.dataset.agyTodoExpanded).toBe("true");
    await act(() => {
      vi.advanceTimersByTime(AGY_TODO_AUTO_DISMISS_COMPLETED_MS - 500);
    });
    await act(() => {
      dock.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(dock.dataset.dockExiting).toBe("false");
    await act(() => {
      dock.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    await act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(dock.dataset.dockExiting).toBe("true");
    expect(dock.offsetHeight).toBe(height);
    await act(() => {
      vi.advanceTimersByTime(AGY_TODO_DISMISS_ANIMATION_MS);
    });
    expect(dock.isConnected).toBe(false);
  });

  it("仅为实际渲染的季节层让位，折叠、读条和退出时标题位置稳定", async () => {
    using _scope = disclosureScope();
    using _timers = fakeTimers();
    const original = getSeasonalBridgeState().config;
    const composer = (done = false) => (
      <div data-chat-composer-stack="true" style={{ position: "absolute", bottom: 0, width: 440 }}>
        {checklist(false, done)}
        <div className="relative h-24" data-chat-composer-main-surface="true">
          <ComposerSeasonalPropStage />
          <ComposerSeasonalFrameOverlay layer="roof" />
        </div>
      </div>
    );
    try {
      updateSeasonalAtmosphereConfig({ enabled: false, previewOverride: null });
      await using screen = await render(composer(), { router: false });
      const find = (selector: string) => screen.container.querySelector<HTMLElement>(selector)!;
      const toggle = find("[data-agy-todo-toggle]");
      const gap = () =>
        find("[data-chat-composer-main-surface]").getBoundingClientRect().top -
        find('[data-agy-todo-checklist="dock"]').getBoundingClientRect().bottom;
      const originalGap = gap();
      await act(() => {
        updateSeasonalAtmosphereConfig({
          enabled: true,
          previewOverride: "season:winter",
          intensity: "badge-only",
        });
      });
      expect(gap()).toBe(originalGap);
      await act(() => {
        updateSeasonalAtmosphereConfig({
          enabled: true,
          previewOverride: "season:winter",
          intensity: "props-only",
        });
      });
      expect(find("[data-pmx-seasonal-roof-stage]")).toBeTruthy();
      expect(gap()).toBe(originalGap);
      await act(() => {
        updateSeasonalAtmosphereConfig({
          enabled: true,
          previewOverride: "season:winter",
          intensity: "full",
        });
      });
      expect(gap()).toBe(20);
      const cardBottom = find("[data-agy-todo-card]").getBoundingClientRect().bottom;
      expect(cardBottom).toBeGreaterThan(
        find("[data-pmx-seasonal-prop-button]").getBoundingClientRect().top,
      );
      await act(() => toggle.click());
      await settleDisclosure(find('[data-agy-todo-checklist="dock"]'));
      const top = toggle.getBoundingClientRect().top;
      await screen.rerender(composer(true));
      expect(toggle.getBoundingClientRect().top).toBe(top);
      expect(
        find(".pmx-todo-autocollapse-track").getBoundingClientRect().bottom,
      ).toBeLessThanOrEqual(cardBottom);
      await act(() => {
        vi.advanceTimersByTime(AGY_TODO_AUTO_DISMISS_COMPLETED_MS);
      });
      expect(find('[data-dock-exiting="true"]')).toBeTruthy();
      expect(toggle.getBoundingClientRect().top).toBe(top);
      await act(() => {
        vi.advanceTimersByTime(AGY_TODO_DISMISS_ANIMATION_MS);
      });
      expect(toggle.isConnected).toBe(false);
    } finally {
      updateSeasonalAtmosphereConfig(original);
    }
  });
});
