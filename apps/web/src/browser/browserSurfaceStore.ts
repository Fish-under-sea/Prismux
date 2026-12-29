import { create } from "zustand";

export interface BrowserSurfaceRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserSurfaceSize {
  readonly width: number;
  readonly height: number;
}

export interface BrowserSurfacePresentation {
  readonly rect: BrowserSurfaceRect | null;
  readonly visible: boolean;
  readonly zIndex: number;
  readonly content: BrowserSurfaceContentPresentation | null;
  /** 离开面板后仍要恢复原填充尺寸，固定设备和悬浮缩放不能覆盖它。 */
  readonly fillContent: BrowserSurfaceContentPresentation | null;
  /** 置顶浏览器窗口打开期间，隐藏的桌面 webview 跟随独立窗口尺寸排版，不覆写侧栏 fillContent。 */
  readonly popoutSize: BrowserSurfaceSize | null;
  readonly fittedSourceContent: BrowserSurfaceContentPresentation | null;
  readonly fitSourceContent: boolean;
  readonly cornerRadius: number;
  /** 宿主面板的显式四角圆角（如最大化顶直角底圆角、分屏直角或外观指定直角），优先于默认统一圆角。 */
  readonly cornerRadiusCss: string | null;
  /** 面板动画只改变可见区域，不能把中途的裁剪宽度写成网页的布局宽度。 */
  readonly clipPath: string | null;
  readonly updatedAt: number;
  readonly owner: symbol | null;
}

export interface BrowserSurfaceContentPresentation {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
}

interface BrowserSurfaceStoreState {
  readonly activityByTabId: Record<string, number>;
  readonly byTabId: Record<string, BrowserSurfacePresentation>;
  readonly acquireActivity: (tabId: string) => () => void;
  readonly claim: (tabId: string, owner: symbol, fitSourceContent: boolean) => void;
  readonly present: (
    tabId: string,
    owner: symbol,
    rect: BrowserSurfaceRect,
    visible: boolean,
    cornerRadius: number,
    zIndex: number,
    cornerRadiusCss?: string | null,
    clipPath?: string | null,
  ) => void;
  readonly presentContent: (
    tabId: string,
    content: BrowserSurfaceContentPresentation,
    fill?: boolean,
  ) => void;
  readonly setPopoutSize: (tabId: string, size: BrowserSurfaceSize | null) => void;
  readonly release: (tabId: string, owner: symbol) => void;
}

export interface BrowserSurfaceLease {
  readonly present: (
    rect: BrowserSurfaceRect,
    visible: boolean,
    cornerRadius?: number,
    zIndex?: number,
    cornerRadiusCss?: string | null,
    clipPath?: string | null,
  ) => boolean;
  readonly release: () => void;
}

export function resolveBrowserSurfacePanelRect(
  byTabId: Readonly<Record<string, BrowserSurfacePresentation>>,
  tabId: string,
): BrowserSurfaceRect | null {
  const current = byTabId[tabId];
  return current?.rect ?? null;
}

const sizeEquals = (left: BrowserSurfaceSize | null, right: BrowserSurfaceSize | null): boolean =>
  left === right ||
  (left !== null && right !== null && left.width === right.width && left.height === right.height);

const rectEquals = (left: BrowserSurfaceRect | null, right: BrowserSurfaceRect): boolean =>
  left !== null &&
  left.x === right.x &&
  left.y === right.y &&
  left.width === right.width &&
  left.height === right.height;

