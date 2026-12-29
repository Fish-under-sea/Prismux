import type { OrchestrationV2ProviderThreadNativeMetadata } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import type * as EffectAcpErrors from "@prismux/effect-acp/errors";
import { providerMessageTextWithAttachmentPaths } from "@prismux/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.js";
import type { AcpConfiguration } from "./configureSession.js";
import type { AcpAdapterV2Flavor } from "./flavor.js";
import type { AcpSessionContext } from "./identities.js";
import type { AcpPlanning } from "./planning.js";
import type { AcpPostSettleEvents } from "./postSettleEvents.js";
import type { AcpInactivity } from "./promptInactivity.js";
import type { AcpPrompts } from "./promptParts.js";
import { sendPromptWhenIdle } from "./promptPolicy.js";
import type { AcpRequestAdmission } from "./requestAdmission.js";
import type { AcpRuntimeState } from "./runtimeState.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpStreams } from "./textStreams.js";
import type { AcpTransport } from "./transport.js";
import type { AcpTurnCompletion } from "./turnCompletion.js";
import type { ActiveAcpTurn } from "./turnState.js";
import { addAcpUsage } from "./usageModel.js";

export function makeAcpPromptDelivery({
  services,
  sessionContext,
  sessionState,
  transport,
  runtimeState,
  planning,
  streams,
  backgroundSettlement,
  postSettleEvents,
  turnCompletion,
  requestAdmission,
  configuration,
  inactivity,
  prompts,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly runtimeState: AcpRuntimeState;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly postSettleEvents: AcpPostSettleEvents;
  readonly turnCompletion: AcpTurnCompletion;
  readonly requestAdmission: AcpRequestAdmission;
  readonly configuration: AcpConfiguration;
  readonly inactivity: AcpInactivity;
  readonly prompts: AcpPrompts;
}) {
  /** Follows a turn's `session/prompt`; a prompt-steer's prompt supersedes the one before. */
  const followPrompt = (
    context: ActiveAcpTurn,
    prompt: (
      superseded: () => boolean,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
    settle: {
      readonly generation: number;
      readonly checkPromptOutcome:
        | Effect.Success<ReturnType<NonNullable<AcpAdapterV2Flavor["watchPromptOutcome"]>>>
        | undefined;
      readonly promptParts: Effect.Success<ReturnType<typeof prompts.resolvePromptParts>> | null;
      readonly compactSession: AcpAdapterV2Flavor["compactSession"];
    },
  ): Effect.Effect<void> => {
    const sequence = ++context.promptSequence;
    const superseded = () => context.promptSequence !== sequence;
    return prompt(superseded).pipe(
      // Settle the wire before the completion callback's permit so a settled-soft
      // Stop sees the native return. Capture usage only before finalize: a late
      // response must not flip a settled turn.
      Effect.tap((result) =>
        Effect.suspend(() => {
          if (services.flavor.reportsPerTurnPromptUsage === true && !context.finalized) {
            context.promptUsage = addAcpUsage(context.promptUsage, result.usage);
          }
          return superseded()
            ? Effect.void
            : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid);
        }),
      ),
      Effect.tap(() => services.options.testHooks?.afterPromptWireSettled?.() ?? Effect.void),
      Effect.flatMap((result) =>
        transport
          .runRuntimeCallbackAtGeneration(
            settle.generation,
            Effect.gen(function* () {
              // Record delivery only for this runtime: a replacement can reuse the session id.
              // Grok cancels locally, refusals discard the prompt, and errors need a retry.
              // Native compaction sends no prompt, and the compacted session needs the notes.
              if (settle.compactSession !== undefined) {
                yield* sessionState.markSessionCompacted(context.nativeThreadId);
              } else if (
                result.stopReason !== "cancelled" &&
                result.stopReason !== "refusal" &&
                result.stopReason !== "error"
              ) {
                const promptParts = settle.promptParts;
                yield* Ref.update(sessionState.promptInstructionStates, (current) => {
                  if (promptParts?.instructionState === undefined) return current;
                  const updated = new Map(current);
                  updated.set(context.nativeThreadId, promptParts.instructionState);
                  return updated;
                });
                yield* Ref.update(sessionState.promptRuntimeInstructions, (current) => {
                  if (promptParts?.runtimeInstructions === undefined) return current;
                  const updated = new Map(current);
                  updated.set(context.nativeThreadId, promptParts.runtimeInstructions);
                  return updated;
                });
                if (
                  promptParts?.instructionState !== undefined ||
                  promptParts?.runtimeInstructions !== undefined
                ) {
                  const nextNativeMetadata: OrchestrationV2ProviderThreadNativeMetadata = {
                    ...context.nativeMetadata,
                    ...(promptParts?.instructionState !== undefined
                      ? { acpNotesDelivered: true }
                      : {}),
                    ...(promptParts?.runtimeInstructions !== undefined
                      ? { acpFrozenRuntimeInstructions: promptParts.runtimeInstructions }
                      : {}),
                  };
                  context.nativeMetadata = nextNativeMetadata;
                  yield* Ref.update(sessionState.nativeMetadataBySessionId, (current) =>
                    new Map(current).set(context.nativeThreadId, nextNativeMetadata),
                  );
                }
                yield* Ref.update(sessionState.compactionMarkers, (current) => {
                  if (promptParts?.instructionState === undefined) return current;
                  const observedMarker = promptParts.compactionMarker;
                  if (
                    observedMarker === undefined ||
                    current.get(context.nativeThreadId) !== observedMarker
                  )
                    return current;
                  const updated = new Map(current);
                  updated.delete(context.nativeThreadId);
                  return updated;
                });
              }
              if (context.finalized || sessionState.followsAgentWorkState || superseded()) return;
              // ACP v2 reports a failed prompt through its idle stop reason, not an RPC error.
              const hiddenFailure =
                settle.checkPromptOutcome === undefined ||
                context.interrupted ||
                result.stopReason === "error" ||
                result.stopReason === "cancelled"
                  ? undefined
                  : yield* settle.checkPromptOutcome(result);
              const resumeWith = hiddenFailure?.resumeWith;
              if (
                hiddenFailure !== undefined &&
                resumeWith !== undefined &&
                configuration.steersWithPrompt &&
                !context.outcomeResumed
              ) {
                context.outcomeResumed = true;
                yield* planning.reportProviderRetry({
                  sessionId: context.nativeThreadId,
                  failure: hiddenFailure.failure,
                });
                yield* steerWithPrompt({
                  threadId: context.input.threadId,
                  runId: context.input.runId,
                  providerThread: context.input.providerThread,
                  providerTurnId: context.providerTurnId,
                  message: { ...context.input.message, text: resumeWith, attachments: [] },
                }).pipe(
                  Effect.catchCause(() =>
                    transport.runRuntimeCallbackAtGeneration(
                      settle.generation,
                      Effect.gen(function* () {
                        if (context.finalized || context.interrupted) return;
                        yield* Ref.set(transport.runtimeRestartRequired, true);
                        yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed");
                        yield* turnCompletion.finalizeTurn(
                          context,
                          "failed",
                          hiddenFailure.failure,
                          {
                            childTurnsContinue:
                              backgroundSettlement.hasSurvivingBackgroundWork(context),
                            threadDisposition: hiddenFailure.threadDisposition,
                          },
                        );
                      }),
                    ),
                  ),
                  Effect.forkIn(sessionContext.sessionScope),
                );
                return;
              }
              if (hiddenFailure !== undefined) {
                yield* Ref.set(transport.runtimeRestartRequired, true);
              }
              const failure =
                hiddenFailure?.failure ??
                (context.interrupted
                  ? undefined
                  : requestAdmission.stopReasonFailure(result.stopReason, result.error));
              const status =
                failure !== undefined
                  ? "failed"
                  : result.stopReason === "cancelled"
                    ? context.interrupted
                      ? "interrupted"
                      : "cancelled"
                    : "completed";
              if (sessionState.defersFinalizeForBackgroundWork && !context.interrupted) {
                context.promptSettled = true;
                context.promptSettledStatus = status;
                for (const [taskId, completion] of context.backgroundCommands) {
                  if (completion === null) continue;
                  yield* postSettleEvents.finishRegisteredBackgroundTool({ taskId, ...completion });
                }
              }
              if (failure !== undefined) {
                yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed");
                // Unlike an RPC failure, the agent survives an idle error, so its
                // background tools and subagents keep reporting to this run.
                yield* turnCompletion.finalizeTurn(context, "failed", failure, {
                  childTurnsContinue: backgroundSettlement.hasSurvivingBackgroundWork(context),
                  ...(hiddenFailure === undefined
                    ? {}
                    : { threadDisposition: hiddenFailure.threadDisposition }),
                });
                return;
              }
              yield* backgroundSettlement.idleReportedSubagents(context);
              if (context.finalized) return;
              const deferredBackgroundWork =
                sessionState.defersFinalizeForBackgroundWork &&
                !context.interrupted &&
                backgroundSettlement.hasDeferredBackgroundWork(context);
              const pendingReply =
                !deferredBackgroundWork &&
                sessionState.defersFinalizeForBackgroundWork &&
                status === "completed" &&
                !context.interrupted &&
                services.flavor.hasPendingReply !== undefined
                  ? yield* services.flavor.hasPendingReply(context.nativeThreadId)
                  : false;
              if (context.finalized) return;
              if (deferredBackgroundWork || pendingReply) {
                yield* streams.closeTextStreams(context);
                if (pendingReply) {
                  context.replyOpen = true;
                  yield* runtimeState.scheduleDeferredFinalize(context);
                }
                yield* (
                  services.options.testHooks?.afterPromptSettledWithBackgroundWork?.() ??
                    Effect.void
                );
                return;
              }
              yield* turnCompletion.finalizeTurn(context, status);
            }),
          )
          .pipe(
            Effect.andThen(
              () => services.options.testHooks?.afterPromptCallback?.() ?? Effect.void,
            ),
            Effect.asVoid,
          ),
      ),
      Effect.catchCause((cause) =>
        transport
          .runRuntimeCallbackAtGeneration(
            settle.generation,
            Effect.gen(function* () {
              if (context.finalized || superseded()) return;
              const error = Cause.findError(cause);
              // Native close rejects prompts cancelled before insertion with -32800.
              const interrupted =
                context.interrupted ||
                (sessionState.pendingStopCloseTurn === context &&
                  Result.isSuccess(error) &&
                  error.success._tag === "AcpRequestError" &&
                  error.success.code === -32800);
              const failure = Cause.squash(cause);
              // A resumed prompt stands in for an outcome failure, which always restarts.
              if (
                !interrupted &&
                (context.outcomeResumed ||
                  services.flavor.restartRuntimeAfterPromptError?.(failure) === true)
              ) {
                yield* Ref.set(transport.runtimeRestartRequired, true);
              }
              // An agent that answered with an error may still finish tools it started,
              // never pending ones; any other failure means its process or pipe is gone.
              const agentAnswered =
                Result.isSuccess(error) && error.success._tag === "AcpRequestError";
              if (!interrupted) {
                yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed", {
                  unstartedOnly: agentAnswered,
                });
              }
              yield* turnCompletion
                .finalizeTurn(
                  context,
                  interrupted ? "interrupted" : "failed",
                  services.flavor.promptFailure?.(failure) ??
                    makeProviderFailure({
                      cause: failure,
                      class: "provider_error",
                    }),
                )
                .pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.acp-prompt-failed", {
                      driver: services.driver,
                      providerSessionId: sessionContext.input.providerSessionId,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      cause,
                    }),
                  ),
                );
            }),
          )
          .pipe(Effect.asVoid),
      ),
    );
  };

  const steerWithPrompt = Effect.fn("AcpAdapterV2.steerWithPrompt")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) {
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: turnInput.message.text,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: services.host.resolveAttachmentPath,
      resolveExtractedTextPath: services.host.resolveExtractedTextPath,
    });
    const attachmentBlocks = yield* prompts.promptAttachmentBlocks(
      text,
      turnInput.message.attachments,
    );
    const [dispatched, context] = yield* transport.runtimeTransitionPermit.withPermit(
      Effect.gen(function* () {
        const context = yield* Ref.get(sessionState.activeTurn);
        if (
          context === null ||
          context.finalized ||
          context.interrupted ||
          context.providerTurnId !== turnInput.providerTurnId
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
          });
        }
        const generation = yield* Ref.get(transport.runtimeCallbackGeneration);
        const checkPromptOutcome =
          services.flavor.watchPromptOutcome === undefined
            ? undefined
            : yield* services.flavor.watchPromptOutcome(context.nativeThreadId);
        const dispatched = yield* Deferred.make<void, never>();
        const steered = yield* transport.runRuntimeCallbackAtGeneration(
          generation,
          Effect.gen(function* () {
            if (context.finalized || context.interrupted) return false;
            // The steer prompt carries the turn on, also past a prompt that already settled.
            const released = context.foregroundIdle;
            context.foregroundIdle = yield* Deferred.make<void>();
            if (yield* Deferred.isDone(context.promptWireSettled)) {
              context.promptWireSettled = yield* Deferred.make<void, never>();
            }
            context.promptSettled = false;
            context.promptSettledStatus = null;
            context.backgroundFinalizeGeneration += 1;
            context.promptSentAt = yield* Clock.currentTimeMillis;
            if (context.turnUsageWatcher === undefined) {
              context.stepTiming.startStep(context.promptSentAt);
            }
            context.lastProgressAt = context.promptSentAt;
            const watchdog = context.inactivityWatchdog;
            context.inactivityWatchdog = undefined;
            if (watchdog !== undefined) {
              yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
            }
            if (runtimeState.promptInactivityTimeoutMillis !== undefined) {
              context.inactivityWatchdog = yield* inactivity
                .watchPromptInactivity(
                  context,
                  generation,
                  runtimeState.promptInactivityTimeoutMillis,
                )
                .pipe(Effect.forkIn(sessionContext.sessionScope));
            }
            const releasedForSteer = context.foregroundIdle;
            yield* followPrompt(
              context,
              (superseded) =>
                sendPromptWhenIdle(
                  context,
                  () =>
                    runtimeState.runtime.prompt(
                      { prompt: [{ type: "text", text }, ...attachmentBlocks] },
                      { dispatched, released: releasedForSteer },
                    ),
                  superseded,
                ),
              {
                generation,
                checkPromptOutcome,
                promptParts: null,
                compactSession: undefined,
              },
            ).pipe(Effect.forkIn(sessionContext.sessionScope));
            yield* Deferred.succeed(released, undefined);
            return true;
          }),
        );
        if (!Option.contains(steered, true)) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: `Provider turn ${turnInput.providerTurnId} ended before it could be steered.`,
          });
        }
        return [dispatched, context] as const;
      }),
    );
    yield* Deferred.await(dispatched);
    // A wake run sent no prompt, so its inactivity watchdog waits for this one.
    yield* Deferred.succeed(context.promptDispatched, undefined);
  });
  return { followPrompt, steerWithPrompt };
}
export type AcpPromptDelivery = ReturnType<typeof makeAcpPromptDelivery>;
