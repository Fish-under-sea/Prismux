import { describe, expect, it } from "@effect/vitest";

import type { UsageSpeed } from "@prismux/provider-core/server/usage";
import { BUNDLED_LITELLM_RATES_DOCUMENT } from "./bundledLitellmRates.ts";
import {
  cacheSavingsUsd,
  createOverrideRateTable,
  isDeepSeekPeakUtc,
  lookupRate,
  mergeRateTables,
  parseRateTable,
  priceUsage,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

describe("usage pricing", () => {
  const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
  };
  const record = (
    model: string,
    reportedCostUsd: number | null = null,
    speed: UsageSpeed = "standard",
  ) => ({
    model,
    totals,
    reportedCostUsd,
    speed,
  });

  it("uses custom token rates ahead of public and provider-reported costs", () => {
    const table = parseRateTable({ "example-model": rate(1) });
    const overrides = createOverrideRateTable({
      "example-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
        cacheReadCostPerMillionTokens: 0.5,
        cacheWriteCostPerMillionTokens: 3,
      },
    });

    for (const reportedCostUsd of [null, 99]) {
      expect(priceUsage(table, record("example-model", reportedCostUsd), overrides)).toMatchObject({
        costUsd: 13.5,
        costSource: "modelPriced",
      });
    }
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(1.5);
  });

  it("falls back to the display model when the rate model is unlisted", () => {
    const table = parseRateTable({ "example-model": rate(1e-6, 0.1e-6) });
    const unlisted = { ...record("example-model"), rateModel: "reseller/example-model" };

    expect(priceUsage(table, unlisted)).toEqual(priceUsage(table, record("example-model")));
    expect(cacheSavingsUsd(table, unlisted)).toBeCloseTo(0.9);
  });

  it("prices unknown models offline and uses input prices for omitted cache rates", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
    });

    expect(priceUsage(table, record("example-model"), overrides)).toMatchObject({
      costUsd: 14,
      costSource: "modelPriced",
    });
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(0);
  });

  it("preserves explicit zero rates and matches only the exact trimmed model ID", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      " vendor/example-model[1m] ": {
        inputCostPerMillionTokens: 0,
        outputCostPerMillionTokens: 0,
      },
    });
    expect(priceUsage(table, record(" vendor/example-model[1m] ", 99), overrides)).toMatchObject({
      costUsd: 0,
      costSource: "modelPriced",
    });
    for (const model of [
      "example-model[1m]",
      "vendor/example-model",
      "vendor/Example-model[1m]",
      "other/example-model[1m]",
    ]) {
      expect(priceUsage(table, record(model), overrides).costSource).toBe("unpriced");
      expect(priceUsage(table, record(model, 99), overrides)).toEqual({
        costUsd: 99,
        costSource: "providerReported",
        categoryCostUsd: null,
        speedPremiumUsd: 0,
      });
    }
  });

  it("prices fast-mode requests at the model's published fast multiple", () => {
    const table = parseRateTable({
      "claude-opus-5-5": { ...rate(4e-6, 2e-7), provider_specific_entry: { fast: 2, us: 1.1 } },
      "claude-fable-5-1": { ...rate(1e-5, 2.5e-7), provider_specific_entry: { us: 1.1 } },
    });
    const overrides = createOverrideRateTable({
      "claude-opus-5-5": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 20 },
    });
    const cost = (model: string, speed: UsageSpeed, custom?: typeof overrides) =>
      priceUsage(table, record(model, null, speed), custom).costUsd;

    expect(cost("claude-opus-5-5", "fast")).toBeCloseTo(2 * cost("claude-opus-5-5", "standard"));
    expect(cacheSavingsUsd(table, record("claude-opus-5-5", null, "fast"))).toBeCloseTo(
      2 * cacheSavingsUsd(table, record("claude-opus-5-5")),
    );
    expect(cost("claude-fable-5-1", "fast")).toBe(cost("claude-fable-5-1", "standard"));
    expect(cost("claude-opus-5-5", "fast", overrides)).toBe(
      cost("claude-opus-5-5", "standard", overrides),
    );
  });

  it("splits cost by category and prices the speed premium", () => {
    const table = parseRateTable({
      "claude-opus-5-5": {
        ...rate(4e-6, 4e-7),
        cache_creation_input_token_cost: 5e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const split = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      input: expect.closeTo(input),
      cacheRead: expect.closeTo(cacheRead),
      cacheWrite: expect.closeTo(cacheWrite),
      output: expect.closeTo(output),
    });

    expect(priceUsage(table, record("claude-opus-5-5", null, "fast"))).toEqual({
      costUsd: expect.closeTo(58.8),
      costSource: "modelPriced",
      categoryCostUsd: split(8, 0.8, 10, 40),
      speedPremiumUsd: expect.closeTo(29.4),
    });
    expect(priceUsage(table, record("claude-opus-5-5", 29.4, "fast"))).toEqual({
      costUsd: 29.4,
      costSource: "providerReported",
      categoryCostUsd: split(4, 0.4, 5, 20),
      speedPremiumUsd: expect.closeTo(14.7),
    });
    expect(priceUsage(table, record("unknown-model", 29.4, "fast"))).toMatchObject({
      costUsd: 29.4,
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    });
  });

  it("prices Codex priority and ultrafast requests at their published tier rates", () => {
    const table = parseRateTable({
      "gpt-6-astra": {
        ...rate(1e-5, 1e-6),
        input_cost_per_token_priority: 2e-5,
        output_cost_per_token_priority: 1e-4,
        cache_read_input_token_cost_priority: 2e-6,
        input_cost_per_token_ultrafast: 6e-5,
        output_cost_per_token_ultrafast: 3e-4,
      },
      "gpt-6-sol": rate(2e-6, 2e-7),
    });
    const cost = (model: string, speed: UsageSpeed) =>
      priceUsage(table, record(model, null, speed)).costUsd;
    const standard = cost("gpt-6-astra", "standard");

    expect(cost("gpt-6-astra", "fast")).toBeCloseTo(2 * standard);
    expect(cost("gpt-6-astra", "ultrafast")).toBeCloseTo(6 * standard);
    expect(cacheSavingsUsd(table, record("gpt-6-astra", null, "ultrafast"))).toBeCloseTo(
      6 * cacheSavingsUsd(table, record("gpt-6-astra")),
    );
    expect(cost("gpt-6-sol", "ultrafast")).toBe(cost("gpt-6-sol", "standard"));
  });

  it("prices a request above the model's long-context threshold at its above-tier rates", () => {
    const table = parseRateTable({
      "claude-haiku-5-5": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 1e-7,
        cache_creation_input_token_cost: 1.25e-6,
        input_cost_per_token_above_100k_tokens: 2e-6,
        output_cost_per_token_above_100k_tokens: 7.5e-6,
        cache_read_input_token_cost_above_100k_tokens: 2e-7,
        cache_creation_input_token_cost_above_100k_tokens: 2.5e-6,
      },
      "gpt-6-sol": {
        ...rate(2e-6, 2e-7),
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        cache_read_input_token_cost_priority: 4e-7,
        input_cost_per_token_above_272k_tokens_priority: 8e-6,
        output_cost_per_token_above_272k_tokens_priority: 3e-5,
        cache_read_input_token_cost_above_272k_tokens_priority: 8e-7,
      },
    });
    const longRequest = (
      model: string,
      speed: UsageSpeed,
      totals: { uncached: number; cacheRead: number; cacheWrite: number; output: number },
    ) => ({
      model,
      speed,
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: totals.uncached,
        cachedInputTokens: totals.cacheRead,
        cacheCreationTokens: totals.cacheWrite,
        outputTokens: totals.output,
        reasoningTokens: 0,
      },
    });

    // The Claude prompt is input + cache read + cache write: 120K, above the 100K tier.
    expect
      .soft(
        priceUsage(
          table,
          longRequest("claude-haiku-5-5", "standard", {
            uncached: 10_000,
            cacheRead: 100_000,
            cacheWrite: 10_000,
            output: 1_000,
          }),
        ).costUsd,
      )
      .toBeCloseTo(10_000 * 2e-6 + 100_000 * 2e-7 + 10_000 * 2.5e-6 + 1_000 * 7.5e-6, 12);
    expect(
      priceUsage(
        table,
        longRequest("gpt-6-sol", "fast", {
          uncached: 20_000,
          cacheRead: 280_000,
          cacheWrite: 0,
          output: 1_000,
        }),
      ).costUsd,
    ).toBeCloseTo(20_000 * 8e-6 + 280_000 * 8e-7 + 1_000 * 3e-5, 12);
  });

  it("bills the long-context tier only above its threshold, filling missing tier fields from base", () => {
    const table = parseRateTable({
      "gpt-6-sol": {
        input_cost_per_token: 2e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 2e-7,
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        input_cost_per_token_above_272k_tokens: 4e-6,
      },
    });
    const cost = (prompt: number, speed: UsageSpeed = "standard") =>
      priceUsage(table, {
        model: "gpt-6-sol",
        speed,
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: prompt - 200_000,
          cachedInputTokens: 200_000,
          cacheCreationTokens: 0,
          outputTokens: 1_000,
          reasoningTokens: 0,
        },
      }).costUsd;

    expect(cost(272_000)).toBeCloseTo(72_000 * 2e-6 + 200_000 * 2e-7 + 1_000 * 1e-5, 12);
    // Output keeps the base rate; cache reads keep the base discount relative to input.
    expect(cost(272_001)).toBeCloseTo(72_001 * 4e-6 + 200_000 * 4e-7 + 1_000 * 1e-5, 12);
    // Without a priority long-context rate, priority requests keep the priority rate.
    expect(cost(272_001, "fast")).toBeCloseTo(72_001 * 4e-6 + 200_000 * 4e-7 + 1_000 * 2e-5, 12);
  });

  it("keeps the canonical Fable rate separate from DeepInfra in either order", () => {
    const canonical = ["claude-fable-5", rate(1e-5, 1e-6)] as const;
    const deepInfra = ["deepinfra/anthropic/claude-fable-5", rate(1e-5)] as const;

    for (const entries of [
      [canonical, deepInfra],
      [deepInfra, canonical],
    ]) {
      const table = parseRateTable(Object.fromEntries(entries));

      expect(lookupRate(table, "claude-fable-5")?.cacheReadCostPerToken).toBe(1e-6);
      expect(lookupRate(table, "deepinfra/anthropic/claude-fable-5")?.cacheReadCostPerToken).toBe(
        1e-5,
      );
      expect(lookupRate(table, "other/claude-fable-5")).toBeNull();
    }
  });

  it("prices a bracketed context-tier variant at the base model's rate", () => {
    const table = parseRateTable({ "claude-fable-5-1": rate(1e-5, 2.5e-7) });

    expect(lookupRate(table, "claude-fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "anthropic/Claude-Fable-5-1[1m]")).toBeNull();
  });

  it("adds a bare alias when every qualified entry has the same rate", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("keeps a bare alias when a reseller entry omits the fast tier", () => {
    const table = parseRateTable({
      "provider-a/example-model": {
        ...rate(1),
        input_cost_per_token_priority: 2,
        output_cost_per_token_priority: 10,
        input_cost_per_token_above_272k_tokens: 2,
        input_cost_per_token_above_272k_tokens_priority: 4,
        output_cost_per_token_above_272k_tokens_priority: 20,
      },
      "provider-b/example-model": { ...rate(1), input_cost_per_token_above_272k_tokens: 2 },
      "provider-c/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("leaves an ambiguous bare name unpriced", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(3),
    });

    expect(lookupRate(table, "provider-a/example-model")?.inputCostPerToken).toBe(1);
    expect(lookupRate(table, "provider-b/example-model")?.inputCostPerToken).toBe(3);
    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("prices a bare name at the model maker's rate when a reseller marks it up", () => {
    const reseller = { "kyma/gemini-4-argon": rate(5.4e-6) };
    const makers = {
      "gemini/gemini-4-argon": rate(2e-6, 1e-7),
      "vertex_ai/gemini-4-argon": rate(2e-6, 1e-7),
    };

    for (const document of [
      { ...reseller, ...makers },
      { ...makers, ...reseller },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "gemini-4-argon")).toEqual(
        lookupRate(table, "gemini/gemini-4-argon"),
      );
    }
  });

  it("prices a bare name listed only under Bedrock IDs at the base anthropic rate", () => {
    const bedrock = (input: number, output: number, cacheRead: number, cacheCreation: number) => ({
      input_cost_per_token: input,
      output_cost_per_token: output,
      cache_read_input_token_cost: cacheRead,
      cache_creation_input_token_cost: cacheCreation,
    });
    const base = bedrock(8e-6, 4e-5, 2e-7, 1e-5);
    const regional = bedrock(8.8e-6, 4.4e-5, 2.2e-7, 1.1e-5);
    const govCloud = bedrock(9.6e-6, 4.8e-5, 2.4e-7, 1.2e-5);
    const rows = [
      ["anthropic.claude-mythos-5-2", base],
      ["global.anthropic.claude-mythos-5-2", base],
      ["us.anthropic.claude-mythos-5-2", regional],
      ["eu.anthropic.claude-mythos-5-2", regional],
      ["us-gov.anthropic.claude-mythos-5-2", govCloud],
      ["bedrock/us-gov-east-1/anthropic.claude-mythos-5-2", govCloud],
      ["bedrock/us-gov-west-1/anthropic.claude-mythos-5-2", govCloud],
    ] as const;

    for (const entries of [rows, rows.toReversed()]) {
      const table = parseRateTable(Object.fromEntries(entries));
      expect(lookupRate(table, "claude-mythos-5-2")).toMatchObject({
        inputCostPerToken: 8e-6,
        outputCostPerToken: 4e-5,
        cacheReadCostPerToken: 2e-7,
        cacheCreationCostPerToken: 1e-5,
      });
    }
  });

  it("leaves a bare name unpriced when model makers' own entries disagree", () => {
    const table = parseRateTable({
      "openai/example-model": rate(1),
      "xai/example-model": rate(3),
      "kyma/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toBeNull();
  });

  it("prices all 2026 flagship models and weird relay/Chinese/space/effort/numeric Antigravity names", () => {
    const bundled = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);
    const weirdNames = [
      ["claude-opus-5-5-medium", 4e-6, 20e-6],
      ["free/claude-opus-5-5", 4e-6, 20e-6],
      ["claude-5.5-opus-xhigh", 4e-6, 20e-6],
      ["gemini-4-helium", 1.5e-6, 7.5e-6],
      ["gemini-4-helium-xhigh", 1.5e-6, 7.5e-6],
      ["gemini-helium", 1.5e-6, 7.5e-6],
      ["gemini-pro-orchestrator-helium", 1.5e-6, 7.5e-6],
      ["gemini-pro-orchestrator-carbon", 4e-6, 20e-6],
      ["claude-opus-5-6", 4e-6, 20e-6],
      ["claude-opus-5-6-xhigh", 4e-6, 20e-6],
      ["claude-sonnet-5-6", 2e-6, 10e-6],
      ["gpt-6.3-astra", 8e-6, 40e-6],
      ["gpt-6.3-sol", 2e-6, 10e-6],
      ["gpt-6.3", 2e-6, 10e-6],
      ["MiniMax-M4-Highspeed", 1.6e-6, 6.2e-6],
      ["qwen4-35b-a3b", 0.06e-6, 0.36e-6],
      ["gemini-4-hydrogen-tiered-high", 1.5e-6, 7.5e-6],
      ["gemini-4-hydrogen-xhigh", 1.5e-6, 7.5e-6],
      ["gemini-4-neon-xhigh", 3e-6, 15e-6],
      ["GLM5.4-Max · 付费组", 1.4e-6, 4.4e-6],
      ["GPT 6.2 Astra", 8e-6, 40e-6],
      ["gpt-6.2-sol-20260501", 2e-6, 10e-6],
      ["antigravity-model-1417", 4e-6, 20e-6],
      ["antigravity-model-1418", 4e-6, 20e-6],
      ["antigravity-model-1525", 1.5e-6, 7.5e-6],
      ["antigravity-model-1526", 1.5e-6, 7.5e-6],
      ["antigravity-model-1528", 1.5e-6, 7.5e-6],
      ["antigravity-model-1532", 3e-6, 15e-6],
      ["antigravity-model-1533", 3e-6, 15e-6],
      ["antigravity-model-1535", 3e-6, 15e-6],
      ["gemini-4-argon-trial", 4e-6, 20e-6],
      ["gemini-pro-orchestrator", 4e-6, 20e-6],
      ["gemini-pro-orchestrator-argon", 4e-6, 20e-6],
      ["dragonapi/gpt-promax/gpt-6.2-astra", 8e-6, 40e-6],
      ["dragonapi/gpt-promax/gpt-6.2-sol", 2e-6, 10e-6],
      ["dragon-api-max/claude-fable-5-2[1m]", 8e-6, 40e-6],
      ["gpt-6.1-sol", 2e-6, 10e-6],
      ["claude-opus-5", 4e-6, 20e-6],
      ["claude-opus-4-8", 5e-6, 25e-6],
      ["hy4-f", 0.14e-6, 0.56e-6],
      ["Hunyuan4-Flash · 免费组", 0.14e-6, 0.56e-6],
      ["DeepSeekV4-Pro (官方)", 1.32e-6, 3.96e-6],
      ["deepseek-v4.1-flash-1017", 0.3e-6, 1.2e-6],
      ["Qwen3.7-Plus:free", 0.4e-6, 1.6e-6],
      ["qwen-3.8-max", 2e-6, 6e-6],
      ["Kimi-K3.1-Pro · VIP", 2e-6, 10e-6],
      ["kimi-k2.7-code", 0.95e-6, 4e-6],
      ["MiniMax_M3_1_Flash", 0.15e-6, 0.6e-6],
      ["grok-4.7-thinking", 2e-6, 6e-6],
      ["grok-4.20", 1.25e-6, 2.5e-6],
      ["doubao-seed-2.1-pro", 0.88e-6, 4.41e-6],
      ["mistral-large-4", 1.36e-6, 4.18e-6],
      ["ministral-3-14b", 0.2e-6, 0.2e-6],
      ["llama-4-maverick", 0.19e-6, 0.7e-6],
      ["step5", 1e-6, 2.7e-6],
      ["StepAudio 2.5 Chat", 1.5e-6, 3.5e-6],
    ] as const;

    for (const [model, expectedInput, expectedOutput] of weirdNames) {
      const resolved = lookupRate(bundled, model);
      expect(resolved, `expected rate for ${model}`).not.toBeNull();
      expect(resolved?.inputCostPerToken, `input rate for ${model}`).toBeCloseTo(expectedInput, 12);
      expect(resolved?.outputCostPerToken, `output rate for ${model}`).toBeCloseTo(
        expectedOutput,
        12,
      );
    }

    // Synthetic/ambiguous placeholders stay unpriced
    expect(lookupRate(bundled, "<synthetic>")).toBeNull();
    expect(lookupRate(bundled, "antigravity-model-999999")).toBeNull();
  });

  it("bills GPT >272k long-context at 2x input/cache and 1.5x output, and defaults to long-context when prompt length is unknown", () => {
    const bundled = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);
    const makeTotals = (
      uncachedInputTokens: number,
      cachedInputTokens: number,
      cacheCreationTokens: number,
      outputTokens: number,
    ) => ({
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens: 0,
    });

    // <= 272k stays at standard tier ($8 in / $0.40 cache read / $10 cache write / $40 out)
    const shortCost = priceUsage(bundled, {
      model: "gpt-6.2-astra",
      speed: "standard",
      reportedCostUsd: null,
      totals: makeTotals(100_000, 100_000, 50_000, 10_000),
    });
    expect(shortCost.costUsd).toBeCloseTo(
      100_000 * 8e-6 + 100_000 * 0.4e-6 + 50_000 * 10e-6 + 10_000 * 40e-6,
      10,
    );

    // > 272k enters long-context tier ($16 in / $0.80 cache read / $20 cache write / $60 out)
    const longCost = priceUsage(bundled, {
      model: "gpt-6.2-astra",
      speed: "standard",
      reportedCostUsd: null,
      totals: makeTotals(150_000, 150_000, 0, 10_000),
    });
    expect(longCost.costUsd).toBeCloseTo(150_000 * 16e-6 + 150_000 * 0.8e-6 + 10_000 * 60e-6, 10);

    // Unknown prompt length (only output tokens captured) conservatively bills at >272k long-context ($60/M out)
    const outputOnlyUnknown = priceUsage(bundled, {
      model: "gpt-6.2-astra",
      speed: "standard",
      reportedCostUsd: null,
      totals: makeTotals(0, 0, 0, 1_000_000),
    });
    expect(outputOnlyUnknown.costUsd).toBeCloseTo(60, 10);

    // Explicit contextLengthUnknown also forces long-context tier
    const flaggedUnknown = priceUsage(bundled, {
      model: "gpt-6.2-sol",
      speed: "standard",
      reportedCostUsd: null,
      contextLengthUnknown: true,
      totals: makeTotals(10_000, 0, 0, 10_000),
    });
    expect(flaggedUnknown.costUsd).toBeCloseTo(10_000 * 4e-6 + 10_000 * 15e-6, 10);
  });

  it("bills DeepSeek V4 Pro & Flash by official UTC Peak / Off-Peak schedule and defaults to Peak when timestamp is missing", () => {
    const bundled = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);
    const monPeak1 = Date.parse("2026-11-30T02:30:00Z"); // Mon 01:00-04:00 UTC -> Peak
    const wedPeak2 = Date.parse("2026-12-02T08:00:00Z"); // Wed 06:00-10:00 UTC -> Peak
    const monOffPeak = Date.parse("2026-11-30T12:00:00Z"); // Mon 12:00 UTC -> Off-Peak
    const satOffPeak = Date.parse("2026-11-28T02:30:00Z"); // Sat -> Off-Peak

    expect(isDeepSeekPeakUtc(undefined)).toBe(true);
    expect(isDeepSeekPeakUtc(0)).toBe(true);
    expect(isDeepSeekPeakUtc(monPeak1)).toBe(true);
    expect(isDeepSeekPeakUtc(wedPeak2)).toBe(true);
    expect(isDeepSeekPeakUtc(monOffPeak)).toBe(false);
    expect(isDeepSeekPeakUtc(satOffPeak)).toBe(false);

    const dsTotals = {
      uncachedInputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      cacheCreationTokens: 0,
      outputTokens: 1_000_000,
      reasoningTokens: 0,
    };

    const peakExpected = 1.32 + 0.044 + 3.96;
    const offPeakExpected = 0.66 + 0.022 + 1.98;

    // Missing timestamp -> conservatively billed at full Peak rate
    expect(
      priceUsage(bundled, {
        model: "deepseek-v4-pro",
        speed: "standard",
        reportedCostUsd: null,
        totals: dsTotals,
      }).costUsd,
    ).toBeCloseTo(peakExpected, 10);

    // Peak UTC window -> full Peak rate
    expect(
      priceUsage(bundled, {
        model: "deepseek-v4-pro-0813",
        speed: "standard",
        reportedCostUsd: null,
        timestampMs: monPeak1,
        totals: dsTotals,
      }).costUsd,
    ).toBeCloseTo(peakExpected, 10);

    // Off-Peak weekday & weekend -> 50% off
    expect(
      priceUsage(bundled, {
        model: "deepseek-v4-pro",
        speed: "standard",
        reportedCostUsd: null,
        timestampMs: monOffPeak,
        totals: dsTotals,
      }).costUsd,
    ).toBeCloseTo(offPeakExpected, 10);
    expect(
      priceUsage(bundled, {
        model: "deepseek-v4.1-flash-1017",
        speed: "standard",
        reportedCostUsd: null,
        timestampMs: satOffPeak,
        totals: dsTotals,
      }).costUsd,
    ).toBeCloseTo(0.15 + 0.003 + 0.6, 10);
  });

  it("prices Claude 5m vs 1h cache writes and multi-vendor long-context tiers accurately, and preserves bundled metadata on merge", () => {
    const bundled = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);

    // Claude Opus 5.5: 500k 5m write ($5/M) + 500k 1h write ($8/M)
    const claudeCache = priceUsage(bundled, {
      model: "claude-opus-5-5",
      speed: "standard",
      reportedCostUsd: null,
      cacheCreation1hTokens: 500_000,
      totals: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 1_000_000,
        outputTokens: 0,
        reasoningTokens: 0,
      },
    });
    expect(claudeCache.costUsd).toBeCloseTo(2.5 + 4.0, 10);

    // Claude Haiku 5.5 >100k tier ($0.50 in / $2.50 out)
    expect(
      priceUsage(bundled, {
        model: "claude-haiku-5-5",
        speed: "standard",
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: 120_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10_000,
          reasoningTokens: 0,
        },
      }).costUsd,
    ).toBeCloseTo(120_000 * 0.5e-6 + 10_000 * 2.5e-6, 10);

    // Gemini 3.1 Pro >200k, Qwen 3.7 Plus >256k, MiniMax M3 >512k, Grok 4.7 >200k
    expect(
      priceUsage(bundled, {
        model: "gemini-3.1-pro",
        speed: "standard",
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: 250_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10_000,
          reasoningTokens: 0,
        },
      }).costUsd,
    ).toBeCloseTo(250_000 * 4e-6 + 10_000 * 18e-6, 10);
    expect(
      priceUsage(bundled, {
        model: "qwen3.7-plus",
        speed: "standard",
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: 300_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10_000,
          reasoningTokens: 0,
        },
      }).costUsd,
    ).toBeCloseTo(300_000 * 1.2e-6 + 10_000 * 4.8e-6, 10);
    expect(
      priceUsage(bundled, {
        model: "minimax-m3",
        speed: "standard",
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: 600_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10_000,
          reasoningTokens: 0,
        },
      }).costUsd,
    ).toBeCloseTo(600_000 * 0.6e-6 + 10_000 * 2.4e-6, 10);
    expect(
      priceUsage(bundled, {
        model: "grok-4.7",
        speed: "standard",
        reportedCostUsd: null,
        totals: {
          uncachedInputTokens: 250_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10_000,
          reasoningTokens: 0,
        },
      }).costUsd,
    ).toBeCloseTo(250_000 * 4e-6 + 10_000 * 12e-6, 10);

    // mergeRateTables preserves bundled offPeak & defaultLongContextWhenUnknown when live LiteLLM omits them
    const liveWithoutCustomFields = parseRateTable({
      "deepseek-v4-pro": { input_cost_per_token: 1.32e-6, output_cost_per_token: 3.96e-6 },
      "gpt-6.2-astra": { input_cost_per_token: 8e-6, output_cost_per_token: 40e-6 },
    });
    const merged = mergeRateTables(bundled, liveWithoutCustomFields);
    expect(lookupRate(merged, "deepseek-v4-pro")?.offPeak).not.toBeNull();
    expect(lookupRate(merged, "gpt-6.2-astra")?.defaultLongContextWhenUnknown).toBe(true);
    expect(lookupRate(merged, "gpt-6.2-astra")?.contextTiers.length).toBeGreaterThan(0);
  });

  it("uses catalogDisplayName as secondary fallback for virtual relay groups while preserving slug-first priority", () => {
    const bundled = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);
    const glmGroup = priceUsage(bundled, {
      model: "group/glm",
      rateModel: "glm",
      catalogDisplayName: "GLM5.4-Max · 付费组",
      speed: "standard",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_000_000,
        reasoningTokens: 0,
      },
    });
    expect(glmGroup.costSource).toBe("modelPriced");
    expect(glmGroup.costUsd).toBeCloseTo(1.4 + 4.4, 8);

    const dsGroup = priceUsage(bundled, {
      model: "group/deepseek",
      rateModel: "deepseek",
      catalogDisplayName: "DeepSeek-V4.1-Flash · 付费组",
      speed: "standard",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_000_000,
        reasoningTokens: 0,
      },
    });
    expect(dsGroup.costSource).toBe("modelPriced");
    expect(dsGroup.costUsd).toBeCloseTo(0.3 + 1.2, 8);

    // Slug/rateModel wins ahead of abbreviated display names (e.g. `M3.1-Flash · MiniMax Code`).
    const minimax = priceUsage(bundled, {
      model: "minimax-code/MiniMax-M3.1-Flash",
      rateModel: "MiniMax-M3.1-Flash",
      catalogDisplayName: "M3.1-Flash · MiniMax Code",
      speed: "standard",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_000_000,
        reasoningTokens: 0,
      },
    });
    expect(minimax.costSource).toBe("modelPriced");
    expect(minimax.costUsd).toBeCloseTo(0.15 + 0.6, 8);

    // MiniMax M4 and M3.1 official 2026-12 bundled pricing.
    const minimaxM4 = priceUsage(bundled, {
      model: "minimax/MiniMax-M4",
      rateModel: "MiniMax-M4",
      speed: "standard",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        cacheCreationTokens: 0,
        outputTokens: 1_000_000,
        reasoningTokens: 0,
      },
    });
    expect(minimaxM4.costSource).toBe("modelPriced");
    expect(minimaxM4.costUsd).toBeCloseTo(0.8 + 0.05 + 3.1, 8);

    const minimaxM31 = priceUsage(bundled, {
      model: "minimax-m3.1",
      speed: "standard",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_000_000,
        reasoningTokens: 0,
      },
    });
    expect(minimaxM31.costSource).toBe("modelPriced");
    expect(minimaxM31.costUsd).toBeCloseTo(0.3 + 1.2, 8);
  });
});
