import { PREVIEW_WINDOW_NAME_PREFIX, PREVIEW_WINDOW_PATH } from "@prismux/core-shared/preview";
import { writeFileStringAtomically } from "@prismux/core-shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  screen,
  type BrowserWindow,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  type Rectangle,
} from "electron";
import { displayMatching, readDisplayBoundsOrEmpty, windowBoundsEqual } from "./WindowBounds.ts";

const MIN_POPOUT_WIDTH = 340;
const MIN_POPOUT_HEIGHT = 240;
const POPOUT_GAP = 16;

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

/** 原生窗口坐标均为 DIP，外接屏的工作区原点可以是负数。 */
function constrainPreviewPopoutBounds(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(
    Math.round(area.width),
    Math.max(MIN_POPOUT_WIDTH, Math.round(bounds.width)),
  );
  const height = Math.min(
    Math.round(area.height),
    Math.max(MIN_POPOUT_HEIGHT, Math.round(bounds.height)),
  );
  const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
  return { x: Math.round(x), y: Math.round(y), width, height };
}

/** 优先放在主窗外的空白区域。空间不足时靠屏幕右上侧打开，给聊天输入框让出底部。 */
export function resolvePreviewPopoutBounds(
  host?: PreviewPopoutHostGeometry,
): ResolvedPreviewPopoutBounds {
  const bounds = isUsableRect(host?.bounds) ? host.bounds : undefined;
  const area = isUsableRect(host?.workArea) ? host.workArea : bounds;
  if (!area) return { width: 640, height: 480 };
  const source = !bounds || host?.maximized || host?.fullScreen ? area : bounds;
  const width = Math.max(
    MIN_POPOUT_WIDTH,
    Math.min(960, Math.round(Math.min(source.width, area.width) * 0.45)),
  );
  const height = Math.min(720, Math.round(Math.min(source.height, area.height) * 0.62));
  const after = source.x + source.width + POPOUT_GAP;
  const before = source.x - width - POPOUT_GAP;
  const right = area.x + area.width - width;
  const x = after <= right ? after : before >= area.x ? before : right - POPOUT_GAP;
  return constrainPreviewPopoutBounds({ x, y: source.y + POPOUT_GAP, width, height }, area);
}

export function readPreviewPopoutHost(
  window: BrowserWindow,
  areas = readDisplayBoundsOrEmpty("workArea"),
): PreviewPopoutHostGeometry {
  const bounds = window.getBounds();
  const workArea = displayMatching(bounds, areas) ?? areas[0];
  return {
    bounds,
    maximized: window.isMaximized(),
    fullScreen: window.isFullScreen(),
    ...(workArea ? { workArea } : {}),
  };
}

/** 从开窗到首次绘制之间也可能拔屏。原位置已不可用时先检查系统分配的位置。 */
function restorePreviewPopoutBounds(
  window: BrowserWindow,
  current: Rectangle,
  saved?: Rectangle,
): Rectangle {
  const areas = readDisplayBoundsOrEmpty("workArea");
  if (!areas.length) return current;
  const original = saved && displayMatching(saved, areas);
  const bounds = saved && original ? saved : current;
  const target = original ?? displayMatching(current, areas);
  if (target) {
    // 工作区缩小到不足以容纳旧尺寸时，避免两个方向都钳到边缘，造成意外全屏。
    const fillsSmallerScreen =
      bounds.width >= target.width &&
      bounds.height >= target.height &&
      !windowBoundsEqual(bounds, target);
    if (!fillsSmallerScreen) return constrainPreviewPopoutBounds(bounds, target);
  }
  const next = resolvePreviewPopoutBounds(
    target ? { bounds: target } : readPreviewPopoutHost(window, areas),
  );
  return next.x === undefined || next.y === undefined
    ? current
    : { x: next.x, y: next.y, width: next.width, height: next.height };
}

