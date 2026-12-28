import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import "~/index.css";
import { IOS_PHONE_SHAPE } from "@prismux/client-runtime/device/shape-profile";
import { createDeviceStreamClient } from "@prismux/client-runtime/device/stream";
import {
  EnvironmentId,
  type DeviceControlOwner,
  type DeviceSessionTouchIndicator,
} from "@prismux/core-contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AgentControlOverlay } from "~/components/AgentControlOverlay";
import { AgentCursorMark } from "~/components/preview/AgentBrowserCursor";

import { act, fakeTimers, render, stubGlobal } from "../../../test/render";

vi.mock(import("~/state/device"), async (original) => ({
  ...(await original()),
  useDeviceHubAccess: () => access,
}));
// 仅替换 WebGL 渲染器，保留三维视口、投影、手指捕获和触控板的真实事件处理。
function viewer() {
  return {
    screenPoint: (x: number, y: number) => ({ x, y }),
    beginHinge: () => true,
    resize() {},
    orbit() {},
    setInteractionActive() {},
    resetPose() {},
    dispose() {},
    setModel() {},
    setAccessory() {},
    frameUpdated() {},
    setScreen() {},
    setFoldAngle() {},
    cancelInput() {},
    rejectOrientation() {},
    setHingePreview() {},
  };
}
vi.mock(import("@prismux/client-runtime/device/phone-viewer"), () => ({
  createPhoneViewer: () => viewer(),
}));
vi.mock(import("@prismux/client-runtime/device/duo-viewer"), () => ({
  createDuoViewer: () => viewer(),
}));
import { DevicePhoneViewport } from "./DevicePhoneViewport";
import { DeviceDuoViewport } from "./DeviceDuoViewport";
import { DeviceStreamView } from "./DeviceStreamView";

const access = { httpBase: "http://test", wsBase: "ws://test", query: {}, credentials: true };
function setup() {
  const registry = AtomRegistry.make();
  const touches: unknown[] = [];
  const handback = vi.fn();
  const image = vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(() => {});
  // Select MJPEG without starting a WebCodecs decoder. Input uses the real stream client.
  const decoder = stubGlobal("VideoDecoder", undefined);
  Reflect.deleteProperty(globalThis, "VideoDecoder");
  const fetch = stubGlobal("fetch", () => Promise.resolve(new Response("prime")));
  // The client opens its input socket only after the MJPEG prime resolves.
  type InputSocket = {
    onmessage?: (event: { data: ArrayBuffer }) => void;
  };
  let open!: (socket: InputSocket) => void;
  const opened = new Promise<InputSocket>((resolve) => {
    open = resolve;
  });
  const socket = stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        open(this);
      }
      onmessage?: (event: { data: ArrayBuffer }) => void;
      send(message: string | Uint8Array) {
        if (typeof message !== "string" && message[0] === 0x03) {
          touches.push(JSON.parse(new TextDecoder().decode(message.subarray(1))));
        }
      }
      close() {}
    },
  );
  return {
    view: (owner?: DeviceControlOwner, touch?: DeviceSessionTouchIndicator) => (
      <RegistryContext.Provider value={registry}>
        <div style={{ width: 400, height: 800 }}>{view(owner, touch, handback)}</div>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]() {
      registry.dispose();
      image.mockRestore();
      socket[Symbol.dispose]();
      fetch[Symbol.dispose]();
      decoder[Symbol.dispose]();
    },
    touches,
    handback,
    async configure(inputUnavailable = false, orientation = "portrait") {
      const json = new TextEncoder().encode(
        JSON.stringify({ width: 400, height: 800, orientation, inputUnavailable }),
      );
      const packet = new Uint8Array(1 + json.length);
      packet[0] = 0x82;
      packet.set(json, 1);
      const input = await opened;
      input.onmessage?.({ data: Uint8Array.of(0x83).buffer });
      input.onmessage?.({ data: packet.buffer });
    },
  };
}

function view(
  owner?: DeviceControlOwner,
  touch?: DeviceSessionTouchIndicator,
  handback?: () => void,
) {
  return (
    <DeviceStreamView
      hostId="local"
      environmentId={EnvironmentId.make("test")}
      deviceId="test"
      platform="ios"
      visible
      allowPhoneView={false}
      controlOwner={owner}
      onReturnToAgent={handback}
      aiTouchIndicator={touch ?? null}
      renderControls={(controls) => (
        <output>
          {controls.handle?.inputConnected ? "Input connected" : "Input disconnected"}
        </output>
      )}
    />
  );
}

