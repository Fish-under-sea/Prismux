import type { BootSplashStyle } from "@prismux/protocol";
import {
  BOOT_ART,
  clamp,
  ease,
  mix,
  norm,
  paintBootArt,
  paintBootBackdrop,
  smooth,
} from "./boot/minimalArtwork";
import {
  nowMs,
  prefersReducedMotion,
  PRISMUX_BOOT_SPLASH_MAX_DPR,
  stageDisposers,
} from "./boot/splashModel";

const REVEAL_AT = 0.726;

/** 只交接给视口内实际露出的字标。收起侧栏、被模态框遮挡等情况下就地淡出。 */
function visibleWordmark(splash: HTMLElement) {
  for (const word of document.querySelectorAll<HTMLElement>('[data-pmx-brand-wordmark="true"]')) {
    const { left, top, width, height } = word.getBoundingClientRect();
    if (
      width < 2 ||
      height < 2 ||
      left < 0 ||
      top < 0 ||
      left + width > window.innerWidth ||
      top + height > window.innerHeight
    )
      continue;
    if (
      word.checkVisibility &&
      !word.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      continue;
    const x = left + width / 2;
    const y = top + height / 2;
    const visible = document.elementsFromPoint(x, y).find((node) => !splash.contains(node));
    if (!visible || !(word.contains(visible) || visible === word.parentElement)) continue;
    return word;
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
  return { word, copy };
}

export interface MinimalBootController {
  reveal: (onBeforeReveal?: () => void) => Promise<void>;
  stop: () => void;
}

export const minimalStages = new WeakMap<HTMLElement, MinimalBootController>();

/** 冷启动先播放，等待工作区首帧后才交接。预览直接调用 reveal，复用同一时钟和资源。 */
export function mountMinimalBootSplash(
  splash: HTMLElement,
  style: BootSplashStyle,
  durationMs?: number,
): MinimalBootController {
  const theme = BOOT_ART[style];
  const duration =
    durationMs && Number.isFinite(durationMs) && durationMs > 0
      ? clamp(durationMs, theme.ms / 3, theme.ms / 0.35)
      : theme.ms;
  const reduced = prefersReducedMotion();
  delete window.__pmxBootSplashStartedAt;
  splash.dataset.bootSplashStyle = style;
  const backdrop = splash.querySelector<HTMLCanvasElement>('[data-pmx-boot-backdrop="true"]');
  const art = splash.querySelector<HTMLCanvasElement>('[data-pmx-boot-art="true"]');
  const bg = backdrop?.getContext("2d");
  const fg = art?.getContext("2d");
  let handoff: ReturnType<typeof makeHandoff> | null = null;
  let width = 0,
    height = 0,
    dpr = 0,
    scale = 1;
  let light = false;
  let ready = false,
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
    handoff = null;
    delete document.documentElement.dataset.pmxBootBrandPending;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    window.cancelAnimationFrame(frame);
    clearTimeout(staticTimer);
    document.removeEventListener?.("visibilitychange", schedule);
    window.removeEventListener("resize", resize);
    restoreWord();
    stageDisposers.delete(splash);
    minimalStages.delete(splash);
    finish();
  }

  function paint(t: number) {
    if (!backdrop || !art || !bg || !fg) {
      splash.dataset.pmxBootStatic = "1";
      return;
    }
    const isLight = !document.documentElement.classList.contains("dark");
    const ratio = Math.min(window.devicePixelRatio || 1, PRISMUX_BOOT_SPLASH_MAX_DPR);
    if (
      width !== window.innerWidth ||
      height !== window.innerHeight ||
      dpr !== ratio ||
      light !== isLight
    ) {
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      light = isLight;
      dpr = ratio;
      scale = Math.min(width / 1140, height / 506);
      const bgScale = Math.min(dpr, 2560 / Math.max(width, height));
      backdrop.width = Math.max(1, Math.round(width * bgScale));
      backdrop.height = Math.max(1, Math.round(height * bgScale));
      paintBootBackdrop(bg, style, light);
      const resolution = Math.min(3, scale * dpr);
      art.width = Math.max(1, Math.round(620 * resolution));
      art.height = Math.max(1, Math.round(260 * resolution));
      splash.dataset.pmxBootPainted = "1";
    }

    const exit = norm(REVEAL_AT, 1, t);
    const opacity = String(1 - smooth(0.404, 0.967, exit));
    backdrop.style.opacity = opacity;
    const rect = handoff?.word.getBoundingClientRect();
    if (
      handoff &&
      (!rect ||
        rect.width < 2 ||
        rect.height < 2 ||
        rect.left < 0 ||
        rect.top < 0 ||
        rect.right > width ||
        rect.bottom > height)
    )
      restoreWord();

    let x = width / 2,
      y = height / 2,
      span = scale,
      cut = -305;
    if (handoff && rect) {
      const curve = ease(0, 0.962, exit);
      x = mix(x, rect.left + rect.width / 2, curve);
      y = mix(y, rect.top + rect.height / 2, curve) - 0.068 * height * Math.sin(Math.PI * curve);
      span = mix(scale, rect.width / 432, curve);
      cut = mix(-305, 305, ease(0.44, 0.786, exit));
      const copy = handoff.copy;
      copy.style.width = rect.width + "px";
      copy.style.height = rect.height + "px";
      copy.style.transform = `translate3d(${x - rect.width / 2}px,${y - rect.height / 2}px,0) scale(${(span * 432) / rect.width})`;
      copy.style.clipPath = `inset(0 ${100 * clamp(0.5 - cut / 432)}% 0 0)`;
      copy.style.opacity = "1";
    }
    art.style.opacity = handoff ? (cut >= 305 ? "0" : "1") : opacity;
    art.style.transform = `translate3d(${x - 310}px,${y - 130}px,0) scale(${span})`;
    if (cut < 305) paintBootArt(fg, style, light, t, cut);
  }

  function render() {
    try {
      paint(reduced ? theme.key : elapsed / duration);
    } catch {
      // 画布不可用时保留静态字样，工作区就绪后照常撤下遮罩。
      restoreWord();
      delete splash.dataset.pmxBootPainted;
      splash.dataset.pmxBootStatic = "1";
    }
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

  function tick(timestamp: number) {
    frame = 0;
    if (stopped || document.visibilityState === "hidden") return;
    if (previous === null && elapsed === 0) window.__pmxBootSplashStartedAt = nowMs();
    // 可见窗口可能被系统降到每秒一帧。按实际经过的时间推进，隐藏或等待工作区时重置时钟。
    if (previous !== null) elapsed += Math.max(0, timestamp - previous);
    previous = timestamp;
    if (!ready) elapsed = Math.min(elapsed, REVEAL_AT * duration);
    if (ready && elapsed >= REVEAL_AT * duration && !revealing && !reduced) {
      revealing = true;
      beforeReveal?.();
      if (elapsed >= duration) return stop();
      const word = visibleWordmark(splash);
      if (word) handoff = makeHandoff(splash, word);
    }
    render();
    if (reduced || splash.dataset.pmxBootStatic) return finishStatic();
    if (elapsed >= duration) return stop();
    if (!ready && elapsed >= REVEAL_AT * duration) {
      previous = null;
      return;
    }
    frame = window.requestAnimationFrame(tick);
  }

  function schedule() {
    window.cancelAnimationFrame(frame);
    frame = 0;
    previous = null;
    if (stopped || document.visibilityState === "hidden") return;
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(tick);
    });
  }

  function resize() {
    if (!frame && !stopped) render();
  }

  const controller: MinimalBootController = {
    stop,
    reveal(onBeforeReveal) {
      if (!ready && !stopped) {
        ready = true;
        beforeReveal = onBeforeReveal;
        if (!frame) schedule();
      }
      return done;
    },
  };
  minimalStages.set(splash, controller);
  stageDisposers.set(splash, stop);
  document.addEventListener?.("visibilitychange", schedule);
  window.addEventListener("resize", resize);
  schedule();
  return controller;
}
