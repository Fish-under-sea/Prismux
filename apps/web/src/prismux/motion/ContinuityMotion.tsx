import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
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
}

function capsuleTransform(box: IndicatorGeometry, target: IndicatorGeometry) {
  return `translate3d(${box.x}px, ${box.y}px, 0) scale(${box.width / target.width}, ${box.height / target.height})`;
}

// 以当前可见位置为起点。仅滑块形变，文字和焦点框留在原位。
function capsuleFrames(from: IndicatorGeometry, to: IndicatorGeometry): Keyframe[] {
  const left = Math.min(from.x, to.x);
  const right = Math.max(from.x + from.width, to.x + to.width);
  const top = Math.min(from.y, to.y);
  const bottom = Math.max(from.y + from.height, to.y + to.height);
  const dx = Math.abs(to.x - from.x);
  const dy = Math.abs(to.y - from.y);
  const vertical = dy > dx;
  const distance = Math.min(1, Math.hypot(dx / to.width, dy / to.height));
  return Array.from({ length: 25 }, (_, index) => {
    const t = index / 24;
    const progress = 1 - (1 - t) ** 4 * (1 + 3 * t);
    const mix = (a: number, b: number) => a + (b - a) * progress;
    const stretch = distance * 0.16 * Math.sin(3 * Math.PI * t) * (1 - t) ** 1.5;
    const w = mix(from.width, to.width);
    const h = mix(from.height, to.height);
    const squeeze = -stretch * 0.75;
    const width = Math.min(right - left, w * (1 + (vertical ? squeeze : stretch)));
    const height = vertical ? Math.min(bottom - top, h * (1 + stretch)) : h * (1 + squeeze);
    // 将回弹限制在两端的外沿之间，即使中途反向也不会顶出轨道。
    const x = Math.max(left, Math.min(right - width, mix(from.x, to.x) + (w - width) / 2));
    const centerY = mix(from.y, to.y) + (h - height) / 2;
    const y = vertical ? Math.max(top, Math.min(bottom - height, centerY)) : centerY;
    return { transform: capsuleTransform({ x, y, width, height }, to) };
  });
}

export function useContinuityIndicator<T extends string>(
  activeId: T,
  containerRef: React.RefObject<HTMLElement | null>,
  itemRefs: React.MutableRefObject<Map<string, HTMLElement>>,
) {
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const [geometry, setGeometry] = useState<IndicatorGeometry | null>(null);
  const [direction, setDirection] = useState<"left" | "right" | "none">("none");

  const measure = useStableCallback((id: T, animateMove: boolean) => {
    const container = containerRef.current;
    const target = itemRefs.current.get(id);
    if (!container || !target) return;
    const track = container.getBoundingClientRect();
    const button = target.getBoundingClientRect();
    if (!button.width || !button.height || !track.width || !track.height) return;

    // 绝对定位从内边框开始，屏幕坐标还需消除祖先缩放和 CSS zoom。
    const style = getComputedStyle(container);
    const sx = parseFloat(style.width) / track.width;
    const sy = parseFloat(style.height) / track.height;
    const localBox = (rect: DOMRect): IndicatorGeometry => ({
      x: (rect.left - track.left) * sx + container.scrollLeft - parseFloat(style.borderLeftWidth),
      y: (rect.top - track.top) * sy + container.scrollTop - parseFloat(style.borderTopWidth),
      width: rect.width * sx,
      height: rect.height * sy,
    });
    const next = localBox(button);
    if (
      geometry &&
      Math.abs(next.x - geometry.x) < 0.05 &&
      Math.abs(next.y - geometry.y) < 0.05 &&
      Math.abs(next.width - geometry.width) < 0.05 &&
      Math.abs(next.height - geometry.height) < 0.05
    )
      return;

    const indicator = indicatorRef.current;
    const from = indicator && animateMove ? localBox(indicator.getBoundingClientRect()) : null;
    animationRef.current?.cancel();
    if (indicator && from && from.width && from.height) {
      setDirection(next.x > from.x ? "right" : "left");
      if (indicator.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        animationRef.current = indicator.animate(capsuleFrames(from, next), { duration: 380 });
      }
    }
    setGeometry(next);
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 绘制前将滑块对齐到新选中的 DOM 元素。
  useLayoutEffect(() => {
    measure(activeId, true);
  }, [activeId, measure]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 字体或容器变化时按实际 DOM 尺寸重新定位。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    // 前面的标签在字体加载或徽标变化后也会改变选中项的位置。
    return observeResize([container, ...itemRefs.current.values()], () => measure(activeId, false));
  }, [activeId, containerRef, itemRefs, measure]);

  const indicatorStyle: CSSProperties | undefined = geometry
    ? {
        width: geometry.width,
        height: geometry.height,
        transform: capsuleTransform(geometry, geometry),
      }
    : undefined;
  return { indicatorRef, indicatorStyle, direction };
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
  const { indicatorRef, indicatorStyle } = useContinuityIndicator(value, listRef, itemRefs);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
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

  return (
    <div
      ref={listRef}
      role="radiogroup"
      aria-label={ariaLabel}
      data-slot="continuity-pill-group"
      className={cn(
        "relative inline-flex max-w-full items-center gap-0.5 rounded-full border border-border/65 bg-muted/55 p-1",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {indicatorStyle ? (
        <span
          ref={indicatorRef}
          aria-hidden="true"
          data-slot="continuity-pill-indicator"
          style={indicatorStyle}
          className="pmx-continuity-capsule-indicator pointer-events-none absolute top-0 left-0 z-0 rounded-full border border-border/75 bg-background/95 shadow-sm dark:bg-card/95 dark:shadow-md"
        />
      ) : null}
      {options.map((option, index) => {
        const active = option.id === value;
        const button = (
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
            tabIndex={active ? 0 : -1}
            onClick={() => {
              if (!option.disabled) onChange(option.id);
            }}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={cn(
              "relative z-1 inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              fullWidth && "flex-1",
              size === "sm" ? "min-h-7 px-3 py-1 text-xs" : "min-h-8 px-3.5 py-1.5 text-xs",
              active
                ? cn("font-semibold text-foreground", !indicatorStyle && "bg-background shadow-xs")
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.icon}
            <span>{option.label}</span>
            {option.badge !== undefined && option.badge !== "" ? (
              <span
                className={cn(
                  "inline-flex min-w-4 items-center justify-center rounded-full px-1.5 py-0.5 text-3xs leading-none font-medium tabular-nums",
                  active ? "bg-primary/14 text-primary" : "bg-foreground/8 text-muted-foreground",
                )}
              >
                {option.badge}
              </span>
            ) : null}
          </button>
        );
        return option.title ? (
          <Tooltip key={option.id}>
            <TooltipTrigger render={button} />
            <TooltipPopup>{option.title}</TooltipPopup>
          </Tooltip>
        ) : (
          button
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
