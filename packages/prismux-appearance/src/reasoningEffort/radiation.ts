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

  for (let x = 0; x < fillWidth; x += cell) {
    const delta = x + cell * 0.5 - origin;
    const distance = Math.abs(delta);
    const phaseA = distance / 10 - waveTime * 0.0074;
    const phaseB = distance / 23 - waveTime * 0.0041 + 1.7;
    const phaseC = distance / 40 - waveTime * 0.0022 + 3.4;
    const sinA = Math.max(0, Math.sin(phaseA));
    const sinB = Math.max(0, Math.sin(phaseB));
    const sinC = Math.max(0, Math.sin(phaseC));
    const waveA = Math.pow(sinA, 2.6);
    const waveB = Math.pow(sinB, 3.2);
    const waveC = Math.pow(sinC, 4);
    const crest = Math.pow(sinA, 15) + Math.pow(sinB, 18) * 0.78;
    const wave = Math.min(1, waveA * 0.76 + waveB * 0.58 + waveC * 0.32);
    const trail = 0.38 + 0.62 * Math.exp(-distance / Math.max(55, width * 0.72));
    const pillar = Math.pow(Math.max(0, Math.sin(x / 20 + time * 0.0016)), 3) * 0.27;
    const columnEnergy = trail * (wave * 1.04 + pillar + crest * 0.32);

    if (columnEnergy > 0.012) {
      const nearness = Math.max(0, 1 - distance / Math.max(1, width * 0.78));
      // DeepSeek dark uses pure navy-to-sky-blue channels (strictly non-purple per design mandate §2.5).
      const red = isDark
        ? Math.round(24 + 86 * nearness + 42 * wave)
        : Math.round(28 + 58 * nearness + 15 * wave);
      const green = isDark
        ? Math.round(92 + 88 * nearness + 44 * crest)
        : Math.round(88 + 72 * nearness + 30 * crest);
      const blue = isDark
        ? Math.round(196 + 56 * nearness)
        : Math.round(182 + 62 * nearness);
      const alpha = isDark
        ? Math.min(0.88, columnEnergy * 0.72)
        : Math.min(0.62, columnEnergy * 0.54);
      context.fillStyle = `rgb(${waveTint ?? `${red} ${green} ${blue}`} / ${alpha * waveOpacity})`;
      context.fillRect(x, 0, cell - 1, height);
    }

    for (let y = 0; y < height; y += cell) {
      const deltaY = y + cell * 0.5 - height * 0.5;
      const radial = Math.hypot(delta / 38, deltaY / 11);
      const halo = Math.exp(-radial * 0.96) * 1.08;
      const verticalShape = 0.58 + 0.42 * Math.cos((deltaY / height) * Math.PI);
      const grain = 0.72 + 0.28 * Math.sin(x * 0.73 + y * 1.31 + time * 0.006);
      const alpha = Math.min(
        0.96,
        (columnEnergy * 0.88 + halo + crest * 0.19) * verticalShape * grain,
      );
      if (alpha < 0.035) continue;

      const hot = Math.max(0, 1 - radial / 2.4);
      const red = isDark
        ? Math.round(32 + 104 * hot + 28 * wave + 24 * crest)
        : Math.round(25 + 72 * hot + 12 * wave);
      const green = isDark
        ? Math.round(112 + 94 * hot + 36 * crest)
        : Math.round(98 + 72 * hot + 24 * crest);
      const blue = isDark ? Math.round(204 + 51 * hot) : Math.round(194 + 56 * hot);
      context.fillStyle = `rgb(${waveTint ?? `${red} ${green} ${blue}`} / ${alpha * waveOpacity * (isDark ? 1 : 0.72)})`;
      context.fillRect(x, y, cell - 1, cell - 1);
    }
  }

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
