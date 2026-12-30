import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { CHAT_LIST_ANCHOR_OFFSET } from "@prismux/core-shared/chatList";
import { createRef, type RefObject } from "react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { ScrollToEndButton, ScrollToTurnStartButton } from "./TimelineOverlays";
import { attachTimelineViewport } from "./timelineViewport";
import { useTimelineFollow } from "./useTimelineFollow";

const turnIndex = 20;
const rows = Array.from({ length: 300 }, (_, index) => ({
  kind: "message",
  id: String(index),
  message: { role: index === turnIndex ? "user" : "assistant" },
  height: index % 3 === 0 ? 150 : 60,
}));

function LongTimeline({
  listRef,
  extraHeight = 0,
}: {
  listRef: RefObject<LegendListRef | null>;
  extraHeight?: number;
}) {
  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 0,
    routeThreadKey: "env:long-turn",
    activeThreadKey: "env:long-turn",
    isServerThread: false,
    serverProjection: null,
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: [],
    timelineAnchorMessageId: null,
    setTimelineAnchor: () => {},
  });
  const attach = useStableCallback((list: LegendListRef | null) => {
    listRef.current = list;
    const node = list?.getScrollableNode();
    if (!node) return;
    const viewport = attachTimelineViewport(node);
    const detach = follow.attachTimelineViewport(viewport);
    return () => {
      detach();
      viewport.dispose();
      listRef.current = null;
    };
  });
  return (
    <div style={{ position: "relative" }}>
      <LegendList
        ref={attach}
        recycleItems={false}
        data={rows}
        extraData={extraHeight}
        keyExtractor={(item) => item.id}
        estimatedItemSize={90}
        style={{ height: 400, width: 480, overflowAnchor: "none" }}
        initialScrollAtEnd
        maintainVisibleContentPosition={{ data: true, size: true }}
        maintainScrollAtEnd={follow.timelineLiveFollowEnabled}
        maintainScrollAtEndThreshold={1}
        ListHeaderComponent={<div style={{ height: 48 }} />}
        ListFooterComponent={<div style={{ height: 96 }} />}
        renderItem={({ item, index }) => (
          <div style={{ height: item.height + (index === rows.length - 1 ? extraHeight : 0) }}>
            {item.id}
          </div>
        )}
        onScroll={() => {
          const atEnd = resolveTimelineIsAtEnd(listRef.current?.getState());
          if (atEnd !== undefined) follow.onIsAtEndChangeStable(atEnd);
        }}
      />
      <ScrollToTurnStartButton
        top={8}
        onScrollToTurnStart={() => follow.scrollToCurrentTurnStart(true)}
      />
      <ScrollToEndButton bottom={8} summary={null} onScrollToEnd={() => follow.scrollToEnd(true)} />
    </div>
  );
}

it("跨越未挂载的长回复时，两个按钮同步跳过中间区段，再准确停靠", async () => {
  const listRef = createRef<LegendListRef | null>();
  await using screen = await render(<LongTimeline listRef={listRef} />, { router: false });
  const list = listRef.current!;
  const node = list.getScrollableNode()!;
  const endGap = () => node.scrollHeight - node.clientHeight - node.scrollTop;
  await expect.poll(() => node.scrollTop).toBeGreaterThan(20_000);
  await expect.poll(endGap).toBeLessThanOrEqual(1);
  expect(list.getState().elementAtIndex(turnIndex)).toBeUndefined();

  const sample = async (selector: string, distance: () => number) => {
    const button = screen.container.querySelector<HTMLButtonElement>(selector)!;
    const before = node.scrollTop;
    let crossedMiddle = false;
    const recordScroll = () => {
      crossedMiddle ||= node.scrollTop > 9000 && node.scrollTop < 18_000;
    };
    node.addEventListener("scroll", recordScroll);
    try {
      button.click();
      expect(Math.abs(node.scrollTop - before)).toBeGreaterThan(20_000);
      await expect.poll(() => Math.abs(distance())).toBeLessThanOrEqual(1);
      expect(crossedMiddle).toBe(false);
    } finally {
      node.removeEventListener("scroll", recordScroll);
    }
  };
  await sample("[data-scroll-to-turn-start]", () => {
    const row = list.getState().elementAtIndex(turnIndex);
    return row
      ? row.getBoundingClientRect().top - node.getBoundingClientRect().top - CHAT_LIST_ANCHOR_OFFSET
      : Infinity;
  });
  await sample("[data-scroll-to-end]", endGap);
  await expect.poll(() => list.getState().isFollowingEnd).toBe(true);
  const before = node.scrollHeight;
  await screen.rerender(<LongTimeline listRef={listRef} extraHeight={960} />);
  await expect.poll(() => node.scrollHeight).toBeGreaterThan(before + 800);
  await expect.poll(endGap).toBeLessThanOrEqual(1);
});

it("已贴底时再次请求回底，仍能跟随随后超过一屏的回复", async () => {
  const listRef = createRef<LegendListRef | null>();
  await using screen = await render(<LongTimeline listRef={listRef} />, { router: false });
  const list = listRef.current!;
  const node = list.getScrollableNode()!;
  const endGap = () => node.scrollHeight - node.clientHeight - node.scrollTop;
  await expect.poll(() => list.getState().isFollowingEnd).toBe(true);
  await expect.poll(endGap).toBeLessThanOrEqual(1);
  screen.container.querySelector<HTMLButtonElement>("[data-scroll-to-end]")!.click();
  expect(list.getState().isFollowingEnd).toBe(true);
  const before = node.scrollHeight;
  await screen.rerender(<LongTimeline listRef={listRef} extraHeight={960} />);
  await expect.poll(() => node.scrollHeight).toBeGreaterThan(before + 800);
  await expect.poll(endGap).toBeLessThanOrEqual(1);
});
