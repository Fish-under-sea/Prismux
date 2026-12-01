import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@prismux/core-contracts";
import { getTranslationsSnapshot, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import { m, setActiveLocale } from "../../i18n/messages";
import zhCatalog from "../../i18n/translations/zh.json";

const envMockState = vi.hoisted(() => ({ isElectron: true }));
const settingsMockState = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  updateSettings: vi.fn(),
}));

vi.mock("../../env", () => ({
  get isElectron() {
    return envMockState.isElectron;
  },
  isMacDesktop: false,
}));

vi.mock("gt-react", async (original) => {
  const actual = await original<typeof import("gt-react")>();
  return {
    ...actual,
    T: ({ children }: { children?: unknown }) => children as never,
    useGT: () => (text: string, vars?: Record<string, unknown>) =>
      m(actual.msg(text), vars as never),
    useMessages: () => (encoded: string, vars?: Record<string, unknown>) =>
      m(encoded, vars as never),
  };
});

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, className }: { children?: unknown; className?: string }) => (
    <a className={className}>{children as never}</a>
  ),
  useNavigate: () => () => Promise.resolve(),
  useLocation: (opts?: {
    select?: (loc: { hash: string; pathname: string; state: Record<string, unknown> }) => unknown;
  }) => {
    const loc = { hash: "", pathname: "/settings/general", state: {} };
    return opts?.select ? opts.select(loc) : loc;
  },
}));

vi.mock("./useScopedSettings", async (original) => ({
  ...(await original<typeof import("./useScopedSettings")>()),
  useScopedSettings: () => settingsMockState.settings ?? DEFAULT_UNIFIED_SETTINGS,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => settingsMockState.updateSettings,
}));

vi.mock("./NotificationSettings", () => ({
  NotificationSettings: () => null,
}));

import { GeneralSettingsPanel } from "./SettingsPanels";

function stubNavigatorPlatform(platform: string) {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { platform },
  });
}

describe("GeneralSettingsPanel Windows minimizeOnClose toggle", () => {
  const originalNavigator = globalThis.navigator;

  beforeAll(async () => {
    await initializeGT({
      defaultLocale: DEFAULT_LOCALE,
      locales: [...SUPPORTED_LOCALES],
      loadTranslations: async (locale) => (locale === "zh" ? zhCatalog : {}),
      cacheExpiryTime: null,
    });
    await getTranslationsSnapshot("zh");
  });

  afterEach(() => {
    setActiveLocale(DEFAULT_LOCALE);
    settingsMockState.settings = null;
    settingsMockState.updateSettings.mockReset();
    envMockState.isElectron = true;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
  });

  afterAll(() => {
    setActiveLocale(DEFAULT_LOCALE);
  });

  it("renders minimize-on-close switch with zh localization on Windows Electron desktop", () => {
    envMockState.isElectron = true;
    stubNavigatorPlatform("Win32");
    setActiveLocale("zh");
    settingsMockState.settings = { ...DEFAULT_UNIFIED_SETTINGS, minimizeOnClose: true };

    const html = renderToStaticMarkup(<GeneralSettingsPanel />);
    expect(html).toContain('id="minimize-on-close"');
    expect(html).toContain("关闭窗口时最小化到任务栏");
    expect(html).not.toContain("将关闭窗口行为恢复为默认");
  });

  it("shows reset button when minimizeOnClose is changed from default true to false on Windows desktop", () => {
    envMockState.isElectron = true;
    stubNavigatorPlatform("Win32");
    setActiveLocale("zh");
    settingsMockState.settings = { ...DEFAULT_UNIFIED_SETTINGS, minimizeOnClose: false };

    const html = renderToStaticMarkup(<GeneralSettingsPanel />);
    expect(html).toContain('id="minimize-on-close"');
    expect(html).toContain("将关闭窗口行为恢复为默认");
  });

  it("hides minimize-on-close switch on macOS desktop and non-Electron browsers", () => {
    envMockState.isElectron = true;
    stubNavigatorPlatform("MacIntel");
    expect(renderToStaticMarkup(<GeneralSettingsPanel />)).not.toContain('id="minimize-on-close"');

    envMockState.isElectron = false;
    stubNavigatorPlatform("Win32");
    expect(renderToStaticMarkup(<GeneralSettingsPanel />)).not.toContain('id="minimize-on-close"');
  });
});
