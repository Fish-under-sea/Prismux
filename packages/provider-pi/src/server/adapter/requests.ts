import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import type { PiCompactCommand } from "../commands.ts";
import { piRecordField as recordField, type PiRpcError, type PiRpcRecord } from "../rpc.ts";
import { PI_REQUEST_TIMEOUT_MS, PI_SESSION_TIMEOUT_MS, MAX_EXTENSION_STATUSES } from "./limits.ts";
import { PI_PROVIDER, type PiServices } from "./services.ts";
import type { PiSession } from "./session.ts";
import type { PiUpdates } from "./sessionUpdates.ts";
import type { PendingPiPrompt, PiPromptSend } from "./turnState.ts";

export function makePiRequests(services: PiServices, session: PiSession, updates: PiUpdates) {
  const sendPrompt = Effect.fnUntraced(function* (prompt: PiPromptSend) {
    if (session.nativeCompacting) {
      session.heldPrompts.push(prompt);
      return;
    }
    const id = `prismux-prompt-${session.nextPromptId++}`;
    yield* session.connection.send({ ...prompt.record, id });
    session.pendingPromptResponsesDrained ??= yield* Deferred.make<
      void,
      ProviderAdapter.ProviderAdapterProtocolError
    >();
    session.pendingPromptResponses.push({ ...prompt, id });
  });

  const compactRpcRecord = (command: PiCompactCommand): PiRpcRecord =>
    command.customInstructions === undefined
      ? { type: "compact" }
      : { type: "compact", customInstructions: command.customInstructions };

  const request = Effect.fnUntraced(function* (
    record: PiRpcRecord,
    timeoutMs = PI_REQUEST_TIMEOUT_MS,
  ) {
    if (!session.initialActivationPending || session.initialRequestStarted)
      return yield* session.connection.request(record, timeoutMs);
    session.initialRequestStarted = true;
    return yield* session.connection.request(record, timeoutMs).pipe(
      Effect.catchTags({
        PiRpcError: Effect.fn("PiAdapter.recoverSpawnSession")(function* (error: PiRpcError) {
          if (
            session.closed ||
            session.stopRequested ||
            session.unsolicitedActivityDetected ||
            (error.operation !== "read" && error.operation !== "write")
          )
            return yield* error;
          // Pi can exit on an unusable --session before RPC starts.
          // Finish failing its queue before retiring the readers.
          yield* Queue.fail(session.connection.events, error);
          yield* Scope.close(session.started.scope, Exit.void);
          yield* session.sessionEventPermit.withPermits(1)(
            cancelPendingPrompts(yield* DateTime.now),
          );
          session.started = yield* session
            .startConnection()
            .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner));
          session.connection = session.started.connection;
          if (session.closed || session.stopRequested) {
            yield* session.connection.terminate;
            return yield* error;
          }
          return yield* session.connection.request(record, timeoutMs);
        }),
      }),
      Effect.ensuring(
        Effect.gen(function* () {
          session.initialActivationPending = false;
          yield* Deferred.succeed(session.initialActivationDone, undefined);
        }),
      ),
    );
  });

  const lifecycleRequest = Effect.fn("PiAdapter.lifecycleRequest")(
    function* (record: PiRpcRecord) {
      if (session.extensionStatusReset !== null)
        return yield* services.protocolError("A Pi session lifecycle request is already pending");
      const reset = {
        previous: session.sessionEntity.extensionStatuses ?? [],
        touched: new Set<string>(),
        ready: yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>(),
      };
      session.extensionStatusReset = reset;
      return yield* Effect.gen(function* () {
        // RPC responses bypass the pump. Reset after all earlier native notifications.
        if (
          !(yield* Queue.offer(session.connection.events, {
            type: "prismux.extension_status_reset",
            reset,
          }))
        )
          return yield* services.protocolError("Pi transport closed during status reset");
        yield* Deferred.await(reset.ready);
        const result = yield* request(record, PI_SESSION_TIMEOUT_MS);
        if (recordField(result, "cancelled") === true) {
          yield* session.sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              if (session.closed || session.stopRequested) return;
              const current = session.sessionEntity.extensionStatuses ?? [];
              // A veto keeps the old session. Preserve updates and clears from its lifecycle hooks.
              const restored = reset.previous.flatMap((status) => {
                if (!reset.touched.has(status.key)) return [status];
                const updated = current.find((candidate) => candidate.key === status.key);
                return updated === undefined ? [] : [updated];
              });
              restored.push(
                ...current.filter(
                  (status) => !reset.previous.some((previous) => previous.key === status.key),
                ),
              );
              const statuses = restored.slice(0, MAX_EXTENSION_STATUSES);
              if (
                statuses.length === current.length &&
                statuses.every(
                  (status, index) =>
                    status.key === current[index]?.key && status.text === current[index]?.text,
                )
              )
                return;
              session.sessionEntity = { ...session.sessionEntity, extensionStatuses: statuses };
              yield* updates.updateProviderSession(session.sessionEntity.status);
            }),
          );
        }
        return result;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (session.extensionStatusReset === reset) session.extensionStatusReset = null;
          }),
        ),
      );
    },
    (effect, record) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Pi session lifecycle request failed", {
            providerSessionId: session.input.providerSessionId,
            operation: record["type"],
            errorTag: error._tag,
          }),
        ),
        // A failed lifecycle RPC can leave Pi's previous native session disposed.
        Effect.tapError((error) =>
          error._tag === "PiRpcError" || error._tag === "PiRpcTimeoutError"
            ? session.connection.terminate
            : Effect.void,
        ),
        Effect.onInterrupt(() => session.connection.terminate),
      ),
  );

  const cancelPrompt = Effect.fn("PiAdapter.cancelPrompt")(function* (
    pending: PendingPiPrompt,
    resolvedAt: DateTime.Utc,
  ) {
    if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
    yield* session.connection
      .send({
        type: "extension_ui_response",
        id: pending.nativeRequestId,
        cancelled: true,
      })
      .pipe(Effect.ignore);
    pending.runtimeRequest = {
      ...pending.runtimeRequest,
      status: "cancelled",
      resolvedAt,
    };
    yield* updates.emit({
      type: "runtime_request.updated",
      driver: PI_PROVIDER,
      threadId: pending.node.threadId,
      runtimeRequest: pending.runtimeRequest,
    });
    yield* updates.emit({
      type: "node.updated",
      driver: PI_PROVIDER,
      node: { ...pending.node, status: "cancelled", completedAt: resolvedAt },
    });
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...pending.turnItem,
        status: "cancelled",
        completedAt: resolvedAt,
        updatedAt: resolvedAt,
      },
    });
  });

  const cancelPendingPrompts = Effect.fn("PiAdapter.cancelPendingPrompts")(function* (
    resolvedAt: DateTime.Utc,
  ) {
    const pending = Array.from(session.pendingPrompts.values());
    session.pendingPrompts.clear();
    session.customAnswerFollowUps.clear();
    yield* Effect.forEach(pending, (prompt) => cancelPrompt(prompt, resolvedAt), {
      discard: true,
    });
  });
  return {
    sendPrompt,
    compactRpcRecord,
    request,
    lifecycleRequest,
    cancelPrompt,
    cancelPendingPrompts,
  };
}
export type PiRequests = ReturnType<typeof makePiRequests>;
