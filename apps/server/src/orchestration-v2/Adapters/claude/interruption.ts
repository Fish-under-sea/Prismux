import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type { OrchestrationV2ProviderFailure } from "@prismux/core-contracts";
import type * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import {
  makeProviderFailure,
  PROVIDER_RETRY_BUDGET_MS,
} from "@prismux/provider-core/server/failure";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";

// How long a Stop waits for the CLI to exit before the user is offered Force stop.
const CLAUDE_STOP_CONFIRM_TIMEOUT_MS = 10_000;

export const makeClaudeInterruption = Effect.fnUntraced(function* ({
  adapterEnvironment: { queryRunner },
  sessionState: {
    providerRetries,
    activeTurn,
    interruptedTurns,
    queryContext,
    input,
    sessionCommandPrefixes,
    clearedNativeSessions,
  },
  backgroundTasks: {
    clearWakeStateForNativeThread,
    resetBackgroundTaskStateForNativeThreadProcess,
  },
  toolCalls: { endSubagentCallsOfClosedQuery },
  turnFinalization: { finalizeActiveTurnAfterQueryExit, endSubagentsOfReplacedQuery },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly toolCalls: ClaudeToolCalls;
  readonly turnFinalization: ClaudeTurnFinalization;
}) {
  // A hung request can take many minutes per attempt, so the budget spans the
  // whole retry window rather than counting attempts.
  const failExpiredProviderRetry = Effect.fn("ClaudeAdapterV2.failExpiredProviderRetry")(function* (
    context: ActiveClaudeTurnContext,
    startedAt: DateTime.Utc,
  ) {
    const isCurrentRetry = Effect.gen(function* () {
      const retry = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
      return retry?.startedAt === startedAt && (yield* Ref.get(activeTurn)) === context
        ? retry
        : undefined;
    });
    const retry = yield* isCurrentRetry;
    if (retry === undefined) return;
    yield* failStalledTurn(
      context,
      { ...retry.failure, retryable: false },
      Effect.map(isCurrentRetry, (current) => current !== undefined),
    );
  });

  // Partial messages are on, so a started prompt or a sent request streams within seconds.
  // A gateway can hold the request open without ever letting the CLI time out and retry.
  const failUnansweredRequest = Effect.fn("ClaudeAdapterV2.failUnansweredRequest")(function* (
    context: ActiveClaudeTurnContext,
    since: DateTime.Utc,
  ) {
    const isUnanswered = Effect.map(
      Ref.get(activeTurn),
      (active) => active === context && context.unansweredRequestSince === since,
    );
    if (!(yield* isUnanswered)) return;
    yield* failStalledTurn(
      context,
      makeProviderFailure({
        class: "transport_error",
        code: "claude_request_unanswered",
        message: `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`,
        retryable: false,
      }),
      // Once the stop is sent, a frame clearing the silence must not skip forced settlement.
      Effect.map(Ref.get(activeTurn), (active) => active === context),
    );
  });

  const failStalledTurn = Effect.fn("ClaudeAdapterV2.failStalledTurn")(function* (
    context: ActiveClaudeTurnContext,
    failure: OrchestrationV2ProviderFailure,
    stillStalled: Effect.Effect<boolean>,
  ) {
    // A user Stop already in flight keeps its interrupted outcome.
    if ((yield* Ref.get(interruptedTurns)).has(context.providerTurnId)) return;
    context.retryBudgetFailure = failure;
    const liveQuery = yield* Ref.get(queryContext);
    yield* interruptTurn({
      providerThread: context.input.providerThread,
      providerTurnId: context.providerTurnId,
    }).pipe(
      Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.claude-retry-budget-stop-failed", { cause }),
      ),
    );
    if (liveQuery === null || !(yield* stillStalled)) return;
    // The CLI did not confirm the stop; settle the turn without it.
    const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
      current?.query === liveQuery.query ? [true, null] : [false, current],
    );
    if (!ownedLiveQuery) return;
    liveQuery.stopping = true;
    yield* liveQuery.query.close.pipe(
      Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
      Effect.ignore,
    );
    yield* finalizeActiveTurnAfterQueryExit(liveQuery);
    yield* endSubagentCallsOfClosedQuery(liveQuery.nativeThreadId, "interrupted");
    yield* Deferred.succeed(liveQuery.closed, undefined);
  });

  const interruptTurn = Effect.fn("ClaudeAdapterV2.interruptTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
      const existing = yield* Ref.get(queryContext);
      const currentTurn = yield* Ref.get(activeTurn);
      const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
      if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
        if (nativeThreadId === null) return;
        if (existing === null || existing.nativeThreadId !== nativeThreadId) {
          yield* clearWakeStateForNativeThread(nativeThreadId);
          yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "idle",
          });
          return;
        }
        yield* closeLiveQueryForNativeThread(nativeThreadId);
        const current = yield* Ref.get(queryContext);
        if (current === null || current.query === existing.query) {
          yield* clearWakeStateForNativeThread(nativeThreadId);
          yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "idle",
          });
        }
        return;
      }
      if (existing === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
        });
      }
      if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
        });
      }
      yield* Ref.update(interruptedTurns, (current) => {
        const next = new Set(current);
        next.add(turnInput.providerTurnId);
        return next;
      });
      if (!(yield* Deferred.isDone(existing.closed))) {
        yield* existing.query.interrupt.pipe(
          Effect.timeoutOption("10 seconds"),
          // Teardown can close the CLI between the check and the write.
          Effect.catch((error) =>
            Deferred.isDone(existing.closed).pipe(
              Effect.flatMap((closed) => (closed ? Effect.void : Effect.fail(error))),
            ),
          ),
        );
        yield* existing.query.close.pipe(Effect.ignore);
      }
      const closed = yield* Deferred.await(existing.closed).pipe(
        Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
      );
      if (Option.isSome(closed)) {
        return;
      }
      // The turn stays open: the CLI may still be working, and the user decides
      // whether to Force stop it.
      yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
        providerSessionId: input.providerSessionId,
        providerThreadId: turnInput.providerThread.id,
        providerTurnId: turnInput.providerTurnId,
      });
      return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: turnInput.providerThread.id,
        providerTurnId: turnInput.providerTurnId,
        timeoutMs: CLAUDE_STOP_CONFIRM_TIMEOUT_MS,
      });
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterInterruptTimeoutError"
            ? cause
            : new ProviderAdapter.ProviderAdapterInterruptError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
                cause,
              }),
        ),
      ),
  );

  const closeSession = Effect.fnUntraced(function* () {
    sessionCommandPrefixes.clearAll();
    const existing = yield* Ref.get(queryContext);
    if (existing !== null) {
      // Marked first so a concurrent Stop skips or tolerates writes to the closing CLI;
      // the scope interrupts the stream fiber, so it may never mark its query closed.
      yield* Deferred.succeed(existing.closed, undefined);
      yield* existing.query.close.pipe(Effect.ignore);
    }
    yield* Effect.yieldNow;
    yield* queryRunner.assertComplete.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
          providerSessionId: input.providerSessionId,
          cause,
        }),
      ),
    );
  });

  const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
    sessionCommandPrefixes.clearSession(nativeThreadId);
    const existing = yield* Ref.get(queryContext);
    if (
      existing === null ||
      (existing.nativeThreadId !== nativeThreadId &&
        clearedNativeSessions.get(existing.nativeThreadId) !== nativeThreadId)
    ) {
      return;
    }

    existing.stopping = true;
    yield* existing.query.close.pipe(Effect.ignore);
    const closed = yield* Deferred.await(existing.closed).pipe(Effect.timeoutOption("10 seconds"));
    if (Option.isSome(closed)) {
      return;
    }

    yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
      providerSessionId: input.providerSessionId,
      nativeThreadId,
    });
    const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
      current?.query === existing.query ? [true, null] : [false, current],
    );
    if (ownedLiveQuery) {
      yield* finalizeActiveTurnAfterQueryExit(existing);
      yield* endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
    } else {
      yield* endSubagentsOfReplacedQuery(existing);
    }
    yield* Deferred.succeed(existing.closed, undefined);
  });
  yield* Effect.addFinalizer(() => closeSession());
  return {
    failExpiredProviderRetry,
    failUnansweredRequest,
    interruptTurn,
    closeLiveQueryForNativeThread,
  } as const;
});

export type ClaudeInterruption = Effect.Success<ReturnType<typeof makeClaudeInterruption>>;
