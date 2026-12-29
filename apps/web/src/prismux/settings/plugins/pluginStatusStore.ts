import { useSyncExternalStore } from "react";
import type { PrismuxDaemonClient } from "../../daemonClient";

export const QQ_STATUS_ROUTE = "/v1/plugins/runtime/qq/status";
export const PRISMUX_PLUGINS_CHANGED_EVENT = "prismux:plugins-changed";

type SubscribeChanges<T> = (
  reload: () => void,
  update: (patch: (current: T) => T) => void,
) => () => void;

type Checked<T> = (value: T | undefined, polling: boolean) => void;
type WatchActivation = (notify: (active: boolean, polling: boolean) => void) => () => void;

function watchInstalledPlugins(reload: () => void) {
  window.addEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, reload);
  return () => window.removeEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, reload);
}

// 侧栏和设置页按守护进程实例共享订阅。不可见时停止网络请求和计时，重新可见时立即刷新。
export function createPluginStatusStore<T>(
  request: (signal: AbortSignal) => Promise<T>,
  fallback: T,
  subscribeChanges?: SubscribeChanges<T>,
  watchActivation?: WatchActivation,
) {
  const listeners = new Set<() => void>();
  const checks = new Set<Checked<T>>();
  let enabled = !watchActivation;
  let unsubscribeActivation: (() => void) | undefined;
  let pollingListeners = 0;
  let unsubscribeChanges: (() => void) | undefined;
  let value: T | undefined;
  let previous: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  let running: Promise<void> | undefined;
  const read = () => value;
  // 聊天区的被动快照可能很旧。设置页刚打开时等待第一次核验，避免短暂挂载失效入口。
  let checkedForPolling = false;
  const readCurrent = () => (checkedForPolling ? value : undefined);
  const hidden = () => typeof document !== "undefined" && document.hidden;
  // 清单没有变化也要通知插件重新核验，React 仍只接收变更后的快照。
  function onChecked(check: Checked<T>) {
    checks.add(check);
    if (!running && !hidden()) check(value, false);
    return () => checks.delete(check);
  }
  function stop() {
    clearTimeout(timer);
    active?.abort();
    active = undefined;
    running = undefined;
  }
  function schedule() {
    clearTimeout(timer);
    if (!watchActivation && pollingListeners > 0 && !running && !hidden()) {
      timer = setTimeout(() => void refresh(true), 10_000);
    }
  }
  function publish(next: T) {
    schedule();
    const key = JSON.stringify(next);
    const firstCheck = pollingListeners > 0 && !checkedForPolling;
    if (key === previous && !firstCheck) return;
    if (key !== previous) {
      previous = key;
      value = next;
    }
    if (firstCheck) checkedForPolling = true;
    listeners.forEach((notify) => notify());
  }
  function refresh(polling = false): Promise<void> {
    if (running) return running;
    if (!listeners.size || !enabled || hidden()) return Promise.resolve();
    clearTimeout(timer);
    const controller = new AbortController();
    active = controller;
    running = request(controller.signal)
      .catch(() => fallback)
      .then((next) => {
        if (controller.signal.aborted) return;
        running = undefined;
        active = undefined;
        checks.forEach((check) => check(next, polling));
        publish(next);
      });
    return running;
  }
  function reset() {
    stop();
    checks.forEach((check) => check(undefined, false));
    void refresh();
  }
  function onActivation(active: boolean, polling: boolean) {
    enabled = active;
    if (!active) return stop();
    // 桌宠清单只在显式刷新、唤醒或上次失败时重试，QQ 状态跟随宿主轮询。
    if (!polling || pollingListeners > 0 || value == null) void refresh();
  }
  function update(patch: (current: T) => T) {
    // 本地操作优先于更新前已发出的查询，防止晚到的响应覆盖最新配置。
    if (value === undefined) return reset();
    stop();
    publish(patch(value));
  }
  function subscribe(listener: () => void, passive = false) {
    listeners.add(listener);
    if (!passive) pollingListeners += 1;
    if (listeners.size === 1) {
      if (watchActivation) {
        unsubscribeActivation = watchActivation(onActivation);
      } else {
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", reset);
        void refresh();
      }
      const watchChanges =
        subscribeChanges ?? (watchActivation ? undefined : watchInstalledPlugins);
      if (typeof window !== "undefined") unsubscribeChanges = watchChanges?.(reset, update);
    } else if (!passive && pollingListeners === 1) {
      void refresh();
    }
    return () => {
      if (!listeners.delete(listener)) return;
      if (!passive) pollingListeners -= 1;
      if (!pollingListeners) {
        checkedForPolling = false;
        clearTimeout(timer);
      }
      if (!listeners.size) {
        stop();
        value = undefined;
        previous = undefined;
        if (!watchActivation && typeof document !== "undefined")
          document.removeEventListener("visibilitychange", reset);
        unsubscribeActivation?.();
        unsubscribeActivation = undefined;
        enabled = !watchActivation;
        unsubscribeChanges?.();
        unsubscribeChanges = undefined;
      }
    };
  }
  const subscribePassive = (listener: () => void) => subscribe(listener, true);
  return { subscribe, subscribePassive, read, readCurrent, refresh, onChecked };
}

