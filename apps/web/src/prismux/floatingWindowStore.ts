import type { EnvironmentId, ScopedThreadRef } from "@prismux/core-contracts";
import { create } from "zustand";

import { rightPanelHostRef, useRightPanelStore } from "../rightPanelStore";

export type FloatingResourceKind = "file" | "url";

export type FloatingResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export interface FloatingWindowViewport {
  readonly width: number;
  readonly height: number;
}

export interface FloatingWindowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FloatingResourceWindow {
  readonly id: string;
  readonly kind: FloatingResourceKind;
  readonly title: string;
  /** Workspace-relative or host path passed to FilePreviewPanel. */
  readonly filePath?: string | undefined;
  /** Resolved host absolute path used for native reveal / open-with. */
  readonly absolutePath?: string | undefined;
  /** Optional 1-based line number to reveal in code/text previews. */
  readonly line?: number | undefined;
  /** Target HTTP(S) URL when kind === "url". */
  readonly url?: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly cwd?: string | undefined;
  readonly rect: FloatingWindowRect;
  readonly restoreRect?: FloatingWindowRect | undefined;
  readonly zIndex: number;
  readonly minimized: boolean;
  readonly maximized: boolean;
  readonly createdAt: number;
}

export interface OpenFloatingFileInput {
  readonly filePath: string;
  readonly absolutePath?: string | undefined;
  readonly title?: string | undefined;
  readonly line?: number | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly cwd?: string | undefined;
  readonly viewport?: FloatingWindowViewport | undefined;
}

export interface OpenFloatingUrlInput {
  readonly url: string;
  readonly title?: string | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly viewport?: FloatingWindowViewport | undefined;
}

export interface DockFloatingWindowHandlers {
  readonly onDockFile?: ((window: FloatingResourceWindow) => void) | undefined;
  readonly onDockUrl?: ((window: FloatingResourceWindow) => void) | undefined;
}

export const MIN_FLOATING_WINDOW_WIDTH = 360;
export const MIN_FLOATING_WINDOW_HEIGHT = 260;
export const DEFAULT_FLOATING_WINDOW_WIDTH = 680;
export const DEFAULT_FLOATING_WINDOW_HEIGHT = 520;
export const FLOATING_WINDOW_VIEWPORT_MARGIN = 12;
export const FLOATING_WINDOW_TOP_INSET = 42;
export const FLOATING_WINDOW_CASCADE_STEP_X = 28;
export const FLOATING_WINDOW_CASCADE_STEP_Y = 28;
export const BASE_FLOATING_WINDOW_Z_INDEX = 80;

export function readCurrentViewport(): FloatingWindowViewport {
  if (typeof window === "undefined") {
    return { width: 1280, height: 800 };
  }
  return {
    width: Math.max(
      MIN_FLOATING_WINDOW_WIDTH + FLOATING_WINDOW_VIEWPORT_MARGIN * 2,
      window.innerWidth,
    ),
    height: Math.max(
      MIN_FLOATING_WINDOW_HEIGHT + FLOATING_WINDOW_TOP_INSET + FLOATING_WINDOW_VIEWPORT_MARGIN,
      window.innerHeight,
    ),
  };
}

export function clampFloatingWindowRect(
  rect: FloatingWindowRect,
  viewport: FloatingWindowViewport = readCurrentViewport(),
): FloatingWindowRect {
  const maxWidth = Math.max(
    MIN_FLOATING_WINDOW_WIDTH,
    viewport.width - FLOATING_WINDOW_VIEWPORT_MARGIN * 2,
  );
  const maxHeight = Math.max(
    MIN_FLOATING_WINDOW_HEIGHT,
    viewport.height - FLOATING_WINDOW_TOP_INSET - FLOATING_WINDOW_VIEWPORT_MARGIN,
  );
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_FLOATING_WINDOW_WIDTH, rect.width)));
  const height = Math.round(Math.min(maxHeight, Math.max(MIN_FLOATING_WINDOW_HEIGHT, rect.height)));

  const minX = FLOATING_WINDOW_VIEWPORT_MARGIN;
  const maxX = Math.max(minX, viewport.width - width - FLOATING_WINDOW_VIEWPORT_MARGIN);
  const minY = FLOATING_WINDOW_VIEWPORT_MARGIN;
  const maxY = Math.max(minY, viewport.height - height - FLOATING_WINDOW_VIEWPORT_MARGIN);

  return {
    x: Math.round(Math.min(maxX, Math.max(minX, rect.x))),
    y: Math.round(Math.min(maxY, Math.max(minY, rect.y))),
    width,
    height,
  };
}

