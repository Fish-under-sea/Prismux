import * as NodeWorkerThreads from "node:worker_threads";
import type { InstalledPluginRecord } from "@prismux/protocol";
import type { PluginEntry } from "./entry.js";
import { PluginHostBridgePort } from "./hostBridge.js";
import {
  failure,
  type PluginIsolationOptions,
  type Registration,
  type Reply,
  type TimerKind,
  type ToHost,
  type ToWorker,
  type WorkerStart,
} from "./messages.js";
import type { CordisPluginContext } from "./types.js";
import { isVerifiedOfficial, resolveWorkerResourceLimits, workerOptions } from "./workerOptions.js";
import { cloneAndFreezeValue } from "./hookIsolation.js";

interface Lifecycle {
  disposed(): boolean;
  resourceCount(): number;
  timer(kind: TimerKind, cancel: () => Promise<void>): () => void;
  onFatal(error: Error): void;
}

function bounded(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error("插件超时参数必须为正整数毫秒");
  }
  return value;
}

export function isolationLimits(options: PluginIsolationOptions, officialId?: string) {
  const resourceLimits = resolveWorkerResourceLimits(options.resourceLimits);
  return {
    startup: bounded(options.startupTimeoutMs, 15_000),
    // Atoll 的交互式审批会等待用户回答。
    call: bounded(options.callTimeoutMs, officialId ? 150_000 : 30_000),
    // QQ 停服会等待其托管的客户端进程退出。
    dispose: bounded(options.disposeTimeoutMs, officialId === "qq" ? 20_000 : 3_000),
    heartbeat: bounded(options.heartbeatTimeoutMs, 10_000),
    resourceLimits,
  };
}

function restoreBinary(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    "__binaryResponse" in value &&
    value.__binaryResponse === true &&
    "body" in value &&
    value.body instanceof Uint8Array
  ) {
    return {
      ...value,
      body: Buffer.from(value.body.buffer, value.body.byteOffset, value.body.byteLength),
    };
  }
  return value;
}

interface Pending {
  settle(result: Reply): void;
}

// 每次挂载都有独立的 Worker、消息通道、回调表和超时预算。任何一次熔断均终止整代。
export class PluginRuntime {
  private readonly worker: NodeWorkerThreads.Worker;
  private readonly registrations: NodeWorkerThreads.MessagePort;
  private readonly signal: Int32Array<SharedArrayBuffer>;
  private readonly bridge: PluginHostBridgePort;
  private readonly lifecycle: Lifecycle;
  private readonly limits: ReturnType<typeof isolationLimits>;
  private readonly pending = new Map<number, Pending>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private lastPulse = performance.now();
  private disposeEnd?: number;
  private termination?: Promise<void>;
  private sequence = 0;
  private activeRequests = 0;
  private logCount = 0;

