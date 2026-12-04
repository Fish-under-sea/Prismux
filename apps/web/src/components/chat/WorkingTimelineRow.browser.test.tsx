import {
  THINKING_PHRASES,
  THINKING_PHRASE_ROTATION_INTERVAL_MS,
  applyPrismuxAppearanceToDocument,
  clearPrismuxAppearanceFromDocument,
  contrastRatioHex,
  normalizeAppearanceConfig,
} from "@prismux/appearance";
import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { GTProvider, initializeGT } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import "@prismux/appearance/styles.css";
import "~/index.css";
import { PrismuxRuntimeProvider } from "~/prismux/PrismuxRuntimeProvider";
import { act, fakeTimers, render } from "../../../test/render";
import { resolveWorkStepsPolicy } from "./dshWorkSteps.logic";
import { PRTS_NEURON_ICON_DATA_URL, PRTS_NEURON_STATIC_DATA_URL } from "./prtsNeuronIcon";
import { PrtsNeuronWorkingIcon, WorkingTimelineRow } from "./TimelineWorkGroupRows";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
} from "./timelineRowContext";

const ENV_LOCAL = EnvironmentId.make("env-local");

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

function makeSharedState(options?: {
  readonly locale?: string;
  readonly omitWorkStepsPolicy?: boolean;
}): TimelineRowSharedState {
  const base: TimelineRowSharedState = {
    pendingApprovals: new Map(),
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "24-hour",
    routeThreadKey: "env-local:thread-working-row",
    threadRef: {
      environmentId: ENV_LOCAL,
      threadId: ThreadId.make("thread-working-row"),
    },
    markdownCwd: "D:\\Fish-code\\Prismux",
    resolvedTheme: "dark",
    workspaceRoot: "D:\\Fish-code\\Prismux",
    skills: [],
    runs: [],
    activeThreadEnvironmentId: ENV_LOCAL,
    onRevertToTurnCount: () => undefined,
    onUseArtifactTemplate: () => undefined,
    onSendAppMessage: undefined,
    onAppFullscreenChange: () => undefined,
    onRunShellCommand: undefined,
    findActive: false,
    onImageExpand: () => undefined,
    onFileOpen: () => undefined,
    onFileDownload: () => undefined,
    openPullRequest: () => undefined,
    onOpenToolDiff: () => undefined,
    onOpenTurnDiff: undefined,
    renderHtmlRender: undefined,
    turnItemSource: undefined,
    onOpenThread: () => undefined,
    workflowOpening: null,
    onForkFromRun: undefined,
    onToggleTurnFold: () => undefined,
    onToggleAttemptFold: () => undefined,
    onToggleWorkGroup: () => undefined,
    onToggleWorkEntry: () => undefined,
    onCancelWorktreeSetup: null,
    retryableWorkspacePreparationRunIds: new Set(),
    onRetryWorkspacePreparation: null,
    onWorktreeSetupWorkLocally: null,
    onOpenWorktreeSetupTerminal: null,
    workGroupViewState: {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
    locale: options?.locale ?? "zh-CN",
    turnDisclosureResetCount: 0,
  };
  return options?.omitWorkStepsPolicy
    ? base
    : { ...base, workStepsPolicy: resolveWorkStepsPolicy("standard") };
}

const LIVE_ACTIVITY: TimelineRowActivityState = {
  isWorking: true,
  isCompacting: false,
  isRevertingCheckpoint: false,
  backgroundWorktreeSetup: null,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  latestRunId: null,
  liveAnswerPreview: null,
};

function WorkingRowHarness({
  row,
  locale = "zh-CN",
  omitWorkStepsPolicy = false,
  activity = LIVE_ACTIVITY,
}: {
  readonly row: Extract<TimelineRow, { kind: "working" }>;
  readonly locale?: string;
  readonly omitWorkStepsPolicy?: boolean;
  readonly activity?: TimelineRowActivityState;
}) {
  const shared = makeSharedState({ locale, omitWorkStepsPolicy });
  return (
    <GTProvider locale={locale.startsWith("zh") ? "zh" : "en"} translations={{}}>
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={activity}>
          <div
            data-testid="working-stage"
            data-pmx-glass-zone="mainCanvas"
            className="w-[560px] bg-background p-6 text-foreground"
          >
            <WorkingTimelineRow row={row} />
          </div>
        </TimelineRowActivityCtx>
      </TimelineRowCtx>
    </GTProvider>
  );
}

describe("WorkingTimelineRow PRTS neuron icon & smooth GPU shimmer browser verification", () => {
  it("decodes both inline 64x64 GIF payloads with zero external requests, keeps icon unclipped without text overlap, and runs non-stepped GPU shimmer with reduced-motion fallback", async () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(960, 480);
    const session = cdp();
    using _cleanup = {
      [Symbol.dispose]() {
        clearPrismuxAppearanceFromDocument(document);
      },
    };
    applyPrismuxAppearanceToDocument(normalizeAppearanceConfig({ themeMode: "dark" }), {
      document,
      syncDarkClass: true,
    });

    const imgEntriesBefore = performance
      .getEntriesByType("resource")
      .filter((entry) => (entry as PerformanceResourceTiming).initiatorType === "img").length;

    try {
      await using _screen = await render(
        <WorkingRowHarness
          row={{
            kind: "working",
            id: "working-prts-live",
            createdAt: "2026-11-26T10:00:00.000Z",
            dshStyle: true,
            showDividerAbove: true,
          }}
        />,
        { router: "/" },
      );

      const bar = document.querySelector<HTMLElement>('[data-running-status-bar="true"]')!;
      const slot = document.querySelector<HTMLElement>('[data-prts-neuron-slot="true"]')!;
      const img = document.querySelector<HTMLImageElement>('img[data-prts-neuron-icon="true"]')!;
      const shimmerLabel = document.querySelector<HTMLElement>('[data-running-shimmer="true"]')!;
      const track = shimmerLabel.querySelector<HTMLElement>(".pmx-running-shimmer-track")!;
      const beam = shimmerLabel.querySelector<HTMLElement>('[data-running-shimmer-beam="true"]')!;
      const counter = shimmerLabel.querySelector<HTMLElement>(".pmx-running-shimmer-counter")!;

      expect(bar).not.toBeNull();
      expect(slot).not.toBeNull();
      expect(img).not.toBeNull();
      expect(bar.textContent).toContain("正在处理，用时 ");
      expect(bar.textContent).toContain(" ···");

      // 1. Animated GIF genuinely decodes in Chromium at 64x64 with 0 external image requests
      await expect
        .poll(() => img.complete && img.naturalWidth === 64 && img.naturalHeight === 64)
        .toBe(true);
      expect(img.currentSrc).toBe(PRTS_NEURON_ICON_DATA_URL);
      expect(img.src.startsWith("data:image/gif;base64,")).toBe(true);

      const imgEntriesAfter = performance
        .getEntriesByType("resource")
        .filter((entry) => (entry as PerformanceResourceTiming).initiatorType === "img");
      expect(imgEntriesAfter.length).toBe(imgEntriesBefore);
      expect(
        performance
          .getEntriesByType("resource")
          .some((entry) => entry.name.includes("hdslb.com") || entry.name.endsWith(".gif")),
      ).toBe(false);

      // 2. Geometry: scaled 32x32 icon stays strictly inside slot & bar without clipping or overlapping text
      const barRect = bar.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      const imgRect = img.getBoundingClientRect();
      const labelRect = shimmerLabel.getBoundingClientRect();

      expect(barRect.height).toBeGreaterThanOrEqual(28);
      expect(barRect.height).toBeLessThanOrEqual(36);
      expect(imgRect.width).toBeGreaterThanOrEqual(31.5);
      expect(imgRect.width).toBeLessThanOrEqual(32.5);
      expect(imgRect.height).toBeGreaterThanOrEqual(31.5);
      expect(imgRect.height).toBeLessThanOrEqual(32.5);
      expect(imgRect.left).toBeGreaterThanOrEqual(barRect.left - 0.5);
      expect(imgRect.right).toBeLessThanOrEqual(barRect.right + 0.5);
      expect(imgRect.top).toBeGreaterThanOrEqual(barRect.top - 0.5);
      expect(imgRect.bottom).toBeLessThanOrEqual(barRect.bottom + 0.5);
      expect(imgRect.left).toBeGreaterThanOrEqual(slotRect.left - 0.5);
      expect(imgRect.right).toBeLessThanOrEqual(slotRect.right + 0.5);
      expect(imgRect.right).toBeLessThanOrEqual(labelRect.left - 4);

      // 3. Smooth GPU shimmer runs with non-stepped timing function and transform-only keyframes
      await expect
        .poll(() => shimmerLabel.style.getPropertyValue("--visible-animation-state"))
        .toBe("running");

      const beamStyle = getComputedStyle(beam);
      const counterStyle = getComputedStyle(counter);
      expect(beamStyle.animationName).toBe("pmx-running-shimmer-sweep");
      expect(beamStyle.animationTimingFunction).not.toContain("steps(");
      expect(beamStyle.animationPlayState).toBe("running");
      expect(counterStyle.animationName).toBe("pmx-running-shimmer-counter");
      expect(counterStyle.animationTimingFunction).not.toContain("steps(");

      const beamAnims = beam.getAnimations();
      const counterAnims = counter.getAnimations();
      expect(beamAnims.length).toBe(1);
      expect(counterAnims.length).toBe(1);
      expect(beamAnims[0]?.playState).toBe("running");
      expect(counterAnims[0]?.playState).toBe("running");

      for (const anim of [...beamAnims, ...counterAnims]) {
        const frames = (anim.effect as KeyframeEffect).getKeyframes();
        expect(frames.length).toBeGreaterThanOrEqual(2);
        for (const frame of frames) {
          expect(typeof frame.transform).toBe("string");
          expect(frame.transform).toContain("translate3d(");
          expect(frame.backgroundPosition).toBeUndefined();
        }
      }

      // 4. Emulate prefers-reduced-motion: reduce -> static 64x64 frame-0 GIF decodes & shimmer pauses/hides
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });

      await expect.poll(() => img.currentSrc).toBe(PRTS_NEURON_STATIC_DATA_URL);
      await expect
        .poll(() => img.complete && img.naturalWidth === 64 && img.naturalHeight === 64)
        .toBe(true);
      await expect
        .poll(() => shimmerLabel.style.getPropertyValue("--visible-animation-state"))
        .toBe("paused");
      expect(getComputedStyle(track).display).toBe("none");
      expect(beam.getAnimations().length).toBe(0);
      expect(counter.getAnimations().length).toBe(0);

      // 5. Restore motion preference -> animated GIF & GPU shimmer resume cleanly
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
      await expect.poll(() => img.currentSrc).toBe(PRTS_NEURON_ICON_DATA_URL);
      await expect
        .poll(() => shimmerLabel.style.getPropertyValue("--visible-animation-state"))
        .toBe("running");
      await expect.poll(() => beam.getAnimations().length).toBe(1);
    } finally {
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
    }
  });

  it("maintains WCAG >= 4.5:1 contrast for both base and shimmer text and zero nested backdrop-filter across Light, Dark, Light Glass, and Dark Glass surfaces", async () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(960, 480);
    using _cleanup = {
      [Symbol.dispose]() {
        clearPrismuxAppearanceFromDocument(document);
      },
    };

    const surfaces = [
      {
        name: "light",
        config: normalizeAppearanceConfig({ themeMode: "light" }),
        fallbackBgHex: "#ffffff",
      },
      {
        name: "dark",
        config: normalizeAppearanceConfig({ themeMode: "dark" }),
        fallbackBgHex: "#0d0e11",
      },
      {
        name: "light-glass",
        config: normalizeAppearanceConfig({
          themeMode: "glass",
          glassBasePolarity: "light",
          glassPreset: "balanced",
          glassThemeBase: "sakura-drift",
        }),
        fallbackBgHex: "#f4f4f5",
      },
      {
        name: "dark-glass",
        config: normalizeAppearanceConfig({
          themeMode: "glass",
          glassBasePolarity: "dark",
          glassPreset: "balanced",
          glassThemeBase: "starry-violet",
        }),
        fallbackBgHex: "#181a24",
      },
    ] as const;

    await using _screen = await render(
      <WorkingRowHarness
        row={{
          kind: "working",
          id: "working-theme-audit",
          createdAt: "2026-11-26T10:00:00.000Z",
          dshStyle: true,
          showDividerAbove: true,
        }}
      />,
      { router: "/" },
    );

    const stage = document.querySelector<HTMLElement>('[data-testid="working-stage"]')!;
    const root = document.querySelector<HTMLElement>('[data-running-status="true"]')!;
    const divider = document.querySelector<HTMLElement>('[data-running-divider="true"]')!;
    const bar = document.querySelector<HTMLElement>('[data-running-status-bar="true"]')!;
    const shimmerText = document.querySelector<HTMLElement>(".pmx-running-shimmer-text")!;

    for (const surface of surfaces) {
      applyPrismuxAppearanceToDocument(surface.config, {
        document,
        syncDarkClass: true,
      });

      const stageBgRgba = parseCssRgba(getComputedStyle(stage).backgroundColor);
      const fallbackBgRgba = parseCssRgba(surface.fallbackBgHex);
      const effectiveBgRgb =
        stageBgRgba.a >= 0.99 ? stageBgRgba : blendOver(stageBgRgba, fallbackBgRgba);
      const effectiveBgHex = rgbToHexStr(effectiveBgRgb);

      const baseColorRgba = parseCssRgba(getComputedStyle(bar).color);
      const baseHex = rgbToHexStr(blendOver(baseColorRgba, effectiveBgRgb));
      const baseRatio = contrastRatioHex(baseHex, effectiveBgHex);
      expect(
        baseRatio,
        `${surface.name} base text contrast (${baseHex} on ${effectiveBgHex})`,
      ).toBeGreaterThanOrEqual(4.5);

      const highlightColorRgba = parseCssRgba(getComputedStyle(shimmerText).color);
      const highlightHex = rgbToHexStr(blendOver(highlightColorRgba, effectiveBgRgb));
      const highlightRatio = contrastRatioHex(highlightHex, effectiveBgHex);
      expect(
        highlightRatio,
        `${surface.name} shimmer highlight contrast (${highlightHex} on ${effectiveBgHex})`,
      ).toBeGreaterThanOrEqual(4.5);

      // Hairline 0.5px divider present
      expect(Number.parseFloat(getComputedStyle(divider).height)).toBeLessThanOrEqual(1);

      // Strictly zero nested backdrop-filter across the entire running-status subtree
      const subtree = [root, ...root.querySelectorAll<HTMLElement>("*")];
      for (const node of subtree) {
        expect(
          getComputedStyle(node).backdropFilter,
          `${surface.name} zero nested backdrop-filter on ${node.tagName}`,
        ).toBe("none");
      }
    }
  });

  it("mounts the unclipped PRTS icon on the non-DSH fallback row and degrades gracefully to inline SVG on image decode failure", async () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });
    await page.viewport(960, 480);
    using _cleanup = {
      [Symbol.dispose]() {
        clearPrismuxAppearanceFromDocument(document);
      },
    };
    applyPrismuxAppearanceToDocument(normalizeAppearanceConfig({ themeMode: "dark" }), {
      document,
      syncDarkClass: true,
    });

    // 1. Real Chromium decode error on corrupted GIF payload falls back cleanly to inline SVG
    {
      await using _brokenScreen = await render(
        <div className="bg-background p-6 text-foreground">
          <PrtsNeuronWorkingIcon
            animatedSrc="data:image/gif;base64,INVALID_CORRUPT_PAYLOAD"
            staticSrc="data:image/gif;base64,INVALID_CORRUPT_PAYLOAD"
          />
        </div>,
        { router: "/" },
      );

      await expect
        .poll(() => document.querySelector('[data-prts-neuron-fallback="true"]'))
        .not.toBeNull();
      expect(document.querySelector('img[data-prts-neuron-icon="true"]')).toBeNull();
      const svg = document.querySelector<SVGSVGElement>('[data-prts-neuron-fallback="true"]')!;
      expect(svg.getBoundingClientRect().width).toBeGreaterThanOrEqual(14);
    }

    // 2. Non-DSH fallback branch mounts PRTS icon unclipped & swaps to inline SVG if img errors
    {
      await using _legacyScreen = await render(
        <WorkingRowHarness
          locale="en-US"
          omitWorkStepsPolicy
          row={{
            kind: "working",
            id: "working-legacy-fallback",
            createdAt: "2026-11-26T10:00:00.000Z",
            dshStyle: false,
          }}
        />,
        { router: "/" },
      );

      const bar = document.querySelector<HTMLElement>('[data-running-status-bar="true"]')!;
      const img = document.querySelector<HTMLImageElement>('img[data-prts-neuron-icon="true"]')!;
      const shimmerLabel = document.querySelector<HTMLElement>('[data-running-shimmer="true"]')!;

      expect(bar.textContent).toContain("Working for ");
      await expect
        .poll(() => img.complete && img.naturalWidth === 64 && img.naturalHeight === 64)
        .toBe(true);

      const barRect = bar.getBoundingClientRect();
      const imgRect = img.getBoundingClientRect();
      const labelRect = shimmerLabel.getBoundingClientRect();
      expect(imgRect.left).toBeGreaterThanOrEqual(barRect.left - 0.5);
      expect(imgRect.right).toBeLessThanOrEqual(labelRect.left - 4);

      await act(async () => {
        img.dispatchEvent(new Event("error"));
      });

      await expect
        .poll(() => document.querySelector('[data-prts-neuron-fallback="true"]'))
        .not.toBeNull();
      expect(document.querySelector('img[data-prts-neuron-icon="true"]')).toBeNull();
    }
  });

  it("renders custom thinking GIF from appearance config with adaptive height, pixel-crisp rendering, reduced-motion static PNG source, and graceful fallback to PRTS icon on error", async () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(960, 480);
    const session = cdp();
    const prevStorage = window.localStorage.getItem("prismux.appearance.v1");
    using _cleanup = {
      [Symbol.dispose]() {
        if (prevStorage === null) {
          window.localStorage.removeItem("prismux.appearance.v1");
        } else {
          window.localStorage.setItem("prismux.appearance.v1", prevStorage);
        }
        clearPrismuxAppearanceFromDocument(document);
      },
    };

    const customStaticPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    window.localStorage.setItem(
      "prismux.appearance.v1",
      JSON.stringify(
        normalizeAppearanceConfig({
          themeMode: "dark",
          thinkingIndicator: {
            mode: "custom",
            displaySizePx: 44,
            pixelCrisp: true,
            revision: "inline-test-rev",
            width: 64,
            height: 64,
            originalWidth: 64,
            originalHeight: 64,
            originalBytes: 1024,
            optimizedBytes: 512,
            frameCount: 4,
            inlineGifDataUrl: PRTS_NEURON_ICON_DATA_URL,
            inlineStaticDataUrl: customStaticPng,
          },
        }),
      ),
    );

    try {
      await using _screen = await render(
        <PrismuxRuntimeProvider>
          <WorkingRowHarness
            row={{
              kind: "working",
              id: "working-custom-gif",
              createdAt: "2026-11-26T10:00:00.000Z",
              dshStyle: true,
              showDividerAbove: true,
            }}
          />
        </PrismuxRuntimeProvider>,
        { router: "/" },
      );

      const bar = document.querySelector<HTMLElement>('[data-running-status-bar="true"]')!;
      const img = document.querySelector<HTMLImageElement>('img[data-thinking-custom-gif="true"]')!;
      expect(bar).not.toBeNull();
      expect(img).not.toBeNull();

      await expect.poll(() => img.complete && img.naturalWidth > 0).toBe(true);
      expect(img.dataset.pixelCrisp).toBe("true");
      expect(getComputedStyle(img).imageRendering).toBe("pixelated");

      // Bar grows smoothly to accommodate 44px sprite with zero clipping
      const barRect = bar.getBoundingClientRect();
      const imgRect = img.getBoundingClientRect();
      expect(imgRect.height).toBeGreaterThanOrEqual(43.5);
      expect(imgRect.height).toBeLessThanOrEqual(44.5);
      expect(barRect.height).toBeGreaterThanOrEqual(44);
      expect(imgRect.top).toBeGreaterThanOrEqual(barRect.top - 0.5);
      expect(imgRect.bottom).toBeLessThanOrEqual(barRect.bottom + 0.5);

      // Reduced motion switches seamlessly to static PNG source
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      await expect.poll(() => img.currentSrc).toBe(customStaticPng);

      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });

      // Dispatching error on custom GIF gracefully falls back to built-in PRTS neuron icon
      await act(async () => {
        img.dispatchEvent(new Event("error"));
      });

      await expect
        .poll(() => document.querySelector('img[data-thinking-custom-gif="true"]'))
        .toBeNull();
      const fallbackPrtsImg = document.querySelector<HTMLImageElement>(
        'img[data-prts-neuron-icon="true"]',
      );
      expect(fallbackPrtsImg).not.toBeNull();
      expect(fallbackPrtsImg?.src).toBe(PRTS_NEURON_ICON_DATA_URL);
    } finally {
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
    }
  });

  it("M5: rotates playful thinking phrases every 4.5s without resetting timer, respects prefers-reduced-motion, and locks to 正在处理 when phraseRotation is disabled", async () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(960, 480);
    const session = cdp();
    const prevStorage = window.localStorage.getItem("prismux.appearance.v1");
    const knownZhPhrases = new Set(THINKING_PHRASES.map((entry) => entry.zh));
    const animateSpy = vi.spyOn(Element.prototype, "animate");

    using _cleanup = {
      [Symbol.dispose]() {
        animateSpy.mockRestore();
        if (prevStorage === null) {
          window.localStorage.removeItem("prismux.appearance.v1");
        } else {
          window.localStorage.setItem("prismux.appearance.v1", prevStorage);
        }
        clearPrismuxAppearanceFromDocument(document);
      },
    };

    try {
      // 1. Enabled rotation (default): starts on "正在处理", rotates every 4.5s without consecutive repeats,
      // keeps the WorkingTimer DOM element intact, and runs subtle fade+shift enter animation.
      window.localStorage.setItem(
        "prismux.appearance.v1",
        JSON.stringify(
          normalizeAppearanceConfig({
            themeMode: "dark",
            thinkingIndicator: { phraseRotation: true },
          }),
        ),
      );

      using _timers = fakeTimers({ now: Date.parse("2026-11-26T10:00:12.000Z") });

      {
        await using _screen = await render(
          <PrismuxRuntimeProvider>
            <WorkingRowHarness
              row={{
                kind: "working",
                id: "working-phrase-rotation-on",
                createdAt: "2026-11-26T10:00:00.000Z",
                dshStyle: true,
              }}
            />
          </PrismuxRuntimeProvider>,
          { router: "/" },
        );

        const bar = document.querySelector<HTMLElement>('[data-running-status-bar="true"]')!;
        const phraseNode = bar.querySelector<HTMLElement>('[data-thinking-phrase="true"]')!;
        const timerNode = bar.querySelector<HTMLElement>("span.tabular-nums")!;
        expect(phraseNode).not.toBeNull();
        expect(timerNode).not.toBeNull();
        expect(phraseNode.textContent).toBe("正在处理");
        expect(phraseNode.dataset.phraseRotation).toBe("on");
        expect(timerNode.textContent).toBe("12秒");

        let previousPhrase = phraseNode.textContent ?? "";
        animateSpy.mockClear();

        for (let step = 0; step < 6; step += 1) {
          await act(async () => {
            vi.advanceTimersByTime(THINKING_PHRASE_ROTATION_INTERVAL_MS);
          });
          const nextPhrase = phraseNode.textContent ?? "";
          expect(knownZhPhrases.has(nextPhrase)).toBe(true);
          expect(nextPhrase).not.toBe(previousPhrase);
          // Timer DOM node is never unmounted or reset across phrase swaps
          expect(bar.querySelector<HTMLElement>("span.tabular-nums")).toBe(timerNode);
          expect(timerNode.textContent).not.toBe("0秒");
          previousPhrase = nextPhrase;
        }
        expect(animateSpy).toHaveBeenCalled();

        // Under prefers-reduced-motion: reduce, phrases still swap silently with zero enter animation
        await session.send("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: "reduce" }],
        });
        animateSpy.mockClear();
        await act(async () => {
          vi.advanceTimersByTime(THINKING_PHRASE_ROTATION_INTERVAL_MS);
        });
        const reducedPhrase = phraseNode.textContent ?? "";
        expect(knownZhPhrases.has(reducedPhrase)).toBe(true);
        expect(reducedPhrase).not.toBe(previousPhrase);
        expect(animateSpy).not.toHaveBeenCalled();
      }

      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });

      // 2. Disabled rotation (`phraseRotation: false`): stays strictly locked on "正在处理"
      window.localStorage.setItem(
        "prismux.appearance.v1",
        JSON.stringify(
          normalizeAppearanceConfig({
            themeMode: "dark",
            thinkingIndicator: { phraseRotation: false },
          }),
        ),
      );

      {
        await using _screen = await render(
          <PrismuxRuntimeProvider>
            <WorkingRowHarness
              row={{
                kind: "working",
                id: "working-phrase-rotation-off",
                createdAt: "2026-11-26T10:00:04.000Z",
                dshStyle: true,
              }}
            />
          </PrismuxRuntimeProvider>,
          { router: "/" },
        );

        const bar = document.querySelector<HTMLElement>('[data-running-status-bar="true"]')!;
        const phraseNode = bar.querySelector<HTMLElement>('[data-thinking-phrase="true"]')!;
        expect(phraseNode.textContent).toBe("正在处理");
        expect(phraseNode.dataset.phraseRotation).toBe("off");

        await act(async () => {
          vi.advanceTimersByTime(THINKING_PHRASE_ROTATION_INTERVAL_MS * 5);
        });
        expect(phraseNode.textContent).toBe("正在处理");
        expect(bar.textContent).toContain("正在处理，用时 ");
      }
    } finally {
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
    }
  });
});
