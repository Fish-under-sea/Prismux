import type * as NodeWorkerThreads from "node:worker_threads";
import type {
  DeclarativeAtomValue,
  DeclarativeUiNode,
  DeclarativeUiPanelSpec,
  LifecycleHookEvent,
  MemoryQueryRequest,
  PluginHostBridge,
  PluginLogger,
  PluginQqOutboundHandlers,
} from "@prismux/protocol";
import type { PluginEntry } from "./entry.js";
import type { CordisPluginContext } from "./types.js";

export interface PluginResourceLimits {
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  readonly stackSizeMb?: number;
}

export interface PluginIsolationOptions {
  /** 包括模块导入和 apply 在内的启动时限。 */
  startupTimeoutMs?: number;
  /** 单次路由、Hook 或面板回调的时限。 */
  callTimeoutMs?: number;
  /** 所有卸载回调共用的总时限。 */
  disposeTimeoutMs?: number;
  /** 无正在等待的调用时也能发现阻塞的后台任务。 */
  heartbeatTimeoutMs?: number;
  /** 可选 Worker 内存与栈上限，默认 128 MiB / 16 MiB / 4 MiB。 */
  resourceLimits?: PluginResourceLimits;
}

export type QqStatus = ReturnType<NonNullable<PluginQqOutboundHandlers["getStatus"]>>;
export type QqHandlers = Partial<
  Record<Exclude<keyof PluginQqOutboundHandlers, "getStatus">, number>
>;
export type HostMethod = "askChief" | "getQqGroupCompliance" | "dispatchThread";
export type BridgeMethod = HostMethod | "queryMemory" | "registerQqOutboundHandlers";
export type TimerKind = "interval" | "timeout" | "custom";

export interface WorkerStart {
  context: Pick<CordisPluginContext, "manifest" | "distribution" | "realm" | "dataDir">;
  entry: PluginEntry;
  official: boolean;
  bridge: BridgeMethod[];
  heartbeatMs: number;
  callTimeoutMs: number;
  registrations: NodeWorkerThreads.MessagePort;
  signal: Int32Array<SharedArrayBuffer>;
}

// 可同步返回句柄的操作单独走注册端口。只有 Worker 等待响应，宿主事件循环永远不等待锁。
export type Registration =
  | { op: "route"; method: "GET" | "POST" | "PUT" | "DELETE"; path: string; callback: number }
  | { op: "hook"; event: LifecycleHookEvent; callback: number }
  | { op: "effect"; callback: number }
  | { op: "timer"; kind: TimerKind; callback: number }
  | { op: "timerDone"; callback: number }
  | { op: "panel"; id: string; definition: { title: string; component?: unknown } }
  | { op: "style"; id: string; css: string }
  | {
      op: "declarative";
      id: string;
      spec: DeclarativeUiPanelSpec;
      action?: number;
      change?: number;
    }
  | { op: "getAtom"; id: string; key: string }
  | { op: "setAtom"; id: string; key: string; value: DeclarativeAtomValue }
  | { op: "getAtoms"; id: string }
  | { op: "updateTree"; id: string; root: DeclarativeUiNode }
  | { op: "subscribe"; id: string; key: string; callback: number }
  | { op: "unsubscribe"; callback: number }
  | { op: "outbound"; handlers: QqHandlers; status?: QqStatus }
  | { op: "unregisterOutbound" };

export type HostRequest =
  | { op: "get" | "delete"; key: string }
  | { op: "set"; key: string; value: string }
  | { op: "queryMemory"; request: MemoryQueryRequest }
  | {
      [K in HostMethod]: { op: K; args: Parameters<NonNullable<PluginHostBridge[K]>> };
    }[HostMethod];

export type Reply = { ok: true; value?: unknown } | { ok: false; error: string };

export type ToHost =
  | { type: "fatal"; error: string }
  | { type: "response"; id: number; result: Reply }
  | { type: "request"; id: number; request: HostRequest }
  | { type: "log"; level: keyof PluginLogger; message: string; meta?: Record<string, unknown> }
  | { type: "pulse"; status?: QqStatus };

export type ToWorker =
  | { type: "invoke"; id: number; callback: number; args: unknown[]; aborted?: boolean }
  | { type: "abort"; id: number }
  | { type: "response"; id: number; result: Reply };

export function failure(error: unknown): Extract<Reply, { ok: false }> {
  try {
    return {
      ok: false,
      error: String(error instanceof Error ? error.message : error).slice(0, 4096),
    };
  } catch {
    return { ok: false, error: "插件错误无法序列化" };
  }
}
