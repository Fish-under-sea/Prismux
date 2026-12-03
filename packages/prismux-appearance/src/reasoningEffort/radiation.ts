/**
 * Brand-specific phase-continuous pixel-matrix radiation & 5-row drag-trail canvas renderer
 * for the Prismux reasoning-effort slider.
 *
 * Adapted with MIT attribution from HanaAyane/dsh-reasoning-effort v1.0.0
 * (Copyright (c) 2026 HanaAyane, MIT). Polarity is driven by Prismux's explicit 3-state
 * document tokens (`html.dark` / `data-pmx-theme="dark"`), never `@media (prefers-color-scheme)`.
 * DeepSeek dark-mode radiation strictly preserves pure ocean/ice blue (zero purple drift)
 * per Prismux ui-ux-design-mandate.md §2.5.
 */

import {
  computeReasoningEffortFillWidth,
  computeReasoningEffortThumbAnchorX,
} from './effortLevels.js';
import type { ReasoningModelFamily } from './modelThemeMeta.js';
import type { ReasoningRunnerId } from './runnerSprites.js';
import {
  drawGlmFoxFireSparks,
  drawKimiLunarStars,
  drawMinimaxConchPearls,
  drawQwenCrystalPrisms,
  drawReasoningDragTrail,
  drawReasoningRunnerStreak,
  drawWinterSnowflakeTrail,
  resolveReasoningEffectColor,
} from './runnerTrail.js';

export const REASONING_RADIATION_DRAG_RAMP_MS = 75;
export const REASONING_RADIATION_DRAG_DECAY_MS = 220;
export const REASONING_RADIATION_MAX_STEP_MS = 50;

export interface ReasoningRadiationClockState {
  time: number;
  waveTime: number;
  particleDistance: number;
  dragAmount: number;
}

export function createReasoningRadiationClock(): ReasoningRadiationClockState {
  return {
    time: 0,
    waveTime: 0,
    particleDistance: 0,
    dragAmount: 0,
  };
}

/**
 * Advance phase-continuous wave & particle clocks using trapezoidal integration of `dragAmount`:
 * - Clamps `elapsedMs` to `<= 50ms` so post-suspend/tab-switch frames never jump.
 * - Ramps `dragAmount` up over 75ms on drag start and eases down over 220ms on release.
 * - Preserves exact wave & particle phase across speed transitions with zero visual jump.
 */
export function stepReasoningRadiationClock(
  clock: ReasoningRadiationClockState,
  elapsedMs: number,
  dragging: boolean,
  reducedMotion = false,
): ReasoningRadiationClockState {
  const elapsed =
    reducedMotion || !Number.isFinite(elapsedMs) || elapsedMs <= 0
      ? 0
      : Math.min(elapsedMs, REASONING_RADIATION_MAX_STEP_MS);
  const deltaDrag = dragging
    ? elapsed / REASONING_RADIATION_DRAG_RAMP_MS
    : -elapsed / REASONING_RADIATION_DRAG_DECAY_MS;
  const nextDragAmount = reducedMotion
    ? 0
    : Math.max(0, Math.min(1, clock.dragAmount + deltaDrag));
  const avgDrag = (clock.dragAmount + nextDragAmount) / 2;

  clock.time += elapsed;
  clock.waveTime += elapsed * (1.16 + 2.0 * avgDrag);
  clock.particleDistance += elapsed * (0.092 + 0.12 * avgDrag);
  clock.dragAmount = nextDragAmount;
  return clock;
}

export interface ReasoningRadiationState {
  progress: number;
  dragging: boolean;
  /** Edge-clamped mascot center inset in px (0 for legacy full-span callers). */
  thumbInsetPx?: number;
  /** When true (rightmost/max stop), pixel fill bleeds 100% to the right cap with zero dark stub. */
  isMax?: boolean;
  /** Phase-continuous wave time integrated by `stepReasoningRadiationClock`. */
  waveTime?: number;
  /** Phase-continuous particle travel distance integrated by `stepReasoningRadiationClock`. */
  particleDistance?: number;
  /** Continuous [0..1] drag intensity ramping in 75ms and decaying in 220ms. */
  dragAmount?: number;
  /** Whether the chibi runner thumb is shown (used for drag-trail anchor offset). */
  showRunner?: boolean;
  /** Active runner sprite id (e.g. `'deepseek-winter'` enables pixel snowflake trail). */
  runner?: ReasoningRunnerId | null;
}