export function computeCascadedRect(
  existingWindows: readonly FloatingResourceWindow[],
  viewport: FloatingWindowViewport = readCurrentViewport(),
): FloatingWindowRect {
  const width = Math.min(
    DEFAULT_FLOATING_WINDOW_WIDTH,
    Math.max(MIN_FLOATING_WINDOW_WIDTH, viewport.width - 80),
  );
  const height = Math.min(
    DEFAULT_FLOATING_WINDOW_HEIGHT,
    Math.max(MIN_FLOATING_WINDOW_HEIGHT, viewport.height - 100),
  );

  const visibleCount = existingWindows.length;
  const baseX = Math.max(FLOATING_WINDOW_VIEWPORT_MARGIN, Math.round((viewport.width - width) / 2));
  const baseY = Math.max(FLOATING_WINDOW_TOP_INSET, Math.round((viewport.height - height) / 2));

  if (visibleCount === 0) {
    return clampFloatingWindowRect({ x: baseX, y: baseY, width, height }, viewport);
  }

  const topWindow = existingWindows.reduce<FloatingResourceWindow>(
    (highest, candidate) => (candidate.zIndex > highest.zIndex ? candidate : highest),
    existingWindows[0]!,
  );
  const anchor =
    topWindow.maximized && topWindow.restoreRect ? topWindow.restoreRect : topWindow.rect;
  const rawX = anchor.x + FLOATING_WINDOW_CASCADE_STEP_X;
  const rawY = anchor.y + FLOATING_WINDOW_CASCADE_STEP_Y;

  const fitsRight = rawX + width + FLOATING_WINDOW_VIEWPORT_MARGIN <= viewport.width;
  const fitsBottom = rawY + height + FLOATING_WINDOW_VIEWPORT_MARGIN <= viewport.height;

  const wrappedSlot = visibleCount % 6;
  const x = fitsRight
    ? rawX
    : FLOATING_WINDOW_VIEWPORT_MARGIN + 24 + wrappedSlot * FLOATING_WINDOW_CASCADE_STEP_X;
  const y = fitsBottom
    ? rawY
    : FLOATING_WINDOW_TOP_INSET + wrappedSlot * FLOATING_WINDOW_CASCADE_STEP_Y;

  return clampFloatingWindowRect({ x, y, width, height }, viewport);
}

/**
 * Pure 8-direction resize geometry calculator.
 * Anchors the opposite edge cleanly when shrinking hits `MIN_FLOATING_WINDOW_WIDTH` / `HEIGHT`
 * and keeps the resulting window strictly inside viewport bounds.
 */
export function computeResizedRect(
  startRect: FloatingWindowRect,
  direction: FloatingResizeDirection,
  deltaX: number,
  deltaY: number,
  viewport: FloatingWindowViewport = readCurrentViewport(),
): FloatingWindowRect {
  const margin = FLOATING_WINDOW_VIEWPORT_MARGIN;
  let left = startRect.x;
  let top = startRect.y;
  let right = startRect.x + startRect.width;
  let bottom = startRect.y + startRect.height;

  if (direction.includes("e")) {
    right = Math.min(
      viewport.width - margin,
      Math.max(left + MIN_FLOATING_WINDOW_WIDTH, right + deltaX),
    );
  }
  if (direction.includes("w")) {
    left = Math.max(margin, Math.min(right - MIN_FLOATING_WINDOW_WIDTH, left + deltaX));
  }
  if (direction.includes("s")) {
    bottom = Math.min(
      viewport.height - margin,
      Math.max(top + MIN_FLOATING_WINDOW_HEIGHT, bottom + deltaY),
    );
  }
  if (direction.includes("n")) {
    top = Math.max(margin, Math.min(bottom - MIN_FLOATING_WINDOW_HEIGHT, top + deltaY));
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(Math.max(MIN_FLOATING_WINDOW_WIDTH, right - left)),
    height: Math.round(Math.max(MIN_FLOATING_WINDOW_HEIGHT, bottom - top)),
  };
}

