import type { OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import { modelSelectionsEqual } from "@prismux/core-shared/model";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { createTurnStepTimingTracker } from "@prismux/provider-core/server/turnStepTiming";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AcpBackground } from "./background.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import { isCompactionMessage, isCompactCommand } from "./capabilities.ts";
import type { AcpDeferredChildren } from "./carryover.ts";
import type { AcpConfiguration } from "./configureSession.ts";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpChildSessions } from "./nativeChildren.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpPromptDelivery } from "./promptDelivery.ts";
import type { AcpInactivity } from "./promptInactivity.ts";
import type { AcpPrompts } from "./promptParts.ts";
import { ACP_LOADED_COMMANDS_WAIT, sendPromptWhenIdle } from "./promptPolicy.ts";
import { nativeThreadId } from "./providerIdentity.ts";
import type { AcpRequestAdmission } from "./requestAdmission.ts";
import type { AcpRuntimeLifecycle } from "./runtimeLifecycle.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionEvents } from "./sessionEvents.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpUsage } from "./tokenUsage.ts";
import type { AcpTransport } from "./transport.ts";
import type { AcpTurnCompletion } from "./turnCompletion.ts";
import type { ActiveAcpTurn, ActiveAcpSubagent } from "./turnState.ts";
import type { AcpTurnContextInjection } from "./usageModel.ts";
import {
  acpIsAppOwnedWakeTurn,
  acpIsProviderContinuationMessage,
  acpTurnStartShouldPreserveContinuation,
} from "./wakeEvidence.ts";

