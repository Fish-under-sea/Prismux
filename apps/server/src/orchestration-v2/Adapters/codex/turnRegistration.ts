import { buildContextInjectionTurnItem } from "@prismux/provider-core/server/contextInjectionTracker";
import { createTurnStepTimingTracker } from "@prismux/provider-core/server/turnStepTiming";
import { isDelegatedAppThread, type OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexSessionState } from "./sessionState.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexNativeItemRef } from "./protocol.ts";
import { providerGoalsEqual } from "./goals.ts";
import { type ActiveCodexTurnContext, codexRetryTurnItem } from "./turnContext.ts";

const CodexThreadSampleResponse = Schema.Struct({ text: Schema.NullOr(Schema.String) });
const decodeCodexThreadSampleResponse = Schema.decodeUnknownEffect(CodexThreadSampleResponse);
export const CODEX_PROMPT_SUGGESTION_PROMPT =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.";

export function makeCodexTurnRegistration(
  {
    idAllocator,
    contextInjectionTracker,
    hostHomeDir,
    adapterOptions,
    hostEnvironment,
    hostPlatform,
  }: CodexAdapterEnvironment,
  { input, client, additionalContextByThread, resolvedRuntime }: CodexConnection,
  {
    emitProviderEvent,
    rootProviderThreads,
    goalsByNativeThread,
    mcpStartupFailures,
    resolveItemPosition,
    providerRetries,
    activeTurns,
    capacityContinuations,
    continuedRuns,
    limitedTurnItems,
    beginTurnTokenUsage,
    endSessionApprovalsOnModeChange,
    settledTurns,
  }: CodexSessionState,
) {
  const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
  // Best effort: older Codex lacks thread/sample, and a sample fails once the user sends again.
  // Delegated threads share this session but have no one typing, so they never sample.
  const samplePromptSuggestion = Effect.fn("CodexAdapterV2.samplePromptSuggestion")(
    function* (context: ActiveCodexTurnContext, nativeThreadId: string, nativeTurnId: string) {
      if (isDelegatedAppThread(context.input.appThread) || !(yield* promptSuggestionsEnabled)) {
        return;
      }
      const response = yield* client.raw.request("thread/sample", {
        threadId: nativeThreadId,
        expectedTurnId: nativeTurnId,
        prompt: CODEX_PROMPT_SUGGESTION_PROMPT,
        effort: "low",
      });
      const suggestion = (yield* decodeCodexThreadSampleResponse(response)).text?.trim() ?? "";
      // Delegated completion wakes arrive as user input, so samples can imitate one.
      if (suggestion.length === 0 || suggestion.startsWith("Delegated task")) return;
      yield* emitProviderEvent({
        type: "prompt_suggestion.updated",
        driver: CODEX_PROVIDER,
        threadId: context.projectionThreadId,
        runId: context.input.runId,
        text: suggestion,
      });
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("orchestration-v2.codex-prompt-suggestion-failed", { cause }),
    ),
  );

  // Setting a goal passes through cleared and paused states; publish only the result.
  const goalUpdatesHeld = new Set<string>();
  const emitGoalUpdate = Effect.fnUntraced(function* (nativeThreadId: string) {
    const providerThread = rootProviderThreads.get(nativeThreadId);
    if (
      providerThread === undefined ||
      !goalsByNativeThread.has(nativeThreadId) ||
      goalUpdatesHeld.has(nativeThreadId)
    ) {
      return;
    }
    const goal = goalsByNativeThread.get(nativeThreadId) ?? null;
    if (providerGoalsEqual(providerThread.goal ?? null, goal)) return;
    const updated = { ...providerThread, goal, updatedAt: yield* DateTime.now };
    rootProviderThreads.set(nativeThreadId, updated);
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver: CODEX_PROVIDER,
      providerThread: updated,
    });
  });

  const rememberRootProviderThread = Effect.fnUntraced(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) return;
    rootProviderThreads.set(nativeThreadId, providerThread);
    yield* emitGoalUpdate(nativeThreadId);
  });

  const emitMcpStartupFailures = Effect.fn("CodexAdapterV2.emitMcpStartupFailures")(function* (
    context: ActiveCodexTurnContext,
  ) {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) return;
    const failures = mcpStartupFailures.get(nativeThreadId);
    if (failures === undefined) return;
    mcpStartupFailures.delete(nativeThreadId);
    for (const [name, failure] of failures) {
      const nativeItemId = `mcp-startup-failed:${context.providerTurnId}:${name}`;
      const { ordinal, startedAt } = yield* resolveItemPosition(context, nativeItemId);
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_PROVIDER,
            nativeItemId,
          }),
          threadId: context.projectionThreadId,
          runId: context.projectionRunId,
          nodeId: context.providerNodeId,
          providerThreadId: context.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: { ...codexNativeItemRef(nativeItemId), strength: "weak" },
          parentItemId: null,
          ordinal,
          type: "system_notice",
          status: "completed",
          title: `MCP server ${name} failed to start`,
          message: failure.message,
          ...(failure.signIn ? { mcpSignIn: { server: name } } : {}),
          startedAt,
          completedAt: startedAt,
          updatedAt: startedAt,
        },
      });
    }
  });

  const releaseGoalUpdates = (nativeThreadId: string) =>
    Effect.suspend(() => {
      goalUpdatesHeld.delete(nativeThreadId);
      return emitGoalUpdate(nativeThreadId);
    });

  // Only new model output proves recovery; local item/completed can arrive during upstream retries.
  // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
  const completeProviderRetry = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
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
      driver: CODEX_PROVIDER,
      turnItem: codexRetryTurnItem(context, providerRetry, "completed", updatedAt),
    }).pipe(Effect.withSpan("CodexAdapterV2.completeProviderRetry"));
  });

  const registerRootTurn = Effect.fn("CodexAdapterV2.registerRootTurn")(function* (input: {
    readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
    readonly nativeTurnId: string;
    readonly startedAt: DateTime.Utc;
    readonly waitForNativeStart?: boolean;
  }) {
    const existing = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
    if (existing !== undefined) {
      return existing;
    }
    const providerTurnId = idAllocator.derive.providerTurn({
      driver: CODEX_PROVIDER,
      nativeTurnId: input.nativeTurnId,
    });
    const context: ActiveCodexTurnContext = {
      ...(input.waitForNativeStart ? { nativeStartReady: yield* Deferred.make<void>() } : {}),
      input: input.turnInput,
      projectionAppThread: input.turnInput.appThread,
      projectionThreadId: input.turnInput.threadId,
      projectionRunId: input.turnInput.runId,
      nativeTurnId: input.nativeTurnId,
      providerThread: input.turnInput.providerThread,
      providerTurnId,
      providerTurnOrdinal: input.turnInput.providerTurnOrdinal,
      providerNodeId: input.turnInput.rootNodeId,
      providerNodeStartedAt: input.startedAt,
      itemParentNodeId: input.turnInput.rootNodeId,
      rootNodeId: input.turnInput.rootNodeId,
      subagent: null,
      startedAt: input.startedAt,
      itemPositions: new Map(),
      stepTiming: createTurnStepTimingTracker(),
      fileChangeKindsByItem: new Map(),
      messagePhases: new Map(),
      runningCompactionItemIds: new Set(),
      runningWebSearchItems: new Map(),
    };
    context.stepTiming.startStep(yield* Clock.currentTimeMillis);
    const nativeThreadId = input.turnInput.providerThread.nativeThreadRef?.nativeId;
    const continuation =
      nativeThreadId == null ? undefined : capacityContinuations.get(nativeThreadId);
    if (continuation !== undefined) {
      context.capacityRetryAttempt = continuation.context.capacityRetryAttempt ?? 0;
      yield* Ref.update(providerRetries, (current) =>
        new Map(current).set(providerTurnId, continuation.retry),
      );
      const turns = continuedRuns.get(continuation.context.providerTurnId) ?? [
        continuation.context,
      ];
      turns.push(context);
      continuedRuns.set(continuation.context.providerTurnId, turns);
      continuedRuns.set(providerTurnId, turns);
      if (continuation.context.capacityRetryPending !== undefined) {
        yield* Deferred.succeed(continuation.context.capacityRetryPending, context);
      }
    }
    yield* Ref.update(limitedTurnItems, (current) => {
      const next = new Map(current);
      next.delete(context.providerThread.id);
      return next;
    });
    beginTurnTokenUsage(context);
    endSessionApprovalsOnModeChange(context);
    yield* Ref.update(activeTurns, (current) => {
      const updated = new Map(current);
      updated.set(input.nativeTurnId, context);
      return updated;
    });
    if (continuation !== undefined && nativeThreadId != null) {
      capacityContinuations.delete(nativeThreadId);
    }
    yield* emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: input.turnInput.threadId,
      providerTurn: {
        id: providerTurnId,
        providerThreadId: input.turnInput.providerThread.id,
        nodeId: input.turnInput.rootNodeId,
        runAttemptId: input.turnInput.attemptId,
        nativeTurnRef: {
          driver: CODEX_PROVIDER,
          nativeId: input.nativeTurnId,
          strength: "strong",
        },
        ordinal: input.turnInput.providerTurnOrdinal,
        status: "running",
        startedAt: input.startedAt,
        completedAt: null,
      },
    });
    yield* rememberRootProviderThread(input.turnInput.providerThread);
    yield* emitMcpStartupFailures(context);
    if (
      input.turnInput.restartContinuationOfRunId === undefined &&
      input.turnInput.resume !== true
    ) {
      const additionalContext =
        nativeThreadId == null
          ? undefined
          : (yield* Ref.get(additionalContextByThread)).get(nativeThreadId);
      // Exclude prompt-keyword-volatile `prismux_*` runtime/orchestration sections (keeping
      // `prismux_workspace` and caller-supplied appContext) so changing prompt wording across
      // turns never churns `runtime-context` into repeated "已更新" emissions.
      const stableAdditionalEntries =
        additionalContext === undefined
          ? []
          : Object.entries(additionalContext)
              .filter(([key]) => key === "prismux_workspace" || !key.startsWith("prismux_"))
              .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
      const prismuxInstructions =
        stableAdditionalEntries.length === 0
          ? undefined
          : stableAdditionalEntries.map(([key, entry]) => `${key}: ${entry.value}`).join("\n\n");
      const observedInjections = contextInjectionTracker.observeTurn({
        providerThreadId: String(context.providerThread.id),
        agent: "codex",
        cwd: context.input.runtimePolicy.cwd,
        homeDir: hostHomeDir,
        env: resolvedRuntime?.environment ?? adapterOptions.environment ?? hostEnvironment,
        platform: hostPlatform,
        branch: context.input.appThread.branch,
        runtimeMode: context.input.runtimePolicy.runtimeMode,
        interactionMode: context.input.runtimePolicy.interactionMode,
        model: context.input.modelSelection.model,
        alreadyHasTurns:
          input.turnInput.providerTurnOrdinal > 1 || input.turnInput.nativeThreadHasTurns === true,
        ...(prismuxInstructions ? { prismuxInstructions } : {}),
      });
      for (const injection of observedInjections) {
        const nativeItemId = `context-injection:${context.providerTurnId}:${injection.sourceKey}:${injection.digest.slice(0, 12)}`;
        const { ordinal, startedAt: itemStartedAt } = yield* resolveItemPosition(
          context,
          nativeItemId,
        );
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: buildContextInjectionTurnItem({
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_PROVIDER,
              nativeItemId,
            }),
            threadId: context.projectionThreadId,
            runId: context.projectionRunId,
            nodeId: context.providerNodeId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: { ...codexNativeItemRef(nativeItemId), strength: "weak" },
            ordinal,
            occurredAt: itemStartedAt,
            payload: injection,
          }),
        });
      }
    }
    return context;
  });

  const findActiveTurnByNativeThreadId =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string) {
      const turns = Array.from((yield* Ref.get(activeTurns)).values());
      return turns.find(
        (context) => context.providerThread.nativeThreadRef?.nativeId === nativeThreadId,
      );
    });

  // Native events can arrive before their turn registers, so lookups retry briefly.
  const awaitRegisteredTurn = Effect.fnUntraced(function* (
    lookup: Effect.Effect<ActiveCodexTurnContext | undefined>,
    attemptsRemaining = 1_000,
  ): Effect.fn.Return<ActiveCodexTurnContext | undefined> {
    const context = yield* lookup;
    if (context !== undefined || attemptsRemaining <= 0) {
      return context;
    }
    yield* Effect.yieldNow;
    return yield* awaitRegisteredTurn(lookup, attemptsRemaining - 1);
  });

  // Streaming updates repeatedly await this context; avoid a span for each update.
  const awaitActiveTurn = (nativeTurnId: string) =>
    awaitRegisteredTurn(Ref.get(activeTurns).pipe(Effect.map((turns) => turns.get(nativeTurnId))));

  const resolveItemEventContext =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      const settled = (yield* Ref.get(settledTurns)).get(nativeTurnId);
      if (settled !== undefined) {
        return { context: settled, settled: true } as const;
      }
      const context = yield* awaitActiveTurn(nativeTurnId);
      return context === undefined ? undefined : ({ context, settled: false } as const);
    });
  return {
    findActiveTurnByNativeThreadId,
    awaitActiveTurn,
    completeProviderRetry,
    resolveItemEventContext,
    emitGoalUpdate,
    samplePromptSuggestion,
    registerRootTurn,
    rememberRootProviderThread,
    goalUpdatesHeld,
    releaseGoalUpdates,
    emitMcpStartupFailures,
    awaitRegisteredTurn,
  } as const;
}

export type CodexTurnRegistration = ReturnType<typeof makeCodexTurnRegistration>;
