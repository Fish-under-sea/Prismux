import { describe, expect, it } from "vite-plus/test";

import { enrichAcpContextUsageFromTurnTokenUsage } from "./adapter.ts";

describe("enrichAcpContextUsageFromTurnTokenUsage", () => {
  it("persists lastInputTokens, lastCachedInputTokens, and lastCacheCreationTokens onto contextUsage", () => {
    const enriched = enrichAcpContextUsageFromTurnTokenUsage(
      { usedTokens: 39_122, maxTokens: 1_048_576 },
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 36_946,
        cachedInputTokens: 30_200,
        cacheCreationTokens: 1_240,
        outputTokens: 612,
        reasoningTokens: 180,
      },
      { defaultZeroCacheWhenMissing: true },
    );

    expect(enriched).toEqual({
      usedTokens: 39_122,
      maxTokens: 1_048_576,
      lastUsedTokens: 39_122,
      inputTokens: 36_946,
      lastInputTokens: 36_946,
      cachedInputTokens: 30_200,
      lastCachedInputTokens: 30_200,
      cacheCreationTokens: 1_240,
      lastCacheCreationTokens: 1_240,
      outputTokens: 612,
      lastOutputTokens: 612,
      reasoningOutputTokens: 180,
      lastReasoningOutputTokens: 180,
    });
  });

  it("overwrites stale cached counters with 0 on a cold Gemini/Antigravity miss", () => {
    const enriched = enrichAcpContextUsageFromTurnTokenUsage(
      {
        usedTokens: 42_000,
        maxTokens: 1_048_576,
        cachedInputTokens: 28_000,
        lastCachedInputTokens: 28_000,
        cacheCreationTokens: 500,
        lastCacheCreationTokens: 500,
      },
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 36_946,
        outputTokens: 420,
      },
      { defaultZeroCacheWhenMissing: true },
    );

    expect(enriched).toMatchObject({
      usedTokens: 42_000,
      maxTokens: 1_048_576,
      lastInputTokens: 36_946,
      cachedInputTokens: 0,
      lastCachedInputTokens: 0,
      cacheCreationTokens: 0,
      lastCacheCreationTokens: 0,
      lastOutputTokens: 420,
    });
  });

  it("synthesizes contextUsage when PromptResponse.usage arrives before any usage_update", () => {
    const enriched = enrichAcpContextUsageFromTurnTokenUsage(
      null,
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 27_400,
        cachedInputTokens: 24_100,
        cacheCreationTokens: 0,
        outputTokens: 350,
      },
      { defaultZeroCacheWhenMissing: true },
    );

    expect(enriched).toEqual({
      usedTokens: 27_750,
      lastUsedTokens: 27_750,
      inputTokens: 27_400,
      lastInputTokens: 27_400,
      cachedInputTokens: 24_100,
      lastCachedInputTokens: 24_100,
      cacheCreationTokens: 0,
      lastCacheCreationTokens: 0,
      outputTokens: 350,
      lastOutputTokens: 350,
    });
  });

  it("leaves contextUsage untouched when turnTokenUsage is unavailable", () => {
    const base = { usedTokens: 13_101, maxTokens: 1_048_576 };
    const enriched = enrichAcpContextUsageFromTurnTokenUsage(base, {
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
    expect(enriched).toBe(base);
  });
});
