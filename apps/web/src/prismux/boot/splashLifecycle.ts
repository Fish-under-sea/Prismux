import { normalizeBootSplashSettings, type BootSplashStyle } from "@prismux/protocol";
import { msg } from "gt-react";
import { getActiveLocale, m } from "~/i18n/messages";
import { minimalStages, mountMinimalBootSplash } from "../prismuxSignatureIntro";
import {
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PRISMUX_BOOT_SPLASH_COMPLETE_EVENT,
  PRISMUX_BOOT_SPLASH_MIN_DURATION_MS,
  PRISMUX_BOOT_SPLASH_FADE_MS,
  PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS,
  setBootSplashActiveFlag,
  bindBootSkip,
  clearBootSkip,
  readBootSplashSettings,
  stageDisposers,
  nowMs,
  prefersReducedMotion,
  bootSkipHint,
  type PrismuxBootSplashMode,
  readCinematicBootSplashPreference,
} from "./splashModel";
import { createSplashOverlay } from "./splashOverlay";
import { scheduleCinematicStage } from "./scheduleCinematicStage";

export function resolveBootSplashSkipHint(locale?: string): string {
  return bootSkipHint(locale ?? getActiveLocale() ?? "en");
}

function previewLabels() {
  return {
    loading: m(msg("Prismux loading")),
    cube: m(msg("Prismux loading cube")),
    skip: resolveBootSplashSkipHint(),
  };
}

/** 兼容旧接口，旧字段仅表示星河模式的反向值。 */
export { readCinematicBootSplashPreference };
export function readSkipBootSplashPreference(): boolean {
  return !readCinematicBootSplashPreference();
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
    stageDisposers.get(splash)?.();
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
  const skip = options.minDisplayMs === 0;
  if (active?.splash === splash && !skip) return active.done;

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const current: Dismissal = { splash, done, finish: resolveDone };
  const previous = active;
  if (previous) {
    clearTimeout(previous.timer);
    void done.then(previous.finish);
  }
  active = current;
  const minimal =
    splash.dataset.splashMode === "minimal" ||
    (splash.dataset.splashMode !== "cinematic" && !readCinematicBootSplashPreference());
  const reduced = prefersReducedMotion();
  if (!skip) bindManualSkip(splash);

  if (minimal && !skip) {
    const controller =
      minimalStages.get(splash) ??
      mountMinimalBootSplash(splash, readBootSplashSettings().bootSplashStyle);
    void controller
      .reveal(() => {
        setBootSplashActiveFlag(false);
        window.dispatchEvent?.(new CustomEvent("prismux:boot-splash-revealed"));
      })
      .then(() => {
        if (active === current) removeSplash(splash);
      });
    return done;
  }

  if (minimal) minimalStages.get(splash)?.stop();
  const duration = options.minDisplayMs ?? (reduced ? 180 : PRISMUX_BOOT_SPLASH_MIN_DURATION_MS);
  const fade =
    options.fadeDurationMs ??
    (reduced
      ? 120
      : minimal
        ? PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS
        : PRISMUX_BOOT_SPLASH_FADE_MS);
  const start = window.__pmxBootSplashStartedAt;
  const elapsed =
    typeof start === "number" && Number.isFinite(start) ? Math.max(0, nowMs() - start) : duration;
  const remaining = Math.round((duration >= fade ? duration - fade : duration) - elapsed);

  const startFadeOut = () => {
    if (active !== current) return;
    setBootSplashActiveFlag(false);
    if (fade <= 0) return removeSplash(splash);
    splash.dataset.pmxBootSplashState = "leaving";
    splash.classList.add("pmx-boot-splash-leaving");
    current.timer = setTimeout(() => removeSplash(splash), fade);
  };
  if (remaining > 0) current.timer = setTimeout(startFadeOut, remaining);
  else startFadeOut();
  return done;
}

/** 预览不写入偏好，自动播放关闭时也可用。星河模式保留 0 或 Infinity 常驻演播。 */
export function showPrismuxBootSplashPreview(
  durationMs?: number,
  mode?: PrismuxBootSplashMode,
  style?: BootSplashStyle,
): () => void {
  if (typeof document === "undefined" || !document.body) return () => {};
  disposeSplash(document.getElementById(PRISMUX_BOOT_SPLASH_ID));

  const resolvedMode = mode ?? (readCinematicBootSplashPreference() ? "cinematic" : "minimal");
  const duration = durationMs ?? PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS;
  const overlay = createSplashOverlay(resolvedMode, previewLabels(), true, duration);
  document.body.appendChild(overlay);
  if (resolvedMode === "minimal") {
    setBootSplashActiveFlag(true);
    const selected = normalizeBootSplashSettings(
      { bootSplashStyle: style },
      readBootSplashSettings(),
    );
    mountMinimalBootSplash(overlay, selected.bootSplashStyle, durationMs);
    void dismissPrismuxBootSplash();
  } else {
    window.__pmxBootSplashStartedAt = nowMs();
    scheduleCinematicStage(overlay);
    if (Number.isFinite(duration) && duration > 0) {
      void dismissPrismuxBootSplash({ minDisplayMs: duration });
    } else {
      bindManualSkip(overlay);
    }
  }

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
