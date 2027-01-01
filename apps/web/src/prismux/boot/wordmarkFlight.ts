/*
 * From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4
 * MIT License, Copyright (c) dexter-st
 * From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29
 * MIT License, Copyright (c) AqFox (Aquilix)
 */

import type { BootSplashStyle } from "@prismux/protocol";
import { BOOT_ART, clamp, ease, mix, paintBootArt, smooth } from "./minimalArtwork";
import { PRISMUX_BOOT_SPLASH_TEXT } from "./splashModel";

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
  alpha: number,
): void {
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.quadraticCurveTo(x, y, x, y + radius);
  ctx.quadraticCurveTo(x, y, x - radius, y);
  ctx.quadraticCurveTo(x, y, x, y - radius);
  ctx.fill();
}

type Point = { x: number; y: number };
type Word = { left: number; top: number; width: number; height: number };
export interface IntroFrame {
  width: number;
  height: number;
  scale: number;
  dpr: number;
  light: boolean;
}

const SPARKS = {
  weave: ["#ac8afa", "#f598ce", "#76caff"],
  ink: ["#83b8ff", "#b2a2ed", "#ffc798"],
  pixel: ["#39ddac", "#7bdce0", "#88bffd"],
} satisfies Record<BootSplashStyle, string[]>;

/** 仅采样自己绘制的两个小字形，按横坐标有序配对。无需逐帧读回像素或抓取工作区。 */
function sample(ctx: CanvasRenderingContext2D): Point[] {
  const { width, height } = ctx.canvas;
  const { data } = ctx.getImageData(0, 0, width, height);
  const result: Point[] = [];
  for (let x = 0; x < width; x += 2) {
    for (let y = 0; y < height; y += 2) {
      if (data[(y * width + x) * 4 + 3]! >= 112) {
        result.push({ x: x - width / 2, y: y - height / 2 });
      }
    }
  }
  return result;
}

function particles(style: BootSplashStyle, light: boolean, font?: CSSStyleDeclaration) {
  const mask = document.createElement("canvas");
  mask.width = 620;
  mask.height = 260;
  const ctx = mask.getContext("2d", { willReadFrequently: true });
  if (!ctx) return [];
  paintBootArt(ctx, style, light, BOOT_ART[style].end);
  const from = sample(ctx);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, mask.width, mask.height);
  ctx.font = `${font?.fontWeight || "600"} 100px ${font?.fontFamily || "system-ui"}`;
  const px = parseFloat(font?.fontSize ?? "");
  if (px > 0) ctx.letterSpacing = `${((parseFloat(font?.letterSpacing ?? "") || 0) * 100) / px}px`;
  ctx.textAlign = "center";
  ctx.fillStyle = "#fff";
  const metrics = ctx.measureText(PRISMUX_BOOT_SPLASH_TEXT);
  ctx.translate(310, 130);
  const k = 432 / Math.max(1, metrics.width);
  ctx.scale(k, k);
  ctx.fillText(
    PRISMUX_BOOT_SPLASH_TEXT,
    0,
    (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2,
  );
  const to = sample(ctx);
  const random = createMulberry32(907);
  const count = Math.min(1024, from.length, to.length);
  return Array.from({ length: count }, (_, i) => {
    const start = from[Math.floor(((i + random()) / count) * from.length)]!;
    const end = to[Math.floor(((i + random()) / count) * to.length)]!;
    const angle = random() * Math.PI * 2;
    const radius = 13 + random() ** 1.6 * 95;
    return {
      start,
      end,
      delay: clamp((start.x + 260) / 520) * 0.14 + random() * 0.055,
      dx: Math.cos(angle) * radius,
      dy: Math.sin(angle) * radius * 0.83,
      lift: Math.sin(angle) * 69 + start.x * 0.11,
      size: 1.25 + 2.7 * random(),
      hue: i % 5,
    };
  });
}

/** 光点沿弧线先拼出可读的正式字形，再由同字体的文字接管最后一小段。 */
export function createWordmarkFlight(
  splash: HTMLElement,
  style: BootSplashStyle,
  light: boolean,
  font?: CSSStyleDeclaration,
) {
  const layer = document.createElement("canvas");
  layer.dataset.pmxBootParticles = "true";
  layer.setAttribute("aria-hidden", "true");
  const ctx = layer.getContext("2d");
  const dots = ctx ? particles(style, light, font) : [];
  const colors = [...SPARKS[style], BOOT_ART[style][light ? "light" : "dark"][2]];
  splash.appendChild(layer);
  function draw(t: number, view: IntroFrame, target: Word | null) {
    const { width, height, scale } = view;
    const travel = target ? ease(0.36, 0.936, t) : 0;
    const angle = travel === 1 ? 0 : Math.sin(travel * Math.PI);
    const x = mix(width / 2, target ? target.left + target.width / 2 : width / 2, travel);
    const y =
      mix(height / 2, target ? target.top + target.height / 2 : height / 2, travel) -
      angle * height * 0.072;
    const span = mix(scale * 0.91, (target?.width ?? 432) / 432, travel);
    if (ctx) {
      const ratio = Math.min(view.dpr, 2048 / Math.max(width, height));
      const w = Math.max(1, Math.round(width * ratio));
      const h = Math.max(1, Math.round(height * ratio));
      if (layer.width !== w || layer.height !== h) {
        layer.width = w;
        layer.height = h;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      }
      ctx.clearRect(0, 0, width, height);
      const fade = 1 - smooth(target ? 0.65 : 0.72, target ? 0.798 : 0.988, t);
      if (fade > 0) {
        for (let i = 0; i < dots.length; i++) {
          const dot = dots[i]!;
          const age = t - dot.delay;
          if (age <= 0) continue;
          const spread = smooth(0, 0.23, age) * (1 - smooth(0.25, 0.535, age));
          const form = ease(0.135, 0.525, age);
          const lift = spread * scale;
          const px =
            mix(width / 2 + dot.start.x * scale, x + dot.end.x * span, form) + dot.dx * lift;
          const py =
            mix(height / 2 + dot.start.y * scale, y + dot.end.y * span, form) +
            (dot.dy + dot.lift * form - 15) * lift;
          const size = Math.max(0.75, (dot.size + form * 0.95) * mix(scale, span, form));
          const alpha = fade * smooth(0, 0.077, age) * (0.98 - 0.25 * spread);
          const color = colors[dot.hue < 3 && form < 0.94 ? dot.hue : 3]!;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = color;
          if (i % 13 === 0 && spread > 0.05 && style !== "pixel") {
            drawFourPointStar(ctx, px, py, size * (1 + 1.5 * spread), color, alpha);
          } else if (style === "pixel") {
            ctx.fillRect(px - size / 2, py - size / 2, size, size);
          } else {
            ctx.beginPath();
            ctx.arc(px, py, size * 0.55, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }
    return { x, y, span };
  }
  return { draw, dispose: () => layer.remove() };
}