/** Detect Prismux dark polarity from the document root without querying OS prefers-color-scheme. */
export function detectReasoningSliderDarkPolarity(doc?: Document | null): boolean {
  const target = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!target) return true;
  const root = target.documentElement;
  if (root.classList.contains('dark')) return true;
  const pmxTheme = root.getAttribute('data-pmx-theme');
  if (pmxTheme === 'dark') return true;
  if (pmxTheme === 'light') return false;
  return target.body?.hasAttribute('data-ds-dark-theme') ?? false;
}

// Precomputed 16-level DeepSeek pure ocean-to-ice-blue LUTs (eliminates ~900 CSS color parses/frame)
const DEEPSEEK_LUT_BUCKETS = 16;
const DEEPSEEK_DARK_LUT: readonly string[] = Array.from({ length: DEEPSEEK_LUT_BUCKETS }, (_, i) => {
  const t = i / (DEEPSEEK_LUT_BUCKETS - 1);
  const r = Math.round(32 + 128 * t);
  const g = Math.round(108 + 114 * t);
  const b = Math.round(202 + 53 * t);
  return `rgb(${r} ${g} ${b})`;
});
const DEEPSEEK_LIGHT_LUT: readonly string[] = Array.from(
  { length: DEEPSEEK_LUT_BUCKETS },
  (_, i) => {
    const t = i / (DEEPSEEK_LUT_BUCKETS - 1);
    const r = Math.round(26 + 78 * t);
    const g = Math.round(94 + 86 * t);
    const b = Math.round(188 + 62 * t);
    return `rgb(${r} ${g} ${b})`;
  },
);

let cachedVerticalShapeHeight = -1;
let cachedVerticalShapes: Float32Array = new Float32Array(0);
let cachedVerticalOffsets: Float32Array = new Float32Array(0);

function getVerticalRowTables(
  height: number,
  cell: number,
): { readonly shapes: Float32Array; readonly deltaYs: Float32Array } {
  const roundedH = Math.max(1, Math.round(height));
  if (cachedVerticalShapeHeight === roundedH) {
    return { shapes: cachedVerticalShapes, deltaYs: cachedVerticalOffsets };
  }
  const rows = Math.ceil(roundedH / cell);
  const shapes = new Float32Array(rows);
  const deltaYs = new Float32Array(rows);
  const halfH = roundedH * 0.5;
  const piOverH = Math.PI / roundedH;
  for (let row = 0; row < rows; row += 1) {
    const dy = row * cell + cell * 0.5 - halfH;
    deltaYs[row] = dy;
    shapes[row] = 0.58 + 0.42 * Math.cos(dy * piOverH);
  }
  cachedVerticalShapeHeight = roundedH;
  cachedVerticalShapes = shapes;
  cachedVerticalOffsets = deltaYs;
  return { shapes, deltaYs };
}

