import { msg } from "gt-react";
import { getActiveLocale, m } from "~/i18n/messages";
import {
  mountMinimalSignatureSplash,
  PRISMUX_SIGNATURE_TOTAL_DURATION_MS,
  setBootBrandPendingState,
  type SignatureSplashController,
} from "../prismuxSignatureIntro";
import {
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PRISMUX_BOOT_SPLASH_COMPLETE_EVENT,
  PRISMUX_BOOT_SPLASH_MIN_DURATION_MS,
  PRISMUX_BOOT_SPLASH_FADE_MS,
  PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS,
  setBootSplashActiveFlag,
  coldSkipListeners,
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

let activeSignatureController: SignatureSplashController | null = null;
let activeSignaturePromise: Promise<void> | null = null;

function disposeBootSplashRuntime(splash: HTMLElement | null): void {
  if (activeSignatureController !== null) {
    const sigCtrl = activeSignatureController;
    activeSignatureController = null;
    activeSignaturePromise = null;
    try {
      sigCtrl.stop({ restoreBrand: true });
    } catch {}
  }
  if (typeof window !== "undefined" && typeof window.__pmxSigBootStopColdWriter === "function") {
    const stopColdWriter = window.__pmxSigBootStopColdWriter;
    window.__pmxSigBootStopColdWriter = undefined;
    try {
      stopColdWriter();
    } catch {}
  }
  if (splash) {
    const disposer = stageDisposers.get(splash);
    if (disposer) {
      stageDisposers.delete(splash);
      try {
        disposer();
      } catch {}
    }
  }
  if (typeof window !== "undefined" && typeof window.__pmxBootSplashDispose === "function") {
    const coldStartDispose = window.__pmxBootSplashDispose;
    window.__pmxBootSplashDispose = undefined;
    try {
      coldStartDispose();
    } catch {}
  }
  setBootBrandPendingState(false, false);
  setBootSplashActiveFlag(false);
}

let activeDelayTimer: ReturnType<typeof setTimeout> | null = null;
let activeRemoveTimer: ReturnType<typeof setTimeout> | null = null;
let activeManualSkipCleanup: (() => void) | null = null;

function clearManualSkipListeners(): void {
  if (activeManualSkipCleanup !== null) {
    const cleanup = activeManualSkipCleanup;
    activeManualSkipCleanup = null;
    try {
      cleanup();
    } catch {}
  }
}

function clearBootSplashTimers(): void {
  if (activeDelayTimer !== null) {
    clearTimeout(activeDelayTimer);
    activeDelayTimer = null;
  }
  if (activeRemoveTimer !== null) {
    clearTimeout(activeRemoveTimer);
    activeRemoveTimer = null;
  }
}

/**
 * 读取是否开启 AI 娘星河复杂开屏演播（默认 `false`，即默认播放极简手写签名-烟雾汇聚开屏）。
 */
export { readCinematicBootSplashPreference };

/**
 * 读取极简开屏偏好（默认 `true` 表示极简签名开屏；开启 AI 娘星河开关时为 `false`）。
 */
export function readSkipBootSplashPreference(): boolean {
  return !readCinematicBootSplashPreference();
}

function bindManualSkipListeners(splash: HTMLElement): void {
  clearManualSkipListeners();
  if (typeof window === "undefined") return;

  const triggerSkip = () => {
    const current = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
    if (!current || current.classList?.contains("pmx-boot-splash-leaving")) return;
    current.classList?.add("pmx-boot-splash-skipping");
    void dismissPrismuxBootSplash({
      minDisplayMs: 0,
      fadeDurationMs: prefersReducedMotion() ? 40 : PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
    });
  };

  const onClick = () => {
    triggerSkip();
  };
  const onKeyDown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    if (
      key === "Escape" &&
      !(event as KeyboardEvent).isComposing &&
      (event as KeyboardEvent).keyCode !== 229
    ) {
      triggerSkip();
    }
  };

  splash.addEventListener?.("click", onClick);
  window.addEventListener?.("keydown", onKeyDown);
  activeManualSkipCleanup = () => {
    splash.removeEventListener?.("click", onClick);
    window.removeEventListener?.("keydown", onKeyDown);
  };
}

export interface DismissBootSplashOptions {
  readonly minDisplayMs?: number;
  readonly fadeDurationMs?: number;
  readonly immediate?: boolean;
}

function notifyBootSplashComplete(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(PRISMUX_BOOT_SPLASH_COMPLETE_EVENT));
    } catch {}
  }
}

