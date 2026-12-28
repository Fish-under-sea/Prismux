import type { DesktopBridge } from "@prismux/core-contracts";
import { useSyncExternalStore } from "react";

import { isElectron } from "~/env";

import { resolveDesktopPlatform, type DesktopPlatform } from "./desktopResponsiveLayout";
import { isMacPlatform } from "./utils";

const WCO_CLASS_NAME = "wco";
const ELECTRON_CLASS_NAME = "electron";
const ELECTRON_MACOS_CLASS_NAME = "electron-macos";
const ELECTRON_WINDOWS_CLASS_NAME = "electron-windows";
const ELECTRON_LINUX_CLASS_NAME = "electron-linux";
// macOS has no overlay API; traffic lights stay inside this topbar at every zoom level.
const MACOS_TITLEBAR_HEIGHT = 52;

const ELECTRON_PLATFORM_CLASS_BY_OS: Readonly<Record<DesktopPlatform, string>> = {
  macos: ELECTRON_MACOS_CLASS_NAME,
  windows: ELECTRON_WINDOWS_CLASS_NAME,
  linux: ELECTRON_LINUX_CLASS_NAME,
};

interface WindowControlsOverlayLike {
  readonly visible: boolean;
  getTitlebarAreaRect(): DOMRect;
  addEventListener(type: "geometrychange", listener: EventListener): void;
  removeEventListener(type: "geometrychange", listener: EventListener): void;
}

interface NavigatorWithWindowControlsOverlay extends Navigator {
  readonly windowControlsOverlay?: WindowControlsOverlayLike;
}

function getWindowControlsOverlay(): WindowControlsOverlayLike | null {
  if (typeof navigator === "undefined") {
    return null;
  }

  return (navigator as NavigatorWithWindowControlsOverlay).windowControlsOverlay ?? null;
}

/** Height of the native caption strip drawn over the page, or 0 when the window has none. */
export function windowControlsOverlayHeight(): number {
  const overlay = getWindowControlsOverlay();
  return overlay?.visible ? overlay.getTitlebarAreaRect().height : 0;
}

export function onWindowControlsOverlayGeometryChange(listener: () => void): () => void {
  const overlay = getWindowControlsOverlay();
  if (!overlay) {
    return () => {};
  }

  overlay.addEventListener("geometrychange", listener);
  return () => {
    overlay.removeEventListener("geometrychange", listener);
  };
}

export function syncDocumentWindowControlsOverlayClass(): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }

  const overlay = getWindowControlsOverlay();
  const update = () => {
    document.documentElement.classList.toggle(WCO_CLASS_NAME, overlay !== null && overlay.visible);
  };

  update();
  return onWindowControlsOverlayGeometryChange(update);
}

function subscribeTitlebarArea(listener: () => void): () => void {
  const overlay = getWindowControlsOverlay();
  overlay?.addEventListener("geometrychange", listener);
  return () => overlay?.removeEventListener("geometrychange", listener);
}

function getNativeTitlebarHeight(): number {
  if (isElectron && isMacPlatform(navigator.platform)) return MACOS_TITLEBAR_HEIGHT;
  const overlay = getWindowControlsOverlay();
  return overlay?.visible ? overlay.getTitlebarAreaRect().bottom : 0;
}

export function useNativeTitlebarHeight(): number {
  return useSyncExternalStore(subscribeTitlebarArea, getNativeTitlebarHeight, () => 0);
}

/**
 * 将当前操作系统标识写入 `html[data-platform="macos" | "windows" | "linux"]`，
 * 供三端原生样式与人体工学规则直接匹配（浏览器与 Electron 均生效）。
 */
export function syncDocumentPlatformAttribute(platform: string): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }

  const resolved = resolveDesktopPlatform(platform);
  document.documentElement.setAttribute("data-platform", resolved);
  return () => {
    document.documentElement.removeAttribute("data-platform");
  };
}

function getElectronPlatformClassNames(platform: string): readonly [string, string] {
  const resolved = resolveDesktopPlatform(platform);
  return [ELECTRON_CLASS_NAME, ELECTRON_PLATFORM_CLASS_BY_OS[resolved]];
}

