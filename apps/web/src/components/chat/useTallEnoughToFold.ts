import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

// The folds clip with `max-h-44`, which is 11rem.
const FOLDED_HEIGHT_REM = 11;

/**
 * Put `ref` on the unclipped content inside a fold. `tallEnough` is true when that content is at
 * least twice the folded height, so opening a fold always at least doubles what was on screen.
 */
export function useTallEnoughToFold(enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  const [tallEnough, setTallEnough] = useState(false);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- the fold depends on the rendered height, which only the DOM knows
  useLayoutEffect(() => {
    const content = ref.current;
    if (!enabled || !content) return;
    // 共享观察器在绘制前同步提交折叠状态，避免新挂载的每条消息都强制浏览器计算布局。
    return observeResize(content, ([entry]) => {
      if (!entry) return;
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
      setTallEnough(Math.round(height) >= FOLDED_HEIGHT_REM * 2 * remPx);
    });
  }, [enabled]);
  return { ref, tallEnough: enabled && tallEnough };
}
