import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/models";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@prismux/client-runtime/environment";
import type { ContextMenuSource } from "@prismux/core-contracts";
import {
  AlertCircleIcon,
  ChevronDownIcon,
  FileTextIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GripVerticalIcon,
  LoaderCircleIcon,
  NetworkIcon,
  PinIcon,
  PinOffIcon,
  RotateCcwIcon,
  SquarePenIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  memo,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { ensureLocalApi } from "../../localApi";
import { useOptionalPrismuxActions } from "../../prismux/PrismuxRuntimeProvider";
import { useOptionalPrismuxTelemetry } from "../../prismux/PrismuxTelemetryContext";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useProjectClone } from "../../state/projectClones";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";
import {
  findWorkspaceListeningPorts,
  formatPortMicroBadgeLabel,
  resolvePrimaryPortUrl,
  stopActivationKeyPropagation,
} from "./sidebarMicroIndicators";
import {
  isDefaultLikeWorkspaceBranch,
  type SidebarDropPlacement,
} from "./sidebarWorkspaceGrouping";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-primary animate-pulse motion-reduce:animate-none",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
  working: msg(", working", { $context: "project folder status, read after its name" }),
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count and a status dot only while it is closed, so a
 * closed folder still says when a hidden thread needs you.
 */
const EMPTY_LAST_VISITED_MAP: Readonly<Record<string, string>> = {};

