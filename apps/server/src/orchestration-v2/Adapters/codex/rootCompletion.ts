import { classifyCodexManagedError } from "../../../provider/CodexManagedErrors.ts";
import {
  mergeCodexRateLimits,
  codexUsageLimitResetAt,
} from "../../../provider/codexUsageLimits.ts";
import type { OrchestrationV2ProviderTurn } from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@prismux/provider-core/server/failure";
import type {
  ActiveCodexTurnContext,
  ActiveCodexProviderRetry,
  CodexRootTerminalEvent,
  CodexGoalHold,
} from "./turnContext.ts";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_GOAL_CONTINUATION_GRACE, providerGoalFromCodex } from "./goals.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { providerTurnStatusToTerminal } from "./protocol.ts";
import {
  type CodexErrorInfo,
  codexErrorInfoCode,
  codexTerminalFailureClass,
  codexTerminalErrorNeedsEvidence,
  withCodexManagedFailure,
  failureResetAt,
} from "./failures.ts";

export function makeCodexRootCompletion(
  { mcpSessions }: CodexAdapterEnvironment,
  { client, codexZone, scope }: CodexConnection,
  {
    rateLimitSnapshot,
    resolveItemOrdinal,
    emitProviderEvent,
    limitedTurnItems,
    continuedRuns,
    terminalizedNonCompletedNativeTurns,
    rootProviderThreads,
    turnTerminalizationPermit,
    activeTurns,
    isContinuedRunDescendant,
    deferredRootTerminals,
    goalHolds,
    goalStops,
    goalsByNativeThread,
    goalsPausedForWake,
  }: CodexSessionState,
  { emitGoalUpdate, samplePromptSuggestion }: CodexTurnRegistration,
) {
  // A run's first request can 429 before Codex pushes a codex snapshot.
  const readUsageLimitReset = Effect.gen(function* () {
    const sent = yield* Ref.get(rateLimitSnapshot);
    const response = yield* client
      .request("account/rateLimits/read", null)
      .pipe(Effect.timeout("10 seconds"));
    const read = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
    // A notification that landed during the read is newer than it.
    yield* Ref.update(rateLimitSnapshot, (current) =>
      current === sent ? mergeCodexRateLimits(current, read) : current,
    );
  }).pipe(
    // The terminal waits on this read, so no failure may skip it; interruption ends both.
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) =>
        Effect.logWarning("orchestration-v2.codex-usage-limit-reset-read-failed", { cause }),
    ),
  );

  const makeRootTerminalEvent = Effect.fn("CodexAdapterV2.makeRootTerminalEvent")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly status: OrchestrationV2ProviderTurn["status"];
      readonly completedAt: DateTime.Utc;
      readonly failureMessage?: string;
      readonly failureErrorInfo?: CodexErrorInfo;
      readonly providerRetry?: ActiveCodexProviderRetry;
    }): Effect.fn.Return<CodexRootTerminalEvent> {
      const terminalStatus = providerTurnStatusToTerminal(input.status);
      if (terminalStatus === "failed") {
        const previousFailure = input.context.latestProviderFailure ?? input.providerRetry;
        const failureCode =
          input.failureErrorInfo === undefined
            ? undefined
            : codexErrorInfoCode(input.failureErrorInfo);
        const failureClass = codexTerminalFailureClass(input.failureErrorInfo, failureCode ?? null);
        // Retry exhaustion without a status cannot replace the notification's evidence.
        const completionHasClass =
          failureCode != null &&
          !codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failureCode);
        let failure =
          previousFailure !== undefined &&
          (input.failureMessage === undefined ||
            input.failureMessage === previousFailure.nativeMessage) &&
          (failureCode === undefined || failureCode === previousFailure.nativeCode) &&
          (!completionHasClass || previousFailure.failure.class === failureClass)
            ? previousFailure.failure
            : withCodexManagedFailure(
                makeProviderFailure({
                  message: input.failureMessage,
                  code: failureCode,
                  class: failureClass,
                }),
                input.failureMessage,
              );
        const retry = input.providerRetry;
        const notification = input.context.latestProviderFailure;
        // Codex 0.164 reports an exhausted stream error as `other` with the same details.
        if (
          codexTerminalErrorNeedsEvidence(input.failureErrorInfo, failure.code) &&
          failure.class === "provider_error" &&
          (notification === undefined ||
            notification.failure.class === "transport_error" ||
            codexTerminalErrorNeedsEvidence(notification.errorInfo, notification.nativeCode)) &&
          ((retry !== undefined &&
            input.failureMessage !== undefined &&
            input.failureMessage === retry.nativeDetails &&
            codexTerminalFailureClass(retry.errorInfo, retry.nativeCode) === "transport_error") ||
            (notification?.failure.class === "transport_error" &&
              input.failureMessage === notification.nativeMessage))
        ) {
          failure = { ...failure, class: "transport_error" };
        }
        return {
          type: "turn.terminal",
          driver: CODEX_PROVIDER,
          providerThreadId: input.context.providerThread.id,
          providerTurnId: input.context.providerTurnId,
          runOrdinal: input.context.input.runOrdinal,
          failureItemOrdinal: yield* resolveItemOrdinal(
            input.context,
            `terminal-failure:${input.context.providerTurnId}`,
          ),
          status: terminalStatus,
          failure:
            failure.class === "usage_limit"
              ? {
                  ...failure,
                  resetAt: failureResetAt(failure, yield* Ref.get(rateLimitSnapshot), {
                    failedAt: input.completedAt,
                    zone: codexZone,
                  }),
                }
              : failure,
          ...(input.providerRetry === undefined
            ? {}
            : {
                retry: input.providerRetry.retry,
                retryStartedAt: input.providerRetry.startedAt,
              }),
          threadDisposition: "reusable",
        };
      }
      return {
        type: "turn.terminal",
        driver: CODEX_PROVIDER,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        runOrdinal: input.context.input.runOrdinal,
        status: terminalStatus,
        failure: null,
        ...(input.context.hookStopReason !== undefined
          ? { reason: input.context.hookStopReason }
          : {}),
        threadDisposition: "reusable",
      };
    },
  );

  const publishRootTerminal = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    event: CodexRootTerminalEvent,
  ) {
    const current =
      event.status === "failed" && event.failure.class === "usage_limit"
        ? {
            ...event,
            failure: {
              ...event.failure,
              resetAt:
                event.failure.resetAt ??
                failureResetAt(event.failure, yield* Ref.get(rateLimitSnapshot)),
            },
          }
        : event;
    yield* emitProviderEvent(current);
    if (current.status === "failed" && current.failure.class === "usage_limit") {
      const item = makeProviderFailureTurnItem({
        driver: CODEX_PROVIDER,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: current.providerThreadId,
        providerTurnId: current.providerTurnId,
        itemOrdinal: current.failureItemOrdinal,
        failure: current.failure,
        occurredAt: yield* DateTime.now,
      });
      yield* Ref.update(limitedTurnItems, (items) =>
        new Map(items).set(context.providerThread.id, item),
      );
    }
  });

  const emitRootTerminal = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    event: CodexRootTerminalEvent,
  ) {
    const awaitsReset =
      event.status === "failed" &&
      event.failure.class === "usage_limit" &&
      event.failure.resetAt == null &&
      // The account read only reports the ordinary allowance, never a sharing cap's reset.
      !classifyCodexManagedError(event.failure.code)?.usageLimit &&
      codexUsageLimitResetAt(yield* Ref.get(rateLimitSnapshot)) === null;
    if (!awaitsReset) yield* publishRootTerminal(context, event);
    const continued = continuedRuns.get(context.providerTurnId) ?? [context];
    if (event.status !== "completed") {
      yield* Ref.update(
        terminalizedNonCompletedNativeTurns,
        (nativeTurns) => new Set([...nativeTurns, ...continued.map((turn) => turn.nativeTurnId)]),
      );
    }
    for (const turn of continued) {
      continuedRuns.delete(turn.providerTurnId);
    }
    const nativeThreadId = context.providerThread.nativeThreadRef?.nativeId;
    const rootProviderThread =
      nativeThreadId == null ? undefined : rootProviderThreads.get(nativeThreadId);
    if (nativeThreadId != null && rootProviderThread !== undefined) {
      rootProviderThreads.set(nativeThreadId, { ...rootProviderThread, status: "idle" });
    }
    // Notification handlers block response routing, so the read and terminal get a fiber.
    if (awaitsReset) {
      yield* readUsageLimitReset.pipe(
        Effect.andThen(
          turnTerminalizationPermit.withPermits(1)(publishRootTerminal(context, event)),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    }
  });

  const emitOrDeferRootTerminal = Effect.fn("CodexAdapterV2.emitOrDeferRootTerminal")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeTurnId: string;
      readonly status: OrchestrationV2ProviderTurn["status"];
      readonly completedAt: DateTime.Utc;
      readonly failureMessage?: string;
      readonly failureErrorInfo?: CodexErrorInfo;
      readonly providerRetry?: ActiveCodexProviderRetry;
      readonly goalHoldTurn?: OrchestrationV2ProviderTurn;
    }) {
      const event = yield* makeRootTerminalEvent(input);
      const hasActiveDescendants = Array.from((yield* Ref.get(activeTurns)).values()).some(
        (candidate) => isContinuedRunDescendant(candidate, input.context),
      );
      // Failed roots leave native children working and must settle without them.
      // Interrupted roots wait for descendants because Stop interrupts the whole lineage.
      if (event.status === "failed" && hasActiveDescendants) {
        yield* emitRootTerminal(input.context, { ...event, childTurnsContinue: true });
        return;
      }
      if (event.status !== "completed" && hasActiveDescendants) {
        yield* Ref.update(deferredRootTerminals, (current) => {
          const updated = new Map(current);
          updated.set(input.nativeTurnId, { context: input.context, event });
          return updated;
        });
        return;
      }
      const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
      if (
        input.goalHoldTurn !== undefined &&
        event.status === "completed" &&
        nativeThreadId != null
      ) {
        const hasPendingWake = (yield* mcpSessions.read(input.context.input.threadId))
          ?.hasPendingWake;
        // Decided under the permit before the hold exists, so no continuation can adopt it first.
        const waitsForWake = hasPendingWake === undefined ? false : yield* hasPendingWake;
        goalHolds.set(nativeThreadId, {
          context: input.context,
          event,
          completedTurn: input.goalHoldTurn,
          next: yield* Deferred.make<ActiveCodexTurnContext | undefined>(),
        });
        // A continuation turn would only report that the delegated task is still running.
        const claimed = waitsForWake ? claimGoalHold(nativeThreadId, event) : undefined;
        if (claimed !== undefined) {
          yield* pauseClaimedGoal(nativeThreadId, claimed, true).pipe(Effect.forkIn(scope));
          return;
        }
        yield* Effect.sleep(CODEX_GOAL_CONTINUATION_GRACE).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const hold = claimGoalHold(nativeThreadId, event);
              return hold === undefined
                ? Effect.void
                : pauseClaimedGoal(nativeThreadId, hold, false);
            }),
          ),
          Effect.andThen(
            turnTerminalizationPermit.withPermits(1)(releaseGoalHold(nativeThreadId, event)),
          ),
          // The grace window starts when the turn completes, not when the fiber is scheduled.
          Effect.forkIn(scope, { startImmediately: true }),
        );
        return;
      }
      yield* emitRootTerminal(input.context, event);
    },
  );

  // A goal must not read as active once its run ends. Claiming the hold first
  // makes a turn Codex starts during the pause an orphan, which is stopped.
  const claimGoalHold = (nativeThreadId: string, expected: CodexRootTerminalEvent) => {
    const hold = goalHolds.get(nativeThreadId);
    if (
      hold?.event !== expected ||
      goalStops.has(nativeThreadId) ||
      goalsByNativeThread.get(nativeThreadId)?.status !== "active"
    ) {
      return undefined;
    }
    goalHolds.delete(nativeThreadId);
    // Keeps a turn Codex starts before settlement an orphan once the goal reads paused.
    goalStops.set(nativeThreadId, (goalStops.get(nativeThreadId) ?? 0) + 1);
    return hold;
  };

  const pauseClaimedGoal = Effect.fnUntraced(function* (
    nativeThreadId: string,
    hold: CodexGoalHold,
    waitsForWake: boolean,
  ) {
    if (!waitsForWake) {
      yield* Effect.logWarning("orchestration-v2.codex-goal-continuation-expired", {
        nativeThreadId,
      });
    }
    yield* client.request("thread/goal/set", { threadId: nativeThreadId, status: "paused" }).pipe(
      // The hold is already claimed, so an unanswered pause must not keep the run open.
      Effect.timeout("10 seconds"),
      Effect.flatMap(({ goal }) => {
        goalsByNativeThread.set(nativeThreadId, providerGoalFromCodex(goal));
        if (waitsForWake && goal.status === "paused") goalsPausedForWake.add(nativeThreadId);
        return emitGoalUpdate(nativeThreadId);
      }),
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
      ),
      Effect.ensuring(turnTerminalizationPermit.withPermits(1)(settleGoalHold(hold, "completed"))),
      Effect.ensuring(
        Effect.sync(() => {
          const stops = (goalStops.get(nativeThreadId) ?? 1) - 1;
          if (stops > 0) goalStops.set(nativeThreadId, stops);
          else goalStops.delete(nativeThreadId);
        }),
      ),
    );
  });

  /** Hold the terminalization permit and remove the goalHolds entry before calling. */
  const settleGoalHold = Effect.fnUntraced(function* (
    hold: CodexGoalHold,
    status: "completed" | "interrupted",
  ) {
    yield* emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: hold.context.projectionThreadId,
      providerTurn: hold.completedTurn,
    });
    yield* emitRootTerminal(hold.context, { ...hold.event, status });
    yield* Deferred.succeed(hold.next, undefined);
    const nativeThreadId = hold.context.providerThread.nativeThreadRef?.nativeId;
    if (status === "completed" && nativeThreadId != null) {
      yield* samplePromptSuggestion(hold.context, nativeThreadId, hold.context.nativeTurnId).pipe(
        Effect.forkIn(scope),
      );
    }
  });

  const releaseGoalHold = Effect.fnUntraced(function* (
    nativeThreadId: string,
    expected?: CodexRootTerminalEvent,
  ) {
    const hold = goalHolds.get(nativeThreadId);
    if (hold === undefined || goalStops.has(nativeThreadId)) return;
    if (expected !== undefined && hold.event !== expected) return;
    goalHolds.delete(nativeThreadId);
    yield* settleGoalHold(hold, "completed");
  });

  const flushReadyRootTerminals = Effect.fn("CodexAdapterV2.flushReadyRootTerminals")(function* () {
    const activeTurnContexts = Array.from((yield* Ref.get(activeTurns)).values());
    const readyEvents = yield* Ref.modify(deferredRootTerminals, (current) => {
      const updated = new Map(current);
      const ready: Array<{
        context: ActiveCodexTurnContext;
        event: CodexRootTerminalEvent;
      }> = [];
      for (const [nativeTurnId, deferred] of current) {
        if (
          !activeTurnContexts.some((candidate) =>
            isContinuedRunDescendant(candidate, deferred.context),
          )
        ) {
          updated.delete(nativeTurnId);
          ready.push(deferred);
        }
      }
      return [ready, updated] as const;
    });
    for (const ready of readyEvents) {
      yield* emitRootTerminal(ready.context, ready.event);
    }
  });
  return {
    emitOrDeferRootTerminal,
    flushReadyRootTerminals,
    emitRootTerminal,
    settleGoalHold,
    releaseGoalHold,
  } as const;
}

export type CodexRootCompletion = ReturnType<typeof makeCodexRootCompletion>;
