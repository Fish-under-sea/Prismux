import type { BootSplashStyle } from "@prismux/protocol";
import { getPrismuxSignatureGeometry, type SignatureStroke } from "./signatureGeometry";

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Fill = string | CanvasGradient;
type Stops = (number | string)[];
interface Scene {
  g: Context;
  light: boolean;
  ink: string;
}

export const BOOT_ART = {
  weave: {
    drawMs: 1340,
    end: 0.68,
    key: 0.612,
    dark: ["#0b0a14", "#171427", "#f6f2ff"],
    light: ["#f1eff9", "#fdfcfe", "#211933"],
    paint: weaveScene,
  },
  ink: {
    drawMs: 1400,
    end: 0.765,
    key: 0.626,
    dark: ["#080c14", "#101927", "#f3f7fc"],
    light: ["#f3f1ec", "#fffefa", "#191d28"],
    paint: inkScene,
  },
  pixel: {
    drawMs: 1040,
    end: 0.705,
    key: 0.632,
    dark: ["#060e10", "#0d1c1c", "#e6fff6"],
    light: ["#f0f5f1", "#fbfdfa", "#173e38"],
    paint: cursorScene,
  },
} as const satisfies Record<
  BootSplashStyle,
  {
    drawMs: number;
    end: number;
    key: number;
    dark: readonly string[];
    light: readonly string[];
    paint: (scene: Scene, progress: number) => void;
  }
>;

const { min, max, round, abs, sin, cos, PI, hypot } = Math;
export const clamp = (t: number, a = 0, b = 1) => max(a, min(b, t));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const norm = (a: number, b: number, t: number) => clamp((t - a) / (b - a));
export function smooth(a: number, b: number, x: number) {
  const p = norm(a, b, x);
  return p * p * (3 - 2 * p);
}
const out = (t: number) => 1 - (1 - clamp(t)) ** 3;
export function ease(a: number, b: number, t: number) {
  const p = norm(a, b, t);
  return p * p * p * (10 + p * (-15 + p * 6));
}
const pulse = (t: number, a: number, b: number, c: number, d: number) =>
  smooth(a, b, t) * (1 - smooth(c, d, t));

function rounded(
  g: Context,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  fill: string,
) {
  g.beginPath();
  g.roundRect(x, y, w, h, radius);
  g.fillStyle = fill;
  g.fill();
}

function colorStops(g: CanvasGradient, pairs: Stops) {
  for (let i = 0; i < pairs.length; i += 2) g.addColorStop(Number(pairs[i]), String(pairs[i + 1]));
  return g;
}

const across = (g: Context, x1: number, x2: number, ...pairs: Stops) =>
  colorStops(g.createLinearGradient(x1, 0, x2, 0), pairs);

function veil(g: Context, alpha: number, fn: () => void) {
  if (alpha <= 0.0005) return;
  g.save();
  g.globalAlpha *= clamp(alpha);
  fn();
  g.restore();
}

function glow(g: Context, x: number, y: number, rx: number, ry: number, color: string, a = 1) {
  if (rx <= 0 || ry <= 0 || a < 0.001) return;
  g.save();
  g.translate(x, y);
  g.scale(rx, ry);
  g.globalAlpha *= clamp(a);
  const grad = colorStops(g.createRadialGradient(0, 0, 0, 0, 0, 1), [
    0,
    color,
    0.24,
    color + "ab",
    0.53,
    color + "3d",
    0.82,
    color + "09",
    1,
    color + "00",
  ]);
  g.fillStyle = grad;
  g.fillRect(-1, -1, 2, 2);
  g.restore();
}

