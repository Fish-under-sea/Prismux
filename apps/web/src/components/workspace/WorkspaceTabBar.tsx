/* oxlint-disable prismux/no-untranslated-copy -- WorkspaceTabBar uses concise Chinese workspace labels (en.json/zh.json out of scope for Track 7) */
import {
  ArrowRightLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Columns2Icon,
  FilesIcon,
  GitCompareArrowsIcon,
  GlobeIcon,
  Link2Icon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MoreHorizontalIcon,
  RotateCcwIcon,
  Rows2Icon,
  SmartphoneIcon,
  TabletSmartphoneIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type ReactNode,
  type Ref,
} from "react";

import { isElectron } from "../../env";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { AgentBrandLogo } from "../../prismux/agentBrand";
import { OverviewPanelIcon } from "../../prismux/PrismuxWallpaperBridge";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  dispatchSplitDragEvent,
  hasSplitDragMime,
  readSplitDragDataTransfer,
  WORKSPACE_TAB_DRAG_MIME,
  writeSplitDragDataTransfer,
  type SplitDragPayload,
  type SplitDropZone,
} from "./splitAnything.logic";
import { WorkspaceNewTabPopover, type WorkspaceNewTabPopoverProps } from "./WorkspaceNewTabPopover";
import {
  useWorkspaceTabsStore,
  WORKSPACE_MAX_SPLIT_PANES,
  type SplitDirection,
  type WorkspacePane,
  type WorkspaceTab,
} from "./workspaceTabsStore";

export { WORKSPACE_TAB_DRAG_MIME };

const SCROLL_EDGE_EPSILON = 1;
const TAB_STRIP_EDGE_FADE_PX = 28;
const TAB_SCROLL_EDGE_CLEARANCE_PX = 36;
const WHEEL_SMOOTH_TAU_MS = 48;
const WHEEL_LINE_HEIGHT_PX = 16;
const TAB_INDICATOR_INSET_PX = 8;

interface ScrollEdgeState {
  readonly left: boolean;
  readonly right: boolean;
}

interface ActiveIndicatorMetrics {
  readonly left: number;
  readonly width: number;
  readonly animate: boolean;
}

interface WheelKineticState {
  rafId: number | null;
  target: number;
  current: number;
  lastTime: number | null;
}

interface RevealTrackingState {
  initialized: boolean;
  tabId: string | null;
  index: number;
}

function cancelWheelKinetic(state: WheelKineticState): void {
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
    state.lastTime = null;
  }
}

function measureActiveIndicatorBounds(
  tabEl: HTMLElement | null,
): { readonly left: number; readonly width: number } | null {
  if (!tabEl) return null;
  return {
    left: tabEl.offsetLeft + TAB_INDICATOR_INSET_PX,
    width: Math.max(12, tabEl.offsetWidth - TAB_INDICATOR_INSET_PX * 2),
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function clampScrollLeft(value: number, maxScrollLeft: number): number {
  if (maxScrollLeft <= 0) return 0;
  return Math.max(0, Math.min(maxScrollLeft, value));
}

function measureScrollEdges(viewport: HTMLElement): ScrollEdgeState {
  const maxScrollLeft = viewport.scrollWidth - viewport.clientWidth;
  if (maxScrollLeft <= SCROLL_EDGE_EPSILON) {
    return { left: false, right: false };
  }
  return {
    left: viewport.scrollLeft > SCROLL_EDGE_EPSILON,
    right: viewport.scrollLeft < maxScrollLeft - SCROLL_EDGE_EPSILON,
  };
}

function buildScrollEdgeMaskStyle(
  canScrollLeft: boolean,
  canScrollRight: boolean,
): CSSProperties | undefined {
  if (!canScrollLeft && !canScrollRight) return undefined;
  const fade = `${TAB_STRIP_EDGE_FADE_PX}px`;
  const gradient =
    canScrollLeft && canScrollRight
      ? `linear-gradient(to right, transparent 0px, black ${fade}, black calc(100% - ${fade}), transparent 100%)`
      : canScrollLeft
        ? `linear-gradient(to right, transparent 0px, black ${fade}, black 100%)`
        : `linear-gradient(to right, black 0px, black calc(100% - ${fade}), transparent 100%)`;
  return {
    maskImage: gradient,
    WebkitMaskImage: gradient,
  };
}

function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === 1) return delta * WHEEL_LINE_HEIGHT_PX;
  if (deltaMode === 2) return delta * Math.max(1, pageSize);
  return delta;
}

