import { EnvironmentId } from "@prismux/core-contracts";
import { resolveAdaptiveFillViewportSize } from "@prismux/core-shared/previewViewport";
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamInput,
} from "@prismux/client-runtime/preview/server-browser-stream";
import { createRef, Profiler } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn<(target: unknown, handlers: PreviewStreamEvents) => unknown>(),
  sent: [] as PreviewStreamInput[],
  stop: vi.fn(async (_args: unknown) => ({ _tag: "Success" })),
  canInterrupt: false,
  access: { url: "ws://preview.test", token: "test" },
  painted: null as (() => void) | null,
}));

vi.mock(import("@prismux/client-runtime/preview/server-browser-stream"), async (original) => {
  const runtime = await original();
  return {
    ...runtime,
    createPreviewStreamClient: mocks.createClient as never,
    createPreviewFramePainter: (canvas, onPainted) => {
      mocks.painted = onPainted ?? null;
      return runtime.createPreviewFramePainter(canvas, onPainted);
    },
  };
});

vi.mock(import("~/state/previewStream"), async (original) => ({
  ...(await original()),
  usePreviewStreamAccess: () => mocks.access as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => ({
    title: "周末出游",
    runtime: { status: "running", activeRunId: "run-trip" },
  })) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => mocks.canInterrupt,
}));
vi.mock(import("~/state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => mocks.stop) as never,
}));

import { ServerBrowserSurface, type ServerBrowserHandle } from "./ServerBrowserSurface";
import "~/index.css";

function setup() {
  mocks.sent.length = 0;
  mocks.canInterrupt = false;
  mocks.stop.mockClear();
  mocks.painted = null;
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => mocks.sent.push(input),
    stop: () => undefined,
  }));
}

async function waitForResize(element: Element) {
  const measured = Promise.withResolvers<void>();
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    measured.resolve();
  });
  observer.observe(element);
  await act(() => measured.promise);
}

async function renderSurface(controller: PreviewStreamControl["controller"], followSize = false) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  const ref = createRef<ServerBrowserHandle>();
  const onRender = vi.fn();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <Profiler id="surface" onRender={onRender}>
        <ServerBrowserSurface
          ref={ref}
          environmentId={EnvironmentId.make("environment-copy")}
          threadId="thread-copy"
          tabId="tab-copy"
          controlAgentName="Codex"
          controlAction="点击元素"
          visible
          followSize={followSize}
          fillContainer={{ current: container }}
          className="flex-1"
        />
      </Profiler>,
      { container },
    ),
  );
  await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  const input = container.querySelector("textarea")!;
  const canvas = container.querySelector("canvas")!;
  const paint = (width: number, height: number) => {
    canvas.width = width;
    canvas.height = height;
    mocks.painted!();
  };
  await act(() => {
    handlers.onConnectedChange(true);
    handlers.onControl?.({ canOperate: true, controller, generation: 1, dialog: null });
    handlers.onViewport({ width: 400, height: 300 });
    paint(400, 300);
  });
  mocks.sent.length = 0;
  stack.move();
  return { screen, input, canvas, handlers, paint, ref, onRender };
}

const keys = () => mocks.sent.filter((input) => input.type === "key");

it("窄屏终止按钮仅显示图标时沿用按钮的高对比度前景", async () => {
  setup();
  mocks.canInterrupt = true;
  const { screen } = await renderSurface("agent");
  await using _screen = screen;
  screen.container.style.width = "320px";
  await waitForResize(screen.container);
  const button = screen.container.querySelector<HTMLElement>("[data-agent-end-task]")!;
  const icon = button.querySelector("svg")!;
  expect(getComputedStyle(icon).display).toBe("block");
  expect(getComputedStyle(icon).color).toBe(getComputedStyle(button).color);
});

it("置顶窗口刷新控制状态时复用本地镜像，控制人切换时撤销旧输入", async () => {
  setup();
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  const mirror = {
    start: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    onFrame: vi.fn(() => () => {}),
  };
  const onPointerEvent = vi.fn(() => () => {});
  const surface = (owner: "agent" | "human") => (
    <ServerBrowserSurface
      environmentId={EnvironmentId.make("environment-copy")}
      threadId="thread-copy"
      tabId="tab-copy"
      visible
      followSize={false}
      fillContainer={{ current: container }}
      className="flex-1"
      desktopMirror={{ runtimeTabId: "runtime", owner, canOperate: true, mirror, onPointerEvent }}
    />
  );
  await using screen = await render(surface("human"), { container });
  await vi.waitFor(() => expect(mirror.start).toHaveBeenCalledTimes(1));
  for (let i = 0; i < 6; i++) await screen.rerender(surface("human"));
  expect(mirror.start).toHaveBeenCalledTimes(1);
  expect(mirror.stop).not.toHaveBeenCalled();
  await screen.rerender(surface("agent"));
  expect(mirror.start).toHaveBeenCalledTimes(2);
  expect(mirror.stop).toHaveBeenCalledTimes(1);
  expect(onPointerEvent).toHaveBeenCalledOnce();
  expect(mocks.createClient).not.toHaveBeenCalled();
});

it("置顶窗口按所属文档测量画面，中文输入只发送最终文本", async () => {
  setup();
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const child = frame.contentWindow! as Window & typeof globalThis;
    const dest = child.document.body;
    dest.style.cssText = "width: 400px; height: 300px; margin: 0;";
    const style = child.document.createElement("style");
    style.textContent =
      "div {width:100%;height:100%;} canvas {display:block;width:100%;height:100%}";
    child.document.head.append(style);
    const observer = vi.spyOn(child, "ResizeObserver");
    await using view = await render(
      createPortal(
        <ServerBrowserSurface
          environmentId={EnvironmentId.make("env")}
          threadId="thread"
          tabId="popout"
          visible
          fillContainer={{ current: dest }}
        />,
        dest,
      ),
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    expect.soft(observer).toHaveBeenCalled();
    const events = mocks.createClient.mock.calls.at(-1)![1];
    const input = dest.querySelector("textarea")!;
    const canvas = dest.querySelector("canvas")!;
    await act(() => {
      events.onConnectedChange(true);
      events.onControl?.({ canOperate: true, controller: "you", generation: 1, dialog: null });
      events.onViewport({ width: 400, height: 300 });
      canvas.width = 400;
      canvas.height = 300;
      mocks.painted!();
    });
    mocks.sent.length = 0;
    await act(() => {
      for (const [text, isComposing] of [
        ["拼音中间态", true],
        ["完成", false],
      ] as const) {
        input.value = text;
        input.dispatchEvent(
          new child.InputEvent("input", { bubbles: true, isComposing, inputType: "insertText" }),
        );
      }
    });
    expect(mocks.sent).toEqual([{ type: "text", text: "完成" }]);
    dest.style.width = "520px";
    const expectedPopout = resolveAdaptiveFillViewportSize({ width: 520, height: 300 });
    await vi.waitFor(() =>
      expect(mocks.sent).toContainEqual({
        type: "resize",
        width: expectedPopout.width,
        height: expectedPopout.height,
      }),
    );
    expect(view.container.querySelector("canvas")).toBeNull();
  } finally {
    frame.remove();
  }
});

