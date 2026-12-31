import "@prismux/appearance/styles.css";
import { useState } from "react";
import {
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
  ComposerMascotCard,
  SeasonalAtmosphereCard,
  type MascotCardConfig,
  type AppearanceConfig,
} from "@prismux/appearance";
import { SeasonalStatusBarBadge } from "./SeasonalStatusBarBuildup";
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

it("设置和侧栏共享彩蛋总开关，关闭后只保留卡头，再开启恢复范围和显示方式", async () => {
  const previous = getSeasonalBridgeState().config;
  function Settings() {
    const [config, setConfig] = useState<AppearanceConfig>({
      ...DEFAULT_APPEARANCE_CONFIG,
      seasonalAtmosphere: { ...DEFAULT_SEASONAL_ATMOSPHERE_CONFIG, enabled: true },
    });
    function apply(next: AppearanceConfig) {
      setConfig(next);
      updateSeasonalAtmosphereConfig(next.seasonalAtmosphere);
    }
    return (
      <>
        <SeasonalAtmosphereCard
          config={config}
          onChange={apply}
          liveBridge={{ contextPercent: 50 }}
        />
        {/* oxlint-disable-next-line shadcn/no-unknown-classes -- 复现右侧栏使用的 @prismux/appearance 样式容器。 */}
        <div className="pmx-appearance" style={{ width: 302 }}>
          <SeasonalAtmosphereCard
            config={config}
            onChange={apply}
            liveBridge={{ contextPercent: 50 }}
            compact
          />
        </div>
        <SeasonalStatusBarBadge />
        <ComposerSeasonalPropStage />
      </>
    );
  }
  updateSeasonalAtmosphereConfig({ enabled: true });
  try {
    await using screen = await render(<Settings />, { router: false });
    const full = screen.container.querySelector<HTMLElement>(
      '[data-pmx-seasonal-surface="settings"]',
    )!;
    const sidebar = screen.container.querySelector<HTMLElement>(
      '[data-pmx-seasonal-surface="sidebar"]',
    )!;
    async function press(panel: HTMLElement, selector: string) {
      await act(async () => {
        panel.querySelector<HTMLButtonElement>(selector)!.click();
      });
    }
    const toggle = "[data-pmx-seasonal-toggle]";
    for (const panel of [full, sidebar]) {
      const selected = panel.querySelector('[data-pmx-seasonal-intensity][aria-pressed="true"]')!;
      const other = panel.querySelector('[data-pmx-seasonal-intensity][aria-pressed="false"]')!;
      expect(getComputedStyle(selected).boxShadow).not.toBe(getComputedStyle(other).boxShadow);
      expect(
        panel.querySelector(".pmx-seasonal-dot")!.getBoundingClientRect().width,
      ).toBeGreaterThan(0);
      expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth + 1);
    }
    await press(full, '[data-pmx-seasonal-expand="presets"]');
    await press(sidebar, '[data-pmx-seasonal-expand="presets"]');
    for (const [group, count] of [
      ["seasons", 4],
      ["festivals", 12],
      ["terms", 24],
    ] as const) {
      await press(sidebar, `[data-pmx-seasonal-tab="${group}"]`);
      const choices = sidebar.querySelectorAll<HTMLButtonElement>(
        ".pmx-seasonal-grid [data-pmx-seasonal-preview]",
      );
      expect(choices.length).toBe(count);
      for (const choice of choices) {
        await act(async () => {
          choice.click();
        });
        expect(getSeasonalBridgeState().config.previewOverride).toBe(
          choice.dataset.pmxSeasonalPreview,
        );
        expect(choice.getAttribute("aria-pressed")).toBe("true");
      }
    }
    await press(sidebar, '[data-pmx-seasonal-tab="festivals"]');
    await press(sidebar, "[data-pmx-seasonal-newyear]");
    expect(full.textContent).toContain("新年快乐");
    await press(full, '[data-pmx-seasonal-preview="auto"]');
    expect(getSeasonalBridgeState().config.previewOverride).toBeNull();
    await press(full, '[data-pmx-seasonal-scope="western"]');
    await press(full, '[data-pmx-seasonal-intensity="badge-only"]');
    expect(screen.container.querySelector("[data-pmx-seasonal-roof-stage]")).toBeNull();
    expect(screen.container.querySelector("[data-pmx-seasonal-badge]")).not.toBeNull();
    await press(sidebar, toggle);
    for (const panel of [full, sidebar]) {
      expect(panel.children.length).toBe(1);
      expect(panel.querySelectorAll("button").length).toBe(1);
      expect(panel.querySelector(toggle)?.getAttribute("aria-checked")).toBe("false");
      expect(panel.querySelector("[data-pmx-seasonal-intensity]")).toBeNull();
    }
    expect(screen.container.querySelector("[data-pmx-seasonal-badge]")).toBeNull();
    await press(full, toggle);
    expect(getSeasonalBridgeState().config).toMatchObject({
      enabled: true,
      intensity: "badge-only",
      festivalScope: "western",
      previewOverride: null,
    });
    expect(sidebar.querySelector(toggle)?.getAttribute("aria-checked")).toBe("true");
    for (const panel of [full, sidebar]) {
      expect(panel.querySelector("[data-pmx-seasonal-grid]")).toBeNull();
    }
  } finally {
    updateSeasonalAtmosphereConfig(previous);
  }
});

it("只在选择固定角色后展示伴宠列表，总开关折叠时保留角色与大小", async () => {
  function Pets() {
    const [config, setConfig] = useState<MascotCardConfig>({
      enabled: true,
      mode: "peek-first",
      sizePx: 64,
      positionXRatio: 0.14,
      overrideHarnessId: null,
      seasonalInteractionEnabled: true,
    });
    return (
      <ComposerMascotCard
        compact
        installState="active"
        catalog={["Claude", "Gemini", "GPT"].map((displayName) => ({
          harnessId: displayName.toLowerCase(),
          displayName,
          status: "ready",
          hasAtlas: true,
        }))}
        config={config}
        detectedHarnessId="gemini"
        onPatchConfig={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
      />
    );
  }
  await using screen = await render(<Pets />, { router: false });
  const find = (selector: string) => screen.container.querySelector<HTMLButtonElement>(selector);
  const press = async (selector: string) =>
    act(async () => {
      find(selector)!.click();
    });
  const toggle = "[data-pmx-mascot-enabled-toggle]";
  expect(find("[data-pmx-mascot-grid]")).toBeNull();
  await press('[data-pmx-mascot-harness="fixed"]');
  expect(find('[data-pmx-mascot-harness="gemini"]')?.getAttribute("aria-pressed")).toBe("true");
  await press('[data-pmx-mascot-harness="gpt"]');
  await press('[data-pmx-mascot-size="80"]');
  await press(toggle);
  expect(screen.container.querySelectorAll("button").length).toBe(1);
  await press(toggle);
  expect(find('[data-pmx-mascot-harness="gpt"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(find('[data-pmx-mascot-size="80"]')?.getAttribute("aria-pressed")).toBe("true");
  await press('[data-pmx-mascot-harness="auto"]');
  expect(find("[data-pmx-mascot-grid]")).toBeNull();
  expect(screen.container.textContent).toContain("Gemini");
});
