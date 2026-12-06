/**
 * Per-family ambient particle streaks and 5-row aerodynamic drag-trail renderer
 * for the Prismux reasoning-effort slider.
 *
 * Adapted with MIT attribution from HanaAyane/dsh-reasoning-effort v1.0.0
 * (Copyright (c) 2026 HanaAyane, MIT).
 *
 * Note: DeepSeek dark-mode streaks intentionally stay in pure ocean/ice blue
 * (zero purple drift) per Prismux ui-ux-design-mandate.md §2.5.
 */

import type { ReasoningModelFamily } from "./modelThemeMeta.js";

type TrailColor = readonly [dark: string, light: string];

const FAMILY_TRAIL_COLORS: Readonly<Record<ReasoningModelFamily, readonly TrailColor[]>> = {
  // DeepSeek dark stays pure ocean/ice blue (no violet tint) per design mandate §2.5.
  deepseek: [
    ["92 168 255", "36 108 202"],
    ["154 206 255", "27 94 184"],
  ],
  openai: [
    ["183 108 255", "122 48 207"],
    ["230 165 255", "150 62 204"],
  ],
  claude: [
    ["255 143 73", "192 72 21"],
    ["255 193 116", "212 98 25"],
  ],
  gemini: [
    ["168 214 255", "100 121 202"],
    ["222 174 255", "128 84 214"],
  ],
  grok: [
    ["255 197 74", "198 130 21"],
    ["255 224 146", "157 97 10"],
  ],
  kimi: [
    ["255 218 96", "172 114 8"],
    ["255 246 196", "138 90 0"],
  ],
  glm: [
    ["74 238 140", "16 128 62"],
    ["186 255 210", "22 156 76"],
  ],
  qwen: [
    ["46 232 246", "6 122 140"],
    ["196 252 255", "8 156 176"],
  ],
  minimax: [
    ["255 118 196", "186 24 108"],
    ["255 212 240", "156 16 88"],
  ],
};

export const REASONING_DRAG_TRAIL_ROWS: readonly number[] = [0.53, 0.36, 0.73, 0.25, 0.62];

export interface ReasoningRunnerStreak {
  readonly start: number;
  readonly end: number;
  readonly y: number;
  readonly height: number;
  readonly opacity: number;
}

/** Resolve space-separated RGB channel triplet for a family's streak / glow effects. */
export function resolveReasoningEffectColor(
  family: ReasoningModelFamily,
  isDark: boolean,
  index = 0,
): string {
  const palette = FAMILY_TRAIL_COLORS[family] ?? FAMILY_TRAIL_COLORS.deepseek;
  const [dark, light] = palette[Math.abs(index) % palette.length]!;
  return isDark ? dark : light;
}

/** Paint a single tapered horizontal streak with a glowing leading tip. */
export function drawReasoningRunnerStreak(
  context: CanvasRenderingContext2D,
  family: ReasoningModelFamily,
  index: number,
  isDark: boolean,
  { start, end, y, height, opacity }: ReasoningRunnerStreak,
): void {
  const width = end - start;
  if (width <= 0 || opacity <= 0) return;
  const color = resolveReasoningEffectColor(family, isDark, index);
  const tip =
    family === "gemini"
      ? isDark
        ? "241 245 255"
        : "184 203 255"
      : family === "deepseek"
        ? isDark
          ? "235 247 255"
          : color
        : isDark
          ? "255 246 255"
          : color;
  const gradient = context.createLinearGradient(start, 0, end, 0);
  gradient.addColorStop(0, `rgb(${color} / 0)`);
  gradient.addColorStop(0.65, `rgb(${color} / ${opacity * 0.65})`);
  gradient.addColorStop(0.94, `rgb(${color} / ${opacity})`);
  gradient.addColorStop(1, `rgb(${tip} / ${opacity})`);
  context.fillStyle = gradient;
  context.fillRect(start, y, width, height);
}

/**
 * Paint 5 staggered aerodynamic speed-line streaks trailing immediately behind the
 * slider thumb while dragging, easing smoothly out over 220ms on release.
 */
export function drawReasoningDragTrail(
  context: CanvasRenderingContext2D,
  family: ReasoningModelFamily,
  isDark: boolean,
  head: number,
  height: number,
  distance: number,
  amount: number,
): void {
  if (amount <= 0 || head <= 0) return;

  const clamped = Math.max(0, Math.min(1, amount));
  const opacity = Math.sqrt(clamped);
  const length = 34 + clamped * 68;

  for (let i = 0; i < REASONING_DRAG_TRAIL_ROWS.length; i += 1) {
    const row = REASONING_DRAG_TRAIL_ROWS[i]!;
    const drift = i === 0 ? 0 : (distance * (0.85 + i * 0.14) + i * 13) % 40;
    const end = head - drift;
    if (end <= 0) continue;
    drawReasoningRunnerStreak(context, family, i, isDark, {
      start: end - length * (1 - i * 0.11),
      end,
      y: height * row,
      height: i === 0 ? 3 : 2,
      opacity: opacity * (i === 0 ? 0.98 : 0.86),
    });
  }
}

type SnowCrystalVariant = "dendrite" | "plate" | "stellar";

const SNOW_COS60 = 0.5;
const SNOW_SIN60 = Math.sqrt(3) / 2;

