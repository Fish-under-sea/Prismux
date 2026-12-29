import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { decodeGoal, stringField, isOwnPrompt } from "./eventModel.ts";
import type * as OpenCode2Client from "./OpenCode2Client.ts";
import type { OpenCode2Projection } from "./projection.ts";
import type { OpenCode2Reports } from "./reports.ts";
import type { OpenCode2RequestRouting } from "./requestRouting.ts";
import type { OpenCode2Requests } from "./requests.ts";
import type { OpenCode2Roster } from "./roster.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Terminal } from "./shells.ts";
import type { OpenCode2Subagents } from "./subagents.ts";
import type { OpenCode2Transport } from "./transport.ts";
import type { OpenCode2TurnEvents } from "./turnEvents.ts";

export function makeOpenCode2Routing({
  transport,
  roster,
  projection,
  terminal,
  subagents,
  requests,
  settlement,
  requestRouting,
  turnEvents,
  reports,
}: {
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly projection: OpenCode2Projection;
  readonly terminal: OpenCode2Terminal;
  readonly subagents: OpenCode2Subagents;
  readonly requests: OpenCode2Requests;
  readonly settlement: OpenCode2Settlement;
  readonly requestRouting: OpenCode2RequestRouting;
  readonly turnEvents: OpenCode2TurnEvents;
  readonly reports: OpenCode2Reports;
}) {
  const sessionOfEvent = (event: OpenCode2Client.OpenCode2StreamEvent) =>
    event.type === "unreadable.execution.ended" || event.type === "unreadable.execution.started"
      ? event.sessionID
      : event.type === "form.created"
        ? event.data.form.sessionID
        : "sessionID" in event.data && typeof event.data.sessionID === "string"
          ? event.data.sessionID
          : undefined;

  const executionEnd = (type: string) =>
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted";

  const holderOf = (sessionId: string) => {
    const own = transport.threads.get(sessionId);
    if (own !== undefined) return own.wakes.at(-1)?.running === true ? own : undefined;
    const parent = transport.announced.get(sessionId)?.parentID;
    const holder = parent === undefined ? undefined : transport.threads.get(parent);
    return holder !== undefined && holder.active === undefined && holder.wakes.length > 0
      ? holder
      : undefined;
  };

  const handleEvent = Effect.fnUntraced(function* (event: OpenCode2Client.OpenCode2StreamEvent) {
    if (event.type === "shell.created") {
      const sessionId = stringField(event.data.info.metadata, "sessionID");
      if (sessionId !== undefined && transport.ownerOf(sessionId) !== undefined) {
        transport.shellInfo.set(event.data.info.id, event.data.info);
        if (transport.shellInfo.size > 128)
          transport.shellInfo.delete(transport.shellInfo.keys().next().value!);
      }
      return;
    }
    if (event.type === "shell.exited" || event.type === "shell.deleted") {
      const known = transport.shellInfo.get(event.data.id);
      if (known !== undefined)
        transport.shellInfo.set(event.data.id, {
          ...known,
          status: event.type === "shell.deleted" ? "killed" : event.data.status,
          exit: "exit" in event.data ? event.data.exit : undefined,
        });
      const shell = transport.shells.get(event.data.id);
      if (shell === undefined || !shell.running || shell.stopping === true) return;
      if (event.type === "shell.exited")
        yield* terminal.readShellOutput(event.data.id, true).pipe(Effect.ignore({ log: true }));
      shell.running = false;
      yield* terminal.emitShell(
        event.data.id,
        event.type === "shell.deleted" || event.data.status === "killed"
          ? "interrupted"
          : event.data.exit === 0
            ? "completed"
            : "failed",
        "exit" in event.data ? event.data.exit : undefined,
      );
      transport.shells.delete(event.data.id);
      transport.shellInfo.delete(event.data.id);
      yield* roster.syncRosterAncestors(shell.state);
      return;
    }
    const sessionId = sessionOfEvent(event);
    const cleared = sessionId === undefined ? undefined : transport.clearing.get(sessionId);
    if (cleared !== undefined) {
      if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
        return yield* Deferred.succeed(cleared, undefined);
      }
      if (
        event.type === "session.execution.started" ||
        event.type === "unreadable.execution.started"
      ) {
        return;
      }
    }
    if (sessionId !== undefined) {
      if (
        event.type === "session.execution.started" ||
        event.type === "unreadable.execution.started"
      ) {
        // Executions are serial: a second start proves the unsettled run lost its end.
        const state = transport.threads.get(sessionId);
        if (state !== undefined) state.starts += 1;
        if (state?.unsettled === true) {
          if (state.unsettledStarted) state.unsettled = false;
          else state.unsettledStarted = true;
        }
        transport.busy.add(sessionId);
      } else if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
        transport.busy.delete(sessionId);
      }
    }
    if (event.type === "session.created" && event.data.parentID !== undefined) {
      const strayCaller = transport.strays.get(event.data.parentID);
      if (strayCaller !== undefined) {
        transport.strays.set(event.data.sessionID, strayCaller);
        return;
      }
      const owner = transport.ownerOf(event.data.parentID);
      if (owner !== undefined) {
        transport.childOwners.set(event.data.sessionID, owner);
        transport.announced.set(event.data.sessionID, event.data);
        holderOf(event.data.parentID)?.wakes.at(-1)?.children.add(event.data.sessionID);
      }
      return;
    }
    const holder = sessionId === undefined ? undefined : holderOf(sessionId);
    const held = holder?.wakes.at(-1);
    if (holder !== undefined && held !== undefined) {
      held.events.push(event);
      if (
        sessionId === holder.sessionId &&
        (event.type === "unreadable.execution.ended" || executionEnd(event.type))
      ) {
        held.running = false;
      }
      return;
    }
    return yield* route(event, sessionId);
  });

  const route = Effect.fnUntraced(function* (
    event: OpenCode2Client.OpenCode2StreamEvent,
    sessionId: string | undefined,
    held = false,
  ) {
    const ended =
      !held && (event.type === "unreadable.execution.ended" || executionEnd(event.type))
        ? transport.threads.get(sessionId ?? "")
        : undefined;
    if (ended?.unsettled === true) {
      ended.unsettled = false;
      return;
    }
    if (event.type === "unreadable.execution.started") {
      const turn = transport.threads.get(event.sessionID)?.active;
      if (turn !== undefined) {
        turn.awaitingStart = false;
        turn.heldEnd = undefined;
        return;
      }
    }
    if (event.type === "unreadable.execution.ended") {
      const state = transport.threads.get(event.sessionID);
      const turn = state?.active;
      if (state === undefined || turn === undefined || turn.awaitingStart) return;
      return yield* settlement.endExecution(
        state,
        turn,
        event.executionType === "session.execution.succeeded"
          ? { status: turn.interrupted ? "interrupted" : "completed" }
          : event.executionType === "session.execution.interrupted"
            ? { status: "interrupted" }
            : {
                status: "failed",
                failure: makeProviderFailure({
                  message: "OpenCode ended the turn with an error this version cannot read.",
                  class: "provider_error",
                }),
              },
      );
    }
    if (event.type === "permission.asked") {
      return yield* requestRouting.onAsked({ type: "permission", request: event.data });
    }
    if (event.type === "form.created")
      return yield* requestRouting.onAsked({ type: "form", form: event.data.form });
    if (
      event.type === "permission.replied" ||
      event.type === "form.replied" ||
      event.type === "form.cancelled"
    ) {
      const nativeId = event.type === "permission.replied" ? event.data.requestID : event.data.id;
      const entry = [...transport.pending.values()].find(
        (candidate) => candidate.native.id === nativeId,
      );
      if (entry === undefined || entry.answering) return;
      const answered =
        event.type === "form.replied" ||
        (event.type === "permission.replied" && event.data.reply !== "reject");
      return yield* requests.settleRequest(entry, answered ? "resolved" : "cancelled");
    }
    if (sessionId === undefined) return;
    const state = transport.threads.get(sessionId);
    if (state === undefined) return;
    if (event.type === "rpc.opencode.goal.changed") {
      if (!transport.supportsNativeGoals()) return;
      const goal = yield* decodeGoal(event.data["goal"]).pipe(Effect.result);
      if (goal._tag === "Failure") {
        yield* Effect.logWarning("Could not decode an OpenCode goal update; refreshing its state.");
        return yield* settlement.refreshGoal(state);
      }
      yield* transport.updateGoal(state, goal.success);
      if (state.active !== undefined) yield* settlement.endIfSettled(state, state.active);
      return;
    }
    if (event.type === "session.model.selected" || event.type === "session.step.started") {
      if (event.type === "session.model.selected") state.model = event.data.model;
      const providerThread = subagents.withReportedModel(state.providerThread, event.data.model);
      if (providerThread !== state.providerThread) {
        state.providerThread = { ...providerThread, updatedAt: yield* DateTime.now };
        yield* transport.emitProviderThread(state);
      }
    }
    if (
      event.type === "session.inbox.enqueued" &&
      state.subagent !== undefined &&
      state.active === undefined
    ) {
      state.subagent.queued ??= event.data.inboxID;
    }
    if (event.type === "session.inbox.enqueued" && event.data.item.type === "synthetic") {
      return yield* reports.onReport(state, event.data.inboxID, event.data.item.payload);
    }
    if (event.type === "session.inbox.cancelled" || event.type === "session.inbox.delivered") {
      const report = state.reports.get(event.data.inboxID);
      state.reports.delete(event.data.inboxID);
      const external = state.externalPrompts.get(event.data.inboxID);
      state.externalPrompts.delete(event.data.inboxID);
      const turn = state.active;
      if (turn !== undefined && turn.steers.delete(event.data.inboxID)) {
        turn.settledInbox.add(event.data.inboxID);
        if (event.type === "session.inbox.cancelled") yield* settlement.endIfSettled(state, turn);
      } else if (
        event.type === "session.inbox.delivered" &&
        external !== undefined &&
        turn !== undefined
      ) {
        yield* projection.emitExternalPrompt(state, turn, event.data.inboxID, external.text);
      } else if (
        event.type === "session.inbox.delivered" &&
        report !== undefined &&
        turn !== undefined
      ) {
        yield* projection.emitDeliveredReport(state, turn, event.data.inboxID, report.report);
      }
      return;
    }
    // No T3 turn existed while a wake held these, so its user items came from another client.
    if (
      event.type === "session.inbox.enqueued" &&
      event.data.item.type === "user" &&
      (state.active === undefined || (held && state.subagent === undefined))
    ) {
      const text = event.data.item.payload.text;
      if (state.subagent !== undefined) state.subagent.prompt ??= text;
      // T3's own prompts can be admitted after a failed submit ended their turn.
      else if (!isOwnPrompt(event.data.inboxID)) {
        state.externalPrompts.set(event.data.inboxID, {
          text,
          leads: !held && state.reports.size === 0,
        });
      }
      return;
    }
    const started =
      event.type === "session.execution.started" || event.type === "unreadable.execution.started";
    if (state.subagent !== undefined && state.active === undefined && started) {
      if ((yield* reports.takeReports(state)).stopped) {
        state.subagent.queued = undefined;
        return;
      }
      return yield* subagents.startChildTurn(state);
    }
    const turn = state.active;
    if (turn === undefined) {
      if (started && state.subagent === undefined) return yield* reports.onWake(state);
      return;
    }
    if (turn.awaitingStart) {
      if (event.type === "session.execution.started") turn.awaitingStart = false;
      return;
    }
    return yield* turnEvents.onTurnEvent(state, turn, event);
  });
  return { sessionOfEvent, executionEnd, handleEvent, route };
}
export type OpenCode2Routing = ReturnType<typeof makeOpenCode2Routing>;
