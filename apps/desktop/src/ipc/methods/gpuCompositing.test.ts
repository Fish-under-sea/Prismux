import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as HostProcess from "@prismux/core-shared/HostProcess";

const native = vi.hoisted(() => ({
  status: "unknown",
  destroyed: false,
  send: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("electron", () => ({
  app: {
    on: (event: string, listener: () => void) => native.listeners.set(event, listener),
    removeListener: (event: string) => native.listeners.delete(event),
    getGPUFeatureStatus: () => ({ gpu_compositing: native.status }),
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => native.destroyed,
        webContents: { send: native.send, isDestroyed: () => false },
      },
    ],
  },
}));

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { GPU_COMPOSITING_CHANNEL } from "../channels.ts";
import { installGpuCompositing } from "./gpuCompositing.ts";

it.effect("只广播明确的 GPU 合成变化，关闭窗口或注销后不再发送", () =>
  Effect.gen(function* () {
    const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* installGpuCompositing();
        const handler = handlers.get(GPU_COMPOSITING_CHANNEL)!;
        const read = () =>
          Effect.promise(() => Promise.resolve(handler({ sender: { id: 1 } }, undefined)));
        expect(yield* read()).toBeNull();
        const update = native.listeners.get("gpu-info-update")!;
        native.status = "unavailable_software";
        update();
        expect(yield* read()).toBe(false);
        expect(native.send).toHaveBeenLastCalledWith(GPU_COMPOSITING_CHANNEL, false);
        native.status = "disabled_off";
        update();
        native.status = "unknown";
        update();
        expect(native.send).toHaveBeenCalledTimes(1);
        native.status = "enabled_force";
        update();
        expect(yield* read()).toBe(true);
        expect(native.send).toHaveBeenLastCalledWith(GPU_COMPOSITING_CHANNEL, true);
        native.destroyed = true;
        native.status = "disabled_software";
        update();
        expect(native.send).toHaveBeenCalledTimes(2);
      }),
    ).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide([
        ElectronApp.layer,
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ]),
    );
    expect(native.listeners.size).toBe(0);
    expect(handlers.size).toBe(0);
  }),
);
