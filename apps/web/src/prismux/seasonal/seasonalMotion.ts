type MotionListener = (suspended: boolean) => void;

const listeners = new Set<MotionListener>();
let suspended = true;
let detach: (() => void) | undefined;

/** 多分屏共用一个观察器，粒子帧内无需查 DOM 属性或反复创建媒体查询。 */
function observeMotion() {
  const root = document.documentElement;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const sync = () => {
    const next =
      document.hidden ||
      root.dataset.pmxGpu === "0" ||
      root.dataset.prismuxGpu === "0" ||
      root.dataset.pmxOccluded === "1" ||
      root.dataset.pmxWindowBlurred === "1" ||
      root.dataset.pmxReducedMotion === "1" ||
      reduced?.matches === true;
    if (next === suspended) return;
    suspended = next;
    listeners.forEach((listener) => listener(next));
  };
  const observer = new MutationObserver(sync);
  observer.observe(root, {
    attributeFilter: [
      "data-pmx-gpu",
      "data-prismux-gpu",
      "data-pmx-occluded",
      "data-pmx-window-blurred",
      "data-pmx-reduced-motion",
    ],
  });
  reduced?.addEventListener("change", sync);
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    observer.disconnect();
    reduced?.removeEventListener("change", sync);
    document.removeEventListener("visibilitychange", sync);
  };
}

export function subscribeSeasonalMotion(listener: MotionListener) {
  if (!listeners.size) detach = observeMotion();
  listeners.add(listener);
  listener(suspended);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      detach?.();
      detach = undefined;
    }
  };
}