function runMinimalSignatureHandoff(
  splash: HTMLElement,
  options: {
    readonly resumeStartedAtMs?: number | null;
    readonly reducedMotion?: boolean;
    readonly speed?: number;
  },
): Promise<void> {
  // 温和停止冷启动写字器（保留已绘制的 SVG 笔画以便无缝续播），且严禁提前解除 #root 与液态玻璃冻结！
  if (typeof window !== "undefined" && typeof window.__pmxSigBootStopColdWriter === "function") {
    const stopCold = window.__pmxSigBootStopColdWriter;
    window.__pmxSigBootStopColdWriter = undefined;
    try {
      stopCold();
    } catch {}
  }
  if (typeof window !== "undefined") {
    // 不直接调用冷启动 dispose（它会提前删掉 data-pmx-boot-splash-active="1"），统一交由后续阶段控制解冻
    window.__pmxBootSplashDispose = undefined;
  }
  setBootSplashActiveFlag(true);

  let resolvePromise: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });

  const notifySplashRevealed = () => {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      try {
        window.dispatchEvent(new CustomEvent("prismux:boot-splash-revealed"));
      } catch {}
    }
  };

  const controller = mountMinimalSignatureSplash(splash, {
    resumeStartedAtMs: options.resumeStartedAtMs,
    reducedMotion: options.reducedMotion,
    speed: options.speed,
    onBeforeRevealWorkbench() {
      setBootSplashActiveFlag(false);
      notifySplashRevealed();
    },
    onComplete() {
      if (activeSignatureController === controller) {
        activeSignatureController = null;
        activeSignaturePromise = null;
      }
      clearManualSkipListeners();
      setBootSplashActiveFlag(false);
      notifySplashRevealed();
      setBootBrandPendingState(false, false);
      splash.remove();
      notifyBootSplashComplete();
      resolvePromise?.();
      resolvePromise = null;
    },
  });

  activeSignatureController = controller;
  activeSignaturePromise = donePromise;
  bindManualSkipListeners(splash);
  return donePromise;
}

/**
 * 退出并收尾 `#pmx-boot-splash`：
 * - 默认极简签名模式：无缝接管冷启动落笔，完成 WebGL 烟雾模糊并汇聚至左上角 Logo 后自然退场；
 * - AI 娘星河模式：保持 5s 演播（4.4s + 600ms 淡出），淡出前提前解冻 `#root`。
 */
export function dismissPrismuxBootSplash(options: DismissBootSplashOptions = {}): Promise<void> {
  if (typeof document === "undefined") {
    return Promise.resolve();
  }
  const splash = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
  if (!splash) {
    clearBootSplashTimers();
    clearManualSkipListeners();
    disposeBootSplashRuntime(null);
    return Promise.resolve();
  }

  const isMinimalMode =
    splash.dataset?.splashMode === "minimal" ||
    (splash.dataset?.splashMode !== "cinematic" && !readCinematicBootSplashPreference());
  const reduced = prefersReducedMotion();

  if (isMinimalMode) {
    clearBootSplashTimers();
    if (options.immediate) {
      clearManualSkipListeners();
      disposeBootSplashRuntime(splash);
      splash.remove();
      notifyBootSplashComplete();
      return Promise.resolve();
    }
    const skipFadeMs =
      options.fadeDurationMs ?? (reduced ? 40 : PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS);

    // 若极简签名动画已在运行：手动跳过（minDisplayMs === 0）走极速退场，否则等待自然汇聚收官
    if (activeSignatureController !== null) {
      if (options.minDisplayMs === 0) {
        const promise = activeSignaturePromise ?? Promise.resolve();
        activeSignatureController.fastSkip(skipFadeMs);
        return promise;
      }
      return activeSignaturePromise ?? Promise.resolve();
    }

    // 若显式要求立即跳过（minDisplayMs === 0），直接快速淡出
    if (options.minDisplayMs === 0) {
      setBootSplashActiveFlag(false);
      setBootBrandPendingState(false, false);
      if (splash.dataset) {
        splash.dataset.pmxBootSplashState = "leaving";
      }
      splash.classList?.add("pmx-boot-splash-leaving");
      return new Promise<void>((resolve) => {
        activeRemoveTimer = setTimeout(() => {
          activeRemoveTimer = null;
          clearManualSkipListeners();
          disposeBootSplashRuntime(splash);
          splash.remove();
          notifyBootSplashComplete();
          resolve();
        }, skipFadeMs);
      });
    }

    // 冷启动首次接管：仅当冷启动落笔已真实在可见帧开跑时才读取 __pmxSigBootStartedAt 续播，
    // 若仍处于可见帧前的 paused 态则由 mountMinimalSignatureSplash 从 t=0 完整起笔
    const coldStartedAt =
      typeof window !== "undefined" &&
      typeof window.__pmxSigBootStartedAt === "number" &&
      Number.isFinite(window.__pmxSigBootStartedAt)
        ? window.__pmxSigBootStartedAt
        : null;

    return runMinimalSignatureHandoff(splash, {
      resumeStartedAtMs: coldStartedAt,
      reducedMotion: reduced,
    });
  }

  clearBootSplashTimers();

  const minDisplayMs = options.immediate
    ? 0
    : (options.minDisplayMs ?? (reduced ? 180 : PRISMUX_BOOT_SPLASH_MIN_DURATION_MS));
  const fadeDurationMs = options.immediate
    ? 0
    : (options.fadeDurationMs ?? (reduced ? 120 : PRISMUX_BOOT_SPLASH_FADE_MS));

  const startedAt =
    typeof window !== "undefined" &&
    typeof window.__pmxBootSplashStartedAt === "number" &&
    Number.isFinite(window.__pmxBootSplashStartedAt)
      ? window.__pmxBootSplashStartedAt
      : null;
  const elapsed = startedAt !== null ? Math.max(0, nowMs() - startedAt) : minDisplayMs;
  const fadeStartTargetMs =
    fadeDurationMs > 0 && minDisplayMs >= fadeDurationMs
      ? minDisplayMs - fadeDurationMs
      : minDisplayMs;
  const remainingMs = Math.max(0, Math.round(fadeStartTargetMs - elapsed));

  return new Promise<void>((resolve) => {
    const finalizeRemoval = (node: HTMLElement) => {
      clearManualSkipListeners();
      disposeBootSplashRuntime(node);
      node.remove();
      notifyBootSplashComplete();
      resolve();
    };

    const startFadeOut = () => {
      activeDelayTimer = null;
      // Restore #root animations & liquid-glass blur BEFORE fade-out exposes the workbench.
      setBootSplashActiveFlag(false);
      const current = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
      if (!current) {
        clearManualSkipListeners();
        disposeBootSplashRuntime(null);
        resolve();
        return;
      }
      if (fadeDurationMs <= 0) {
        finalizeRemoval(current);
        return;
      }
      if (current.dataset) {
        current.dataset.pmxBootSplashState = "leaving";
      }
      current.classList?.add("pmx-boot-splash-leaving");
      activeRemoveTimer = setTimeout(() => {
        activeRemoveTimer = null;
        finalizeRemoval(current);
      }, fadeDurationMs);
    };

    if (remainingMs <= 0) {
      startFadeOut();
    } else {
      bindManualSkipListeners(splash);
      activeDelayTimer = setTimeout(startFadeOut, remainingMs);
    }
  });
}

