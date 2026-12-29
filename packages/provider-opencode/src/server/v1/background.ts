import type { ThreadId } from "@prismux/core-contracts";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { OPENCODE_PROVIDER } from "../protocol.js";
import type { OpenCodeV1Services } from "./services.js";
import type { OpenCodeWake, OpenCodeThreadState } from "./state.js";
import type { OpenCodeV1Subagents } from "./subagents.js";
import type { OpenCodeV1Transport } from "./transport.js";

export function makeOpenCodeV1Background(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
  subagents: OpenCodeV1Subagents,
) {
  const abortRootSession = (state: OpenCodeThreadState) =>
    transport
      .sdkCall("session.abort", { sessionID: state.nativeSessionId }, (signal) =>
        transport.client.session.abort({ sessionID: state.nativeSessionId }, { signal }),
      )
      .pipe(Effect.timeout("10 seconds"));

  // Native aborts target the whole session, so replacement admission waits for all cleanup.
  const cleanupSessionWork = Effect.fn("OpencodeAdapter.cleanupSessionWork")(function* (
    state: OpenCodeThreadState,
    rootAbort: Effect.Effect<
      unknown,
      | Effect.Error<ReturnType<typeof abortRootSession>>
      | ProviderAdapter.ProviderAdapterInterruptTimeoutError
    >,
  ) {
    const root = yield* rootAbort.pipe(Effect.result);
    const descendants = yield* transport
      .abortDescendants(state.nativeSessionId)
      .pipe(Effect.result);
    yield* subagents.interruptLaunchedSubagents(state.nativeSessionId);
    if (root._tag === "Failure") return yield* root.failure;
    if (descendants._tag === "Failure") return yield* descendants.failure;
  });

  const cancelWake = Effect.fn("OpencodeAdapter.cancelWake")(
    function* (state: OpenCodeThreadState, wake: OpenCodeWake) {
      if (transport.closing || transport.nativeStreamFailure !== null || state.wake !== wake)
        return;
      wake.cancelling = true;
      // prompt.ts publishes its user message before run-state.ts registers a cancellable runner.
      // A noReply prompt saves one and never runs, so an undecided wake is aborted anyway.
      const running =
        wake.offered ||
        (yield* Deferred.await(wake.admission).pipe(
          Effect.timeoutOption("10 seconds"),
          Effect.map(Option.getOrElse(() => true)),
        ));
      yield* cleanupSessionWork(state, running ? abortRootSession(state) : Effect.void).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            if (yield* Deferred.isDone(wake.settled)) return;
            transport.nativeStreamFailure = makeProviderFailure({
              message:
                "OpenCode cancellation failed before native idle; reconnect the provider session.",
              class: "transport_error",
            });
            yield* transport.updateProviderSession("error", transport.nativeStreamFailure.message);
          }),
        ),
      );
    },
    (effect, state, wake) =>
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (state.wake === wake) state.wake = null;
          }),
        ),
      ),
  );

  const stopWake = (state: OpenCodeThreadState, wake: OpenCodeWake) =>
    state.lifecyclePermit.withPermit(cancelWake(state, wake).pipe(Effect.ignore({ log: true })));

  const offerWake = (state: OpenCodeThreadState, wake: OpenCodeWake, threadId: ThreadId) =>
    services.continuationRequests.offer({
      threadId,
      providerThreadId: state.providerThread.id,
      driver: OPENCODE_PROVIDER,
      detail: null,
      delivery: "adapter_buffered",
      dispatchIfCurrent: (dispatch) =>
        transport.eventPermit.withPermit(
          Effect.suspend(() =>
            state.wake === wake &&
            !wake.cancelling &&
            !transport.closing &&
            transport.nativeStreamFailure === null
              ? Effect.asSome(dispatch)
              : Effect.succeedNone,
          ),
        ),
      clearIfCurrent: () => stopWake(state, wake),
      onRunEndedWithoutStarting: () => stopWake(state, wake),
    });
  return { abortRootSession, cleanupSessionWork, cancelWake, stopWake, offerWake };
}
export type OpenCodeV1Background = ReturnType<typeof makeOpenCodeV1Background>;