// router: false because the device view renders no links and never navigates.
const options = { router: false } as const;

it.each(["phone", "duo"])(
  "三维 %s 接管时恰好抬起一次手指，锁定时不再接收触控和折叠手势",
  async (mode) => {
    const source = document.createElement("canvas");
    const client = createDeviceStreamClient({ platform: "ios", deviceId: "test", access }, source, {
      onInputConnected() {},
      onScreen() {},
      onStatus() {},
      onUnauthorized() {},
      onMjpegFallback() {},
    });
    const touch = vi.spyOn(client, mode === "phone" ? "sendTouch" : "sendRawTouch");
    const hinge = vi.spyOn(client, "controlDuo").mockImplementation(() => {});
    const ready = Promise.withResolvers<void>();
    const props = {
      client,
      source,
      screen: { width: 400, height: 800, orientation: "portrait" } as const,
      onFrameListener() {},
      onInputCancel() {},
      onResetReady(reset: (() => void) | null) {
        if (reset) ready.resolve();
      },
      onUnavailable() {
        ready.reject(new Error("三维视口初始化失败"));
      },
    };
    const model = { id: "iphone-duo", url: "test" } as const;
    const onControlRejectedListener = () => {};
    const viewport = (locked: boolean) =>
      mode === "phone" ? (
        <DevicePhoneViewport
          {...props}
          locked={locked}
          model={null}
          accessory={null}
          profile={IOS_PHONE_SHAPE}
          foldAngle={null}
        />
      ) : (
        <DeviceDuoViewport
          {...props}
          locked={locked}
          model={model}
          hingePreview={null}
          onControlRejectedListener={onControlRejectedListener}
        />
      );
    await using screen = await render(viewport(false), options);
    await ready.promise;
    const canvas = screen.container.querySelector("canvas")!;
    canvas.setPointerCapture = () => {};
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 400, 800);
    const send = (type: string) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          button: 0,
          clientX: 100,
          clientY: 400,
        }),
      );
    send("pointerdown");
    expect(touch.mock.calls).toEqual([["begin", 0.25, 0.5]]);
    await screen.rerender(viewport(true));
    send("pointerup");
    send("pointerdown");
    send("pointermove");
    send("pointercancel");
    canvas.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: 12 }));
    expect.soft(touch.mock.calls).toEqual([
      ["begin", 0.25, 0.5],
      ["end", 0.25, 0.5],
    ]);
    expect.soft(hinge).not.toHaveBeenCalled();
  },
);

async function showFrame(container: HTMLElement) {
  const image = container.querySelector("img")!;
  Object.defineProperties(image, {
    naturalWidth: { value: 400 },
    naturalHeight: { value: 800 },
  });
  await act(() => {
    image.dispatchEvent(new Event("load"));
  });
}

