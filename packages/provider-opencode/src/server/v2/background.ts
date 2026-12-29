import { Session } from "@opencode/client/effect";
import { isOrchestrationV2WorkActive } from "@prismux/core-contracts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { OpenCode2Cleanup } from "./backgroundCleanup.ts";
import { ref } from "./eventModel.ts";
import type { OpenCode2Routing } from "./eventRouting.ts";
import type { OpenCode2Roster } from "./roster.ts";
import type { SubagentCall, Wake, ThreadState } from "./sessionModel.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Terminal } from "./shells.ts";
import type { OpenCode2Transport } from "./transport.ts";
import { INTERRUPT_TIMEOUT } from "./turnPolicy.ts";
import type { OpenCode2TurnSubmission } from "./turnSubmission.ts";

export function makeOpenCode2BackgroundWork({
  transport,
  roster,
  terminal,
  settlement,
  routing,
  cleanup,
  turnSubmission,
}: {
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly terminal: OpenCode2Terminal;
  readonly settlement: OpenCode2Settlement;
  readonly routing: OpenCode2Routing;
  readonly cleanup: OpenCode2Cleanup;
  readonly turnSubmission: OpenCode2TurnSubmission;
}) {
  const replay = Effect.fnUntraced(function* (wake: Wake) {
    wake.dropped = true;
    transport.replaying = wake;
    yield* Effect.forEach(
      wake.events,
      (event) => routing.route(event, routing.sessionOfEvent(event), true),
      {
        discard: true,
      },
    ).pipe(Effect.ensuring(Effect.sync(() => (transport.replaying = undefined))));
  });

  // User prompts join running autonomous executions, taking ownership and replacing their continuation.
  const takeRunningWake = Effect.fnUntraced(function* (state: ThreadState) {
    const wake = state.wakes.at(-1);
    if (wake?.running !== true) return;
    state.wakes.pop();
    yield* replay(wake);
    for (const session of transport.sessionsOf(state).toReversed())
      yield* roster.syncRoster(session);
    yield* roster.syncRosterAncestors(state);
  });

  const runWake = Effect.fnUntraced(function* (
    state: ThreadState,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    yield* turnSubmission.beginTurn(state, turnInput, false);
    yield* transport.lock.withPermit(
      Effect.gen(function* () {
        const index = state.wakes.findIndex(
          (held) => held.messageId === turnInput.message.messageId,
        );
        if (index < 0) return yield* settlement.finishTurn(state, { status: "completed" });
        // Continuations cannot reorder; earlier wakes stranded by cancel or failed dispatch would pin the session.
        cleanup.discardWakes(state, state.wakes.splice(0, index));
        yield* Effect.forkIn(cleanup.stopStrays(state), transport.sessionScope);
        const wake = state.wakes.shift()!;
        const turn = state.active;
        if (turn !== undefined && wake.after !== undefined) turn.before = wake.after;
        // Fork and rollback cut where its history begins.
        if (turn !== undefined && wake.first !== undefined) {
          turn.providerTurn = { ...turn.providerTurn, nativeTurnRef: ref(wake.first, "weak") };
        }
        if (wake.running) state.unsettled = false;
        yield* replay(wake);
        for (const session of transport.sessionsOf(state).toReversed())
          yield* roster.syncRoster(session);
        yield* roster.syncRosterAncestors(state);
      }),
    );
  });

  const stopBackground = Effect.fnUntraced(function* (state: ThreadState) {
    for (const [id, shell] of transport.shells) {
      if (shell.running && transport.sessionsOf(state).includes(shell.state))
        yield* transport.lock.withPermit(terminal.stopShell(id)).pipe(Effect.ignore({ log: true }));
    }
    const calls = transport.runningCalls(state).filter((call) => call.background);
    const callers = transport.sessionsOf(state);
    // Ended subagent calls can run again to answer their own background reports.
    const followUps = callers.filter(
      (caller) =>
        caller.subagent !== undefined &&
        transport.busy.has(caller.sessionId) &&
        !isOrchestrationV2WorkActive(caller.subagent.call.status),
    );
    // Child sessions are announced before call progress names them; use announcements to stop unnamed children.
    const announcedTo = (caller: ThreadState) =>
      [...transport.announced.values()].flatMap((info) =>
        info.parentID === caller.sessionId ? [info.sessionID] : [],
      );
    const childrenOf = (call: SubagentCall) =>
      call.child === undefined ? announcedTo(call.state) : [call.child.sessionId];
    const children = new Map(
      calls.flatMap((call) => childrenOf(call).map((childId) => [childId, call.state] as const)),
    );
    const unreached = new Set<string>();
    for (const [childId, caller] of children) {
      caller.stoppedChildren.add(childId);
      const reached = yield* transport.client.session
        .interrupt({ sessionID: Session.ID.make(childId) })
        .pipe(
          Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
          Effect.timeout(INTERRUPT_TIMEOUT),
          Effect.tapCause((cause) =>
            Effect.logWarning("Could not stop an OpenCode subagent.", cause),
          ),
          Effect.exit,
          Effect.map(Exit.isSuccess),
        );
      if (!reached) unreached.add(childId);
    }
    for (const followUp of followUps) {
      yield* transport.client.session
        .interrupt({ sessionID: Session.ID.make(followUp.sessionId) })
        .pipe(
          Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
          Effect.timeout(INTERRUPT_TIMEOUT),
          Effect.ignore({ log: true }),
        );
    }
    yield* transport.lock.withPermit(
      Effect.gen(function* () {
        for (const call of calls) {
          if (childrenOf(call).some((childId) => unreached.has(childId))) continue;
          yield* settlement.settleCall(call, "interrupted");
        }
        for (const caller of callers) {
          for (const report of caller.reports.values()) {
            caller.stoppedChildren.add(report.childId);
          }
        }
        const running = state.wakes.some((wake) => wake.running);
        cleanup.discardWakes(state, state.wakes.splice(0));
        yield* roster.syncRosterAncestors(state);
        if (running) {
          transport.markUnsettled(state);
          yield* transport.client.session
            .interrupt({ sessionID: Session.ID.make(state.sessionId) })
            .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
        }
      }),
    );
    yield* cleanup.stopStrays(state);
  });
  return { takeRunningWake, runWake, stopBackground };
}
export type OpenCode2BackgroundWork = ReturnType<typeof makeOpenCode2BackgroundWork>;
