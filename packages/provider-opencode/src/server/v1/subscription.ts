import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as OpenCodeRuntime from "../OpenCodeRuntime.js";
import type { OpenCodeV1Routing } from "./routing.js";
import type { OpenCodeV1Settlement } from "./settlement.js";
import type { OpenCodeV1Subagents } from "./subagents.js";
import type { OpenCodeV1Transport } from "./transport.js";

export const makeOpenCodeV1Stream = Effect.fnUntraced(function* (
  transport: OpenCodeV1Transport,
  subagents: OpenCodeV1Subagents,
  settlement: OpenCodeV1Settlement,
  routing: OpenCodeV1Routing,
) {
  const subscription = yield* transport.sdkCall("event.subscribe", {}, () =>
    transport.client.event.subscribe(undefined, { signal: transport.abortController.signal }),
  );
  yield* Scope.addFinalizer(
    transport.scope,
    Effect.sync(() => transport.abortController.abort()),
  );
  yield* Stream.fromAsyncIterable(
    subscription.stream,
    (cause) =>
      new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "event.subscribe",
        detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
        cause,
      }),
  ).pipe(
    Stream.runForEach(routing.handleEvent),
    Effect.exit,
    Effect.flatMap((exit) =>
      Effect.gen(function* () {
        transport.busySessionIds.clear();
        transport.unstartedSessionIds.clear();
        transport.sessionErrorOutcomes.clear();
        transport.sessionCommandPrefixes.clearAll();
        if (transport.closing || transport.abortController.signal.aborted) return;
        const detail = Exit.isSuccess(exit)
          ? "OpenCode event stream ended unexpectedly."
          : OpenCodeRuntime.openCodeRuntimeErrorDetail(Cause.squash(exit.cause));
        transport.nativeStreamFailure = makeProviderFailure({
          message: detail,
          class: "transport_error",
        });
        yield* transport.updateProviderSession("error", detail);
        for (const state of transport.threads.values()) {
          // No continuation can admit a wake this stream will never finish.
          state.wake = null;
          if (state.activeTurn !== null)
            yield* settlement.finalizeTurn(state, state.activeTurn, "failed", {
              failure: makeProviderFailure({ message: detail, class: "transport_error" }),
              threadDisposition: "broken",
            });
          yield* subagents.settleLaunchedSubagents(state.nativeSessionId, "failed");
        }
        yield* Queue.end(transport.events);
      }),
    ),
    Effect.forkIn(transport.scope),
  );

  if (!transport.connection.external && transport.connection.exitCode !== null) {
    yield* transport.connection.exitCode.pipe(
      Effect.flatMap((code) =>
        transport.abortController.signal.aborted
          ? Effect.void
          : Effect.gen(function* () {
              const detail = `OpenCode server exited unexpectedly (${code}).`;
              transport.nativeStreamFailure = makeProviderFailure({
                message: detail,
                class: "transport_error",
              });
              yield* transport.updateProviderSession("error", detail);
              for (const state of transport.threads.values()) {
                state.wake = null;
                if (state.activeTurn !== null) {
                  yield* settlement.finalizeTurn(state, state.activeTurn, "failed", {
                    failure: makeProviderFailure({
                      message: detail,
                      class: "transport_error",
                    }),
                    threadDisposition: "broken",
                  });
                }
              }
            }),
      ),
      Effect.forkIn(transport.scope),
    );
  }

  if (transport.connection.external) {
    yield* Scope.addFinalizer(
      transport.scope,
      Effect.suspend(() =>
        Effect.forEach(
          Array.from(transport.threads.values()).filter((state) => state.parentSubagent === null),
          (state) =>
            transport
              .sdkCall("session.abort", { sessionID: state.nativeSessionId }, (signal) =>
                transport.client.session.abort({ sessionID: state.nativeSessionId }, { signal }),
              )
              .pipe(
                Effect.timeout("1 second"),
                Effect.ignore({ log: true }),
                Effect.andThen(
                  transport
                    .abortDescendants(state.nativeSessionId)
                    .pipe(Effect.timeout("1 second"), Effect.ignore({ log: true })),
                ),
              ),
          { concurrency: 8, discard: true },
        ),
      ),
    );
  }

  yield* Scope.addFinalizer(
    transport.scope,
    Effect.sync(() => {
      transport.closing = true;
      for (const state of transport.threads.values()) state.wake = null;
    }),
  );
});
