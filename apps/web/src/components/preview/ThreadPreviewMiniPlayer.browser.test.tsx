import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  type DeviceServiceState,
  type EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  type PreviewMiniPlayerSource,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deviceEnvironment } from "../../state/device";
import { ChatCanvas } from "../chat/ChatCanvas";
import { createChatCanvasStore } from "../chat/canvasStore";
import { deviceStreamScreenAtom } from "../device/deviceStreamSession";
import type { DeviceStreamView } from "../device/DeviceStreamView";
import { ThreadPreviewMiniPlayer, useThreadPreviewCanvasSource } from "./ThreadPreviewMiniPlayer";

// 测试环境没有真实设备配置，显式启用设备入口，保留浮窗和接管逻辑。
vi.mock(import("../../state/device"), async (original) => ({
  ...(await original()),
  useDeviceSupportEnabled: () => true,
}));

const streamProps = vi.hoisted(() =>
  vi.fn<(props: Parameters<typeof DeviceStreamView>[0]) => void>(),
);
vi.mock(import("../device/DeviceStreamView"), () => ({
  DeviceStreamView: (props) => {
    streamProps(props);
    return <div data-testid="stream" data-view-id={props.viewId} />;
  },
}));

const threadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const defaultThreadRef = threadRef;
const phone: PreviewMiniPlayerSource = {
  kind: "device",
  hostId: "local",
  deviceId: "phone",
  platform: "ios",
  name: "Phone",
};

function Harness({ threadRef = defaultThreadRef }: { readonly threadRef?: ScopedThreadRef }) {
  const [store] = useState(createChatCanvasStore);
  const miniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, threadRef),
  );
  const preview = useThreadPreviewCanvasSource(threadRef, miniPlayer);
  return (
    <ChatCanvas store={store} threadRef={threadRef} preview={preview} composerOverlayElement={null}>
      {miniPlayer ? (
        <ThreadPreviewMiniPlayer threadRef={threadRef} miniPlayer={miniPlayer} />
      ) : null}
    </ChatCanvas>
  );
}

it("holds its frame through a source change and stops when the gesture is interrupted", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, phone);
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness />
    </RegistryContext.Provider>,
    { container },
  );
  await expect.element(screen.getByTestId("stream")).toBeInTheDocument();
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  const overlay = document.querySelector<HTMLElement>(
    `[data-preview-mini-player-overlay="${CSS.escape(player.dataset.previewMiniPlayer!)}"]`,
  )!;
  const handle = (direction: string) =>
    overlay.querySelector<HTMLElement>(`[data-preview-mini-player-resize="${direction}"]`)!;
  const rect = () => {
    const { left, top, right, bottom } = player.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const point = (target: HTMLElement, type: string, x: number, y: number, buttons: number) =>
    act(() =>
      target.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: type === "pointermove" ? -1 : 0,
          buttons,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  const viewId = screen.getByTestId("stream").element().getAttribute("data-view-id")!;
  const portrait = rect();

  // Held without moving while the device rotates: the frame waits for the release.
  await point(handle("northwest"), "pointerdown", portrait.left, portrait.top, 1);
  await act(() =>
    appAtomRegistry.set(deviceStreamScreenAtom(viewId), {
      width: 1_000,
      height: 2_000,
      orientation: "landscape_left",
    }),
  );
  expect(rect()).toEqual(portrait);

  // The release never arrived, so the next buttonless move ends the gesture where it was held.
  await point(handle("northwest"), "pointermove", portrait.left - 200, portrait.top - 200, 0);
  const landscape = rect();
  expect({ right: landscape.right, bottom: landscape.bottom }).toEqual({
    right: portrait.right,
    bottom: portrait.bottom,
  });
  expect(landscape.right - landscape.left).toBe(2 * (landscape.bottom - landscape.top));
  await point(handle("northwest"), "pointermove", portrait.left - 300, portrait.top - 300, 1);
  expect(rect()).toEqual(landscape);

  await point(handle("west"), "pointerdown", landscape.left, landscape.top + 10, 1);
  await act(() => window.dispatchEvent(new Event("blur")));
  await point(handle("west"), "pointermove", landscape.left - 100, landscape.top + 10, 1);
  expect(rect()).toEqual(landscape);
});

it("keeps one stream when switching between threads floating the same device", async () => {
  using transfer = vi
    .spyOn(deviceEnvironment.setControl, "run")
    .mockImplementation((_registry, { input }) =>
      Effect.succeed({
        ...input,
        hostId: input.hostId ?? "local",
        aiActive: input.controlMode === "ai",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  const otherThreadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-2"));
  using _store = {
    [Symbol.dispose]: () => {
      usePreviewMiniPlayerStore.getState().removeThread(threadRef);
      usePreviewMiniPlayerStore.getState().removeThread(otherThreadRef);
    },
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, phone);
  usePreviewMiniPlayerStore.getState().open(otherThreadRef, phone);
  const harness = (ref: ScopedThreadRef) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness threadRef={ref} />
    </RegistryContext.Provider>
  );
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(harness(threadRef), { container });
  await expect.element(screen.getByTestId("stream")).toBeInTheDocument();
  const viewId = () => screen.getByTestId("stream").element().getAttribute("data-view-id");
  const first = viewId();
  const firstStream = screen.getByTestId("stream").element();
  const controls = () => streamProps.mock.calls.at(-1)![0];
  expect(controls().compactControlOverlay).toBe(true);
  await act(() => controls().onRequestTakeOver!());

  // The stream session is keyed by view, so a new view id reconnects the device.
  await screen.rerender(harness(otherThreadRef));
  expect(viewId()).toBe(first);
  expect(screen.getByTestId("stream").element()).toBe(firstStream);
  // 设备流可以复用，交接请求必须指向当前线程。
  await act(() => controls().onReturnToAgent!());
  const target = { hostId: phone.hostId, deviceId: phone.deviceId };
  expect(transfer.mock.calls.map(([, request]) => request)).toEqual([
    {
      environmentId: threadRef.environmentId,
      input: { ...target, threadId: threadRef.threadId, controlMode: "user" },
    },
    {
      environmentId: otherThreadRef.environmentId,
      input: { ...target, threadId: otherThreadRef.threadId, controlMode: "ai" },
    },
  ]);
});
