import {
  type DesktopPreviewMirrorFrame,
  PreviewRenderedViewportSize,
  type PreviewStreamMouseButton,
  type PreviewStreamPageInput,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";

import { PREVIEW_MIRROR_FRAME_CHANNEL } from "../ipc/channels.ts";
import { sendPageCommand } from "./GuestInput.ts";

// 与页面脚本、站点图标及右键菜单的执行环境隔离，只读取浏览器实际的 CSS 视口。
const MIRROR_VIEWPORT_WORLD_ID = 1003;
const isViewport = Schema.is(PreviewRenderedViewportSize);

interface MirrorControl {
  readonly debugger: Electron.Debugger;
  readonly semaphore: Semaphore.Semaphore;
}

interface GuestMirrorSource {
  readonly tabId: string;
  readonly id: string;
  readonly guest: Electron.WebContents;
  readonly receiver: Electron.WebFrameMain;
  readonly control: MirrorControl;
  readonly ownsControl: () => boolean;
  readonly isCurrent: () => boolean;
}

/** 镜像仅持有本次注册的页面和发起主帧，不参与导航、调试器挂载或捕获调度。 */
function createGuestMirror(source: GuestMirrorSource) {
  const { tabId, id, guest, receiver, control } = source;
  const debuggee = control.debugger;
  const keys = new Map<string, { key: string; code: string }>();
  const buttons = new Map<PreviewStreamMouseButton, { x: number; y: number }>();
  let lastFrame: string | null = null;
  const lifetime = new AbortController();
  const active = () =>
    !lifetime.signal.aborted &&
    !guest.isDestroyed() &&
    !receiver.isDestroyed() &&
    source.ownsControl() &&
    source.isCurrent();

  const prepareFrame = async (fingerprint: string | null) => {
    if (!active()) return;
    // capturePage 的像素包含 DPR 和缩放。直接读 CSS 尺寸，避免重复除以缩放或猜测屏幕比例。
    const viewport: unknown = await guest.executeJavaScriptInIsolatedWorld(
      MIRROR_VIEWPORT_WORLD_ID,
      [{ code: "({ width: window.innerWidth, height: window.innerHeight })" }],
    );
    if (!active() || !isViewport(viewport)) return;
    const { width, height } = viewport;
    // 纯色页面缩放后像素可完全相同，仍须刷新输入坐标系。
    const key = fingerprint === null ? null : `${fingerprint}@${width}x${height}`;
    if (key !== null && lastFrame === key) return;
    return (encoded: Uint8Array) => {
      if (!active() || encoded.byteLength === 0) return;
      receiver.send(PREVIEW_MIRROR_FRAME_CHANNEL, {
        tabId,
        id,
        width,
        height,
        jpeg: new Uint8Array(encoded),
      } satisfies DesktopPreviewMirrorFrame);
      lastFrame = key;
    };
  };

  const dispatch = async (input: PreviewStreamPageInput, signal: AbortSignal) => {
    const check = () => {
      if (signal.aborted || !active()) throw new Error("镜像会话已失效");
    };
    check();
    const send = (
      method: "Input.dispatchMouseEvent" | "Input.dispatchKeyEvent" | "Input.insertText",
      params: Record<string, unknown>,
      track?: () => void,
    ) =>
      sendPageCommand(guest, debuggee, method, params, undefined, {
        signal: AbortSignal.any([signal, lifetime.signal]),
        beforeDispatch: () => {
          check();
          // 仅在真正提交给 Chromium 时登记，跨进程等待期间取消的按下事件无需补发释放。
          track?.();
        },
      });
    switch (input.type) {
      case "mouse": {
        const { action, x, y, button, clickCount, modifiers } = input;
        await send(
          "Input.dispatchMouseEvent",
          {
            type:
              action === "down" ? "mousePressed" : action === "up" ? "mouseReleased" : "mouseMoved",
            x,
            y,
            button,
            buttons: input.buttons,
            clickCount,
            modifiers,
          },
          () => {
            if (button !== "none" && action === "down") buttons.set(button, { x, y });
            if (action === "up") buttons.delete(button);
            if (action === "move") {
              for (const held of buttons.keys()) buttons.set(held, { x, y });
            }
          },
        );
        return;
      }
      case "wheel": {
        const { x, y, deltaX, deltaY, modifiers } = input;
        await send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX,
          deltaY,
          modifiers,
        });
        return;
      }
      case "key": {
        const { key, code, modifiers } = input;
        if (input.action === "up") {
          await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers }, () => {
            keys.delete(code || key);
          });
          return;
        }
        const text = modifiers & 6 ? undefined : input.text;
        await send(
          "Input.dispatchKeyEvent",
          {
            type: text ? "keyDown" : "rawKeyDown",
            key,
            code,
            modifiers,
            ...(text ? { text, unmodifiedText: text } : {}),
            windowsVirtualKeyCode:
              input.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
          },
          () => keys.set(code || key, { key, code }),
        );
        return;
      }
      case "text":
        await send("Input.insertText", { text: input.text });
        return;
    }
  };

  const release = async (signal: AbortSignal) => {
    lifetime.abort();
    if (guest.isDestroyed() || !source.ownsControl()) {
      keys.clear();
      buttons.clear();
      return;
    }
    const check = () => {
      if (signal.aborted || guest.isDestroyed() || !source.ownsControl())
        throw new Error("镜像页面已关闭");
    };
    const pending = [
      ...Array.from(keys.values(), ({ key, code }) =>
        sendPageCommand(
          guest,
          debuggee,
          "Input.dispatchKeyEvent",
          { type: "keyUp", key, code },
          undefined,
          { signal, beforeDispatch: check },
        ),
      ),
      ...Array.from(buttons, ([button, point]) =>
        sendPageCommand(
          guest,
          debuggee,
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            button,
            ...point,
            buttons: 0,
            clickCount: 1,
          },
          undefined,
          { signal, beforeDispatch: check },
        ),
      ),
    ];
    keys.clear();
    buttons.clear();
    await Promise.allSettled(pending);
  };

  return { id, guest, active, prepareFrame, dispatch, release, semaphore: control.semaphore };
}

