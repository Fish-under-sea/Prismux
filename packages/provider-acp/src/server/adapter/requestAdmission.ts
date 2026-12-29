import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type { AcpBackground } from "./background.js";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.js";
import { acpUnfinishedStopMessage } from "./providerIdentity.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpTransport } from "./transport.js";
import type { AcpTurnCompletion } from "./turnCompletion.js";
import type { ActiveAcpTurn } from "./turnState.js";

export function makeAcpRequestAdmission({
  services,
  sessionState,
  transport,
  background,
  backgroundSettlement,
  turnCompletion,
}: {
  readonly services: AcpServices;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly turnCompletion: AcpTurnCompletion;
}) {
  const idleErrorFailure = (error: EffectAcpSchema.PromptResponse["error"]) =>
    services.flavor.promptFailure?.(
      new EffectAcpErrors.AcpRequestError({
        code: error?.code ?? -32603,
        errorMessage: error?.message ?? "Provider turn failed.",
        ...(error?.data === undefined ? {} : { data: error.data }),
      }),
    ) ??
    makeProviderFailure({
      message: error?.message,
      code: error == null ? null : String(error.code),
      class: "provider_error",
    });

  const stopReasonFailure = (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    error: EffectAcpSchema.PromptResponse["error"],
  ) => {
    if (stopReason === "error") return idleErrorFailure(error);
    const message = acpUnfinishedStopMessage(stopReason);
    return message === undefined
      ? undefined
      : makeProviderFailure({ message, code: stopReason, class: "provider_error" });
  };

  const settleIdleWork = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
  ): Effect.fn.Return<void> {
    if (
      !sessionState.followsAgentWorkState ||
      context.finalized ||
      (!context.workAccepted && !context.interrupted) ||
      sessionState.agentWork?.state !== "idle" ||
      sessionState.agentRequests.size > 0
    )
      return;
    const work = sessionState.agentWork;
    // Native close sends cancelled idle before acknowledging the user's Stop.
    if (work.stopReason === "cancelled" && sessionState.pendingStopCloseTurn === context) {
      context.interrupted = true;
    }
    const failure = context.interrupted
      ? undefined
      : stopReasonFailure(work.stopReason, work.error);
    if (failure !== undefined)
      yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed");
    yield* turnCompletion.finalizeTurn(
      context,
      failure !== undefined
        ? "failed"
        : work.stopReason === "cancelled"
          ? "cancelled"
          : "completed",
      failure,
    );
  });

  const awaitRequestTurn = Effect.fnUntraced(function* (generation: number) {
    if (
      !sessionState.followsAgentWorkState &&
      !(sessionState.postSettleContinuationEnabled && services.flavor.wakeOnDetachedRequest)
    )
      return true;
    while (true) {
      const waiting = yield* transport.runRuntimeCallbackAtGeneration(
        generation,
        Effect.gen(function* () {
          if (yield* Ref.get(background.stoppedRunQuarantine)) return false;
          if ((yield* Ref.get(sessionState.activeTurn)) !== null) return null;
          const sessionId = yield* Ref.get(sessionState.activeSessionId);
          if (sessionId !== null) yield* background.offerContinuationRun(sessionId);
          return sessionState.turnAttached;
        }),
      );
      if (Option.isNone(waiting)) return yield* Effect.never;
      if (waiting.value === false) return false;
      if (waiting.value === null) return true;
      if (!(yield* Deferred.await(waiting.value))) return false;
    }
  });

  const holdingAgentRequest =
    (generation: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() =>
        !sessionState.followsAgentWorkState &&
        !(sessionState.postSettleContinuationEnabled && services.flavor.wakeOnDetachedRequest)
          ? effect
          : Effect.acquireUseRelease(
              transport.runRuntimeCallbackAtGeneration(
                generation,
                Effect.sync(() => {
                  const token = {};
                  sessionState.agentRequests.add(token);
                  return token;
                }),
              ),
              (token) => (Option.isNone(token) ? Effect.never : effect),
              (token) =>
                transport
                  .runRuntimeCallbackAtGeneration(
                    generation,
                    Effect.gen(function* () {
                      if (Option.isSome(token)) sessionState.agentRequests.delete(token.value);
                      const context = yield* Ref.get(sessionState.activeTurn);
                      if (context !== null) yield* settleIdleWork(context);
                      if (context !== null && services.flavor.wakeOnDetachedRequest) {
                        // The agent goes on with its reply once the request is answered.
                        if (services.flavor.replyEndsWithUsageUpdate === true)
                          context.replyOpen = true;
                        yield* backgroundSettlement.rearmDeferredFinalize(context);
                      }
                    }),
                  )
                  .pipe(Effect.asVoid),
            ),
      );
  return { stopReasonFailure, settleIdleWork, awaitRequestTurn, holdingAgentRequest };
}
export type AcpRequestAdmission = ReturnType<typeof makeAcpRequestAdmission>;
