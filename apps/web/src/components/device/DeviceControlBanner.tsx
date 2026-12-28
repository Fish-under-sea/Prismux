import type {
  DeviceControlOwner,
  DeviceControlState,
  DeviceSessionActivity,
} from "@prismux/core-contracts";
import { Equal, Hand, MousePointerClick, Square } from "lucide-react";
import { useGT } from "gt-react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

export function resolveDeviceControlOwner(
  controlState: DeviceControlState | undefined,
  sessionActivity: DeviceSessionActivity | undefined,
): DeviceControlOwner {
  if (controlState) return controlState.owner;
  if (sessionActivity?.owner) return sessionActivity.owner;
  if (sessionActivity?.controlMode === "user") return "human";
  if (sessionActivity?.aiActive) return "agent";
  return "unclaimed";
}

/** 浏览器和设备共用一个状态条，保留当前主题、控制人及接管入口。 */
export function DeviceControlBanner(props: {
  readonly owner?: DeviceControlOwner | undefined;
  readonly agentName?: string | undefined;
  readonly lastAction?: string | undefined;
  readonly taskTitle?: string | undefined;
  readonly onEndTask?: (() => void) | undefined;
  readonly controlState?: DeviceControlState | undefined;
  readonly sessionActivity?: DeviceSessionActivity | undefined;
  readonly canToggle: boolean;
  readonly pending: boolean;
  readonly compact?: boolean;
  readonly nudged?: boolean | undefined;
  readonly onTakeOver: () => void;
  readonly onReturnToAgent: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const owner = props.owner ?? resolveDeviceControlOwner(props.controlState, props.sessionActivity);
  if (owner === "unclaimed") return null;

  const isHuman = owner === "human";
  const agentName =
    props.agentName ??
    props.controlState?.controllerAgentName ??
    props.sessionActivity?.controllerAgentName;
  const lastAction =
    props.lastAction ?? props.controlState?.lastAction ?? props.sessionActivity?.lastAction;
  const statusText = isHuman
    ? gt("Human control")
    : agentName
      ? gt("{agent} is controlling", { agent: agentName })
      : gt("Agent controlling");
  const title = props.taskTitle || lastAction || agentName || statusText;
  const toggle = isHuman ? gt("Return to agent") : gt("Take over");
  return (
    <div
      data-device-control-banner={owner}
      aria-busy={props.pending}
      data-device-ego-control-pill="1"
      data-compact={props.compact ? "1" : undefined}
      className={cn(
        "pmx-ego-control-pill flex max-w-full min-w-0 items-center",
        props.nudged && "pmx-ego-pill-nudge",
        props.className,
      )}
    >
      <Equal aria-hidden="true" className="pmx-ego-grip size-3.5 shrink-0 rotate-90 opacity-35" />
      <span className="pmx-ego-spinner-svg shrink-0" aria-hidden="true">
        {props.pending ? (
          <Spinner size="md" />
        ) : isHuman ? (
          <Hand className="size-5" />
        ) : (
          <MousePointerClick className="size-5 fill-current" />
        )}
      </span>
      <Tooltip disabled={props.pending}>
        <TooltipTrigger
          render={<span dir="auto" />}
          className="pmx-ego-task flex min-w-0 flex-1 flex-col"
        >
          <span className="pmx-ego-shimmer-text truncate font-medium">
            <span className="pmx-ego-task-title">{title}</span>
            <span className="pmx-ego-task-owner">{agentName || statusText}</span>
          </span>
          <span className="pmx-ego-action-detail truncate font-semibold" role="status">
            {props.pending ? gt("Working") : statusText}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {title}
          {lastAction && lastAction !== title ? ` · ${lastAction}` : ""}
        </TooltipPopup>
      </Tooltip>
      {props.canToggle ? (
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0"
          disabled={props.pending}
          onClick={isHuman ? props.onReturnToAgent : props.onTakeOver}
        >
          {toggle}
        </Button>
      ) : null}
      {!isHuman && props.onEndTask ? (
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0"
          data-agent-end-task=""
          aria-label={gt("End task")}
          disabled={props.pending}
          onClick={props.onEndTask}
        >
          <span>{gt("End task")}</span>
          <Square aria-hidden="true" className="size-3 fill-current text-current" />
        </Button>
      ) : null}
    </div>
  );
}
