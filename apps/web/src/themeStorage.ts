// 首帧脚本与运行期共享键名和旧版主题别名，避免在构建配置中引入 React、存储监听或 RPC。
export const APPEARANCE_STORAGE_KEY = "prismux.appearance.v1";
export const THEME_STORAGE_KEY = "prismux:theme";
const PRISMUX_CHAT_THEME_ID = "prismux-chat" as const;
const GROVE_THEME_ID = "grove" as const;
const OCEAN_THEME_ID = "ocean" as const;
const EMBER_THEME_ID = "ember" as const;
const IRIS_THEME_ID = "iris" as const;
export const CUSTOM_THEMES_STORAGE_KEY = "prismux:themes:v1";
export const THEME_FOLLOW_SYSTEM_STORAGE_KEY = "prismux:theme-follow-system";
export const THEME_APPEARANCE_MODE_STORAGE_KEY = "prismux:theme-appearance-mode";
export const THEME_HALVES_STORAGE_KEY = "prismux:theme-halves:v1";
export const ENVIRONMENT_THEMES_STORAGE_KEY = "prismux:environment-themes:v1";

export const LEGACY_CHAT_DARK_THEME_ID = "t3-chat-dark";

export const LEGACY_THEME_ID_ALIASES: Readonly<Record<string, string>> = {
  "t3-chat": PRISMUX_CHAT_THEME_ID,
  [LEGACY_CHAT_DARK_THEME_ID]: PRISMUX_CHAT_THEME_ID,
  "t3-grove": GROVE_THEME_ID,
  "t3-ocean": OCEAN_THEME_ID,
  "t3-ember": EMBER_THEME_ID,
  "t3-iris": IRIS_THEME_ID,
};
