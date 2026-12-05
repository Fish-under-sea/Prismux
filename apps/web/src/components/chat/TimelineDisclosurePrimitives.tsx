import { ChevronDownIcon } from "lucide-react";
import { useEffect, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { cn } from "~/lib/utils";

/** Smooth CSS `grid-template-rows` (`0fr` <-> `1fr`) + opacity disclosure panel with lazy unmount when closed. */
export function SmoothDisclosure({
  open,
  id,
  className,
  innerClassName,
  onClick,
  onPointerDown,
  children,
}: {
  readonly open: boolean;
  readonly id?: string | undefined;
  readonly className?: string | undefined;
  readonly innerClassName?: string | undefined;
  readonly onClick?: ((e: MouseEvent<HTMLDivElement>) => void) | undefined;
  readonly onPointerDown?: ((e: MouseEvent<HTMLDivElement>) => void) | undefined;
  readonly children: ReactNode;
}) {
  const [rendered, setRendered] = useState(open);
  const [visible, setVisible] = useState(open);
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) {
      setRendered(true);
      if (!rendered) {
        setVisible(false);
      }
    } else {
      setVisible(false);
    }
  }

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- coordinates two-frame CSS grid-template-rows reveal and post-transition unmount
  useEffect(() => {
    if (open) {
      if (visible) return;
      const raf = window.requestAnimationFrame(() => {
        setVisible(true);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (!rendered) return;
    const timer = window.setTimeout(() => {
      setRendered(false);
    }, 175);
    return () => window.clearTimeout(timer);
  }, [open, rendered, visible]);

  if (!rendered) return null;

  return (
    <div
      id={id}
      data-disclosure-panel={visible ? "open" : "closing"}
      onClick={onClick}
      onPointerDown={onPointerDown}
      className={cn(
        "grid [contain:layout_style] [overflow-anchor:none] transition-[grid-template-rows,opacity] duration-[160ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
        visible ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        className,
      )}
    >
      <div className={cn("min-h-0 overflow-hidden", innerClassName)}>{children}</div>
    </div>
  );
}

/** DSH leading 16px disclosure slot: idle icon crossfades to rotating ChevronDown on hover/focus/open. */
export function DshDisclosureLeadingSlot({
  icon,
  expandable,
  expanded,
  iconClassName,
  iconStyle,
  groupScope = "disclosure-row",
  role,
  ariaLabel,
  liveDot = false,
  wideIcon = false,
}: {
  readonly icon: ReactNode;
  readonly expandable: boolean;
  readonly expanded: boolean;
  readonly iconClassName?: string | undefined;
  readonly iconStyle?: CSSProperties | undefined;
  readonly groupScope?: "disclosure-row" | "timeline-row" | "live-work" | undefined;
  readonly role?: "img" | undefined;
  readonly ariaLabel?: string | undefined;
  readonly liveDot?: boolean | undefined;
  readonly wideIcon?: boolean | undefined;
}) {
  const hideOnHoverFocus =
    groupScope === "live-work"
      ? "group-hover/live-work:opacity-0 group-focus-visible/live-work:opacity-0"
      : groupScope === "timeline-row"
        ? "group-hover/timeline-row:opacity-0 group-focus-visible/timeline-row:opacity-0"
        : "group-hover/disclosure-row:opacity-0 group-focus-visible/disclosure-row:opacity-0";
  const showOnHoverFocus =
    groupScope === "live-work"
      ? "group-hover/live-work:opacity-100 group-focus-visible/live-work:opacity-100"
      : groupScope === "timeline-row"
        ? "group-hover/timeline-row:opacity-100 group-focus-visible/timeline-row:opacity-100"
        : "group-hover/disclosure-row:opacity-100 group-focus-visible/disclosure-row:opacity-100";

  const keepWideSlot = wideIcon && (!expandable || !expanded);

  return (
    <span
      data-disclosure-leading="true"
      data-disclosure-wide-icon={wideIcon ? "true" : undefined}
      className={cn(
        iconClassName,
        "relative inline-flex shrink-0 items-center",
        keepWideSlot ? "h-4 w-auto justify-start" : "size-4 justify-center",
      )}
      style={iconStyle}
      role={role}
      aria-label={ariaLabel}
    >
      {expandable ? (
        <>
          {!expanded ? (
            <span
              data-disclosure-icon-idle="true"
              className={cn(
                "inline-flex items-center opacity-100 transition-opacity duration-200 ease-out motion-reduce:transition-none",
                wideIcon ? "h-4 w-auto justify-start" : "size-4 justify-center",
                hideOnHoverFocus,
              )}
            >
              {icon}
            </span>
          ) : null}
          <span
            data-disclosure-chevron="true"
            data-disclosure-state={expanded ? "open" : "closed"}
            aria-hidden="true"
            className={cn(
              "inline-flex items-center justify-center text-current transition-opacity duration-200 ease-out motion-reduce:transition-none",
              expanded
                ? "size-4 opacity-100"
                : cn(
                    "pointer-events-none absolute opacity-0",
                    wideIcon ? "inset-y-0 left-0 size-4" : "inset-0",
                    showOnHoverFocus,
                  ),
            )}
          >
            <ChevronDownIcon
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </span>
        </>
      ) : (
        <span
          className={cn(
            "inline-flex items-center",
            wideIcon ? "h-4 w-auto justify-start" : "size-4 justify-center",
          )}
        >
          {icon}
        </span>
      )}
      {liveDot && !expanded ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -right-0.5 -bottom-0.5 size-1.5 animate-pulse rounded-full bg-primary ring-2 ring-background transition-opacity duration-200 motion-reduce:transition-none",
            expandable && hideOnHoverFocus,
          )}
        />
      ) : null}
    </span>
  );
}
