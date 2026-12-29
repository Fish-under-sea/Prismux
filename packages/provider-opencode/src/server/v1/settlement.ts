import type { OrchestrationV2ProviderFailure } from "@prismux/core-contracts";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as OpenCodeRuntime from "../OpenCodeRuntime.js";
import { OPENCODE_PROVIDER } from "../protocol.js";
import { reconcileOpenCodePromptAdmissionStatus } from "./admission.js";
import type { OpenCodeV1Requests } from "./requests.js";
import { providerRef, unwrapData } from "./sdk.js";
import type { TerminalTurnStatus, ActiveOpenCodeTurn, OpenCodeThreadState } from "./state.js";
import type { OpenCodeV1Transport } from "./transport.js";
import type { OpenCodeV1Updates } from "./turnUpdates.js";

export function makeOpenCodeV1Settlement(
  transport: OpenCodeV1Transport,
  updates: OpenCodeV1Updates,
  requests: OpenCodeV1Requests,
) {
  const finalizeTurn = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    status: TerminalTurnStatus,
    terminal?: {
      readonly failure?: OrchestrationV2ProviderFailure;
      readonly threadDisposition?: "reusable" | "broken";
    },
  ) {
    // Once claimed, terminal publication must finish even if the routing budget expires.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (turn.finalized) return;
        if (transport.nativeStreamFailure !== null) {
          status = "failed";
          terminal = { failure: transport.nativeStreamFailure, threadDisposition: "broken" };
        }
        let lastError = transport.sessionEntity.lastError;
        if (status === "completed" && turn.contextOverflow !== null) {
          status = "failed";
          terminal = { failure: turn.contextOverflow };
          lastError = turn.contextOverflow.message;
        }
        turn.finalized = true;
        if (turn.priorWakeSettled !== null)
          yield* Deferred.succeed(turn.priorWakeSettled, undefined);
        const completedAt = yield* DateTime.now;
        for (const part of turn.parts.values()) {
          if (part.type === "text" || part.type === "reasoning") {
            yield* updates.emitTextPart(state, turn, part, true);
          }
        }
        for (const pending of Array.from(transport.pendingRequests.values())) {
          if (
            pending.turn.providerTurnId === turn.providerTurnId ||
            pending.nativeSessionId === state.nativeSessionId
          ) {
            yield* requests.resolveRuntimeRequest(pending.nativeRequestId, "cancelled");
          }
        }
        // Prompts read the catalog only for variants; a completed turn needs its context window.
        const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(turn.modelSelection.model);
        if (status === "completed" && turn.usage.lastStep !== null && parsedModel !== null) {
          yield* restore(
            OpenCodeRuntime.readOpenCodeCatalogModel(
              transport.client,
              parsedModel,
              undefined,
              transport.variantCache,
            ),
          ).pipe(Effect.exit);
        }
        yield* updates.emitProviderTurn(state, turn, status, completedAt);
        const threadDisposition = terminal?.threadDisposition ?? "reusable";
        yield* transport.updateProviderThread(state, {
          status: turn.isRoot ? "active" : threadDisposition === "broken" ? "error" : "idle",
          nativeConversationHeadRef:
            turn.nativeUserMessageId === null
              ? state.providerThread.nativeConversationHeadRef
              : providerRef(turn.nativeUserMessageId, "weak"),
        });
        state.activeTurn = null;
        if (!turn.isRoot) {
          yield* transport.emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: turn.rootNodeId,
              threadId: turn.threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: turn.rootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: providerRef(state.nativeSessionId),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: turn.startedAt,
              completedAt,
            },
          });
          return;
        }
        const anotherTurnIsActive = Array.from(transport.threads.values()).some(
          (candidate) => candidate.activeTurn?.isRoot === true,
        );
        yield* transport.updateProviderSession(
          anotherTurnIsActive ? "running" : status === "failed" ? "error" : "ready",
          status === "failed" ? lastError : null,
        );
        yield* transport.emitProviderEvent(
          status === "failed"
            ? {
                type: "turn.terminal",
                driver: OPENCODE_PROVIDER,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                runOrdinal: turn.runOrdinal,
                failureItemOrdinal: transport.itemOrdinal(
                  turn,
                  `terminal-failure:${turn.providerTurnId}`,
                ),
                status,
                failure:
                  terminal?.failure ??
                  makeProviderFailure({
                    message: transport.sessionEntity.lastError ?? undefined,
                    class: "provider_error",
                  }),
                threadDisposition,
              }
            : {
                type: "turn.terminal",
                driver: OPENCODE_PROVIDER,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                runOrdinal: turn.runOrdinal,
                status,
                failure: null,
                threadDisposition,
              },
        );
      }),
    );
  });

  // A call, not inline checks: TS keeps earlier narrowing of these mutable fields across yields.
  const turnIsLive = (state: OpenCodeThreadState, turn: ActiveOpenCodeTurn) =>
    state.activeTurn === turn && !turn.finalized && !turn.interrupted;

  const promptAdmissionIsCurrent = (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    generation: number,
  ) =>
    state.activeTurn === turn &&
    !turn.finalized &&
    !turn.interrupted &&
    turn.admissionPending &&
    turn.admissionGeneration === generation;

  const runPromptAdmissionReconciliation = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    generation: number,
  ) {
    while (promptAdmissionIsCurrent(state, turn, generation)) {
      const statusSequence = turn.admissionStatusSequence;
      const status = yield* reconcileOpenCodePromptAdmissionStatus(
        turn,
        generation,
        transport
          .sdkCall("session.status", { sessionID: state.nativeSessionId, generation }, (signal) =>
            transport.client.session.status(undefined, { signal }),
          )
          .pipe(
            Effect.match({
              onFailure: () => "unknown" as const,
              onSuccess: (response) => {
                const statuses = unwrapData("session.status", response);
                const sessionStatus = statuses[state.nativeSessionId];
                return sessionStatus === undefined || sessionStatus.type === "idle"
                  ? ("idle" as const)
                  : ("busy" as const);
              },
            }),
          ),
      );
      if (
        state.activeTurn !== turn ||
        status === "stale" ||
        turn.finalized ||
        turn.interrupted ||
        turn.admissionGeneration !== generation
      ) {
        return;
      }
      if (turn.admissionStatusSequence !== statusSequence) {
        turn.admissionPending = true;
        continue;
      }
      if (status === "idle") {
        yield* finalizeTurn(state, turn, "completed");
        return;
      }
      if (status === "busy") return;
      yield* Effect.sleep("250 millis");
    }
  });

  const reconcilePromptAdmission = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
  ) {
    const generation = turn.admissionGeneration;
    if (
      !promptAdmissionIsCurrent(state, turn, generation) ||
      turn.admissionReconciliationGeneration === generation
    ) {
      return;
    }
    turn.admissionReconciliationGeneration = generation;
    yield* runPromptAdmissionReconciliation(state, turn, generation).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (turn.admissionReconciliationGeneration === generation) {
            turn.admissionReconciliationGeneration = null;
          }
        }),
      ),
      Effect.forkIn(transport.scope),
    );
  });
  return { finalizeTurn, turnIsLive, promptAdmissionIsCurrent, reconcilePromptAdmission };
}
export type OpenCodeV1Settlement = ReturnType<typeof makeOpenCodeV1Settlement>;
