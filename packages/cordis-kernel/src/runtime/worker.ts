import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import type { PluginHostBridge, PluginQqOutboundHandlers } from "@prismux/protocol";
import {
  failure,
  type HostRequest,
  type Registration,
  type Reply,
  type ToHost,
  type ToWorker,
  type WorkerStart,
} from "./messages.js";
import type { CordisPluginContext, CordisPluginModule } from "./types.js";
import { installWorkerPolicy } from "./workerPolicy.js";

if (!NodeWorkerThreads.parentPort) throw new Error("插件运行时需要独立 Worker");
// 在执行任何插件模块前固化宿主机原语引用，防止恶意插件覆写全局定时器绕过超时/心跳守卫。
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
const NativeAbortController = globalThis.AbortController;

const start: WorkerStart = NodeWorkerThreads.workerData;
const { registrations, signal } = start;
const send: (message: ToHost) => void = NodeWorkerThreads.parentPort.postMessage.bind(
  NodeWorkerThreads.parentPort,
);
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
const callbacks = new Map<number, (...args: unknown[]) => unknown>();
const aborts = new Map<number, AbortController>();
let status: PluginQqOutboundHandlers["getStatus"];
let sequence = 0;
let timerCalls = 0;
let logCount = 0;

function log(level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) {
  if (++logCount <= 100)
    send({ type: "log", level, message: String(message).slice(0, 4096), meta });
}

// 心跳只能发现事件循环阻塞，异步定时回调还需单独限制并发和等待时间。
async function runTimer(fn: () => void): Promise<void> {
  if (++timerCalls > 128) return send({ type: "fatal", error: "插件并发定时回调过多" });
  const timeout = nativeSetTimeout(
    () => send({ type: "fatal", error: "插件定时回调超时" }),
    start.callTimeoutMs,
  );
  try {
    await fn();
  } catch (error) {
    send({ type: "fatal", error: failure(error).error });
  } finally {
    nativeClearTimeout(timeout);
    timerCalls--;
  }
}

function remember(callback: unknown): number {
  if (typeof callback !== "function") throw new Error("插件回调必须是函数");
  const id = ++sequence;
  callbacks.set(id, (...args) => callback(...args));
  return id;
}

