import type { BootSplashStyle } from "@prismux/protocol";
import { BOOT_ART, clamp, paintBootArt, paintBootBackdrop, smooth } from "./boot/minimalArtwork";
import { canScheduleArtwork, scheduleArtwork, type ArtworkWorker } from "./boot/scheduleArtwork";
import { createWordmarkFlight, type IntroFrame } from "./boot/wordmarkFlight";
import { nowMs, prefersReducedMotion, PRISMUX_BOOT_SPLASH_MAX_DPR } from "./boot/splashModel";

const HOLD_MS = 280;
const FLIGHT_MS = 1080;
const SETTLE_MS = 180;
const SETTINGS_VIEWPORT = '[data-slot="app-route-modal-viewport"]:has(#boot-splash)';

function inViewport(rect: DOMRect) {
  return (
    rect.width >= 2 &&
    rect.height >= 2 &&
    rect.left >= 0 &&
    rect.top >= 0 &&
    rect.right <= window.innerWidth &&
    rect.bottom <= window.innerHeight
  );
}

/** 侧栏还包含一个仅用于测量的隐藏副本。只交接给有实际位置、未被其他弹窗遮挡的正式字标。 */
function visibleWordmark(splash: HTMLElement, portal?: HTMLElement | null) {
  for (const word of document.querySelectorAll<HTMLElement>('[data-pmx-brand-wordmark="true"]')) {
    const rect = word.getBoundingClientRect();
    if (
      !inViewport(rect) ||
      (word.checkVisibility &&
        !word.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        }))
    )
      continue;
    const visible = document
      .elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      .find(
        (node) =>
          !splash.contains(node) &&
          !(portal && (portal.contains(node) || node.parentElement === portal)),
      );
    if (visible && (word.contains(visible) || visible === word.parentElement)) return word;
  }
  return null;
}

function makeHandoff(splash: HTMLElement, word: HTMLElement) {
  const copy = word.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-pmx-brand-wordmark");
  copy.removeAttribute("id");
  copy.setAttribute("aria-hidden", "true");
  copy.dataset.pmxBootWord = "true";
  const font = getComputedStyle(word);
  Object.assign(copy.style, {
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    fontWeight: font.fontWeight,
    lineHeight: font.lineHeight,
    letterSpacing: font.letterSpacing,
    color: font.color,
    display: "block",
    opacity: "0",
  });
  splash.appendChild(copy);
  document.documentElement.dataset.pmxBootBrandPending = "1";
  return { word, copy, font };
}

export interface MinimalBootController {
  reveal: (onBeforeReveal?: () => void) => Promise<void>;
  stop: () => void;
}

export const minimalStages = new WeakMap<HTMLElement, MinimalBootController>();

