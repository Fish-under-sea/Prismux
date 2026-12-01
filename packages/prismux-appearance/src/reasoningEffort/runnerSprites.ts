/**
 * Built-in 16-frame running sprite strips (10 runners across 9 model families)
 * for the Prismux model-aware reasoning-effort slider.
 *
 * Source artwork attribution (MIT):
 * - Upstream slider & 16-frame runner strips: HanaAyane/dsh-reasoning-effort v1.0.0,
 *   Copyright (c) 2026 HanaAyane (MIT License).
 * - Initial multi-model runner sprite contributions: @xihucuyudaichi (PR #9).
 *
 * Encoded as crisp RGBA WebP (80x110px/frame, 16 frames = 1280x110px strip) data URIs
 * split into individual lazy-loadable modules under `./sprites/*.ts` so opening a slider
 * only downloads the active character (~65 KB) instead of all 10 strips (~690 KB).
 */

import { SPRITE_DEEPSEEK } from './sprites/deepseek.js';
import { SPRITE_DEEPSEEK_WINTER } from './sprites/deepseek-winter.js';
import { SPRITE_OPENAI } from './sprites/openai.js';
import { SPRITE_CLAUDE } from './sprites/claude.js';
import { SPRITE_GEMINI } from './sprites/gemini.js';
import { SPRITE_GROK } from './sprites/grok.js';
import { SPRITE_KIMI } from './sprites/kimi.js';
import { SPRITE_GLM } from './sprites/glm.js';
import { SPRITE_QWEN } from './sprites/qwen.js';
import { SPRITE_MINIMAX } from './sprites/minimax.js';

export const REASONING_RUNNER_IDS = [
  'deepseek',
  'deepseek-winter',
  'openai',
  'claude',
  'gemini',
  'grok',
  'kimi',
  'glm',
  'qwen',
  'minimax',
] as const;

export type ReasoningRunnerId = (typeof REASONING_RUNNER_IDS)[number];

/** Backward-compatible sprite lookup keys including legacy `chibi` and `gpt` aliases. */
export type ReasoningRunnerSpriteKey = ReasoningRunnerId | 'chibi' | 'gpt';

export const REASONING_RUNNER_FRAME_COUNT = 16 as const;

export const REASONING_RUNNER_SPRITES: Readonly<Record<ReasoningRunnerSpriteKey, string>> = {
  // deepseek: 1280x110 RGBA WebP (70186 bytes)
  deepseek: SPRITE_DEEPSEEK,
  // deepseek-winter: 1280x110 RGBA WebP (81022 bytes)
  'deepseek-winter': SPRITE_DEEPSEEK_WINTER,
  // openai: 1280x110 RGBA WebP (69522 bytes)
  openai: SPRITE_OPENAI,
  // claude: 1280x110 RGBA WebP (63930 bytes)
  claude: SPRITE_CLAUDE,
  // gemini: 1280x110 RGBA WebP (75868 bytes)
  gemini: SPRITE_GEMINI,
  // grok: 1280x110 RGBA WebP (64676 bytes)
  grok: SPRITE_GROK,
  // kimi: 1280x110 RGBA WebP (66888 bytes)
  kimi: SPRITE_KIMI,
  // glm: 1280x110 RGBA WebP (70098 bytes)
  glm: SPRITE_GLM,
  // qwen: 1280x110 RGBA WebP (65582 bytes)
  qwen: SPRITE_QWEN,
  // minimax: 1280x110 RGBA WebP (78456 bytes)
  minimax: SPRITE_MINIMAX,
  // Legacy aliases retained for backward compatibility with pre-v1.0.0 callers
  chibi: SPRITE_DEEPSEEK,
  gpt: SPRITE_OPENAI,
};