/**
 * Trace an authentic 6-fold hexagonal snow crystal path (exact 60° symmetry) centered at (0, 0).
 * - `dendrite`: classic fernlike stellar dendrite with hexagonal core, 2 tiers of 60° V-branches,
 *   secondary sub-prongs on large crystals, and faceted spear tips.
 * - `plate`: hexagonal star-plate crystal with inner crystal facets & branched 60° arms.
 * - `stellar`: crisp smaller 6-armed snowflake crystal with 1 clear tier of 60° V-branches.
 */
function traceHexagonalSnowArms(
  context: CanvasRenderingContext2D,
  radius: number,
  variant: SnowCrystalVariant,
): void {
  const r = Math.max(3.5, radius);
  const hasSecondary = variant !== "stellar" && r >= 8.2;
  const hasSubProngs = variant === "dendrite" && r >= 9.6;

  context.beginPath();
  for (let arm = 0; arm < 6; arm += 1) {
    const theta = (arm * Math.PI) / 3;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);

    // Helper: transform local arm coordinates (lx = lateral offset, ly = distance out along arm)
    const moveArm = (lx: number, ly: number) => {
      context.moveTo(lx * cosT + ly * sinT, lx * sinT - ly * cosT);
    };
    const lineArm = (lx: number, ly: number) => {
      context.lineTo(lx * cosT + ly * sinT, lx * sinT - ly * cosT);
    };

    // Main crystal spine from center to apex
    moveArm(0, 0);
    lineArm(0, r);

    if (variant === "stellar") {
      // Single bold pair of 60° V-branches so small crystals stay crisp & unmistakable
      const y1 = r * 0.52;
      const len1 = r * 0.36;
      const dx1 = len1 * SNOW_SIN60;
      const dy1 = len1 * SNOW_COS60;
      moveArm(0, y1);
      lineArm(-dx1, y1 + dy1);
      moveArm(0, y1);
      lineArm(dx1, y1 + dy1);
    } else {
      // Inner 60° dendrite chevron pair
      const y1 = r * 0.42;
      const len1 = r * (variant === "plate" ? 0.34 : 0.38);
      const dx1 = len1 * SNOW_SIN60;
      const dy1 = len1 * SNOW_COS60;
      moveArm(0, y1);
      lineArm(-dx1, y1 + dy1);
      moveArm(0, y1);
      lineArm(dx1, y1 + dy1);

      // Tiny secondary sub-prongs sprouting from inner branches on hero dendrites
      if (hasSubProngs) {
        const subOriginX = dx1 * 0.56;
        const subOriginY = y1 + dy1 * 0.56;
        const subLen = len1 * 0.38;
        // Outward sub-prong parallel to main arm
        moveArm(-subOriginX, subOriginY);
        lineArm(-subOriginX, subOriginY + subLen);
        moveArm(subOriginX, subOriginY);
        lineArm(subOriginX, subOriginY + subLen);
      }

      // Outer 60° dendrite chevron pair
      if (hasSecondary) {
        const y2 = r * 0.69;
        const len2 = r * 0.27;
        const dx2 = len2 * SNOW_SIN60;
        const dy2 = len2 * SNOW_COS60;
        moveArm(0, y2);
        lineArm(-dx2, y2 + dy2);
        moveArm(0, y2);
        lineArm(dx2, y2 + dy2);

        // Delicate crown fork near crystal tip
        const y3 = r * 0.85;
        const len3 = r * 0.14;
        const dx3 = len3 * SNOW_SIN60;
        const dy3 = len3 * SNOW_COS60;
        moveArm(0, y3);
        lineArm(-dx3, y3 + dy3);
        moveArm(0, y3);
        lineArm(dx3, y3 + dy3);
      }
    }
  }
}

function traceHexagonPlate(
  context: CanvasRenderingContext2D,
  hexRadius: number,
  starIndent?: number,
): void {
  context.beginPath();
  if (starIndent !== undefined) {
    // 12-vertex hexagonal star crystal plate (alternating spine peaks & 30° notches)
    for (let i = 0; i < 12; i += 1) {
      const angle = (i * Math.PI) / 6 - Math.PI / 2;
      const rr = i % 2 === 0 ? hexRadius : starIndent;
      const px = Math.cos(angle) * rr;
      const py = Math.sin(angle) * rr;
      if (i === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    }
  } else {
    for (let i = 0; i < 6; i += 1) {
      const angle = (i * Math.PI) / 3 - Math.PI / 2;
      const px = Math.cos(angle) * hexRadius;
      const py = Math.sin(angle) * hexRadius;
      if (i === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    }
  }
  context.closePath();
}

interface SnowCrystalStamp {
  readonly canvas: HTMLCanvasElement;
  readonly logicalSize: number;
}

const SNOW_STAMP_CACHE = new Map<string, SnowCrystalStamp>();
const SNOW_STAMP_DPR = 2;

function getSnowCrystalStamp(
  radius: number,
  variant: SnowCrystalVariant,
  isDark: boolean,
  normalBlend: boolean,
): SnowCrystalStamp | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return null;
  }
  const bucketRadius = Math.max(4, Math.round(radius));
  const key = `${variant}:${isDark ? "1" : "0"}:${normalBlend ? "1" : "0"}:${bucketRadius}`;
  const cached = SNOW_STAMP_CACHE.get(key);
  if (cached) return cached;

  const logicalSize = Math.ceil((bucketRadius + 4) * 2);
  const offscreen = document.createElement("canvas");
  offscreen.width = logicalSize * SNOW_STAMP_DPR;
  offscreen.height = logicalSize * SNOW_STAMP_DPR;
  const offCtx = offscreen.getContext("2d");
  if (!offCtx) return null;

  offCtx.setTransform(SNOW_STAMP_DPR, 0, 0, SNOW_STAMP_DPR, 0, 0);
  paintHexagonalSnowCrystalVector(
    offCtx,
    logicalSize * 0.5,
    logicalSize * 0.5,
    bucketRadius,
    0,
    variant,
    isDark,
    1,
    normalBlend,
  );
  const stamp: SnowCrystalStamp = { canvas: offscreen, logicalSize };
  SNOW_STAMP_CACHE.set(key, stamp);
  return stamp;
}

