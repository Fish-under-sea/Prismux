/**
 * Bundled offline official benchmark pricing snapshot used by default in UsageService so
 * zero background requests are sent to GitHub on cold start or routine usage reads, and
 * merged underneath live LiteLLM refreshes as a guaranteed baseline for 2026-08 through
 * 2026-12 official vendor pricing across:
 *   - OpenAI GPT-6.3 / GPT-6.2 / GPT-6 / GPT-5.6 / GPT-5.4 / GPT-5.x / GPT-4.x / o-series
 *     (including >272k long-context 2x input/cache & 1.5x output + conservative long-context
 *     fallback when prompt length is unavailable + 30m/12h cache write & fast 2x)
 *   - Anthropic Claude Opus 5.6 / Sonnet 5.6 / Fable 5.2 / Opus 5.5 / Sonnet 5.5 / Haiku 5.5 / 4.x / 3.x
 *     (including 5m & 1h prompt cache write + >100k / >200k long-context + fast 2x)
 *   - Google Gemini 4 (Carbon/Argon/Neon/Helium/Hydrogen) / 3.8 / 3.7 / 3.6 / 3.5 / 3.1 / 2.x
 *     (including >200k long-context tiers)
 *   - DeepSeek V4 Pro / V4.1 Flash / V3.2 / V3.1 / R1
 *     (including official Mon-Fri 01:00-04:00 & 06:00-10:00 UTC Peak vs Off-Peak 50% off,
 *     with conservative Peak default when timestamp is unavailable)
 *   - Zhipu GLM 5.4 / 5.3 / 5.2 / 5.1 / 5 / 4.x
 *   - Alibaba Qwen 4 (Max / 35B-A3B) / 3.8 / 3.7 (>256k tier) / 3.5 / 3-Coder / 3
 *   - Moonshot Kimi K3.1 / K3 / K2.7 / K2.6 / K2.5 / K2
 *   - MiniMax M4 / M4-Highspeed / M3.1 / M3.1-Flash / M3 (>512k tier) / M2.7 / M2.5 / M2.1 / M1
 *   - xAI Grok 4.7 / 4.6 / 4.5 / 4.3 / 4.20 / Build 0.1 / 4 / 3 (>200k tier)
 *   - ByteDance Doubao / Seed 2.1 / 2.0 / 1.6 / 1.5
 *   - Mistral Large 4 / Medium 3.5 / Large 3 / Small 4 / Ministral 3 / Devstral / Codestral
 *   - Meta Llama 4 Maverick & Scout / Llama 3.3 / 3.1
 *   - StepFun Step 5 / StepAudio 2.5
 *
 * Units: USD per single token (i.e. USD per 1M tokens * 1e-6).
 * Users can explicitly click "Refresh pricing" (`UsageService.refreshRates`) to
 * fetch live updates from LiteLLM, or set per-model overrides in settings.
 */

export interface BundledLiteLlmRateEntry {
  readonly input_cost_per_token: number;
  readonly output_cost_per_token: number;
  readonly cache_read_input_token_cost?: number;
  readonly cache_creation_input_token_cost?: number;
  readonly cache_creation_input_token_cost_above_1hr?: number;
  readonly input_cost_per_token_off_peak?: number;
  readonly output_cost_per_token_off_peak?: number;
  readonly cache_read_input_token_cost_off_peak?: number;
  readonly cache_creation_input_token_cost_off_peak?: number;
  readonly input_cost_per_token_above_100k_tokens?: number;
  readonly output_cost_per_token_above_100k_tokens?: number;
  readonly cache_read_input_token_cost_above_100k_tokens?: number;
  readonly cache_creation_input_token_cost_above_100k_tokens?: number;
  readonly cache_creation_input_token_cost_above_1hr_above_100k_tokens?: number;
  readonly input_cost_per_token_above_200k_tokens?: number;
  readonly output_cost_per_token_above_200k_tokens?: number;
  readonly cache_read_input_token_cost_above_200k_tokens?: number;
  readonly cache_creation_input_token_cost_above_200k_tokens?: number;
  readonly cache_creation_input_token_cost_above_1hr_above_200k_tokens?: number;
  readonly input_cost_per_token_above_256k_tokens?: number;
  readonly output_cost_per_token_above_256k_tokens?: number;
  readonly cache_read_input_token_cost_above_256k_tokens?: number;
  readonly input_cost_per_token_above_272k_tokens?: number;
  readonly output_cost_per_token_above_272k_tokens?: number;
  readonly cache_read_input_token_cost_above_272k_tokens?: number;
  readonly cache_creation_input_token_cost_above_272k_tokens?: number;
  readonly cache_creation_input_token_cost_above_1hr_above_272k_tokens?: number;
  readonly input_cost_per_token_above_512k_tokens?: number;
  readonly output_cost_per_token_above_512k_tokens?: number;
  readonly cache_read_input_token_cost_above_512k_tokens?: number;
  readonly provider_specific_entry?: {
    readonly fast?: number;
  };
  /** When true, requests whose prompt length cannot be determined bill conservatively at the long-context tier. */
  readonly default_long_context_when_unknown?: boolean;
}

