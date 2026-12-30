import { scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ClientSettings,
  type DesktopPreviewBridge,
  type DesktopPreviewPointerEvent,
  type PreviewControlOwner,
  type PreviewSessionSnapshot,
} from "@prismux/core-contracts";
import { StrictMode } from "react";
import { resolveAdaptiveFillViewportSize } from "@prismux/core-shared/previewViewport";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  setShown: vi.fn<DesktopPreviewBridge["setShown"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("./previewRuntime"), async (original) => ({
  ...(await original()),
  rendersServerTabNatively: () => true,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => ({ ...actual.ensureLocalApi(), persistence: mocks as never }),
  };
});

// The Electron desktop bridge; a browser has none.
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    createTab: mocks.createTab,
    closeTab: mocks.closeTab,
    registerWebview: mocks.registerWebview,
    setShown: mocks.setShown,
    getPreviewConfig: mocks.getPreviewConfig,
    onStateChange: () => () => {},
  } as never,
}));

vi.mock(import("~/components/preview/usePreviewBridge"), async (original) => ({
  ...(await original()),
  usePreviewBridge: () => undefined,
}));

import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "~/hooks/useSettings";
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { ElectronBrowserHost } from "./ElectronBrowserHost";
import { BrowserSurfaceSlot } from "./BrowserSurfaceSlot";
import { requestBrowserWindow } from "./browserPopoutWindow";
import { useBrowserPointerStore } from "./browserPointerStore";
import { acquireBrowserSurface, useBrowserSurfaceStore } from "./browserSurfaceStore";
import { previewRuntimeTabId } from "./previewRuntimeTabId";
import "~/index.css";

const threadRef = scopeThreadRef(
  EnvironmentId.make("host-webview-order"),
  ThreadId.make("thread-webview-order"),
);

