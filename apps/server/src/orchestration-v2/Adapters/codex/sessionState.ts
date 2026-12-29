import { SessionCommandPrefixAllowlist } from "@prismux/core-shared/commandPrefixAllowlist";
import {
  makeCodexTurnTokenUsageState,
  getCodexTurnAccumulator,
  type CodexTurnTokenUsageState,
} from "../../../provider/CodexTurnTokenUsage.ts";
import type { CodexRateLimitSnapshot } from "../../../provider/codexUsageLimits.ts";
import type {
  OrchestrationV2ProviderGoal,
  ModelSelection,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
  ProviderRequestKind,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeMode,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import { CODEX_COMMAND_ITEM_ENV } from "./appServerProcess.ts";
import {
  type ActiveCodexTurnContext,
  type CodexSubagentThreadContext,
  type PendingCodexSubagentTurnStarted,
  type ActiveCodexProviderRetry,
  type PendingCodexRuntimeRequest,
  type TrackedRunningCommandItem,
  type CodexDynamicToolItem,
  type DeferredCodexRootTerminal,
  type CodexGoalHold,
  isDescendantCodexTurn,
} from "./turnContext.ts";

export interface CodexMcpStartupFailure {
  readonly message: string;
  readonly signIn: boolean;
}

/** A sign-in Codex started, waiting for its callback page on this machine to be opened. */
interface CodexMcpSignIn {
  readonly redirectUri: string;
  readonly state: string;
  readonly succeeded: Deferred.Deferred<boolean>;
}

export const makeCodexSessionState = Effect.fnUntraced(function* (
  { adapterOptions }: CodexAdapterEnvironment,
  { client, frozenContextIntentByThread, events }: CodexConnection,
) {
  const rateLimitSnapshot = yield* Ref.make<CodexRateLimitSnapshot | undefined>(undefined);
  const limitedTurnItems = yield* Ref.make(
    new Map<ProviderThreadId, Extract<OrchestrationV2TurnItem, { type: "error" }>>(),
  );
  const activeTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
  // Codex reports MCP startup on thread start, usually before the turn context exists.
  const mcpStartupFailures = new Map<string, Map<string, CodexMcpStartupFailure>>();
  // By server name: the shared app-server signs a server in for every thread at once.
  const mcpSignIns = new Map<string, CodexMcpSignIn>();
  const turnTokenUsageByThread = new Map<string, CodexTurnTokenUsageState>();
  const usageStateForThread = (nativeThreadId: string) => {
    let state = turnTokenUsageByThread.get(nativeThreadId);
    if (!state) {
      state = makeCodexTurnTokenUsageState();
      turnTokenUsageByThread.set(nativeThreadId, state);
    }
    return state;
  };
  const beginTurnTokenUsage = (context: ActiveCodexTurnContext) => {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (!nativeThreadId) return;
    const state = usageStateForThread(nativeThreadId);
    if (state.activeTurnId !== context.nativeTurnId) {
      state.byTurnId.clear();
      state.activeTurnId = context.nativeTurnId;
      getCodexTurnAccumulator(state, context.nativeTurnId);
    }
  };
  const markSubagentUsage = (context: ActiveCodexTurnContext) => {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (!nativeThreadId) return;
    getCodexTurnAccumulator(
      usageStateForThread(nativeThreadId),
      context.nativeTurnId,
    ).hasSubagents = true;
  };
  const pendingRootTurns = yield* Ref.make(
    new Map<string, ProviderAdapter.ProviderAdapterV2TurnInput>(),
  );
  const turnWaiters = yield* Ref.make(new Map<string, Deferred.Deferred<void, never>>());
  const subagentThreads = yield* Ref.make(new Map<string, CodexSubagentThreadContext>());
  const subagentSelections = new Map<string, Omit<ModelSelection, "instanceId">>();
  // A reroute names one turn; until new settings arrive, the thread's model is unknown.
  const reroutedTurnModels = new Map<string, string>();
  const reroutedThreads = new Set<string>();
  const reportedTurnModel = (nativeThreadId: string, nativeTurnId: string) => {
    const rerouted = reroutedTurnModels.get(nativeTurnId);
    reroutedTurnModels.delete(nativeTurnId);
    if (rerouted !== undefined) return rerouted;
    return reroutedThreads.has(nativeThreadId)
      ? undefined
      : subagentSelections.get(nativeThreadId)?.model;
  };
  const pendingSubagentTurns = yield* Ref.make(
    new Map<string, ReadonlyArray<PendingCodexSubagentTurnStarted>>(),
  );
  const nextProviderTurnOrdinals = yield* Ref.make(new Map<string, number>());
  const providerRetries = yield* Ref.make(new Map<ProviderTurnId, ActiveCodexProviderRetry>());
  const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());
  const pendingRuntimeRequests = yield* Ref.make(new Map<string, PendingCodexRuntimeRequest>());
  /** Completed by thread/closed after this connection unsubscribes from the native thread. */
  const threadClosings = new Map<string, Deferred.Deferred<void>>();
  /** Codex acceptForSession covers only the exact command or patch, not future commands. */
  const sessionApprovals = new Map<
    string,
    { readonly runtimeMode: RuntimeMode; readonly kinds: Set<ProviderRequestKind> }
  >();
  const sessionCommandPrefixes = new SessionCommandPrefixAllowlist();
  // `codex resume` and the Codex app list the native name. A failed rename, including on a
  // Codex without thread/name/set, is forgotten so the next turn sends it again.
  const appliedThreadNames = new Map<string, string>();
  const applyThreadName = Effect.fn("CodexAdapterV2.applyThreadName")(function* (
    threadId: string,
    name: string,
  ) {
    if (appliedThreadNames.get(threadId) === name) return;
    const renamed = yield* client
      .request("thread/name/set", { threadId, name })
      .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
    if (renamed) appliedThreadNames.set(threadId, name);
    else appliedThreadNames.delete(threadId);
  });
  /** Bind answers to the request's approval set so mode changes invalidate late answers. */
  const endSessionApprovalsOnModeChange = (context: ActiveCodexTurnContext) => {
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) return;
    const runtimeMode = context.input.runtimePolicy.runtimeMode;
    sessionCommandPrefixes.syncRuntimeMode(nativeThreadId, runtimeMode);
    if (sessionApprovals.get(nativeThreadId)?.runtimeMode !== runtimeMode) {
      sessionApprovals.delete(nativeThreadId);
    }
  };
  const sessionAllowance = (
    nativeThreadId: string,
    context: ActiveCodexTurnContext,
  ): Set<ProviderRequestKind> => {
    const runtimeMode = context.input.runtimePolicy.runtimeMode;
    const allowed = sessionApprovals.get(nativeThreadId);
    if (allowed?.runtimeMode === runtimeMode) return allowed.kinds;
    if (allowed !== undefined) return new Set();
    const kinds = new Set<ProviderRequestKind>();
    sessionApprovals.set(nativeThreadId, { runtimeMode, kinds });
    return kinds;
  };
  /** Retain settled contexts while background commands run so late item events still project. */
  const settledTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
  const runningCommandItemsByTurn = yield* Ref.make(
    new Map<string, Map<string, TrackedRunningCommandItem>>(),
  );
  const runningDynamicToolsByTurn = yield* Ref.make(
    new Map<string, Map<string, CodexDynamicToolItem>>(),
  );
  const interruptingNativeTurns = yield* Ref.make(new Set<string>());
  // Running commands the user is stopping outside a turn interrupt; their exit wakes nobody.
  const userStoppedCommandItemIds = yield* Ref.make(new Set<string>());
  if (adapterOptions.watchCommandStops !== undefined) {
    yield* adapterOptions.watchCommandStops({
      variable: CODEX_COMMAND_ITEM_ENV,
      onStop: Effect.fn("CodexAdapterV2.onCommandStop")(function* (itemId) {
        const running = yield* Ref.get(runningCommandItemsByTurn);
        if (![...running.values()].some((items) => items.has(itemId))) return;
        yield* Ref.update(userStoppedCommandItemIds, (current) => new Set(current).add(itemId));
      }),
      onStopAbandoned: (itemId) =>
        Ref.update(userStoppedCommandItemIds, (current) => {
          const updated = new Set(current);
          updated.delete(itemId);
          return updated;
        }),
    });
  }
  const terminalizedNonCompletedNativeTurns = yield* Ref.make(new Set<string>());
  // Keep the stream open until descendants settle to avoid stranding child projections.
  const deferredRootTerminals = yield* Ref.make(new Map<string, DeferredCodexRootTerminal>());
  const offeredContinuationItemsByTurn = yield* Ref.make(new Map<string, Set<string>>());
  const finalAnswerItemIdsByTurn = yield* Ref.make(new Map<string, Set<string>>());
  const completedFinalAnswerTextsByTurn = yield* Ref.make(new Map<string, Set<string>>());
  const imageTurns = new Map<
    string,
    {
      readonly running: Map<
        string,
        {
          readonly revisedPrompt: string | null;
          readonly transparentBackground: boolean | null;
        }
      >;
      readonly saved: Map<string, string>;
      pending: boolean;
      answer?: { readonly id: string; readonly text: string };
    }
  >();
  const imageTurn = (nativeTurnId: string) => {
    let state = imageTurns.get(nativeTurnId);
    if (state === undefined) {
      state = { running: new Map(), saved: new Map(), pending: false };
      imageTurns.set(nativeTurnId, state);
    }
    return state;
  };
  // Serialize native completion and interrupt timeout so only one publishes terminal events.
  const turnTerminalizationPermit = yield* Semaphore.make(1);
  const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
  const rootProviderThreads = new Map<string, OrchestrationV2ProviderThread>();
  const goalHolds = new Map<string, CodexGoalHold>();
  const continuedRuns = new Map<ProviderTurnId, Array<ActiveCodexTurnContext>>();
  const capacityContinuations = new Map<
    string,
    { readonly context: ActiveCodexTurnContext; readonly retry: ActiveCodexProviderRetry }
  >();
  const goalActivations = new Map<string, { stopped: boolean }>();
  // Held runs must not complete while Stop resolves its target.
  const goalStops = new Map<string, number>();
  // Goals paused because a delegated task will wake the thread; the next ordinary turn resumes them.
  const goalsPausedForWake = new Set<string>();
  const latestRunTurnId = (providerTurnId: ProviderTurnId) =>
    continuedRuns.get(providerTurnId)?.at(-1)?.providerTurnId ?? providerTurnId;
  const isContinuedRunDescendant = (
    candidate: ActiveCodexTurnContext,
    context: ActiveCodexTurnContext,
  ) =>
    (continuedRuns.get(context.providerTurnId) ?? [context]).some((ancestor) =>
      isDescendantCodexTurn(candidate, ancestor),
    );

  const withCodexFrozenMetadata = (
    providerThread: OrchestrationV2ProviderThread,
  ): OrchestrationV2ProviderThread => {
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId === undefined || nativeThreadId === null) return providerThread;
    const frozenIntent = frozenContextIntentByThread.get(nativeThreadId);
    if (
      frozenIntent === undefined ||
      providerThread.nativeMetadata?.codexFrozenContextIntent !== undefined
    ) {
      return providerThread;
    }
    return {
      ...providerThread,
      nativeMetadata: {
        ...providerThread.nativeMetadata,
        codexFrozenContextIntent: frozenIntent,
      },
    };
  };

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) => {
    if (event.type === "provider_thread.updated") {
      event = {
        ...event,
        providerThread: withCodexFrozenMetadata(event.providerThread),
      };
    }
    return Queue.offer(events, event).pipe(Effect.asVoid);
  };

  interface PendingMcpAppCapture {
    readonly item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>;
    readonly fiber: Fiber.Fiber<void>;
  }
  const pendingMcpAppCaptures = yield* Ref.make(
    new Map<string, ReadonlyMap<string, PendingMcpAppCapture>>(),
  );

  const resolveItemPosition =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      context: ActiveCodexTurnContext,
      nativeItemId: string,
      startedAt?: DateTime.Utc,
    ) {
      // Read the clock first so the lookup and the insert run without yielding.
      const now = startedAt ?? (yield* DateTime.now);
      const existing = context.itemPositions.get(nativeItemId);
      if (existing !== undefined) {
        return existing;
      }
      const position = {
        ordinal: context.providerTurnOrdinal * 100 + context.itemPositions.size + 1,
        startedAt: now,
      };
      context.itemPositions.set(nativeItemId, position);
      return position;
    });

  const resolveItemOrdinal = (context: ActiveCodexTurnContext, nativeItemId: string) =>
    resolveItemPosition(context, nativeItemId).pipe(Effect.map((position) => position.ordinal));

  const nextProviderTurnOrdinal = (
    providerThreadId: OrchestrationV2ProviderThread["id"],
    minimum: number,
  ) =>
    Ref.modify(nextProviderTurnOrdinals, (current) => {
      const previous = current.get(String(providerThreadId));
      const next = previous === undefined ? minimum : Math.max(previous + 1, minimum);
      const updated = new Map(current);
      updated.set(String(providerThreadId), next);
      return [next, updated];
    });
  return {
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
    terminalizedNonCompletedNativeTurns,
    nextProviderTurnOrdinal,
    subagentThreads,
    pendingSubagentTurns,
    subagentSelections,
    resolveItemOrdinal,
    finalAnswerItemIdsByTurn,
    completedFinalAnswerTextsByTurn,
    imageTurn,
    imageTurns,
    runningCommandItemsByTurn,
    pendingMcpAppCaptures,
    runningDynamicToolsByTurn,
    offeredContinuationItemsByTurn,
    planIds,
    rateLimitSnapshot,
    turnTerminalizationPermit,
    isContinuedRunDescendant,
    deferredRootTerminals,
    goalHolds,
    goalStops,
    goalsPausedForWake,
    interruptingNativeTurns,
    goalActivations,
    reportedTurnModel,
    usageStateForThread,
    turnWaiters,
    threadClosings,
    pendingRootTurns,
    latestRunTurnId,
    applyThreadName,
    mcpSignIns,
    sessionApprovals,
    sessionCommandPrefixes,
    reroutedThreads,
    reroutedTurnModels,
    markSubagentUsage,
    userStoppedCommandItemIds,
    sessionAllowance,
    pendingRuntimeRequests,
    turnTokenUsageByThread,
  } as const;
});

export type CodexSessionState = Effect.Success<ReturnType<typeof makeCodexSessionState>>;
