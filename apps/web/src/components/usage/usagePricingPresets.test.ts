import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_USD_TO_CNY_RATE } from "@prismux/core-shared/usageFormat";

import {
  OFFICIAL_MODEL_PRICING_PRESETS,
  convertCurrencyRateStringToUsd,
  convertUsdRateStringToCurrency,
  resolveOfficialPresetUsdOverride,
} from "./usagePricingPresets";

describe("official dual-currency pricing presets", () => {
  it("includes latest 2026-12 flagship models including MiniMax M4 and M3.1-Flash", () => {
    const byModel = new Map(OFFICIAL_MODEL_PRICING_PRESETS.map((preset) => [preset.model, preset]));
    expect(byModel.size).toBe(OFFICIAL_MODEL_PRICING_PRESETS.length);

    const minimaxM4 = byModel.get("minimax-m4");
    expect(minimaxM4).toBeDefined();
    expect(minimaxM4?.usd).toMatchObject({
      inputCostPerMillionTokens: 0.8,
      outputCostPerMillionTokens: 3.1,
      cacheReadCostPerMillionTokens: 0.05,
    });
    expect(minimaxM4?.cny).toMatchObject({
      inputCostPerMillionTokens: 5,
      outputCostPerMillionTokens: 20,
      cacheReadCostPerMillionTokens: 0.3,
    });

    const minimaxFlash = byModel.get("minimax-m3.1-flash");
    expect(minimaxFlash).toBeDefined();
    expect(minimaxFlash?.usd).toMatchObject({
      inputCostPerMillionTokens: 0.15,
      outputCostPerMillionTokens: 0.6,
      cacheReadCostPerMillionTokens: 0.015,
    });
    expect(minimaxFlash?.cny).toMatchObject({
      inputCostPerMillionTokens: 1.08,
      outputCostPerMillionTokens: 4.32,
    });

    for (const requiredModel of [
      "gemini-4-helium",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-5-5",
      "gpt-6.3-astra",
      "gpt-6.3-sol",
      "gpt-6.2-astra",
      "minimax-m4-highspeed",
      "deepseek-v4-pro",
      "deepseek-v4.1-flash",
      "glm-5.4-max",
      "qwen4-max",
      "qwen4-35b-a3b",
      "kimi-k3.1-pro",
    ]) {
      expect(byModel.has(requiredModel), requiredModel).toBe(true);
    }
  });

  it("converts USD <-> CNY strings and native CNY presets cleanly", () => {
    expect(convertUsdRateStringToCurrency("2", "CNY", DEFAULT_USD_TO_CNY_RATE)).toBe("14.4");
    expect(convertCurrencyRateStringToUsd("14.4", "CNY", DEFAULT_USD_TO_CNY_RATE)).toBe("2");
    expect(convertUsdRateStringToCurrency("2", "USD")).toBe("2");
    expect(convertCurrencyRateStringToUsd("", "CNY")).toBe("");

    const minimaxM4 = OFFICIAL_MODEL_PRICING_PRESETS.find((p) => p.model === "minimax-m4")!;
    const usdStored = resolveOfficialPresetUsdOverride(minimaxM4, "CNY", DEFAULT_USD_TO_CNY_RATE);
    expect(usdStored.inputCostPerMillionTokens * DEFAULT_USD_TO_CNY_RATE).toBeCloseTo(5, 4);
    expect(usdStored.outputCostPerMillionTokens * DEFAULT_USD_TO_CNY_RATE).toBeCloseTo(20, 4);
  });
});
