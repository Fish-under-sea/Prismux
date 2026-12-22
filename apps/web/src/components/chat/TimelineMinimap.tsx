import { resolveTimelineMinimapPreview, type TimelineMinimapItem } from "./timelineMinimapItems";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { T, useGT } from "gt-react";
import { BookmarkIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import {
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "./MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";

const EMPTY_BOOKMARK_IDS: readonly string[] = [];
const MINIMAP_PREVIEW_CLOSE_DELAY_MS = 140;

/**
 * Maps fisheye tick distance to a compositor-only `translate-x` class so the solid
 * left-pointing bookmark triangle always hugs the right tip of its tick without overlap.
 * Tick widths: rest = 8px, d=2 = 10px, d=1 = 16px, d=0 = 24px (with a 3px visual gap).
 */
export function resolveTimelineMinimapBookmarkTriangleOffsetClass(
  activeDistance: number | null,
): string {
  if (activeDistance === 0) return "translate-x-[27px]";
  if (activeDistance === 1) return "translate-x-[19px]";
  if (activeDistance === 2) return "translate-x-[13px]";
  return "translate-x-[11px]";
}

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(onRelease: () => void): () => void {
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    window.removeEventListener("mouseup", check);
    window.removeEventListener("mousemove", check);
  };
  window.addEventListener("mouseup", check);
  window.addEventListener("mousemove", check);
  return stop;
}

export function TimelineMinimap({
  threadKey = null,
  hasPersistentGutter,
  hitStripWidth,
  currentIndex,
  atEnd,
  items,
  stripMap,
  onWheel,
  onSelect,
}: {
  threadKey?: string | null | undefined;
  hasPersistentGutter: boolean;
  hitStripWidth: number;
  currentIndex: number | null;
  atEnd: boolean;
  items: ReadonlyArray<TimelineMinimapItem>;
  stripMap: Map<string, HTMLSpanElement>;
  onWheel: (event: WheelEvent) => void;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const gt = useGT();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const stripContainerRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const bookmarkedIdList = useUiStateStore((state) =>
    threadKey
      ? (state.threadMinimapBookmarksById[threadKey] ?? EMPTY_BOOKMARK_IDS)
      : EMPTY_BOOKMARK_IDS,
  );
  const toggleThreadMinimapBookmark = useUiStateStore((state) => state.toggleThreadMinimapBookmark);
  const bookmarkedIds = new Set(bookmarkedIdList);

  const cancelScheduledClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleClose = () => {
    cancelScheduledClose();
    if (typeof window === "undefined") {
      setActiveIndex(null);
      return;
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setActiveIndex(null);
    }, MINIMAP_PREVIEW_CLOSE_DELAY_MS);
  };

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears any pending hover-bridge close timer on unmount
  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  const wheelTargetRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  };

  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = resolveTimelineMinimapPreview(
    resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null),
  );
  const isActiveBookmarked = activeItem !== null && bookmarkedIds.has(activeItem.id);
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough;
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
  const previousItem =
    resolvedCurrentIndex === null ? null : (items[resolvedCurrentIndex - 1] ?? null);
  const nextItem =
    resolvedCurrentIndex === null || atEnd ? null : (items[resolvedCurrentIndex + 1] ?? null);

  const resolveActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    });
  };

  const updateActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    cancelScheduledClose();
    const nextIndex = resolveActiveIndexFromPointer(event);
    setActiveIndex(nextIndex);
  };

  const moveActiveIndex = (delta: number) => {
    cancelScheduledClose();
    setActiveIndex((current) => {
      const base = current ?? 0;
      return Math.max(0, Math.min(items.length - 1, base + delta));
    });
  };

  const handleToggleBookmark = (itemId: string) => {
    if (!threadKey) return;
    toggleThreadMinimapBookmark(threadKey, itemId);
  };

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
    return null;
  }

  return (
    <div
      className={cn(
        "group/minimap pointer-events-none absolute inset-y-0 left-0 z-40 w-18",
        hasPersistentGutter
          ? "opacity-100"
          : "hidden opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 [@media(pointer:fine)]:block",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
      ref={wheelTargetRef}
    >
      <div className="relative h-full w-full select-none">
        <div
          ref={stripContainerRef}
          className={cn(
            "absolute top-1/2 left-3 -translate-y-1/2",
            hitStripWidth > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          onBlur={(event) => {
            const nextFocused = event.relatedTarget as Node | null;
            if (!nextFocused || !stripContainerRef.current?.contains(nextFocused)) {
              cancelScheduledClose();
              setActiveIndex(null);
            }
          }}
          onMouseDown={() => {
            if (pressedOnStripRef.current) return;
            pressedOnStripRef.current = true;
            onMouseButtonsReleased(() => {
              pressedOnStripRef.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return;
            setPassThrough(true);
            onMouseButtonsReleased(() => setPassThrough(false));
          }}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            width: hitStripWidth,
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={previousItem === null}
            interactive={navigationInteractive}
            onClick={() => {
              if (previousItem) onSelect(previousItem);
            }}
          />
          <button
            aria-label={gt("Jump to message: {text}", {
              text: activeItem?.userText ?? gt("User message"),
            })}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            data-testid="timeline-minimap-rail"
            onClick={(event) => {
              const nextIndex = resolveActiveIndexFromPointer(event);
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (selectedItem) {
                onSelect(selectedItem);
              }
              event.currentTarget.blur();
            }}
            onFocus={() => {
              cancelScheduledClose();
              setActiveIndex((current) => current ?? resolvedCurrentIndex ?? 0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                cancelScheduledClose();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                cancelScheduledClose();
                setActiveIndex(items.length - 1);
              } else if (event.key === "Escape") {
                event.preventDefault();
                cancelScheduledClose();
                setActiveIndex(null);
              } else if ((event.key === "b" || event.key === "B") && activeItem) {
                event.preventDefault();
                handleToggleBookmark(activeItem.id);
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                if (activeItem) {
                  onSelect(activeItem);
                }
              }
            }}
            onMouseEnter={cancelScheduledClose}
            onMouseLeave={scheduleClose}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              updateActiveIndexFromPointer(event);
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
            {items.map((item, index) => {
              const top = `${resolveTimelineMinimapTopPercent(index, items.length)}%`;
              const activeDistance =
                resolvedActiveIndex === null ? null : Math.abs(index - resolvedActiveIndex);
              const isBookmarked = bookmarkedIds.has(item.id);
              return (
                <span key={item.id} className="contents">
                  {/* Compositor-friendly on purpose: in-view state and the hover
                      fisheye animate constantly (every scroll tick and streaming
                      update flips a band of strips), so the strip animates only
                      transform and opacity. */}
                  <span
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:bg-foreground/55 after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                      activeDistance === 0 ? "bg-muted-foreground/60" : "bg-muted-foreground/25",
                      activeDistance === 0
                        ? "scale-x-100"
                        : activeDistance === 1
                          ? "scale-x-[0.667]"
                          : activeDistance === 2
                            ? "scale-x-[0.417]"
                            : "scale-x-[0.333]",
                    )}
                    data-in-view="false"
                    data-minimap-strip
                    data-bookmarked={isBookmarked ? "true" : undefined}
                    ref={(node) => {
                      if (node) {
                        stripMap.set(item.id, node);
                      } else {
                        stripMap.delete(item.id);
                      }
                    }}
                    style={{ top }}
                  />
                  {isBookmarked ? (
                    <span
                      aria-hidden="true"
                      data-testid="timeline-minimap-bookmark-indicator"
                      data-minimap-bookmark-id={item.id}
                      className={cn(
                        "pointer-events-none absolute left-0 -translate-y-1/2 text-primary transition-transform duration-150",
                        resolveTimelineMinimapBookmarkTriangleOffsetClass(activeDistance),
                      )}
                      style={{
                        top,
                        color: "var(--pmx-accent, var(--primary))",
                        filter:
                          "drop-shadow(0 0 2px color-mix(in srgb, var(--pmx-accent, var(--primary)) 42%, transparent))",
                      }}
                    >
                      <svg
                        width="6"
                        height="7"
                        viewBox="0 0 6 7"
                        fill="currentColor"
                        className="block"
                      >
                        <polygon points="0,3.5 5.5,0.5 5.5,6.5" />
                      </svg>
                    </span>
                  ) : null}
                </span>
              );
            })}
          </button>
          {activeItem && !passThrough ? (
            // Sibling interactive overlay with a transparent left hover bridge so the pointer
            // can slide smoothly from any tick onto the card to toggle its top-right bookmark.
            <div
              data-testid="timeline-minimap-preview-card"
              data-minimap-preview-id={activeItem.id}
              className="pointer-events-auto absolute left-[22px] z-50 -translate-y-1/2 pl-4"
              style={{ top: `${activeTopPercent}%` }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  cancelScheduledClose();
                  setActiveIndex(null);
                }
              }}
              onMouseEnter={cancelScheduledClose}
              onMouseLeave={scheduleClose}
            >
              <div className="dropdown-glass w-[336px] rounded-2xl border border-border/75 px-4 py-3.5 text-left text-popover-foreground shadow-xl shadow-black/20 dark:border-white/10 dark:shadow-black/40 [[data-pmx-glass='1']_&]:border-white/18">
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    data-testid="timeline-minimap-preview-title"
                    onClick={() => onSelect(activeItem)}
                    className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm leading-snug font-semibold text-popover-foreground outline-none transition-colors hover:text-foreground focus-visible:underline"
                  >
                    {activeItem.userText ?? <T>User message</T>}
                  </button>
                  {threadKey ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            data-testid="timeline-minimap-bookmark-button"
                            data-bookmarked={isActiveBookmarked ? "true" : "false"}
                            aria-pressed={isActiveBookmarked}
                            aria-label={
                              isActiveBookmarked ? gt("Remove bookmark") : gt("Bookmark turn")
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              handleToggleBookmark(activeItem.id);
                            }}
                            className={cn(
                              "-mt-0.5 -mr-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              isActiveBookmarked
                                ? "text-primary hover:bg-primary/15"
                                : "text-muted-foreground/75 hover:bg-foreground/8 hover:text-popover-foreground",
                            )}
                            style={
                              isActiveBookmarked
                                ? { color: "var(--pmx-accent, var(--primary))" }
                                : undefined
                            }
                          />
                        }
                      >
                        <BookmarkIcon
                          aria-hidden="true"
                          className={cn("size-4", isActiveBookmarked && "fill-current")}
                        />
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        {isActiveBookmarked ? gt("Remove bookmark") : gt("Bookmark turn")}
                      </TooltipPopup>
                    </Tooltip>
                  ) : null}
                </div>
                {activeItem.assistantText ? (
                  <button
                    type="button"
                    data-testid="timeline-minimap-preview-body"
                    onClick={() => onSelect(activeItem)}
                    className="mt-2 block max-h-[3.875rem] w-full cursor-pointer overflow-hidden text-left text-xs leading-relaxed text-muted-foreground/90 outline-none transition-colors hover:text-popover-foreground/90"
                    style={{
                      display: "-webkit-box",
                      WebkitBoxOrient: "vertical",
                      WebkitLineClamp: 3,
                    }}
                  >
                    {activeItem.assistantText}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextItem === null}
            interactive={navigationInteractive}
            onClick={() => {
              if (nextItem) onSelect(nextItem);
            }}
          />
        </div>
      </div>
    </div>
  );
}

function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  const previous = direction === "previous";
  const label = previous ? gt("Previous turn") : gt("Next turn");
  const Icon = previous ? ChevronUpIcon : ChevronDownIcon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
              interactive ? "pointer-events-auto" : "pointer-events-none",
              previous ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        >
          <Icon className="size-4 text-foreground/90" />
        </Button>
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}