function paintHexagonalSnowCrystalVector(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  radius: number,
  rotationRad: number,
  variant: SnowCrystalVariant,
  isDark: boolean,
  clampedAlpha: number,
  normalBlend: boolean,
): void {
  const r = Math.max(3.8, radius);
  const coreWidth = r >= 9 ? 1.15 : r >= 6.5 ? 1.0 : 0.88;

  context.save();
  context.translate(centerX, centerY);
  context.rotate(rotationRad);
  context.lineCap = "round";
  context.lineJoin = "round";

  // Pass 1: Contrast outline / glacial silhouette (keeps every 60° branch crisp over bright tracks)
  if (normalBlend) {
    const rimRgb = isDark ? "7 28 70" : "14 116 204";
    const rimAlpha = clampedAlpha * (isDark ? 0.78 : 0.94);
    context.strokeStyle = `rgb(${rimRgb} / ${rimAlpha.toFixed(3)})`;
    context.lineWidth = coreWidth + (isDark ? 1.65 : 1.75);
    traceHexagonalSnowArms(context, r, variant);
    context.stroke();

    // Rim around central hexagonal plate
    traceHexagonPlate(context, r * (variant === "plate" ? 0.38 : 0.25));
    context.stroke();
  }

  // Pass 2: Translucent crystalline hexagonal plate fill
  if (typeof context.fill === "function" && typeof context.closePath === "function") {
    if (variant === "plate") {
      traceHexagonPlate(context, r * 0.48, r * 0.28);
      context.fillStyle = normalBlend
        ? `rgb(${isDark ? "186 234 255" : "147 215 252"} / ${(clampedAlpha * (isDark ? 0.38 : 0.56)).toFixed(3)})`
        : `rgb(${isDark ? "186 234 255" : "56 152 232"} / ${(clampedAlpha * 0.34).toFixed(3)})`;
      context.fill();
    }
    traceHexagonPlate(context, r * 0.24);
    context.fillStyle = normalBlend
      ? `rgb(${isDark ? "224 247 255" : "224 245 255"} / ${(clampedAlpha * (isDark ? 0.55 : 0.82)).toFixed(3)})`
      : `rgb(${isDark ? "224 247 255" : "32 128 216"} / ${(clampedAlpha * 0.42).toFixed(3)})`;
    context.fill();
  }

  // Pass 3: Crisp luminous snowflake arms & hexagonal crystal ring
  const veinRgb = normalBlend ? "255 255 255" : isDark ? "242 251 255" : "12 96 186";
  const veinAlpha = clampedAlpha * (normalBlend ? 0.98 : 0.9);
  context.strokeStyle = `rgb(${veinRgb} / ${veinAlpha.toFixed(3)})`;
  context.lineWidth = coreWidth;
  traceHexagonalSnowArms(context, r, variant);
  context.stroke();

  // Inner hexagonal crystal ring
  context.lineWidth = Math.max(0.75, coreWidth * 0.82);
  traceHexagonPlate(context, r * (variant === "plate" ? 0.36 : 0.24));
  context.stroke();

  // Pass 4: Crisp ice-blue inner sparkle dot in light mode / pure white frost gem in dark mode
  if (typeof context.fill === "function" && typeof context.closePath === "function") {
    traceHexagonPlate(context, Math.max(1.0, r * 0.11));
    context.fillStyle = normalBlend
      ? `rgb(${isDark ? "255 255 255" : "125 206 250"} / ${(clampedAlpha * 0.95).toFixed(3)})`
      : `rgb(${isDark ? "255 255 255" : "6 74 166"} / ${clampedAlpha.toFixed(3)})`;
    context.fill();
  }

  context.restore();
}