export const useBrowserSurfaceStore = create<BrowserSurfaceStoreState>()((set) => ({
  activityByTabId: {},
  byTabId: {},
  acquireActivity: (tabId) => {
    let released = false;
    set((state) => ({
      activityByTabId: {
        ...state.activityByTabId,
        [tabId]: (state.activityByTabId[tabId] ?? 0) + 1,
      },
    }));
    return () => {
      if (released) return;
      released = true;
      set((state) => {
        const count = state.activityByTabId[tabId] ?? 0;
        const activityByTabId = { ...state.activityByTabId };
        if (count <= 1) delete activityByTabId[tabId];
        else activityByTabId[tabId] = count - 1;
        return { activityByTabId };
      });
    };
  },
  claim: (tabId, owner, fitSourceContent) =>
    set((state) => {
      const current = state.byTabId[tabId];
      if (current?.owner === owner) return state;
      return {
        byTabId: {
          ...state.byTabId,
          [tabId]: {
            rect: current?.rect ?? null,
            visible: false,
            zIndex: current?.zIndex ?? 30,
            content: current?.content ?? null,
            fillContent: current?.fillContent ?? null,
            popoutSize: current?.popoutSize ?? null,
            fittedSourceContent: fitSourceContent ? (current?.fillContent ?? null) : null,
            fitSourceContent,
            cornerRadius: current?.cornerRadius ?? 0,
            cornerRadiusCss: current?.cornerRadiusCss ?? null,
            clipPath: null,
            updatedAt: Date.now(),
            owner,
          },
        },
      };
    }),
  present: (
    tabId,
    owner,
    rect,
    visible,
    cornerRadius,
    zIndex,
    cornerRadiusCss = null,
    clipPath = null,
  ) =>
    set((state) => {
      const current = state.byTabId[tabId];
      if (current?.owner !== owner) return state;
      const sameRect = rectEquals(current.rect, rect);
      if (
        current.visible === visible &&
        current.cornerRadius === cornerRadius &&
        current.cornerRadiusCss === cornerRadiusCss &&
        current.clipPath === clipPath &&
        current.zIndex === zIndex &&
        sameRect
      ) {
        return state;
      }
      return {
        byTabId: {
          ...state.byTabId,
          [tabId]: {
            ...current,
            rect: sameRect ? current.rect : rect,
            visible,
            cornerRadius,
            cornerRadiusCss,
            clipPath,
            zIndex,
            updatedAt: Date.now(),
          },
        },
      };
    }),
  presentContent: (tabId, content, fill = true) =>
    set((state) => {
      const current = state.byTabId[tabId];
      if (!current) {
        return {
          byTabId: {
            ...state.byTabId,
            [tabId]: {
              rect: null,
              visible: false,
              zIndex: 30,
              content,
              fillContent: fill ? content : null,
              popoutSize: null,
              fittedSourceContent: null,
              fitSourceContent: false,
              cornerRadius: 0,
              cornerRadiusCss: null,
              clipPath: null,
              updatedAt: Date.now(),
              owner: null,
            },
          },
        };
      }
      const previous = current.content;
      const rememberFill = fill && !current.fitSourceContent && current.popoutSize === null;
      if (
        previous &&
        (!rememberFill || current.fillContent === previous) &&
        previous.x === content.x &&
        previous.y === content.y &&
        previous.width === content.width &&
        previous.height === content.height &&
        previous.scale === content.scale &&
        previous.scrollLeft === content.scrollLeft &&
        previous.scrollTop === content.scrollTop
      ) {
        return state;
      }
      return {
        byTabId: {
          ...state.byTabId,
          [tabId]: {
            ...current,
            content,
            fillContent: rememberFill ? content : current.fillContent,
            fittedSourceContent:
              fill && current.fitSourceContent && current.fittedSourceContent === null
                ? content
                : current.fittedSourceContent,
            updatedAt: Date.now(),
          },
        },
      };
    }),
  setPopoutSize: (tabId, size) =>
    set((state) => {
      const current = state.byTabId[tabId];
      const normalized =
        size && size.width > 0 && size.height > 0
          ? {
              width: Math.max(1, Math.round(size.width)),
              height: Math.max(1, Math.round(size.height)),
            }
          : null;
      if (!current) {
        if (normalized === null) return state;
        return {
          byTabId: {
            ...state.byTabId,
            [tabId]: {
              rect: null,
              visible: false,
              zIndex: 30,
              content: null,
              fillContent: null,
              popoutSize: normalized,
              fittedSourceContent: null,
              fitSourceContent: false,
              cornerRadius: 0,
              cornerRadiusCss: null,
              clipPath: null,
              updatedAt: Date.now(),
              owner: null,
            },
          },
        };
      }
      if (sizeEquals(current.popoutSize, normalized)) return state;
      return {
        byTabId: {
          ...state.byTabId,
          [tabId]: {
            ...current,
            popoutSize: normalized,
            updatedAt: Date.now(),
          },
        },
      };
    }),
  release: (tabId, owner) =>
    set((state) => {
      const current = state.byTabId[tabId];
      if (current?.owner !== owner) return state;
      return {
        byTabId: {
          ...state.byTabId,
          [tabId]: {
            ...current,
            visible: false,
            clipPath: null,
            fittedSourceContent: null,
            fitSourceContent: false,
            updatedAt: Date.now(),
            owner: null,
          },
        },
      };
    }),
}));

export const acquireBrowserSurfaceActivity = (tabId: string): (() => void) =>
  useBrowserSurfaceStore.getState().acquireActivity(tabId);

export function acquireBrowserSurface(
  tabId: string,
  fitSourceContent = false,
): BrowserSurfaceLease {
  const owner = Symbol(`browser-surface:${tabId}`);
  let released = false;
  useBrowserSurfaceStore.getState().claim(tabId, owner, fitSourceContent);

  return {
    present: (
      rect,
      visible,
      cornerRadius = 0,
      zIndex = 30,
      cornerRadiusCss = null,
      clipPath = null,
    ) => {
      if (released) return false;
      if (useBrowserSurfaceStore.getState().byTabId[tabId]?.owner !== owner) return false;
      useBrowserSurfaceStore
        .getState()
        .present(tabId, owner, rect, visible, cornerRadius, zIndex, cornerRadiusCss, clipPath);
      return true;
    },
    release: () => {
      if (released) return;
      released = true;
      useBrowserSurfaceStore.getState().release(tabId, owner);
    },
  };
}
