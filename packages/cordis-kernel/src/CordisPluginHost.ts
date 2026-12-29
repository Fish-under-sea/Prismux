import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  HookExecutionResult,
  HookInvocationContext,
  InstalledPluginRecord,
  LifecycleHookEvent,
  PluginCredentialsHandle,
  PluginDisposable,
  PluginDistribution,
  PluginHostBridge,
  PluginLogger,
  PluginManifest,
  PluginRealm,
  PluginUnmountReason,
  PrismuxPluginModule,
} from "@prismux/protocol";
import {
  DECLARATIVE_UI_MODE,
  DeclarativeAtomStore,
  assertJsonSafeProps,
  isDeclarativePanelSpecLike,
  validateDeclarativePanelSpec,
  validateDeclarativeUiTree,
  type DeclarativeActionInvocation,
  type DeclarativeAtomStorage,
  type DeclarativeAtomValue,
  type DeclarativeUiPanelSpec,
  type JsonSafeRecord,
} from "./DeclarativeUi.js";
import { migrateLegacyPluginDataDir, resolvePluginDataDir } from "./pluginDataStorage.js";
import * as deferred from "./runtime/entry.js";
import {
  cloneAndFreezeValue,
  invokeDisposableWithTimeout,
  isSafePluginId,
} from "./runtime/hookIsolation.js";
import { runHostCallback } from "./runtime/hostCallback.js";
import type { PluginIsolationOptions, PluginResourceLimits } from "./runtime/messages.js";
import { containsPath } from "./runtime/paths.js";
import { isolationLimits, PluginRuntime } from "./runtime/PluginRuntime.js";
import { isVerifiedOfficial } from "./runtime/workerOptions.js";
import type {
  CordisPluginContext,
  CordisPluginModule,
  DeclarativePanelHandle,
} from "./runtime/types.js";

export type {
  CordisPluginContext,
  CordisPluginModule,
  DeclarativePanelHandle,
  PluginIsolationOptions,
  PluginResourceLimits,
};

export interface PluginResourceCounts {
  routes: number;
  hooks: number;
  panels: number;
  styles: number;
  timers: number;
  effects: number;
}

export type HttpRouteMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface RegisteredRouteEntry {
  key: string;
  pluginId: string;
  method: HttpRouteMethod;
  path: string;
  handler: unknown;
}

export type PluginHookHandler = (
  context: HookInvocationContext,
) => Promise<HookExecutionResult | void> | HookExecutionResult | void;

export interface RegisteredPluginHookEntry {
  id: string;
  pluginId: string;
  event: LifecycleHookEvent;
  handler: PluginHookHandler;
}

export interface RegisteredPanelEntry {
  pluginId: string;
  panelId: string;
  title: string;
  component?: unknown;
  ui?: typeof DECLARATIVE_UI_MODE;
}

export interface RegisteredDeclarativePanelEntry {
  pluginId: string;
  panelId: string;
  title: string;
  spec: DeclarativeUiPanelSpec;
  atoms: Readonly<Record<string, DeclarativeAtomValue>>;
}

export interface DeclarativeRuntimeCounts {
  declarativePanels: number;
  atomSubscriptions: number;
  actionHandlers: number;
}

export interface RegisteredStyleEntry {
  key: string;
  pluginId: string;
  styleId: string;
  cssText: string;
}

export interface RegisteredTimerEntry {
  id: string;
  pluginId: string;
  kind: "interval" | "timeout" | "custom";
}

export interface CordisPluginHostAdapters {
  onRegisterRoute?: (entry: RegisteredRouteEntry) => (() => void) | void;
  onRegisterPanel?: (entry: RegisteredPanelEntry) => (() => void) | void;
  onRegisterDeclarativePanel?: (entry: RegisteredDeclarativePanelEntry) => (() => void) | void;
  onUpdateDeclarativePanel?: (entry: RegisteredDeclarativePanelEntry) => void;
  declarativeAtomStorage?: DeclarativeAtomStorage;
  onRegisterStyle?: (entry: RegisteredStyleEntry) => (() => void) | void;
  loggerFactory?: (pluginId: string, realm: PluginRealm) => PluginLogger;
  hostBridge?: PluginHostBridge;
}

export interface CordisPluginHostOptions {
  adapters?: CordisPluginHostAdapters;
  isolation?: PluginIsolationOptions;
  /**
   * Persistent root directory for per-plugin user data (e.g. `~/.prismux/plugin-data`).
   * Physically separated from `record.installPath` (`~/.prismux/plugins/<pluginId>`) so
   * plugin upgrades never wipe configuration or runtime state.
   */
  pluginDataRoot?: string;
}