const PopoutBounds = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_POPOUT_WIDTH)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_POPOUT_HEIGHT)),
});
const isPopoutBounds = Schema.is(PopoutBounds);
const PopoutBoundsJson = Schema.fromJsonString(PopoutBounds);
const decodePopoutBounds = Schema.decodeUnknownOption(PopoutBoundsJson);
const encodePopoutBounds = Schema.encodeEffect(PopoutBoundsJson);

/** 只在首次打开时异步读取。拖动时仅更新内存，关闭置顶窗和退出应用共用同一串行写入。 */
export const makePreviewPopoutPlacement = Effect.fn("desktop.preview.makePopoutPlacement")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const runFork = Effect.runForkWith(context);
    const writer = yield* Semaphore.make(1);
    let writable = true;
    let adjusted: Rectangle | undefined;
    let persisted: Rectangle | undefined;
    const initial = yield* Effect.cached(
      fs.readFileString(filePath).pipe(
        Effect.map((raw) => Option.getOrUndefined(decodePopoutBounds(raw))),
        Effect.catch((error) => {
          writable = error.reason._tag === "NotFound";
          return writable
            ? Effect.undefined
            : Effect.logWarning("置顶浏览器窗口位置读取失败", error).pipe(Effect.as(undefined));
        }),
      ),
    );
    const flush = Effect.gen(function* () {
      const bounds = adjusted;
      if (!writable || !bounds || bounds === persisted) return;
      yield* writeFileStringAtomically({ filePath, contents: yield* encodePopoutBounds(bounds) });
      persisted = bounds;
    }).pipe(
      writer.withPermit,
      Effect.provide(context),
      Effect.catch((error) => Effect.logWarning("置顶浏览器窗口位置保存失败", error)),
    );

    const show = Effect.fnUntraced(function* (window: BrowserWindow, popup: BrowserWindow) {
      const saved = adjusted ?? (yield* initial);
      if (popup.isDestroyed() || window.isDestroyed()) return;
      let last = popup.getBounds();
      const place = (current: Rectangle, preferred?: Rectangle) => {
        // 先标记系统回退位置，避免 setBounds 触发的移动事件覆盖用户在副屏上的偏好。
        last = restorePreviewPopoutBounds(window, current, preferred);
        if (windowBoundsEqual(current, last)) return;
        try {
          popup.setBounds(last);
        } catch (error) {
          last = current;
          runFork(Effect.logWarning("置顶浏览器沿用系统分配的窗口位置", error));
        }
      };
      place(last, saved);
      if (popup.isDestroyed()) return;
      popup.show();
      if (popup.isDestroyed()) return;
      last = popup.getBounds();
      const isNormal = () =>
        !popup.isDestroyed() &&
        !popup.isMinimized() &&
        !popup.isMaximized() &&
        !popup.isFullScreen();
      let recoveryPending = false;
      const recover = () => {
        if (window.isDestroyed()) return;
        recoveryPending = !isNormal();
        if (recoveryPending) return;
        place(popup.getBounds());
      };
      const recoverOnRestore = () => {
        if (recoveryPending) recover();
      };
      const remember = () => {
        if (recoveryPending || !isNormal()) return;
        const bounds = popup.getBounds();
        if (windowBoundsEqual(bounds, last)) return;
        last = bounds;
        if (isPopoutBounds(bounds)) adjusted = bounds;
      };
      popup.on("move", remember);
      popup.on("resize", remember);
      popup.on("restore", recoverOnRestore);
      popup.on("unmaximize", recoverOnRestore);
      screen.on("display-removed", recover);
      screen.on("display-metrics-changed", recover);
      popup.once("closed", () => {
        screen.off("display-removed", recover);
        screen.off("display-metrics-changed", recover);
        runFork(flush);
      });
    });
    return {
      attach(window: BrowserWindow, popup: BrowserWindow, url: string) {
        restrictPreviewPopout(popup, url, () => runFork(show(window, popup)));
      },
      flush,
    };
  },
);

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
    minWidth: Math.min(MIN_POPOUT_WIDTH, resolved.width),
    minHeight: Math.min(MIN_POPOUT_HEIGHT, resolved.height),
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
  show: () => void = () => popup.show(),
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
    show();
  });
}
