import type { ContextMenuSource } from "@prismux/core-contracts";
import { FileTextIcon, PlusIcon, RotateCcwIcon, SquarePenIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";
import {
  isDefaultLikeWorkspaceBranch,
  type SidebarWorkspaceGroup,
  type SidebarWorkspaceStatus,
} from "./sidebarWorkspaceGrouping";

export interface SidebarWorkspaceCardProps {
  readonly workspace: Pick<
    SidebarWorkspaceGroup,
    "workspaceKey" | "title" | "branch" | "isPrimary" | "isSelected" | "status"
  > & {
    readonly kind?: SidebarWorkspaceGroup["kind"] | undefined;
  };
  readonly isEmpty?: boolean | undefined;
  readonly onActivateWorkspace?: (() => void) | undefined;
  readonly onNewSession?: (() => void) | undefined;
  readonly onOpenWorkspaceFiles?: (() => void) | undefined;
  readonly onResetDefaultBranch?: (() => void) | undefined;
  readonly isResettingBranch?: boolean | undefined;
  readonly onContextMenu?:
    | ((position: { x: number; y: number }, source: ContextMenuSource) => void)
    | undefined;
  readonly children: ReactNode;
}

function WorkspaceStatusIndicator({ status }: { readonly status: SidebarWorkspaceStatus }) {
  if (status === "working") {
    return (
      <svg
        aria-hidden
        data-workspace-status="working"
        viewBox="0 0 12 12"
        fill="none"
        className="size-3 shrink-0 animate-spin text-warning motion-reduce:animate-none"
      >
        <circle
          cx="6"
          cy="6"
          r="4.25"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeOpacity="0.22"
        />
        <path
          d="M6 1.75A4.25 4.25 0 1 1 1.75 6"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  const dotClassName =
    status === "ready"
      ? "bg-success"
      : status === "attention"
        ? "bg-warning"
        : status === "failed"
          ? "bg-error"
          : "bg-sidebar-muted-foreground/45";

  return (
    <span
      aria-hidden
      data-workspace-status={status}
      className={cn("inline-block size-2 shrink-0 rounded-full", dotClassName)}
    />
  );
}

/**
 * Compact Workspace Card backed by a first-class persisted `Workspace`:
 * hosts the in-workspace `+ 新建会话` button and workspace context menu.
 */
export const SidebarWorkspaceCard = memo(function SidebarWorkspaceCard({
  workspace,
  isEmpty = false,
  onActivateWorkspace,
  onNewSession,
  onOpenWorkspaceFiles,
  onResetDefaultBranch,
  isResettingBranch = false,
  onContextMenu,
  children,
}: SidebarWorkspaceCardProps) {
  const copy = useOrcaProjectsCopy();
  const isLogical = !workspace.isPrimary && workspace.kind === "logical";
  const newSessionLabel = copy.newSessionInWorkspaceTooltip(workspace.title);
  const canResetDefaultBranch =
    workspace.isPrimary &&
    Boolean(workspace.branch) &&
    onResetDefaultBranch !== undefined &&
    !isDefaultLikeWorkspaceBranch(workspace.branch);

  return (
    <li
      data-testid="sidebar-workspace-card"
      data-workspace-key={workspace.workspaceKey}
      data-workspace-kind={workspace.kind ?? (workspace.isPrimary ? "primary" : "worktree")}
      data-workspace-selected={workspace.isSelected ? "true" : "false"}
      data-workspace-primary={workspace.isPrimary ? "true" : "false"}
      className="group/workspace-card list-none py-0.5"
    >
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
          "rounded-xl px-2 py-1.5 transition-colors",
          workspace.isSelected
            ? "border border-sidebar-border/80 bg-sidebar-row-active/45"
            : "border border-transparent hover:bg-sidebar-row-hover/35",
        )}
      >
        {/* Workspace header row (24px) */}
        <div className="flex h-6 min-w-0 items-center gap-1">
          <button
            type="button"
            data-testid="sidebar-workspace-header"
            onClick={onActivateWorkspace}
            className={cn(
              "flex h-6 min-w-0 flex-1 items-center gap-2 rounded-md px-0.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              onActivateWorkspace
                ? "cursor-pointer hover:text-sidebar-foreground"
                : "cursor-default",
            )}
          >
            <span className="flex w-3 shrink-0 items-center justify-center">
              <WorkspaceStatusIndicator status={workspace.status} />
            </span>
            <span
              data-testid="sidebar-workspace-title"
              className="min-w-0 truncate text-sm leading-tight font-medium text-sidebar-foreground/95"
            >
              {workspace.title}
            </span>
            {workspace.isPrimary ? (
              <span
                data-testid="sidebar-workspace-primary-pill"
                className="inline-flex h-4 shrink-0 items-center rounded bg-sidebar-control-surface px-1.5 text-3xs leading-none font-medium text-sidebar-muted-foreground"
              >
                {copy.primaryWorkspaceBadge}
              </span>
            ) : isLogical ? (
              <span
                data-testid="sidebar-workspace-logical-pill"
                className="inline-flex h-4 shrink-0 items-center rounded bg-sidebar-control-surface/80 px-1.5 text-3xs leading-none font-medium text-sidebar-muted-foreground"
              >
                {copy.logicalWorkspaceBadge}
              </span>
            ) : null}
          </button>

          {onNewSession ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-testid="sidebar-workspace-new-session"
                    aria-label={newSessionLabel}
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
        </div>

        {/* Branch sub-row (20px, pl-5) + trailing doc icon */}
        {workspace.branch ? (
          <div
            data-testid="sidebar-workspace-branch-row"
            className="flex h-5 min-w-0 items-center justify-between gap-1.5 pr-0.5 pl-5"
          >
            <span
              data-testid="sidebar-workspace-branch"
              className="min-w-0 truncate text-2xs leading-none text-sidebar-muted-foreground/85"
            >
              {workspace.branch}
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {canResetDefaultBranch ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-testid="sidebar-workspace-reset-branch"
                        aria-label={copy.resetToDefaultBranchAction}
                        disabled={isResettingBranch}
                        onClick={(event) => {
                          event.stopPropagation();
                          onResetDefaultBranch();
                        }}
                        className={cn(
                          "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground outline-none transition-opacity hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait disabled:opacity-50",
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
                        data-testid="sidebar-workspace-doc-button"
                        aria-label={copy.openWorkspaceFilesTooltip}
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpenWorkspaceFiles();
                        }}
                        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-60 outline-none transition-opacity hover:text-sidebar-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                  >
                    <FileTextIcon aria-hidden className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup side="right" sideOffset={6}>
                    {copy.openWorkspaceFilesTooltip}
                  </TooltipPopup>
                </Tooltip>
              ) : (
                <FileTextIcon
                  aria-hidden
                  data-testid="sidebar-workspace-doc-icon"
                  className="size-3.5 shrink-0 text-sidebar-muted-foreground opacity-55"
                />
              )}
            </span>
          </div>
        ) : null}

        {/* Child compact thread rows or empty-workspace quick start button */}
        <ul role="presentation" className="mt-0.5 flex flex-col gap-px">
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
            className="mt-0.5 flex h-6 w-full cursor-pointer items-center gap-1.5 rounded-md pl-5 pr-2 text-left text-2xs text-sidebar-muted-foreground/80 outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <PlusIcon aria-hidden className="size-3 shrink-0" />
            <span className="truncate">{copy.emptyWorkspaceNewSessionHint}</span>
          </button>
        ) : null}
      </div>
    </li>
  );
});