/**
 * Thrown when a plugin installed with `distribution: "managed"` attempts
 * an in-app runtime self-update instead of going through the host plugin center.
 */
export class ManagedPluginSelfUpdateError extends Error {
  readonly pluginId: string;
  readonly distribution: PluginDistribution;

  constructor(pluginId: string, distribution: PluginDistribution = "managed") {
    super(
      `Plugin "${pluginId}" is protected by managed single-write lock (distribution="${distribution}"); runtime in-app self-update is forbidden.`,
    );
    this.name = "ManagedPluginSelfUpdateError";
    this.pluginId = pluginId;
    this.distribution = distribution;
  }
}

/**
 * Enforces the managed single-write lock: managed plugins cannot self-update in-app.
 */
export function assertPluginSelfUpdateAllowed(
  record: Pick<InstalledPluginRecord, "distribution"> & {
    manifest: Pick<PluginManifest, "id">;
  },
): void {
  if (record.distribution === "managed") {
    throw new ManagedPluginSelfUpdateError(record.manifest.id, record.distribution);
  }
}

export interface DisposeScopeOptions {
  /** 可选单步清理超时熔断（毫秒），单个挂起清理绝不阻断后续 LIFO 资源回收。 */
  readonly timeoutMs?: number;
}

/**
 * LIFO disposable scope ensuring zero residual listeners, routes, panels, styles,
 * timers, or custom effects upon plugin unload or apply rollback.
 */
export class ReversibleEffectScope {
  private readonly disposables = new Map<symbol, PluginDisposable>();
  private disposed = false;

  get size(): number {
    return this.disposables.size;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  add(disposable: PluginDisposable): void {
    this.track(disposable);
  }

  // 已触发的单次定时器和已退订的监听器应当立即释放闭包。
  track(disposable: PluginDisposable): () => void {
    if (this.disposed) {
      throw new Error("Cannot attach effect to an already disposed plugin scope.");
    }
    const key = Symbol();
    this.disposables.set(key, disposable);
    return () => {
      this.disposables.delete(key);
    };
  }

  async disposeAll(reason?: PluginUnmountReason, options?: DisposeScopeOptions): Promise<void> {
    if (this.disposed) {
      return;
    }
    const timeoutMs = options?.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    ) {
      throw new Error("Scope disposal timeoutMs must be a positive safe integer.");
    }
    this.disposed = true;
    const errors: unknown[] = [];

    for (const key of Array.from(this.disposables.keys()).reverse()) {
      const dispose = this.disposables.get(key);
      if (dispose !== undefined) {
        this.disposables.delete(key);
        try {
          await invokeDisposableWithTimeout(dispose, reason, timeoutMs);
        } catch (error) {
          errors.push(error);
        }
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        `Multiple errors occurred while disposing plugin scope (${errors.length}).`,
      );
    }
  }
}

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

interface DeclarativePanelRuntimeRecord {
  pluginId: string;
  panelId: string;
  title: string;
  spec: DeclarativeUiPanelSpec;
  atomStore: DeclarativeAtomStore;
  onAction?: (invocation: DeclarativeActionInvocation) => void | Promise<void>;
}

/**
 * Dual-realm (`daemon` / `ui`) reversible Cordis plugin host with real resource registries
 * and atomic LIFO cleanup on unmount, uninstall, or `apply()` failure rollback.
 */
export class CordisPluginHost {
  private readonly records = new Map<string, InstalledPluginRecord>();
  private readonly scopes = new Map<string, ReversibleEffectScope>();
  private readonly realm: PluginRealm;
  private readonly adapters: CordisPluginHostAdapters;
  private readonly pluginDataRoot: string | undefined;
  private readonly isolation: PluginIsolationOptions;

  private readonly routes = new Map<string, RegisteredRouteEntry>();
  private readonly hooks = new Map<string, RegisteredPluginHookEntry>();
  private readonly panels = new Map<string, RegisteredPanelEntry>();
  private readonly declarativePanels = new Map<string, DeclarativePanelRuntimeRecord>();
  private readonly styles = new Map<string, RegisteredStyleEntry>();
  private readonly timers = new Map<string, { entry: RegisteredTimerEntry; cancel: () => void }>();
  private readonly customEffects = new Map<string, Set<string>>();
  private readonly pluginLocks = new Map<string, Promise<void>>();
  private readonly pluginLoggers = new Map<string, PluginLogger>();
  private readonly mountedLimits = new Map<string, ReturnType<typeof isolationLimits>>();
  private readonly fatalCleanups = new Map<string, Promise<void>>();

