import {
  AuthOrchestrationOperateScope,
  type DeviceControlOwner,
  type DeviceControlState,
  type DeviceSessionActivity,
  type ScopedThreadRef,
} from "@prismux/core-contracts";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { deriveCanInterruptRunningThread } from "~/session-logic";
import {
  stepPreviewMiniPlayerGesture,
  type PreviewMiniPlayerGesture,
} from "./preview/previewMiniPlayerGesture";

import { cn } from "~/lib/utils";
import { DeviceControlBanner } from "./device/DeviceControlBanner";

/** 绑定实际操控线程和运行代次，不从前台选中的会话推断中断目标。 */
function ThreadControlBanner({
  threadRef,
  ...props
}: ComponentProps<typeof DeviceControlBanner> & { readonly threadRef: ScopedThreadRef }) {
  const thread = useQuietThreadShell(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const interrupt = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const runId = thread?.runtime?.activeRunId;
  const stop = async () => {
    if (stopping || !runId) return;
    setStopping(true);
    try {
      await interrupt({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, runId },
      });
    } finally {
      setStopping(false);
    }
  };
  return (
    <DeviceControlBanner
      {...props}
      taskTitle={thread?.title}
      pending={props.pending || stopping}
      onEndTask={
        canOperate &&
        props.canToggle &&
        runId &&
        deriveCanInterruptRunningThread(true, thread?.runtime ?? null)
          ? stop
          : undefined
      }
    />
  );
}

/** 浏览器和模拟器共用同一个光晕、交互拦截层和控制条。 */
export function AgentControlOverlay(props: {
  readonly owner: DeviceControlOwner;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly agentName?: string | undefined;
  readonly lastAction?: string | undefined;
  readonly controlState?: DeviceControlState | undefined;
  readonly sessionActivity?: DeviceSessionActivity | undefined;
  readonly canToggle: boolean;
  readonly pending?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly onTakeOver: () => void;
  readonly onReturnToAgent: () => void;
  readonly style?: CSSProperties | undefined;
  readonly className?: string | undefined;
  readonly children?: ReactNode | undefined;
}) {
  const drag = useRef<PreviewMiniPlayerGesture | null>(null);
  const [nudged, setNudged] = useState(false);
  const nudgeTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears the pending pill nudge timeout when the overlay unmounts
  useEffect(() => {
    return () => {
      if (nudgeTimerRef.current !== null) {
        window.clearTimeout(nudgeTimerRef.current);
      }
    };
  }, []);

  const isAgent = props.owner === "agent";
  const showPill = props.owner !== "unclaimed";

  if (!showPill && !props.children) return null;

  const blockInteraction = (event: { preventDefault: () => void; stopPropagation: () => void }) => {
    event.preventDefault();
    event.stopPropagation();
    if (nudgeTimerRef.current !== null) {
      window.clearTimeout(nudgeTimerRef.current);
    }
    setNudged(true);
    nudgeTimerRef.current = window.setTimeout(() => {
      nudgeTimerRef.current = null;
      setNudged(false);
    }, 480);
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  };

  const banner = {
    owner: props.owner,
    agentName: props.agentName,
    lastAction: props.lastAction,
    controlState: props.controlState,
    sessionActivity: props.sessionActivity,
    canToggle: props.canToggle,
    pending: props.pending === true,
    compact: props.compact === true,
    nudged,
    className: "pointer-events-auto",
    onTakeOver: props.onTakeOver,
    onReturnToAgent: props.onReturnToAgent,
  };

  return (
    <div
      data-agent-control-overlay={props.owner}
      className={cn(
        "pmx-ego-control-surface pointer-events-none absolute isolate",
        props.className,
      )}
      style={props.style}
    >
      {props.children}
      {isAgent ? (
        <>
          <div aria-hidden="true" data-agent-control-halo="" className="pmx-ego-control-halo" />
          <div
            aria-hidden="true"
            data-device-ego-control-aura="1"
            className="pmx-ego-control-aura z-10"
          />
          <div
            data-agent-control-lock-shield="1"
            role="presentation"
            className="pointer-events-auto absolute inset-0 z-20 cursor-not-allowed touch-none overscroll-contain"
            onPointerDown={blockInteraction}
            onMouseDown={blockInteraction}
            onClick={blockInteraction}
            onDoubleClick={blockInteraction}
            onWheel={blockInteraction}
            onContextMenu={blockInteraction}
          />
        </>
      ) : null}
      {showPill ? (
        <div
          className="pmx-ego-pill-dock pointer-events-auto absolute z-30 flex touch-none select-none"
          onPointerEnter={({ currentTarget }) => {
            // 鼠标瞄准按钮后锁住当前位置，避免新的动作把接管入口移走。
            if (!currentTarget.hasAttribute("data-positioned"))
              currentTarget.style.bottom = getComputedStyle(currentTarget).bottom;
          }}
          onPointerLeave={({ currentTarget }) => currentTarget.style.removeProperty("bottom")}
          onPointerDown={(event) => {
            event.stopPropagation();
            const dock = event.currentTarget;
            const surface = dock.parentElement;
            if (
              !surface ||
              event.button !== 0 ||
              drag.current ||
              (event.target as Element).closest("button")
            )
              return;
            const bounds = surface.getBoundingClientRect();
            const box = dock.getBoundingClientRect();
            const frame = {
              x: box.left - bounds.left,
              y: box.top - bounds.top,
              width: box.width,
              height: box.height,
            };
            dock.setPointerCapture(event.pointerId);
            drag.current = {
              pointerId: event.pointerId,
              pointerType: event.pointerType,
              pointerX: event.clientX,
              pointerY: event.clientY,
              frame,
              direction: null,
              source: frame,
              moved: false,
            };
          }}
          onPointerMove={(event) => {
            event.stopPropagation();
            const dock = event.currentTarget;
            const surface = dock.parentElement;
            const gesture = drag.current;
            if (!gesture || !surface) return;
            const bounds = surface.getBoundingClientRect();
            const step = stepPreviewMiniPlayerGesture(gesture, event, bounds);
            if (step.kind === "end") drag.current = null;
            if (step.kind !== "move") return;
            drag.current = { ...gesture, moved: true };
            dock.setAttribute("data-positioned", "");
            dock.style.removeProperty("bottom");
            dock.style.setProperty("--pmx-dock-x", `${step.position.x}px`);
            dock.style.setProperty("--pmx-dock-y", `${step.position.y}px`);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => {
            event.stopPropagation();
            if (!(event.target as Element).closest("button"))
              event.currentTarget.removeAttribute("data-positioned");
          }}
        >
          {props.threadRef && isAgent ? (
            <ThreadControlBanner {...banner} threadRef={props.threadRef} />
          ) : (
            <DeviceControlBanner {...banner} />
          )}
        </div>
      ) : null}
    </div>
  );
}
