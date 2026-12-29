import {
  toLiveTurnTimingFields,
  type TurnStepTimingSummary,
} from "@prismux/provider-core/server/turnStepTiming";
import { modelSelectionsEqual } from "@prismux/core-shared/model";
import type { ModelSelection } from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";

export function normalizeCodexThreadLoadModelSelection(selection: ModelSelection): ModelSelection {
  // Codex applies effort on turn/start; resume discards its pinned request effort.
  const { options, ...rest } = selection;
  const loadOptions = options?.filter((option) => option.id !== "reasoningEffort");
  return { ...rest, ...(loadOptions?.length ? { options: loadOptions } : {}) };
}

// Reasoning-effort changes preserve the tokenizer and context window; other changes need fresh telemetry.
export function canReuseCodexContextUsage(previous: ModelSelection, next: ModelSelection): boolean {
  return modelSelectionsEqual(
    {
      ...previous,
      options: (previous.options ?? []).filter((option) => option.id !== "reasoningEffort"),
    },
    { ...next, options: (next.options ?? []).filter((option) => option.id !== "reasoningEffort") },
  );
}

export function codexProviderTurnTokenUsage(
  tokenUsage: CodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  updatedAt: string,
  cumulative?: {
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly cacheCreationTokens: number | undefined;
    readonly outputTokens: number;
    readonly reasoningTokens: number;
    readonly observed: boolean;
  },
  timing?: TurnStepTimingSummary,
) {
  const useCumulative = cumulative?.observed === true;
  const inputTokens = Math.max(
    0,
    useCumulative ? cumulative.inputTokens : tokenUsage.last.inputTokens,
  );
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, useCumulative ? cumulative.cachedInputTokens : tokenUsage.last.cachedInputTokens),
  );
  const rawCacheCreation = useCumulative
    ? cumulative.cacheCreationTokens
    : tokenUsage.last.cacheWriteInputTokens;
  const cacheCreationTokens =
    rawCacheCreation !== undefined ? Math.min(inputTokens, Math.max(0, rawCacheCreation)) : 0;
  const outputTokens = Math.max(
    0,
    useCumulative ? cumulative.outputTokens : tokenUsage.last.outputTokens,
  );
  const reasoningOutputTokens = Math.min(
    outputTokens,
    Math.max(0, useCumulative ? cumulative.reasoningTokens : tokenUsage.last.reasoningOutputTokens),
  );
  return {
    usedTokens: Math.max(0, tokenUsage.last.totalTokens),
    maxTokens: tokenUsage.modelContextWindow ?? null,
    inputTokens,
    cachedInputTokens,
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    outputTokens,
    reasoningOutputTokens,
    ...(timing === undefined ? {} : toLiveTurnTimingFields(timing)),
    updatedAt,
  };
}
