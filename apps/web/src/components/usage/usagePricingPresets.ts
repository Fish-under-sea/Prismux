import type { UsageModelPriceOverride } from "@prismux/core-contracts";
import { DEFAULT_USD_TO_CNY_RATE, type UsageCurrency } from "@prismux/core-shared/usageFormat";

export interface OfficialModelPricingPreset {
  readonly model: string;
  readonly vendor: string;
  readonly usd: UsageModelPriceOverride;
  /** Official CNY rate per 1M tokens (native CN official price where published, else FX-converted). */
  readonly cny: UsageModelPriceOverride;
  readonly nativeCny: boolean;
}

const fxCny = (usd: UsageModelPriceOverride): UsageModelPriceOverride => {
  const round = (value: number) => Number((value * DEFAULT_USD_TO_CNY_RATE).toFixed(4));
  return {
    inputCostPerMillionTokens: round(usd.inputCostPerMillionTokens),
    outputCostPerMillionTokens: round(usd.outputCostPerMillionTokens),
    ...(usd.cacheReadCostPerMillionTokens === undefined
      ? {}
      : { cacheReadCostPerMillionTokens: round(usd.cacheReadCostPerMillionTokens) }),
    ...(usd.cacheWriteCostPerMillionTokens === undefined
      ? {}
      : { cacheWriteCostPerMillionTokens: round(usd.cacheWriteCostPerMillionTokens) }),
  };
};

const globalPreset = (
  model: string,
  vendor: string,
  usd: UsageModelPriceOverride,
): OfficialModelPricingPreset => ({
  model,
  vendor,
  usd,
  cny: fxCny(usd),
  nativeCny: false,
});

const dualOfficialPreset = (
  model: string,
  vendor: string,
  usd: UsageModelPriceOverride,
  cny: UsageModelPriceOverride,
): OfficialModelPricingPreset => ({
  model,
  vendor,
  usd,
  cny,
  nativeCny: true,
});

/**
 * Latest 2026-12 dual-currency official vendor pricing presets (per 1M tokens).
 * Keeps USD rates aligned with `apps/server/src/usage/bundledLitellmRates.ts` and
 * pairs CN vendors (MiniMax, DeepSeek, Zhipu GLM, Qwen, Kimi, Doubao, StepFun, Hunyuan)
 * with their published native CNY API rate cards.
 */
