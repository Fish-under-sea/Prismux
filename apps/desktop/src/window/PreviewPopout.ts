import { PREVIEW_WINDOW_NAME_PREFIX, PREVIEW_WINDOW_PATH } from "@prismux/core-shared/preview";
import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails } from "electron";

/** 只放行主窗为当前会话创建的固定空壳。外部网址与网页自行打开的目标仍走既有策略。 */
export function previewPopoutOptions(
  applicationUrl: string,
  details: Pick<HandlerDetails, "url" | "disposition" | "frameName"> & {
    readonly postBody?: unknown;
  },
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
  return {
    show: false,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    minWidth: 340,
    minHeight: 240,
    width: 960,
    height: 680,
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

export function restrictPreviewPopout(popup: BrowserWindow, url: string): void {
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
    if (!popup.isDestroyed()) popup.show();
  });
}
