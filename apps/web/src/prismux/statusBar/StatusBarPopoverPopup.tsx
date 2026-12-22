import type { ReactNode } from "react";

import { PopoverPopup } from "~/components/ui/popover";
import { STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS } from "./statusBarContextMenuPolicy";

export function StatusBarPopoverPopup({
  children,
  align,
}: {
  readonly children: ReactNode;
  readonly align: "start" | "end";
}) {
  return (
    <PopoverPopup
      {...STATUS_BAR_CONTEXT_MENU_EXEMPT_PROPS}
      side="top"
      align={align}
      sideOffset={8}
      padding="none"
      data-pmx-glass-zone="overlays"
      data-pmx-status-popover="1"
    >
      {children}
    </PopoverPopup>
  );
}
