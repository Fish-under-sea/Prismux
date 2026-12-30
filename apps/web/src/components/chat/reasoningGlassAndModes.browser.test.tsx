import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type ReasoningTranslationProvider,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import { GTProvider, initializeGT } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "@prismux/appearance/styles.css";
import "~/index.css";
import { render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import {
  DEFAULT_REASONING_TRANSLATION_TARGET_LANGUAGE,
  LOCAL_NMT_MODEL_ID,
  ReasoningTranslationMemoryCache,
  ReasoningTranslationRequestError,
  makeReasoningTranslationCacheKey,
  sharedReasoningTranslationCache,
  type ReasoningTranslateFn,
} from "../../prismux/reasoningTranslation";
import {
  ReasoningTranslationBody,
  type ReasoningDisplayFormat,
} from "../../prismux/ReasoningTranslationBody";
import { useState } from "react";
import type { WorkLogEntry } from "../../session-logic";
import { TooltipProvider } from "../ui/tooltip";
import { resolveWorkStepsPolicy } from "./dshWorkSteps.logic";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
} from "./timelineRowContext";

const ENV_LOCAL = EnvironmentId.make("env-local");
const RUN_1 = RunId.make("run-reasoning-glass");

type Rgba = readonly [number, number, number, number];
type Rgb = readonly [number, number, number];

let colorProbeCtx: CanvasRenderingContext2D | null = null;

function parseRgba(colorStr: string): Rgba {
  if (!colorProbeCtx) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    colorProbeCtx = canvas.getContext("2d", { willReadFrequently: true });
  }
  if (!colorProbeCtx) return [0, 0, 0, 1];
  colorProbeCtx.clearRect(0, 0, 1, 1);
  colorProbeCtx.fillStyle = "rgba(0, 0, 0, 0)";
  colorProbeCtx.fillStyle = colorStr;
  colorProbeCtx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = colorProbeCtx.getImageData(0, 0, 1, 1).data;
  return [r ?? 0, g ?? 0, b ?? 0, (a ?? 255) / 255];
}

