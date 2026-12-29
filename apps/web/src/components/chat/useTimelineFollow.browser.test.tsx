import { type LegendListRef } from "@legendapp/list/react";
import { useEffect, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { useStableCallback } from "../../hooks/useStableCallback";
import { render } from "../../../test/render";
import { ScrollToTurnStartButton } from "./TimelineOverlays";
import { attachTimelineViewport, type TimelineViewport } from "./timelineViewport";
import { useTimelineFollow } from "./useTimelineFollow";

const noop = () => {};

interface FakeRowSpec {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly top: number;
  readonly height: number;
}

interface TurnStartFollowHarnessApi {
  readonly scrollNode: HTMLElement;
  readonly viewport: TimelineViewport;
  readonly setSpacerHeight: (height: number) => void;
  readonly scrollToIndexSpy: ReturnType<typeof vi.fn>;
}

const DEFAULT_ROWS: ReadonlyArray<FakeRowSpec> = [
  { id: "u1", role: "user", top: 0, height: 80 },
  { id: "a1", role: "assistant", top: 80, height: 920 },
  { id: "u2", role: "user", top: 1000, height: 80 },
  { id: "a2", role: "assistant", top: 1080, height: 920 },
];

function TurnStartFollowHarness(props: {
  readonly initialScrollTop: number;
  readonly headerHeight?: number;
  readonly rows?: ReadonlyArray<FakeRowSpec>;
  readonly onMount?: (api: TurnStartFollowHarnessApi) => void;
}) {
  const rows = props.rows ?? DEFAULT_ROWS;
  const headerHeight = props.headerHeight ?? 24;
  const [spacerHeight, setSpacerHeight] = useState(2000);
  const scrollNodeRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const legendListRef = useRef<LegendListRef | null>(null);
  const follow = useTimelineFollow({
    legendListRef,
    composerTimelineInset: 0,
    routeThreadKey: "env:thread-turn-start",
    activeThreadKey: "env:thread-turn-start",
    isServerThread: false,
    serverProjection: null,
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: [],
    timelineAnchorMessageId: null,
    setTimelineAnchor: noop,
  });

  const handleMount = useStableCallback((api: TurnStartFollowHarnessApi) => {
    props.onMount?.(api);
  });
  const attachViewport = useStableCallback(follow.attachTimelineViewport);

  useEffect(() => {
    const node = scrollNodeRef.current;
    if (!node) return;
    node.scrollTop = props.initialScrollTop;
    const scrollToIndexSpy = vi.fn(
      async ({ index, viewOffset = 0 }: { index: number; viewOffset?: number }) => {
        const row = rows[index];
        if (!row) return;
        node.scrollTop = Math.max(0, headerHeight + row.top - viewOffset);
      },
    );
    const listData = rows.map((row) => ({
      kind: "message" as const,
      id: row.id,
      message: { id: row.id, role: row.role },
    }));
    const listStub = {
      getScrollableNode: () => node,
      cancelScroll: noop,
      scrollToEnd: async () => {},
      scrollToOffset: async ({ offset }: { offset: number }) => {
        node.scrollTop = offset;
      },
      scrollToIndex: scrollToIndexSpy,
      getState: () => ({
        data: listData,
        // 故意保持滞后的 state.scroll，验证实时 DOM 滚动偏移优先于旧状态。
        scroll: props.initialScrollTop,
        scrollLength: node.clientHeight,
        contentLength: node.scrollHeight,
        startBuffered: 0,
        positionAtIndex: (index: number) => rows[index]?.top,
        sizeAtIndex: (index: number) => rows[index]?.height,
        elementAtIndex: (index: number) => rowRefs.current[index] ?? undefined,
      }),
    };
    legendListRef.current = listStub as unknown as LegendListRef;
    const viewport = attachTimelineViewport(node);
    const detach = attachViewport(viewport);
    handleMount({
      scrollNode: node,
      viewport,
      setSpacerHeight,
      scrollToIndexSpy,
    });
    return () => {
      detach();
      viewport.dispose();
      legendListRef.current = null;
    };
  }, [attachViewport, handleMount, headerHeight, props.initialScrollTop, rows]);

  return (
    <div style={{ position: "relative", height: 400, width: 480 }}>
      <div
        ref={scrollNodeRef}
        data-testid="timeline-scroller"
        style={{ height: 400, overflowY: "auto", position: "relative" }}
      >
        <div style={{ position: "relative", height: spacerHeight + headerHeight }}>
          {rows.map((row, index) => (
            <div
              key={row.id}
              ref={(element) => {
                rowRefs.current[index] = element;
              }}
              style={{
                position: "absolute",
                top: headerHeight + row.top,
                left: 0,
                right: 0,
                height: row.height,
              }}
            >
              {row.id}
            </div>
          ))}
        </div>
      </div>
      {follow.showScrollToTurnStart ? (
        <ScrollToTurnStartButton
          top={8}
          onScrollToTurnStart={() => follow.scrollToCurrentTurnStart(false)}
        />
      ) : null}
    </div>
  );
}

async function waitNextScroll(node: HTMLElement, mutate: () => void) {
  const scrolled = new Promise<void>((resolve) =>
    node.addEventListener("scroll", () => resolve(), { once: true }),
  );
  mutate();
  await scrolled;
}

describe("useTimelineFollow turn-start button", () => {
  it("shows immediately on upward wheel without waiting for debounce, even near the turn start", async () => {
    let api: TurnStartFollowHarnessApi | null = null;
    // Turn 2 位于 top=1000、header=24、anchor=16，scrollTop=1048 时仅超出本轮开头 40px（远小于旧 120px 阈值）。
    await using screen = await render(
      <TurnStartFollowHarness
        initialScrollTop={1048}
        onMount={(mounted) => {
          api = mounted;
        }}
      />,
      { router: false },
    );

    const scroller = api!.scrollNode;
    expect(document.querySelector("[data-scroll-to-turn-start]")).toBeNull();

    // 单次向上滚轮即刻触发，不需要等待 120ms 防抖。
    scroller.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -40 }),
    );
    await expect.element(screen.getByRole("button", { name: /Back to turn start/i })).toBeVisible();

    // 连续高频向上翻动期间持续保持显示，不会被防抖重置或饿死。
    for (let step = 0; step < 3; step += 1) {
      scroller.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -20 }),
      );
    }
    expect(document.querySelector("[data-scroll-to-turn-start]")).not.toBeNull();

    // 向下滚轮立即隐藏。
    scroller.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 }),
    );
    await expect.poll(() => document.querySelector("[data-scroll-to-turn-start]")).toBeNull();
  });

  it("shows on the very first native upward scroll and survives LegendList height-growth compensation", async () => {
    let api: TurnStartFollowHarnessApi | null = null;
    await using screen = await render(
      <TurnStartFollowHarness
        initialScrollTop={1500}
        onMount={(mounted) => {
          api = mounted;
        }}
      />,
      { router: false },
    );

    const scroller = api!.scrollNode;
    // 首次原生上滑（例如拖动滚动条）即显示，不因 visitScrollRef 尚未初始化被当成程序化滚动吞掉。
    await waitNextScroll(scroller, () => {
      scroller.scrollTop = 1440;
    });
    await expect.element(screen.getByRole("button", { name: /Back to turn start/i })).toBeVisible();

    // 模拟上滑时 LegendList 测量到上方更高内容：scrollHeight 与 scrollTop 同步增大，不应误判为向下滚动。
    api!.setSpacerHeight(2200);
    await expect.poll(() => scroller.scrollHeight).toBe(2224);
    await waitNextScroll(scroller, () => {
      scroller.scrollTop = 1640;
    });
    expect(document.querySelector("[data-scroll-to-turn-start]")).not.toBeNull();

    // 点击按钮跳转到本轮开头并保持隐藏，不会被程序化上滚重新唤起。
    await screen.getByRole("button", { name: /Back to turn start/i }).click();
    expect(api!.scrollToIndexSpy).toHaveBeenCalledWith(
      expect.objectContaining({ index: 2, viewPosition: 0, viewOffset: 16 }),
    );
    await expect.poll(() => document.querySelector("[data-scroll-to-turn-start]")).toBeNull();
  });

  it("ignores upward native scrolls while a programmatic scroll hold is active", async () => {
    let api: TurnStartFollowHarnessApi | null = null;
    await using screen = await render(
      <TurnStartFollowHarness
        initialScrollTop={1500}
        onMount={(mounted) => {
          api = mounted;
        }}
      />,
      { router: false },
    );

    const scroller = api!.scrollNode;
    const release = api!.viewport.holdProgrammaticScroll();
    await waitNextScroll(scroller, () => {
      scroller.scrollTop = 1300;
    });
    expect(document.querySelector("[data-scroll-to-turn-start]")).toBeNull();

    release();
    await waitNextScroll(scroller, () => {
      scroller.scrollTop = 1240;
    });
    await expect.element(screen.getByRole("button", { name: /Back to turn start/i })).toBeVisible();
  });
});
