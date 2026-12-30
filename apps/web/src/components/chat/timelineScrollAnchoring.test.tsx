import { MessageId, RunId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createTimelineScrollDirectionTracker,
  observeTimelineRun,
  readLiveTimelineScrollOffset,
  resolveCurrentTurnStartScrollTarget,
  resolveDisclosureRevealScrollDelta,
} from "./timelineScrollAnchoring";

describe("observeTimelineRun", () => {
  const existing = {
    threadKey: "environment:thread",
    hydrated: true,
    runId: RunId.make("existing-run"),
    queued: false,
    messageId: MessageId.make("existing-message"),
  };
  const next = {
    ...existing,
    runId: RunId.make("new-run"),
    messageId: MessageId.make("new-message"),
  };

  it("does not mistake delayed hydration for a newly started turn", () => {
    const loading = { ...existing, hydrated: false, runId: null, messageId: null };
    const opened = observeTimelineRun(null, loading);
    const stillLoading = observeTimelineRun(opened.observation, loading);
    const hydrated = observeTimelineRun(stillLoading.observation, existing);
    expect(hydrated.anchorMessageId).toBeNull();
    expect(observeTimelineRun(hydrated.observation, next).anchorMessageId).toBe(next.messageId);
  });

  it("keeps the end position while a stale cached run is replaced during synchronization", () => {
    const cached = observeTimelineRun(null, { ...existing, hydrated: false });
    const synchronizing = observeTimelineRun(cached.observation, { ...next, hydrated: false });
    expect(synchronizing.anchorMessageId).toBeNull();
    const live = observeTimelineRun(synchronizing.observation, next);
    expect(live.anchorMessageId).toBeNull();
    expect(
      observeTimelineRun(live.observation, {
        ...next,
        runId: RunId.make("later-run"),
        messageId: MessageId.make("later-message"),
      }).anchorMessageId,
    ).toBe("later-message");
  });

  it("waits for a new run's user message and frames it only once", () => {
    const opened = observeTimelineRun(null, existing);
    const waiting = observeTimelineRun(opened.observation, { ...next, messageId: null });
    expect(waiting.anchorMessageId).toBeNull();
    const ready = observeTimelineRun(waiting.observation, next);
    expect(ready.anchorMessageId).toBe(next.messageId);
    expect(observeTimelineRun(ready.observation, next).anchorMessageId).toBeNull();
  });

  it("does not reset the baseline during a temporary loss of projection data", () => {
    const opened = observeTimelineRun(null, existing);
    const reconnecting = observeTimelineRun(opened.observation, {
      ...existing,
      hydrated: false,
      runId: null,
    });
    expect(observeTimelineRun(reconnecting.observation, existing).anchorMessageId).toBeNull();
  });

  it("waits for a queued run to start before framing it", () => {
    const opened = observeTimelineRun(null, { ...existing, queued: true });
    expect(opened.anchorMessageId).toBeNull();
    expect(observeTimelineRun(opened.observation, existing).anchorMessageId).toBe(
      existing.messageId,
    );
  });
});

describe("resolveDisclosureRevealScrollDelta", () => {
  const viewport = {
    viewportTop: 0,
    viewportBottom: 800,
    composerOverlayHeight: 150,
    anchorOffset: 24,
  };

  it("does not scroll when the expanded row ends above the composer", () => {
    expect(resolveDisclosureRevealScrollDelta({ ...viewport, rowTop: 300, rowBottom: 650 })).toBe(
      0,
    );
  });

  it("scrolls content hidden behind the composer into view", () => {
    expect(resolveDisclosureRevealScrollDelta({ ...viewport, rowTop: 560, rowBottom: 900 })).toBe(
      250,
    );
  });

  it("keeps the header of a row taller than the usable viewport visible", () => {
    expect(resolveDisclosureRevealScrollDelta({ ...viewport, rowTop: 600, rowBottom: 2000 })).toBe(
      576,
    );
  });

  it("never scrolls backwards when the row header is already above the anchor inset", () => {
    expect(resolveDisclosureRevealScrollDelta({ ...viewport, rowTop: -40, rowBottom: 1200 })).toBe(
      0,
    );
  });
});

