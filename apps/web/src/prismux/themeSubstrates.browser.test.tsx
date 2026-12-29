import {
  GLASS_THEME_BASE_IDS,
  InlineAppearanceStudio,
  LiquidGlassCard,
  ThemePaletteCard,
  applyGlassPreset,
  applyPrismuxAppearanceToDocument,
  clearPrismuxAppearanceFromDocument,
  contrastRatioHex,
  installPrismuxShellCutout,
  normalizeAppearanceConfig,
  type GlassThemeBase,
  type ThemeMode,
} from "@prismux/appearance";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "@prismux/appearance/styles.css";
import "~/index.css";
import { render } from "../../test/render";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { PrismuxRuntimeProvider, usePrismuxRuntime } from "./PrismuxRuntimeProvider";

function parseCssRgba(value: string): { r: number; g: number; b: number; a: number } {
  const match = value.match(
    /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i,
  );
  if (match) {
    return {
      r: Math.round(Number(match[1])),
      g: Math.round(Number(match[2])),
      b: Math.round(Number(match[3])),
      a: match[4] !== undefined ? Number(match[4]) : 1,
    };
  }
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error(`Unable to create 2D context to resolve CSS color: ${value}`);
  }
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, aByte = 0] = ctx.getImageData(0, 0, 1, 1).data;
  return { r, g, b, a: aByte / 255 };
}