function computeRevealScrollLeft(viewport: HTMLElement, tabEl: HTMLElement): number | null {
  const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
  if (maxScrollLeft <= SCROLL_EDGE_EPSILON) return null;

  const viewWidth = viewport.clientWidth;
  const viewLeft = viewport.scrollLeft;
  const viewRight = viewLeft + viewWidth;
  const tabLeft = tabEl.offsetLeft;
  const tabWidth = tabEl.offsetWidth;
  const tabRight = tabLeft + tabWidth;

  const clearance = Math.min(
    TAB_SCROLL_EDGE_CLEARANCE_PX,
    Math.max(8, Math.floor((viewWidth - tabWidth) / 2)),
  );

  const leftSafeBound = viewLeft <= SCROLL_EDGE_EPSILON ? 0 : viewLeft + clearance;
  const rightSafeBound =
    viewLeft >= maxScrollLeft - SCROLL_EDGE_EPSILON ? viewport.scrollWidth : viewRight - clearance;

  if (tabLeft >= leftSafeBound && tabRight <= rightSafeBound) {
    return null;
  }

  const completelyOutside = tabRight <= viewLeft || tabLeft >= viewRight;
  let target: number;
  if (completelyOutside) {
    target = tabLeft - (viewWidth - tabWidth) / 2;
  } else if (tabLeft < leftSafeBound) {
    target = tabLeft <= clearance ? 0 : tabLeft - clearance;
  } else {
    target =
      tabRight >= viewport.scrollWidth - clearance
        ? maxScrollLeft
        : tabRight - viewWidth + clearance;
  }

  const clamped = clampScrollLeft(target, maxScrollLeft);
  if (clamped <= clearance && tabLeft <= clearance) {
    return 0;
  }
  if (maxScrollLeft - clamped <= clearance && viewport.scrollWidth - tabRight <= clearance) {
    return maxScrollLeft;
  }
  return Math.abs(clamped - viewLeft) <= SCROLL_EDGE_EPSILON ? null : clamped;
}

export interface WorkspaceTabBarProps {
  readonly pane: WorkspacePane;
  readonly tabs: ReadonlyArray<WorkspaceTab>;
  readonly isFocused: boolean;
  readonly paneCount: number;
  readonly otherPaneIds: ReadonlyArray<string>;
  readonly touchesTopEdge: boolean;
  readonly touchesLeftEdge: boolean;
  readonly touchesRightEdge: boolean;
  readonly tabBarRef?: Ref<HTMLDivElement> | undefined;
  readonly topbarRightSlotRef?: Ref<HTMLDivElement> | undefined;
  readonly fallbackRightControls?: ReactNode | undefined;
  readonly showSplitControls?: boolean | undefined;
  readonly paneOverviewAvailable?: boolean | undefined;
  readonly paneOverviewOpen?: boolean | undefined;
  readonly onTogglePaneOverview?: ((paneId: string) => void) | undefined;
  readonly newTabPopover: Omit<WorkspaceNewTabPopoverProps, "paneId" | "canSplit">;
  readonly onActivateTab: (paneId: string, tabId: string) => void;
  readonly onCloseTab: (paneId: string, tabId: string) => void;
  readonly onSplitPane: (paneId: string, direction: SplitDirection) => void;
  readonly onResetSplitRatio?: (() => void) | undefined;
  readonly onClosePane: (paneId: string) => void;
  readonly onMoveTabToPane: (
    tabId: string,
    fromPaneId: string,
    toPaneId: string,
    insertIndex?: number,
  ) => void;
  readonly onReorderTab: (paneId: string, tabId: string, targetIndex: number) => void;
  readonly onDropItemIntoPane?:
    | ((payload: SplitDragPayload, targetPaneId: string, zone: SplitDropZone) => void)
    | undefined;
}