it("窄屏优先显示完整动作与足够大的接管入口，保留长文悬浮说明", async () => {
  const action = "正在核对湖畔步道的行程和随身物品";
  await using screen = await render(
    <AgentControlOverlay
      owner="agent"
      agentName="Codex"
      lastAction={action}
      canToggle
      compact
      style={{ width: 294, height: 540 }}
      onTakeOver={() => {}}
      onReturnToAgent={() => {}}
    />,
    options,
  );
  const pill = screen.container.querySelector<HTMLElement>("[data-device-control-banner]")!;
  const status = pill.querySelector<HTMLElement>(".pmx-ego-shimmer-text")!;
  const button = pill.querySelector("button")!;
  expect.soft(status.textContent).toContain(action);
  expect.soft(status.hasAttribute("title")).toBe(false);
  await userEvent.hover(status);
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
    .toContain(action);
  expect.soft(status.scrollWidth).toBeLessThanOrEqual(status.clientWidth + 1);
  expect.soft(status.scrollHeight).toBeLessThanOrEqual(status.clientHeight + 1);
  expect.soft(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(26);
  expect.soft(pill.scrollWidth).toBeLessThanOrEqual(pill.clientWidth + 1);
});

it.each([
  [212, 184],
  [192, 144],
  [168, 100],
])("小窗 %i × %i 保留操控者名称和接管入口，底边落点可见", async (width, height) => {
  await using screen = await render(
    <AgentControlOverlay
      owner="agent"
      agentName="Codex"
      lastAction="正在核对湖畔步道的行程和随身物品"
      canToggle
      compact
      style={{ width, height }}
      onTakeOver={() => {}}
      onReturnToAgent={() => {}}
    >
      <AgentCursorMark
        controller="agent"
        phase="move"
        sequence={1}
        left={width / 2}
        top={height - 2}
        label="Codex"
      />
    </AgentControlOverlay>,
    options,
  );
  screen.container.dataset.pmxReducedMotion = "1";
  const pill = screen.container.querySelector<HTMLElement>(".pmx-ego-control-pill")!;
  const status = pill.querySelector<HTMLElement>(".pmx-ego-shimmer-text")!;
  const label = screen.container.querySelector<HTMLElement>("[data-agent-cursor-label]")!;
  const arrow = screen.container.querySelector(".pmx-ego-pointer-arrow")!;
  const rect = pill.getBoundingClientRect();
  expect.soft(status.innerText).toBe("Codex");
  expect.soft(status.scrollWidth).toBeLessThanOrEqual(status.clientWidth + 1);
  expect.soft(pill.scrollWidth).toBeLessThanOrEqual(pill.clientWidth + 1);
  expect.soft(rect.top).toBeGreaterThanOrEqual(screen.container.getBoundingClientRect().top);
  expect.soft(rect.bottom).toBeLessThan(arrow.getBoundingClientRect().top);
  if (width >= 180) expect.soft(rect.bottom).toBeLessThan(label.getBoundingClientRect().top);
});

it("手机复用浏览器的指针、动作名牌和光带，接管时立即撤下", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  using _timers = fakeTimers();
  const at = "2026-12-20T04:00:00.000Z";
  vi.setSystemTime(new Date(at));
  const touch = { at, x: 120, y: 280, gesture: "tap" as const };
  await screen.rerender(input.view("agent", touch));
  const glyph = screen.container.querySelector<HTMLElement>("[data-agent-pointer-glyph]");
  expect(glyph).not.toBeNull();
  expect(glyph!.querySelector(".pmx-ego-pointer-arrow")).not.toBeNull();
  expect(glyph!.querySelector("[data-agent-cursor-label]")?.textContent).toBeTruthy();
  const halo = screen.container.querySelector("[data-agent-control-halo]")!;
  expect(getComputedStyle(halo, "::before").animationDuration).toBe("3.5s");
  await screen.rerender(input.view("human", touch));
  expect(screen.container.querySelector("[data-agent-pointer-glyph]")).toBeNull();
  expect(screen.container.querySelector("[data-agent-control-halo]")).toBeNull();
  expect(input.touches).toEqual([]);
});

