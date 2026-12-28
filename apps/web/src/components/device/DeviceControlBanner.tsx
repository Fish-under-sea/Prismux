import type {
  DeviceControlOwner,
  DeviceControlState,
  DeviceSessionActivity,
} from "@prismux/core-contracts";
import { Hand, RotateCcw } from "lucide-react";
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
    : lastAction
      ? agentName
        ? `${agentName} · ${lastAction}`
        : lastAction
      : agentName
        ? gt("{agent} is controlling", { agent: agentName })
        : gt("Agent controlling");

  return (
    <div
      data-device-control-banner={owner}
      aria-busy={props.pending}
      data-device-ego-control-pill="1"
      className={cn(
        "pmx-ego-control-pill flex max-w-full min-w-0 items-center gap-2 rounded-full transition-opacity motion-reduce:transition-none",
        props.compact ? "px-2.5 py-1 text-2xs" : "px-3 py-1.5 text-xs",
        props.nudged && "pmx-ego-pill-nudge",
        props.className,
      )}
    >
      {props.pending ? (
        <Spinner size="sm" />
      ) : isHuman ? (
        <Hand className="size-3.5 shrink-0 opacity-80" />
      ) : (
        <span className="pmx-ego-spinner-svg shrink-0" aria-hidden="true">
          <Spinner size="md" />
        </span>
      )}
      <Tooltip disabled={props.pending || isHuman || !lastAction}>
        <TooltipTrigger
          render={<span dir="auto" />}
          className={cn(
            "min-w-0 flex-1 truncate font-medium select-none",
            !isHuman && "pmx-ego-shimmer-text",
          )}
        >
          {props.pending ? (
            gt("Working")
          ) : !isHuman && agentName && lastAction ? (
            <>
              {agentName}
              <span className="pmx-ego-action-detail">{` · ${lastAction}`}</span>
            </>
          ) : (
            statusText
          )}
        </TooltipTrigger>
        <TooltipPopup side="top">{statusText}</TooltipPopup>
      </Tooltip>
      {props.canToggle ? (
        <Button
          size="sm-pill"
          variant={isHuman ? "secondary" : "default"}
          className="shrink-0"
          disabled={props.pending}
          onClick={isHuman ? props.onReturnToAgent : props.onTakeOver}
        >
          {isHuman ? (
            <>
              <RotateCcw className="size-2.5" />
              <span>{gt("Return to agent")}</span>
            </>
          ) : (
            <>
              <Hand className="size-2.5" />
              <span>{gt("Take over")}</span>
            </>
          )}
        </Button>
      ) : null}
    </div>
  );
}
