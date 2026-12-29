import type {
  ContextMenuSource,
  EnvironmentId,
  EnvironmentMachineKind,
} from "@prismux/core-contracts";
import { ChevronDownIcon, GripVerticalIcon } from "lucide-react";
import { memo, type ComponentProps, type DragEvent as ReactDragEvent } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";
import type { SidebarDropPlacement } from "./sidebarWorkspaceGrouping";

const capsuleSurface =
  "flex h-7 w-full items-center gap-2 rounded-lg border border-sidebar-border/55 bg-sidebar-control-surface/35 px-2.5 text-left text-xs transition-[background-color,border-color,box-shadow,scale,opacity] duration-150 ease-out motion-reduce:transition-none outline-none [[data-pmx-glass='1']_&]:border-white/12 [[data-pmx-glass='1']_&]:bg-white/4";

export const sidebarCapsuleCountClass =
  "inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full border border-sidebar-border/70 px-1 text-3xs leading-none font-medium text-sidebar-muted-foreground tabular-nums [[data-pmx-glass='1']_&]:border-white/14";

/** 主机与秘书分组共用外框，图标、标题和操作仍由各自的分组提供。 */
export function SidebarGroupCapsuleTrigger({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        capsuleSurface,
        "cursor-pointer hover:border-sidebar-border/85 hover:bg-sidebar-control-surface/60 active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [[data-pmx-glass='1']_&]:hover:border-white/20 [[data-pmx-glass='1']_&]:hover:bg-white/8",
        className,
      )}
      {...props}
    />
  );
}

export interface SidebarHostGroupCapsuleProps {
  readonly hostKey?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostname?: string | null | undefined;
  readonly machine: EnvironmentMachineKind;
  readonly isWsl?: boolean | undefined;
  readonly workspaceCount: number;
  readonly collapsed?: boolean;
  readonly onToggle?: (() => void) | undefined;
  readonly canReorder?: boolean;
  readonly isDragging?: boolean;
  readonly dropIndicator?: SidebarDropPlacement | null;
  readonly onDragStartHost?: (hostKey: string, event: ReactDragEvent<HTMLElement>) => void;
  readonly onDragOverHost?: (hostKey: string, event: ReactDragEvent<HTMLElement>) => void;
  readonly onDragLeaveHost?: (hostKey: string, event: ReactDragEvent<HTMLElement>) => void;
  readonly onDropHost?: (hostKey: string, event: ReactDragEvent<HTMLElement>) => void;
  readonly onDragEndHost?: () => void;
  readonly onContextMenuHost?:
    | ((hostKey: string, position: { x: number; y: number }, source: ContextMenuSource) => void)
    | undefined;
}

/**
 * Orca-aligned host / execution environment grouping capsule:
 * `[Host Icon] [Bold Host Name] [optional dimmed hostname] [chevron] [workspace count pill]`.
 */
export const SidebarHostGroupCapsule = memo(function SidebarHostGroupCapsule({
  hostKey,
  environmentId,
  label,
  hostname,
  machine,
  isWsl = false,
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
  const resolvedHostKey = hostKey ?? String(environmentId);
  const content = (
    <>
      {canReorder ? (
        <GripVerticalIcon
          aria-hidden
          data-testid={`sidebar-host-drag-handle-${resolvedHostKey}`}
          className="-ml-1 size-3 shrink-0 text-sidebar-muted-foreground/45 opacity-0 transition-opacity duration-150 group-hover/host-capsule:opacity-100 group-focus-within/host-capsule:opacity-100"
        />
      ) : null}
      <EnvironmentMachineIcon
        aria-hidden
        kind={machine}
        className={cn(
          "size-3.5 shrink-0",
          isWsl ? "text-primary/85" : "text-sidebar-muted-foreground/85",
        )}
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
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {onToggle ? (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground/70 transition-transform duration-150",
              collapsed && "-rotate-90",
            )}
          />
        ) : null}
        <span data-testid="sidebar-host-count" className={sidebarCapsuleCountClass}>
          {workspaceCount}
        </span>
      </span>
    </>
  );

  const dragClassName = cn(
    canReorder && "cursor-grab active:cursor-grabbing",
    isDragging && "opacity-45 scale-[0.985]",
  );

  const dragHandlers = canReorder
    ? {
        draggable: true,
        onDragStart: (event: ReactDragEvent<HTMLElement>) =>
          onDragStartHost?.(resolvedHostKey, event),
        onDragOver: (event: ReactDragEvent<HTMLElement>) =>
          onDragOverHost?.(resolvedHostKey, event),
        onDragLeave: (event: ReactDragEvent<HTMLElement>) =>
          onDragLeaveHost?.(resolvedHostKey, event),
        onDrop: (event: ReactDragEvent<HTMLElement>) => onDropHost?.(resolvedHostKey, event),
        onDragEnd: () => onDragEndHost?.(),
      }
    : {};

  const contextMenuHandler = onContextMenuHost
    ? {
        onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
          event.preventDefault();
          onContextMenuHost(
            resolvedHostKey,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        },
      }
    : {};

  return (
    <li
      data-testid={`sidebar-host-group-${resolvedHostKey}`}
      data-sidebar-host-group={resolvedHostKey}
      data-sidebar-host-wsl={isWsl ? "true" : "false"}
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
        <SidebarGroupCapsuleTrigger
          aria-expanded={!collapsed}
          aria-label={`${label} (${workspaceCount}): ${copy.toggleHostGroupTooltip}`}
          onClick={onToggle}
          className={dragClassName}
          {...dragHandlers}
          {...contextMenuHandler}
        >
          {content}
        </SidebarGroupCapsuleTrigger>
      ) : (
        <div
          className={cn(capsuleSurface, dragClassName)}
          {...dragHandlers}
          {...contextMenuHandler}
        >
          {content}
        </div>
      )}
    </li>
  );
});