  constructor(
    entry: PluginEntry,
    record: InstalledPluginRecord,
    ctx: CordisPluginContext,
    options: PluginIsolationOptions,
    lifecycle: Lifecycle,
  ) {
    this.lifecycle = lifecycle;
    const official = isVerifiedOfficial(record);
    this.limits = isolationLimits(options, official ? record.manifest.id : undefined);
    this.bridge = new PluginHostBridgePort(ctx, official, {
      ...lifecycle,
      onFatal: (error) => this.trip(error),
      invoke: (callback, args, disposal) => this.invoke(callback, args, disposal),
    });
    const { port1, port2 } = new NodeWorkerThreads.MessageChannel();
    this.registrations = port1;
    const { manifest, distribution, realm, dataDir } = ctx;
    const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    this.signal = signal;
    const heartbeatMs = Math.max(10, Math.min(1_000, Math.floor(this.limits.heartbeat / 4)));
    const workerData: WorkerStart = {
      entry,
      official,
      context: { manifest, distribution, realm, dataDir },
      heartbeatMs,
      callTimeoutMs: this.limits.call,
      bridge: this.bridge.methods,
      registrations: port2,
      signal,
    };
    try {
      this.worker = new NodeWorkerThreads.Worker(new URL("./worker.js", import.meta.url), {
        ...workerOptions(entry, ctx, official, this.limits.resourceLimits),
        workerData,
        transferList: [port2],
      });
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
    this.worker.stdout.resume();
    this.worker.stderr.resume();
    port1.on("message", (operation: Registration) => {
      if (this.termination) return;
      try {
        port1.postMessage({ ok: true, value: this.bridge.register(operation) } satisfies Reply);
      } catch (error) {
        port1.postMessage(failure(error));
      } finally {
        Atomics.store(signal, 0, 1);
        Atomics.notify(signal, 0);
      }
    });
    this.worker.on("message", (message: ToHost) => {
      if (this.termination) return;
      switch (message.type) {
        case "fatal":
          this.trip(new Error(message.error));
          break;
        case "response":
          this.pending.get(message.id)?.settle(message.result);
          break;
        case "request":
          this.handleRequest(message);
          break;
        case "log":
          if (++this.logCount <= 100 && ["info", "warn", "error"].includes(message.level)) {
            try {
              const safeMeta =
                message.meta && typeof message.meta === "object" && !Array.isArray(message.meta)
                  ? (cloneAndFreezeValue(message.meta) as Record<string, unknown>)
                  : undefined;
              ctx.logger[message.level](String(message.message).slice(0, 4096), safeMeta);
            } catch (error) {
              this.trip(new Error(failure(error).error));
            }
          }
          break;
        case "pulse":
          this.logCount = 0;
          this.lastPulse = performance.now();
          if (message.status) this.bridge.updateStatus(message.status);
          break;
      }
    });
    this.worker.on("messageerror", () => this.trip(new Error("插件消息无法解码")));
    this.worker.on("error", (error) => this.trip(error));
    this.worker.on("exit", (code) => this.trip(new Error("插件 Worker 意外退出，退出码 " + code)));
    this.heartbeat = setInterval(() => {
      if (performance.now() - this.lastPulse > this.limits.heartbeat) {
        this.trip(new Error("插件心跳超时"));
      }
    }, heartbeatMs);
    this.heartbeat.unref();
  }

  ready(): Promise<unknown> {
    return this.waitFor(0, this.limits.startup);
  }

  private handleRequest(message: Extract<ToHost, { type: "request" }>): void {
    if (++this.activeRequests > 128) return this.trip(new Error("插件并发请求过多"));
    const respond = (result: Reply) => {
      this.activeRequests--;
      if (this.termination) return;
      try {
        this.send({ type: "response", id: message.id, result });
      } catch (error) {
        this.send({ type: "response", id: message.id, result: failure(error) });
      }
    };
    void this.bridge.request(message.request).then(
      (value) => respond({ ok: true, value }),
      (error) => respond(failure(error)),
    );
  }

  private send(message: ToWorker): void {
    this.worker.postMessage(message, []);
  }

  private waitFor(id: number, timeout: number, cleanup?: () => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.trip(new Error(id === 0 ? "插件启动超时" : "插件回调超时")),
        timeout,
      );
      this.pending.set(id, {
        settle: (result) => {
          clearTimeout(timer);
          cleanup?.();
          this.pending.delete(id);
          if (result.ok) resolve(restoreBinary(result.value));
          else reject(new Error(result.error));
        },
      });
    });
  }

  private async invoke(callback: number, args: unknown[], disposal = false): Promise<unknown> {
    if (this.termination && disposal) return;
    if (this.termination || (!disposal && this.lifecycle.disposed()))
      throw new Error("插件回调已失效");
    if (this.pending.size >= 256) throw new Error("插件并发回调过多");
    let timeout = this.limits.call;
    if (disposal) {
      this.disposeEnd ??= performance.now() + this.limits.dispose;
      timeout = Math.ceil(this.disposeEnd - performance.now());
      if (timeout <= 0) {
        const error = new Error("插件卸载超时");
        this.trip(error);
        throw error;
      }
    }
    const id = ++this.sequence;
    const meta = args[1];
    const signal =
      meta && typeof meta === "object" && "signal" in meta && meta.signal instanceof AbortSignal
        ? meta.signal
        : undefined;
    if (signal) args[1] = { ...Object(meta), signal: undefined };
    const onAbort = () => this.send({ type: "abort", id });
    signal?.addEventListener("abort", onAbort, { once: true });
    const response = this.waitFor(id, timeout, () => signal?.removeEventListener("abort", onAbort));
    try {
      this.send({ type: "invoke", id, callback, args, aborted: signal?.aborted });
    } catch (error) {
      this.pending.get(id)?.settle(failure(error));
    }
    return response;
  }

  private trip(error: Error): void {
    if (this.termination) return;
    // 清理异常在作用域回收时统一上抛，不能从 Worker 的事件监听器逸出。
    void this.close(error).catch(() => {});
    if (!this.lifecycle.disposed()) this.lifecycle.onFatal(error);
  }

  close(reason = new Error("插件运行时已关闭")): Promise<void> {
    if (this.termination) return this.termination;
    clearInterval(this.heartbeat);
    Atomics.store(this.signal, 0, 1);
    Atomics.notify(this.signal, 0);
    this.registrations.close();
    this.termination = this.worker.terminate().then(() => this.bridge.close());
    for (const call of this.pending.values()) call.settle(failure(reason));
    return this.termination;
  }
}