it("手机斜滑穿过整个屏幕时，名牌从起步到落点都在画面内", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  using _timers = fakeTimers();
  const now = Date.parse("2026-12-20T04:00:00.000Z");
  vi.setSystemTime(now);
  for (const [index, gesture] of [
    { x: 8, y: 526, endX: 336, endY: 175 },
    { x: 398, y: 4, endX: 1, endY: 797 },
    { x: 1, y: 798, endX: 397, endY: 4 },
  ].entries()) {
    const at = new Date(now + index).toISOString();
    await screen.rerender(
      input.view("agent", { ...gesture, gesture: "swipe", durationMs: 1500, at }),
    );
    const target = screen.container.querySelector<HTMLElement>("[data-device-ai-touch-ripple]")!;
    const name = target.querySelector<HTMLElement>("[data-agent-cursor-label]")!;
    const line = target.querySelector<SVGLineElement>(".pmx-ego-touch-trail")!;
    // 手势首帧不能为每个移动图层单独合成模糊阴影。
    for (const part of [
      line,
      target.querySelector(".pmx-ego-pointer-arrow")!,
      target.querySelector(".pmx-ego-swipe-direction")!,
    ]) {
      expect.soft(getComputedStyle(part).filter).toBe("none");
    }
    expect.soft(getComputedStyle(name).boxShadow).toBe("none");
    name.textContent = "查看路线四周的街道与目的地";
    const bounds = target.getBoundingClientRect();
    const moves = target.getAnimations({ subtree: true });
    for (const ms of [0, 38, 100, 140, 180, 210, 245, 280, 340, 650, 1100, 1500]) {
      for (const animation of moves) {
        animation.pause();
        animation.currentTime = ms;
      }
      const box = name.getBoundingClientRect();
      const point = target.querySelector(".pmx-ego-touch-contact")!.getBoundingClientRect();
      // 路径的物理两端始终是手势坐标。取出这帧已绘制的线段末端，和实际触点比较。
      const start = line.getPointAtLength(0).matrixTransform(line.getScreenCTM()!);
      const end = line
        .getPointAtLength(line.getTotalLength())
        .matrixTransform(line.getScreenCTM()!);
      expect.soft(start.x).toBeCloseTo(bounds.left + (gesture.x * bounds.width) / 400, 0);
      expect.soft(start.y).toBeCloseTo(bounds.top + (gesture.y * bounds.height) / 800, 0);
      expect.soft(end.x).toBeCloseTo(bounds.left + (gesture.endX * bounds.width) / 400, 0);
      expect.soft(end.y).toBeCloseTo(bounds.top + (gesture.endY * bounds.height) / 800, 0);
      const remaining = Number.parseFloat(getComputedStyle(line).strokeDashoffset);
      const endpoint = line
        .getPointAtLength(line.getTotalLength() * (1 - remaining))
        .matrixTransform(line.getScreenCTM()!);
      expect.soft(Math.abs(endpoint.x - point.left), "横向轨迹 " + ms).toBeLessThan(1);
      expect.soft(Math.abs(endpoint.y - point.top), "纵向轨迹 " + ms).toBeLessThan(1);
      expect
        .soft(
          box.left > point.left + 5 ||
            box.right < point.left - 5 ||
            box.top > point.top + 5 ||
            box.bottom < point.top - 5,
          "名牌避让手势 " + index + " 的触点 " + ms + "ms",
        )
        .toBe(true);
      expect.soft(box.left).toBeGreaterThanOrEqual(bounds.left);
      expect.soft(box.right).toBeLessThanOrEqual(bounds.right);
      expect.soft(box.top).toBeGreaterThanOrEqual(bounds.top);
      expect.soft(box.bottom).toBeLessThanOrEqual(bounds.bottom);
    }
  }
});

it("手机滑动时名牌随触点平滑靠边，跨过屏幕中线不跳到另一侧", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  using _timers = fakeTimers();
  const at = "2026-12-20T04:00:00.000Z";
  vi.setSystemTime(Date.parse(at));
  await screen.rerender(
    input.view("agent", {
      x: 116,
      y: 548,
      endX: 292,
      endY: 174,
      gesture: "swipe",
      durationMs: 1050,
      at,
    }),
  );
  const target = screen.container.querySelector<HTMLElement>("[data-device-ai-touch-ripple]")!;
  const name = target.querySelector<HTMLElement>("[data-agent-cursor-label]")!;
  name.textContent = "滑动查看行程";
  const animations = target.getAnimations({ subtree: true });
  let last: number | undefined;
  for (let t = 0; t < 1050; t += 16) {
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = t;
    }
    const x = name.getBoundingClientRect().left;
    if (last !== undefined) expect.soft(Math.abs(x - last), t + " ms").toBeLessThan(16);
    last = x;
  }
});

it("四边手势波纹向内展开，触点和轨迹末端仍精确落在原位", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  screen.container.dataset.pmxReducedMotion = "1";
  await act(() => input.configure());
  await showFrame(screen.container);
  using _timers = fakeTimers();
  const at = "2026-12-20T04:00:00.000Z";
  vi.setSystemTime(new Date(at));
  for (const [x, y] of [
    [0, 240],
    [400, 720],
    [100, 0],
    [100, 800],
    [200, 400],
  ] as const) {
    await screen.rerender(
      input.view("agent", {
        x: 60,
        y: 320,
        endX: x,
        endY: y,
        gesture: "swipe",
        at,
      }),
    );
    const ripple = screen.container.querySelector<HTMLElement>("[data-device-ai-touch-ripple]")!;
    const area = ripple.getBoundingClientRect();
    expect
      .soft(getComputedStyle(ripple.querySelector(".pmx-ego-pointer-grid")!, "::before").display)
      .toBe("none");
    const ring = ripple.querySelector(".pmx-ego-touch-ring")!.getBoundingClientRect();
    const core = ripple.querySelector(".pmx-ego-touch-core")!.getBoundingClientRect();
    expect.soft(core.x + core.width / 2).toBeCloseTo(area.left + (area.width * x) / 400, 0);
    expect.soft(core.y + core.height / 2).toBeCloseTo(area.top + (area.height * y) / 800, 0);
    expect.soft(ring.left).toBeGreaterThanOrEqual(area.left - 0.1);
    expect.soft(ring.right).toBeLessThanOrEqual(area.right + 0.1);
    expect.soft(ring.top).toBeGreaterThanOrEqual(area.top - 0.1);
    expect.soft(ring.bottom).toBeLessThanOrEqual(area.bottom + 0.1);
  }
});