/** 冷启动和设置预览共用时钟。完整绘制与主界面就绪两者都满足后才开始交接。 */
export function mountMinimalBootSplash(
  splash: HTMLElement,
  style: BootSplashStyle,
  durationMs?: number,
): MinimalBootController {
  const theme = BOOT_ART[style];
  const total = theme.drawMs + HOLD_MS + FLIGHT_MS + SETTLE_MS;
  const speed =
    durationMs && Number.isFinite(durationMs) && durationMs > 0
      ? clamp(total / durationMs, 0.35, 3)
      : 1;
  const reduced = prefersReducedMotion();
  delete window.__pmxBootSplashStartedAt;
  splash.dataset.bootSplashStyle = style;
  const backdrop = splash.querySelector<HTMLCanvasElement>('[data-pmx-boot-backdrop="true"]');
  let art = splash.querySelector<HTMLCanvasElement>('[data-pmx-boot-art="true"]');
  const bg = backdrop?.getContext("2d");
  let fg: CanvasRenderingContext2D | null = null;
  let worker: ArtworkWorker | null = null;
  let flight: ReturnType<typeof createWordmarkFlight> | undefined;
  let handoff: ReturnType<typeof makeHandoff> | undefined;
  let lastTarget: DOMRect | null = null;
  let nextWordCheck = 0;
  let portal: HTMLElement | null | undefined;
  const view: IntroFrame = { width: 0, height: 0, dpr: 0, scale: 1, light: false };
  let ready = false,
    drawn = false,
    revealing = false,
    stopped = false;
  let elapsed = 0,
    previous: number | null = null;
  let frame = 0;
  let staticTimer: ReturnType<typeof setTimeout> | undefined;
  let beforeReveal: (() => void) | undefined;
  let finish: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  function restoreWord() {
    if (!handoff) return;
    handoff.copy.remove();
    handoff = undefined;
    delete document.documentElement.dataset.pmxBootBrandPending;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    window.cancelAnimationFrame(frame);
    clearTimeout(staticTimer);
    document.removeEventListener?.("visibilitychange", visibility);
    window.removeEventListener("resize", resize);
    worker?.stop();
    flight?.dispose();
    restoreWord();
    if (portal) delete portal.dataset.pmxBootPreviewBehind;
    minimalStages.delete(splash);
    finish();
  }

  function finishStatic() {
    if (!ready || staticTimer !== undefined) return;
    staticTimer = setTimeout(
      () => {
        beforeReveal?.();
        stop();
      },
      splash.dataset.pmxBootPreview ? 650 : 120,
    );
  }

  function fallback() {
    worker?.stop();
    restoreWord();
    if (portal) delete portal.dataset.pmxBootPreviewBehind;
    delete splash.dataset.pmxBootPainted;
    splash.dataset.pmxBootStatic = "1";
    finishStatic();
  }

  function drawingSize() {
    const resolution = Math.min(3, view.scale * view.dpr);
    return {
      width: Math.max(1, Math.round(620 * resolution)),
      height: Math.max(1, Math.round(260 * resolution)),
      light: view.light,
    };
  }

  function resize() {
    if (stopped || !backdrop || !art || !bg) return;
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    const light = !document.documentElement.classList.contains("dark");
    const dpr = Math.min(window.devicePixelRatio || 1, PRISMUX_BOOT_SPLASH_MAX_DPR);
    if (view.width === width && view.height === height && view.light === light && view.dpr === dpr)
      return;
    const scale = Math.min(width / 1140, height / 506);
    Object.assign(view, { width, height, scale, dpr, light });
    const bgScale = Math.min(dpr, 2560 / Math.max(width, height));
    backdrop.width = Math.max(1, Math.round(width * bgScale));
    backdrop.height = Math.max(1, Math.round(height * bgScale));
    paintBootBackdrop(bg, style, light);
    art.style.transform = `translate3d(${width / 2 - 310}px,${height / 2 - 130}px,0) scale(${scale})`;
    const size = drawingSize();
    if (worker) worker.resize(size);
    else {
      art.width = size.width;
      art.height = size.height;
      if (fg && drawn) paintBootArt(fg, style, light, reduced ? theme.key : theme.end);
    }
    splash.dataset.pmxBootPainted = "1";
  }

  function requestFrame() {
    if (!frame && !stopped && document.visibilityState !== "hidden")
      frame = window.requestAnimationFrame(tick);
  }

  function onWorkerComplete() {
    if (stopped) return;
    drawn = true;
    elapsed = theme.drawMs;
    previous = null;
    splash.dataset.pmxBootPhase = "hold";
    if (ready) requestFrame();
  }

  // 已转移的画布不能重新取得上下文，必须在原位置换回普通画布。
  function onWorkerFailure() {
    if (stopped || !art) return;
    worker = null;
    const canvas = art.cloneNode(false) as HTMLCanvasElement;
    art.replaceWith(canvas);
    art = canvas;
    fg = canvas.getContext("2d");
    view.width = 0;
    if (!drawn)
      elapsed = Math.min(
        theme.drawMs,
        (nowMs() - (window.__pmxBootSplashStartedAt ?? nowMs())) * speed,
      );
    requestFrame();
  }

  function beginHandoff() {
    revealing = true;
    beforeReveal?.();
    beforeReveal = undefined;
    // 保留弹窗树、焦点和滚动位置。只让当前外观设置的遮罩暂时退到工作区背后。
    const container = document.querySelector<HTMLElement>(SETTINGS_VIEWPORT)?.parentElement;
    portal =
      container && container !== document.body && !container.contains(splash) ? container : null;
    if (portal) portal.dataset.pmxBootPreviewBehind = "1";
  }

  function advanceHandoff(ms: number) {
    if (!art || !backdrop) return;
    if (!revealing) beginHandoff();
    const t = clamp((ms - HOLD_MS) / FLIGHT_MS);
    const phase = t < 0.36 ? "scatter" : t < 1 ? "gather" : "settle";
    // 窗口从窄变宽时，侧栏会延后挂载字标。散开期间低频重查，起飞前再确认一次。
    const departing = phase === "gather" && splash.dataset.pmxBootPhase === "scatter";
    if (!handoff && ((phase === "scatter" && ms >= nextWordCheck) || departing)) {
      nextWordCheck = ms + 50;
      const word = visibleWordmark(splash, portal);
      if (word) handoff = makeHandoff(splash, word);
    }
    if (!flight) {
      if (!handoff && ms < HOLD_MS) return;
      flight = createWordmarkFlight(splash, style, view.light, handoff?.font);
    }
    if (ms < HOLD_MS) return;
    if (splash.dataset.pmxBootPhase !== phase) splash.dataset.pmxBootPhase = phase;
    if (t >= 1) {
      restoreWord();
      if (portal && ms >= HOLD_MS + FLIGHT_MS + 60 && portal.dataset.pmxBootPreviewBehind === "1") {
        portal.dataset.pmxBootPreviewBehind = "return";
      }
      if (ms >= HOLD_MS + FLIGHT_MS + SETTLE_MS) stop();
      return;
    }
    const rect = handoff?.word.getBoundingClientRect();
    if (handoff && (!rect || !inViewport(rect) || handoff.word.isConnected === false))
      restoreWord();
    // 窗口变化时跟随实际字标。侧栏中途被收起时沿最后一段轨迹淡出，避免弹回屏幕中央。
    if (handoff && rect) lastTarget = rect;
    const { x, y, span } = flight.draw(t, view, lastTarget);
    art.style.opacity = String(1 - smooth(0.025, 0.295, t));
    backdrop.style.opacity = String(1 - smooth(0.24, 0.858, t));
    if (handoff && rect) {
      const copy = handoff.copy;
      copy.style.width = rect.width + "px";
      copy.style.height = rect.height + "px";
      copy.style.transform = `translate3d(${x - rect.width / 2}px,${y - rect.height / 2}px,0) scale(${(span * 432) / rect.width})`;
      copy.style.opacity = String(smooth(0.626, 0.776, t));
    }
  }

  function tick(timestamp: number) {
    frame = 0;
    if (stopped || document.visibilityState === "hidden") return;
    if (!backdrop || !art || !bg || splash.dataset.pmxBootStatic) return fallback();
    try {
      resize();
      if (window.__pmxBootSplashStartedAt === undefined) {
        window.__pmxBootSplashStartedAt = nowMs();
        splash.dataset.pmxBootPhase = "draw";
        if (!reduced) {
          worker = scheduleArtwork(
            art,
            drawingSize(),
            style,
            theme.drawMs / speed,
            onWorkerComplete,
            onWorkerFailure,
          );
          if (worker) return;
        }
      }
      if (previous !== null) elapsed += Math.max(0, timestamp - previous) * speed;
      previous = timestamp;
      if (!drawn) {
        fg ??= art.getContext("2d");
        if (!fg) return fallback();
        const t = reduced ? theme.key : Math.min(elapsed / theme.drawMs, 1) * theme.end;
        paintBootArt(fg, style, view.light, t);
        drawn = reduced || elapsed >= theme.drawMs;
        if (drawn) splash.dataset.pmxBootPhase = "hold";
      }
      if (reduced) return finishStatic();
      if (drawn) {
        if (!ready) {
          elapsed = theme.drawMs;
          previous = null;
          return;
        }
        advanceHandoff(elapsed - theme.drawMs);
      }
    } catch {
      return fallback();
    }
    requestFrame();
  }

  function visibility() {
    window.cancelAnimationFrame(frame);
    frame = 0;
    previous = null;
    const hidden = document.visibilityState === "hidden";
    worker?.setHidden(hidden);
    if (hidden || stopped || (worker && !drawn)) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      requestFrame();
    });
  }

  const controller: MinimalBootController = {
    stop,
    reveal(onBeforeReveal) {
      if (!ready && !stopped) {
        ready = true;
        beforeReveal = onBeforeReveal;
        if (splash.dataset.pmxBootStatic || (reduced && drawn)) finishStatic();
        else if (drawn) requestFrame();
      }
      return done;
    },
  };
  minimalStages.set(splash, controller);
  document.addEventListener?.("visibilitychange", visibility);
  window.addEventListener("resize", resize);
  // 先让工作线程开始取绘制模块，避免与主界面解析和恢复流式对话争抢首帧。
  if (!splash.dataset.pmxBootPreview && !reduced && art && canScheduleArtwork(art)) {
    tick(nowMs());
  } else {
    visibility();
  }
  return controller;
}
