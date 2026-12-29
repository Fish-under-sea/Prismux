import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import type { CodexConnection } from "./connection.ts";
import type { CodexNativeTurns } from "./nativeTurns.ts";
import type { CodexRootCompletion } from "./rootCompletion.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnCompletion } from "./turnCompletion.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexErrorInfoCode } from "./failures.ts";
import { getNativeThreadId } from "./protocol.ts";
import {
  type ActiveCodexTurnContext,
  type ActiveCodexProviderRetry,
  codexRetryTurnItem,
} from "./turnContext.ts";

const CODEX_CAPACITY_MAX_RETRIES = 5;

export function makeCodexCapacityRecovery({
  connection: { scope },
  sessionState: {
    turnTerminalizationPermit,
    activeTurns,
    interruptingNativeTurns,
    providerRetries,
    resolveItemOrdinal,
    emitProviderEvent,
    goalStops,
    capacityContinuations,
  },
  rootCompletion: { emitOrDeferRootTerminal },
  turnCompletion: { finalizeCodexTurn },
  nativeTurns: { startNativeTurn },
}: {
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly rootCompletion: CodexRootCompletion;
  readonly turnCompletion: CodexTurnCompletion;
  readonly nativeTurns: CodexNativeTurns;
}) {
  // Codex can end an overloaded turn without retry advice. Continue its
  // persisted history with empty input instead of resending the user message.
  const retryCapacityFailure = Effect.fn("CodexAdapterV2.retryCapacityFailure")(function* (
    terminal: Parameters<typeof finalizeCodexTurn>[0],
  ) {
    const context = terminal.context;
    const code =
      terminal.failureErrorInfo == null
        ? context.latestProviderFailure?.nativeCode
        : codexErrorInfoCode(terminal.failureErrorInfo);
    if (
      terminal.status !== "failed" ||
      code !== "serverOverloaded" ||
      context.subagent !== null ||
      (context.input.message.attachments.length === 0 &&
        context.input.message.text.trim().toLowerCase() === "/compact")
    )
      return false;

    return yield* turnTerminalizationPermit.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context) return true;
        if (context.capacityRetryPending !== undefined) return true;
        if (
          (context.capacityRetryAttempt ?? 0) >= CODEX_CAPACITY_MAX_RETRIES ||
          (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
        )
          return false;

        const attempt = (context.capacityRetryAttempt ?? 0) + 1;
        context.capacityRetryAttempt = attempt;
        const pending = yield* Deferred.make<ActiveCodexTurnContext | undefined>();
        context.capacityRetryPending = pending;
        const retryDelayMs = Math.min(2_000 * 2 ** (attempt - 1), 30_000);
        const now = yield* DateTime.now;
        const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
        const state: ActiveCodexProviderRetry = {
          context: previous?.context ?? context,
          nativeMessage:
            terminal.failureMessage ??
            context.latestProviderFailure?.nativeMessage ??
            "Selected model is at capacity.",
          nativeCode: code,
          failure: makeProviderFailure({
            message: context.latestProviderFailure?.failure.message ?? terminal.failureMessage,
            code,
            class: "provider_error",
            retryable: true,
          }),
          retry: { attempt, maxAttempts: CODEX_CAPACITY_MAX_RETRIES, retryDelayMs },
          itemOrdinal:
            previous?.itemOrdinal ??
            (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`)),
          startedAt: previous?.startedAt ?? now,
        };
        yield* Ref.update(providerRetries, (current) =>
          new Map(current).set(context.providerTurnId, state),
        );
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: codexRetryTurnItem(context, state, "running", now),
        });
        yield* Effect.sleep(retryDelayMs).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const nativeThreadId = yield* getNativeThreadId(context.providerThread);
              const claimed = yield* turnTerminalizationPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    (yield* Ref.get(activeTurns)).get(terminal.nativeTurnId) !== context ||
                    goalStops.has(nativeThreadId) ||
                    (yield* Ref.get(interruptingNativeTurns)).has(terminal.nativeTurnId)
                  )
                    return false;
                  capacityContinuations.set(nativeThreadId, { context, retry: state });
                  yield* finalizeCodexTurn({ ...terminal, continueRun: true });
                  return true;
                }),
              );
              if (!claimed) return;
              // Notifications before the RPC response also take the terminalization permit.
              yield* startNativeTurn(
                {
                  ...context.input,
                  // A speed changed during the failed attempt outlives the retry.
                  ...(context.appliedServiceTier === undefined
                    ? {}
                    : {
                        modelSelection: {
                          ...context.input.modelSelection,
                          options: [
                            ...(context.input.modelSelection.options ?? []).filter(
                              (option) => option.id !== "serviceTier" && option.id !== "fastMode",
                            ),
                            { id: "serviceTier", value: context.appliedServiceTier },
                          ],
                        },
                      }),
                  providerTurnOrdinal: context.providerTurnOrdinal + 1,
                },
                [],
              ).pipe(
                Effect.catch((cause) =>
                  Effect.gen(function* () {
                    if (yield* Deferred.isDone(pending)) return;
                    yield* Effect.logWarning("orchestration-v2.codex-capacity-retry-start-failed", {
                      providerTurnId: context.providerTurnId,
                      cause,
                    });
                    yield* emitProviderEvent({
                      type: "turn_item.updated",
                      driver: CODEX_PROVIDER,
                      turnItem: codexRetryTurnItem(context, state, "failed", yield* DateTime.now),
                    });
                    yield* Deferred.succeed(pending, undefined);
                    yield* turnTerminalizationPermit.withPermits(1)(
                      emitOrDeferRootTerminal({ ...terminal, providerRetry: state }),
                    );
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (capacityContinuations.get(nativeThreadId)?.context === context)
                      capacityContinuations.delete(nativeThreadId);
                  }),
                ),
              );
            }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return true;
      }),
    );
  });
  return { retryCapacityFailure } as const;
}

export type CodexCapacityRecovery = ReturnType<typeof makeCodexCapacityRecovery>;
