import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexBackgroundWork } from "./backgroundWork.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexGoalControl } from "./goalControl.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexToolProjection } from "./toolProjection.ts";
import type { CodexTurnCompletion } from "./turnCompletion.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { toProtocolError, getNativeThreadId } from "./protocol.ts";
import { type ActiveCodexTurnContext, isDescendantCodexTurn } from "./turnContext.ts";

// How long Stop waits for Codex to end the turn before the user is offered Force stop.
const CODEX_STOP_CONFIRM_TIMEOUT_MS = 10_000;

export function makeCodexInterruption({
  connection: { client, input, scope },
  sessionState: {
    capacityContinuations,
    latestRunTurnId,
    turnTerminalizationPermit,
    activeTurns,
    settledTurns,
    turnWaiters,
    interruptingNativeTurns,
    runningCommandItemsByTurn,
    goalStops,
    sessionApprovals,
    sessionCommandPrefixes,
    threadClosings,
  },
  toolProjection: { clearImageWork },
  backgroundWork: {
    terminateBackgroundTerminal,
    terminalizeRunningCommandItems,
    terminalizeRunningDynamicTools,
    terminalizeMcpAppCaptures,
    releaseSettledTurnIfIdle,
  },
  turnCompletion: { finalizeCodexTurn },
  goalControl: { resolveGoalStopTarget },
}: {
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly toolProjection: CodexToolProjection;
  readonly backgroundWork: CodexBackgroundWork;
  readonly turnCompletion: CodexTurnCompletion;
  readonly goalControl: CodexGoalControl;
}) {
  const interruptTurn: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"]
  > = Effect.fn("CodexAdapterV2.interruptTurn")(
    function* (requestedInput) {
      const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
      const capacityRetry =
        nativeThreadId == null ? undefined : capacityContinuations.get(nativeThreadId)?.context;
      const startingRetry =
        capacityRetry?.providerTurnId === latestRunTurnId(requestedInput.providerTurnId)
          ? capacityRetry
          : undefined;
      if (startingRetry?.capacityRetryPending !== undefined) {
        const started = yield* Deferred.await(startingRetry.capacityRetryPending).pipe(
          Effect.timeoutOption("10 seconds"),
        );
        if (Option.isNone(started))
          return yield* toProtocolError(
            "Codex did not start the capacity retry within 10 seconds; Stop could not be delivered.",
          );
      }
      const { turnInput, goalTurns } = yield* resolveGoalStopTarget(requestedInput);
      const [activeTurnContexts, settledTurnContexts] =
        yield* turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            return [
              Array.from((yield* Ref.get(activeTurns)).values()),
              Array.from((yield* Ref.get(settledTurns)).values()),
            ] as const;
          }),
        );
      const activeTurn =
        activeTurnContexts.find(
          (candidate) => candidate.providerTurnId === turnInput.providerTurnId,
        ) ??
        (turnInput.requestRuntimeRestart === true
          ? settledTurnContexts.find(
              (candidate) => candidate.providerThread.id === turnInput.providerThread.id,
            )
          : undefined);
      const lineageRoots = Array.from(
        new Set([
          ...(activeTurn === undefined ? [] : [activeTurn]),
          ...(startingRetry === undefined ? [] : [startingRetry]),
          ...goalTurns,
        ]),
      );
      const inLineage = (context: ActiveCodexTurnContext) =>
        lineageRoots.some((root) => context === root || isDescendantCodexTurn(context, root));
      const interruptTargetContexts = [
        ...(activeTurn === undefined ? [] : [activeTurn]),
        ...activeTurnContexts.filter(
          (candidate) => candidate !== activeTurn && inLineage(candidate),
        ),
        ...settledTurnContexts.filter(
          (candidate) =>
            candidate !== activeTurn &&
            ((turnInput.requestRuntimeRestart === true &&
              candidate.providerThread.id === turnInput.providerThread.id) ||
              inLineage(candidate)),
        ),
      ];
      if (interruptTargetContexts.length === 0) {
        if (turnInput.requestRuntimeRestart === true) return;
        return yield* toProtocolError(
          `Provider turn ${turnInput.providerTurnId} is not active and cannot be interrupted.`,
        );
      }
      const interruptTargets: Array<{
        readonly context: ActiveCodexTurnContext;
        readonly completion: Deferred.Deferred<void, never>;
      }> = [];
      const trackedInterruptNativeTurnIds = new Set<string>();
      let joinedPendingStop = false;
      // Untraced: runs once per lineage turn inside the interruptTurn span.
      const trackInterruptTarget = Effect.fnUntraced(function* (context: ActiveCodexTurnContext) {
        const fresh = yield* Deferred.make<void>();
        // An earlier Stop may still wait on this turn; replacing its waiter would strand it.
        const completion = yield* Ref.modify(turnWaiters, (current) => {
          const pending = current.get(context.nativeTurnId);
          return pending === undefined
            ? [fresh, new Map(current).set(context.nativeTurnId, fresh)]
            : [pending, current];
        });
        joinedPendingStop ||= completion !== fresh;
        yield* Ref.update(interruptingNativeTurns, (current) =>
          new Set(current).add(context.nativeTurnId),
        );
        interruptTargets.push({ context, completion });
        trackedInterruptNativeTurnIds.add(context.nativeTurnId);
      });
      for (const context of interruptTargetContexts) {
        yield* trackInterruptTarget(context);
      }
      const registeredActiveTurns = yield* Ref.get(activeTurns);
      for (const target of interruptTargets) {
        if (registeredActiveTurns.get(target.context.nativeTurnId) !== target.context) {
          yield* Deferred.succeed(target.completion, undefined);
        }
      }

      const cleanupInterruptState = Effect.gen(function* () {
        yield* Ref.update(turnWaiters, (current) => {
          const updated = new Map(current);
          for (const target of interruptTargets) {
            updated.delete(target.context.nativeTurnId);
          }
          return updated;
        });
        yield* Ref.update(interruptingNativeTurns, (current) => {
          const updated = new Set(current);
          for (const target of interruptTargets) {
            updated.delete(target.context.nativeTurnId);
          }
          return updated;
        });
        yield* Ref.update(runningCommandItemsByTurn, (current) => {
          const updated = new Map(current);
          for (const target of interruptTargets) {
            if (settledTurnContexts.includes(target.context)) continue;
            updated.delete(target.context.nativeTurnId);
          }
          return updated;
        });
      });

      const finalizeRemainingInterruptLineage = Effect.gen(function* () {
        while (true) {
          const newlyDiscovered: Array<ActiveCodexTurnContext> = [];
          const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
            Effect.gen(function* () {
              const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(inLineage);
              for (const context of lineage) {
                if (trackedInterruptNativeTurnIds.has(context.nativeTurnId)) {
                  continue;
                }
                yield* trackInterruptTarget(context);
                newlyDiscovered.push(context);
              }
              return lineage;
            }),
          );
          if (activeLineage.length === 0) {
            return;
          }
          if (newlyDiscovered.length > 0) {
            const completed = yield* Effect.forEach(
              newlyDiscovered,
              (context) =>
                Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
                  client.request("turn/interrupt", {
                    threadId,
                    turnId: context.nativeTurnId,
                  }),
                ).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration-v2.codex-remaining-lineage-interrupt-failed", {
                      nativeTurnId: context.nativeTurnId,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              { concurrency: "unbounded", discard: true },
            ).pipe(Effect.timeoutOption("10 seconds"));
            if (Option.isNone(completed)) {
              yield* Effect.logWarning(
                "orchestration-v2.codex-remaining-lineage-interrupt-timeout",
                {
                  nativeTurnIds: newlyDiscovered.map((context) => context.nativeTurnId),
                  providerSessionId: input.providerSessionId,
                },
              );
            }
          }
          const completedAt = yield* DateTime.now;
          for (const context of activeLineage) {
            yield* finalizeCodexTurn({
              context,
              nativeTurnId: context.nativeTurnId,
              status: "interrupted",
              completedAt,
            });
          }
        }
      });

      const interruptLateDescendants = Effect.gen(function* () {
        const activeLineage = yield* turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            const lineage = Array.from((yield* Ref.get(activeTurns)).values()).filter(
              (context) =>
                !lineageRoots.includes(context) &&
                inLineage(context) &&
                !trackedInterruptNativeTurnIds.has(context.nativeTurnId),
            );
            for (const context of lineage) {
              yield* trackInterruptTarget(context);
            }
            return lineage;
          }),
        );
        const completed = yield* Effect.forEach(
          activeLineage,
          (context) =>
            Effect.flatMap(getNativeThreadId(context.providerThread), (threadId) =>
              client.request("turn/interrupt", {
                threadId,
                turnId: context.nativeTurnId,
              }),
            ),
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.timeoutOption("10 seconds"));
        if (Option.isNone(completed)) {
          yield* Effect.logWarning("orchestration-v2.codex-late-descendant-interrupt-timeout", {
            nativeTurnIds: activeLineage.map((context) => context.nativeTurnId),
            providerSessionId: input.providerSessionId,
          });
        }
      });

      const containedTerminalKeys = new Set<string>();
      const attemptedTerminalKeys = new Set<string>();
      const collectTrackedTerminals = Effect.fn("CodexAdapterV2.collectTrackedTerminals")(
        function* (targets: typeof interruptTargets) {
          const trackedTerminals = new Map<
            string,
            { readonly nativeThreadId: string; readonly processId: string }
          >();
          const runningItems = yield* Ref.get(runningCommandItemsByTurn);
          for (const target of targets) {
            const nativeThreadId = yield* getNativeThreadId(target.context.providerThread);
            const items = runningItems.get(target.context.nativeTurnId);
            for (const item of items?.values() ?? []) {
              if (item.processId !== undefined) {
                trackedTerminals.set(`${nativeThreadId}:${item.processId}`, {
                  nativeThreadId,
                  processId: item.processId,
                });
              }
            }
          }
          return trackedTerminals;
        },
      );
      const terminateTrackedTerminals = Effect.fn("CodexAdapterV2.terminateTrackedTerminals")(
        function* (targets: typeof interruptTargets) {
          const trackedTerminals = yield* collectTrackedTerminals(targets);
          const pendingTerminals = Array.from(trackedTerminals.entries())
            .filter(([key]) => !containedTerminalKeys.has(key))
            .sort(
              ([leftKey], [rightKey]) =>
                Number(attemptedTerminalKeys.has(leftKey)) -
                Number(attemptedTerminalKeys.has(rightKey)),
            );
          return yield* Effect.forEach(pendingTerminals, ([key, { nativeThreadId, processId }]) =>
            Effect.gen(function* () {
              attemptedTerminalKeys.add(key);
              yield* terminateBackgroundTerminal(nativeThreadId, processId);
              containedTerminalKeys.add(key);
            }).pipe(
              Effect.as({ success: true as const }),
              Effect.catch((error) => Effect.succeed({ success: false as const, error })),
            ),
          );
        },
      );
      const settleInterruptedLineage = Effect.gen(function* () {
        yield* interruptLateDescendants;
        yield* finalizeRemainingInterruptLineage;

        const terminationResults = yield* terminateTrackedTerminals(interruptTargets);
        const failedTermination = terminationResults.find((result) => !result.success);
        if (failedTermination !== undefined && !failedTermination.success) {
          return yield* failedTermination.error;
        }
        yield* turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            const completedAt = yield* DateTime.now;
            for (const target of interruptTargets) {
              const context = target.context;
              if ((yield* Ref.get(settledTurns)).get(context.nativeTurnId) !== context) continue;
              yield* terminalizeRunningCommandItems(
                context,
                context.nativeTurnId,
                "interrupted",
                completedAt,
              );
              yield* terminalizeRunningDynamicTools(
                context,
                context.nativeTurnId,
                "interrupted",
                completedAt,
                true,
              );
              yield* terminalizeMcpAppCaptures(context, context.nativeTurnId);
              yield* Ref.update(runningCommandItemsByTurn, (current) => {
                const updated = new Map(current);
                updated.delete(context.nativeTurnId);
                return updated;
              });
              yield* clearImageWork(context);
              yield* releaseSettledTurnIfIdle(context.nativeTurnId);
            }
          }),
        );
      });
      // Codex may still be working, so a root stays open and marked interrupting.
      // Whatever ends it later (Codex, Force stop) settles the rest of this Stop.
      const deferToActiveRoots = Effect.gen(function* () {
        const registered = yield* Ref.get(activeTurns);
        const roots = interruptTargets.filter(
          ({ context }) =>
            lineageRoots.includes(context) && registered.get(context.nativeTurnId) === context,
        );
        if (roots.length === 0) return false;
        for (const { context } of roots) {
          yield* Effect.logWarning("orchestration-v2.codex-interrupt-timeout", {
            providerSessionId: input.providerSessionId,
            providerThreadId: context.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeTurnId: context.nativeTurnId,
          });
        }
        yield* Effect.forEach(roots, (target) => Deferred.await(target.completion), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(
          Effect.andThen(settleInterruptedLineage),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("orchestration-v2.codex-late-stop-settle-failed", {
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
          ),
          Effect.ensuring(cleanupInterruptState),
          Effect.forkIn(scope),
        );
        return true;
      });

      const unconfirmed = yield* Effect.gen(function* () {
        for (const target of interruptTargets) {
          const context = target.context;
          if (context.capacityRetryPending !== undefined) {
            yield* finalizeCodexTurn({
              context,
              nativeTurnId: context.nativeTurnId,
              status: "interrupted",
              completedAt: yield* DateTime.now,
            });
            continue;
          }
          // Null start timestamps ACK queued turns; interruption must wait for turn/started.
          if (context.nativeStartReady !== undefined) {
            const ready = yield* Deferred.await(context.nativeStartReady).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            if (Option.isNone(ready)) {
              return yield* toProtocolError(
                "Codex did not start the queued turn within 10 seconds; Stop could not be delivered.",
              );
            }
          }
          if ((yield* Ref.get(activeTurns)).get(context.nativeTurnId) !== context) {
            continue;
          }
          yield* client.request("turn/interrupt", {
            threadId: yield* getNativeThreadId(context.providerThread),
            turnId: context.nativeTurnId,
          });
        }
        const [, completed] = yield* Effect.all(
          [
            terminateTrackedTerminals(interruptTargets),
            Effect.forEach(interruptTargets, (target) => Deferred.await(target.completion), {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.timeoutOption(CODEX_STOP_CONFIRM_TIMEOUT_MS)),
          ],
          { concurrency: "unbounded" },
        );
        if (Option.isSome(completed) || !(yield* deferToActiveRoots)) {
          yield* settleInterruptedLineage;
          return false;
        }
        return true;
      }).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return exit.value ? Effect.void : cleanupInterruptState;
          const abandon = finalizeRemainingInterruptLineage.pipe(
            Effect.ensuring(cleanupInterruptState),
          );
          // Neither a caller's deadline nor a failed retry of a pending Stop confirms
          // that the turn ended.
          return Cause.hasInterruptsOnly(exit.cause) || joinedPendingStop
            ? Effect.flatMap(deferToActiveRoots, (deferred) => (deferred ? Effect.void : abandon))
            : abandon;
        }),
      );
      if (unconfirmed) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
          driver: CODEX_PROVIDER,
          providerThreadId: turnInput.providerThread.id,
          providerTurnId: turnInput.providerTurnId,
          timeoutMs: CODEX_STOP_CONFIRM_TIMEOUT_MS,
        });
      }
    },
    (effect, requestedInput) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const nativeThreadId = requestedInput.providerThread.nativeThreadRef?.nativeId;
          if (nativeThreadId != null)
            goalStops.set(nativeThreadId, (goalStops.get(nativeThreadId) ?? 0) + 1);
          return nativeThreadId;
        }),
        () => effect,
        (nativeThreadId) =>
          Effect.sync(() => {
            if (nativeThreadId == null) return;
            const stops = (goalStops.get(nativeThreadId) ?? 1) - 1;
            if (stops > 0) goalStops.set(nativeThreadId, stops);
            else goalStops.delete(nativeThreadId);
          }),
      ).pipe(
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterInterruptTimeoutError"
            ? cause
            : new ProviderAdapter.ProviderAdapterInterruptError({
                driver: CODEX_PROVIDER,
                providerThreadId: requestedInput.providerThread.id,
                providerTurnId: requestedInput.providerTurnId,
                cause,
              }),
        ),
      ),
  );

  // Dropping this connection's subscription lets the shared app-server
  // shut the native thread (and its MCP servers) down once it is idle.
  const unloadThread: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["unloadThread"]> =
    Effect.fn("CodexAdapterV2.unloadThread")(
      function* (unloadInput) {
        const nativeThreadId = yield* getNativeThreadId(unloadInput.providerThread);
        sessionApprovals.delete(nativeThreadId);
        sessionCommandPrefixes.clearSession(nativeThreadId);
        // Archive also unloads, inline and without thread/closed; resumeNativeThread
        // unarchives it on the next turn.
        if (unloadInput.archive === true) {
          yield* client.request("thread/archive", { threadId: nativeThreadId });
        } else {
          // A resume may already wait on the pending entry; replacing it would strand that wait.
          if (!threadClosings.has(nativeThreadId)) {
            threadClosings.set(nativeThreadId, yield* Deferred.make<void>());
          }
          yield* client.request("thread/unsubscribe", { threadId: nativeThreadId });
        }
        // No turn/completed arrives for an unloaded thread, so a Stop Codex never
        // confirmed would otherwise keep its turn open for the life of the session.
        const interrupting = yield* Ref.get(interruptingNativeTurns);
        const completedAt = yield* DateTime.now;
        for (const context of (yield* Ref.get(activeTurns)).values()) {
          if (
            context.providerThread.id !== unloadInput.providerThread.id ||
            !interrupting.has(context.nativeTurnId)
          )
            continue;
          yield* finalizeCodexTurn({
            context,
            nativeTurnId: context.nativeTurnId,
            status: "interrupted",
            completedAt,
          });
        }
      },
      (effect, unloadInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterProtocolError"
              ? cause
              : new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CODEX_PROVIDER,
                  detail: `Failed to unload Codex thread for provider thread ${unloadInput.providerThread.id}`,
                  cause,
                }),
          ),
        ),
    );
  return { unloadThread, interruptTurn } as const;
}

export type CodexInterruption = ReturnType<typeof makeCodexInterruption>;