export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (group: SidebarProjectSnapshot) => void;
  onPin?: ((group: SidebarProjectSnapshot) => void) | undefined;
  onUnpin?: ((group: SidebarProjectSnapshot) => void) | undefined;
  onCreateWorkspace?: (group: SidebarProjectSnapshot) => void;
  onNewThread?: (group: SidebarProjectSnapshot) => void;
  /** 无主工作区或单主工作区扁平态时在项目标题栏展示快捷新建主目录对话按钮 */
  showQuickNewThreadAction?: boolean;
  /** 单主工作区自适应扁平态下，在项目头内联展示的当前分支名 */
  inlineBranch?: string | null | undefined;
  /** 侧边栏紧凑密度开关 */
  compactMode?: boolean | undefined;
  /** 扁平态下直接打开主工作区文件与变更 */
  onOpenWorkspaceFiles?: (() => void) | undefined;
  /** 扁平态下当主工作区处于非默认分支时一键切回默认分支 */
  onResetDefaultBranch?: (() => void) | undefined;
  isResettingBranch?: boolean | undefined;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  canReorder?: boolean;
  isDragging?: boolean;
  dropIndicator?: SidebarDropPlacement | null;
  onDragStartProject?: (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => void;
  onDragOverProject?: (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => void;
  onDragLeaveProject?: (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => void;
  onDropProject?: (group: SidebarProjectSnapshot, event: ReactDragEvent<HTMLElement>) => void;
  onDragEndProject?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const orcaCopy = useOrcaProjectsCopy();
  const { group, collapsed, hiddenThreads } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const activeClone = useProjectClone(scopeProjectRef(group.environmentId, group.id));
  const localLastVisitedAtById = useUiStateStore((state) =>
    collapsed ? state.threadLastVisitedAtById : EMPTY_LAST_VISITED_MAP,
  );
  const prismuxTelemetry = useOptionalPrismuxTelemetry();
  const prismuxActions = useOptionalPrismuxActions();
  const folderPorts = findWorkspaceListeningPorts(
    prismuxTelemetry?.portsState.ports ?? [],
    group.workspaceRoot,
  );
  const folderPortLabel = formatPortMicroBadgeLabel(folderPorts);
  const folderPrimaryUrl = resolvePrimaryPortUrl(folderPorts);
  const handleFolderPortClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (folderPorts.length === 1 && folderPrimaryUrl && !event.shiftKey) {
      try {
        void ensureLocalApi()
          .shell.openExternal(folderPrimaryUrl)
          .catch(() => {
            window.open(folderPrimaryUrl, "_blank", "noopener,noreferrer");
          });
      } catch {
        window.open(folderPrimaryUrl, "_blank", "noopener,noreferrer");
      }
      return;
    }
    prismuxActions?.requestOpenPortsPopover(group.workspaceRoot);
  };
  const dot = collapsed
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const isPinned = group.pinned === true;
  const [pinMotion, setPinMotion] = useState<"pin" | "unpin" | null>(null);
  const canTogglePin = isPinned ? props.onUnpin !== undefined : props.onPin !== undefined;
  const pinActionLabel = isPinned ? gt("Unpin project") : gt("Pin project");
  const canReorder = props.canReorder === true;
  const isDragging = canReorder && props.isDragging === true;
  const dropIndicator = canReorder ? (props.dropIndicator ?? null) : null;
  const inlineBranch = props.inlineBranch?.trim() || null;
  const canResetDefaultBranch =
    Boolean(inlineBranch) &&
    props.onResetDefaultBranch !== undefined &&
    !isDefaultLikeWorkspaceBranch(inlineBranch);
  const hasHoverActions = Boolean(
    props.onCreateWorkspace ||
    props.onNewThread ||
    props.onOpenWorkspaceFiles ||
    canResetDefaultBranch,
  );
  const dragHandlers = canReorder
    ? {
        draggable: true,
        onDragStart: (event: ReactDragEvent<HTMLElement>) =>
          props.onDragStartProject?.(group, event),
        onDragOver: (event: ReactDragEvent<HTMLElement>) => props.onDragOverProject?.(group, event),
        onDragLeave: (event: ReactDragEvent<HTMLElement>) =>
          props.onDragLeaveProject?.(group, event),
        onDrop: (event: ReactDragEvent<HTMLElement>) => props.onDropProject?.(group, event),
        onDragEnd: () => props.onDragEndProject?.(),
      }
    : {
        draggable: false,
      };
  return (
    <li
      data-testid="sidebar-project-folder"
      data-sidebar-project-key={group.projectKey}
      data-sidebar-pinned={isPinned ? "true" : "false"}
      data-sidebar-reorderable={canReorder ? "true" : "false"}
      data-sidebar-dragging={isDragging ? "true" : undefined}
      data-sidebar-drop-indicator={dropIndicator ?? undefined}
      className="group/project-folder relative mt-1.5 list-none first:mt-0.5"
    >
      {dropIndicator ? (
        <span
          aria-hidden="true"
          data-testid={`sidebar-project-drop-indicator-${dropIndicator}`}
          className={cn(
            "pointer-events-none absolute inset-x-1 z-20 flex items-center animate-in fade-in duration-100",
            dropIndicator === "before" ? "-top-1" : "-bottom-1",
          )}
        >
          <span className="size-2 shrink-0 rounded-full bg-primary ring-2 ring-primary/25 shadow-xs" />
          <span className="h-0.5 flex-1 rounded-full bg-primary shadow-[0_0_8px_var(--pmx-accent,var(--color-primary))]" />
        </span>
      ) : null}
      <div
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "relative flex w-full items-center gap-1 rounded-(--control-radius) px-2 transition-[background-color,border-color,box-shadow,transform,scale,opacity] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none hover:bg-sidebar-row-hover focus-within:has-[>[data-sidebar-row]:focus-visible]:ring-2 focus-within:has-[>[data-sidebar-row]:focus-visible]:ring-inset focus-within:has-[>[data-sidebar-row]:focus-visible]:ring-ring",
          props.compactMode ? "h-6" : "h-7",
          canReorder && "cursor-grab active:cursor-grabbing",
          isDragging &&
            "scale-[0.98] bg-sidebar-row-active/55 opacity-50 ring-1 ring-primary/45 shadow-xs",
          dropIndicator === "before" && "translate-y-[1px]",
          dropIndicator === "after" && "-translate-y-[1px]",
        )}
        {...dragHandlers}
      >
        {/* Unified fixed-width leading slot guarantees exact vertical alignment across pinned & unpinned rows */}
        <span
          data-testid={`sidebar-project-leading-slot-${group.projectKey}`}
          className="-ml-1.5 inline-flex size-5 shrink-0 items-center justify-center"
        >
          {canTogglePin ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    draggable={false}
                    data-testid={`sidebar-project-pin-button-${group.projectKey}`}
                    data-pin-state={isPinned ? "pinned" : "unpinned"}
                    data-pin-motion={pinMotion ?? undefined}
                    aria-label={pinActionLabel}
                    aria-pressed={isPinned}
                    onPointerDown={(event) => event.stopPropagation()}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (isPinned) {
                        setPinMotion("unpin");
                        props.onUnpin?.(group);
                      } else {
                        setPinMotion("pin");
                        props.onPin?.(group);
                      }
                      if (event.detail > 0) event.currentTarget.blur();
                    }}
                    onAnimationEnd={(event) => {
                      if (
                        event.animationName === "pmx-pin-tack" ||
                        event.animationName === "pmx-pin-release"
                      ) {
                        setPinMotion(null);
                      }
                    }}
                    onKeyDown={(event) => {
                      stopActivationKeyPropagation(event);
                    }}
                    className="pmx-sidebar-pin-btn inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <span className="pmx-sidebar-pin-glyph relative inline-flex size-3 items-center justify-center">
                  <PinIcon
                    aria-hidden
                    className="pmx-sidebar-pin-icon absolute inset-0 size-3 shrink-0"
                  />
                  {isPinned ? (
                    <PinOffIcon
                      aria-hidden
                      className="pmx-sidebar-pinoff-icon absolute inset-0 size-3 shrink-0"
                    />
                  ) : null}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="right">{pinActionLabel}</TooltipPopup>
            </Tooltip>
          ) : isPinned ? (
            <span
              aria-hidden
              data-testid={`sidebar-project-pin-indicator-${group.projectKey}`}
              className="inline-flex size-5 shrink-0 items-center justify-center text-primary/80"
            >
              <PinIcon aria-hidden className="size-3 shrink-0" />
            </span>
          ) : canReorder ? (
            <GripVerticalIcon
              aria-hidden
              data-testid={`sidebar-project-drag-handle-${group.projectKey}`}
              className={cn(
                "size-3 shrink-0 text-sidebar-muted-foreground/50 opacity-0 transition-[opacity,color] duration-150 group-hover/project-folder:opacity-100 group-focus-within/project-folder:opacity-100",
                isDragging && "text-primary opacity-100",
              )}
            />
          ) : (
            <span
              aria-hidden
              data-testid={`sidebar-project-leading-spacer-${group.projectKey}`}
              className="inline-flex size-5 shrink-0"
            />
          )}
        </span>
        <button
          type="button"
          data-sidebar-row={rowId}
          aria-expanded={!collapsed}
          onClick={() => props.onToggle(group)}
          className={cn(
            "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none",
            canReorder && "cursor-grab active:cursor-grabbing",
          )}
        >
          <ProjectFavicon project={group} className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground/95">
            {group.displayName}
          </span>
          {inlineBranch ? (
            <span
              data-testid="sidebar-project-inline-branch"
              aria-label={inlineBranch}
              className={cn(
                "inline-flex max-w-24 shrink items-center gap-0.5 truncate rounded-sm px-1 py-0.5 font-mono text-3xs leading-none text-sidebar-muted-foreground/75 transition-opacity",
                hasHoverActions &&
                  "group-hover/project-folder:hidden group-has-[[data-sidebar-action-for]:focus]/project-folder:hidden pointer-coarse:hidden",
              )}
            >
              <GitBranchIcon aria-hidden className="size-2.5 shrink-0 opacity-75" />
              <span className="truncate">{inlineBranch}</span>
            </span>
          ) : null}
          {activeClone && activeClone.phase !== "done" ? (
            <span
              data-testid={`sidebar-project-clone-badge-${group.projectKey}`}
              data-clone-phase={activeClone.phase}
              title={
                activeClone.phase === "running"
                  ? (activeClone.detail ?? orcaCopy.cloneRunningTooltip)
                  : activeClone.phase === "failed"
                    ? (activeClone.error ?? orcaCopy.cloneFailedTooltip)
                    : orcaCopy.cloneCancelledTooltip
              }
              className={cn(
                "inline-flex h-4 shrink-0 items-center gap-1 rounded-sm px-1.5 font-mono text-[10px] leading-none font-medium tabular-nums",
                hasHoverActions &&
                  "group-hover/project-folder:hidden group-has-[[data-sidebar-action-for]:focus]/project-folder:hidden pointer-coarse:hidden",
                activeClone.phase === "running"
                  ? "bg-primary/15 text-primary"
                  : activeClone.phase === "failed"
                    ? "bg-destructive/15 text-destructive-foreground"
                    : "bg-warning/15 text-warning-foreground",
              )}
            >
              {activeClone.phase === "running" ? (
                <LoaderCircleIcon aria-hidden className="size-2.5 shrink-0 animate-spin" />
              ) : (
                <AlertCircleIcon aria-hidden className="size-2.5 shrink-0" />
              )}
              <span>
                {activeClone.phase === "running"
                  ? `${orcaCopy.cloneRunningBadge}${
                      typeof activeClone.percent === "number" ? ` ${activeClone.percent}%` : ""
                    }`
                  : activeClone.phase === "failed"
                    ? orcaCopy.cloneFailedBadge
                    : orcaCopy.cloneCancelledBadge}
              </span>
            </span>
          ) : null}
          {folderPortLabel ? (
            <span
              role="button"
              tabIndex={0}
              data-testid={`sidebar-folder-port-badge-${group.projectKey}`}
              title={
                folderPorts.length === 1 && folderPrimaryUrl
                  ? gt("Click to open {url} · Shift+click to inspect ports", {
                      url: folderPrimaryUrl,
                    })
                  : gt(
                      "{count, plural, one {Click to inspect {count} listening workspace port} other {Click to inspect {count} listening workspace ports}}",
                      { count: folderPorts.length },
                    )
              }
              onClick={(event) => {
                handleFolderPortClick(event);
                if (event.detail > 0) event.currentTarget.blur();
              }}
              onKeyDown={(event) => {
                stopActivationKeyPropagation(event);
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  prismuxActions?.requestOpenPortsPopover(group.workspaceRoot);
                }
              }}
              className={cn(
                "inline-flex h-4 shrink-0 cursor-pointer items-center gap-0.5 rounded-sm bg-emerald-600/15 px-1 font-mono text-[10px] leading-none font-semibold text-emerald-800 tabular-nums transition-colors hover:bg-emerald-600/25 dark:bg-emerald-400/18 dark:text-emerald-200",
                hasHoverActions &&
                  "group-hover/project-folder:hidden group-has-[[data-sidebar-action-for]:focus]/project-folder:hidden pointer-coarse:hidden",
              )}
            >
              <NetworkIcon aria-hidden className="size-2.5 shrink-0" />
              <span>{folderPortLabel}</span>
            </span>
          ) : null}
          {dot ? (
            <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
              <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
            </span>
          ) : null}
          {collapsed && hiddenThreads.length > 0 ? (
            <span
              className={cn(
                "shrink-0 text-xs tabular-nums text-sidebar-muted-foreground",
                hasHoverActions &&
                  "group-hover/project-folder:hidden group-has-[[data-sidebar-action-for]:focus]/project-folder:hidden pointer-coarse:hidden",
              )}
            >
              {hiddenThreads.length}
            </span>
          ) : null}
        </button>
        {/* 悬停或键盘聚焦时切入正常 Flex 布局流，迫使长项目名自动收缩截断而非与按钮重叠 */}
        {hasHoverActions ? (
          <span
            draggable={false}
            data-testid="sidebar-project-hover-actions"
            className="pointer-events-none absolute inset-y-0 right-6 flex shrink-0 items-center gap-0.5 opacity-0 focus-within:pointer-events-auto focus-within:static focus-within:opacity-100 group-hover/project-folder:pointer-events-auto group-hover/project-folder:static group-hover/project-folder:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:static pointer-coarse:opacity-100"
          >
            {canResetDefaultBranch ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      data-sidebar-action-for={rowId}
                      data-testid="sidebar-project-reset-branch"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={props.isResettingBranch}
                      aria-label={orcaCopy.resetToDefaultBranchAction}
                      onClick={() => props.onResetDefaultBranch?.()}
                    />
                  }
                >
                  <RotateCcwIcon
                    aria-hidden
                    className={cn(
                      props.isResettingBranch && "animate-spin motion-reduce:animate-none",
                    )}
                  />
                </TooltipTrigger>
                <TooltipPopup>{orcaCopy.resetToDefaultBranchTooltip}</TooltipPopup>
              </Tooltip>
            ) : null}
            {props.onOpenWorkspaceFiles ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      data-sidebar-action-for={rowId}
                      data-testid="sidebar-project-workspace-files"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={orcaCopy.openWorkspaceFilesTooltip}
                      onClick={() => props.onOpenWorkspaceFiles?.()}
                    />
                  }
                >
                  <FileTextIcon aria-hidden />
                </TooltipTrigger>
                <TooltipPopup>{orcaCopy.openWorkspaceFilesTooltip}</TooltipPopup>
              </Tooltip>
            ) : null}
            {props.onNewThread && (!props.onCreateWorkspace || props.showQuickNewThreadAction) ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      data-sidebar-action-for={rowId}
                      data-testid="sidebar-project-new-thread"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("New thread in {project}", { project: group.displayName })}
                      onClick={() => props.onNewThread?.(group)}
                    />
                  }
                >
                  <SquarePenIcon aria-hidden />
                </TooltipTrigger>
                <TooltipPopup>
                  <T>
                    New thread in <Var>{group.displayName}</Var>
                  </T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
            {props.onCreateWorkspace ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      data-sidebar-action-for={rowId}
                      data-testid="sidebar-project-new-workspace"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={orcaCopy.newWorkspaceInProjectTooltip(group.displayName)}
                      onClick={() => props.onCreateWorkspace?.(group)}
                    />
                  }
                >
                  <FolderGit2Icon aria-hidden />
                </TooltipTrigger>
                <TooltipPopup>
                  {orcaCopy.newWorkspaceInProjectTooltip(group.displayName)}
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </span>
        ) : null}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => props.onToggle(group)}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center text-sidebar-muted-foreground outline-none"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
          />
        </button>
      </div>
    </li>
  );
});
