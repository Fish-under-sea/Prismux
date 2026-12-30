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
export const PRISMUX_BOOT_SPLASH_SUBTITLE = "Multi-Agent Workbench · One Prism, Eight Agents";
export const PRISMUX_BOOT_SPLASH_LETTERS = ["P", "r", "i", "s", "m", "u", "x"] as const;
export const PRISMUX_BOOT_LETTER_DELAYS_SEC = [
  0.1, 0.205, 0.31, 0.415, 0.521, 0.626, 0.731,
] as const;
export const PRISMUX_BOOT_CUBE_FACE_INDICES = [1, 2, 3, 4, 5, 6] as const;
export const PRISMUX_BOOT_SPLASH_MIN_DURATION_MS = 5000;
export const PRISMUX_BOOT_SPLASH_FADE_MS = 600;
export const PRISMUX_BOOT_SPLASH_MINIMAL_FADE_MS = 220;
export const PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS = 180;
export const PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS = 5000;
export const PRISMUX_BOOT_SPLASH_WARMUP_MAX_MS = 350;
export const PRISMUX_BOOT_SPLASH_MAX_DPR = 1.5;
export const PRISMUX_BOOT_SPLASH_MAX_GL_DPR = 1.35;
export const PRISMUX_BOOT_SPLASH_MAX_DT_MS = 32;
export const PRISMUX_BOOT_PRISM_X = 0.195;
export const PRISMUX_BOOT_PRISM_Y = 0.56;
export type PrismuxBootSplashMode = "cinematic" | "minimal";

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

export interface BootAgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly lightColor: string;
  readonly rgbVec: readonly [number, number, number];
  readonly lightVec: readonly [number, number, number];
  readonly glowRgba: string;
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly z: number;
  readonly depth: number;
  readonly revealDelay: number;
  readonly beamDelay: number;
  readonly floatDur: number;
  readonly floatPhase: number;
  readonly width: number;
  readonly height: number;
}