it("点击交还只提交一次控制请求，设备画面不捕获按钮指针或派发触摸", async () => {
  using input = setup();
  await using screen = await render(input.view("human"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  const button = screen.container.querySelector<HTMLButtonElement>(
    '[data-device-control-banner="human"] button',
  )!;
  await userEvent.click(button);
  expect.soft(input.handback).toHaveBeenCalledOnce();
  expect(input.touches).toEqual([]);
});

it("滑动起点与落点按横屏视口映射，快速重复触控重启动画，接管后立即消失", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure(false, "landscape_left"));
  await showFrame(screen.container);
  using _timers = fakeTimers();
  const at = "2026-12-20T04:00:00.000Z";
  vi.setSystemTime(new Date(at));
  const swipe = {
    gesture: "swipe" as const,
    x: 200,
    y: 300,
    endX: 600,
    endY: 0,
    durationMs: 550,
    at,
  };
  await screen.rerender(input.view("agent", swipe));
  const ripple = screen.container.querySelector<HTMLElement>("[data-device-ai-touch-ripple]");
  expect(ripple?.dataset.gesture).toBe("swipe");
  expect(getComputedStyle(ripple!).animationName).toContain("pmx-ego-swipe");
  expect(
    getComputedStyle(ripple!.querySelector(".pmx-ego-pointer-grid")!, "::before").pointerEvents,
  ).toBe("none");
  expect(ripple?.style.getPropertyValue("--pmx-touch-duration")).toBe("550ms");
  const path = ripple?.querySelector("line");
  expect(path?.getAttribute("x1")).toBe("25%");
  expect(path?.getAttribute("y1")).toBe("75%");
  expect(path?.getAttribute("x2")).toBe("75%");
  expect(path?.getAttribute("y2")).toBe("0%");
  const gradient = ripple?.querySelector("linearGradient");
  expect(gradient).not.toBeNull();
  expect(gradient?.getAttribute("gradientUnits")).toBe("userSpaceOnUse");
  expect(gradient?.getAttribute("y2")).toBe("0%");
  expect(path?.getAttribute("stroke")).toBe(`url(#${gradient?.id})`);
  const origin = ripple!.querySelector("circle")!;
  expect(origin?.getAttribute("cx")).toBe("25%");
  expect(origin?.getAttribute("cy")).toBe("75%");
  for (const [accent, ink] of [
    ["black", "white"],
    ["white", "black"],
  ] as const) {
    const overlay = ripple!.closest<HTMLElement>("[data-agent-control-overlay]")!;
    overlay.style.setProperty("--pmx-accent", accent);
    overlay.style.setProperty("--pmx-accent-ink", ink);
    expect(getComputedStyle(origin).fill).toBe(
      accent === "black" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)",
    );
    expect(getComputedStyle(origin).stroke).not.toBe(getComputedStyle(origin).fill);
  }
  expect(getComputedStyle(origin).animationName).toContain("pmx-ego-trail-fade");
  const contact = ripple?.querySelector<HTMLElement>(".pmx-ego-touch-contact");
  expect(contact?.style.left).toBe("75%");
  expect(contact?.style.top).toBe("0%");
  expect(ripple?.style.getPropertyValue("--pmx-touch-from-x")).toBe("-50cqw");
  const tap = { x: 200, y: 200, at: "2026-12-20T04:00:00.001Z" };
  await screen.rerender(input.view("agent", tap));
  const second = screen.container.querySelector("[data-device-ai-touch-ripple]");
  expect(second).not.toBe(ripple);
  expect(second?.querySelector("line")).toBeNull();
  await screen.rerender(input.view("human", tap));
  expect(screen.container.querySelector("[data-device-ai-touch-ripple]")).toBeNull();
});