function paintHexagonalSnowCrystal(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  radius: number,
  rotationRad: number,
  variant: SnowCrystalVariant,
  isDark: boolean,
  alpha: number,
  normalBlend: boolean,
): void {
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  if (clampedAlpha <= 0.02) return;

  const supportsVector =
    typeof context.save === "function" &&
    typeof context.translate === "function" &&
    typeof context.rotate === "function" &&
    typeof context.moveTo === "function" &&
    typeof context.lineTo === "function" &&
    typeof context.stroke === "function";

  if (!supportsVector) {
    // Safe fallback for minimal canvas test doubles that only implement fillRect
    const cx = Math.round(centerX);
    const cy = Math.round(centerY);
    context.fillStyle = `rgb(${isDark ? "255 255 255" : "12 108 196"} / ${clampedAlpha.toFixed(3)})`;
    context.fillRect(cx - 2, cy, 5, 1);
    context.fillRect(cx, cy - 2, 1, 5);
    return;
  }

  // Fast GPU-blitted offscreen crystal stamp path (~20x faster than stroking 6x10 dendrite segments every frame)
  if (typeof context.drawImage === "function") {
    const stamp = getSnowCrystalStamp(radius, variant, isDark, normalBlend);
    if (stamp) {
      const half = stamp.logicalSize * 0.5;
      context.save();
      context.globalAlpha = clampedAlpha;
      context.translate(centerX, centerY);
      context.rotate(rotationRad);
      context.drawImage(stamp.canvas, -half, -half, stamp.logicalSize, stamp.logicalSize);
      context.restore();
      return;
    }
  }

  paintHexagonalSnowCrystalVector(
    context,
    centerX,
    centerY,
    radius,
    rotationRad,
    variant,
    isDark,
    clampedAlpha,
    normalBlend,
  );
}

/**
 * Paint authentic 6-fold hexagonal crystal snowflakes inside the clipped ocean-blue track for
 * `deepseek-winter` (大肥鱼·冬装). Also serves standalone single-canvas consumers cleanly.
 * Returns the number of visible snowflakes painted (useful for deterministic unit assertions).
 */
export function drawWinterSnowflakeTrail(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  head: number,
  time: number,
  distance: number,
  dragAmount: number,
  isDark: boolean,
): number {
  if (fillWidth <= 6 || height < 8) return 0;

  const span = Math.max(48, fillWidth + 20);
  const clampedDrag = Math.max(0, Math.min(1, dragAmount));
  let painted = 0;

  const laneRatios = [0.3, 0.7, 0.48, 0.28, 0.72, 0.5, 0.34, 0.66] as const;
  const ambientCount = laneRatios.length;
  for (let i = 0; i < ambientCount; i += 1) {
    const speed = 0.38 + (i % 4) * 0.11;
    const travel = (distance * speed + i * (span / ambientCount) + 14) % span;
    const x = fillWidth - travel;
    if (x < 6 || x > Math.min(fillWidth - 6, width - 6)) continue;

    const baseRatio = laneRatios[i]!;
    const driftY = Math.sin(time * 0.002 + i * 1.55) * Math.min(2.0, height * 0.08);
    const y = Math.max(5, Math.min(height - 5, height * baseRatio + driftY));
    const twinkle = 0.78 + 0.22 * Math.sin(time * 0.0034 + i * 2.1);
    const nearHead = Math.exp(-Math.max(0, head - x) / Math.max(96, width * 0.85));
    const alpha = Math.min(0.86, (0.52 + 0.32 * nearHead) * twinkle);
    const radius = i % 3 === 0 ? 6.2 : 4.6;
    const variant: SnowCrystalVariant = i % 3 === 0 ? "plate" : "stellar";
    const rotation = i * 0.52 + time * 0.00035 * (i % 2 === 0 ? 1 : -1);

    paintHexagonalSnowCrystal(context, x, y, radius, rotation, variant, isDark, alpha, false);
    painted += 1;
  }

  // Extra flurry crystals kicked up immediately behind the sprinting runner during drag
  if (clampedDrag > 0.02 && head > 8) {
    const dragAlphaBase = Math.sqrt(clampedDrag);
    for (let i = 0; i < 4; i += 1) {
      const lag = 8 + ((distance * (0.88 + i * 0.15) + i * 17) % 56);
      const x = head - lag;
      if (x < 6 || x > Math.min(fillWidth - 6, width - 6)) continue;
      const yRatio = [0.28, 0.72, 0.46, 0.62][i]!;
      const y = Math.max(
        5,
        Math.min(height - 5, height * yRatio + Math.sin(time * 0.0048 + i * 1.9) * 1.6),
      );
      const fade = Math.max(0, 1 - lag / 60);
      const rotation = i * 0.78 + time * 0.0008 * (i % 2 === 0 ? 1 : -1);
      paintHexagonalSnowCrystal(
        context,
        x,
        y,
        i === 0 ? 6.8 : 5.0,
        rotation,
        i === 0 ? "dendrite" : "stellar",
        isDark,
        Math.min(0.92, dragAlphaBase * (0.68 + 0.24 * fade)),
        false,
      );
      painted += 1;
    }
  }

  return painted;
}

