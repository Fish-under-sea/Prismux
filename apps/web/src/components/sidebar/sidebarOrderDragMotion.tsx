import type { DragEvent as ReactDragEvent } from "react";

import { cn } from "~/lib/utils";
import type { SidebarDropPlacement } from "./sidebarWorkspaceGrouping";

/**
 * Shared drag-and-drop motion tokens and drop indicator reused across sidebar
 * project headers and workspace/branch cards so every reorderable level speaks
 * the exact same visual motion language.
 */
export const SIDEBAR_ORDER_DRAG_TRANSITION_CLASS =
  "transition-[background-color,border-color,box-shadow,transform,scale,opacity] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none";

export const SIDEBAR_ORDER_DRAGGING_SURFACE_CLASS =
  "scale-[0.98] bg-sidebar-row-active/55 opacity-50 ring-1 ring-primary/45 shadow-xs";

export function sidebarOrderDropShiftClass(
  dropIndicator: SidebarDropPlacement | null | undefined,
): string | undefined {
  if (dropIndicator === "before") return "translate-y-[1px]";
  if (dropIndicator === "after") return "-translate-y-[1px]";
  return undefined;
}

export function SidebarOrderDropIndicator({
  placement,
  testId,
  className,
}: {
  readonly placement: SidebarDropPlacement;
  readonly testId: string;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      className={cn(
        "pointer-events-none absolute inset-x-1 z-20 flex items-center transition-opacity duration-100 starting:opacity-0 motion-reduce:transition-none",
        placement === "before" ? "-top-1" : "-bottom-1",
        className,
      )}
    >
      <span className="size-2 shrink-0 rounded-full bg-primary ring-2 ring-primary/25 shadow-xs" />
      <span
        className="h-0.5 flex-1 rounded-full bg-primary"
        style={{ boxShadow: "0 0 8px var(--pmx-accent, var(--color-primary))" }}
      />
    </span>
  );
}

/**
 * Attaches the standard compact sidebar reorder drag ghost pill so dragging a
 * project folder or a multi-thread workspace card stays crisp and never drags
 * a tall snapshot of nested rows.
 */
export function attachSidebarOrderDragGhost(
  event: ReactDragEvent<HTMLElement>,
  input: {
    readonly badgeText: string;
    readonly labelText: string;
  },
): void {
  if (typeof document === "undefined" || typeof event.dataTransfer.setDragImage !== "function") {
    return;
  }
  const ghost = document.createElement("div");
  ghost.setAttribute("aria-hidden", "true");
  ghost.className =
    "pointer-events-none fixed -top-[9999px] -left-[9999px] z-[9999] inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border border-primary/45 bg-popover px-2.5 py-1 text-xs font-semibold text-popover-foreground shadow-md";
  const badge = document.createElement("span");
  badge.className =
    "inline-flex shrink-0 items-center rounded-sm bg-primary/15 px-1 py-0.5 text-[10px] font-medium text-primary";
  badge.textContent = input.badgeText;
  const label = document.createElement("span");
  label.className = "truncate";
  label.textContent = input.labelText;
  ghost.append(badge, label);
  document.body.append(ghost);
  event.dataTransfer.setDragImage(ghost, 20, 16);
  requestAnimationFrame(() => {
    ghost.remove();
  });
}
