import { describe, expect, it } from "vite-plus/test";

import { resolveTimelineMinimapBookmarkTriangleOffsetClass } from "./TimelineMinimap";

describe("TimelineMinimap pure layout helpers", () => {
  it("maps fisheye distance to non-overlapping GPU translate offsets for the solid triangle pointer", () => {
    expect(resolveTimelineMinimapBookmarkTriangleOffsetClass(null)).toBe("translate-x-[11px]");
    expect(resolveTimelineMinimapBookmarkTriangleOffsetClass(3)).toBe("translate-x-[11px]");
    expect(resolveTimelineMinimapBookmarkTriangleOffsetClass(2)).toBe("translate-x-[13px]");
    expect(resolveTimelineMinimapBookmarkTriangleOffsetClass(1)).toBe("translate-x-[19px]");
    expect(resolveTimelineMinimapBookmarkTriangleOffsetClass(0)).toBe("translate-x-[27px]");
  });
});
