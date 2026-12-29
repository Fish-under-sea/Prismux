import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
  ThreadTokenUsageSnapshot,
  TurnTokenUsage,
} from "@prismux/core-contracts";
import { buildContextInjectionTurnItem } from "@prismux/provider-core/server/contextInjectionTracker";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { isCompactCommand } from "./capabilities.js";
import type { AcpPlanning } from "./planning.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpTransport } from "./transport.js";
import type { ActiveAcpTurn } from "./turnState.js";
import {
  acpPerTurnPromptUsage,
  type AcpTurnContextInjection,
  buildAcpProviderTurnTokenUsage,
  enrichAcpContextUsage,
} from "./usageModel.js";

export function makeAcpUsage(
  services: AcpServices,
  sessionState: AcpSessionState,
  transport: AcpTransport,
  planning: AcpPlanning,
) {
  const emitContextInjections = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    injections: ReadonlyArray<AcpTurnContextInjection> | undefined,
  ) {
    if (
      injections === undefined ||
      injections.length === 0 ||
      context.input.resume === true ||
      context.input.restartContinuationOfRunId !== undefined
    ) {
      return;
    }
    const threadDigests = services.getThreadContextDigests(String(context.input.providerThread.id));
    for (const injection of injections) {
      const dedupeKey = injection.nativeId ?? `${injection.sourceKey}:${injection.digest}`;
      if (context.emittedContextInjectionKeys.has(dedupeKey)) continue;
      context.emittedContextInjectionKeys.add(dedupeKey);
      if (threadDigests.get(injection.sourceKey) === injection.digest) continue;
      threadDigests.set(injection.sourceKey, injection.digest);
      const nativeItemId =
        injection.nativeId !== undefined
          ? `${context.nativeThreadId}:ctx:${injection.nativeId}`
          : `${context.nativeTurnId}:ctx:${injection.sourceKey}:${injection.digest.slice(0, 12)}`;
      const occurredAt =
        injection.timestampMs !== undefined &&
        Number.isFinite(injection.timestampMs) &&
        injection.timestampMs > 0
          ? DateTime.makeUnsafe(injection.timestampMs)
          : yield* DateTime.now;
      const ordinal = yield* planning.resolveItemOrdinal(context, nativeItemId);
      yield* sessionState.emitProviderEvent({
        type: "turn_item.updated",
        driver: services.driver,
        turnItem: buildContextInjectionTurnItem({
          id: services.idAllocator.derive.turnItemFromProviderItem({
            driver: services.driver,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: { driver: services.driver, nativeId: nativeItemId, strength: "weak" },
          ordinal,
          occurredAt,
          payload: injection,
        }),
      });
    }
  });

  const pollWatcherContextInjections = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    if (context.turnUsageWatcher?.readContextInjections === undefined) return;
    const injections = yield* context.turnUsageWatcher
      .readContextInjections()
      .pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<AcpTurnContextInjection>)));
    yield* emitContextInjections(context, injections);
  });

  const watcherUsageFingerprint = (
    live: OrchestrationV2ProviderTurnTokenUsage,
    reportedModel: string | undefined,
  ): string =>
    [
      live.usedTokens,
      live.maxTokens ?? "",
      live.inputTokens ?? "",
      live.cachedInputTokens ?? "",
      live.cacheCreationTokens ?? "",
      live.outputTokens ?? "",
      live.reasoningOutputTokens ?? "",
      live.ttftMs ?? "",
      live.decodeMs ?? "",
      live.durationMs ?? "",
      live.latestStepOutputTokens ?? "",
      live.latestStepDecodeMs ?? "",
      reportedModel ?? "",
    ].join("|");

  const pollWatcherLiveUsage = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    if (
      context.finalized ||
      context.interrupted ||
      context.turnUsageWatcher === undefined ||
      context.compactedThisTurn ||
      isCompactCommand(context.input.message)
    ) {
      return;
    }
    const sample = yield* context.turnUsageWatcher
      .sampleLive()
      .pipe(Effect.catchCause(() => Effect.undefined));
    if (sample === undefined) return;
    context.observedTurnUsage = sample;
    const now = yield* DateTime.now;
    const liveTokenUsage = buildAcpProviderTurnTokenUsage({
      contextUsage: context.contextUsage,
      sample,
      updatedAt: DateTime.formatIso(now),
      preferSampleContextUsed: true,
    });
    if (liveTokenUsage === undefined) return;
    const reportedModel = sample.models?.at(-1) ?? sample.usage?.models?.at(-1);
    const fingerprint = watcherUsageFingerprint(liveTokenUsage, reportedModel);
    if (fingerprint === context.lastEmittedWatcherUsageFingerprint) return;
    context.lastEmittedWatcherUsageFingerprint = fingerprint;
    context.liveTokenUsage = liveTokenUsage;

    const liveTurn: OrchestrationV2ProviderTurn = {
      id: context.providerTurnId,
      providerThreadId: context.input.providerThread.id,
      nodeId: context.input.rootNodeId,
      runAttemptId: context.input.attemptId,
      nativeTurnRef:
        context.nativePromptId === undefined
          ? { driver: services.driver, nativeId: context.nativeTurnId, strength: "weak" }
          : { driver: services.driver, nativeId: context.nativePromptId, strength: "strong" },
      ordinal: context.input.providerTurnOrdinal,
      status: "running",
      startedAt: context.startedAt,
      completedAt: null,
      tokenUsage: liveTokenUsage,
      ...(reportedModel ? { model: reportedModel } : {}),
    };
    yield* Ref.update(transport.providerTurns, (current) => {
      const updated = new Map(current);
      updated.set(String(liveTurn.id), liveTurn);
      return updated;
    });
    yield* sessionState.emitProviderEvent({
      type: "provider_turn.updated",
      driver: services.driver,
      threadId: context.input.threadId,
      providerTurn: liveTurn,
    });

    const hasStepContextUsed =
      sample.liveTokenUsage?.contextUsedTokens !== undefined &&
      sample.liveTokenUsage.contextUsedTokens > 0;
    const rememberedSnapshot = (yield* Ref.get(sessionState.contextUsageBySessionId)).get(
      context.nativeThreadId,
    );
    const baseSnapshot: ThreadTokenUsageSnapshot | null =
      context.contextUsage ??
      rememberedSnapshot ??
      (liveTokenUsage.usedTokens > 0
        ? {
            usedTokens: liveTokenUsage.usedTokens,
            ...(liveTokenUsage.maxTokens == null ? {} : { maxTokens: liveTokenUsage.maxTokens }),
          }
        : null);
    if (baseSnapshot !== null) {
      const nextContextUsage = enrichAcpContextUsage(baseSnapshot, liveTokenUsage, {
        updateUsedTokens: hasStepContextUsed,
      });
      context.contextUsage = nextContextUsage;
      yield* Ref.update(sessionState.contextUsageBySessionId, (current) =>
        new Map(current).set(context.nativeThreadId, nextContextUsage),
      );
      const knownProviderThread = (yield* Ref.get(
        sessionState.providerThreadByNativeSessionId,
      )).get(context.nativeThreadId);
      if (knownProviderThread !== undefined) {
        const updatedProviderThread: OrchestrationV2ProviderThread = {
          ...knownProviderThread,
          contextUsage: nextContextUsage,
          nativeMetadata:
            (yield* Ref.get(sessionState.nativeMetadataBySessionId)).get(context.nativeThreadId) ??
            knownProviderThread.nativeMetadata ??
            null,
          updatedAt: now,
        };
        yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
          new Map(current).set(context.nativeThreadId, updatedProviderThread),
        );
        yield* sessionState.emitProviderEvent({
          type: "provider_thread.updated",
          driver: services.driver,
          providerThread: updatedProviderThread,
        });
      }
    }
  });

  const resolveTurnTokenUsage = (
    context: ActiveAcpTurn,
    status: OrchestrationV2ProviderTurn["status"],
  ): TurnTokenUsage => {
    const observed = context.observedTurnUsage?.usage;
    let streamChildInput = 0;
    let streamChildOutput = 0;
    for (const entry of context.subagentUsageByKey.values()) {
      streamChildInput += entry.inputTokens;
      streamChildOutput += entry.outputTokens;
    }
    const nativeChildInput = context.nativeSubagentUsage?.inputTokens ?? 0;
    const nativeChildOutput = context.nativeSubagentUsage?.outputTokens ?? 0;
    const observedOtherInput = observed?.otherUsage?.inputTokens ?? 0;
    const observedOtherOutput = observed?.otherUsage?.outputTokens ?? 0;
    const mergedOtherInput = Math.max(observedOtherInput, nativeChildInput, streamChildInput);
    const mergedOtherOutput = Math.max(observedOtherOutput, nativeChildOutput, streamChildOutput);
    const mergedOtherUsage =
      mergedOtherInput + mergedOtherOutput > 0
        ? { inputTokens: mergedOtherInput, outputTokens: mergedOtherOutput }
        : undefined;
    const hasSubagents =
      context.subagents.size > 0 ||
      observed?.hasSubagents === true ||
      (context.nativeSubagentUsage?.childCount ?? 0) > 0 ||
      mergedOtherUsage !== undefined;

    if (context.promptUsage !== undefined) {
      const rawMapped = acpPerTurnPromptUsage(
        context.promptUsage,
        hasSubagents,
        status,
        services.flavor.geminiPromptUsage,
      );
      // If PromptResponse.usage omitted `cachedReadTokens` while streaming `usage_update`
      // already reported positive cached input tokens for this turn, retain it (clamped).
      const liveCached = context.liveTokenUsage?.cachedInputTokens;
      const observedAvailable =
        observed !== undefined && observed.usageStatus !== "unavailable" ? observed : undefined;
      const resolvedCached =
        rawMapped.usageStatus !== "unavailable" &&
        rawMapped.inputTokens !== undefined &&
        rawMapped.inputTokens > 0 &&
        rawMapped.cachedInputTokens === undefined
          ? observedAvailable?.cachedInputTokens !== undefined &&
            observedAvailable.cachedInputTokens > 0
            ? Math.min(observedAvailable.cachedInputTokens, rawMapped.inputTokens)
            : liveCached !== undefined && liveCached > 0
              ? Math.min(liveCached, rawMapped.inputTokens)
              : undefined
          : undefined;
      const resolvedCacheCreate =
        rawMapped.usageStatus !== "unavailable" &&
        rawMapped.inputTokens !== undefined &&
        rawMapped.inputTokens > 0 &&
        rawMapped.cacheCreationTokens === undefined &&
        observedAvailable?.cacheCreationTokens !== undefined &&
        observedAvailable.cacheCreationTokens > 0
          ? Math.min(
              observedAvailable.cacheCreationTokens,
              Math.max(
                0,
                rawMapped.inputTokens - (rawMapped.cachedInputTokens ?? resolvedCached ?? 0),
              ),
            )
          : undefined;
      const resolvedReasoning =
        rawMapped.usageStatus !== "unavailable" &&
        rawMapped.outputTokens !== undefined &&
        rawMapped.outputTokens > 0 &&
        rawMapped.reasoningTokens === undefined &&
        observedAvailable?.reasoningTokens !== undefined &&
        observedAvailable.reasoningTokens > 0
          ? Math.min(observedAvailable.reasoningTokens, rawMapped.outputTokens)
          : undefined;
      const observedOutputMatchesMapped =
        observedAvailable !== undefined &&
        observedAvailable.outputTokens !== undefined &&
        observedAvailable.outputTokens > 0 &&
        rawMapped.outputTokens !== undefined &&
        rawMapped.outputTokens > 0 &&
        Math.abs(observedAvailable.outputTokens - rawMapped.outputTokens) <=
          Math.max(20, Math.round(rawMapped.outputTokens * 0.15));
      const mergedModels =
        observedAvailable?.models !== undefined && observedAvailable.models.length > 0
          ? observedAvailable.models
          : context.observedTurnUsage?.models !== undefined &&
              context.observedTurnUsage.models.length > 0
            ? context.observedTurnUsage.models
            : undefined;
      const trackerTiming =
        context.turnUsageWatcher === undefined ? context.stepTiming.summarize() : undefined;
      const resolvedTtftMs = observedAvailable?.ttftMs ?? trackerTiming?.ttftMs;
      const resolvedDecodeMs =
        observedOutputMatchesMapped && observedAvailable?.decodeMs !== undefined
          ? observedAvailable.decodeMs
          : trackerTiming?.decodeMs;
      const resolvedDecodedOutputTokens =
        observedOutputMatchesMapped && observedAvailable?.decodeMs !== undefined
          ? observedAvailable.decodedOutputTokens
          : trackerTiming?.decodedOutputTokens;
      const resolvedModelDurationMs =
        observedOutputMatchesMapped && observedAvailable?.modelDurationMs !== undefined
          ? observedAvailable.modelDurationMs
          : trackerTiming?.modelDurationMs;
      const resolvedLatestOutput =
        observedAvailable?.latestStepOutputTokens ?? trackerTiming?.latestStepOutputTokens;
      const resolvedLatestDecodeMs =
        observedAvailable?.latestStepDecodeMs ?? trackerTiming?.latestStepDecodeMs;
      const mapped =
        rawMapped.usageStatus === "unavailable"
          ? rawMapped
          : {
              ...rawMapped,
              ...(resolvedCached === undefined ? {} : { cachedInputTokens: resolvedCached }),
              ...(resolvedCacheCreate === undefined
                ? {}
                : { cacheCreationTokens: resolvedCacheCreate }),
              ...(resolvedReasoning === undefined ? {} : { reasoningTokens: resolvedReasoning }),
              ...(resolvedTtftMs === undefined ? {} : { ttftMs: resolvedTtftMs }),
              ...(resolvedDecodeMs === undefined ? {} : { decodeMs: resolvedDecodeMs }),
              ...(resolvedDecodedOutputTokens === undefined
                ? {}
                : { decodedOutputTokens: resolvedDecodedOutputTokens }),
              ...(resolvedModelDurationMs === undefined
                ? {}
                : { modelDurationMs: resolvedModelDurationMs }),
              ...(resolvedLatestOutput !== undefined && resolvedLatestDecodeMs !== undefined
                ? {
                    latestStepOutputTokens: resolvedLatestOutput,
                    latestStepDecodeMs: resolvedLatestDecodeMs,
                  }
                : {}),
              ...(mergedModels === undefined ? {} : { models: mergedModels }),
            };
      return mergedOtherUsage === undefined ? mapped : { ...mapped, otherUsage: mergedOtherUsage };
    }
    if (observed !== undefined && observed.usageStatus !== "unavailable") {
      const models =
        observed.models !== undefined && observed.models.length > 0
          ? observed.models
          : context.observedTurnUsage?.models !== undefined &&
              context.observedTurnUsage.models.length > 0
            ? context.observedTurnUsage.models
            : undefined;
      return {
        ...observed,
        usageStatus: status === "completed" ? observed.usageStatus : "partial",
        hasSubagents,
        ...(mergedOtherUsage === undefined ? {} : { otherUsage: mergedOtherUsage }),
        ...(models === undefined ? {} : { models }),
      } as TurnTokenUsage;
    }
    const unavailable = acpPerTurnPromptUsage(
      context.promptUsage,
      hasSubagents,
      status,
      services.flavor.geminiPromptUsage,
    );
    return mergedOtherUsage === undefined
      ? unavailable
      : { ...unavailable, otherUsage: mergedOtherUsage };
  };

  const providerTurnPayload = (
    context: ActiveAcpTurn,
    status: OrchestrationV2ProviderTurn["status"],
    completedAt: DateTime.Utc | null,
  ): OrchestrationV2ProviderTurn => {
    const reportedModel =
      context.observedTurnUsage?.models?.at(-1) ?? context.observedTurnUsage?.usage?.models?.at(-1);
    return {
      id: context.providerTurnId,
      providerThreadId: context.input.providerThread.id,
      nodeId: context.input.rootNodeId,
      runAttemptId: context.input.attemptId,
      nativeTurnRef:
        context.nativePromptId === undefined
          ? { driver: services.driver, nativeId: context.nativeTurnId, strength: "weak" }
          : { driver: services.driver, nativeId: context.nativePromptId, strength: "strong" },
      ordinal: context.input.providerTurnOrdinal,
      status,
      startedAt: context.startedAt,
      completedAt,
      ...(context.liveTokenUsage === undefined ? {} : { tokenUsage: context.liveTokenUsage }),
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(status === "running" || status === "pending"
        ? {}
        : {
            // The prompt tap only captures usage for flavors that declared
            // per-turn counters, or a turn usage watcher when provided.
            turnTokenUsage: resolveTurnTokenUsage(context, status),
          }),
    };
  };
  return {
    emitContextInjections,
    pollWatcherContextInjections,
    watcherUsageFingerprint,
    pollWatcherLiveUsage,
    providerTurnPayload,
  };
}
export type AcpUsage = ReturnType<typeof makeAcpUsage>;
