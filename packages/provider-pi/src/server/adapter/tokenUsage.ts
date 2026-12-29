import type { OrchestrationV2ProviderTurnTokenUsage } from "@prismux/core-contracts";
import { toLiveTurnTimingFields } from "@prismux/provider-core/server/turnStepTiming";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
} from "../rpc.ts";
import type { PiRequests } from "./requests.ts";
import { PI_PROVIDER } from "./services.ts";
import type { PiSession } from "./session.ts";
import type { PiUpdates } from "./sessionUpdates.ts";
import type { PiMessageTokenUsage, PiStepTokenUsage, ActivePiTurn } from "./turnState.ts";

export function makePiMetrics(session: PiSession, updates: PiUpdates, requests: PiRequests) {
  const nonNegativeInteger = (input: unknown, key: string): number | undefined => {
    const value = recordNumber(input, key);
    return value === undefined ? undefined : Math.max(0, Math.trunc(value));
  };

  // Pi counts uncached input, cache reads and cache writes separately; input includes all three.
  const piMessageTokenUsage = (usage: unknown): PiMessageTokenUsage => {
    const uncachedInputTokens = nonNegativeInteger(usage, "input");
    const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
    const cacheCreationTokens = nonNegativeInteger(usage, "cacheWrite");
    const outputTokens = nonNegativeInteger(usage, "output");
    const rawReasoningTokens =
      nonNegativeInteger(usage, "reasoning") ??
      nonNegativeInteger(usage, "reasoningTokens") ??
      nonNegativeInteger(usage, "thinking");
    const reasoningOutputTokens =
      rawReasoningTokens === undefined
        ? undefined
        : outputTokens === undefined
          ? rawReasoningTokens
          : Math.min(outputTokens, rawReasoningTokens);
    const hasInputComponent =
      uncachedInputTokens !== undefined ||
      cachedInputTokens !== undefined ||
      cacheCreationTokens !== undefined;
    return {
      ...(hasInputComponent
        ? {
            inputTokens:
              (uncachedInputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0),
          }
        : {}),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
    };
  };

  const extractPiStepTokenUsage = (usage: unknown): PiStepTokenUsage | undefined => {
    const uncachedInputTokens = nonNegativeInteger(usage, "input");
    const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
    const cacheCreationTokens = nonNegativeInteger(usage, "cacheWrite");
    const outputTokens = nonNegativeInteger(usage, "output");
    const rawReasoningTokens =
      nonNegativeInteger(usage, "reasoning") ??
      nonNegativeInteger(usage, "reasoningTokens") ??
      nonNegativeInteger(usage, "thinking");
    if (
      uncachedInputTokens === undefined &&
      cachedInputTokens === undefined &&
      cacheCreationTokens === undefined &&
      outputTokens === undefined
    ) {
      return undefined;
    }
    const totalInput =
      (uncachedInputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0);
    const totalOutput = outputTokens ?? 0;
    if (totalInput === 0 && totalOutput === 0) return undefined;
    return {
      inputTokens: totalInput,
      cachedInputTokens: cachedInputTokens ?? 0,
      cacheCreationTokens: cacheCreationTokens ?? 0,
      outputTokens: totalOutput,
      reasoningTokens:
        rawReasoningTokens === undefined ? 0 : Math.min(totalOutput, rawReasoningTokens),
    };
  };

  const recordPiTurnStepUsage = (
    turn: ActivePiTurn,
    step: PiStepTokenUsage,
    model?: string,
  ): void => {
    const acc = turn.turnUsageAccumulator;
    acc.steps += 1;
    acc.inputTokens += step.inputTokens;
    acc.cachedInputTokens += step.cachedInputTokens;
    acc.cacheCreationTokens += step.cacheCreationTokens;
    acc.outputTokens += step.outputTokens;
    acc.reasoningTokens += Math.min(step.outputTokens, step.reasoningTokens);
    const trimmedModel = model?.trim();
    if (trimmedModel && !acc.models.includes(trimmedModel)) {
      acc.models.push(trimmedModel);
    }
  };

  const rememberModelContextWindow = (model: unknown): number | null => {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    const capacity = nonNegativeInteger(model, "contextWindow");
    if (provider !== undefined && id !== undefined && capacity !== undefined && capacity > 0) {
      session.modelContextWindows.set(`${provider}/${id}`, capacity);
      return capacity;
    }
    return null;
  };

  const tokenUsageFromStats = (
    stats: unknown,
    fallbackUsedTokens: number | null,
    messageUsage: PiMessageTokenUsage | undefined,
    updatedAt: DateTime.Utc,
    compactedThisTurn = false,
  ): OrchestrationV2ProviderTurnTokenUsage | undefined => {
    const contextUsage = recordField(stats, "contextUsage");
    const maxTokens = nonNegativeInteger(contextUsage, "contextWindow");
    const reportedTokens = nonNegativeInteger(contextUsage, "tokens");
    const usedTokens = reportedTokens ?? fallbackUsedTokens ?? undefined;
    if (usedTokens === undefined || maxTokens === undefined || maxTokens === 0) return undefined;
    // Stats `tokens` are whole-session totals; the breakdown comes from the turn's last message.
    // After compaction, omit pre-compaction message breakdown when falling back to estimatedTokensAfter.
    const includeMessageUsage = !compactedThisTurn || reportedTokens !== undefined;
    return {
      usedTokens,
      maxTokens,
      ...(includeMessageUsage ? messageUsage : undefined),
      updatedAt: DateTime.formatIso(updatedAt),
    };
  };

  const readTokenUsage = (turn: ActivePiTurn, updatedAt: DateTime.Utc) =>
    requests.request({ type: "get_session_stats" }, 2_000).pipe(
      Effect.map((stats) =>
        tokenUsageFromStats(
          stats,
          turn.latestCompactionAfterTokens,
          turn.lastMessageUsage,
          updatedAt,
          turn.compactedThisTurn,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const buildPiLiveTokenUsage = (
    turn: ActivePiTurn,
    usedTokens: number,
    updatedAt: DateTime.Utc,
  ): OrchestrationV2ProviderTurnTokenUsage => {
    const acc = turn.turnUsageAccumulator;
    const cur = turn.currentMessageUsage;
    const inputTokens = acc.inputTokens + (cur?.inputTokens ?? 0);
    const cachedInputTokens = acc.cachedInputTokens + (cur?.cachedInputTokens ?? 0);
    const cacheCreationTokens = acc.cacheCreationTokens + (cur?.cacheCreationTokens ?? 0);
    const outputTokens = acc.outputTokens + (cur?.outputTokens ?? 0);
    const reasoningOutputTokens = acc.reasoningTokens + (cur?.reasoningTokens ?? 0);
    const hasAccumulated = acc.steps > 0 || cur !== undefined;
    const timing = turn.stepTiming.summarize();
    return {
      usedTokens,
      maxTokens:
        session.contextWindow !== null && session.contextWindow > 0 ? session.contextWindow : null,
      ...(hasAccumulated
        ? {
            inputTokens,
            cachedInputTokens,
            ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
            outputTokens,
            ...(reasoningOutputTokens > 0 ? { reasoningOutputTokens } : {}),
          }
        : turn.lastMessageUsage),
      ...toLiveTurnTimingFields(timing),
      updatedAt: DateTime.formatIso(updatedAt),
    };
  };

  /**
   * Pi attaches the current message's cumulative usage to every streaming update (0.84.2+).
   */
  const reportLiveUsage =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (turn: ActivePiTurn, usage: unknown) {
      const step = extractPiStepTokenUsage(usage);
      if (step !== undefined) {
        turn.currentMessageUsage = step;
        if (step.outputTokens > 0) {
          turn.stepTiming.completeStep(step.outputTokens, yield* Clock.currentTimeMillis, {
            stepId: String(turn.messageOrdinal),
            fallbackStartedAtMs: DateTime.toEpochMillis(turn.startedAt),
            keepOpen: true,
          });
        }
      }
      const rawUsedTokens = nonNegativeInteger(usage, "totalTokens");
      const usedTokens =
        rawUsedTokens !== undefined && rawUsedTokens > 0
          ? rawUsedTokens
          : step !== undefined && step.inputTokens + step.outputTokens > 0
            ? step.inputTokens + step.outputTokens
            : undefined;
      if (usedTokens !== undefined && usedTokens > 0) {
        turn.lastMessageUsage = piMessageTokenUsage(usage);
      }
      if (usedTokens === undefined || usedTokens === 0) {
        return;
      }
      const updatedAt = yield* DateTime.now;
      const liveTokenUsage = buildPiLiveTokenUsage(turn, usedTokens, updatedAt);
      const signature = [
        liveTokenUsage.usedTokens,
        liveTokenUsage.maxTokens ?? "",
        liveTokenUsage.inputTokens ?? "",
        liveTokenUsage.cachedInputTokens ?? "",
        liveTokenUsage.outputTokens ?? "",
        liveTokenUsage.latestStepDecodeMs ?? "",
      ].join("|");
      if (signature === turn.lastLiveUsageSignature) {
        return;
      }
      turn.lastLiveUsedTokens = usedTokens;
      turn.lastLiveUsageSignature = signature;
      yield* updates.emit({
        type: "provider_turn.updated",
        driver: PI_PROVIDER,
        threadId: turn.turnInput.threadId,
        providerTurn: {
          ...turn.providerTurn,
          ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
          tokenUsage: liveTokenUsage,
        },
      });
    });
  return {
    nonNegativeInteger,
    piMessageTokenUsage,
    extractPiStepTokenUsage,
    recordPiTurnStepUsage,
    rememberModelContextWindow,
    readTokenUsage,
    buildPiLiveTokenUsage,
    reportLiveUsage,
  };
}
export type PiMetrics = ReturnType<typeof makePiMetrics>;