function gleam(g: Context, x: number, y: number, size: number, color: string, a = 1, tilt = 0.22) {
  if (size < 0.1 || a < 0.001) return;
  veil(g, a, () => {
    g.translate(x, y);
    g.rotate(tilt);
    glow(g, 0, 0, size * 1.6, size * 1.6, color, 0.24);
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(0, -size);
    for (let i = 0; i < 4; i++) {
      g.quadraticCurveTo(size * 0.061, -size * 0.061, size, 0);
      g.rotate(PI / 2);
    }
    g.closePath();
    g.fill();
  });
}
// 纹理只在尺寸或主题变化时绘制，播放时仅更新中央的小画布。
function grainTile(doc: Document) {
  const canvas = doc.createElement("canvas");
  canvas.width = canvas.height = 192;
  const g = canvas.getContext("2d");
  if (!g) return null;
  const b = g.createImageData(192, 192);
  let seed = 1513;
  function r() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  for (let i = 0; i < b.data.length; i += 4) {
    const v = round((r() + r() + r()) * 85);
    b.data[i] = b.data[i + 1] = b.data[i + 2] = v;
    b.data[i + 3] = 255;
  }
  g.putImageData(b, 0, 0);
  return canvas;
}

export function paintBootBackdrop(
  b: CanvasRenderingContext2D,
  style: BootSplashStyle,
  light: boolean,
) {
  const { width: w, height: h } = b.canvas;
  const [base, well] = BOOT_ART[style][light ? "light" : "dark"];
  b.save();
  b.fillStyle = base;
  b.fillRect(0, 0, w, h);
  glow(b, w * 0.5, h * 0.484, max(w * 0.61, h * 0.6), max(h * 0.75, w * 0.26), well, 0.78);
  if (style === "ink") {
    glow(b, w * 0.417, h * 0.505, w * 0.26, h * 0.34, light ? "#d5e5f5" : "#1a2d4b", 0.18);
    glow(
      b,
      w * 0.587,
      h * 0.5,
      w * 0.27,
      h * 0.29,
      light ? "#ffddbe" : "#2a223d",
      light ? 0.127 : 0.15,
    );
  }
  const grain = grainTile(b.canvas.ownerDocument);
  const pattern = grain && b.createPattern(grain, "repeat");
  if (pattern) {
    b.globalAlpha = light ? 0.036 : 0.024;
    b.globalCompositeOperation = light ? "multiply" : "source-over";
    b.fillStyle = pattern;
    b.fillRect(0, 0, w, h);
  }
  b.restore();
}

// 05 仅包含动画中的六个几何字形，末尾的 x 由光带绘制。
const letters: ReadonlyArray<readonly [number, string]> = [
  [
    0,
    "M0 0H30C49 0 60 10 60 27C60 44 49 54 30 54H14V80H0ZM14 12V42H29C40 42 46 37 46 27S40 12 29 12Z",
  ],
  [68, "M0 22H13V33C16 24 23 20 34 21V34C19 32 13 40 13 52V80H0Z"],
  [110, "M0 22H13V80H0ZM-1 5.5A7.5 7.5 0 1 1 14 5.5A7.5 7.5 0 1 1-1 5.5Z"],
  [
    132,
    "M46 34L35 38C33 33 29 31 23 31C17 31 13.5 34 13.5 37.5C13.5 42 18 43.5 26 45C41 48 48 52 48 63C48 74 38.4 81.4 24 81.4C10 81.4 1 75 0 65.2L11.7 62.7C13 68 17 71.2 24.5 71.2C31 71.2 35.1 68.3 35.1 64C35.1 59.4 31 57.8 21 55.9C7.8 53.4 .9 48.4 .9 38.4C.9 27.5 10 20.6 23.7 20.6Q41.6 20.6 46 34Z",
  ],
  [
    190,
    "M0 22H13V30C16.4 24.2 22.1 20.6 30.4 20.6Q43 20.6 47.5 31C51.1 24 58 20.6 66.4 20.6C79.2 20.6 86 28.5 86 42V80H73V44.2C73 36.8 69.4 32.5 62.5 32.5C54.4 32.5 49.5 38.3 49.5 47V80H36.5V44.2C36.5 36.8 32.9 32.5 26 32.5C17.8 32.5 13 38.4 13 47V80H0Z",
  ],
  [
    287,
    "M0 22H13V55C13 64 17 69.4 25 69.4C34 69.4 39 63 39 53V22H52V80H39V71.4Q33 81.4 20.3 81.4C7.7 81.4 0 73 0 58Z",
  ],
];
let wordPath: Path2D | undefined;
function word(g: Context, left: number, y: number, width: number, fill: Fill) {
  if (!wordPath) {
    wordPath = new Path2D();
    for (const [x, d] of letters) wordPath.addPath(new Path2D(d), new DOMMatrix().translate(x, 0));
  }
  const shape = new Path2D();
  shape.addPath(
    wordPath,
    new DOMMatrix()
      .translate(left, y)
      .scale(width / 403)
      .translate(0, -40),
  );
  g.fillStyle = fill;
  // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- Canvas 2D 的 fill 接收 Path2D
  g.fill(shape, "evenodd");
}

