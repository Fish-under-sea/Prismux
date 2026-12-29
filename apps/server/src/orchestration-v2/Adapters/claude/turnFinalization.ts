import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import {
  addClaudeLedgerUsage,
  normalizeClaudeTurnTokenUsage,
} from "../../../provider/ClaudeTurnTokenUsage.ts";
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  MessageId,
  OrchestrationV2ProviderFailure,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@prismux/provider-core/server/failure";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type {
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
  ActiveClaudeSubagent,
} from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeAgentSdkQueryRunnerError } from "./queryProtocol.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeResponseStream } from "./responseStream.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeSubagents } from "./subagents.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import { buildAssistantArtifacts } from "./assistantMessages.ts";
import { claudeProcessExitFailure } from "./queryErrors.ts";
import { claudePromptLifecycle, claudeEchoedPromptUuids } from "./promptLifecycle.ts";
import { joinFallbackText } from "./attachments.ts";

export function makeClaudeTurnFinalization({
  adapterEnvironment: { idAllocator },
  sessionState: {
    resultLedgerUsage,
    deliveredAppContext,
    queryContext,
    sessionSubagentsByTaskId,
    sessionScope,
    subagentToolCalls,
    providerRetries,
    scheduledWakeupsByNativeThread,
    wakeEligibleBackgroundTasksByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    pendingBackgroundTasksByNativeThread,
    awaitedBackgroundTasksByNativeThread,
    goalsByNativeThread,
    goalCheckedTurns,
    session,
    activeTurn,
    settledTurnByNativeThread,
    interruptedTurns,
    wakeBuffers,
    input,
  },
  turnEvents: {
    emitProviderEvent,
    persistAttachmentBudget,
    resolveItemOrdinal,
    providerTurnPayload,
    rememberProviderThread,
  },
  backgroundTasks: {
    clearPendingBackgroundTasksForNativeThread,
    clearNativeThreadTaskIdSet,
    rosterForNativeThread,
    taskIdSetForNativeThread,
    owedWakeTasksForNativeThread,
    liveProcessRunsBackgroundWork,
    publishedPendingBackgroundTasks,
    claudeTaskOutcome,
    resetBackgroundTaskStateForNativeThreadProcess,
  },
  toolCalls: { endToolCalls },
  subagents: { updateClaudeSubagentNode },
  responseStream: { reasoningDeltas, assistantDeltas, cutOffStreamedText },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly toolCalls: ClaudeToolCalls;
  readonly subagents: ClaudeSubagents;
  readonly responseStream: ClaudeResponseStream;
}) {
  const emitSteerStatus = (
    context: ActiveClaudeTurnContext,
    messageId: MessageId,
    status: "pending" | "completed" | "cancelled",
  ) =>
    emitProviderEvent({
      type: "steer.updated",
      driver: CLAUDE_PROVIDER,
      threadId: context.input.threadId,
      runId: context.input.runId,
      messageId,
      status,
    });

  // A held result's usage joins the steered segments once another result settles the turn.
  const absorbHeldResult = (context: ActiveClaudeTurnContext) => {
    if (context.heldResult === undefined) return;
    const { assistant } = context;
    if (assistant.fallbackText.length > 0) {
      assistant.earlierFallbackText = joinFallbackText(
        assistant.earlierFallbackText,
        assistant.fallbackText,
      );
      assistant.fallbackText = "";
    }
    context.steeredSegmentUsage.push(context.heldResult.usage);
    context.steeredLedgerUsage = addClaudeLedgerUsage(
      context.steeredLedgerUsage,
      resultLedgerUsage.get(context.heldResult),
    );
    context.heldResult = undefined;
  };

  const markSteersAccepted = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    message: SDKMessage,
  ) {
    // Completed alone is not proof of acceptance: Claude also completes
    // prompts it never started.
    const lifecycle = claudePromptLifecycle(message);
    const accepted =
      lifecycle === null
        ? claudeEchoedPromptUuids(message)
        : lifecycle.state === "started"
          ? [lifecycle.uuid]
          : [];
    for (const uuid of accepted) {
      const steer = context.pendingSteers.get(uuid);
      if (steer === undefined) continue;
      context.pendingSteers.delete(uuid);
      // Claude now answers this steer, and that answer's result ends the turn.
      absorbHeldResult(context);
      yield* emitSteerStatus(context, steer.messageId, "completed");
    }
    // Claude removed the steer before reading it. Its item stays pending, so the orchestrator
    // sends it as the next turn once this run ends.
    const dropped =
      lifecycle !== null &&
      (lifecycle.state === "cancelled" ||
        lifecycle.state === "discarded" ||
        lifecycle.state === "refused")
        ? context.pendingSteers.get(lifecycle.uuid)
        : undefined;
    if (dropped === undefined || lifecycle === null) return;
    context.pendingSteers.delete(lifecycle.uuid);
    // The follow-up turn sends the same files and notes again.
    if (
      dropped.appContextOffered !== undefined &&
      context.appContextOffered === dropped.appContextOffered
    ) {
      context.appContextOffered = dropped.appContextBefore;
    }
    if (dropped.pdfReservation.delivered && !dropped.pdfReservation.refunded) {
      dropped.pdfReservation.refund();
      yield* persistAttachmentBudget(context.nativeThreadId);
    }
    if (context.pendingSteers.size === 0 && context.heldResult !== undefined) {
      yield* finalizeActiveTurn({
        context,
        status: "completed",
        completedAt: yield* DateTime.now,
        result: context.heldResult,
      });
    }
  });

  const finalizeActiveTurn = Effect.fnUntraced(function* (requested: {
    readonly context: ActiveClaudeTurnContext;
    readonly status: Extract<
      OrchestrationV2ProviderTurn["status"],
      "completed" | "interrupted" | "failed" | "cancelled"
    >;
    readonly completedAt: DateTime.Utc;
    readonly failure?: OrchestrationV2ProviderFailure;
    readonly threadDisposition?: "reusable" | "broken";
    readonly result?: SDKResultMessage;
  }) {
    // A turn stopped by the retry budget settles as failed with the retry's error.
    const retryBudgetFailure = requested.context.retryBudgetFailure;
    const input =
      requested.status === "interrupted" && retryBudgetFailure !== undefined
        ? { ...requested, status: "failed" as const, failure: retryBudgetFailure }
        : requested;
    input.context.steersClosed = true;
    yield* reasoningDeltas.flushTurn(input.context.nativeTurnId);
    if (input.status === "completed") {
      yield* assistantDeltas.flushTurn(input.context.nativeTurnId);
    } else {
      yield* cutOffStreamedText(input.context);
    }
    if (input.status === "completed" && input.context.appContextOffered !== undefined) {
      deliveredAppContext.set(input.context.nativeThreadId, input.context.appContextOffered);
    }
    // A live Claude still runs a steer queued at a completed result, and Stop drops them unread
    // with a notice below. A steer whose process exited stays pending: nothing can read it now,
    // so the orchestrator sends it as the next turn.
    const droppedSteers = [...input.context.pendingSteers];
    input.context.pendingSteers.clear();
    const currentQuery = yield* Ref.get(queryContext);
    for (const [, { messageId, liveQuery }] of droppedSteers) {
      if (input.status !== "interrupted" && liveQuery !== currentQuery) continue;
      yield* emitSteerStatus(
        input.context,
        messageId,
        input.status === "completed" ? "completed" : "cancelled",
      );
    }
    if (input.context.compaction?.status === "running") {
      const reason = input.result?.subtype === "success" ? input.result.result.trim() : "";
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          ...input.context.compaction,
          status: input.status === "completed" ? "failed" : input.status,
          title:
            input.status === "completed" || input.status === "failed"
              ? "Context compaction failed"
              : "Context compaction stopped",
          ...(reason === "" ? {} : { summary: reason }),
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    input.context.compaction = null;
    if (input.status !== "completed") {
      const liveQuery = yield* Ref.get(queryContext);
      for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
        if (
          subagent.task.workflow === undefined ||
          subagent.task.status !== "running" ||
          subagent.task.runId !== input.context.input.runId
        )
          continue;
        if (liveQuery !== null && !liveQuery.stopping) {
          // An unanswered stop must not delay turn settlement.
          yield* liveQuery.query
            .stopTask(taskId)
            .pipe(Effect.timeout("15 seconds"), Effect.ignore, Effect.forkIn(sessionScope));
        }
        yield* updateClaudeSubagentNode({
          context: input.context,
          taskId,
          status: input.status === "failed" ? "failed" : "cancelled",
          onlyIfRunningInRun: input.context.input.runId,
        });
      }
    }
    const liveQuery = yield* Ref.get(queryContext);
    const runningChildThreadIds = new Set(
      [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].flatMap((subagent) =>
        subagent.task.status === "running" &&
        (input.status === "completed" ||
          (liveQuery !== null && subagent.task.runId !== input.context.input.runId)) &&
        liveQuery?.subagentsFromEarlierProcesses.has(subagent) !== true
          ? [subagent.childThreadId]
          : [],
      ),
    );
    const endingSubagentCalls = [...subagentToolCalls.values()].filter(
      (toolCall) => !runningChildThreadIds.has(toolCall.threadId),
    );
    yield* endToolCalls({
      context: input.context,
      toolCalls: [...input.context.toolCalls.values(), ...endingSubagentCalls],
      status: input.status === "completed" ? "failed" : input.status,
      completedAt: input.completedAt,
    });
    input.context.toolCalls.clear();
    for (const toolCall of endingSubagentCalls) {
      subagentToolCalls.delete(toolCall.nativeItemId);
    }

    const fallbackText = joinFallbackText(
      input.context.assistant.earlierFallbackText,
      input.context.assistant.fallbackText,
    );
    if (input.context.assistant.emittedNativeItemIds.size === 0 && fallbackText.length > 0) {
      const ordinal = yield* resolveItemOrdinal(
        input.context,
        input.context.assistant.fallbackNativeItemId,
      );
      const artifacts = buildAssistantArtifacts({
        idAllocator,
        turnInput: input.context.input,
        providerTurnId: input.context.providerTurnId,
        nativeItemId: input.context.assistant.fallbackNativeItemId,
        text: fallbackText,
        ordinal,
        startedAt: input.context.startedAt,
        completedAt: input.completedAt,
      });
      yield* Effect.all(
        [
          emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: artifacts.node,
          }),
          emitProviderEvent({
            type: "message.updated",
            driver: CLAUDE_PROVIDER,
            message: artifacts.message,
          }),
          emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          }),
        ],
        { concurrency: 1 },
      );
    }

    const providerRetry = yield* Ref.modify(providerRetries, (current) => {
      const retry = current.get(input.context.providerTurnId);
      if (retry === undefined) {
        return [undefined, current] as const;
      }
      const updated = new Map(current);
      updated.delete(input.context.providerTurnId);
      return [retry, updated] as const;
    });
    if (providerRetry !== undefined && input.status !== "failed") {
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: makeProviderRetryTurnItem({
          driver: CLAUDE_PROVIDER,
          threadId: input.context.input.threadId,
          runId: input.context.input.runId,
          nodeId: input.context.input.rootNodeId,
          providerThreadId: input.context.input.providerThread.id,
          providerTurnId: input.context.providerTurnId,
          itemOrdinal: providerRetry.itemOrdinal,
          failure: providerRetry.failure,
          retry: providerRetry.retry,
          status: input.status,
          startedAt: providerRetry.startedAt,
          updatedAt: input.completedAt,
        }),
      });
    }

    if (input.status === "interrupted") {
      for (const [uuid, { text, liveQuery }] of droppedSteers) {
        // Only a CLI proven to echo prompt uuids can leave a steer unconfirmed.
        if (liveQuery.promptEchoMode !== "early" && liveQuery.promptEchoMode !== "result_only") {
          continue;
        }
        const nativeItemId = `unread-steer:${uuid}`;
        const notice = `Claude did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${text}"`;
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId,
            }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId: input.context.input.rootNodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: nativeItemId,
              strength: "weak",
            },
            parentItemId: null,
            ordinal: yield* resolveItemOrdinal(input.context, nativeItemId),
            type: "system_notice",
            status: "completed",
            title: "Steer delivery not confirmed",
            message: notice,
            startedAt: input.completedAt,
            completedAt: input.completedAt,
            updatedAt: input.completedAt,
          },
        });
      }
    }

    const threadDisposition = input.threadDisposition ?? "reusable";
    const terminalEvent: ProviderAdapter.ProviderAdapterV2Event =
      input.status === "failed"
        ? {
            type: "turn.terminal",
            driver: CLAUDE_PROVIDER,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            runOrdinal: input.context.input.runOrdinal,
            failureItemOrdinal: yield* resolveItemOrdinal(
              input.context,
              `terminal-failure:${input.context.providerTurnId}`,
            ),
            status: input.status,
            failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
            ...(providerRetry === undefined
              ? {}
              : {
                  retry: providerRetry.retry,
                  retryStartedAt: providerRetry.startedAt,
                }),
            threadDisposition,
          }
        : {
            type: "turn.terminal",
            driver: CLAUDE_PROVIDER,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            runOrdinal: input.context.input.runOrdinal,
            status: input.status,
            failure: null,
            threadDisposition,
          };
    yield* Effect.all(
      [
        emitProviderEvent({
          type: "provider_turn.updated",
          driver: CLAUDE_PROVIDER,
          providerTurn: {
            ...providerTurnPayload({
              context: input.context,
              status: input.status,
              completedAt: input.completedAt,
            }),
            turnTokenUsage: normalizeClaudeTurnTokenUsage(
              input.result,
              input.context.subagentsByTaskId.size > 0 ||
                input.context.subagentsByToolUseId.size > 0,
              input.status,
              input.context.steeredSegmentUsage,
              {
                rootModels: input.context.rootModels,
                timing: input.context.stepTiming.summarize(),
                ...(input.result === undefined
                  ? {}
                  : {
                      ledger: addClaudeLedgerUsage(
                        input.context.steeredLedgerUsage,
                        resultLedgerUsage.get(input.result),
                      ),
                    }),
              },
            ),
          },
        }),
        // Emit the roster before root settlement so writeFinalRunEvents preserves it.
        Effect.gen(function* () {
          const nativeThreadId =
            input.context.input.providerThread.nativeThreadRef?.nativeId ?? null;
          const liveQuery = yield* Ref.get(queryContext);
          // Background tasks outlive a failed turn while the process that ran it stays open.
          const processKeepsTasks =
            input.status === "failed" &&
            liveQuery !== null &&
            !liveQuery.stopping &&
            liveQuery.lastTurn === input.context;
          if (nativeThreadId !== null) {
            if (input.status !== "completed" && !processKeepsTasks) {
              // Stop cancels Claude's wakeup and an exited process loses it; a failed
              // turn on a live process leaves it pending. Process exits null the query first.
              if (input.status !== "failed" || liveQuery === null) {
                scheduledWakeupsByNativeThread.delete(nativeThreadId);
              }
              yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
              yield* clearNativeThreadTaskIdSet(
                wakeEligibleBackgroundTasksByNativeThread,
                nativeThreadId,
              );
              yield* clearNativeThreadTaskIdSet(
                opaqueBackgroundTaskReplayTombstonesByNativeThread,
                nativeThreadId,
              );
            }
          }
          const roster =
            nativeThreadId === null
              ? new Map<string, OrchestrationV2PendingBackgroundTask>()
              : rosterForNativeThread(
                  yield* Ref.get(pendingBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
          const awaitedTaskIds =
            nativeThreadId === null
              ? new Set<string>()
              : taskIdSetForNativeThread(
                  yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
          const owedWakeTasks =
            nativeThreadId === null ? [] : yield* owedWakeTasksForNativeThread(nativeThreadId);
          // A stopped turn that wrote to the transcript moved past the pinned head.
          const clearConversationHead =
            (input.status === "completed" || input.context.nativeMessageCursor !== null) &&
            input.context.input.providerThread.nativeConversationHeadRef !== null;
          const goal =
            nativeThreadId === null ? undefined : goalsByNativeThread.get(nativeThreadId);
          const goalChecked = goalCheckedTurns.delete(input.context.providerTurnId);
          const terminalReason = input.result?.terminal_reason;
          if (
            nativeThreadId !== null &&
            goal?.status === "active" &&
            goalChecked &&
            input.status === "completed" &&
            (terminalReason === undefined || terminalReason === "completed") &&
            roster.size === 0 &&
            !(
              liveQuery?.nativeThreadId === nativeThreadId &&
              (yield* liveProcessRunsBackgroundWork(liveQuery, { forGoalCheck: true }))
            )
          ) {
            goalsByNativeThread.set(nativeThreadId, {
              objective: goal.objective,
              status: "complete",
              ...(goal.checks === undefined ? {} : { checks: goal.checks }),
            });
          }
          const providerThread: OrchestrationV2ProviderThread = {
            ...input.context.input.providerThread,
            providerSessionId: session.id,
            ...(input.context.latestContextUsage === undefined
              ? {}
              : { contextUsage: input.context.latestContextUsage }),
            ...(clearConversationHead ? { nativeConversationHeadRef: null } : {}),
            ...(nativeThreadId !== null && goalsByNativeThread.has(nativeThreadId)
              ? { goal: goalsByNativeThread.get(nativeThreadId) ?? null }
              : {}),
            firstRunOrdinal:
              input.context.input.providerThread.firstRunOrdinal ?? input.context.input.runOrdinal,
            lastRunOrdinal: input.context.input.runOrdinal,
            pendingBackgroundTasks: [
              ...publishedPendingBackgroundTasks(nativeThreadId, roster, awaitedTaskIds),
              ...owedWakeTasks,
            ],
            status: input.status === "completed" ? "active" : "idle",
            updatedAt: input.completedAt,
          };
          yield* rememberProviderThread(providerThread);
          yield* emitProviderEvent({
            type: "provider_thread.updated" as const,
            driver: CLAUDE_PROVIDER,
            providerThread,
            pendingBackgroundWork: owedWakeTasks.length > 0,
          });
        }),
        emitProviderEvent(terminalEvent),
      ],
      { concurrency: 1 },
    );
    yield* Ref.update(activeTurn, (current) =>
      current?.providerTurnId === input.context.providerTurnId ? null : current,
    );
    if (input.status === "completed") {
      settledTurnByNativeThread.set(input.context.nativeThreadId, input.context);
    } else {
      settledTurnByNativeThread.delete(input.context.nativeThreadId);
    }
    yield* Ref.update(interruptedTurns, (current) => {
      const next = new Set(current);
      next.delete(input.context.providerTurnId);
      return next;
    });
  });

  const endSubagentsOfClosedQuery = Effect.fnUntraced(function* (input: {
    readonly closedQuery: ClaudeLiveQueryContext;
    readonly context: ActiveClaudeTurnContext;
    readonly subagents: Iterable<readonly [string, ActiveClaudeSubagent]>;
    readonly buffered: ReadonlyArray<SDKMessage> | undefined;
    readonly interrupted: boolean;
  }) {
    for (const [taskId, subagent] of input.subagents) {
      if (
        subagent.task.status !== "running" ||
        input.closedQuery.subagentsFromEarlierProcesses.has(subagent)
      )
        continue;
      const latestLifecycle = input.buffered?.findLast(
        (
          message,
        ): message is Extract<
          SDKMessage,
          { readonly subtype: "task_started" | "task_notification" }
        > =>
          message.type === "system" &&
          (message.subtype === "task_started" || message.subtype === "task_notification") &&
          message.task_id === taskId,
      );
      const completion =
        latestLifecycle?.subtype === "task_notification" ? latestLifecycle : undefined;
      yield* updateClaudeSubagentNode({
        context: input.context,
        taskId,
        status: completion
          ? claudeTaskOutcome(completion.status)
          : input.interrupted
            ? "cancelled"
            : "failed",
        ...(completion === undefined
          ? {}
          : { workflowFrame: completion, result: completion.summary }),
        processExited: true,
        onlyIfRunningInRun: subagent.task.runId,
      });
    }
  });

  // A query opened while this one was closing inherited the subagents it ran, so
  // nothing else ends them. Leave the live query's own turn, roster and subagents alone.
  const endSubagentsOfReplacedQuery = Effect.fnUntraced(function* (
    closedQuery: ClaudeLiveQueryContext,
  ) {
    const context = closedQuery.lastTurn;
    if (context === null) return;
    yield* endSubagentsOfClosedQuery({
      closedQuery,
      context,
      subagents: [...(yield* Ref.get(sessionSubagentsByTaskId))].filter(([, subagent]) =>
        closedQuery.handedOffSubagents.has(subagent),
      ),
      buffered: (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages,
      interrupted:
        closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId),
    });
  });

  const finalizeActiveTurnAfterQueryExit = Effect.fnUntraced(function* (
    closedQuery: ClaudeLiveQueryContext,
    cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
  ) {
    const current = yield* Ref.get(activeTurn);
    // A replacement query can reuse the native thread id; only this query's turn is ours.
    const context = closedQuery.lastTurn;
    if (context === null) return;
    const interrupted =
      closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
    // Finalization can yield to a replacement process; capture ownership and outcomes first.
    const subagents = yield* Ref.get(sessionSubagentsByTaskId);
    const buffered = (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages;
    if (current === context) {
      yield* finalizeActiveTurn({
        context,
        status: interrupted ? "interrupted" : "failed",
        completedAt: yield* DateTime.now,
        ...(interrupted
          ? {}
          : {
              failure: makeProviderFailure({
                cause: cause === undefined ? undefined : Cause.squash(cause),
                ...(cause === undefined ? {} : claudeProcessExitFailure(cause)),
                class: "transport_error",
              }),
            }),
      });
    } else {
      yield* resetBackgroundTaskStateForNativeThreadProcess(closedQuery.nativeThreadId, {
        exitedUnexpectedly: !interrupted,
      });
    }
    // Preserve buffered outcomes before Stop clears the wake buffer.
    yield* endSubagentsOfClosedQuery({
      closedQuery,
      context,
      subagents,
      buffered,
      interrupted,
    });
    yield* Ref.update(interruptedTurns, (current) => {
      const next = new Set(current);
      next.delete(context.providerTurnId);
      return next;
    });
    if (cause !== undefined) {
      yield* Effect.logWarning("orchestration-v2.claude-query-stream-failed", {
        providerSessionId: input.providerSessionId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        cause,
      });
    }
  });
  return {
    finalizeActiveTurnAfterQueryExit,
    endSubagentsOfReplacedQuery,
    absorbHeldResult,
    finalizeActiveTurn,
    markSteersAccepted,
    emitSteerStatus,
  } as const;
}

export type ClaudeTurnFinalization = ReturnType<typeof makeClaudeTurnFinalization>;
