import { PREVIEW_WINDOW_NAME_PREFIX, PREVIEW_WINDOW_PATH } from "@prismux/core-shared/preview";
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  HandlerDetails,
  Rectangle,
} from "electron";

const MIN_POPOUT_WIDTH = 340;
const MIN_POPOUT_HEIGHT = 240;
const FALLBACK_POPOUT_WIDTH = 960;
const FALLBACK_POPOUT_HEIGHT = 680;

export interface PreviewPopoutHostGeometry {
  readonly bounds: Rectangle;
  readonly maximized?: boolean;
  readonly fullScreen?: boolean;
  readonly workArea?: Rectangle;
}

export interface ResolvedPreviewPopoutBounds {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

function isUsableRect(rect: Rectangle | undefined): rect is Rectangle {
  return (
    rect !== undefined &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** 置顶浏览器窗口优先与主窗同尺寸；主窗最大化时采用所在屏幕工作区尺寸，避免 Windows 最大化外框越界。 */
export function resolvePreviewPopoutBounds(
  host?: PreviewPopoutHostGeometry,
): ResolvedPreviewPopoutBounds {
  if (!host) {
    return { width: FALLBACK_POPOUT_WIDTH, height: FALLBACK_POPOUT_HEIGHT };
  }
  const workArea = isUsableRect(host.workArea) ? host.workArea : undefined;
  if (host.maximized || host.fullScreen) {
    const source = workArea ?? (isUsableRect(host.bounds) ? host.bounds : undefined);
    if (!source) {
      return { width: FALLBACK_POPOUT_WIDTH, height: FALLBACK_POPOUT_HEIGHT };
    }
    return {
      x: Math.round(source.x),
      y: Math.round(source.y),
      width: Math.max(MIN_POPOUT_WIDTH, Math.round(source.width)),
      height: Math.max(MIN_POPOUT_HEIGHT, Math.round(source.height)),
    };
  }
  if (!isUsableRect(host.bounds)) {
    return { width: FALLBACK_POPOUT_WIDTH, height: FALLBACK_POPOUT_HEIGHT };
  }
  const maxWidth = workArea ? Math.max(MIN_POPOUT_WIDTH, Math.round(workArea.width)) : undefined;
  const maxHeight = workArea ? Math.max(MIN_POPOUT_HEIGHT, Math.round(workArea.height)) : undefined;
  const width = Math.max(
    MIN_POPOUT_WIDTH,
    maxWidth !== undefined
      ? Math.min(Math.round(host.bounds.width), maxWidth)
      : Math.round(host.bounds.width),
  );
  const height = Math.max(
    MIN_POPOUT_HEIGHT,
    maxHeight !== undefined
      ? Math.min(Math.round(host.bounds.height), maxHeight)
      : Math.round(host.bounds.height),
  );
  let x = Math.round(host.bounds.x);
  let y = Math.round(host.bounds.y);
  if (workArea) {
    const minX = Math.round(workArea.x);
    const minY = Math.round(workArea.y);
    const maxX = Math.round(workArea.x + workArea.width - width);
    const maxY = Math.round(workArea.y + workArea.height - height);
    x = Math.min(Math.max(x, minX), Math.max(minX, maxX));
    y = Math.min(Math.max(y, minY), Math.max(minY, maxY));
  }
  return { x, y, width, height };
}

/** 只放行主窗为当前会话创建的固定空壳。外部网址与网页自行打开的目标仍走既有策略。 */
export function previewPopoutOptions(
  applicationUrl: string,
  details: Pick<HandlerDetails, "url" | "disposition" | "frameName"> & {
    readonly postBody?: unknown;
  },
  host?: PreviewPopoutHostGeometry,
): BrowserWindowConstructorOptions | undefined {
  if (
    details.disposition !== "new-window" ||
    details.postBody != null ||
    details.url !== new URL(PREVIEW_WINDOW_PATH, applicationUrl).href ||
    !details.frameName.startsWith(PREVIEW_WINDOW_NAME_PREFIX) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      details.frameName.slice(PREVIEW_WINDOW_NAME_PREFIX.length),
    )
  )
    return undefined;
  const resolved = resolvePreviewPopoutBounds(host);
  return {
    show: false,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    minWidth: MIN_POPOUT_WIDTH,
    minHeight: MIN_POPOUT_HEIGHT,
    ...(resolved.x !== undefined ? { x: resolved.x } : {}),
    ...(resolved.y !== undefined ? { y: resolved.y } : {}),
    width: resolved.width,
    height: resolved.height,
    fullscreenable: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
    },
  };
}

export function restrictPreviewPopout(
  popup: BrowserWindow,
  url: string,
  options?: { readonly maximize?: boolean },
): void {
  const contents = popup.webContents;
  let initial = true;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-navigate", (event, target) => {
    if (!initial || target !== url) event.preventDefault();
    initial = false;
  });
  popup.once("ready-to-show", () => {
    if (popup.isDestroyed()) return;
    if (options?.maximize && typeof popup.maximize === "function") {
      popup.maximize();
    }
    popup.show();
  });
}
