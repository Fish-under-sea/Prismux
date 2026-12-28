import type { ContextMenuSource } from "@prismux/core-contracts";
import {
  FileTextIcon,
  GitBranchIcon,
  GripVerticalIcon,
  HomeIcon,
  LayersIcon,
  PlusIcon,
  RotateCcwIcon,
  SquarePenIcon,
} from "lucide-react";
import { memo, type DragEvent as ReactDragEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";
import {
  SIDEBAR_ORDER_DRAG_TRANSITION_CLASS,
  SIDEBAR_ORDER_DRAGGING_SURFACE_CLASS,
  SidebarOrderDropIndicator,
  sidebarOrderDropShiftClass,
} from "./sidebarOrderDragMotion";
import {
  isDefaultLikeWorkspaceBranch,
  resolveWorkspaceDisplayLabel,
  type SidebarDropPlacement,
  type SidebarWorkspaceGroup,
} from "./sidebarWorkspaceGrouping";

export interface SidebarWorkspaceCardProps {
  readonly workspace: Pick<
    SidebarWorkspaceGroup,
    "workspaceKey" | "title" | "branch" | "isPrimary" | "isSelected" | "status"
  > & {
    readonly kind?: SidebarWorkspaceGroup["kind"] | undefined;
    readonly hasCustomTitle?: boolean | undefined;
  };
  readonly isEmpty?: boolean | undefined;
  readonly compactMode?: boolean | undefined;
  readonly onActivateWorkspace?: (() => void) | undefined;
  readonly onNewSession?: (() => void) | undefined;
  readonly onOpenWorkspaceFiles?: (() => void) | undefined;
  readonly onResetDefaultBranch?: (() => void) | undefined;
  readonly isResettingBranch?: boolean | undefined;
  readonly onContextMenu?:
    | ((position: { x: number; y: number }, source: ContextMenuSource) => void)
    | undefined;
  readonly canReorder?: boolean | undefined;
  readonly isDragging?: boolean | undefined;
  readonly dropIndicator?: SidebarDropPlacement | null | undefined;
  readonly onDragStartWorkspace?: ((event: ReactDragEvent<HTMLElement>) => void) | undefined;
  readonly onDragOverWorkspace?: ((event: ReactDragEvent<HTMLElement>) => void) | undefined;
  readonly onDragLeaveWorkspace?: ((event: ReactDragEvent<HTMLElement>) => void) | undefined;
  readonly onDropWorkspace?: ((event: ReactDragEvent<HTMLElement>) => void) | undefined;
  readonly onDragEndWorkspace?: (() => void) | undefined;
  readonly children: ReactNode;
}

/**
 * Compact single-line Workspace / Branch sub-header used when a project has multiple
 * workspaces (primary + worktrees / logical groups). Running spinners live strictly on
 * active thread rows below (single-source status) to avoid duplicate nested spinners.
 */
export const SidebarWorkspaceCard = memo(function SidebarWorkspaceCard({
  workspace,
  isEmpty = false,
  compactMode = false,
  onActivateWorkspace,
  onNewSession,
  onOpenWorkspaceFiles,
  onResetDefaultBranch,
  isResettingBranch = false,
  onContextMenu,
  canReorder: canReorderProp = false,
  isDragging: isDraggingProp = false,
  dropIndicator: dropIndicatorProp = null,
  onDragStartWorkspace,
  onDragOverWorkspace,
  onDragLeaveWorkspace,
  onDropWorkspace,
  onDragEndWorkspace,
  children,
}: SidebarWorkspaceCardProps) {
  const copy = useOrcaProjectsCopy();
  const isLogical = !workspace.isPrimary && workspace.kind === "logical";
  const primaryHasCustomTitle = workspace.isPrimary && workspace.hasCustomTitle === true;
  const trimmedTitle = workspace.title.trim();
  const trimmedBranch = workspace.branch?.trim() || null;
  const newSessionLabel = copy.newSessionInWorkspaceTooltip(
    resolveWorkspaceDisplayLabel(workspace),
  );
  const canResetDefaultBranch =
    workspace.isPrimary &&
    Boolean(trimmedBranch) &&
    onResetDefaultBranch !== undefined &&
    !isDefaultLikeWorkspaceBranch(trimmedBranch);
  const showSeparateBranch =
    Boolean(trimmedBranch) &&
    (!workspace.isPrimary || primaryHasCustomTitle) &&
    trimmedBranch!.toLowerCase() !== trimmedTitle.toLowerCase();
  const showPrimaryPill =
    workspace.isPrimary &&
    (!primaryHasCustomTitle ||
      trimmedTitle.toLowerCase() !== copy.primaryWorkspaceBadge.trim().toLowerCase());
  const canReorder = canReorderProp === true;
  const isDragging = canReorder && isDraggingProp === true;
  const dropIndicator = canReorder ? (dropIndicatorProp ?? null) : null;

  const KindIcon = workspace.isPrimary ? HomeIcon : isLogical ? LayersIcon : GitBranchIcon;

  const cardDropHandlers = canReorder
    ? {
        onDragOver: (event: ReactDragEvent<HTMLElement>) => onDragOverWorkspace?.(event),
        onDragLeave: (event: ReactDragEvent<HTMLElement>) => onDragLeaveWorkspace?.(event),
        onDrop: (event: ReactDragEvent<HTMLElement>) => onDropWorkspace?.(event),
      }
    : undefined;

  const headerDragHandlers = canReorder
    ? {
        draggable: true,
        onDragStart: (event: ReactDragEvent<HTMLElement>) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest("[data-workspace-header-action], [data-sidebar-row]")) {
            event.preventDefault();
            return;
          }
          onDragStartWorkspace?.(event);
        },
        onDragEnd: () => onDragEndWorkspace?.(),
      }
    : {
        draggable: false,
      };

  return (
    <li
      data-testid="sidebar-workspace-card"
      data-workspace-key={workspace.workspaceKey}
      data-workspace-kind={workspace.kind ?? (workspace.isPrimary ? "primary" : "worktree")}
      data-workspace-selected={workspace.isSelected ? "true" : "false"}
      data-workspace-primary={workspace.isPrimary ? "true" : "false"}
      data-workspace-status={workspace.status}
      data-sidebar-reorderable={canReorder ? "true" : "false"}
      data-sidebar-dragging={isDragging ? "true" : undefined}
      data-sidebar-drop-indicator={dropIndicator ?? undefined}
      className="group/workspace-card relative list-none py-0.5 pl-2"
      {...(cardDropHandlers ?? {})}
    >
      {dropIndicator ? (
        <SidebarOrderDropIndicator
          placement={dropIndicator}
          testId={`sidebar-workspace-drop-indicator-${dropIndicator}`}
          className="inset-x-2"
        />
      ) : null}
      <div
        data-testid="sidebar-workspace-card-surface"
        onContextMenu={
          onContextMenu
            ? (event) => {
                // Only handle context menus on the card frame/header, not child thread rows.
                const target = event.target as HTMLElement | null;
                if (target?.closest("[data-sidebar-row]")) return;
                event.preventDefault();
                event.stopPropagation();
                onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
              }
            : undefined
        }
        className={cn(
          "rounded-lg px-1.5 py-0.5",
          SIDEBAR_ORDER_DRAG_TRANSITION_CLASS,
          workspace.isSelected
            ? "bg-sidebar-row-active/35 ring-1 ring-inset ring-sidebar-border/65 [[data-pmx-glass='1']_&]:bg-white/[0.06] [[data-pmx-glass='1']_&]:ring-white/14"
            : "hover:bg-sidebar-row-hover/25 [[data-pmx-glass='1']_&]:hover:bg-white/[0.04]",
          isDragging && SIDEBAR_ORDER_DRAGGING_SURFACE_CLASS,
          sidebarOrderDropShiftClass(dropIndicator),
        )}
      >
        {/* Single-line compact workspace / branch sub-header (24px) */}
        <div
          data-testid="sidebar-workspace-header-row"
          className={cn(
            "relative flex min-w-0 items-center gap-1",
            compactMode ? "h-5.5" : "h-6",
            canReorder && "cursor-grab active:cursor-grabbing",
          )}
          {...headerDragHandlers}
        >
          {canReorder ? (
            <GripVerticalIcon
              aria-hidden
              data-testid={`sidebar-workspace-drag-handle-${workspace.workspaceKey}`}
              className={cn(
                "pointer-events-none absolute top-1/2 -left-3 size-2.5 shrink-0 -translate-y-1/2 text-sidebar-muted-foreground/50 opacity-0 transition-[opacity,color] duration-150 group-hover/workspace-card:opacity-100 group-focus-within/workspace-card:opacity-100",
                isDragging && "text-primary opacity-100",
              )}
            />
          ) : null}
          <button
            type="button"
            data-testid="sidebar-workspace-header"
            onClick={onActivateWorkspace}
            className={cn(
              "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md px-0.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              canReorder
                ? "cursor-grab hover:text-sidebar-foreground active:cursor-grabbing"
                : onActivateWorkspace
                  ? "cursor-pointer hover:text-sidebar-foreground"
                  : "cursor-default",
            )}
          >
            <KindIcon aria-hidden className="size-3 shrink-0 text-sidebar-muted-foreground/80" />
            {workspace.isPrimary && !primaryHasCustomTitle ? (
              <>
                <span
                  data-testid="sidebar-workspace-branch"
                  className="min-w-0 truncate text-xs leading-none font-medium text-sidebar-foreground/90"
                >
                  {trimmedBranch || workspace.title}
                </span>
                <span
                  data-testid="sidebar-workspace-primary-pill"
                  className="inline-flex h-4 shrink-0 items-center rounded-sm bg-sidebar-row-hover/75 px-1 text-3xs leading-none font-medium text-sidebar-muted-foreground [[data-pmx-glass='1']_&]:bg-white/[0.08]"
                >
                  {copy.primaryWorkspaceBadge}
                </span>
              </>
            ) : (
              <>
                <span
                  data-testid="sidebar-workspace-title"
                  className="min-w-0 truncate text-xs leading-none font-medium text-sidebar-foreground/90"
                >
                  {workspace.title}
                </span>
                {showSeparateBranch ? (
                  <span
                    data-testid="sidebar-workspace-branch"
                    className={cn(
                      "min-w-0 truncate font-mono text-3xs leading-none text-sidebar-muted-foreground/75",
                      showPrimaryPill ? "max-w-20" : "max-w-24",
                    )}
                  >
                    {trimmedBranch}
                  </span>
                ) : null}
                {showPrimaryPill ? (
                  <span
                    data-testid="sidebar-workspace-primary-pill"
                    className="inline-flex h-4 shrink-0 items-center rounded-sm bg-sidebar-row-hover/75 px-1 text-3xs leading-none font-medium text-sidebar-muted-foreground [[data-pmx-glass='1']_&]:bg-white/[0.08]"
                  >
                    {copy.primaryWorkspaceBadge}
                  </span>
                ) : null}
                {isLogical ? (
                  <span
                    data-testid="sidebar-workspace-logical-pill"
                    className="inline-flex h-4 shrink-0 items-center rounded-sm bg-sidebar-row-hover/70 px-1 text-3xs leading-none font-medium text-sidebar-muted-foreground [[data-pmx-glass='1']_&]:bg-white/[0.08]"
                  >
                    {copy.logicalWorkspaceBadge}
                  </span>
                ) : null}
              </>
            )}
          </button>

          <span
            data-workspace-header-action="true"
            draggable={false}
            className="flex shrink-0 items-center gap-0.5"
          >
            {canResetDefaultBranch ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      draggable={false}
                      data-testid="sidebar-workspace-reset-branch"
                      aria-label={copy.resetToDefaultBranchAction}
                      disabled={isResettingBranch}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        onResetDefaultBranch();
                      }}
                      className={cn(
                        "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-none transition-[opacity,background-color,color] duration-150 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait disabled:opacity-50",
                        isEmpty
                          ? "opacity-75 group-hover/workspace-card:opacity-100"
                          : "opacity-0 group-hover/workspace-card:opacity-100 group-focus-within/workspace-card:opacity-100 pointer-coarse:opacity-100",
                      )}
                    />
                  }
                >
                  <RotateCcwIcon
                    aria-hidden
                    className={cn(
                      "size-3",
                      isResettingBranch && "animate-spin motion-reduce:animate-none",
                    )}
                  />
                </TooltipTrigger>
                <TooltipPopup side="right" sideOffset={6}>
                  {copy.resetToDefaultBranchTooltip}
                </TooltipPopup>
              </Tooltip>
            ) : null}

            {onOpenWorkspaceFiles ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      draggable={false}
                      data-testid="sidebar-workspace-doc-button"
                      aria-label={copy.openWorkspaceFilesTooltip}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        onOpenWorkspaceFiles();
                      }}
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground opacity-0 outline-none transition-[opacity,background-color,color] duration-150 hover:bg-sidebar-row-hover hover:text-sidebar-foreground group-hover/workspace-card:opacity-100 group-focus-within/workspace-card:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:opacity-100"
                    />
                  }
                >
                  <FileTextIcon aria-hidden className="size-3" />
                </TooltipTrigger>
                <TooltipPopup side="right" sideOffset={6}>
                  {copy.openWorkspaceFilesTooltip}
                </TooltipPopup>
              </Tooltip>
            ) : null}

            {onNewSession ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      draggable={false}
                      data-testid="sidebar-workspace-new-session"
                      aria-label={newSessionLabel}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        onNewSession();
                      }}
                      className={cn(
                        "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-none transition-[opacity,background-color,color] duration-150 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                        isEmpty
                          ? "opacity-75 group-hover/workspace-card:opacity-100"
                          : "opacity-0 group-hover/workspace-card:opacity-100 group-focus-within/workspace-card:opacity-100 pointer-coarse:opacity-100",
                      )}
                    />
                  }
                >
                  <SquarePenIcon aria-hidden className="size-3" />
                </TooltipTrigger>
                <TooltipPopup side="right" sideOffset={6}>
                  {newSessionLabel}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </span>
        </div>

        {/* Child compact thread rows aligned along a crisp 1px tree guide line */}
        <ul
          role="presentation"
          className="mt-0.5 ml-2 flex flex-col gap-px border-l border-sidebar-border/45 pl-2 [[data-pmx-glass='1']_&]:border-white/12"
        >
          {children}
        </ul>
        {isEmpty && onNewSession ? (
          <button
            type="button"
            data-testid="sidebar-workspace-empty-new-session"
            onClick={(event) => {
              event.stopPropagation();
              onNewSession();
            }}
            className="mt-0.5 ml-2 flex h-6 w-[calc(100%-0.5rem)] cursor-pointer items-center gap-1.5 rounded-md border-l border-sidebar-border/45 pl-2.5 pr-2 text-left text-2xs text-sidebar-muted-foreground/80 outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring [[data-pmx-glass='1']_&]:border-white/12"
          >
            <PlusIcon aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{copy.emptyWorkspaceNewSessionHint}</span>
          </button>
        ) : null}
      </div>
    </li>
  );
});
