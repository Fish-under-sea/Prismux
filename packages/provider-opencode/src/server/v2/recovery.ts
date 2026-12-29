/** 先订阅，再拉取模型目录。恢复旧会话时同步补齐消息、后台命令和待答复请求。 */
import { Session } from "@opencode/client/effect";
import { causeErrorTag } from "@prismux/core-shared/observability";
import { compareSemverVersions } from "@prismux/core-shared/semver";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { OpenCode2Cleanup } from "./backgroundCleanup.js";
import { textOf, stringField, promptOf } from "./eventModel.js";
import type { OpenCode2Routing } from "./eventRouting.js";
import type { OpenCode2Access } from "./modelAccess.js";
import * as OpenCode2Client from "./OpenCode2Client.js";
import type { OpenCode2Projection } from "./projection.js";
import {
  RECONNECT_ATTEMPTS,
  RECONNECT_DELAY,
  RECONCILE_TIMEOUT,
  isPermanentRecoveryError,
  whileAlive,
  LOST_BACKGROUND,
  INVENTORY_TIMEOUT,
} from "./recoveryPolicy.js";
import type { OpenCode2Reports } from "./reports.js";
import type { OpenCode2RequestRouting } from "./requestRouting.js";
import type { OpenCode2Requests } from "./requests.js";
import type { OpenCode2Roster } from "./roster.js";
import type { OpenCode2Services } from "./services.js";
import type { ThreadState, TurnTerminal } from "./sessionModel.js";
import type { OpenCode2Settlement } from "./settlement.js";
import type { OpenCode2Terminal } from "./shells.js";
import type { OpenCode2Transport } from "./transport.js";

