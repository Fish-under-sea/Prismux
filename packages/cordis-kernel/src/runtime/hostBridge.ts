import {
  formatQqGroupNamespace,
  formatQqGroupScope,
  isStrictQqGroupScope,
  LIFECYCLE_HOOK_EVENTS,
  parseQqGroupScope,
  type HookExecutionResult,
  type PluginQqOutboundHandlers,
} from "@prismux/protocol";
import type { BridgeMethod, HostRequest, QqStatus, Registration, TimerKind } from "./messages.js";
import type { CordisPluginContext, DeclarativePanelHandle } from "./types.js";

interface Callbacks {
  invoke(id: number, args: unknown[], disposal?: boolean): Promise<unknown>;
  onFatal(error: Error): void;
  timer(kind: TimerKind, cancel: () => Promise<void>): () => void;
  disposed(): boolean;
  resourceCount(): number;
}

function verifyHookResult(value: unknown, canIntercept: boolean): HookExecutionResult | undefined {
  if (value === undefined) return;
  if (
    !value ||
    typeof value !== "object" ||
    !("decision" in value) ||
    !["allow", "block", "modify"].includes(String(value.decision)) ||
    !("exitCode" in value) ||
    !Number.isSafeInteger(value.exitCode)
  ) {
    throw new Error("插件返回了无效的 Hook 结果");
  }
  if (!canIntercept) {
    if (value.decision !== "allow" || value.exitCode !== 0 || "modifiedInput" in value) {
      throw new Error("插件没有拦截 Hook 的权限");
    }
    return { decision: "allow", exitCode: 0 };
  }
  return value as HookExecutionResult;
}

// 只有宿主保存凭据句柄、面板句柄及实际的 Daemon 能力。每个实例只绑定一代挂载。
export class PluginHostBridgePort {
  private readonly context: CordisPluginContext;
  private readonly callbacks: Callbacks;
  private readonly permissions: Set<string>;
  private readonly panels = new Map<string, DeclarativePanelHandle>();
  private readonly subscriptions = new Map<number, () => void>();
  private readonly timers = new Map<number, () => void>();
  private unregisterOutbound?: () => void;
  private status?: QqStatus;
  readonly methods: BridgeMethod[] = [];

  constructor(context: CordisPluginContext, official: boolean, callbacks: Callbacks) {
    this.context = context;
    this.callbacks = callbacks;
    this.permissions = new Set(context.manifest.permissions);
    if (context.host?.queryMemory && this.permissions.has("memory:social-qq")) {
      this.methods.push("queryMemory");
    }
    if (official && context.manifest.id === "qq") {
      for (const name of [
        "askChief",
        "getQqGroupCompliance",
        "dispatchThread",
        "registerQqOutboundHandlers",
      ] as const) {
        if (context.host?.[name]) this.methods.push(name);
      }
    }
  }

  private requireBridge(name: BridgeMethod): void {
    if (this.callbacks.disposed() || !this.methods.includes(name)) {
      throw new Error("插件无权调用宿主接口 " + name);
    }
  }

  private assertPermission(name: string): void {
    if (!this.permissions.has(name)) throw new Error("插件缺少权限 " + name);
  }

  async request(request: HostRequest): Promise<unknown> {
    const { credentials, host } = this.context;
    switch (request.op) {
      case "get":
      case "set":
      case "delete": {
        if (typeof request.key !== "string" || request.key.length > 256)
          throw new Error("凭据键无效");
        if (request.op === "set") {
          if (typeof request.value !== "string") throw new Error("凭据值无效");
          return credentials.set(request.key, request.value);
        }
        return credentials[request.op](request.key);
      }
      case "queryMemory": {
        this.requireBridge(request.op);
        const { callerScope, query, kinds, limit, mode } = request.request;
        const group =
          typeof callerScope === "string" && isStrictQqGroupScope(callerScope)
            ? parseQqGroupScope(callerScope)
            : null;
        if (!group) throw new Error("插件没有访问该记忆空间的权限");
        return host!.queryMemory!({
          callerScope: formatQqGroupScope(group),
          namespaces: [formatQqGroupNamespace(group)],
          query,
          kinds,
          limit,
          mode,
        });
      }
      case "askChief":
        this.requireBridge(request.op);
        return host!.askChief!(...request.args);
      case "getQqGroupCompliance":
        this.requireBridge(request.op);
        return host!.getQqGroupCompliance!();
      case "dispatchThread":
        this.requireBridge(request.op);
        return host!.dispatchThread!(...request.args);
      default:
        throw new Error("未知插件宿主请求");
    }
  }

  updateStatus(status: QqStatus): void {
    if (this.unregisterOutbound) this.status = status;
  }

  close(): void {
    const cleanup = this.unregisterOutbound;
    this.unregisterOutbound = undefined;
    this.status = undefined;
    this.panels.clear();
    this.subscriptions.clear();
    this.timers.clear();
    cleanup?.();
  }