export const OFFICIAL_MODEL_PRICING_PRESETS: readonly OfficialModelPricingPreset[] = [
  // Google Gemini (2026-12 official)
  globalPreset("gemini-4-carbon", "Google", {
    inputCostPerMillionTokens: 4,
    outputCostPerMillionTokens: 20,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 4,
  }),
  globalPreset("gemini-4-argon", "Google", {
    inputCostPerMillionTokens: 4,
    outputCostPerMillionTokens: 20,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 4,
  }),
  globalPreset("gemini-4-neon", "Google", {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.15,
    cacheWriteCostPerMillionTokens: 3,
  }),
  globalPreset("gemini-4-helium", "Google", {
    inputCostPerMillionTokens: 1.5,
    outputCostPerMillionTokens: 7.5,
    cacheReadCostPerMillionTokens: 0.075,
    cacheWriteCostPerMillionTokens: 1.5,
  }),
  globalPreset("gemini-4-hydrogen", "Google", {
    inputCostPerMillionTokens: 1.5,
    outputCostPerMillionTokens: 7.5,
    cacheReadCostPerMillionTokens: 0.075,
    cacheWriteCostPerMillionTokens: 1.5,
  }),
  globalPreset("gemini-3.8-flash", "Google", {
    inputCostPerMillionTokens: 0.75,
    outputCostPerMillionTokens: 3.75,
    cacheReadCostPerMillionTokens: 0.075,
    cacheWriteCostPerMillionTokens: 0.75,
  }),
  globalPreset("gemini-3.5-flash", "Google", {
    inputCostPerMillionTokens: 1.5,
    outputCostPerMillionTokens: 9,
    cacheReadCostPerMillionTokens: 0.15,
    cacheWriteCostPerMillionTokens: 1.5,
  }),
  globalPreset("gemini-3.5-flash-lite", "Google", {
    inputCostPerMillionTokens: 0.3,
    outputCostPerMillionTokens: 2.5,
    cacheReadCostPerMillionTokens: 0.03,
    cacheWriteCostPerMillionTokens: 0.3,
  }),
  globalPreset("gemini-3.1-pro", "Google", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 12,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 2,
  }),
  globalPreset("gemini-2.5-pro", "Google", {
    inputCostPerMillionTokens: 1.25,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.31,
    cacheWriteCostPerMillionTokens: 1.25,
  }),
  globalPreset("gemini-2.5-flash", "Google", {
    inputCostPerMillionTokens: 0.3,
    outputCostPerMillionTokens: 2.5,
    cacheReadCostPerMillionTokens: 0.075,
    cacheWriteCostPerMillionTokens: 0.3,
  }),

  // Anthropic Claude (2026-12 official)
  globalPreset("claude-fable-5-2", "Anthropic", {
    inputCostPerMillionTokens: 8,
    outputCostPerMillionTokens: 40,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 10,
  }),
  globalPreset("claude-opus-5-6", "Anthropic", {
    inputCostPerMillionTokens: 4,
    outputCostPerMillionTokens: 20,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 5,
  }),
  globalPreset("claude-sonnet-5-6", "Anthropic", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.1,
    cacheWriteCostPerMillionTokens: 2.5,
  }),
  globalPreset("claude-opus-5-5", "Anthropic", {
    inputCostPerMillionTokens: 4,
    outputCostPerMillionTokens: 20,
    cacheReadCostPerMillionTokens: 0.2,
    cacheWriteCostPerMillionTokens: 5,
  }),
  globalPreset("claude-sonnet-5-5", "Anthropic", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.1,
    cacheWriteCostPerMillionTokens: 2.5,
  }),
  globalPreset("claude-haiku-5-5", "Anthropic", {
    inputCostPerMillionTokens: 0.1,
    outputCostPerMillionTokens: 0.5,
    cacheReadCostPerMillionTokens: 0.01,
    cacheWriteCostPerMillionTokens: 0.125,
  }),
  globalPreset("claude-opus-4-8", "Anthropic", {
    inputCostPerMillionTokens: 5,
    outputCostPerMillionTokens: 25,
    cacheReadCostPerMillionTokens: 0.5,
    cacheWriteCostPerMillionTokens: 6.25,
  }),
  globalPreset("claude-opus-4-6", "Anthropic", {
    inputCostPerMillionTokens: 15,
    outputCostPerMillionTokens: 75,
    cacheReadCostPerMillionTokens: 1.5,
    cacheWriteCostPerMillionTokens: 18.75,
  }),
  globalPreset("claude-sonnet-4-6", "Anthropic", {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.3,
    cacheWriteCostPerMillionTokens: 3.75,
  }),
  globalPreset("claude-haiku-4-5", "Anthropic", {
    inputCostPerMillionTokens: 0.8,
    outputCostPerMillionTokens: 4,
    cacheReadCostPerMillionTokens: 0.08,
    cacheWriteCostPerMillionTokens: 1,
  }),

  // OpenAI / Codex (2026-12 official)
  globalPreset("gpt-6.3-astra", "OpenAI", {
    inputCostPerMillionTokens: 8,
    outputCostPerMillionTokens: 40,
    cacheReadCostPerMillionTokens: 0.4,
    cacheWriteCostPerMillionTokens: 10,
  }),
  globalPreset("gpt-6.3-sol", "OpenAI", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.1,
    cacheWriteCostPerMillionTokens: 2.5,
  }),
  globalPreset("gpt-6.2-astra", "OpenAI", {
    inputCostPerMillionTokens: 8,
    outputCostPerMillionTokens: 40,
    cacheReadCostPerMillionTokens: 0.4,
    cacheWriteCostPerMillionTokens: 10,
  }),
  globalPreset("gpt-6.2-sol", "OpenAI", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 10,
    cacheReadCostPerMillionTokens: 0.1,
    cacheWriteCostPerMillionTokens: 2.5,
  }),
  globalPreset("gpt-6.1-terra", "OpenAI", {
    inputCostPerMillionTokens: 5,
    outputCostPerMillionTokens: 25,
    cacheReadCostPerMillionTokens: 0.25,
    cacheWriteCostPerMillionTokens: 6.25,
  }),
  globalPreset("gpt-6-luna", "OpenAI", {
    inputCostPerMillionTokens: 0.1,
    outputCostPerMillionTokens: 0.5,
    cacheReadCostPerMillionTokens: 0.01,
    cacheWriteCostPerMillionTokens: 0.125,
  }),
  globalPreset("gpt-5.4-pro", "OpenAI", {
    inputCostPerMillionTokens: 15,
    outputCostPerMillionTokens: 60,
    cacheReadCostPerMillionTokens: 1.5,
    cacheWriteCostPerMillionTokens: 15,
  }),
  globalPreset("gpt-5.4-codex", "OpenAI", {
    inputCostPerMillionTokens: 2.5,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.25,
    cacheWriteCostPerMillionTokens: 2.5,
  }),
  globalPreset("gpt-5.3-codex", "OpenAI", {
    inputCostPerMillionTokens: 1.75,
    outputCostPerMillionTokens: 14,
    cacheReadCostPerMillionTokens: 0.175,
    cacheWriteCostPerMillionTokens: 1.75,
  }),
  globalPreset("gpt-5-mini", "OpenAI", {
    inputCostPerMillionTokens: 0.25,
    outputCostPerMillionTokens: 2,
    cacheReadCostPerMillionTokens: 0.025,
    cacheWriteCostPerMillionTokens: 0.25,
  }),
  globalPreset("o3", "OpenAI", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 8,
    cacheReadCostPerMillionTokens: 0.5,
    cacheWriteCostPerMillionTokens: 2,
  }),
  globalPreset("o4-mini", "OpenAI", {
    inputCostPerMillionTokens: 1.1,
    outputCostPerMillionTokens: 4.4,
    cacheReadCostPerMillionTokens: 0.275,
    cacheWriteCostPerMillionTokens: 1.1,
  }),

  // DeepSeek (2026-12 official USD + native CNY)
  dualOfficialPreset(
    "deepseek-v4-pro",
    "DeepSeek",
    {
      inputCostPerMillionTokens: 1.32,
      outputCostPerMillionTokens: 3.96,
      cacheReadCostPerMillionTokens: 0.044,
      cacheWriteCostPerMillionTokens: 1.32,
    },
    {
      inputCostPerMillionTokens: 9,
      outputCostPerMillionTokens: 27,
      cacheReadCostPerMillionTokens: 0.3,
      cacheWriteCostPerMillionTokens: 9,
    },
  ),
  dualOfficialPreset(
    "deepseek-v4.1-flash",
    "DeepSeek",
    {
      inputCostPerMillionTokens: 0.3,
      outputCostPerMillionTokens: 1.2,
      cacheReadCostPerMillionTokens: 0.006,
      cacheWriteCostPerMillionTokens: 0.3,
    },
    {
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 8,
      cacheReadCostPerMillionTokens: 0.04,
      cacheWriteCostPerMillionTokens: 2,
    },
  ),
  dualOfficialPreset(
    "deepseek-reasoner",
    "DeepSeek",
    {
      inputCostPerMillionTokens: 0.55,
      outputCostPerMillionTokens: 2.19,
      cacheReadCostPerMillionTokens: 0.14,
      cacheWriteCostPerMillionTokens: 0.55,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 16,
      cacheReadCostPerMillionTokens: 1,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),
  dualOfficialPreset(
    "deepseek-chat",
    "DeepSeek",
    {
      inputCostPerMillionTokens: 0.28,
      outputCostPerMillionTokens: 0.42,
      cacheReadCostPerMillionTokens: 0.028,
      cacheWriteCostPerMillionTokens: 0.28,
    },
    {
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 3,
      cacheReadCostPerMillionTokens: 0.2,
      cacheWriteCostPerMillionTokens: 2,
    },
  ),

  // MiniMax (2026-12 official — includes M4 / M4-Highspeed & M3.1-Flash)
  dualOfficialPreset(
    "minimax-m4",
    "MiniMax",
    {
      inputCostPerMillionTokens: 0.8,
      outputCostPerMillionTokens: 3.1,
      cacheReadCostPerMillionTokens: 0.05,
      cacheWriteCostPerMillionTokens: 0.8,
    },
    {
      inputCostPerMillionTokens: 5,
      outputCostPerMillionTokens: 20,
      cacheReadCostPerMillionTokens: 0.3,
      cacheWriteCostPerMillionTokens: 5,
    },
  ),
  dualOfficialPreset(
    "minimax-m4-highspeed",
    "MiniMax",
    {
      inputCostPerMillionTokens: 1.6,
      outputCostPerMillionTokens: 6.2,
      cacheReadCostPerMillionTokens: 0.1,
      cacheWriteCostPerMillionTokens: 1.6,
    },
    {
      inputCostPerMillionTokens: 10,
      outputCostPerMillionTokens: 40,
      cacheReadCostPerMillionTokens: 0.6,
      cacheWriteCostPerMillionTokens: 10,
    },
  ),
  dualOfficialPreset(
    "minimax-m3.1-flash",
    "MiniMax",
    {
      inputCostPerMillionTokens: 0.15,
      outputCostPerMillionTokens: 0.6,
      cacheReadCostPerMillionTokens: 0.015,
      cacheWriteCostPerMillionTokens: 0.15,
    },
    {
      inputCostPerMillionTokens: 1.08,
      outputCostPerMillionTokens: 4.32,
      cacheReadCostPerMillionTokens: 0.11,
      cacheWriteCostPerMillionTokens: 1.08,
    },
  ),
  dualOfficialPreset(
    "minimax-m3.1",
    "MiniMax",
    {
      inputCostPerMillionTokens: 0.3,
      outputCostPerMillionTokens: 1.2,
      cacheReadCostPerMillionTokens: 0.03,
      cacheWriteCostPerMillionTokens: 0.3,
    },
    {
      inputCostPerMillionTokens: 2.1,
      outputCostPerMillionTokens: 8.4,
      cacheReadCostPerMillionTokens: 0.21,
      cacheWriteCostPerMillionTokens: 2.1,
    },
  ),
  dualOfficialPreset(
    "minimax-m3",
    "MiniMax",
    {
      inputCostPerMillionTokens: 0.3,
      outputCostPerMillionTokens: 1.2,
      cacheReadCostPerMillionTokens: 0.03,
      cacheWriteCostPerMillionTokens: 0.3,
    },
    {
      inputCostPerMillionTokens: 2.1,
      outputCostPerMillionTokens: 8.4,
      cacheReadCostPerMillionTokens: 0.21,
      cacheWriteCostPerMillionTokens: 2.1,
    },
  ),
  dualOfficialPreset(
    "minimax-m2.7",
    "MiniMax",
    {
      inputCostPerMillionTokens: 0.3,
      outputCostPerMillionTokens: 1.2,
      cacheReadCostPerMillionTokens: 0.03,
      cacheWriteCostPerMillionTokens: 0.3,
    },
    {
      inputCostPerMillionTokens: 2.1,
      outputCostPerMillionTokens: 8.4,
      cacheReadCostPerMillionTokens: 0.21,
      cacheWriteCostPerMillionTokens: 2.1,
    },
  ),

  // Zhipu GLM (2026-12 official)
  dualOfficialPreset(
    "glm-5.4-max",
    "Zhipu GLM",
    {
      inputCostPerMillionTokens: 1.4,
      outputCostPerMillionTokens: 4.4,
      cacheReadCostPerMillionTokens: 0.26,
      cacheWriteCostPerMillionTokens: 1.4,
    },
    {
      inputCostPerMillionTokens: 8,
      outputCostPerMillionTokens: 28,
      cacheReadCostPerMillionTokens: 1.5,
      cacheWriteCostPerMillionTokens: 8,
    },
  ),
  dualOfficialPreset(
    "glm-5.3-max",
    "Zhipu GLM",
    {
      inputCostPerMillionTokens: 1.4,
      outputCostPerMillionTokens: 4.4,
      cacheReadCostPerMillionTokens: 0.26,
      cacheWriteCostPerMillionTokens: 1.4,
    },
    {
      inputCostPerMillionTokens: 8,
      outputCostPerMillionTokens: 28,
      cacheReadCostPerMillionTokens: 1.5,
      cacheWriteCostPerMillionTokens: 8,
    },
  ),
  dualOfficialPreset(
    "glm-5.3-flashx",
    "Zhipu GLM",
    {
      inputCostPerMillionTokens: 0.37,
      outputCostPerMillionTokens: 1.25,
      cacheReadCostPerMillionTokens: 0.075,
      cacheWriteCostPerMillionTokens: 0.37,
    },
    {
      inputCostPerMillionTokens: 2.5,
      outputCostPerMillionTokens: 9,
      cacheReadCostPerMillionTokens: 0.5,
      cacheWriteCostPerMillionTokens: 2.5,
    },
  ),
  dualOfficialPreset(
    "glm-5-max",
    "Zhipu GLM",
    {
      inputCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 3.2,
      cacheReadCostPerMillionTokens: 0.2,
      cacheWriteCostPerMillionTokens: 1,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 18,
      cacheReadCostPerMillionTokens: 1,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),

  // Alibaba Qwen (2026-12 official)
  dualOfficialPreset(
    "qwen4-max",
    "Alibaba Qwen",
    {
      inputCostPerMillionTokens: 1.5,
      outputCostPerMillionTokens: 4.5,
      cacheReadCostPerMillionTokens: 0.075,
      cacheWriteCostPerMillionTokens: 1.5,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 16,
      cacheReadCostPerMillionTokens: 0.4,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),
  globalPreset("qwen4-35b-a3b", "Alibaba Qwen", {
    inputCostPerMillionTokens: 0.06,
    outputCostPerMillionTokens: 0.36,
    cacheReadCostPerMillionTokens: 0.006,
    cacheWriteCostPerMillionTokens: 0.06,
  }),
  dualOfficialPreset(
    "qwen3.8-max",
    "Alibaba Qwen",
    {
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 6,
      cacheReadCostPerMillionTokens: 0.2,
      cacheWriteCostPerMillionTokens: 2,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 16,
      cacheReadCostPerMillionTokens: 0.8,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),
  dualOfficialPreset(
    "qwen3.5-plus",
    "Alibaba Qwen",
    {
      inputCostPerMillionTokens: 0.4,
      outputCostPerMillionTokens: 2.4,
      cacheReadCostPerMillionTokens: 0.115,
      cacheWriteCostPerMillionTokens: 0.4,
    },
    {
      inputCostPerMillionTokens: 0.8,
      outputCostPerMillionTokens: 4.8,
      cacheReadCostPerMillionTokens: 0.2,
      cacheWriteCostPerMillionTokens: 0.8,
    },
  ),
  dualOfficialPreset(
    "qwen3-max",
    "Alibaba Qwen",
    {
      inputCostPerMillionTokens: 1.2,
      outputCostPerMillionTokens: 6,
      cacheReadCostPerMillionTokens: 0.24,
      cacheWriteCostPerMillionTokens: 1.2,
    },
    {
      inputCostPerMillionTokens: 2.5,
      outputCostPerMillionTokens: 10,
      cacheReadCostPerMillionTokens: 0.5,
      cacheWriteCostPerMillionTokens: 2.5,
    },
  ),
  dualOfficialPreset(
    "qwen3-coder-plus",
    "Alibaba Qwen",
    {
      inputCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 5,
      cacheReadCostPerMillionTokens: 0.2,
      cacheWriteCostPerMillionTokens: 1,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 16,
      cacheReadCostPerMillionTokens: 0.8,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),

  // Moonshot Kimi (2026-12 official)
  dualOfficialPreset(
    "kimi-k3.1-pro",
    "Moonshot Kimi",
    {
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 10,
      cacheReadCostPerMillionTokens: 0.2,
      cacheWriteCostPerMillionTokens: 2,
    },
    {
      inputCostPerMillionTokens: 14,
      outputCostPerMillionTokens: 70,
      cacheReadCostPerMillionTokens: 1.4,
      cacheWriteCostPerMillionTokens: 14,
    },
  ),
  dualOfficialPreset(
    "kimi-k3",
    "Moonshot Kimi",
    {
      inputCostPerMillionTokens: 3,
      outputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 0.3,
      cacheWriteCostPerMillionTokens: 3,
    },
    {
      inputCostPerMillionTokens: 20,
      outputCostPerMillionTokens: 100,
      cacheReadCostPerMillionTokens: 2,
      cacheWriteCostPerMillionTokens: 20,
    },
  ),
  dualOfficialPreset(
    "kimi-k2.7-code",
    "Moonshot Kimi",
    {
      inputCostPerMillionTokens: 0.95,
      outputCostPerMillionTokens: 4,
      cacheReadCostPerMillionTokens: 0.15,
      cacheWriteCostPerMillionTokens: 0.95,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 21,
      cacheReadCostPerMillionTokens: 0.7,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),

  // ByteDance Doubao / Seed
  dualOfficialPreset(
    "doubao-seed-2.1-pro",
    "ByteDance",
    {
      inputCostPerMillionTokens: 0.88,
      outputCostPerMillionTokens: 4.41,
      cacheReadCostPerMillionTokens: 0.18,
      cacheWriteCostPerMillionTokens: 0.88,
    },
    {
      inputCostPerMillionTokens: 6,
      outputCostPerMillionTokens: 30,
      cacheReadCostPerMillionTokens: 1.2,
      cacheWriteCostPerMillionTokens: 6,
    },
  ),
  dualOfficialPreset(
    "doubao-seed-2.1-turbo",
    "ByteDance",
    {
      inputCostPerMillionTokens: 0.44,
      outputCostPerMillionTokens: 2.21,
      cacheReadCostPerMillionTokens: 0.09,
      cacheWriteCostPerMillionTokens: 0.44,
    },
    {
      inputCostPerMillionTokens: 3,
      outputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 0.6,
      cacheWriteCostPerMillionTokens: 3,
    },
  ),

  // xAI Grok / Mistral / StepFun / Tencent Hunyuan
  globalPreset("grok-4.7", "xAI", {
    inputCostPerMillionTokens: 2,
    outputCostPerMillionTokens: 6,
    cacheReadCostPerMillionTokens: 0.5,
    cacheWriteCostPerMillionTokens: 2,
  }),
  globalPreset("grok-4-fast", "xAI", {
    inputCostPerMillionTokens: 0.2,
    outputCostPerMillionTokens: 0.5,
    cacheReadCostPerMillionTokens: 0.05,
    cacheWriteCostPerMillionTokens: 0.2,
  }),
  globalPreset("mistral-large-4", "Mistral", {
    inputCostPerMillionTokens: 1.36,
    outputCostPerMillionTokens: 4.18,
    cacheReadCostPerMillionTokens: 0.14,
    cacheWriteCostPerMillionTokens: 1.36,
  }),
  dualOfficialPreset(
    "step-5",
    "StepFun",
    {
      inputCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 2.7,
      cacheReadCostPerMillionTokens: 0.1,
      cacheWriteCostPerMillionTokens: 1,
    },
    {
      inputCostPerMillionTokens: 7,
      outputCostPerMillionTokens: 19,
      cacheReadCostPerMillionTokens: 0.7,
      cacheWriteCostPerMillionTokens: 7,
    },
  ),
  dualOfficialPreset(
    "hunyuan-4",
    "Tencent",
    {
      inputCostPerMillionTokens: 0.56,
      outputCostPerMillionTokens: 2.24,
      cacheReadCostPerMillionTokens: 0.11,
      cacheWriteCostPerMillionTokens: 0.56,
    },
    {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 16,
      cacheReadCostPerMillionTokens: 0.8,
      cacheWriteCostPerMillionTokens: 4,
    },
  ),
];

export function formatPresetRateNumber(value: number): string {
  return Number(value.toFixed(4)).toString();
}

export function convertUsdRateStringToCurrency(
  usdRate: string,
  currency: UsageCurrency,
  usdToCnyRate = DEFAULT_USD_TO_CNY_RATE,
): string {
  const trimmed = usdRate.trim();
  if (trimmed === "" || currency === "USD") return trimmed;
  const parsed = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(parsed) || parsed < 0) return trimmed;
  return formatPresetRateNumber(parsed * usdToCnyRate);
}

export function convertCurrencyRateStringToUsd(
  displayRate: string,
  currency: UsageCurrency,
  usdToCnyRate = DEFAULT_USD_TO_CNY_RATE,
): string {
  const trimmed = displayRate.trim();
  if (trimmed === "" || currency === "USD") return trimmed;
  const parsed = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(parsed) || parsed < 0) return trimmed;
  return formatPresetRateNumber(parsed / usdToCnyRate);
}

export function resolveOfficialPresetUsdOverride(
  preset: OfficialModelPricingPreset,
  presetCurrency: UsageCurrency,
  usdToCnyRate = DEFAULT_USD_TO_CNY_RATE,
): UsageModelPriceOverride {
  if (presetCurrency === "USD") return preset.usd;
  // Convert the official CNY rate card to USD ledger storage so display in CNY reproduces the exact native CNY rate.
  const toUsd = (cnyVal: number) => Number((cnyVal / usdToCnyRate).toFixed(6));
  return {
    inputCostPerMillionTokens: toUsd(preset.cny.inputCostPerMillionTokens),
    outputCostPerMillionTokens: toUsd(preset.cny.outputCostPerMillionTokens),
    ...(preset.cny.cacheReadCostPerMillionTokens === undefined
      ? {}
      : { cacheReadCostPerMillionTokens: toUsd(preset.cny.cacheReadCostPerMillionTokens) }),
    ...(preset.cny.cacheWriteCostPerMillionTokens === undefined
      ? {}
      : { cacheWriteCostPerMillionTokens: toUsd(preset.cny.cacheWriteCostPerMillionTokens) }),
  };
}