it("短滑、默认滑动和长按的持续时间与回执同步，到时自动清理", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  using _timers = fakeTimers();
  let now = Date.parse("2026-12-20T04:00:00.000Z");
  vi.setSystemTime(now);
  for (const durationMs of [75, undefined, 2_000]) {
    const at = new Date(now).toISOString();
    const gesture = durationMs === 2_000 ? "long_press" : "swipe";
    const touch = { x: 0, y: 0, endX: 400, endY: 800, at, durationMs, gesture } as const;
    await screen.rerender(input.view("agent", touch));
    const ripple = () =>
      screen.container.querySelector<HTMLElement>("[data-device-ai-touch-ripple]");
    const duration = durationMs ?? 280;
    expect(ripple()?.style.getPropertyValue("--pmx-touch-duration")).toBe(`${duration}ms`);
    expect(Boolean(ripple()?.querySelector("line"))).toBe(gesture === "swipe");
    expect(Boolean(ripple()?.querySelector("[data-device-hold-progress]"))).toBe(
      gesture === "long_press",
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(duration + 799);
    });
    expect(ripple()).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ripple()).toBeNull();
    now += duration + 800;
  }
});

it("切到小窗后滑动从原来的进度接续", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  using _timers = fakeTimers();
  const at = "2026-12-20T04:00:00.000Z";
  vi.setSystemTime(Date.parse(at) + 250);
  await screen.rerender(
    input.view("agent", {
      x: 10,
      y: 80,
      endX: 100,
      endY: 140,
      gesture: "swipe",
      durationMs: 500,
      at,
    }),
  );
  const contact = screen.container.querySelector<HTMLElement>(".pmx-ego-touch-contact")!;
  const ripple = contact.closest<HTMLElement>("[data-device-ai-touch-ripple]")!;
  expect(getComputedStyle(ripple).animationDelay).toBe("-0.25s");
  const swipe = ripple.getAnimations()[0]!;
  swipe.pause();
  swipe.currentTime = 0;
  expect(swipe.effect!.getComputedTiming().progress).toBeCloseTo(0.5, 4);
  const resumed = contact.getBoundingClientRect();
  const remaining = Number.parseFloat(
    getComputedStyle(ripple.querySelector("line")!).strokeDashoffset,
  );
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThan(1);
  // 时间占比与缓动后的距离占比不同，直接和从头播放到同一帧的触点、轨迹比较。
  swipe.effect!.updateTiming({ delay: 0 });
  swipe.currentTime = 250;
  expect(contact.getBoundingClientRect().left).toBeCloseTo(resumed.left, 2);
  expect(contact.getBoundingClientRect().top).toBeCloseTo(resumed.top, 2);
  expect(
    Number.parseFloat(getComputedStyle(ripple.querySelector("line")!).strokeDashoffset),
  ).toBeCloseTo(remaining, 4);
  expect(getComputedStyle(contact.querySelector(".pmx-ego-touch-ring")!).animationDelay).toBe(
    "0.25s",
  );
});

it("重新打开设备不重放已经过期或无效的触点", async () => {
  using input = setup();
  await using screen = await render(input.view("agent"), options);
  await act(() => input.configure());
  await showFrame(screen.container);
  for (const at of ["2020-01-01T00:00:00.000Z", "unknown"]) {
    await screen.rerender(input.view("agent", { x: 20, y: 70, at }));
    expect(screen.container.querySelector("[data-device-ai-touch-ripple]")).toBeNull();
  }
});

function flatPointer(container: HTMLElement) {
  const surface = container.querySelector("canvas")!.parentElement!.parentElement!;
  // Synthetic IDs exercise concurrent touches independently of the browser's capture state.
  surface.setPointerCapture = () => {};
  const rect = new DOMRect(0, 0, 400, 800);
  surface.getBoundingClientRect = () => rect;
  return {
    send(type: string, pointerId: number, x = 0.25, y = 0.25) {
      surface.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId,
          pointerType: "touch",
          clientX: rect.left + rect.width * x,
          clientY: rect.top + rect.height * y,
        }),
      );
    },
  };
}

