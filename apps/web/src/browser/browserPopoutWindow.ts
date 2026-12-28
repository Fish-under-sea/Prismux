import { PREVIEW_WINDOW_NAME_PREFIX, PREVIEW_WINDOW_PATH } from "@prismux/core-shared/preview";
import { isElectron } from "~/env";
import { randomUUID } from "~/lib/utils";

interface PictureInPictureWindow {
  documentPictureInPicture?: {
    requestWindow(options: { width: number; height: number }): Promise<Window>;
  };
}

const documentPip = () => (window as PictureInPictureWindow).documentPictureInPicture;

export const supportsBrowserPopout = () =>
  typeof window !== "undefined" &&
  (isElectron || typeof documentPip()?.requestWindow === "function");

const MIN_POPOUT_WIDTH = 340;
const MIN_POPOUT_HEIGHT = 240;
const FALLBACK_POPOUT_WIDTH = 960;
const FALLBACK_POPOUT_HEIGHT = 680;

/** 置顶浏览器窗口默认按当前 Prismux 主窗尺寸打开，避免以窄小固定尺寸截断页面。 */
export function resolvePopoutWindowSize(
  hostWindow: Pick<Window, "outerWidth" | "outerHeight" | "innerWidth" | "innerHeight"> = window,
): { readonly width: number; readonly height: number } {
  const rawWidth = hostWindow.outerWidth > 0 ? hostWindow.outerWidth : hostWindow.innerWidth;
  const rawHeight = hostWindow.outerHeight > 0 ? hostWindow.outerHeight : hostWindow.innerHeight;
  return {
    width: Math.max(
      MIN_POPOUT_WIDTH,
      Math.round(Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : FALLBACK_POPOUT_WIDTH),
    ),
    height: Math.max(
      MIN_POPOUT_HEIGHT,
      Math.round(Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : FALLBACK_POPOUT_HEIGHT),
    ),
  };
}

/** 不向空壳传递网址、用户数据或脚本。Electron 必须先完成真实导航，避免继承主窗权限。 */
export async function requestBrowserWindow(signal: AbortSignal): Promise<Window | null> {
  const targetSize = resolvePopoutWindowSize();
  if (!isElectron) {
    const pip = documentPip();
    if (!pip) return null;
    const child = await pip.requestWindow(targetSize);
    if (!signal.aborted) return child;
    child.close();
    return null;
  }

  const url = new URL(PREVIEW_WINDOW_PATH, window.location.href).href;
  const child = window.open(
    url,
    PREVIEW_WINDOW_NAME_PREFIX + randomUUID(),
    `popup,width=${targetSize.width},height=${targetSize.height}`,
  );
  if (!child) throw new Error("Window blocked");
  try {
    child.opener = null;
    // 初始空白文档上的 load 监听器会随导航一起销毁。只等待已校验的静态挂载点。
    for (let attempt = 0; attempt < 125; attempt++) {
      if (signal.aborted || child.closed) {
        if (!child.closed) child.close();
        return null;
      }
      if (child.location.href === url && child.document.querySelector("[data-browser-popout]"))
        return child;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
    }
    throw new Error("Browser window unavailable");
  } catch (error) {
    if (!child.closed) child.close();
    throw error;
  }
}

/** 只复制本应用的样式与主题。窗口的焦点、遮挡和布局状态必须各自独立。 */
export function prepareBrowserWindow(child: Window) {
  const dest = child.document;
  const root =
    dest.querySelector<HTMLElement>("[data-browser-popout]") ??
    dest.body.appendChild(dest.createElement("div"));
  root.id = "root";
  root.dataset.browserPopout = "";
  root.className =
    "flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground";
  dest.body.style.margin = "0";
  const html = document.documentElement;
  const styleNodes = new Map<Element, Element>();
  const syncSheets = () => {
    for (const [source, node] of styleNodes) {
      if (!source.isConnected) {
        node.remove();
        styleNodes.delete(source);
      }
    }
    for (const source of document.head.querySelectorAll('link[rel="stylesheet"],style')) {
      if (styleNodes.has(source)) continue;
      if (source instanceof HTMLLinkElement) {
        const url = new URL(source.href);
        if (url.protocol !== location.protocol || url.host !== location.host) continue;
      }
      const node = dest.importNode(source, true);
      if (source instanceof HTMLLinkElement) node.setAttribute("href", source.href);
      dest.head.append(node);
      styleNodes.set(source, node);
    }
  };
  const syncTheme = () => {
    const target = dest.documentElement;
    const copy = (name: string) =>
      name === "lang" ||
      name === "dir" ||
      name === "class" ||
      name === "style" ||
      name === "data-theme-id" ||
      (name.startsWith("data-pmx-") &&
        !["data-pmx-occluded", "data-pmx-window-blurred", "data-pmx-shell-cutout"].includes(name));
    for (const name of target.getAttributeNames()) {
      if (copy(name) && !html.hasAttribute(name)) target.removeAttribute(name);
    }
    for (const { name, value } of html.attributes) {
      if (copy(name) && target.getAttribute(name) !== value) target.setAttribute(name, value);
    }
  };
  syncSheets();
  syncTheme();
  const theme = new MutationObserver(syncTheme);
  theme.observe(html, { attributes: true });
  const sheets = new MutationObserver(syncSheets);
  sheets.observe(document.head, { childList: true });
  return {
    root,
    dispose: () => {
      theme.disconnect();
      sheets.disconnect();
    },
  };
}
