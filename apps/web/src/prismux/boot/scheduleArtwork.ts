import type { BootSplashStyle } from "@prismux/protocol";

export interface DrawingSize {
  readonly width: number;
  readonly height: number;
  readonly light: boolean;
}

type ArtworkRequest =
  | ({
      type: "start";
      surface: OffscreenCanvas;
      style: BootSplashStyle;
      duration: number;
    } & DrawingSize)
  | ({ type: "resize" } & DrawingSize)
  | { type: "visibility"; hidden: boolean };

export type { ArtworkRequest };

export interface ArtworkWorker {
  resize(size: DrawingSize): void;
  setHidden(hidden: boolean): void;
  stop(): void;
}

export function canScheduleArtwork(canvas: HTMLCanvasElement) {
  return typeof Worker === "function" && typeof canvas.transferControlToOffscreen === "function";
}

/** 只把小画布交给独立时钟。主界面载入历史、恢复流式回复时无需逐帧往返通信。 */
export function scheduleArtwork(
  canvas: HTMLCanvasElement,
  size: DrawingSize,
  style: BootSplashStyle,
  duration: number,
  onComplete: () => void,
  onFailure: () => void,
): ArtworkWorker | null {
  if (!canScheduleArtwork(canvas)) return null;
  let worker: Worker | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  function stop() {
    clearTimeout(deadline);
    worker?.terminate();
    worker = undefined;
  }
  function fail() {
    if (!worker) return;
    stop();
    onFailure();
  }
  function send(message: ArtworkRequest, transfer: Transferable[] = []) {
    try {
      worker?.postMessage(message, transfer);
    } catch {
      fail();
    }
  }
  function watch() {
    clearTimeout(deadline);
    if (!finished) deadline = setTimeout(fail, duration + 1000);
  }
  let surface: OffscreenCanvas;
  try {
    worker = new Worker(new URL("./minimalArtwork.worker.ts", import.meta.url), { type: "module" });
    surface = canvas.transferControlToOffscreen();
  } catch {
    stop();
    return null;
  }
  worker.onerror = fail;
  worker.onmessage = ({ data }: MessageEvent<string>) => {
    if (!worker || finished) return;
    if (data !== "complete") return fail();
    finished = true;
    clearTimeout(deadline);
    onComplete();
  };
  watch();
  send({ type: "start", surface, style, duration, ...size }, [surface]);
  if (!worker) return null;
  return {
    stop,
    resize: (next) => send({ type: "resize", ...next }),
    setHidden(hidden) {
      if (hidden) clearTimeout(deadline);
      else watch();
      send({ type: "visibility", hidden });
    },
  };
}
