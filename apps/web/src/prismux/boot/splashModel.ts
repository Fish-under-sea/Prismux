/*
 * From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4
 * MIT License, Copyright (c) dexter-st
 * From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29
 * MIT License, Copyright (c) AqFox (Aquilix)
 */

import { normalizeBootSplashSettings, type BootSplashStyle } from "@prismux/protocol";
import { getBrowserLocalStorage } from "../../lib/storageFacade";
import { APPEARANCE_STORAGE_KEY } from "../../themeStorage";

export const PRISMUX_BOOT_SPLASH_ID = "pmx-boot-splash";
export const PRISMUX_BOOT_SPLASH_COMPLETE_EVENT = "prismux:boot-splash-complete";
export const PRISMUX_BOOT_SPLASH_TEXT = "Prismux";
export const PRISMUX_BOOT_SPLASH_LETTERS = ["P", "r", "i", "s", "m", "u", "x"] as const;
export const PRISMUX_BOOT_LETTER_DELAYS_SEC = [
  0.1, 0.205, 0.31, 0.415, 0.521, 0.626, 0.731,
] as const;
export const PRISMUX_BOOT_CUBE_FACE_INDICES = [1, 2, 3, 4, 5, 6] as const;
export const PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS = 180;
export const PRISMUX_BOOT_SPLASH_MAX_DPR = 1.5;
export type PrismuxBootSplashMode = "minimal";

export const PRISMUX_BOOT_SKIP_HINTS: Readonly<Record<string, string>> = {
  en: "Click or press Esc to skip",
  sv: "Klicka eller tryck på Esc för att hoppa över",
  zh: "点击或按 Esc 跳过",
  "zh-TW": "點擊或按 Esc 跳過",
  ja: "クリックまたは Esc でスキップ",
  ko: "클릭하거나 Esc를 눌러 건너뛰기",
  de: "Klicken oder Esc drücken zum Überspringen",
  fr: "Cliquez ou appuyez sur Échap pour passer",
  es: "Haz clic o pulsa Esc para omitir",
  "pt-BR": "Clique ou pressione Esc para pular",
  ru: "Нажмите или нажмите Esc, чтобы пропустить",
};

export function bootSkipHint(locale: string): string {
  const raw = locale.trim();
  if (raw in PRISMUX_BOOT_SKIP_HINTS) {
    return PRISMUX_BOOT_SKIP_HINTS[raw]!;
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-hant")) {
    return PRISMUX_BOOT_SKIP_HINTS["zh-TW"]!;
  }
  if (lower.startsWith("zh")) return PRISMUX_BOOT_SKIP_HINTS.zh!;
  if (lower.startsWith("ja")) return PRISMUX_BOOT_SKIP_HINTS.ja!;
  if (lower.startsWith("ko")) return PRISMUX_BOOT_SKIP_HINTS.ko!;
  if (lower.startsWith("de")) return PRISMUX_BOOT_SKIP_HINTS.de!;
  if (lower.startsWith("fr")) return PRISMUX_BOOT_SKIP_HINTS.fr!;
  if (lower.startsWith("es")) return PRISMUX_BOOT_SKIP_HINTS.es!;
  if (lower.startsWith("pt")) return PRISMUX_BOOT_SKIP_HINTS["pt-BR"]!;
  if (lower.startsWith("ru")) return PRISMUX_BOOT_SKIP_HINTS.ru!;
  return PRISMUX_BOOT_SKIP_HINTS.en!;
}

declare global {
  interface Window {
    __pmxBootSplashStartedAt?: number;
    __pmxBootSplashDispose?: (() => void) | undefined;
    __prismuxShowBootSplash?: (
      durationMs?: number,
      mode?: PrismuxBootSplashMode,
      style?: BootSplashStyle,
    ) => () => void;
  }
}

export function resolvePrismuxLogoSrc(): string {
  if (typeof window !== "undefined" && window.location?.protocol === "file:") {
    return "./prismux-logo.png";
  }
  return "/prismux-logo.png";
}

export function setBootSplashActiveFlag(active: boolean): void {
  if (typeof document === "undefined" || !document.documentElement?.dataset) {
    return;
  }
  if (active) {
    document.documentElement.dataset.pmxBootSplashActive = "1";
  } else {
    delete document.documentElement.dataset.pmxBootSplashActive;
  }
}

// React 接管开屏时只移交输入监听，保留正在绘制的舞台。
const skipListeners = new WeakMap<HTMLElement, () => void>();

export function clearBootSkip(splash: HTMLElement) {
  skipListeners.get(splash)?.();
  skipListeners.delete(splash);
}

export function bindBootSkip(splash: HTMLElement, skip: () => void) {
  clearBootSkip(splash);
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
    // 预览只消耗一次 Esc，避免同时关闭下面的设置弹窗。
    event.preventDefault?.();
    event.stopPropagation?.();
    skip();
  };
  splash.addEventListener("click", skip);
  window.addEventListener("keydown", onKey, true);
  skipListeners.set(splash, () => {
    splash.removeEventListener("click", skip);
    window.removeEventListener("keydown", onKey, true);
  });
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** 主界面和守护进程尚未加载，沿用外观缓存。关闭自动播放不影响手动预览。 */
export function readBootSplashSettings() {
  try {
    const raw = getBrowserLocalStorage()?.getItem(APPEARANCE_STORAGE_KEY);
    return normalizeBootSplashSettings(raw ? JSON.parse(raw) : undefined);
  } catch {
    return normalizeBootSplashSettings(undefined);
  }
}
