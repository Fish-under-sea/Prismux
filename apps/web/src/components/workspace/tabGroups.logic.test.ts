import { describe, expect, it } from "vite-plus/test";

import {
  computeTabStripScrollEdges,
  TAB_STRIP_SCROLL_EDGE_EPSILON_PX,
} from "./tabGroups.logic";

describe("computeTabStripScrollEdges", () => {
  it("uses a >3px epsilon threshold", () => {
    expect(TAB_STRIP_SCROLL_EDGE_EPSILON_PX).toBe(3);
  });

  it("suppresses false right-overflow under Windows 125%–200% DPI sub-pixel rounding", () => {
    // scrollWidth rounds up by 1-2px while clientWidth rounds down, but bounding rects match
    expect(
      computeTabStripScrollEdges({
        scrollLeft: 0,
        scrollWidth: 182,
        clientWidth: 180,
        contentRectWidth: 180.0,
        viewportRectWidth: 180.0,
      }),
    ).toEqual({ left: false, right: false });

    // Even a 3px integer & rect delta stays suppressed (must exceed 3px)
    expect(
      computeTabStripScrollEdges({
        scrollLeft: 0,
        scrollWidth: 183,
        clientWidth: 180,
        contentRectWidth: 183.0,
        viewportRectWidth: 180.0,
      }),
    ).toEqual({ left: false, right: false });

    // Transient wide scrollWidth (e.g. stale indicator) while actual content rect fits viewport
    expect(
      computeTabStripScrollEdges({
        scrollLeft: 0,
        scrollWidth: 260,
        clientWidth: 200,
        contentRectWidth: 199.6,
        viewportRectWidth: 200.0,
      }),
    ).toEqual({ left: false, right: false });
  });

  it("detects genuine left and right overflow accurately when exceeding 3px", () => {
    expect(
      computeTabStripScrollEdges({
        scrollLeft: 0,
        scrollWidth: 640,
        clientWidth: 400,
        contentRectWidth: 640.25,
        viewportRectWidth: 400.0,
      }),
    ).toEqual({ left: false, right: true });

    expect(
      computeTabStripScrollEdges({
        scrollLeft: 120,
        scrollWidth: 640,
        clientWidth: 400,
        contentRectWidth: 640.25,
        viewportRectWidth: 400.0,
      }),
    ).toEqual({ left: true, right: true });

    // At the right end (remaining <= 3px) right arrow disappears
    expect(
      computeTabStripScrollEdges({
        scrollLeft: 238,
        scrollWidth: 640,
        clientWidth: 400,
        contentRectWidth: 640.25,
        viewportRectWidth: 400.0,
      }),
    ).toEqual({ left: true, right: false });
  });

  it("falls back cleanly to integer scrollWidth - clientWidth when rects are zero", () => {
    expect(
      computeTabStripScrollEdges({
        scrollLeft: 0,
        scrollWidth: 203,
        clientWidth: 200,
        contentRectWidth: 0,
        viewportRectWidth: 0,
      }),
    ).toEqual({ left: false, right: false });

    expect(
      computeTabStripScrollEdges({
        scrollLeft: 0,
        scrollWidth: 204,
        clientWidth: 200,
        contentRectWidth: 0,
        viewportRectWidth: 0,
      }),
    ).toEqual({ left: false, right: true });
  });
});