// 两条光带先交织成横向的环，张力逐步传到右侧，留下最后一个字母。
type RibbonPoint = {
  x: number;
  y: number;
  z: number;
  width: number;
  lift: number;
  dx: number;
  dy: number;
};

function weaveScene(s: Scene, t: number) {
  const { g, light, ink } = s,
    a = ease(0.283, 0.57, t),
    w = mix(165, 48, a),
    amp = mix(51, 43, a),
    cx = 179 * a;
  const typ = out((t - 0.363) / 0.21);
  const pulseA = pulse(t, 0.075, 0.186, 0.29, 0.49);
  if (typ > 0) {
    g.save();
    g.translate(-226 - 30 * (1 - typ), -3);
    const pass = mix(341, -99, typ);
    const shade = across(g, pass - 4, pass + 78, 0, ink + "00", 0.26, ink + "78", 1, ink);
    g.beginPath();
    g.rect(pass - 7, -70, 356 - pass, 148);
    g.clip();
    word(g, 0, 0, 411, shade);
    g.restore();
  }
  if (pulseA > 0) {
    glow(g, cx, 0, 247, 81, light ? "#c4b8ea" : "#7245ff", pulseA * (light ? 0.14 : 0.11));
  }
  function body(side: 1 | -1) {
    const u0 = side === 1 ? 0 : 1 - out((t - 0.017) / 0.265),
      u1 = side === 1 ? out((t - 0.012) / 0.254) : 1;
    if (u0 >= u1) return;
    const cells: RibbonPoint[] = [],
      count = 96,
      plant = a * a;
    for (let j = 0; j <= count; j++) {
      const r = mix(u0, u1, j / count),
        u = 2 * r - 1,
        b = (u * PI) / 2;
      const wobble = 0.12 * sin(t * 10.5 - 0.6) * cos(b) * (1 - a);
      const x = cx + w * mix(sin(b), u * 0.86 + 0.14 * sin(b), a);
      const y = mix(
        side * amp * sin(b * 2 + wobble),
        side * amp * (u + 0.125 * sin(b * 2) * side) + 6 - 11 * u * u,
        plant,
      );
      const z = side * 0.5 * cos(2 * b),
        twist = 1.42 * b + side * 0.54 + min(0.68, t) * 3.4 - 0.96;
      const breadth =
        mix(12.7, 9.2, a) * (0.77 + 0.33 * cos(2 * b + side * 0.7)) * (0.7 + 0.3 * cos(twist * 2));
      const width =
        breadth *
        (0.35 + 0.65 * Math.pow(max(0, sin(PI * r)), 0.54)) *
        (1 - 0.88 * a * abs(u) ** 4);
      // 一条带的各条高光线共用同一个截面，每帧只计算一次投影宽度和扭转。
      cells.push({
        x,
        y,
        z,
        width: width * (0.92 + 0.08 * cos(twist)),
        lift: sin(twist) * 0.44,
        dx: 0,
        dy: 0,
      });
    }
    for (let j = 0; j <= count; j++) {
      const p = cells[j]!,
        l = cells[max(0, j - 1)]!,
        r = cells[min(count, j + 1)]!,
        dx = r.x - l.x,
        dy = r.y - l.y,
        len = hypot(dx, dy) || 1;
      p.dx = (-dy / len) * p.width;
      p.dy = (dx / len) * p.width;
    }
    const trace = (p: RibbonPoint, d: number, start = false) => {
      const f = 1 + (p.z + p.lift * d) * 0.038;
      const x = cx + (p.x - cx + p.dx * d) * f;
      const y = p.y * f + p.dy * d;
      if (start) g.moveTo(x, y);
      else g.lineTo(x, y);
    };
    const strip = (v1: number, v2: number, fill: Fill) => {
      g.beginPath();
      trace(cells[0]!, v1, true);
      for (let j = 1; j <= count; j++) trace(cells[j]!, v1);
      for (let j = count; j >= 0; j--) trace(cells[j]!, v2);
      g.closePath();
      g.fillStyle = fill;
      g.fill();
    };
    const sweep = (...stops: Stops) => across(g, cx - w * 1.02, cx + w * 1.02, ...stops);
    const gradient =
      side === 1
        ? light
          ? sweep(
              0,
              "#5c48cc",
              0.18,
              "#8171c7",
              0.39,
              "#ce68b5",
              0.65,
              "#7b52d6",
              0.92,
              "#3375c9",
              1,
              "#77c8fa",
            )
          : sweep(
              0,
              "#7762e5",
              0.17,
              "#bb9dff",
              0.42,
              "#ffb9d3",
              0.54,
              "#b28bf9",
              0.725,
              "#8954ea",
              0.95,
              "#83abff",
              1,
              "#91dfff",
            )
        : light
          ? sweep(
              0,
              "#2675b2",
              0.24,
              "#3b51b3",
              0.47,
              "#145399",
              0.66,
              "#6553c1",
              0.89,
              "#bc5298",
              1,
              "#e38f77",
            )
          : sweep(
              0,
              "#87bcfa",
              0.22,
              "#8df7ff",
              0.45,
              "#5594e7",
              0.54,
              "#4653bb",
              0.75,
              "#996de1",
              0.92,
              "#f8aed8",
              1,
              "#f8d6ae",
            );
    const under = side === -1;
    const gleaming = sweep(
      0,
      "#ffffff33",
      0.18,
      "#ffffffb0",
      0.3,
      "#ffffff02",
      0.49,
      "#ffffff65",
      0.6,
      "#ffffff12",
      0.84,
      "#ffffffaf",
      1,
      "#ffffff33",
    );
    strip(-1, 1, gradient);
    strip(-0.98, 0.07, gleaming);
    strip(0.55, 1, sweep(0, "#11143c04", 0.2, "#24247065", 0.62, "#18093f6c", 1, "#39217a15"));
    strip(-1, -0.89, light ? "#ffffff86" : "#f6faffd4");
    strip(0.94, 1, "#9fa6ff98");
    for (let j = -10; j <= 10; j += 2) {
      const v = j / 10;
      g.beginPath();
      trace(cells[0]!, v, true);
      for (let k = 1; k <= count; k++) trace(cells[k]!, v);
      g.lineWidth = j % 4 ? 0.38 : 0.62;
      g.strokeStyle = j % 3 ? "#f6edff5a" : "#27172765";
      g.stroke();
    }
    if (under)
      strip(
        -1,
        1,
        sweep(
          0,
          "#14103b00",
          0.42,
          "#14103b00",
          0.49,
          "#1309289c",
          0.59,
          "#14103b00",
          1,
          "#14103b00",
        ),
      );
    const edge = side === 1 ? cells.at(-1)! : cells[0]!;
    const tip = pulse(t, 0.014, 0.12, 0.196, 0.303);
    glow(g, edge.x, edge.y, 28, 27, side === 1 ? "#a8abff" : "#f09cdd", tip * 0.55);
    gleam(g, edge.x, edge.y, 10, light ? "#805bcf" : "#fffaff", tip, 0.15);
  }
  veil(g, smooth(0.01, 0.075, t), () => {
    body(-1);
    body(1);
  });
}
// 写完的笔画会参与多次折光和描边，避免每帧重新构造整段路径。
const completedStrokes = new WeakMap<SignatureStroke, Path2D>();
function drawRibbon(
  g: Context,
  stroke: SignatureStroke,
  phase: number,
  style: Fill,
  weight = 1,
  startPhase = 0,
) {
  if (phase <= startPhase) return null;
  const complete = phase === 1 && startPhase === 0 && weight === 1;
  const cached = complete ? completedStrokes.get(stroke) : undefined;
  if (cached) {
    g.fillStyle = style;
    g.fill(cached);
    return null;
  }
  const { points, length } = stroke,
    at = length * phase,
    from = length * startPhase;
  let first = 0;
  while (first + 1 < points.length - 1 && points[first + 1]!.s < from) first++;
  let end = first + 1;
  while (end < points.length - 1 && points[end]!.s < at) end++;
  const p = points[end - 1]!,
    q = points[end]!,
    k = clamp((at - p.s) / (q.s - p.s || 1));
  const tip = {
    x: mix(p.x, q.x, k),
    y: mix(p.y, q.y, k),
    tx: q.tx,
    ty: q.ty,
    hw: mix(p.hw, q.hw, k),
  };
  const path = new Path2D(),
    pt = points[first]!;
  path.moveTo(pt.x - pt.ty * pt.hw * weight, pt.y + pt.tx * pt.hw * weight);
  for (let i = first + 1; i < end; i++) {
    const b = points[i]!;
    path.lineTo(b.x - b.ty * b.hw * weight, b.y + b.tx * b.hw * weight);
  }
  const { x, y, tx, ty } = tip,
    r = tip.hw * weight;
  path.lineTo(x - ty * r, y + tx * r);
  path.quadraticCurveTo(x + tx * r, y + ty * r, x + ty * r, y - tx * r);
  for (let i = end - 1; i >= first; i--) {
    const b = points[i]!;
    path.lineTo(b.x + b.ty * b.hw * weight, b.y - b.tx * b.hw * weight);
  }
  path.closePath();
  if (complete) completedStrokes.set(stroke, path);
  g.fillStyle = style;
  // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- Canvas 2D 的 fill 接收 Path2D
  g.fill(path);
  return tip;
}
function inkScene(s: Scene, t: number) {
  const signature = getPrismuxSignatureGeometry();
  const { g, ink, light } = s;
  const dotP = smooth(0.523, 0.586, t),
    ping = pulse(t, 0.52, 0.576, 0.604, 0.75),
    tail = pulse(t, 0.552, 0.604, 0.633, 0.765);
  const drift = 1 + 0.03 * (1 - out(t / 0.65));
  g.save();
  g.scale(0.361 * drift, 0.361 * drift);
  g.translate(-763, -276);
  const x0 = 572,
    y0 = 191;
  const col = light ? "#3267c5" : "#99d5ff",
    peach = light ? "#d88259" : "#fbcba2",
    lilac = light ? "#8565d3" : "#b197ff";
  const pearl = across(
    g,
    91,
    1444,
    0,
    ink,
    0.13,
    light ? "#192c49" : "#eefaff",
    0.32,
    ink,
    0.51,
    light ? "#222533" : "#f5f5ff",
    0.82,
    light ? "#273044" : "#f2f7ff",
    1,
    ink,
  );
  const sheen = mix(-170, 1740, smooth(0.5, 0.728, t));
  const glint = across(
    g,
    sheen - 226,
    sheen + 212,
    0,
    ink + "00",
    0.2,
    lilac + "a9",
    0.35,
    col,
    0.54,
    light ? "#385578" : "#ffffff",
    0.69,
    peach + "da",
    1,
    ink + "00",
  );
  const at: number[] = [];
  for (let i = 0; i < signature.length; i++) {
    const r = signature[i]!,
      z = norm(r.begin, r.end, t),
      v = i === 2 ? mix(z, smooth(0, 1, z), 0.21) : mix(z, smooth(0, 1, z), 0.46);
    at.push(v);
    if (v > 0 && v < 1) {
      const p = pulse(v, 0, 0.12, 0.74, 1);
      veil(g, p * 0.84, () => {
        g.translate(-3.1, 2.5);
        drawRibbon(g, r, v, lilac, 1.06, max(0, v - 0.18));
      });
      veil(g, p * 0.64, () => {
        g.translate(3.4, -1.9);
        drawRibbon(g, r, v, peach, 1.13, max(0, v - 0.128));
      });
    }
    const tip = drawRibbon(g, r, v, pearl);
    if (v > 0 && v < 1 && tip) {
      const a = pulse(v, 0, 0.12, 0.86, 1);
      glow(g, tip.x, tip.y, 79, 79, col, a * (light ? 0.25 : 0.5));
      glow(g, tip.x, tip.y, 26, 26, light ? "#579bff" : "#d0f8ff", a * 0.69);
      gleam(g, tip.x, tip.y, 16 + 6 * abs(tip.ty), light ? "#5275bb" : "#ffffff", a, 0.22);
    }
  }
  if (dotP > 0.002) {
    if (ping > 0.002) {
      for (let i = 0; i < signature.length; i++) drawRibbon(g, signature[i]!, at[i]!, glint);
      veil(g, ping, () => {
        g.translate(x0, y0);
        g.rotate(-0.105);
        glow(g, 0, 0, 156, 112, col, light ? 0.24 : 0.46);
        glow(g, 46, 0, 380, 13, col, light ? 0.13 : 0.22);
        const length = 320 * tail;
        if (length > 1) {
          for (const side of [-1, 1]) {
            g.save();
            g.scale(side, 1);
            for (let i = -1; i <= 1; i++) {
              const c = i < 0 ? lilac : i > 0 ? peach : col;
              g.fillStyle = across(g, 0, length, 0, c + "ea", 0.46, c + "52", 1, c + "00");
              g.beginPath();
              g.moveTo(1, i * 1.4);
              g.lineTo(length, i * tail * 15);
              g.lineTo(0, i * 1.4 + 1.45);
              g.fill();
            }
            g.restore();
          }
        }
      });
    }
    g.translate(x0 + 8 * (1 - dotP), y0 - 40 * (1 - dotP));
    g.rotate(0.28 + 0.45 * (1 - dotP));
    const sz = dotP * (12 + 8 * ping);
    g.fillStyle = colorStops(g.createLinearGradient(-sz, -sz, sz, sz), [
      0,
      peach,
      0.35,
      light ? "#29639d" : "#fcfcff",
      0.62,
      col,
      1,
      lilac,
    ]);
    g.beginPath();
    g.moveTo(0, -sz * 1.2);
    for (let i = 0; i < 4; i++) {
      g.quadraticCurveTo(sz * 0.25, -sz * 0.25, sz * 1.2, 0);
      g.rotate(PI / 2);
    }
    g.fill();
    gleam(g, 0, 0, 36 * ping, light ? "#2f68c2" : "#ffffff", ping * 0.86, 0);
  }
  g.restore();
}

