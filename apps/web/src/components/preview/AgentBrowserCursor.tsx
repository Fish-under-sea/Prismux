import { MousePointer2 } from "lucide-react";
import { useEffect, useState, type CSSProperties } from "react";

import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { agentBrowserCursorOpacity, type BrowserController } from "./agentBrowserCursorLogic";

const CURSOR_ACTIVE_MS = 900;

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
  const transform = `translate3d(${left}px, ${top}px, 0)`;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 每个事件只启动一次淡出计时，逐帧插值由合成器负责
  useEffect(() => {
    const timeout = window.setTimeout(() => setInactiveSequence(sequence), CURSOR_ACTIVE_MS);
    return () => window.clearTimeout(timeout);
  }, [sequence]);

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
      {/* 落点不跟随箭头补间，连续单击同一位置也会重新触发。 */}
      {phase === "click" && active ? (
        <div key={sequence} className="absolute left-0 top-0" style={{ transform }}>
          <span className="pmx-ego-pointer-impact" data-agent-cursor-impact="" />
        </div>
      ) : null}
      <div
        className="pmx-ego-pointer absolute left-0 top-0"
        style={{ opacity: agentBrowserCursorOpacity(active, controller), transform }}
        data-agent-browser-cursor=""
      >
        {/* 只让新的点击重启按压反馈。移动和重新投影沿用当前箭头及位置过渡。 */}
        <MousePointer2
          key={phase === "click" ? sequence : "move"}
          className="pmx-ego-pointer-arrow"
          strokeWidth={1.7}
        />
        {label ? (
          <span className="pmx-ego-pointer-label" data-agent-cursor-label="" dir="auto">
            {label}
          </span>
        ) : null}
      </div>
    </div>
  );
}
