import { normalizeBootSplashSettings, type BootSplashStyle } from "@prismux/protocol";
import { msg } from "gt-react";
import { getActiveLocale, m } from "~/i18n/messages";
import { minimalStages, mountMinimalBootSplash } from "../prismuxSignatureIntro";
import {
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PRISMUX_BOOT_SPLASH_COMPLETE_EVENT,
  setBootSplashActiveFlag,
  bindBootSkip,
  clearBootSkip,
  readBootSplashSettings,
  prefersReducedMotion,
  bootSkipHint,
  type PrismuxBootSplashMode,
} from "./splashModel";
import { createSplashOverlay } from "./splashOverlay";

export function resolveBootSplashSkipHint(locale?: string): string {
  return bootSkipHint(locale ?? getActiveLocale() ?? "en");
}

function previewLabels() {
  return {
    loading: m(msg("Prismux loading")),
    skip: resolveBootSplashSkipHint(),
  };
}

export interface DismissBootSplashOptions {
  readonly minDisplayMs?: number;
  readonly fadeDurationMs?: number;
  readonly immediate?: boolean;
}

interface Dismissal {
  readonly splash: HTMLElement;
  readonly done: Promise<void>;
  readonly finish: () => void;
  skipping?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

let active: Dismissal | null = null;

function disposeSplash(splash: HTMLElement | null) {
  if (active) {
    clearTimeout(active.timer);
    active.finish();
    active = null;
  }
  if (splash) {
    clearBootSkip(splash);
    minimalStages.get(splash)?.stop();
  }
  const dispose = window.__pmxBootSplashDispose;
  window.__pmxBootSplashDispose = undefined;
  dispose?.();
  setBootSplashActiveFlag(false);
  splash?.remove();
}

function removeSplash(splash: HTMLElement) {
  if (document.getElementById(PRISMUX_BOOT_SPLASH_ID) !== splash) return;
  disposeSplash(splash);
  window.dispatchEvent?.(new CustomEvent(PRISMUX_BOOT_SPLASH_COMPLETE_EVENT));
}

function bindManualSkip(splash: HTMLElement) {
  bindBootSkip(splash, () => {
    if (splash.classList.contains("pmx-boot-splash-leaving")) return;
    splash.classList.add("pmx-boot-splash-skipping");
    void dismissPrismuxBootSplash({
      minDisplayMs: 0,
      fadeDurationMs: prefersReducedMotion() ? 40 : PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
    });
  });
}

/** 冷启动、重复挂载和跳过共用同一份完成通知。新预览不会被上次的定时器撤下。 */
export function dismissPrismuxBootSplash(options: DismissBootSplashOptions = {}): Promise<void> {
  if (typeof document === "undefined") return Promise.resolve();
  const splash = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
  if (!splash) {
    disposeSplash(null);
    return Promise.resolve();
  }
  if (options.immediate) {
    removeSplash(splash);
    return Promise.resolve();
  }
  if (!active || active.splash !== splash) {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    active = { splash, done, finish };
    if (options.minDisplayMs !== 0) {
      bindManualSkip(splash);
      const current = active;
      const controller =
        minimalStages.get(splash) ??
        mountMinimalBootSplash(splash, readBootSplashSettings().bootSplashStyle);
      void controller
        .reveal(() => {
          setBootSplashActiveFlag(false);
          window.dispatchEvent?.(new CustomEvent("prismux:boot-splash-revealed"));
        })
        .then(() => {
          if (active === current && !current.skipping) removeSplash(splash);
        });
    }
  }
  const current = active;
  if (options.minDisplayMs === 0 && !current.skipping) {
    current.skipping = true;
    minimalStages.get(splash)?.stop();
    setBootSplashActiveFlag(false);
    const fade = options.fadeDurationMs ?? PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS;
    if (fade <= 0) removeSplash(splash);
    else {
      splash.dataset.pmxBootSplashState = "leaving";
      splash.classList.add("pmx-boot-splash-leaving");
      current.timer = setTimeout(() => removeSplash(splash), fade);
    }
  }
  return current.done;
}

/** 保留旧预览接口的参数位置，历史模式参数不再改变开屏样式。 */
export function showPrismuxBootSplashPreview(
  durationMs?: number,
  _mode?: PrismuxBootSplashMode,
  style?: BootSplashStyle,
): () => void {
  if (typeof document === "undefined" || !document.body) return () => {};
  disposeSplash(document.getElementById(PRISMUX_BOOT_SPLASH_ID));
  const overlay = createSplashOverlay(previewLabels(), true);
  document.body.appendChild(overlay);
  const selected = normalizeBootSplashSettings(
    { bootSplashStyle: style },
    readBootSplashSettings(),
  );
  mountMinimalBootSplash(overlay, selected.bootSplashStyle, durationMs);
  void dismissPrismuxBootSplash();
  return () => removeSplash(overlay);
}

/** React 首帧只接管仍在场的冷启动动画，保留提前跳过的原计时。 */
export function installPrismuxBootSplashLifecycle(): void {
  if (typeof window === "undefined") return;
  window.__prismuxShowBootSplash = showPrismuxBootSplashPreview;
  const scheduleDismiss = () => {
    const splash = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
    if (splash?.dataset.pmxBootPreview || splash?.classList.contains("pmx-boot-splash-skipping"))
      return;
    void dismissPrismuxBootSplash();
  };
  if (typeof window.requestAnimationFrame === "function")
    window.requestAnimationFrame(scheduleDismiss);
  else scheduleDismiss();
}
