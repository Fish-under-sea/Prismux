import type { ContextWindowSnapshot } from "@prismux/client-runtime/state/context-window";
import {
  UsageDay,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@prismux/core-contracts";
import { GTProvider, initializeGT } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useUsage } from "../../state/usage";
import {
  ComposerLiveTelemetryStripView,
  resolveComposerTelemetryDisplay,
} from "./ComposerLiveTelemetryStrip";
import {
  clearSessionTelemetryDetails,
  deriveSessionTelemetryDetail,
  getSessionTelemetryDetail,
} from "./sessionTelemetry.logic";
import { useSessionCallTelemetry } from "./useSessionCallTelemetry";

const PROVIDERS: readonly ServerProvider[] = [
  {
    instanceId: "inst-agy",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    models: [
      {
        slug: "MODEL_PLACEHOLDER_M535",
        name: "Gemini 4 Neon (XHigh)",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "MODEL_PLACEHOLDER_M536",
        name: "Gemini 4 Hydrogen (XHigh)",
        isCustom: false,
        capabilities: null,
      },
    ],
  } as unknown as ServerProvider,
];

function buildActiveMultiModelDisplay() {
  const detail = deriveSessionTelemetryDetail({
    threadId: "thread-browser",
    serverProjection: {
      runs: [{ id: "run-1", ordinal: 1, status: "completed" } as unknown as OrchestrationV2Run],
      providerTurns: [
        {
          id: "turn-1",
          status: "completed",
          model: "MODEL_PLACEHOLDER_M535",
          startedAt: "2026-11-23T10:00:00.000Z",
          completedAt: "2026-11-23T10:00:10.000Z",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: true,
            usageStatus: "complete",
            inputTokens: 189_200_000,
            cachedInputTokens: 181_000_000,
            cacheCreationTokens: 0,
            outputTokens: 700_000,
            reasoningTokens: 300_000,
            models: ["MODEL_PLACEHOLDER_M535"],
            otherUsage: { inputTokens: 1_800_000_000, outputTokens: 30_924_086 },
          },
        } as unknown as OrchestrationV2ProviderTurn,
        {
          id: "turn-2",
          status: "completed",
          model: "MODEL_PLACEHOLDER_M536",
          startedAt: "2026-11-23T10:05:00.000Z",
          completedAt: "2026-11-23T10:05:05.000Z",
          turnTokenUsage: {
            usageScope: "main_agent",
            hasSubagents: false,
            usageStatus: "complete",
            inputTokens: 53_565_613,
            cachedInputTokens: 51_324_662,
            cacheCreationTokens: 0,
            outputTokens: 234_387,
            reasoningTokens: 131_226,
            models: ["MODEL_PLACEHOLDER_M536"],
          },
        } as unknown as OrchestrationV2ProviderTurn,
      ],
      subagents: [
        {
          id: "sub-1",
          runId: "run-1",
          origin: "provider_native",
          status: "completed",
          childThreadId: null,
          startedAt: null,
          completedAt: null,
          updatedAt: "2026-11-23T10:01:00.000Z",
        } as unknown as OrchestrationV2Subagent,
      ],
      turnItems: [],
      messages: [],
      nodes: [],
    },
    activeContextWindow: {
      usedTokens: 132_400,
      maxTokens: 512_000,
    } as ContextWindowSnapshot,
    providerStatuses: PROVIDERS,
    activeProvider: "antigravity",
    activeModel: "MODEL_PLACEHOLDER_M535",
  });

  return resolveComposerTelemetryDisplay(
    null,
    { usedTokens: 132_400, maxTokens: 512_000 } as ContextWindowSnapshot,
    {
      threadId: "thread-browser",
      detail,
      mergedUsage: {
        totalTokens: 3_300_000_000,
        uncachedInputTokens: 200_000_000,
        cachedInputTokens: 3_100_000_000,
        cacheCreationTokens: 0,
        daily: [
          { day: "2026-11-01", costUsd: 1, totalTokens: 2_902_400_000, byProvider: new Map() },
          { day: "2026-11-23", costUsd: 1, totalTokens: 397_600_000, byProvider: new Map() },
        ],
      },
      todayDay: "2026-11-23",
      providerStatuses: PROVIDERS,
    },
  );
}

