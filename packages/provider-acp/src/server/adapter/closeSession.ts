import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type { AcpBackground } from "./background.js";
import type { AcpConfiguration } from "./configureSession.js";
import type { AcpRuntimeState } from "./runtimeState.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpTransport } from "./transport.js";
import type { AcpTurnCompletion } from "./turnCompletion.js";

export const makeAcpCloseSession = Effect.fnUntraced(function* ({
  services,
  sessionState,
  transport,
  background,
  runtimeState,
  turnCompletion,
  configuration,
}: {
  readonly services: AcpServices;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly turnCompletion: AcpTurnCompletion;
  readonly configuration: AcpConfiguration;
}) {
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* background.continuationPermit.withPermit(
        Effect.gen(function* () {
          yield* Ref.set(background.continuationClosed, true);
          yield* Ref.update(background.continuationGeneration, (value) => value + 1);
        }),
      );
      // A session released mid-prompt (worktree handoff) never sees its prompt settle.
      const openTurn = yield* Ref.get(sessionState.activeTurn);
      if (openTurn !== null && !openTurn.finalized) {
        openTurn.interrupted = true;
        yield* turnCompletion.finalizeTurn(openTurn, "interrupted");
      }
      const requests = [...(yield* Ref.get(transport.pendingRuntimeRequests)).values()];
      yield* Effect.forEach(
        requests,
        (request) =>
          request.type === "approval"
            ? Deferred.succeed(request.decision, { decision: "cancel" }).pipe(Effect.ignore)
            : Deferred.succeed(request.answers, null).pipe(Effect.ignore),
        { discard: true },
      );
      const closingError = new EffectAcpErrors.AcpTransportError({
        detail: "The ACP session closed before its admitted response reached the transport",
        cause: "ACP session transport closed",
      });
      yield* Effect.forEach(
        requests,
        (request) => Deferred.fail(request.nativeResponseAcknowledgement, closingError),
        { discard: true },
      );
      const transportHadOutstandingResponses = yield* transport.closeNativeTransport;
      const sessionCapabilities =
        configuration.started.initializeResult.agentCapabilities?.sessionCapabilities;
      if (sessionCapabilities?.close != null) {
        yield* transport.runtimeTransitionPermit.withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            const teardownState = yield* Ref.get(transport.runtimeTeardownState);
            const restartRequired = yield* Ref.get(transport.runtimeRestartRequired);
            if (
              teardownState._tag === "Idle" &&
              !restartRequired &&
              !transportHadOutstandingResponses
            ) {
              // Finalizers can't be interrupted, so an agent that never
              // answers would keep its process and this scope open.
              yield* runtimeState.runtime
                .closeSession()
                .pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
            }
          }),
        );
      }
      if (services.flavor.assertComplete !== undefined) {
        yield* services.flavor.assertComplete.pipe(Effect.orDie);
      }
      sessionState.sessionCommandPrefixes.clearAll();
      if (runtimeState.runtimeScope !== undefined) {
        yield* Scope.close(runtimeState.runtimeScope, Exit.void).pipe(Effect.ignore);
      }
    }),
  );
});
