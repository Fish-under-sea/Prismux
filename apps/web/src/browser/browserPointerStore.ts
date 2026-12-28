import type { DesktopPreviewPointerEvent } from "@prismux/core-contracts";
import { create } from "zustand";

// 仅给早于控制快照或面板布局抵达的事件留一个指针活跃期，使用接收端的单调时钟。
const PENDING_POINTER_MAX_AGE_MS = 900;

type PointerMode = "waiting" | "visible" | "blocked";

interface PointerTab {
  readonly mode: PointerMode;
  sequence?: number;
  pending?: { readonly event: DesktopPreviewPointerEvent; readonly receivedAt: number };
}

interface BrowserPointerStoreState {
  readonly byTabId: Record<string, DesktopPreviewPointerEvent>;
  readonly bind: (tabId: string, mode: PointerMode) => () => void;
  readonly apply: (event: DesktopPreviewPointerEvent) => void;
  readonly clear: (tabId: string) => void;
}

export const useBrowserPointerStore = create<BrowserPointerStoreState>()((set) => {
  // 只有要绘制的事件才通知 React。隐藏、导航和人工接管会清除坐标，仍需记住已收序号。
  const tabs = new Map<string, PointerTab>();
  const show = (event: DesktopPreviewPointerEvent) =>
    set((state) => ({ byTabId: { ...state.byTabId, [event.tabId]: event } }));
  const clear = (tabId: string) => {
    const tab = tabs.get(tabId);
    if (tab) delete tab.pending;
    set((state) => {
      if (!(tabId in state.byTabId)) return state;
      const { [tabId]: _removed, ...byTabId } = state.byTabId;
      return { byTabId };
    });
  };

  return {
    byTabId: {},
    clear,
    bind: (tabId, mode) => {
      const previous = tabs.get(tabId);
      const tab: PointerTab = { ...previous, mode };
      tabs.set(tabId, tab);
      if (mode === "blocked" || (mode === "waiting" && previous?.mode === "visible")) {
        clear(tabId);
      } else if (mode === "visible" && tab.pending) {
        const { event, receivedAt } = tab.pending;
        delete tab.pending;
        if (performance.now() - receivedAt < PENDING_POINTER_MAX_AGE_MS) show(event);
      }
      return () => {
        // 同一次提交可能切换展示状态，StrictMode 也会重新绑定。仅在宿主确实退出后释放序号。
        queueMicrotask(() => {
          if (tabs.get(tabId) !== tab) return;
          tabs.delete(tabId);
          clear(tabId);
        });
      };
    },
    apply: (event) => {
      const tab: PointerTab = tabs.get(event.tabId) ?? { mode: "waiting" };
      if (tab.sequence !== undefined && tab.sequence >= event.sequence) return;
      tab.sequence = event.sequence;
      tabs.set(event.tabId, tab);
      if (tab.mode === "visible") show(event);
      else if (tab.mode === "waiting") tab.pending = { event, receivedAt: performance.now() };
    },
  };
});
