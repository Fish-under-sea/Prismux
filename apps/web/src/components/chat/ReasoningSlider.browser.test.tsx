import {
  DEFAULT_APPEARANCE_CONFIG,
  PrismuxReasoningEffortSlider,
  ReasoningSliderCard,
  type AppearanceConfig,
} from "@prismux/appearance";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "@prismux/appearance/styles.css";
import "~/index.css";
import { render } from "../../../test/render";

function createReasoningSliderTestScope(): Disposable {
  return {
    [Symbol.dispose]() {
      const root = document.documentElement;
      root.classList.remove("dark");
      root.removeAttribute("data-pmx-theme");
      root.removeAttribute("data-pmx-glass");
      root.removeAttribute("data-pmx-gpu");
      root.removeAttribute("data-prismux-gpu");
    },
  };
}

describe("PrismuxReasoningEffortSlider & ReasoningSliderCard (upstream v1.0.0 browser verification)", () => {
  it("supports continuous dragging (step=0.01), WAAPI acceleration, 16-frame runner scaling, keyboard nav & GPU-off static fallback", async () => {
    using _scope = createReasoningSliderTestScope();
    const root = document.documentElement;
    root.classList.add("dark");
    root.setAttribute("data-pmx-theme", "dark");

    const onChange = vi.fn();

    function Harness() {
      const [value, setValue] = useState("medium");
      return (
        <div className="p-8" style={{ width: 420 }}>
          <PrismuxReasoningEffortSlider
            modelId="grok-4"
            provider="xai"
            runnerPreference="auto"
            runnerSizePercent={110}
            options={["off", "low", "medium", "high", "max"]}
            value={value}
            locale="zh"
            showStops
            showRunner
            onChange={(next) => {
              setValue(next);
              onChange(next);
            }}
          />
        </div>
      );
    }

    await using screen = await render(<Harness />);
    const sliderRoot = document.querySelector<HTMLElement>('[data-pmx-reasoning-slider="1"]');
    expect(sliderRoot).not.toBeNull();
    expect(sliderRoot?.getAttribute("data-pmx-re-theme")).toBe("grok");
    expect(sliderRoot?.getAttribute("data-pmx-re-runner-id")).toBe("grok");
    expect(sliderRoot?.getAttribute("data-pmx-re-runner-size")).toBe("110");
    expect(sliderRoot?.style.getPropertyValue("--pmx-re-runner-frames")).toBe("16");
    expect(sliderRoot?.style.getPropertyValue("--pmx-re-runner-scale")).toBe("2.2");

    const rangeInput = document.querySelector<HTMLInputElement>(".pmx-re-input");
    expect(rangeInput).not.toBeNull();
    expect(rangeInput?.getAttribute("step")).toBe("0.01");

    // Stop pill clicks commit cleanly and mark Max full-bleed attribute
    await page.getByRole("button", { name: "Max" }).click();
    expect(onChange).toHaveBeenLastCalledWith("max");
    expect(sliderRoot?.getAttribute("data-pmx-re-top")).toBe("1");

    // Keyboard navigation updates committed effort & updates ARIA valuetext
    rangeInput!.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(onChange).toHaveBeenLastCalledWith("high");
    expect(rangeInput?.getAttribute("aria-valuetext")).toBe("High");

    // Pointer drag enters is-dragging cleanly and commits target stop on release
    const rect = rangeInput!.getBoundingClientRect();
    rangeInput!.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerId: 7,
        clientX: rect.left + rect.width * 0.25,
      }),
    );
    await vi.waitFor(() => {
      expect(sliderRoot?.getAttribute("data-pmx-re-dragging")).toBe("1");
    });
    rangeInput!.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerId: 7,
        clientX: rect.left + rect.width * 0.27,
      }),
    );
    rangeInput!.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        pointerId: 7,
        clientX: rect.left + rect.width * 0.27,
      }),
    );
    await vi.waitFor(() => {
      expect(sliderRoot?.getAttribute("data-pmx-re-dragging")).toBeNull();
      expect(onChange).toHaveBeenLastCalledWith("low");
    });

    // GPU=0 fallback freezes CSS runner animation and has zero backdrop-filter inside .pmx-re-*
    root.setAttribute("data-pmx-gpu", "0");
    const knob = document.querySelector<HTMLElement>(".pmx-re-knob");
    const track = document.querySelector<HTMLElement>(".pmx-re-track");
    expect(knob).not.toBeNull();
    expect(track).not.toBeNull();
    expect(getComputedStyle(knob!).animationName).toBe("none");
    expect(getComputedStyle(track!).backdropFilter).toBe("none");
    await expect.element(screen.getByTestId("pmx-re-current-label")).toHaveTextContent("Low");
  });

  it("renders interactive ReasoningSliderCard with all 12 choices, live preview & plain-orb size guard", async () => {
    using _scope = createReasoningSliderTestScope();
    const root = document.documentElement;
    root.setAttribute("data-pmx-theme", "light");

    const onChangeSpy = vi.fn();

    function SettingsCardHarness() {
      const [config, setConfig] = useState<AppearanceConfig>(DEFAULT_APPEARANCE_CONFIG);
      return (
        <div className="p-6" style={{ maxWidth: 820 }}>
          <ReasoningSliderCard
            config={config}
            onChange={(next) => {
              setConfig(next);
              onChangeSpy(next.reasoningSlider);
            }}
          />
        </div>
      );
    }

    await render(<SettingsCardHarness />);

    const badge = document.querySelector<HTMLElement>('[data-pmx-reasoning-slider-badge="1"]');
    expect(badge?.textContent).toBe("跟随模型 · 100%");
    expect(document.body.textContent).toContain("Qwen 娘");
    expect(document.body.textContent).not.toContain("千问娘");

    // DeepSeek default outfit switcher toggles ordinary vs winter live in "Follow model" mode
    const previewSlider = document.querySelector<HTMLElement>(
      '[data-pmx-reasoning-slider-preview="1"] [data-pmx-reasoning-slider="1"]',
    );
    expect(previewSlider?.getAttribute("data-pmx-re-runner-id")).toBe("deepseek");
    expect(previewSlider?.querySelector('[data-pmx-re-speed="1"]')).not.toBeNull();
    expect(previewSlider?.querySelector('[data-pmx-re-snow="1"]')).toBeNull();
    expect(
      document.querySelector('[data-pmx-deepseek-default-badge="deepseek"]'),
    ).not.toBeNull();

    const deepseekWinterDefaultRadio = document.querySelector<HTMLInputElement>(
      '[data-pmx-deepseek-default="deepseek-winter"]',
    );
    expect(deepseekWinterDefaultRadio).not.toBeNull();
    await userEvent.click(deepseekWinterDefaultRadio!);
    expect(badge?.textContent).toBe("跟随模型 · 冬装 · 100%");
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      preference: "auto",
      runnerSizePercent: 100,
      deepseekDefaultRunner: "deepseek-winter",
    });
    expect(previewSlider?.getAttribute("data-pmx-re-runner-id")).toBe("deepseek-winter");
    expect(previewSlider?.querySelector('[data-pmx-re-snow="1"]')).not.toBeNull();
    expect(previewSlider?.querySelector('[data-pmx-re-speed="1"]')).toBeNull();
    expect(
      document.querySelector('[data-pmx-deepseek-default-badge="deepseek-winter"]'),
    ).not.toBeNull();

    // Switch DeepSeek default back to ordinary runner
    const deepseekPlainDefaultRadio = document.querySelector<HTMLInputElement>(
      '[data-pmx-deepseek-default="deepseek"]',
    );
    expect(deepseekPlainDefaultRadio).not.toBeNull();
    await userEvent.click(deepseekPlainDefaultRadio!);
    expect(badge?.textContent).toBe("跟随模型 · 100%");
    expect(previewSlider?.getAttribute("data-pmx-re-runner-id")).toBe("deepseek");

    const winterRadio = document.querySelector<HTMLInputElement>(
      '[data-pmx-reasoning-choice="deepseek-winter"]',
    );
    expect(winterRadio).not.toBeNull();
    await userEvent.click(winterRadio!);
    expect(badge?.textContent).toBe("大肥鱼·冬装 · 100%");
    expect(onChangeSpy).toHaveBeenLastCalledWith({
      preference: "deepseek-winter",
      runnerSizePercent: 100,
      deepseekDefaultRunner: "deepseek",
    });

    // Preview slider updates immediately when fixed to deepseek-winter without touching any chat thread
    expect(previewSlider?.getAttribute("data-pmx-re-runner-id")).toBe("deepseek-winter");

    // Switching to plain-orb mode disables the size slider with explicit Chinese note
    const offRadio = document.querySelector<HTMLInputElement>('[data-pmx-reasoning-choice="off"]');
    expect(offRadio).not.toBeNull();
    await userEvent.click(offRadio!);
    const sizeSlider = document.querySelector<HTMLInputElement>(
      '[data-pmx-reasoning-size-slider="1"]',
    );
    expect(sizeSlider?.disabled).toBe(true);
    expect(previewSlider?.getAttribute("data-pmx-re-runner")).toBe("0");
    expect(document.body.textContent).toContain("当前为普通光球模式，人物大小不适用");

    // Reset button restores default { preference: 'auto', runnerSizePercent: 100, deepseekDefaultRunner: 'deepseek' }
    const resetBtn = document.querySelector<HTMLButtonElement>(
      '[data-pmx-reasoning-slider-reset="1"]',
    );
    expect(resetBtn?.disabled).toBe(false);
    await userEvent.click(resetBtn!);
    expect(badge?.textContent).toBe("跟随模型 · 100%");
    expect(sizeSlider?.disabled).toBe(false);
  });

  it("falls back to ordinary deepseek (普通大肥鱼) by default for unadapted models, switches to deepseek-winter when configured, and restores Gemini rainbow track", async () => {
    using _scope = createReasoningSliderTestScope();
    const root = document.documentElement;
    root.classList.add("dark");
    root.setAttribute("data-pmx-theme", "dark");

    await render(
      <div className="flex flex-col gap-6 p-6" style={{ width: 420 }}>
        <div data-testid="unadapted-slider">
          <PrismuxReasoningEffortSlider
            modelId="llama-3.3-70b-instruct"
            provider="custom-gateway"
            options={["low", "medium", "high"]}
            value="medium"
          />
        </div>
        <div data-testid="unadapted-winter-slider">
          <PrismuxReasoningEffortSlider
            modelId="llama-3.3-70b-instruct"
            provider="custom-gateway"
            deepseekDefaultRunner="deepseek-winter"
            options={["low", "medium", "high"]}
            value="medium"
          />
        </div>
        <div data-testid="gemini-slider">
          <PrismuxReasoningEffortSlider
            modelId="gemini-2.5-pro"
            provider="antigravity"
            options={["low", "medium", "high", "max"]}
            value="max"
          />
        </div>
      </div>,
    );

    const unadapted = document.querySelector<HTMLElement>(
      '[data-testid="unadapted-slider"] [data-pmx-reasoning-slider="1"]',
    );
    expect(unadapted?.getAttribute("data-pmx-re-theme")).toBe("deepseek");
    expect(unadapted?.getAttribute("data-pmx-re-runner-id")).toBe("deepseek");
    expect(unadapted?.getAttribute("data-pmx-re-runner-size")).toBe("100");

    const unadaptedWinter = document.querySelector<HTMLElement>(
      '[data-testid="unadapted-winter-slider"] [data-pmx-reasoning-slider="1"]',
    );
    expect(unadaptedWinter?.getAttribute("data-pmx-re-theme")).toBe("deepseek");
    expect(unadaptedWinter?.getAttribute("data-pmx-re-runner-id")).toBe("deepseek-winter");

    const gemini = document.querySelector<HTMLElement>(
      '[data-testid="gemini-slider"] [data-pmx-reasoning-slider="1"]',
    );
    expect(gemini?.getAttribute("data-pmx-re-theme")).toBe("gemini");
    expect(gemini?.getAttribute("data-pmx-re-runner-id")).toBe("gemini");
    const geminiTrack = gemini?.querySelector<HTMLElement>(".pmx-re-track");
    expect(geminiTrack).not.toBeNull();
    const darkBg = getComputedStyle(geminiTrack!).backgroundImage;
    expect(darkBg).toContain("linear-gradient");
    expect(darkBg).toContain("rgb(207, 56, 125)");
  });
});