const SNOW_OVERLAY_CRYSTALS: ReadonlyArray<{
  readonly yBase: number;
  readonly radius: number;
  readonly variant: SnowCrystalVariant;
  readonly speed: number;
  readonly fallSpeed: number;
  readonly rotSpeed: number;
  readonly swayAmp: number;
}> = [
  {
    yBase: 0.22,
    radius: 10.8,
    variant: "dendrite",
    speed: 0.36,
    fallSpeed: 0.009,
    rotSpeed: 0.00038,
    swayAmp: 2.0,
  },
  {
    yBase: 0.78,
    radius: 8.8,
    variant: "plate",
    speed: 0.48,
    fallSpeed: 0.008,
    rotSpeed: -0.00044,
    swayAmp: 1.7,
  },
  {
    yBase: 0.48,
    radius: 10.2,
    variant: "dendrite",
    speed: 0.32,
    fallSpeed: 0.007,
    rotSpeed: 0.00032,
    swayAmp: 1.5,
  },
  {
    yBase: 0.18,
    radius: 6.2,
    variant: "stellar",
    speed: 0.58,
    fallSpeed: 0.011,
    rotSpeed: -0.00058,
    swayAmp: 2.2,
  },
  {
    yBase: 0.8,
    radius: 10.4,
    variant: "plate",
    speed: 0.42,
    fallSpeed: 0.0085,
    rotSpeed: 0.00036,
    swayAmp: 1.9,
  },
  {
    yBase: 0.34,
    radius: 7.4,
    variant: "stellar",
    speed: 0.5,
    fallSpeed: 0.009,
    rotSpeed: -0.00048,
    swayAmp: 1.8,
  },
  {
    yBase: 0.66,
    radius: 5.4,
    variant: "stellar",
    speed: 0.64,
    fallSpeed: 0.012,
    rotSpeed: 0.00062,
    swayAmp: 2.1,
  },
  {
    yBase: 0.16,
    radius: 9.2,
    variant: "plate",
    speed: 0.4,
    fallSpeed: 0.008,
    rotSpeed: -0.0004,
    swayAmp: 1.8,
  },
  {
    yBase: 0.84,
    radius: 6.4,
    variant: "stellar",
    speed: 0.56,
    fallSpeed: 0.01,
    rotSpeed: 0.00052,
    swayAmp: 1.9,
  },
  {
    yBase: 0.52,
    radius: 11.2,
    variant: "dendrite",
    speed: 0.34,
    fallSpeed: 0.0075,
    rotSpeed: -0.00034,
    swayAmp: 1.6,
  },
  {
    yBase: 0.28,
    radius: 5.2,
    variant: "stellar",
    speed: 0.68,
    fallSpeed: 0.013,
    rotSpeed: 0.00066,
    swayAmp: 2.3,
  },
  {
    yBase: 0.72,
    radius: 8.0,
    variant: "dendrite",
    speed: 0.46,
    fallSpeed: 0.009,
    rotSpeed: -0.00042,
    swayAmp: 1.7,
  },
  {
    yBase: 0.38,
    radius: 9.6,
    variant: "plate",
    speed: 0.38,
    fallSpeed: 0.008,
    rotSpeed: 0.00035,
    swayAmp: 1.8,
  },
];

const SNOW_BURST_Y_RATIOS = [0.2, 0.8, 0.42, 0.64, 0.28, 0.74, 0.5] as const;

const SLIPSTREAM_SPECS: ReadonlyArray<{
  readonly yRatio: number;
  readonly lenScale: number;
  readonly heightPx: number;
  readonly speedMul: number;
  readonly driftSpan: number;
  readonly alphaMul: number;
  readonly whiteCoreRatio: number;
}> = [
  {
    yRatio: 0.5,
    lenScale: 1.08,
    heightPx: 3.0,
    speedMul: 0.0,
    driftSpan: 0,
    alphaMul: 1.0,
    whiteCoreRatio: 0.62,
  },
  {
    yRatio: 0.3,
    lenScale: 0.92,
    heightPx: 2.2,
    speedMul: 0.95,
    driftSpan: 28,
    alphaMul: 0.92,
    whiteCoreRatio: 0.56,
  },
  {
    yRatio: 0.72,
    lenScale: 0.88,
    heightPx: 2.2,
    speedMul: 1.12,
    driftSpan: 32,
    alphaMul: 0.9,
    whiteCoreRatio: 0.54,
  },
  {
    yRatio: 0.17,
    lenScale: 0.72,
    heightPx: 1.5,
    speedMul: 1.28,
    driftSpan: 38,
    alphaMul: 0.78,
    whiteCoreRatio: 0.48,
  },
  {
    yRatio: 0.84,
    lenScale: 0.68,
    heightPx: 1.5,
    speedMul: 1.35,
    driftSpan: 40,
    alphaMul: 0.76,
    whiteCoreRatio: 0.48,
  },
  {
    yRatio: 0.6,
    lenScale: 0.82,
    heightPx: 1.8,
    speedMul: 1.05,
    driftSpan: 24,
    alphaMul: 0.85,
    whiteCoreRatio: 0.52,
  },
];

/**
 * Paint the unclipped, supersampled `normal`-blend drifting 6-fold hexagonal snow crystal overlay
 * exclusively for `deepseek-winter` (大肥鱼·冬装). Renders authentic stellar dendrites, star-plates,
 * and miniature hexagonal ice crystals tumbling gently across and around the ocean-blue track in
 * both Dark and Light modes.
 */
