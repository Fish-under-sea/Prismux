import type { ComponentType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../../test/render";
import { Route as GroupsRoute } from "../../../routes/_chat.qq-groups";
import type { InstalledPluginApiItem } from "./pluginStatusStore";

const state = vi.hoisted(() => ({
  plugins: undefined as InstalledPluginApiItem[] | undefined,
  listeners: new Set<() => void>(),
  loadMonitor: vi.fn(),
  mountMonitor: vi.fn(),
}));

vi.mock("../../PrismuxRuntimeProvider", () => ({
  useOptionalPrismuxConnection: () => ({ daemon: {}, daemonInfo: { ready: true } }),
}));
vi.mock("./pluginStatusStore", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  const read = () => state.plugins;
  return {
    useInstalledPlugins: () => ({ status: useSyncExternalStore(subscribe, read) }),
  };
});
vi.mock("../../qq/QqGroupLiveMonitorView", () => {
  state.loadMonitor();
  return {
    QqGroupLiveMonitorView: () => {
      state.mountMonitor();
      return <div data-live-monitor="" />;
    },
  };
});

it("直达群聊路由时，只在官方 QQ 插件已启用且挂载后取回视图，关闭后卸载", async () => {
  const Groups = GroupsRoute.options.component as ComponentType & {
    preload?: () => Promise<unknown>;
  };
  await Groups.preload?.();
  await using screen = await render(<Groups />);
  const update = (plugins: InstalledPluginApiItem[]) =>
    act(() => {
      state.plugins = plugins;
      state.listeners.forEach((notify) => notify());
    });
  await vi.waitFor(() => expect(state.listeners.size).toBe(1));
  expect(state.loadMonitor).not.toHaveBeenCalled();
  const active = { manifest: { id: "qq" }, enabled: true, mounted: true };
  for (const plugins of [
    [],
    [{ ...active, enabled: false }],
    [{ ...active, mounted: false }],
    [{ ...active, manifest: { id: "other", settingsEntry: { routeSlug: "qq" } } }],
  ]) {
    await update(plugins);
    expect(state.loadMonitor).not.toHaveBeenCalled();
    expect(state.mountMonitor).not.toHaveBeenCalled();
  }
  await update([active]);
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-live-monitor]")).toBeTruthy(),
  );
  expect(state.loadMonitor).toHaveBeenCalledTimes(1);
  await update([]);
  expect(screen.container.querySelector("[data-live-monitor]")).toBeNull();
});
