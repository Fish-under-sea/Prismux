import { BOOT_ART, paintBootArt } from "./minimalArtwork";
import type { ArtworkRequest, DrawingSize } from "./scheduleArtwork";

type Start = Extract<ArtworkRequest, { type: "start" }>;

function start({ surface, style, duration, ...initial }: Start) {
  const ctx = surface.getContext("2d");
  if (!ctx) throw new Error("无法创建开屏画布");
  let light = initial.light;
  let elapsed = 0;
  let previous: number | undefined;
  let frame = 0;
  const draw = () => paintBootArt(ctx, style, light, (elapsed / duration) * BOOT_ART[style].end);
  const resize = (size: DrawingSize) => {
    surface.width = size.width;
    surface.height = size.height;
    light = size.light;
    draw();
  };
  const tick = (now: number) => {
    if (previous !== undefined) elapsed = Math.min(duration, elapsed + Math.max(0, now - previous));
    previous = now;
    draw();
    if (elapsed < duration) frame = requestAnimationFrame(tick);
    else self.postMessage("complete", { transfer: [] });
  };
  resize(initial);
  frame = requestAnimationFrame(tick);
  return (message: ArtworkRequest) => {
    if (message.type === "resize") resize(message);
    if (message.type === "visibility") {
      cancelAnimationFrame(frame);
      previous = undefined;
      if (!message.hidden && elapsed < duration) frame = requestAnimationFrame(tick);
    }
  };
}

let update: ReturnType<typeof start> | undefined;
self.onmessage = ({ data }: MessageEvent<ArtworkRequest>) => {
  if (data.type === "start") update = start(data);
  else update?.(data);
};
