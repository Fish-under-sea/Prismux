import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { ComposerSeasonalPropStage } from "./ComposerSeasonalPropStage";
import { getSeasonalBridgeState, updateSeasonalAtmosphereConfig } from "./seasonalSceneBridge";

it("隐藏时冻结节气粒子，唤醒后在原画布继续绘制", async () => {
  using _timers = fakeTimers();
  const root = document.documentElement;
  const previous = getSeasonalBridgeState().config;
  const oldOcclusion = root.dataset.pmxOccluded;
  delete root.dataset.pmxOccluded;
  updateSeasonalAtmosphereConfig({
    enabled: true,
    intensity: "full",
    previewOverride: "season:winter",
  });
  try {
    await using screen = await render(<ComposerSeasonalPropStage />, { router: false });
    const canvas = screen.container.querySelector<HTMLCanvasElement>("[data-pmx-ambient-canvas]")!;
    const context = canvas.getContext("2d")!;
    using draw = vi.spyOn(context, "drawImage");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(110);
    });
    expect(draw).toHaveBeenCalled();
    await act(async () => {
      root.dataset.pmxOccluded = "1";
      await Promise.resolve();
    });
    expect(canvas.isConnected).toBe(true);
    draw.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(draw).not.toHaveBeenCalled();
    await act(async () => {
      delete root.dataset.pmxOccluded;
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(110);
    });
    expect(draw).toHaveBeenCalled();
    expect(screen.container.querySelector("[data-pmx-ambient-canvas]")).toBe(canvas);
  } finally {
    if (oldOcclusion === undefined) delete root.dataset.pmxOccluded;
    else root.dataset.pmxOccluded = oldOcclusion;
    updateSeasonalAtmosphereConfig(previous);
  }
});
