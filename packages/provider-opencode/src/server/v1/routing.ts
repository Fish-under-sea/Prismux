import type { Event as OpenCodeEvent } from "@opencode-ai/sdk/v2";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { advanceOpenCodePromptAdmission } from "./admission.js";
import type { OpenCodeV1Background } from "./background.js";
import type { OpenCodeV1Messages } from "./messages.js";
import type { OpenCodeV1Requests } from "./requests.js";
import {
  openCodeErrorMessage,
  terminalStatusForError,
  sessionWorkEventSessionId,
  isMessageAbortedError,
} from "./sdk.js";
import type { OpenCodeV1Settlement } from "./settlement.js";
import type { OpenCodeThreadState } from "./state.js";
import type { OpenCodeV1Subagents } from "./subagents.js";
import type { OpenCodeV1Tools } from "./tools.js";
import type { OpenCodeV1Transport } from "./transport.js";

export function makeOpenCodeV1Routing({
  transport,
  subagents,
  tools,
  requests,
  settlement,
  messages,
  background,
}: {
  readonly transport: OpenCodeV1Transport;
  readonly subagents: OpenCodeV1Subagents;
  readonly tools: OpenCodeV1Tools;
  readonly requests: OpenCodeV1Requests;
  readonly settlement: OpenCodeV1Settlement;
  readonly messages: OpenCodeV1Messages;
  readonly background: OpenCodeV1Background;
}) {
  // Callers hold eventPermit. A root user message with no T3 turn starts a wake; its work stays
  // held, with that of children no turn has claimed yet, until startTurn takes it.
  const acceptEvent = Effect.fnUntraced(function* (event: OpenCodeEvent) {
    const sessionId = sessionWorkEventSessionId(event);
    const owner =
      sessionId === undefined
        ? undefined
        : (transport.threads.get(sessionId) ?? transport.relatedSessionOwners.get(sessionId));
    if (owner === undefined || sessionId === undefined) return yield* routeEvent(event);
    const wake = owner.wake;
    const isRoot = sessionId === owner.nativeSessionId;
    const rootStatus =
      isRoot && event.type === "session.status" ? event.properties.status.type : undefined;
    // A later execution buffered into the same wake is unsettled until its own idle. Its new
    // user message comes before busy, while prompt.ts may still be registering it.
    const newRootUserMessage =
      wake !== null &&
      isRoot &&
      event.type === "message.updated" &&
      event.properties.info.role === "user" &&
      !wake.events.some(
        (held) =>
          held.type === "message.updated" && held.properties.info.id === event.properties.info.id,
      );
    if (
      wake !== null &&
      (rootStatus === "busy" || rootStatus === "retry" || newRootUserMessage) &&
      (yield* Deferred.isDone(wake.settled))
    ) {
      wake.settled = Deferred.makeUnsafe<void>();
    }
    if (wake?.cancelling) {
      if (!isRoot) return yield* routeEvent(event);
      wake.events.push(event);
      if (isRoot && (rootStatus === "busy" || rootStatus === "retry")) {
        wake.offered = true;
        yield* Deferred.succeed(wake.admission, true);
      } else if (
        isRoot &&
        (rootStatus === "idle" ||
          event.type === "session.idle" ||
          // OpenCode stays busy and auto-compacts after an overflow.
          (event.type === "session.error" &&
            event.properties.error?.name !== "ContextOverflowError"))
      ) {
        yield* Deferred.succeed(wake.admission, false);
        yield* Deferred.succeed(wake.settled, undefined);
      }
      return;
    }
    if (wake !== null && isRoot && (rootStatus === "idle" || event.type === "session.idle")) {
      yield* Deferred.succeed(wake.settled, undefined);
    }
    // Idle before busy: nothing ran, so the held user message was only an update.
    if (
      wake !== null &&
      !wake.offered &&
      isRoot &&
      (rootStatus === "idle" || event.type === "session.idle" || event.type === "session.error")
    ) {
      yield* Deferred.succeed(wake.admission, false);
      owner.wake = null;
    } else if (wake !== null && (wake.offered || isRoot)) {
      wake.events.push(event);
      if (!wake.offered && (rootStatus === "busy" || rootStatus === "retry")) {
        wake.offered = true;
        yield* Deferred.succeed(wake.admission, true);
        const threadId = owner.providerThread.appThreadId;
        if (threadId !== null) yield* background.offerWake(owner, wake, threadId);
      }
      return;
    }
    if (
      event.type === "message.updated" &&
      event.properties.info.role === "user" &&
      isRoot &&
      owner.parentSubagent === null &&
      owner.activeTurn === null &&
      owner.providerThread.appThreadId !== null &&
      !owner.userMessageIds.includes(event.properties.info.id) &&
      !transport.closing &&
      transport.nativeStreamFailure === null
    ) {
      owner.userMessageIds.push(event.properties.info.id);
      owner.wake = {
        events: [event],
        offered: false,
        cancelling: false,
        admission: Deferred.makeUnsafe<boolean>(),
        settled: Deferred.makeUnsafe<void>(),
      };
      return;
    }
    yield* routeEvent(event);
  });

  const handleEvent = Effect.fnUntraced(function* (event: OpenCodeEvent) {
    yield* transport.logProtocolEvent({
      direction: "incoming",
      messageKind: "notification",
      method: event.type,
      payload: event,
    });
    // A slow native call only delays events, as on main; Stop goes through lifecyclePermit.
    yield* transport.eventPermit.withPermit(acceptEvent(event));
  });

  const routeEvent = Effect.fnUntraced(function* (
    event: OpenCodeEvent,
    historicalRootSessionId?: string,
  ) {
    const historicalRoot =
      historicalRootSessionId !== undefined &&
      sessionWorkEventSessionId(event) === historicalRootSessionId;
    // A foreground prompt inherits held output, but has not submitted its own native work yet.
    if (
      historicalRoot &&
      (event.type === "session.status" ||
        event.type === "session.idle" ||
        event.type === "session.error")
    )
      return;
    switch (event.type) {
      case "server.connected":
        if (transport.hasConnected) {
          for (const state of transport.threads.values()) {
            if (state.activeTurn !== null) state.activeTurn.usage.complete = false;
          }
        }
        transport.hasConnected = true;
        return;
      case "message.updated":
        yield* messages.handleMessageUpdated(event);
        yield* messages.handleAssistantCompleted(event, !historicalRoot);
        return;
      case "session.compacted": {
        const state = transport.threads.get(event.properties.sessionID);
        if (state?.activeTurn !== undefined && state.activeTurn !== null) {
          state.activeTurn.contextOverflow = null;
          yield* messages.emitCompactionItem(state, state.activeTurn);
        }
        return;
      }
      case "message.part.updated":
        yield* messages.handlePartUpdated(event);
        return;
      case "message.part.delta":
        yield* messages.handlePartDelta(event);
        return;
      case "todo.updated": {
        const state = transport.threads.get(event.properties.sessionID);
        if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
          yield* tools.emitTodo(state, state.activeTurn, event.properties.todos);
        }
        return;
      }
      case "permission.asked":
        yield* requests.routeRuntimeRequest(event.properties.id, event.properties.sessionID, {
          type: "permission",
          value: event.properties,
        });
        return;
      case "question.asked":
        yield* requests.routeRuntimeRequest(event.properties.id, event.properties.sessionID, {
          type: "question",
          value: event.properties,
        });
        return;
      case "permission.replied":
      case "question.replied":
        transport.rememberSettledRequest(event.properties.requestID);
        yield* requests.resolveRuntimeRequest(event.properties.requestID, "resolved");
        return;
      case "question.rejected":
        transport.rememberSettledRequest(event.properties.requestID);
        yield* requests.resolveRuntimeRequest(event.properties.requestID, "cancelled");
        return;
      case "session.created":
      case "session.updated": {
        const info = event.properties.info;
        if (event.type === "session.created" && info.parentID !== undefined) {
          transport.unstartedSessionIds.add(info.id);
        }
        if (info.parentID !== undefined && !transport.threads.has(info.id)) {
          const owner =
            transport.threads.get(info.parentID) ??
            transport.relatedSessionOwners.get(info.parentID);
          if (owner !== undefined) {
            transport.relatedSessionOwners.set(info.id, owner);
          }
        }
        return;
      }
      case "session.deleted":
        transport.relatedSessionOwners.delete(event.properties.info.id);
        transport.busySessionIds.delete(event.properties.info.id);
        transport.unstartedSessionIds.delete(event.properties.info.id);
        yield* subagents.settleLaunchedSubagents(event.properties.info.id, "interrupted");
        return;
      case "session.status": {
        const sessionId = event.properties.sessionID;
        transport.unstartedSessionIds.delete(sessionId);
        switch (event.properties.status.type) {
          case "busy":
          case "retry":
            if (transport.threads.has(sessionId) || transport.relatedSessionOwners.has(sessionId)) {
              transport.busySessionIds.add(sessionId);
            }
            break;
          case "idle":
            transport.busySessionIds.delete(sessionId);
            break;
        }
        const state = transport.threads.get(sessionId);
        if (state === undefined) return;
        if (state.activeTurn?.admissionPending) {
          state.activeTurn.admissionStatusSequence++;
        }
        if (event.properties.status.type === "busy") {
          yield* transport.updateProviderThread(state, { status: "active" });
          return;
        }
        if (event.properties.status.type === "idle" && state.activeTurn !== null) {
          if (state.activeTurn.priorWakeSettled !== null) {
            if (state.activeTurn.contextOverflow !== null) {
              yield* settlement.finalizeTurn(state, state.activeTurn, "completed");
            } else yield* Deferred.succeed(state.activeTurn.priorWakeSettled, undefined);
            return;
          }
          if (state.activeTurn.admissionPending) {
            advanceOpenCodePromptAdmission(state.activeTurn, "idle");
            return;
          }
          yield* settlement.finalizeTurn(
            state,
            state.activeTurn,
            state.activeTurn.interrupted ? "interrupted" : "completed",
          );
        }
        if (event.properties.status.type === "idle") {
          yield* subagents.settleLaunchedSubagents(sessionId);
        }
        return;
      }
      case "session.idle": {
        transport.busySessionIds.delete(event.properties.sessionID);
        transport.unstartedSessionIds.delete(event.properties.sessionID);
        const state = transport.threads.get(event.properties.sessionID);
        if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
          if (state.activeTurn.priorWakeSettled !== null) {
            if (state.activeTurn.contextOverflow !== null) {
              yield* settlement.finalizeTurn(state, state.activeTurn, "completed");
            } else yield* Deferred.succeed(state.activeTurn.priorWakeSettled, undefined);
            return;
          }
          if (state.activeTurn.admissionPending) {
            state.activeTurn.admissionStatusSequence++;
            advanceOpenCodePromptAdmission(state.activeTurn, "idle");
            return;
          }
          yield* settlement.finalizeTurn(
            state,
            state.activeTurn,
            state.activeTurn.interrupted ? "interrupted" : "completed",
          );
        }
        yield* subagents.settleLaunchedSubagents(event.properties.sessionID);
        return;
      }
      case "session.error": {
        const overflowTurn =
          event.properties.error?.name === "ContextOverflowError" &&
          event.properties.sessionID !== undefined
            ? transport.threads.get(event.properties.sessionID)?.activeTurn
            : undefined;
        if (overflowTurn !== undefined && overflowTurn !== null) {
          // OpenCode stays busy and auto-compacts; the turn fails only if it idles uncompacted.
          overflowTurn.contextOverflow = makeProviderFailure({
            message: openCodeErrorMessage(event),
            code: "ContextOverflowError",
            class: "provider_error",
          });
          return;
        }
        if (event.properties.sessionID !== undefined) {
          transport.sessionErrorOutcomes.set(
            event.properties.sessionID,
            isMessageAbortedError(event) ? "interrupted" : "failed",
          );
        }
        const states =
          event.properties.sessionID === undefined
            ? Array.from(transport.threads.values()).filter((state) => state.activeTurn !== null)
            : [transport.threads.get(event.properties.sessionID)].filter(
                (state): state is OpenCodeThreadState => state !== undefined,
              );
        const error = event.properties.error;
        const usageLimit = error?.name === "APIError" && error.data.statusCode === 429;
        const failure = makeProviderFailure({
          message: openCodeErrorMessage(event),
          code: error?.name ?? null,
          class: usageLimit ? "usage_limit" : "provider_error",
        });
        if (
          !isMessageAbortedError(event) &&
          (event.properties.sessionID === undefined ||
            states.some((state) => state.parentSubagent === null))
        ) {
          yield* transport.updateProviderSession("error", failure.message);
        }
        for (const state of states) {
          if (state.activeTurn !== null) {
            yield* settlement.finalizeTurn(
              state,
              state.activeTurn,
              terminalStatusForError(event, state.activeTurn),
              {
                failure,
                threadDisposition: event.properties.sessionID === undefined ? "broken" : "reusable",
              },
            );
          }
        }
        return;
      }
      default:
        return;
    }
  });
  return { acceptEvent, handleEvent, routeEvent };
}
export type OpenCodeV1Routing = ReturnType<typeof makeOpenCodeV1Routing>;