  private seqCounter = 0;

  private async withPluginLock<T>(pluginId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.pluginLocks.get(pluginId) ?? Promise.resolve();
    let release!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => currentGate);
    this.pluginLocks.set(pluginId, tail);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.pluginLocks.get(pluginId) === tail) {
        this.pluginLocks.delete(pluginId);
      }
    }
  }

  constructor(realm: PluginRealm, options?: CordisPluginHostOptions) {
    this.realm = realm;
    this.isolation = { ...options?.isolation };
    isolationLimits(this.isolation);
    if (realm === "daemon") deferred.deferDaemonImports();
    this.adapters = options?.adapters ?? {};
    this.pluginDataRoot =
      options?.pluginDataRoot && options.pluginDataRoot.trim().length > 0
        ? NodePath.resolve(options.pluginDataRoot)
        : undefined;
  }

  getPluginDataDir(pluginId: string, installPath?: string): string | undefined {
    return resolvePluginDataDir(pluginId, {
      pluginDataRoot: this.pluginDataRoot,
      installPath,
    });
  }

  getRealm(): PluginRealm {
    return this.realm;
  }

  listInstalled(): InstalledPluginRecord[] {
    return Array.from(this.records.values()).filter((record) => this.getRecord(record.manifest.id));
  }

  getRecord(pluginId: string): InstalledPluginRecord | undefined {
    const record = this.records.get(pluginId);
    // 停用时也能升级。使旧缓存失效，重新启用时由 Daemon 按新清单重建授权桥。
    if (
      record &&
      !record.enabled &&
      record.distribution === "managed" &&
      !deferred.currentGeneration(record)
    ) {
      this.records.delete(pluginId);
      return undefined;
    }
    return record;
  }

  isMounted(pluginId: string): boolean {
    return this.scopes.has(pluginId);
  }

  getRoutes(): readonly RegisteredRouteEntry[] {
    return Array.from(this.routes.values());
  }

  getRoutesForPlugin(pluginId: string): readonly RegisteredRouteEntry[] {
    if (!this.isMounted(pluginId)) {
      return [];
    }
    return Array.from(this.routes.values()).filter((entry) => entry.pluginId === pluginId);
  }

  matchRoute(method: HttpRouteMethod, path: string): RegisteredRouteEntry | undefined {
    const entry = this.routes.get(`${method} ${path}`);
    if (entry === undefined || !this.isMounted(entry.pluginId)) {
      return undefined;
    }
    return entry;
  }

  getHooks(event?: LifecycleHookEvent): readonly RegisteredPluginHookEntry[] {
    const all = Array.from(this.hooks.values());
    if (event === undefined) {
      return all;
    }
    return all.filter((entry) => entry.event === event);
  }

  getPanels(): readonly RegisteredPanelEntry[] {
    return Array.from(this.panels.values());
  }

  private toDeclarativePanelEntry(
    record: DeclarativePanelRuntimeRecord,
  ): RegisteredDeclarativePanelEntry {
    return {
      pluginId: record.pluginId,
      panelId: record.panelId,
      title: record.title,
      spec: record.spec,
      atoms: record.atomStore.getSnapshot(),
    };
  }

  getDeclarativePanels(pluginId?: string): readonly RegisteredDeclarativePanelEntry[] {
    const out: RegisteredDeclarativePanelEntry[] = [];
    for (const record of this.declarativePanels.values()) {
      if (pluginId === undefined || record.pluginId === pluginId) {
        out.push(this.toDeclarativePanelEntry(record));
      }
    }
    return out;
  }

  getDeclarativePanel(panelId: string): RegisteredDeclarativePanelEntry | undefined {
    const record = this.declarativePanels.get(panelId);
    return record ? this.toDeclarativePanelEntry(record) : undefined;
  }

  getDeclarativePanelAtoms(panelId: string): Record<string, DeclarativeAtomValue> {
    const record = this.declarativePanels.get(panelId);
    if (!record) {
      throw new Error(`Declarative panel "${panelId}" is not registered.`);
    }
    return record.atomStore.getSnapshot();
  }

  setDeclarativePanelAtom(panelId: string, key: string, value: DeclarativeAtomValue): void {
    const record = this.declarativePanels.get(panelId);
    if (!record) {
      throw new Error(`Declarative panel "${panelId}" is not registered.`);
    }
    record.atomStore.set(key, value);
    this.adapters.onUpdateDeclarativePanel?.(this.toDeclarativePanelEntry(record));
  }

  async dispatchDeclarativeAction(
    panelId: string,
    actionId: string,
    payload?: JsonSafeRecord,
  ): Promise<void> {
    const record = this.declarativePanels.get(panelId);
    if (!record) {
      throw new Error(`Declarative panel "${panelId}" is not registered.`);
    }
    if (
      record.spec.actions &&
      record.spec.actions.length > 0 &&
      !record.spec.actions.some((item) => item.id === actionId)
    ) {
      throw new Error(`Declarative action "${actionId}" is not declared on panel "${panelId}".`);
    }
    const cleanPayload =
      payload !== undefined ? assertJsonSafeProps(payload, "$.action.payload") : undefined;
    if (record.onAction) {
      const invocation = cloneAndFreezeValue({
        panelId: record.panelId,
        pluginId: record.pluginId,
        actionId,
        ...(cleanPayload !== undefined ? { payload: cleanPayload } : {}),
        atomsSnapshot: record.atomStore.getSnapshot(),
      });
      try {
        await record.onAction(invocation);
      } catch (error) {
        const cleanup = this.fatalCleanups.get(record.pluginId);
        if (cleanup !== undefined) {
          await cleanup;
        }
        throw error;
      }
    }
  }

  getDeclarativeRuntimeCounts(pluginId?: string): DeclarativeRuntimeCounts {
    let declarativePanels = 0;
    let atomSubscriptions = 0;
    let actionHandlers = 0;
    for (const record of this.declarativePanels.values()) {
      if (pluginId !== undefined && record.pluginId !== pluginId) {
        continue;
      }
      declarativePanels += 1;
      atomSubscriptions += record.atomStore.getSubscriptionCount();
      if (record.onAction !== undefined) {
        actionHandlers += 1;
      }
    }
    return {
      declarativePanels,
      atomSubscriptions,
      actionHandlers,
    };
  }

  getStyles(): readonly RegisteredStyleEntry[] {
    return Array.from(this.styles.values());
  }

  async dispatchHook(context: HookInvocationContext): Promise<HookExecutionResult[]> {
    const matching = this.getHooks(context.event);
    const results: HookExecutionResult[] = [];
    for (const hook of matching) {
      if (!this.isMounted(hook.pluginId)) {
        continue;
      }
      // 每个插件独占深度冻结的上下文副本，防止原地篡改污染宿主或兄弟插件。
      const isolatedContext = cloneAndFreezeValue(context);
      try {
        const outcome = await hook.handler(isolatedContext);
        if (outcome !== undefined) {
          results.push(cloneAndFreezeValue(outcome));
        }
      } catch (error) {
        const cleanup = this.fatalCleanups.get(hook.pluginId);
        if (cleanup !== undefined) {
          await cleanup;
        }
        const logger = this.pluginLoggers.get(hook.pluginId);
        try {
          const message = error instanceof Error ? error.message : String(error);
          logger?.error(`Hook "${context.event}" failed in plugin "${hook.pluginId}": ${message}`);
        } catch {
          // 故障日志通道自身异常绝不能阻断后续兄弟插件执行。
        }
      }
    }
    return results;
  }

  getActiveResourceCounts(): PluginResourceCounts {
    let effects = 0;
    for (const set of this.customEffects.values()) {
      effects += set.size;
    }
    return {
      routes: this.routes.size,
      hooks: this.hooks.size,
      panels: this.panels.size,
      styles: this.styles.size,
      timers: this.timers.size,
      effects,
    };
  }

  getActiveResourceCountsForPlugin(pluginId: string): PluginResourceCounts {
    let routes = 0;
    for (const entry of this.routes.values()) {
      if (entry.pluginId === pluginId) routes += 1;
    }
    let hooks = 0;
    for (const entry of this.hooks.values()) {
      if (entry.pluginId === pluginId) hooks += 1;
    }
    let panels = 0;
    for (const entry of this.panels.values()) {
      if (entry.pluginId === pluginId) panels += 1;
    }
    let styles = 0;
    for (const entry of this.styles.values()) {
      if (entry.pluginId === pluginId) styles += 1;
    }
    let timers = 0;
    for (const entry of this.timers.values()) {
      if (entry.entry.pluginId === pluginId) timers += 1;
    }
    const effects = this.customEffects.get(pluginId)?.size ?? 0;

    return {
      routes,
      hooks,
      panels,
      styles,
      timers,
      effects,
    };
  }

  assertSelfUpdateAllowed(pluginId: string): void {
    const record = this.records.get(pluginId);
    if (record !== undefined) {
      assertPluginSelfUpdateAllowed(record);
    }
  }

  /** 直接按安装记录加载。调用方无需预先导入任何第三方代码。 */
  mountInstalledPlugin(
    record: InstalledPluginRecord,
    credentials: PluginCredentialsHandle,
  ): Promise<void> {
    return this.mount(record, undefined, credentials);
  }

  mountPlugin(
    record: InstalledPluginRecord,
    module: PrismuxPluginModule | CordisPluginModule,
    credentials: PluginCredentialsHandle,
  ): Promise<void> {
    return this.mount(record, module, credentials);
  }

  private async mount(
    record: InstalledPluginRecord,
    module: PrismuxPluginModule | CordisPluginModule | undefined,
    credentials: PluginCredentialsHandle,
  ): Promise<void> {
    if (!this.validateManifest(record.manifest)) {
      throw new Error(`Invalid plugin manifest for "${record?.manifest?.id ?? "unknown"}".`);
    }
    if (
      module &&
      module.manifest !== deferred.manifest &&
      record.manifest.id !== module.manifest.id
    ) {
      throw new Error(
        `Plugin manifest ID mismatch: record="${record.manifest.id}", module="${module.manifest.id}".`,
      );
    }
    if (!record.manifest.realms.includes(this.realm)) {
      return;
    }

    const pluginId = record.manifest.id;
    return this.withPluginLock(pluginId, () =>
      this.mountPluginLocked(pluginId, record, module, credentials),
    );
  }

  private async mountPluginLocked(
    pluginId: string,
    record: InstalledPluginRecord,
    module: PrismuxPluginModule | CordisPluginModule | undefined,
    credentials: PluginCredentialsHandle,
  ): Promise<void> {
    const entry = deferred.resolvePluginEntry(record, this.realm);
    const fromDaemon = module?.manifest === deferred.manifest;
    if ((!module || fromDaemon) && !entry) throw new Error("未找到已安装插件的入口");
    if (this.scopes.has(pluginId)) {
      await this.unmountPluginLocked(pluginId, "reload");
    }

    const scope = new ReversibleEffectScope();
    const pluginEffectSet = new Set<string>();

    const nextSeq = (): string => {
      this.seqCounter += 1;
      return `${pluginId}#${this.seqCounter}`;
    };

    const logger: PluginLogger = this.adapters.loggerFactory?.(pluginId, this.realm) ?? {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };

    let tripped = false;
    const onFatal = (error: Error): void => {
      if (tripped || scope.isDisposed()) return;
      tripped = true;
      const cleanup = this.withPluginLock(pluginId, async () => {
        if (this.scopes.get(pluginId) === scope)
          await this.unmountPluginLocked(pluginId, "disable");
      })
        .then(
          () => logger.error(error.message),
          (reason) => logger.error(String(reason)),
        )
        .catch(() => {
          // 报错通道自身失效时，插件已经卸载，不能再次触发宿主未处理异常。
        })
        .finally(() => {
          if (this.fatalCleanups.get(pluginId) === cleanup) {
            this.fatalCleanups.delete(pluginId);
          }
        });
      this.fatalCleanups.set(pluginId, cleanup);
    };
    const officialId = isVerifiedOfficial(record) ? record.manifest.id : undefined;
    const limits = isolationLimits(this.isolation, officialId);
    this.mountedLimits.set(pluginId, limits);
    const assertActive = (): void => {
      if (scope.isDisposed() || tripped) throw new Error("插件作用域已卸载");
    };
    let disposeDeadline: number | undefined;
    const invoke = <T>(fn: () => T, disposal = false): T => {
      if (entry) return fn();
      if (!disposal) {
        assertActive();
        return runHostCallback(fn, limits.call, onFatal);
      }
      disposeDeadline ??= performance.now() + limits.dispose;
      const remaining = Math.ceil(disposeDeadline - performance.now());
      if (remaining <= 0) throw new Error("插件卸载超时");
      return runHostCallback(fn, remaining, onFatal);
    };
    const notify = (fn: () => void): void => {
      if (scope.isDisposed() || tripped) return;
      const failed = (error: unknown) =>
        onFatal(error instanceof Error ? error : new Error(String(error)));
      try {
        void Promise.resolve(invoke(fn)).catch(failed);
      } catch (error) {
        failed(error);
      }
    };
    const trackEffect = (disposable: PluginDisposable): (() => void) => {
      assertActive();
      const id = nextSeq();
      pluginEffectSet.add(id);
      const forget = scope.track((reason) => {
        pluginEffectSet.delete(id);
        return disposable(reason);
      });
      return () => {
        pluginEffectSet.delete(id);
        forget();
      };
    };

    const registerTimerEntry = (
      kind: RegisteredTimerEntry["kind"],
      cancel: () => void,
    ): (() => void) => {
      assertActive();
      const id = nextSeq();
      const entry: RegisteredTimerEntry = { id, pluginId, kind };
      this.timers.set(id, { entry, cancel });
      const forget = scope.track(() => {
        const active = this.timers.get(id);
        if (active !== undefined) {
          this.timers.delete(id);
          return active.cancel();
        }
      });
      return () => {
        this.timers.delete(id);
        forget();
      };
    };

    const resolvedDataDir = resolvePluginDataDir(pluginId, {
      pluginDataRoot: this.pluginDataRoot,
      installPath: record.installPath,
    });
    if (resolvedDataDir) {
      if (entry) {
        const data = NodeFS.lstatSync(resolvedDataDir, { throwIfNoEntry: false });
        if (data && !data.isDirectory()) throw new Error("插件数据目录必须是独立的普通目录");
        const dataPath = data ? NodeFS.realpathSync(resolvedDataDir) : resolvedDataDir;
        if (containsPath(entry.root, dataPath, true) || containsPath(dataPath, entry.root, true)) {
          throw new Error("插件数据目录不能与安装目录重合或嵌套");
        }
      }
      const shouldPrepareOnDisk =
        this.pluginDataRoot !== undefined ||
        (record.installPath !== undefined &&
          (NodeFS.existsSync(record.installPath) ||
            NodeFS.existsSync(NodePath.dirname(NodePath.resolve(record.installPath)))));
      if (shouldPrepareOnDisk) {
        try {
          NodeFS.mkdirSync(resolvedDataDir, { recursive: true });
          migrateLegacyPluginDataDir({
            pluginId,
            targetDataDir: resolvedDataDir,
            installPath: record.installPath,
          });
        } catch {
          // Best-effort data directory initialization/migration should not break mount.
        }
      }
    }

    const ctx: CordisPluginContext = {
      manifest: record.manifest,
      realm: this.realm,
      distribution: record.distribution,
      ...(resolvedDataDir ? { dataDir: resolvedDataDir } : {}),
      ...(this.adapters.hostBridge ? { host: this.adapters.hostBridge } : {}),
      credentials,
      logger,

      effect: (disposable: PluginDisposable): void => {
        trackEffect((reason) => invoke(() => disposable(reason), true));
      },

      onHook: (event, handler): void => {
        assertActive();
        const id = nextSeq();
        const entry: RegisteredPluginHookEntry = {
          id,
          pluginId,
          event,
          handler: (context) => invoke(() => handler(context)),
        };
        this.hooks.set(id, entry);
        scope.add(() => {
          this.hooks.delete(id);
        });
      },

      registerRoute: (method, path, handler): void => {
        assertActive();
        const key = `${method} ${path}`;
        if (this.routes.has(key)) {
          throw new Error(
            `Route "${key}" is already registered by plugin "${this.routes.get(key)!.pluginId}".`,
          );
        }
        const entry: RegisteredRouteEntry = {
          key,
          pluginId,
          method,
          path,
          handler:
            typeof handler === "function"
              ? (...args: unknown[]) => invoke(() => handler(...args))
              : handler,
        };
        this.routes.set(key, entry);
        let adapterCleanup: (() => void) | void;
        scope.add(() => {
          this.routes.delete(key);
          adapterCleanup?.();
        });
        adapterCleanup = this.adapters.onRegisterRoute?.(entry);
      },

      registerPanel: (panelId, definition): void => {
        assertActive();
        const existing = this.panels.get(panelId);
        if (existing !== undefined) {
          throw new Error(
            `Panel "${panelId}" is already registered by plugin "${existing.pluginId}".`,
          );
        }
        let normalizedComponent = definition.component;
        let uiMode: typeof DECLARATIVE_UI_MODE | undefined;
        if (isDeclarativePanelSpecLike(definition.component)) {
          normalizedComponent = validateDeclarativePanelSpec(definition.component);
          uiMode = DECLARATIVE_UI_MODE;
        }
        const entry: RegisteredPanelEntry = {
          pluginId,
          panelId,
          title: definition.title,
          component: normalizedComponent,
          ...(uiMode !== undefined ? { ui: uiMode } : {}),
        };
        this.panels.set(panelId, entry);
        let adapterCleanup: (() => void) | void;
        scope.add(() => {
          this.panels.delete(panelId);
          adapterCleanup?.();
        });
        adapterCleanup = this.adapters.onRegisterPanel?.(entry);
      },

      registerDeclarativePanel: (panelId, rawSpec, handlers): DeclarativePanelHandle => {
        assertActive();
        if (
          typeof panelId !== "string" ||
          panelId.trim().length === 0 ||
          panelId.includes("..") ||
          !SAFE_ID_PATTERN.test(panelId)
        ) {
          throw new Error(`Invalid declarative panel ID "${String(panelId)}".`);
        }
        const existing = this.panels.get(panelId) ?? this.declarativePanels.get(panelId);
        if (existing !== undefined) {
          throw new Error(
            `Panel "${panelId}" is already registered by plugin "${existing.pluginId}".`,
          );
        }

        const validatedSpec = validateDeclarativePanelSpec(rawSpec);
        const title = validatedSpec.title ?? panelId;
        const persistedInitial = this.adapters.declarativeAtomStorage?.load(pluginId, panelId);
        const atomStore = new DeclarativeAtomStore(
          validatedSpec.atoms,
          persistedInitial,
          this.adapters.declarativeAtomStorage
            ? (persisted) => {
                this.adapters.declarativeAtomStorage?.save(pluginId, panelId, persisted);
              }
            : undefined,
        );

        const action = handlers?.onAction;
        const runtimeRecord: DeclarativePanelRuntimeRecord = {
          pluginId,
          panelId,
          title,
          spec: validatedSpec,
          atomStore,
          ...(action ? { onAction: (event) => invoke(() => action(event)) } : {}),
        };

        const panelEntry: RegisteredPanelEntry = {
          pluginId,
          panelId,
          title,
          ui: DECLARATIVE_UI_MODE,
          component: validatedSpec,
        };

        this.panels.set(panelId, panelEntry);
        this.declarativePanels.set(panelId, runtimeRecord);

        let panelAdapterCleanup: (() => void) | void;
        let declarativeAdapterCleanup: (() => void) | void;

        // 宿主清理不受插件回调的剩余预算影响。
        trackEffect(() => {
          this.declarativePanels.delete(panelId);
          this.panels.delete(panelId);
          runtimeRecord.onAction = undefined;
          atomStore.dispose();
          try {
            declarativeAdapterCleanup?.();
          } finally {
            panelAdapterCleanup?.();
          }
        });
        panelAdapterCleanup = this.adapters.onRegisterPanel?.(panelEntry);
        declarativeAdapterCleanup = this.adapters.onRegisterDeclarativePanel?.(
          this.toDeclarativePanelEntry(runtimeRecord),
        );

        const change = handlers?.onAtomChange;
        if (change) {
          const unsubscribeAll = atomStore.subscribeAll((...args) => notify(() => change(...args)));
          trackEffect(unsubscribeAll);
        }

        return {
          panelId,
          getAtom: (key) => atomStore.get(key),
          setAtom: (key, value) => {
            assertActive();
            atomStore.set(key, value);
            this.adapters.onUpdateDeclarativePanel?.(this.toDeclarativePanelEntry(runtimeRecord));
          },
          getAtoms: () => atomStore.getSnapshot(),
          subscribeAtom: (key, listener) => {
            assertActive();
            const unsubscribe = atomStore.subscribe(key, (value) => notify(() => listener(value)));
            const forget = trackEffect(unsubscribe);
            return () => {
              forget();
              unsubscribe();
            };
          },
          updateTree: (nextRoot) => {
            assertActive();
            const validatedRoot = validateDeclarativeUiTree(nextRoot);
            const nextSpec: DeclarativeUiPanelSpec = {
              ...runtimeRecord.spec,
              root: validatedRoot,
            };
            const revalidatedSpec = validateDeclarativePanelSpec(nextSpec);
            runtimeRecord.spec = revalidatedSpec;
            panelEntry.component = revalidatedSpec;
            this.adapters.onUpdateDeclarativePanel?.(this.toDeclarativePanelEntry(runtimeRecord));
          },
        };
      },

      registerStyle: (styleId, cssText): void => {
        assertActive();
        const key = `${pluginId}:${styleId}`;
        if (this.styles.has(key)) {
          throw new Error(`Style "${styleId}" is already registered by plugin "${pluginId}".`);
        }
        const entry: RegisteredStyleEntry = {
          key,
          pluginId,
          styleId,
          cssText,
        };
        this.styles.set(key, entry);
        let adapterCleanup: (() => void) | void;
        scope.add(() => {
          this.styles.delete(key);
          adapterCleanup?.();
        });
        adapterCleanup = this.adapters.onRegisterStyle?.(entry);
      },

      setInterval: (fn, intervalMs): ReturnType<typeof setInterval> => {
        assertActive();
        const handle = globalThis.setInterval(() => notify(fn), intervalMs);
        registerTimerEntry("interval", () => {
          globalThis.clearInterval(handle);
        });
        return handle;
      },

      setTimeout: (fn, delayMs): ReturnType<typeof setTimeout> => {
        assertActive();
        const handle = globalThis.setTimeout(() => {
          finish();
          notify(fn);
        }, delayMs);
        const finish = registerTimerEntry("timeout", () => {
          globalThis.clearTimeout(handle);
        });
        return handle;
      },

      registerTimer: (cancel, kind = "custom"): void => {
        registerTimerEntry(kind, () => invoke(cancel, true));
      },
    };

    this.customEffects.set(pluginId, pluginEffectSet);
    this.pluginLoggers.set(pluginId, logger);
    this.records.set(pluginId, { ...record, enabled: true });
    this.scopes.set(pluginId, scope);

    try {
      if (entry) {
        const start = async (scoped: CordisPluginContext) => {
          const runtime = new PluginRuntime(entry, record, scoped, this.isolation, {
            disposed: () => scope.isDisposed(),
            onFatal,
            timer: registerTimerEntry,
            resourceCount: () => scope.size,
          });
          // 最早挂入作用域，保证逆序回收时插件能完成所有已注册的清理。
          scope.add(() => runtime.close());
          await runtime.ready();
        };
        if (module && fromDaemon) {
          const loader = { ...ctx, [deferred.startIsolated]: start };
          await module.apply(loader);
        } else {
          await start(ctx);
        }
      } else if (module) {
        await runHostCallback(() => module.apply(ctx), limits.startup, onFatal);
      }
    } catch (error) {
      try {
        await scope.disposeAll("reload", { timeoutMs: Math.max(limits.dispose, 1_000) });
      } catch {
        // Ensure original apply() failure is surfaced after full rollback attempt.
      } finally {
        this.scopes.delete(pluginId);
        this.customEffects.delete(pluginId);
        this.pluginLoggers.delete(pluginId);
        this.mountedLimits.delete(pluginId);
        this.records.set(pluginId, { ...record, enabled: false });
      }
      throw error;
    }
  }

  async unmountPlugin(
    pluginId: string,
    options?: { readonly reason?: PluginUnmountReason },
  ): Promise<void> {
    return this.withPluginLock(pluginId, () => this.unmountPluginLocked(pluginId, options?.reason));
  }

  private async unmountPluginLocked(pluginId: string, reason?: PluginUnmountReason): Promise<void> {
    const scope = this.scopes.get(pluginId);
    const existing = this.records.get(pluginId);
    const limits =
      this.mountedLimits.get(pluginId) ??
      isolationLimits(
        this.isolation,
        existing && isVerifiedOfficial(existing) ? existing.manifest.id : undefined,
      );
    try {
      if (scope !== undefined) {
        await scope.disposeAll(reason, { timeoutMs: Math.max(limits.dispose, 1_000) });
      }
    } finally {
      this.scopes.delete(pluginId);
      this.customEffects.delete(pluginId);
      this.pluginLoggers.delete(pluginId);
      this.mountedLimits.delete(pluginId);
      const current = this.records.get(pluginId);
      if (current !== undefined) {
        this.records.set(pluginId, { ...current, enabled: false });
      }
    }
  }

  async uninstallPlugin(pluginId: string): Promise<void> {
    return this.withPluginLock(pluginId, async () => {
      try {
        await this.unmountPluginLocked(pluginId, "uninstall");
      } finally {
        this.records.delete(pluginId);
      }
    });
  }

  validateManifest(manifest: PluginManifest): boolean {
    if (typeof manifest !== "object" || manifest === null) {
      return false;
    }
    if (!isSafePluginId(manifest.id)) {
      return false;
    }
    if (typeof manifest.version !== "string" || manifest.version.trim().length === 0) {
      return false;
    }
    if (!Array.isArray(manifest.realms) || manifest.realms.length === 0) {
      return false;
    }
    if (!Array.isArray(manifest.permissions)) {
      return false;
    }
    const uiMode = (manifest as PluginManifest & { ui?: unknown }).ui;
    if (uiMode !== undefined && uiMode !== DECLARATIVE_UI_MODE) {
      return false;
    }
    return typeof manifest.modelVisible === "boolean";
  }
}
