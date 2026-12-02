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
    ['166 154 255', '94 110 138'],
    ['255 218 128', '168 114 20'],
  ],
  glm: [
    ['85 221 255', '12 106 150'],
    ['132 168 230', '46 72 124'],
  ],
  qwen: [
    ['94 234 212', '15 148 136'],
    ['167 139 250', '98 72 214'],
  ],
  minimax: [
    ['255 120 106', '197 63 50'],
    ['255 174 131', '193 85 47'],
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

function paintPixelSnowflake(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  large: boolean,
  isDark: boolean,
  alpha: number,
): void {
  const cx = Math.round(centerX);
  const cy = Math.round(centerY);
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  if (clampedAlpha <= 0.02) return;

  // Dark canvas uses `mix-blend-mode: screen` (bright snow-white shines crisply).
  // Light canvas uses `mix-blend-mode: multiply` (white vanishes, so crisp glacial blue renders sharply).
  const coreColor = isDark ? '255 255 255' : '14 94 188';
  const armColor = isDark ? '224 246 255' : '36 132 224';
  const petalColor = isDark ? '158 222 255' : '82 168 240';

  if (large) {
    // 7x7 pixel-art winter snowflake crystal (matches the 4px radiation matrix scale)
    context.fillStyle = `rgb(${petalColor} / ${(clampedAlpha * 0.78).toFixed(3)})`;
    // Diagonal crystal branches
    context.fillRect(cx - 2, cy - 2, 1, 1);
    context.fillRect(cx + 2, cy - 2, 1, 1);
    context.fillRect(cx - 2, cy + 2, 1, 1);
    context.fillRect(cx + 2, cy + 2, 1, 1);
    context.fillRect(cx - 1, cy - 1, 1, 1);
    context.fillRect(cx + 1, cy - 1, 1, 1);
    context.fillRect(cx - 1, cy + 1, 1, 1);
    context.fillRect(cx + 1, cy + 1, 1, 1);

    // Cardinal crystal arms (7px span)
    context.fillStyle = `rgb(${armColor} / ${(clampedAlpha * 0.94).toFixed(3)})`;
    context.fillRect(cx - 3, cy, 7, 1);
    context.fillRect(cx, cy - 3, 1, 7);

    // Bright center frost core
    context.fillStyle = `rgb(${coreColor} / ${clampedAlpha.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
  } else {
    // 5x5 pixel-art cross snowflake crystal
    context.fillStyle = `rgb(${petalColor} / ${(clampedAlpha * 0.65).toFixed(3)})`;
    context.fillRect(cx - 1, cy - 1, 1, 1);
    context.fillRect(cx + 1, cy - 1, 1, 1);
    context.fillRect(cx - 1, cy + 1, 1, 1);
    context.fillRect(cx + 1, cy + 1, 1, 1);

    context.fillStyle = `rgb(${armColor} / ${(clampedAlpha * 0.92).toFixed(3)})`;
    context.fillRect(cx - 2, cy, 5, 1);
    context.fillRect(cx, cy - 2, 1, 5);

    context.fillStyle = `rgb(${coreColor} / ${clampedAlpha.toFixed(3)})`;
    context.fillRect(cx, cy, 1, 1);
  }
}

/**
 * Paint winter pixel-art snowflakes trailing behind the `deepseek-winter` (大肥鱼·冬装) runner.
 * Purely additive inside the clipped filled track; draws extra sparkling flakes while dragging.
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

  const span = Math.max(44, fillWidth + 24);
  const clampedDrag = Math.max(0, Math.min(1, dragAmount));
  let painted = 0;

  // Ambient drifting pixel snowflakes spaced cleanly across the filled ocean-blue track
  const laneRatios = [0.28, 0.72, 0.46, 0.24, 0.76, 0.52, 0.32, 0.68] as const;
  const ambientCount = laneRatios.length;
  for (let i = 0; i < ambientCount; i += 1) {
    const speed = 0.38 + (i % 4) * 0.12;
    const travel = (distance * speed + i * (span / ambientCount) + 14) % span;
    const x = fillWidth - travel;
    if (x < 4 || x > Math.min(fillWidth - 4, width - 4)) continue;

    const baseRatio = laneRatios[i]!;
    const driftY = Math.sin(time * 0.002 + i * 1.65) * Math.min(2.0, height * 0.09);
    const y = Math.max(4, Math.min(height - 5, height * baseRatio + driftY));
    const twinkle = 0.76 + 0.24 * Math.sin(time * 0.0036 + i * 2.1);
    const nearHead = Math.exp(-Math.max(0, head - x) / Math.max(84, width * 0.8));
    const alpha = Math.min(1, (0.64 + 0.36 * nearHead) * twinkle);

    paintPixelSnowflake(context, x, y, i % 3 === 0, isDark, alpha);
    painted += 1;
  }

  // Extra flurry flakes kicked up immediately behind the sprinting runner during drag
  if (clampedDrag > 0.02 && head > 8) {
    const dragAlphaBase = Math.sqrt(clampedDrag);
    for (let i = 0; i < 4; i += 1) {
      const lag = 8 + ((distance * (0.86 + i * 0.16) + i * 19) % 48);
      const x = head - lag;
      if (x < 4 || x > Math.min(fillWidth - 4, width - 4)) continue;
      const yRatio = [0.26, 0.74, 0.44, 0.62][i]!;
      const y = Math.max(
        4,
        Math.min(height - 5, height * yRatio + Math.sin(time * 0.0048 + i * 1.9) * 1.5),
      );
      const fade = Math.max(0, 1 - lag / 52);
      paintPixelSnowflake(context, x, y, i === 0, isDark, Math.min(1, dragAlphaBase * (0.62 + 0.38 * fade)));
      painted += 1;
    }
  }

  return painted;
}
