import type {
  ContentRating,
  GlassChildSpec,
  ObjectFitMode,
  WallpaperSettingsState,
  WallpaperType,
  WallpaperUiViewState,
} from "./types.js";

export const RATING_TIER_VALUES: readonly ContentRating[] = [
  "everyone",
  "pg13",
  "mature",
  "unrated",
];

export const TYPE_TIER_VALUES: readonly WallpaperType[] = ["scene", "web", "video", "image"];

export const OBJECT_FIT_VALUES: readonly ObjectFitMode[] = ["cover", "contain", "center", "fill"];

export const PLAYBACK_RATE_VALUES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const FPS_CAP_VALUES: readonly (0 | 30 | 60)[] = [0, 60, 30];
export const SCENE_LIVE_FPS_VALUES: readonly (15 | 30 | 60)[] = [15, 30, 60];
export const LIVE_BOOT_DELAY_VALUES: readonly (0 | 3 | 5 | 10)[] = [0, 3, 5, 10];

export const CARD_TYPE_LABELS: Record<WallpaperType, string> = {
  scene: "场景",
  web: "网页",
  video: "视频",
  image: "图片",
};

export const RATING_LABELS: Record<ContentRating, string> = {
  everyone: "全年龄",
  pg13: "PG13",
  mature: "成人",
  unrated: "未分级",
};

/**
 * Registry of sub-UI glass surfaces (single source of truth matching dsh-wallpaper-engine).
 * Only parameters genuinely wired to CSS are declared — zero dead knobs.
 */
export const GLASS_CHILDREN_REGISTRY: readonly GlassChildSpec[] = [
  {
    id: "settingsWindow",
    label: "设置窗口玻璃",
    hint: "整个设置窗口（含全部原生分区）",
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 28, blur: 20 },
  },
  {
    id: "conversation",
    label: "对话框玻璃",
    hint: "输入卡片 / 消息气泡 / 工具弹卡",
    params: { color: 0, fidelity: 100 },
    defaults: { color: "#ffffff", fidelity: 100 },
  },
  {
    id: "thinkingTrigger",
    label: "思考触发条玻璃",
    hint: "对话里「思考过程」那一行的入口条",
    master: "thinkingGlass",
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 30, blur: 16 },
  },
  {
    id: "floaters",
    label: "浮层玻璃",
    hint: "悬浮通知 / 壁纸快捷抽屉",
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 24, blur: 22 },
  },
  {
    id: "filePreview",
    label: "文件预览玻璃",
    hint: "编辑文件悬停时的改动预览浮层",
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 12, blur: 24 },
  },
  {
    id: "hoverCard",
    label: "悬停卡玻璃",
    hint: "鼠标悬停时弹出的信息卡与提示浮层",
    params: { transparency: 100, blur: 60 },
    defaults: { transparency: 18, blur: 18 },
  },
];

export function createDefaultSettings(): WallpaperSettingsState {
  return {
    // Selection & playback
    selectedId: null,
    playing: true,
    videoAudioEnabled: false,
    videoVolume: 0.35,
    playbackRate: 1,
    fpsCap: 60,
    objectFit: "cover",
    flipX: false,
    flipY: false,
    layerPositionX: 50,
    layerPositionY: 50,
    layerScale: 100,

    // Visual filters
    wallpaperBlur: 0,
    wallpaperOpacity: 0,
    scrim: 0.4,
    backgroundBrightness: 100,
    backgroundContrast: 100,
    backgroundSaturate: 100,
    switchTransition: "fade",

    // Live & power
    advancedEngineEnabled: false,
    sceneLive: true,
    liveBootDelay: 3,
    sceneLiveFps: 30,
    sceneAutoQuality: true,
    sceneSoftRenderPause: true,
    pauseOnHidden: true,
    pauseOnBlur: false,
    pauseOnBattery: true,
    startPaused: false,
    audioReactive: true,

    // Filtering, hidden & rotation
    contentRatingFilter: ["everyone", "pg13", "mature", "unrated"],
    typeFilter: ["scene", "web", "video", "image"],
    orientationFilter: "all",
    hiddenIds: [],
    rotationEnabled: false,
    rotationGroupId: "default",
    rotationGroups: [],
    pickerLayout: "fixed",
    userPropOverrides: {},

    // Directories
    steamRootOverride: "",
    customWallpaperDir: "",

    // 1. 主题
    themeMode: "glass",
    themeFollow: false,
    themeFollowLine: "",

    // 2. 细节
    border: 0.25,

    // 3. 玻璃 UI
    glassColor: { light: "#ffffff", dark: "#0d1524" },
    glassDarkSeparate: false,
    glassAlpha: 28,
    blur: 18,
    settingsMaskStrength: 100,
    extraGlassSelectors: "",
    glassFidelity: 100,
    thinkingMode: "glass",
    capsuleBlur: 8,
    capsuleColor: "#ffffff",
    leftSidebarGlass: false,
    titlebarGlass: false,
    sidebarPresent: true,
    sidebarGlass: true,
    sidebarFullClear: false,
    sidebarFollowGlobal: true,
    floaterSolidBase: true,
    marketStickyClip: true,
    marketStickyFade: 26,
    glassMode: {},
    glassChildren: {
      sidebar: { blur: 18, transparency: 28, color: "#ffffff" },
      sidebarContent: { transparency: 22, color: "" },
      leftSidebar: { blur: 18, transparency: 28 },
      titlebar: { blur: 18, transparency: 28 },
    },
    glassSurfacePolicy: {
      "left-sidebar": "auto",
      "right-sidebar": "auto",
      "settings-window": "auto",
      content: "auto",
      declared: "auto",
      extra: "auto",
    },

    // 4. 全局 UI 配色
    accent: "#4f8cff",
    uiColorCustom: false,
    uiColorSend: "",
    uiColorLink: "",
    uiColorFileIcon: "",
    uiColorTab: "",
    uiColorDeepDiving: "",
    caretColor: "",

    // 6. 全局字体
    fontCustom: false,
    globalFamily: "",
    terminalFamily: "",
    themeDarkSeparate: false,
    themeColors: {
      primary: { light: "", dark: "" },
      secondary: { light: "", dark: "" },
      tertiary: { light: "", dark: "" },
      muted: { light: "", dark: "" },
    },
    themeTypeOnly: true,
    themeTypography: {},
    fontAdvanced: false,
    componentFonts: {},
  };
}

/** Exact UI default collapse states matching dsh-wallpaper-engine quick-panel.js */
export function createDefaultUiViewState(): WallpaperUiViewState {
  return {
    qpTab: "wallpaper",
    qpView: "cards",
    detailOpen: true,
    glassUiOpen: true,
    cornersOpen: false,
    uiColorOpen: false,
    fontOpen: false,
    glassDetailOpen: false,
  };
}

/** QuickPanel virtual scrolling geometric constants (must match wallpaper-panel.css). */
export const QP_ROW_H = 34;
export const QP_ROW_GAP = 2;
export const QP_CARD_H = 92;
export const QP_CARD_GAP = 8;
export const QP_CARD_MIN = 130;
export const QP_VP_OVERSCAN = 6;
export const QP_VP_FIRST = 30;