function compositeOver(fg: Rgba, bg: Rgb): Rgb {
  const a = Math.min(1, Math.max(0, fg[3]));
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const linear = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function createGlassTestScope(): Disposable {
  return {
    [Symbol.dispose]() {
      const root = document.documentElement;
      root.classList.remove("dark");
      root.removeAttribute("data-pmx-theme");
      root.removeAttribute("data-pmx-glass");
      root.removeAttribute("data-pmx-wallpaper");
      root.removeAttribute("data-pmx-gpu");
      root.style.removeProperty("--pmx-accent");
      root.style.removeProperty("--pmx-card-bg");
      root.style.removeProperty("--pmx-overlay-bg");
      root.style.removeProperty("--pmx-glass-tint");
      root.style.removeProperty("--pmx-glass-border");
      sharedReasoningTranslationCache.clear();
      __resetClientSettingsPersistenceForTests();
      vi.restoreAllMocks();
    },
  };
}

function makeSharedState(resolvedTheme: "light" | "dark"): TimelineRowSharedState {
  return {
    pendingApprovals: new Map(),
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "24-hour",
    routeThreadKey: "env-local:thread-glass",
    threadRef: {
      environmentId: ENV_LOCAL,
      threadId: ThreadId.make("thread-glass"),
    },
    markdownCwd: "D:\\Fish-code\\Prismux",
    resolvedTheme,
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
    workStepsPolicy: resolveWorkStepsPolicy("standard"),
    locale: "zh-CN",
    turnDisclosureResetCount: 0,
  };
}

const IDLE_ACTIVITY: TimelineRowActivityState = {
  isWorking: false,
  isCompacting: false,
  isRevertingCheckpoint: false,
  backgroundWorktreeSetup: null,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  latestRunId: null,
  liveAnswerPreview: null,
};

function makeReasoningEntry(
  id: string,
  text: string,
  status: "completed" | "inProgress" = "completed",
): WorkLogEntry {
  const item: OrchestrationV2ProjectedTurnItem["item"] = {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread-glass"),
    runId: RUN_1,
    nodeId: NodeId.make(`node-${id}`),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: status === "inProgress" ? "running" : "completed",
    title: null,
    startedAt: DateTime.makeUnsafe("2026-11-29T05:00:00.000Z"),
    completedAt: status === "completed" ? DateTime.makeUnsafe("2026-11-29T05:00:03.000Z") : null,
    updatedAt: DateTime.makeUnsafe("2026-11-29T05:00:03.000Z"),
    type: "reasoning",
    text,
    streaming: status === "inProgress",
  };
  return {
    id,
    runId: RUN_1,
    createdAt: "2026-11-29T05:00:00.000Z",
    label: "Thinking",
    tone: "thinking",
    itemType: "reasoning",
    toolLifecycleStatus: status,
    detail: text,
    structuredPayload: item,
    projectedItem: {
      position: 0,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-glass"),
      sourceItemId: item.id,
      item,
    },
  };
}

function applyRootMode(options: {
  readonly theme: "light" | "dark";
  readonly glass: boolean;
  readonly gpuDisabled?: boolean | undefined;
}) {
  const root = document.documentElement;
  root.classList.toggle("dark", options.theme === "dark");
  root.setAttribute("data-pmx-theme", options.theme);
  if (options.glass) {
    root.setAttribute("data-pmx-glass", "1");
    root.setAttribute("data-pmx-wallpaper", "1");
  } else {
    root.removeAttribute("data-pmx-glass");
    root.removeAttribute("data-pmx-wallpaper");
  }
  if (options.gpuDisabled) {
    root.setAttribute("data-pmx-gpu", "0");
  } else {
    root.removeAttribute("data-pmx-gpu");
  }
  root.style.setProperty("--pmx-accent", options.theme === "dark" ? "#38bdf8" : "#2563eb");
  root.style.setProperty(
    "--pmx-card-bg",
    options.theme === "dark" ? "rgba(18, 22, 34, 0.78)" : "rgba(255, 255, 255, 0.84)",
  );
  root.style.setProperty(
    "--pmx-overlay-bg",
    options.theme === "dark" ? "rgba(16, 20, 32, 0.90)" : "rgba(255, 255, 255, 0.92)",
  );
  root.style.setProperty("--pmx-glass-tint", options.theme === "dark" ? "#121622" : "#ffffff");
  root.style.setProperty(
    "--pmx-glass-border",
    options.theme === "dark" ? "rgba(255, 255, 255, 0.16)" : "rgba(15, 23, 42, 0.14)",
  );
}

function setTranslationProvider(provider: ReasoningTranslationProvider) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    reasoningTranslationProvider: provider,
  });
}

