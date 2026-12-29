import type { PrismuxWindowOcclusion } from "@prismux/core-contracts";
import type { WallpaperStore } from "@prismux/wallpaper";

type Visibility = "visible" | "transient" | "hidden";

function documentHidden(): boolean {
  return (
    typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden")
  );
}

/**
 * 每个宿主只接一组 IPC 和页面事件。普通失焦仅暂停装饰，视频仍尊重用户的失焦偏好。
 * 锁屏和系统休眠分别配对，不能被延迟的窗口查询或临时焦点变化提前唤醒。
 */
export function createWindowActivity(wallpaperStore: Pick<WallpaperStore, "setOccluded">) {
  let visibility: Visibility = documentHidden() ? "hidden" : "visible";
  let native: Visibility = "visible";
  let locked = false;
  let suspended = false;
  let revision = 0;
  let pending: Promise<boolean> | undefined;
  const listeners = new Set<() => void>();
  let disconnect: (() => void) | undefined;

  function publish() {
    const next = locked || suspended || documentHidden() ? "hidden" : native;
    const changed = visibility !== next;
    visibility = next;
    const occluded = next !== "visible";
    wallpaperStore.setOccluded(occluded);
    const root = document.documentElement;
    if (occluded) {
      if (root.dataset.pmxOccluded !== "1") root.dataset.pmxOccluded = "1";
    } else {
      delete root.dataset.pmxOccluded;
    }
    if (changed) listeners.forEach((notify) => notify());
  }

  function receive({ occluded, reason }: PrismuxWindowOcclusion) {
    revision += 1;
    pending = undefined;
    if (reason === "lock-screen") locked = true;
    if (reason === "unlock-screen") locked = false;
    if (reason === "suspend") suspended = true;
    if (reason === "resume") suspended = false;
    // 最小化后可能再收到休眠、恢复或失焦事件。只要窗口仍被遮挡，就不能降级到短暂抖动。
    if (!occluded) native = "visible";
    else if (reason === "hidden" || reason === "minimized" || reason === "no-window")
      native = "hidden";
    else if (native !== "hidden") native = "transient";
    publish();
  }

  function refresh(): Promise<boolean> {
    if (!listeners.size || documentHidden() || locked || suspended) return Promise.resolve(true);
    if (pending) return pending;
    const bridge = window.desktopBridge?.prismux;
    if (!bridge?.getWindowOcclusion) {
      if (native === "hidden") return Promise.resolve(true);
      native = "visible";
      publish();
      return Promise.resolve(false);
    }
    const requestedAt = revision;
    pending = bridge.getWindowOcclusion().then(
      (result) => {
        if (requestedAt === revision) receive(result);
        return visibility !== "visible";
      },
      () => {
        if (requestedAt === revision) pending = undefined;
        return visibility !== "visible";
      },
    );
    return pending;
  }

  function connect() {
    const root = document.documentElement;
    const setBlurred = (blurred: boolean) => {
      if (blurred) root.dataset.pmxWindowBlurred = "1";
      else delete root.dataset.pmxWindowBlurred;
    };
    const onBlur = () => setBlurred(true);
    const syncDocument = (focused: boolean) => {
      const hidden = documentHidden();
      setBlurred(hidden || !focused);
      // 页面可见和焦点可能先于原生还原事件。两者共用一次复查，期间不恢复动画。
      if (!hidden && native === "hidden") {
        void refresh();
        return;
      }
      revision += 1;
      pending = undefined;
      if (!hidden) native = "visible";
      publish();
    };
    const focused = () => document.hasFocus();
    const onVisibility = () => syncDocument(focused());
    const onFocus = () => syncDocument(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    const unsubscribe = window.desktopBridge?.prismux?.onWindowOcclusionChange?.(receive);
    setBlurred(documentHidden() || !focused());
    publish();
    void refresh();
    return () => {
      revision += 1;
      pending = undefined;
      unsubscribe?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      delete root.dataset.pmxOccluded;
      delete root.dataset.pmxWindowBlurred;
    };
  }

  return {
    getSnapshot: () => visibility,
    getServerSnapshot: (): Visibility => "visible",
    refresh,
    subscribe(notify: () => void) {
      listeners.add(notify);
      if (
        listeners.size === 1 &&
        typeof document !== "undefined" &&
        typeof window !== "undefined"
      ) {
        disconnect = connect();
      }
      return () => {
        listeners.delete(notify);
        if (listeners.size === 0) {
          disconnect?.();
          disconnect = undefined;
        }
      };
    },
  };
}
