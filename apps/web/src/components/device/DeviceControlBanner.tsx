import type {
  DeviceControlOwner,
  DeviceControlState,
  DeviceSessionActivity,
} from "@prismux/core-contracts";
import { Bot, Hand, RotateCcw } from "lucide-react";
import { useGT } from "gt-react";

import { Button } from "~/components/ui/button";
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

export function DeviceControlBanner(props: {
  readonly controlState?: DeviceControlState | undefined;
  readonly sessionActivity?: DeviceSessionActivity | undefined;
  readonly canToggle: boolean;
  readonly pending: boolean;
  readonly compact?: boolean;
  readonly onTakeOver: () => void;
  readonly onReturnToAgent: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const owner = resolveDeviceControlOwner(props.controlState, props.sessionActivity);
  if (owner === "unclaimed") return null;

  const isHuman = owner === "human";
  const agentName =
    props.controlState?.controllerAgentName ?? props.sessionActivity?.controllerAgentName;
  const lastAction = props.controlState?.lastAction ?? props.sessionActivity?.lastAction;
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
      data-device-ai-control-banner="1"
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-full border backdrop-blur-md transition-colors",
        props.compact ? "px-2 py-1 text-2xs" : "px-2.5 py-1 text-2xs",
        isHuman
          ? "border-warning/35 bg-warning-surface/90 text-warning-foreground [[data-pmx-glass='1']_&]:border-warning/40 [[data-pmx-glass='1']_&]:bg-warning-surface/85"
          : "border-primary/35 bg-primary/14 text-primary [[data-pmx-glass='1']_&]:border-primary/40 [[data-pmx-glass='1']_&]:bg-primary/20",
        props.className,
      )}
    >
      <span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden>
        {!isHuman ? (
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-65" />
        ) : null}
        <span
          className={cn(
            "relative inline-flex size-2 rounded-full",
            isHuman ? "bg-warning-foreground" : "bg-primary",
          )}
        />
      </span>
      {isHuman ? <Hand className="size-3 shrink-0" /> : <Bot className="size-3 shrink-0" />}
      <span className="min-w-0 flex-1 truncate font-medium">{statusText}</span>
      {props.canToggle ? (
        <Button
          size="micro"
          variant={isHuman ? "default" : "outline"}
          disabled={props.pending}
          className="shrink-0"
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