function gptLongContext272k(
  inputPerMillion: number,
  outputPerMillion: number,
  cacheReadPerMillion: number,
  options?: {
    readonly cacheWritePerMillion?: number;
    readonly cacheWriteLongPerMillion?: number;
    readonly fastMultiple?: number;
  },
): BundledLiteLlmRateEntry {
  const input = inputPerMillion / 1_000_000;
  const output = outputPerMillion / 1_000_000;
  const cacheRead = cacheReadPerMillion / 1_000_000;
  const cacheWrite = (options?.cacheWritePerMillion ?? inputPerMillion) / 1_000_000;
  const cacheWriteLong =
    options?.cacheWriteLongPerMillion !== undefined
      ? options.cacheWriteLongPerMillion / 1_000_000
      : undefined;
  return {
    input_cost_per_token: input,
    output_cost_per_token: output,
    cache_read_input_token_cost: cacheRead,
    cache_creation_input_token_cost: cacheWrite,
    ...(cacheWriteLong === undefined
      ? {}
      : { cache_creation_input_token_cost_above_1hr: cacheWriteLong }),
    // OpenAI official >272k long-context tier: 2x input & cache, 1.5x output
    input_cost_per_token_above_272k_tokens: input * 2,
    output_cost_per_token_above_272k_tokens: output * 1.5,
    cache_read_input_token_cost_above_272k_tokens: cacheRead * 2,
    cache_creation_input_token_cost_above_272k_tokens: cacheWrite * 2,
    ...(cacheWriteLong === undefined
      ? {}
      : { cache_creation_input_token_cost_above_1hr_above_272k_tokens: cacheWriteLong * 2 }),
    ...(options?.fastMultiple === undefined
      ? {}
      : { provider_specific_entry: { fast: options.fastMultiple } }),
    default_long_context_when_unknown: true,
  };
}

function deepSeekPeakOffPeak(
  peakInputPerMillion: number,
  peakOutputPerMillion: number,
  peakCacheReadPerMillion: number,
): BundledLiteLlmRateEntry {
  const input = peakInputPerMillion / 1_000_000;
  const output = peakOutputPerMillion / 1_000_000;
  const cacheRead = peakCacheReadPerMillion / 1_000_000;
  return {
    // Base rates are Peak (Mon-Fri 01:00-04:00 & 06:00-10:00 UTC), so missing timestamps default to Peak
    input_cost_per_token: input,
    output_cost_per_token: output,
    cache_read_input_token_cost: cacheRead,
    cache_creation_input_token_cost: input,
    // Off-Peak (all other UTC hours + Sat/Sun): official 50% discount
    input_cost_per_token_off_peak: input * 0.5,
    output_cost_per_token_off_peak: output * 0.5,
    cache_read_input_token_cost_off_peak: cacheRead * 0.5,
    cache_creation_input_token_cost_off_peak: input * 0.5,
  };
}

function grok200kTier(
  inputPerMillion: number,
  outputPerMillion: number,
  cacheReadPerMillion: number,
): BundledLiteLlmRateEntry {
  const input = inputPerMillion / 1_000_000;
  const output = outputPerMillion / 1_000_000;
  const cacheRead = cacheReadPerMillion / 1_000_000;
  return {
    input_cost_per_token: input,
    output_cost_per_token: output,
    cache_read_input_token_cost: cacheRead,
    cache_creation_input_token_cost: input,
    // xAI official >200k long-context tier: 2x input, output & cache read
    input_cost_per_token_above_200k_tokens: input * 2,
    output_cost_per_token_above_200k_tokens: output * 2,
    cache_read_input_token_cost_above_200k_tokens: cacheRead * 2,
  };
}

