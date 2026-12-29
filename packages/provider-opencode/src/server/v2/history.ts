import { Session, SessionMessage } from "@opencode/client/effect";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
} from "@prismux/core-contracts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { OPENCODE_PROVIDER } from "../protocol.js";
import { ref, textOf } from "./eventModel.js";
import * as OpenCode2Client from "./OpenCode2Client.js";
import { REQUEST_REPLY_TIMEOUT } from "./permissionRules.js";
import type { OpenCode2Services } from "./services.js";
import type { ThreadState, Rule, ModelRef } from "./sessionModel.js";
import type { OpenCode2Settlement } from "./settlement.js";
import type { OpenCode2Subagents } from "./subagents.js";
import type { OpenCode2Transport } from "./transport.js";
import { ACTIVE_CHECK_TIMEOUT } from "./turnPolicy.js";

export function makeOpenCode2ThreadHistory(
  services: OpenCode2Services,
  transport: OpenCode2Transport,
  subagents: OpenCode2Subagents,
  settlement: OpenCode2Settlement,
) {
  const register = (
    providerThread: OrchestrationV2ProviderThread,
    native: {
      readonly id: string;
      readonly model?: ModelRef | undefined;
      readonly agent?: string | undefined;
      readonly title?: string | undefined;
      readonly permissions?: ReadonlyArray<Rule> | undefined;
    },
    directory: string,
  ) => {
    providerThread = subagents.withReportedModel(providerThread, native.model);
    const existing = transport.threads.get(native.id);
    if (existing !== undefined) {
      existing.providerThread = providerThread;
      existing.model = native.model;
      existing.directory = directory;
      existing.agent = native.agent ?? existing.agent;
      existing.title = native.title;
      existing.rules = native.permissions;
      return existing;
    }
    const state = transport.newThreadState(native.id, providerThread, directory, undefined);
    state.model = native.model;
    state.agent = native.agent ?? state.agent;
    state.title = native.title;
    state.rules = native.permissions;
    transport.threads.set(native.id, state);
    return state;
  };

  // Background reports can wake sessions into history being cut; rollback must wait for them too.
  const ensureQuiet = Effect.fnUntraced(function* (sessionId: string, verb: "roll back" | "fork") {
    const state = transport.threads.get(sessionId);
    // A stopped turn whose end was lost with the stream stays active here,
    // so OpenCode's own list decides whether it still runs.
    const stopped = state?.active?.interrupted === true ? state.active : undefined;
    const starts = state?.starts;
    const stillWorking = new ProviderAdapter.ProviderAdapterProtocolError({
      driver: OPENCODE_PROVIDER,
      detail: `Cannot ${verb} OpenCode session ${sessionId} while it is still working`,
    });
    const busyHere =
      state !== undefined &&
      ((stopped === undefined && (state.active !== undefined || transport.busy.has(sessionId))) ||
        (verb === "roll back" && transport.hasBackground(state)));
    const busyThere =
      !busyHere &&
      (state === undefined || state.unsettled || stopped !== undefined) &&
      sessionId in
        (yield* transport.client.session.active().pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT)));
    if (busyHere || busyThere) return yield* stillWorking;
    if (state === undefined || stopped === undefined) return;
    yield* transport.lock.withPermit(
      Effect.gen(function* () {
        // A run that started during the check may postdate OpenCode's answer.
        if (state.starts !== starts) return yield* stillWorking;
        if (state.active !== stopped) return;
        // Its end may still arrive late; unsettled swallows it and makes the next turn await its start.
        // OpenCode reported it idle, so any later start is a new run.
        state.unsettled = true;
        state.unsettledStarted = true;
        transport.busy.delete(sessionId);
        yield* settlement.finishTurn(state, { status: "interrupted" });
      }),
    );
  });

  const cancelStrandedSteers = Effect.fnUntraced(function* (state: ThreadState) {
    const sessionID = Session.ID.make(state.sessionId);
    for (const inboxID of Array.from(state.strandedSteers)) {
      const cancelled = yield* transport.client.session.inbox
        .cancel({ sessionID, inboxID: SessionMessage.ID.make(inboxID) })
        .pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.tapCause((cause) =>
            Effect.logWarning("Could not take back an OpenCode steer.", cause),
          ),
          Effect.exit,
          Effect.map(Exit.isSuccess),
        );
      if (cancelled) state.strandedSteers.delete(inboxID);
    }
  });

  // OpenCode 2.0.18 executes even unstaged revert clears; wait so that end cannot settle a T3 turn.
  const clearRevert = Effect.fnUntraced(function* (sessionId: string) {
    const settled = yield* Deferred.make<void>();
    transport.clearing.set(sessionId, settled);
    yield* transport.client.session.revert
      .clear({ sessionID: Session.ID.make(sessionId) })
      .pipe(
        Effect.andThen(Deferred.await(settled)),
        Effect.timeout(REQUEST_REPLY_TIMEOUT),
        Effect.ensuring(Effect.sync(() => transport.clearing.delete(sessionId))),
      );
    transport.stagedReverts.delete(sessionId);
  });

  // Failed/interrupted rollbacks must clear staged reverts before the next prompt commits them.
  // Leave files to T3 checkpoints; history-only rewinds must preserve them.
  const rollBackTo = Effect.fnUntraced(function* (sessionId: string, boundary: SessionMessage.ID) {
    const sessionID = Session.ID.make(sessionId);
    // Bound each step so unresponsive servers cannot hold the gate and block the next turn.
    yield* transport.client.session.revert
      .stage({ sessionID, messageID: boundary, files: false })
      .pipe(
        Effect.timeout(REQUEST_REPLY_TIMEOUT),
        Effect.andThen(
          transport.client.session.revert
            .commit({ sessionID })
            .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT)),
        ),
        Effect.onError(() =>
          clearRevert(sessionId).pipe(
            Effect.tapError(() => Effect.sync(() => transport.stagedReverts.add(sessionId))),
            Effect.ignore({ log: true }),
          ),
        ),
      );
  });

  // Rollback must validate full history before native mutation; forks only need prompts.
  const userMessages = (sessionId: string, types?: ReadonlyArray<"user" | "synthetic">) =>
    Stream.fromIterable(types ?? [undefined]).pipe(
      Stream.flatMap((type) =>
        OpenCode2Client.paginate(
          {
            sessionID: Session.ID.make(sessionId),
            limit: 100,
            ...(type === undefined ? {} : { type }),
          },
          transport.client.message.list,
        ),
      ),
      Stream.runCollect,
      Effect.map(
        (messages) =>
          new Set(
            messages.flatMap((message) =>
              message.type === "user" || message.type === "synthetic" ? [String(message.id)] : [],
            ),
          ),
      ),
    );

  const snapshotOf = Effect.fnUntraced(function* (
    providerThread: OrchestrationV2ProviderThread,
    sessionId: string,
  ) {
    const history = yield* OpenCode2Client.paginate(
      { sessionID: Session.ID.make(sessionId), order: "asc" as const, limit: 100 },
      transport.client.message.list,
    ).pipe(Stream.runCollect);
    const snapshotAt = yield* DateTime.now;
    const messages = history.flatMap((message): Array<OrchestrationV2ConversationMessage> => {
      const text =
        message.type === "user"
          ? message.text
          : message.type === "assistant"
            ? textOf(message.content)
            : "";
      if (text.length === 0 || (message.type !== "user" && message.type !== "assistant")) {
        return [];
      }
      const createdAt = message.time.created;
      return [
        {
          createdBy: message.type === "user" ? "user" : "agent",
          creationSource: "provider",
          id: services.idAllocator.derive.messageFromProviderItem({
            driver: services.driver,
            nativeItemId: message.id,
          }),
          threadId: providerThread.appThreadId ?? transport.input.threadId,
          runId: null,
          nodeId: null,
          role: message.type,
          text,
          attachments: [],
          streaming: false,
          createdAt,
          updatedAt: createdAt,
        },
      ];
    });
    const lastUser = history.findLast((message) => message.type === "user")?.id;
    const state = transport.threads.get(sessionId);
    return {
      providerThread: {
        ...providerThread,
        providerSessionId: transport.input.providerSessionId,
        nativeConversationHeadRef: lastUser === undefined ? null : ref(lastUser, "weak"),
        status: "idle" as const,
        updatedAt: snapshotAt,
      },
      providerTurns: state === undefined ? [] : [...state.providerTurns.values()],
      messages,
      runtimeRequests: [],
    };
  });
  return {
    register,
    ensureQuiet,
    cancelStrandedSteers,
    clearRevert,
    rollBackTo,
    userMessages,
    snapshotOf,
  };
}
export type OpenCode2ThreadHistory = ReturnType<typeof makeOpenCode2ThreadHistory>;
