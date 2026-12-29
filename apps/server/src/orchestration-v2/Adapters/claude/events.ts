import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import {
  buildContextInjectionTurnItem,
  type TrackedContextInjectionPayload,
} from "@prismux/provider-core/server/contextInjectionTracker";
import type { ClaudeCumulativeTurnTotals } from "../../../provider/ClaudeTurnTokenUsage.ts";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { makeProviderRetryTurnItem } from "@prismux/provider-core/server/failure";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeAgentSdkQuerySession } from "./queryProtocol.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import {
  isClaudeProviderContinuationTurn,
  mergeClaudeDiscoveredSkills,
} from "./promptLifecycle.ts";
import { normalizeClaudeSessionTitle } from "./threadHistory.ts";
import {
  type ClaudeMessageUsage,
  claudeMessageInputTokens,
  optionalClaudeUsageTokenCount,
  claudeThinkingOutputTokens,
  claudeAutoCompactThreshold,
  claudeProviderTurnTokenUsage,
} from "./usage.ts";

export function makeClaudeEvents(
  {
    claudeContextWindow,
    sdkInitSkillsByNativeThread,
    sdkInitMcpServersByNativeThread,
    sdkInitBuiltinToolsByNativeThread,
    contextInjectionTracker,
    hostHomeDir,
    hostEnvironment,
    adapterOptions,
    hostPlatform,
    idAllocator,
  }: ClaudeAdapterEnvironment,
  {
    pdfBudgets,
    appliedSessionTitles,
    frozenSystemPromptSeedByNativeThread,
    clearedNativeSessions,
    events,
    lastProviderThreadByNativeThread,
    activeTurn,
    providerRetries,
    sessionCommandPrefixes,
  }: ClaudeSessionState,
) {
  // Overlays state the adapter owns per native session onto persisted provider metadata.
  const withAdapterNativeMetadata = (
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
  ): OrchestrationV2ProviderThread => {
    const budget = pdfBudgets.get(nativeThreadId);
    const hasAppliedTitle = appliedSessionTitles.has(nativeThreadId);
    const recordedTitle = providerThread.nativeMetadata?.title;
    const frozenSeed = frozenSystemPromptSeedByNativeThread.get(nativeThreadId);
    if (
      budget === undefined &&
      !hasAppliedTitle &&
      recordedTitle === undefined &&
      frozenSeed === undefined
    ) {
      return providerThread;
    }
    return {
      ...providerThread,
      nativeMetadata: {
        ...providerThread.nativeMetadata,
        ...(budget === undefined
          ? {}
          : {
              claudeAttachmentBudget: {
                bytesUsed: budget.committed.bytes,
                pagesUsed: budget.committed.pages,
              },
            }),
        ...(frozenSeed === undefined
          ? {}
          : {
              claudeFrozenPromptSeed: {
                ...(frozenSeed.prompt === undefined ? {} : { prompt: frozenSeed.prompt }),
                hasOpenPreview: frozenSeed.hasOpenPreview,
                hasOpenDeviceSession: frozenSeed.hasOpenDeviceSession,
                hasLinkedEnvironments: frozenSeed.hasLinkedEnvironments,
              },
            }),
        // A cleared title makes the next turn after a restart retry a rename that failed.
        ...(hasAppliedTitle
          ? { title: normalizeClaudeSessionTitle(appliedSessionTitles.get(nativeThreadId)) }
          : recordedTitle === undefined
            ? {}
            : { title: null }),
      },
    };
  };

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) => {
    if (event.type === "provider_thread.updated") {
      const nativeThreadId = event.providerThread.nativeThreadRef?.nativeId ?? "";
      event = {
        ...event,
        providerThread: withAdapterNativeMetadata(event.providerThread, nativeThreadId),
      };
      const nativeSessionId = clearedNativeSessions.get(nativeThreadId);
      if (nativeSessionId !== undefined) {
        event = {
          ...event,
          providerThread: {
            ...event.providerThread,
            nativeThreadRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: nativeSessionId,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
          },
        };
      }
    }
    return Queue.offer(events, event).pipe(Effect.asVoid);
  };

  const persistAttachmentBudget = Effect.fnUntraced(function* (nativeThreadId: string) {
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (providerThread === undefined) return;
    const active = yield* Ref.get(activeTurn);
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver: CLAUDE_PROVIDER,
      providerThread: {
        ...providerThread,
        status: active?.nativeThreadId === nativeThreadId ? "active" : providerThread.status,
        updatedAt: yield* DateTime.now,
      },
    });
  });

  // Usage without input is a placeholder, not a context measurement.
  const emitContextUsage = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    usage: ClaudeMessageUsage | number,
    requestStarted = false,
  ) {
    const now = yield* DateTime.now;
    // Only message_start marks the request start; an assistant snapshot
    // arrives after generation, so it leaves the cache expiry unknown.
    if (requestStarted && context.streamUsage !== null) context.streamUsage.requestedAt = now;
    const maxTokens = claudeContextWindow(context.input.modelSelection);
    let cumulativeTotals: ClaudeCumulativeTurnTotals | undefined;
    if (typeof usage !== "number") {
      const stepInput = claudeMessageInputTokens(usage);
      if (stepInput <= 0) return;
      context.compactionTokens = undefined;
      const stepOutput = optionalClaudeUsageTokenCount(usage.output_tokens) ?? 0;
      const stepCached = optionalClaudeUsageTokenCount(usage.cache_read_input_tokens) ?? 0;
      const stepCacheCreation =
        optionalClaudeUsageTokenCount(usage.cache_creation_input_tokens) ?? 0;
      const stepReasoning = claudeThinkingOutputTokens(usage, stepOutput);
      cumulativeTotals = context.recordStepUsage(context.streamUsage?.messageId, {
        inputTokens: stepInput,
        outputTokens: stepOutput,
        cachedInputTokens: stepCached,
        cacheCreationTokens: stepCacheCreation,
        reasoningOutputTokens: stepReasoning,
      });
    }
    const tokenUsage =
      typeof usage === "number"
        ? {
            usedTokens: usage,
            maxTokens,
            ...claudeAutoCompactThreshold(context.autoCompactWindow, maxTokens),
            updatedAt: DateTime.formatIso(now),
          }
        : claudeProviderTurnTokenUsage(
            usage,
            maxTokens,
            DateTime.formatIso(now),
            context.autoCompactWindow,
            context.streamUsage?.requestedAt,
            context.stepTiming.summarize(),
            cumulativeTotals,
          );
    context.latestContextUsage = {
      usedTokens: tokenUsage.usedTokens,
      ...(tokenUsage.maxTokens == null ? {} : { maxTokens: tokenUsage.maxTokens }),
      ...(tokenUsage.autoCompactThreshold == null
        ? {}
        : { autoCompactThreshold: tokenUsage.autoCompactThreshold }),
    };
    yield* emitProviderEvent({
      type: "provider_turn.updated",
      driver: CLAUDE_PROVIDER,
      threadId: context.input.threadId,
      providerTurn: {
        id: context.providerTurnId,
        providerThreadId: context.input.providerThread.id,
        nodeId: context.input.rootNodeId,
        runAttemptId: context.input.attemptId,
        nativeTurnRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: context.nativeTurnId,
          strength: "strong",
        },
        ordinal: context.providerTurnOrdinal,
        status: "running",
        startedAt: context.startedAt,
        completedAt: null,
        tokenUsage,
        ...(context.executedModel === undefined ? {} : { model: context.executedModel }),
      },
    });
  });

  // Claude has no recovered frame; the next assistant message proves recovery.
  // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
  const completeProviderRetry = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    updatedAt: DateTime.Utc,
  ) {
    const providerRetry = yield* Ref.modify(providerRetries, (current) => {
      const retry = current.get(context.providerTurnId);
      if (retry === undefined) {
        return [undefined, current] as const;
      }
      const updated = new Map(current);
      updated.delete(context.providerTurnId);
      return [retry, updated] as const;
    });
    if (providerRetry === undefined) {
      return;
    }
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: makeProviderRetryTurnItem({
        driver: CLAUDE_PROVIDER,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        itemOrdinal: providerRetry.itemOrdinal,
        failure: providerRetry.failure,
        retry: providerRetry.retry,
        status: "completed",
        startedAt: providerRetry.startedAt,
        updatedAt,
      }),
    }).pipe(Effect.withSpan("ClaudeAdapterV2.completeProviderRetry"));
  });

  const rememberProviderThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId === undefined || nativeThreadId === null) {
        return;
      }
      const enriched = withAdapterNativeMetadata(providerThread, nativeThreadId);
      yield* Ref.update(lastProviderThreadByNativeThread, (current) =>
        new Map(current).set(nativeThreadId, enriched),
      );
    });

  // `claude --resume` shows the native title. A failed or timed-out rename forgets the
  // applied title so the next turn, even after a restart, sends it again.
  const applySessionTitle = Effect.fn("ClaudeAdapterV2.applySessionTitle")(function* (
    query: ClaudeAgentSdkQuerySession,
    nativeThreadId: string,
    title: string,
  ) {
    if (appliedSessionTitles.get(nativeThreadId) === title) return;
    const renamed = yield* query
      .renameSession(title)
      .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
    if (renamed) {
      appliedSessionTitles.set(nativeThreadId, title);
    } else {
      appliedSessionTitles.delete(nativeThreadId);
    }
    const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (remembered !== undefined) {
      yield* rememberProviderThread(remembered);
    }
  });

  const resolveItemOrdinal = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
    Effect.sync(() => {
      const existing = context.itemOrdinals.get(nativeItemId);
      if (existing !== undefined) {
        return existing;
      }
      const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
      context.itemOrdinals.set(nativeItemId, ordinal);
      return ordinal;
    });

  const emitObservedContextInjections = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    occurredAt?: DateTime.Utc,
  ) {
    if (
      isClaudeProviderContinuationTurn(context.input) ||
      context.input.resume ||
      context.input.restartContinuationOfRunId !== undefined
    ) {
      return;
    }
    const discoveredSkills = mergeClaudeDiscoveredSkills(
      context.localSkills,
      sdkInitSkillsByNativeThread.get(context.nativeThreadId),
    );
    const discoveredMcpServers = sdkInitMcpServersByNativeThread.get(context.nativeThreadId);
    const discoveredTools = sdkInitBuiltinToolsByNativeThread.get(context.nativeThreadId);
    const observed = contextInjectionTracker.observeTurn({
      providerThreadId: String(context.input.providerThread.id),
      agent: "claude",
      cwd: context.input.runtimePolicy.cwd,
      homeDir: hostHomeDir,
      env: { ...hostEnvironment, ...adapterOptions.environment },
      platform: hostPlatform,
      branch: context.input.appThread.branch,
      runtimeMode: context.input.runtimePolicy.runtimeMode,
      interactionMode: context.input.runtimePolicy.interactionMode,
      model: context.input.modelSelection.model,
      alreadyHasTurns:
        context.input.providerTurnOrdinal > 1 || context.input.nativeThreadHasTurns === true,
      ...(discoveredSkills.length > 0 ? { discoveredSkills } : {}),
      ...(discoveredMcpServers && discoveredMcpServers.length > 0 ? { discoveredMcpServers } : {}),
      ...(discoveredTools && discoveredTools.length > 0 ? { discoveredTools } : {}),
    });
    sessionCommandPrefixes.syncRuntimeMode(
      context.input.providerThread.id,
      context.input.runtimePolicy.runtimeMode,
    );
    if (observed.length === 0) return;
    const timestamp = occurredAt ?? (yield* DateTime.now);
    for (const injection of observed) {
      const isSkillCatalog = injection.sourceKey === "skill-catalog";
      if (isSkillCatalog && injection.baseline === true) {
        context.skillCatalogBaselineEmitted = true;
      }
      // If Turn 1 already emitted a skill-catalog baseline at attachTurn and system/init
      // enriches it with SDK-only skills in the same turn, update that item in place as baseline.
      const payload: TrackedContextInjectionPayload =
        isSkillCatalog && context.skillCatalogBaselineEmitted && injection.baseline !== true
          ? {
              ...injection,
              baseline: true,
              supersedesPrevious: undefined,
              statusLabel: "已载入",
            }
          : injection;
      const nativeItemId = isSkillCatalog
        ? `context-injection:${context.providerTurnId}:${injection.sourceKey}`
        : `context-injection:${context.providerTurnId}:${injection.sourceKey}:${injection.digest.slice(0, 12)}`;
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: buildContextInjectionTurnItem({
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: nativeItemId,
            strength: "weak",
          },
          ordinal: yield* resolveItemOrdinal(context, nativeItemId),
          occurredAt: timestamp,
          payload,
        }),
      });
    }
  });

  const providerTurnPayload = (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc | null;
  }): OrchestrationV2ProviderTurn => ({
    id: input.context.providerTurnId,
    providerThreadId: input.context.input.providerThread.id,
    nodeId: input.context.input.rootNodeId,
    runAttemptId: input.context.input.attemptId,
    nativeTurnRef: {
      driver: CLAUDE_PROVIDER,
      nativeId: input.context.nativeMessageCursor ?? input.context.nativeTurnId,
      strength: "weak",
    },
    ordinal: input.context.providerTurnOrdinal,
    status: input.status,
    startedAt: input.context.startedAt,
    completedAt: input.completedAt,
    ...(input.context.executedModel === undefined ? {} : { model: input.context.executedModel }),
  });
  return {
    rememberProviderThread,
    emitProviderEvent,
    resolveItemOrdinal,
    persistAttachmentBudget,
    providerTurnPayload,
    emitContextUsage,
    completeProviderRetry,
    emitObservedContextInjections,
    applySessionTitle,
  } as const;
}

export type ClaudeEvents = ReturnType<typeof makeClaudeEvents>;