export function drawWinterSnowOverlay(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  head: number,
  time: number,
  distance: number,
  dragAmount: number,
  isDark: boolean,
): number {
  context.clearRect(0, 0, width, height);
  if (width < 16 || height < 16 || fillWidth <= 4) return 0;

  const activeRight = Math.min(width - 10, Math.max(fillWidth + 10, head + 18));
  const span = Math.max(72, activeRight + 14);
  const clampedDrag = Math.max(0, Math.min(1, dragAmount));
  let painted = 0;

  const crystals = SNOW_OVERLAY_CRYSTALS;
  const verticalPad = 10;
  const usableH = Math.max(16, height - verticalPad * 2);

  for (let i = 0; i < crystals.length; i += 1) {
    const spec = crystals[i]!;
    const travel = (distance * spec.speed + i * (span / crystals.length) + 10) % span;
    const x = activeRight - travel;
    if (x < spec.radius + 1 || x > width - spec.radius - 1) continue;

    // Gentle diagonal downward tumbling drift across full stage height without vertical clipping
    const rawY =
      (usableH * spec.yBase +
        time * spec.fallSpeed +
        Math.sin(time * 0.0022 + i * 1.7) * spec.swayAmp) %
      usableH;
    const y = verticalPad + (rawY < 0 ? rawY + usableH : rawY);
    const twinkle = 0.88 + 0.12 * Math.sin(time * 0.0036 + i * 2.3);
    const nearHead = Math.exp(-Math.max(0, head - x) / Math.max(120, width * 0.9));
    const alpha = Math.min(1, (0.86 + 0.14 * nearHead) * twinkle);
    const rotation = i * 0.48 + time * spec.rotSpeed;

    paintHexagonalSnowCrystal(
      context,
      x,
      y,
      spec.radius,
      rotation,
      spec.variant,
      isDark,
      alpha,
      true,
    );
    painted += 1;
  }

  // Extra swirling crystalline snowstorm trailing winter 大肥鱼 during drag
  if (clampedDrag > 0.02 && head > 10) {
    const burstBase = Math.sqrt(clampedDrag);
    for (let i = 0; i < 7; i += 1) {
      const lag = 8 + ((distance * (0.9 + (i % 3) * 0.18) + i * 16) % 76);
      const x = head + 4 - lag;
      const radius = i % 3 === 0 ? 10.0 : i % 3 === 1 ? 7.6 : 5.6;
      if (x < radius + 1 || x > width - radius - 1) continue;
      const yRatio = SNOW_BURST_Y_RATIOS[i]!;
      const y = Math.max(
        radius + 1,
        Math.min(height - radius - 1, height * yRatio + Math.sin(time * 0.0056 + i * 1.8) * 2.8),
      );
      const fade = Math.max(0, 1 - lag / 80);
      const variant: SnowCrystalVariant =
        i % 3 === 0 ? "dendrite" : i % 3 === 1 ? "plate" : "stellar";
      const rotation = i * 0.62 + time * 0.0009 * (i % 2 === 0 ? 1 : -1);
      paintHexagonalSnowCrystal(
        context,
        x,
        y,
        radius,
        rotation,
        variant,
        isDark,
        Math.min(1, burstBase * (0.82 + 0.18 * fade)),
        true,
      );
      painted += 1;
    }
  }

  return painted;
}

/**
 * Paint a dedicated normal-blend high-speed aerodynamic slipstream & sonic wind-streak overlay
 * inside the clipped track for all non-winter runners (explicitly excluding `deepseek-winter`).
 *
 * Uses `normal` blend (not `multiply`) so pure white-hot speed cores gleam crisply across BOTH
 * dark and light colored tracks, and extends cleanly past enlarged (100%+) chibi runner widths
 * so the full 1:1 `runners-v1` sprinting speed feel is unmistakably visible at idle & drag.
 */