// 点阵按字母轮廓绘制，光标每推进一列只点亮相应像素。
const matrixGlyphs = [
  [
    "11111100",
    "11111110",
    "11000111",
    "11000011",
    "11000011",
    "11000111",
    "11111110",
    "11111000",
    "11000000",
    "11000000",
    "11000000",
    "11000000",
  ],
  [
    "000000",
    "000000",
    "000000",
    "000000",
    "110111",
    "111111",
    "111000",
    "110000",
    "110000",
    "110000",
    "110000",
    "110000",
  ],
  ["0110", "0110", "0000", "0000", "1110", "1110", "0110", "0110", "0110", "0110", "0111", "0111"],
  [
    "0000000",
    "0000000",
    "0000000",
    "0000000",
    "0111111",
    "1111111",
    "1100000",
    "1111110",
    "0111111",
    "0000011",
    "1111111",
    "1111110",
  ],
  [
    "00000000000",
    "00000000000",
    "00000000000",
    "00000000000",
    "11011001110",
    "11111111111",
    "11101110111",
    "11000110011",
    "11000110011",
    "11000110011",
    "11000110011",
    "11000110011",
  ],
  [
    "0000000",
    "0000000",
    "0000000",
    "0000000",
    "1100011",
    "1100011",
    "1100011",
    "1100011",
    "1100011",
    "1100111",
    "1111111",
    "0111011",
  ],
  [
    "00000000",
    "00000000",
    "00000000",
    "00000000",
    "11000011",
    "11100111",
    "01111110",
    "00111100",
    "00111100",
    "01111110",
    "11100111",
    "11000011",
  ],
];
const pixels: [number, number, number][] = [],
  pitch = 8;