export function makeAcpTurnStart({
  services,
  sessionContext,
  sessionState,
  transport,
  background,
  runtimeState,
  planning,
  childSessions,
  backgroundSettlement,
  usage,
  deferredChildren,
  turnCompletion,
  requestAdmission,
  sessionEvents,
  runtimeLifecycle,
  configuration,
  inactivity,
  prompts,
  promptDelivery,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly planning: AcpPlanning;
  readonly childSessions: AcpChildSessions;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly usage: AcpUsage;
  readonly deferredChildren: AcpDeferredChildren;
  readonly turnCompletion: AcpTurnCompletion;
  readonly requestAdmission: AcpRequestAdmission;
  readonly sessionEvents: AcpSessionEvents;
  readonly runtimeLifecycle: AcpRuntimeLifecycle;
  readonly configuration: AcpConfiguration;
  readonly inactivity: AcpInactivity;
  readonly prompts: AcpPrompts;
  readonly promptDelivery: AcpPromptDelivery;
}) {
  const startTurnUnlocked = Effect.fn("AcpAdapterV2.startTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
      yield* transport.awaitRuntimeTeardown();
      const existing = yield* Ref.get(sessionState.activeTurn);
      if (existing !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: services.driver,
          detail: `ACP provider turn ${existing.providerTurnId} is still active`,
          reason: "previous_turn_active",
        });
      }
      sessionContext.useProviderThreadIdentity(turnInput.providerThread);
      // load/resume can invoke client methods; install the incoming policy before activation.
      sessionState.latestRuntimePolicy = turnInput.runtimePolicy;
      const requestedSessionId = yield* nativeThreadId(services.driver, turnInput.providerThread);
      const restartAfterInterrupt = yield* runtimeLifecycle.restartRuntimeAfterTeardownIfRequired(
        turnInput.threadId,
      );
      const needsSessionActivation =
        (yield* Ref.get(sessionState.activeSessionId)) !== requestedSessionId ||
        restartAfterInterrupt;
      if (needsSessionActivation) {
        const activated = yield* configuration.activateSession(
          requestedSessionId,
          turnInput.threadId,
        );
        yield* Ref.set(sessionState.activeSessionId, activated.sessionId);
        yield* Ref.set(sessionState.loadingSessionId, null);
        yield* sessionState.setActiveSessionSetup(activated);
        yield* configuration.configureSession(
          activated,
          turnInput.modelSelection,
          turnInput.runtimePolicy,
        );
        yield* Ref.set(sessionState.activeSelection, turnInput.modelSelection);
        yield* Ref.set(sessionState.activeInteractionMode, turnInput.runtimePolicy.interactionMode);
      } else {
        const configuredSelection = yield* Ref.get(sessionState.activeSelection);
        const configuredInteractionMode = yield* Ref.get(sessionState.activeInteractionMode);
        if (
          configuredSelection === null ||
          !modelSelectionsEqual(configuredSelection, turnInput.modelSelection) ||
          configuredInteractionMode !== turnInput.runtimePolicy.interactionMode ||
          (yield* Ref.get(sessionState.configuredRuntimeMode)) !==
            turnInput.runtimePolicy.runtimeMode
        ) {
          const currentSessionSetup = yield* Ref.get(sessionState.activeSessionSetup);
          if (currentSessionSetup === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: services.driver,
              detail: `ACP session ${requestedSessionId} has no active setup metadata`,
            });
          }
          yield* configuration.configureSession(
            currentSessionSetup,
            turnInput.modelSelection,
            turnInput.runtimePolicy,
          );
          yield* Ref.set(sessionState.activeSelection, turnInput.modelSelection);
          yield* Ref.set(
            sessionState.activeInteractionMode,
            turnInput.runtimePolicy.interactionMode,
          );
        }
      }
      // Checked after activation: a loaded session advertises its own commands.
      const compactionSetup = yield* Ref.get(sessionState.activeSessionSetup);
      const sessionCommandNames =
        services.flavor.compactViaAdvertisedCommand === true && isCompactCommand(turnInput.message)
          ? yield* SubscriptionRef.changes(sessionState.advertisedCommandNames).pipe(
              Stream.map((names) => names.get(requestedSessionId)),
              Stream.filter((names) => names !== undefined),
              Stream.runHead,
              Effect.timeoutOption(ACP_LOADED_COMMANDS_WAIT),
              Effect.map(Option.flatten),
            )
          : Option.none<ReadonlySet<string>>();
      if (
        isCompactCommand(turnInput.message) &&
        ((services.flavor.compactViaAdvertisedCommand === true &&
          !Option.exists(sessionCommandNames, (names) => names.has("compact"))) ||
          (services.flavor.compactSession !== undefined &&
            (compactionSetup === null ||
              !services.flavor.compactSession.supported(compactionSetup.initializeResult))))
      ) {
        return yield* new ProviderAdapter.ProviderCompactionUnsupportedError({
          driver: services.driver,
          providerThreadId: turnInput.providerThread.id,
        });
      }
      yield* configuration.validateModelSelection(turnInput.modelSelection);
      yield* Ref.set(background.lastTurnRoute, {
        threadId: turnInput.threadId,
        providerThreadId: turnInput.providerThread.id,
      });
      yield* Ref.set(background.suppressPostSettleMonitorPrompt, false);
      yield* Ref.set(background.handledBackgroundTaskIdsInActiveTurn, new Set());
      // Continuations consume existing wake traffic without re-prompting ACP.
      const isContinuationTurn =
        (sessionState.postSettleContinuationEnabled || sessionState.followsAgentWorkState) &&
        acpIsProviderContinuationMessage(turnInput.message);
      const isAppOwnedWakeTurn = acpIsAppOwnedWakeTurn(turnInput.message);
      if (!isAppOwnedWakeTurn) {
        yield* Ref.set(background.midTurnUnreportedCompletedTaskIds, new Set());
      }
      const continuationWasRequested = yield* background.continuationPermit.withPermit(
        Effect.gen(function* () {
          const wasRequested = yield* Ref.get(background.continuationRequested);
          const preserveBufferedContinuation = acpTurnStartShouldPreserveContinuation({
            continuationRequested: wasRequested,
            isContinuationTurn,
            wakeBufferLength: (yield* Ref.get(background.wakeBuffer)).length,
          });
          if (!isContinuationTurn && !isAppOwnedWakeTurn && !preserveBufferedContinuation) {
            yield* Ref.set(background.wakeBuffer, []);
            yield* Ref.set(background.wakeReports, background.noWakeReports);
          }
          if (preserveBufferedContinuation) return wasRequested;
          yield* Ref.update(background.continuationGeneration, (value) => value + 1);
          yield* Ref.set(background.continuationRequested, false);
          return wasRequested;
        }),
      );
      const promptParts = isContinuationTurn
        ? null
        : yield* prompts.resolvePromptParts(turnInput, requestedSessionId);
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${requestedSessionId}:turn:${turnInput.providerTurnOrdinal}`;
      const providerTurnId = sessionContext.deriveProviderTurnId(nativeTurnId);
      const completed = yield* Deferred.make<void, never>();
      const promptWireSettled = yield* Deferred.make<void, never>();
      const promptDispatched = yield* Deferred.make<void, never>();
      const promptStarted = yield* Deferred.make<void, never>();
      const rememberedContextUsage = (yield* Ref.get(sessionState.contextUsageBySessionId)).get(
        requestedSessionId,
      );
      const rememberedNativeMetadata = (yield* Ref.get(sessionState.nativeMetadataBySessionId)).get(
        requestedSessionId,
      );
      const initialNativeMetadata =
        rememberedNativeMetadata === undefined
          ? (turnInput.providerThread.nativeMetadata ?? null)
          : {
              ...turnInput.providerThread.nativeMetadata,
              ...rememberedNativeMetadata,
            };
      if (initialNativeMetadata !== null) {
        yield* Ref.update(sessionState.nativeMetadataBySessionId, (current) =>
          new Map(current).set(requestedSessionId, initialNativeMetadata),
        );
      }
      const turnUsageWatcher =
        services.flavor.watchTurnUsage === undefined
          ? undefined
          : yield* services.flavor
              .watchTurnUsage({
                sessionId: requestedSessionId,
                cwd: turnInput.runtimePolicy.cwd ?? configuration.providerSession.cwd,
              })
              .pipe(Effect.catchCause(() => Effect.undefined));
      const context: ActiveAcpTurn = {
        input: turnInput,
        providerTurnId,
        nativeThreadId: requestedSessionId,
        nativeTurnId,
        startedAt,
        completed,
        itemOrdinals: new Map(),
        outgoingPrompt:
          (yield* Ref.get(sessionState.activeSessionSetup))?.initializeResult.protocolVersion === 2
            ? promptParts?.prompt
            : undefined,
        user: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
        assistant: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
        reasoning: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
        completedAssistantTexts: [],
        contextUsage: rememberedContextUsage ?? turnInput.providerThread.contextUsage ?? null,
        compactedThisTurn: false,
        nativeMetadata: initialNativeMetadata,
        tools: new Map(),
        todoPlanToolCallIds: new Set(),
        stoppedToolCallIds: new Set(),
        toolUpdatesSkipped: new Map(),
        toolStartedAt: new Map(),
        subagents: new Map(),
        subagentsBySessionId: new Map(),
        pendingSubagentNotifications: new Map(),
        toolCallIdsByBackgroundTaskId: new Map(),
        backgroundCommands: new Map(),
        persistentBackgroundTaskIds: new Set(),
        awaitingBackgroundHydration: new Set(),
        pendingInjectedReport: new Set(),
        earlyInjectedReportObserved: false,
        plans: new Map(),
        interrupted: false,
        finalized: false,
        finalizedStatus: null,
        promptSettled: false,
        promptSettledStatus: null,
        workAccepted: false,
        promptWireSettled,
        promptDispatched,
        foregroundIdle: yield* Deferred.make<void>(),
        promptSequence: 0,
        outcomeResumed: false,
        promptSentAt: null,
        promptStarted,
        promptUsage: undefined,
        turnUsageWatcher,
        stepTiming: createTurnStepTimingTracker(),
        hadToolCalls: false,
        observedTurnUsage: undefined,
        liveTokenUsage: undefined,
        lastEmittedWatcherUsageFingerprint: undefined,
        subagentUsageByKey: new Map(),
        nativeSubagentUsage: undefined,
        emittedContextInjectionKeys: new Set(),
        backgroundFinalizeGeneration: 0,
        replyOpen: false,
        nativePromptId: undefined,
        lastProgressAt: 0,
        inactivityWatchdog: undefined,
        liveStatusWatcher: undefined,
      };
      const carryover = yield* Ref.getAndSet(background.carryoverSubagents, null);
      let rehydratedCarryoverSubagents: ReadonlyArray<ActiveAcpSubagent> = [];
      if (carryover !== null && carryover.sessionId === requestedSessionId) {
        rehydratedCarryoverSubagents = carryover.subagents;
        for (const subagent of carryover.subagents) {
          const nativeId = subagent.task.nativeTaskRef?.nativeId ?? null;
          if (nativeId !== null) {
            context.subagents.set(nativeId, subagent);
          }
          if (subagent.childSessionId !== null) {
            context.subagentsBySessionId.set(subagent.childSessionId, subagent);
          }
        }
      }
      yield* Ref.set(sessionState.activeTurn, context);
      yield* Ref.set(background.stoppedRunQuarantine, false);
      const runningTurn = usage.providerTurnPayload(context, "running", null);
      yield* Ref.update(transport.providerTurns, (current) => {
        const updated = new Map(current);
        updated.set(String(runningTurn.id), runningTurn);
        return updated;
      });
      yield* sessionState.emitProviderEvent({
        type: "provider_turn.updated",
        driver: services.driver,
        threadId: turnInput.threadId,
        providerTurn: runningTurn,
      });
      if (
        !isContinuationTurn &&
        !turnInput.resume &&
        turnInput.restartContinuationOfRunId === undefined &&
        services.flavor.readTurnContextInjections !== undefined
      ) {
        const observedInjections = yield* services.flavor
          .readTurnContextInjections({
            providerThreadId: turnInput.providerThread.id,
            sessionId: requestedSessionId,
            cwd: turnInput.runtimePolicy.cwd ?? configuration.providerSession.cwd,
            turnInput,
          })
          .pipe(
            Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<AcpTurnContextInjection>)),
          );
        yield* usage.emitContextInjections(context, observedInjections);
      }
      yield* usage.pollWatcherContextInjections(context);
      const activeProviderThread: OrchestrationV2ProviderThread = {
        ...turnInput.providerThread,
        providerSessionId: sessionContext.input.providerSessionId,
        status: "active",
        contextUsage: context.contextUsage,
        nativeMetadata: context.nativeMetadata,
        updatedAt: startedAt,
      };
      yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
        new Map(current).set(requestedSessionId, activeProviderThread),
      );
      yield* sessionState.emitProviderEvent({
        type: "provider_thread.updated",
        driver: services.driver,
        providerThread: activeProviderThread,
      });
      yield* planning.rememberSnapshotMessage({
        createdBy: turnInput.message.createdBy,
        creationSource: turnInput.message.creationSource,
        ...(turnInput.message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: turnInput.message.scheduledTaskId }),
        ...(turnInput.message.senderThreadId === undefined
          ? {}
          : { senderThreadId: turnInput.message.senderThreadId }),
        id: turnInput.message.messageId,
        threadId: turnInput.threadId,
        runId: turnInput.runId,
        nodeId: turnInput.rootNodeId,
        role: "user",
        text: turnInput.message.text,
        attachments: [...turnInput.message.attachments],
        streaming: false,
        createdAt: startedAt,
        updatedAt: startedAt,
      });
      if (sessionState.followsAgentWorkState)
        yield* transport.runtimeCallbackPermit.withPermit(
          childSessions.syncNativeChildren(context),
        );
      const attached = sessionState.turnAttached;
      sessionState.turnAttached = yield* Deferred.make<boolean>();
      yield* Deferred.succeed(attached, true);
      // Every attach ends the deferred-terminal contract, but only the
      // queued provider continuation owns wake traffic. A user turn may
      // start before that continuation and must leave its buffer intact.
      yield* deferredChildren.projectDeferredCarryoverTerminals(rehydratedCarryoverSubagents);
      // Retain projected terminals during wake drain so monotonic guards reject replayed spawns.
      if (isContinuationTurn) {
        yield* Ref.set(background.continuationRequested, false);
        yield* Ref.update(background.wakeReports, ({ reports, offered }) => ({
          reports: new Map([...reports].filter(([key]) => !offered.has(key))),
          offered: background.noWakeReports.offered,
        }));
        const takeWakeBuffer = Ref.modify(background.wakeBuffer, (current) => {
          const next: Array<EffectAcpSchema.SessionNotification> = [];
          return [
            current.filter((notification) => notification.sessionId === requestedSessionId),
            next,
          ] as const;
        });
        if (sessionState.followsAgentWorkState) {
          yield* transport.runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              const liveWork = sessionState.agentWork;
              yield* Effect.forEach(yield* takeWakeBuffer, sessionEvents.handleSessionUpdate, {
                discard: true,
              });
              sessionState.agentWork = liveWork;
              context.workAccepted = true;
              yield* requestAdmission.settleIdleWork(context);
            }),
          );
          return;
        }
        const drainedWakeCount = yield* takeWakeBuffer.pipe(
          Effect.tap((drained) =>
            Effect.forEach(drained, sessionEvents.handleSessionUpdate, {
              concurrency: 1,
              discard: true,
            }),
          ),
          Effect.map((drained) => drained.length),
        );
        // A root woken after foreground idle ends on its next idle report.
        if (drainedWakeCount > 0 && sessionState.rootForegroundWork !== undefined) {
          yield* transport.runtimeCallbackPermit.withPermit(
            Effect.suspend(() => {
              if (sessionState.rootForegroundWork === "idle")
                return turnCompletion.finalizeTurn(context, "completed");
              context.workAccepted = true;
              return Effect.void;
            }),
          );
          return;
        }
        context.promptSettled = true;
        context.promptSettledStatus = "completed";
        // The replayed reply ended before the prompt counted as settled.
        yield* backgroundSettlement.idleReportedSubagents(context);
        if (drainedWakeCount === 0) {
          if (continuationWasRequested && sessionState.defersFinalizeForBackgroundWork) {
            if (backgroundSettlement.hasDeferredBackgroundWork(context)) {
              yield* backgroundSettlement.rearmDeferredFinalize(context);
            } else {
              yield* runtimeState.scheduleDeferredFinalize(context);
            }
          } else {
            yield* turnCompletion.finalizeTurn(context, "completed");
          }
          return;
        }
        if (!context.finalized) {
          if (backgroundSettlement.hasDeferredBackgroundWork(context)) {
            yield* backgroundSettlement.rearmDeferredFinalize(context);
          } else {
            yield* runtimeState.scheduleDeferredFinalize(context);
          }
        }
        return;
      }
      const checkPromptOutcome =
        services.flavor.watchPromptOutcome === undefined
          ? undefined
          : yield* services.flavor.watchPromptOutcome(requestedSessionId);
      const promptGeneration = yield* Ref.get(transport.runtimeCallbackGeneration);
      const promptOptions = {
        dispatched: context.promptDispatched,
        released: context.foregroundIdle,
      };
      context.promptSentAt = yield* Clock.currentTimeMillis;
      if (context.turnUsageWatcher === undefined) {
        context.stepTiming.startStep(context.promptSentAt);
      }
      if (runtimeState.promptInactivityTimeoutMillis !== undefined) {
        context.inactivityWatchdog = yield* inactivity
          .watchPromptInactivity(
            context,
            promptGeneration,
            runtimeState.promptInactivityTimeoutMillis,
          )
          .pipe(Effect.forkIn(sessionContext.sessionScope));
      }
      if (
        context.turnUsageWatcher?.pollLiveStatus !== undefined ||
        context.turnUsageWatcher?.sampleLive !== undefined
      ) {
        const pollLiveStatus = context.turnUsageWatcher.pollLiveStatus;
        context.liveStatusWatcher = yield* Effect.gen(function* () {
          yield* Deferred.await(context.promptDispatched);
          let lastReportedRetrySeq = -1;
          let terminalObservedAtMs: number | null = null;
          while (!context.finalized && !context.interrupted) {
            yield* Effect.sleep("1500 millis");
            if (context.finalized || context.interrupted) return;
            if (pollLiveStatus !== undefined) {
              const status = yield* pollLiveStatus().pipe(
                Effect.catchCause(() => Effect.undefined),
              );
              if (status !== undefined) {
                if (status.changed === true) {
                  context.lastProgressAt = yield* Clock.currentTimeMillis;
                }
                if (
                  status.retry !== undefined &&
                  status.retry.seq > lastReportedRetrySeq &&
                  !context.finalized &&
                  !context.interrupted
                ) {
                  lastReportedRetrySeq = status.retry.seq;
                  context.lastProgressAt = yield* Clock.currentTimeMillis;
                  const previous = context.providerRetry;
                  context.providerRetry = {
                    failure: makeProviderFailure({
                      class: "provider_error",
                      message: status.retry.message,
                      retryable: true,
                    }),
                    retry: {
                      attempt: status.retry.attempt ?? (previous?.retry.attempt ?? 0) + 1,
                      maxAttempts: status.retry.maxAttempts ?? previous?.retry.maxAttempts ?? null,
                      retryDelayMs: status.retry.delayMs ?? null,
                    },
                    startedAt: previous?.startedAt ?? (yield* DateTime.now),
                    itemOrdinal:
                      previous?.itemOrdinal ??
                      (yield* planning.resolveItemOrdinal(
                        context,
                        `terminal-failure:${context.providerTurnId}`,
                      )),
                  };
                  yield* transport.runRuntimeCallbackAtGeneration(
                    promptGeneration,
                    planning.emitProviderRetry(context, "running"),
                  );
                }
                if (status.terminalError !== undefined) {
                  const nowMs = yield* Clock.currentTimeMillis;
                  terminalObservedAtMs ??= nowMs;
                  // If the disk log already committed a terminal error/abort/blocked `turn/end`
                  // for >4s while `dsh-acp` leaves `session/prompt` hung, cancel and settle cleanly.
                  if (nowMs - terminalObservedAtMs >= 4_000) {
                    const terminalError = status.terminalError;
                    yield* transport.runRuntimeCallbackAtGeneration(
                      promptGeneration,
                      Effect.gen(function* () {
                        if (context.finalized || context.interrupted) return;
                        yield* runtimeState.runtime.cancel.pipe(Effect.ignore);
                        yield* Ref.set(transport.runtimeRestartRequired, true);
                        yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed");
                        yield* turnCompletion.finalizeTurn(
                          context,
                          "failed",
                          makeProviderFailure({
                            class: "provider_error",
                            message: terminalError.message,
                          }),
                        );
                      }),
                    );
                    return;
                  }
                }
              }
            }
            if (!context.finalized && !context.interrupted) {
              yield* transport.runRuntimeCallbackAtGeneration(
                promptGeneration,
                usage.pollWatcherLiveUsage(context),
              );
            }
          }
        }).pipe(Effect.ignore, Effect.forkIn(sessionContext.sessionScope));
      }
      const compactSession = isCompactionMessage(turnInput.message)
        ? services.flavor.compactSession
        : undefined;
      yield* promptDelivery
        .followPrompt(
          context,
          (superseded) =>
            compactSession === undefined
              ? sendPromptWhenIdle(
                  context,
                  () => runtimeState.runtime.prompt({ prompt: promptParts!.prompt }, promptOptions),
                  superseded,
                )
              : Deferred.succeed(context.promptDispatched, undefined).pipe(
                  Effect.andThen(compactSession.compact(runtimeState.runtime, requestedSessionId)),
                  Effect.as({
                    stopReason: "end_turn",
                  } satisfies EffectAcpSchema.PromptResponse),
                ),
          { generation: promptGeneration, checkPromptOutcome, promptParts, compactSession },
        )
        .pipe(Effect.forkIn(sessionContext.sessionScope));
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: services.driver,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      ),
  );

  const startTurn = Effect.fn("AcpAdapterV2.startTurn.transition")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    return yield* transport.runtimeTransitionPermit.withPermit(startTurnUnlocked(turnInput));
  });
  return { startTurn };
}
export type AcpTurnStart = ReturnType<typeof makeAcpTurnStart>;