export function drawRunningSpeedLinesOverlay(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  anchorX: number,
  family: ReasoningModelFamily,
  time: number,
  distance: number,
  dragAmount: number,
  isDark: boolean,
  runnerVisualScale = 1,
): number {
  context.clearRect(0, 0, width, height);
  if (width < 12 || height < 8 || fillWidth <= 6) return 0;

  const clampedDrag = Math.max(0, Math.min(1, dragAmount));
  // Always-on cruising sprint (0.82) ramping up to full turbo afterburner (1.0) on drag
  const power = 0.82 + 0.18 * Math.sqrt(clampedDrag);
  const accentRgb = resolveReasoningEffectColor(family, isDark, 0);
  const altRgb = resolveReasoningEffectColor(family, isDark, 1);

  context.save();
  context.beginPath();
  context.rect(0, 0, fillWidth, height);
  context.clip();

  let painted = 0;

  // Compute trailing edge of the chibi runner so blazing speed cores remain fully visible
  // streaming out behind her hair/cape even at 100%..125% runner scale.
  const spriteClearance = Math.min(26, Math.max(8, 9 * runnerVisualScale));
  const streamHead = Math.min(fillWidth, anchorX - spriteClearance * 0.45);
  const baseLength = (78 + spriteClearance * 1.45) * (0.9 + 0.32 * clampedDrag);

  // 6 staggered blazing horizontal aerodynamic slipstream beams right behind the runner
  const slipstreamSpecs = SLIPSTREAM_SPECS;

  for (let i = 0; i < slipstreamSpecs.length; i += 1) {
    const spec = slipstreamSpecs[i]!;
    const drift = spec.driftSpan > 0 ? (distance * spec.speedMul + i * 17) % spec.driftSpan : 0;
    const endX = streamHead - drift;
    const len = Math.max(26, baseLength * spec.lenScale);
    const startX = endX - len;
    if (endX <= 2) continue;

    const y = Math.max(
      1,
      Math.min(height - spec.heightPx - 1, height * spec.yRatio - spec.heightPx / 2),
    );
    const beamColor = i % 2 === 0 ? accentRgb : altRgb;
    const alpha = Math.min(1, power * spec.alphaMul);

    // Outer luminous colored aerodynamic wake halo
    const outerGrad = context.createLinearGradient(startX, 0, endX, 0);
    outerGrad.addColorStop(0, `rgb(${beamColor} / 0)`);
    outerGrad.addColorStop(
      0.35,
      `rgb(${beamColor} / ${(alpha * (isDark ? 0.55 : 0.34)).toFixed(3)})`,
    );
    outerGrad.addColorStop(
      0.78,
      `rgb(${beamColor} / ${(alpha * (isDark ? 0.88 : 0.62)).toFixed(3)})`,
    );
    outerGrad.addColorStop(1, `rgb(255 255 255 / ${(alpha * (isDark ? 0.96 : 0.92)).toFixed(3)})`);
    context.fillStyle = outerGrad;
    context.fillRect(startX, y - 0.5, len, spec.heightPx + 1);

    // Razor-sharp pure-white sonic speed core (visible in BOTH Dark & Light via normal blend!)
    const coreStart = startX + len * (1 - spec.whiteCoreRatio);
    const coreLen = endX - coreStart;
    if (coreLen > 4) {
      const coreGrad = context.createLinearGradient(coreStart, 0, endX, 0);
      coreGrad.addColorStop(0, "rgb(255 255 255 / 0)");
      coreGrad.addColorStop(
        0.45,
        `rgb(255 255 255 / ${(alpha * (isDark ? 0.82 : 0.78)).toFixed(3)})`,
      );
      coreGrad.addColorStop(0.88, `rgb(255 255 255 / ${(alpha * 0.98).toFixed(3)})`);
      coreGrad.addColorStop(1, `rgb(255 255 255 / ${alpha.toFixed(3)})`);
      context.fillStyle = coreGrad;
      context.fillRect(
        coreStart,
        y + (spec.heightPx > 2 ? 0.5 : 0),
        coreLen,
        Math.max(1, spec.heightPx - 0.8),
      );
    }
    painted += 1;
  }

  // 12 fast-flying horizontal sonic dash needles racing across the entire filled track
  const dashCount = 12;
  const travelSpan = Math.max(48, fillWidth + 56);
  for (let i = 0; i < dashCount; i += 1) {
    const speed = 1.05 + (i % 4) * 0.22;
    const travel = (distance * speed + i * (travelSpan / dashCount) + 18) % travelSpan;
    const endX = fillWidth - travel;
    const dashLen = 16 + (i % 4) * 8 + clampedDrag * 16;
    const startX = endX - dashLen;
    if (endX <= 0 || startX >= fillWidth) continue;

    const yLane =
      2 + ((i * 7.3 + Math.sin(time * 0.0028 + i * 1.4) * 2.2) % Math.max(6, height - 5));
    const dashH = i % 3 === 0 ? 1.8 : 1.2;
    const dashAlpha = Math.min(0.95, (0.48 + (i % 4) * 0.11) * power);
    const dashRgb = i % 2 === 0 ? accentRgb : altRgb;

    const dashGrad = context.createLinearGradient(startX, 0, endX, 0);
    dashGrad.addColorStop(0, `rgb(${dashRgb} / 0)`);
    dashGrad.addColorStop(
      0.55,
      `rgb(${dashRgb} / ${(dashAlpha * (isDark ? 0.72 : 0.45)).toFixed(3)})`,
    );
    dashGrad.addColorStop(
      0.9,
      `rgb(255 255 255 / ${(dashAlpha * (isDark ? 0.95 : 0.9)).toFixed(3)})`,
    );
    dashGrad.addColorStop(1, `rgb(255 255 255 / ${dashAlpha.toFixed(3)})`);
    context.fillStyle = dashGrad;
    context.fillRect(startX, yLane, dashLen, dashH);
    painted += 1;
  }

  context.restore();
  return painted;
}

/**
 * Paint twinkling 4-point silver-gold lunar starlight glints (✦) across Kimi's track wake.
 */
