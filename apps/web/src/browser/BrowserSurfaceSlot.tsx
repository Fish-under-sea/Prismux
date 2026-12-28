import { type RefObject, useLayoutEffect, useRef } from "react";

import { acquireBrowserSurface } from "./browserSurfaceStore";
import { observeResize } from "../lib/observeResize";

interface SlotPresentation {
  readonly visible: boolean;
  readonly cornerRadius: number;
  readonly zIndex: number;
}

function resolveSlotCornerRadiusCss(element: HTMLElement, explicitRadius: number): string | null {
  if (explicitRadius > 0) return null;
  if (element.closest('[data-pmx-split-flat="1"]')) return "0px";
  const panel = element.closest<HTMLElement>('[data-preview-panel-mode="inline"]');
  if (!panel) return null;
  if (panel.getAttribute("data-preview-panel-maximized") === "true") {
    return "0px 0px var(--pmx-inner-stage-radius, 14px) var(--pmx-inner-stage-radius, 14px)";
  }
  const squareAttr = element.ownerDocument.documentElement
    .getAttribute("data-pmx-right-corner-square")
    ?.trim();
  if (!squareAttr) return null;
  const squared = new Set(squareAttr.split(/\s+/));
  const r = "var(--pmx-right-sidebar-radius, var(--pmx-inner-stage-radius, 14px))";
  return `${squared.has("tl") ? "0px" : r} ${squared.has("tr") ? "0px" : r} ${squared.has("br") ? "0px" : r} ${squared.has("bl") ? "0px" : r}`;
}

function attachBrowserSurfaceSlot(options: {
  readonly element: HTMLDivElement;
  readonly tabId: string;
  readonly fitSourceContent: boolean;
  readonly presentationRef: RefObject<SlotPresentation>;
  readonly updateRef: RefObject<(() => void) | null>;
}) {
  const { element, tabId, fitSourceContent, presentationRef, updateRef } = options;
  let lease = acquireBrowserSurface(tabId, fitSourceContent);
  const update = () => {
    const rect = element.getBoundingClientRect();
    const presentation = presentationRef.current;
    const cornerRadiusCss = resolveSlotCornerRadiusCss(element, presentation.cornerRadius);
    const presented = lease.present(
      {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      },
      presentation.visible && rect.width > 0 && rect.height > 0,
      presentation.cornerRadius,
      presentation.zIndex,
      cornerRadiusCss,
    );
    if (presentation.visible && !presented) {
      lease.release();
      lease = acquireBrowserSurface(tabId, fitSourceContent);
      lease.present(
        {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        },
        rect.width > 0 && rect.height > 0,
        presentation.cornerRadius,
        presentation.zIndex,
        cornerRadiusCss,
      );
    }
  };
  let rafId: number | null = null;
  const scheduleUpdate = () => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      update();
    });
  };
  const handleScroll = (event: Event) => {
    const target = event.target;
    // Ignore scroll events from unrelated scrollable panes (chat timeline, sidebar, diffs, settings).
    if (
      target !== document &&
      target !== window &&
      target instanceof Node &&
      !target.contains(element)
    ) {
      return;
    }
    scheduleUpdate();
  };
  updateRef.current = update;
  update();
  const observed: Element[] = [element];
  // Inline shells animate without resizing the slot, so observe the shell too.
  const panel = element.closest('[data-preview-panel-mode="inline"]');
  if (panel) observed.push(panel);
  // Sidebar width changes move the slot without changing its size or column offset.
  observed.push(...document.querySelectorAll('[data-slot="sidebar-gap"]'));
  const stopObserving = observeResize(observed, scheduleUpdate);
  const attrObserver =
    typeof MutationObserver === "function" ? new MutationObserver(scheduleUpdate) : null;
  if (attrObserver) {
    if (panel) {
      attrObserver.observe(panel, {
        attributes: true,
        attributeFilter: ["data-preview-panel-maximized"],
      });
    }
    attrObserver.observe(element.ownerDocument.documentElement, {
      attributes: true,
      attributeFilter: ["data-pmx-right-corner-square", "data-pmx-right-corner-radius"],
    });
  }
  window.addEventListener("resize", scheduleUpdate, { passive: true });
  window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
  return () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    attrObserver?.disconnect();
    stopObserving();
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", handleScroll, true);
    if (updateRef.current === update) updateRef.current = null;
    lease.release();
  };
}

export function BrowserSurfaceSlot(props: {
  readonly tabId: string;
  readonly visible: boolean;
  readonly cornerRadius?: number;
  readonly zIndex?: number;
  readonly layoutVersion?: string | number;
  readonly className?: string;
  readonly fitSourceContent?: boolean;
}) {
  const {
    tabId,
    visible,
    cornerRadius = 0,
    zIndex = 30,
    layoutVersion,
    className,
    fitSourceContent = false,
  } = props;
  const presentationRef = useRef<SlotPresentation>({ visible, cornerRadius, zIndex });
  const updateRef = useRef<(() => void) | null>(null);

  // The lease lives as long as this element for one tab, so the ref callback owns it.
  const attachSurface = (element: HTMLDivElement) =>
    attachBrowserSurfaceSlot({ element, tabId, fitSourceContent, presentationRef, updateRef });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- pushes visibility, radius and stacking to the desktop browser surface after layout
  useLayoutEffect(() => {
    presentationRef.current = { visible, cornerRadius, zIndex };
    updateRef.current?.();
  }, [
    cornerRadius,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A layoutVersion bump means the slot moved without resizing, so it re-presents at the new position.
    layoutVersion,
    visible,
    zIndex,
  ]);

  return <div ref={attachSurface} className={className} data-browser-surface-slot={tabId} />;
}
