import { observeIntersection } from "./observeIntersection";

type AnimationElement = HTMLElement | SVGElement;

interface ObservedAnimation {
  intersecting: boolean;
  stop?: () => void;
}

const documents = new WeakMap<Document, ReturnType<typeof watchDocument>>();

function watchDocument(doc: Document, view: Window & typeof globalThis) {
  const animations = new Map<AnimationElement, ObservedAnimation>();
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  const update = (element: AnimationElement, intersecting: boolean) => {
    const running = intersecting && doc.visibilityState === "visible" && !reducedMotion.matches;
    element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
    element.style.setProperty("--visible-animation-will-change", running ? "transform" : "auto");
  };
  const updateAll = () => {
    for (const [element, animation] of animations) update(element, animation.intersecting);
  };
  reducedMotion.addEventListener("change", updateAll);
  doc.addEventListener("visibilitychange", updateAll);

  return (element: AnimationElement) => {
    // 重复注册沿用上一帧的可见状态。过期回收函数不能暂停新订阅。
    const previous = animations.get(element);
    const animation: ObservedAnimation = {
      intersecting: previous?.intersecting ?? !view.IntersectionObserver,
    };
    animations.set(element, animation);
    update(element, animation.intersecting);
    animation.stop = observeIntersection(element, (entry) => {
      animation.intersecting = entry.isIntersecting;
      update(element, entry.isIntersecting);
    });
    previous?.stop?.();

    return () => {
      if (animations.get(element) !== animation) return;
      animations.delete(element);
      animation.stop?.();
      update(element, false);
      if (animations.size === 0) {
        reducedMotion.removeEventListener("change", updateAll);
        doc.removeEventListener("visibilitychange", updateAll);
        documents.delete(doc);
      }
    };
  };
}

export function observeVisibleAnimation(element: AnimationElement | null) {
  if (!element) return;
  const doc = element.ownerDocument;
  const view = doc.defaultView;
  if (!view) return;
  let subscribe = documents.get(doc);
  if (!subscribe) {
    subscribe = watchDocument(doc, view);
    documents.set(doc, subscribe);
  }
  return subscribe(element);
}
