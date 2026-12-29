import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { shallow } from "zustand/vanilla/shallow";
import { useStableCallback } from "../hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { resolveComposerTimelineInset, resolveScrollToEndClearance } from "./composerFooterLayout";
import { resolveFloatingOverviewComposerHeight } from "./overview/sessionOverview.logic";

interface ComposerLayoutInput {
  readonly activeThreadKey: string | null;
  readonly composerMounted: boolean;
  readonly isDraftHeroState: boolean;
  readonly mainCanvasStageRef: RefObject<HTMLDivElement | null>;
  readonly setComposerTimelineInset: (height: number) => void;
  readonly showScrollToBottom: boolean;
}

const FOLDED_TODO_SELECTOR = "[data-agy-todo-scroll-folded]";

function observeComposerOverlayLayout(
  overlay: HTMLDivElement,
  stack: HTMLElement | null,
  canvas: HTMLElement | null,
  showScrollToBottom: boolean,
  updateHeight: () => void,
): () => void {
  const collectTargets = (): Element[] => {
    const nextTargets: Element[] = [overlay];
    if (stack) nextTargets.push(stack);
    const folded = stack?.querySelector<HTMLElement>(FOLDED_TODO_SELECTOR);
    if (folded) nextTargets.push(folded);
    const button = showScrollToBottom && canvas?.querySelector<HTMLElement>("[data-scroll-to-end]");
    if (button) nextTargets.push(button);
    if (canvas && canvas !== overlay) nextTargets.push(canvas);
    return nextTargets;
  };

  let observedFolded = stack?.querySelector<HTMLElement>(FOLDED_TODO_SELECTOR) ?? null;
  let disconnectResize = observeResize(collectTargets(), updateHeight);
  updateHeight();

  if (!stack || typeof MutationObserver === "undefined") {
    return disconnectResize;
  }

  const mutationObserver = new MutationObserver(() => {
    const nextFolded = stack.querySelector<HTMLElement>(FOLDED_TODO_SELECTOR) ?? null;
    if (nextFolded !== observedFolded) {
      observedFolded = nextFolded;
      disconnectResize();
      disconnectResize = observeResize(collectTargets(), updateHeight);
      updateHeight();
    }
  });
  mutationObserver.observe(stack, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-agy-todo-scroll-folded"],
  });
  return () => {
    mutationObserver.disconnect();
    disconnectResize();
  };
}

/** 输入栏、会话概览、终端和回到底部按钮共用一次布局读取。 */
export function useChatComposerLayout({
  activeThreadKey,
  composerMounted,
  isDraftHeroState,
  mainCanvasStageRef,
  setComposerTimelineInset,
  showScrollToBottom,
}: ComposerLayoutInput) {
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState({
    composerReservedHeight: 0,
    floatingOverviewComposerHeight: 0,
    floatingOverviewCanvasHeight: 0,
    scrollToEndClearance: 0,
  });
  const lastExpanded = useRef<{
    thread: string | null;
    mounted: boolean;
    height: number;
  } | null>(null);

  const publishComposerOverlayHeightStable = useStableCallback((height: number) => {
    const overlay = composerOverlayElement;
    if (!overlay) return;
    const canvas = overlay.parentElement ?? mainCanvasStageRef.current;
    const stack = overlay.querySelector<HTMLElement>('[data-chat-composer-stack="true"]');
    const overlayHeight = Math.ceil(height);
    const stackHeight = stack?.getBoundingClientRect().height ?? 0;
    const canvasHeight = canvas?.clientHeight ?? 0;
    const floatingOverviewComposerHeight = resolveFloatingOverviewComposerHeight({
      isDraftHeroState,
      composerStackHeightPx: stackHeight,
      composerOverlayHeightPx: overlayHeight,
    });
    const expanded = isDraftHeroState && stack ? Math.ceil(stackHeight) : overlayHeight;
    const collapsed = stack?.querySelector('[data-chat-composer-mobile-collapsed="true"]');
    if (overlayHeight > 0 && !collapsed) {
      lastExpanded.current = {
        thread: activeThreadKey,
        mounted: composerMounted,
        height: expanded,
      };
    }
    const reserved = Math.max(expanded, lastExpanded.current?.height ?? 0);
    const button = showScrollToBottom && canvas?.querySelector<HTMLElement>("[data-scroll-to-end]");
    const surface =
      button && overlay.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]');
    const clearance =
      surface && button
        ? resolveScrollToEndClearance({
            overlayHeight,
            mainSurfaceTop: surface.getBoundingClientRect().top,
            button: button.getBoundingClientRect(),
            attachments: Array.from(
              overlay.querySelectorAll<HTMLElement>('[data-composer-banner-surface="attached"]'),
              (element) => element.getBoundingClientRect(),
            ),
          })
        : overlayHeight;

    if (overlayHeight > 0) setComposerTimelineInset(resolveComposerTimelineInset(height, stack));
    setLayout((current) => {
      const next = {
        composerReservedHeight: overlayHeight > 0 ? reserved : current.composerReservedHeight,
        floatingOverviewComposerHeight,
        floatingOverviewCanvasHeight: canvasHeight || current.floatingOverviewCanvasHeight,
        scrollToEndClearance: overlayHeight > 0 ? clearance : current.scrollToEndClearance,
      };
      return shallow(current, next) ? current : next;
    });
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 在首帧及尺寸变化时测量已提交的输入栏，避免时间线先被输入栏遮住再跳动。
  useLayoutEffect(() => {
    const overlay = composerOverlayElement;
    if (!overlay) {
      lastExpanded.current = null;
      return;
    }
    if (
      lastExpanded.current?.thread !== activeThreadKey ||
      lastExpanded.current.mounted !== composerMounted
    ) {
      lastExpanded.current = null;
    }
    const canvas = overlay.parentElement ?? mainCanvasStageRef.current;
    const stack = overlay.querySelector<HTMLElement>('[data-chat-composer-stack="true"]');
    const updateHeight = () => {
      publishComposerOverlayHeightStable(overlay.getBoundingClientRect().height);
    };

    return observeComposerOverlayLayout(overlay, stack, canvas, showScrollToBottom, updateHeight);
  }, [
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    mainCanvasStageRef,
    publishComposerOverlayHeightStable,
    showScrollToBottom,
  ]);

  return {
    composerOverlayElement,
    setComposerOverlayElement,
    publishComposerOverlayHeightStable,
    ...layout,
  };
}