export const PRISMUX_BOOT_AGENTS: ReadonlyArray<BootAgentDescriptor> = [
  {
    id: "glm",
    name: "GLM",
    color: "#FF386B",
    lightColor: "#E11D48",
    rgbVec: [1.0, 0.22, 0.42],
    lightVec: [0.88, 0.08, 0.28],
    glowRgba: "255, 56, 107",
    x: 43.5,
    y: 16.2,
    scale: 0.88,
    z: 2,
    depth: 0.42,
    revealDelay: 1.12,
    beamDelay: 0.9,
    floatDur: 5.4,
    floatPhase: 0.1,
    width: 433,
    height: 620,
  },
  {
    id: "claude",
    name: "Claude",
    color: "#FF7828",
    lightColor: "#EA580C",
    rgbVec: [1.0, 0.47, 0.16],
    lightVec: [0.92, 0.32, 0.02],
    glowRgba: "255, 120, 40",
    x: 65.5,
    y: 16.3,
    scale: 0.88,
    z: 3,
    depth: 0.5,
    revealDelay: 1.22,
    beamDelay: 0.97,
    floatDur: 6.1,
    floatPhase: 1.4,
    width: 411,
    height: 620,
  },
  {
    id: "grok",
    name: "Grok",
    color: "#FFD038",
    lightColor: "#D97706",
    rgbVec: [1.0, 0.82, 0.22],
    lightVec: [0.86, 0.48, 0.0],
    glowRgba: "255, 208, 56",
    x: 89.5,
    y: 17.4,
    scale: 0.9,
    z: 2,
    depth: 0.46,
    revealDelay: 1.32,
    beamDelay: 1.04,
    floatDur: 5.8,
    floatPhase: 2.3,
    width: 491,
    height: 620,
  },
  {
    id: "gpt",
    name: "GPT",
    color: "#2CEAA3",
    lightColor: "#059669",
    rgbVec: [0.17, 0.92, 0.64],
    lightVec: [0.02, 0.62, 0.42],
    glowRgba: "44, 234, 163",
    x: 51.0,
    y: 49.7,
    scale: 0.92,
    z: 5,
    depth: 0.78,
    revealDelay: 1.06,
    beamDelay: 1.11,
    floatDur: 5.2,
    floatPhase: 0.8,
    width: 462,
    height: 620,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    color: "#14D8FF",
    lightColor: "#0284C7",
    rgbVec: [0.08, 0.85, 1.0],
    lightVec: [0.0, 0.54, 0.86],
    glowRgba: "20, 216, 255",
    x: 71.5,
    y: 50.3,
    scale: 0.92,
    z: 5,
    depth: 0.84,
    revealDelay: 1.26,
    beamDelay: 1.18,
    floatDur: 5.6,
    floatPhase: 1.9,
    width: 520,
    height: 620,
  },
  {
    id: "qwen",
    name: "Qwen",
    color: "#5276FF",
    lightColor: "#2563EB",
    rgbVec: [0.32, 0.46, 1.0],
    lightVec: [0.15, 0.36, 0.94],
    glowRgba: "82, 118, 255",
    x: 90.0,
    y: 55.0,
    scale: 0.91,
    z: 3,
    depth: 0.58,
    revealDelay: 1.44,
    beamDelay: 1.25,
    floatDur: 6.4,
    floatPhase: 3.1,
    width: 473,
    height: 620,
  },
  {
    id: "gemini",
    name: "Gemini",
    color: "#A855F7",
    lightColor: "#7C3AED",
    rgbVec: [0.66, 0.33, 0.97],
    lightVec: [0.5, 0.18, 0.92],
    glowRgba: "168, 85, 247",
    x: 68.5,
    y: 83.6,
    scale: 0.89,
    z: 4,
    depth: 0.72,
    revealDelay: 1.38,
    beamDelay: 1.32,
    floatDur: 5.0,
    floatPhase: 2.7,
    width: 436,
    height: 620,
  },
  {
    id: "kimi",
    name: "Kimi",
    color: "#F464D8",
    lightColor: "#C026D3",
    rgbVec: [0.96, 0.39, 0.85],
    lightVec: [0.78, 0.12, 0.78],
    glowRgba: "244, 100, 216",
    x: 45.0,
    y: 83.5,
    scale: 0.89,
    z: 4,
    depth: 0.68,
    revealDelay: 1.18,
    beamDelay: 1.39,
    floatDur: 5.9,
    floatPhase: 0.5,
    width: 453,
    height: 620,
  },
];

declare global {
  interface Window {
    __pmxBootSplashStartedAt?: number;
    __pmxBootSplashDispose?: (() => void) | undefined;
    __pmxBootSplashMode?: PrismuxBootSplashMode;
    __pmxCinematicBootSplash?: boolean;
    __pmxSkipBootSplash?: boolean;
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

export function resolveBootAgentSrc(agentId: string): string {
  if (typeof window !== "undefined" && window.location?.protocol === "file:") {
    return `./boot-agents/${agentId}.webp`;
  }
  return `/boot-agents/${agentId}.webp`;
}

export function computeAgentEnterOffset(agent: BootAgentDescriptor): {
  readonly enterX: string;
  readonly enterY: string;
} {
  const dx = agent.x - PRISMUX_BOOT_PRISM_X * 100;
  const dy = agent.y - PRISMUX_BOOT_PRISM_Y * 100;
  const len = Math.hypot(dx, dy) || 1;
  return {
    enterX: `${((-dx / len) * 68).toFixed(1)}px`,
    enterY: `${((-dy / len) * 68).toFixed(1)}px`,
  };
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

export const stageDisposers = new WeakMap<HTMLElement, () => void>();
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

export function readCinematicBootSplashPreference(): boolean {
  if (
    typeof document !== "undefined" &&
    document.documentElement?.dataset?.pmxCinematicBootSplash === "1"
  ) {
    return true;
  }
  if (typeof window !== "undefined") {
    if (window.__pmxCinematicBootSplash === true) {
      return true;
    }
    if (window.__pmxCinematicBootSplash === false) {
      return false;
    }
    try {
      const raw = getBrowserLocalStorage()?.getItem(APPEARANCE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { enableCinematicBootSplash?: unknown };
        if (parsed && typeof parsed === "object" && parsed.enableCinematicBootSplash === true) {
          return true;
        }
      }
    } catch {}
  }
  return false;
}
