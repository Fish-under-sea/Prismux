import type { OrchestrationV2ProviderRetry } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeProviderFailure,
  PROVIDER_RETRY_BUDGET_MS,
} from "@prismux/provider-core/server/failure";
import type { CodexConnection } from "./connection.ts";
import type { CodexRootCompletion } from "./rootCompletion.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexSubagents } from "./subagents.ts";
import type { CodexTurnCompletion } from "./turnCompletion.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import {
  codexErrorInfoCode,
  withCodexManagedFailure,
  codexTerminalFailureClass,
  parseCodexRetryProgress,
  codexUsageLimitError,
} from "./failures.ts";
import { codexTimestamp } from "./protocol.ts";
import { providerGoalFromCodex } from "./goals.ts";
import { type ActiveCodexProviderRetry, codexRetryTurnItem } from "./turnContext.ts";

export const registerCodexTurnNotifications = Effect.fnUntraced(function* ({
  connection: { client, scope },
  sessionState: {
    activeTurns,
    pendingRootTurns,
    goalHolds,
    emitProviderEvent,
    continuedRuns,
    rootProviderThreads,
    goalsByNativeThread,
    goalStops,
    turnTerminalizationPermit,
    providerRetries,
    resolveItemOrdinal,
  },
  turnRegistration: { registerRootTurn, emitGoalUpdate, awaitActiveTurn },
  subagents: { rememberSubagentTurnStarted },
  rootCompletion: { releaseGoalHold },
  turnCompletion: { failStalledProviderRetry },
}: {
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly turnRegistration: CodexTurnRegistration;
  readonly subagents: CodexSubagents;
  readonly rootCompletion: CodexRootCompletion;
  readonly turnCompletion: CodexTurnCompletion;
}) {
  yield* client.handleServerNotification("turn/started", (payload) =>
    Effect.gen(function* () {
      const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
      if (context !== undefined) {
        if (context.nativeStartReady !== undefined) {
          yield* Deferred.succeed(context.nativeStartReady, undefined);
        }
        return;
      }
      const pendingRootTurn = (yield* Ref.get(pendingRootTurns)).get(payload.threadId);
      if (pendingRootTurn !== undefined) {
        yield* registerRootTurn({
          turnInput: pendingRootTurn,
          nativeTurnId: payload.turn.id,
          startedAt: codexTimestamp(payload.turn.startedAt),
        });
        yield* Ref.update(pendingRootTurns, (current) => {
          const updated = new Map(current);
          updated.delete(payload.threadId);
          return updated;
        });
        return;
      }
      const goalHold = goalHolds.get(payload.threadId);
      if (goalHold !== undefined) {
        goalHolds.delete(payload.threadId);
        yield* emitProviderEvent({
          type: "provider_turn.updated",
          driver: CODEX_PROVIDER,
          threadId: goalHold.context.projectionThreadId,
          providerTurn: goalHold.completedTurn,
        });
        const next = yield* registerRootTurn({
          turnInput: {
            ...goalHold.context.input,
            providerTurnOrdinal: goalHold.context.providerTurnOrdinal + 1,
          },
          nativeTurnId: payload.turn.id,
          startedAt: codexTimestamp(payload.turn.startedAt),
        });
        const goalRun = continuedRuns.get(goalHold.context.providerTurnId) ?? [goalHold.context];
        goalRun.push(next);
        continuedRuns.set(goalHold.context.providerTurnId, goalRun);
        continuedRuns.set(next.providerTurnId, goalRun);
        yield* Deferred.succeed(goalHold.next, next);
        return;
      }
      // Pause orphan goal turns so they cannot work without an owning run.
      if (
        rootProviderThreads.has(payload.threadId) &&
        (goalsByNativeThread.get(payload.threadId)?.status === "active" ||
          goalStops.has(payload.threadId))
      ) {
        yield* Effect.logWarning("orchestration-v2.codex-goal-turn-without-run", {
          nativeThreadId: payload.threadId,
          nativeTurnId: payload.turn.id,
        });
        yield* client
          .request("thread/goal/set", { threadId: payload.threadId, status: "paused" })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
            ),
            Effect.andThen(
              client.request("turn/interrupt", {
                threadId: payload.threadId,
                turnId: payload.turn.id,
              }),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.codex-goal-turn-stop-failed", { cause }),
            ),
            Effect.forkIn(scope),
          );
        return;
      }
      yield* rememberSubagentTurnStarted({
        nativeThreadId: payload.threadId,
        nativeTurnId: payload.turn.id,
        startedAt: codexTimestamp(payload.turn.startedAt),
      });
    }).pipe(Effect.orDie, turnTerminalizationPermit.withPermits(1)),
  );

  yield* client.handleServerNotification("thread/goal/updated", (payload) =>
    Effect.gen(function* () {
      goalsByNativeThread.set(payload.threadId, providerGoalFromCodex(payload.goal));
      yield* emitGoalUpdate(payload.threadId);
      if (payload.goal.status !== "active") yield* releaseGoalHold(payload.threadId);
    }).pipe(turnTerminalizationPermit.withPermits(1)),
  );
  yield* client.handleServerNotification("thread/goal/cleared", (payload) =>
    Effect.gen(function* () {
      goalsByNativeThread.set(payload.threadId, null);
      yield* emitGoalUpdate(payload.threadId);
      yield* releaseGoalHold(payload.threadId);
    }).pipe(turnTerminalizationPermit.withPermits(1)),
  );

  yield* client.handleServerNotification("error", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return;
      }
      const notificationCode = codexErrorInfoCode(payload.error.codexErrorInfo);
      if (!payload.willRetry) {
        context.latestProviderFailure = {
          nativeMessage: payload.error.message,
          nativeCode: notificationCode,
          ...(payload.error.codexErrorInfo === undefined
            ? {}
            : { errorInfo: payload.error.codexErrorInfo }),
          failure: withCodexManagedFailure(
            makeProviderFailure({
              message: payload.error.additionalDetails?.trim() || payload.error.message,
              code: notificationCode,
              class: codexTerminalFailureClass(payload.error.codexErrorInfo, notificationCode),
            }),
            payload.error,
          ),
        };
        return;
      }
      const updatedAt = yield* DateTime.now;
      const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
      const progress = parseCodexRetryProgress(payload.error.message);
      const retry: OrchestrationV2ProviderRetry = {
        attempt: progress?.attempt ?? (previous?.retry.attempt ?? 0) + 1,
        // Codex drops the count once it starts waiting for the network, which has no limit.
        maxAttempts: progress?.maxAttempts ?? null,
        retryDelayMs: null,
      };
      const code = codexErrorInfoCode(payload.error.codexErrorInfo);
      const additionalDetails = payload.error.additionalDetails?.trim();
      const failure = withCodexManagedFailure(
        makeProviderFailure({
          message:
            additionalDetails === undefined || additionalDetails.length === 0
              ? payload.error.message
              : additionalDetails,
          code,
          class: codexUsageLimitError(code, payload.error.codexErrorInfo)
            ? "usage_limit"
            : code?.startsWith("http") === true || code?.startsWith("responseStream") === true
              ? "transport_error"
              : "provider_error",
          retryable: true,
        }),
        payload.error,
      );
      const itemOrdinal =
        previous?.itemOrdinal ??
        (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
      const state: ActiveCodexProviderRetry = {
        ...(previous?.context === undefined ? {} : { context: previous.context }),
        nativeMessage: payload.error.message,
        nativeCode: code,
        nativeDetails: additionalDetails
          ? (payload.error.additionalDetails ?? additionalDetails)
          : payload.error.message,
        ...(payload.error.codexErrorInfo === undefined
          ? {}
          : { errorInfo: payload.error.codexErrorInfo }),
        retry,
        failure,
        startedAt: previous?.startedAt ?? updatedAt,
        itemOrdinal,
      };
      yield* Ref.update(providerRetries, (current) => {
        const updated = new Map(current);
        updated.set(context.providerTurnId, state);
        return updated;
      });
      yield* failStalledProviderRetry(context, state, payload.error.codexErrorInfo).pipe(
        // Every notice aims at the same deadline, so repeated notices cannot extend it.
        Effect.delay(
          Math.max(
            0,
            PROVIDER_RETRY_BUDGET_MS -
              (DateTime.toEpochMillis(updatedAt) - DateTime.toEpochMillis(state.startedAt)),
          ),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      );
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: codexRetryTurnItem(context, state, "running", updatedAt),
      });
    }).pipe(Effect.orDie),
  );
});
