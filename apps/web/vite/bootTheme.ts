import {
  BUILT_IN_THEMES,
  PRISMUX_CHAT_THEME,
  RESERVED_THEME_IDS,
  getThemeColorsForAppearance,
  type ThemeColors,
} from "@prismux/core-shared/themePalettes";
import {
  APPEARANCE_STORAGE_KEY,
  CUSTOM_THEMES_STORAGE_KEY,
  ENVIRONMENT_THEMES_STORAGE_KEY,
  LEGACY_CHAT_DARK_THEME_ID,
  LEGACY_THEME_ID_ALIASES,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_STORAGE_KEY,
} from "../src/themeStorage";

function projectColors(colors: ThemeColors | null) {
  if (!colors) return undefined;
  const { canvas, text, accent, chrome } = colors;
  return { canvas, text, accent, chrome };
}

// 在开发和生产构建时只提取首帧会绘制的四个角色。浏览器无需等待模块下载或解析整套主题。
const bootData = JSON.stringify({
  keys: {
    theme: THEME_STORAGE_KEY,
    saved: CUSTOM_THEMES_STORAGE_KEY,
    published: ENVIRONMENT_THEMES_STORAGE_KEY,
    mode: THEME_APPEARANCE_MODE_STORAGE_KEY,
    system: THEME_FOLLOW_SYSTEM_STORAGE_KEY,
    halves: THEME_HALVES_STORAGE_KEY,
    appearance: APPEARANCE_STORAGE_KEY,
  },
  aliases: LEGACY_THEME_ID_ALIASES,
  legacyDark: LEGACY_CHAT_DARK_THEME_ID,
  reserved: [...RESERVED_THEME_IDS],
  defaults: PRISMUX_CHAT_THEME.id,
  palettes: Object.fromEntries(
    BUILT_IN_THEMES.map((theme) => [
      theme.id,
      {
        appearance: theme.appearance,
        light: projectColors(getThemeColorsForAppearance(theme, "light")),
        dark: projectColors(getThemeColorsForAppearance(theme, "dark")),
      },
    ]),
  ),
}).replaceAll("<", "\\u003c");

export function injectBootTheme(html: string): string {
  return html.replace('"__PMX_BOOT_THEME__"', () => bootData);
}
