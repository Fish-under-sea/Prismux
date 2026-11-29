import { useEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

export const AUX_SCROLL_TOP_FADE_THRESHOLD_PX = 2;

/**
 * Tracks whether a scrollable container has moved past the top threshold (`scrollTop > 2`)
 * via a passive scroll listener and shared ResizeObserver. Only updates React state when
 * the boolean crosses the threshold so continuous scrolling incurs zero extra renders.
 */
export function useAuxScrollTopFade(ref: React.RefObject<HTMLDivElement | null>): boolean {
  const [scrolledTop, setScrolledTop] = useState(false);
  const lastScrolledRef = useRef(false);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to passive DOM scroll and resize events to toggle the top fade mask attribute
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const sync = () => {
      const next = el.scrollTop > AUX_SCROLL_TOP_FADE_THRESHOLD_PX;
      if (next !== lastScrolledRef.current) {
        lastScrolledRef.current = next;
        setScrolledTop(next);
      }
    };

    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const unobserve = observeResize(el, sync);
    return () => {
      el.removeEventListener("scroll", sync);
      unobserve();
    };
  }, [ref]);

  return scrolledTop;
}
