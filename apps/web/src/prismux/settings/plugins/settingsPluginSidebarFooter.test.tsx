import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { createPluginStatusStore } from "./pluginStatusStore";
import {
  extractSidebarFooterEntries,
  SettingsPluginSidebarFooter,
  type SidebarFooterPluginEntry,
} from "./SettingsPluginSidebarFooter";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

describe("SettingsPluginSidebarFooter (plugin isolation & QQBOT footer card)", () => {
  beforeAll(async () => {
    await initializeGT({
      defaultLocale: "en",
      locales: ["en", "zh"],
      loadTranslations: async () => ({}),
      cacheExpiryTime: null,
    });
  });

  it("侧栏与详情共享请求，最后一个订阅者离开后取消未完成的刷新", async () => {
    const signals: AbortSignal[] = [];
    const store = createPluginStatusStore(
      async (signal) => {
        signals.push(signal);
        return { wsConnected: true, phase: "ready" };
      },
      { wsConnected: false, phase: "stopped" },
    );
    const first = store.subscribe(() => undefined);
    const second = store.subscribe(() => undefined);
    expect(signals).toHaveLength(1);
    await store.refresh();
    expect(store.read()?.phase).toBe("ready");
    const pending = store.refresh();
    first();
    expect(signals.at(-1)?.aborted).toBe(false);
    second();
    expect(signals.at(-1)?.aborted).toBe(true);
    await pending;
    expect(store.read()).toBeUndefined();
  });

  it("聊天区只订阅插件变更，设置页离开后不应保留定时轮询", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => "ok");
    const store = createPluginStatusStore(request, "offline");
    try {
      const leaveChat = store.subscribe(() => undefined, true);
      await store.refresh();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(request).toHaveBeenCalledTimes(1);
      const leaveSettings = store.subscribe(() => undefined);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(request).toHaveBeenCalledTimes(3);
      leaveSettings();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(request).toHaveBeenCalledTimes(3);
      leaveChat();
      expect(store.read()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("只读取本插件明确声明的运行时状态，禁止跨插件或越级访问", () => {
    const read = (statusRoute: string) =>
      extractSidebarFooterEntries({
        plugins: [
          {
            enabled: true,
            mounted: true,
            manifest: {
              id: "qq",
              version: "1.0.5",
              settingsEntry: {
                slot: "settings-sidebar-footer",
                title: "QQBOT",
                routeSlug: "qq",
                statusRoute,
              },
            },
          },
        ],
      })[0]?.statusRoute;
    const own = "/v1/plugins/runtime/qq/status";
    expect(read(own)).toBe(own);
    for (const value of [
      "/v1/plugins/runtime/atoll/status",
      "/v1/memory/config",
      "//other/status",
      own + "/../config",
      own + "%2fother",
      own + "?secret",
      own + "#fragment",
    ]) {
      expect(read(value)).toBeUndefined();
    }
  });

  it("纯桥接插件 atoll 不进入左下角设置侧栏入口（兼容过滤旧版 manifest）", () => {
    const entries = extractSidebarFooterEntries({
      plugins: [
        {
          enabled: true,
          mounted: true,
          manifest: {
            id: "atoll",
            version: "1.0.6-beta.1",
          },
        },
        {
          enabled: true,
          mounted: true,
          manifest: {
            id: "atoll",
            version: "1.0.5",
            settingsEntry: {
              slot: "settings-sidebar-footer",
              title: "Atoll",
              subtitle: "审批上岛",
              icon: "plugin-icon",
              routeSlug: "atoll",
              statusRoute: "/v1/plugins/runtime/atoll/status",
            },
          },
        },
      ],
    });
    expect(entries).toEqual([]);
  });
  it("extracts only enabled & mounted plugins declaring settings-sidebar-footer slot", () => {
    const entries = extractSidebarFooterEntries({
      plugins: [
        {
          enabled: true,
          mounted: true,
          manifest: {
            id: "qq",
            version: "0.2.7-rc.1",
            settingsEntry: {
              slot: "settings-sidebar-footer",
              title: "QQBOT",
              subtitle: "三模式 OneBot v11 秘书与群聊桥接",
              icon: "prismux-app",
              routeSlug: "qq",
              statusRoute: "/v1/plugins/runtime/qq/status",
            },
          },
        },
        {
          enabled: false,
          mounted: false,
          manifest: {
            id: "disabled-qq",
            version: "0.2.7-rc.1",
            settingsEntry: {
              slot: "settings-sidebar-footer",
              title: "SHOULD_NOT_APPEAR",
              routeSlug: "disabled-qq",
            },
          },
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pluginId: "qq",
      title: "QQBOT",
      icon: "prismux-app",
      routePath: "/settings/plugin/qq",
    });
  });

  it("renders nothing when no footer plugin is installed/enabled (zero preinstall residue)", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <SettingsPluginSidebarFooter
          pathname="/settings/general"
          compactRail={false}
          entriesOverride={[]}
        />
      </GTProvider>,
    );
    expect(html).toBe("");
  });

  it("renders full QQBOT card with dedicated plugin icon when qq plugin is active", () => {
    const entries: SidebarFooterPluginEntry[] = [
      {
        pluginId: "qq",
        version: "0.4.1-rc.2",
        title: "QQBOT",
        subtitle: "三模式 OneBot v11 秘书与群聊桥接",
        icon: "plugin-icon",
        routePath: "/settings/plugin/qq",
        statusRoute: "/v1/plugins/runtime/qq/status",
      },
    ];
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <SettingsPluginSidebarFooter
          pathname="/settings/plugin/qq"
          compactRail={false}
          entriesOverride={entries}
        />
      </GTProvider>,
    );
    expect(html).toContain("QQBOT");
    expect(html).toContain('src="/plugin-icons/qq.png"');
    expect(html).toContain('data-settings-plugin-entry="qq"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain('data-plugin-footer-top-rim="true"');
    expect(html).not.toContain("border-t ");
  });
});
