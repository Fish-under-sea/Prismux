import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_CODE_FONT_STACK, DEFAULT_SANS_FONT_STACK } from "../appearanceFonts";
import { CompactTopbarOverflowMenu } from "../components/chat/CompactTopbarOverflowMenu";
import { createSidebarOpenStore } from "../components/ui/sidebar";
import { TooltipProvider } from "../components/ui/tooltip";
import { PrismuxChiefStatusPill } from "../prismux/PrismuxChiefStatusPill";
import { PrismuxRuntimeProvider } from "../prismux/PrismuxRuntimeProvider";
import { PrismuxTopbarControls } from "../prismux/PrismuxWallpaperBridge";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import {
  DESKTOP_COMPACT_MIN_WIDTH,
  DESKTOP_LAPTOP_MIN_WIDTH,
  DESKTOP_RIGHT_PANEL_SHEET_QUERY,
  DESKTOP_SIDEBAR_AUTO_COLLAPSE_QUERY,
  DESKTOP_SPLIT_MIN_WIDTH,
  DESKTOP_TOPBAR_COMPACT_LABELS_QUERY,
  DESKTOP_TOPBAR_OVERFLOW_QUERY,
  DESKTOP_WIDE_MIN_WIDTH,
  MAIN_CONVERSATION_MIN_WIDTH,
  resolveDesktopPlatform,
  resolveDesktopResponsiveTier,
  resolveEffectiveDesktopSidebarOpen,
  shouldDeferSidebarRailToggleBelowMacosTrafficLights,
} from "./desktopResponsiveLayout";
import {
  syncDocumentDesktopWindowState,
  syncDocumentElectronPlatformClasses,
  syncDocumentPlatformAttribute,
} from "./windowControlsOverlay";

