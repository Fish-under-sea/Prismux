import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

vi.mock("@effect/platform-node/NodeStream", () => ({ fromReadable: vi.fn() }));
vi.mock("node:net", () => ({
  Socket: class {
    destroy() {}
  },
}));

const viewerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "desktop-browser-channel-",
}).pipe(Layer.provide(NodeServices.layer));
const viewerChannel = DesktopBrowserChannel.layer.pipe(
  Layer.updateService(ServerConfig.ServerConfig, (config) => ({
    ...config,
    desktopBrowserFd: 41,
    desktopBrowserControlFd: 42,
  })),
  Layer.provide(viewerConfig),
);

it.effect("观看者确认仅转发当前附加标签的 UUID v4，忽略未附加、错位和已脱离事件", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      expect(channel.confirmedViewers).toBeDefined();
      const reports = yield* channel.confirmedViewers!.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const first = {
        type: "confirmViewer",
        ...key,
        challenge: "e966330d-08fa-4039-b8bd-72ecfbb295a1",
      };
      const second = { ...first, challenge: "8949dcc1-fc9b-463d-8e83-dc98fb3f6804" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      yield* send(second);
      yield* send({ type: "attached", ...key });
      yield* send({ ...first, threadId: "thread-2" });
      yield* send({ ...first, tabId: "tab-2" });
      // 两个不同的标签能拼成同一个分隔字符串，确认时仍须逐项匹配。
      yield* send({ type: "attached", threadId: "t\u0000a", tabId: "b" });
      yield* send({ ...first, threadId: "t", tabId: "a\u0000b" });
      yield* send({ ...first, challenge: "e966330d-08fa-5039-b8bd-72ecfbb295a1" });
      yield* send({ ...first, challenge: "invalid" });
      yield* send(first);
      yield* send({ type: "detached", ...key });
      yield* send(first);
      yield* send({ type: "attached", ...key });
      yield* send(second);
      expect(yield* Fiber.join(reports)).toEqual([first, second]);
    }).pipe(Effect.provide(viewerChannel));
  }),
);

it.effect("未连接原生宿主时观看者确认流为空", () =>
  Effect.gen(function* () {
    const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
    expect(channel.confirmedViewers).toBeDefined();
    expect(yield* Stream.runCollect(channel.confirmedViewers!)).toEqual([]);
  }).pipe(Effect.provide(DesktopBrowserChannel.layer.pipe(Layer.provide(viewerConfig)))),
);

it.effect("观看者确认行损坏时日志只保留错误类别，不携带含确认码的解析异常", () => {
  const malformed =
    '{"type":"confirmViewer","threadId":"t","tabId":"s","challenge":facd734a-cc75-4ae1-9b9d-b6670c36cf18}\n';
  vi.mocked(NodeStream.fromReadable).mockReturnValue(
    Stream.make(new TextEncoder().encode(malformed)),
  );
  const warnings: unknown[] = [];
  const logger = Logger.make(({ message }) => {
    if (Array.isArray(message) && message[0] === "desktop browser channel stopped") {
      warnings.push(message[1]);
    }
  });
  return Effect.gen(function* () {
    yield* DesktopBrowserChannel.DesktopBrowserChannel;
    yield* TestClock.adjust(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toHaveProperty("cause");
    expect(warnings[0]).toEqual({ reason: "InvalidJson" });
  }).pipe(
    Effect.provide(
      viewerChannel.pipe(Layer.provide(Logger.layer([logger], { mergeWithExisting: false }))),
    ),
  );
});

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      // 未知可见性需要保护标签免遭回收，不能据此认定展示布局已经就绪。
      const initial = yield* channel
        .awaitShown(key, "5 seconds", "first")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);
      expect(initial.pollUnsafe()).toBeUndefined();
      yield* send({ type: "shown", ...key, shown: false, revealRequestId: "first" });
      expect(yield* Fiber.join(initial)).toBe(false);

      // 不同标签或上一轮的「保持隐藏」均不能完成本轮展示。
      const checked = yield* channel
        .awaitShown(key, "5 seconds", "reveal-b")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* send({ type: "shown", ...key, shown: false, revealRequestId: "reveal-a" });
      yield* send({
        type: "shown",
        ...key,
        tabId: "other",
        shown: false,
        revealRequestId: "reveal-b",
      });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-2" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-2" }, "5 seconds");
      expect(checked.pollUnsafe()).toBeUndefined();
      yield* send({ type: "shown", ...key, shown: false, revealRequestId: "reveal-b" });
      expect(yield* Fiber.join(checked)).toBe(false);
      expect(yield* channel.awaitShown(key, "5 seconds", "reveal-b")).toBe(false);

      // 旧客户端没有请求编号，真实未展示时按调用方给出的预算退出。
      const legacy = yield* channel
        .awaitShown(key, 250, "reveal-c")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(249);
      expect(legacy.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(legacy)).toBe(false);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
    }).pipe(
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.live("closes a tab's relay connection when the desktop detaches the tab", () =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
      const key = { threadId: "thread-1", tabId: "tab-1" };
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));

      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      const url = yield* channel.endpoint(key);
      const socket = new WebSocket(url);
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve()),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => socket.addEventListener("open", () => resolve())),
      );

      // Playwright waits on this socket for CDP replies; it must learn the tab is gone.
      yield* send({ type: "detached", ...key });
      yield* Effect.promise(() => closed).pipe(Effect.timeout("2 seconds"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        DesktopBrowserChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopBrowserFd: 41, desktopBrowserControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-browser-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