export const BUNDLED_LITELLM_RATES_DOCUMENT: Readonly<Record<string, BundledLiteLlmRateEntry>> = {
  // =========================================================================
  // Anthropic Claude (2026-08 ~ 2026-12 official + 4.x / 3.x)
  // Cache writes: 5m = 1.25x input, 1h = 2.0x input
  // =========================================================================
  "claude-fable-5-2": {
    input_cost_per_token: 8e-6,
    output_cost_per_token: 40e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 10e-6,
    cache_creation_input_token_cost_above_1hr: 16e-6,
  },
  "claude-fable-5-1": {
    input_cost_per_token: 8e-6,
    output_cost_per_token: 40e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 10e-6,
    cache_creation_input_token_cost_above_1hr: 16e-6,
  },
  "claude-fable-5": {
    input_cost_per_token: 8e-6,
    output_cost_per_token: 40e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 10e-6,
    cache_creation_input_token_cost_above_1hr: 16e-6,
  },
  "claude-mythos-5-2": {
    input_cost_per_token: 8e-6,
    output_cost_per_token: 40e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 10e-6,
    cache_creation_input_token_cost_above_1hr: 16e-6,
  },
  "claude-opus-5-6": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 5e-6,
    cache_creation_input_token_cost_above_1hr: 8e-6,
    provider_specific_entry: { fast: 2 },
  },
  "claude-sonnet-5-6": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 2.5e-6,
    cache_creation_input_token_cost_above_1hr: 4e-6,
  },
  "claude-opus-5-5": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 5e-6,
    cache_creation_input_token_cost_above_1hr: 8e-6,
    provider_specific_entry: { fast: 2 },
  },
  "claude-opus-5": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 5e-6,
    cache_creation_input_token_cost_above_1hr: 8e-6,
    provider_specific_entry: { fast: 2 },
  },
  "claude-sonnet-5-5": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 2.5e-6,
    cache_creation_input_token_cost_above_1hr: 4e-6,
  },
  "claude-sonnet-5": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 2.5e-6,
    cache_creation_input_token_cost_above_1hr: 4e-6,
  },
  "claude-haiku-5-5": {
    input_cost_per_token: 0.1e-6,
    output_cost_per_token: 0.5e-6,
    cache_read_input_token_cost: 0.01e-6,
    cache_creation_input_token_cost: 0.125e-6,
    cache_creation_input_token_cost_above_1hr: 0.2e-6,
    // Official >100k long-context tier for Haiku 5.5
    input_cost_per_token_above_100k_tokens: 0.5e-6,
    output_cost_per_token_above_100k_tokens: 2.5e-6,
    cache_read_input_token_cost_above_100k_tokens: 0.05e-6,
    cache_creation_input_token_cost_above_100k_tokens: 0.625e-6,
    cache_creation_input_token_cost_above_1hr_above_100k_tokens: 1e-6,
  },
  "claude-opus-4-8": {
    input_cost_per_token: 5e-6,
    output_cost_per_token: 25e-6,
    cache_read_input_token_cost: 0.5e-6,
    cache_creation_input_token_cost: 6.25e-6,
    cache_creation_input_token_cost_above_1hr: 10e-6,
  },
  "claude-opus-4-7": {
    input_cost_per_token: 5e-6,
    output_cost_per_token: 25e-6,
    cache_read_input_token_cost: 0.5e-6,
    cache_creation_input_token_cost: 6.25e-6,
    cache_creation_input_token_cost_above_1hr: 10e-6,
  },
  "claude-opus-4-6": {
    input_cost_per_token: 15e-6,
    output_cost_per_token: 75e-6,
    cache_read_input_token_cost: 1.5e-6,
    cache_creation_input_token_cost: 18.75e-6,
    cache_creation_input_token_cost_above_1hr: 30e-6,
  },
  "claude-sonnet-4-6": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
    input_cost_per_token_above_200k_tokens: 6e-6,
    output_cost_per_token_above_200k_tokens: 22.5e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.6e-6,
    cache_creation_input_token_cost_above_200k_tokens: 7.5e-6,
    cache_creation_input_token_cost_above_1hr_above_200k_tokens: 12e-6,
  },
  "claude-opus-4-5": {
    input_cost_per_token: 15e-6,
    output_cost_per_token: 75e-6,
    cache_read_input_token_cost: 1.5e-6,
    cache_creation_input_token_cost: 18.75e-6,
    cache_creation_input_token_cost_above_1hr: 30e-6,
  },
  "claude-sonnet-4-5": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
    input_cost_per_token_above_200k_tokens: 6e-6,
    output_cost_per_token_above_200k_tokens: 22.5e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.6e-6,
    cache_creation_input_token_cost_above_200k_tokens: 7.5e-6,
    cache_creation_input_token_cost_above_1hr_above_200k_tokens: 12e-6,
  },
  "claude-haiku-4-5": {
    input_cost_per_token: 0.8e-6,
    output_cost_per_token: 4e-6,
    cache_read_input_token_cost: 0.08e-6,
    cache_creation_input_token_cost: 1e-6,
    cache_creation_input_token_cost_above_1hr: 1.6e-6,
  },
  "claude-opus-4-1": {
    input_cost_per_token: 15e-6,
    output_cost_per_token: 75e-6,
    cache_read_input_token_cost: 1.5e-6,
    cache_creation_input_token_cost: 18.75e-6,
    cache_creation_input_token_cost_above_1hr: 30e-6,
  },
  "claude-opus-4": {
    input_cost_per_token: 15e-6,
    output_cost_per_token: 75e-6,
    cache_read_input_token_cost: 1.5e-6,
    cache_creation_input_token_cost: 18.75e-6,
    cache_creation_input_token_cost_above_1hr: 30e-6,
  },
  "claude-sonnet-4": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
    input_cost_per_token_above_200k_tokens: 6e-6,
    output_cost_per_token_above_200k_tokens: 22.5e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.6e-6,
    cache_creation_input_token_cost_above_200k_tokens: 7.5e-6,
    cache_creation_input_token_cost_above_1hr_above_200k_tokens: 12e-6,
  },
  "claude-3-7-sonnet": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
  },
  "claude-3-5-sonnet": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
  },
  "claude-3-5-haiku": {
    input_cost_per_token: 0.8e-6,
    output_cost_per_token: 4e-6,
    cache_read_input_token_cost: 0.08e-6,
    cache_creation_input_token_cost: 1e-6,
    cache_creation_input_token_cost_above_1hr: 1.6e-6,
  },

  // =========================================================================
  // OpenAI / Codex (2026-08 ~ 2026-12 official GPT-6.3 / 6.2 / 6 / 5.6 / 5.4 / 5.x / 4.x / o-series)
  // >272k long-context: 2x input & cache, 1.5x output; unknown prompt defaults to long-context
  // =========================================================================
  "gpt-6.3-astra": gptLongContext272k(8, 40, 0.4, {
    cacheWritePerMillion: 10,
    cacheWriteLongPerMillion: 20,
    fastMultiple: 2,
  }),
  "gpt-6.3-sol": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-6.3": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-6.2-astra": gptLongContext272k(8, 40, 0.4, {
    cacheWritePerMillion: 10,
    cacheWriteLongPerMillion: 20,
    fastMultiple: 2,
  }),
  "gpt-6.2-sol": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-6.2": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-6.1-astra": gptLongContext272k(8, 40, 0.4, {
    cacheWritePerMillion: 10,
    cacheWriteLongPerMillion: 20,
    fastMultiple: 2,
  }),
  "gpt-6.1-sol": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-6.1-terra": gptLongContext272k(5, 25, 0.25, {
    cacheWritePerMillion: 6.25,
    cacheWriteLongPerMillion: 12.5,
    fastMultiple: 2,
  }),
  "gpt-6-astra": gptLongContext272k(8, 40, 0.4, {
    cacheWritePerMillion: 10,
    cacheWriteLongPerMillion: 20,
    fastMultiple: 2,
  }),
  "gpt-6-sol": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-6-luna": gptLongContext272k(0.1, 0.5, 0.01, {
    cacheWritePerMillion: 0.125,
    cacheWriteLongPerMillion: 0.25,
    fastMultiple: 2,
  }),
  "gpt-6": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-5.6-sol": gptLongContext272k(2, 10, 0.1, {
    cacheWritePerMillion: 2.5,
    cacheWriteLongPerMillion: 5,
    fastMultiple: 2,
  }),
  "gpt-5.6-terra": gptLongContext272k(5, 25, 0.25, {
    cacheWritePerMillion: 6.25,
    cacheWriteLongPerMillion: 12.5,
    fastMultiple: 2,
  }),
  "gpt-5.6-luna": gptLongContext272k(0.15, 0.75, 0.015, {
    cacheWritePerMillion: 0.1875,
    fastMultiple: 2,
  }),
  "gpt-5.4-pro": gptLongContext272k(15, 60, 1.5, { fastMultiple: 2 }),
  "gpt-5.4": gptLongContext272k(2.5, 15, 0.25, { fastMultiple: 2 }),
  "gpt-5.4-codex": gptLongContext272k(2.5, 15, 0.25, { fastMultiple: 2 }),
  "gpt-5.4-mini": gptLongContext272k(0.4, 2.4, 0.04),
  "gpt-5.4-nano": gptLongContext272k(0.1, 0.6, 0.01),
  "gpt-5.3-codex": gptLongContext272k(1.75, 14, 0.175, { fastMultiple: 2 }),
  "gpt-5.2-pro": gptLongContext272k(12, 48, 1.2, { fastMultiple: 2 }),
  "gpt-5.2-codex": gptLongContext272k(1.75, 14, 0.175, { fastMultiple: 2 }),
  "gpt-5.2": gptLongContext272k(1.75, 14, 0.175, { fastMultiple: 2 }),
  "gpt-5.1-codex": gptLongContext272k(1.25, 10, 0.125, { fastMultiple: 2 }),
  "gpt-5.1": gptLongContext272k(1.25, 10, 0.125, { fastMultiple: 2 }),
  "gpt-5-codex": gptLongContext272k(1.25, 10, 0.125, { fastMultiple: 2 }),
  "gpt-5": gptLongContext272k(1.25, 10, 0.125, { fastMultiple: 2 }),
  "gpt-5-mini": {
    input_cost_per_token: 0.25e-6,
    output_cost_per_token: 2e-6,
    cache_read_input_token_cost: 0.025e-6,
    cache_creation_input_token_cost: 0.25e-6,
  },
  "gpt-5-nano": {
    input_cost_per_token: 0.05e-6,
    output_cost_per_token: 0.4e-6,
    cache_read_input_token_cost: 0.005e-6,
    cache_creation_input_token_cost: 0.05e-6,
  },
  "gpt-4.1": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 8e-6,
    cache_read_input_token_cost: 0.5e-6,
    cache_creation_input_token_cost: 2e-6,
  },
  "gpt-4.1-mini": {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 1.6e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 0.4e-6,
  },
  "gpt-4.1-nano": {
    input_cost_per_token: 0.1e-6,
    output_cost_per_token: 0.4e-6,
    cache_read_input_token_cost: 0.025e-6,
    cache_creation_input_token_cost: 0.1e-6,
  },
  "gpt-4o": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 1.25e-6,
    cache_creation_input_token_cost: 2.5e-6,
  },
  "gpt-4o-mini": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.6e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "o3-pro": {
    input_cost_per_token: 20e-6,
    output_cost_per_token: 80e-6,
    cache_read_input_token_cost: 5e-6,
    cache_creation_input_token_cost: 20e-6,
  },
  o3: {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 8e-6,
    cache_read_input_token_cost: 0.5e-6,
    cache_creation_input_token_cost: 2e-6,
  },
  "o3-mini": {
    input_cost_per_token: 1.1e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.55e-6,
    cache_creation_input_token_cost: 1.1e-6,
  },
  "o4-mini": {
    input_cost_per_token: 1.1e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.275e-6,
    cache_creation_input_token_cost: 1.1e-6,
  },

  // =========================================================================
  // Google Gemini (2026-08 ~ 2026-12 official Gemini 4 / 3.x / 2.x)
  // =========================================================================
  "gemini-4-carbon": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 4e-6,
  },
  "gemini-carbon": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 4e-6,
  },
  "gemini-4-argon": {
    input_cost_per_token: 4e-6,
    output_cost_per_token: 20e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 4e-6,
  },
  "gemini-4-neon": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 3e-6,
  },
  "gemini-neon": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 3e-6,
  },
  "gemini-4-helium": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "gemini-helium": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "gemini-4-hydrogen": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "gemini-hydrogen": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "gemini-4-pro": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 3e-6,
  },
  "gemini-4-flash": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "gemini-3.8-flash": {
    input_cost_per_token: 0.75e-6,
    output_cost_per_token: 3.75e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 0.75e-6,
  },
  "gemini-3.7-flash": {
    input_cost_per_token: 0.5e-6,
    output_cost_per_token: 3e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.5e-6,
  },
  "gemini-3.6-flash": {
    input_cost_per_token: 0.75e-6,
    output_cost_per_token: 3.75e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 0.75e-6,
  },
  "gemini-3.5-flash": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 9e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "gemini-3.5-flash-lite": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 2.5e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "gemini-3.1-pro": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 12e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 2e-6,
    input_cost_per_token_above_200k_tokens: 4e-6,
    output_cost_per_token_above_200k_tokens: 18e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.4e-6,
  },
  "gemini-3.1-flash-lite": {
    input_cost_per_token: 0.25e-6,
    output_cost_per_token: 1.5e-6,
    cache_read_input_token_cost: 0.025e-6,
    cache_creation_input_token_cost: 0.25e-6,
  },
  "gemini-3-pro": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 12e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 2e-6,
    input_cost_per_token_above_200k_tokens: 4e-6,
    output_cost_per_token_above_200k_tokens: 18e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.4e-6,
  },
  "gemini-3-flash": {
    input_cost_per_token: 0.5e-6,
    output_cost_per_token: 3e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.5e-6,
  },
  "gemini-3-flash-preview": {
    input_cost_per_token: 0.5e-6,
    output_cost_per_token: 3e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.5e-6,
  },
  "gemini-2.5-pro": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.31e-6,
    cache_creation_input_token_cost: 1.25e-6,
    input_cost_per_token_above_200k_tokens: 2.5e-6,
    output_cost_per_token_above_200k_tokens: 15e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.625e-6,
  },
  "gemini-2.5-flash": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 2.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "gemini-2.5-flash-lite": {
    input_cost_per_token: 0.1e-6,
    output_cost_per_token: 0.4e-6,
    cache_read_input_token_cost: 0.025e-6,
    cache_creation_input_token_cost: 0.1e-6,
  },
  "gemini-2.0-flash": {
    input_cost_per_token: 0.1e-6,
    output_cost_per_token: 0.4e-6,
    cache_read_input_token_cost: 0.025e-6,
    cache_creation_input_token_cost: 0.1e-6,
  },

  // =========================================================================
  // DeepSeek (Official API & DSH — Peak / Off-Peak UTC billing on V4 series)
  // Peak = Mon-Fri 01:00-04:00 & 06:00-10:00 UTC (default when timestamp missing)
  // Off-Peak = all other UTC hours + Sat/Sun (50% off)
  // =========================================================================
  "deepseek-v4-pro": deepSeekPeakOffPeak(1.32, 3.96, 0.044),
  "deepseek-v4-pro-0813": deepSeekPeakOffPeak(1.32, 3.96, 0.044),
  "deepseek-v4": deepSeekPeakOffPeak(1.32, 3.96, 0.044),
  "deepseek-flash": deepSeekPeakOffPeak(0.3, 1.2, 0.006),
  "deepseek-v4.1-flash": deepSeekPeakOffPeak(0.3, 1.2, 0.006),
  "deepseek-v4.1-flash-1017": deepSeekPeakOffPeak(0.3, 1.2, 0.006),
  "deepseek-v4-flash": deepSeekPeakOffPeak(0.3, 1.2, 0.006),
  "deepseek-v3.2": {
    input_cost_per_token: 0.28e-6,
    output_cost_per_token: 0.42e-6,
    cache_read_input_token_cost: 0.028e-6,
    cache_creation_input_token_cost: 0.28e-6,
  },
  "deepseek-v3.2-exp": {
    input_cost_per_token: 0.28e-6,
    output_cost_per_token: 0.42e-6,
    cache_read_input_token_cost: 0.028e-6,
    cache_creation_input_token_cost: 0.28e-6,
  },
  "deepseek-v3.1": {
    input_cost_per_token: 0.28e-6,
    output_cost_per_token: 0.42e-6,
    cache_read_input_token_cost: 0.028e-6,
    cache_creation_input_token_cost: 0.28e-6,
  },
  "deepseek-chat": {
    input_cost_per_token: 0.28e-6,
    output_cost_per_token: 0.42e-6,
    cache_read_input_token_cost: 0.028e-6,
    cache_creation_input_token_cost: 0.28e-6,
  },
  "deepseek-reasoner": {
    input_cost_per_token: 0.55e-6,
    output_cost_per_token: 2.19e-6,
    cache_read_input_token_cost: 0.14e-6,
    cache_creation_input_token_cost: 0.55e-6,
  },
  "deepseek-v3": {
    input_cost_per_token: 0.27e-6,
    output_cost_per_token: 1.1e-6,
    cache_read_input_token_cost: 0.07e-6,
    cache_creation_input_token_cost: 0.27e-6,
  },
  "deepseek-r1": {
    input_cost_per_token: 0.55e-6,
    output_cost_per_token: 2.19e-6,
    cache_read_input_token_cost: 0.14e-6,
    cache_creation_input_token_cost: 0.55e-6,
  },

  // =========================================================================
  // Zhipu GLM (Z.ai official 2026-08 ~ 2026-12)
  // =========================================================================
  "glm-5.4-max": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.26e-6,
    cache_creation_input_token_cost: 1.4e-6,
  },
  "glm-5.4": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.26e-6,
    cache_creation_input_token_cost: 1.4e-6,
  },
  "glm-5.3-max": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.26e-6,
    cache_creation_input_token_cost: 1.4e-6,
  },
  "glm-5.3": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.26e-6,
    cache_creation_input_token_cost: 1.4e-6,
  },
  "glm-5.3-flashx": {
    input_cost_per_token: 0.37e-6,
    output_cost_per_token: 1.25e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 0.37e-6,
  },
  "glm-5.3-flash": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.5e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "glm-5.2": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.26e-6,
    cache_creation_input_token_cost: 1.4e-6,
  },
  "glm-5.1": {
    input_cost_per_token: 1.4e-6,
    output_cost_per_token: 4.4e-6,
    cache_read_input_token_cost: 0.26e-6,
    cache_creation_input_token_cost: 1.4e-6,
  },
  "glm-5-max": {
    input_cost_per_token: 1.0e-6,
    output_cost_per_token: 3.2e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 1.0e-6,
  },
  "glm-5": {
    input_cost_per_token: 1.0e-6,
    output_cost_per_token: 3.2e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 1.0e-6,
  },
  "glm-4.7": {
    input_cost_per_token: 0.6e-6,
    output_cost_per_token: 2.2e-6,
    cache_read_input_token_cost: 0.11e-6,
    cache_creation_input_token_cost: 0.6e-6,
  },
  "glm-4.7-flashx": {
    input_cost_per_token: 0.07e-6,
    output_cost_per_token: 0.4e-6,
    cache_read_input_token_cost: 0.01e-6,
    cache_creation_input_token_cost: 0.07e-6,
  },
  "glm-4.7-flash": {
    input_cost_per_token: 0,
    output_cost_per_token: 0,
    cache_read_input_token_cost: 0,
    cache_creation_input_token_cost: 0,
  },
  "glm-4.6": {
    input_cost_per_token: 0.6e-6,
    output_cost_per_token: 2.2e-6,
    cache_read_input_token_cost: 0.11e-6,
    cache_creation_input_token_cost: 0.6e-6,
  },
  "glm-4.5": {
    input_cost_per_token: 0.6e-6,
    output_cost_per_token: 2.2e-6,
    cache_read_input_token_cost: 0.11e-6,
    cache_creation_input_token_cost: 0.6e-6,
  },
  "glm-4.5-air": {
    input_cost_per_token: 0.2e-6,
    output_cost_per_token: 1.1e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.2e-6,
  },
  "glm-4.5-flash": {
    input_cost_per_token: 0,
    output_cost_per_token: 0,
    cache_read_input_token_cost: 0,
    cache_creation_input_token_cost: 0,
  },

  // =========================================================================
  // Alibaba Qwen (DashScope / Model Studio official 2026-08 ~ 2026-12)
  // =========================================================================
  "qwen4-max": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 4.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "qwen4-35b-a3b": {
    input_cost_per_token: 0.06e-6,
    output_cost_per_token: 0.36e-6,
    cache_read_input_token_cost: 0.006e-6,
    cache_creation_input_token_cost: 0.06e-6,
  },
  "qwen3.8-max": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 6e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 2e-6,
  },
  "qwen3.8-flash": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.47e-6,
    cache_read_input_token_cost: 0.015e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "qwen3.7-plus": {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 1.6e-6,
    cache_read_input_token_cost: 0.04e-6,
    cache_creation_input_token_cost: 0.4e-6,
    // Official >256k long-context tier
    input_cost_per_token_above_256k_tokens: 1.2e-6,
    output_cost_per_token_above_256k_tokens: 4.8e-6,
    cache_read_input_token_cost_above_256k_tokens: 0.12e-6,
  },
  "qwen3.7-flash": {
    input_cost_per_token: 0.05e-6,
    output_cost_per_token: 0.25e-6,
    cache_read_input_token_cost: 0.005e-6,
    cache_creation_input_token_cost: 0.05e-6,
  },
  "qwen3.5-plus": {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 2.4e-6,
    cache_read_input_token_cost: 0.115e-6,
    cache_creation_input_token_cost: 0.4e-6,
    input_cost_per_token_above_256k_tokens: 1.2e-6,
    output_cost_per_token_above_256k_tokens: 4.8e-6,
    cache_read_input_token_cost_above_256k_tokens: 0.12e-6,
  },
  "qwen3.5-flash": {
    input_cost_per_token: 0.05e-6,
    output_cost_per_token: 0.25e-6,
    cache_read_input_token_cost: 0.005e-6,
    cache_creation_input_token_cost: 0.05e-6,
  },
  "qwen3-max": {
    input_cost_per_token: 1.2e-6,
    output_cost_per_token: 6e-6,
    cache_read_input_token_cost: 0.24e-6,
    cache_creation_input_token_cost: 1.2e-6,
  },
  "qwen3-coder-plus": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 5e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 1e-6,
  },
  "qwen3-coder": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.5e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "qwen3-coder-flash": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.5e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "qwen3-plus": {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.08e-6,
    cache_creation_input_token_cost: 0.4e-6,
  },
  "qwen3-flash": {
    input_cost_per_token: 0.05e-6,
    output_cost_per_token: 0.4e-6,
    cache_read_input_token_cost: 0.01e-6,
    cache_creation_input_token_cost: 0.05e-6,
  },
  "qwen-max": {
    input_cost_per_token: 1.6e-6,
    output_cost_per_token: 6.4e-6,
    cache_read_input_token_cost: 0.32e-6,
    cache_creation_input_token_cost: 1.6e-6,
  },
  "qwen-plus": {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.08e-6,
    cache_creation_input_token_cost: 0.4e-6,
  },
  "qwen-turbo": {
    input_cost_per_token: 0.05e-6,
    output_cost_per_token: 0.2e-6,
    cache_read_input_token_cost: 0.01e-6,
    cache_creation_input_token_cost: 0.05e-6,
  },

  // =========================================================================
  // Moonshot Kimi (official 2026-08 ~ 2026-12)
  // =========================================================================
  "kimi-k3.1-pro": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 2e-6,
  },
  "kimi-k3": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3e-6,
  },
  "kimi-k2.7-code": {
    input_cost_per_token: 0.95e-6,
    output_cost_per_token: 4e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 0.95e-6,
  },
  "kimi-k2.7": {
    input_cost_per_token: 0.95e-6,
    output_cost_per_token: 4e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 0.95e-6,
  },
  "kimi-k2.6": {
    input_cost_per_token: 0.95e-6,
    output_cost_per_token: 4e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 0.95e-6,
  },
  "kimi-k2.5": {
    input_cost_per_token: 0.6e-6,
    output_cost_per_token: 2.5e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 0.6e-6,
  },
  "kimi-k2": {
    input_cost_per_token: 0.6e-6,
    output_cost_per_token: 2.5e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 0.6e-6,
  },
  "kimi-for-coding": {
    input_cost_per_token: 0.6e-6,
    output_cost_per_token: 2.5e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 0.6e-6,
  },

  // =========================================================================
  // MiniMax (official 2026-08 ~ 2026-12)
  // =========================================================================
  "minimax-m4": {
    input_cost_per_token: 0.8e-6,
    output_cost_per_token: 3.1e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.8e-6,
  },
  "MiniMax-M4": {
    input_cost_per_token: 0.8e-6,
    output_cost_per_token: 3.1e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.8e-6,
  },
  "minimax-m4-highspeed": {
    input_cost_per_token: 1.6e-6,
    output_cost_per_token: 6.2e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 1.6e-6,
  },
  "MiniMax-M4-Highspeed": {
    input_cost_per_token: 1.6e-6,
    output_cost_per_token: 6.2e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 1.6e-6,
  },
  "minimax-m3.1": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "minimax-m3.1-flash": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.6e-6,
    cache_read_input_token_cost: 0.015e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "MiniMax-M3.1-Flash": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.6e-6,
    cache_read_input_token_cost: 0.015e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "minimax-m3": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
    // Official >512k long-context tier (2x)
    input_cost_per_token_above_512k_tokens: 0.6e-6,
    output_cost_per_token_above_512k_tokens: 2.4e-6,
    cache_read_input_token_cost_above_512k_tokens: 0.06e-6,
  },
  "minimax-m2.7": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "MiniMax-M2.5": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "minimax-m2.1": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "minimax-m2": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 1.2e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },
  "minimax-m1": {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 2.2e-6,
    cache_read_input_token_cost: 0.04e-6,
    cache_creation_input_token_cost: 0.4e-6,
  },

  // =========================================================================
  // xAI Grok (official 2026-08 ~ 2026-12; >200k = 2x)
  // =========================================================================
  "grok-4.7": grok200kTier(2, 6, 0.5),
  "grok-4.6": grok200kTier(2, 6, 0.5),
  "grok-4.5": grok200kTier(2, 6, 0.3),
  "grok-4.3": grok200kTier(1.25, 2.5, 0.2),
  "grok-4.20": grok200kTier(1.25, 2.5, 0.2),
  "grok-build-0.1": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 2e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 1e-6,
  },
  "grok-4": grok200kTier(2, 6, 0.5),
  "grok-4-fast": {
    input_cost_per_token: 0.2e-6,
    output_cost_per_token: 0.5e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.2e-6,
  },
  "grok-3": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.75e-6,
    cache_creation_input_token_cost: 3e-6,
  },
  "grok-3-mini": {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 0.5e-6,
    cache_read_input_token_cost: 0.075e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },

  // =========================================================================
  // ByteDance Doubao / Seed (official 2026-08 ~ 2026-12)
  // =========================================================================
  "doubao-seed-2.1-pro": {
    input_cost_per_token: 0.88e-6,
    output_cost_per_token: 4.41e-6,
    cache_read_input_token_cost: 0.18e-6,
    cache_creation_input_token_cost: 0.88e-6,
  },
  "doubao-seed-2.1-turbo": {
    input_cost_per_token: 0.44e-6,
    output_cost_per_token: 2.21e-6,
    cache_read_input_token_cost: 0.09e-6,
    cache_creation_input_token_cost: 0.44e-6,
  },
  "doubao-seed-2.0-mini": {
    input_cost_per_token: 0.08e-6,
    output_cost_per_token: 0.35e-6,
    cache_read_input_token_cost: 0.02e-6,
    cache_creation_input_token_cost: 0.08e-6,
  },
  "doubao-seed-2.0-flash": {
    input_cost_per_token: 0.08e-6,
    output_cost_per_token: 0.35e-6,
    cache_read_input_token_cost: 0.02e-6,
    cache_creation_input_token_cost: 0.08e-6,
  },
  "doubao-seed-1.6": {
    input_cost_per_token: 0.2e-6,
    output_cost_per_token: 0.8e-6,
    cache_read_input_token_cost: 0.04e-6,
    cache_creation_input_token_cost: 0.2e-6,
  },
  "doubao-1.5-pro": {
    input_cost_per_token: 0.2e-6,
    output_cost_per_token: 0.8e-6,
    cache_read_input_token_cost: 0.04e-6,
    cache_creation_input_token_cost: 0.2e-6,
  },

  // =========================================================================
  // Mistral (official 2026-08 ~ 2026-12)
  // =========================================================================
  "mistral-large-4": {
    input_cost_per_token: 1.36e-6,
    output_cost_per_token: 4.18e-6,
    cache_read_input_token_cost: 0.14e-6,
    cache_creation_input_token_cost: 1.36e-6,
  },
  "mistral-medium-3.5": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 0.15e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },
  "mistral-large-3": {
    input_cost_per_token: 0.5e-6,
    output_cost_per_token: 1.5e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.5e-6,
  },
  "mistral-small-4": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.6e-6,
    cache_read_input_token_cost: 0.015e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "ministral-3-14b": {
    input_cost_per_token: 0.2e-6,
    output_cost_per_token: 0.2e-6,
    cache_read_input_token_cost: 0.02e-6,
    cache_creation_input_token_cost: 0.2e-6,
  },
  "ministral-3-8b": {
    input_cost_per_token: 0.15e-6,
    output_cost_per_token: 0.15e-6,
    cache_read_input_token_cost: 0.015e-6,
    cache_creation_input_token_cost: 0.15e-6,
  },
  "mistral-large": {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 6e-6,
    cache_read_input_token_cost: 0.2e-6,
    cache_creation_input_token_cost: 2e-6,
  },
  devstral: {
    input_cost_per_token: 0.4e-6,
    output_cost_per_token: 2e-6,
    cache_read_input_token_cost: 0.04e-6,
    cache_creation_input_token_cost: 0.4e-6,
  },
  codestral: {
    input_cost_per_token: 0.3e-6,
    output_cost_per_token: 0.9e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.3e-6,
  },

  // =========================================================================
  // Meta Llama (official hosted reference 2026-08 ~ 2026-12)
  // =========================================================================
  "llama-4-maverick": {
    input_cost_per_token: 0.19e-6,
    output_cost_per_token: 0.7e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.19e-6,
  },
  "llama-4-scout": {
    input_cost_per_token: 0.1e-6,
    output_cost_per_token: 0.3e-6,
    cache_read_input_token_cost: 0.025e-6,
    cache_creation_input_token_cost: 0.1e-6,
  },
  "llama-3.3-70b-instruct": {
    input_cost_per_token: 0.25e-6,
    output_cost_per_token: 0.55e-6,
    cache_read_input_token_cost: 0.05e-6,
    cache_creation_input_token_cost: 0.25e-6,
  },
  "llama-3.1-8b-instruct": {
    input_cost_per_token: 0.03e-6,
    output_cost_per_token: 0.06e-6,
    cache_read_input_token_cost: 0.006e-6,
    cache_creation_input_token_cost: 0.03e-6,
  },

  // =========================================================================
  // StepFun (official 2026-08 ~ 2026-12)
  // =========================================================================
  "step-5": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 2.7e-6,
    cache_read_input_token_cost: 0.1e-6,
    cache_creation_input_token_cost: 1e-6,
  },
  "stepaudio-2.5-chat": {
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 3.5e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 1.5e-6,
  },

  // =========================================================================
  // Tencent Hunyuan 4 (2026-08 ~ 2026-12)
  // =========================================================================
  "tencent/hy4": {
    input_cost_per_token: 0.56e-6,
    output_cost_per_token: 2.24e-6,
    cache_read_input_token_cost: 0.11e-6,
    cache_creation_input_token_cost: 0.56e-6,
  },
  "hunyuan-4": {
    input_cost_per_token: 0.56e-6,
    output_cost_per_token: 2.24e-6,
    cache_read_input_token_cost: 0.11e-6,
    cache_creation_input_token_cost: 0.56e-6,
  },
  "hunyuan-4-flash": {
    input_cost_per_token: 0.14e-6,
    output_cost_per_token: 0.56e-6,
    cache_read_input_token_cost: 0.03e-6,
    cache_creation_input_token_cost: 0.14e-6,
  },
};
