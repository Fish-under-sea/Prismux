import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { resolveEmbeddedTerminalContent } from "../clientTerminals.ts";
import {
  acpContentBlockDisplayText,
  embeddedTerminalIdsFromSessionUpdate,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
} from "../runtimeModel.ts";
import type { AcpBackground } from "./background.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import { isCompactCommand } from "./capabilities.ts";
import type { AcpDeferredChildren } from "./carryover.ts";
import type { AcpHistory } from "./history.ts";
import type { AcpChildSessions } from "./nativeChildren.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpPostSettleEvents } from "./postSettleEvents.ts";
import type { AcpRequestAdmission } from "./requestAdmission.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpSubagents } from "./subagents.ts";
import type { AcpTerminal } from "./terminalEnvironment.ts";
import type { AcpStreams } from "./textStreams.ts";
import type { AcpUsage } from "./tokenUsage.ts";
import type { AcpTools } from "./toolEvents.ts";
import { appendToolContentText, textFromUnknown, toolStatus } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { AcpTurnCompletion } from "./turnCompletion.ts";
import { acpSubagentStatusIsTerminal } from "./turnState.ts";
import {
  type AcpTurnLiveTokenUsage,
  extractAcpUsageUpdateCounters,
  buildAcpProviderTurnTokenUsage,
  enrichAcpContextUsage,
  mergeAcpContextUsageCounters,
} from "./usageModel.ts";
import {
  acpRootSessionUpdateIngestsOutput,
  acpIsProviderContinuationMessage,
  acpCarryoverTerminalShouldClearContinuation,
} from "./wakeEvidence.ts";

