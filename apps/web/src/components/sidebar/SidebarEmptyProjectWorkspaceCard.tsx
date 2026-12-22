import { PlusIcon } from "lucide-react";
import { memo } from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";

export interface SidebarEmptyProjectWorkspaceCardProps {
  readonly group: SidebarProjectSnapshot;
  readonly compactMode?: boolean | undefined;
  readonly onStartSession: (group: SidebarProjectSnapshot) => void;
}

/**
 * 展开无工作区的普通项目时展示的紧凑虚线占位卡：
 * 点击直接开启项目主目录临时草稿对话，仅在实际发出首条消息后才由服务端落盘主工作区。
 */
export const SidebarEmptyProjectWorkspaceCard = memo(function SidebarEmptyProjectWorkspaceCard({
  group,
  compactMode = false,
  onStartSession,
}: SidebarEmptyProjectWorkspaceCardProps) {
  const copy = useOrcaProjectsCopy();

  return (
    <li
      data-testid="sidebar-empty-project-workspace-card"
      data-sidebar-project-key={group.projectKey}
      className="my-0.5 ml-[15px] list-none border-l border-sidebar-border/45 pl-2 [[data-pmx-glass='1']_&]:border-white/12"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-testid={`sidebar-empty-project-create-session-${group.projectKey}`}
              onClick={() => onStartSession(group)}
              className={`motion-press group/empty-ws flex ${compactMode ? "h-6" : "h-7"} w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-dashed border-sidebar-border/75 bg-sidebar-row-hover/15 px-2 text-left text-2xs text-sidebar-muted-foreground transition-colors duration-150 hover:border-primary/55 hover:bg-sidebar-row-hover/65 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [[data-pmx-glass='1']_&]:border-white/18 [[data-pmx-glass='1']_&]:bg-white/[0.03] [[data-pmx-glass='1']_&]:hover:border-primary/60 [[data-pmx-glass='1']_&]:hover:bg-white/[0.08]`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <PlusIcon
                  aria-hidden
                  className="size-3 shrink-0 text-sidebar-muted-foreground/80 transition-colors group-hover/empty-ws:text-primary"
                />
                <span className="truncate font-medium">{copy.emptyProjectNewSessionLabel}</span>
              </span>
              <span className="shrink-0 rounded-sm bg-sidebar-row-hover/65 px-1.5 py-0.5 text-3xs leading-none font-medium text-sidebar-muted-foreground/85 transition-colors group-hover/empty-ws:bg-primary/14 group-hover/empty-ws:text-primary [[data-pmx-glass='1']_&]:bg-white/6">
                {copy.primaryWorkspaceBadge}
              </span>
            </button>
          }
        />
        <TooltipPopup side="right" sideOffset={8}>
          {copy.emptyProjectNewSessionTooltip}
        </TooltipPopup>
      </Tooltip>
    </li>
  );
});
