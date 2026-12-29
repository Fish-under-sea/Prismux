export const PRISMUX_SIGNATURE_WRITE_DURATION_SEC = 1.35;
type Vec2 = readonly [number, number];
type CubicSeg = readonly [Vec2, Vec2, Vec2, Vec2];

interface SampledPoint {
  x: number;
  y: number;
  tx: number;
  ty: number;
  s: number;
  hw: number;
}

interface StrokeSpec {
  readonly segs: ReadonlyArray<CubicSeg>;
  readonly start: number;
  readonly dur: number;
  readonly slices: number;
}

export interface SignatureFrame {
  readonly at: number;
  readonly d: string;
}

export interface SignatureGeometry {
  readonly w: number;
  readonly h: number;
  readonly end: number;
  readonly frames: ReadonlyArray<SignatureFrame>;
}
const SIGNATURE_SPECS: ReadonlyArray<StrokeSpec> = [
  {
    segs: [
      [
        [205, 138],
        [192, 200],
        [164, 305],
        [134, 392],
      ],
      [
        [134, 392],
        [118, 434],
        [86, 444],
        [72, 422],
      ],
    ],
    start: 0.0,
    dur: 0.34,
    slices: 12,
  },
  {
    segs: [
      [
        [108, 198],
        [148, 136],
        [240, 102],
        [326, 114],
      ],
      [
        [326, 114],
        [398, 124],
        [412, 198],
        [348, 250],
      ],
      [
        [348, 250],
        [292, 294],
        [202, 292],
        [164, 272],
      ],
    ],
    start: 0.38,
    dur: 0.44,
    slices: 16,
  },
  {
    segs: [
      [
        [305, 360],
        [346, 330],
        [386, 278],
        [404, 252],
      ],
      [
        [404, 252],
        [418, 258],
        [434, 260],
        [450, 256],
      ],
      [
        [450, 256],
        [442, 304],
        [438, 354],
        [452, 376],
      ],
      [
        [452, 376],
        [464, 392],
        [488, 368],
        [516, 326],
      ],
      [
        [516, 326],
        [534, 298],
        [546, 274],
        [554, 256],
      ],
      [
        [554, 256],
        [544, 306],
        [538, 356],
        [552, 378],
      ],
      [
        [552, 378],
        [566, 392],
        [596, 364],
        [628, 314],
      ],
      [
        [628, 314],
        [648, 282],
        [662, 256],
        [670, 244],
      ],
      [
        [670, 244],
        [692, 274],
        [708, 324],
        [684, 366],
      ],
      [
        [684, 366],
        [662, 394],
        [620, 392],
        [608, 366],
      ],
      [
        [608, 366],
        [642, 356],
        [698, 344],
        [744, 302],
      ],
      [
        [744, 302],
        [766, 280],
        [782, 254],
        [790, 248],
      ],
      [
        [790, 248],
        [782, 298],
        [774, 348],
        [774, 378],
      ],
      [
        [774, 378],
        [792, 316],
        [826, 254],
        [858, 252],
      ],
      [
        [858, 252],
        [872, 252],
        [856, 320],
        [848, 378],
      ],
      [
        [848, 378],
        [868, 314],
        [904, 252],
        [936, 252],
      ],
      [
        [936, 252],
        [952, 254],
        [934, 324],
        [938, 372],
      ],
      [
        [938, 372],
        [944, 390],
        [974, 374],
        [1006, 322],
      ],
      [
        [1006, 322],
        [1024, 292],
        [1036, 266],
        [1042, 254],
      ],
      [
        [1042, 254],
        [1030, 314],
        [1028, 368],
        [1046, 384],
      ],
      [
        [1046, 384],
        [1068, 396],
        [1106, 344],
        [1132, 256],
      ],
      [
        [1132, 256],
        [1120, 318],
        [1118, 366],
        [1136, 382],
      ],
      [
        [1136, 382],
        [1156, 394],
        [1188, 356],
        [1214, 308],
      ],
      [
        [1214, 308],
        [1234, 272],
        [1252, 254],
        [1268, 256],
      ],
      [
        [1268, 256],
        [1292, 262],
        [1316, 346],
        [1346, 378],
      ],
      [
        [1346, 378],
        [1372, 398],
        [1422, 358],
        [1468, 298],
      ],
    ],
    start: 0.88,
    dur: 1.42,
    slices: 54,
  },
  {
    segs: [
      [
        [1378, 254],
        [1328, 302],
        [1274, 358],
        [1222, 412],
      ],
    ],
    start: 2.38,
    dur: 0.18,
    slices: 8,
  },
  {
    segs: [
      [
        [566, 178],
        [574, 186],
        [580, 198],
        [574, 210],
      ],
    ],
    start: 2.62,
    dur: 0.13,
    slices: 4,
  },
];

// 依次对应 P, r, i, s, m, u, x 在 viewBox (1520×560) 内的归一化起飞锚点
let cachedSignatureGeometry: SignatureGeometry | null = null;
function evalCubic(p0: Vec2, c1: Vec2, c2: Vec2, p1: Vec2, t: number): SampledPoint {
  const u = 1 - t;
  const x = u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p1[0];
  const y = u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p1[1];
  const dx =
    3 * u * u * (c1[0] - p0[0]) + 6 * u * t * (c2[0] - c1[0]) + 3 * t * t * (p1[0] - c2[0]);
  const dy =
    3 * u * u * (c1[1] - p0[1]) + 6 * u * t * (c2[1] - c1[1]) + 3 * t * t * (p1[1] - c2[1]);
  const len = Math.hypot(dx, dy) || 1;
  return { x, y, tx: dx / len, ty: dy / len, s: 0, hw: 2 };
}