  private registerOutbound({ handlers, status }: Extract<Registration, { op: "outbound" }>): void {
    this.requireBridge("registerQqOutboundHandlers");
    if (this.unregisterOutbound) throw new Error("重复注册 QQ 消息处理器");
    const invoke = <T>(id: number, args: unknown[]) =>
      this.callbacks.invoke(id, args) as Promise<T>;
    const bridge: PluginQqOutboundHandlers = {
      sendPrivateMessage: (...args) => invoke(handlers.sendPrivateMessage!, args),
      sendGroupAnnouncement: (...args) => invoke(handlers.sendGroupAnnouncement!, args),
      ...(handlers.sendGroupMessage && {
        sendGroupMessage: (...args) => invoke(handlers.sendGroupMessage!, args),
      }),
      ...(handlers.executeNativeAction && {
        executeNativeAction: (...args) => invoke(handlers.executeNativeAction!, args),
      }),
      ...(status && {
        getStatus: () => this.status ?? { connected: false, authorizedGroupCount: 0 },
      }),
    };
    this.status = status;
    this.unregisterOutbound = this.context.host!.registerQqOutboundHandlers!(bridge);
  }

  private panel(id: string): DeclarativePanelHandle {
    const handle = this.panels.get(id);
    if (!handle) throw new Error("插件面板未注册");
    return handle;
  }

  register(input: Registration): unknown {
    const ctx = this.context;
    const { invoke, disposed } = this.callbacks;
    if (disposed() && !["timerDone", "unsubscribe", "unregisterOutbound"].includes(input.op)) {
      throw new Error("插件已卸载");
    }
    if (
      ["route", "hook", "panel", "style", "declarative", "effect", "subscribe", "timer"].includes(
        input.op,
      ) &&
      this.callbacks.resourceCount() >= 4096
    )
      throw new Error("插件资源注册数量超过上限");
    switch (input.op) {
      case "route": {
        const { method, path, callback } = input;
        const prefix = "/plugins/" + ctx.manifest.id + "/";
        if (
          !["GET", "POST", "PUT", "DELETE"].includes(method) ||
          typeof path !== "string" ||
          path.length > 512 ||
          !path.startsWith(prefix) ||
          !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path.slice(prefix.length)) ||
          path.split("/").some((part) => part === "." || part === "..")
        ) {
          throw new Error("插件路由越过自身命名空间");
        }
        return ctx.registerRoute!(method, path, (...args: unknown[]) => {
          const result = invoke(callback, args);
          // Daemon 同步探测 QQ 状态时会丢弃异步结果。保留返回值给正常调用者。
          if (method === "GET" && path === "/plugins/qq/status") void result.catch(() => {});
          return result;
        });
      }
      case "hook": {
        const intercept = this.permissions.has("hooks:intercept");
        if (!intercept) this.assertPermission("hooks:subscribe");
        if (!LIFECYCLE_HOOK_EVENTS.includes(input.event)) throw new Error("未知生命周期 Hook");
        return ctx.onHook!(input.event, async (context) =>
          verifyHookResult(await invoke(input.callback, [context]), intercept),
        );
      }
      case "effect":
        return ctx.effect(async (reason) => {
          await invoke(input.callback, [reason], true);
        });
      case "timer": {
        const finish = this.callbacks.timer(input.kind, async () => {
          this.timers.delete(input.callback);
          await invoke(input.callback, [], true);
        });
        this.timers.set(input.callback, finish);
        return;
      }
      case "timerDone":
        this.timers.get(input.callback)?.();
        this.timers.delete(input.callback);
        return;
      case "style":
        this.assertPermission("ui:panel");
        return ctx.registerStyle(input.id, input.css);
      case "panel":
        this.assertPermission("ui:panel");
        return ctx.registerPanel!(input.id, input.definition);
      case "declarative": {
        this.assertPermission("ui:panel");
        const { id, spec, action, change } = input;
        const handle = ctx.registerDeclarativePanel(id, spec, {
          ...(action && {
            onAction: async (event) => {
              await invoke(action, [event]);
            },
          }),
          ...(change && { onAtomChange: (...args) => this.notify(change, args) }),
        });
        this.panels.set(id, handle);
        return;
      }
      case "getAtom":
        return this.panel(input.id).getAtom(input.key);
      case "getAtoms":
        return this.panel(input.id).getAtoms();
      case "setAtom":
        return this.panel(input.id).setAtom(input.key, input.value);
      case "updateTree":
        return this.panel(input.id).updateTree(input.root);
      case "subscribe":
        this.subscriptions.set(
          input.callback,
          this.panel(input.id).subscribeAtom(input.key, (value) =>
            this.notify(input.callback, [value]),
          ),
        );
        return;
      case "unsubscribe":
        this.subscriptions.get(input.callback)?.();
        this.subscriptions.delete(input.callback);
        return;
      case "outbound":
        return this.registerOutbound(input);
      case "unregisterOutbound":
        this.unregisterOutbound?.();
        this.unregisterOutbound = undefined;
        return;
      default:
        throw new Error("未知插件注册操作");
    }
  }

  private notify(id: number, args: unknown[]): void {
    void this.callbacks.invoke(id, args).catch((error) => {
      if (this.callbacks.disposed()) return;
      try {
        this.context.logger.warn(String(error));
      } catch (reason) {
        this.callbacks.onFatal(reason instanceof Error ? reason : new Error(String(reason)));
      }
    });
  }
}
