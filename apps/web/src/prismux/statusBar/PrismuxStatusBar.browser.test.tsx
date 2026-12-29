import "~/index.css";

import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@prismux/core-contracts";
import { AtomRegistry } from "effect/reactivity";
import { GTProvider } from "gt-react";
import { useState } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { useUpdatePrimarySettings } from "../../hooks/useSettings";
import zhCatalog from "../../i18n/translations/zh.json";
import { getRouter } from "../../router";
import { runningThreadKeepAliveAtom } from "../../state/threads";
import {
  prismuxDaemonClient,
  type DaemonOfficialQuotaSummaryResponse,
  type DaemonSystemPortsResponse,
} from "../daemonClient";
import { PrismuxStatusBar, STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS } from "../PrismuxStatusBar";
import { PrismuxTelemetryProvider } from "../PrismuxTelemetryContext";
import {
  INITIAL_PORTS_SCAN_STATE,
  PORTS_ACTIVE_POLL_INTERVAL_MS,
  PORTS_REFRESH_POLICY_COPY,
  type PortsScanState,
} from "./portsPolling";
import { PortsStatusPopover } from "./PortsStatusPopover";
import {
  aggregateQuotaSummary,
  QUOTA_PREFS_STORAGE_KEY,
  type QuotaPreferences,
} from "./quotaStatus.logic";
import { QuotaStatusPopover } from "./QuotaStatusPopover";
import { ResourcesStatusPopover } from "./ResourcesStatusPopover";
import { KEEP_AWAKE_MODE_STORAGE_KEY, loadKeepAwakeMode } from "./statusBarKeepAwake";
import type { StatusBarUsageSummary } from "./statusBarUsage";
import { STATUS_BAR_VISIBILITY_STORAGE_KEY } from "./statusBarVisibility";
import { UsageStatusPopover } from "./UsageStatusPopover";
import { UsageStatusSegment } from "./UsageStatusSegment";
import { usePrismuxTraySync } from "../usePrismuxTraySync";
import { environmentPresentations } from "../../state/presentation";
import { useUsage } from "../../state/usage";

vi.mock("../usePrismuxTraySync", { spy: true });
vi.mock("../../state/usage", { spy: true });
vi.mock("../../hooks/useSettings", { spy: true });
// 固定环境列表，避免后台发现请求在断言期间替换额度快照或触发额外渲染。
vi.mock(import("../../connection/catalog"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    },
  };
});

function makeProvider(driver: string, instanceId = driver): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-22T08:30:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