/**
 * 全屏重播开屏动画（`window.__prismuxShowBootSplash(durationMs?, mode?)`）：
 * - `mode === "minimal"`（或未传且当前为默认极简模式）：完整播放手写签名 → WebGL 烟雾模糊 → 左上角 Logo 汇聚；
 * - `mode === "cinematic"`（或未传且用户开启了 AI 娘星河开关）：播放 V4.2 5s AI 娘星河棱镜演播。
 * 传入 `durationMs === 0` 或 `Infinity` 时（仅对 cinematic 模式生效）保持常驻直至手动卸载。
 */
export function showPrismuxBootSplashPreview(
  durationMs?: number,
  mode?: PrismuxBootSplashMode,
): () => void {
  if (typeof document === "undefined" || !document.body) {
    return () => {};
  }
  clearBootSplashTimers();
  clearManualSkipListeners();
  const existing = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
  disposeBootSplashRuntime(existing);
  existing?.remove();

  const resolvedMode: PrismuxBootSplashMode =
    mode ?? (readCinematicBootSplashPreference() ? "cinematic" : "minimal");

  if (resolvedMode === "minimal") {
    const overlay = createSplashOverlay("minimal", previewLabels(), true);
    if (typeof window !== "undefined") {
      window.__pmxBootSplashStartedAt = nowMs();
      window.__pmxSigBootStartedAt = window.__pmxBootSplashStartedAt;
    }
    document.body.appendChild(overlay);
    const speed =
      typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
        ? Math.max(0.35, Math.min(3, PRISMUX_SIGNATURE_TOTAL_DURATION_MS / durationMs))
        : 1;
    void runMinimalSignatureHandoff(overlay, {
      resumeStartedAtMs: null,
      reducedMotion: prefersReducedMotion(),
      speed,
    });
    return () => {
      void dismissPrismuxBootSplash({ immediate: true });
    };
  }

  const effectiveDurationMs = durationMs ?? PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS;
  const overlay = createSplashOverlay("cinematic", previewLabels(), true, effectiveDurationMs);
  if (typeof window !== "undefined") {
    window.__pmxBootSplashStartedAt = nowMs();
  }
  document.body.appendChild(overlay);
  scheduleCinematicStage(overlay);
  bindManualSkipListeners(overlay);

  if (Number.isFinite(effectiveDurationMs) && effectiveDurationMs > 0) {
    void dismissPrismuxBootSplash({ minDisplayMs: effectiveDurationMs });
  }

  return () => {
    void dismissPrismuxBootSplash({ immediate: true });
  };
}

/**
 * Installs the verification preview hook on `window` and schedules smooth dismissal of the
 * cold-start `#pmx-boot-splash` right after React mounts its first frame.
 */
export function installPrismuxBootSplashLifecycle(): void {
  if (typeof window !== "undefined") {
    window.__prismuxShowBootSplash = showPrismuxBootSplashPreview;
  }
  const scheduleDismiss = () => {
    const splash =
      typeof document !== "undefined" && document.getElementById(PRISMUX_BOOT_SPLASH_ID);
    if (splash) {
      // 冷启动已安排了退场，保留原计时和唯一一次完成事件。
      if (splash.classList?.contains("pmx-boot-splash-skipping")) return;
      coldSkipListeners.get(splash)?.();
    }
    void dismissPrismuxBootSplash();
  };
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      scheduleDismiss();
    });
  } else {
    scheduleDismiss();
  }
}