const empty = {
  subscribe: () => () => undefined,
  subscribePassive: () => () => undefined,
  read: () => undefined,
  readCurrent: () => undefined,
  refresh: () => Promise.resolve(),
};

export function pluginStatusHook<T>(
  request: (daemon: PrismuxDaemonClient, signal: AbortSignal) => Promise<T>,
  fallback: T,
  subscribeChanges?: SubscribeChanges<T>,
  activation?: (daemon: PrismuxDaemonClient, version: string | undefined) => WatchActivation,
) {
  const stores = new WeakMap<
    PrismuxDaemonClient,
    {
      version: string | undefined;
      store: ReturnType<typeof createPluginStatusStore<T>>;
    }
  >();
  function storeFor(daemon: PrismuxDaemonClient, version: string | undefined) {
    const existing = stores.get(daemon);
    if (existing && existing.version === version) return existing.store;
    const store = createPluginStatusStore(
      (signal) => request(daemon, signal),
      fallback,
      subscribeChanges,
      activation?.(daemon, version),
    );
    stores.set(daemon, { version, store });
    return store;
  }
  function useStatus(
    daemon: PrismuxDaemonClient | undefined,
    options?: { readonly passive?: boolean; readonly version?: string | undefined },
  ) {
    const store = daemon ? storeFor(daemon, options?.version) : empty;
    const status = useSyncExternalStore(
      options?.passive ? store.subscribePassive : store.subscribe,
      options?.passive ? store.read : store.readCurrent,
      empty.read,
    );
    return { status, refresh: store.refresh };
  }
  return Object.assign(useStatus, { storeFor });
}

export interface InstalledPluginApiItem {
  readonly enabled?: boolean;
  readonly mounted?: boolean;
  readonly iconUrl?: string;
  readonly manifest?: {
    readonly id?: string;
    readonly version?: string;
    readonly settingsEntry?: {
      readonly slot?: string;
      readonly title?: string;
      readonly subtitle?: string;
      readonly icon?: "plugin-icon" | "prismux-app" | "puzzle";
      readonly routeSlug?: string;
      readonly statusRoute?: string;
    };
  };
}

export const useInstalledPlugins = pluginStatusHook(async (daemon, signal) => {
  const response = await daemon.requestJson<{ plugins?: InstalledPluginApiItem[] }>(
    "/v1/plugins/installed",
    { signal },
  );
  // 只缓存导航需要的字段，运行日志、配置和时间戳变化不触发重绘。
  return (Array.isArray(response?.plugins) ? response.plugins : [])
    .filter((item) => item?.manifest?.id)
    .map(({ enabled, mounted, iconUrl, manifest }) => ({
      enabled,
      mounted,
      iconUrl,
      manifest: {
        id: manifest?.id,
        version: manifest?.version,
        settingsEntry: manifest?.settingsEntry,
      },
    }));
}, []);

// 运行期路由与宿主清单共用一次可见性监听和轮询，防止停用后仍凭旧快照发请求。
export function watchActivePlugin(pluginId: string, statusRoute?: string) {
  return (daemon: PrismuxDaemonClient, version: string | undefined): WatchActivation =>
    (notify) =>
      useInstalledPlugins.storeFor(daemon, undefined).onChecked((plugins, polling) => {
        const plugin = plugins?.find((item) => item.manifest.id === pluginId);
        notify(
          plugin?.enabled === true &&
            plugin.mounted === true &&
            (version === undefined || plugin.manifest.version === version) &&
            (statusRoute === undefined ||
              plugin.manifest.settingsEntry?.statusRoute === statusRoute),
          polling,
        );
      });
}