export function drawReasoningRadiation(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  state: ReasoningRadiationState,
  family: ReasoningModelFamily = 'deepseek',
  isDark: boolean = detectReasoningSliderDarkPolarity(),
  runner?: ReasoningRunnerId | null,
): void {
  const thumbInsetPx = state.thumbInsetPx ?? 0;
  const anchorX = computeReasoningEffortThumbAnchorX(state.progress, width, thumbInsetPx);
  const fillWidth = computeReasoningEffortFillWidth(
    state.progress,
    width,
    thumbInsetPx,
    state.isMax ?? false,
  );
  const origin = anchorX;
  const cell = 4;

  // Use phase-continuous clocks when supplied; retain exact backward-compatible fallback for direct callers.
  const dragAmount =
    state.dragAmount !== undefined
      ? Math.max(0, Math.min(1, state.dragAmount))
      : state.dragging
        ? 1
        : 0;
  const waveTime =
    state.waveTime !== undefined ? state.waveTime : time * (state.dragging ? 2.8 : 1);
  const particleDistance =
    state.particleDistance !== undefined
      ? state.particleDistance
      : time * (state.dragging ? 0.16 : 0.065);

  const activeRunner = runner !== undefined ? runner : (state.runner ?? null);
  const isWinterSnowRunner = activeRunner === 'deepseek-winter';

  const isGemini = family === 'gemini';
  const tint = family === 'deepseek' ? undefined : resolveReasoningEffectColor(family, isDark);
  const waveTint = isGemini
    ? isDark
      ? '172 198 255'
      : '89 108 183'
    : family === 'grok'
      ? isDark
        ? '181 51 75'
        : '133 33 57'
      : tint;
  const waveOpacity = isGemini ? (isDark ? 0.92 : 0.45) : 1;

  context.clearRect(0, 0, width, height);
  if (fillWidth <= 0) return;

  context.save();
  context.beginPath();
  context.rect(0, 0, fillWidth, height);
  context.clip();

  const { shapes: verticalShapes, deltaYs } = getVerticalRowTables(height, cell);
  const rowCount = verticalShapes.length;
  const trailDenom = Math.max(55, width * 0.72);
  const nearDenom = Math.max(1, width * 0.78);
  const cellAlphaMul = waveOpacity * (isDark ? 1 : 0.72);
  const colAlphaScale = isDark ? 0.72 : 0.54;
  const colAlphaCap = isDark ? 0.88 : 0.62;
  const deepseekLut = isDark ? DEEPSEEK_DARK_LUT : DEEPSEEK_LIGHT_LUT;
  const solidTintFill = waveTint !== undefined ? `rgb(${waveTint})` : null;
  const waveTimeA = waveTime * 0.0074;
  const waveTimeB = waveTime * 0.0041;
  const waveTimeC = waveTime * 0.0022;
  const timePillar = time * 0.0016;
  const timeGrain = time * 0.006;

  if (solidTintFill !== null) {
    context.fillStyle = solidTintFill;
  }

  for (let x = 0; x < fillWidth; x += cell) {
    const delta = x + cell * 0.5 - origin;
    const distance = Math.abs(delta);
    const sinA = Math.max(0, Math.sin(distance * 0.1 - waveTimeA));
    const sinB = Math.max(0, Math.sin(distance / 23 - waveTimeB + 1.7));
    const sinC = Math.max(0, Math.sin(distance * 0.025 - waveTimeC + 3.4));
    const sinA2 = sinA * sinA;
    const sinB2 = sinB * sinB;
    const sinC2 = sinC * sinC;
    const waveA = sinA2 * Math.sqrt(sinA); // ~sinA^2.5 (fast algebraic match to 2.6)
    const waveB = sinB2 * sinB; // ~sinB^3 (fast algebraic match to 3.2)
    const waveC = sinC2 * sinC2;
    const sinA4 = sinA2 * sinA2;
    const sinA8 = sinA4 * sinA4;
    const sinB4 = sinB2 * sinB2;
    const sinB8 = sinB4 * sinB4;
    const crest = sinA8 * sinA4 * sinA2 * sinA + sinB8 * sinB8 * sinB2 * 0.78;
    const wave = Math.min(1, waveA * 0.76 + waveB * 0.58 + waveC * 0.32);
    const trail = 0.38 + 0.62 * Math.exp(-distance / trailDenom);
    const sinPillar = Math.max(0, Math.sin(x * 0.05 + timePillar));
    const pillar = sinPillar * sinPillar * sinPillar * 0.27;
    const columnEnergy = trail * (wave * 1.04 + pillar + crest * 0.32);

    if (columnEnergy > 0.012) {
      if (solidTintFill === null) {
        const nearness = Math.max(0, 1 - distance / nearDenom);
        const bucket = Math.min(
          DEEPSEEK_LUT_BUCKETS - 1,
          Math.max(0, Math.round((nearness * 0.65 + wave * 0.35) * (DEEPSEEK_LUT_BUCKETS - 1))),
        );
        context.fillStyle = deepseekLut[bucket]!;
      }
      context.globalAlpha = Math.min(colAlphaCap, columnEnergy * colAlphaScale) * waveOpacity;
      context.fillRect(x, 0, cell - 1, height);
    }

    const dxScaled = delta / 38;
    const dxScaled2 = dxScaled * dxScaled;
    const colBaseEnergy = columnEnergy * 0.88 + crest * 0.19;
    const xGrain = x * 0.73 + timeGrain;
    const deepseekWaveBoost = wave * 0.2 + crest * 0.15;

    for (let row = 0; row < rowCount; row += 1) {
      const y = row * cell;
      if (y >= height) break;
      const dyScaled = deltaYs[row]! / 11;
      const radial = Math.sqrt(dxScaled2 + dyScaled * dyScaled);
      const halo = Math.exp(-radial * 0.96) * 1.08;
      const grain = 0.72 + 0.28 * Math.sin(xGrain + y * 1.31);
      const alpha = Math.min(0.96, (colBaseEnergy + halo) * verticalShapes[row]! * grain);
      if (alpha < 0.035) continue;

      if (solidTintFill === null) {
        const hot = Math.max(0, 1 - radial / 2.4);
        const bucket = Math.min(
          DEEPSEEK_LUT_BUCKETS - 1,
          Math.max(
            0,
            Math.round((hot * 0.75 + deepseekWaveBoost) * (DEEPSEEK_LUT_BUCKETS - 1)),
          ),
        );
        context.fillStyle = deepseekLut[bucket]!;
      }
      context.globalAlpha = alpha * cellAlphaMul;
      context.fillRect(x, y, cell - 1, cell - 1);
    }
  }
  context.globalAlpha = 1;

  // High-speed flying wind-tunnel streaks across the filled wake (serene/minimal on deepseek-winter)
  const streakCount = isWinterSnowRunner ? 8 : 16;
  for (let i = 0; i < streakCount; i += 1) {
    const travel =
      (particleDistance * (isWinterSnowRunner ? 0.62 : 0.9 + (i % 5) * 0.11) + i * 21) %
      Math.max(30, fillWidth + 68);
    const particleX = fillWidth - travel;
    if (particleX < -36 || particleX > width + 16) continue;
    const particleY = 3 + ((i * 13 + Math.sin(time * 0.003 + i) * 4.5) % Math.max(7, height - 6));
    const length = isWinterSnowRunner
      ? 4 + (i % 3) * 3 + dragAmount * 5
      : 14 + (i % 4) * 7 + dragAmount * 14;
    const baseOpacity = isWinterSnowRunner
      ? 0.28 + (i % 4) * 0.07
      : 0.56 + (i % 5) * 0.095;
    drawReasoningRunnerStreak(context, family, i, isDark, {
      start: particleX,
      end: particleX + length,
      y: particleY,
      height: !isWinterSnowRunner && i % 3 === 0 ? 2 : 1,
      opacity: Math.min(0.98, baseOpacity * (isGemini ? (isDark ? 0.92 : 0.78) : 1)),
    });
  }

  const glow = context.createRadialGradient(origin, height / 2, 0, origin, height / 2, 24);
  glow.addColorStop(0, isDark ? 'rgba(255,255,255,.86)' : 'rgba(255,255,255,.88)');
  glow.addColorStop(
    0.14,
    tint === undefined
      ? isDark
        ? 'rgba(154,210,255,.58)'
        : 'rgba(162,210,255,.48)'
      : `rgb(${tint} / .54)`,
  );
  glow.addColorStop(
    0.44,
    tint === undefined
      ? isDark
        ? 'rgba(58,136,240,.3)'
        : 'rgba(37,112,207,.22)'
      : `rgb(${tint} / .28)`,
  );
  glow.addColorStop(1, 'transparent');
  context.fillStyle = glow;
  context.fillRect(origin - 26, 0, 52, height);

  // Anchor 5-row aerodynamic speed-line slipstream directly behind the sprinting runner.
  // Non-winter runners maintain continuous runners-v1 sprinting slipstream lines at idle (0.58)
  // and ignite into turbo drag sprint (1.0) while dragging; `deepseek-winter` stays snow-focused.
  const thumbMargin = thumbInsetPx > 0 ? thumbInsetPx : state.showRunner === false ? 14 : 10;
  const thumbX = Math.max(thumbMargin, Math.min(origin, width - thumbMargin));
  const slipstreamAmount = isWinterSnowRunner
    ? dragAmount * 0.35
    : state.showRunner === false
      ? dragAmount
      : Math.max(0.58, dragAmount);
  drawReasoningDragTrail(context, family, isDark, thumbX - 6, height, particleDistance, slipstreamAmount);

  // Per-family bespoke signature motifs inside the clipped track
  if (family === 'kimi') {
    drawKimiLunarStars(context, width, height, fillWidth, time, particleDistance, isDark);
  } else if (family === 'glm') {
    drawGlmFoxFireSparks(context, width, height, fillWidth, time, particleDistance, isDark);
  } else if (family === 'qwen') {
    drawQwenCrystalPrisms(context, width, height, fillWidth, time, particleDistance, isDark);
  } else if (family === 'minimax') {
    drawMinimaxConchPearls(context, width, height, fillWidth, time, particleDistance, isDark);
  }

  // Exclusive 6-fold hexagonal snowflake crystal trail for `deepseek-winter` (大肥鱼·冬装)
  if (isWinterSnowRunner) {
    drawWinterSnowflakeTrail(
      context,
      width,
      height,
      fillWidth,
      thumbX - 4,
      time,
      particleDistance,
      dragAmount,
      isDark,
    );
  }
  context.restore();
}