describe("resolveCurrentTurnStartScrollTarget", () => {
  const multiTurnRows = [
    { kind: "message", message: { role: "user" } },
    { kind: "message", message: { role: "assistant" } },
    { kind: "message", message: { role: "user" } },
    { kind: "work-group" },
    { kind: "message", message: { role: "assistant" } },
  ];
  const multiTurnPositions = [0, 120, 1000, 1140, 1800];

  const makeState = (
    scroll: number,
    rows: readonly unknown[] = multiTurnRows,
    positions: readonly number[] = multiTurnPositions,
  ) => ({
    data: rows,
    scroll,
    scrollLength: 700,
    positionAtIndex: (index: number) => positions[index],
    sizeAtIndex: () => 120,
  });

  it("targets the current turn's user message as soon as it scrolls past the anchor", () => {
    expect(resolveCurrentTurnStartScrollTarget(makeState(1600))).toEqual({
      index: 2,
      distanceAboveViewportPx: 624,
    });
    expect(resolveCurrentTurnStartScrollTarget(makeState(1050))).toEqual({
      index: 2,
      distanceAboveViewportPx: 74,
    });
  });

  it("returns null when the current turn's start is already aligned near the viewport top", () => {
    expect(resolveCurrentTurnStartScrollTarget(makeState(985))).toBeNull();
  });

  it("uses live scroll coordinates and clamps to available scrollTop above header offsets", () => {
    expect(
      resolveCurrentTurnStartScrollTarget(makeState(0), {
        anchorOffset: 16,
        scroll: 0,
        scrollTop: 24,
      }),
    ).toEqual({
      index: 0,
      distanceAboveViewportPx: 16,
    });
    expect(
      resolveCurrentTurnStartScrollTarget(makeState(1600), {
        anchorOffset: 16,
        scroll: 984,
        scrollTop: 1008,
      }),
    ).toBeNull();
    expect(
      resolveCurrentTurnStartScrollTarget(makeState(1600), {
        anchorOffset: 16,
        scroll: 1008,
        scrollTop: 1032,
      }),
    ).toEqual({
      index: 2,
      distanceAboveViewportPx: 24,
    });
  });

  it("switches target to turn 1 once the user scrolls above turn 2 into turn 1", () => {
    expect(resolveCurrentTurnStartScrollTarget(makeState(500))).toEqual({
      index: 0,
      distanceAboveViewportPx: 500,
    });
  });

  it("历史很长时只读取对数级的行坐标，重测后仍按实时位置选中本轮", () => {
    const rows = Array.from({ length: 8192 }, () => multiTurnRows[0]);
    let reads = 0;
    let height = 100;
    const state = {
      ...makeState(640_040, rows),
      positionAtIndex: (index: number) => {
        reads++;
        return index * height;
      },
    };
    expect(resolveCurrentTurnStartScrollTarget(state)?.index).toBe(6400);
    height = 200;
    expect(resolveCurrentTurnStartScrollTarget(state)?.index).toBe(3200);
    expect(reads).toBeLessThan(40);
  });

  it("分页开头在首条用户消息之前时，不把上轮残余内容当作本轮", () => {
    expect(
      resolveCurrentTurnStartScrollTarget(
        makeState(300, multiTurnRows.slice(1), [0, 800, 950, 1100]),
      ),
    ).toBeNull();
  });

  it("falls back to row 0 when a timeline has no user message rows", () => {
    const assistantOnlyRows = [
      { kind: "message", message: { role: "assistant" } },
      { kind: "message", message: { role: "assistant" } },
    ];
    expect(
      resolveCurrentTurnStartScrollTarget(makeState(300, assistantOnlyRows, [0, 260])),
    ).toEqual({
      index: 0,
      distanceAboveViewportPx: 300,
    });
  });

  it("returns null for empty timelines or when already at scroll top", () => {
    expect(resolveCurrentTurnStartScrollTarget(undefined)).toBeNull();
    expect(resolveCurrentTurnStartScrollTarget(makeState(0))).toBeNull();
    expect(resolveCurrentTurnStartScrollTarget(makeState(200, [], []))).toBeNull();
  });
});

describe("createTimelineScrollDirectionTracker", () => {
  it("detects upward and downward scrolls including sub-pixel accumulation", () => {
    const track = createTimelineScrollDirectionTracker({ top: 1000, height: 2400 });
    expect(track({ top: 999.4, height: 2400 })).toBe("none");
    expect(track({ top: 998.8, height: 2400 })).toBe("up");
    expect(track({ top: 1000.2, height: 2400 })).toBe("none");
    expect(track({ top: 1001.5, height: 2400 })).toBe("down");
  });

  it("does not misclassify LegendList upward measurement growth compensation as downward scrolling", () => {
    const track = createTimelineScrollDirectionTracker({ top: 1000, height: 2000 });
    // 上方新挂载行高出预估 210px，LegendList 同步将 scrollTop 增加 210px 保持视口稳定。
    expect(track({ top: 1210, height: 2210 })).toBe("none");
    // 超过内容增长补偿的真实下滚仍会识别为 downward。
    expect(track({ top: 1320, height: 2230 })).toBe("down");
  });

  it("filters height-shrink clamping while keeping genuine upward scroll that exceeds shrink", () => {
    const track = createTimelineScrollDirectionTracker({ top: 1300, height: 1800 });
    expect(track({ top: 1200, height: 1700 })).toBe("none");
    expect(track({ top: 1050, height: 1660 })).toBe("up");
  });

  it("resets baselines during programmatic scrolling", () => {
    const track = createTimelineScrollDirectionTracker({ top: 1400, height: 2400 });
    expect(track({ top: 1000, height: 2400, programmatic: true })).toBe("none");
    expect(track({ top: 1000, height: 2400 })).toBe("none");
    expect(track({ top: 980, height: 2400 })).toBe("up");
  });
});

describe("readLiveTimelineScrollOffset", () => {
  it("computes header-independent scroll offset from the first buffered row", () => {
    const scrollNode = {
      scrollTop: 1008,
      getBoundingClientRect: () => ({ top: 100 }),
    } as unknown as HTMLElement;
    const rowNode = {
      getBoundingClientRect: () => ({ top: 116 }),
    } as unknown as HTMLElement;
    const offset = readLiveTimelineScrollOffset(
      {
        data: [0, 1, 2],
        scroll: 900,
        scrollLength: 700,
        startBuffered: 2,
        positionAtIndex: (index) => (index === 2 ? 1000 : 0),
        sizeAtIndex: () => 120,
        elementAtIndex: (index) => (index === 2 ? rowNode : undefined),
      },
      scrollNode,
    );
    expect(offset).toBe(984);
  });
});
