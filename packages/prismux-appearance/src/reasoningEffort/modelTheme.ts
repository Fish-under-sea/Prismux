/**
 * Model-first brand theme detection for the Prismux reasoning-effort slider.
 *
 * Adapted from HanaAyane/dsh-reasoning-effort PR #9 & HaoyueQin/dsh-better-reasoning-effort
 * (MIT License). Model ID / display name always takes precedence over provider so
 * multi-model gateways (OpenRouter, Antigravity, Vertex, Bedrock, OMP) match the true
 * underlying model family.
 */

import {
  detectReasoningModelFamily,
  REASONING_MODEL_THEME_META,
  type ReasoningModelFamily,
  type ReasoningModelThemeMeta,
} from './modelThemeMeta.js';
import { REASONING_RUNNER_SPRITES } from './runnerSprites.js';

export { detectReasoningModelFamily, type ReasoningModelFamily };

export interface ReasoningModelThemeDefinition extends ReasoningModelThemeMeta {
  readonly spriteUrl: string;
}

export const REASONING_MODEL_THEMES: Readonly<
  Record<ReasoningModelFamily, ReasoningModelThemeDefinition>
> = {
  deepseek: {
    ...REASONING_MODEL_THEME_META.deepseek,
    spriteUrl: REASONING_RUNNER_SPRITES.chibi,
  },
  openai: {
    ...REASONING_MODEL_THEME_META.openai,
    spriteUrl: REASONING_RUNNER_SPRITES.gpt,
  },
  claude: {
    ...REASONING_MODEL_THEME_META.claude,
    spriteUrl: REASONING_RUNNER_SPRITES.claude,
  },
  gemini: {
    ...REASONING_MODEL_THEME_META.gemini,
    spriteUrl: REASONING_RUNNER_SPRITES.gemini,
  },
  kimi: {
    ...REASONING_MODEL_THEME_META.kimi,
    spriteUrl: REASONING_RUNNER_SPRITES.kimi,
  },
  glm: {
    ...REASONING_MODEL_THEME_META.glm,
    spriteUrl: REASONING_RUNNER_SPRITES.glm,
  },
  qwen: {
    ...REASONING_MODEL_THEME_META.qwen,
    spriteUrl: REASONING_RUNNER_SPRITES.qwen,
  },
  minimax: {
    ...REASONING_MODEL_THEME_META.minimax,
    spriteUrl: REASONING_RUNNER_SPRITES.minimax,
  },
};

/**
 * Resolve the full reasoning slider theme definition (family id, sprite URI, accessible
 * light/dark accents) from a model identifier, optional display name, and provider.
 */
export function resolveReasoningModelTheme(
  modelId?: string | null,
  modelName?: string | null,
  provider?: string | null,
): ReasoningModelThemeDefinition {
  const family = detectReasoningModelFamily(modelId, modelName, provider);
  return REASONING_MODEL_THEMES[family];
}