describe("流式浏览器面板填充尺寸", () => {
  it("首连与重获 AI 控制时上报防裁切桌面填充尺寸", async () => {
    setup();
    using _timers = fakeTimers();
    const container = document.createElement("div");
    container.style.cssText = "width: 540px; height: 1100px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-resize")}
        threadId="thread-resize"
        tabId="tab-resize"
        visible
        fillContainer={{ current: container }}
        className="flex-1 h-[1062px]"
      />,
      { container },
    );
    // 首次可测量时直接握手，拖动节流不应推迟首帧。
    await waitForResize(container);
    expect(mocks.createClient).toHaveBeenCalledTimes(1);
    const [target, handlers] = mocks.createClient.mock.calls.at(-1)!;
    const adaptive = resolveAdaptiveFillViewportSize({ width: 540, height: 1100 });
    const panel = { width: adaptive.width, height: adaptive.height };
    expect(target).toMatchObject({ fillSize: panel });
    const agent = { canOperate: true, controller: "agent", generation: 1, dialog: null } as const;
    await act(() => handlers.onControl?.(agent));
    await act(() => handlers.onControl?.({ ...agent, controller: "another-viewer" }));
    await act(() => handlers.onControl?.({ ...agent, generation: 3 }));
    expect(mocks.sent.at(-1)).toEqual({ type: "resize", ...panel });
  });

  it("面板放大只在原连接上更新尺寸，人工接管保持有效，宽屏按 1:1 填充", async () => {
    setup();
    const { screen, handlers, input } = await renderSurface("you", true);
    await using _screen = screen;
    using _timers = fakeTimers();
    const initial = resolveAdaptiveFillViewportSize({ width: 400, height: 300 });
    expect(mocks.createClient.mock.calls[0]![0]).toMatchObject({
      fillSize: { width: initial.width, height: initial.height },
      maxWidth: Math.round(400 * window.devicePixelRatio),
      maxHeight: Math.round(300 * window.devicePixelRatio),
    });
    screen.container.style.width = "600px";
    screen.container.style.height = "480px";
    await waitForResize(screen.container);
    await act(() => vi.advanceTimersByTime(500));
    const expanded = resolveAdaptiveFillViewportSize({ width: 600, height: 480 });
    expect(mocks.createClient).toHaveBeenCalledTimes(1);
    expect(mocks.sent).toEqual([
      { type: "resize", width: expanded.width, height: expanded.height },
    ]);
    expect(input.disabled).toBe(false);
    const agent = { canOperate: true, controller: "agent", generation: 2, dialog: null } as const;
    await act(() => handlers.onControl?.(agent));
    mocks.sent.length = 0;
    await act(() => handlers.onControl?.({ ...agent, generation: 3 }));
    expect(mocks.sent).toEqual([
      { type: "resize", width: expanded.width, height: expanded.height },
    ]);

    // 宽屏窗口（>= 1280px）1:1 直接上报真实宽高。
    mocks.sent.length = 0;
    screen.container.style.width = "1440px";
    screen.container.style.height = "900px";
    await waitForResize(screen.container);
    await act(() => vi.advanceTimersByTime(500));
    expect(mocks.sent).toEqual([{ type: "resize", width: 1440, height: 900 }]);
  });

  it("其他观看者持有控制权时只记录面板尺寸，接管时再上报", async () => {
    setup();
    const { screen, handlers } = await renderSurface("another-viewer", true);
    await using _screen = screen;
    using _timers = fakeTimers();
    screen.container.style.width = "360px";
    await waitForResize(screen.container);
    await act(() => vi.advanceTimersByTime(500));
    expect(mocks.sent).toEqual([]);
    await act(() =>
      handlers.onControl?.({ canOperate: true, controller: "you", generation: 2, dialog: null }),
    );
    const narrow = resolveAdaptiveFillViewportSize({ width: 360, height: 300 });
    expect(mocks.sent).toEqual([{ type: "resize", width: narrow.width, height: narrow.height }]);

    // 节流期间交还控制权后，旧定时器不能再次覆盖其他观看者的尺寸。
    mocks.sent.length = 0;
    screen.container.style.width = "480px";
    await waitForResize(screen.container);
    await act(() =>
      handlers.onControl?.({ canOperate: true, controller: "agent", generation: 3, dialog: null }),
    );
    await act(() => vi.advanceTimersByTime(500));
    const wider = resolveAdaptiveFillViewportSize({ width: 480, height: 300 });
    expect(mocks.sent).toEqual([{ type: "resize", width: wider.width, height: wider.height }]);
  });
});

