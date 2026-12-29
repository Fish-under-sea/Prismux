import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { CodexCapacityRecovery } from "./capacityRecovery.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnCompletion } from "./turnCompletion.ts";
import { mapCodexTurnStatus, codexTimestamp } from "./protocol.ts";

export const registerCodexCompletionNotifications = Effect.fnUntraced(function* (
  { client, threadsAwaitingContextRestore, restoreAdditionalContext, scope }: CodexConnection,
  { activeTurns, interruptingNativeTurns }: CodexSessionState,
  { finalizeCodexTurn }: CodexTurnCompletion,
  { retryCapacityFailure }: CodexCapacityRecovery,
) {
  yield* client.handleServerNotification("turn/completed", (payload) =>
    Effect.gen(function* () {
      const compacted = yield* Ref.modify(threadsAwaitingContextRestore, (current) => {
        if (!current.has(payload.threadId)) return [false, current] as const;
        const next = new Set(current);
        next.delete(payload.threadId);
        return [true, next] as const;
      });
      if (compacted)
        // Fork requests off the notification reader so it can read their responses.
        yield* restoreAdditionalContext(payload.threadId).pipe(
          Effect.forkIn(scope, { startImmediately: true }),
        );
      const context = (yield* Ref.get(activeTurns)).get(payload.turn.id);
      if (context === undefined) {
        return;
      }
      const nativeStatus = mapCodexTurnStatus(payload.turn.status);
      const status =
        nativeStatus === "completed" &&
        (yield* Ref.get(interruptingNativeTurns)).has(payload.turn.id)
          ? "interrupted"
          : nativeStatus;
      const terminal = {
        context,
        nativeTurnId: payload.turn.id,
        status,
        completedAt: codexTimestamp(payload.turn.completedAt),
        ...(payload.turn.error?.message === undefined
          ? {}
          : {
              failureMessage: payload.turn.error.message,
              ...(payload.turn.error.codexErrorInfo == null
                ? {}
                : { failureErrorInfo: payload.turn.error.codexErrorInfo }),
            }),
      };
      if (!(yield* retryCapacityFailure(terminal))) yield* finalizeCodexTurn(terminal);
    }),
  );
});
