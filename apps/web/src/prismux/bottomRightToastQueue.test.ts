import { describe, expect, it, vi } from "vite-plus/test";

import {
  BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX,
  BOTTOM_RIGHT_QUEUE_EXPANDED_GAP_PX,
  BOTTOM_RIGHT_QUEUE_PEEK_STEP_PX,
  computeBottomRightQueueLayout,
  useBottomRightToastQueueStore,
  type BottomRightQueueItem,
} from "./bottomRightToastQueue";

describe("bottomRightToastQueue", () => {
  const sampleItems: readonly BottomRightQueueItem[] = [
    { id: "update", priority: 10, createdAt: 1000, heightPx: 140 },
    { id: "undo-archived", priority: 20, createdAt: 2000, heightPx: 112 },
    { id: "undo-snoozed", priority: 20, createdAt: 3000, heightPx: 112 },
    { id: "undo-settled", priority: 20, createdAt: 4000, heightPx: 112 },
  ];

  it("stacks newest card in front and peeks up to 3 layers when collapsed", () => {
    const layout = computeBottomRightQueueLayout(sampleItems, false);

    const front = layout.get("undo-settled")!;
    const second = layout.get("undo-snoozed")!;
    const third = layout.get("undo-archived")!;
    const fourth = layout.get("update")!;

    expect(front.index).toBe(0);
    expect(front.bottomOffsetPx).toBe(BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX);
    expect(front.scale).toBe(1);
    expect(front.visible).toBe(true);

    expect(second.index).toBe(1);
    expect(second.bottomOffsetPx).toBe(
      BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX + BOTTOM_RIGHT_QUEUE_PEEK_STEP_PX,
    );
    expect(second.scale).toBeLessThan(1);
    expect(second.visible).toBe(true);

    expect(third.index).toBe(2);
    expect(third.visible).toBe(true);

    expect(fourth.index).toBe(3);
    expect(fourth.visible).toBe(false);
    expect(fourth.opacity).toBe(0);
  });

  it("expands all queued cards into a non-overlapping vertical stack when expanded", () => {
    const layout = computeBottomRightQueueLayout(sampleItems, true);

    const front = layout.get("undo-settled")!;
    const second = layout.get("undo-snoozed")!;
    const third = layout.get("undo-archived")!;
    const fourth = layout.get("update")!;

    expect(front.expanded).toBe(true);
    expect(front.bottomOffsetPx).toBe(BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX);
    expect(second.bottomOffsetPx).toBe(
      BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX + 112 + BOTTOM_RIGHT_QUEUE_EXPANDED_GAP_PX,
    );
    expect(third.bottomOffsetPx).toBe(
      BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX + (112 + BOTTOM_RIGHT_QUEUE_EXPANDED_GAP_PX) * 2,
    );
    expect(fourth.bottomOffsetPx).toBe(
      BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX + (112 + BOTTOM_RIGHT_QUEUE_EXPANDED_GAP_PX) * 3,
    );
    expect(fourth.visible).toBe(true);
    expect(fourth.scale).toBe(1);
  });

  it("stays unexpanded when only a single card is active", () => {
    const layout = computeBottomRightQueueLayout([sampleItems[0]!], true);
    const only = layout.get("update")!;
    expect(only.expanded).toBe(false);
    expect(only.total).toBe(1);
    expect(only.bottomOffsetPx).toBe(BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX);
  });

  it("auto-expands smoothly on hover when 2+ cards are queued and collapses after brief leave debounce", () => {
    vi.useFakeTimers();
    try {
      const store = useBottomRightToastQueueStore.getState();
      store.register({ id: "c1", priority: 20, createdAt: 1000, heightPx: 128 });
      store.register({ id: "c2", priority: 20, createdAt: 2000, heightPx: 128 });
      expect(useBottomRightToastQueueStore.getState().expanded).toBe(false);

      useBottomRightToastQueueStore.getState().setHovered(true);
      expect(useBottomRightToastQueueStore.getState().expanded).toBe(true);

      // Brief mouse leave across inter-card gap must NOT collapse immediately.
      useBottomRightToastQueueStore.getState().setHovered(false);
      vi.advanceTimersByTime(80);
      expect(useBottomRightToastQueueStore.getState().expanded).toBe(true);

      // Re-entering another card cancels collapse seamlessly.
      useBottomRightToastQueueStore.getState().setHovered(true);
      vi.advanceTimersByTime(300);
      expect(useBottomRightToastQueueStore.getState().expanded).toBe(true);

      // True leave collapses cleanly after debounce.
      useBottomRightToastQueueStore.getState().setHovered(false);
      vi.advanceTimersByTime(200);
      expect(useBottomRightToastQueueStore.getState().expanded).toBe(false);

      store.unregister("c1");
      store.unregister("c2");
    } finally {
      vi.useRealTimers();
    }
  });
});