describe("流式浏览器的 AI 控制反馈", () => {
  it("独立置顶窗口不留四角黑缺口，操控层严格继承并裁切宿主圆角", async () => {
    setup();
    const container = document.createElement("div");
    container.style.cssText = "width: 800px; height: 600px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-popout")}
        threadId="thread-popout"
        tabId="tab-popout"
        visible
        inPopout
        fillContainer={{ current: container }}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      handlers.onConnectedChange(true);
      handlers.onControl?.({ canOperate: true, controller: "agent", generation: 1, dialog: null });
    });
    const host = container.querySelector<HTMLElement>("[data-server-browser-surface]")!;
    const overlay = host.querySelector<HTMLElement>("[data-agent-control-overlay]")!;
    expect(host.dataset.egoSurface).toBe("popout");
    expect(getComputedStyle(host).borderBottomRightRadius).toBe("0px");
    expect(getComputedStyle(overlay).borderBottomRightRadius).toBe("0px");
    expect(getComputedStyle(overlay).overflow).toBe("hidden");
  });
  it("与实测窗口一致，圆角内显示同步光带、点阵、动作名牌和停驻指针", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.closest<HTMLElement>("[data-server-browser-surface]")!;
    host.style.setProperty("--pmx-inner-stage-radius", "17px");
    const overlay = host.querySelector<HTMLElement>("[data-agent-control-overlay]")!;
    for (const element of [
      host,
      overlay,
      overlay.querySelector("[data-device-ego-control-aura]")!,
    ]) {
      expect.soft(getComputedStyle(element).borderBottomLeftRadius).toBe("17px");
    }
    const halo = overlay.querySelector("[data-agent-control-halo]")!;
    expect.soft(getComputedStyle(halo, "::before").animationDuration).toBe("3.5s");
    expect.soft(getComputedStyle(halo, "::after").animationDuration).toBe("3.5s");
    const animation = halo
      .getAnimations({ subtree: true })
      .find((entry) => entry instanceof CSSAnimation);
    expect(animation).toBeDefined();
    host.dataset.pmxOccluded = "1";
    expect(getComputedStyle(halo, "::after").animationPlayState).toBe("paused");
    host.dataset.pmxOccluded = "0";
    expect(getComputedStyle(halo, "::after").animationPlayState).toBe("running");
    expect(halo.getAnimations({ subtree: true })).toContain(animation);
    expect
      .soft(
        getComputedStyle(overlay.querySelector("[data-device-ego-control-aura]")!, "::before")
          .maskImage,
      )
      .toContain("radial-gradient");
    using _timers = fakeTimers();
    await act(() => handlers.onPointer?.({ phase: "click", x: 180, y: 91, sequence: 1 }));
    await act(() => vi.advanceTimersByTime(1500));
    const mark = host.querySelector<HTMLElement>("[data-agent-browser-cursor]")!;
    expect.soft(getComputedStyle(mark).opacity).toBe("1");
    expect.soft(mark.querySelector("[data-agent-cursor-label]")?.textContent).toBe("点击元素");
    expect.soft(host.querySelector("[data-agent-cursor-impact]")).toBeNull();
    expect
      .soft(mark.querySelector("[data-agent-pointer-glyph]")?.getAnimations().length)
      .toBeGreaterThan(0);
    expect.soft(screen.container.querySelector('button[aria-label="End task"]')).toBeNull();
  });

  it("接管和交还共用底部浮条，画布保持原尺寸，等待交还时禁用输入", async () => {
    setup();
    const { screen, canvas, input, handlers } = await renderSurface("agent", true);
    await using _screen = screen;
    const before = canvas.getBoundingClientRect();
    const owned = { controller: "you", canOperate: true, generation: 2, dialog: null } as const;
    await act(() => handlers.onControl?.(owned));
    expect(canvas.getBoundingClientRect().height).toBe(before.height);
    expect(screen.container.querySelector('[data-device-control-banner="human"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-agent-frame="1"]')).toBeNull();
    const release = screen.getByRole("button", { name: "Return to agent" });
    await release.click();
    expect(mocks.sent.filter((action) => action.type === "releaseControl")).toHaveLength(1);
    await act(() => handlers.onControl?.({ ...owned, canOperate: false }));
    expect(input.disabled).toBe(true);
    expect(
      screen.container
        .querySelector('[data-device-control-banner="human"]')
        ?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(canvas.getBoundingClientRect().height).toBe(before.height);
    await act(() => handlers.onControl?.({ ...owned, controller: "agent", generation: 3 }));
    expect(screen.container.querySelector('[data-device-control-banner="agent"]')).not.toBeNull();
  });

  it("双行控制条绑定所属线程，只中断当前运行，拖动控制条不会夺取网页控制权", async () => {
    setup();
    mocks.canInterrupt = true;
    const { screen } = await renderSurface("agent");
    await using _screen = screen;
    const banner = screen.container.querySelector<HTMLElement>("[data-device-control-banner]")!;
    expect(banner.innerText).toContain("周末出游");
    expect(banner.innerText).toContain("Codex is controlling");
    const drag = banner.closest<HTMLElement>(".pmx-ego-pill-dock")!;
    const rect = banner.getBoundingClientRect();
    using _capture = vi.spyOn(drag, "setPointerCapture").mockImplementation(() => {});
    await act(() => {
      for (const [type, dy] of [
        ["pointerdown", 0],
        ["pointermove", -80],
        ["pointerup", -80],
      ] as const) {
        banner.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 1,
            button: 0,
            buttons: type === "pointerup" ? 0 : 1,
            clientX: rect.x + 8,
            clientY: rect.y + 8 + dy,
          }),
        );
      }
    });
    expect(banner.getBoundingClientRect().y).toBeCloseTo(rect.y - 80, 0);
    expect(mocks.sent).toEqual([]);
    await screen.getByRole("button", { name: "End task" }).click();
    expect(mocks.stop).toHaveBeenCalledWith({
      environmentId: "environment-copy",
      input: { threadId: "thread-copy", runId: "run-trip" },
    });
    expect(mocks.sent).toEqual([]);
  });

  it("指针从右下角离开时名牌全程不裁字，控制条不会先反向移动", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const surface = canvas.parentElement!;
    const bounds = canvas.getBoundingClientRect();
    await act(() => handlers.onPointer?.({ phase: "move", sequence: 1, x: 396, y: 296 }));
    const mark = surface.querySelector<HTMLElement>("[data-agent-browser-cursor]")!;
    const dock = surface.querySelector<HTMLElement>(".pmx-ego-pill-dock")!;
    const initial = dock.getBoundingClientRect();
    for (const animation of dock.getAnimations()) animation.finish();
    const start = dock.getBoundingClientRect().top;
    expect(start).toBeLessThanOrEqual(initial.top);
    await act(() => handlers.onPointer?.({ phase: "click", sequence: 2, x: 38, y: 45 }));
    const name = mark.querySelector("[data-agent-cursor-label]")!;
    name.textContent = "确认下一段行程安排";
    const moves = mark.getAnimations({ subtree: true });
    expect(moves.length).toBeGreaterThan(0);
    let lastTop = start;
    for (const ms of [0, 1, 8, 16, 32, 52, 75, 100, 163, 230, 300, 400]) {
      for (const animation of moves) {
        animation.pause();
        animation.currentTime = ms;
      }
      const box = name.getBoundingClientRect();
      expect.soft(box.left).toBeGreaterThanOrEqual(bounds.left);
      expect.soft(box.right).toBeLessThanOrEqual(bounds.right);
      expect.soft(box.top).toBeGreaterThanOrEqual(bounds.top);
      expect.soft(box.bottom).toBeLessThanOrEqual(bounds.bottom);
      const top = dock.getBoundingClientRect().top;
      expect.soft(top).toBeGreaterThanOrEqual(lastTop - 0.5);
      lastTop = top;
    }
  });

  it("移入和离开右下角时，短名牌在移动途中也不会钻进上抬的浮条", async () => {
    setup();
    mocks.canInterrupt = true;
    const { screen, canvas, handlers, paint } = await renderSurface("agent");
    await using _screen = screen;
    screen.container.style.width = "960px";
    screen.container.style.height = "640px";
    await act(() => {
      handlers.onViewport({ width: 960, height: 640 });
      paint(960, 640);
      handlers.onPointer?.({ phase: "move", sequence: 1, x: 566, y: 448 });
    });
    const layer = canvas.parentElement!;
    const dock = layer.querySelector<HTMLElement>(".pmx-ego-pill-dock")!;
    const mark = layer.querySelector<HTMLElement>("[data-agent-browser-cursor]")!;
    const bounds = canvas.getBoundingClientRect();
    expect(bounds.width).toBe(960);
    for (const [sequence, x, y] of [
      [2, 924, 610],
      [3, 310, 220],
    ] as const) {
      await act(() => handlers.onPointer?.({ phase: "move", sequence, x, y }));
      const name = mark.querySelector("[data-agent-cursor-label]")!;
      name.textContent = "查看页面底部";
      const moves = [...mark.getAnimations({ subtree: true }), ...dock.getAnimations()];
      for (let t = 0; t <= 400; t += 8) {
        for (const animation of moves) {
          animation.pause();
          animation.currentTime = t;
        }
        const caption = name.getBoundingClientRect();
        const bar = dock.getBoundingClientRect();
        expect
          .soft(
            caption.left >= bar.right ||
              caption.right <= bar.left ||
              caption.bottom <= bar.top ||
              caption.top >= bar.bottom,
            "浮条避让 " + sequence + " " + t + " ms",
          )
          .toBe(true);
        expect.soft(caption.right).toBeLessThanOrEqual(bounds.right);
      }
      for (const animation of moves) {
        if (animation.effect?.getTiming().iterations !== Infinity) animation.finish();
      }
    }
  });

  it("跨位置点击时先移动再按下，停在相同位置时立即反馈", async () => {
    setup();
    const { screen, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const host = screen.container;
    await act(() => handlers.onPointer?.({ phase: "move", sequence: 1, x: 20, y: 20 }));
    const mark = host.querySelector<HTMLElement>("[data-agent-browser-cursor]")!;
    const start = mark.getBoundingClientRect();
    const click = (sequence: number) =>
      act(() => handlers.onPointer?.({ phase: "click", sequence, x: 310, y: 200 }));
    await click(2);
    const press = () => mark.querySelector("svg")!.getAnimations()[0]!.effect!.getComputedTiming();
    const impact = () =>
      host
        .querySelector("[data-agent-cursor-impact]")!
        .getAnimations()[0]!
        .effect!.getComputedTiming();
    const travel = mark.getAnimations()[0]!;
    const duration = Number(travel.effect!.getComputedTiming().duration);
    expect(press().delay).toBeGreaterThanOrEqual(duration - 95);
    expect(press().delay).toBeLessThanOrEqual(duration);
    expect(impact().delay).toBe(press().delay);
    travel.finish();
    expect(mark.getBoundingClientRect().x - start.x).toBeCloseTo(290, 0);
    await click(3);
    expect(press().delay).toBe(0);
    expect(impact().delay).toBe(0);
    expect(
      getComputedStyle(host.querySelector("[data-agent-control-halo]")!, "::before")
        .backgroundRepeat,
    ).not.toMatch(/repeat-y/);
  });

  it("按实际画布映射落点，接管、断线和过期事件不重播点击", async () => {
    setup();
    const { screen, canvas, handlers, paint } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.parentElement!;
    await act(() => {
      handlers.onViewport({ width: 800, height: 400 });
      paint(800, 400);
    });
    const point = { phase: "click" as const, sequence: 2, x: 600, y: 100 };
    await act(() => handlers.onPointer?.(point));
    const cursor = () => host.querySelector<HTMLElement>("[data-agent-browser-cursor]");
    const pulse = () => host.querySelector<HTMLElement>("[data-agent-cursor-impact]");
    expect(cursor()).not.toBeNull();
    expect(pulse()).not.toBeNull();
    expect(cursor()?.closest("[data-agent-control-overlay]")).not.toBeNull();
    expect(cursor()?.style.transform).toBe("translate3d(300px, 100px, 0px)");
    expect(getComputedStyle(cursor()!).pointerEvents).toBe("none");
    const halo = host.querySelector<HTMLElement>("[data-agent-control-halo]")!;
    expect(getComputedStyle(halo).boxShadow).not.toBe("none");
    expect(getComputedStyle(halo).pointerEvents).toBe("none");
    expect(getComputedStyle(halo, "::before").animationName).not.toBe("none");
    host.dataset.pmxGpu = "0";
    expect(getComputedStyle(halo, "::before").animationName).toBe("none");
    expect(getComputedStyle(host.querySelector(".pmx-ego-control-pill")!).backdropFilter).toBe(
      "none",
    );
    expect(
      getComputedStyle(host.querySelector("[data-device-ego-control-aura]")!, "::before")
        .animationName,
    ).toBe("none");
    delete host.dataset.pmxGpu;
    const firstPulse = pulse();
    await act(() => handlers.onPointer?.({ ...point, x: 2, sequence: 1 }));
    expect(pulse()).toBe(firstPulse);
    await act(() => handlers.onPointer?.({ ...point, sequence: 3 }));
    expect(pulse()).not.toBe(firstPulse);
    const control = { canOperate: true, generation: 2, dialog: null };
    await act(() => handlers.onControl?.({ ...control, controller: "you" }));
    expect(cursor()).toBeNull();
    expect(host.querySelector("[data-agent-control-lock-shield]")).toBeNull();
    await act(() => handlers.onControl?.({ ...control, generation: 3, controller: "agent" }));
    expect(cursor()).toBeNull();
    await act(() => handlers.onPointer?.({ ...point, sequence: 2 }));
    expect(cursor()).toBeNull();
    await act(() => handlers.onPointer?.({ ...point, sequence: 4 }));
    expect(cursor()).not.toBeNull();
    await act(() => handlers.onConnectedChange?.(false));
    expect(cursor()).toBeNull();
    await act(() => {
      handlers.onConnectedChange(true);
      handlers.onControl?.({ ...control, generation: 4, controller: "agent" });
      handlers.onViewport({ width: 800, height: 400 });
      paint(800, 400);
      handlers.onPointer?.({ ...point, sequence: 4 });
    });
    expect(cursor()).toBeNull();
  });

  it("视口先于画面到达时等匹配帧，再随实际解码尺寸更新落点", async () => {
    setup();
    const { screen, handlers, paint, onRender } = await renderSurface("agent");
    await using _screen = screen;
    const cursor = () => screen.container.querySelector<HTMLElement>("[data-agent-browser-cursor]");
    await act(() => {
      handlers.onViewport({ width: 400, height: 800 });
      handlers.onPointer?.({ phase: "click", sequence: 1, x: 100, y: 200 });
    });
    expect(cursor()).toBeNull();
    await act(() => paint(800, 400));
    expect(cursor()).toBeNull();
    await act(() => paint(200, 400));
    expect(cursor()?.style.transform).toBe("translate3d(162.5px, 75px, 0px)");
    const pulse = screen.container.querySelector("[data-agent-cursor-impact]");
    // Chromium 将缩放尺寸取整后，留白由实际画面决定。
    await act(() => paint(151, 300));
    expect(cursor()?.style.transform).toBe("translate3d(162.25px, 75px, 0px)");
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).toBe(pulse);
    onRender.mockClear();
    for (let i = 0; i < 5; i++) await act(() => mocks.painted!());
    expect(onRender).not.toHaveBeenCalled();
  });

  it("固定视口随画布缩放重算留白，既不重播点击也不改变服务端尺寸", async () => {
    setup();
    const { screen, canvas, handlers, paint } = await renderSurface("agent");
    await using _screen = screen;
    using _timers = fakeTimers();
    await act(() => {
      handlers.onViewport({ width: 800, height: 400 });
      paint(800, 400);
      handlers.onPointer?.({ phase: "click", sequence: 5, x: 600, y: 100 });
    });
    const cursor = () => screen.container.querySelector<HTMLElement>("[data-agent-browser-cursor]");
    expect(cursor()?.style.transform).toBe("translate3d(300px, 100px, 0px)");
    const pulse = screen.container.querySelector("[data-agent-cursor-impact]");
    screen.container.style.width = "300px";
    await waitForResize(canvas);
    expect(cursor()?.style.transform).toBe("translate3d(225px, 112.5px, 0px)");
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).toBe(pulse);
    await act(() => vi.advanceTimersByTime(1_000));
    // 外层测量区域不变，设备栏仍可单独压缩画布。
    canvas.parentElement!.style.height = "240px";
    canvas.parentElement!.style.flex = "none";
    await waitForResize(canvas);
    expect(cursor()?.style.transform).toBe("translate3d(225px, 82.5px, 0px)");
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).toBeNull();
    expect(mocks.sent).toEqual([]);
    expect(mocks.createClient).toHaveBeenCalledTimes(1);
  });

  it("同一控制代次换向后沿用指针的页面坐标，不重新启动点击动画", async () => {
    setup();
    const { screen, handlers, paint } = await renderSurface("agent");
    await using _screen = screen;
    using _timers = fakeTimers();
    const cursor = () => screen.container.querySelector<HTMLElement>("[data-agent-browser-cursor]");
    const pulse = () => screen.container.querySelector("[data-agent-cursor-impact]");
    await act(() => handlers.onPointer?.({ phase: "click", sequence: 1, x: 100, y: 80 }));
    const impact = pulse();
    expect(impact).not.toBeNull();
    await act(() => handlers.onViewport({ width: 400, height: 800 }));
    expect(cursor() && getComputedStyle(cursor()!).visibility).not.toBe("visible");
    await act(() => paint(200, 400));
    expect(cursor()?.style.transform).toBe("translate3d(162.5px, 30px, 0px)");
    expect(getComputedStyle(cursor()!).visibility).toBe("visible");
    expect(pulse()).toBe(impact);
    await act(() => vi.advanceTimersByTime(1_000));
    await act(() => {
      handlers.onViewport({ width: 800, height: 400 });
      paint(800, 400);
    });
    expect(cursor()?.style.transform).toBe("translate3d(50px, 90px, 0px)");
    expect(pulse()).toBeNull();
    await act(() => {
      handlers.onPointer?.({ phase: "move", sequence: 2, x: 600, y: 100 });
      handlers.onViewport({ width: 400, height: 800 });
      paint(200, 400);
    });
    // 旧坐标超出新视口，不能落进画面右侧的留白。
    expect(cursor()).toBeNull();
  });

  it("未交给 Agent 期间收到的指针不会在交还后重播", async () => {
    setup();
    const { screen, handlers, paint } = await renderSurface("unclaimed");
    await using _screen = screen;
    const point = { phase: "click" as const, sequence: 7, x: 100, y: 80 };
    await act(() => handlers.onPointer?.(point));
    await act(() => {
      handlers.onControl?.({ canOperate: true, controller: "agent", generation: 2, dialog: null });
      paint(400, 300);
      handlers.onPointer?.(point);
    });
    expect(screen.container.querySelector("[data-agent-browser-cursor]")).toBeNull();
    await act(() => handlers.onPointer?.({ ...point, sequence: 8 }));
    expect(screen.container.querySelector("[data-agent-cursor-impact]")).not.toBeNull();
  });
});