function register<T = void>(operation: Registration): T {
  Atomics.store(signal, 0, 0);
  registrations.postMessage(operation, []);
  if (Atomics.wait(signal, 0, 0, 15_000) === "timed-out") throw new Error("插件注册超时");
  const reply: Reply | undefined = NodeWorkerThreads.receiveMessageOnPort(registrations)?.message;
  if (!reply) throw new Error("插件注册通道已关闭");
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

async function request<T>(request: HostRequest): Promise<T> {
  if (pending.size >= 128) throw new Error("插件宿主请求过多");
  const id = ++sequence;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as T), reject });
    try {
      send({ type: "request", id, request });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

function bridge(): PluginHostBridge {
  const features = new Set(start.bridge);
  return {
    ...(features.has("queryMemory") && {
      queryMemory: (input) => request({ op: "queryMemory", request: input }),
    }),
    ...(features.has("getQqGroupCompliance") && {
      getQqGroupCompliance: () => request({ op: "getQqGroupCompliance", args: [] }),
    }),
    ...(features.has("askChief") && {
      askChief: (input) => request({ op: "askChief", args: [input] }),
    }),
    ...(features.has("dispatchThread") && {
      dispatchThread: (input) => request({ op: "dispatchThread", args: [input] }),
    }),
    ...(features.has("registerQqOutboundHandlers") && {
      registerQqOutboundHandlers(handlers) {
        const ids = {
          sendPrivateMessage: remember(handlers.sendPrivateMessage),
          sendGroupAnnouncement: remember(handlers.sendGroupAnnouncement),
          sendGroupMessage: handlers.sendGroupMessage && remember(handlers.sendGroupMessage),
          executeNativeAction:
            handlers.executeNativeAction && remember(handlers.executeNativeAction),
        };
        register({ op: "outbound", handlers: ids, status: handlers.getStatus?.() });
        status = handlers.getStatus;
        return () => {
          register({ op: "unregisterOutbound" });
          status = undefined;
          for (const id of Object.values(ids)) if (id !== undefined) callbacks.delete(id);
        };
      },
    }),
  };
}

function createContext(): CordisPluginContext {
  return {
    ...start.context,
    ...(start.bridge.length ? { host: bridge() } : {}),
    credentials: {
      get: (key) => request({ op: "get", key }),
      set: (key, value) => request({ op: "set", key, value }),
      delete: (key) => request({ op: "delete", key }),
    },
    logger: {
      info: (message, meta) => log("info", message, meta),
      warn: (message, meta) => log("warn", message, meta),
      error: (message, meta) => log("error", message, meta),
    },
    effect: (fn) => register({ op: "effect", callback: remember(fn) }),
    onHook: (event, fn) => register({ op: "hook", event, callback: remember(fn) }),
    registerRoute: (method, path, fn) =>
      register({ op: "route", method, path, callback: remember(fn) }),
    registerPanel: (id, definition) => register({ op: "panel", id, definition }),
    registerStyle: (id, css) => register({ op: "style", id, css }),
    registerDeclarativePanel(id, spec, handlers) {
      register({
        op: "declarative",
        id,
        spec,
        action: handlers?.onAction && remember(handlers.onAction),
        change: handlers?.onAtomChange && remember(handlers.onAtomChange),
      });
      return {
        panelId: id,
        getAtom: (key) => register({ op: "getAtom", id, key }),
        getAtoms: () => register({ op: "getAtoms", id }),
        setAtom: (key, value) => register({ op: "setAtom", id, key, value }),
        updateTree: (root) => register({ op: "updateTree", id, root }),
        subscribeAtom(key, fn) {
          const callback = remember(fn);
          register({ op: "subscribe", id, key, callback });
          return () => {
            if (callbacks.delete(callback)) register({ op: "unsubscribe", callback });
          };
        },
      };
    },
    setInterval(fn, delay) {
      const handle = nativeSetInterval(() => void runTimer(fn), delay);
      const callback = remember(() => nativeClearInterval(handle));
      try {
        register({ op: "timer", kind: "interval", callback });
      } catch (error) {
        nativeClearInterval(handle);
        callbacks.delete(callback);
        throw error;
      }
      return handle;
    },
    setTimeout(fn, delay) {
      const handle = nativeSetTimeout(() => {
        callbacks.delete(callback);
        register({ op: "timerDone", callback });
        void runTimer(fn);
      }, delay);
      const callback = remember(() => nativeClearTimeout(handle));
      try {
        register({ op: "timer", kind: "timeout", callback });
      } catch (error) {
        nativeClearTimeout(handle);
        callbacks.delete(callback);
        throw error;
      }
      return handle;
    },
    registerTimer: (fn, kind = "custom") => register({ op: "timer", kind, callback: remember(fn) }),
  };
}

function pulse(): void {
  logCount = 0;
  send({ type: "pulse", status: status?.() });
}

async function invoke(message: Extract<ToWorker, { type: "invoke" }>): Promise<void> {
  const { id, callback, args, aborted } = message;
  try {
    if (aborted !== undefined) {
      const controller = new NativeAbortController();
      aborts.set(id, controller);
      if (aborted) controller.abort();
      args[1] = { ...Object(args[1]), signal: controller.signal };
    }
    const fn = callbacks.get(callback);
    if (!fn) throw new Error("插件回调已失效");
    const value = await fn(...args);
    if (status) pulse();
    send({ type: "response", id, result: { ok: true, value } });
  } catch (error) {
    send({ type: "response", id, result: failure(error) });
  } finally {
    aborts.delete(id);
  }
}

NodeWorkerThreads.parentPort.on("message", (message: ToWorker) => {
  if (message.type === "invoke") return void invoke(message);
  if (message.type === "abort") return aborts.get(message.id)?.abort();
  const call = pending.get(message.id);
  pending.delete(message.id);
  if (message.result.ok) call?.resolve(message.result.value);
  else call?.reject(new Error(message.result.error));
});

async function mount(): Promise<void> {
  installWorkerPolicy(start);
  nativeSetInterval(pulse, start.heartbeatMs).unref();
  const loaded = (await import(NodeURL.pathToFileURL(start.entry.file).href)) as {
    default?: CordisPluginModule;
  } & Partial<CordisPluginModule>;
  const plugin =
    typeof loaded.default === "object" && typeof loaded.default?.apply === "function"
      ? loaded.default
      : loaded;
  if (typeof plugin.apply !== "function") throw new Error("插件入口缺少 apply(ctx)");
  if (plugin.manifest !== undefined && plugin.manifest?.id !== start.context.manifest.id) {
    throw new Error("插件入口与安装记录的 ID 不一致");
  }
  // 部分官方插件会返回不可克隆的运行时实例。只转发 apply 的成败。
  await plugin.apply(createContext());
}

void mount().then(
  () => send({ type: "response", id: 0, result: { ok: true } }),
  (error) => send({ type: "response", id: 0, result: failure(error) }),
);