export const makeOpenCode2Recovery = Effect.fnUntraced(function* ({
  services,
  transport,
  roster,
  projection,
  terminal,
  access,
  requests,
  settlement,
  requestRouting,
  reports,
  routing,
  cleanup,
}: {
  readonly services: OpenCode2Services;
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly projection: OpenCode2Projection;
  readonly terminal: OpenCode2Terminal;
  readonly access: OpenCode2Access;
  readonly requests: OpenCode2Requests;
  readonly settlement: OpenCode2Settlement;
  readonly requestRouting: OpenCode2RequestRouting;
  readonly reports: OpenCode2Reports;
  readonly routing: OpenCode2Routing;
  readonly cleanup: OpenCode2Cleanup;
}) {
  // Terminal events are volatile; reconnects lose events and restarted servers cannot end lost executions.
  let streamFailure: string | undefined;
  let reconnected = yield* Deferred.make<void>();
  const failAll = Effect.fnUntraced(function* (message: string) {
    streamFailure = message;
    yield* Deferred.succeed(reconnected, undefined);
    for (const state of transport.threads.values()) {
      const failure = makeProviderFailure({ message, class: "transport_error" });
      yield* settlement.finishTurn(state, { status: "failed", failure }, "broken");
    }
    for (const state of transport.threads.values()) {
      for (const call of transport.runningCalls(state))
        yield* settlement.settleCall(call, "failed");
      for (const [jobID, job] of state.imageJobs) {
        if (job.status !== "running") continue;
        yield* reports.imageReport(state, { text: message, metadata: { jobID, state: "error" } });
      }
      for (const wake of state.wakes.splice(0)) wake.dropped = true;
      state.reports.clear();
      yield* roster.syncRosterAncestors(state);
    }
    yield* transport.setSessionStatus("error", message);
    yield* Queue.end(transport.events);
  });
  const backfill = Effect.fnUntraced(function* (sessionId: string, state: ThreadState) {
    const turn = state.active;
    if (turn === undefined) return undefined;
    const promptId = promptOf(turn.providerTurn);
    const { before } = turn;
    if (promptId === undefined && before === undefined) return undefined;
    const start = before !== undefined ? before : promptId;
    const read = yield* OpenCode2Client.paginate(
      { sessionID: Session.ID.make(sessionId), order: "desc" as const, limit: 50 },
      transport.client.message.list,
    ).pipe(
      Stream.takeUntil((message) => message.id === start),
      Stream.runCollect,
      Effect.catchTags({ SessionNotFoundError: () => Effect.succeed(null) }),
    );
    return yield* transport.lock.withPermit(
      Effect.gen(function* () {
        if (state.active !== turn) return undefined;
        if (read === null) return { outcome: "missing" as const };
        // Without this turn's start in history, all retrieved turns are older.
        const found = start === null || read.at(-1)?.id === start;
        if (!found) return undefined;
        const recent = before !== undefined && before !== null ? read.slice(0, -1) : read;
        for (const message of recent) {
          if (message.type === "user" && turn.steers.delete(message.id)) {
            turn.settledInbox.add(message.id);
          }
        }
        const idle = recent.find((message) => message.type === "idle");
        const assistant = recent.find((message) => message.type === "assistant");
        if (assistant?.retry !== undefined) {
          // Snapshots omit when the retry was scheduled, so only its remaining delay is known.
          yield* projection.updateRetry(
            state,
            turn,
            assistant.retry,
            DateTime.toEpochMillis(assistant.retry.at) -
              DateTime.toEpochMillis(yield* DateTime.now),
          );
        } else if (
          turn.retry !== undefined &&
          assistant !== undefined &&
          assistant.error === undefined &&
          assistant.content.length > 0
        ) {
          yield* projection.emitRetry(state, turn, "completed");
          turn.retry = undefined;
        }
        for (const message of recent.toReversed()) {
          if (message.type !== "assistant" || state.active !== turn) continue;
          const ordinals = { text: 0, reasoning: 0 };
          for (const [index, part] of message.content.entries()) {
            if (part.type === "text" || part.type === "reasoning") {
              const block = { assistantMessageID: message.id, ordinal: ordinals[part.type]++ };
              // OpenCode saves a block's text only when the block ends, so the last block of a
              // response still streaming stays open and keeps the text that already arrived.
              const open =
                message.time.streamed === undefined && index === message.content.length - 1;
              yield* projection.emitText(
                state,
                turn,
                block,
                part.type,
                (text) => (open && !part.text.startsWith(text) ? text : part.text),
                !open,
              );
              continue;
            }
            if (part.type !== "tool") continue;
            turn.closingText = undefined;
            if (!turn.tools.has(part.id)) {
              turn.tools.set(part.id, { name: part.name, input: {} });
              turn.startedAt.set(part.id, yield* DateTime.now);
            }
            const tool = turn.tools.get(part.id)!;
            if (typeof part.state.input === "object" && part.state.input !== null) {
              tool.input = part.state.input as Record<string, unknown>;
            }
            if (part.state.status === "completed") {
              yield* projection.emitTool(state, turn, part.id, "completed", {
                output: textOf(part.state.content),
                files: part.state.content.flatMap((content) =>
                  content.type === "file" ? [content] : [],
                ),
                metadata: part.state.metadata,
              });
              if (
                ![...state.imageJobs.values()].some(
                  (job) => job.turn === turn && job.toolId === part.id,
                )
              )
                turn.tools.delete(part.id);
            } else if (part.state.status === "error") {
              yield* projection.emitTool(state, turn, part.id, "failed", {
                output: part.state.error.message,
                metadata: part.state.metadata,
              });
              turn.tools.delete(part.id);
            } else {
              yield* projection.emitTool(state, turn, part.id, "running");
            }
          }
        }
        return idle === undefined ? undefined : { outcome: idle.outcome };
      }),
    );
  });

  // Restarts retain the previous session.outcome; without an idle item, the lost execution was interrupted.
  const recoverImages = Effect.fn("OpenCode2Adapter.recoverImages")(function* (state: ThreadState) {
    if (![...state.imageJobs.values()].some((job) => job.status === "running")) return;
    yield* OpenCode2Client.paginate(
      { sessionID: Session.ID.make(state.sessionId), type: "synthetic" as const, limit: 100 },
      transport.client.message.list,
    ).pipe(
      Stream.runForEach((message) =>
        message.type === "synthetic" &&
        stringField(message.metadata, "source") === "experimental_image_generate"
          ? reports.imageReport(state, message)
          : Effect.void,
      ),
    );
    if (
      ![...state.imageJobs.values()].some((job) => job.status === "running") ||
      compareSemverVersions(transport.connection.version, "2.2.6") < 0
    )
      return;
    const jobs = yield* transport.connection.imageJobs(state.sessionId);
    for (const job of jobs) {
      if (job.status === "running") continue;
      yield* reports.imageReport(state, {
        text: `Image generation ${job.status}. Output path: ${job.path} (${job.model}).`,
        metadata: { source: "experimental_image_generate", jobID: job.id, state: job.status },
      });
    }
  });

  const reconcile = Effect.fn("OpenCode2Adapter.reconcile")(function* () {
    // Read deepest sessions first; subagent turns end before their waiting parents.
    const running = [...transport.threads]
      .filter(([, state]) => state.active !== undefined)
      .toSorted(
        ([left], [right]) => transport.callsAbove(right).length - transport.callsAbove(left).length,
      );
    const background = [...transport.threads.values()].filter(
      (state) => state.subagent === undefined && transport.hasBackground(state),
    );
    const marked = [...transport.threads.values()].some((state) => state.unsettled);
    if (
      running.length === 0 &&
      background.length === 0 &&
      transport.busy.size === 0 &&
      !marked &&
      transport.strays.size === 0
    ) {
      return;
    }
    const active = { ...(yield* transport.client.session.active()) };
    for (const sessionId of transport.busy)
      if (!(sessionId in active)) transport.busy.delete(sessionId);
    for (const state of transport.threads.values()) {
      if (state.unsettled && !(state.sessionId in active)) state.unsettledStarted = true;
    }
    for (const childId of transport.strays.keys())
      if (!(childId in active)) transport.strays.delete(childId);
    for (const [sessionId, state] of running) {
      const turn = state.active;
      if (turn === undefined) continue;
      turn.missedEvents = true;
      const ended = yield* backfill(sessionId, state);
      if (ended?.outcome === "missing") {
        delete active[Session.ID.make(sessionId)];
        transport.busy.delete(sessionId);
      }
      yield* transport.lock.withPermit(
        Effect.gen(function* () {
          if (state.active !== turn) return;
          if (sessionId in active) {
            turn.heldEnd = undefined;
            return;
          }
          if (ended?.outcome === "missing") {
            return yield* settlement.finishTurn(state, { status: "interrupted" }, "broken");
          }
          const terminal: TurnTerminal =
            ended?.outcome === "succeeded"
              ? { status: turn.interrupted ? "interrupted" : "completed" }
              : ended?.outcome === "failed"
                ? {
                    status: "failed",
                    failure: makeProviderFailure({
                      message:
                        "OpenCode ended the turn with an error while Prismux was reconnecting.",
                      class: "provider_error",
                    }),
                  }
                : { status: "interrupted" };
          yield* settlement.endExecution(state, turn, terminal);
        }),
      );
    }
    for (const state of transport.threads.values()) {
      yield* transport.lock
        .withPermit(recoverImages(state).pipe(Effect.timeout(INVENTORY_TIMEOUT)))
        .pipe(Effect.ignore({ log: true }));
    }
    yield* transport.lock.withPermit(
      Effect.gen(function* () {
        for (const state of background) {
          for (const call of transport.runningCalls(state)) {
            const child = call.child?.sessionId;
            if (child === undefined || !(child in active)) {
              yield* settlement.settleCall(call, "interrupted", LOST_BACKGROUND);
            }
          }
          const sessions = transport.sessionsOf(state);
          for (const session of sessions) {
            cleanup.discardWakes(session, session.wakes.splice(0));
            session.reports.clear();
          }
          for (const session of sessions.toReversed()) yield* roster.syncRoster(session);
        }
        // Stopped off the lock this reconcile holds; one still running waits for a Stop.
        for (const thread of new Set([...transport.strays.values()].map(transport.rootOf))) {
          yield* Effect.forkIn(cleanup.stopStrays(thread), transport.sessionScope);
        }
      }),
    );
    const listed = new Map<string, Set<string>>();
    for (const sessionId of Object.keys(active)) {
      const owner = transport.ownerOf(sessionId);
      if (owner === undefined) continue;
      const turn = transport.requestTurn(sessionId)?.turn;
      // Replies may settle during these reads; an older snapshot must not ask again.
      const known = new Set([...transport.pending.values()].map((entry) => entry.native.id));
      const sessionID = Session.ID.make(sessionId);
      const [permissions, forms] = yield* Effect.all([
        transport.client.permission.list({ sessionID }),
        transport.client.session.form.list({ sessionID }),
      ]);
      yield* transport.lock.withPermit(
        Effect.gen(function* () {
          if (
            transport.ownerOf(sessionId) !== owner ||
            transport.requestTurn(sessionId)?.turn !== turn
          )
            return;
          listed.set(sessionId, new Set([...permissions, ...forms].map((request) => request.id)));
          const shown = new Set([...transport.pending.values()].map((entry) => entry.native.id));
          for (const request of permissions) {
            if (!shown.has(request.id) && !known.has(request.id))
              yield* requestRouting.onAsked({ type: "permission", request });
          }
          for (const form of forms) {
            if (!shown.has(form.id) && !known.has(form.id))
              yield* requestRouting.onAsked({ type: "form", form });
          }
        }),
      );
    }
    yield* transport.lock.withPermit(
      Effect.gen(function* () {
        for (const entry of Array.from(transport.pending.values())) {
          if (listed.get(entry.sessionId)?.has(entry.native.id) !== true) {
            yield* requests.settleRequest(entry, "cancelled");
          }
        }
      }),
    );
  });

  const reconnect = Effect.gen(function* () {
    // Release the borrow on every failure, including reconnect interruption, so spawned servers can idle-stop.
    const scope = yield* Scope.make();
    const { next, stream } = yield* Effect.gen(function* () {
      const next = yield* services.borrow.pipe(Effect.provideService(Scope.Scope, scope));
      const events = next.events.pipe(Effect.provideService(Scope.Scope, scope));
      return { next, stream: yield* whileAlive(next.processExit, events) };
    }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
    const previous = currentScope;
    transport.connection = next;
    transport.client = next.client;
    services.nativeGoalSupport = transport.supportsNativeGoals();
    transport.session = {
      ...transport.session,
      capabilities: {
        ...transport.session.capabilities,
        turns: {
          ...transport.session.capabilities.turns,
          supportsNativeGoals: transport.supportsNativeGoals(),
        },
      },
    };
    currentScope = scope;
    yield* Scope.close(previous, Exit.void);
    // A restarted server forgot T3's MCP servers; the next turn adds them again.
    // The gap may have started a pending prompt unseen, so none may set a later wake's boundary.
    for (const state of transport.threads.values()) {
      state.mcp = undefined;
      state.goalFresh = false;
      state.goalRefreshing = false;
      state.goalRevision += 1;
      for (const prompt of state.externalPrompts.values()) prompt.leads = false;
    }
    if (transport.supportsNativeGoals()) {
      yield* Effect.forEach(
        [...transport.threads.values()],
        (state) => transport.readGoal(state).pipe(Effect.ignore({ log: true })),
        { concurrency: 4, discard: true },
      ).pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.ignore({ log: true }));
    }
    for (const state of transport.threads.values()) {
      yield* terminal.recoverShells(state).pipe(Effect.ignore({ log: true }));
    }
    // An owned process's exit, rather than a read deadline, bounds recovery; the bounded retry
    // below then borrows a restarted server. HTTP waits stay outside the event lock so Stop can still settle.
    yield* next.processExit === undefined
      ? reconcile().pipe(Effect.timeout(RECONCILE_TIMEOUT))
      : whileAlive(next.processExit, reconcile());
    return stream;
  }).pipe(
    // Borrows and process exits stay bounded; only a live owned process is waited on above.
    Effect.retry({
      times: RECONNECT_ATTEMPTS - 1,
      schedule: Schedule.spaced(RECONNECT_DELAY),
      ...(transport.connection.processExit === undefined
        ? {}
        : { while: (error: unknown) => !isPermanentRecoveryError(error) }),
    }),
  );

  let currentScope = transport.initial.scope;
  yield* Effect.addFinalizer(() => Scope.close(currentScope, Exit.void));
  const follow = (
    stream: Stream.Stream<OpenCode2Client.OpenCode2StreamEvent, unknown>,
  ): Effect.Effect<void> =>
    stream.pipe(
      Stream.runForEach((event) =>
        transport.lock.withPermit(
          Effect.gen(function* () {
            yield* routing.handleEvent(event);
            if (
              event.type === "session.execution.started" ||
              event.type === "unreadable.execution.started" ||
              routing.executionEnd(event.type) ||
              event.type === "unreadable.execution.ended" ||
              event.type === "session.inbox.enqueued" ||
              event.type === "session.inbox.delivered" ||
              event.type === "session.inbox.cancelled"
            ) {
              const sessionId = routing.sessionOfEvent(event);
              const state = sessionId === undefined ? undefined : transport.threads.get(sessionId);
              if (state !== undefined) yield* roster.syncRosterAncestors(state);
            }
          }),
        ),
      ),
      Effect.exit,
      Effect.flatMap(() =>
        Effect.gen(function* () {
          streamFailure = "The OpenCode event stream was lost. Reconnecting.";
          yield* Effect.logWarning("Lost the OpenCode event stream; reconnecting.");
          // Failures may contain URLs or response text; annotate only the tag and keep details in cause.
          const next = yield* reconnect.pipe(
            Effect.tapCause((cause) =>
              Effect.logWarning(
                "Could not reconnect to the OpenCode event stream; failing the session.",
                cause,
              ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
            ),
            Effect.option,
          );
          if (next._tag === "None") {
            return yield* transport.lock.withPermit(
              failAll("The OpenCode event stream was lost and could not reconnect."),
            );
          }
          streamFailure = undefined;
          const done = reconnected;
          reconnected = yield* Deferred.make<void>();
          yield* Deferred.succeed(done, undefined);
          return yield* follow(next.value);
        }),
      ),
    );
  // Subscribed before any session or prompt call, so no event of theirs is missed.
  yield* follow(
    yield* transport.connection.events.pipe(Effect.provideService(Scope.Scope, currentScope)),
  ).pipe(Effect.forkScoped);

  yield* Effect.gen(function* () {
    const snapshots = yield* transport.lock.withPermit(
      Effect.sync(() =>
        [...transport.shells]
          .filter(([, shell]) => shell.running)
          .map(([id, shell]) => ({
            id,
            shell,
            cursor: shell.cursor,
            output: shell.output,
            directory: shell.state.directory,
          })),
      ),
    );
    yield* Effect.forEach(
      snapshots,
      (snapshot) =>
        terminal.fetchShellOutput(snapshot.id, snapshot).pipe(
          Effect.flatMap((next) =>
            transport.lock.withPermit(
              Effect.gen(function* () {
                const shell = transport.shells.get(snapshot.id);
                // An exit, Stop, or recovery may have consumed this cursor while the request was in flight.
                if (shell !== snapshot.shell || !shell.running || shell.cursor !== snapshot.cursor)
                  return;
                if (next.cursor <= shell.cursor) return;
                Object.assign(shell, next);
                yield* terminal.emitShell(snapshot.id, "running");
              }),
            ),
          ),
          Effect.ignore({ log: true }),
        ),
      { concurrency: 4, discard: true },
    );
  }).pipe(Effect.repeat(Schedule.spaced("2 seconds")), Effect.forkScoped);

  // External servers outlive T3; stop their turns before losing observation.
  if (transport.connection.external) {
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [...transport.threads].filter(([, state]) => state.active !== undefined),
        ([sessionId]) =>
          transport.client.session
            .interrupt({ sessionID: Session.ID.make(sessionId) })
            .pipe(Effect.timeout("1 second"), Effect.ignore({ log: true })),
        { concurrency: 8, discard: true },
      ),
    );
  }
  yield* access.readModels(transport.session.cwd);
  return {
    get streamFailure() {
      return streamFailure;
    },
    get reconnected() {
      return reconnected;
    },
  };
});
export type OpenCode2Recovery = Effect.Success<ReturnType<typeof makeOpenCode2Recovery>>;
