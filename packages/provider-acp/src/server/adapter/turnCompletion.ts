import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  ThreadTokenUsageSnapshot,
  ThreadId,
} from "@prismux/core-contracts";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import { extractProposedPlanFromAssistantText } from "@prismux/provider-core/server/proposedPlanExtraction";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import type { AcpBackground } from "./background.ts";
import { isCompactCommand } from "./capabilities.ts";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpChildSessions } from "./nativeChildren.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpSubagents } from "./subagents.ts";
import type { AcpStreams } from "./textStreams.ts";
import type { AcpUsage } from "./tokenUsage.ts";
import type { AcpTools } from "./toolEvents.ts";
import { toolStatus } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import {
  type ActiveAcpTurn,
  acpSubagentStatusBlocksTurnSettlement,
  acpSubagentHasPendingBackgroundWork,
} from "./turnState.ts";
import {
  buildAcpProviderTurnTokenUsage,
  enrichAcpContextUsage,
  enrichAcpContextUsageFromTurnTokenUsage,
} from "./usageModel.ts";
import {
  acpPostSettleContinuationOfferEvidence,
  acpCompletedTurnShouldTerminalizeTool,
} from "./wakeEvidence.ts";

export function makeAcpTurnCompletion({
  services,
  sessionContext,
  sessionState,
  transport,
  background,
  runtimeState,
  planning,
  streams,
  subagents,
  childSessions,
  tools,
  usage,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
  readonly subagents: AcpSubagents;
  readonly childSessions: AcpChildSessions;
  readonly tools: AcpTools;
  readonly usage: AcpUsage;
}) {
  const terminalizeOpenRunOwnedItems = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    options: { readonly terminalizeSubagents: boolean },
  ) {
    for (const tool of context.tools.values()) {
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running" || status === "waiting") {
        yield* tools.emitTool(context, tool, "interrupted");
      }
    }
    if (!options.terminalizeSubagents) return;
    for (const subagent of context.subagents.values()) {
      yield* subagents.terminalizeSubagentTools(subagent);
      if (subagent.task.status !== "running" && subagent.task.status !== "pending") {
        continue;
      }
      yield* subagents.emitSubagent(context, {
        nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: "interrupted",
        childSessionId: subagent.childSessionId,
        result: subagent.task.result,
        suppressNormalTool: true,
      });
    }
  });

  const terminalizeOpenForegroundTools = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "completed" | "failed" = "completed",
    options?: { readonly unstartedOnly?: boolean },
  ) {
    for (const tool of context.tools.values()) {
      if (
        !acpCompletedTurnShouldTerminalizeTool(tool, {
          ...services.flavor,
          extractSubagentUpdate: sessionState.extractSubagentUpdate,
        })
      )
        continue;
      if (options?.unstartedOnly === true && tool.status !== "pending") continue;
      yield* tools.emitTool(context, tool, status);
    }
  });

  const terminalizeOpenTodoPlans = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    settledStatus: "completed" | "interrupted" | "failed" | "cancelled",
    now: DateTime.Utc,
  ) {
    const terminalStatus =
      settledStatus === "interrupted" || settledStatus === "cancelled"
        ? ("interrupted" as const)
        : settledStatus === "failed"
          ? ("failed" as const)
          : ("completed" as const);
    const seenPlanIds = new Set<OrchestrationV2PlanArtifact["id"]>();
    const planMaps = [context.plans, sessionState.plansBySessionId.get(context.nativeThreadId)];
    for (const planMap of planMaps) {
      if (planMap === undefined) continue;
      for (const planState of planMap.values()) {
        if (seenPlanIds.has(planState.id)) continue;
        seenPlanIds.add(planState.id);
        const latest = planState.latest;
        if (
          latest === null ||
          latest.kind !== "todo_list" ||
          latest.status !== "active" ||
          (planState.origin.runId !== context.input.runId &&
            planState.lastUpdatedRunId !== context.input.runId)
        ) {
          continue;
        }
        const allStepsCompleted =
          latest.steps.length > 0 && latest.steps.every((step) => step.status === "completed");
        if (allStepsCompleted) continue;

        const { origin } = planState;
        const nodeId = sessionContext.providerNodeId(origin.nativeItemId);
        const turnItemId = sessionContext.providerTurnItemId(origin.nativeItemId);
        const nativeItemRef = {
          driver: services.driver,
          nativeId: origin.nativeItemId,
          strength: "weak" as const,
        };
        const stalePlan: OrchestrationV2PlanArtifact = {
          ...latest,
          status: "stale",
        };
        planState.latest = stalePlan;
        yield* sessionState.emitProviderEvent({
          type: "node.updated",
          driver: services.driver,
          node: {
            id: nodeId,
            threadId: context.input.threadId,
            runId: origin.runId,
            parentNodeId: origin.rootNodeId,
            rootNodeId: origin.rootNodeId,
            kind: "todo_list",
            status: terminalStatus,
            countsForRun: false,
            providerThreadId: origin.providerThreadId,
            providerTurnId: origin.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: planState.startedAt,
            completedAt: now,
          },
        });
        yield* sessionState.emitProviderEvent({
          type: "plan.updated",
          driver: services.driver,
          plan: stalePlan,
        });
        yield* sessionState.emitProviderEvent({
          type: "turn_item.updated",
          driver: services.driver,
          turnItem: {
            id: turnItemId,
            threadId: context.input.threadId,
            runId: origin.runId,
            nodeId,
            providerThreadId: origin.providerThreadId,
            providerTurnId: origin.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal: origin.ordinal,
            status: terminalStatus,
            title: null,
            startedAt: planState.startedAt,
            completedAt: now,
            updatedAt: now,
            type: "todo_list" as const,
            planId: planState.id,
            steps: stalePlan.steps,
            ...(stalePlan.explanation === undefined ? {} : { explanation: stalePlan.explanation }),
          },
        });
      }
    }
  });

  /**
   * `cancelAfterPromptStarts`: waits until the agent started the prompt or the
   * bound passed since `session/prompt` (since Stop, if none was sent). False
   * when the prompt settled first, so there is nothing to cancel.
   */
  const promptStillRunsAfterHold = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    const hold = services.flavor.cancelAfterPromptStarts;
    if (hold === undefined) return true;
    if (yield* Deferred.isDone(context.promptStarted)) return true;
    yield* services.options.testHooks?.onCancelHeld?.() ?? Effect.void;
    const boundPassed = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const elapsed = now - (context.promptSentAt ?? now);
      yield* Effect.sleep(Duration.millis(Math.max(0, Duration.toMillis(hold.bound) - elapsed)));
    });
    return yield* Effect.raceFirst(
      Effect.raceFirst(Deferred.await(context.promptStarted), boundPassed).pipe(Effect.as(true)),
      Deferred.await(context.completed).pipe(Effect.as(false)),
    );
  });
  const quarantineStoppedRun = Effect.fnUntraced(function* () {
    yield* background.continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(background.continuationGeneration, (value) => value + 1);
        yield* Ref.set(background.stoppedRunQuarantine, true);
        yield* Ref.set(background.wakeBuffer, []);
        yield* Ref.set(background.wakeReports, background.noWakeReports);
        yield* Ref.set(background.continuationRequested, false);
        yield* Ref.set(background.runningBackgroundTaskIds, new Set());
        yield* Ref.set(background.detachedBackgroundCommands, new Map());
        yield* Ref.set(background.midTurnUnreportedCompletedTaskIds, new Set());
        yield* Ref.set(background.carryoverSubagents, null);
        yield* Ref.set(background.lastTurnRoute, null);
      }),
    );
  });

  // Re-applying the thread's mode would undo a deliberate exit, such as leaving plan mode once
  // the plan was approved. Report it instead, so picking the old mode again is a real change.
  const reportAgentModeChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
    const selection = yield* Ref.get(sessionState.activeSelection);
    if (selection === null || selection.options === undefined) return;
    const configured = yield* Ref.get(sessionState.configuredModes);
    const live = yield* runtimeState.readModes;
    const changes: Array<{ id: string; from: string; to: string }> = [];
    const options = selection.options.map((option) => {
      const value = live.get(option.id);
      if (
        value === undefined ||
        typeof option.value !== "string" ||
        value === configured.get(option.id) ||
        value === option.value
      ) {
        return option;
      }
      changes.push({ id: option.id, from: option.value, to: value });
      return { ...option, value };
    });
    if (changes.length === 0) return;
    yield* Ref.set(sessionState.activeSelection, { ...selection, options });
    yield* Ref.set(sessionState.configuredModes, live);
    yield* sessionState.emitProviderEvent({
      type: "thread_model_selection.updated",
      driver: services.driver,
      threadId,
      instanceId: selection.instanceId,
      changes,
    });
  });

  const finalizeTurn = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "completed" | "interrupted" | "failed" | "cancelled",
    failure?: OrchestrationV2ProviderFailure,
    options?: {
      readonly childTurnsContinue?: boolean;
      readonly threadDisposition?: "reusable" | "broken";
    },
  ): Effect.fn.Return<void> {
    if (context.finalized) return;
    const settledStatus = context.interrupted ? "interrupted" : status;
    const threadDisposition = options?.threadDisposition ?? "reusable";
    context.finalizedStatus = settledStatus;
    context.finalized = true;
    const watchdog = context.inactivityWatchdog;
    context.inactivityWatchdog = undefined;
    if (watchdog !== undefined) {
      yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
    }
    const liveWatcher = context.liveStatusWatcher;
    context.liveStatusWatcher = undefined;
    if (liveWatcher !== undefined) {
      yield* Fiber.interrupt(liveWatcher).pipe(Effect.forkDetach, Effect.asVoid);
    }
    const directStopQuarantine = yield* Ref.get(background.stoppedRunQuarantine);
    if (services.flavor.subagentsIdleOnTurnCompletion === true) {
      for (const subagent of context.subagents.values()) {
        if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) continue;
        yield* subagents.emitSubagent(context, {
          nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
          prompt: subagent.task.prompt,
          title: subagent.task.title,
          model: subagent.task.model,
          status: settledStatus === "completed" ? "idle" : settledStatus,
          childSessionId: subagent.childSessionId,
          result: null,
        });
      }
    }
    if (settledStatus === "completed") {
      yield* terminalizeOpenForegroundTools(context);
    } else if (settledStatus === "interrupted") {
      yield* terminalizeOpenRunOwnedItems(context, {
        terminalizeSubagents: directStopQuarantine,
      });
    }
    yield* streams.closeTextStreams(context);
    if (settledStatus === "completed" && context.input.runtimePolicy.interactionMode === "plan") {
      const existingProposed = yield* Ref.get(planning.lastCapturedProposedPlan);
      if (existingProposed === null || existingProposed.nativeTurnId !== context.nativeTurnId) {
        const combinedAssistantText = context.completedAssistantTexts.join("\n\n").trim();
        const extractedPlan = extractProposedPlanFromAssistantText(combinedAssistantText);
        if (extractedPlan !== null) {
          yield* planning.captureProposedPlan({ planMarkdown: extractedPlan });
        }
      }
    }
    // Ingestion may stop at turn.terminal, before a delayed flush would run.
    yield* streams.textEmissionPermit.withPermit(
      Effect.forEach(context.subagents.values(), subagents.flushPendingSubagentAssistant, {
        discard: true,
      }),
    );
    if (settledStatus !== "failed") {
      yield* planning.emitProviderRetry(context, settledStatus);
    }
    if (
      sessionState.compactsContext &&
      isCompactCommand(context.input.message) &&
      settledStatus === "completed"
    ) {
      yield* sessionState.markSessionCompacted(context.nativeThreadId);
    }
    const now = yield* DateTime.now;
    yield* terminalizeOpenTodoPlans(context, settledStatus, now);
    const compactedWithoutMarker =
      sessionState.compactsContext &&
      isCompactCommand(context.input.message) &&
      settledStatus === "completed" &&
      !context.tools.keys().some((id) => id.startsWith("acp-compaction:"));
    if (compactedWithoutMarker) {
      context.contextUsage = null;
      yield* Ref.update(sessionState.contextUsageBySessionId, (current) => {
        const updated = new Map(current);
        updated.delete(context.nativeThreadId);
        return updated;
      });
      const nativeItemId = `${context.nativeTurnId}:compaction`;
      yield* sessionState.emitProviderEvent({
        type: "turn_item.updated",
        driver: services.driver,
        turnItem: {
          id: services.idAllocator.derive.turnItemFromProviderItem({
            driver: services.driver,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: { driver: services.driver, nativeId: nativeItemId, strength: "weak" },
          parentItemId: null,
          ordinal: yield* planning.resolveItemOrdinal(context, nativeItemId),
          type: "compaction",
          driver: services.driver,
          status: "completed",
          title: "Context compacted",
          startedAt: context.startedAt,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
    const compactedThisTurn =
      context.compactedThisTurn ||
      compactedWithoutMarker ||
      (sessionState.compactsContext &&
        isCompactCommand(context.input.message) &&
        settledStatus === "completed") ||
      context.tools.keys().some((id) => id.startsWith("acp-compaction:"));
    if (compactedThisTurn) {
      context.compactedThisTurn = true;
      context.contextUsage = null;
      context.liveTokenUsage = undefined;
      yield* Ref.update(sessionState.contextUsageBySessionId, (current) => {
        const updated = new Map(current);
        updated.delete(context.nativeThreadId);
        return updated;
      });
    }
    yield* reportAgentModeChanges(context.input.threadId);
    if (context.turnUsageWatcher !== undefined) {
      const finalSample = yield* context.turnUsageWatcher
        .collectFinal()
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (finalSample !== undefined) {
        context.observedTurnUsage = finalSample;
        if (finalSample.contextInjections !== undefined) {
          yield* usage.emitContextInjections(context, finalSample.contextInjections);
        }
        // On a compaction turn, preserve observedTurnUsage for turn billing/analytics,
        // but do NOT let the summarization call's pre-compaction context resurrect live contextUsage.
        if (!compactedThisTurn) {
          const finalLiveTokenUsage = buildAcpProviderTurnTokenUsage({
            contextUsage: context.contextUsage,
            sample: finalSample,
            updatedAt: DateTime.formatIso(now),
            preferSampleContextUsed: true,
          });
          if (finalLiveTokenUsage !== undefined) {
            context.liveTokenUsage = finalLiveTokenUsage;
            const hasStepContextUsed =
              finalSample.liveTokenUsage?.contextUsedTokens !== undefined &&
              finalSample.liveTokenUsage.contextUsedTokens > 0;
            const baseContextUsage: ThreadTokenUsageSnapshot | null =
              context.contextUsage ??
              (finalLiveTokenUsage.usedTokens > 0
                ? {
                    usedTokens: finalLiveTokenUsage.usedTokens,
                    ...(finalLiveTokenUsage.maxTokens == null
                      ? {}
                      : { maxTokens: finalLiveTokenUsage.maxTokens }),
                  }
                : null);
            if (baseContextUsage !== null) {
              const enrichedContextUsage = enrichAcpContextUsage(
                baseContextUsage,
                finalLiveTokenUsage,
                { updateUsedTokens: hasStepContextUsed },
              );
              context.contextUsage = enrichedContextUsage;
              yield* Ref.update(sessionState.contextUsageBySessionId, (current) =>
                new Map(current).set(context.nativeThreadId, enrichedContextUsage),
              );
            }
          }
        }
      }
      yield* usage.pollWatcherContextInjections(context);
    }
    if (services.flavor.readNativeSubagentUsage !== undefined) {
      const nativeSubagentUsage = yield* services.flavor
        .readNativeSubagentUsage({
          sessionId: context.nativeThreadId,
          nativeTaskIds: [...context.subagents.keys()],
        })
        .pipe(Effect.catchCause(() => Effect.undefined));
      if (nativeSubagentUsage !== undefined) {
        context.nativeSubagentUsage = nativeSubagentUsage;
      }
    }
    if (context.turnUsageWatcher === undefined) {
      const settleMs = DateTime.toEpochMillis(now);
      const promptOut = context.promptUsage?.outputTokens ?? 0;
      if (!context.hadToolCalls && promptOut > 0) {
        context.stepTiming.completeStep(promptOut, settleMs);
      } else {
        // Multi-step ACP turns without per-step usage splits must never feed aggregate
        // outputTokens into the final step's decodeMs; preserve step-averaged TTFT & pure modelDurationMs.
        context.stepTiming.finishActiveStep(settleMs);
      }
    }
    const turn = usage.providerTurnPayload(context, settledStatus, now);
    if (!compactedThisTurn) {
      const enrichedFromTurn = enrichAcpContextUsageFromTurnTokenUsage(
        context.contextUsage,
        turn.turnTokenUsage,
        { defaultZeroCacheWhenMissing: services.flavor.geminiPromptUsage === true },
      );
      if (enrichedFromTurn !== null) {
        context.contextUsage = enrichedFromTurn;
        yield* Ref.update(sessionState.contextUsageBySessionId, (current) =>
          new Map(current).set(context.nativeThreadId, enrichedFromTurn),
        );
      }
    }
    yield* Ref.update(transport.providerTurns, (current) => {
      const updated = new Map(current);
      updated.set(String(turn.id), turn);
      return updated;
    });
    yield* sessionState.emitProviderEvent({
      type: "provider_turn.updated",
      driver: services.driver,
      threadId: context.input.threadId,
      providerTurn: turn,
    });
    const updatedProviderThread: OrchestrationV2ProviderThread = {
      ...context.input.providerThread,
      providerSessionId: sessionContext.input.providerSessionId,
      status: threadDisposition === "broken" ? "error" : "active",
      lastRunOrdinal: context.input.runOrdinal,
      firstRunOrdinal: context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
      contextUsage: context.contextUsage,
      nativeMetadata: context.nativeMetadata,
      updatedAt: now,
    };
    yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
      new Map(current).set(context.nativeThreadId, updatedProviderThread),
    );
    yield* sessionState.emitProviderEvent({
      type: "provider_thread.updated",
      driver: services.driver,
      providerThread: updatedProviderThread,
    });
    const rootSessionId = yield* Ref.get(sessionState.activeSessionId);
    const childTurnsContinue =
      settledStatus === "failed" &&
      (options?.childTurnsContinue === true ||
        (sessionState.followsAgentWorkState &&
          rootSessionId !== null &&
          childSessions.hasWorkingDescendant(rootSessionId)));
    yield* sessionState.emitProviderEvent(
      settledStatus === "failed"
        ? {
            type: "turn.terminal",
            driver: services.driver,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: context.input.runOrdinal,
            failureItemOrdinal: yield* planning.resolveItemOrdinal(
              context,
              `terminal-failure:${context.providerTurnId}`,
            ),
            status: settledStatus,
            ...(childTurnsContinue ? { childTurnsContinue: true } : {}),
            failure: failure ?? makeProviderFailure({ class: "provider_error" }),
            ...(context.providerRetry === undefined
              ? {}
              : {
                  retry: context.providerRetry.retry,
                  retryStartedAt: context.providerRetry.startedAt,
                }),
            threadDisposition,
          }
        : {
            type: "turn.terminal",
            driver: services.driver,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            runOrdinal: context.input.runOrdinal,
            status: settledStatus,
            failure: null,
            threadDisposition,
          },
    );
    const subagentsRequiringCarryover = [...context.subagents.values()].filter(
      acpSubagentHasPendingBackgroundWork,
    );
    if (subagentsRequiringCarryover.length > 0 && !directStopQuarantine) {
      const sessionId = yield* Ref.get(sessionState.activeSessionId);
      if (sessionId !== null) {
        yield* Ref.set(background.carryoverSubagents, {
          sessionId,
          projectsLateTerminals: settledStatus === "completed" || childTurnsContinue,
          subagents: subagentsRequiringCarryover,
        });
      }
    }
    yield* Ref.set(sessionState.activeTurn, null);
    if (settledStatus === "completed" && !directStopQuarantine) {
      yield* background.detachBackgroundCommands(context);
    }
    sessionState.steerInjections.clear();
    if (
      sessionState.postSettleContinuationEnabled &&
      settledStatus === "completed" &&
      !directStopQuarantine &&
      (yield* Ref.get(background.runningBackgroundTaskIds)).size === 0 &&
      (yield* Ref.get(background.wakeBuffer)).some((notification) =>
        acpPostSettleContinuationOfferEvidence(notification, services.flavor),
      )
    ) {
      const sessionId = yield* Ref.get(sessionState.activeSessionId);
      if (sessionId !== null) {
        yield* background.offerContinuationRun(sessionId);
      }
    }
    if (settledStatus !== "completed") {
      yield* Ref.set(background.midTurnUnreportedCompletedTaskIds, new Set());
    }
    yield* Deferred.succeed(context.completed, undefined).pipe(Effect.ignore);
  });
  return {
    terminalizeOpenForegroundTools,
    promptStillRunsAfterHold,
    quarantineStoppedRun,
    finalizeTurn,
  };
}
export type AcpTurnCompletion = ReturnType<typeof makeAcpTurnCompletion>;