const snapshot = (tabId: string, updatedAt: string): PreviewSessionSnapshot => ({
  threadId: threadRef.threadId,
  tabId,
  navStatus: { _tag: "Success", url: `https://example.com/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  updatedAt,
});

function setup(): Disposable {
  __resetClientSettingsPersistenceForTests();
  mocks.getClientSettings.mockReset().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  mocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  mocks.createTab.mockReset().mockResolvedValue(undefined);
  mocks.closeTab.mockReset().mockResolvedValue(undefined);
  mocks.registerWebview.mockReset().mockResolvedValue(undefined);
  mocks.setShown.mockReset().mockResolvedValue(undefined);
  mocks.getPreviewConfig.mockReset().mockResolvedValue({
    partition: "persist:t3-preview-default",
    webPreferences: "contextIsolation=yes",
    preloadUrl: null,
  });
  return {
    [Symbol.dispose]() {
      resetPreviewStateForTests();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

async function renderHost() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <StrictMode>
        <AppAtomRegistryProvider>
          <ElectronBrowserHost />
        </AppAtomRegistryProvider>
      </StrictMode>,
      { router: false },
    ),
  );
  // Unmounting releases each tab on a close timer; run it now so it never fires in a later test.
  stack.defer(async () => {
    using _timers = fakeTimers();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(() => ensureClientSettingsHydrated());
  const environment = stack.move();
  return { container: screen.container, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}

function setupPointerTab(tabId: string, initialOwner: PreviewControlOwner = "agent") {
  const serverEpoch = "server-control";
  const runtimeId = previewRuntimeTabId(threadRef, serverEpoch, tabId);
  const surface = acquireBrowserSurface(runtimeId);
  let revision = 0;
  const setOwner = (controlOwner: PreviewControlOwner) => {
    revision += 1;
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        {
          ...snapshot(tabId, `2026-01-01T00:00:0${revision}.000Z`),
          controlOwner,
          controlAction: "点击元素",
          viewport: { _tag: "preset", presetId: "iphone-12-pro", width: 390, height: 844 },
        },
      ],
      serverEpoch,
      revision,
    });
  };
  setOwner(initialOwner);
  return {
    setOwner,
    present: (visible: boolean) => {
      surface.present({ x: 330, y: 40, width: 500, height: 520 }, visible);
    },
    point: (sequence: number, patch: Partial<DesktopPreviewPointerEvent> = {}) =>
      useBrowserPointerStore.getState().apply({
        tabId: runtimeId,
        phase: "click",
        x: 160,
        y: 210,
        sequence,
        createdAt: "2000-01-01T00:00:00.000Z",
        ...patch,
      }),
    [Symbol.dispose]: surface.release,
  };
}

describe("ElectronBrowserHost", () => {
  it("置顶空壳由主进程统一定位，渲染层不再传入主窗宽高", async () => {
    const open = vi.fn(() => null);
    using _open = stubGlobal("open", open);
    await expect(requestBrowserWindow(new AbortController().signal)).rejects.toThrow(
      "Window blocked",
    );
    expect(open).toHaveBeenCalledWith(expect.any(String), expect.any(String), "popup");
  });

  it.each([1.25, 1.5])(
    "按设备像素对齐四条边，侧栏收放只改变裁剪且不压缩网页（缩放 %s）",
    async (ratio) => {
      using _state = setup();
      using _ratio = stubGlobal("devicePixelRatio", ratio);
      const tabId = "tab_fractional";
      const serverEpoch = "server-fractional";
      const runtimeId = previewRuntimeTabId(threadRef, serverEpoch, tabId);
      reconcilePreviewServerSessions(threadRef, {
        sessions: [{ ...snapshot(tabId, "2026-01-01T00:00:01.000Z"), viewport: { _tag: "fill" } }],
        serverEpoch,
        revision: 1,
      });
      await using host = await renderHost();
      await using panel = await render(
        <div
          data-preview-panel-mode="inline"
          style={{
            position: "fixed",
            right: 24.4,
            top: 41.35,
            width: 205.25,
            height: 161.5,
            overflow: "clip",
          }}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            style={{ position: "absolute", left: -4, width: 12, height: "100%", zIndex: 2 }}
          />
          <div style={{ position: "absolute", right: 0, width: 374.36, height: "100%" }}>
            <BrowserSurfaceSlot tabId={runtimeId} visible className="absolute inset-0" />
          </div>
        </div>,
        { router: false },
      );
      const wrapper = host.container.querySelector<HTMLElement>("[data-preview-viewport]")!;
      const shell = panel.container.querySelector<HTMLElement>("[data-preview-panel-mode]")!;
      const slot = panel.container.querySelector("[data-browser-surface-slot]")!;
      const state = () => useBrowserSurfaceStore.getState().byTabId[runtimeId]!;
      const original = state().rect!;
      const rect = slot.getBoundingClientRect();
      for (const [actual, expected] of [
        [original.x, rect.left],
        [original.y, rect.top],
        [original.x + original.width, rect.right],
        [original.y + original.height, rect.bottom],
      ] as const) {
        expect(actual * ratio).toBeCloseTo(Math.round(expected * ratio), 5);
      }
      const edge = shell.getBoundingClientRect().left;
      const hit = (x: number) => wrapper.contains(document.elementFromPoint(x, rect.top + 60));
      expect(hit(edge - 5)).toBe(false);
      expect(document.elementFromPoint(edge + 5, rect.top + 60)).toBe(shell.firstElementChild);
      expect(hit(edge + 12)).toBe(true);
      expect(wrapper.style.clipPath).toContain("inset");
      const canvas = wrapper.firstElementChild!.getBoundingClientRect();
      expect(canvas.right).toBeCloseTo(original.x + original.width, 1);
      expect(canvas.bottom).toBeCloseTo(original.y + original.height, 1);
      shell.style.width = "0px";
      await vi.waitFor(() => expect(state().visible).toBe(false));
      shell.style.width = "393px";
      await vi.waitFor(() => {
        expect(state().visible).toBe(true);
        expect(wrapper.style.clipPath).toBe("");
        expect(hit(edge - 5)).toBe(true);
      });
      expect(state().rect).toBe(original);
    },
  );

  it("跨屏切换 125% 和 150% 时不依赖窗口尺寸变化，卸载后停止监听", async () => {
    const tabId = "tab_moving_between_displays";
    const media = window.matchMedia.bind(window);
    const resolutions: MediaQueryList[] = [];
    using _media = stubGlobal("matchMedia", (query: string) => {
      const list = media(query);
      if (query.startsWith("(resolution:")) resolutions.push(list);
      return list;
    });
    using _first = stubGlobal("devicePixelRatio", 1.25);
    await using screen = await render(
      <div style={{ position: "fixed", left: 32.5, top: 12, width: 180, height: 110 }}>
        <BrowserSurfaceSlot tabId={tabId} visible className="absolute inset-0" />
      </div>,
      { router: false },
    );
    const state = () => useBrowserSurfaceStore.getState().byTabId[tabId]!;
    const owner = state().owner;
    expect(state().rect?.x).toBe(41 / 1.25);
    using _second = stubGlobal("devicePixelRatio", 1.5);
    resolutions.at(-1)!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(state().rect?.x).toBe(49 / 1.5));
    expect(resolutions.at(-1)?.media).toContain("1.5dppx");
    expect(state().owner).toBe(owner);
    await screen.unmount();
    const count = resolutions.length;
    resolutions.at(-1)!.dispatchEvent(new Event("change"));
    expect(resolutions).toHaveLength(count);
    expect(state().owner).toBeNull();
  });

  it("侧栏只做平移时跟随终点，重新渲染不抢占同一个标签的租约", async () => {
    const tabId = "tab_sliding_panel";
    const view = (radius: number) => (
      <div
        data-preview-panel-mode="inline"
        style={{
          position: "fixed",
          left: 24,
          top: 20,
          width: 360,
          height: 200,
          transition: "transform 80ms linear",
        }}
      >
        <BrowserSurfaceSlot
          tabId={tabId}
          visible
          className="absolute inset-0"
          cornerRadius={radius}
        />
      </div>
    );
    await using screen = await render(view(0), { router: false });
    const panel = screen.container.querySelector<HTMLElement>("[data-preview-panel-mode]")!;
    const state = () => useBrowserSurfaceStore.getState().byTabId[tabId]!;
    const owner = state().owner;
    expect(panel.getBoundingClientRect().left).toBe(24);
    panel.style.transform = "translateX(87px)";
    await vi.waitFor(() => expect(state().rect?.x).toBe(111));
    await screen.rerender(view(8));
    expect(state().cornerRadius).toBe(8);
    expect(state().owner).toBe(owner);
    await screen.unmount();
    expect(state().owner).toBeNull();
  });

  it("用户禁用自动悬浮后，隐藏标签无需等下一帧就能确认展示请求", async () => {
    using _state = setup();
    mocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      browserAutoShowFloatingPreview: false,
    });
    using _bridge = stubGlobal("desktopBridge", {
      getWindowZoomFactor: () => 1,
      preview: {
        setShown: mocks.setShown,
        setColorScheme: vi.fn().mockResolvedValue(undefined),
        setZoomFactor: vi.fn().mockResolvedValue(undefined),
      },
    });
    const tabId = "tab_no_float";
    const serverEpoch = "server-no-float";
    const runtimeId = previewRuntimeTabId(threadRef, serverEpoch, tabId);
    const apply = (revision: number, id?: string) =>
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          {
            ...snapshot(tabId, `2026-01-01T00:00:0${revision}.000Z`),
            runtime: "server",
            ...(id ? { reveal: true, revealRequest: { id, force: false } } : {}),
          },
        ],
        serverEpoch,
        revision,
      });
    apply(1);
    await using screen = await renderHost();
    expect(screen.container.querySelector("webview")).not.toBeNull();
    using _timers = fakeTimers();
    mocks.setShown.mockClear();
    await act(() => apply(2, "reveal-hidden"));
    expect(mocks.setShown).toHaveBeenCalledWith(runtimeId, false, "reveal-hidden");
  });

  it("标签卸载后迟到的 webview 注册回执不能重新申报显示状态", async () => {
    using _state = setup();
    const tabId = "tab_closed";
    const serverEpoch = "server-register";
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot(tabId, "2026-01-01T00:00:01.000Z")],
      serverEpoch,
      revision: 1,
    });
    await using screen = await renderHost();
    const webview = screen.container.querySelector("webview")!;
    const registered = Promise.withResolvers<void>();
    mocks.registerWebview.mockReturnValueOnce(registered.promise);
    Object.defineProperty(webview, "getWebContentsId", { value: () => 47 });
    webview.dispatchEvent(new Event("dom-ready"));
    await vi.waitFor(() => expect(mocks.registerWebview).toHaveBeenCalledTimes(1));
    await act(() =>
      reconcilePreviewServerSessions(threadRef, { sessions: [], serverEpoch, revision: 2 }),
    );
    expect(webview.isConnected).toBe(false);
    mocks.setShown.mockClear();
    await act(async () => {
      registered.resolve();
      await registered.promise;
    });
    expect(mocks.setShown).not.toHaveBeenCalled();
  });

  it("指针位于桌面网页自己的前景层，跟随缩放且人工接管后不再重播", async () => {
    using _state = setup();
    using tab = setupPointerTab("tab_control");
    tab.present(true);
    await using screen = await renderHost();
    const host = screen.container.querySelector("webview")!.parentElement!;
    const cursor = () => host.querySelector<HTMLElement>("[data-agent-browser-cursor]");
    await act(() => tab.point(4));
    expect(cursor()).not.toBeNull();
    expect(cursor()?.closest("[data-agent-control-overlay]")).not.toBeNull();
    const transform = new DOMMatrix(cursor()!.style.transform);
    expect(transform.m41).toBeCloseTo((160 * Number.parseFloat(host.style.width)) / 390, 1);
    expect(transform.m42).toBeCloseTo((210 * Number.parseFloat(host.style.height)) / 844, 1);
    expect(host.querySelector("[data-agent-cursor-label]")?.textContent).toBe("点击元素");
    host.style.setProperty("--pmx-accent", "rgb(20, 120, 220)");
    host.dataset.pmxReducedMotion = "1";
    const pulse = host.querySelector<HTMLElement>("[data-agent-cursor-impact]")!;
    expect(getComputedStyle(pulse).color).toBe("rgb(20, 120, 220)");
    expect(getComputedStyle(pulse).borderStyle).toBe("none");
    expect(getComputedStyle(pulse).animationName).toBe("none");
    expect(getComputedStyle(cursor()!).pointerEvents).toBe("none");
    await act(() => tab.point(3, { x: 4 }));
    expect(new DOMMatrix(cursor()!.style.transform).m41).toBe(transform.m41);
    await act(() => tab.setOwner("human"));
    expect(cursor()).toBeNull();
    await act(() => tab.setOwner("agent"));
    expect(cursor()).toBeNull();
    await act(() => tab.point(4));
    expect(cursor()).toBeNull();
    await act(() => tab.point(5, { phase: "move" }));
    expect(cursor()).not.toBeNull();
    expect(host.querySelector("[data-agent-cursor-impact]")).toBeNull();
  });

  it.each([3, 5])("人工接管期间收到序号 %i 的指针，交还后仅响应新事件", async (sequence) => {
    using _state = setup();
    using tab = setupPointerTab(`tab_human_${sequence}`);
    tab.present(true);
    await using screen = await renderHost();
    const cursor = () => screen.container.querySelector("[data-agent-browser-cursor]");
    await act(() => tab.point(4));
    expect(cursor()).not.toBeNull();
    await act(() => tab.setOwner("human"));
    await act(() => tab.point(sequence));
    expect(cursor()).toBeNull();
    await act(() => tab.setOwner("agent"));
    expect(cursor()).toBeNull();
    await act(() => tab.point(sequence));
    expect(cursor()).toBeNull();
    await act(() => tab.point(6));
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).not.toBeNull();
  });

  it.each(["面板重开", "崩溃恢复"])("%s后不重播已结束的点击波纹", async (scenario) => {
    using _state = setup();
    using tab = setupPointerTab(`tab_restore_${scenario}`);
    await using screen = await renderHost();
    using _timers = fakeTimers();
    const pulse = () => screen.container.querySelector("[data-agent-cursor-impact]");
    const guest = screen.container.querySelector("webview")!;
    // 首次指针可能先于面板布局到达，不能按发送方时钟判断是否过期。
    await act(() => tab.point(1));
    await act(() => tab.present(true));
    expect(pulse()).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(pulse()).toBeNull();
    if (scenario === "面板重开") {
      await act(() => tab.present(false));
      expect(guest.getAttribute("aria-hidden")).toBe("true");
      await act(() => tab.present(true));
      expect(guest.hasAttribute("aria-hidden")).toBe(false);
    } else {
      await act(() => {
        guest.dispatchEvent(new Event("render-process-gone"));
      });
      await act(() => vi.advanceTimersByTimeAsync(280));
      expect(guest.isConnected).toBe(false);
      expect(screen.container.querySelector("webview")).not.toBeNull();
    }
    expect(pulse()).toBeNull();
    await act(() => tab.point(1));
    expect(pulse()).toBeNull();
    await act(() => tab.point(2));
    expect(pulse()).not.toBeNull();
  });

  it("首个指针早于宿主挂载和控制快照时，仍在首次展示时生效", async () => {
    using _state = setup();
    using tab = setupPointerTab("tab_early_pointer", "unclaimed");
    using _timers = fakeTimers();
    tab.point(1);
    tab.present(true);
    await using screen = await renderHost();
    const pulse = () => screen.container.querySelector("[data-agent-cursor-impact]");
    expect(pulse()).toBeNull();
    await act(() => tab.setOwner("agent"));
    expect(pulse()).not.toBeNull();
  });

  it("首次显示只接收本地刚收到的指针，发送方时间超前也不会重播", async () => {
    using _state = setup();
    using tab = setupPointerTab("tab_first_pointer", "unclaimed");
    await using screen = await renderHost();
    using _timers = fakeTimers();
    const pulse = () => screen.container.querySelector("[data-agent-cursor-impact]");
    await act(() => tab.point(1, { createdAt: "2099-01-01T00:00:00.000Z" }));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await act(() => tab.present(true));
    await act(() => tab.setOwner("agent"));
    expect(pulse()).toBeNull();
    await act(() => tab.point(2));
    expect(pulse()).not.toBeNull();
  });

  it("隐藏时接管会丢弃待展示的点击，交还后的新点击只在重开时展示一次", async () => {
    using _state = setup();
    using tab = setupPointerTab("tab_hidden_handoff");
    await using screen = await renderHost();
    using _timers = fakeTimers();
    const cursor = () => screen.container.querySelector("[data-agent-browser-cursor]");
    await act(() => tab.point(4));
    await act(() => tab.setOwner("human"));
    await act(() => tab.setOwner("agent"));
    await act(() => tab.present(true));
    expect(cursor()).toBeNull();
    await act(() => tab.present(false));
    await act(() => tab.point(5));
    await act(() => tab.present(true));
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).not.toBeNull();
    await act(() => tab.present(false));
    await act(() => tab.present(true));
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).toBeNull();
  });

  it("完整卸载再挂载同一标签时，不继承上个宿主的落点", async () => {
    using _state = setup();
    using tab = setupPointerTab("tab_host_remount");
    tab.present(true);
    {
      await using screen = await renderHost();
      await act(() => tab.point(1));
      expect(screen.container.querySelector("[data-agent-cursor-impact]")).not.toBeNull();
    }
    await using screen = await renderHost();
    expect(screen.container.querySelector("[data-agent-browser-cursor]")).toBeNull();
    await act(() => tab.point(2));
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).not.toBeNull();
  });

  it.each([true, false])(
    "隐藏时从手机和自由尺寸切回上次填充区域（曾显示面板 = %s）",
    async (docked) => {
      using _state = setup();
      const tabId = docked ? "tab_97" : "tab_98";
      const runtimeId = previewRuntimeTabId(threadRef, "server-layout", tabId);
      const apply = (revision: number, viewport: PreviewSessionSnapshot["viewport"]) =>
        reconcilePreviewServerSessions(threadRef, {
          sessions: [{ ...snapshot(tabId, `2026-01-01T00:00:0${revision}.000Z`), viewport }],
          serverEpoch: "server-layout",
          revision,
        });
      apply(1, { _tag: "fill" });
      const surface = acquireBrowserSurface(runtimeId);
      if (docked) surface.present({ x: 0, y: 0, width: 540, height: 500 }, true);
      await using screen = await renderHost();
      const webview = screen.container.querySelector("webview")!;
      const adaptiveDocked = resolveAdaptiveFillViewportSize({ width: 540, height: 500 });
      const fill = docked
        ? { width: adaptiveDocked.width, height: adaptiveDocked.height }
        : { width: 1280, height: 800 };
      const drawn = async (size: { width: number; height: number }) => {
        await vi.waitFor(() => {
          const content = useBrowserSurfaceStore.getState().byTabId[runtimeId]?.content;
          expect(content && Math.round(content.width / content.scale)).toBe(size.width);
          expect(content && Math.round(content.height / content.scale)).toBe(size.height);
        });
        expect([webview.style.width, webview.style.height]).toEqual([
          `${size.width}px`,
          `${size.height}px`,
        ]);
      };
      await drawn(fill);
      await act(() => surface.release());
      const phone = { _tag: "preset", presetId: "iphone-12-pro", width: 390, height: 844 } as const;
      await act(() => apply(2, phone));
      await drawn(phone);
      await act(() => apply(3, { _tag: "fill" }));
      await drawn(fill);
      const custom = { _tag: "freeform", width: 900, height: 600 } as const;
      await act(() => apply(4, custom));
      await drawn(custom);
      await act(() => apply(5, { _tag: "fill" }));
      await drawn(fill);
    },
  );

  it("置顶浏览器窗口同步大尺寸后，隐藏桌面 webview 自动扩至全宽且关闭后回退原侧栏布局", async () => {
    using _state = setup();
    const tabId = "tab_popout_resize";
    const runtimeId = previewRuntimeTabId(threadRef, "server-popout", tabId);
    reconcilePreviewServerSessions(threadRef, {
      sessions: [{ ...snapshot(tabId, "2026-01-01T00:00:01.000Z"), viewport: { _tag: "fill" } }],
      serverEpoch: "server-popout",
      revision: 1,
    });
    const surface = acquireBrowserSurface(runtimeId);
    surface.present({ x: 0, y: 0, width: 500, height: 600 }, true);
    await using screen = await renderHost();
    const webview = screen.container.querySelector("webview")!;
    const sidebarAdaptive = resolveAdaptiveFillViewportSize({ width: 500, height: 600 });
    await vi.waitFor(() => {
      const fillContent = useBrowserSurfaceStore.getState().byTabId[runtimeId]?.fillContent;
      expect(fillContent && Math.round(fillContent.width / fillContent.scale)).toBe(
        sidebarAdaptive.width,
      );
      expect([webview.style.width, webview.style.height]).toEqual([
        `${sidebarAdaptive.width}px`,
        `${sidebarAdaptive.height}px`,
      ]);
    });

    // 切至独立置顶大窗（1920x980）：隐藏 webview 立刻铺满独立窗真实宽度，不再保留 500px 竖条。
    await act(() => {
      surface.release();
      useBrowserSurfaceStore.getState().setPopoutSize(runtimeId, { width: 1920, height: 980 });
    });
    await vi.waitFor(() => {
      expect([webview.style.width, webview.style.height]).toEqual(["1920px", "980px"]);
    });
    expect(
      webview.closest("[data-preview-rendering]")?.getAttribute("data-preview-rendering"),
    ).toBe("active");

    // 关闭置顶窗后恢复到原侧栏 fillContent 尺寸。
    await act(() => {
      useBrowserSurfaceStore.getState().setPopoutSize(runtimeId, null);
    });
    await vi.waitFor(() => {
      const fillContent = useBrowserSurfaceStore.getState().byTabId[runtimeId]?.fillContent;
      expect(fillContent && Math.round(fillContent.width / fillContent.scale)).toBe(
        sidebarAdaptive.width,
      );
      expect([webview.style.width, webview.style.height]).toEqual([
        `${sidebarAdaptive.width}px`,
        `${sidebarAdaptive.height}px`,
      ]);
    });
  });

  it("后台捕获超高自适应填充标签时在宿主窗口内等比落位，保持逻辑 CSS 视口不被裁切", async () => {
    using _state = setup();
    const tabId = "tab_hidden_tall_capture";
    const runtimeId = previewRuntimeTabId(threadRef, "server-tall", tabId);
    reconcilePreviewServerSessions(threadRef, {
      sessions: [{ ...snapshot(tabId, "2026-01-01T00:00:01.000Z"), viewport: { _tag: "fill" } }],
      serverEpoch: "server-tall",
      revision: 1,
    });
    const surface = acquireBrowserSurface(runtimeId);
    // 模拟窄侧栏（如 450x755 -> 逻辑 1280x2148），高于当前浏览器测试窗口高度。
    surface.present({ x: 0, y: 0, width: 450, height: 755 }, true);
    await using screen = await renderHost();
    const webview = screen.container.querySelector("webview")!;
    const wrapper = webview.closest<HTMLElement>("[data-preview-rendering]")!;
    const expected = resolveAdaptiveFillViewportSize({ width: 450, height: 755 });
    await vi.waitFor(() => {
      const fillContent = useBrowserSurfaceStore.getState().byTabId[runtimeId]?.fillContent;
      expect(fillContent && Math.round(fillContent.height / fillContent.scale)).toBe(
        expected.height,
      );
      expect([webview.style.width, webview.style.height]).toEqual([
        `${expected.width}px`,
        `${expected.height}px`,
      ]);
    });

    // 切到后台并触发捕获活动：wrapper 尺寸收敛在宿主窗口以内，同时 webview 保持 1280x2148 逻辑尺寸与 matrix3d。
    await act(() => {
      surface.release();
      useBrowserSurfaceStore.getState().acquireActivity(runtimeId);
    });
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-preview-rendering")).toBe("active");
      expect(Number.parseFloat(wrapper.style.height)).toBeLessThanOrEqual(window.innerHeight + 0.5);
      expect(Number.parseFloat(wrapper.style.width)).toBeLessThanOrEqual(window.innerWidth + 0.5);
    });
    expect([webview.style.width, webview.style.height]).toEqual([
      `${expected.width}px`,
      `${expected.height}px`,
    ]);
    expect(webview.style.transform).toMatch(/^matrix3d\(/);
  });

  it("never moves a tab's webview when the server reorders tabs by last update", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_7", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const webviews = () => [...host.querySelectorAll("webview")];
    const before = webviews();
    expect(before.map((node) => node.getAttribute("data-preview-server-tab")).toSorted()).toEqual([
      "tab_7",
      "tab_8",
    ]);

    // Electron destroys a webview's guest when its element leaves the DOM, so a reorder that
    // detaches and re-inserts the element blanks the tab.
    const detached: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) detached.push(...record.removedNodes);
    });
    observer.observe(host, { childList: true, subtree: true });

    await act(async () => {
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
          snapshot("tab_7", "2026-01-01T00:00:03.000Z"),
        ],
        serverEpoch: "server-a",
        revision: 2,
      });
    });
    observer.takeRecords().forEach((record) => detached.push(...record.removedNodes));
    observer.disconnect();

    expect(detached).toEqual([]);
    const after = webviews();
    expect(after).toHaveLength(2);
    expect(after.every((node, index) => node.isSameNode(before[index]!))).toBe(true);
  });
});
