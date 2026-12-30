import type { LegendListRef } from "@legendapp/list/react";
import { CHAT_LIST_ANCHOR_OFFSET } from "@prismux/core-shared/chatList";
import { readLiveTimelineScrollOffset } from "./timelineScrollAnchoring";
import type { TimelineViewport } from "./timelineViewport";
import { measuredEndOffset } from "./useTimelinePositionRestore";

export type TimelineJumpTarget =
  | { readonly kind: "end" }
  | { readonly kind: "turn"; readonly rowId: string; readonly distanceAboveViewportPx: number };

const JUMP_DURATION_MS = 150;
const MAX_SETTLE_FRAMES = 6;

/** 只在目标附近减速。重测后直接使用新的目标坐标，避免沿旧轨迹反向滚动。 */
export function timelineJumpOffset(
  current: number,
  target: number,
  initialTail: number,
  elapsedMs: number,
): number {
  const progress = Math.max(0, Math.min(1, elapsedMs / JUMP_DURATION_MS));
  const remaining = initialTail * (1 - progress) ** 3;
  return remaining > 0
    ? Math.min(target, Math.max(current, target - remaining))
    : Math.max(target, Math.min(current, target - remaining));
}

/**
 * 跳过中间窗口，让 LegendList 按原生滚动事件优先挂载落点附近的行。
 * 不逐帧提交列表命令，每条命令都可能等待布局、滚动结束和落点重试。
 */
export function startTimelineJump({
  list,
  viewport,
  target,
  animated,
  waitForLayout,
  onFinish,
}: {
  list: LegendListRef;
  viewport: TimelineViewport;
  target: TimelineJumpTarget;
  animated: boolean;
  waitForLayout: boolean;
  onFinish: () => void;
}) {
  const node = viewport.scrollNode;
  const release = viewport.holdProgrammaticScroll();
  const started = performance.now();
  const distance =
    target.kind === "end"
      ? measuredEndOffset(node) - node.scrollTop
      : -target.distanceAboveViewportPx;
  const tail =
    animated && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? Math.sign(distance) * Math.min(Math.abs(distance) * 0.9, node.clientHeight * 0.45, 240)
      : 0;
  let frame = 0;
  let settled = 0;
  let checks = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    release();
    onFinish();
  };
  const step = (now: number) => {
    const current = node.scrollTop;
    const end = measuredEndOffset(node);
    let offset = end;
    let measured = true;
    if (target.kind === "turn") {
      const state = list.getState();
      const index = state.indexByKey(target.rowId);
      if (index === undefined) return stop();
      const row: HTMLElement | undefined = state.elementAtIndex(index);
      if (row) {
        offset =
          current +
          row.getBoundingClientRect().top -
          node.getBoundingClientRect().top -
          CHAT_LIST_ANCHOR_OFFSET;
      } else {
        // 折叠、补页或高度重估都可能移动尚未挂载的目标。始终按原行标识追踪。
        measured = false;
        const top = state.positionAtIndex(index);
        const live = readLiveTimelineScrollOffset(state, node);
        offset =
          top === undefined || live === undefined
            ? current
            : current + top - live - CHAT_LIST_ANCHOR_OFFSET;
      }
      offset = Math.max(0, Math.min(offset, end));
    }
    const elapsed = now - started;
    const next = timelineJumpOffset(current, offset, tail, elapsed);
    if (Math.abs(next - current) > 0.5) node.scrollTo({ top: next, behavior: "instant" });
    if (tail === 0 || elapsed >= JUMP_DURATION_MS) {
      settled = measured && Math.abs(offset - current) <= 1 ? settled + 1 : 0;
      if (settled >= 2 || ++checks >= MAX_SETTLE_FRAMES) return stop();
    }
    frame = requestAnimationFrame(step);
  };
  // 点击当下就进入目标窗口。后续每帧先读布局，再至多写一次滚动位置。
  // 新轮锚点仍占着底部留白时，先让 React 提交移除留白的布局。
  if (!waitForLayout) node.scrollTo({ top: node.scrollTop + distance - tail, behavior: "instant" });
  frame = requestAnimationFrame(step);
  return { kind: target.kind, stop };
}