function renderStatusBarInRouter(initialDaemonQuota?: DaemonOfficialQuotaSummaryResponse | null) {
  const rootRoute = createRootRoute({
    component: () => <PrismuxStatusBar initialDaemonQuota={initialDaemonQuota} />,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const translations = { zh: zhCatalog } as unknown as NonNullable<
    Parameters<typeof GTProvider>[0]["translations"]
  >;
  return render(
    <GTProvider locale="zh" translations={translations}>
      <RouterProvider router={router} />
    </GTProvider>,
  );
}

describe("PrismuxStatusBar (browser)", () => {
  it("只探测可见的用量区，按提供方去重，切换和隐藏时取消在途请求", async () => {
    const calls: { path: string; signal: AbortSignal }[] = [];
    const daemonClient = {
      requestJson(path: string, init?: RequestInit): Promise<never> {
        const signal = init?.signal;
        if (!signal) throw new Error("探测请求缺少取消信号");
        calls.push({ path, signal });
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };
    const segment = (occluded: boolean, ...ids: string[]) => (
      <UsageStatusSegment
        allProviders={ids.map((id, index) => makeProvider(id, id + index))}
        statusBarProviderDisplayOptions={{}}
        daemonClient={daemonClient}
        occluded={occluded}
        quotaNow={0}
        usageOpen={false}
        onOpenChange={() => {}}
      />
    );
    await using screen = await render(segment(true, "codex"));
    expect(calls).toHaveLength(0);
    await screen.rerender(segment(false, "codex", "codex"));
    expect(calls.map((call) => call.path)).toEqual(["/v1/providers/probe?providers=codex"]);
    await screen.rerender(segment(false, "codex"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBe(false);
    await screen.rerender(segment(false, "pi"));
    expect(calls[0]?.signal.aborted).toBe(true);
    expect(calls[1]?.path).toBe("/v1/providers/probe?providers=pi");
    await screen.rerender(segment(true, "pi"));
    expect(calls[1]?.signal.aborted).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("延后加载用量时不重复计算托盘和其余状态栏", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    using _timers = fakeTimers();
    await using screen = await renderStatusBarInRouter();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_499);
    });
    expect(screen.getByTestId("status-bar-usage-trigger").element()).toBeVisible();
    expect(vi.mocked(useUsage).mock.lastCall?.[3]?.enabled).toBe(false);
    const renders = vi.mocked(usePrismuxTraySync).mock.calls.length;
    expect(renders).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(vi.mocked(useUsage).mock.lastCall?.[3]?.enabled).toBe(true);
    expect(usePrismuxTraySync).toHaveBeenCalledTimes(renders);
  });

  it("线程表重建时按运行数去重，只在防休眠弹层打开后订阅主环境设置", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    const setKeepAwake = vi.fn(async (enabled: boolean) => ({
      enabled,
      active: enabled,
      blockerId: enabled ? 1 : null,
    }));
    const setTrayRunningAgentsCount = vi.fn(async (count: number) => ({ ok: true, count }));
    using _bridge = stubGlobal("desktopBridge", {
      prismux: { setKeepAwake, setTrayRunningAgentsCount },
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
    });
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const previousMode = window.localStorage.getItem(KEEP_AWAKE_MODE_STORAGE_KEY);
    window.localStorage.setItem(KEEP_AWAKE_MODE_STORAGE_KEY, "agent");
    try {
      vi.mocked(useUpdatePrimarySettings).mockClear();
      vi.mocked(usePrismuxTraySync).mockClear();
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <PrismuxStatusBar />
        </RegistryContext.Provider>,
      );
      const before = registry.get(runningThreadKeepAliveAtom);
      const renders = vi.mocked(usePrismuxTraySync).mock.calls.length;
      expect(renders).toBeGreaterThan(0);
      await act(() => registry.refresh(runningThreadKeepAliveAtom));
      const after = registry.get(runningThreadKeepAliveAtom);
      expect(after).not.toBe(before);
      expect(after).toEqual(before);
      expect(usePrismuxTraySync).toHaveBeenCalledTimes(renders);
      expect(useUpdatePrimarySettings).not.toHaveBeenCalled();

      const trigger = screen.getByTestId("status-bar-keep-awake-trigger");
      {
        using _timers = fakeTimers();
        const running = new Map([
          [EnvironmentId.make("local"), new Set([ThreadId.make("running-thread")])],
        ]);
        await act(() => registry.ensureNode(runningThreadKeepAliveAtom).setInitialValue(running));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
        expect(setTrayRunningAgentsCount.mock.calls).toEqual([[0], [1]]);
        expect(setKeepAwake.mock.calls).toEqual([[false], [true]]);
        expect(trigger.element()).toHaveAttribute("data-keep-awake-active", "true");
        const dot = screen.getByTestId("status-bar-keep-awake-dot").element();
        expect(getComputedStyle(dot).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      }
      await trigger.click();
      const off = page.getByTestId("keep-awake-option-off");
      await expect.element(off).toBeVisible();
      expect(useUpdatePrimarySettings).toHaveBeenCalled();
      await off.click();
      await expect.element(trigger).toHaveAttribute("data-keep-awake-mode", "off");
      expect(loadKeepAwakeMode()).toBe("off");
      expect(setKeepAwake.mock.calls).toEqual([[false], [true], [false]]);
    } finally {
      if (previousMode === null) window.localStorage.removeItem(KEEP_AWAKE_MODE_STORAGE_KEY);
      else window.localStorage.setItem(KEEP_AWAKE_MODE_STORAGE_KEY, previousMode);
    }
  });

  it("renders a single-line 20px shellFrame bar without redundant Ctx/Cache, persists right-click visibility toggles, and maps wheel deltaY to scrollLeft", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await using screen = await renderStatusBarInRouter();
    const bar = screen.getByRole("contentinfo", { name: "Prismux 状态栏" });
    await expect.element(bar).toBeVisible();

    const barEl = bar.element() as HTMLElement;
    expect(Math.round(barEl.getBoundingClientRect().height)).toBe(20);
    expect(getComputedStyle(barEl).fontSize).toBe("10.5px");
    expect(barEl.getAttribute("data-pmx-glass-zone")).toBe("shellFrame");

    // Streamlined capsules: Usage + Keep Awake + Ports + CPU/RAM; Quota hides completely when 0 authenticated providers have live quota.
    expect(screen.getByTestId("status-bar-usage-trigger").element()).toBeTruthy();
    expect(screen.getByTestId("status-bar-quota-capsule").query()).toBeNull();
    expect(screen.getByTestId("status-bar-quota-trigger").query()).toBeNull();
    expect(screen.getByTestId("status-bar-quota-refresh").query()).toBeNull();
    expect(screen.getByTestId("status-bar-keep-awake-trigger").element()).toBeTruthy();
    expect(screen.getByTestId("status-bar-ports-trigger").element()).toBeTruthy();
    expect(screen.getByTestId("status-bar-resources-trigger").element()).toBeTruthy();
    expect(screen.getByTestId("status-bar-context-trigger").query()).toBeNull();
    expect(screen.getByTestId("status-bar-cache-badge").query()).toBeNull();

    // Right-click opens glass-aware segment visibility menu and hides Ports segment with localStorage persistence.
    barEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 80, clientY: 20 }));
    const menu = screen.getByTestId("prismux-status-bar-context-menu");
    await expect.element(menu).toBeVisible();
    const menuEl = menu.element() as HTMLElement;
    expect(menuEl.getAttribute("data-pmx-glass-zone")).toBe("overlays");
    expect(menuEl.getAttribute("data-pmx-status-popover")).toBe("1");

    const portsToggle = screen.getByRole("menuitemcheckbox", { name: "监听端口胶囊" });
    await userEvent.click(portsToggle);

    expect(screen.getByTestId("status-bar-ports-trigger").query()).toBeNull();
    const persisted = JSON.parse(
      window.localStorage.getItem(STATUS_BAR_VISIBILITY_STORAGE_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect(persisted.ports).toBe(false);

    // Wheel vertical deltaY maps to horizontal scrollLeft when scrollable.
    const strip = screen.getByTestId("prismux-status-bar-strip").element() as HTMLDivElement;
    Object.defineProperty(strip, "scrollWidth", { value: 600, configurable: true });
    Object.defineProperty(strip, "clientWidth", { value: 200, configurable: true });
    let scrollLeftValue = 0;
    Object.defineProperty(strip, "scrollLeft", {
      get: () => scrollLeftValue,
      set: (val: number) => {
        scrollLeftValue = Math.max(0, Math.min(400, val));
      },
      configurable: true,
    });
    strip.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 64 }));
    expect(scrollLeftValue).toBe(64);

    // Never performs any unsolicited Antigravity / remote quota fetch.
    const fetchedUrls = fetchSpy.mock.calls.map(([input]) => String(input));
    expect(fetchedUrls.filter((url) => !url.includes("/.well-known/prismux/environment"))).toEqual(
      [],
    );
  });

  it("highlights the active option in ResourcesStatusPopover [内存 | CPU | 名称] segmented switcher across clicks", async () => {
    await using screen = await render(
      <ResourcesStatusPopover
        raw={{
          collectedAt: Date.parse("2026-11-30T12:00:00Z"),
          totalCpuPercent: 8.7,
          totalMemoryBytes: 620 * 1024 * 1024,
          desktop: { pid: 1000, cpuPercent: 7.4, memoryBytes: 420 * 1024 * 1024, processCount: 2 },
          daemon: { pid: 1050, cpuPercent: 0.3, memoryBytes: 60 * 1024 * 1024 },
          coreServer: {
            pid: 2000,
            cpuPercent: 1.0,
            memoryBytes: 140 * 1024 * 1024,
            hostedBy: "electron",
            state: "running",
          },
          processes: [
            {
              pid: 1001,
              name: "工作台渲染进程",
              processName: "Prismux.exe",
              role: "electron-renderer",
              category: "desktop",
              cpuPercent: 5.2,
              memoryBytes: 260 * 1024 * 1024,
            },
            {
              pid: 1002,
              name: "GPU 合成 / 壁纸渲染",
              processName: "Prismux.exe",
              role: "electron-gpu",
              category: "desktop",
              cpuPercent: 2.2,
              memoryBytes: 160 * 1024 * 1024,
            },
          ],
        }}
        loading={false}
        error={null}
        daemonReady
        onRefresh={async () => {}}
        onKillPty={async (sessionId) => ({ ok: true, sessionId })}
      />,
    );

    const memBtn = screen.getByTestId("resources-sort-memory").element() as HTMLButtonElement;
    const cpuBtn = screen.getByTestId("resources-sort-cpu").element() as HTMLButtonElement;
    const nameBtn = screen.getByTestId("resources-sort-name").element() as HTMLButtonElement;

    // Default active: 内存
    expect(memBtn.getAttribute("aria-pressed")).toBe("true");
    expect(memBtn.getAttribute("data-active")).toBe("true");
    expect(memBtn.className).toContain("bg-primary");
    expect(memBtn.className).toContain("text-primary-foreground");
    expect(cpuBtn.getAttribute("aria-pressed")).toBe("false");
    expect(cpuBtn.getAttribute("data-active")).toBe("false");
    expect(cpuBtn.className).toContain("bg-transparent");

    // Switch to CPU
    await userEvent.click(cpuBtn);
    expect(cpuBtn.getAttribute("aria-pressed")).toBe("true");
    expect(cpuBtn.getAttribute("data-active")).toBe("true");
    expect(cpuBtn.className).toContain("bg-primary");
    expect(cpuBtn.className).toContain("text-primary-foreground");
    expect(memBtn.getAttribute("aria-pressed")).toBe("false");
    expect(memBtn.getAttribute("data-active")).toBe("false");
    expect(memBtn.className).toContain("bg-transparent");

    // Switch to 名称
    await userEvent.click(nameBtn);
    expect(nameBtn.getAttribute("aria-pressed")).toBe("true");
    expect(nameBtn.getAttribute("data-active")).toBe("true");
    expect(nameBtn.className).toContain("bg-primary");
    expect(cpuBtn.getAttribute("aria-pressed")).toBe("false");
    expect(cpuBtn.className).toContain("bg-transparent");
  });

  it("switches QuotaStatusPopover interactively across Detailed (Fig 3), Compact (Fig 4), Single-Agent Detail (Fig 5), and Used/Remaining toggle", async () => {
    const now = Date.parse("2026-11-24T06:00:00Z");
    const summary = aggregateQuotaSummary(
      {
        ok: true,
        cached: false,
        cacheTtlMs: 180_000,
        fetchedAt: now - 3_000,
        fetchedAtIso: new Date(now - 3_000).toISOString(),
        providers: [],
        antigravity: {
          id: "antigravity",
          providerId: "antigravity",
          displayName: "Antigravity",
          source: "official-cli",
          command: 'agy -p "/usage"',
          status: "ok",
          available: true,
          executablePath: "C:\\Users\\Fish\\AppData\\Local\\agy\\bin\\agy.exe",
          remainingCredits: 0,
          fetchedAt: now - 3_000,
          fetchedAtIso: new Date(now - 3_000).toISOString(),
          error: null,
          windows: [
            {
              id: "gemini:weekly",
              group: "Gemini",
              groupId: "gemini",
              window: "weekly",
              shortLabel: "Gemini 周",
              detailLabel: "Gemini · 每周",
              remainingPercent: 93,
              usedPercent: 7,
              resetAtIso: "2026-11-30T20:03:11.000Z",
              resetAtMs: Date.parse("2026-11-30T20:03:11.000Z"),
            },
            {
              id: "gemini:5h",
              group: "Gemini",
              groupId: "gemini",
              window: "5h",
              shortLabel: "Gemini 5h",
              detailLabel: "Gemini · 5h",
              remainingPercent: 95,
              usedPercent: 5,
              resetAtIso: "2026-11-24T09:34:15.000Z",
              resetAtMs: Date.parse("2026-11-24T09:34:15.000Z"),
            },
          ],
        },
      },
      [],
      now,
    );

    function Harness() {
      const [prefs, setPrefs] = useState<QuotaPreferences>({
        viewMode: "detailed",
        percentMode: "used",
      });
      return (
        <QuotaStatusPopover
          summary={summary}
          prefs={prefs}
          onPrefsChange={setPrefs}
          now={now}
          onRefresh={async () => {}}
        />
      );
    }

    await using screen = await render(<Harness />);
    const popover = screen.getByTestId("prismux-quota-popover").element() as HTMLElement;
    expect(popover.getAttribute("data-quota-view")).toBe("detailed");

    // Switch to Compact view (Fig 4)
    await userEvent.click(screen.getByTestId("quota-view-compact"));
    expect(popover.getAttribute("data-quota-view")).toBe("compact");

    // Drill down into Antigravity detail view (Fig 5)
    await userEvent.click(screen.getByTestId("quota-agent-row-antigravity"));
    expect(
      screen.getByTestId("prismux-quota-popover").element().getAttribute("data-quota-view"),
    ).toBe("detail");
    expect(screen.getByTestId("quota-detail-updated-at").element().textContent).toContain(
      "更新于 刚刚",
    );

    // Toggle Used -> Remaining
    await userEvent.click(screen.getByTestId("quota-percent-mode-toggle"));
    expect(screen.getByTestId("quota-percent-mode-toggle").element().textContent).toContain("剩余");
    expect(screen.getByTestId("quota-detail-row-gemini:weekly").element().textContent).toContain(
      "93%",
    );

    // Navigate back to list view
    await userEvent.click(screen.getByTestId("quota-detail-back"));
    expect(
      screen.getByTestId("prismux-quota-popover").element().getAttribute("data-quota-view"),
    ).toBe("compact");
  });

  it.each([86, 96])(
    "OpenCode 已用百分比为 %i 时仅告警对应额度，图标和正常窗口保留主题色",
    async (usedPercent) => {
      const providers = ["codex", "opencode"].map((driver): ServerProvider => {
        const provider = makeProvider(driver);
        return {
          ...provider,
          usageLimits: {
            checkedAt: provider.checkedAt,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: driver === "codex" ? 30 : usedPercent,
              },
            ],
          },
        };
      });
      const presentations = new Map([["local", { serverConfig: { providers } }]]);
      await using screen = await render(
        <RegistryProvider
          initialValues={[[environmentPresentations.presentationsWithProvidersAtom, presentations]]}
        >
          <PrismuxStatusBar />
        </RegistryProvider>,
      );

      const foreground = getComputedStyle(screen.getByRole("contentinfo").element()).color;
      for (const provider of providers) {
        const segment = screen
          .getByTestId(`status-bar-quota-segment-${provider.instanceId}`)
          .element();
        expect(getComputedStyle(segment.querySelector("svg")!).fill).toBe(foreground);
      }
      expect(getComputedStyle(screen.getByText("Weekly 30%").element()).color).toBe(foreground);
      expect(getComputedStyle(screen.getByText(`Weekly ${usedPercent}%`).element()).color).not.toBe(
        foreground,
      );
    },
  );

  it("syncs bottom status bar quota windows and mini progress bar live with Detailed/Compact and Used/Remaining toggles", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    window.localStorage.setItem(
      QUOTA_PREFS_STORAGE_KEY,
      JSON.stringify({ viewMode: "detailed", percentMode: "remaining" }),
    );
    const now = Date.parse("2026-11-24T06:00:00Z");
    const quotaSnapshot: DaemonOfficialQuotaSummaryResponse = {
      ok: true,
      cached: false,
      cacheTtlMs: 180_000,
      fetchedAt: now - 5_000,
      fetchedAtIso: new Date(now - 5_000).toISOString(),
      providers: [],
      antigravity: {
        id: "antigravity",
        providerId: "antigravity",
        displayName: "Antigravity",
        source: "official-cli",
        command: 'agy -p "/usage"',
        status: "ok",
        available: true,
        executablePath: "C:\\Users\\Fish\\AppData\\Local\\agy\\bin\\agy.exe",
        remainingCredits: 0,
        fetchedAt: now - 5_000,
        fetchedAtIso: new Date(now - 5_000).toISOString(),
        error: null,
        windows: [
          {
            id: "gemini:weekly",
            group: "Gemini",
            groupId: "gemini",
            window: "weekly",
            shortLabel: "Gemini 周",
            detailLabel: "Gemini · 每周",
            remainingPercent: 90,
            usedPercent: 10,
            resetAtIso: "2026-11-30T20:03:11.000Z",
            resetAtMs: Date.parse("2026-11-30T20:03:11.000Z"),
          },
          {
            id: "gemini:5h",
            group: "Gemini",
            groupId: "gemini",
            window: "5h",
            shortLabel: "Gemini 5h",
            detailLabel: "Gemini · 5h",
            remainingPercent: 84,
            usedPercent: 16,
            resetAtIso: "2026-11-24T07:33:00.000Z",
            resetAtMs: Date.parse("2026-11-24T07:33:00.000Z"),
          },
          {
            id: "claude-gpt:weekly",
            group: "Claude/GPT",
            groupId: "claude-gpt",
            window: "weekly",
            shortLabel: "Claude/GPT 周",
            detailLabel: "Claude/GPT · 每周",
            remainingPercent: 100,
            usedPercent: 0,
            resetAtIso: "2026-12-01T05:30:00.000Z",
            resetAtMs: Date.parse("2026-12-01T05:30:00.000Z"),
          },
          {
            id: "claude-gpt:5h",
            group: "Claude/GPT",
            groupId: "claude-gpt",
            window: "5h",
            shortLabel: "Claude/GPT 5h",
            detailLabel: "Claude/GPT · 5h",
            remainingPercent: 100,
            usedPercent: 0,
            resetAtIso: "2026-11-24T10:59:30.000Z",
            resetAtMs: Date.parse("2026-11-24T10:59:30.000Z"),
          },
        ],
      },
    };

    await using screen = await renderStatusBarInRouter(quotaSnapshot);
    const barEl = screen
      .getByRole("contentinfo", { name: "Prismux 状态栏" })
      .element() as HTMLElement;
    expect(Math.round(barEl.getBoundingClientRect().height)).toBe(20);

    const trigger = screen.getByTestId("status-bar-quota-trigger").element() as HTMLButtonElement;
    expect(trigger.getAttribute("data-quota-bar-mode")).toBe("detailed");
    expect(trigger.getAttribute("data-quota-percent-mode")).toBe("remaining");
    expect(trigger.textContent).toContain("剩余");
    expect(trigger.textContent).toContain("Gemini 周 90%");
    expect(trigger.textContent).toContain("Gemini 5h 84%");
    expect(trigger.textContent).toContain("Claude/GPT 周 100%");
    expect(trigger.textContent).toContain("Claude/GPT 5h 100%");

    // Mini progress bar is present in detailed mode with 90% remaining fill width
    const miniBarFill = screen
      .getByTestId("status-bar-quota-minibar-fill-antigravity")
      .element() as HTMLElement;
    expect(miniBarFill.style.width).toBe("90%");

    // Open popover and switch Remaining -> Used: both bottom bar, mini bar, and popover sync live
    await userEvent.click(trigger);
    await expect.element(page.getByTestId("prismux-quota-popover")).toBeVisible();
    await userEvent.click(page.getByTestId("quota-percent-mode-toggle"));

    expect(trigger.getAttribute("data-quota-percent-mode")).toBe("used");
    expect(trigger.textContent).toContain("已用");
    expect(trigger.textContent).toContain("Gemini 周 10%");
    expect(trigger.textContent).toContain("Gemini 5h 16%");
    expect(trigger.textContent).toContain("Claude/GPT 周 0%");
    expect(trigger.textContent).toContain("Claude/GPT 5h 0%");
    expect(
      (screen.getByTestId("status-bar-quota-minibar-fill-antigravity").element() as HTMLElement)
        .style.width,
    ).toBe("10%");

    // Switch Detailed -> Compact: bottom bar immediately collapses to single primary window without mini bar
    await userEvent.click(page.getByTestId("quota-view-compact"));
    expect(trigger.getAttribute("data-quota-bar-mode")).toBe("compact");
    expect(trigger.textContent).toContain("Gemini 周 10%");
    expect(trigger.textContent).not.toContain("Gemini 5h");
    expect(trigger.textContent).not.toContain("Claude/GPT 周");
    expect(screen.getByTestId("status-bar-quota-minibar-antigravity").query()).toBeNull();

    // Switch back Compact -> Detailed: all 4 windows & mini progress bar return immediately
    await userEvent.click(page.getByTestId("quota-view-detailed"));
    expect(trigger.getAttribute("data-quota-bar-mode")).toBe("detailed");
    expect(trigger.textContent).toContain("Gemini 周 10%");
    expect(trigger.textContent).toContain("Gemini 5h 16%");
    expect(trigger.textContent).toContain("Claude/GPT 周 0%");
    expect(trigger.textContent).toContain("Claude/GPT 5h 0%");
    expect(screen.getByTestId("status-bar-quota-minibar-antigravity").element()).toBeTruthy();

    window.localStorage.removeItem(QUOTA_PREFS_STORAGE_KEY);
  });

  it("hides bottom-bar quota completely when daemon snapshot reports unauthenticated (zero static placeholder)", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    const now = Date.parse("2026-11-25T08:00:00Z");
    const unauthSnapshot: DaemonOfficialQuotaSummaryResponse = {
      ok: true,
      cached: false,
      cacheTtlMs: 180_000,
      fetchedAt: now,
      fetchedAtIso: new Date(now).toISOString(),
      providers: [],
      antigravity: {
        id: "antigravity",
        providerId: "antigravity",
        displayName: "Antigravity",
        source: "official-cli",
        command: 'agy -p "/usage"',
        status: "unauthenticated",
        available: false,
        executablePath: null,
        remainingCredits: null,
        fetchedAt: now,
        fetchedAtIso: new Date(now).toISOString(),
        error: "未检测到官方 agy CLI 登录态",
        windows: [],
      },
    };

    await using screen = await renderStatusBarInRouter(unauthSnapshot);
    const barEl = screen
      .getByRole("contentinfo", { name: "Prismux 状态栏" })
      .element() as HTMLElement;
    expect(Math.round(barEl.getBoundingClientRect().height)).toBe(20);
    expect(screen.getByTestId("status-bar-quota-capsule").query()).toBeNull();
    expect(screen.getByTestId("status-bar-quota-trigger").query()).toBeNull();
    expect(barEl.textContent).not.toContain("未登录");
    expect(barEl.textContent).not.toContain("额度 —");
  });

  it("enables defaultStructuralSharing on app router and avoids spurious PrismuxStatusBar/usePrismuxTraySync rerenders or microtasks across settings navigation", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    const appRouter = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
    expect(appRouter.options.defaultStructuralSharing).toBe(true);

    const hostRenders: number[] = [];
    const rootRoute = createRootRoute({
      component: () => (
        <>
          <Outlet />
          <PrismuxStatusBar />
        </>
      ),
    });
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="route-home">Home</div>,
    });
    const settingsGeneralRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/general",
      component: () => <div data-testid="route-settings-general">General</div>,
    });
    const settingsAppearanceRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/appearance",
      component: () => <div data-testid="route-settings-appearance">Appearance</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([homeRoute, settingsGeneralRoute, settingsAppearanceRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      defaultStructuralSharing: true,
    });

    function TrackedStatusBarHost() {
      const [bump, setBump] = useState(0);
      hostRenders.push(bump);
      return (
        <div>
          <button type="button" onClick={() => setBump((v) => v + 1)}>
            Rerender host {bump}
          </button>
          <RouterProvider router={router} />
        </div>
      );
    }

    await using screen = await render(<TrackedStatusBarHost />);
    await expect.element(screen.getByTestId("route-home")).toBeVisible();

    const queueMicrotaskSpy = vi.spyOn(globalThis, "queueMicrotask");
    try {
      await act(async () => {
        await router.navigate({ to: "/settings/general" });
      });
      await expect.element(screen.getByTestId("route-settings-general")).toBeVisible();

      await act(async () => {
        await router.navigate({ to: "/settings/appearance" });
      });
      await expect.element(screen.getByTestId("route-settings-appearance")).toBeVisible();

      // Trigger an unrelated host rerender; stabilized quota fetchers must not re-fire effects or clear-cache microtasks
      const rendersBefore = hostRenders.length;
      await act(() => {
        (screen.getByRole("button", { name: /Rerender host/ }).element() as HTMLElement).click();
      });
      expect(hostRenders.length).toBe(rendersBefore + 1);

      // Verify zero quota-clear microtasks were scheduled for already-null state
      const clearMicrotasks = queueMicrotaskSpy.mock.calls.filter(([cb]) =>
        String(cb).includes("setDaemonQuota"),
      );
      expect(clearMicrotasks).toHaveLength(0);
    } finally {
      queueMicrotaskSpy.mockRestore();
    }
  });

  it("schedules a single 30-minute (1_800_000 ms) Today-token auto-refresh interval and clears it cleanly on unmount", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    expect(STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS).toBe(30 * 60 * 1_000);

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    try {
      const screen = await renderStatusBarInRouter();
      const bar = screen.getByRole("contentinfo", { name: "Prismux 状态栏" });
      await expect.element(bar).toBeVisible();

      const thirtyMinCalls = setIntervalSpy.mock.calls.filter(
        ([, delay]) => delay === STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS,
      );
      expect(thirtyMinCalls).toHaveLength(1);

      const timerIndex = setIntervalSpy.mock.calls.findIndex(
        ([, delay]) => delay === STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS,
      );
      const timerId = setIntervalSpy.mock.results[timerIndex]?.value;
      expect(timerId).toBeDefined();

      // Unmount must clear the 30-minute timer cleanly (zero leaks / duplicate timers).
      await screen.unmount();
      const clearedIds = clearIntervalSpy.mock.calls.map(([id]) => id);
      expect(clearedIds).toContain(timerId);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it("hot-reloads UsageStatusPopover and QuotaStatusPopover data in-place on the very first click of Refresh", async () => {
    const makeUsageSummary = (todayTokens: number, weekTokens: number): StatusBarUsageSummary => ({
      windows: [],
      antigravityEntries: [],
      primaryWindow: null,
      enabledProviderCount: 1,
      telemetry: {
        todayTokens,
        todayCostUsd: todayTokens > 20_000 ? 0.88 : 0.21,
        weekTokens,
        weekCostUsd: 1.45,
        weekRecords: 12,
        weekSessions: 3,
        cacheHitPercent: 64,
        cacheSavingsUsd: 0.32,
        providers: [
          {
            key: "codex",
            providerKind: "codex",
            providerName: "Codex",
            todayTokens,
            todayCostUsd: todayTokens > 20_000 ? 0.88 : 0.21,
            weekTokens,
            weekCostUsd: 1.45,
            weekRecords: 12,
            weekSessions: 3,
            cacheHitPercent: 64,
            hasQuotaWindow: true,
            isCustomEndpoint: false,
          },
        ],
      },
    });

    const usageRefreshCalls: number[] = [];
    const initialUsageRefreshedAt = new Date(2026, 10, 29, 20, 10, 5).getTime();
    const updatedUsageRefreshedAt = new Date(2026, 10, 29, 20, 12, 48).getTime();
    function UsageHarness() {
      const [summary, setSummary] = useState(() => makeUsageSummary(12_000, 90_000));
      const [lastRefreshedAt, setLastRefreshedAt] = useState(initialUsageRefreshedAt);
      return (
        <UsageStatusPopover
          summary={summary}
          now={updatedUsageRefreshedAt}
          lastRefreshedAt={lastRefreshedAt}
          onClose={() => {}}
          onRefresh={async () => {
            usageRefreshCalls.push(usageRefreshCalls.length + 1);
            setSummary(makeUsageSummary(48_500, 126_500));
            setLastRefreshedAt(updatedUsageRefreshedAt);
          }}
        />
      );
    }

    await using usageScreen = await render(<UsageHarness />);
    const usagePopover = usageScreen.getByTestId("prismux-usage-popover").element() as HTMLElement;
    expect(usagePopover.textContent).toContain("12.0K tok");
    expect(usageScreen.getByTestId("usage-last-refreshed-at").element().textContent).toContain(
      "最近刷新 20:10:05",
    );

    // Click Refresh ONCE -> hot-updates in-place immediately without second click or reopening!
    await userEvent.click(usageScreen.getByTestId("usage-refresh-button"));
    expect(usageRefreshCalls).toHaveLength(1);
    expect(usagePopover.textContent).toContain("48.5K tok");
    expect(usageScreen.getByTestId("usage-last-refreshed-at").element().textContent).toContain(
      "最近刷新 20:12:48",
    );
    expect(usageScreen.getByTestId("usage-refresh-button").element().textContent).toContain(
      "已刷新",
    );

    // Same first-click hot-reload guarantee for QuotaStatusPopover (both list & detail views)
    const quotaInitialTs = new Date(2026, 10, 29, 20, 15, 0).getTime();
    const quotaUpdatedTs = new Date(2026, 10, 29, 20, 16, 22).getTime();
    const makeQuota = (usedPercent: number, fetchedAt: number) =>
      aggregateQuotaSummary(
        {
          ok: true,
          cached: false,
          cacheTtlMs: 900_000,
          fetchedAt,
          fetchedAtIso: new Date(fetchedAt).toISOString(),
          providers: [],
          antigravity: {
            id: "antigravity",
            providerId: "antigravity",
            displayName: "Antigravity",
            source: "official-cli",
            command: 'agy -p "/usage"',
            status: "ok",
            available: true,
            executablePath: "C:\\Users\\Fish\\AppData\\Local\\agy\\bin\\agy.exe",
            remainingCredits: 100,
            fetchedAt,
            fetchedAtIso: new Date(fetchedAt).toISOString(),
            error: null,
            windows: [
              {
                id: "gemini:weekly",
                group: "Gemini",
                groupId: "gemini",
                window: "weekly",
                shortLabel: "Gemini 周",
                detailLabel: "Gemini · 每周",
                remainingPercent: 100 - usedPercent,
                usedPercent,
                resetAtIso: "2026-12-01T00:00:00.000Z",
                resetAtMs: Date.parse("2026-12-01T00:00:00.000Z"),
              },
            ],
          },
        },
        [],
        quotaUpdatedTs,
      );

    const quotaRefreshCalls: boolean[] = [];
    function QuotaHarness() {
      const [summary, setSummary] = useState(() => makeQuota(10, quotaInitialTs));
      const [prefs, setPrefs] = useState<QuotaPreferences>({
        viewMode: "detailed",
        percentMode: "used",
      });
      return (
        <QuotaStatusPopover
          summary={summary}
          prefs={prefs}
          onPrefsChange={setPrefs}
          now={quotaUpdatedTs}
          onRefresh={async (force) => {
            quotaRefreshCalls.push(force);
            setSummary(makeQuota(37, quotaUpdatedTs));
          }}
        />
      );
    }

    await using quotaScreen = await render(<QuotaHarness />);
    const quotaPopover = quotaScreen.getByTestId("prismux-quota-popover").element() as HTMLElement;
    expect(quotaPopover.textContent).toContain("10%");
    expect(quotaScreen.getByTestId("quota-last-refreshed-at").element().textContent).toContain(
      "最近刷新 20:15:00",
    );

    // Click Refresh ONCE -> forces fresh fetch (force=true) and hot-updates in-place immediately!
    await userEvent.click(quotaScreen.getByTestId("quota-refresh-button"));
    expect(quotaRefreshCalls).toEqual([true]);
    expect(quotaPopover.textContent).toContain("37%");
    expect(quotaScreen.getByTestId("quota-last-refreshed-at").element().textContent).toContain(
      "最近刷新 20:16:22",
    );
  });

  it("auto-scans listening ports on startup without clicking and renders last-updated timestamp & refresh policy in PortsStatusPopover", async () => {
    window.localStorage.removeItem(STATUS_BAR_VISIBILITY_STORAGE_KEY);
    const fetchPortsSpy = vi.spyOn(prismuxDaemonClient, "fetchSystemPorts").mockResolvedValue({
      ok: true,
      ports: [
        {
          port: 5173,
          pid: 4101,
          processName: "vite",
          cwd: "D:\\Fish-code\\AGY\\Prismux",
          scope: "workspace",
          protected: false,
        },
        {
          port: 8080,
          pid: 4102,
          processName: "node",
          scope: "external",
          protected: false,
        },
      ],
    } as DaemonSystemPortsResponse);

    try {
      const rootRoute = createRootRoute({
        component: () => (
          <PrismuxTelemetryProvider daemonReady occluded={false}>
            <PrismuxStatusBar />
          </PrismuxTelemetryProvider>
        ),
      });
      const router = createRouter({
        routeTree: rootRoute,
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });

      await using screen = await render(<RouterProvider router={router} />);
      const portsTrigger = screen.getByTestId("status-bar-ports-trigger");
      await expect.element(portsTrigger).toBeVisible();

      // Without any click, background startup auto-scan updates pill to Ports (2) after the 1.2s non-blocking yield.
      await vi.waitFor(
        () => {
          expect(portsTrigger.element().textContent).toContain("Ports (2)");
        },
        { timeout: 4_000 },
      );
      expect(fetchPortsSpy).toHaveBeenCalledTimes(1);

      // Opening the popover immediately displays header timestamp, 5s live cadence, startup trigger, and full policy hint.
      await userEvent.click(portsTrigger);
      await expect.element(page.getByTestId("prismux-ports-popover")).toBeVisible();
      expect(page.getByTestId("ports-last-updated-at").element().textContent).toMatch(
        /^最近更新 \d{2}:\d{2}:\d{2}$/,
      );
      expect(page.getByTestId("ports-active-cadence").element().textContent).toContain("5s 实时");
      expect(page.getByTestId("ports-last-trigger").element().textContent).toContain("启动自扫");
      expect(page.getByTestId("ports-policy-hint").element().textContent).toBe(
        PORTS_REFRESH_POLICY_COPY.zh,
      );
    } finally {
      fetchPortsSpy.mockRestore();
    }
  });

  it("renders PortsStatusPopover awaiting, scanning, updated HH:mm:ss, cross-day MM/DD HH:mm, and English bilingual copy accurately", async () => {
    const baseNow = new Date(2026, 10, 30, 19, 45, 10).getTime();
    const afterRefreshTs = new Date(2026, 10, 30, 19, 45, 28).getTime();

    function PortsHarness() {
      const [scanState, setScanState] = useState<PortsScanState>(INITIAL_PORTS_SCAN_STATE);
      return (
        <PortsStatusPopover
          state={scanState}
          activeWorkspaceRoot="D:\\Fish-code\\AGY\\Prismux"
          daemonReady
          now={afterRefreshTs}
          locale="zh"
          onRefresh={async () => {
            setScanState({
              ports: [
                {
                  port: 3000,
                  pid: 9001,
                  processName: "next-server",
                  cwd: "D:\\Fish-code\\AGY\\Prismux",
                  scope: "workspace",
                  protected: false,
                },
              ],
              loading: false,
              error: null,
              failureStreak: 0,
              lastScannedAt: afterRefreshTs,
              lastTrigger: "manual",
              activeIntervalMs: PORTS_ACTIVE_POLL_INTERVAL_MS,
            });
          }}
          onKillPort={async () => ({ ok: true })}
          onOpenUrl={() => {}}
        />
      );
    }

    await using zhScreen = await render(<PortsHarness />);
    expect(zhScreen.getByTestId("ports-last-updated-at").element().textContent).toBe(
      "等待首次扫描",
    );
    expect(zhScreen.getByTestId("ports-policy-hint").element().textContent).toBe(
      PORTS_REFRESH_POLICY_COPY.zh,
    );

    await userEvent.click(zhScreen.getByTestId("ports-refresh-button"));
    expect(zhScreen.getByTestId("ports-last-updated-at").element().textContent).toBe(
      "最近更新 19:45:28",
    );
    expect(zhScreen.getByTestId("ports-active-cadence").element().textContent).toContain("5s 实时");
    expect(zhScreen.getByTestId("ports-last-trigger").element().textContent).toContain("手动扫描");

    // Verify English bilingual rendering + cross-day MM/DD HH:mm format.
    const prevDayTs = new Date(2026, 10, 29, 22, 15, 0).getTime();
    await using enScreen = await render(
      <PortsStatusPopover
        state={{
          ports: [],
          loading: false,
          error: null,
          failureStreak: 0,
          lastScannedAt: prevDayTs,
          lastTrigger: "popover",
          activeIntervalMs: PORTS_ACTIVE_POLL_INTERVAL_MS,
        }}
        activeWorkspaceRoot={null}
        daemonReady
        now={baseNow}
        locale="en"
        onRefresh={async () => {}}
        onKillPort={async () => ({ ok: true })}
        onOpenUrl={() => {}}
      />,
    );
    expect(enScreen.getByTestId("ports-last-updated-at").element().textContent).toBe(
      "Updated 11/29 22:15",
    );
    expect(enScreen.getByTestId("ports-policy-hint").element().textContent).toBe(
      PORTS_REFRESH_POLICY_COPY.en,
    );
  });
});
