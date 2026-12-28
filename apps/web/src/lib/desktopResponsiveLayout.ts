import { isMacPlatform, isWindowsPlatform } from "./utils";

/**
 * 桌面端三平台标识：注入至 `document.documentElement[data-platform]`。
 */
export type DesktopPlatform = "macos" | "windows" | "linux";

/** 桌面端响应式优先级让位档位（由宽到窄依次让位，拒绝硬挤缩放）。 */
export type DesktopResponsiveTier = "wide" | "compact" | "laptop" | "split" | "narrow";

/** 主对话阅读列并排时的最小内容宽度底线（px）。 */
export const MAIN_CONVERSATION_MIN_WIDTH = 440;

/** 宽屏完整三栏与顶栏图文全量展示阈值（px）。 */
export const DESKTOP_WIDE_MIN_WIDTH = 1440;

/** 紧凑宽屏阈值（px）：低于此值触发第 2 步让位，左侧栏自动折叠为窄图标轨。 */
export const DESKTOP_COMPACT_MIN_WIDTH = 1200;

/** 双栏并排最低阈值（px）：低于此值触发第 3 步让位，右侧面板切入叠加 Sheet、顶栏低频按钮收纳进更多菜单。 */
export const DESKTOP_LAPTOP_MIN_WIDTH = 960;

/** 桌面图标轨最低阈值（px）：低于此值左侧栏切入浮层 Sheet 抽屉。 */
export const DESKTOP_SPLIT_MIN_WIDTH = 768;

/** 第 1 步让位媒体查询：1200–1439px 及以下精简顶栏次要文本标签。 */
export const DESKTOP_TOPBAR_COMPACT_LABELS_QUERY = "(max-width: 1439px)";

/** 第 2 步让位媒体查询：768–1199px 区间自动将左侧栏折叠为 54px 图标轨（不改写用户宽屏偏好）。 */
export const DESKTOP_SIDEBAR_AUTO_COLLAPSE_QUERY = "(min-width: 768px) and (max-width: 1199px)";

/** 第 3 步让位媒体查询：<= 959px 右侧面板切为叠加 Sheet，归还主对话区全部横向空间。 */
export const DESKTOP_RIGHT_PANEL_SHEET_QUERY = "(max-width: 959px)";

/** 第 3 步让位媒体查询：<= 959px 顶栏低频控制项收纳至 `...` 溢出菜单。 */
export const DESKTOP_TOPBAR_OVERFLOW_QUERY = "(max-width: 959px)";

export function resolveDesktopPlatform(platform: string): DesktopPlatform {
  if (isMacPlatform(platform) || /^darwin/i.test(platform)) return "macos";
  if (isWindowsPlatform(platform)) return "windows";
  return "linux";
}

export function resolveDesktopResponsiveTier(viewportWidth: number): DesktopResponsiveTier {
  if (!Number.isFinite(viewportWidth) || viewportWidth >= DESKTOP_WIDE_MIN_WIDTH) {
    return "wide";
  }
  if (viewportWidth >= DESKTOP_COMPACT_MIN_WIDTH) {
    return "compact";
  }
  if (viewportWidth >= DESKTOP_LAPTOP_MIN_WIDTH) {
    return "laptop";
  }
  if (viewportWidth >= DESKTOP_SPLIT_MIN_WIDTH) {
    return "split";
  }
  return "narrow";
}

/**
 * 解析桌面端左侧栏当前实际展开态：
 * - 在宽屏（>= 1200px）严格遵循用户持久化偏好 `preferredOpen`；
 * - 在自动折叠区间（768–1199px）默认折叠为 54px 图标轨，除非用户在当前窄区间主动覆盖；
 * - 切回宽屏后临时覆盖失效，自动无损恢复用户原本的展开/收起偏好。
 */
export function resolveEffectiveDesktopSidebarOpen(input: {
  readonly preferredOpen: boolean;
  readonly autoCollapseViewport: boolean;
  readonly manualOverrideInAutoCollapse: boolean | null;
}): boolean {
  if (!input.autoCollapseViewport) {
    return input.preferredOpen;
  }
  if (input.manualOverrideInAutoCollapse !== null) {
    return input.manualOverrideInAutoCollapse;
  }
  return false;
}

/**
 * 在 macOS 非全屏 Electron 窗口下，原生红绿灯位于左上角 (x ≈ 16..70px, 安全区 90px)。
 * 当左侧栏收起为 54px 图标轨时，顶部标题栏区必须留给红绿灯安全区，展开按钮应下移至红绿灯下方，
 * 严禁与原生红绿灯控制按钮重叠。
 */
export function shouldDeferSidebarRailToggleBelowMacosTrafficLights(input: {
  readonly isElectron: boolean;
  readonly platform: string;
  readonly isWindowFullscreen: boolean;
  readonly railCompact: boolean;
}): boolean {
  return (
    input.isElectron &&
    input.railCompact &&
    !input.isWindowFullscreen &&
    isMacPlatform(input.platform)
  );
}