describe("ComposerLiveTelemetryStrip 3 independent popovers (browser)", () => {
  it("opens 3 independent portal popovers with mutual exclusion, Escape & click-outside dismiss, and clean session-only Token popover", async () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    const display = buildActiveMultiModelDisplay();

    // Mount inside an overflow-hidden bottom bar to verify Portal prevents clipping & keeps within viewport.
    await using screen = await render(
      <GTProvider locale="zh" translations={{}}>
        <div data-testid="outside-area" className="flex h-screen w-screen flex-col justify-end p-4">
          <div className="flex w-full justify-end overflow-hidden rounded-lg border p-2">
            <ComposerLiveTelemetryStripView display={display} compact />
          </div>
        </div>
      </GTProvider>,
    );

    const statsTrigger = document.querySelector<HTMLButtonElement>(
      '[data-telemetry-trigger="stats"]',
    );
    const tokensTrigger = document.querySelector<HTMLButtonElement>(
      '[data-telemetry-trigger="tokens"]',
    );
    const contextTrigger = document.querySelector<HTMLButtonElement>(
      '[data-telemetry-trigger="context"]',
    );
    expect(statsTrigger).toBeTruthy();
    expect(tokensTrigger).toBeTruthy();
    expect(contextTrigger).toBeTruthy();

    // 1. Click Trigger 1 → opens Popover 1 (Session Stats)
    await userEvent.click(statsTrigger!);
    await expect
      .poll(() => document.querySelector('[data-telemetry-popover="stats"]'))
      .toBeTruthy();
    expect(document.querySelector('[data-telemetry-popover="tokens"]')).toBeNull();
    expect(document.querySelector('[data-telemetry-popover="context"]')).toBeNull();

    const statsPopup = document.querySelector<HTMLElement>('[data-telemetry-popover="stats"]')!;
    expect(statsPopup.textContent).toContain("会话统计");
    expect(statsPopup.textContent).toContain("正文 / 思考输出");
    const statsRect = statsPopup.getBoundingClientRect();
    expect(statsRect.left).toBeGreaterThanOrEqual(0);
    expect(statsRect.right).toBeLessThanOrEqual(window.innerWidth + 1);

    // 2. Click Trigger 2 while Popover 1 is open → mutually excludes Popover 1 & opens Popover 2
    await userEvent.click(tokensTrigger!);
    await expect
      .poll(() => document.querySelector('[data-telemetry-popover="tokens"]'))
      .toBeTruthy();
    await expect.poll(() => document.querySelector('[data-telemetry-popover="stats"]')).toBeNull();

    const tokensPopup = document.querySelector<HTMLElement>('[data-telemetry-popover="tokens"]')!;
    expect(tokensPopup.textContent).toContain("Token 用量");
    expect(tokensPopup.textContent).toContain("缓存命中");
    expect(tokensPopup.textContent).toContain("多模型分布");
    expect(tokensPopup.textContent).toContain("Gemini 4 Neon (XHigh)");
    expect(tokensPopup.querySelector('[data-telemetry-model-donut="true"]')).toBeTruthy();
    expect(tokensPopup.textContent).not.toContain("今日用量");
    expect(tokensPopup.textContent).not.toContain("本月用量");
    expect(tokensPopup.textContent).not.toContain("查看用量统计");
    expect(tokensPopup.querySelector('[data-telemetry-global-usage="true"]')).toBeNull();
    expect(tokensPopup.querySelector('[data-telemetry-open-usage="true"]')).toBeNull();

    // 3. Click Trigger 3 while Popover 2 is open → mutually excludes Popover 2 & opens Popover 3
    await userEvent.click(contextTrigger!);
    await expect
      .poll(() => document.querySelector('[data-telemetry-popover="context"]'))
      .toBeTruthy();
    await expect.poll(() => document.querySelector('[data-telemetry-popover="tokens"]')).toBeNull();

    const contextPopup = document.querySelector<HTMLElement>('[data-telemetry-popover="context"]')!;
    expect(contextPopup.getAttribute("aria-label")).toBe("上下文窗口");
    expect(contextPopup.getAttribute("data-context-gauge-mode")).toBe("treemap");
    expect(contextPopup.querySelector('[data-context-treemap="true"]')).toBeTruthy();
    expect(contextPopup.querySelector('[data-context-stacked-bar="true"]')).toBeTruthy();
    expect(contextPopup.textContent).toContain("上下文拆解");
    expect(contextPopup.textContent).toContain("25.9%");
    expect(contextPopup.textContent).toContain("132.4k / 512.0k");
    expect(contextPopup.textContent).toContain("剩余空间");
    expect(contextPopup.querySelector('[data-context-model-footnote="true"]')).toBeNull();
    expect(contextPopup.textContent).not.toContain("采样模型");
    expect(contextPopup.textContent).not.toContain("主控入口");
    expect(contextPopup.textContent).not.toContain("当前会话采样了多个模型");

    // Hover a breakdown row in treemap mode and verify highlight propagates to treemap tile & stacked bar
    const activeRowTreemap =
      contextPopup.querySelector<HTMLElement>('[data-context-category-row="messages"]') ??
      contextPopup.querySelector<HTMLElement>('[data-context-category-row="used"]');
    expect(activeRowTreemap).toBeTruthy();
    const activeCategoryKey = activeRowTreemap!.getAttribute("data-context-category-row")!;
    await userEvent.hover(activeRowTreemap!);
    await expect
      .poll(() =>
        contextPopup
          .querySelector(`[data-context-treemap-tile="${activeCategoryKey}"]`)
          ?.getAttribute("data-highlighted"),
      )
      .toBe("true");
    await expect
      .poll(() =>
        contextPopup
          .querySelector(`[data-context-bar-slice="${activeCategoryKey}"]`)
          ?.getAttribute("data-highlighted"),
      )
      .toBe("true");
    await userEvent.unhover(activeRowTreemap!);

    // Switch to vial mode via 3-mode switcher and verify borosilicate glass vial + ticks + stratum hover
    window.localStorage.removeItem("prismux.contextGaugeStyle");
    const vialModeBtn = contextPopup.querySelector<HTMLButtonElement>(
      '[data-context-mode-button="vial"]',
    )!;
    expect(vialModeBtn).toBeTruthy();
    await userEvent.click(vialModeBtn);
    await expect.poll(() => contextPopup.querySelector('[data-context-vial="true"]')).toBeTruthy();
    expect(contextPopup.getAttribute("data-context-gauge-mode")).toBe("vial");
    expect(window.localStorage.getItem("prismux.contextGaugeStyle")).toBe("vial");
    expect(contextPopup.textContent).toContain("128k");
    expect(contextPopup.textContent).toContain("256k");
    expect(contextPopup.textContent).toContain("384k");

    const activeRow =
      contextPopup.querySelector<HTMLElement>('[data-context-category-row="messages"]') ??
      contextPopup.querySelector<HTMLElement>('[data-context-category-row="used"]');
    await userEvent.hover(activeRow!);
    await expect
      .poll(() => contextPopup.querySelector(`[data-context-vial-stratum="${activeCategoryKey}"]`))
      .toBeTruthy();
    await userEvent.unhover(activeRow!);

    // Click the compact gauge toggle button to switch from test-tube to ultra-slim minimalist left rail and back
    const leftColVial = contextPopup.querySelector<HTMLElement>(
      '[data-context-vial-column="true"]',
    )!;
    const gaugeToggle = contextPopup.querySelector<HTMLButtonElement>(
      '[data-context-gauge-toggle="true"]',
    )!;
    expect(gaugeToggle).toBeTruthy();

    // In vial mode, toggle button is anchored on the LEFT side of the left column (top-2 left-2)
    const vialColRect = leftColVial.getBoundingClientRect();
    const vialToggleRect = gaugeToggle.getBoundingClientRect();
    expect(vialToggleRect.left).toBeGreaterThanOrEqual(vialColRect.left - 1);
    expect(vialToggleRect.right).toBeLessThanOrEqual(vialColRect.left + vialColRect.width / 2 + 8);

    await userEvent.click(gaugeToggle);
    await expect
      .poll(() => contextPopup.querySelector('[data-context-minimal-bar="true"]'))
      .toBeTruthy();
    expect(contextPopup.getAttribute("data-context-gauge-mode")).toBe("bar");
    expect(window.localStorage.getItem("prismux.contextGaugeStyle")).toBe("bar");
    expect(contextPopup.querySelector('[data-context-vial="true"]')).toBeNull();
    expect(contextPopup.querySelector('[data-context-minimal-ticks="true"]')).toBeNull();

    // Bar mode geometry: compact 404px popover, <= 44px left rail, 8px slim bar, toggle at top of left rail
    const barPopoverRect = contextPopup.getBoundingClientRect();
    const barCol = contextPopup.querySelector<HTMLElement>('[data-context-vial-column="true"]')!;
    const barColRect = barCol.getBoundingClientRect();
    const barTrack = contextPopup.querySelector<HTMLElement>(
      '[data-context-minimal-track="true"]',
    )!;
    const barTrackRect = barTrack.getBoundingClientRect();
    const barToggleRect = gaugeToggle.getBoundingClientRect();
    expect(barPopoverRect.width).toBeLessThanOrEqual(412);
    expect(barColRect.width).toBeLessThanOrEqual(44);
    expect(barTrackRect.width).toBeLessThanOrEqual(12);
    expect(barToggleRect.left).toBeGreaterThanOrEqual(barColRect.left - 1);
    expect(barToggleRect.right).toBeLessThanOrEqual(barColRect.right + 1);
    expect(barToggleRect.bottom).toBeLessThanOrEqual(barTrackRect.top + 2);

    // Zero redundant tick labels or stacked readout inside left rail; integrated into right breakdown header
    expect(barCol.textContent?.trim() ?? "").toBe("");
    const breakdownCol = contextPopup.querySelector<HTMLElement>(
      '[data-context-breakdown-column="true"]',
    )!;
    const inlineSummary = breakdownCol.querySelector<HTMLElement>(
      '[data-context-inline-summary="true"]',
    )!;
    expect(inlineSummary).toBeTruthy();
    expect(inlineSummary.textContent).toContain("25.9%");
    expect(inlineSummary.textContent).toContain("132.4k / 512.0k");

    // Bidirectional hover highlight between right breakdown row and slim vertical bar segment
    const minimalSegment = contextPopup.querySelector<HTMLElement>(
      `[data-context-minimal-segment="${activeCategoryKey}"]`,
    )!;
    expect(minimalSegment).toBeTruthy();
    await userEvent.hover(activeRow!);
    await expect.poll(() => minimalSegment.getAttribute("data-highlighted")).toBe("true");
    await userEvent.unhover(activeRow!);
    await userEvent.hover(minimalSegment);
    await expect.poll(() => activeRow!.getAttribute("data-highlighted")).toBe("true");
    await expect
      .poll(() =>
        contextPopup
          .querySelector(`[data-context-bar-slice="${activeCategoryKey}"]`)
          ?.getAttribute("data-highlighted"),
      )
      .toBe("true");
    await userEvent.unhover(minimalSegment);

    // Toggle back to vial mode -> persists "vial" and keeps toggle anchored on the left
    await userEvent.click(gaugeToggle);
    await expect.poll(() => contextPopup.querySelector('[data-context-vial="true"]')).toBeTruthy();
    expect(contextPopup.getAttribute("data-context-gauge-mode")).toBe("vial");
    expect(window.localStorage.getItem("prismux.contextGaugeStyle")).toBe("vial");
    const vialColRectAfter = contextPopup
      .querySelector<HTMLElement>('[data-context-vial-column="true"]')!
      .getBoundingClientRect();
    const vialToggleRectAfter = gaugeToggle.getBoundingClientRect();
    expect(vialToggleRectAfter.left).toBeGreaterThanOrEqual(vialColRectAfter.left - 1);
    expect(vialToggleRectAfter.right).toBeLessThanOrEqual(
      vialColRectAfter.left + vialColRectAfter.width / 2 + 8,
    );

    // 4. Press Escape → closes Popover 3
    await userEvent.keyboard("{Escape}");
    await expect
      .poll(() => document.querySelector('[data-telemetry-popover="context"]'))
      .toBeNull();

    // 5. Re-open Popover 2 and click outside → closes Popover 2
    await userEvent.click(tokensTrigger!);
    await expect
      .poll(() => document.querySelector('[data-telemetry-popover="tokens"]'))
      .toBeTruthy();
    await userEvent.click(screen.getByTestId("outside-area"), { position: { x: 10, y: 10 } });
    await expect.poll(() => document.querySelector('[data-telemetry-popover="tokens"]')).toBeNull();
  });

  it("never triggers a render loop in useUsage when given a fresh equivalent window object each render (Defect 2.4)", async () => {
    const onRender = vi.fn();
    function FreshWindowProbe({
      tick,
      onCommitRender,
    }: {
      readonly tick: number;
      readonly onCommitRender: () => void;
    }) {
      onCommitRender();
      // Intentionally pass a brand-new UsageSummaryInput object literal on every render!
      const usage = useUsage({
        sinceDay: UsageDay.make("2026-11-01"),
        untilDay: UsageDay.make("2026-11-30"),
        timeZone: "UTC",
        resolution: "day",
      });
      return (
        <div data-testid="usage-probe" data-tick={tick}>
          {usage.environments.length}
        </div>
      );
    }

    await using screen = await render(<FreshWindowProbe tick={1} onCommitRender={onRender} />);
    expect(screen.getByTestId("usage-probe")).toBeTruthy();
    const initialRenders = onRender.mock.calls.length;
    expect(initialRenders).toBeLessThan(8);

    await screen.rerender(<FreshWindowProbe tick={2} onCommitRender={onRender} />);
    expect(onRender.mock.calls.length - initialRenders).toBeLessThan(4);
  });

  it("clears per-thread telemetry refs and releases publishedSessionDetails on thread switch and unmount (L10 + L12)", async () => {
    clearSessionTelemetryDetails();
    function TelemetryHarness({ threadId }: { readonly threadId: string }) {
      useSessionCallTelemetry({
        threadId,
        provider: "claudeAgent",
        model: "claude-sonnet-4-6",
        serverProjection: {
          runs: [
            {
              id: `run-${threadId}`,
              ordinal: 1,
              status: "completed",
            } as unknown as OrchestrationV2Run,
          ],
          providerTurns: [],
          turnItems: [],
          messages: [],
          subagents: [],
          nodes: [],
        },
        activeContextWindow: {
          usedTokens: 42_000,
          maxTokens: 200_000,
        } as ContextWindowSnapshot,
        isWorking: false,
        activeWorkStartedAt: null,
      });
      return <div data-testid="telemetry-harness">{threadId}</div>;
    }

    const screen = await render(<TelemetryHarness threadId="thread-clean-1" />);
    await expect
      .poll(() => getSessionTelemetryDetail("thread-clean-1")?.threadId ?? null)
      .toBe("thread-clean-1");

    await screen.rerender(<TelemetryHarness threadId="thread-clean-2" />);
    await expect
      .poll(() => getSessionTelemetryDetail("thread-clean-2")?.threadId ?? null)
      .toBe("thread-clean-2");
    expect(getSessionTelemetryDetail("thread-clean-1")).toBeNull();

    await screen.unmount();
    expect(getSessionTelemetryDetail("thread-clean-2")).toBeNull();
  });

  it("M14: restores persisted minimalist bar mode on fresh mount with <= 44px left rail, left toggle button, and right-header readout", async () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    const prevMode = window.localStorage.getItem("prismux.contextGaugeStyle");
    window.localStorage.setItem("prismux.contextGaugeStyle", "bar");

    try {
      const display = buildActiveMultiModelDisplay();
      await using _screen = await render(
        <GTProvider locale="zh" translations={{}}>
          <div className="flex h-screen w-screen flex-col justify-end p-4">
            <ComposerLiveTelemetryStripView display={display} compact />
          </div>
        </GTProvider>,
      );

      const contextTrigger = document.querySelector<HTMLButtonElement>(
        '[data-telemetry-trigger="context"]',
      )!;
      await userEvent.click(contextTrigger);
      await expect
        .poll(() => document.querySelector('[data-telemetry-popover="context"]'))
        .toBeTruthy();

      const popup = document.querySelector<HTMLElement>('[data-telemetry-popover="context"]')!;
      expect(popup.getAttribute("data-context-gauge-mode")).toBe("bar");
      expect(popup.querySelector('[data-context-minimal-bar="true"]')).toBeTruthy();
      expect(popup.querySelector('[data-context-vial="true"]')).toBeNull();
      expect(popup.querySelector('[data-context-minimal-ticks="true"]')).toBeNull();

      const leftCol = popup.querySelector<HTMLElement>('[data-context-vial-column="true"]')!;
      const toggle = popup.querySelector<HTMLButtonElement>('[data-context-gauge-toggle="true"]')!;
      const leftColRect = leftCol.getBoundingClientRect();
      const toggleRect = toggle.getBoundingClientRect();
      expect(leftColRect.width).toBeLessThanOrEqual(44);
      expect(toggleRect.left).toBeGreaterThanOrEqual(leftColRect.left - 1);
      expect(toggleRect.right).toBeLessThanOrEqual(leftColRect.right + 1);

      const breakdownCol = popup.querySelector<HTMLElement>(
        '[data-context-breakdown-column="true"]',
      )!;
      expect(breakdownCol.textContent).toContain("25.9%");
      expect(breakdownCol.textContent).toContain("132.4k / 512.0k");
    } finally {
      if (prevMode === null) {
        window.localStorage.removeItem("prismux.contextGaugeStyle");
      } else {
        window.localStorage.setItem("prismux.contextGaugeStyle", prevMode);
      }
    }
  });
});
