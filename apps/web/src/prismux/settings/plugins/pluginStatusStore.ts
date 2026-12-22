import { useSyncExternalStore } from "react";
import type { PrismuxDaemonClient } from "../../daemonClient";

export const PRISMUX_PLUGINS_CHANGED_EVENT = "prismux:plugins-changed";

// 侧栏和设置页按守护进程实例共享订阅。不可见时停止网络请求和计时，重新可见时立即刷新。
export function createPluginStatusStore<T>(
  request: (signal: AbortSignal) => Promise<T>,
  fallback: T,
) {
  const listeners = new Set<() => void>();
  let value: T | undefined;
  let previous: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  let running: Promise<void> | undefined;
  const read = () => value;
  function stop() {
    clearTimeout(timer);
    active?.abort();
    active = undefined;
    running = undefined;
  }
  function refresh(): Promise<void> {
    if (running) return running;
    if (!listeners.size || (typeof document !== "undefined" && document.hidden))
      return Promise.resolve();
    clearTimeout(timer);
    const controller = new AbortController();
    active = controller;
    running = request(controller.signal)
      .catch(() => fallback)
      .then((next) => {
        if (controller.signal.aborted) return;
        running = undefined;
        active = undefined;
        timer = setTimeout(() => void refresh(), 10_000);
        const key = JSON.stringify(next);
        if (key === previous) return;
        previous = key;
        value = next;
        listeners.forEach((notify) => notify());
      });
    return running;
  }
  function reset() {
    stop();
    void refresh();
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", reset);
      if (typeof window !== "undefined")
        window.addEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, reset);
      void refresh();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        stop();
        value = undefined;
        previous = undefined;
        if (typeof document !== "undefined")
          document.removeEventListener("visibilitychange", reset);
        if (typeof window !== "undefined")
          window.removeEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, reset);
      }
    };
  }
  return { subscribe, read, refresh };
}

const empty = {
  subscribe: () => () => undefined,
  read: () => undefined,
  refresh: () => Promise.resolve(),
};

export function pluginStatusHook<T>(
  request: (daemon: PrismuxDaemonClient, signal: AbortSignal) => Promise<T>,
  fallback: T,
) {
  const stores = new WeakMap<PrismuxDaemonClient, ReturnType<typeof createPluginStatusStore<T>>>();
  function storeFor(daemon: PrismuxDaemonClient) {
    const existing = stores.get(daemon);
    if (existing) return existing;
    const store = createPluginStatusStore((signal) => request(daemon, signal), fallback);
    stores.set(daemon, store);
    return store;
  }
  return function useStatus(daemon: PrismuxDaemonClient | undefined) {
    const store = daemon ? storeFor(daemon) : empty;
    const status = useSyncExternalStore(store.subscribe, store.read, empty.read);
    return { status, refresh: store.refresh };
  };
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
