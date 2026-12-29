import { completeCodexTurnTokenUsage } from "../../../provider/CodexTurnTokenUsage.ts";
import type { OrchestrationV2ProviderTurn } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Ref from "effect/Ref";
import { backgroundWorkNotification } from "@prismux/provider-core/server/notification";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexBackgroundWork } from "./backgroundWork.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexPlans } from "./plans.ts";
import type { CodexRootCompletion } from "./rootCompletion.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexSubagents } from "./subagents.ts";
import type { CodexTextStream } from "./textStream.ts";
import type { CodexToolProjection } from "./toolProjection.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexNativeSubagentDetail, codexNativeSubagentLabel } from "./toolItems.ts";
import { providerTurnStatusToTerminal, getNativeThreadId } from "./protocol.ts";
import {
  type ActiveCodexTurnContext,
  type ActiveCodexProviderRetry,
  codexRetryTurnItem,
} from "./turnContext.ts";
import { type CodexErrorInfo, codexErrorHttpStatus } from "./failures.ts";

export function makeCodexTurnCompletion({
  adapterEnvironment: { continuationRequests },
  connection: { scope, client },
  sessionState: {
    turnTerminalizationPermit,
    activeTurns,
    providerRetries,
    interruptingNativeTurns,
    emitProviderEvent,
    terminalizedNonCompletedNativeTurns,
    continuedRuns,
    imageTurns,
    goalActivations,
    goalsByNativeThread,
    reportedTurnModel,
    usageStateForThread,
    capacityContinuations,
    turnWaiters,
    settledTurns,
    runningCommandItemsByTurn,
    runningDynamicToolsByTurn,
    completedFinalAnswerTextsByTurn,
    finalAnswerItemIdsByTurn,
  },
  turnRegistration: { samplePromptSuggestion },
  subagents: { emitSubagentTaskUpdate },
  textStream: { agentMessageDeltas, reasoningDeltas, reasoningParts, projectGeneratedImages },
  toolProjection: {
    emitCompactionItem,
    clearImageWork,
    emitImageWorkState,
    buildWebSearchArtifacts,
  },
  backgroundWork: {
    terminalizeRunningCommandItems,
    terminalizeMcpAppCaptures,
    terminalizeRunningDynamicTools,
    turnHasRetainedBackgroundWork,
    releaseSettledTurnIfIdle,
  },
  plans: { planDeltas },
  rootCompletion: { emitOrDeferRootTerminal, flushReadyRootTerminals },
}: {
  readonly adapterEnvironment: CodexAdapterEnvironment;
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly turnRegistration: CodexTurnRegistration;
  readonly subagents: CodexSubagents;
  readonly textStream: CodexTextStream;
  readonly toolProjection: CodexToolProjection;
  readonly backgroundWork: CodexBackgroundWork;
  readonly plans: CodexPlans;
  readonly rootCompletion: CodexRootCompletion;
}) {
  const finalizeCodexTurn = (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeTurnId: string;
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc;
    readonly failureMessage?: string;
    readonly failureErrorInfo?: CodexErrorInfo;
    readonly continueRun?: boolean;
    readonly stalledRetry?: {
      readonly state: ActiveCodexProviderRetry;
      readonly failure: NonNullable<ActiveCodexTurnContext["latestProviderFailure"]>;
    };
  }) =>
    // Capacity continuation already holds the permit across finalization and restart.
    (input.continueRun ? Function.identity : turnTerminalizationPermit.withPermits(1))(
      Effect.gen(function* () {
        const current = (yield* Ref.get(activeTurns)).get(input.nativeTurnId);
        if (current !== input.context) {
          return false;
        }
        if (input.stalledRetry !== undefined) {
          // Checked under the permit so item/started cannot clear the retry mid-finalize.
          const retries = yield* Ref.get(providerRetries);
          if (
            retries.get(input.context.providerTurnId) !== input.stalledRetry.state ||
            (yield* Ref.get(interruptingNativeTurns)).has(input.nativeTurnId)
          )
            return false;
          input.context.latestProviderFailure ??= input.stalledRetry.failure;
        }
        input.context.fileChangeKindsByItem.clear();
        const providerRetry = yield* Ref.modify(providerRetries, (current) => {
          const retry = current.get(input.context.providerTurnId);
          if (retry === undefined) {
            return [undefined, current] as const;
          }
          const updated = new Map(current);
          updated.delete(input.context.providerTurnId);
          return [retry, updated] as const;
        });
        if (
          providerRetry !== undefined &&
          !input.continueRun &&
          (providerRetry.context !== undefined ||
            input.status !== "failed" ||
            input.context.subagent !== null)
        ) {
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: codexRetryTurnItem(
              input.context,
              providerRetry,
              input.status === "failed" &&
                providerRetry.context !== input.context &&
                providerRetry.context !== undefined
                ? "interrupted"
                : providerTurnStatusToTerminal(input.status),
              input.completedAt,
            ),
          });
        }
        if (input.status !== "completed" && !input.continueRun) {
          yield* Ref.update(terminalizedNonCompletedNativeTurns, (current) => {
            const updated = new Set(current);
            for (const turn of continuedRuns.get(input.context.providerTurnId) ?? [input.context])
              updated.add(turn.nativeTurnId);
            return updated;
          });
        }
        yield* agentMessageDeltas.flushTurn(input.nativeTurnId);
        yield* reasoningDeltas.flushTurn(input.nativeTurnId);
        yield* planDeltas.flushTurn(input.nativeTurnId);
        for (const [key, part] of reasoningParts) {
          if (part.turnId === input.nativeTurnId) reasoningParts.delete(key);
        }
        // Failed compaction can end the turn without item/completed.
        for (const nativeItemId of input.context.runningCompactionItemIds) {
          yield* emitCompactionItem(
            input.context,
            nativeItemId,
            providerTurnStatusToTerminal(input.status),
            input.completedAt,
          );
        }
        yield* projectGeneratedImages(input.context, input.nativeTurnId);
        if (input.status !== "completed") {
          yield* clearImageWork(input.context);
        } else {
          const images = imageTurns.get(input.nativeTurnId);
          if (images !== undefined) {
            yield* emitImageWorkState(input.context, images.running.size > 0);
          }
        }
        const nativeThreadId = input.context.providerThread.nativeThreadRef?.nativeId;
        const activation = nativeThreadId == null ? undefined : goalActivations.get(nativeThreadId);
        const holdsForGoal =
          input.context.subagent === null &&
          input.status === "completed" &&
          nativeThreadId != null &&
          (goalsByNativeThread.get(nativeThreadId)?.status === "active" ||
            (activation !== undefined && !activation.stopped));
        const executedModel = reportedTurnModel(nativeThreadId ?? "", input.nativeTurnId);
        const completedTurn: OrchestrationV2ProviderTurn = {
          id: input.context.providerTurnId,
          providerThreadId: input.context.providerThread.id,
          nodeId: input.context.providerNodeId,
          runAttemptId: input.context.subagent === null ? input.context.input.attemptId : null,
          nativeTurnRef: {
            driver: CODEX_PROVIDER,
            nativeId: input.nativeTurnId,
            strength: "strong",
          },
          ordinal: input.context.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          turnTokenUsage: completeCodexTurnTokenUsage(
            usageStateForThread(
              input.context.providerThread.nativeThreadRef?.nativeId ??
                String(input.context.providerThread.id),
            ),
            input.nativeTurnId,
            input.status === "completed",
            executedModel,
            input.context.stepTiming.summarize(),
          ),
          ...(executedModel === undefined ? {} : { model: executedModel }),
        };
        if (!holdsForGoal) {
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CODEX_PROVIDER,
            threadId: input.context.projectionThreadId,
            providerTurn: completedTurn,
          });
        }
        if (input.context.subagent !== null) {
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: {
              id: input.context.providerNodeId,
              threadId: input.context.projectionThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: input.context.rootNodeId,
              kind: "root_turn",
              status: input.status,
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: input.context.subagent.task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.providerNodeStartedAt,
              completedAt: input.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CODEX_PROVIDER,
            providerThread: {
              ...input.context.providerThread,
              status: "idle",
              updatedAt: input.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: {
              id: input.context.subagent.subagentNodeId,
              threadId: input.context.subagent.parentContext.projectionThreadId,
              runId: input.context.subagent.parentContext.projectionRunId,
              parentNodeId: input.context.subagent.parentContext.itemParentNodeId,
              rootNodeId: input.context.subagent.parentContext.rootNodeId,
              kind: "subagent",
              status: input.status,
              countsForRun: false,
              providerThreadId: input.context.providerThread.id,
              providerTurnId: input.context.subagent.parentContext.providerTurnId,
              nativeItemRef: input.context.subagent.task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.subagent.startedAt,
              completedAt: input.completedAt,
            },
          });
          yield* emitSubagentTaskUpdate({
            subagent: input.context.subagent,
            status: input.status,
            completedAt: input.completedAt,
          });
          // Codex does not wake a completed parent turn, leaving child results unread.
          // Only direct children wake an idle root turn; grandchildren report to their
          // own parent, and running root turns receive results natively.
          const parent = input.context.subagent.parentContext;
          const parentNativeThreadId = parent.providerThread.nativeThreadRef?.nativeId;
          if (
            continuationRequests !== undefined &&
            parent.subagent === null &&
            (input.status === "completed" || input.status === "failed") &&
            !(yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(parent.nativeTurnId) &&
            (parentNativeThreadId == null || !capacityContinuations.has(parentNativeThreadId)) &&
            ![...(yield* Ref.get(activeTurns)).values()].some(
              (active) =>
                active.subagent === null && active.providerThread.id === parent.providerThread.id,
            )
          ) {
            const task = input.context.subagent.task;
            yield* continuationRequests.offer({
              threadId: parent.projectionThreadId,
              providerThreadId: parent.providerThread.id,
              driver: CODEX_PROVIDER,
              detail: codexNativeSubagentDetail(task),
              // The detail is the whole wake; Codex buffers no output for it.
              delivery: "message_text",
              notification: backgroundWorkNotification([
                {
                  kind: "subagent",
                  label: codexNativeSubagentLabel(task),
                  outcome: input.status,
                  childThreadId: input.context.subagent.childThreadId,
                },
              ]),
            });
          }
        }
        if (input.status === "interrupted" || input.status === "failed") {
          yield* terminalizeRunningCommandItems(
            input.context,
            input.nativeTurnId,
            input.status,
            input.completedAt,
          );
          yield* terminalizeMcpAppCaptures(input.context, input.nativeTurnId);
        }
        const unfinishedToolStatus: "cancelled" | "interrupted" | "failed" =
          input.status === "interrupted" || input.status === "failed" ? input.status : "cancelled";
        // A completed turn does not establish whether an unfinished search succeeded.
        for (const item of input.context.runningWebSearchItems.values()) {
          const artifacts = yield* buildWebSearchArtifacts({
            context: input.context,
            item,
            status: unfinishedToolStatus,
            updatedAt: input.completedAt,
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CODEX_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CODEX_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        }
        input.context.runningWebSearchItems.clear();
        yield* terminalizeRunningDynamicTools(
          input.context,
          input.nativeTurnId,
          unfinishedToolStatus,
          input.completedAt,
          input.status === "interrupted" || input.status === "failed",
        );
        if (input.context.subagent === null && !input.continueRun) {
          yield* emitOrDeferRootTerminal({
            ...input,
            ...(providerRetry === undefined ? {} : { providerRetry }),
            ...(holdsForGoal ? { goalHoldTurn: completedTurn } : {}),
          });
        }
        const waiter = (yield* Ref.get(turnWaiters)).get(input.nativeTurnId);
        if (waiter !== undefined) {
          yield* Deferred.succeed(waiter, undefined);
        }
        const interruptInProgress = (yield* Ref.get(interruptingNativeTurns)).has(
          input.nativeTurnId,
        );
        const retainSettledContext =
          input.status === "completed" &&
          (yield* turnHasRetainedBackgroundWork(input.nativeTurnId));
        // A held goal predicts when settleGoalHold completes it.
        if (
          input.status === "completed" &&
          input.context.subagent === null &&
          !input.continueRun &&
          !holdsForGoal &&
          nativeThreadId != null
        ) {
          yield* samplePromptSuggestion(input.context, nativeThreadId, input.nativeTurnId).pipe(
            Effect.forkIn(scope),
          );
        }
        if (retainSettledContext) {
          yield* Ref.update(settledTurns, (current) => {
            const updated = new Map(current);
            updated.set(input.nativeTurnId, input.context);
            return updated;
          });
          // Recheck after recording settlement; background work may have finished before a settled turn existed to release.
          yield* releaseSettledTurnIfIdle(input.nativeTurnId);
        }
        yield* Ref.update(activeTurns, (current) => {
          const updated = new Map(current);
          updated.delete(input.nativeTurnId);
          return updated;
        });
        if (input.context.nativeStartReady !== undefined) {
          yield* Deferred.succeed(input.context.nativeStartReady, undefined);
        }
        if (!input.continueRun && input.context.capacityRetryPending !== undefined) {
          yield* Deferred.succeed(input.context.capacityRetryPending, undefined);
        }
        yield* flushReadyRootTerminals();
        if (!retainSettledContext && !interruptInProgress) {
          yield* Ref.update(runningCommandItemsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
          yield* Ref.update(runningDynamicToolsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
        }
        if (!retainSettledContext) {
          yield* Ref.update(completedFinalAnswerTextsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
          imageTurns.delete(input.nativeTurnId);
          yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
            if (!current.has(input.nativeTurnId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(input.nativeTurnId);
            return updated;
          });
        }
        return true;
      }),
    );

  // A retry that ends on 429 is the same exhaustion responseTooManyFailedAttempts reports.
  const failStalledProviderRetry = Effect.fn("CodexAdapterV2.failStalledProviderRetry")(function* (
    context: ActiveCodexTurnContext,
    state: ActiveCodexProviderRetry,
    errorInfo: CodexErrorInfo | null | undefined,
  ) {
    const finalized = yield* finalizeCodexTurn({
      context,
      nativeTurnId: context.nativeTurnId,
      status: "failed",
      completedAt: yield* DateTime.now,
      stalledRetry: {
        state,
        failure: {
          nativeMessage: state.nativeMessage,
          nativeCode: state.nativeCode,
          failure: {
            ...state.failure,
            retryable: false,
            ...(codexErrorHttpStatus(errorInfo) === 429 ? { class: "usage_limit" } : {}),
          },
        },
      },
    });
    if (!finalized) return;
    const nativeThreadId = yield* getNativeThreadId(context.providerThread);
    yield* client
      .request("turn/interrupt", { threadId: nativeThreadId, turnId: context.nativeTurnId })
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.codex-stalled-retry-interrupt-failed", {
            nativeThreadId,
            nativeTurnId: context.nativeTurnId,
            cause,
          }),
        ),
      );
  });
  return { finalizeCodexTurn, failStalledProviderRetry } as const;
}

export type CodexTurnCompletion = ReturnType<typeof makeCodexTurnCompletion>;
