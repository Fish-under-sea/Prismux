import type { PrismuxWindowOcclusion } from "@prismux/core-contracts";

interface OcclusionWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
}

let systemLocked = false;
let systemSuspended = false;

export function setSystemLocked(locked: boolean): void {
  systemLocked = locked;
}

export function setSystemSuspended(suspended: boolean): void {
  systemSuspended = suspended;
}

export function isSystemOccluded(): boolean {
  return systemLocked || systemSuspended;
}

/** 统一计算主窗权威遮挡快照（供事件推送与 IPC 主动查询共用，避免锁屏/休眠口径漂移）。 */
export function computeAuthoritativeWindowOcclusion(
  win: OcclusionWindowLike | null | undefined,
): PrismuxWindowOcclusion {
  if (!win || win.isDestroyed()) {
    return { occluded: true, reason: "no-window" };
  }
  if (systemLocked) {
    return { occluded: true, reason: "lock-screen" };
  }
  if (systemSuspended) {
    return { occluded: true, reason: "suspend" };
  }
  if (win.isMinimized()) {
    return { occluded: true, reason: "minimized" };
  }
  if (!win.isVisible()) {
    return { occluded: true, reason: "hidden" };
  }
  return {
    occluded: false,
    reason: win.isFocused() ? "focused" : "visible",
  };
}
