import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { GPU_COMPOSITING_CHANNEL } from "../channels.ts";

// 首次 gpu-info-update 前 Electron 可能还没有合成状态。未知值不能覆盖已知的降级状态。
function readCompositing(): boolean | null {
  try {
    const status = Electron.app.getGPUFeatureStatus().gpu_compositing;
    if (/^enabled(?:_|$)/.test(status)) return true;
    if (/^(?:disabled|unavailable)(?:_|$)/.test(status)) return false;
  } catch {
    return null;
  }
  return null;
}

export const installGpuCompositing = Effect.fn("desktop.ipc.installGpuCompositing")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const app = yield* ElectronApp.ElectronApp;
  let latest = readCompositing();
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: GPU_COMPOSITING_CHANNEL,
      payload: Schema.Void,
      result: Schema.NullOr(Schema.Boolean),
      handler: () => Effect.sync(() => latest),
    }),
  );
  yield* app.on("gpu-info-update", () => {
    const active = readCompositing();
    if (active === null || active === latest) return;
    latest = active;
    for (const window of Electron.BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(GPU_COMPOSITING_CHANNEL, active);
      }
    }
  });
});
