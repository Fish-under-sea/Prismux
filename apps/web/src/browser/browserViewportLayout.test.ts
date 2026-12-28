import { describe, expect, it } from "vite-plus/test";

import {
  resizeBrowserViewportFromRail,
  resolveBrowserViewportLayout,
  resolveBrowserViewportTransform,
  resolveFittedBrowserViewport,
} from "./browserViewportLayout";
import { resolvePopoutWindowSize } from "./browserPopoutWindow";

describe("resolveBrowserViewportLayout", () => {
  it("preserves the last logical viewport when fitting a fill-mode surface", () => {
    expect(
      resolveFittedBrowserViewport({ _tag: "fill" }, { width: 320, height: 200, scale: 0.25 }),
    ).toEqual({ _tag: "freeform", width: 1280, height: 800 });
  });

  it("窄侧栏填充模式自动按桌面最低宽度等比缩放铺满，宽屏窗口保持 1:1", () => {
    const narrow = resolveBrowserViewportLayout({ width: 520, height: 960 }, { _tag: "fill" });
    expect(narrow.fillsPanel).toBe(true);
    expect(narrow.viewportX).toBe(0);
    expect(narrow.viewportY).toBe(0);
    expect(narrow.viewportWidth).toBe(520);
    expect(narrow.viewportHeight).toBe(960);
    expect(narrow.viewportWidth / narrow.viewportScale).toBeCloseTo(1280, 1);

    const wide = resolveBrowserViewportLayout({ width: 1920, height: 1000 }, { _tag: "fill" });
    expect(wide).toEqual({
      canvasWidth: 1920,
      canvasHeight: 1000,
      viewportX: 0,
      viewportY: 0,
      viewportWidth: 1920,
      viewportHeight: 1000,
      viewportScale: 1,
      fillsPanel: true,
    });
  });

  it("置顶浏览器窗口自动读取当前主窗尺寸并遵守最小宽高下限", () => {
    expect(
      resolvePopoutWindowSize({
        outerWidth: 1680,
        outerHeight: 1020,
        innerWidth: 1664,
        innerHeight: 980,
      }),
    ).toEqual({ width: 1680, height: 1020 });
    expect(
      resolvePopoutWindowSize({
        outerWidth: 0,
        outerHeight: 0,
        innerWidth: 280,
        innerHeight: 180,
      }),
    ).toEqual({ width: 340, height: 240 });
  });

  it("keeps the grabbed rail under the pointer across centered layout boundaries", () => {
    const available = { width: 1120, height: 818 };
    expect(
      resizeBrowserViewportFromRail(
        { width: 1120, height: 818 },
        { x: -100, y: -50 },
        available,
        1,
        "southeast",
      ),
    ).toEqual({ width: 920, height: 718 });
    expect(
      resizeBrowserViewportFromRail(
        { width: 800, height: 600 },
        { x: 300, y: 0 },
        { width: 1200, height: 800 },
        1,
        "east",
      ),
    ).toEqual({ width: 1300, height: 600 });
    expect(
      resizeBrowserViewportFromRail(
        { width: 560, height: 409 },
        { x: -100, y: 0 },
        available,
        2,
        "east",
      ),
    ).toEqual({ width: 460, height: 409 });
  });
});

describe("resolveBrowserViewportTransform", () => {
  it("keeps a full-detail guest at raster scale 1 while it draws at the fitted scale", () => {
    expect(resolveBrowserViewportTransform(1, true)).toBeUndefined();
    expect(resolveBrowserViewportTransform(0.6, false)).toBe("scale(0.6)");
    const values = resolveBrowserViewportTransform(0.6, true)
      ?.match(/^matrix3d\((.*)\)$/)?.[1]
      ?.split(",")
      .map(Number);
    // Column-major: the x and y columns keep their 0.6 screen terms and reach length 1 through z.
    expect(values?.slice(0, 2)).toEqual([0.6, 0]);
    expect(values?.slice(4, 6)).toEqual([0, 0.6]);
    expect(Math.hypot(...(values?.slice(0, 3) ?? []))).toBeCloseTo(1);
    expect(Math.hypot(...(values?.slice(4, 7) ?? []))).toBeCloseTo(1);
  });
});
