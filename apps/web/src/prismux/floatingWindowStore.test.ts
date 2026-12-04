import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useRightPanelStore } from "../rightPanelStore";
import {
  clampFloatingWindowRect,
  computeResizedRect,
  FLOATING_WINDOW_CASCADE_STEP_X,
  FLOATING_WINDOW_CASCADE_STEP_Y,
  FLOATING_WINDOW_VIEWPORT_MARGIN,
  MIN_FLOATING_WINDOW_HEIGHT,
  MIN_FLOATING_WINDOW_WIDTH,
  useFloatingWindowStore,
  type FloatingResizeDirection,
} from "./floatingWindowStore";

const VIEWPORT = { width: 1440, height: 900 } as const;
const THREAD_REF = {
  environmentId: EnvironmentId.make("env-test"),
  threadId: ThreadId.make("thread-test"),
};

describe("floatingWindowStore", () => {
  beforeEach(() => {
    useFloatingWindowStore.getState().closeAll();
  });

  afterEach(() => {
    useFloatingWindowStore.getState().closeAll();
  });

  it("opens multiple windows with auto-cascading positions and deduplicates identical targets", () => {
    const store = useFloatingWindowStore.getState();

    const firstId = store.openFile({
      filePath: "src/index.ts",
      title: "index.ts",
      threadRef: THREAD_REF,
      viewport: VIEWPORT,
    });
    const secondId = store.openFile({
      filePath: "src/app.tsx",
      title: "app.tsx",
      threadRef: THREAD_REF,
      viewport: VIEWPORT,
    });
    const thirdId = store.openUrl({
      url: "https://example.com/docs",
      viewport: VIEWPORT,
    });

    const windows = useFloatingWindowStore.getState().windows;
    expect(windows).toHaveLength(3);
    expect(windows[1]!.rect.x).toBe(windows[0]!.rect.x + FLOATING_WINDOW_CASCADE_STEP_X);
    expect(windows[1]!.rect.y).toBe(windows[0]!.rect.y + FLOATING_WINDOW_CASCADE_STEP_Y);
    expect(windows[2]!.zIndex).toBeGreaterThan(windows[1]!.zIndex);

    // Re-opening an existing file focuses it instead of duplicating.
    const dupId = store.openFile({
      filePath: "src/index.ts",
      line: 42,
      threadRef: THREAD_REF,
      viewport: VIEWPORT,
    });
    expect(dupId).toBe(firstId);
    const updated = useFloatingWindowStore.getState().windows;
    expect(updated).toHaveLength(3);
    const focusedFirst = updated.find((w) => w.id === firstId)!;
    expect(focusedFirst.line).toBe(42);
    expect(focusedFirst.zIndex).toBeGreaterThan(updated.find((w) => w.id === thirdId)!.zIndex);

    expect(secondId).not.toBe(firstId);
  });

  it("raises zIndex on focus and toggles minimize / maximize with restoreRect", () => {
    const store = useFloatingWindowStore.getState();
    const idA = store.openFile({ filePath: "a.md", viewport: VIEWPORT });
    const idB = store.openFile({ filePath: "b.md", viewport: VIEWPORT });

    const beforeFocus = useFloatingWindowStore.getState().windows;
    expect(beforeFocus.find((w) => w.id === idB)!.zIndex).toBeGreaterThan(
      beforeFocus.find((w) => w.id === idA)!.zIndex,
    );

    store.focusWindow(idA);
    const afterFocus = useFloatingWindowStore.getState().windows;
    expect(afterFocus.find((w) => w.id === idA)!.zIndex).toBeGreaterThan(
      afterFocus.find((w) => w.id === idB)!.zIndex,
    );

    const originalRect = afterFocus.find((w) => w.id === idA)!.rect;
    store.toggleMaximize(idA, VIEWPORT);
    const maximized = useFloatingWindowStore.getState().windows.find((w) => w.id === idA)!;
    expect(maximized.maximized).toBe(true);
    expect(maximized.restoreRect).toEqual(originalRect);
    expect(maximized.rect.width).toBe(VIEWPORT.width - FLOATING_WINDOW_VIEWPORT_MARGIN * 2);

    store.toggleMaximize(idA, VIEWPORT);
    const restored = useFloatingWindowStore.getState().windows.find((w) => w.id === idA)!;
    expect(restored.maximized).toBe(false);
    expect(restored.rect).toEqual(originalRect);

    store.toggleMinimize(idA);
    expect(useFloatingWindowStore.getState().windows.find((w) => w.id === idA)!.minimized).toBe(
      true,
    );
    store.focusWindow(idA);
    expect(useFloatingWindowStore.getState().windows.find((w) => w.id === idA)!.minimized).toBe(
      false,
    );
  });

  it("strictly clamps drag positions inside viewport bounds", () => {
    const store = useFloatingWindowStore.getState();
    const id = store.openFile({ filePath: "notes.md", viewport: VIEWPORT });

    store.moveWindow(id, -500, -300, VIEWPORT);
    let rect = useFloatingWindowStore.getState().windows[0]!.rect;
    expect(rect.x).toBe(FLOATING_WINDOW_VIEWPORT_MARGIN);
    expect(rect.y).toBe(FLOATING_WINDOW_VIEWPORT_MARGIN);

    store.moveWindow(id, 5000, 5000, VIEWPORT);
    rect = useFloatingWindowStore.getState().windows[0]!.rect;
    expect(rect.x + rect.width).toBeLessThanOrEqual(
      VIEWPORT.width - FLOATING_WINDOW_VIEWPORT_MARGIN,
    );
    expect(rect.y + rect.height).toBeLessThanOrEqual(
      VIEWPORT.height - FLOATING_WINDOW_VIEWPORT_MARGIN,
    );
  });

  it("computes all 8 resize directions with min-size edge anchoring and viewport clamping", () => {
    const start = { x: 200, y: 150, width: 500, height: 400 };
    const directions: readonly FloatingResizeDirection[] = [
      "n",
      "s",
      "e",
      "w",
      "ne",
      "nw",
      "se",
      "sw",
    ];

    for (const dir of directions) {
      const grown = computeResizedRect(
        start,
        dir,
        dir.includes("w") ? -40 : 40,
        dir.includes("n") ? -30 : 30,
        VIEWPORT,
      );
      expect(grown.width).toBeGreaterThanOrEqual(MIN_FLOATING_WINDOW_WIDTH);
      expect(grown.height).toBeGreaterThanOrEqual(MIN_FLOATING_WINDOW_HEIGHT);
      expect(grown.x).toBeGreaterThanOrEqual(FLOATING_WINDOW_VIEWPORT_MARGIN);
      expect(grown.y).toBeGreaterThanOrEqual(FLOATING_WINDOW_VIEWPORT_MARGIN);
    }

    // Shrinking West edge past MIN_FLOATING_WINDOW_WIDTH must anchor the East edge.
    const clampedWest = computeResizedRect(start, "w", 300, 0, VIEWPORT);
    expect(clampedWest.width).toBe(MIN_FLOATING_WINDOW_WIDTH);
    expect(clampedWest.x + clampedWest.width).toBe(start.x + start.width);

    // Shrinking North edge past MIN_FLOATING_WINDOW_HEIGHT must anchor the South edge.
    const clampedNorth = computeResizedRect(start, "n", 0, 300, VIEWPORT);
    expect(clampedNorth.height).toBe(MIN_FLOATING_WINDOW_HEIGHT);
    expect(clampedNorth.y + clampedNorth.height).toBe(start.y + start.height);

    // Oversized rect clamps cleanly to viewport.
    const clamped = clampFloatingWindowRect({ x: 0, y: 0, width: 9999, height: 9999 }, VIEWPORT);
    expect(clamped.width).toBeLessThanOrEqual(VIEWPORT.width);
    expect(clamped.height).toBeLessThanOrEqual(VIEWPORT.height);
  });

  it("docks a floating file or URL window back to the right sidebar and closes the float", () => {
    const openFileSpy = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => undefined);
    try {
      const store = useFloatingWindowStore.getState();
      const fileWinId = store.openFile({
        filePath: "docs/spec.md",
        line: 18,
        threadRef: THREAD_REF,
        viewport: VIEWPORT,
      });
      const urlWinId = store.openUrl({
        url: "https://prismux.dev/guide",
        threadRef: THREAD_REF,
        viewport: VIEWPORT,
      });

      expect(store.dockToSidebar(fileWinId)).toBe(true);
      expect(openFileSpy).toHaveBeenCalledWith(THREAD_REF, "docs/spec.md", 18);
      expect(
        useFloatingWindowStore.getState().windows.find((w) => w.id === fileWinId),
      ).toBeUndefined();

      const onDockUrl = vi.fn();
      expect(store.dockToSidebar(urlWinId, { onDockUrl })).toBe(true);
      expect(onDockUrl).toHaveBeenCalledTimes(1);
      expect(onDockUrl.mock.calls[0]?.[0]?.url).toBe("https://prismux.dev/guide");
      expect(useFloatingWindowStore.getState().windows).toHaveLength(0);
    } finally {
      openFileSpy.mockRestore();
    }
  });
});