export function drawKimiLunarStars(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  time: number,
  distance: number,
  isDark: boolean,
): number {
  if (fillWidth <= 10 || height < 8) return 0;
  const span = Math.max(48, fillWidth + 16);
  const starCore = isDark ? "255 252 224" : "156 98 4";
  const starRay = isDark ? "255 216 92" : "196 134 14";
  const yRatios = [0.24, 0.72, 0.42, 0.28, 0.78, 0.54, 0.34] as const;
  let painted = 0;

  for (let i = 0; i < yRatios.length; i += 1) {
    const travel = (distance * (0.34 + (i % 3) * 0.14) + i * (span / yRatios.length) + 10) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 4 || cx > Math.min(fillWidth - 4, width - 4)) continue;
    const cy = Math.round(
      Math.max(
        3,
        Math.min(height - 4, height * yRatios[i]! + Math.sin(time * 0.0028 + i * 1.9) * 1.4),
      ),
    );
    const twinkle = 0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.sin(time * 0.0052 + i * 2.4), 2);
    const large = i % 2 === 0;

    context.fillStyle = `rgb(${starRay} / ${(twinkle * 0.92).toFixed(3)})`;
    if (large) {
      context.fillRect(cx - 2, cy, 5, 1);
      context.fillRect(cx, cy - 2, 1, 5);
    } else {
      context.fillRect(cx - 1, cy, 3, 1);
      context.fillRect(cx, cy - 1, 1, 3);
    }
    context.fillStyle = `rgb(${starCore} / ${twinkle.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
    painted += 1;
  }
  return painted;
}

/**
 * Paint rising spirit-fox emerald-jade diamond wisps along GLM's track wake.
 */
export function drawGlmFoxFireSparks(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  time: number,
  distance: number,
  isDark: boolean,
): number {
  if (fillWidth <= 10 || height < 8) return 0;
  const span = Math.max(46, fillWidth + 14);
  const wispCore = isDark ? "224 255 236" : "12 114 54";
  const wispRim = isDark ? "74 242 142" : "24 168 82";
  let painted = 0;

  for (let i = 0; i < 8; i += 1) {
    const travel = (distance * (0.42 + (i % 3) * 0.14) + i * (span / 8) + 8) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 4 || cx > Math.min(fillWidth - 4, width - 4)) continue;
    // Gently rising fox-fire float inside the track height
    const lift = (time * 0.012 + i * 3.7) % Math.max(8, height - 6);
    const cy = Math.round(Math.max(3, Math.min(height - 4, height - 3 - lift)));
    const pulse = 0.56 + 0.44 * Math.sin(time * 0.0046 + i * 2.1);

    context.fillStyle = `rgb(${wispRim} / ${(pulse * 0.88).toFixed(3)})`;
    context.fillRect(cx - 1, cy, 3, 1);
    context.fillRect(cx, cy - 1, 1, 3);
    context.fillStyle = `rgb(${wispCore} / ${pulse.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
    painted += 1;
  }
  return painted;
}

/**
 * Paint crisp glacial crystal-prism glints across Qwen's electric turquoise-aqua wake.
 */
export function drawQwenCrystalPrisms(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  time: number,
  distance: number,
  isDark: boolean,
): number {
  if (fillWidth <= 10 || height < 8) return 0;
  const span = Math.max(48, fillWidth + 16);
  const facetCore = isDark ? "224 254 255" : "6 112 128";
  const facetEdge = isDark ? "46 232 248" : "10 168 188";
  const lanes = [0.26, 0.72, 0.46, 0.3, 0.68, 0.52] as const;
  let painted = 0;

  for (let i = 0; i < lanes.length; i += 1) {
    const travel = (distance * (0.48 + (i % 3) * 0.14) + i * (span / lanes.length) + 12) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 5 || cx > Math.min(fillWidth - 5, width - 5)) continue;
    const cy = Math.round(
      Math.max(
        3,
        Math.min(height - 4, height * lanes[i]! + Math.sin(time * 0.003 + i * 2.0) * 1.2),
      ),
    );
    const shimmer = 0.55 + 0.45 * Math.sin(time * 0.005 + i * 2.2);

    // Horizontal diamond-prism facet (5x3 sleek crystal shard)
    context.fillStyle = `rgb(${facetEdge} / ${(shimmer * 0.85).toFixed(3)})`;
    context.fillRect(cx - 2, cy, 5, 1);
    context.fillRect(cx - 1, cy - 1, 3, 1);
    context.fillRect(cx - 1, cy + 1, 3, 1);
    context.fillStyle = `rgb(${facetCore} / ${shimmer.toFixed(3)})`;
    context.fillRect(cx - 1, cy, 3, 1);
    painted += 1;
  }
  return painted;
}

/**
 * Paint iridescent floating pixel pearl bubbles trailing behind MiniMax 海螺娘.
 */
export function drawMinimaxConchPearls(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  time: number,
  distance: number,
  isDark: boolean,
): number {
  if (fillWidth <= 10 || height < 8) return 0;
  const span = Math.max(48, fillWidth + 16);
  const ringColor = isDark ? "255 172 224" : "178 24 106";
  const glintColor = isDark ? "255 244 252" : "138 14 78";
  const lanes = [0.28, 0.72, 0.46, 0.24, 0.76, 0.54, 0.36] as const;
  let painted = 0;

  for (let i = 0; i < lanes.length; i += 1) {
    const travel = (distance * (0.36 + (i % 3) * 0.13) + i * (span / lanes.length) + 10) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 4 || cx > Math.min(fillWidth - 4, width - 4)) continue;
    const cy = Math.round(
      Math.max(
        3,
        Math.min(height - 4, height * lanes[i]! + Math.sin(time * 0.0026 + i * 1.8) * 1.8),
      ),
    );
    const pulse = 0.58 + 0.42 * Math.sin(time * 0.0042 + i * 2.1);

    // 4x4 hollow pixel pearl ring with top-left specular gleam
    context.fillStyle = `rgb(${ringColor} / ${(pulse * 0.88).toFixed(3)})`;
    context.fillRect(cx - 1, cy - 2, 2, 1);
    context.fillRect(cx - 1, cy + 1, 2, 1);
    context.fillRect(cx - 2, cy - 1, 1, 2);
    context.fillRect(cx + 1, cy - 1, 1, 2);
    context.fillStyle = `rgb(${glintColor} / ${pulse.toFixed(3)})`;
    context.fillRect(cx - 1, cy - 1, 1, 1);
    painted += 1;
  }
  return painted;
}
