import { type RefObject, useLayoutEffect, useRef } from "react";

import { acquireBrowserSurface } from "./browserSurfaceStore";
import { observeResize } from "../lib/observeResize";

interface SlotPresentation {
  readonly visible: boolean;
  readonly cornerRadius: number;
  readonly zIndex: number;
}

function resolveSlotCornerRadiusCss(
  element: HTMLElement,
  panel: HTMLElement | null,
  explicitRadius: number,
): string | null {
  if (explicitRadius > 0) return null;
  if (element.closest('[data-pmx-split-flat="1"]')) return "0px";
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

/** 对齐四条物理边后再求差，避免分别取整位置和宽度导致右边缘来回偏移一像素。 */
function resolveSlotGeometry(
  slot: DOMRect,
  panel: DOMRect | undefined,
  ratio: number,
  separatorRight?: number,
) {
  const scale = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  const pixel = (value: number) => Math.round(value * scale);
  const left = pixel(slot.left);
  const top = pixel(slot.top);
  const right = pixel(slot.right);
  const bottom = pixel(slot.bottom);
  const rect = {
    x: left / scale,
    y: top / scale,
    width: Math.max(1, right - left) / scale,
    height: Math.max(1, bottom - top) / scale,
  };
  const insetLeft = panel
    ? Math.max(0, pixel(Math.max(panel.left, separatorRight ?? panel.left)) - left)
    : 0;
  const insetRight = panel ? Math.max(0, right - pixel(panel.right)) : 0;
  const insetTop = panel ? Math.max(0, pixel(panel.top) - top) : 0;
  const insetBottom = panel ? Math.max(0, bottom - pixel(panel.bottom)) : 0;
  const visible = right - left > insetLeft + insetRight && bottom - top > insetTop + insetBottom;
  const clipPath =
    visible && (insetTop || insetRight || insetBottom || insetLeft)
      ? `inset(${insetTop / scale}px ${insetRight / scale}px ${insetBottom / scale}px ${insetLeft / scale}px)`
      : null;
  return { rect, visible, clipPath };
}

const positionProperties = new Set(["transform", "translate", "left", "right", "top", "bottom"]);

function attachBrowserSurfaceSlot(options: {
  readonly element: HTMLDivElement;
  readonly tabId: string;
  readonly fitSourceContent: boolean;
  readonly presentationRef: RefObject<SlotPresentation>;
  readonly updateRef: RefObject<(() => void) | null>;
}) {
  const { element, tabId, fitSourceContent, presentationRef, updateRef } = options;
  const doc = element.ownerDocument;
  const view = doc.defaultView ?? window;
  const panel = element.closest<HTMLElement>('[data-preview-panel-mode="inline"]');
  // 收放时网页仍按完整宽度靠右排版，需要给分隔条留出真实命中区域。最大化时分隔条会卸载。
  const findSeparator = () =>
    panel?.querySelector(':scope > [role="separator"][aria-orientation="vertical"]');
  let separator = findSeparator();
  let lease = acquireBrowserSurface(tabId, fitSourceContent);
  const update = () => {
    const geometry = resolveSlotGeometry(
      element.getBoundingClientRect(),
      panel?.getBoundingClientRect(),
      view.devicePixelRatio,
      separator?.getBoundingClientRect().right,
    );
    const presentation = presentationRef.current;
    const visible = presentation.visible && geometry.visible;
    const cornerRadiusCss = resolveSlotCornerRadiusCss(element, panel, presentation.cornerRadius);
    const present = () =>
      lease.present(
        geometry.rect,
        visible,
        presentation.cornerRadius,
        presentation.zIndex,
        cornerRadiusCss,
        geometry.clipPath,
      );
    if (!present() && visible) {
      lease.release();
      lease = acquireBrowserSurface(tabId, fitSourceContent);
      present();
    }
  };
  const moving = new Set<Animation>();
  let rafId: number | null = null;
  const scheduleUpdate = () => {
    if (rafId !== null) return;
    rafId = view.requestAnimationFrame(() => {
      rafId = null;
      update();
      for (const animation of moving) {
        if (animation.playState !== "running") moving.delete(animation);
      }
      if (moving.size) scheduleUpdate();
    });
  };
  // 位移不产生 ResizeObserver 通知。只跟随影响该槽位的祖先过渡，结束、取消或卸载即停止。
  const handleTransition = (event: TransitionEvent) => {
    const target = event.target;
    if (
      !positionProperties.has(event.propertyName) ||
      !(target instanceof view.Element) ||
      !target.contains(element)
    )
      return;
    if (event.type === "transitionstart") {
      for (const animation of target.getAnimations()) {
        if (
          "transitionProperty" in animation &&
          animation.transitionProperty === event.propertyName
        ) {
          moving.add(animation);
        }
      }
    }
    scheduleUpdate();
  };
  const handleScroll = (event: Event) => {
    const target = event.target;
    // 忽略会话、设置等无关容器的滚动。
    if (
      target !== doc &&
      target !== view &&
      target instanceof view.Node &&
      !target.contains(element)
    ) {
      return;
    }
    scheduleUpdate();
  };
  updateRef.current = update;
  update();
  const observed: Element[] = [element];
  if (panel) observed.push(panel);
  observed.push(...doc.querySelectorAll('[data-slot="sidebar-gap"]'));
  // 共享观察器已在绘制前批量提交，延迟到下一帧会让脱离面板的网页落后裁剪边界。
  const stopObserving = observeResize(observed, update);
  const attrObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver((changes) => {
          if (changes.some((change) => change.target === panel)) separator = findSeparator();
          scheduleUpdate();
        })
      : null;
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
  let resolution = view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`);
  const handleResolution = () => {
    resolution = view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`);
    resolution.addEventListener("change", handleResolution, { once: true });
    scheduleUpdate();
  };
  resolution.addEventListener("change", handleResolution, { once: true });
  doc.addEventListener("transitionstart", handleTransition, true);
  doc.addEventListener("transitionend", handleTransition, true);
  doc.addEventListener("transitioncancel", handleTransition, true);
  view.addEventListener("resize", scheduleUpdate, { passive: true });
  view.addEventListener("scroll", handleScroll, { capture: true, passive: true });
  return () => {
    if (rafId !== null) {
      view.cancelAnimationFrame(rafId);
      rafId = null;
    }
    moving.clear();
    resolution.removeEventListener("change", handleResolution);
    attrObserver?.disconnect();
    stopObserving();
    doc.removeEventListener("transitionstart", handleTransition, true);
    doc.removeEventListener("transitionend", handleTransition, true);
    doc.removeEventListener("transitioncancel", handleTransition, true);
    view.removeEventListener("resize", scheduleUpdate);
    view.removeEventListener("scroll", handleScroll, true);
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

  // 仅切换标签或展示模式时更换租约，几何和圆角变化由现有槽位直接发布。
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