describe("流式指针的边缘和动效偏好", () => {
  it.each([
    [1902, 977, 1704],
    [960, 592, 756],
    [560, 420, 283],
    [421, 318, 211],
    [320, 500, 160],
    [280, 500, 140],
    [235, 175, 117],
    [180, 128, 90],
  ])("长动作和双行标题同屏时保留落点与名牌 %i × %i", async (width, height, x) => {
    setup();
    mocks.canInterrupt = true;
    const { screen, canvas, handlers, paint } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.parentElement!;
    host.dataset.pmxReducedMotion = "1";
    screen.container.style.width = width + "px";
    screen.container.style.height = height + "px";
    const bounds = canvas.getBoundingClientRect();
    const pill = host.querySelector<HTMLElement>(".pmx-ego-control-pill")!;
    pill.querySelector(".pmx-ego-task-title")!.textContent = "Prismux 指针动效校对 1228";
    await act(() => {
      handlers.onViewport({ width, height });
      paint(width, height);
    });
    let sequence = 0;
    for (const gap of [4, 33, 46, 64, 75, 76, 77, 85, 95, 105, 126, 127, 134, 154]) {
      const y = height - gap;
      if (y < 0) continue;
      await act(() => handlers.onPointer?.({ phase: "move", x, y, sequence: ++sequence }));
      const label = host.querySelector<HTMLElement>("[data-agent-cursor-label]")!;
      label.textContent = "向左拖动地图查看规划行程的下一个地点";
      const name = label.getBoundingClientRect();
      const frame = pill.getBoundingClientRect();
      expect.soft(name.right, "右侧 " + gap).toBeLessThanOrEqual(bounds.right);
      expect.soft(name.left, "左侧 " + gap).toBeGreaterThanOrEqual(bounds.left);
      expect
        .soft(
          name.bottom <= frame.top ||
            name.top >= frame.bottom ||
            name.right <= frame.left ||
            name.left >= frame.right,
          "名牌与操作条 " + gap,
        )
        .toBe(true);
      expect
        .soft(
          y + bounds.top < frame.top ||
            y + bounds.top > frame.bottom ||
            x + bounds.left < frame.left ||
            x + bounds.left > frame.right,
          "实际落点 " + gap,
        )
        .toBe(true);
      expect.soft(frame.top).toBeGreaterThanOrEqual(bounds.top);
      expect.soft(frame.bottom).toBeLessThanOrEqual(bounds.bottom);
    }
  });
  it("底边操作时标签与落点避开接管条，移开后仍可原位接管", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.parentElement!;
    host.dataset.pmxReducedMotion = "1";
    const pill = host.querySelector<HTMLElement>(".pmx-ego-control-pill")!;
    const expectToggleHit = () => {
      const button = screen.container.querySelector("button")!;
      const box = button.getBoundingClientRect();
      expect
        .soft(
          button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
        )
        .toBe(true);
    };
    const originalTop = pill.getBoundingClientRect().top;
    expectToggleHit();
    const bounds = canvas.getBoundingClientRect();
    let sequence = 0;
    for (const y of [298, 272, 248, 230, 204, 87]) {
      await act(() => handlers.onPointer?.({ phase: "click", x: 200, y, sequence: ++sequence }));
      const frame = pill.getBoundingClientRect();
      const label = host.querySelector("[data-agent-cursor-label]")!.getBoundingClientRect();
      expect.soft(label.bottom < frame.top || frame.bottom < label.top).toBe(true);
      expect.soft(y + bounds.top < frame.top || y + bounds.top > frame.bottom).toBe(true);
      expect.soft(frame.top).toBeGreaterThanOrEqual(bounds.top);
      expect.soft(frame.bottom).toBeLessThanOrEqual(bounds.bottom);
    }
    expect(pill.getBoundingClientRect().top).toBeCloseTo(originalTop);
    // 用户已经指向按钮时，Agent 的下一个动作不能把入口移走。
    const button = pill.querySelector("button")!;
    await userEvent.hover(button);
    await act(() => handlers.onPointer?.({ phase: "move", x: 200, y: 280, sequence: ++sequence }));
    expect.soft(pill.getBoundingClientRect().top).toBeCloseTo(originalTop);
    expectToggleHit();
    await userEvent.unhover(button);
    expect.soft(pill.getBoundingClientRect().bottom).toBeLessThan(bounds.top + 280);
    await act(() =>
      handlers.onControl?.({ canOperate: true, controller: "you", generation: 2, dialog: null }),
    );
    expectToggleHit();
  });

  it("窄屏靠近接管条时，优先使用下方空隙，名牌不跳到刚离开的上一行", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.parentElement!;
    host.dataset.pmxReducedMotion = "1";
    const pill = host.querySelector(".pmx-ego-control-pill")!;
    const bounds = canvas.getBoundingClientRect();
    let sequence = 0;
    for (const y of [188, 199, 205, 213, 222]) {
      await act(() => handlers.onPointer?.({ phase: "move", x: 250, y, sequence: ++sequence }));
      const label = host.querySelector("[data-agent-cursor-label]")!.getBoundingClientRect();
      expect.soft(label.top).toBeGreaterThanOrEqual(bounds.top + y - 15);
      expect.soft(label.bottom).toBeLessThan(pill.getBoundingClientRect().top);
      expect
        .soft(label.right < bounds.left + 250 - 6 || label.left > bounds.left + 250 + 6)
        .toBe(true);
    }
  });

  it("纯黑强调色保留无色偏外晕与深色白边指针", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.parentElement!;
    host.style.setProperty("--pmx-accent", "#000");
    await act(() => handlers.onPointer?.({ phase: "move", x: 200, y: 80, sequence: 1 }));
    const arrow = host.querySelector(".pmx-ego-pointer-arrow")!;
    const ink = document.createElement("canvas").getContext("2d")!;
    ink.fillStyle = getComputedStyle(arrow).fill;
    ink.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = ink.getImageData(0, 0, 1, 1).data;
    expect(Math.max(red!, green!, blue!)).toBeLessThan(52);
    expect(alpha).toBe(255);
    expect(getComputedStyle(arrow).stroke).toBe("rgb(255, 255, 255)");
    const probe = host.querySelector<HTMLElement>("[data-agent-control-halo]")!;
    probe.style.color = "var(--pmx-ego-glow)";
    const context = document.createElement("canvas").getContext("2d")!;
    context.fillStyle = getComputedStyle(probe).color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    expect.soft(a).toBeGreaterThan(0);
    expect.soft(r).toBeGreaterThan(48);
    expect.soft(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThan(3);
  });

  it("标签避让边缘时不提前翻转箭头，主题热切换不重启动画或改变点击落点", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const host = canvas.parentElement!;
    host.style.setProperty("--pmx-accent", "rgb(236, 77, 121)");
    await act(() => handlers.onPointer?.({ phase: "click", x: 307, y: 92, sequence: 1 }));
    const cursor = host.querySelector<HTMLElement>("[data-agent-browser-cursor]")!;
    const label = cursor.querySelector<HTMLElement>("[data-agent-cursor-label]")!;
    const arrow = cursor.querySelector("svg")!;
    const impact = host.querySelector<HTMLElement>("[data-agent-cursor-impact]")!;
    const point = cursor.getBoundingClientRect();
    expect.soft(arrow.getBoundingClientRect().right).toBeGreaterThan(point.x + 8);
    expect.soft(label.getBoundingClientRect().right).toBeLessThan(point.x);
    const background = getComputedStyle(label).backgroundColor;
    const labelInk = document.createElement("canvas").getContext("2d")!;
    labelInk.fillStyle = background;
    labelInk.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = labelInk.getImageData(0, 0, 1, 1).data;
    expect(Math.max(red!, green!, blue!)).toBeLessThan(52);
    expect(alpha).toBeGreaterThan(210);
    expect(alpha).toBeLessThan(255);
    expect(getComputedStyle(impact).color).toBe("rgb(236, 77, 121)");
    expect.soft(arrow.getAnimations().length).toBeGreaterThan(0);
    const grid = host.querySelector(".pmx-ego-pointer-grid")!;
    expect(getComputedStyle(grid).maskSize).toBe("11px 11px");
    expect(getComputedStyle(grid).translate).toBe("none");
    const trail = getComputedStyle(grid, "::before");
    expect.soft(trail.translate).not.toBe("none");
    expect.soft(trail.pointerEvents).toBe("none");
    expect.soft(trail.transitionProperty).toContain("translate");
    const cold = getComputedStyle(
      host.querySelector("[data-agent-control-halo]")!,
      "::before",
    ).color;
    host.style.setProperty("--pmx-accent", "rgb(131, 131, 131)");
    expect(getComputedStyle(label).backgroundColor).toBe(background);
    expect(getComputedStyle(impact).color).toBe("rgb(131, 131, 131)");
    const tone = getComputedStyle(
      host.querySelector("[data-agent-control-halo]")!,
      "::before",
    ).color;
    expect(tone).not.toBe(cold);
    const pixel = document.createElement("canvas").getContext("2d")!;
    pixel.fillStyle = tone;
    pixel.fillRect(0, 0, 1, 1);
    const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data;
    expect.soft(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThan(3);
    expect(host.querySelector("[data-agent-cursor-impact]")).toBe(impact);
    const rect = impact.getBoundingClientRect();
    expect(rect.x + rect.width / 2).toBeCloseTo(point.x, 0);
    expect(rect.y + rect.height / 2).toBeCloseTo(point.y, 0);
  });

  it("靠近右下角时翻转箭头与身份标签，标签既不覆盖热点也不越界", async () => {
    setup();
    const { screen, canvas } = await renderSurface("agent");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    const host = canvas.parentElement!;
    host.dataset.pmxReducedMotion = "1";
    canvas.width = 400;
    canvas.height = 300;
    await act(() => {
      mocks.painted?.();
      handlers.onViewport({ width: 400, height: 300 });
    });
    const bounds = canvas.getBoundingClientRect();
    for (const [x, y, sequence] of [
      [398, 298, 1],
      [352, 272, 2],
      [2, 2, 3],
    ] as const) {
      await act(() => handlers.onPointer?.({ phase: "click", x, y, sequence }));
      const label = host.querySelector<HTMLElement>("[data-agent-cursor-label]")!;
      const cursor = host.querySelector<HTMLElement>("[data-agent-browser-cursor]")!;
      const frame = label.getBoundingClientRect();
      expect(label.textContent).toBe("点击元素");
      expect(frame.left).toBeGreaterThanOrEqual(bounds.left);
      expect(frame.right).toBeLessThanOrEqual(bounds.right);
      expect(frame.top).toBeGreaterThanOrEqual(bounds.top);
      expect(frame.bottom).toBeLessThanOrEqual(bounds.bottom);
      if (y > 250) {
        expect(frame.bottom).toBeLessThan(bounds.top + y - 5);
        expect(frame.right).toBeLessThan(bounds.left + x - 5);
      }
      const arrow = cursor.querySelector("svg")!.getBoundingClientRect();
      expect(arrow.right).toBeLessThanOrEqual(bounds.right + 4);
      expect(arrow.bottom).toBeLessThanOrEqual(bounds.bottom + 4);
      expect(getComputedStyle(cursor).transitionDuration).toBe("0s");
      expect(
        getComputedStyle(host.querySelector(".pmx-ego-pointer-grid")!, "::after").display,
      ).toBe("none");
      expect(
        getComputedStyle(host.querySelector("[data-agent-control-halo]")!, "::before")
          .animationName,
      ).toBe("none");
    }
  });
});

