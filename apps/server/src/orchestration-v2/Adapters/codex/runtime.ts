import { sanitizeSensitiveText } from "@prismux/core-shared/observability";
import { parseGoalCommand } from "@prismux/core-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexBackgroundWork } from "./backgroundWork.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexGoalControl } from "./goalControl.ts";
import type { CodexInterruption } from "./interruption.ts";
import type { CodexMcpApps } from "./mcpApps.ts";
import type { CodexMessageInput } from "./messageInput.ts";
import type { CodexNativeTurns } from "./nativeTurns.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexThreadHistoryRuntime } from "./threadHistoryRuntime.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import {
  canReuseCodexContextUsage,
  normalizeCodexThreadLoadModelSelection,
} from "./contextUsage.ts";
import { getNativeThreadId, toProtocolError } from "./protocol.ts";
import { isDescendantCodexTurn } from "./turnContext.ts";
import { isProviderAdapterRuntimeRequestResponseError } from "./approvalPolicy.ts";
import { parseCodexReviewCommand } from "./reviewCommand.ts";

export function makeCodexSessionRuntime({
  adapterEnvironment: { adapterOptions },
  connection: {
    input,
    session,
    events,
    client,
    rejectIfRetired,
    additionalContextByThread,
    ensureInitialized,
  },
  sessionState: {
    runningCommandItemsByTurn,
    runningDynamicToolsByTurn,
    pendingMcpAppCaptures,
    imageTurns,
    subagentThreads,
    activeTurns,
    settledTurns,
    pendingRootTurns,
    goalsPausedForWake,
    goalsByNativeThread,
    applyThreadName,
    latestRunTurnId,
    capacityContinuations,
    pendingRuntimeRequests,
  },
  messageInput: { toCodexInput },
  backgroundWork: { turnHasRetainedBackgroundWork },
  nativeTurns: { startReviewTurn, startNativeTurn, applyServiceTier },
  goalControl: { runGoalCommand, activateGoal, heldGoalTurn },
  mcpApps: { mcpApps, mcpSignIn },
  interruption: { unloadThread, interruptTurn },
  threadHistoryRuntime: {
    ensureThread,
    resumeThread,
    injectHistory,
    readThreadSnapshot,
    rollbackThread,
    forkThread,
  },
}: {
  readonly adapterEnvironment: CodexAdapterEnvironment;
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly messageInput: CodexMessageInput;
  readonly backgroundWork: CodexBackgroundWork;
  readonly nativeTurns: CodexNativeTurns;
  readonly goalControl: CodexGoalControl;
  readonly mcpApps: CodexMcpApps;
  readonly interruption: CodexInterruption;
  readonly threadHistoryRuntime: CodexThreadHistoryRuntime;
}) {
  const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
    instanceId: adapterOptions.instanceId,
    driver: CODEX_PROVIDER,
    providerSessionId: input.providerSessionId,
    providerSession: session,
    events: Stream.fromEffectRepeat(Queue.take(events)),
    canReuseContextUsage: canReuseCodexContextUsage,
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
    // Exec sessions, background terminals and subagents all live in the app-server process.
    backgroundTasksEndWithProcess: true,
    // Idle release can beat delayed subagent resumes: Codex reports them completed between turns with no resume-expected signal.
    hasPendingBackgroundWork: Effect.gen(function* () {
      for (const items of (yield* Ref.get(runningCommandItemsByTurn)).values()) {
        if (items.size > 0) {
          return true;
        }
      }
      for (const items of (yield* Ref.get(runningDynamicToolsByTurn)).values()) {
        if (items.size > 0) {
          return true;
        }
      }
      if ((yield* Ref.get(pendingMcpAppCaptures)).size > 0) {
        return true;
      }
      for (const state of imageTurns.values()) {
        if (state.running.size > 0 || state.saved.size > 0) return true;
      }
      for (const subagent of (yield* Ref.get(subagentThreads)).values()) {
        if (subagent.task.status === "running") {
          return true;
        }
      }
      return false;
    }),
    // Untraced: the run's event stream calls this once per provider event.
    hasPendingBackgroundWorkForThread: Effect.fnUntraced(function* (providerThread) {
      const contexts = [
        ...(yield* Ref.get(activeTurns)).values(),
        ...(yield* Ref.get(settledTurns)).values(),
      ];
      const roots = contexts.filter((context) => context.providerThread.id === providerThread.id);
      for (const context of contexts) {
        if (!roots.some((root) => context === root || isDescendantCodexTurn(context, root)))
          continue;
        if (yield* turnHasRetainedBackgroundWork(context.nativeTurnId)) return true;
        if (context.subagent !== null && (yield* Ref.get(activeTurns)).has(context.nativeTurnId))
          return true;
      }
      return false;
    }),
    ensureThread,
    resumeThread,
    compactThread: Effect.fn("CodexAdapterV2.compactThread")(
      function* (turnInput) {
        const threadId = yield* getNativeThreadId(turnInput.providerThread);
        yield* Ref.update(pendingRootTurns, (current) => new Map(current).set(threadId, turnInput));
        // Clear on interruption; a late turn/started must not be adopted after an interrupted start.
        yield* client.request("thread/compact/start", { threadId }).pipe(
          Effect.onError(() =>
            Ref.update(pendingRootTurns, (current) => {
              const next = new Map(current);
              next.delete(threadId);
              return next;
            }),
          ),
        );
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: CODEX_PROVIDER,
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
                runId: turnInput.runId,
                cause,
              }),
          ),
        ),
    ),
    injectHistory,
    resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
    startTurn: Effect.fn("CodexAdapterV2.startTurn")((turnInput) => {
      const continuation =
        turnInput.restartContinuationOfRunId !== undefined || turnInput.resume === true;
      const goalCommand = !continuation ? parseGoalCommand(turnInput.message) : null;
      if (goalCommand !== null) return runGoalCommand(turnInput, goalCommand);
      const reviewCommand = !continuation ? parseCodexReviewCommand(turnInput.message) : null;
      if (reviewCommand !== null) return startReviewTurn(turnInput, reviewCommand);
      const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
      return Effect.gen(function* () {
        yield* rejectIfRetired;
        if (
          !continuation &&
          nativeThreadId != null &&
          goalsPausedForWake.has(nativeThreadId) &&
          goalsByNativeThread.get(nativeThreadId)?.status === "paused"
        ) {
          return yield* activateGoal(turnInput, nativeThreadId, toCodexInput(turnInput));
        }
        // Not in startNativeTurn: a capacity retry would replay its captured, possibly stale title.
        if (nativeThreadId != null) {
          yield* applyThreadName(nativeThreadId, turnInput.appThread.title);
        }
        yield* startNativeTurn(turnInput, !continuation ? yield* toCodexInput(turnInput) : []);
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: CODEX_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      );
    }),
    steerTurn: Effect.fn("CodexAdapterV2.steerTurn")(
      function* (turnInput) {
        const threadId = yield* getNativeThreadId(turnInput.providerThread);
        const latestTurnId = latestRunTurnId(turnInput.providerTurnId);
        const held = heldGoalTurn(turnInput.providerThread, latestTurnId);
        const providerTurnId =
          held === undefined
            ? latestTurnId
            : ((yield* Deferred.await(held.hold.next))?.providerTurnId ?? latestTurnId);
        let activeTurn = Array.from((yield* Ref.get(activeTurns)).values()).find(
          (candidate) => candidate.providerTurnId === providerTurnId,
        );
        const startingRetry = capacityContinuations.get(threadId)?.context;
        if (activeTurn === undefined && startingRetry?.providerTurnId === providerTurnId) {
          activeTurn = startingRetry;
        }
        while (activeTurn?.capacityRetryPending !== undefined) {
          activeTurn = yield* Deferred.await(activeTurn.capacityRetryPending);
        }
        if (activeTurn === undefined) {
          return yield* toProtocolError(
            `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
          );
        }

        yield* applyServiceTier(threadId, turnInput.modelSelection);
        const codexInput = yield* toCodexInput(turnInput);
        // turn/steer takes no additionalContext, so notes the thread has not been sent go
        // as quoted user input, the way restoreAdditionalContext resends them.
        const sentContext = (yield* Ref.get(additionalContextByThread)).get(threadId);
        const unsentNotes = (turnInput.appContext ?? []).filter(
          (entry) => sentContext?.[entry.key]?.value !== entry.text,
        );
        yield* client.request("turn/steer", {
          expectedTurnId: activeTurn.nativeTurnId,
          input: [
            ...unsentNotes.map((entry) => ({
              type: "text" as const,
              text: `<external_${entry.key}>${entry.text}</external_${entry.key}>`,
            })),
            ...codexInput,
          ],
          threadId,
        });
        if (unsentNotes.length > 0) {
          yield* Ref.update(additionalContextByThread, (current) => {
            const next = new Map(current);
            next.set(threadId, {
              ...current.get(threadId),
              ...Object.fromEntries(
                unsentNotes.map((entry) => [
                  entry.key,
                  { kind: "untrusted" as const, value: entry.text },
                ]),
              ),
            });
            return next;
          });
        }
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterSteerRunError({
                driver: CODEX_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
                cause,
              }),
          ),
        ),
    ),
    applyThreadTitle: Effect.fn("CodexAdapterV2.applyThreadTitle")(function* ({
      providerThread,
      title,
    }) {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId != null) yield* applyThreadName(nativeThreadId, title);
    }),
    applyModelSelection: Effect.fn("CodexAdapterV2.applyModelSelection")(function* ({
      providerThread,
      modelSelection,
    }) {
      const threadId = providerThread.nativeThreadRef?.nativeId;
      if (threadId != null) yield* applyServiceTier(threadId, modelSelection);
    }),
    unloadThread,
    interruptTurn,
    respondToRuntimeRequest: Effect.fn("CodexAdapterV2.respondToRuntimeRequest")(
      function* (requestInput) {
        const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
          String(requestInput.requestId),
        );
        if (pending === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
            driver: CODEX_PROVIDER,
            requestId: requestInput.requestId,
            cause: toProtocolError(`No pending Codex runtime request ${requestInput.requestId}.`),
          });
        }
        if (pending.type === "user_input") {
          if (requestInput.answers === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: CODEX_PROVIDER,
              requestId: requestInput.requestId,
              cause: toProtocolError(
                `Codex user input request ${requestInput.requestId} requires answers.`,
              ),
            });
          }
          yield* Deferred.succeed(pending.answers, requestInput.answers);
          return;
        }
        if (requestInput.decision === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
            driver: CODEX_PROVIDER,
            requestId: requestInput.requestId,
            cause: toProtocolError(
              `Codex ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
            ),
          });
        }
        yield* Deferred.succeed(pending.decision, {
          decision: requestInput.decision,
          ...(requestInput.approvedCommandPrefix === undefined
            ? {}
            : { approvedCommandPrefix: requestInput.approvedCommandPrefix }),
        });
      },
      (effect, requestInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterRuntimeRequestResponseError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CODEX_PROVIDER,
                  requestId: requestInput.requestId,
                  cause,
                }),
          ),
        ),
    ),
    uploadFeedback: Effect.fn("CodexAdapterV2.uploadFeedback")(
      function* (feedbackInput) {
        const threadId = yield* getNativeThreadId(feedbackInput.providerThread);
        const response = yield* ensureInitialized.pipe(
          Effect.andThen(
            client.request("feedback/upload", {
              classification: "bug",
              // Prismux never auto-uploads local Codex logs to prevent leaking
              // launchArgs, environment secrets, local paths, or intranet URLs.
              includeLogs: false,
              ...(feedbackInput.reason
                ? { reason: sanitizeSensitiveText(feedbackInput.reason) }
                : {}),
              threadId,
            }),
          ),
        );
        return { feedbackId: response.threadId };
      },
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CODEX_PROVIDER,
            detail: "Failed to upload Codex thread feedback.",
            payload: cause,
          }),
      ),
    ),
    mcpApps,
    mcpSignIn,
    readThreadSnapshot,
    rollbackThread,
    forkThread,
  };
  return runtime;
}