it("keeps the first flat pointer active when a second finger moves and lifts", async () => {
  using input = setup();
  const { configure, touches } = input;
  await using screen = await render(input.view(), options);
  await act(async () => configure());
  await expect.element(screen.getByText("Input connected", { exact: true })).toBeVisible();
  const { send } = flatPointer(screen.container);
  send("pointerdown", 1);
  send("pointerdown", 2, 0.75, 0.75);
  send("pointermove", 2, 0.875, 0.875);
  send("pointerup", 2);
  send("pointercancel", 2);
  send("pointermove", 1, 0.5, 0.5);
  send("pointerup", 1, 0.75, 0.75);
  send("pointermove", 1);
  expect(touches).toEqual([
    { type: "begin", x: 0.25, y: 0.25 },
    { type: "move", x: 0.5, y: 0.5 },
    { type: "end", x: 0.75, y: 0.75 },
  ]);
});

it("ignores a flat pointer that goes down before input connects", async () => {
  using input = setup();
  const { configure, touches } = input;
  await using screen = await render(input.view(), options);
  const { send } = flatPointer(screen.container);
  send("pointerdown", 1);
  await act(async () => configure());
  await expect.element(screen.getByText("Input connected", { exact: true })).toBeVisible();
  send("pointerdown", 2, 0.5, 0.5);
  send("pointerup", 2, 0.75, 0.75);
  expect(touches).toEqual([
    { type: "begin", x: 0.5, y: 0.5 },
    { type: "end", x: 0.75, y: 0.75 },
  ]);
});

it("AI 接管时结束已经按下的手指，避免捕获中的指针继续控制设备", async () => {
  using input = setup();
  await using screen = await render(input.view("human"), options);
  await act(() => input.configure());
  const { send } = flatPointer(screen.container);
  send("pointerdown", 1);
  await screen.rerender(input.view("agent"));
  send("pointermove", 1, 0.9, 0.9);
  send("pointerup", 1, 0.9, 0.9);
  expect(input.touches).toEqual([
    { type: "begin", x: 0.25, y: 0.25 },
    { type: "end", x: 0.25, y: 0.25 },
  ]);
});

it.each(["pointerup", "pointercancel", "lostpointercapture"])(
  "ends the owned flat pointer exactly once on %s, then accepts a new pointer",
  async (ending) => {
    using input = setup();
    const { configure, touches } = input;
    await using screen = await render(input.view(), options);
    await act(async () => configure());
    await expect.element(screen.getByText("Input connected", { exact: true })).toBeVisible();
    const { send } = flatPointer(screen.container);
    send("pointerdown", 7);
    send("pointermove", 7, 0.5, 0.5);
    send("lostpointercapture", 8, 0, 0);
    // Capture loss reports its own point; the end must still use the last move.
    const at = ending === "lostpointercapture" ? 0 : 0.5;
    send(ending, 7, at, at);
    send("lostpointercapture", 7, 0, 0);
    send("pointerup", 7);
    send("pointermove", 7);
    send("pointerdown", 9);
    send("pointerup", 9);
    expect(touches).toEqual([
      { type: "begin", x: 0.25, y: 0.25 },
      { type: "move", x: 0.5, y: 0.5 },
      { type: "end", x: 0.5, y: 0.5 },
      { type: "begin", x: 0.25, y: 0.25 },
      { type: "end", x: 0.25, y: 0.25 },
    ]);
  },
);

it("releases flat pointer ownership when input disconnects", async () => {
  using input = setup();
  await using screen = await render(input.view(), options);
  await act(() => input.configure());
  await expect.element(screen.getByText("Input connected", { exact: true })).toBeVisible();
  const { send } = flatPointer(screen.container);
  send("pointerdown", 1);
  await act(() => input.configure(true));
  await expect.element(screen.getByText("Input disconnected", { exact: true })).toBeVisible();
  await act(() => input.configure());
  await expect.element(screen.getByText("Input connected", { exact: true })).toBeVisible();
  send("pointerdown", 2, 0.5, 0.5);
  send("pointerup", 2, 0.75, 0.75);
  expect(input.touches).toEqual([
    { type: "begin", x: 0.25, y: 0.25 },
    { type: "begin", x: 0.5, y: 0.5 },
    { type: "end", x: 0.75, y: 0.75 },
  ]);
});
