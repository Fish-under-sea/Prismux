import { describe, expect, it, vi } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  extractSidebarFooterEntries,
  SettingsPluginSidebarFooter,
  type SidebarFooterPluginEntry,
} from "./SettingsPluginSidebarFooter";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

describe("SettingsPluginSidebarFooter (plugin isolation & QQBOT footer card)", () => {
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
      <SettingsPluginSidebarFooter
        pathname="/settings/general"
        compactRail={false}
        entriesOverride={[]}
      />,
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
      <SettingsPluginSidebarFooter
        pathname="/settings/plugin/qq"
        compactRail={false}
        entriesOverride={entries}
      />,
    );
    expect(html).toContain("QQBOT");
    expect(html).toContain('src="/plugin-icons/qq.png"');
    expect(html).toContain('data-settings-plugin-entry="qq"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain('data-plugin-footer-top-rim="true"');
    expect(html).not.toContain("border-t ");
  });
});