function sampleStroke(segments: ReadonlyArray<CubicSeg>, stepPx = 4): SampledPoint[] {
  const raw: SampledPoint[] = [];
  for (const [p0, c1, c2, p1] of segments) {
    const approxLen =
      Math.hypot(c1[0] - p0[0], c1[1] - p0[1]) +
      Math.hypot(c2[0] - c1[0], c2[1] - c1[1]) +
      Math.hypot(p1[0] - c2[0], p1[1] - c2[1]);
    const steps = Math.max(10, Math.ceil(approxLen / stepPx));
    for (let i = 0; i <= steps; i++) {
      if (i === 0 && raw.length > 0) continue;
      raw.push(evalCubic(p0, c1, c2, p1, i / steps));
    }
  }
  let acc = 0;
  if (raw.length > 0) {
    raw[0]!.s = 0;
  }
  for (let i = 1; i < raw.length; i++) {
    const cur = raw[i]!;
    const prev = raw[i - 1]!;
    acc += Math.hypot(cur.x - prev.x, cur.y - prev.y);
    cur.s = acc;
  }
  const total = acc || 1;
  const ax = Math.cos(-0.62);
  const ay = Math.sin(-0.62);
  for (const pt of raw) {
    const down = Math.max(0, Math.min(1, (pt.ty + 0.35) / 1.35));
    const nibCross = Math.abs(pt.tx * ay - pt.ty * ax);
    const taper = Math.pow(Math.min(1, pt.s / 16, (total - pt.s) / 22), 0.65);
    const base = 2.6 + 5.2 * (0.65 * down + 0.35 * nibCross);
    pt.hw = Math.max(1.2, base * (0.28 + 0.72 * taper));
  }
  return raw;
}

function buildRibbonPath(
  pts: ReadonlyArray<SampledPoint>,
  startIdx: number,
  endIdx: number,
): string {
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  for (let i = startIdx; i <= endIdx; i++) {
    const p = pts[i]!;
    left.push([p.x + -p.ty * p.hw, p.y + p.tx * p.hw]);
    right.push([p.x - -p.ty * p.hw, p.y - p.tx * p.hw]);
  }
  if (left.length < 2) return "";
  const fmt = (p: Vec2) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`;
  let d = `M${fmt(left[0]!)}`;
  for (let i = 1; i < left.length; i++) {
    d += `L${fmt(left[i]!)}`;
  }
  const lastP = pts[endIdx]!;
  const firstP = pts[startIdx]!;
  d += `Q${(lastP.x + lastP.tx * lastP.hw * 0.7).toFixed(1)} ${(lastP.y + lastP.ty * lastP.hw * 0.7).toFixed(1)} ${fmt(right[right.length - 1]!)}`;
  for (let i = right.length - 2; i >= 0; i--) {
    d += `L${fmt(right[i]!)}`;
  }
  d += `Q${(firstP.x - firstP.tx * firstP.hw * 0.7).toFixed(1)} ${(firstP.y - firstP.ty * firstP.hw * 0.7).toFixed(1)} ${fmt(left[0]!)}Z`;
  return d;
}

/**
 * 构建并缓存 `Prismux` 94 帧可变笔锋丝带签名几何数据。
 */
export function getPrismuxSignatureGeometry(): SignatureGeometry {
  if (cachedSignatureGeometry) {
    return cachedSignatureGeometry;
  }
  const frames: SignatureFrame[] = [];
  for (const spec of SIGNATURE_SPECS) {
    const pts = sampleStroke(spec.segs, 4);
    for (let k = 0; k < spec.slices; k++) {
      const i0 = Math.max(0, Math.floor((k / spec.slices) * (pts.length - 1)) - 1);
      const i1 = Math.min(pts.length - 1, Math.ceil(((k + 1) / spec.slices) * (pts.length - 1)));
      if (i1 > i0) {
        frames.push({
          at: Number((spec.start + (k / spec.slices) * spec.dur).toFixed(3)),
          d: buildRibbonPath(pts, i0, i1),
        });
      }
    }
  }
  cachedSignatureGeometry = { w: 1520, h: 560, end: 2.75, frames };
  return cachedSignatureGeometry;
}

/** 冷启动、预览和烟雾交接共用同一组轨迹与 SVG 笔画。 */
export function prepareSignaturePaths(svgEl: SVGSVGElement, reducedMotion: boolean) {
  const doc = svgEl.ownerDocument ?? document;
  const sigGeometry = getPrismuxSignatureGeometry();
  svgEl.setAttribute("viewBox", `0 0 ${sigGeometry.w} ${sigGeometry.h}`);

  let pathEls = Array.from(svgEl.querySelectorAll<SVGPathElement>("path"));
  if (pathEls.length !== sigGeometry.frames.length) {
    svgEl.innerHTML = "";
    const frag =
      typeof doc.createDocumentFragment === "function" ? doc.createDocumentFragment() : null;
    pathEls = sigGeometry.frames.map((frame) => {
      const p = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", frame.d);
      p.style.opacity = reducedMotion ? "1" : "0";
      if (frag) {
        frag.appendChild(p);
      } else {
        svgEl.appendChild(p);
      }
      return p;
    });
    if (frag) {
      svgEl.appendChild(frag);
    }
  }

  return pathEls;
}