export function makeAcpSessionEvents({
  services,
  terminal,
  sessionState,
  transport,
  background,
  runtimeState,
  planning,
  streams,
  subagents,
  childSessions,
  backgroundSettlement,
  history,
  tools,
  usage,
  postSettleEvents,
  deferredChildren,
  turnCompletion,
  requestAdmission,
}: {
  readonly services: AcpServices;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
  readonly subagents: AcpSubagents;
  readonly childSessions: AcpChildSessions;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly history: AcpHistory;
  readonly tools: AcpTools;
  readonly usage: AcpUsage;
  readonly postSettleEvents: AcpPostSettleEvents;
  readonly deferredChildren: AcpDeferredChildren;
  readonly turnCompletion: AcpTurnCompletion;
  readonly requestAdmission: AcpRequestAdmission;
}) {
  const handleSessionUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const context = yield* Ref.get(sessionState.activeTurn);
    const update = notification.update;
    if (
      sessionState.followsAgentWorkState &&
      services.flavor.extractSubagentSessionEvent !== undefined &&
      notification.sessionId !== (yield* Ref.get(sessionState.activeSessionId)) &&
      (yield* Ref.get(background.stoppedRunQuarantine))
    )
      return;
    if (yield* tools.projectAgentTerminalUpdate(notification, context)) return;
    if (yield* postSettleEvents.projectDetachedBackgroundCommand(notification, context)) return;
    if (
      context !== null &&
      context.nativeThreadId === notification.sessionId &&
      !context.finalized &&
      context.turnUsageWatcher?.readContextInjections !== undefined &&
      (update.sessionUpdate === "usage_update" || acpRootSessionUpdateIngestsOutput(notification))
    ) {
      yield* usage.pollWatcherContextInjections(context);
    }
    if (services.flavor.replyEndsWithUsageUpdate === true) {
      if (context === null) {
        // A reply can end before its continuation run starts; replay its end with its output.
        if (
          update.sessionUpdate === "usage_update" &&
          (yield* Ref.get(background.wakeBuffer)).length > 0
        ) {
          yield* Ref.update(background.wakeBuffer, (current) => [...current, notification]);
        }
      } else if (context.nativeThreadId === notification.sessionId) {
        if (update.sessionUpdate === "usage_update") {
          context.replyOpen = false;
          if (context.promptSettled) yield* backgroundSettlement.idleReportedSubagents(context);
          yield* backgroundSettlement.rearmDeferredFinalize(context);
        } else if (acpRootSessionUpdateIngestsOutput(notification)) {
          context.replyOpen = true;
        }
      }
    }
    if (update.sessionUpdate === "usage_update" || update.sessionUpdate === "session_info_update") {
      const stateEvent = parseSessionUpdateEvent(notification).events.find(
        (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
      );
      if (stateEvent === undefined) return;
      if (stateEvent._tag === "UsageUpdated") {
        const previousContextUsage =
          (yield* Ref.get(sessionState.contextUsageBySessionId)).get(notification.sessionId) ??
          (context?.nativeThreadId === notification.sessionId ? context.contextUsage : null);
        if (
          context !== null &&
          context.nativeThreadId === notification.sessionId &&
          (context.compactedThisTurn || isCompactCommand(context.input.message))
        ) {
          return;
        }
        let effectiveContextUsage = mergeAcpContextUsageCounters(
          stateEvent.usage,
          previousContextUsage,
        );
        const usageUpdateCounters = extractAcpUsageUpdateCounters(
          update,
          services.flavor.geminiPromptUsage === true,
        );
        if (
          context !== null &&
          !context.finalized &&
          notification.sessionId !== context.nativeThreadId &&
          usageUpdateCounters !== undefined
        ) {
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          const childLiveUsage = buildAcpProviderTurnTokenUsage({
            contextUsage: stateEvent.usage,
            sample: { liveTokenUsage: usageUpdateCounters },
            updatedAt,
          });
          if (childLiveUsage !== undefined) {
            effectiveContextUsage = enrichAcpContextUsage(stateEvent.usage, childLiveUsage);
          }
          const previousChild = context.subagentUsageByKey.get(notification.sessionId);
          context.subagentUsageByKey.set(notification.sessionId, {
            inputTokens: Math.max(
              previousChild?.inputTokens ?? 0,
              usageUpdateCounters.inputTokens ?? 0,
            ),
            outputTokens: Math.max(
              previousChild?.outputTokens ?? 0,
              usageUpdateCounters.outputTokens ?? 0,
            ),
          });
        } else if (
          context !== null &&
          context.nativeThreadId === notification.sessionId &&
          !context.finalized &&
          context.turnUsageWatcher === undefined &&
          usageUpdateCounters !== undefined
        ) {
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          const previousLive = context.liveTokenUsage;
          const trackerSummary = context.stepTiming.summarize();
          const mergedCounters: AcpTurnLiveTokenUsage = {
            ...usageUpdateCounters,
            // Preserve positive cache counters observed earlier in the same turn when a
            // subsequent streaming `usage_update` frame omits cache fields (prevents 0% flash).
            ...(usageUpdateCounters.cachedInputTokens === undefined &&
            previousLive?.cachedInputTokens !== undefined &&
            previousLive.cachedInputTokens > 0
              ? {
                  cachedInputTokens: Math.min(
                    previousLive.cachedInputTokens,
                    usageUpdateCounters.inputTokens ?? previousLive.cachedInputTokens,
                  ),
                }
              : {}),
            ...(usageUpdateCounters.cacheCreationTokens === undefined &&
            previousLive?.cacheCreationTokens !== undefined &&
            previousLive.cacheCreationTokens > 0
              ? { cacheCreationTokens: previousLive.cacheCreationTokens }
              : {}),
            ...(trackerSummary.ttftMs !== undefined ? { ttftMs: trackerSummary.ttftMs } : {}),
            ...(trackerSummary.decodeMs !== undefined ? { decodeMs: trackerSummary.decodeMs } : {}),
            ...(trackerSummary.decodedOutputTokens !== undefined
              ? { decodedOutputTokens: trackerSummary.decodedOutputTokens }
              : {}),
            ...(trackerSummary.modelDurationMs !== undefined
              ? { durationMs: trackerSummary.modelDurationMs }
              : {}),
          };
          const rootLiveUsage = buildAcpProviderTurnTokenUsage({
            contextUsage: stateEvent.usage,
            sample: { liveTokenUsage: mergedCounters },
            updatedAt,
          });
          if (rootLiveUsage !== undefined) {
            context.liveTokenUsage = rootLiveUsage;
            effectiveContextUsage = enrichAcpContextUsage(stateEvent.usage, rootLiveUsage);
            const liveTurn: OrchestrationV2ProviderTurn = {
              id: context.providerTurnId,
              providerThreadId: context.input.providerThread.id,
              nodeId: context.input.rootNodeId,
              runAttemptId: context.input.attemptId,
              nativeTurnRef:
                context.nativePromptId === undefined
                  ? { driver: services.driver, nativeId: context.nativeTurnId, strength: "weak" }
                  : {
                      driver: services.driver,
                      nativeId: context.nativePromptId,
                      strength: "strong",
                    },
              ordinal: context.input.providerTurnOrdinal,
              status: "running",
              startedAt: context.startedAt,
              completedAt: null,
              tokenUsage: rootLiveUsage,
            };
            yield* Ref.update(transport.providerTurns, (current) => {
              const updated = new Map(current);
              updated.set(String(liveTurn.id), liveTurn);
              return updated;
            });
            yield* sessionState.emitProviderEvent({
              type: "provider_turn.updated",
              driver: services.driver,
              threadId: context.input.threadId,
              providerTurn: liveTurn,
            });
          }
        }
        if (
          context !== null &&
          context.nativeThreadId === notification.sessionId &&
          !context.finalized &&
          context.turnUsageWatcher !== undefined
        ) {
          const sample = yield* context.turnUsageWatcher
            .sampleLive()
            .pipe(Effect.catchCause(() => Effect.undefined));
          if (sample !== undefined) {
            context.observedTurnUsage = sample;
          }
          const effectiveSample = sample ?? context.observedTurnUsage;
          if (effectiveSample !== undefined) {
            const updatedAt = DateTime.formatIso(yield* DateTime.now);
            const liveTokenUsage = buildAcpProviderTurnTokenUsage({
              contextUsage: stateEvent.usage,
              sample: effectiveSample,
              updatedAt,
              preferSampleContextUsed: true,
            });
            if (liveTokenUsage !== undefined) {
              context.liveTokenUsage = liveTokenUsage;
              const hasStepContextUsed =
                effectiveSample.liveTokenUsage?.contextUsedTokens !== undefined &&
                effectiveSample.liveTokenUsage.contextUsedTokens > 0;
              effectiveContextUsage = enrichAcpContextUsage(stateEvent.usage, liveTokenUsage, {
                updateUsedTokens: hasStepContextUsed,
              });
              const reportedModel =
                effectiveSample.models?.at(-1) ?? effectiveSample.usage?.models?.at(-1);
              context.lastEmittedWatcherUsageFingerprint = usage.watcherUsageFingerprint(
                liveTokenUsage,
                reportedModel,
              );
              const liveTurn: OrchestrationV2ProviderTurn = {
                id: context.providerTurnId,
                providerThreadId: context.input.providerThread.id,
                nodeId: context.input.rootNodeId,
                runAttemptId: context.input.attemptId,
                nativeTurnRef:
                  context.nativePromptId === undefined
                    ? { driver: services.driver, nativeId: context.nativeTurnId, strength: "weak" }
                    : {
                        driver: services.driver,
                        nativeId: context.nativePromptId,
                        strength: "strong",
                      },
                ordinal: context.input.providerTurnOrdinal,
                status: "running",
                startedAt: context.startedAt,
                completedAt: null,
                tokenUsage: liveTokenUsage,
                ...(reportedModel ? { model: reportedModel } : {}),
              };
              yield* Ref.update(transport.providerTurns, (current) => {
                const updated = new Map(current);
                updated.set(String(liveTurn.id), liveTurn);
                return updated;
              });
              yield* sessionState.emitProviderEvent({
                type: "provider_turn.updated",
                driver: services.driver,
                threadId: context.input.threadId,
                providerTurn: liveTurn,
              });
            }
          }
        }
        yield* Ref.update(sessionState.contextUsageBySessionId, (current) =>
          new Map(current).set(notification.sessionId, effectiveContextUsage),
        );
        if (context?.nativeThreadId === notification.sessionId) {
          context.contextUsage = effectiveContextUsage;
        }
      } else {
        const metadata = yield* Ref.modify(sessionState.nativeMetadataBySessionId, (current) => {
          const merged = {
            ...current.get(notification.sessionId),
            ...stateEvent.metadata,
          };
          return [merged, new Map(current).set(notification.sessionId, merged)] as const;
        });
        if (context?.nativeThreadId === notification.sessionId) {
          context.nativeMetadata = metadata;
        }
      }
      const knownProviderThread = (yield* Ref.get(
        sessionState.providerThreadByNativeSessionId,
      )).get(notification.sessionId);
      if (knownProviderThread !== undefined) {
        const now = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread = {
          ...knownProviderThread,
          // The settled turn's snapshot is still cached as active; no turn runs now.
          ...(context === null && knownProviderThread.status === "active"
            ? { status: "idle" as const }
            : {}),
          contextUsage:
            (yield* Ref.get(sessionState.contextUsageBySessionId)).get(notification.sessionId) ??
            knownProviderThread.contextUsage ??
            null,
          nativeMetadata:
            (yield* Ref.get(sessionState.nativeMetadataBySessionId)).get(notification.sessionId) ??
            knownProviderThread.nativeMetadata ??
            null,
          updatedAt: now,
        };
        yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
          new Map(current).set(notification.sessionId, providerThread),
        );
        yield* sessionState.emitProviderEvent({
          type: "provider_thread.updated",
          driver: services.driver,
          providerThread,
          // Agents like Kimi report usage after the prompt settles, when no run receives it.
          ...(context === null ? { sessionScoped: true } : {}),
        });
      }
      return;
    }
    if (yield* childSessions.followNativeChild(notification, context)) return;
    if (
      sessionState.followsAgentWorkState &&
      !(yield* Ref.get(background.stoppedRunQuarantine)) &&
      notification.sessionId === (yield* Ref.get(sessionState.activeSessionId))
    ) {
      if (update.sessionUpdate === "state_update") sessionState.agentWork = update;
      if (
        update.sessionUpdate === "user_message" ||
        update.sessionUpdate === "user_message_chunk"
      ) {
        sessionState.agentWork = { sessionUpdate: "state_update", state: "running" };
        if (context !== null) {
          context.workAccepted = true;
          if (!context.finalized) return;
        }
      }
      if (context !== null && update.sessionUpdate === "state_update" && update.state === "idle") {
        yield* requestAdmission.settleIdleWork(context);
      } else if (
        context === null &&
        !(yield* Ref.get(background.stoppedRunQuarantine)) &&
        (acpRootSessionUpdateIngestsOutput(notification) ||
          update.sessionUpdate === "user_message" ||
          update.sessionUpdate === "user_message_chunk" ||
          (update.sessionUpdate === "state_update" && update.state === "running"))
      ) {
        yield* Ref.update(background.wakeBuffer, (current) => [...current, notification]);
        yield* background.offerContinuationRun(notification.sessionId);
        return;
      }
    }
    if (
      context?.finalized === true &&
      (yield* deferredChildren.applyFinalizedActiveTurnSubagentTerminal(context, notification))
    ) {
      return;
    }
    if (
      context !== null &&
      context.finalized &&
      (yield* Ref.get(background.handledBackgroundTaskIdsInActiveTurn)).size > 0 &&
      (yield* Ref.get(background.midTurnUnreportedCompletedTaskIds)).size === 0 &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk")
    ) {
      yield* Ref.set(background.suppressPostSettleMonitorPrompt, true);
      return;
    }
    if (
      context !== null &&
      (yield* Ref.get(background.suppressPostSettleMonitorPrompt)) &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk")
    ) {
      return;
    }
    if (
      context?.finalized === true &&
      update.sessionUpdate === "user_message_chunk" &&
      update.content.type === "text"
    ) {
      const mutations = services.flavor.extractBackgroundToolMutation?.(update.content.text) ?? [];
      for (const mutation of mutations) {
        yield* postSettleEvents.applyLateBackgroundMutation(notification.sessionId, mutation);
      }
      return;
    }
    if (context === null) {
      if (yield* Ref.get(background.stoppedRunQuarantine)) {
        return;
      }
      const bufferOutcome = yield* postSettleEvents.bufferPostSettleWake(notification);
      // Completed roots retain subscribers and can project terminals now; interrupted roots may lack runId ownership.
      const carryover = yield* Ref.get(background.carryoverSubagents);
      const rootTerminalCanStillProject =
        carryover !== null &&
        carryover.sessionId === (yield* Ref.get(sessionState.activeSessionId)) &&
        carryover.projectsLateTerminals;
      const projectCarryover = rootTerminalCanStillProject;
      let carryoverTerminalized = false;
      if (
        services.flavor.extractSubagentUpdate !== undefined &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ) {
        for (const event of parseSessionUpdateEvent(notification).events) {
          if (event._tag !== "ToolCallUpdated") continue;
          const toolCall = services.flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          const subagentUpdate = sessionState.extractSubagentUpdate(toolCall);
          if (subagentUpdate === undefined) continue;
          if (!acpSubagentStatusIsTerminal(subagentUpdate.status)) {
            continue;
          }
          if (
            yield* deferredChildren.updateCarryoverSubagentStatus(
              subagentUpdate.nativeTaskId,
              subagentUpdate.status,
              subagentUpdate.result,
              { project: projectCarryover },
            )
          ) {
            carryoverTerminalized = true;
          }
          if (
            subagentUpdate.childSessionId !== null &&
            (yield* deferredChildren.updateCarryoverSubagentStatus(
              subagentUpdate.childSessionId,
              subagentUpdate.status,
              subagentUpdate.result,
              { project: projectCarryover },
            ))
          ) {
            carryoverTerminalized = true;
          }
        }
      }
      if (
        update.sessionUpdate === "user_message_chunk" &&
        update.content.type === "text" &&
        services.flavor.extractSubagentEndNotice !== undefined
      ) {
        const notice = services.flavor.extractSubagentEndNotice(update.content.text);
        if (
          notice !== undefined &&
          (yield* deferredChildren.updateCarryoverSubagentStatus(
            notice.childSessionId,
            notice.status,
            undefined,
            {
              project: projectCarryover,
            },
          ))
        ) {
          carryoverTerminalized = true;
        }
      }
      const continuationOffered = bufferOutcome.offerContinuation
        ? yield* background.offerContinuationRun(notification.sessionId)
        : false;
      const wakeOutcome = { ...bufferOutcome, continuationOffered };
      if (carryoverTerminalized && !wakeOutcome.buffered) {
        if (
          acpCarryoverTerminalShouldClearContinuation({
            continuationOffered: wakeOutcome.continuationOffered,
            wakeBufferLength: (yield* Ref.get(background.wakeBuffer)).length,
          })
        ) {
          yield* Ref.set(background.continuationRequested, false);
        }
        return;
      }
      if (wakeOutcome.stopProcessing) {
        return;
      }
      yield* postSettleEvents.recordLoadedHistory(notification, true);
      return;
    }
    if (context.finalized) return;
    const rootSessionId = yield* Ref.get(sessionState.activeSessionId);
    if (notification.sessionId !== rootSessionId) {
      if (context.finalized) return;
      if (services.flavor.extractSubagentUpdate === undefined) return;
      const subagent = context.subagentsBySessionId.get(notification.sessionId);
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (subagent === undefined) return;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        for (const event of parseSessionUpdateEvent(notification).events) {
          if (event._tag !== "ToolCallUpdated") continue;
          const toolCall = services.flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          const subagentUpdate = sessionState.extractSubagentUpdate(toolCall);
          if (subagentUpdate !== undefined) {
            if (
              subagentUpdate.nativeTaskId === nativeTaskId ||
              subagentUpdate.childSessionId === notification.sessionId
            ) {
              yield* subagents.emitSubagent(context, subagentUpdate);
            }
            continue;
          }
          yield* subagents.projectSubagentTool(
            subagent,
            notification.sessionId,
            toolCall,
            undefined,
            context,
          );
        }
        return;
      }
      if (update.sessionUpdate === "tool_call_content_chunk") {
        if (subagent !== undefined)
          yield* subagents.projectSubagentTool(
            subagent,
            notification.sessionId,
            update,
            undefined,
            context,
          );
        return;
      }
      const isDisplayableAssistantUpdate =
        (update.sessionUpdate === "agent_message_chunk" &&
          acpContentBlockDisplayText(update.content) !== undefined) ||
        (update.sessionUpdate === "agent_message" && update.content !== undefined);
      if (!isDisplayableAssistantUpdate) {
        return;
      }
      if (subagent !== undefined) {
        yield* subagents.projectSubagentNotification(subagent, notification, context);
        return;
      }
      const buffered = context.pendingSubagentNotifications.get(notification.sessionId) ?? [];
      buffered.push(notification);
      context.pendingSubagentNotifications.set(notification.sessionId, buffered);
      return;
    }
    // The activeSessionId yield may let idle/prompt settlement finalize this context.
    if (context.finalized) return;
    if (
      context.promptSettled &&
      !acpIsProviderContinuationMessage(context.input.message) &&
      services.flavor.isProviderWakeNotification?.(notification) === true
    ) {
      if (backgroundSettlement.hasDeferredBackgroundWork(context)) {
        yield* Ref.update(background.wakeBuffer, (current) => [...current, notification]);
        return;
      }
      yield* turnCompletion.finalizeTurn(context, context.promptSettledStatus ?? "completed");
      const wake = yield* postSettleEvents.bufferPostSettleWake(notification);
      if (wake.offerContinuation) {
        yield* background.offerContinuationRun(notification.sessionId);
      }
      return;
    }
    if (
      update.sessionUpdate !== "tool_call_update" &&
      update.sessionUpdate !== "plan" &&
      update.sessionUpdate !== "plan_update" &&
      update.sessionUpdate !== "plan_removed" &&
      acpRootSessionUpdateIngestsOutput(notification)
    ) {
      yield* planning.emitProviderRetry(context, "completed");
    }
    if (
      context.outgoingPrompt !== undefined &&
      (update.sessionUpdate === "user_message" || update.sessionUpdate === "user_message_chunk")
    ) {
      // ACP v2 prompt acknowledgments lack a messageId; correlate one full echo by content.
      if (
        context.consumedPromptMessageId === undefined &&
        update.sessionUpdate === "user_message" &&
        Equal.equals(update.content, context.outgoingPrompt)
      ) {
        context.consumedPromptMessageId = update.messageId;
      }
      if (
        context.consumedPromptMessageId !== undefined &&
        context.consumedPromptMessageId === update.messageId
      )
        return;
    }
    switch (update.sessionUpdate) {
      case "state_update": {
        const toolCallId = `${context.nativeTurnId}:requires-action`;
        const existing = context.tools.get(toolCallId);
        if (update.state === "requires_action") {
          yield* tools.emitTool(context, {
            toolCallId,
            kind: "other",
            title: "Action required",
            status: "requiresAction",
            data: { state: "requires_action" },
          });
        } else if (existing?.status === "requiresAction") {
          yield* tools.emitTool(context, {
            ...existing,
            status: "completed",
            data: { ...existing.data, state: update.state },
          });
        }
        break;
      }
      case "agent_message_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          if (context.turnUsageWatcher === undefined && text.length > 0) {
            context.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
          }
          const startsNewAssistantSegment = context.assistant.current === null;
          if (context.pendingInjectedReport.size > 0) {
            const reportedTaskIds = [...context.pendingInjectedReport];
            context.pendingInjectedReport.clear();
            yield* tools.clearMidTurnUnreportedTaskIds(reportedTaskIds);
          } else if (
            startsNewAssistantSegment &&
            context.promptSettled &&
            (yield* Ref.get(background.midTurnUnreportedCompletedTaskIds)).size > 0
          ) {
            context.earlyInjectedReportObserved = true;
          }
          yield* streams.appendText(context, "assistant", text, update.messageId);
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          if (context.turnUsageWatcher === undefined && text.length > 0) {
            context.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
          }
          yield* streams.appendText(context, "reasoning", text, update.messageId);
        }
        break;
      }
      case "user_message":
      case "agent_message":
      case "agent_thought": {
        if (update.content === undefined) break;
        const text = (update.content ?? [])
          .flatMap((content) => {
            const display = acpContentBlockDisplayText(content);
            return display === undefined ? [] : [display];
          })
          .join("\n");
        yield* streams.replaceText(
          context,
          update.sessionUpdate === "user_message"
            ? "user"
            : update.sessionUpdate === "agent_message"
              ? "assistant"
              : "reasoning",
          text,
          update.messageId,
        );
        break;
      }
      case "tool_call_content_chunk": {
        const text =
          update.content.type === "content"
            ? acpContentBlockDisplayText(update.content.content)
            : update.content.type === "diff"
              ? "changes" in update.content
                ? update.content.patch?.text
                : update.content.newText
              : undefined;
        if (text !== undefined) {
          const previous = context.tools.get(update.toolCallId) ?? {
            toolCallId: update.toolCallId,
            status: "inProgress" as const,
            data: { toolCallId: update.toolCallId },
          };
          // Text chunks extend the content list so a later content replacement still shows.
          yield* tools.emitTool(
            context,
            update.content.type === "content" && previous.data.rawOutput === undefined
              ? {
                  ...previous,
                  data: {
                    ...previous.data,
                    content: appendToolContentText(previous.data.content, text),
                  },
                }
              : previous.data.rawOutput === undefined
                ? backgroundSettlement.setToolOutputText(
                    previous,
                    `${textFromUnknown(previous.data.content) ?? ""}${text}`,
                  )
                : backgroundSettlement.appendToolOutputText(previous, text),
          );
        }
        break;
      }
      case "compaction_summary_chunk": {
        const text = acpContentBlockDisplayText(update.content);
        if (text !== undefined) {
          const toolCallId = `acp-compaction:${update.compactionId}`;
          const previous = context.tools.get(toolCallId) ?? {
            toolCallId,
            kind: "think",
            title: "Compact context",
            status: "inProgress" as const,
            data: { toolCallId },
          };
          yield* tools.emitTool(context, backgroundSettlement.appendToolOutputText(previous, text));
        }
        break;
      }
      case "user_message_chunk": {
        if (update.content.type === "text" && services.flavor.extractBackgroundToolMutation) {
          const mutations = services.flavor.extractBackgroundToolMutation(update.content.text);
          const terminalTaskIds = mutations
            .filter((mutation) => mutation.status !== "running")
            .map((mutation) => mutation.taskId);
          const reportArrivedBeforeNotice =
            context.earlyInjectedReportObserved && terminalTaskIds.length > 0;
          if (reportArrivedBeforeNotice) {
            context.earlyInjectedReportObserved = false;
            yield* tools.clearMidTurnUnreportedTaskIds(terminalTaskIds);
          }
          for (const mutation of mutations) {
            const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
            const previous = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
            if (previous !== undefined) {
              let nextStatus =
                mutation.status === "running"
                  ? ("inProgress" as const)
                  : mutation.status === "failed"
                    ? ("failed" as const)
                    : ("completed" as const);
              if (nextStatus !== "inProgress") {
                yield* tools.markAwaitingBackgroundHydration(context, mutation.taskId);
                nextStatus = "inProgress";
              }
              yield* tools.emitTool(
                context,
                backgroundSettlement.appendToolOutputText(
                  { ...previous, status: nextStatus },
                  mutation.appendOutput,
                ),
              );
            }
            yield* background.applyBackgroundTaskMutationRunning(mutation);
            if (mutation.status !== "running" && !reportArrivedBeforeNotice) {
              yield* tools.markPendingInjectedReport(context, mutation.taskId);
            }
          }
        }
        if (update.content.type === "text" && services.flavor.extractSubagentEndNotice) {
          const notice = services.flavor.extractSubagentEndNotice(update.content.text);
          const subagent =
            notice !== undefined
              ? context.subagentsBySessionId.get(notice.childSessionId)
              : undefined;
          if (
            notice !== undefined &&
            subagent !== undefined &&
            (subagent.task.status === "running" || subagent.task.status === "pending")
          ) {
            // Agents may answer without hydrating output; finish the subagent so deferred finalize can close.
            yield* subagents.emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status: notice.status,
              childSessionId: notice.childSessionId,
              result: null,
              suppressNormalTool: true,
            });
          }
        }
        break;
      }
      default: {
        const parsed = parseSessionUpdateEvent(notification);
        for (const event of parsed.events) {
          if (event._tag === "ToolCallUpdated") {
            const incomingToolStatus = toolStatus(event.toolCall.status);
            if (context.turnUsageWatcher === undefined) {
              if (
                incomingToolStatus === "pending" ||
                incomingToolStatus === "running" ||
                incomingToolStatus === "waiting"
              ) {
                context.hadToolCalls = true;
                context.stepTiming.finishActiveStep(yield* Clock.currentTimeMillis);
              }
            }
            yield* tools.emitTool(context, event.toolCall, undefined, event.rawPayload);
            if (
              context.turnUsageWatcher === undefined &&
              (incomingToolStatus === "completed" || incomingToolStatus === "failed")
            ) {
              context.hadToolCalls = true;
              const anyForegroundToolActive = [...context.tools.values()].some((tool) => {
                const st = toolStatus(tool.status);
                return st === "pending" || st === "running" || st === "waiting";
              });
              if (!anyForegroundToolActive) {
                context.stepTiming.startStep(yield* Clock.currentTimeMillis);
              }
            }
          } else if (event._tag === "PlanUpdated") {
            yield* history.emitPlan(context, event.payload, update.sessionUpdate !== "plan");
          } else if (event._tag === "NoticeReceived") {
            yield* history.emitNotice(context, event);
          } else if (event._tag === "UnknownUpdate") {
            yield* tools.emitTool(context, {
              toolCallId: `${context.nativeTurnId}:unsupported:${event.updateType}`,
              kind: "other",
              title: `Unsupported ACP update: ${event.updateType}`,
              status: "completed",
              data: { updateType: event.updateType },
            });
          }
        }
      }
    }
    yield* backgroundSettlement.rearmDeferredFinalize(context);
  });

  // Only the flavor's own start marker counts: agents also send late
  // updates for the previous prompt (Kiro's context usage) and echoes
  // that arrive before they would honor a cancel.
  const markPromptStarted = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const promptStarts = services.flavor.cancelAfterPromptStarts?.isStart;
    if (promptStarts === undefined) return;
    const context = yield* Ref.get(sessionState.activeTurn);
    if (context === null || context.nativeThreadId !== notification.sessionId) return;
    if (!(yield* Deferred.isDone(context.promptDispatched))) return;
    if (!promptStarts(notification.update)) return;
    yield* Deferred.succeed(context.promptStarted, undefined);
  });
  const projectAcpRuntimeSessionUpdateEffect =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(
      function* (rawNotification: EffectAcpSchema.SessionNotification) {
        if (services.flavor.ignoreSessionUpdate?.(rawNotification) === true) return;
        // Replayed history feeds snapshots only; it must not drive live turn or wake state.
        if (sessionUpdateIsReplay(rawNotification)) {
          yield* postSettleEvents.recordLoadedHistory(
            services.flavor.normalizeSessionUpdate?.(rawNotification) ?? rawNotification,
            false,
          );
          return;
        }
        yield* runtimeState.notePromptProgress(rawNotification);
        const nativePromptId = services.flavor.forkFromTurn?.nativeTurnId(rawNotification);
        if (nativePromptId !== undefined) {
          const context = yield* Ref.get(sessionState.activeTurn);
          if (context !== null && context.nativeThreadId === rawNotification.sessionId) {
            context.nativePromptId ??= nativePromptId;
          }
        }
        const injectedSteerId = services.flavor.steering?.injectedSteerId?.(rawNotification);
        if (injectedSteerId !== undefined) {
          yield* Deferred.succeed(sessionState.steerInjection(injectedSteerId), undefined);
        }
        yield* markPromptStarted(rawNotification);
        const embedded = embeddedTerminalIdsFromSessionUpdate(rawNotification);
        if (embedded !== undefined) {
          terminal.rememberEmbeddedTerminals({
            ...embedded,
            sessionId: rawNotification.sessionId,
          });
        }
        const notification =
          terminal.clientTerminals === undefined
            ? rawNotification
            : resolveEmbeddedTerminalContent(
                rawNotification,
                terminal.clientTerminals.readOutputSnapshot,
              );
        if (notification.update.sessionUpdate === "available_commands_update") {
          const sessionId = rawNotification.sessionId;
          const advertisedCommands = notification.update.availableCommands;
          yield* SubscriptionRef.update(sessionState.advertisedCommandNames, (current) => {
            const updated = new Map(current);
            updated.set(
              sessionId,
              new Set(advertisedCommands.map((command) => command.name.trim().toLowerCase())),
            );
            return updated;
          });
          yield* services.flavor.onAvailableCommandsUpdate?.(advertisedCommands) ?? Effect.void;
        }
        if (
          notification.update.sessionUpdate === "config_option_update" ||
          notification.update.sessionUpdate === "current_mode_update"
        ) {
          yield* (
            services.flavor.onSessionConfigurationUpdate?.(
              yield* runtimeState.runtime.getConfigOptions,
              yield* runtimeState.runtime.getModeState,
              (yield* Ref.get(sessionState.activeSessionSetup))?.sessionSetupResult.models,
            ) ?? Effect.void
          );
        }
        const normalized = services.flavor.normalizeSessionUpdate?.(notification) ?? notification;
        // Turn projection misses compactions that finish while idle or after settlement.
        if (
          normalized.update.sessionUpdate === "compaction_update" &&
          normalized.update.status === "completed"
        ) {
          yield* sessionState.markSessionCompacted(
            normalized.sessionId,
            normalized.update.compactionId,
          );
        }
        yield* handleSessionUpdate(normalized);
      },
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to project an ACP session update",
            cause,
          }),
      ),
    );
  const projectAcpRuntimeSessionUpdate = (
    handlerGeneration: number,
    rawNotification: EffectAcpSchema.SessionNotification,
  ) =>
    transport
      .runRuntimeCallbackAtGeneration(
        handlerGeneration,
        projectAcpRuntimeSessionUpdateEffect(rawNotification),
      )
      .pipe(Effect.asVoid);
  return {
    handleSessionUpdate,
    projectAcpRuntimeSessionUpdateEffect,
    projectAcpRuntimeSessionUpdate,
  };
}
export type AcpSessionEvents = ReturnType<typeof makeAcpSessionEvents>;
