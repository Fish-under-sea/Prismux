import { GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../../test/render";
import { CHIEF_AVATAR_UPDATED_EVENT } from "../../ChiefSecretaryAvatar";
import { useOptionalPrismuxConnection } from "../../PrismuxRuntimeProvider";
import { SettingsPluginSidebarFooter } from "./SettingsPluginSidebarFooter";
import { PluginViewGate } from "./PluginViewGate";
import {
  PRISMUX_PLUGINS_CHANGED_EVENT,
  QQ_STATUS_ROUTE,
  useInstalledPlugins,
} from "./pluginStatusStore";

const daemon = vi.hoisted(() => ({ requestJson: vi.fn(), ready: true }));
vi.mock("../../PrismuxRuntimeProvider", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (notify: () => void) => {
    window.addEventListener("plugin-test-connection", notify);
    return () => window.removeEventListener("plugin-test-connection", notify);
  };
  return {
    useOptionalPrismuxConnection: () => ({
      daemon,
      daemonInfo: { ready: useSyncExternalStore(subscribe, () => daemon.ready) },
    }),
    useOptionalPrismuxChiefSlot: () => null,
    useOptionalPrismuxActions: () => null,
  };
});

const active = {
  enabled: true,
  mounted: true,
  manifest: {
    id: "qq",
    version: "1.0.0",
    settingsEntry: {
      slot: "settings-sidebar-footer",
      title: "QQBOT",
      routeSlug: "qq",
      statusRoute: QQ_STATUS_ROUTE,
    },
  },
};

function Footer() {
  return (
    <GTProvider locale="zh" translations={{}}>
      <SettingsPluginSidebarFooter pathname="/settings/general" compactRail={false} />
    </GTProvider>
  );
}

function PassiveList() {
  const { status } = useInstalledPlugins(useOptionalPrismuxConnection()?.daemon, { passive: true });
  return <output>{status?.length}</output>;
}

it("断开时移除失效入口与工作区，原连接恢复后立即共用新清单", async () => {
  const requests = daemon.requestJson
    .mockReset()
    .mockImplementation(async (url: string) =>
      url === QQ_STATUS_ROUTE ? { wsConnected: true } : { plugins: [active] },
    );
  const connect = (ready: boolean) =>
    act(() => {
      daemon.ready = ready;
      window.dispatchEvent(new Event("plugin-test-connection"));
    });
  using restore = new DisposableStack();
  restore.defer(() => {
    daemon.ready = true;
  });
  await using screen = await render(
    <GTProvider locale="zh" translations={{}}>
      <SettingsPluginSidebarFooter pathname="/settings/plugin/qq" compactRail={false} />
      <PluginViewGate pluginId="qq">
        <div data-workspace="" />
      </PluginViewGate>
    </GTProvider>,
  );
  const entries = () =>
    screen.container.querySelectorAll("[data-settings-plugin-entry], [data-workspace]");
  expect(entries()).toHaveLength(2);
  await connect(false);
  expect(entries()).toHaveLength(0);
  requests.mockClear();
  await act(() => {
    window.dispatchEvent(new Event(PRISMUX_PLUGINS_CHANGED_EVENT));
  });
  expect(requests).not.toHaveBeenCalled();
  await connect(true);
  expect(entries()).toHaveLength(2);
  expect(requests.mock.calls.filter(([url]) => url === "/v1/plugins/installed")).toHaveLength(1);
});

it("从聊天进入设置时等待当前清单，不能先绘制旧快照中已停用的插件", async () => {
  const recheck = Promise.withResolvers<{ plugins: Array<typeof active> }>();
  const requests = daemon.requestJson
    .mockReset()
    .mockResolvedValueOnce({ plugins: [active] })
    .mockReturnValueOnce(recheck.promise);
  await using screen = await render(
    <>
      <PassiveList />
    </>,
  );
  expect(screen.container.querySelector("output")?.textContent).toBe("1");
  await screen.rerender(
    <>
      <PassiveList />
      <Footer />
    </>,
  );
  expect(requests).toHaveBeenCalledTimes(2);
  expect(screen.container.querySelector("[data-settings-plugin-footer]")).toBeNull();
  await act(() => {
    recheck.resolve({ plugins: [] });
  });
  expect(screen.container.querySelector("output")?.textContent).toBe("0");
  expect(screen.container.querySelector("[data-settings-plugin-footer]")).toBeNull();
  expect(requests).toHaveBeenCalledTimes(2);
});

it("未安装插件不监听头像，停用最后一个插件后立即释放头像订阅", async () => {
  using add = vi.spyOn(window, "addEventListener");
  using remove = vi.spyOn(window, "removeEventListener");
  const subscriptions = () =>
    add.mock.calls.filter(([type]) => type === CHIEF_AVATAR_UPDATED_EVENT);
  const requests = daemon.requestJson.mockReset().mockResolvedValue({ plugins: [] });
  await using screen = await render(<Footer />);
  expect(subscriptions()).toHaveLength(0);
  requests.mockResolvedValueOnce({ plugins: [active] });
  await act(() => {
    window.dispatchEvent(new Event(PRISMUX_PLUGINS_CHANGED_EVENT));
  });
  expect(subscriptions()).toHaveLength(1);
  const listener = subscriptions()[0]?.[1];
  await act(() => {
    window.dispatchEvent(new Event(PRISMUX_PLUGINS_CHANGED_EVENT));
  });
  expect(screen.container.querySelector("[data-settings-plugin-footer]")).toBeNull();
  expect(remove).toHaveBeenCalledWith(CHIEF_AVATAR_UPDATED_EVENT, listener);
});

it("QQ 侧栏在唤醒和变更后先查宿主，确认仍启用才恢复状态请求", async () => {
  using _timers = fakeTimers();
  using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const requests = daemon.requestJson
    .mockReset()
    .mockImplementation(async (url: string) =>
      url === QQ_STATUS_ROUTE ? { wsConnected: true } : { plugins: [active] },
    );
  await using screen = await render(<Footer />);
  const online = () => screen.container.querySelector('[data-plugin-status-tone="online"]');
  await vi.waitFor(() => expect(online()).not.toBeNull());
  expect(requests.mock.calls.map(([url]) => url)).toEqual([
    "/v1/plugins/installed",
    QQ_STATUS_ROUTE,
  ]);

  const recheck = Promise.withResolvers<{ plugins: Array<typeof active> }>();
  requests.mockClear().mockReturnValueOnce(recheck.promise);
  for (const value of [true, false]) {
    hidden.mockReturnValue(value);
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }
  expect(requests.mock.calls.map(([url]) => url)).toEqual(["/v1/plugins/installed"]);
  await act(() => {
    recheck.resolve({ plugins: [active] });
  });
  expect(requests.mock.calls.map(([url]) => url)).toEqual([
    "/v1/plugins/installed",
    QQ_STATUS_ROUTE,
  ]);
  expect(online()).not.toBeNull();

  requests.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(requests.mock.calls.map(([url]) => url)).toEqual([
    "/v1/plugins/installed",
    QQ_STATUS_ROUTE,
  ]);

  requests.mockClear().mockResolvedValueOnce({ plugins: [{ ...active, enabled: false }] });
  await act(() => {
    window.dispatchEvent(new Event(PRISMUX_PLUGINS_CHANGED_EVENT));
  });
  expect(requests.mock.calls.map(([url]) => url)).toEqual(["/v1/plugins/installed"]);
  expect(screen.container.querySelector("[data-settings-plugin-footer]")).toBeNull();
});
