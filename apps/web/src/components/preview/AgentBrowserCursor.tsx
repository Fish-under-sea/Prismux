import { MousePointer2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import type { BrowserController } from "./agentBrowserCursorLogic";

const CURSOR_ACTIVE_MS = 900;

/** 网页和设备使用同一个图形和标签。外层始终保留实际命中坐标，浮动只作用于图形。 */
export function AgentPointerGlyph(props: {
  readonly label?: string | undefined;
  readonly press?: number | string | undefined;
}) {
  return (
    <span data-agent-pointer-glyph="" className="pmx-ego-pointer-glyph">
      <MousePointer2
        key={props.press ?? "move"}
        data-pressed={props.press !== undefined ? "1" : undefined}
        className="pmx-ego-pointer-arrow"
        viewBox="2 2 21 21"
        strokeWidth={1.8}
      />
      {props.label ? (
        <span
          key={`label-${props.press ?? "move"}`}
          className="pmx-ego-pointer-label"
          data-agent-cursor-label=""
          dir="auto"
        >
          {props.label}
        </span>
      ) : null}
    </span>
  );
}

export function AgentBrowserCursor(props: {
  readonly tabId: string;
  readonly scale: number;
  readonly label?: string | undefined;
}) {
  const { tabId, scale, label } = props;
  const event = useBrowserPointerStore((state) => state.byTabId[tabId] ?? null);

  if (!event) return null;

  // 与网页共用同一视口原点。面板平移、滚动和圆角裁剪都由宿主处理。
  return (
    <AgentCursorMark
      phase={event.phase}
      sequence={event.sequence}
      left={event.x * scale}
      top={event.y * scale}
      controller="agent"
      label={label}
    />
  );
}

export function AgentCursorMark(props: {
  readonly phase: "move" | "click";
  readonly sequence: number;
  readonly left: number;
  readonly top: number;
  readonly controller: BrowserController;
  readonly label?: string | undefined;
}) {
  const { phase, sequence, left, top, controller, label } = props;
  const [inactiveSequence, setInactiveSequence] = useState<number | null>(null);
  const active = inactiveSequence !== sequence;
  const arrow = useRef<HTMLDivElement>(null);
  const press = phase === "click" ? sequence : undefined;

  // 单独到达的点击也会触发移动。用当前过渡的剩余时间对齐下压峰值，不延迟真实输入。
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 在第一次绘制前为本次点击设置实际需要的过渡延迟
  useLayoutEffect(() => {
    const mark = arrow.current;
    if (!mark || press === undefined) return;
    const movement = mark
      .getAnimations()
      .find(
        (animation) =>
          "transitionProperty" in animation && animation.transitionProperty === "transform",
      );
    const end = movement?.effect?.getComputedTiming().endTime ?? 0;
    const remaining = Number(end) - Number(movement?.currentTime ?? 0);
    mark.parentElement?.style.setProperty("--pmx-press-delay", Math.max(0, remaining - 40) + "ms");
  }, [press]);
  const transform = `translate3d(${left}px, ${top}px, 0)`;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 定时收起点击反馈，指针和动作名牌在交还前持续可见
  useEffect(() => {
    if (phase !== "click") return;
    const timeout = window.setTimeout(() => setInactiveSequence(sequence), CURSOR_ACTIVE_MS);
    return () => window.clearTimeout(timeout);
  }, [phase, sequence]);

  if (controller !== "agent" || !Number.isFinite(left) || !Number.isFinite(top)) return null;
  return (
    <div
      aria-hidden="true"
      className="pmx-ego-pointer-plane pointer-events-none absolute inset-0 z-20 overflow-hidden"
      data-active={active ? "1" : "0"}
      data-phase={phase}
      style={
        {
          "--pmx-pointer-x": `${left}px`,
          "--pmx-pointer-y": `${top}px`,
        } as CSSProperties
      }
    >
      <span className="pmx-ego-pointer-grid" />
      {/* 落点不跟随箭头补间，连续单击同一位置也会重新触发。 */}
      {phase === "click" && active ? (
        <div key={sequence} className="absolute left-0 top-0" style={{ transform }}>
          <span className="pmx-ego-pointer-impact" data-agent-cursor-impact="" />
        </div>
      ) : null}
      <div
        ref={arrow}
        className="pmx-ego-pointer absolute left-0 top-0"
        style={{ transform }}
        data-agent-browser-cursor=""
      >
        <AgentPointerGlyph label={label} press={press} />
      </div>
    </div>
  );
}
