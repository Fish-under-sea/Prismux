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
    ['121 149 255', '62 81 185'],
    ['255 224 143', '169 104 18'],
  ],
  glm: [
    ['85 221 255', '12 106 150'],
    ['132 168 230', '46 72 124'],
  ],
  qwen: [
    ['110 185 255', '34 107 189'],
    ['255 221 133', '172 106 16'],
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