let columns = 0;
for (const glyph of matrixGlyphs) {
  for (let y = 0; y < glyph.length; y++) {
    const row = glyph[y]!;
    for (let j = 0; j < row.length; j++)
      if (row[j] === "1")
        pixels.push([j + columns, y, ((j * 37 + y * 7 + columns * 17) % 11) / 11]);
  }
  columns += glyph[0]!.length + 1;
}
function cursorScene(s: Scene, t: number) {
  const { g, ink, light } = s,
    hot = light ? "#098365" : "#55f5c3",
    blue = light ? "#2092a9" : "#94dfff";
  const left = -(columns + 3) * 0.5 * pitch,
    trigger = ease(0.091, 0.551, t),
    open = ease(0.01, 0.121, t);
  const boundary = trigger * (columns + 4) - 0.5,
    x = left + min(boundary, columns + 1.5) * pitch;
  const floorY = 48;
  const ramp = pulse(t, 0.02, 0.127, 0.46, 0.664),
    cast = pulse(t, 0.05, 0.105, 0.497, 0.64);
  if (ramp > 0)
    veil(g, ramp, () => {
      const alpha = g.globalAlpha;
      g.fillStyle = light ? "#24736b" : "#7ff8de";
      for (let i = max(-6, Math.floor(boundary - 28)); i < min(columns + 11, boundary + 28); i++)
        for (let r = -4; r < 16; r++) {
          const d = clamp(1 - abs(i - boundary) / 28) * smooth(-5, 0, r) * (1 - smooth(11, 16, r));
          if (d > 0.035) {
            g.globalAlpha = (alpha * (65 * d + 4)) / 255;
            g.fillRect(left + i * pitch - 0.8, (r - 5.5) * pitch - 0.8, 1.6, 1.6);
          }
        }
    });
  glow(g, x, -2, 75, 97, hot, cast * (light ? 0.08 : 0.14));
  const prior = g.globalAlpha;
  const settle = 1 - smooth(0.53, 0.641, t);
  for (const [j, row, jitter] of pixels) {
    const v = boundary - j;
    if (v < -1.5) continue;
    const appear = smooth(-1.2 + jitter * 0.5, 1.8 + jitter * 1.5, v),
      forming = 1 - appear;
    const px = left + j * pitch + forming * 4,
      py = (row - 5.5) * pitch + forming * (jitter - 0.5) * 24;
    const size = 6.66 * (0.64 + 0.36 * appear);
    const color = v < 1.3 ? blue : v < 3 + jitter * 5 && settle > 0.08 ? hot : ink;
    g.globalAlpha = prior * clamp(0.22 + appear * 0.78);
    rounded(g, px - size / 2, py - size / 2, size, size, 1, color);
  }
  g.globalAlpha = prior;
  const closing = ease(0.535, 0.62, t),
    height = (1 - closing) * 90 + 8,
    width = mix(5.3, 29, closing);
  const y = mix(0, floorY - 4, closing);
  const blink = 1 - 0.65 * pulse(t, 0.617, 0.643, 0.673, 0.702);
  veil(g, open * blink, () => {
    glow(g, x, y, 28, 9 + height * 0.62, hot, light ? 0.12 : 0.27);
    rounded(g, x - width / 2, y - height / 2, width, height, 1.3, hot);
  });
}

/** 只绘制样式本身，展示完成后由字标交接层接管。 */
export function paintBootArt(g: Context, style: BootSplashStyle, light: boolean, progress: number) {
  const theme = BOOT_ART[style];
  const ink = theme[light ? "light" : "dark"][2];
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, g.canvas.width, g.canvas.height);
  g.translate(g.canvas.width / 2, g.canvas.height / 2);
  g.scale(g.canvas.width / 620, g.canvas.height / 260);
  theme.paint({ g, light, ink }, progress);
}
