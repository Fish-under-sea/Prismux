import { flushSync } from "react-dom";

type ResizeCallback = (entries: readonly ResizeObserverEntry[]) => void;

interface Subscription {
  readonly callback: ResizeCallback;
  active: boolean;
}

interface Target {
  readonly subscriptions: Set<Subscription>;
  readonly pool: ObserverPool;
  waiting: Set<Subscription> | null;
  last: ResizeObserverEntry | null;
}

// 同一窗口共享一次绘制前的通知。跨窗口观察会漏掉子窗的首次布局或后续缩放。
interface ObserverPool {
  readonly type: typeof ResizeObserver;
  readonly observer: ResizeObserver;
  size: number;
}
const pools = new WeakMap<typeof ResizeObserver, ObserverPool>();
function poolFor(element: Element): ObserverPool {
  const type = element.ownerDocument?.defaultView?.ResizeObserver ?? ResizeObserver;
  let pool = pools.get(type);
  if (!pool) {
    pool = { type, observer: new type(deliver), size: 0 };
    pools.set(type, pool);
  }
  return pool;
}
const targets = new Map<Element, Target>();

function deliver(entries: readonly ResizeObserverEntry[]) {
  const batches = new Map<Subscription, ResizeObserverEntry[]>();
  for (const entry of entries) {
    const target = targets.get(entry.target);
    if (!target) continue;
    let recipients = target.subscriptions;
    if (target.waiting) {
      // Re-observing for a new subscriber redelivers an unchanged size to everyone else too.
      const previous = target.last?.contentRect;
      if (
        previous?.width === entry.contentRect.width &&
        previous.height === entry.contentRect.height
      ) {
        recipients = target.waiting;
      }
      target.waiting = null;
    }
    target.last = entry;
    for (const subscription of recipients) {
      const batch = batches.get(subscription);
      if (batch) batch.push(entry);
      else batches.set(subscription, [entry]);
    }
  }
  if (batches.size === 0) return;
  flushSync(() => {
    for (const [subscription, batch] of batches) {
      if (!subscription.active) continue;
      try {
        subscription.callback(batch);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  });
}

/** Flushes callbacks together before paint; ordinary React updates would leave a stale frame. */
export function observeResize(
  elements: Element | readonly Element[],
  callback: ResizeCallback,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const subscription: Subscription = { callback, active: true };
  const observed: readonly Element[] = Array.isArray(elements) ? elements : [elements as Element];
  for (const element of observed) {
    const target = targets.get(element);
    if (!target) {
      const pool = poolFor(element);
      targets.set(element, {
        pool,
        subscriptions: new Set([subscription]),
        waiting: null,
        last: null,
      });
      pool.size++;
      pool.observer.observe(element);
      continue;
    }
    target.subscriptions.add(subscription);
    if (!target.last) continue;
    (target.waiting ??= new Set()).add(subscription);
    target.pool.observer.unobserve(element);
    target.pool.observer.observe(element);
  }
  return () => {
    if (!subscription.active) return;
    subscription.active = false;
    for (const element of observed) {
      const target = targets.get(element);
      if (!target?.subscriptions.delete(subscription)) continue;
      target.waiting?.delete(subscription);
      if (target.subscriptions.size) continue;
      targets.delete(element);
      const { pool } = target;
      if (--pool.size) pool.observer.unobserve(element);
      else {
        pool.observer.disconnect();
        pools.delete(pool.type);
      }
    }
  };
}
