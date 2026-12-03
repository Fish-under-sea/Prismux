import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { cn } from "../../lib/utils";

/**
 * Shared continuity motion timing curve (`ui-continuity-motion/SKILL.md`):
 * fast initial launch + soft long deceleration, desktop-scaled 200–300ms durations,
 * GPU-only `transform`/`opacity`, and 150ms fade fallback under `prefers-reduced-motion`.
 */
export const PMX_EASE_CONTINUITY = "cubic-bezier(0.32, 0.72, 0, 1)" as const;

export interface ContinuityPillOption<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly badge?: string | number;
  readonly icon?: ReactNode;
  readonly title?: string;
  readonly disabled?: boolean;
}

export interface ContinuityPillGroupProps<T extends string> {
  readonly options: ReadonlyArray<ContinuityPillOption<T>>;
  readonly value: T;
  readonly onChange: (next: T) => void;
  readonly ariaLabel?: string;
  readonly size?: "sm" | "md";
  readonly className?: string;
  readonly fullWidth?: boolean;
}

interface IndicatorGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly ready: boolean;
}

/**
 * Measures the active trigger inside a container and smoothly glides a single shared
 * GPU capsule indicator (`translate3d` + `width`) with brief mid-flight `scaleY(0.90)` compression.
 */
export function useContinuityIndicator<T extends string>(
  activeId: T,
  containerRef: React.RefObject<HTMLElement | null>,
  itemRefs: React.MutableRefObject<Map<string, HTMLElement>>,
): {
  readonly geometry: IndicatorGeometry;
  readonly moving: boolean;
  readonly direction: "left" | "right" | "none";
} {
  const [geometry, setGeometry] = useState<IndicatorGeometry>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    ready: false,
  });
  const [moving, setMoving] = useState(false);
  const [direction, setDirection] = useState<"left" | "right" | "none">("none");
  const prevXRef = useRef<number | null>(null);
  const moveTimerRef = useRef<number | null>(null);

  const measure = useCallback(
    (animateMove: boolean) => {
      const container = containerRef.current;
      const target = itemRefs.current.get(activeId);
      if (!container || !target) return;
      const cRect = container.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      if (tRect.width === 0 || tRect.height === 0) return;

      const nextX = tRect.left - cRect.left + container.scrollLeft;
      const nextY = tRect.top - cRect.top + container.scrollTop;
      const prevX = prevXRef.current;
      prevXRef.current = nextX;

      if (animateMove && prevX !== null && Math.abs(nextX - prevX) > 2) {
        setDirection(nextX > prevX ? "right" : "left");
        setMoving(true);
        if (moveTimerRef.current !== null && typeof window !== "undefined") {
          window.clearTimeout(moveTimerRef.current);
        }
        if (typeof window !== "undefined") {
          moveTimerRef.current = window.setTimeout(() => {
            setMoving(false);
            moveTimerRef.current = null;
          }, 150);
        }
      }

      setGeometry((prev) => {
        if (
          prev.ready &&
          Math.abs(prev.x - nextX) < 0.5 &&
          Math.abs(prev.y - nextY) < 0.5 &&
          Math.abs(prev.width - tRect.width) < 0.5 &&
          Math.abs(prev.height - tRect.height) < 0.5
        ) {
          return prev;
        }
        return {
          x: nextX,
          y: nextY,
          width: tRect.width,
          height: tRect.height,
          ready: true,
        };
      });
    },
    [activeId, containerRef, itemRefs],
  );

  useLayoutEffect(() => {
    measure(true);
  }, [measure]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(container);
    const activeEl = itemRefs.current.get(activeId);
    if (activeEl) ro.observe(activeEl);
    return () => {
      ro.disconnect();
    };
  }, [activeId, containerRef, itemRefs, measure]);

  useEffect(() => {
    return () => {
      if (moveTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(moveTimerRef.current);
      }
    };
  }, []);

  return { geometry, moving, direction };
}

/**
 * Mode (g) Continuity Segmented Pill Group:
 * One shared sliding frosted capsule moves continuously between options instead of
 * jumping backgrounds across discrete buttons.
 */
