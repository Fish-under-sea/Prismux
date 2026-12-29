import type { ModelSelection, OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import { providerMessageTextWithAttachmentPaths } from "@prismux/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { AcpBackground } from "./background.ts";
import { STEER_DELIVERY_BOUND, forkFromTurnMetaFor } from "./capabilities.ts";
import type { AcpDeferredChildren } from "./carryover.ts";
import type { AcpConfiguration } from "./configureSession.ts";
import type { AcpSessionContext } from "./identities.ts";
import { acpMcpActivation } from "./mcpContext.ts";
import type { AcpChildSessions } from "./nativeChildren.ts";
import type { AcpPromptDelivery } from "./promptDelivery.ts";
import type { AcpPrompts } from "./promptParts.ts";
import { ACP_PROTOCOL } from "./promptPolicy.ts";
import { nativeThreadId, makeProviderThread } from "./providerIdentity.ts";
import type { AcpApprovals } from "./requests.ts";
import type { AcpRuntimeLifecycle } from "./runtimeLifecycle.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpTurnStart } from "./startTurn.ts";
import type { AcpTerminal } from "./terminalEnvironment.ts";
import { toolStatus } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { AcpTurnCompletion } from "./turnCompletion.ts";
import { acpSubagentHasPendingBackgroundWork, emptySnapshotState } from "./turnState.ts";

/** How long a Stop waits for the agent to confirm before the user is offered Force stop. */
const ACP_STOP_CONFIRM_TIMEOUT_MS = 10_000;

export function makeAcpSessionApi({
  services,
  sessionContext,
  terminal,
  sessionState,
  transport,
  background,
  runtimeState,
  childSessions,
  deferredChildren,
  turnCompletion,
  approvals,
  runtimeLifecycle,
  configuration,
  prompts,
  promptDelivery,
  turnStart,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly childSessions: AcpChildSessions;
  readonly deferredChildren: AcpDeferredChildren;
  readonly turnCompletion: AcpTurnCompletion;
  readonly approvals: AcpApprovals;
  readonly runtimeLifecycle: AcpRuntimeLifecycle;
  readonly configuration: AcpConfiguration;
  readonly prompts: AcpPrompts;
  readonly promptDelivery: AcpPromptDelivery;
  readonly turnStart: AcpTurnStart;
}) {
  // A replacement agent can negotiate capabilities the initial agent did not have.
  const canReportBackgroundWork =
    services.continuationRequests !== undefined &&
    (services.flavor.followAgentWorkState === true ||
      Boolean(services.flavor.enablePostSettleContinuation));
  const sessionRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
    instanceId: services.options.instanceId,
    driver: services.driver,
    providerSessionId: sessionContext.input.providerSessionId,
    get providerSession() {
      return configuration.providerSession;
    },
    canResumeAfterRestart: configuration.canLoadSession || configuration.canResumeSession,
    events: Stream.fromEffectRepeat(Queue.take(sessionState.events)),
    ...(services.flavor.getModelContextWindow === undefined
      ? {}
      : {
          getModelContextWindow: (selection) => {
            const session = Ref.getUnsafe(sessionState.activeSessionSetup);
            return session === null
              ? undefined
              : services.flavor.getModelContextWindow?.(selection, session);
          },
        }),
    ...(canReportBackgroundWork
      ? {
          hasPendingBackgroundWork: Effect.gen(function* () {
            if (!sessionState.postSettleContinuationEnabled && !sessionState.followsAgentWorkState)
              return false;
            const rootSessionId = yield* Ref.get(sessionState.activeSessionId);
            if (
              sessionState.followsAgentWorkState &&
              rootSessionId !== null &&
              childSessions.hasWorkingDescendant(rootSessionId)
            )
              return true;
            if (
              sessionState.followsAgentWorkState &&
              (sessionState.agentWork?.state === "running" ||
                sessionState.agentWork?.state === "requires_action" ||
                sessionState.agentRequests.size > 0)
            )
              return true;
            if ((yield* Ref.get(background.wakeBuffer)).length > 0) return true;
            if ((yield* Ref.get(background.midTurnUnreportedCompletedTaskIds)).size > 0)
              return true;
            if (yield* Ref.get(background.continuationRequested)) return true;
            if ((yield* Ref.get(background.runningBackgroundTaskIds)).size > 0) return true;
            const active = yield* Ref.get(sessionState.activeTurn);
            if (
              active !== null &&
              [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
            ) {
              return true;
            }
            const carryover = yield* Ref.get(background.carryoverSubagents);
            if (
              carryover !== null &&
              carryover.subagents.some(acpSubagentHasPendingBackgroundWork)
            ) {
              return true;
            }
            return false;
          }),
        }
      : {}),
    ensureThread: Effect.fn("AcpAdapterV2.ensureThread")(
      function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
        return yield* transport.runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            if (threadInput.forceNewNativeThread) {
              const currentTurn = yield* Ref.get(sessionState.activeTurn);
              const pendingWork = yield* (
                sessionRuntime.hasPendingBackgroundWork ?? Effect.succeed(false)
              );
              if (currentTurn !== null || pendingWork)
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: services.driver,
                  detail: "Cannot replace ACP session while a turn or background work is active",
                });
              yield* transport.awaitRuntimeTeardown();
              const previousItemIdentityVersion = sessionContext.itemIdentityVersion;
              sessionContext.itemIdentityVersion = 2;
              terminal.prepareTerminalEnvironment(
                yield* services.readMcpContext(threadInput.threadId),
              );
              yield* runtimeLifecycle
                .startReplacementAcpRuntime(threadInput.threadId, (candidate) =>
                  runtimeLifecycle.commitReplacementSession(threadInput.threadId, candidate),
                )
                .pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      sessionContext.itemIdentityVersion = previousItemIdentityVersion;
                    }),
                  ),
                );
            }
            const now = yield* DateTime.now;
            const sessionId = yield* Ref.get(sessionState.activeSessionId);
            if (sessionId === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: services.driver,
                detail: "ACP runtime did not produce a session id",
              });
            }
            const created = makeProviderThread({
              driver: services.driver,
              providerInstanceId: services.options.instanceId,
              idAllocator: services.idAllocator,
              appThreadId: threadInput.threadId,
              providerSessionId: sessionContext.input.providerSessionId,
              nativeThreadId: sessionId,
              ...(sessionContext.itemIdentityVersion === undefined
                ? {}
                : { itemIdentityVersion: sessionContext.itemIdentityVersion }),
              now,
            });
            const providerThread =
              threadInput.forceNewNativeThread && threadInput.existingProviderThread
                ? { ...created, id: threadInput.existingProviderThread.id }
                : created;
            yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
              new Map(current).set(sessionId, providerThread),
            );
            return providerThread;
          }),
        );
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterEnsureThreadError({
                driver: services.driver,
                threadId: threadInput.threadId,
                cause,
              }),
          ),
        ),
    ),
    resumeThread: Effect.fn("AcpAdapterV2.resumeThread")(
      function* (threadInput: {
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly modelSelection?: ModelSelection;
        readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
      }) {
        if (threadInput.providerThread.status === "error") {
          // A broken turn left this native history unusable; the caller recovers in a fresh session.
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: "The native session history is unusable.",
          });
        }
        return yield* transport.runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            yield* transport.awaitRuntimeTeardown();
            const sessionId = yield* nativeThreadId(services.driver, threadInput.providerThread);
            const previousItemIdentityVersion = sessionContext.itemIdentityVersion;
            sessionContext.useProviderThreadIdentity(threadInput.providerThread);
            const restorePreviousItemIdentity = Effect.sync(() => {
              sessionContext.itemIdentityVersion = previousItemIdentityVersion;
            });
            const restartAfterInterrupt = yield* runtimeLifecycle
              .restartRuntimeAfterTeardownIfRequired(threadInput.providerThread.appThreadId)
              .pipe(Effect.tapError(() => restorePreviousItemIdentity));
            if (
              (yield* Ref.get(sessionState.activeSessionId)) !== sessionId ||
              restartAfterInterrupt
            ) {
              yield* Ref.set(transport.snapshot, emptySnapshotState());
              const activated = yield* configuration
                .activateSession(sessionId, threadInput.providerThread.appThreadId)
                .pipe(Effect.tapError(() => restorePreviousItemIdentity));
              yield* Ref.set(sessionState.activeSessionId, activated.sessionId);
              yield* Ref.set(sessionState.loadingSessionId, null);
              yield* sessionState.setActiveSessionSetup(activated);
              const nextSelection =
                threadInput.modelSelection ?? sessionContext.input.modelSelection;
              const nextRuntimePolicy =
                threadInput.runtimePolicy ?? sessionContext.input.runtimePolicy;
              yield* configuration.configureSession(activated, nextSelection, nextRuntimePolicy);
              yield* Ref.set(sessionState.activeSelection, nextSelection);
              yield* Ref.set(sessionState.activeInteractionMode, nextRuntimePolicy.interactionMode);
            }
            const now = yield* DateTime.now;
            return {
              ...threadInput.providerThread,
              providerSessionId: sessionContext.input.providerSessionId,
              status: "idle" as const,
              updatedAt: now,
            };
          }),
        );
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterResumeThreadError({
                driver: services.driver,
                providerSessionId: sessionContext.input.providerSessionId,
                providerThreadId: threadInput.providerThread.id,
                cause,
              }),
          ),
        ),
    ),
    startTurn: turnStart.startTurn,
    ...(sessionState.compactsContext
      ? {
          compactThread: Effect.fn("AcpAdapterV2.compactThread")(function* (
            turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
          ) {
            return yield* turnStart.startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            });
          }),
        }
      : {}),
    steerTurn: Effect.fn("AcpAdapterV2.steerTurn")(
      function* (turnInput) {
        if (configuration.steersWithPrompt) return yield* promptDelivery.steerWithPrompt(turnInput);
        const steering = services.flavor.steering;
        const currentSetup = yield* Ref.get(sessionState.activeSessionSetup);
        const steeringSupported =
          steering !== undefined &&
          (steering.supported === undefined ||
            (currentSetup !== null && steering.supported(currentSetup.initializeResult)));
        // A text-only steer leaves attachments to the orchestrator's restart.
        if (
          !steeringSupported ||
          (turnInput.message.attachments.length > 0 &&
            services.flavor.capabilities.turns.activeSteeringAcceptsAttachments === false)
        ) {
          return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
            driver: services.driver,
            providerThreadId: turnInput.providerThread.id,
          });
        }
        const context = yield* Ref.get(sessionState.activeTurn);
        if (
          context === null ||
          context.finalized ||
          context.providerTurnId !== turnInput.providerTurnId
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
          });
        }
        // An agent that drops an early cancel drops an early steer too.
        const startHold = services.flavor.cancelAfterPromptStarts;
        if (startHold !== undefined) {
          yield* Deferred.await(context.promptStarted).pipe(Effect.timeoutOption(startHold.bound));
        }
        const text = yield* providerMessageTextWithAttachmentPaths({
          text: turnInput.message.text,
          attachments: turnInput.message.attachments,
          resolveAttachmentPath: services.host.resolveAttachmentPath,
          resolveExtractedTextPath: services.host.resolveExtractedTextPath,
        });
        const steerOutcome = yield* steering.send(
          runtimeState.runtime,
          context.nativeThreadId,
          text,
          configuration.supportsImagePrompts
            ? yield* prompts.imageAttachmentBlocks(turnInput.message.attachments)
            : [],
        );
        if (
          steerOutcome !== undefined &&
          typeof steerOutcome === "object" &&
          steerOutcome.promptRequired === true &&
          steerOutcome.injected !== true
        ) {
          return yield* promptDelivery.steerWithPrompt(turnInput);
        }
        const steerId =
          typeof steerOutcome === "string"
            ? steerOutcome
            : typeof steerOutcome === "object"
              ? steerOutcome.steerId
              : undefined;
        if (steerId === undefined) return;
        const injected = sessionState.steerInjection(steerId);
        // The agent reads a steer at its next step. One that lands after the last
        // step is dropped, and the turn settles right after; the orchestrator then
        // sends it as a follow-up. The bound keeps Stop from queueing behind a tool.
        const outcome = yield* Effect.raceFirst(
          Deferred.await(injected).pipe(Effect.as("injected" as const)),
          Deferred.await(context.promptWireSettled).pipe(Effect.as("settled" as const)),
        ).pipe(Effect.timeoutOption(STEER_DELIVERY_BOUND));
        sessionState.steerInjections.delete(steerId);
        if (Option.contains(outcome, "settled") && !(yield* Deferred.isDone(injected))) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: `Provider turn ${turnInput.providerTurnId} ended before it read the steering message.`,
          });
        }
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterSteerRunUnsupportedError"
              ? cause
              : new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: services.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  cause,
                }),
          ),
        ),
    ),
    // The held turn already waits on these commands; their tool calls carry no task id,
    // so any id matches while one runs on this thread.
    ...(services.flavor.toolOutlivesPrompt === undefined
      ? {}
      : {
          awaitBackgroundTasks: Effect.fn("AcpAdapterV2.awaitBackgroundTasks")(function* ({
            providerThread,
            taskIds,
          }) {
            const outlives = services.flavor.toolOutlivesPrompt;
            const context = yield* Ref.get(sessionState.activeTurn);
            const holdsCommand =
              outlives !== undefined &&
              sessionState.defersFinalizeForBackgroundWork &&
              context !== null &&
              !context.finalized &&
              context.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
              [...context.tools.values()].some(
                (tool) => toolStatus(tool.status) === "running" && outlives(tool),
              );
            return { matched: holdsCommand ? [...new Set(taskIds)] : [] };
          }),
        }),
    interruptTurn: Effect.fn("AcpAdapterV2.interruptTurn")(
      function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* restore(transport.runtimeTransitionPermit.take(1));
            // Stop's caller times out on this call. The transition runs in its own fiber so
            // a stalled hard teardown keeps its state and permit without holding the caller.
            const transitionFiber = yield* Effect.gen(function* () {
              const transition = yield* Effect.gen(function* () {
                const interruptContext = yield* Ref.get(sessionState.activeTurn);
                if (
                  sessionState.followsAgentWorkState &&
                  turnInput.requestRuntimeRestart === true &&
                  (interruptContext === null ||
                    interruptContext.providerTurnId === turnInput.providerTurnId)
                ) {
                  // ACP cancel leaves native children alive; close confirms session-wide Stop.
                  sessionState.pendingStopCloseTurn = interruptContext;
                  // Interruptible, or neither this timeout nor the caller's could end a hung close.
                  const closed = yield* restore(
                    runtimeState.runtime
                      .closeSession()
                      .pipe(Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS)),
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: services.driver,
                          detail:
                            "The agent refused to close its session; background work may still run",
                          cause,
                        }),
                    ),
                  );
                  if (Option.isNone(closed)) {
                    return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                      driver: services.driver,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                    });
                  }
                  yield* transport.runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      // Callbacks can settle the turn while close is awaiting confirmation.
                      const context = yield* Ref.get(sessionState.activeTurn);
                      const carryover = yield* Ref.get(background.carryoverSubagents);
                      yield* Ref.set(background.stoppedRunQuarantine, true);
                      yield* Ref.set(transport.runtimeRestartRequired, true);
                      sessionState.agentWork = null;
                      sessionState.agentRequests.clear();
                      sessionState.nativeChildren.clear();
                      yield* turnCompletion.quarantineStoppedRun();
                      if (context !== null) context.interrupted = true;
                      yield* approvals.cancelPendingRuntimeRequests();
                      yield* deferredChildren.terminalizeCarryoverSubagents(carryover);
                      if (context !== null) {
                        yield* turnCompletion.finalizeTurn(context, "interrupted");
                      }
                    }),
                  );
                  return undefined;
                }
                const softSteerCandidate =
                  services.flavor.preserveRuntimeOnSettledInterrupt === true &&
                  turnInput.requestRuntimeRestart !== true &&
                  interruptContext?.providerTurnId === turnInput.providerTurnId;
                // Native return can precede its callback; drain responses under the permit and check wire settlement before cancel.
                let settledSoftInterrupt = false;
                if (softSteerCandidate && interruptContext !== null) {
                  const promptSettledUnderPermit =
                    yield* transport.runtimeCallbackPermit.withPermit(
                      transport.awaitAdmittedNativeResponses.pipe(
                        Effect.andThen(Effect.sync(() => interruptContext.promptSettled === true)),
                      ),
                    );
                  const wireSettled = yield* Deferred.isDone(interruptContext.promptWireSettled);
                  settledSoftInterrupt = promptSettledUnderPermit || wireSettled;
                }
                const restartRuntime =
                  !settledSoftInterrupt &&
                  (turnInput.requestRuntimeRestart === true ||
                    services.flavor.restartRuntimeOnEveryInterrupt === true);
                const hardRestart =
                  restartRuntime &&
                  services.flavor.terminateRuntimeProcessGroupOnInterrupt === true;
                if (hardRestart) {
                  const teardownState = yield* Ref.get(transport.runtimeTeardownState);
                  if (teardownState._tag === "Failed") {
                    return yield* teardownState.error;
                  }
                  if (teardownState._tag === "InProgress") {
                    yield* Effect.logInfo("ACP interrupt awaiting in-progress hard teardown", {
                      driver: services.driver,
                      providerTurnId: turnInput.providerTurnId,
                    });
                    yield* Deferred.await(teardownState.completed);
                    return undefined;
                  }
                }
                const context = interruptContext;
                if (context?.providerTurnId !== turnInput.providerTurnId) {
                  // Contain orphan runtimes on Stop; session-wide teardown must not touch another active turn.
                  const containOrphanRuntime =
                    context === null && hardRestart && turnInput.requestRuntimeRestart === true;
                  yield* Effect.logWarning(
                    containOrphanRuntime
                      ? "ACP Stop raced a soft interrupt that cleared the turn; containing the orphan runtime"
                      : "ACP interrupt raced transport teardown or a prior Stop; treating as already interrupted",
                    {
                      driver: services.driver,
                      requestedProviderTurnId: turnInput.providerTurnId,
                      activeProviderTurnId: context?.providerTurnId ?? null,
                      hardRestart,
                      requestRuntimeRestart: turnInput.requestRuntimeRestart === true,
                      teardownState: (yield* Ref.get(transport.runtimeTeardownState))._tag,
                    },
                  );
                  if (containOrphanRuntime) {
                    const teardownBarrier = yield* Deferred.make<
                      void,
                      ProviderAdapter.ProviderAdapterProtocolError
                    >();
                    yield* transport.runtimeCallbackPermit.withPermit(
                      Effect.gen(function* () {
                        yield* transport.awaitAdmittedNativeResponses;
                        const stoppedGeneration = yield* Ref.get(
                          transport.runtimeCallbackGeneration,
                        );
                        yield* transport.quarantineNativeTransportAtGeneration(stoppedGeneration);
                        yield* Ref.set(transport.runtimeTeardownState, {
                          _tag: "InProgress",
                          completed: teardownBarrier,
                        });
                        yield* transport.advanceRuntimeCallbackGeneration;
                      }),
                    );
                    const orphanCarryover = yield* Ref.getAndSet(
                      background.carryoverSubagents,
                      null,
                    );
                    yield* turnCompletion.quarantineStoppedRun();
                    yield* approvals.cancelPendingRuntimeRequests();
                    yield* deferredChildren.terminalizeCarryoverSubagents(orphanCarryover);
                    if (runtimeState.runtime.terminateProcessGroup === undefined) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: services.driver,
                        detail:
                          "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                      });
                      yield* Ref.set(transport.runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                      return yield* error;
                    }
                    const teardownExit = yield* runtimeState.runtime.terminateProcessGroup.pipe(
                      Effect.exit,
                    );
                    if (Exit.isFailure(teardownExit)) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: services.driver,
                        detail:
                          "ACP orphan runtime process-group teardown failed; the session is poisoned",
                        payload: Cause.squash(teardownExit.cause),
                      });
                      yield* Ref.set(transport.runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                      return yield* error;
                    }
                    yield* Ref.set(transport.runtimeRestartRequired, true);
                    yield* Ref.set(transport.runtimeTeardownState, { _tag: "Idle" });
                    yield* Deferred.succeed(teardownBarrier, undefined).pipe(Effect.ignore);
                  }
                  return undefined;
                }
                const teardownBarrier = hardRestart
                  ? yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>()
                  : null;
                if (teardownBarrier !== null) {
                  yield* transport.runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      yield* transport.awaitAdmittedNativeResponses;
                      const stoppedGeneration = yield* Ref.get(transport.runtimeCallbackGeneration);
                      yield* transport.quarantineNativeTransportAtGeneration(stoppedGeneration);
                      yield* Ref.set(transport.runtimeTeardownState, {
                        _tag: "InProgress",
                        completed: teardownBarrier,
                      });
                      yield* transport.advanceRuntimeCallbackGeneration;
                    }),
                  );
                }
                return {
                  context,
                  restartRuntime,
                  hardRestart,
                  teardownBarrier,
                  settledSoftInterrupt,
                };
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    sessionState.pendingStopCloseTurn = null;
                  }),
                ),
              );
              if (transition === undefined) return;
              const {
                context,
                restartRuntime,
                hardRestart,
                teardownBarrier,
                settledSoftInterrupt,
              } = transition;
              const poisonTeardown = Effect.fnUntraced(function* (
                detail: string,
                payload?: unknown,
              ) {
                const error = new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: services.driver,
                  detail,
                  ...(payload === undefined ? {} : { payload }),
                });
                yield* Ref.set(transport.runtimeTeardownState, { _tag: "Failed", error });
                yield* Deferred.fail(teardownBarrier!, error).pipe(Effect.ignore);
                return error;
              });
              const runTransition = Effect.gen(function* () {
                context.interrupted = true;
                if (hardRestart || turnInput.requestRuntimeRestart === true) {
                  yield* turnCompletion.quarantineStoppedRun();
                }
                // A settled soft interrupt keeps background subagents, and with them their MCP calls.
                yield* approvals.cancelPendingRuntimeRequests({
                  stopMcpCalls: !settledSoftInterrupt,
                });
                // Finalize before killing so projection catches up and concurrent interrupts see activeTurn cleared.
                if (
                  (hardRestart || context.promptSettled || settledSoftInterrupt) &&
                  !context.finalized
                ) {
                  yield* turnCompletion.finalizeTurn(context, "interrupted");
                }
                if (hardRestart) {
                  if (runtimeState.runtime.terminateProcessGroup === undefined) {
                    return yield* poisonTeardown(
                      "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                    ).pipe(Effect.flatMap(Effect.fail));
                  }
                  const teardownExit = yield* runtimeState.runtime.terminateProcessGroup!.pipe(
                    Effect.exit,
                  );
                  if (Exit.isFailure(teardownExit)) {
                    return yield* poisonTeardown(
                      "ACP runtime process-group teardown failed; the session is poisoned",
                      Cause.squash(teardownExit.cause),
                    ).pipe(Effect.flatMap(Effect.fail));
                  }
                  yield* Ref.set(transport.runtimeRestartRequired, true);
                  yield* Ref.set(transport.runtimeTeardownState, { _tag: "Idle" });
                  yield* Deferred.succeed(teardownBarrier!, undefined).pipe(Effect.ignore);
                } else {
                  // Settled soft interrupts have no prompt to cancel; cancel could kill background subagents.
                  if (
                    !settledSoftInterrupt &&
                    (yield* turnCompletion.promptStillRunsAfterHold(context))
                  ) {
                    yield* runtimeState.runtime.cancel;
                  }
                  if (restartRuntime && services.flavor.restartRuntimeAfterInterrupt === true) {
                    yield* Ref.set(transport.runtimeRestartRequired, true);
                  }
                }
                const stopped = yield* Deferred.await(context.completed).pipe(
                  Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS),
                );
                // The turn stays open: the agent may still be working, and the user
                // decides whether to Force stop it.
                if (Option.isNone(stopped)) {
                  return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                    driver: services.driver,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                    timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                  });
                }
              });
              if (!hardRestart) {
                return yield* restore(runTransition);
              }
              return yield* runTransition.pipe(
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    const state = yield* Ref.get(transport.runtimeTeardownState);
                    if (state._tag === "InProgress") {
                      yield* poisonTeardown(
                        "ACP hard teardown failed unexpectedly; the session is poisoned",
                        Cause.squash(cause),
                      );
                    }
                    return yield* Effect.failCause(cause);
                  }),
                ),
              );
            }).pipe(
              Effect.ensuring(transport.runtimeTransitionPermit.release(1)),
              Effect.forkIn(sessionContext.sessionScope, {
                startImmediately: true,
                uninterruptible: true,
              }),
            );
            return yield* restore(Fiber.join(transitionFiber)).pipe(
              Effect.onInterrupt(() =>
                Fiber.interrupt(transitionFiber).pipe(Effect.forkDetach, Effect.asVoid),
              ),
            );
          }),
        );
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterInterruptTimeoutError"
              ? cause
              : new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: services.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                  cause,
                }),
          ),
        ),
    ),
    respondToRuntimeRequest: (requestInput) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* restore(transport.runtimeTransitionPermit.take(1));
          return yield* Effect.gen(function* () {
            yield* transport.awaitRuntimeTeardown();
            const generation = yield* Ref.get(transport.runtimeCallbackGeneration);
            const pending = (yield* Ref.get(transport.pendingRuntimeRequests)).get(
              String(requestInput.requestId),
            );
            if (pending === undefined || pending.generation !== generation) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: services.driver,
                detail: `No pending ACP runtime request ${requestInput.requestId}`,
              });
            }
            const settled =
              pending.type === "user_input"
                ? yield* Deferred.succeed(pending.answers, requestInput.answers ?? null)
                : requestInput.decision === undefined
                  ? yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: services.driver,
                      detail: `ACP approval request ${requestInput.requestId} requires a decision`,
                    })
                  : yield* Deferred.succeed(pending.decision, {
                      decision: requestInput.decision,
                      ...(requestInput.approvedCommandPrefix === undefined
                        ? {}
                        : { approvedCommandPrefix: requestInput.approvedCommandPrefix }),
                    });
            if (!settled) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: services.driver,
                detail: `ACP runtime request ${requestInput.requestId} was already resolved`,
              });
            }
            yield* transport.awaitNativeResponseAcknowledgements([
              [pending.transportRequestId, pending.nativeResponseAcknowledgement],
            ]);
            yield* Deferred.await(pending.nativeResponseAcknowledgement);
          }).pipe(Effect.ensuring(transport.runtimeTransitionPermit.release(1)));
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: services.driver,
              requestId: requestInput.requestId,
              cause,
            }),
        ),
      ),
    readThreadSnapshot: Effect.fn("AcpAdapterV2.readThreadSnapshot")(
      function* (snapshotInput) {
        return yield* transport.runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            yield* transport.awaitRuntimeTeardown();
            sessionContext.useProviderThreadIdentity(snapshotInput.providerThread);
            yield* runtimeLifecycle.restartRuntimeAfterTeardownIfRequired(
              snapshotInput.providerThread.appThreadId,
            );
            const sessionId = yield* nativeThreadId(services.driver, snapshotInput.providerThread);
            if ((yield* Ref.get(sessionState.activeSessionId)) !== sessionId) {
              if (!configuration.capabilities.threads.canReadThreadSnapshot) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: services.driver,
                  detail: "ACP driver does not support session/load snapshots",
                });
              }
              yield* Ref.set(transport.snapshot, emptySnapshotState());
              const mcpContext = yield* services.readMcpContext(
                snapshotInput.providerThread.appThreadId,
              );
              terminal.prepareTerminalEnvironment(mcpContext, sessionId);
              yield* Ref.set(sessionState.loadingSessionId, sessionId);
              const activated = yield* runtimeState.runtime
                .loadSession(sessionId, acpMcpActivation(mcpContext))
                .pipe(Effect.onError(() => Ref.set(sessionState.loadingSessionId, null)));
              terminal.rememberTerminalEnvironment(
                activated.sessionId,
                yield* services.readMcpContext(snapshotInput.providerThread.appThreadId),
              );
              yield* Ref.set(sessionState.activeSessionId, activated.sessionId);
              yield* Ref.set(sessionState.loadingSessionId, null);
              yield* sessionState.setActiveSessionSetup(activated);
              yield* Ref.set(sessionState.activeSelection, null);
              yield* Ref.set(sessionState.activeInteractionMode, null);
            }
            const state = yield* Ref.get(transport.snapshot);
            const messages = state.order.flatMap((key) => {
              const message = state.messages.get(key);
              return message === undefined ||
                (message.text.trim().length === 0 && message.attachments.length === 0)
                ? []
                : [message];
            });
            const now = yield* DateTime.now;
            return {
              providerThread: {
                ...snapshotInput.providerThread,
                providerSessionId: sessionContext.input.providerSessionId,
                status: "idle" as const,
                updatedAt: now,
              },
              providerTurns: [...(yield* Ref.get(transport.providerTurns)).values()],
              messages,
              reasoningMessageIds: [...state.reasoningIds],
              runtimeRequests: [],
              providerPayload: { protocol: ACP_PROTOCOL, sessionId },
            };
          }),
        );
      },
      (effect, snapshotInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: services.driver,
                providerThreadId: snapshotInput.providerThread.id,
                cause,
              }),
          ),
        ),
    ),
    rollbackThread: (rollbackInput) =>
      transport.runtimeTransitionPermit
        .withPermit(
          Effect.gen(function* () {
            const currentTurn = yield* Ref.get(sessionState.activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: services.driver,
                detail: `Cannot roll back ACP provider thread ${rollbackInput.providerThread.id} while turn ${currentTurn.providerTurnId} is active`,
              });
            }
            yield* transport.awaitRuntimeTeardown();
            sessionContext.itemIdentityVersion = 2;
            terminal.prepareTerminalEnvironment(
              yield* services.readMcpContext(rollbackInput.providerThread.appThreadId),
            );
            const replacement = yield* runtimeLifecycle
              .startReplacementAcpRuntime(rollbackInput.providerThread.appThreadId, (candidate) =>
                runtimeLifecycle.commitReplacementSession(
                  rollbackInput.providerThread.appThreadId,
                  candidate,
                ),
              )
              .pipe(Effect.retry({ times: 1 }));
            const retiredNativeId = rollbackInput.providerThread.nativeThreadRef?.nativeId?.trim();
            const existingHistorical =
              rollbackInput.providerThread.nativeMetadata?.historicalNativeIds ?? [];
            const nextHistoricalNativeIds =
              retiredNativeId &&
              retiredNativeId !== replacement.sessionId &&
              !existingHistorical.includes(retiredNativeId)
                ? [...existingHistorical, retiredNativeId]
                : existingHistorical;
            const now = yield* DateTime.now;
            return {
              providerThread: {
                ...rollbackInput.providerThread,
                nativeThreadRef: {
                  driver: services.driver,
                  nativeId: replacement.sessionId,
                  strength: "strong" as const,
                },
                nativeConversationHeadRef: null,
                nativeMetadata: {
                  ...rollbackInput.providerThread.nativeMetadata,
                  itemIdentityVersion: 2 as const,
                  ...(nextHistoricalNativeIds.length > 0
                    ? { historicalNativeIds: nextHistoricalNativeIds }
                    : {}),
                },
                status: "idle" as const,
                updatedAt: now,
              },
              providerTurns: [],
              messages: [],
              runtimeRequests: [],
            };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterRollbackThreadError({
                driver: services.driver,
                providerThreadId: rollbackInput.providerThread.id,
                checkpointId: rollbackInput.target.checkpointId,
                cause,
              }),
          ),
        ),
    forkThread: Effect.fn("AcpAdapterV2.forkThread")(
      function* (forkInput) {
        return yield* transport.runtimeTransitionPermit.withPermit(
          Effect.gen(function* () {
            yield* transport.awaitRuntimeTeardown();
            sessionContext.useProviderThreadIdentity(forkInput.sourceProviderThread);
            yield* runtimeLifecycle.restartRuntimeAfterTeardownIfRequired(
              forkInput.sourceProviderThread.appThreadId,
            );
            if (!configuration.capabilities.threads.canForkThread) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: services.driver,
                detail: "ACP driver did not negotiate session/fork",
              });
            }
            const forkMeta = forkFromTurnMetaFor({
              driver: services.driver,
              flavor: services.flavor,
              canForkFromTurn: configuration.capabilities.threads.canForkFromTurn,
              forkInput,
            });
            if (forkMeta === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: services.driver,
                detail: "ACP session/fork can only fork the current session head",
              });
            }
            const sourceSessionId = yield* nativeThreadId(
              services.driver,
              forkInput.sourceProviderThread,
            );
            const mcpContext = yield* services.readMcpContext(forkInput.targetThreadId);
            terminal.prepareTerminalEnvironment(mcpContext);
            const forked = yield* runtimeState.runtime.forkSession(
              sourceSessionId,
              acpMcpActivation(mcpContext),
              forkMeta,
            );
            terminal.rememberTerminalEnvironment(
              forked.sessionId,
              yield* services.readMcpContext(forkInput.targetThreadId),
            );
            yield* Ref.set(sessionState.activeSessionId, forked.sessionId);
            yield* sessionState.setActiveSessionSetup(forked);
            yield* Ref.set(sessionState.activeSelection, null);
            yield* Ref.set(sessionState.activeInteractionMode, null);
            sessionContext.itemIdentityVersion = 2;
            const now = yield* DateTime.now;
            const providerThread = makeProviderThread({
              driver: services.driver,
              providerInstanceId: services.options.instanceId,
              idAllocator: services.idAllocator,
              appThreadId: forkInput.targetThreadId,
              providerSessionId: sessionContext.input.providerSessionId,
              nativeThreadId: forked.sessionId,
              itemIdentityVersion: 2,
              ...(forkInput.ownerNodeId === undefined
                ? {}
                : { ownerNodeId: forkInput.ownerNodeId }),
              forkedFrom: {
                providerThreadId: forkInput.sourceProviderThread.id,
                ...(forkInput.providerTurnId === undefined
                  ? {}
                  : { providerTurnId: forkInput.providerTurnId }),
              },
              now,
            });
            yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
              new Map(current).set(forked.sessionId, providerThread),
            );
            return providerThread;
          }),
        );
      },
      (effect, forkInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: services.driver,
                providerThreadId: forkInput.sourceProviderThread.id,
                cause,
              }),
          ),
        ),
    ),
  };
  return sessionRuntime;
}