export function computeMaximizedRect(
  viewport: FloatingWindowViewport = readCurrentViewport(),
): FloatingWindowRect {
  return {
    x: FLOATING_WINDOW_VIEWPORT_MARGIN,
    y: FLOATING_WINDOW_TOP_INSET,
    width: Math.max(
      MIN_FLOATING_WINDOW_WIDTH,
      viewport.width - FLOATING_WINDOW_VIEWPORT_MARGIN * 2,
    ),
    height: Math.max(
      MIN_FLOATING_WINDOW_HEIGHT,
      viewport.height - FLOATING_WINDOW_TOP_INSET - FLOATING_WINDOW_VIEWPORT_MARGIN,
    ),
  };
}

function defaultTitleForFile(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || filePath;
}

function defaultTitleForUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

function normalizePathKey(path: string): string {
  return path.trim().replaceAll("\\", "/").toLowerCase();
}

function matchesSameThread(
  left: ScopedThreadRef | undefined,
  right: ScopedThreadRef | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

interface FloatingWindowStoreState {
  readonly windows: readonly FloatingResourceWindow[];
  readonly nextZIndex: number;
  readonly nextSeq: number;
  openFile: (input: OpenFloatingFileInput) => string;
  openUrl: (input: OpenFloatingUrlInput) => string;
  focusWindow: (id: string) => void;
  moveWindow: (id: string, x: number, y: number, viewport?: FloatingWindowViewport) => void;
  resizeWindow: (id: string, rect: FloatingWindowRect, viewport?: FloatingWindowViewport) => void;
  setMinimized: (id: string, minimized: boolean) => void;
  toggleMinimize: (id: string) => void;
  toggleMaximize: (id: string, viewport?: FloatingWindowViewport) => void;
  closeWindow: (id: string) => void;
  closeAll: () => void;
  dockToSidebar: (id: string, handlers?: DockFloatingWindowHandlers) => boolean;
}

export const useFloatingWindowStore = create<FloatingWindowStoreState>((set, get) => ({
  windows: [],
  nextZIndex: BASE_FLOATING_WINDOW_Z_INDEX,
  nextSeq: 1,

  openFile: (input) => {
    const state = get();
    const targetKey = normalizePathKey(input.filePath);
    const existing = state.windows.find(
      (win) =>
        win.kind === "file" &&
        win.filePath !== undefined &&
        normalizePathKey(win.filePath) === targetKey &&
        matchesSameThread(win.threadRef, input.threadRef),
    );
    if (existing) {
      const nextZIndex = state.nextZIndex + 1;
      set({
        nextZIndex,
        windows: state.windows.map((win) =>
          win.id === existing.id
            ? {
                ...win,
                zIndex: nextZIndex,
                minimized: false,
                ...(input.line !== undefined ? { line: input.line } : {}),
                ...(input.absolutePath !== undefined ? { absolutePath: input.absolutePath } : {}),
              }
            : win,
        ),
      });
      return existing.id;
    }

    const id = `float-file-${state.nextSeq}`;
    const nextZIndex = state.nextZIndex + 1;
    const rect = computeCascadedRect(state.windows, input.viewport);
    const created: FloatingResourceWindow = {
      id,
      kind: "file",
      title: input.title?.trim() || defaultTitleForFile(input.filePath),
      filePath: input.filePath,
      absolutePath: input.absolutePath,
      line: input.line,
      threadRef: input.threadRef,
      environmentId: input.environmentId ?? input.threadRef?.environmentId,
      cwd: input.cwd,
      rect,
      zIndex: nextZIndex,
      minimized: false,
      maximized: false,
      createdAt: Date.now(),
    };
    set({
      nextSeq: state.nextSeq + 1,
      nextZIndex,
      windows: [...state.windows, created],
    });
    return id;
  },

  openUrl: (input) => {
    const state = get();
    const trimmedUrl = input.url.trim();
    const existing = state.windows.find((win) => win.kind === "url" && win.url === trimmedUrl);
    if (existing) {
      const nextZIndex = state.nextZIndex + 1;
      set({
        nextZIndex,
        windows: state.windows.map((win) =>
          win.id === existing.id ? { ...win, zIndex: nextZIndex, minimized: false } : win,
        ),
      });
      return existing.id;
    }

    const id = `float-url-${state.nextSeq}`;
    const nextZIndex = state.nextZIndex + 1;
    const rect = computeCascadedRect(state.windows, input.viewport);
    const created: FloatingResourceWindow = {
      id,
      kind: "url",
      title: input.title?.trim() || defaultTitleForUrl(trimmedUrl),
      url: trimmedUrl,
      threadRef: input.threadRef,
      environmentId: input.environmentId ?? input.threadRef?.environmentId,
      rect,
      zIndex: nextZIndex,
      minimized: false,
      maximized: false,
      createdAt: Date.now(),
    };
    set({
      nextSeq: state.nextSeq + 1,
      nextZIndex,
      windows: [...state.windows, created],
    });
    return id;
  },

  focusWindow: (id) => {
    const state = get();
    const target = state.windows.find((win) => win.id === id);
    if (!target) return;
    const maxZ = state.windows.reduce((acc, win) => Math.max(acc, win.zIndex), state.nextZIndex);
    if (target.zIndex === maxZ && !target.minimized) return;
    const nextZIndex = maxZ + 1;
    set({
      nextZIndex,
      windows: state.windows.map((win) =>
        win.id === id ? { ...win, zIndex: nextZIndex, minimized: false } : win,
      ),
    });
  },

  moveWindow: (id, x, y, viewport) => {
    set((state) => ({
      windows: state.windows.map((win) => {
        if (win.id !== id) return win;
        const clamped = clampFloatingWindowRect(
          { x, y, width: win.rect.width, height: win.rect.height },
          viewport,
        );
        return { ...win, rect: clamped, maximized: false };
      }),
    }));
  },

  resizeWindow: (id, rect, viewport) => {
    set((state) => ({
      windows: state.windows.map((win) => {
        if (win.id !== id) return win;
        const clamped = clampFloatingWindowRect(rect, viewport);
        return { ...win, rect: clamped, maximized: false };
      }),
    }));
  },

  setMinimized: (id, minimized) => {
    set((state) => {
      const nextZIndex = minimized ? state.nextZIndex : state.nextZIndex + 1;
      return {
        nextZIndex,
        windows: state.windows.map((win) =>
          win.id === id ? { ...win, minimized, ...(minimized ? {} : { zIndex: nextZIndex }) } : win,
        ),
      };
    });
  },

  toggleMinimize: (id) => {
    const target = get().windows.find((win) => win.id === id);
    if (!target) return;
    get().setMinimized(id, !target.minimized);
  },

  toggleMaximize: (id, viewport) => {
    set((state) => {
      const nextZIndex = state.nextZIndex + 1;
      return {
        nextZIndex,
        windows: state.windows.map((win) => {
          if (win.id !== id) return win;
          if (win.maximized) {
            const restored = clampFloatingWindowRect(
              win.restoreRect ?? {
                x: win.rect.x,
                y: win.rect.y,
                width: DEFAULT_FLOATING_WINDOW_WIDTH,
                height: DEFAULT_FLOATING_WINDOW_HEIGHT,
              },
              viewport,
            );
            return {
              ...win,
              rect: restored,
              restoreRect: undefined,
              maximized: false,
              minimized: false,
              zIndex: nextZIndex,
            };
          }
          return {
            ...win,
            restoreRect: win.rect,
            rect: computeMaximizedRect(viewport),
            maximized: true,
            minimized: false,
            zIndex: nextZIndex,
          };
        }),
      };
    });
  },

  closeWindow: (id) => {
    set((state) => ({
      windows: state.windows.filter((win) => win.id !== id),
    }));
  },

  closeAll: () => {
    set({ windows: [], nextZIndex: BASE_FLOATING_WINDOW_Z_INDEX });
  },

  dockToSidebar: (id, handlers) => {
    const target = get().windows.find((win) => win.id === id);
    if (!target) return false;

    if (target.kind === "file") {
      if (handlers?.onDockFile) {
        handlers.onDockFile(target);
      } else if (target.threadRef && target.filePath) {
        const hostRef = rightPanelHostRef(target.threadRef);
        useRightPanelStore.getState().openFile(hostRef, target.filePath, target.line);
      }
    } else if (target.kind === "url") {
      handlers?.onDockUrl?.(target);
    }

    get().closeWindow(id);
    return true;
  },
}));