export function syncDocumentElectronPlatformClasses(platform: string): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }

  const resolved = resolveDesktopPlatform(platform);
  const classNames = getElectronPlatformClassNames(platform);
  document.documentElement.setAttribute("data-platform", resolved);
  document.documentElement.classList.add(...classNames);
  return () => {
    document.documentElement.classList.remove(...classNames);
  };
}

type DesktopWindowStateBridge = Pick<
  DesktopBridge,
  | "getWindowFullscreenState"
  | "onWindowFullscreenStateChange"
  | "getWindowMaximizedState"
  | "onWindowMaximizedStateChange"
  | "getLinuxTilingWindowManager"
>;

/**
 * 同步桌面主窗口的全屏、最大化与 Linux 平铺窗口管理器状态至根文档属性，
 * 用于 macOS 红绿灯避让、Linux 平铺/最大化去外阴影去外圆角等纯 CSS 规则。
 */
export function syncDocumentDesktopWindowState(
  bridge: DesktopWindowStateBridge | null | undefined,
): () => void {
  if (typeof document === "undefined" || !bridge) {
    return () => {};
  }

  const root = document.documentElement;
  const applyFullscreen = (fullscreen: boolean) => {
    root.setAttribute("data-window-fullscreen", fullscreen ? "true" : "false");
  };
  const applyMaximized = (maximized: boolean) => {
    root.setAttribute("data-window-maximized", maximized ? "true" : "false");
  };

  if (typeof bridge.getWindowFullscreenState === "function") {
    applyFullscreen(bridge.getWindowFullscreenState());
  }
  if (typeof bridge.getWindowMaximizedState === "function") {
    applyMaximized(bridge.getWindowMaximizedState());
  }
  if (typeof bridge.getLinuxTilingWindowManager === "function") {
    if (bridge.getLinuxTilingWindowManager()) {
      root.setAttribute("data-linux-tiling", "true");
    } else {
      root.removeAttribute("data-linux-tiling");
    }
  }

  const unsubscribeFullscreen =
    typeof bridge.onWindowFullscreenStateChange === "function"
      ? bridge.onWindowFullscreenStateChange(applyFullscreen)
      : undefined;
  const unsubscribeMaximized =
    typeof bridge.onWindowMaximizedStateChange === "function"
      ? bridge.onWindowMaximizedStateChange(applyMaximized)
      : undefined;

  return () => {
    unsubscribeFullscreen?.();
    unsubscribeMaximized?.();
    root.removeAttribute("data-window-fullscreen");
    root.removeAttribute("data-window-maximized");
    root.removeAttribute("data-linux-tiling");
  };
}

let sharedWindowFullscreenSnapshot: boolean | null = null;

function readDesktopBridgeFullscreenBridge(): Pick<
  DesktopBridge,
  "getWindowFullscreenState" | "onWindowFullscreenStateChange"
> | null {
  if (!isElectron || typeof window === "undefined") return null;
  return window.desktopBridge ?? null;
}

function subscribeSharedWindowFullscreen(onChange: () => void): () => void {
  const bridge = readDesktopBridgeFullscreenBridge();
  if (
    typeof bridge?.getWindowFullscreenState !== "function" ||
    typeof bridge.onWindowFullscreenStateChange !== "function"
  ) {
    return () => {};
  }
  const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
    sharedWindowFullscreenSnapshot = fullscreen;
    onChange();
  });
  sharedWindowFullscreenSnapshot = bridge.getWindowFullscreenState();
  return () => {
    unsubscribe();
    sharedWindowFullscreenSnapshot = null;
  };
}

function readSharedWindowFullscreen(): boolean {
  if (sharedWindowFullscreenSnapshot === null) {
    const getWindowFullscreenState = readDesktopBridgeFullscreenBridge()?.getWindowFullscreenState;
    sharedWindowFullscreenSnapshot =
      typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  }
  return sharedWindowFullscreenSnapshot;
}

/** 响应式读取 Electron 主窗口当前是否处于操作系统全屏状态。 */
export function useIsWindowFullscreen(): boolean {
  return useSyncExternalStore(
    subscribeSharedWindowFullscreen,
    readSharedWindowFullscreen,
    () => false,
  );
}
