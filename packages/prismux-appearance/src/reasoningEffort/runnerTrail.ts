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

import type { ReasoningModelFamily } from './modelThemeMeta.js';

type TrailColor = readonly [dark: string, light: string];

const FAMILY_TRAIL_COLORS: Readonly<Record<ReasoningModelFamily, readonly TrailColor[]>> = {
  // DeepSeek dark stays pure ocean/ice blue (no violet tint) per design mandate §2.5.
  deepseek: [
    ['92 168 255', '36 108 202'],
    ['154 206 255', '27 94 184'],
  ],
  openai: [
    ['183 108 255', '122 48 207'],
    ['230 165 255', '150 62 204'],
  ],
  claude: [
    ['255 143 73', '192 72 21'],
    ['255 193 116', '212 98 25'],
  ],
  gemini: [
    ['168 214 255', '100 121 202'],
    ['222 174 255', '128 84 214'],
  ],
  grok: [
    ['255 197 74', '198 130 21'],
    ['255 224 146', '157 97 10'],
  ],
  kimi: [
    ['255 218 96', '172 114 8'],
    ['255 246 196', '138 90 0'],
  ],
  glm: [
    ['74 238 140', '16 128 62'],
    ['186 255 210', '22 156 76'],
  ],
  qwen: [
    ['46 232 246', '6 122 140'],
    ['196 252 255', '8 156 176'],
  ],
  minimax: [
    ['255 118 196', '186 24 108'],
    ['255 212 240', '156 16 88'],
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
    family === 'gemini'
      ? isDark
        ? '241 245 255'
        : '184 203 255'
      : family === 'deepseek'
        ? isDark
          ? '235 247 255'
          : color
        : isDark
          ? '255 246 255'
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
  const length = 28 + clamped * 62;

  for (let i = 0; i < REASONING_DRAG_TRAIL_ROWS.length; i += 1) {
    const row = REASONING_DRAG_TRAIL_ROWS[i]!;
    const drift = i === 0 ? 0 : (distance * (0.75 + i * 0.12) + i * 13) % 36;
    const end = head - drift;
    if (end <= 0) continue;
    drawReasoningRunnerStreak(context, family, i, isDark, {
      start: end - length * (1 - i * 0.12),
      end,
      y: height * row,
      height: i === 0 ? 3 : 2,
      opacity: opacity * (i === 0 ? 0.98 : 0.82),
    });
  }
}

type SnowCrystalSize = 'xl' | 'lg' | 'md' | 'sm';

function paintPixelSnowflake(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  size: SnowCrystalSize,
  isDark: boolean,
  alpha: number,
  normalBlend: boolean,
): void {
  const cx = Math.round(centerX);
  const cy = Math.round(centerY);
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  if (clampedAlpha <= 0.02) return;

  // Normal-blend snow overlay paints a crisp contrast rim + pure snow-white crystal core in BOTH
  // dark and light themes so snowflakes stay unmistakably visible even on bright track fills.
  // Track-canvas fallback adapts to `screen` (dark) / `multiply` (light).
  const haloColor = isDark ? '8 30 72' : '12 108 196';
  const armColor = normalBlend
    ? isDark
      ? '234 248 255'
      : '245 251 255'
    : isDark
      ? '232 248 255'
      : '14 102 192';
  const coreColor = normalBlend ? '255 255 255' : isDark ? '255 255 255' : '6 74 166';
  const petalColor = normalBlend
    ? isDark
      ? '176 232 255'
      : '125 211 252'
    : isDark
      ? '172 228 255'
      : '38 136 226';

  if (size === 'xl') {
    // 9x9 ornate pixel-art winter snowflake crystal with forked tips + optional contrast halo
    if (normalBlend) {
      context.fillStyle = `rgb(${haloColor} / ${(clampedAlpha * (isDark ? 0.62 : 0.88)).toFixed(3)})`;
      context.fillRect(cx - 5, cy - 1, 11, 3);
      context.fillRect(cx - 1, cy - 5, 3, 11);
      context.fillRect(cx - 3, cy - 3, 7, 7);
    }

    // Forked outer crystal branches & diagonals
    context.fillStyle = `rgb(${petalColor} / ${(clampedAlpha * 0.92).toFixed(3)})`;
    context.fillRect(cx - 3, cy - 3, 1, 1);
    context.fillRect(cx + 3, cy - 3, 1, 1);
    context.fillRect(cx - 3, cy + 3, 1, 1);
    context.fillRect(cx + 3, cy + 3, 1, 1);
    context.fillRect(cx - 2, cy - 2, 1, 1);
    context.fillRect(cx + 2, cy - 2, 1, 1);
    context.fillRect(cx - 2, cy + 2, 1, 1);
    context.fillRect(cx + 2, cy + 2, 1, 1);
    // Cardinal chevron tips
    context.fillRect(cx - 3, cy - 1, 1, 3);
    context.fillRect(cx + 3, cy - 1, 1, 3);
    context.fillRect(cx - 1, cy - 3, 3, 1);
    context.fillRect(cx - 1, cy + 3, 3, 1);

    // Crisp 9px cardinal crystal arms
    context.fillStyle = `rgb(${armColor} / ${(clampedAlpha * 0.98).toFixed(3)})`;
    context.fillRect(cx - 4, cy, 9, 1);
    context.fillRect(cx, cy - 4, 1, 9);
    context.fillRect(cx - 1, cy - 1, 3, 3);

    // Pure white gleaming center
    context.fillStyle = `rgb(${coreColor} / ${clampedAlpha.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
    return;
  }

  if (size === 'lg') {
    // 7x7 pixel-art winter snowflake crystal
    if (normalBlend) {
      context.fillStyle = `rgb(${haloColor} / ${(clampedAlpha * (isDark ? 0.58 : 0.86)).toFixed(3)})`;
      context.fillRect(cx - 4, cy - 1, 9, 3);
      context.fillRect(cx - 1, cy - 4, 3, 9);
      context.fillRect(cx - 2, cy - 2, 5, 5);
    }

    context.fillStyle = `rgb(${petalColor} / ${(clampedAlpha * 0.88).toFixed(3)})`;
    context.fillRect(cx - 2, cy - 2, 1, 1);
    context.fillRect(cx + 2, cy - 2, 1, 1);
    context.fillRect(cx - 2, cy + 2, 1, 1);
    context.fillRect(cx + 2, cy + 2, 1, 1);
    context.fillRect(cx - 1, cy - 1, 1, 1);
    context.fillRect(cx + 1, cy - 1, 1, 1);
    context.fillRect(cx - 1, cy + 1, 1, 1);
    context.fillRect(cx + 1, cy + 1, 1, 1);

    context.fillStyle = `rgb(${armColor} / ${(clampedAlpha * 0.98).toFixed(3)})`;
    context.fillRect(cx - 3, cy, 7, 1);
    context.fillRect(cx, cy - 3, 1, 7);

    context.fillStyle = `rgb(${coreColor} / ${clampedAlpha.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
    return;
  }

  if (size === 'md') {
    // 5x5 pixel-art cross frost star
    if (normalBlend) {
      context.fillStyle = `rgb(${haloColor} / ${(clampedAlpha * (isDark ? 0.52 : 0.82)).toFixed(3)})`;
      context.fillRect(cx - 3, cy - 1, 7, 3);
      context.fillRect(cx - 1, cy - 3, 3, 7);
    }

    context.fillStyle = `rgb(${petalColor} / ${(clampedAlpha * 0.82).toFixed(3)})`;
    context.fillRect(cx - 1, cy - 1, 1, 1);
    context.fillRect(cx + 1, cy - 1, 1, 1);
    context.fillRect(cx - 1, cy + 1, 1, 1);
    context.fillRect(cx + 1, cy + 1, 1, 1);

    context.fillStyle = `rgb(${armColor} / ${(clampedAlpha * 0.96).toFixed(3)})`;
    context.fillRect(cx - 2, cy, 5, 1);
    context.fillRect(cx, cy - 2, 1, 5);

    context.fillStyle = `rgb(${coreColor} / ${clampedAlpha.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
    return;
  }

  // 3x3 pixel snow speck with subtle outline
  if (normalBlend) {
    context.fillStyle = `rgb(${haloColor} / ${(clampedAlpha * (isDark ? 0.45 : 0.72)).toFixed(3)})`;
    context.fillRect(cx - 1, cy - 1, 3, 3);
  }
  context.fillStyle = `rgb(${coreColor} / ${(clampedAlpha * 0.95).toFixed(3)})`;
  context.fillRect(cx, cy, 1, 1);
  context.fillStyle = `rgb(${armColor} / ${(clampedAlpha * 0.78).toFixed(3)})`;
  context.fillRect(cx - 1, cy, 1, 1);
  context.fillRect(cx + 1, cy, 1, 1);
  context.fillRect(cx, cy - 1, 1, 1);
  context.fillRect(cx, cy + 1, 1, 1);
}

/**
 * Paint winter pixel-art snowflakes trailing inside the clipped ocean-blue track for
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

  const span = Math.max(44, fillWidth + 20);
  const clampedDrag = Math.max(0, Math.min(1, dragAmount));
  let painted = 0;

  const laneRatios = [0.24, 0.74, 0.44, 0.22, 0.78, 0.52, 0.3, 0.7, 0.48, 0.28] as const;
  const ambientCount = laneRatios.length;
  for (let i = 0; i < ambientCount; i += 1) {
    const speed = 0.42 + (i % 4) * 0.13;
    const travel = (distance * speed + i * (span / ambientCount) + 12) % span;
    const x = fillWidth - travel;
    if (x < 4 || x > Math.min(fillWidth - 4, width - 4)) continue;

    const baseRatio = laneRatios[i]!;
    const driftY = Math.sin(time * 0.0022 + i * 1.55) * Math.min(2.4, height * 0.1);
    const y = Math.max(4, Math.min(height - 5, height * baseRatio + driftY));
    const twinkle = 0.84 + 0.16 * Math.sin(time * 0.0038 + i * 2.1);
    const nearHead = Math.exp(-Math.max(0, head - x) / Math.max(96, width * 0.85));
    const alpha = Math.min(1, (0.76 + 0.24 * nearHead) * twinkle);
    const size: SnowCrystalSize = i % 3 === 0 ? 'lg' : i % 3 === 1 ? 'md' : 'sm';

    paintPixelSnowflake(context, x, y, size, isDark, alpha, false);
    painted += 1;
  }

  // Extra flurry flakes kicked up immediately behind the sprinting runner during drag
  if (clampedDrag > 0.02 && head > 8) {
    const dragAlphaBase = Math.sqrt(clampedDrag);
    for (let i = 0; i < 6; i += 1) {
      const lag = 6 + ((distance * (0.9 + i * 0.15) + i * 15) % 58);
      const x = head - lag;
      if (x < 4 || x > Math.min(fillWidth - 4, width - 4)) continue;
      const yRatio = [0.22, 0.76, 0.44, 0.64, 0.32, 0.72][i]!;
      const y = Math.max(
        4,
        Math.min(height - 5, height * yRatio + Math.sin(time * 0.005 + i * 1.9) * 1.8),
      );
      const fade = Math.max(0, 1 - lag / 62);
      paintPixelSnowflake(
        context,
        x,
        y,
        i < 2 ? 'lg' : 'md',
        isDark,
        Math.min(1, dragAlphaBase * (0.74 + 0.26 * fade)),
        false,
      );
      painted += 1;
    }
  }

  return painted;
}

/**
 * Paint the unclipped `normal`-blend drifting pixel-snowfall overlay exclusively for
 * `deepseek-winter` (大肥鱼·冬装). Spans the full runner stage height so ornate 9x9 / 7x7 / 5x5
 * snow crystals gleam crisply over the ocean-blue track AND drift gently around the whale hood
 * in both Dark and Light modes.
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
  if (width < 12 || height < 12 || fillWidth <= 4) return 0;

  const activeRight = Math.min(width - 5, Math.max(fillWidth + 10, head + 18));
  const span = Math.max(60, activeRight + 16);
  const clampedDrag = Math.max(0, Math.min(1, dragAmount));
  let painted = 0;

  // 18 multi-scale snowflakes distributed across the filled wake + above/below track edges
  const flakes: ReadonlyArray<{
    readonly yBase: number;
    readonly size: SnowCrystalSize;
    readonly speed: number;
    readonly fallSpeed: number;
    readonly swayAmp: number;
  }> = [
    { yBase: 0.14, size: 'xl', speed: 0.42, fallSpeed: 0.011, swayAmp: 2.2 },
    { yBase: 0.84, size: 'lg', speed: 0.56, fallSpeed: 0.009, swayAmp: 1.8 },
    { yBase: 0.48, size: 'xl', speed: 0.36, fallSpeed: 0.008, swayAmp: 1.6 },
    { yBase: 0.18, size: 'md', speed: 0.64, fallSpeed: 0.013, swayAmp: 2.4 },
    { yBase: 0.78, size: 'xl', speed: 0.48, fallSpeed: 0.01, swayAmp: 2.0 },
    { yBase: 0.32, size: 'lg', speed: 0.52, fallSpeed: 0.009, swayAmp: 1.7 },
    { yBase: 0.64, size: 'md', speed: 0.7, fallSpeed: 0.014, swayAmp: 2.3 },
    { yBase: 0.12, size: 'lg', speed: 0.44, fallSpeed: 0.01, swayAmp: 1.9 },
    { yBase: 0.88, size: 'md', speed: 0.62, fallSpeed: 0.012, swayAmp: 2.0 },
    { yBase: 0.42, size: 'lg', speed: 0.46, fallSpeed: 0.009, swayAmp: 1.6 },
    { yBase: 0.24, size: 'sm', speed: 0.76, fallSpeed: 0.015, swayAmp: 2.5 },
    { yBase: 0.72, size: 'lg', speed: 0.5, fallSpeed: 0.01, swayAmp: 1.8 },
    { yBase: 0.56, size: 'xl', speed: 0.4, fallSpeed: 0.008, swayAmp: 1.5 },
    { yBase: 0.16, size: 'sm', speed: 0.8, fallSpeed: 0.016, swayAmp: 2.6 },
    { yBase: 0.82, size: 'sm', speed: 0.74, fallSpeed: 0.014, swayAmp: 2.2 },
    { yBase: 0.36, size: 'md', speed: 0.58, fallSpeed: 0.011, swayAmp: 1.9 },
    { yBase: 0.68, size: 'sm', speed: 0.78, fallSpeed: 0.015, swayAmp: 2.1 },
    { yBase: 0.28, size: 'xl', speed: 0.45, fallSpeed: 0.009, swayAmp: 1.8 },
  ];

  for (let i = 0; i < flakes.length; i += 1) {
    const spec = flakes[i]!;
    const travel = (distance * spec.speed + i * (span / flakes.length) + 8) % span;
    const x = activeRight - travel;
    if (x < 5 || x > width - 5) continue;

    // Gentle diagonal downward snowfall wrap across the full 52px stage height
    const rawY =
      (height * spec.yBase + time * spec.fallSpeed + Math.sin(time * 0.0024 + i * 1.7) * spec.swayAmp) %
      Math.max(12, height - 8);
    const y = 4 + (rawY < 0 ? rawY + Math.max(12, height - 8) : rawY);
    const twinkle = 0.86 + 0.14 * Math.sin(time * 0.004 + i * 2.3);
    const nearHead = Math.exp(-Math.max(0, head - x) / Math.max(110, width * 0.9));
    const alpha = Math.min(1, (0.82 + 0.18 * nearHead) * twinkle);

    paintPixelSnowflake(context, x, y, spec.size, isDark, alpha, true);
    painted += 1;
  }

  // Extra swirling snowstorm burst immediately trailing winter 大肥鱼 during drag
  if (clampedDrag > 0.02 && head > 8) {
    const burstBase = Math.sqrt(clampedDrag);
    for (let i = 0; i < 10; i += 1) {
      const lag = 4 + ((distance * (0.95 + (i % 4) * 0.18) + i * 13) % 72);
      const x = head + 6 - lag;
      if (x < 5 || x > width - 5) continue;
      const yRatio = [0.15, 0.85, 0.34, 0.66, 0.22, 0.78, 0.48, 0.12, 0.88, 0.58][i]!;
      const y = Math.max(
        5,
        Math.min(height - 5, height * yRatio + Math.sin(time * 0.006 + i * 1.8) * 3.0),
      );
      const fade = Math.max(0, 1 - lag / 76);
      const size: SnowCrystalSize = i % 3 === 0 ? 'xl' : i % 3 === 1 ? 'lg' : 'md';
      paintPixelSnowflake(
        context,
        x,
        y,
        size,
        isDark,
        Math.min(1, burstBase * (0.8 + 0.2 * fade)),
        true,
      );
      painted += 1;
    }
  }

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
  const starCore = isDark ? '255 252 224' : '156 98 4';
  const starRay = isDark ? '255 216 92' : '196 134 14';
  const yRatios = [0.24, 0.72, 0.42, 0.28, 0.78, 0.54, 0.34] as const;
  let painted = 0;

  for (let i = 0; i < yRatios.length; i += 1) {
    const travel = (distance * (0.34 + (i % 3) * 0.14) + i * (span / yRatios.length) + 10) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 4 || cx > Math.min(fillWidth - 4, width - 4)) continue;
    const cy = Math.round(
      Math.max(3, Math.min(height - 4, height * yRatios[i]! + Math.sin(time * 0.0028 + i * 1.9) * 1.4)),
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
  const wispCore = isDark ? '224 255 236' : '12 114 54';
  const wispRim = isDark ? '74 242 142' : '24 168 82';
  let painted = 0;

  for (let i = 0; i < 8; i += 1) {
    const travel = (distance * (0.42 + (i % 3) * 0.14) + i * (span / 8) + 8) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 4 || cx > Math.min(fillWidth - 4, width - 4)) continue;
    // Gently rising fox-fire float inside the track height
    const lift = ((time * 0.012 + i * 3.7) % Math.max(8, height - 6));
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
  const facetCore = isDark ? '224 254 255' : '6 112 128';
  const facetEdge = isDark ? '46 232 248' : '10 168 188';
  const lanes = [0.26, 0.72, 0.46, 0.3, 0.68, 0.52] as const;
  let painted = 0;

  for (let i = 0; i < lanes.length; i += 1) {
    const travel = (distance * (0.48 + (i % 3) * 0.14) + i * (span / lanes.length) + 12) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 5 || cx > Math.min(fillWidth - 5, width - 5)) continue;
    const cy = Math.round(
      Math.max(3, Math.min(height - 4, height * lanes[i]! + Math.sin(time * 0.003 + i * 2.0) * 1.2)),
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
  const ringColor = isDark ? '255 172 224' : '178 24 106';
  const glintColor = isDark ? '255 244 252' : '138 14 78';
  const lanes = [0.28, 0.72, 0.46, 0.24, 0.76, 0.54, 0.36] as const;
  let painted = 0;

  for (let i = 0; i < lanes.length; i += 1) {
    const travel = (distance * (0.36 + (i % 3) * 0.13) + i * (span / lanes.length) + 10) % span;
    const cx = Math.round(fillWidth - travel);
    if (cx < 4 || cx > Math.min(fillWidth - 4, width - 4)) continue;
    const cy = Math.round(
      Math.max(3, Math.min(height - 4, height * lanes[i]! + Math.sin(time * 0.0026 + i * 1.8) * 1.8)),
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
