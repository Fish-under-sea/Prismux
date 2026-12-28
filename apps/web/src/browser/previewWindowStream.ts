import {
  createPreviewStreamClient,
  type PreviewStreamClient,
  type PreviewStreamControl,
  type PreviewStreamEvents,
  type PreviewStreamFileChooser,
  type PreviewStreamTarget,
  type PreviewStreamViewport,
} from "@prismux/client-runtime/preview/server-browser-stream";

interface WindowStream {
  readonly target: PreviewStreamTarget;
  readonly transport: PreviewStreamClient;
  inPopout: boolean;
  recipient: PreviewStreamEvents | null;
  timeout?: ReturnType<typeof setTimeout>;
  connected: boolean;
  control?: PreviewStreamControl;
  viewport?: PreviewStreamViewport;
  frame?: ArrayBuffer;
  chooser?: PreviewStreamFileChooser;
}

// 仅点击切窗时跨挂载保留连接。普通卸载立即停止，绝不按 URL 或裸标签编号共享权限。
const streams = new Map<string, WindowStream>();

function dispose(key: string, stream: WindowStream) {
  if (streams.get(key) !== stream) return;
  streams.delete(key);
  clearTimeout(stream.timeout);
  stream.recipient = null;
  stream.transport.stop();
}

export function transferPreviewWindowStream(key: string, toPopout: boolean) {
  const stream = streams.get(key);
  if (!stream || stream.inPopout === toPopout) return;
  const previous = stream.recipient;
  stream.inPopout = toPopout;
  stream.recipient = null;
  if (previous && stream.control?.canOperate && stream.control.controller === "you") {
    stream.transport.send({ type: "resetInput", generation: stream.control.generation });
  }
  clearTimeout(stream.timeout);
  stream.timeout = setTimeout(() => dispose(key, stream), 5_000);
  previous?.onConnectedChange(false);
}

function openStream(
  key: string,
  inPopout: boolean,
  target: PreviewStreamTarget,
  recipient: PreviewStreamEvents,
): WindowStream {
  const stream: WindowStream = {
    target,
    inPopout,
    recipient,
    connected: false,
    transport: createPreviewStreamClient(target, {
      onConnectedChange(connected) {
        stream.connected = connected;
        if (!connected) {
          delete stream.control;
          delete stream.viewport;
          delete stream.frame;
          delete stream.chooser;
        }
        stream.recipient?.onConnectedChange(connected);
      },
      onViewport(viewport) {
        if (
          stream.viewport &&
          (stream.viewport.width !== viewport.width || stream.viewport.height !== viewport.height)
        ) {
          delete stream.frame;
        }
        stream.viewport = viewport;
        stream.recipient?.onViewport(viewport);
      },
      onFrame(jpeg) {
        stream.frame = jpeg;
        stream.recipient?.onFrame(jpeg);
      },
      onControl(control) {
        stream.control = control;
        stream.recipient?.onControl?.(control);
      },
      onFileChooser(chooser) {
        if (chooser) stream.chooser = chooser;
        else delete stream.chooser;
        stream.recipient?.onFileChooser?.(chooser);
      },
      onProbe: (probe) => stream.recipient?.onProbe?.(probe),
      onPointer: (point) => stream.recipient?.onPointer?.(point),
      onClipboard: (text) => stream.recipient?.onClipboard?.(text),
      onDownload: (download) => stream.recipient?.onDownload?.(download),
      onPopup: (tabId) => stream.recipient?.onPopup?.(tabId),
      onUnauthorized() {
        stream.recipient?.onUnauthorized();
        dispose(key, stream);
      },
      onGone() {
        stream.recipient?.onGone?.();
        dispose(key, stream);
      },
      onHostSetup(setup) {
        stream.recipient?.onHostSetup?.(setup);
        dispose(key, stream);
      },
    }),
  };
  streams.set(key, stream);
  return stream;
}

export function connectPreviewWindowStream(
  key: string,
  inPopout: boolean,
  target: PreviewStreamTarget,
  events: PreviewStreamEvents,
): PreviewStreamClient {
  const saved = streams.get(key);
  // 并排查看不是切窗，沿用服务端的多观看者仲裁。
  if (saved?.recipient) return createPreviewStreamClient(target, events);
  if (
    saved &&
    (saved.inPopout !== inPopout ||
      saved.target.access !== target.access ||
      saved.target.threadId !== target.threadId ||
      saved.target.tabId !== target.tabId ||
      saved.target.interactive !== target.interactive)
  )
    dispose(key, saved);
  const stream = streams.get(key) ?? openStream(key, inPopout, target, events);
  if (stream === saved) {
    clearTimeout(stream.timeout);
    delete stream.timeout;
    stream.recipient = events;
    // 只投递当前状态和最近的有效画面，指针点击、剪贴板和下载属于一次性事件。
    if (stream.connected) {
      events.onConnectedChange(true);
      if (stream.control) events.onControl?.(stream.control);
      if (stream.viewport) events.onViewport(stream.viewport);
      if (stream.frame) events.onFrame(stream.frame);
      if (stream.chooser) events.onFileChooser?.(stream.chooser);
    }
  }
  return {
    send: (input) => stream.recipient === events && stream.transport.send(input),
    stop: () => {
      if (stream.recipient === events) dispose(key, stream);
    },
  };
}