function rgbToHexStr(rgb: { r: number; g: number; b: number }): string {
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

function blendOver(
  fg: { r: number; g: number; b: number; a: number },
  bg: { r: number; g: number; b: number },
): { r: number; g: number; b: number } {
  const alpha = Math.max(0, Math.min(1, fg.a));
  return {
    r: Math.round(fg.r * alpha + bg.r * (1 - alpha)),
    g: Math.round(fg.g * alpha + bg.g * (1 - alpha)),
    b: Math.round(fg.b * alpha + bg.b * (1 - alpha)),
  };
}

function SubstrateShellHarness() {
  return (
    <div
      data-testid="shell-root"
      style={{
        position: "relative",
        zIndex: 1,
        display: "flex",
        width: "1200px",
        height: "760px",
      }}
    >
      <aside
        data-app-sidebar="1"
        data-slot="sidebar"
        data-side="left"
        style={{ width: "240px", height: "100%", flexShrink: 0 }}
      >
        <div data-slot="sidebar-inner" style={{ height: "100%", padding: "12px" }}>
          <div
            data-testid="sidebar-active-card"
            data-sidebar-card="1"
            data-sidebar-card-active="1"
            style={{ padding: "8px 10px", borderRadius: "8px" }}
          >
            Active Thread
          </div>
        </div>
      </aside>

      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <header
          data-workspace-tabbar="1"
          style={{
            height: "42px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "0 12px",
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected="true"
            data-testid="topbar-active-tab"
            style={{ padding: "6px 12px", borderRadius: "8px" }}
          >
            Chief
          </button>
        </header>

        <div data-pmx-stage-frame="1" style={{ flex: 1, minHeight: 0, position: "relative" }}>
          <div
            data-pmx-inner-stage="1"
            style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column" }}
          >
            <main
              data-slot="sidebar-inset"
              data-pmx-has-canvas="1"
              style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
            >
              <div
                data-testid="main-canvas"
                data-pmx-glass-zone="mainCanvas"
                style={{
                  flex: 1,
                  padding: "20px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "16px",
                }}
              >
                <p
                  data-testid="primary-body-text"
                  className="text-foreground"
                  style={{ margin: 0, fontSize: "14px" }}
                >
                  Primary workbench prose sample for WCAG contrast audit.
                </p>

                <div
                  data-testid="work-panel"
                  data-pmx-work-panel="1"
                  data-pmx-glass-zone="workPanels"
                  style={{ padding: "14px", borderRadius: "12px", border: "1px solid transparent" }}
                >
                  Work Panel Surface
                  <div
                    role="tablist"
                    data-slot="tabs-list"
                    style={{ display: "inline-flex", gap: "4px" }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected="true"
                      data-slot="tabs-trigger"
                      data-active=""
                      data-testid="work-panel-active-pill"
                      style={{ padding: "4px 10px", borderRadius: "6px" }}
                    >
                      PR
                    </button>
                  </div>
                </div>

                <div
                  data-testid="composer"
                  data-pmx-composer-layout="agy"
                  style={{ padding: "12px", borderRadius: "16px", border: "1px solid transparent" }}
                >
                  Composer Surface
                </div>
              </div>
            </main>
          </div>
        </div>
      </div>
    </div>
  );
}

function InteractiveSubstratesWorkbench() {
  const { appearance, setAppearance, setThemeMode } = usePrismuxRuntime();
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex gap-2">
        <button type="button" data-testid="btn-light" onClick={() => setThemeMode("light")}>
          Light
        </button>
        <button type="button" data-testid="btn-dark" onClick={() => setThemeMode("dark")}>
          Dark
        </button>
        <button type="button" data-testid="btn-glass" onClick={() => setThemeMode("glass")}>
          Glass
        </button>
      </div>

      <div data-testid="inline-wrap">
        <InlineAppearanceStudio
          config={appearance}
          onChange={setAppearance}
          onThemeModeChange={(m: ThemeMode) => setThemeMode(m)}
        />
      </div>

      <div data-testid="palette-wrap">
        <ThemePaletteCard
          config={appearance}
          onChange={setAppearance}
          onOpenColorPicker={() => {}}
        />
      </div>

      <div data-testid="glass-card-wrap">
        <LiquidGlassCard
          config={appearance}
          onChange={setAppearance}
          onOpenColorPicker={() => {}}
          alwaysShow
        />
      </div>
    </div>
  );
}

const PATTERNED_SUBSTRATES: readonly Exclude<GlassThemeBase, "pure">[] = [
  "starry-violet",
  "emerald-stars",
  "sakura-drift",
  "ocean-caustics",
  "gilded-lunar",
];

describe("Theme Substrates — 1:1 AGY starNeko, rewritten poetic styles & all-mode sync", () => {
  it("同区嵌套只采样一次，透明定位层、独立面板和双层免责弹窗各自保留材质", async () => {
    using _cleanup = {
      [Symbol.dispose]() {
        clearPrismuxAppearanceFromDocument(document);
      },
    };
    await using screen = await render(
      <div>
        <div data-testid="work" data-pmx-glass-zone="workPanels">
          <section>
            <div data-testid="work-inner" data-pmx-work-panel="1" />
          </section>
          <div data-testid="other" data-pmx-glass-zone="overlays" />
        </div>
        <div data-testid="outer" data-pmx-glass-zone="overlays">
          <section>
            <div data-testid="nested" data-pmx-glass-zone="overlays" />
          </section>
        </div>
        <div data-testid="proxy" data-slot="popover-popup" data-pmx-overlay-shell="transparent">
          <div data-testid="popup" data-pmx-glass-zone="overlays">
            <div
              data-testid="popup-inner"
              data-pmx-overlay-shell="inner"
              className="backdrop-blur-xl"
            />
          </div>
        </div>
        <div
          data-testid="veil"
          data-pmx-waiver-modal-backdrop="true"
          style={{ backdropFilter: "blur(12px)" }}
        >
          <div
            data-testid="waiver"
            data-pmx-glass-zone="overlays"
            data-pmx-waiver-modal="true"
            style={{ backdropFilter: "blur(24px) saturate(160%)" }}
          />
        </div>
      </div>,
      { router: false },
    );
    const style = (id: string) =>
      getComputedStyle(screen.container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!);
    for (const polarity of ["dark", "light"] as const) {
      for (const base of GLASS_THEME_BASE_IDS) {
        const config = normalizeAppearanceConfig({
          themeMode: "glass",
          glassBasePolarity: polarity,
          glassPreset: "clear",
          glassThemeBase: base,
        });
        applyPrismuxAppearanceToDocument(config, { gpuAvailable: true, syncDarkClass: true });
        for (const id of ["work", "other", "outer", "popup"]) {
          expect(style(id).backdropFilter, id).toContain("blur(");
        }
        for (const id of ["work-inner", "nested", "proxy", "popup-inner"]) {
          expect(style(id).backdropFilter, id).toBe("none");
        }
        expect(style("nested").backgroundImage).toBe(style("outer").backgroundImage);
        expect(style("work-inner").backgroundColor).toBe(style("work").backgroundColor);
        expect(style("veil").backdropFilter).toContain("blur(12px)");
        expect(style("waiver").backdropFilter).toContain("blur(24px)");
        for (const opts of [{ gpuAvailable: false }, { reducedTransparency: true }]) {
          applyPrismuxAppearanceToDocument(config, { ...opts, syncDarkClass: true });
          for (const id of [
            "work",
            "work-inner",
            "other",
            "outer",
            "nested",
            "proxy",
            "popup",
            "popup-inner",
          ]) {
            expect(style(id).backdropFilter, id).toBe("none");
          }
        }
      }
    }
  });

  it("renders all 6 theme substrates across Dark Glass, Light Glass, Dark non-glass, Light non-glass, and Glass preset OFF with WCAG >= 4.5:1 text contrast", async () => {
    await page.viewport(1280, 820);
    const cutout = installPrismuxShellCutout(document);
    using _cleanup = {
      [Symbol.dispose]() {
        cutout.dispose();
        clearPrismuxAppearanceFromDocument(document);
      },
    };

    await using _screen = await render(<SubstrateShellHarness />);
    cutout.syncNow();

    const backdrop = document.querySelector<HTMLElement>('[data-pmx-shell-backdrop="1"]')!;
    expect(backdrop).toBeTruthy();
    const mainCanvas = document.querySelector<HTMLElement>('[data-testid="main-canvas"]')!;
    const workPanel = document.querySelector<HTMLElement>('[data-testid="work-panel"]')!;
    const activeRow = document.querySelector<HTMLElement>('[data-testid="sidebar-active-card"]')!;
    const activeTab = document.querySelector<HTMLElement>('[data-testid="topbar-active-tab"]')!;
    const activePill = document.querySelector<HTMLElement>(
      '[data-testid="work-panel-active-pill"]',
    )!;
    const bodyText = document.querySelector<HTMLElement>('[data-testid="primary-body-text"]')!;

    const modes = [
      {
        name: "dark-glass",
        config: (base: GlassThemeBase) =>
          normalizeAppearanceConfig({
            themeMode: "glass",
            glassBasePolarity: "dark",
            glassPreset: "balanced",
            glassThemeBase: base,
          }),
        expectedTheme: "dark",
        expectedGlass: "1",
      },
      {
        name: "light-glass",
        config: (base: GlassThemeBase) =>
          normalizeAppearanceConfig({
            themeMode: "glass",
            glassBasePolarity: "light",
            glassPreset: "balanced",
            glassThemeBase: base,
          }),
        expectedTheme: "light",
        expectedGlass: "1",
      },
      {
        name: "dark-solid",
        config: (base: GlassThemeBase) =>
          normalizeAppearanceConfig({
            themeMode: "dark",
            glassThemeBase: base,
          }),
        expectedTheme: "dark",
        expectedGlass: "0",
      },
      {
        name: "light-solid",
        config: (base: GlassThemeBase) =>
          normalizeAppearanceConfig({
            themeMode: "light",
            glassThemeBase: base,
          }),
        expectedTheme: "light",
        expectedGlass: "0",
      },
      {
        name: "glass-preset-off-dark",
        config: (base: GlassThemeBase) =>
          applyGlassPreset(
            normalizeAppearanceConfig({
              themeMode: "glass",
              glassBasePolarity: "dark",
              glassThemeBase: base,
            }),
            "off",
          ),
        expectedTheme: "dark",
        expectedGlass: "0",
      },
      {
        name: "glass-preset-off-light",
        config: (base: GlassThemeBase) =>
          applyGlassPreset(
            normalizeAppearanceConfig({
              themeMode: "glass",
              glassBasePolarity: "light",
              glassThemeBase: base,
            }),
            "off",
          ),
        expectedTheme: "light",
        expectedGlass: "0",
      },
    ] as const;

    for (const mode of modes) {
      for (const base of GLASS_THEME_BASE_IDS) {
        applyPrismuxAppearanceToDocument(mode.config(base), {
          document,
          syncDarkClass: true,
        });
        cutout.syncNow();

        expect(
          document.documentElement.getAttribute("data-pmx-theme"),
          `${mode.name}/${base} theme`,
        ).toBe(mode.expectedTheme);
        expect(
          document.documentElement.getAttribute("data-pmx-glass"),
          `${mode.name}/${base} glass`,
        ).toBe(mode.expectedGlass);
        expect(
          document.documentElement.getAttribute("data-pmx-glass-base"),
          `${mode.name}/${base} effective substrate`,
        ).toBe(base);

        const backdropBefore = getComputedStyle(backdrop, "::before");
        const bodyBefore = getComputedStyle(document.body, "::before");

        // Segmented active tab pills must always use white foreground in Dark/Dark-Glass and dark slate in Light/Light-Glass.
        const pillFgHex = rgbToHexStr(parseCssRgba(getComputedStyle(activePill).color));
        expect(pillFgHex, `${mode.name}/${base} segmented active pill fg`).toBe(
          mode.expectedTheme === "dark" ? "#ffffff" : "#0f172a",
        );

        if (base === "pure") {
          expect(backdropBefore.backgroundImage, `${mode.name}/pure backdrop::before`).toBe("none");
          expect(bodyBefore.backgroundImage, `${mode.name}/pure body::before`).toBe("none");
          continue;
        }

        // Every patterned substrate MUST visibly render on shell backdrop & ambient body canvas across ALL modes
        expect(
          backdropBefore.backgroundImage,
          `${mode.name}/${base} shell backdrop::before`,
        ).not.toBe("none");
        expect(bodyBefore.backgroundImage, `${mode.name}/${base} body::before`).not.toBe("none");
        expect(
          getComputedStyle(activeRow).backgroundImage,
          `${mode.name}/${base} sidebar active row`,
        ).not.toBe("none");
        expect(
          getComputedStyle(activeRow).boxShadow,
          `${mode.name}/${base} sidebar active row bar`,
        ).not.toBe("none");
        expect(
          getComputedStyle(activeRow).backdropFilter,
          `${mode.name}/${base} sidebar active row zero nested blur`,
        ).toBe("none");
        expect(
          getComputedStyle(activeTab).backgroundImage,
          `${mode.name}/${base} active tab`,
        ).not.toBe("none");
        expect(
          getComputedStyle(activeTab).boxShadow,
          `${mode.name}/${base} active tab underline`,
        ).not.toBe("none");
        expect(
          getComputedStyle(activeTab).backdropFilter,
          `${mode.name}/${base} active tab zero nested blur`,
        ).toBe("none");

        // In Non-Glass & Glass Preset OFF modes, central canvas & work panels must directly render the substrate texture
        if (mode.expectedGlass === "0") {
          expect(
            getComputedStyle(mainCanvas).backgroundImage,
            `${mode.name}/${base} mainCanvas bg-image`,
          ).not.toBe("none");
          expect(
            getComputedStyle(workPanel).backgroundImage,
            `${mode.name}/${base} workPanel bg-image`,
          ).not.toBe("none");
        }

        // WCAG >= 4.5:1 body text readability check against effective rendered surface
        const textRgba = parseCssRgba(getComputedStyle(bodyText).color);
        const surfaceBgRaw =
          mode.expectedGlass === "0"
            ? getComputedStyle(mainCanvas).backgroundColor
            : bodyBefore.backgroundColor;
        const canvasBgRgba = parseCssRgba(surfaceBgRaw);
        const effectiveTextHex = rgbToHexStr(blendOver(textRgba, canvasBgRgba));
        const canvasBgHex = rgbToHexStr(canvasBgRgba);
        expect(
          contrastRatioHex(effectiveTextHex, canvasBgHex),
          `${mode.name}/${base} contrast (${effectiveTextHex} on ${canvasBgHex})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("reproduces 1:1 AGY Antigravity-Dream-Skin starNeko palette, 135deg silk lines, active row & active tab in Dark and Light modes", async () => {
    await page.viewport(1280, 820);
    const cutout = installPrismuxShellCutout(document);
    using _cleanup = {
      [Symbol.dispose]() {
        cutout.dispose();
        clearPrismuxAppearanceFromDocument(document);
      },
    };

    await using _screen = await render(<SubstrateShellHarness />);
    cutout.syncNow();

    const backdrop = document.querySelector<HTMLElement>('[data-pmx-shell-backdrop="1"]')!;
    const activeRow = document.querySelector<HTMLElement>('[data-testid="sidebar-active-card"]')!;
    const activeTab = document.querySelector<HTMLElement>('[data-testid="topbar-active-tab"]')!;

    // 1. Dark non-glass starNeko: exact #151221 shell, #120f1c canvas, 135deg silk (no 108deg criss-cross), rgba(68,55,84,0.42) + #bda2f2 + #b99bea
    applyPrismuxAppearanceToDocument(
      normalizeAppearanceConfig({ themeMode: "dark", glassThemeBase: "starry-violet" }),
      { document, syncDarkClass: true },
    );
    cutout.syncNow();

    const darkRoot = getComputedStyle(document.documentElement);
    expect(darkRoot.getPropertyValue("--pmx-glass-base-shell-solid").trim().toLowerCase()).toBe(
      "#151221",
    );
    expect(darkRoot.getPropertyValue("--pmx-glass-base-canvas-color").trim().toLowerCase()).toBe(
      "#120f1c",
    );
    expect(rgbToHexStr(parseCssRgba(getComputedStyle(backdrop).backgroundColor))).toBe("#151221");

    const darkShellImg = getComputedStyle(backdrop, "::before").backgroundImage;
    expect(darkShellImg).toContain("135deg");
    expect(darkShellImg).toContain("data:image/svg+xml");
    expect(darkShellImg).not.toContain("108deg");

    const rowColor = parseCssRgba(getComputedStyle(activeRow).backgroundColor);
    expect({ r: rowColor.r, g: rowColor.g, b: rowColor.b }).toEqual({ r: 68, g: 55, b: 84 });
    expect(getComputedStyle(activeRow).boxShadow).toContain("rgb(189, 162, 242)");
    expect(getComputedStyle(activeTab).boxShadow).toContain("rgb(185, 155, 234)");

    // 2. Light non-glass starNeko: exact #f3edfc shell, #faf7ff pop base
    applyPrismuxAppearanceToDocument(
      normalizeAppearanceConfig({ themeMode: "light", glassThemeBase: "starry-violet" }),
      { document, syncDarkClass: true },
    );
    cutout.syncNow();

    const lightRoot = getComputedStyle(document.documentElement);
    expect(lightRoot.getPropertyValue("--pmx-glass-base-shell-solid").trim().toLowerCase()).toBe(
      "#f3edfc",
    );
    expect(lightRoot.getPropertyValue("--pmx-glass-base-pop-solid").trim().toLowerCase()).toBe(
      "#faf7ff",
    );
    expect(rgbToHexStr(parseCssRgba(getComputedStyle(backdrop).backgroundColor))).toBe("#f3edfc");

    // 3. All 5 patterned substrates render distinct palettes & artwork in both Dark and Light modes
    for (const polarity of ["dark", "light"] as const) {
      const shellColors = new Set<string>();
      const shellTextures = new Set<string>();
      for (const base of PATTERNED_SUBSTRATES) {
        applyPrismuxAppearanceToDocument(
          normalizeAppearanceConfig({ themeMode: polarity, glassThemeBase: base }),
          { document, syncDarkClass: true },
        );
        cutout.syncNow();
        shellColors.add(rgbToHexStr(parseCssRgba(getComputedStyle(backdrop).backgroundColor)));
        shellTextures.add(getComputedStyle(backdrop, "::before").backgroundImage);
      }
      expect(shellColors.size, `${polarity} distinct shell colors`).toBe(
        PATTERNED_SUBSTRATES.length,
      );
      expect(shellTextures.size, `${polarity} distinct shell artwork`).toBe(
        PATTERNED_SUBSTRATES.length,
      );
    }
  });

  it("同一透明度偏好只创建一份查询，切换偏好立即刷新并在卸载时退订", async () => {
    const query = "(prefers-reduced-transparency: reduce)";
    const media = window.matchMedia(query);
    const match = window.matchMedia.bind(window);
    let reduced = false;
    Object.defineProperty(media, "matches", { get: () => reduced });
    const listen = vi.spyOn(media, "addEventListener");
    const unsubscribe = vi.spyOn(media, "removeEventListener");
    const reads = vi.fn((value: string) => (value === query ? media : match(value)));
    vi.stubGlobal("matchMedia", reads);
    function Probe() {
      return <div data-testid="transparency-probe">{String(useMediaQuery(query))}</div>;
    }
    try {
      {
        await using screen = await render(<Probe />);
        await screen.rerender(<Probe />);
        await expect.element(page.getByTestId("transparency-probe")).toHaveTextContent("false");
        reduced = true;
        media.dispatchEvent(new Event("change"));
        await expect.element(page.getByTestId("transparency-probe")).toHaveTextContent("true");
        expect(reads.mock.calls.filter(([value]) => value === query)).toHaveLength(1);
        expect(listen).toHaveBeenCalledTimes(1);
      }
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("硬件合成停用时立即降级，恢复后保留用户玻璃预设，卸载时解除监听", async () => {
    const listeners = new Set<(available: boolean) => void>();
    vi.stubGlobal("desktopBridge", {
      ...window.desktopBridge,
      onGpuCompositingChange: (listener: (available: boolean) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });
    try {
      window.localStorage.clear();
      {
        await using _screen = await render(
          <PrismuxRuntimeProvider>
            <InteractiveSubstratesWorkbench />
          </PrismuxRuntimeProvider>,
        );
        await page.getByTestId("btn-glass").click();
        document
          .querySelector<HTMLButtonElement>(
            '[data-testid="glass-card-wrap"] [data-glass-preset="balanced"]',
          )!
          .click();
        const root = document.documentElement;
        const filter = () => root.style.getPropertyValue("--pmx-glass-zone-composer-backdrop");
        await expect.poll(filter).toContain("blur(");
        const before = filter();
        expect(listeners.size).toBe(1);
        for (const update of listeners) update(false);
        await expect.poll(() => root.dataset.pmxGpu).toBe("0");
        expect(root.dataset.pmxMode).toBe("glass");
        expect(filter()).toBe("none");
        for (const update of listeners) update(true);
        await expect.poll(filter).toBe(before);
        expect(root.dataset.pmxGpu).toBe("1");
      }
      expect(listeners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      clearPrismuxAppearanceFromDocument(document);
      window.localStorage.clear();
    }
  });

  it("preserves Light, Dark, and Glass Preset OFF modes when selecting substrates interactively and syncs InlineAppearanceStudio, ThemePaletteCard & LiquidGlassCard", async () => {
    await page.viewport(1280, 900);
    window.localStorage.clear();
    using _cleanup = {
      [Symbol.dispose]() {
        clearPrismuxAppearanceFromDocument(document);
        window.localStorage.clear();
      },
    };

    await using _screen = await render(
      <PrismuxRuntimeProvider>
        <InteractiveSubstratesWorkbench />
      </PrismuxRuntimeProvider>,
    );

    const inlineWrap = document.querySelector<HTMLElement>('[data-testid="inline-wrap"]')!;
    const paletteWrap = document.querySelector<HTMLElement>('[data-testid="palette-wrap"]')!;
    const glassCardWrap = document.querySelector<HTMLElement>('[data-testid="glass-card-wrap"]')!;

    // 1. Light mode + select starry-violet from InlineAppearanceStudio -> stays Light (NO auto-wake to Glass!)
    await page.getByTestId("btn-light").click();
    await expect.poll(() => document.documentElement.getAttribute("data-pmx-theme")).toBe("light");

    inlineWrap.querySelector<HTMLButtonElement>('[data-glass-theme-base="starry-violet"]')!.click();
    await expect
      .poll(() => document.documentElement.getAttribute("data-pmx-glass-base"))
      .toBe("starry-violet");
    expect(document.documentElement.getAttribute("data-pmx-mode")).toBe("light");
    expect(document.documentElement.getAttribute("data-pmx-glass")).toBe("0");
    expect(
      paletteWrap
        .querySelector('[data-glass-theme-base="starry-violet"]')!
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      glassCardWrap
        .querySelector('[data-glass-theme-base="starry-violet"]')!
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // 2. Dark mode + select emerald-stars from ThemePaletteCard -> stays Dark
    await page.getByTestId("btn-dark").click();
    await expect.poll(() => document.documentElement.getAttribute("data-pmx-theme")).toBe("dark");

    paletteWrap
      .querySelector<HTMLButtonElement>('[data-glass-theme-base="emerald-stars"]')!
      .click();
    await expect
      .poll(() => document.documentElement.getAttribute("data-pmx-glass-base"))
      .toBe("emerald-stars");
    expect(document.documentElement.getAttribute("data-pmx-mode")).toBe("dark");
    expect(document.documentElement.getAttribute("data-pmx-glass")).toBe("0");

    // 3. Glass mode + preset 'off' + select gilded-lunar from LiquidGlassCard -> stays preset 'off' & data-pmx-glass="0"
    await page.getByTestId("btn-glass").click();
    await expect.poll(() => document.documentElement.getAttribute("data-pmx-mode")).toBe("glass");

    glassCardWrap.querySelector<HTMLButtonElement>('[data-glass-preset="off"]')!.click();
    await expect.poll(() => document.documentElement.getAttribute("data-pmx-glass")).toBe("0");

    glassCardWrap
      .querySelector<HTMLButtonElement>('[data-glass-theme-base="gilded-lunar"]')!
      .click();
    await expect
      .poll(() => document.documentElement.getAttribute("data-pmx-glass-base"))
      .toBe("gilded-lunar");
    expect(document.documentElement.getAttribute("data-pmx-mode")).toBe("glass");
    expect(document.documentElement.getAttribute("data-pmx-glass")).toBe("0");
    expect(
      glassCardWrap.querySelector('[data-glass-preset="off"]')!.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      inlineWrap
        .querySelector('[data-glass-theme-base="gilded-lunar"]')!
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("preserves static pure-CSS substrates with zero blur under GPU=0 & reducedTransparency and keeps Z-0 wallpaper clear when wallpaper is active", async () => {
    await page.viewport(1280, 820);
    const cutout = installPrismuxShellCutout(document);
    using _cleanup = {
      [Symbol.dispose]() {
        cutout.dispose();
        clearPrismuxAppearanceFromDocument(document);
      },
    };

    await using _screen = await render(<SubstrateShellHarness />);
    cutout.syncNow();

    const backdrop = document.querySelector<HTMLElement>('[data-pmx-shell-backdrop="1"]')!;
    const mainCanvas = document.querySelector<HTMLElement>('[data-testid="main-canvas"]')!;

    for (const base of PATTERNED_SUBSTRATES) {
      // GPU=0 fallback: blur disabled, opaque solid substrate base + static CSS texture preserved
      applyPrismuxAppearanceToDocument(
        normalizeAppearanceConfig({
          themeMode: "glass",
          glassBasePolarity: "dark",
          glassPreset: "clear",
          glassThemeBase: base,
        }),
        { document, syncDarkClass: true, gpuAvailable: false },
      );
      cutout.syncNow();

      expect(document.documentElement.getAttribute("data-pmx-gpu")).toBe("0");
      expect(document.documentElement.getAttribute("data-pmx-glass-base")).toBe(base);
      expect(getComputedStyle(backdrop).backdropFilter).toBe("none");
      expect(getComputedStyle(backdrop, "::before").backgroundImage).not.toBe("none");
      expect(getComputedStyle(mainCanvas).backgroundImage).not.toBe("none");
      expect(parseCssRgba(getComputedStyle(backdrop).backgroundColor).a).toBe(1);
    }

    // Active wallpaper + Dark non-glass + starry-violet: body::before stays off so Z-0 wallpaper shines through,
    // while shell backdrop::before still renders the substrate texture over tinted chrome veil
    applyPrismuxAppearanceToDocument(
      normalizeAppearanceConfig({
        themeMode: "dark",
        glassThemeBase: "starry-violet",
      }),
      { document, syncDarkClass: true, wallpaperActive: true },
    );
    cutout.syncNow();

    expect(document.documentElement.getAttribute("data-pmx-wallpaper")).toBe("1");
    expect(document.documentElement.getAttribute("data-pmx-glass")).toBe("0");
    expect(document.documentElement.getAttribute("data-pmx-glass-base")).toBe("starry-violet");
    expect(getComputedStyle(document.body, "::before").content).toBe("none");
    expect(getComputedStyle(backdrop, "::before").backgroundImage).not.toBe("none");
  });
});