describe("desktopResponsiveLayout", () => {
  it("classifies desktop viewport widths along priority breakpoints without gaps", () => {
    expect(MAIN_CONVERSATION_MIN_WIDTH).toBe(440);
    expect(DESKTOP_WIDE_MIN_WIDTH).toBe(1440);
    expect(DESKTOP_COMPACT_MIN_WIDTH).toBe(1200);
    expect(DESKTOP_LAPTOP_MIN_WIDTH).toBe(960);
    expect(DESKTOP_SPLIT_MIN_WIDTH).toBe(768);
    expect(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).toBe(DESKTOP_RIGHT_PANEL_SHEET_QUERY);
    expect(DESKTOP_TOPBAR_COMPACT_LABELS_QUERY).toBe("(max-width: 1439px)");
    expect(DESKTOP_SIDEBAR_AUTO_COLLAPSE_QUERY).toBe("(min-width: 768px) and (max-width: 1199px)");
    expect(DESKTOP_TOPBAR_OVERFLOW_QUERY).toBe("(max-width: 959px)");

    expect(resolveDesktopResponsiveTier(1920)).toBe("wide");
    expect(resolveDesktopResponsiveTier(1440)).toBe("wide");
    expect(resolveDesktopResponsiveTier(1439)).toBe("compact");
    expect(resolveDesktopResponsiveTier(1200)).toBe("compact");
    expect(resolveDesktopResponsiveTier(1199)).toBe("laptop");
    expect(resolveDesktopResponsiveTier(960)).toBe("laptop");
    expect(resolveDesktopResponsiveTier(959)).toBe("split");
    expect(resolveDesktopResponsiveTier(768)).toBe("split");
    expect(resolveDesktopResponsiveTier(767)).toBe("narrow");
    expect(resolveDesktopResponsiveTier(640)).toBe("narrow");
    expect(resolveDesktopResponsiveTier(Number.NaN)).toBe("wide");
  });

  it("auto-collapses desktop sidebar in 768-1199px while preserving wide-screen user preference", () => {
    // 宽屏展开 -> 进入窄屏自动折叠 -> 返回宽屏自动恢复展开
    expect(
      resolveEffectiveDesktopSidebarOpen({
        preferredOpen: true,
        autoCollapseViewport: false,
        manualOverrideInAutoCollapse: null,
      }),
    ).toBe(true);
    expect(
      resolveEffectiveDesktopSidebarOpen({
        preferredOpen: true,
        autoCollapseViewport: true,
        manualOverrideInAutoCollapse: null,
      }),
    ).toBe(false);

    // 窄屏临时手动展开不覆写宽屏偏好
    expect(
      resolveEffectiveDesktopSidebarOpen({
        preferredOpen: true,
        autoCollapseViewport: true,
        manualOverrideInAutoCollapse: true,
      }),
    ).toBe(true);

    // 宽屏手动收起 -> 离开窄屏后依然保持收起
    expect(
      resolveEffectiveDesktopSidebarOpen({
        preferredOpen: false,
        autoCollapseViewport: false,
        manualOverrideInAutoCollapse: true,
      }),
    ).toBe(false);
  });

  it("defers the collapsed 54px rail toggle below macOS traffic lights only when non-fullscreen on macOS Electron", () => {
    expect(
      shouldDeferSidebarRailToggleBelowMacosTrafficLights({
        isElectron: true,
        platform: "MacIntel",
        isWindowFullscreen: false,
        railCompact: true,
      }),
    ).toBe(true);

    expect(
      shouldDeferSidebarRailToggleBelowMacosTrafficLights({
        isElectron: true,
        platform: "MacIntel",
        isWindowFullscreen: true,
        railCompact: true,
      }),
    ).toBe(false);

    expect(
      shouldDeferSidebarRailToggleBelowMacosTrafficLights({
        isElectron: true,
        platform: "Win32",
        isWindowFullscreen: false,
        railCompact: true,
      }),
    ).toBe(false);

    expect(
      shouldDeferSidebarRailToggleBelowMacosTrafficLights({
        isElectron: true,
        platform: "Linux x86_64",
        isWindowFullscreen: false,
        railCompact: true,
      }),
    ).toBe(false);

    expect(
      shouldDeferSidebarRailToggleBelowMacosTrafficLights({
        isElectron: false,
        platform: "MacIntel",
        isWindowFullscreen: false,
        railCompact: true,
      }),
    ).toBe(false);
  });

  it("resolves macOS / Windows / Linux platform identifiers consistently", () => {
    expect(resolveDesktopPlatform("MacIntel")).toBe("macos");
    expect(resolveDesktopPlatform("darwin")).toBe("macos");
    expect(resolveDesktopPlatform("Win32")).toBe("windows");
    expect(resolveDesktopPlatform("windows")).toBe("windows");
    expect(resolveDesktopPlatform("Linux x86_64")).toBe("linux");
    expect(resolveDesktopPlatform("")).toBe("linux");
  });

  it("includes cross-platform CJK and developer monospace fallbacks in default font stacks", () => {
    expect(DEFAULT_SANS_FONT_STACK).toContain('"Segoe UI Variable"');
    expect(DEFAULT_SANS_FONT_STACK).toContain('"PingFang SC"');
    expect(DEFAULT_SANS_FONT_STACK).toContain('"Noto Sans CJK SC"');
    expect(DEFAULT_SANS_FONT_STACK).toContain('"Source Han Sans SC"');
    expect(DEFAULT_SANS_FONT_STACK).toContain('"Microsoft YaHei"');

    expect(DEFAULT_CODE_FONT_STACK).toContain('"JetBrains Mono"');
    expect(DEFAULT_CODE_FONT_STACK).toContain('"Cascadia Code"');
    expect(DEFAULT_CODE_FONT_STACK).toContain('"Fira Code"');
    expect(DEFAULT_CODE_FONT_STACK).toContain('"Noto Sans Mono CJK SC"');
  });

  it("syncs data-platform, electron OS classes, and desktop window state attributes on documentElement", () => {
    const classSet = new Set<string>();
    const attrs = new Map<string, string>();
    const fakeDocument = {
      documentElement: {
        setAttribute: (name: string, value: string) => {
          attrs.set(name, value);
        },
        removeAttribute: (name: string) => {
          attrs.delete(name);
        },
        classList: {
          add: (...tokens: string[]) => {
            for (const token of tokens) classSet.add(token);
          },
          remove: (...tokens: string[]) => {
            for (const token of tokens) classSet.delete(token);
          },
        },
      },
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: fakeDocument,
    });

    try {
      const cleanupPlatform = syncDocumentPlatformAttribute("Linux x86_64");
      expect(attrs.get("data-platform")).toBe("linux");
      cleanupPlatform();
      expect(attrs.has("data-platform")).toBe(false);

      const cleanupMac = syncDocumentElectronPlatformClasses("MacIntel");
      expect(attrs.get("data-platform")).toBe("macos");
      expect(classSet.has("electron")).toBe(true);
      expect(classSet.has("electron-macos")).toBe(true);
      cleanupMac();
      expect(classSet.has("electron-macos")).toBe(false);

      let emitFullscreen: ((value: boolean) => void) | undefined;
      let emitMaximized: ((value: boolean) => void) | undefined;
      const cleanupState = syncDocumentDesktopWindowState({
        getWindowFullscreenState: () => false,
        onWindowFullscreenStateChange: (listener) => {
          emitFullscreen = listener;
          return () => {
            emitFullscreen = undefined;
          };
        },
        getWindowMaximizedState: () => true,
        onWindowMaximizedStateChange: (listener) => {
          emitMaximized = listener;
          return () => {
            emitMaximized = undefined;
          };
        },
        getLinuxTilingWindowManager: () => true,
      });

      expect(attrs.get("data-window-fullscreen")).toBe("false");
      expect(attrs.get("data-window-maximized")).toBe("true");
      expect(attrs.get("data-linux-tiling")).toBe("true");

      emitFullscreen?.(true);
      emitMaximized?.(false);
      expect(attrs.get("data-window-fullscreen")).toBe("true");
      expect(attrs.get("data-window-maximized")).toBe("false");

      cleanupState();
      expect(attrs.has("data-window-fullscreen")).toBe(false);
      expect(attrs.has("data-window-maximized")).toBe(false);
      expect(attrs.has("data-linux-tiling")).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: originalDocument,
      });
    }
  });

  it("hides secondary topbar labels at compact widths and collapses secondary controls into overflow menu when requested", () => {
    initializeGT({ defaultLocale: "zh", locales: ["en", "zh"] });
    const pillHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <PrismuxChiefStatusPill provider="codex" online />
        </TooltipProvider>
      </GTProvider>,
    );
    expect(pillHtml).toContain('data-pmx-chief-label="1"');
    expect(pillHtml).toContain("max-[1439px]:hidden");

    const compactHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <TooltipProvider>
          <PrismuxRuntimeProvider>
            <PrismuxTopbarControls
              overviewOpen
              onToggleOverview={() => {}}
              wallpaperOpen={false}
              wallpaperAvailable
              onToggleWallpaper={() => {}}
              onOpenChiefSettings={() => {}}
              hideSecondaryToggles
            />
            <CompactTopbarOverflowMenu
              wallpaperOpen={false}
              wallpaperAvailable
              onToggleWallpaper={() => {}}
              overviewOpen
              overviewShortcutLabel="Ctrl+Shift+B"
              onToggleOverview={() => {}}
              terminalOpen={false}
              terminalAvailable
              terminalShortcutLabel="Ctrl+J"
              onToggleTerminal={() => {}}
            />
          </PrismuxRuntimeProvider>
        </TooltipProvider>
      </GTProvider>,
    );

    expect(compactHtml).toContain("data-pmx-chief-badge");
    expect(compactHtml).not.toContain('data-pmx-wallpaper-toggle="1"');
    expect(compactHtml).not.toContain('data-pmx-overview-toggle="1"');
    expect(compactHtml).toContain('data-pmx-topbar-overflow-menu="1"');
  });

  it("preserves wide-screen localStorage preference when toggling sidebar inside 768-1199px auto-collapse band", () => {
    const storageKey = "sidebar_unit_auto_collapse_pref_test";
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    let viewportWidth = 1440;
    const fakeWindow = {
      localStorage: fakeStorage,
      matchMedia: (query: string) => {
        if (query === "(max-width: 767px)") {
          return { matches: viewportWidth <= 767 };
        }
        if (query === DESKTOP_SIDEBAR_AUTO_COLLAPSE_QUERY) {
          return { matches: viewportWidth >= 768 && viewportWidth <= 1199 };
        }
        return { matches: false };
      },
      dispatchEvent: () => true,
    };

    const originalWindow = globalThis.window;
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: fakeStorage });

    try {
      const store = createSidebarOpenStore(true, storageKey);
      expect(store.getSnapshot().open).toBe(true);

      // 缩窄到 1040px 自动折叠区间：点击 toggle 临时展开不应覆写宽屏 localStorage 偏好
      viewportWidth = 1040;
      store.toggle();
      expect(store.getSnapshot().autoCollapseOverride).toBe(true);
      expect(store.getSnapshot().open).toBe(true);
      expect(backing.get(storageKey)).toBeUndefined();

      // 再次 toggle 回到折叠态，依然不覆写宽屏偏好
      store.toggle();
      expect(store.getSnapshot().autoCollapseOverride).toBe(false);
      expect(backing.get(storageKey)).toBeUndefined();

      // 回到宽屏并清空临时覆盖：自动恢复 wide preferredOpen=true
      viewportWidth = 1440;
      store.clearAutoCollapseOverride();
      expect(store.getSnapshot().autoCollapseOverride).toBeNull();
      expect(
        resolveEffectiveDesktopSidebarOpen({
          preferredOpen: store.getSnapshot().open,
          autoCollapseViewport: false,
          manualOverrideInAutoCollapse: store.getSnapshot().autoCollapseOverride,
        }),
      ).toBe(true);

      // 在宽屏主动收起：正常写入持久化偏好
      store.toggle();
      expect(store.getSnapshot().open).toBe(false);
      expect(backing.get(storageKey)).toBe("false");
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: originalLocalStorage,
      });
    }
  });
});
