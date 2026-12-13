import type { DesktopPreviewRecordingFrame } from "@prismux/core-contracts";
import { contextBridge, ipcRenderer } from "electron";

import {
  PREVIEW_PICTURE_IN_PICTURE_CLOSE_SELF_CHANNEL,
  PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL,
  PREVIEW_PICTURE_IN_PICTURE_RESTORE_CHANNEL,
} from "./ipc/channels.ts";

contextBridge.exposeInMainWorld("previewPictureInPicture", {
  onFrame: (listener: (frame: DesktopPreviewRecordingFrame) => void) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, frame: unknown) => {
      if (typeof frame !== "object" || frame === null) return;
      listener(frame as DesktopPreviewRecordingFrame);
    };
    ipcRenderer.on(PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL, wrappedListener);
    return () =>
      ipcRenderer.removeListener(PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL, wrappedListener);
  },
  restoreToPanel: () => {
    ipcRenderer.send(PREVIEW_PICTURE_IN_PICTURE_RESTORE_CHANNEL);
  },
  closeWindow: () => {
    ipcRenderer.send(PREVIEW_PICTURE_IN_PICTURE_CLOSE_SELF_CHANNEL);
  },
});
