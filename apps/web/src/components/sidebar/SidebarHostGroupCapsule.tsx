import type {
  ContextMenuSource,
  EnvironmentId,
  EnvironmentMachineKind,
} from "@prismux/core-contracts";
import { GripVerticalIcon } from "lucide-react";
import { memo, type DragEvent as ReactDragEvent } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";
import type { SidebarDropPlacement } from "./sidebarWorkspaceGrouping";

export interface SidebarHostGroupCapsuleProps {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostname?: string | null | undefined;
  readonly machine: EnvironmentMachineKind;
  readonly workspaceCount: number;
  readonly collapsed?: boolean;
  readonly onToggle?: (() => void) | undefined;
  readonly canReorder?: boolean;
  readonly isDragging?: boolean;
  readonly dropIndicator?: SidebarDropPlacement | null;
  readonly onDragStartHost?: (
    environmentId: EnvironmentId,
    event: ReactDragEvent<HTMLElement>,
  ) => void;
  readonly onDragOverHost?: (
    environmentId: EnvironmentId,
    event: ReactDragEvent<HTMLElement>,
  ) => void;
  readonly onDragLeaveHost?: (
    environmentId: EnvironmentId,
    event: ReactDragEvent<HTMLElement>,
  ) => void;
  readonly onDropHost?: (environmentId: EnvironmentId, event: ReactDragEvent<HTMLElement>) => void;
  readonly onDragEndHost?: () => void;
  readonly onContextMenuHost?:
    | ((
        environmentId: EnvironmentId,
        position: { x: number; y: number },
        source: ContextMenuSource,
      ) => void)
    | undefined;
}

/**
 * Orca-aligned host / execution environment grouping capsule:
 * `[Host Icon] [Bold Host Name] [optional dimmed hostname] [workspace count pill]`.
 */
export const SidebarHostGroupCapsule = memo(function SidebarHostGroupCapsule({
  environmentId,
  label,
  hostname,
  machine,
  workspaceCount,
  collapsed = false,
  onToggle,
  canReorder = false,
  isDragging = false,
  dropIndicator = null,
  onDragStartHost,
  onDragOverHost,
  onDragLeaveHost,
  onDropHost,
  onDragEndHost,
  onContextMenuHost,
}: SidebarHostGroupCapsuleProps) {
  const copy = useOrcaProjectsCopy();
  const content = (
    <>
      {canReorder ? (
        <GripVerticalIcon
          aria-hidden
          data-testid={`sidebar-host-drag-handle-${environmentId}`}
          className="-ml-1 size-3 shrink-0 text-sidebar-muted-foreground/45 opacity-0 transition-opacity duration-150 group-hover/host-capsule:opacity-100 group-focus-within/host-capsule:opacity-100"
        />
      ) : null}
      <EnvironmentMachineIcon
        aria-hidden
        kind={machine}
        className="size-3.5 shrink-0 text-sidebar-muted-foreground/85"
      />
      <span
        data-testid="sidebar-host-label"
        className="truncate font-semibold tracking-tight text-sidebar-foreground/95"
      >
        {label}
      </span>
      {hostname ? (
        <span
          data-testid="sidebar-host-hostname"
          className="min-w-0 truncate text-2xs font-normal text-sidebar-muted-foreground/70"
        >
          {hostname}
        </span>
      ) : null}
      <span
        data-testid="sidebar-host-count"
        className="ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full border border-sidebar-border/70 px-1 text-3xs leading-none font-medium text-sidebar-muted-foreground tabular-nums"
      >
        {workspaceCount}
      </span>
    </>
  );

  const capsuleClassName = cn(
    "flex h-7 w-full items-center gap-2 rounded-lg border border-sidebar-border/60 bg-sidebar-control-surface/35 px-2.5 text-left text-xs transition-[background-color,border-color,box-shadow,scale,opacity] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none outline-none",
    onToggle &&
      "cursor-pointer hover:border-sidebar-border/90 hover:bg-sidebar-control-surface/60 active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    canReorder && "cursor-grab active:cursor-grabbing",
    isDragging && "opacity-45 scale-[0.985]",
  );

  const dragHandlers = canReorder
    ? {
        draggable: true,
        onDragStart: (event: ReactDragEvent<HTMLElement>) =>
          onDragStartHost?.(environmentId, event),
        onDragOver: (event: ReactDragEvent<HTMLElement>) => onDragOverHost?.(environmentId, event),
        onDragLeave: (event: ReactDragEvent<HTMLElement>) =>
          onDragLeaveHost?.(environmentId, event),
        onDrop: (event: ReactDragEvent<HTMLElement>) => onDropHost?.(environmentId, event),
        onDragEnd: () => onDragEndHost?.(),
      }
    : {};

  const contextMenuHandler = onContextMenuHost
    ? {
        onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
          event.preventDefault();
          onContextMenuHost(
            environmentId,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        },
      }
    : {};

  return (
    <li
      data-testid={`sidebar-host-group-${environmentId}`}
      data-sidebar-host-group={environmentId}
      data-sidebar-reorderable={canReorder ? "true" : "false"}
      data-sidebar-drop-indicator={dropIndicator ?? undefined}
      className="group/host-capsule relative mt-2 list-none first:mt-0.5"
    >
      {dropIndicator ? (
        <span
          aria-hidden="true"
          data-testid={`sidebar-host-drop-indicator-${dropIndicator}`}
          className={cn(
            "pointer-events-none absolute inset-x-1 z-20 flex items-center",
            dropIndicator === "before" ? "-top-1" : "-bottom-1",
          )}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-primary shadow-xs" />
          <span className="h-0.5 flex-1 rounded-full bg-primary shadow-xs" />
        </span>
      ) : null}
      {onToggle ? (
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={`${label} (${workspaceCount}): ${copy.toggleHostGroupTooltip}`}
          onClick={onToggle}
          className={capsuleClassName}
          {...dragHandlers}
          {...contextMenuHandler}
        >
          {content}
        </button>
      ) : (
        <div className={capsuleClassName} {...dragHandlers} {...contextMenuHandler}>
          {content}
        </div>
      )}
    </li>
  );
});
