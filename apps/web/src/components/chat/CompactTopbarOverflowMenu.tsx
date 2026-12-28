import { useGT } from "gt-react";
import { CheckIcon, MessageSquareIcon, MoreHorizontalIcon, PanelBottomIcon } from "lucide-react";
import { memo } from "react";

import {
  OverviewPanelIcon,
  PrismuxWallpaperSparklesIcon,
} from "../../prismux/PrismuxWallpaperBridge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuShortcut, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface CompactTopbarOverflowMenuProps {
  readonly wallpaperOpen?: boolean | undefined;
  readonly wallpaperAvailable?: boolean | undefined;
  readonly onToggleWallpaper?: (() => void) | undefined;
  readonly overviewOpen?: boolean | undefined;
  readonly overviewShortcutLabel?: string | null | undefined;
  readonly onToggleOverview?: (() => void) | undefined;
  readonly terminalOpen?: boolean | undefined;
  readonly terminalAvailable?: boolean | undefined;
  readonly terminalShortcutLabel?: string | null | undefined;
  readonly onToggleTerminal?: (() => void) | undefined;
  readonly showReturnToChat?: boolean | undefined;
  readonly onReturnToChat?: (() => void) | undefined;
}

/**
 * 紧凑分屏（<= 959px）顶栏溢出菜单：将低频次级开关（壁纸、概览、底部终端、返回聊天）
 * 统一收纳进 `...` 下拉菜单，保留核心状态胶囊与右侧面板/改动入口在顶栏一键直达。
 */
export const CompactTopbarOverflowMenu = memo(function CompactTopbarOverflowMenu({
  wallpaperOpen = false,
  wallpaperAvailable = true,
  onToggleWallpaper,
  overviewOpen = false,
  overviewShortcutLabel,
  onToggleOverview,
  terminalOpen = false,
  terminalAvailable = false,
  terminalShortcutLabel,
  onToggleTerminal,
  showReturnToChat = false,
  onReturnToChat,
}: CompactTopbarOverflowMenuProps) {
  const gt = useGT();
  const hasAnyItem =
    Boolean(onToggleWallpaper) ||
    Boolean(onToggleOverview) ||
    Boolean(onToggleTerminal) ||
    (showReturnToChat && Boolean(onReturnToChat));

  if (!hasAnyItem) {
    return null;
  }

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("More")}
                  data-pmx-topbar-overflow-menu="1"
                  className="size-7 min-w-7 shrink-0 [-webkit-app-region:no-drag]"
                >
                  <MoreHorizontalIcon className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          }
        />
        <TooltipPopup side="bottom">{gt("More")}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom" sideOffset={4}>
        {showReturnToChat && onReturnToChat ? (
          <MenuItem data-pmx-topbar-overflow-item="return-to-chat" onClick={onReturnToChat}>
            <MessageSquareIcon className="size-4 shrink-0" aria-hidden="true" />
            <span className="flex-1 truncate">{gt("Return to chat")}</span>
          </MenuItem>
        ) : null}

        {onToggleWallpaper ? (
          <MenuItem
            data-pmx-topbar-overflow-item="wallpaper"
            disabled={!wallpaperAvailable}
            onClick={onToggleWallpaper}
          >
            <PrismuxWallpaperSparklesIcon className="size-4 shrink-0" active={wallpaperOpen} />
            <span className="flex-1 truncate">{gt("Wallpaper")}</span>
            {wallpaperOpen ? (
              <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : null}
          </MenuItem>
        ) : null}

        {onToggleOverview ? (
          <MenuItem data-pmx-topbar-overflow-item="overview" onClick={onToggleOverview}>
            <OverviewPanelIcon className="size-4 shrink-0" />
            <span className="flex-1 truncate">{gt("Toggle thread details")}</span>
            {overviewOpen ? (
              <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : null}
            {overviewShortcutLabel ? <MenuShortcut>{overviewShortcutLabel}</MenuShortcut> : null}
          </MenuItem>
        ) : null}

        {onToggleTerminal ? (
          <MenuItem
            data-pmx-topbar-overflow-item="terminal"
            disabled={!terminalAvailable}
            onClick={onToggleTerminal}
          >
            <PanelBottomIcon className="size-4 shrink-0" aria-hidden="true" />
            <span className="flex-1 truncate">{gt("Toggle terminal drawer")}</span>
            {terminalOpen ? (
              <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : null}
            {terminalShortcutLabel ? <MenuShortcut>{terminalShortcutLabel}</MenuShortcut> : null}
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