export function ContinuityPillGroup<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "sm",
  className,
  fullWidth = false,
}: ContinuityPillGroupProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());
  const { geometry, moving } = useContinuityIndicator(value, listRef, itemRefs);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const enabled = options.filter((o) => !o.disabled);
    if (enabled.length === 0) return;
    event.preventDefault();
    let nextOption: ContinuityPillOption<T> | undefined;
    if (event.key === "Home") {
      nextOption = enabled[0];
    } else if (event.key === "End") {
      nextOption = enabled[enabled.length - 1];
    } else {
      const dir = event.key === "ArrowRight" ? 1 : -1;
      for (let step = 1; step <= options.length; step += 1) {
        const idx = (currentIndex + dir * step + options.length) % options.length;
        const candidate = options[idx];
        if (candidate && !candidate.disabled) {
          nextOption = candidate;
          break;
        }
      }
    }
    if (nextOption) {
      onChange(nextOption.id);
      itemRefs.current.get(nextOption.id)?.focus();
    }
  };

  const indicatorStyle: CSSProperties | undefined = geometry.ready
    ? {
        width: `${geometry.width}px`,
        height: `${geometry.height}px`,
        transform: `translate3d(${geometry.x}px, ${geometry.y}px, 0) scaleY(${moving ? 0.91 : 1})`,
      }
    : undefined;

  return (
    <div
      ref={listRef}
      role="radiogroup"
      aria-label={ariaLabel}
      data-slot="continuity-pill-group"
      className={cn(
        "relative inline-flex max-w-full items-center gap-0.5 rounded-full border border-border/65 bg-muted/45 p-1 backdrop-blur-xs",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {geometry.ready ? (
        <span
          aria-hidden="true"
          data-slot="continuity-pill-indicator"
          style={indicatorStyle}
          className="pmx-continuity-capsule-indicator pointer-events-none absolute top-0 left-0 z-0 rounded-full border border-border/75 bg-background/95 shadow-[0_2px_8px_-3px_rgba(15,23,42,0.18)] dark:bg-card/95 dark:shadow-[0_4px_12px_-4px_rgba(0,0,0,0.55)]"
        />
      ) : null}
      {options.map((option, index) => {
        const active = option.id === value;
        return (
          <button
            key={option.id}
            ref={(node) => {
              if (node) itemRefs.current.set(option.id, node);
              else itemRefs.current.delete(option.id);
            }}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={option.disabled}
            title={option.title}
            tabIndex={active ? 0 : -1}
            onClick={() => {
              if (!option.disabled) onChange(option.id);
            }}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={cn(
              "relative z-1 inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              fullWidth && "flex-1",
              size === "sm" ? "min-h-7 px-3 py-1 text-xs" : "min-h-8 px-3.5 py-1.5 text-[12.5px]",
              active
                ? cn("font-semibold text-foreground", !geometry.ready && "bg-background shadow-xs")
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.icon}
            <span>{option.label}</span>
            {option.badge !== undefined && option.badge !== "" ? (
              <span
                className={cn(
                  "inline-flex min-w-4 items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium tabular-nums",
                  active
                    ? "bg-primary/14 text-primary"
                    : "bg-foreground/8 text-muted-foreground",
                )}
              >
                {option.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Mode (b/f) Smooth Continuity Disclosure:
 * Expands and collapses via CSS grid-template-rows + subtle inner transform/opacity
 * so panels never snap in/out abruptly and stay interruptible mid-flight.
 */
export function ContinuityDisclosure({
  open,
  children,
  className,
  innerClassName,
}: {
  readonly open: boolean;
  readonly children: ReactNode;
  readonly className?: string;
  readonly innerClassName?: string;
}) {
  return (
    <div
      data-slot="continuity-disclosure"
      data-open={open ? "true" : "false"}
      aria-hidden={!open}
      className={cn("pmx-continuity-disclosure", className)}
    >
      <div className="pmx-continuity-disclosure-inner">
        <div className={cn("pmx-continuity-disclosure-content", innerClassName)}>{children}</div>
      </div>
    </div>
  );
}

/**
 * Subtle bounded stagger wrapper (25ms per item, capped at 150ms total) for panel reveal rhythm.
 */
export function ContinuityStaggerItem({
  index,
  children,
  className,
}: {
  readonly index: number;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const delayMs = Math.min(Math.max(0, index), 6) * 25;
  return (
    <div
      className={cn("pmx-continuity-stagger-item", className)}
      style={{ "--pmx-stagger-delay": `${delayMs}ms` } as CSSProperties}
    >
      {children}
    </div>
  );
}