describe("ServerBrowserSurface clipboard commands", () => {
  it("sends a native Copy or Cut menu command to the page once", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    // Chromium runs a script Copy or Cut only during a user gesture, as a menu click is.
    await userEvent.click(canvas);
    input.focus();
    mocks.sent.length = 0;

    // Like Electron's webContents.copy(): the browser's Copy command, with no key.
    expect(document.execCommand("copy")).toBe(true);
    expect(keys()).toEqual([
      { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
    ]);

    mocks.sent.length = 0;
    expect(document.execCommand("cut")).toBe(true);
    expect(input.value).toBe("\u200b");
    expect(keys()).toEqual([
      { type: "key", action: "down", key: "x", code: "KeyX", keyCode: 88, modifiers: 2 },
      { type: "key", action: "up", key: "x", code: "KeyX", keyCode: 88, modifiers: 2 },
    ]);
  });

  it("sends a keyboard Copy or Cut once and leaves menu Copy working after any shortcut", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    await userEvent.click(canvas);
    input.focus();
    const prevented: boolean[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (/^[cx]$/i.test(event.key)) prevented.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", onKeyDown);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

    // An unprevented copy or cut key also makes the browser fire copy or cut: here Chromium's
    // Ctrl key binding, on macOS Electron's menu after the Meta keyup.
    for (const [shortcut, cancels] of [
      ["{Control>}x{/Control}", true],
      ["{Control>}c{/Control}", true],
      ["{Meta>}{x>}{/Meta}{/x}", true],
      ["{Control>}{Shift>}c{/Shift}{/Control}", false],
      ["{Control>}{Alt>}x{/Alt}{/Control}", false],
    ] as const) {
      mocks.sent.length = 0;
      prevented.length = 0;
      await userEvent.keyboard(shortcut);
      expect(prevented, shortcut).toEqual([cancels]);
      expect(keys().filter((key) => /^[cx]$/i.test(key.key)).length, shortcut).toBe(2);
      expect(input.value).toBe("\u200b");

      mocks.sent.length = 0;
      expect(document.execCommand("copy")).toBe(true);
      expect(keys(), shortcut).toEqual([
        { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
        { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      ]);
    }
  });

  it("sends nothing when another viewer controls the page", async () => {
    setup();
    const { screen, input } = await renderSurface("another-viewer");
    await using _screen = screen;

    expect(
      input.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(
      input.dispatchEvent(new ClipboardEvent("cut", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(mocks.sent).toEqual([]);
  });
});

const mouseUp = (canvas: HTMLCanvasElement, button: number) => {
  const event = new MouseEvent("mouseup", { button, bubbles: true, cancelable: true });
  canvas.dispatchEvent(event);
  return event;
};

describe("ServerBrowserSurface history", () => {
  it("routes mouse thumb buttons to the preview's history instead of the app", async () => {
    setup();
    const { screen, input } = await renderSurface("you");
    await using _screen = screen;
    const canvas = input.closest("[data-server-browser-surface]")!.querySelector("canvas")!;

    expect(mouseUp(canvas, 3).defaultPrevented).toBe(true);
    expect(mouseUp(canvas, 4).defaultPrevented).toBe(true);
    expect(mocks.sent).toEqual([
      { type: "history", delta: -1 },
      { type: "history", delta: 1 },
    ]);
  });

  it("leaves other mouse buttons alone", async () => {
    setup();
    const { screen, input } = await renderSurface("you");
    await using _screen = screen;
    const canvas = input.closest("[data-server-browser-surface]")!.querySelector("canvas")!;

    expect(mouseUp(canvas, 0).defaultPrevented).toBe(false);
    expect(mocks.sent).toEqual([]);
  });

  it("does not forward thumb-button presses to the page", async () => {
    setup();
    const { screen, input } = await renderSurface("you");
    await using _screen = screen;
    const canvas = input.closest("[data-server-browser-surface]")!.querySelector("canvas")!;
    canvas.width = 400;
    canvas.height = 300;
    // Synthetic pointers have no active pointer id to capture.
    canvas.setPointerCapture = () => undefined;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      mocks.painted?.();
      handlers.onViewport({ width: 400, height: 300 });
    });
    // 工具栏会改变画布比例，取真实内容中央，避开 object-contain 两侧的留白。
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const press = (type: "pointerdown" | "pointerup", button: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          button,
          buttons: type === "pointerdown" ? 1 << button : 0,
          clientX: left + width / 2,
          clientY: top + height / 2,
          pointerType: "mouse",
          bubbles: true,
        }),
      );
    const mouseInputs = () => mocks.sent.filter((input) => input.type === "mouse");

    for (const button of [3, 4]) {
      press("pointerdown", button);
      press("pointerup", button);
    }
    expect(mouseInputs()).toEqual([]);

    press("pointerdown", 0);
    expect(mouseInputs()).toMatchObject([{ action: "down", button: "left" }]);
  });
});

describe("ServerBrowserSurface frames", () => {
  it("换向后唯一一张 JPEG 先于视口消息抵达，异步解码后也能定位", async () => {
    setup();
    const { screen, canvas, handlers } = await renderSurface("agent");
    await using _screen = screen;
    const image = new OffscreenCanvas(200, 400);
    image.getContext("2d")!.fillRect(0, 0, 200, 400);
    const jpeg = await (await image.convertToBlob({ type: "image/jpeg" })).arrayBuffer();
    await act(() => {
      handlers.onFrame(jpeg);
      handlers.onViewport({ width: 400, height: 800 });
      handlers.onPointer?.({ phase: "move", sequence: 1, x: 100, y: 200 });
    });
    await vi.waitFor(() => {
      expect([canvas.width, canvas.height]).toEqual([200, 400]);
      const cursor = screen.container.querySelector<HTMLElement>("[data-agent-browser-cursor]");
      expect(cursor?.style.transform).toBe("translate3d(162.5px, 75px, 0px)");
    });
  });

  it("断线或切换视口后旧图只作占位，匹配帧绘制后才发送输入", async () => {
    setup();
    const { screen, canvas, input, handlers, paint, ref } = await renderSurface("you");
    await using _screen = screen;
    canvas.setPointerCapture = () => undefined;
    const click = () => {
      const rect = canvas.getBoundingClientRect();
      for (const type of ["pointerdown", "pointerup"]) {
        canvas.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerType: "mouse",
            button: 0,
            buttons: type === "pointerdown" ? 1 : 0,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        );
      }
    };
    const latePaint = mocks.painted!;
    expect(ref.current?.canvas()).toBe(canvas);
    await act(() => handlers.onConnectedChange(false));
    click();
    expect(mocks.sent).toEqual([]);
    await act(() => {
      handlers.onConnectedChange(true);
      handlers.onControl?.({ canOperate: true, controller: "you", generation: 2, dialog: null });
      handlers.onViewport({ width: 400, height: 800 });
    });
    click();
    expect(mocks.sent).toEqual([]);
    expect(ref.current?.canvas()).toBeNull();
    expect(input.disabled).toBe(true);
    await act(() => paint(800, 400));
    click();
    expect(mocks.sent).toEqual([]);
    await act(() => paint(200, 400));
    expect(input.disabled).toBe(false);
    click();
    expect(mocks.sent).toMatchObject([
      { type: "mouse", action: "down", x: 200, y: 400 },
      { type: "mouse", action: "up", x: 200, y: 400 },
    ]);

    mocks.sent.length = 0;
    // 同比例变化也要等本轮解码完成，过期的异步回调不能解锁输入。
    const previousViewportPaint = mocks.painted!;
    await act(() => {
      handlers.onViewport({ width: 300, height: 600 });
      latePaint();
      previousViewportPaint();
    });
    click();
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "旧输入" }));
    expect(mocks.sent).toEqual([]);
    await act(() => paint(200, 400));
    click();
    expect(mocks.sent).toMatchObject([
      { type: "mouse", action: "down", x: 150, y: 300 },
      { type: "mouse", action: "up", x: 150, y: 300 },
    ]);
  });

  it("reports a connected stream that never delivers a frame until one arrives", async () => {
    setup();
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId="tab-frames"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(9_999));
    expect(onNoFrames).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    expect(onNoFrames).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not drawing it");

    await act(() => mocks.painted?.());
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // 重连时画布还保留旧图，等待首帧的超时必须重新生效。
    await act(() => {
      handlers.onConnectedChange(false);
      handlers.onConnectedChange(true);
      handlers.onViewport({ width: 300, height: 600 });
    });
    await act(() => vi.advanceTimersByTime(10_000));
    expect(onNoFrames).toHaveBeenCalledTimes(2);
    await act(() => {
      mocks.painted?.();
      handlers.onViewport({ width: 600, height: 300 });
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