function renderTabLeadingIcon(tab: WorkspaceTab): ReactNode {
  switch (tab.kind) {
    case "terminal":
      return <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "diff":
      return (
        <GitCompareArrowsIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      );
    case "browser":
      return <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "simulator":
      return <SmartphoneIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "files":
      return <FilesIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "related":
      return <Link2Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
    case "device":
      return (
        <TabletSmartphoneIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      );
    case "side-chat":
      return (
        <MessageSquarePlusIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      );
    case "thread":
    case "draft":
    case "agent":
      return tab.providerId ? (
        <AgentBrandLogo provider={tab.providerId} size={13} className="shrink-0" />
      ) : (
        <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      );
  }
}

export const WorkspaceTabBar = memo(function WorkspaceTabBar(props: WorkspaceTabBarProps) {
  const {
    pane,
    tabs,
    isFocused,
    paneCount,
    otherPaneIds,
    touchesTopEdge,
    touchesLeftEdge,
    touchesRightEdge,
    tabBarRef,
    topbarRightSlotRef,
    fallbackRightControls,
    showSplitControls = true,
    paneOverviewAvailable = false,
    paneOverviewOpen = false,
    onTogglePaneOverview,
    newTabPopover,
    onActivateTab,
    onCloseTab,
    onSplitPane,
    onResetSplitRatio,
    onClosePane,
    onMoveTabToPane,
    onReorderTab,
    onDropItemIntoPane,
  } = props;

  const [dropActive, setDropActive] = useState(false);
  const [scrollEdges, setScrollEdges] = useState<ScrollEdgeState>({ left: false, right: false });
  const [activeIndicator, setActiveIndicator] = useState<ActiveIndicatorMetrics | null>(null);

  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const tabElementsRef = useRef(new Map<string, HTMLDivElement>());
  const lastRevealedRef = useRef<RevealTrackingState>({
    initialized: false,
    tabId: null,
    index: -1,
  });
  const wheelKineticRef = useRef<WheelKineticState>({
    rafId: null,
    target: 0,
    current: 0,
    lastTime: null,
  });

  const canSplit = paneCount < WORKSPACE_MAX_SPLIT_PANES;
  const isSplit = paneCount > 1;
  const firstOtherPaneId = otherPaneIds[0] ?? null;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- mounts DOM ResizeObserver, passive scroll, font-load, and non-passive wheel listeners once on the tab viewport for zero-churn overflow detection, edge masks, and kinetic horizontal wheel scroll
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    const tabList = tabListRef.current;
    if (!viewport || !tabList) return;

    const syncEdges = () => {
      const next = measureScrollEdges(viewport);
      setScrollEdges((prev) =>
        prev.left === next.left && prev.right === next.right ? prev : next,
      );
    };

    const syncIndicatorOnResize = () => {
      const activeEl = tabList.querySelector<HTMLElement>(
        '[data-workspace-tab][data-active="true"]',
      );
      const next = measureActiveIndicatorBounds(activeEl);
      setActiveIndicator((prev) => {
        if (!next) return prev === null ? prev : null;
        if (
          prev &&
          Math.abs(prev.left - next.left) < 0.5 &&
          Math.abs(prev.width - next.width) < 0.5
        ) {
          return prev;
        }
        return { left: next.left, width: next.width, animate: false };
      });
    };

    const handleLayoutMeasure = () => {
      syncEdges();
      syncIndicatorOnResize();
    };

    const stepKineticScroll = (now: number) => {
      const state = wheelKineticRef.current;
      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      state.target = clampScrollLeft(state.target, maxScrollLeft);

      const dt = state.lastTime === null ? 16.67 : Math.min(Math.max(now - state.lastTime, 1), 64);
      state.lastTime = now;

      const alpha = 1 - Math.exp(-dt / WHEEL_SMOOTH_TAU_MS);
      state.current += (state.target - state.current) * alpha;

      if (Math.abs(state.target - state.current) <= 0.5) {
        viewport.scrollLeft = state.target;
        state.current = state.target;
        state.rafId = null;
        state.lastTime = null;
        return;
      }

      viewport.scrollLeft = state.current;
      state.rafId = requestAnimationFrame(stepKineticScroll);
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      const maxScrollLeft = viewport.scrollWidth - viewport.clientWidth;
      if (maxScrollLeft <= SCROLL_EDGE_EPSILON) return;

      const deltaX = normalizeWheelDelta(event.deltaX, event.deltaMode, viewport.clientWidth);
      const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, viewport.clientWidth);

      if (Math.abs(deltaY) <= Math.abs(deltaX) || deltaY === 0) {
        cancelWheelKinetic(wheelKineticRef.current);
        return;
      }

      event.preventDefault();

      if (prefersReducedMotion()) {
        cancelWheelKinetic(wheelKineticRef.current);
        viewport.scrollLeft = clampScrollLeft(viewport.scrollLeft + deltaY, maxScrollLeft);
        syncEdges();
        return;
      }

      const state = wheelKineticRef.current;
      if (state.rafId === null) {
        state.current = viewport.scrollLeft;
        state.target = viewport.scrollLeft;
        state.lastTime = null;
      }

      state.target = clampScrollLeft(state.target + deltaY, maxScrollLeft);
      if (Math.abs(state.target - viewport.scrollLeft) <= 0.5) {
        viewport.scrollLeft = state.target;
        cancelWheelKinetic(wheelKineticRef.current);
        syncEdges();
        return;
      }

      if (state.rafId === null) {
        state.rafId = requestAnimationFrame(stepKineticScroll);
      }
    };

    const handleInterrupt = () => {
      cancelWheelKinetic(wheelKineticRef.current);
    };

    const stopObserving = observeResize([viewport, tabList], handleLayoutMeasure);
    viewport.addEventListener("scroll", syncEdges, { passive: true });
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    viewport.addEventListener("pointerdown", handleInterrupt, { passive: true });
    viewport.addEventListener("dragstart", handleInterrupt, { passive: true });
    document.fonts?.addEventListener("loadingdone", handleLayoutMeasure);

    return () => {
      cancelWheelKinetic(wheelKineticRef.current);
      stopObserving();
      viewport.removeEventListener("scroll", syncEdges);
      viewport.removeEventListener("wheel", handleWheel);
      viewport.removeEventListener("pointerdown", handleInterrupt);
      viewport.removeEventListener("dragstart", handleInterrupt);
      document.fonts?.removeEventListener("loadingdone", handleLayoutMeasure);
    };
  }, []);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- reveals newly activated or reordered tabs inside the unmasked viewport and glides the GPU active indicator to the active tab geometry
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;

    const activeId = pane.activeTabId;
    const activeIdx = activeId ? tabs.findIndex((tab) => tab.id === activeId) : -1;
    const activeTabEl = activeId ? (tabElementsRef.current.get(activeId) ?? null) : null;

    const prevRevealed = lastRevealedRef.current;
    const isInitialReveal = !prevRevealed.initialized;
    const selectionMoved =
      isInitialReveal || prevRevealed.tabId !== activeId || prevRevealed.index !== activeIdx;
    lastRevealedRef.current = { initialized: true, tabId: activeId, index: activeIdx };

    if (selectionMoved && activeTabEl) {
      const targetScrollLeft = computeRevealScrollLeft(viewport, activeTabEl);
      if (targetScrollLeft !== null) {
        cancelWheelKinetic(wheelKineticRef.current);
        const behavior: ScrollBehavior =
          !isInitialReveal && !prefersReducedMotion() ? "smooth" : "auto";
        if (behavior === "auto") {
          viewport.scrollLeft = targetScrollLeft;
        } else if (typeof viewport.scrollTo === "function") {
          viewport.scrollTo({ left: targetScrollLeft, behavior: "smooth" });
        } else {
          viewport.scrollLeft = targetScrollLeft;
        }
      }
    }

    const frameId = requestAnimationFrame(() => {
      const currentViewport = scrollViewportRef.current;
      if (!currentViewport) return;
      const nextEdges = measureScrollEdges(currentViewport);
      setScrollEdges((prev) =>
        prev.left === nextEdges.left && prev.right === nextEdges.right ? prev : nextEdges,
      );
      const nextBounds = measureActiveIndicatorBounds(activeTabEl);
      setActiveIndicator((prev) => {
        if (!nextBounds) return prev === null ? prev : null;
        if (
          prev &&
          Math.abs(prev.left - nextBounds.left) < 0.5 &&
          Math.abs(prev.width - nextBounds.width) < 0.5
        ) {
          return prev;
        }
        return {
          left: nextBounds.left,
          width: nextBounds.width,
          animate: prev !== null,
        };
      });
    });

    return () => {
      cancelAnimationFrame(frameId);
    };
  }, [pane.activeTabId, tabs]);

  const handleStepScroll = (direction: -1 | 1) => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    cancelWheelKinetic(wheelKineticRef.current);
    const step = Math.max(96, Math.round(viewport.clientWidth * 0.7));
    const delta = direction * step;
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    if (typeof viewport.scrollBy === "function") {
      viewport.scrollBy({ left: delta, behavior });
    } else {
      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      viewport.scrollLeft = clampScrollLeft(viewport.scrollLeft + delta, maxScrollLeft);
    }
    if (behavior === "auto") {
      const next = measureScrollEdges(viewport);
      setScrollEdges((prev) =>
        prev.left === next.left && prev.right === next.right ? prev : next,
      );
    }
  };

  const resolveDroppedPayload = (event: ReactDragEvent): SplitDragPayload | null => {
    return (
      readSplitDragDataTransfer(event.dataTransfer) ?? useWorkspaceTabsStore.getState().activeDrag
    );
  };

  const canAcceptDrag = (event: ReactDragEvent): boolean =>
    hasSplitDragMime(event.dataTransfer.types) ||
    useWorkspaceTabsStore.getState().activeDrag !== null;

  const handleStripDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!canAcceptDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (!dropActive) setDropActive(true);
  };

  const handleStripDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    setDropActive(false);
    const payload = resolveDroppedPayload(event);
    if (!payload) return;
    event.preventDefault();
    event.stopPropagation();
    useWorkspaceTabsStore.getState().setActiveDrag(null);
    dispatchSplitDragEvent(false, null);
    if (payload.kind === "pane-tab") {
      if (payload.fromPaneId !== pane.id) {
        onMoveTabToPane(payload.tabId, payload.fromPaneId, pane.id);
      }
      return;
    }
    if (onDropItemIntoPane) {
      onDropItemIntoPane(payload, pane.id, "center");
    } else {
      useWorkspaceTabsStore.getState().dropItemIntoPane(payload, pane.id, "center");
    }
  };

  const viewportMaskStyle = buildScrollEdgeMaskStyle(scrollEdges.left, scrollEdges.right);
  const activeIndicatorStyle: CSSProperties = activeIndicator
    ? {
        transform: `translate3d(${activeIndicator.left}px, 0, 0) scaleX(${activeIndicator.width})`,
        opacity: isFocused ? 1 : 0.4,
      }
    : {
        transform: "translate3d(0px, 0, 0) scaleX(0)",
        opacity: 0,
      };

  return (
    <div
      ref={tabBarRef}
      data-workspace-tabbar={pane.id}
      data-focused-pane={isFocused ? "true" : "false"}
      data-pmx-glass-zone="shellFrame"
      onDragOver={handleStripDragOver}
      onDragLeave={() => setDropActive(false)}
      onDrop={handleStripDrop}
      className={cn(
        "relative flex shrink-0 select-none items-center gap-1 bg-sidebar px-2 text-xs transition-colors",
        "[[data-pmx-glass='1']_&]:bg-transparent",
        isSplit && "rounded-none",
        touchesTopEdge
          ? cn(
              "h-[max(38px,env(titlebar-area-height,38px))] min-h-[38px]",
              isElectron && "drag-region",
              touchesLeftEdge && "max-md:pl-(--workspace-titlebar-content-left)",
              isElectron && touchesRightEdge && "wco:pr-(--workspace-native-controls-inset)",
            )
          : cn(
              "h-8 min-h-8 border-b border-border/55",
              isSplit && touchesLeftEdge && "border-l border-l-border/60",
              isSplit && touchesRightEdge && "border-r border-r-border/60",
            ),
        dropActive && "ring-1 ring-inset ring-primary/55 bg-primary/8",
      )}
    >
      {/* Left + Center: Smooth-Scrollable Tab Track + Fixed `+` Quick Launcher */}
      <div
        data-workspace-tabstrip-container={pane.id}
        className="flex min-w-0 flex-1 items-center gap-1"
      >
        <div
          data-workspace-tabstrip-shell={pane.id}
          className="relative flex min-w-0 max-w-full shrink items-center [-webkit-app-region:no-drag]"
        >
          <div className="pointer-events-none absolute inset-y-0 left-0 z-20 flex items-center pl-0.5">
            <button
              type="button"
              data-workspace-tabstrip-scroll-left={pane.id}
              aria-label="向左滚动标签页"
              aria-hidden={!scrollEdges.left || undefined}
              tabIndex={scrollEdges.left ? 0 : -1}
              disabled={!scrollEdges.left}
              onClick={() => handleStepScroll(-1)}
              className={cn(
                "flex size-6 cursor-pointer items-center justify-center rounded-md border border-border/75 bg-sidebar/95 text-muted-foreground shadow-xs outline-none transition-[opacity,transform,color,background-color] duration-150 ease-out motion-reduce:transition-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]",
                "[[data-pmx-glass='1']_&]:border-border/65 [[data-pmx-glass='1']_&]:bg-card/88 [[data-pmx-glass='1']_&]:text-foreground/85 [[data-pmx-glass='1']_&]:hover:bg-card/95 [[data-pmx-glass='1']_&]:hover:text-foreground",
                scrollEdges.left
                  ? "pointer-events-auto visible translate-x-0 scale-100 opacity-100"
                  : "pointer-events-none invisible -translate-x-1 scale-95 opacity-0",
              )}
            >
              <ChevronLeftIcon className="size-3.5" aria-hidden />
            </button>
          </div>

          <div
            ref={scrollViewportRef}
            data-workspace-tabstrip-viewport={pane.id}
            data-can-scroll-left={scrollEdges.left ? "true" : "false"}
            data-can-scroll-right={scrollEdges.right ? "true" : "false"}
            style={viewportMaskStyle}
            className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden py-0 scrollbar-none"
          >
            <div
              ref={tabListRef}
              role="tablist"
              aria-label="工作区标签页"
              className="relative flex w-max items-center gap-1"
            >
              <span
                aria-hidden
                data-workspace-active-indicator={pane.id}
                data-visible={activeIndicator ? "true" : "false"}
                style={activeIndicatorStyle}
                className={cn(
                  "pointer-events-none absolute bottom-0 left-0 z-10 h-[2px] w-px origin-left will-change-transform",
                  isFocused
                    ? "bg-primary/90 [[data-pmx-glass='1']_&]:bg-primary"
                    : "bg-foreground/40 [[data-pmx-glass='1']_&]:bg-foreground/50",
                  activeIndicator?.animate
                    ? "transition-[transform,opacity] duration-200 ease-out"
                    : "transition-none",
                  "motion-reduce:transition-none",
                )}
              />

              {tabs.map((tab, index) => {
                const isActive = pane.activeTabId === tab.id;
                return (
                  <div
                    key={tab.id}
                    ref={(node) => {
                      if (node) {
                        tabElementsRef.current.set(tab.id, node);
                      } else {
                        tabElementsRef.current.delete(tab.id);
                      }
                    }}
                    role="tab"
                    aria-selected={isActive}
                    data-workspace-tab={tab.id}
                    data-workspace-tab-kind={tab.kind}
                    data-active={isActive ? "true" : "false"}
                    draggable
                    onDragStart={(event) => {
                      const payload: SplitDragPayload = {
                        kind: "pane-tab",
                        tabId: tab.id,
                        fromPaneId: pane.id,
                      };
                      writeSplitDragDataTransfer(event.dataTransfer, payload);
                      useWorkspaceTabsStore.getState().setActiveDrag(payload);
                      dispatchSplitDragEvent(true, payload);
                    }}
                    onDragEnd={() => {
                      setDropActive(false);
                      useWorkspaceTabsStore.getState().setActiveDrag(null);
                      dispatchSplitDragEvent(false, null);
                    }}
                    onDragOver={(event) => {
                      if (!canAcceptDrag(event)) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                    }}
                    onDrop={(event) => {
                      const payload = resolveDroppedPayload(event);
                      if (!payload) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setDropActive(false);
                      useWorkspaceTabsStore.getState().setActiveDrag(null);
                      dispatchSplitDragEvent(false, null);
                      if (payload.kind === "pane-tab") {
                        if (payload.fromPaneId === pane.id) {
                          onReorderTab(pane.id, payload.tabId, index);
                        } else {
                          onMoveTabToPane(payload.tabId, payload.fromPaneId, pane.id, index);
                        }
                        return;
                      }
                      if (onDropItemIntoPane) {
                        onDropItemIntoPane(payload, pane.id, "center");
                      } else {
                        useWorkspaceTabsStore
                          .getState()
                          .dropItemIntoPane(payload, pane.id, "center");
                      }
                    }}
                    onAuxClick={(event) => {
                      if (event.button === 1) {
                        event.preventDefault();
                        event.stopPropagation();
                        onCloseTab(pane.id, tab.id);
                      }
                    }}
                    onMouseDown={(event) => {
                      if (event.button === 1) {
                        event.preventDefault();
                      }
                    }}
                    className={cn(
                      "group relative flex h-7 max-w-[196px] min-w-[76px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 transition-[color,background-color,border-color,box-shadow] duration-150 motion-reduce:transition-none [-webkit-app-region:no-drag]",
                      isActive
                        ? isFocused
                          ? "border-border/85 bg-background/90 text-foreground shadow-xs dark:bg-background/75 [[data-pmx-glass='1']_&]:border-border/70 [[data-pmx-glass='1']_&]:bg-card/82"
                          : "border-border/60 bg-background/60 text-foreground/90 [[data-pmx-glass='1']_&]:border-border/50 [[data-pmx-glass='1']_&]:bg-card/50"
                        : "border-transparent bg-transparent text-muted-foreground hover:bg-foreground/6 hover:text-foreground dark:hover:bg-foreground/8 [[data-pmx-glass='1']_&]:hover:bg-card/40",
                    )}
                    onClick={() => onActivateTab(pane.id, tab.id)}
                  >
                    {renderTabLeadingIcon(tab)}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span className="min-w-0 flex-1 truncate text-xs font-medium leading-none" />
                        }
                      >
                        {tab.title}
                      </TooltipTrigger>
                      <TooltipPopup side="bottom">{tab.title}</TooltipPopup>
                    </Tooltip>

                    {isSplit && firstOtherPaneId ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              aria-label={`将「${tab.title}」移至另一分屏`}
                              data-workspace-tab-move={tab.id}
                              onClick={(event) => {
                                event.stopPropagation();
                                onMoveTabToPane(tab.id, pane.id, firstOtherPaneId);
                              }}
                              className="hidden size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/75 outline-none transition-colors hover:bg-foreground/10 hover:text-foreground group-hover:inline-flex focus-visible:inline-flex focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              <ArrowRightLeftIcon className="size-2.5" aria-hidden />
                            </button>
                          }
                        />
                        <TooltipPopup side="bottom">移至另一分屏</TooltipPopup>
                      </Tooltip>
                    ) : null}

                    <button
                      type="button"
                      aria-label={`关闭标签页 ${tab.title}`}
                      data-workspace-tab-close={tab.id}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCloseTab(pane.id, tab.id);
                      }}
                      className={cn(
                        "flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/75 outline-none transition-opacity hover:bg-foreground/12 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                        isActive
                          ? "opacity-75 hover:opacity-100"
                          : "opacity-0 group-hover:opacity-100",
                      )}
                    >
                      <XIcon className="size-3" aria-hidden />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="pointer-events-none absolute inset-y-0 right-0 z-20 flex items-center pr-0.5">
            <button
              type="button"
              data-workspace-tabstrip-scroll-right={pane.id}
              aria-label="向右滚动标签页"
              aria-hidden={!scrollEdges.right || undefined}
              tabIndex={scrollEdges.right ? 0 : -1}
              disabled={!scrollEdges.right}
              onClick={() => handleStepScroll(1)}
              className={cn(
                "flex size-6 cursor-pointer items-center justify-center rounded-md border border-border/75 bg-sidebar/95 text-muted-foreground shadow-xs outline-none transition-[opacity,transform,color,background-color] duration-150 ease-out motion-reduce:transition-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]",
                "[[data-pmx-glass='1']_&]:border-border/65 [[data-pmx-glass='1']_&]:bg-card/88 [[data-pmx-glass='1']_&]:text-foreground/85 [[data-pmx-glass='1']_&]:hover:bg-card/95 [[data-pmx-glass='1']_&]:hover:text-foreground",
                scrollEdges.right
                  ? "pointer-events-auto visible translate-x-0 scale-100 opacity-100"
                  : "pointer-events-none invisible translate-x-1 scale-95 opacity-0",
              )}
            >
              <ChevronRightIcon className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>

        {/* Fixed `+` Omnibox Quick Launcher pinned immediately right of the scrolling tab track */}
        <div className="shrink-0 [-webkit-app-region:no-drag]">
          <WorkspaceNewTabPopover {...newTabPopover} paneId={pane.id} canSplit={canSplit} />
        </div>
      </div>

      {/* Right: Unified Topbar Controls (Chief Pill + Overview + Right Panel) + Pane Menu */}
      <div
        data-workspace-split-controls={pane.id}
        className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
      >
        {touchesTopEdge && touchesRightEdge ? (
          <>
            <div
              ref={topbarRightSlotRef}
              data-workspace-topbar-right-slot="1"
              className="flex shrink-0 items-center gap-1 empty:hidden"
            />
            {fallbackRightControls}
          </>
        ) : null}

        {isSplit && paneOverviewAvailable && onTogglePaneOverview ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-workspace-pane-overview-toggle={pane.id}
                  aria-pressed={paneOverviewOpen}
                  aria-label={paneOverviewOpen ? "收起当前分屏概览" : "展开当前分屏概览"}
                  onClick={(event) => {
                    event.stopPropagation();
                    onTogglePaneOverview(pane.id);
                  }}
                  className={cn(
                    "flex size-6.5 cursor-pointer items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    paneOverviewOpen
                      ? "bg-accent/70 text-foreground"
                      : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                  )}
                >
                  <OverviewPanelIcon className="size-3.5" />
                </button>
              }
            />
            <TooltipPopup side="bottom">
              {paneOverviewOpen ? "收起当前分屏概览" : "展开当前分屏概览"}
            </TooltipPopup>
          </Tooltip>
        ) : null}

        {showSplitControls ? (
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  data-workspace-pane-menu={pane.id}
                  aria-label="更多窗格操作"
                  className="flex size-6.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <MoreHorizontalIcon className="size-3.5" aria-hidden />
                </button>
              }
            />
            <MenuPopup align="end" side="bottom" sideOffset={4}>
              <MenuItem
                data-workspace-menu-split-horizontal={pane.id}
                disabled={!canSplit}
                onClick={() => onSplitPane(pane.id, "horizontal")}
              >
                <Columns2Icon className="size-3.5" aria-hidden />
                <span>左右分屏</span>
              </MenuItem>
              <MenuItem
                data-workspace-menu-split-vertical={pane.id}
                disabled={!canSplit}
                onClick={() => onSplitPane(pane.id, "vertical")}
              >
                <Rows2Icon className="size-3.5" aria-hidden />
                <span>上下分屏</span>
              </MenuItem>
              {isSplit ? (
                <>
                  <MenuSeparator />
                  {onResetSplitRatio ? (
                    <MenuItem
                      data-workspace-menu-reset-split-ratio={pane.id}
                      onClick={onResetSplitRatio}
                    >
                      <RotateCcwIcon className="size-3.5" aria-hidden />
                      <span>重置分屏比例</span>
                    </MenuItem>
                  ) : null}
                  <MenuItem
                    data-workspace-menu-close-pane={pane.id}
                    onClick={() => onClosePane(pane.id)}
                  >
                    <XIcon className="size-3.5" aria-hidden />
                    <span>关闭当前分屏</span>
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}

        {isSplit ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-workspace-close-pane={pane.id}
                  aria-label="关闭当前分屏"
                  onClick={() => onClosePane(pane.id)}
                  className="flex size-6.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <XIcon className="size-3.5" aria-hidden />
                </button>
              }
            />
            <TooltipPopup side="bottom">关闭当前分屏</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
});
