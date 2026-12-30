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
  readonly begin: number;
  readonly end: number;
}

export interface SignatureStroke {
  readonly begin: number;
  readonly end: number;
  readonly length: number;
  readonly points: ReadonlyArray<SampledPoint>;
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
    begin: 0.012,
    end: 0.11,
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
    begin: 0.094,
    end: 0.21,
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
    begin: 0.188,
    end: 0.517,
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
    begin: 0.505,
    end: 0.555,
  },
];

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

function sampleStroke(segments: ReadonlyArray<CubicSeg>, stepPx = 2.7): SampledPoint[] {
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
    const pressure = 0.72 + 0.68 * Math.max(0, Math.min(1, (pt.ty + 0.16) * 0.92));
    pt.hw = Math.max(1.2, base * (0.28 + 0.72 * taper)) * pressure;
  }
  return raw;
}

let cachedSignature: readonly SignatureStroke[] | undefined;

/** 沿原签名的弧长连续落笔，单独绘制 i 的折光星芒。 */
export function getPrismuxSignatureGeometry(): readonly SignatureStroke[] {
  return (cachedSignature ??= SIGNATURE_SPECS.map(({ segs, begin, end }) => {
    const points = sampleStroke(segs);
    return { points, length: points.at(-1)!.s, begin, end };
  }));
}