type GuestMirror = ReturnType<typeof createGuestMirror>;

interface MirrorRuntime<E> {
  readonly timeoutMs: number;
  readonly withTabLifecycleLock: <A, F>(
    tabId: string,
    effect: Effect.Effect<A, F>,
  ) => Effect.Effect<A, F>;
  readonly registeredGuest: (tabId: string) => Electron.WebContents | undefined;
  readonly ensureControl: (guest: Electron.WebContents) => Effect.Effect<MirrorControl, E>;
  readonly currentControl: (guest: Electron.WebContents) => MirrorControl | undefined;
  readonly startCapture: (tabId: string) => Effect.Effect<void, E>;
  readonly stopCapture: (tabId: string) => Effect.Effect<void>;
  readonly setCapturing: (tabId: string, capturing: boolean) => Effect.Effect<void>;
  readonly failure: (tabId: string, cause?: unknown) => E;
}

/** 标签的生命周期锁串行处理注册、替换和关闭。输入另用已有调试会话的锁，卡住时仍可关闭。 */
export function makeGuestMirrors<E>(runtime: MirrorRuntime<E>) {
  const sessions = new Map<string, GuestMirror>();
  const release = (mirror: GuestMirror) =>
    Effect.promise((signal) => mirror.release(signal)).pipe(
      Effect.timeoutOption(runtime.timeoutMs),
      Effect.asVoid,
    );

  const stopUnlocked = Effect.fnUntraced(function* (tabId: string, id?: string) {
    const mirror = sessions.get(tabId);
    if (!mirror || (id !== undefined && mirror.id !== id)) return;
    sessions.delete(tabId);
    // 会话已从表中移除，后续 stop 无法再补做回收。即使发起者退出也要归还捕获并更新状态。
    yield* Effect.all(
      [
        release(mirror),
        runtime.stopCapture(tabId),
        runtime.setCapturing(tabId, false).pipe(Effect.timeoutOption(runtime.timeoutMs)),
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.uninterruptible);
  });

  const stop = (tabId: string, id: string) =>
    runtime.withTabLifecycleLock(tabId, stopUnlocked(tabId, id));
  const stopAll = Effect.fnUntraced(function* () {
    yield* Effect.forEach([...sessions], ([tabId, mirror]) => stop(tabId, mirror.id), {
      concurrency: "unbounded",
      discard: true,
    });
  });

  const start = Effect.fn("GuestMirror.start")(function* (
    tabId: string,
    id: string,
    senderFrame: unknown,
  ) {
    const guest = runtime.registeredGuest(tabId);
    const receiver = guest?.hostWebContents?.mainFrame;
    if (!guest || !receiver || receiver !== senderFrame)
      return yield* Effect.fail(runtime.failure(tabId));
    const registered = () =>
      runtime.registeredGuest(tabId) === guest && guest.hostWebContents?.mainFrame === receiver;
    yield* runtime.withTabLifecycleLock(
      tabId,
      Effect.gen(function* () {
        if (!registered()) return yield* Effect.fail(runtime.failure(tabId));
        const previous = sessions.get(tabId);
        if (previous?.id === id && previous.active()) return;
        const control = yield* runtime.ensureControl(guest);
        const mirror: GuestMirror = createGuestMirror({
          tabId,
          id,
          guest,
          receiver,
          control,
          ownsControl: () => runtime.currentControl(guest) === control,
          isCurrent: () => sessions.get(tabId) === mirror && registered(),
        });
        if (!registered()) return yield* Effect.fail(runtime.failure(tabId));
        // 拿到捕获后必须能找到对应的会话。外部取消或发布状态失败时按本次编号回收。
        yield* Effect.gen(function* () {
          yield* runtime.startCapture(tabId);
          if (previous) yield* release(previous);
          sessions.set(tabId, mirror);
        }).pipe(
          Effect.uninterruptible,
          Effect.andThen(
            Effect.suspend(() => {
              if (!mirror.active()) return Effect.fail(runtime.failure(tabId));
              return previous ? Effect.void : runtime.setCapturing(tabId, true);
            }),
          ),
          Effect.onError(() => stopUnlocked(tabId, id)),
        );
      }),
    );
  });

  const send = Effect.fn("GuestMirror.send")(function* (
    tabId: string,
    id: string,
    input: PreviewStreamPageInput,
  ) {
    const mirror = sessions.get(tabId);
    if (!mirror || mirror.id !== id) return yield* Effect.fail(runtime.failure(tabId));
    if (!mirror.active()) {
      yield* stop(tabId, id);
      return yield* Effect.fail(runtime.failure(tabId));
    }
    yield* Effect.tryPromise({
      try: (signal) => mirror.dispatch(input, signal),
      catch: (cause) => runtime.failure(tabId, cause),
    }).pipe(
      mirror.semaphore.withPermit,
      Effect.timeoutOrElse({
        duration: runtime.timeoutMs,
        orElse: () => Effect.fail(runtime.failure(tabId, new Error("镜像输入超时"))),
      }),
    );
  });

  return { get: (tabId: string) => sessions.get(tabId), start, send, stop, stopAll, stopUnlocked };
}

export type GuestMirrors<E> = ReturnType<typeof makeGuestMirrors<E>>;
