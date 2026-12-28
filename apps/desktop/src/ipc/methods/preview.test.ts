import { it as effectIt } from "@effect/vitest";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  type DesktopBridge,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewCaptureFailure,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as PreviewManager from "../../preview/Manager.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as PreviewIpc from "./preview.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";

const { fromPartition, expose, invoke, events } = vi.hoisted(() => ({
  expose: vi.fn<(_name: string, _bridge: DesktopBridge) => void>(),
  invoke: vi.fn(async (_channel: string, _payload: unknown) => {}),
  events: new Map<string, (event: unknown, value: unknown) => void>(),
  fromPartition: vi.fn(() => {
    throw new Error("Session can only be received when app is ready");
  }),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: {
    invoke,
    sendSync: vi.fn(),
    on: (name: string, fn: (event: unknown, value: unknown) => void) => events.set(name, fn),
    off: (name: string, fn: unknown) => {
      if (events.get(name) === fn) events.delete(name);
    },
  },
  webFrame: {},
  webUtils: {},
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  session: {
    fromPartition,
  },
  webContents: {
    fromId: vi.fn(() => null),
  },
}));

const decodeCaptureFailure = Schema.decodeUnknownEffect(PreviewCaptureFailure);

describe("preview IPC methods", () => {
  it("预加载桥只交付有效镜像帧，取消订阅后不再接收，也不暴露 IPC 事件", async () => {
    vi.stubGlobal("document", { fullscreenElement: null, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    try {
      await import("../../preload.ts");
      const bridge = expose.mock.calls.find(([name]) => name === "desktopBridge")?.[1];
      const mirror = bridge!.preview.pictureInPicture.mirror!;
      const listener = vi.fn();
      const unsubscribe = mirror.onFrame(listener);
      const session = { tabId: "local", id: "id" };
      const input = { type: "text", text: "输入" } as const;
      await mirror.start(session.tabId, session.id);
      await mirror.send(session.tabId, session.id, input);
      await mirror.stop(session.tabId, session.id);
      expect(invoke.mock.calls.slice(-3)).toEqual([
        [IpcChannels.PREVIEW_MIRROR_START_CHANNEL, session],
        [IpcChannels.PREVIEW_MIRROR_SEND_CHANNEL, { ...session, input }],
        [IpcChannels.PREVIEW_MIRROR_STOP_CHANNEL, session],
      ]);
      const frame = { ...session, width: 800, height: 450, jpeg: new Uint8Array([255, 216]) };
      const event = { sender: { id: 123 } };
      const deliver = events.get(IpcChannels.PREVIEW_MIRROR_FRAME_CHANNEL)!;
      deliver(event, { ...frame, jpeg: "invalid" });
      deliver(event, { ...frame, height: 0 });
      deliver(event, { ...frame, width: 1.5 });
      deliver(event, { ...frame, url: "https://example.com", webContentsId: 99 });
      expect(listener.mock.calls).toEqual([[frame]]);
      unsubscribe();
      expect(events.has(IpcChannels.PREVIEW_MIRROR_FRAME_CHANNEL)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  effectIt.effect("镜像仅接受主窗口主帧的受限输入，过滤额外指令和目标", () =>
    Effect.gen(function* () {
      const frame = {};
      const main = { sender: { id: 7 }, senderFrame: frame };
      const listeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(
          DesktopIpc.layer({
            removeHandler: (name) => void listeners.delete(name),
            handle: (name, listener) => void listeners.set(name, listener),
            removeAllListeners: vi.fn(),
            on: vi.fn(),
          }).pipe(
            Layer.provide(
              Layer.mock(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome({
                  webContents: { id: 7, mainFrame: frame },
                } as unknown as Electron.BrowserWindow),
              }),
            ),
          ),
        ),
      );
      const mirror = {
        start: vi.fn(() => Effect.void),
        stop: vi.fn(() => Effect.void),
        send: vi.fn(() => Effect.void),
      };
      const methods = PreviewIpc.methods.filter(({ channel }) =>
        channel.startsWith("desktop:preview-mirror-"),
      );
      expect(methods).toHaveLength(3);
      for (const method of [PreviewIpc.startMirror, PreviewIpc.stopMirror, PreviewIpc.sendMirror]) {
        expect(methods).toContain(method);
        yield* ipc.handle(method).pipe(
          Effect.provide(
            Layer.mock(PreviewManager.PreviewManager, {
              isBrowserPartition: () => false,
              startMirror: mirror.start,
              stopMirror: mirror.stop,
              sendMirror: mirror.send,
            }),
          ),
        );
      }
      const session = { tabId: "tab", id: "session" };
      const input = { type: "text", text: "输入" };
      yield* Effect.promise(async () => {
        const start = listeners.get(PreviewIpc.startMirror.channel)!;
        const stop = listeners.get(PreviewIpc.stopMirror.channel)!;
        const send = listeners.get(PreviewIpc.sendMirror.channel)!;
        for (const sender of [
          { sender: { id: 8 }, senderFrame: {} },
          { ...main, senderFrame: {} },
        ]) {
          await expect(start(sender, session)).rejects.toThrow();
          await expect(stop(sender, session)).rejects.toThrow();
          await expect(send(sender, { ...session, input })).rejects.toThrow();
        }
        await expect(start(main, { ...session, id: " " })).rejects.toThrow();
        await expect(start(main, { ...session, id: " session " })).rejects.toThrow();
        for (const invalid of [
          { type: "navigate", url: "https://example.com" },
          { type: "takeControl" },
          { type: "cdp", method: "Runtime.evaluate" },
          { type: "key", action: "down", key: "a", code: "KeyA", modifiers: 16 },
          { type: "wheel", x: Number.NaN, y: 0, deltaX: 0, deltaY: 1, modifiers: 0 },
          { type: "text", text: "a".repeat(10_001) },
        ]) {
          await expect(send(main, { ...session, input: invalid })).rejects.toThrow();
        }
        await start(main, session);
        await send(main, {
          ...session,
          webContentsId: 999,
          input: { ...input, method: "Page.reload", commands: ["copy"] },
        });
        await stop(main, session);
      });
      expect(mirror.start.mock.calls).toEqual([["tab", "session", frame]]);
      expect(mirror.send.mock.calls).toEqual([["tab", "session", input]]);
      expect(mirror.stop.mock.calls).toEqual([["tab", "session"]]);
    }),
  );

  it("预加载桥只把运行时标签和观看者确认码交给专用 IPC", async () => {
    vi.resetModules();
    vi.stubGlobal("document", { fullscreenElement: null, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    try {
      await import("../../preload.ts");
      const bridge = expose.mock.calls.find(([name]) => name === "desktopBridge")?.[1];
      const confirm = bridge!.preview.pictureInPicture.confirmViewer;
      expect(confirm).toBeTypeOf("function");
      const challenge = "404b4cd0-6bc9-46f3-a93c-36ee9bc787d8";
      await confirm!("runtime", challenge);
      expect(invoke).toHaveBeenLastCalledWith(
        IpcChannels.PREVIEW_PICTURE_IN_PICTURE_CONFIRM_VIEWER_CHANNEL,
        {
          tabId: "runtime",
          challenge,
        },
      );
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  effectIt.effect("观看者确认仅允许主窗口主帧和 UUID v4，忽略自报的目标及帧", () =>
    Effect.gen(function* () {
      const frame = {};
      const main = { sender: { id: 7 }, senderFrame: frame };
      const listeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const ipc = yield* DesktopIpc.DesktopIpc.pipe(
        Effect.provide(
          DesktopIpc.layer({
            removeHandler: (name) => void listeners.delete(name),
            handle: (name, listener) => void listeners.set(name, listener),
            removeAllListeners: vi.fn(),
            on: vi.fn(),
          }).pipe(
            Layer.provide(
              Layer.mock(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome({
                  webContents: { id: 7, mainFrame: frame },
                } as unknown as Electron.BrowserWindow),
              }),
            ),
          ),
        ),
      );
      const confirmViewer = vi.fn(() => Effect.void);
      const channel = IpcChannels.PREVIEW_PICTURE_IN_PICTURE_CONFIRM_VIEWER_CHANNEL;
      expect(PreviewIpc.methods.filter((method) => method.channel === channel)).toHaveLength(1);
      yield* ipc.handle(PreviewIpc.confirmViewer).pipe(
        Effect.provide(
          Layer.mock(PreviewManager.PreviewManager, {
            isBrowserPartition: () => false,
            confirmViewer,
          }),
        ),
      );
      const payload = { tabId: "runtime", challenge: "b2633c9d-49de-44c2-ab0d-b4a16f8745e8" };
      yield* Effect.promise(async () => {
        const confirm = listeners.get(channel)!;
        await expect(confirm({ ...main, sender: { id: 8 } }, payload)).rejects.toThrow();
        await expect(confirm({ ...main, senderFrame: {} }, payload)).rejects.toThrow();
        await expect(confirm({ sender: main.sender }, payload)).rejects.toThrow();
        await expect(confirm(main, { ...payload, tabId: " runtime " })).rejects.toThrow();
        await expect(
          confirm(main, { ...payload, challenge: " " + payload.challenge }),
        ).rejects.not.toThrow(payload.challenge);
        for (const challenge of [
          undefined,
          123,
          "",
          payload.challenge.replace("-44c2-", "-54c2-"),
          payload.challenge.replace("-ab0d-", "-cb0d-"),
        ]) {
          await expect(confirm(main, { ...payload, challenge })).rejects.toThrow();
        }
        await confirm(main, {
          ...payload,
          serverTab: { threadId: "other", tabId: "x" },
          senderFrame: {},
        });
      });
      expect(confirmViewer.mock.calls).toEqual([[payload.tabId, payload.challenge, frame]]);
    }),
  );

  const invokeCapture = (
    method: typeof PreviewIpc.startRecording | typeof PreviewIpc.captureScreenshot,
    manager: Partial<PreviewManager.PreviewManager["Service"]>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
        const ipc = DesktopIpc.make(
          {
            removeHandler: vi.fn(),
            handle: (_channel, registered) => {
              listener = registered;
            },
            removeAllListeners: vi.fn(),
            on: vi.fn(),
          },
          () => Effect.succeed(true),
        );
        yield* ipc.handle(method);
        return yield* Effect.promise(async () =>
          structuredClone(await listener!({ sender: { id: 7 } }, { tabId: "capture-tab" })),
        );
      }).pipe(
        Effect.provideService(
          PreviewManager.PreviewManager,
          manager as PreviewManager.PreviewManager["Service"],
        ),
        Effect.provideService(DesktopClientSettings.DesktopClientSettings, {
          get: Effect.succeedNone,
          set: () => Effect.void,
          getCachedSync: () => Option.none(),
        }),
      ),
    );

  effectIt.effect.each([
    {
      cause: new Error("Current display surface not available for capture"),
      reason: "capture-unavailable",
      guidance: ["target tab", "unlocked", "display is on", "window is restored"],
    },
    {
      cause: new Cause.TimeoutError(),
      reason: "capture-timeout",
      guidance: ["timed out during capture-page"],
    },
    {
      cause: new Error("Current display surface not available for capture: private page data"),
      reason: "capture-failed",
      guidance: ["Preview capture failed during capture-page"],
    },
  ])(
    "transports a safe $reason screenshot diagnostic through registered IPC",
    ({ cause, reason, guidance }) =>
      Effect.gen(function* () {
        const result = yield* invokeCapture(PreviewIpc.captureScreenshot, {
          captureScreenshot: (tabId) =>
            Effect.fail(
              new PreviewManager.PreviewOperationError({
                operation: "captureScreenshot.capturePage",
                tabId,
                artifactPath: "/private/capture.png",
                cause,
              }),
            ),
        });
        expect(result).toEqual({
          _tag: "PreviewCaptureFailure",
          reason,
          stage: "capture-page",
        });
        const failure = yield* decodeCaptureFailure(result);
        for (const phrase of guidance) expect(failure.message).toContain(phrase);
      }),
  );

  beforeEach(() => {
    fromPartition.mockClear();
  });

  it("derives distinct partition scopes when identifiers contain the delimiter", () => {
    const first = PreviewIpc.resolvePartitionScope("a", "b::c");
    const second = PreviewIpc.resolvePartitionScope("a::b", "c");

    expect(first).toEqual({ scope: '["a","b::c"]', persistent: true, namespace: "profile" });
    expect(second).toEqual({ scope: '["a::b","c"]', persistent: true, namespace: "profile" });
    expect(first.scope).not.toBe(second.scope);
  });

  it("keeps the legacy default partition scope and incognito persistence", () => {
    expect(PreviewIpc.resolvePartitionScope("environment::legacy", undefined)).toEqual({
      scope: "environment::legacy",
      persistent: true,
    });
    expect(
      PreviewIpc.resolvePartitionScope("environment::legacy", DEFAULT_BROWSER_PROFILE_ID),
    ).toEqual({ scope: "environment::legacy", persistent: true });
    expect(
      PreviewIpc.resolvePartitionScope("environment::legacy", INCOGNITO_BROWSER_PROFILE_ID),
    ).toEqual({
      scope: '["environment::legacy","incognito"]',
      persistent: false,
      namespace: "profile",
    });
  });
});
