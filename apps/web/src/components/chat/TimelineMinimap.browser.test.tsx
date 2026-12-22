import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useUiStateStore } from "~/uiStateStore";
import { render } from "../../../test/render";
import { TimelineMinimap } from "./TimelineMinimap";
import type { TimelineMinimapItem } from "./timelineMinimapItems";

const SAMPLE_ITEMS: readonly TimelineMinimapItem[] = [
  {
    id: "msg-user-1",
    rowIndex: 0,
    userText: "开始干吧，我要你做出最完美的作品",
    assistantText:
      "新测试复现了两处问题。外部请求缺少队列需要的 ID，同一个 ID 换了操作内容后还可能沿用旧决定。",
  },
  {
    id: "msg-user-2",
    rowIndex: 2,
    userText: "帮我排查一下侧边栏布局",
    assistantText: "已完成侧边栏嵌套排查，方案 A 将在单主工作区场景自动扁平。",
  },
  {
    id: "msg-user-3",
    rowIndex: 4,
    userText: "补齐 WSL 独立分组",
    assistantText: "已识别 4 处 WSL 宿主机胶囊归类断点。",
  },
];

describe("TimelineMinimap hover preview & turn bookmarks", () => {
  it("shows the interactive preview card, toggles top-right bookmark without jumping, and renders a solid accent triangle on the rail", async () => {
    using _bookmarks = {
      [Symbol.dispose]: () => useUiStateStore.setState({ threadMinimapBookmarksById: {} }),
    };
    const onSelect = vi.fn();
    const threadKey = "env-local:thread-minimap-1";

    await using screen = await render(
      <div className="relative h-[420px] w-[600px]">
        <TimelineMinimap
          threadKey={threadKey}
          hasPersistentGutter
          hitStripWidth={24}
          currentIndex={0}
          atEnd={false}
          items={SAMPLE_ITEMS}
          stripMap={new Map()}
          onWheel={vi.fn()}
          onSelect={onSelect}
        />
      </div>,
      { router: false },
    );

    const rail = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-minimap-rail"]',
    );
    expect(rail).not.toBeNull();

    // Hover the first tick (exact top of rail) to open the preview card for msg-user-1.
    const railRect = rail!.getBoundingClientRect();
    rail!.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: railRect.left + 4,
        clientY: railRect.top,
      }),
    );

    await expect.element(page.getByTestId("timeline-minimap-preview-card")).toBeVisible();
    await expect
      .element(page.getByTestId("timeline-minimap-preview-title"))
      .toHaveTextContent("开始干吧，我要你做出最完美的作品");
    await expect
      .element(page.getByTestId("timeline-minimap-preview-body"))
      .toHaveTextContent(SAMPLE_ITEMS[0]!.assistantText!);

    const bookmarkBtn = page.getByTestId("timeline-minimap-bookmark-button");
    await expect.element(bookmarkBtn).toHaveAttribute("aria-pressed", "false");

    // Click top-right bookmark button -> toggles bookmark without triggering navigation onSelect.
    await userEvent.click(bookmarkBtn);
    expect(onSelect).not.toHaveBeenCalled();
    await expect.element(bookmarkBtn).toHaveAttribute("aria-pressed", "true");
    expect(useUiStateStore.getState().threadMinimapBookmarksById[threadKey]).toEqual([
      "msg-user-1",
    ]);

    // Solid left-pointing accent triangle indicator renders on the rail for msg-user-1 only.
    const indicators = screen.container.querySelectorAll(
      '[data-testid="timeline-minimap-bookmark-indicator"]',
    );
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.getAttribute("data-minimap-bookmark-id")).toBe("msg-user-1");
    expect(indicators[0]?.innerHTML).toContain('points="0,3.5 5.5,0.5 5.5,6.5"');

    // Clicking preview body jumps to the turn.
    await userEvent.click(page.getByTestId("timeline-minimap-preview-body"));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]?.id).toBe("msg-user-1");

    // Clicking bookmark again removes it and clears the rail indicator.
    await userEvent.click(bookmarkBtn);
    await expect.element(bookmarkBtn).toHaveAttribute("aria-pressed", "false");
    expect(useUiStateStore.getState().threadMinimapBookmarksById[threadKey]).toBeUndefined();
    expect(
      screen.container.querySelectorAll('[data-testid="timeline-minimap-bookmark-indicator"]'),
    ).toHaveLength(0);
  });

  it("supports keyboard 'b' shortcut to toggle bookmark on the focused turn", async () => {
    using _bookmarks = {
      [Symbol.dispose]: () => useUiStateStore.setState({ threadMinimapBookmarksById: {} }),
    };
    const threadKey = "env-local:thread-minimap-2";

    await using screen = await render(
      <div className="relative h-[420px] w-[600px]">
        <TimelineMinimap
          threadKey={threadKey}
          hasPersistentGutter
          hitStripWidth={24}
          currentIndex={1}
          atEnd={false}
          items={SAMPLE_ITEMS}
          stripMap={new Map()}
          onWheel={vi.fn()}
          onSelect={vi.fn()}
        />
      </div>,
      { router: false },
    );

    const rail = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-minimap-rail"]',
    )!;
    rail.focus();
    await userEvent.keyboard("b");

    expect(useUiStateStore.getState().threadMinimapBookmarksById[threadKey]).toEqual([
      "msg-user-2",
    ]);
    await expect
      .element(page.getByTestId("timeline-minimap-bookmark-indicator"))
      .toHaveAttribute("data-minimap-bookmark-id", "msg-user-2");
  });
});