describe("Reasoning unified liquid glass enclosure & orthogonal View original / Plain text modes", () => {
  it("推理展开时只采样一次，折叠时保持透明，明暗、玻璃和禁用 GPU 时对比度均不低于 4.5:1", async () => {
    using _scope = createGlassTestScope();
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(1200, 900);

    const englishReasoning =
      "**Inspecting capability discovery**\n\nDelegation requests target collaboration nodes and require capability discovery before routing.\n\n```ts\nexport const glass = true;\n```";

    for (const [src, dst] of [
      ["**Inspecting capability discovery**", "**检查能力发现**"],
      [
        "Delegation requests target collaboration nodes and require capability discovery before routing.",
        "代表团请求针对协作节点，需要在任务路由之前进行能力发现。绕过手动执行程序，调用所需的编排协议。",
      ],
      ["```ts\nexport const glass = true;\n```", "```ts\nexport const glass = true;\n```"],
    ] as const) {
      sharedReasoningTranslationCache.set(
        makeReasoningTranslationCacheKey({
          provider: "local_nmt",
          modelKey: `local_nmt:${LOCAL_NMT_MODEL_ID}`,
          targetLanguage: DEFAULT_REASONING_TRANSLATION_TARGET_LANGUAGE,
          fragmentText: src,
        }),
        dst,
      );
    }
    setTranslationProvider("local_nmt");

    const expandedEntry = makeReasoningEntry("reason-expanded", englishReasoning, "completed");
    const collapsedEntry = makeReasoningEntry(
      "reason-collapsed",
      "**Inspecting capability discovery**\nCheck routing nodes.",
      "completed",
    );
    const streamingEntry = makeReasoningEntry(
      "reason-streaming",
      "**Checking active reasoning**\nStreaming summary stays visible.",
      "inProgress",
    );

    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly theme: "light" | "dark";
      readonly glass: boolean;
      readonly wallpaperRgb: Rgb;
      readonly gpuDisabled?: boolean;
    }> = [
      { name: "light-solid", theme: "light", glass: false, wallpaperRgb: [255, 255, 255] },
      { name: "dark-solid", theme: "dark", glass: false, wallpaperRgb: [13, 14, 17] },
      { name: "light-glass", theme: "light", glass: true, wallpaperRgb: [16, 24, 48] },
      { name: "dark-glass", theme: "dark", glass: true, wallpaperRgb: [244, 184, 200] },
      {
        name: "dark-glass-gpu-off",
        theme: "dark",
        glass: true,
        wallpaperRgb: [244, 184, 200],
        gpuDisabled: true,
      },
    ];

    for (const scenario of scenarios) {
      applyRootMode({
        theme: scenario.theme,
        glass: scenario.glass,
        gpuDisabled: scenario.gpuDisabled,
      });
      const shared = makeSharedState(scenario.theme);

      await using _screen = await render(
        <GTProvider locale="zh" translations={{}}>
          <TooltipProvider>
            <div
              style={{
                background: `rgb(${scenario.wallpaperRgb.join(",")})`,
                padding: 20,
                width: 720,
              }}
            >
              <TimelineRowCtx value={shared}>
                <TimelineRowActivityCtx
                  value={{ ...IDLE_ACTIVITY, isWorking: true, latestRunId: RUN_1 }}
                >
                  <div data-pmx-glass-zone="mainCanvas" className="flex flex-col gap-3">
                    <SimpleWorkEntryRow
                      workEntry={collapsedEntry}
                      workspaceRoot="D:\\Fish-code\\Prismux"
                    />
                    <SimpleWorkEntryRow
                      workEntry={streamingEntry}
                      workspaceRoot="D:\\Fish-code\\Prismux"
                    />
                    <SimpleWorkEntryRow
                      workEntry={expandedEntry}
                      workspaceRoot="D:\\Fish-code\\Prismux"
                      autoExpandReasoning
                    />
                  </div>
                </TimelineRowActivityCtx>
              </TimelineRowCtx>
            </div>
          </TooltipProvider>
        </GTProvider>,
        { router: "/" },
      );

      const expandedCard = document.querySelector<HTMLElement>(
        '[data-work-entry-id="reason-expanded"]',
      )!;
      const expandedHeader = expandedCard.querySelector<HTMLElement>(
        '[data-disclosure-header="true"]',
      )!;
      const toolbar = expandedCard.querySelector<HTMLElement>(
        '[data-slot="reasoning-translation-toolbar"]',
      )!;
      const body = expandedCard.querySelector<HTMLElement>('[data-reasoning-body="true"]')!;
      const bodyContent = expandedCard.querySelector<HTMLElement>(
        '[data-slot="reasoning-translation-content"]',
      )!;
      const collapsedPill = document.querySelector<HTMLElement>(
        '[data-work-entry-id="reason-collapsed"]',
      )!;
      const collapsedTitle = collapsedPill.querySelector<HTMLElement>(
        '[data-reasoning-title="true"]',
      )!;
      const collapsedSummary = collapsedPill.querySelector<HTMLElement>(
        '[data-reasoning-summary-preview="true"]',
      )!;
      const streamingPill = document.querySelector<HTMLElement>(
        '[data-work-entry-id="reason-streaming"]',
      )!;
      const streamingTitle = streamingPill.querySelector<HTMLElement>(
        '[data-reasoning-title="true"]',
      )!;
      const streamingSummary = streamingPill.querySelector<HTMLElement>(
        '[data-reasoning-summary-preview="true"]',
      )!;

      expect(expandedCard, scenario.name).not.toBeNull();
      expect(expandedCard.getAttribute("data-reasoning-surface")).toBe("card");
      expect(expandedCard.classList.contains("pmx-reasoning-card")).toBe(true);
      expect(toolbar, scenario.name).not.toBeNull();
      expect(body.textContent).toContain("代表团请求针对协作节点");

      const canvas = collapsedPill.closest<HTMLElement>('[data-pmx-glass-zone="mainCanvas"]')!;
      const canvasBg = compositeOver(
        parseRgba(getComputedStyle(canvas).backgroundColor),
        scenario.wallpaperRgb,
      );
      const cardStyle = getComputedStyle(expandedCard);
      const headerStyle = getComputedStyle(expandedHeader);
      const toolbarStyle = getComputedStyle(toolbar);
      const pillStyle = getComputedStyle(collapsedPill);

      const expectBlur = scenario.glass && !scenario.gpuDisabled;
      if (expectBlur) {
        expect(cardStyle.backdropFilter, `${scenario.name} card blur`).toContain("blur(");
      } else {
        expect(cardStyle.backdropFilter, `${scenario.name} card no blur`).toBe("none");
      }
      // 折叠的推理步骤与相邻工具行共享主画布，不额外申请玻璃合成层。
      expect(collapsedPill.getAttribute("data-reasoning-surface")).toBe("pill");
      expect(pillStyle.backdropFilter, scenario.name).toBe("none");
      expect(parseRgba(pillStyle.backgroundColor)[3], scenario.name).toBe(0);

      // ZERO nested backdrop-filter inside .pmx-reasoning-card
      expect(headerStyle.backdropFilter, `${scenario.name} header no nested blur`).toBe("none");
      expect(toolbarStyle.backdropFilter, `${scenario.name} toolbar no nested blur`).toBe("none");
      const codeBlock = expandedCard.querySelector<HTMLElement>(".chat-markdown-codeblock");
      if (codeBlock) {
        expect(getComputedStyle(codeBlock).backdropFilter).toBe("none");
      }

      // Expanded body stays strictly enclosed inside the glass card bounding box
      const cardRect = expandedCard.getBoundingClientRect();
      const bodyRect = bodyContent.getBoundingClientRect();
      expect(bodyRect.top).toBeGreaterThanOrEqual(cardRect.top - 0.5);
      expect(bodyRect.bottom).toBeLessThanOrEqual(cardRect.bottom + 0.5);

      // WCAG >= 4.5:1 contrast across ALL 4 states + GPU fallback
      const cardEffectiveBg = compositeOver(parseRgba(cardStyle.backgroundColor), canvasBg);
      const bodyFg = compositeOver(parseRgba(getComputedStyle(bodyContent).color), cardEffectiveBg);
      expect(
        contrastRatio(bodyFg, cardEffectiveBg),
        `${scenario.name} expanded body contrast`,
      ).toBeGreaterThanOrEqual(4.5);

      const headerEffectiveBg = compositeOver(
        parseRgba(headerStyle.backgroundColor),
        cardEffectiveBg,
      );
      const expandedTitle = expandedHeader.querySelector<HTMLElement>(
        '[data-reasoning-title="true"]',
      )!;
      const expandedTitleFg = compositeOver(
        parseRgba(getComputedStyle(expandedTitle).color),
        headerEffectiveBg,
      );
      expect(
        contrastRatio(expandedTitleFg, headerEffectiveBg),
        `${scenario.name} expanded title contrast`,
      ).toBeGreaterThanOrEqual(4.5);

      // 背景透出时保持无描边的清晰字形，流式与完成态均可见且不退回透明或黑边描边。
      for (const label of [collapsedTitle, collapsedSummary, streamingTitle, streamingSummary]) {
        const style = getComputedStyle(label);
        expect(parseFloat(style.webkitTextStrokeWidth), `${scenario.name} no text-stroke`).toBe(0);
        expect(
          parseRgba(style.color)[3],
          `${scenario.name} visible non-transparent ink`,
        ).toBeGreaterThan(0.7);
      }
      expect(
        getComputedStyle(streamingSummary).color,
        `${scenario.name} streaming vs completed summary ink consistency`,
      ).toBe(getComputedStyle(collapsedSummary).color);
      if (!scenario.glass) {
        const pillEffectiveBg = compositeOver(parseRgba(pillStyle.backgroundColor), canvasBg);
        expect(
          contrastRatio(
            compositeOver(parseRgba(getComputedStyle(collapsedTitle).color), pillEffectiveBg),
            pillEffectiveBg,
          ),
          `${scenario.name} collapsed title contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("decouples View original/View translation from Plain text/Markdown when translation is enabled, copies active text, and keeps Plain text toggle working cleanly when translation is off", async () => {
    using _scope = createGlassTestScope();
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(1200, 900);
    applyRootMode({ theme: "dark", glass: true });

    const originalText = "**Check routing**\nInspect node capabilities before dispatch.";
    const translatedText = "**检查路由**\n在派发前核对节点能力。";
    sharedReasoningTranslationCache.set(
      makeReasoningTranslationCacheKey({
        provider: "local_nmt",
        modelKey: `local_nmt:${LOCAL_NMT_MODEL_ID}`,
        targetLanguage: DEFAULT_REASONING_TRANSLATION_TARGET_LANGUAGE,
        fragmentText: originalText,
      }),
      translatedText,
    );

    const copiedTexts: string[] = [];
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (value: string) => {
      copiedTexts.push(value);
    });

    setTranslationProvider("local_nmt");
    const entry = makeReasoningEntry("reason-dual-toggle", originalText, "completed");
    const shared = makeSharedState("dark");

    await using _screen = await render(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <div className="p-4" style={{ width: 760 }}>
            <TimelineRowCtx value={shared}>
              <TimelineRowActivityCtx value={IDLE_ACTIVITY}>
                <SimpleWorkEntryRow
                  workEntry={entry}
                  workspaceRoot="D:\\Fish-code\\Prismux"
                  autoExpandReasoning
                />
              </TimelineRowActivityCtx>
            </TimelineRowCtx>
          </div>
        </TooltipProvider>
      </GTProvider>,
      { router: "/" },
    );

    const card = document.querySelector<HTMLElement>('[data-work-entry-id="reason-dual-toggle"]')!;
    const getLangBtn = () =>
      card.querySelector<HTMLButtonElement>('[data-slot="reasoning-translation-toggle"]')!;
    const getFormatBtn = () =>
      card.querySelector<HTMLButtonElement>('[data-slot="reasoning-render-mode-toggle"]')!;
    const getCopyBtn = () =>
      card.querySelector<HTMLButtonElement>('[data-slot="reasoning-translation-copy"]')!;

    expect(getLangBtn()).not.toBeNull();
    expect(getFormatBtn()).not.toBeNull();
    expect(card.querySelector('[data-slot="reasoning-toolbar-divider"]')).not.toBeNull();

    // 1. Default state: Translated + Rich Markdown
    expect(getLangBtn().getAttribute("aria-pressed")).toBe("false");
    expect(getLangBtn().textContent).toContain("View original");
    expect(getFormatBtn().getAttribute("aria-pressed")).toBe("false");
    expect(getFormatBtn().textContent).toContain("Plain text");
    expect(card.querySelector('[data-reasoning-plain-text="true"]')).toBeNull();
    expect(card.querySelector("strong")?.textContent).toBe("检查路由");

    // Copy in translated Markdown mode -> copies translated text
    await userEvent.click(getCopyBtn());
    expect(copiedTexts.at(-1)).toBe(translatedText);

    // 2. Toggle Format -> Plain text (still Translated!)
    await userEvent.click(getFormatBtn());
    await vi.waitFor(() => {
      expect(getFormatBtn().getAttribute("aria-pressed")).toBe("true");
    });
    expect(getFormatBtn().textContent).toContain("Markdown");
    expect(getLangBtn().getAttribute("aria-pressed")).toBe("false");
    expect(getLangBtn().textContent).toContain("View original");
    expect(card.getAttribute("data-reasoning-expanded")).toBe("true");
    expect(card.querySelector('[data-reasoning-plain-text="true"]')?.textContent).toBe(
      translatedText,
    );

    // 3. Toggle Language -> Original (still Plain text!)
    await userEvent.click(getLangBtn());
    await vi.waitFor(() => {
      expect(getLangBtn().getAttribute("aria-pressed")).toBe("true");
    });
    expect(getLangBtn().textContent).toContain("View translation");
    expect(getFormatBtn().getAttribute("aria-pressed")).toBe("true");
    expect(getFormatBtn().textContent).toContain("Markdown");
    expect(card.querySelector('[data-reasoning-plain-text="true"]')?.textContent).toBe(
      originalText,
    );

    // Copy in original Plain text mode -> copies original text
    await userEvent.click(getCopyBtn());
    expect(copiedTexts.at(-1)).toBe(originalText);

    // 4. Toggle Format -> back to rich Markdown (still Original!)
    await userEvent.click(getFormatBtn());
    await vi.waitFor(() => {
      expect(getFormatBtn().getAttribute("aria-pressed")).toBe("false");
    });
    expect(getFormatBtn().textContent).toContain("Plain text");
    expect(card.querySelector('[data-reasoning-plain-text="true"]')).toBeNull();
    expect(card.querySelector("strong")?.textContent).toBe("Check routing");

    // 5. Toggle Language -> back to Translated (still rich Markdown!)
    await userEvent.click(getLangBtn());
    await vi.waitFor(() => {
      expect(getLangBtn().getAttribute("aria-pressed")).toBe("false");
    });
    expect(card.querySelector("strong")?.textContent).toBe("检查路由");

    // 6. Now test Translation OFF: header hosts 文本模式 <-> 富文本 + 复制 without 查看原文 and without collapsing card
    setTranslationProvider("off");
    await using _offScreen = await render(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <div className="p-4" style={{ width: 760 }}>
            <TimelineRowCtx value={shared}>
              <TimelineRowActivityCtx value={IDLE_ACTIVITY}>
                <SimpleWorkEntryRow
                  workEntry={makeReasoningEntry("reason-off-mode", "**纯中文思考**\n细节正文。")}
                  workspaceRoot="D:\\Fish-code\\Prismux"
                  autoExpandReasoning
                />
              </TimelineRowActivityCtx>
            </TimelineRowCtx>
          </div>
        </TooltipProvider>
      </GTProvider>,
      { router: "/" },
    );

    const offCard = document.querySelector<HTMLElement>('[data-work-entry-id="reason-off-mode"]')!;
    const offFormatBtn = offCard.querySelector<HTMLButtonElement>(
      '[data-slot="reasoning-render-mode-toggle"]',
    )!;
    const offCopyBtn = offCard.querySelector<HTMLButtonElement>('[data-slot="reasoning-copy"]')!;

    expect(offCard.querySelector('[data-slot="reasoning-translation-toggle"]')).toBeNull();
    expect(offFormatBtn.textContent).toContain("文本模式");
    expect(offFormatBtn.textContent).not.toContain("查看原文");
    expect(offCard.querySelector("strong")?.textContent).toBe("纯中文思考");

    await userEvent.click(offFormatBtn);
    await vi.waitFor(() => {
      expect(offFormatBtn.getAttribute("aria-pressed")).toBe("true");
    });
    expect(offCard.getAttribute("data-reasoning-expanded")).toBe("true");
    expect(offFormatBtn.textContent).toContain("富文本");
    expect(offCard.querySelector('[data-reasoning-plain-text="true"]')?.textContent).toBe(
      "**纯中文思考**\n细节正文。",
    );

    await userEvent.click(offCopyBtn);
    expect(offCard.getAttribute("data-reasoning-expanded")).toBe("true");
    expect(copiedTexts.at(-1)).toBe("**纯中文思考**\n细节正文。");
  });

  it("keeps sticky reasoning card header pinned during long reasoning scroll without clipping breakage", async () => {
    using _scope = createGlassTestScope();
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(1000, 800);
    applyRootMode({ theme: "dark", glass: true });
    setTranslationProvider("off");

    const longReasoning = Array.from(
      { length: 24 },
      (_, idx) => `**步骤 ${idx + 1}**\n持续分析长思考上下文与单层液态玻璃滚屏稳定性验证段落。`,
    ).join("\n\n");
    const shared = makeSharedState("dark");

    await using _screen = await render(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <div
            data-test-scroller="true"
            style={{
              height: 240,
              overflowY: "auto",
              padding: "0 12px 12px",
              width: 680,
              background: "linear-gradient(135deg, #0b1224, #28153d)",
            }}
          >
            <TimelineRowCtx value={shared}>
              <TimelineRowActivityCtx value={IDLE_ACTIVITY}>
                <SimpleWorkEntryRow
                  workEntry={makeReasoningEntry("reason-long-scroll", longReasoning)}
                  workspaceRoot="D:\\Fish-code\\Prismux"
                  autoExpandReasoning
                />
              </TimelineRowActivityCtx>
            </TimelineRowCtx>
          </div>
        </TooltipProvider>
      </GTProvider>,
      { router: "/" },
    );

    const scroller = document.querySelector<HTMLElement>('[data-test-scroller="true"]')!;
    const card = scroller.querySelector<HTMLElement>('[data-work-entry-id="reason-long-scroll"]')!;
    const header = card.querySelector<HTMLElement>('[data-disclosure-header="true"]')!;

    expect(getComputedStyle(card).overflow).toBe("clip");
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight + 200);

    scroller.scrollTop = 220;
    await vi.waitFor(() => {
      const scrollerRect = scroller.getBoundingClientRect();
      const headerRect = header.getBoundingClientRect();
      expect(Math.abs(headerRect.top - scrollerRect.top)).toBeLessThanOrEqual(2);
      expect(headerRect.bottom).toBeLessThan(scrollerRect.bottom);
    });
  });

  it("re-renders live UI under React Compiler for async translation hydration, error retry, and toggleShowOriginal", async () => {
    using _scope = createGlassTestScope();
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    await page.viewport(1000, 800);
    applyRootMode({ theme: "dark", glass: true });

    let attempt = 0;
    let resolveSecondAttempt: ((value: string) => void) | null = null;
    const cache = new ReasoningTranslationMemoryCache();
    const translate: ReasoningTranslateFn = async (input) => {
      attempt += 1;
      if (attempt === 1) {
        throw new ReasoningTranslationRequestError("Transient timeout", {
          status: 504,
          code: "TRANSLATION_TIMEOUT",
        });
      }
      const translatedText = await new Promise<string>((resolve) => {
        resolveSecondAttempt = resolve;
      });
      return {
        translatedText,
        provider: input.provider,
        cached: false,
      };
    };

    function Harness() {
      const [renderMode, setRenderMode] = useState<ReasoningDisplayFormat>("markdown");
      return (
        <div className="pmx-step-card pmx-reasoning-card rounded-xl" style={{ width: 680 }}>
          <ReasoningTranslationBody
            text="**Verify async hydration**\nEnsure React Compiler tracks controllerVersion."
            provider="text_model"
            modelKey="dsh:deepseek-v4-flash"
            cache={cache}
            translate={translate}
            renderMode={renderMode}
            onToggleRenderMode={() =>
              setRenderMode((prev) => (prev === "markdown" ? "plain" : "markdown"))
            }
            embedded
          />
        </div>
      );
    }

    await using _screen = await render(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <div className="p-4">
            <Harness />
          </div>
        </TooltipProvider>
      </GTProvider>,
      { router: "/" },
    );

    const bodyRoot = () =>
      document.querySelector<HTMLElement>('[data-slot="reasoning-translation-body"]')!;

    // 1. First attempt fails -> error hint & Retry button render live under React Compiler
    await vi.waitFor(() => {
      expect(bodyRoot().getAttribute("data-translation-status")).toBe("error");
      expect(document.querySelector('[data-slot="reasoning-translation-error"]')).not.toBeNull();
    });

    // 2. Click Retry -> transitions to translating, then async resolution hydrates translated Chinese live!
    const retryBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Retry"),
    )!;
    expect(retryBtn).not.toBeNull();
    await userEvent.click(retryBtn);

    await vi.waitFor(() => {
      expect(bodyRoot().getAttribute("data-translation-status")).toBe("translating");
      expect(resolveSecondAttempt).not.toBeNull();
    });

    resolveSecondAttempt!("**核验异步回填**\n确保 React Compiler 追踪 controllerVersion。");

    await vi.waitFor(() => {
      expect(bodyRoot().getAttribute("data-translation-status")).toBe("ready");
      expect(
        document.querySelector('[data-slot="reasoning-translation-content"]')?.textContent,
      ).toContain("核验异步回填");
      expect(document.querySelector('[data-slot="reasoning-translation-error"]')).toBeNull();
    });

    // 3. Toggle View original -> live switches to original English without any prop change
    const langBtn = document.querySelector<HTMLButtonElement>(
      '[data-slot="reasoning-translation-toggle"]',
    )!;
    await userEvent.click(langBtn);
    await vi.waitFor(() => {
      expect(langBtn.getAttribute("aria-pressed")).toBe("true");
      expect(
        document.querySelector('[data-slot="reasoning-translation-content"]')?.textContent,
      ).toContain("Verify async hydration");
    });
  });
});
