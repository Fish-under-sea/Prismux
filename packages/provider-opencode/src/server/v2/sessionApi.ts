import {
  AbsolutePath,
  Agent,
  Form,
  Location,
  Permission,
  Session,
  SessionMessage,
} from "@opencode/client/effect";
import type { OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import { providerMessageTextWithAttachmentPaths } from "@prismux/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { OPENCODE_PROVIDER } from "../protocol.ts";
import type { OpenCode2BackgroundWork } from "./background.ts";
import {
  ref,
  sessionIdOf,
  isContinuation,
  steerPromptId,
  boundaryAfter,
  isProviderAdapterError,
  malformedModel,
  sameModel,
  agentFor,
} from "./eventModel.ts";
import type { OpenCode2ThreadHistory } from "./history.ts";
import type { OpenCode2Access } from "./modelAccess.ts";
import {
  DECLINED,
  DISMISSED,
  declinedNote,
  formAnswer,
  approves,
  permissionGone,
  formGone,
  REQUEST_REPLY_TIMEOUT,
  deliver,
} from "./permissionRules.ts";
import type { OpenCode2Recovery } from "./recovery.ts";
import { RECONNECT_WAIT, INVENTORY_TIMEOUT } from "./recoveryPolicy.ts";
import type { OpenCode2RequestRouting } from "./requestRouting.ts";
import type { OpenCode2Requests } from "./requests.ts";
import type { OpenCode2Roster } from "./roster.ts";
import type { OpenCode2Services } from "./services.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Terminal } from "./shells.ts";
import type { OpenCode2Transport } from "./transport.ts";
import {
  INTERRUPT_TIMEOUT,
  ACTIVE_CHECK_TIMEOUT,
  CLEAR_PROMPT_REJECTIONS,
  OPENCODE_2_STILL_STOPPING,
} from "./turnPolicy.ts";
import type { OpenCode2TurnSubmission } from "./turnSubmission.ts";

export function makeOpenCode2SessionApi({
  services,
  transport,
  roster,
  terminal,
  access,
  requests,
  settlement,
  requestRouting,
  recovery,
  threadHistory,
  turnSubmission,
  backgroundWork,
}: {
  readonly services: OpenCode2Services;
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly terminal: OpenCode2Terminal;
  readonly access: OpenCode2Access;
  readonly requests: OpenCode2Requests;
  readonly settlement: OpenCode2Settlement;
  readonly requestRouting: OpenCode2RequestRouting;
  readonly recovery: OpenCode2Recovery;
  readonly threadHistory: OpenCode2ThreadHistory;
  readonly turnSubmission: OpenCode2TurnSubmission;
  readonly backgroundWork: OpenCode2BackgroundWork;
}) {
  const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
    instanceId: services.instanceId,
    driver: services.driver,
    providerSessionId: transport.input.providerSessionId,
    get providerSession() {
      return transport.session;
    },
    events: Stream.fromQueue(transport.events),
    // Idle release must wait for background children and held wakes after parent settlement.
    hasPendingBackgroundWork: Effect.sync(() =>
      [...transport.threads.values()].some(transport.owesWork),
    ),
    hasPendingBackgroundWorkForThread: (providerThread) =>
      Effect.sync(() => {
        const nativeId = providerThread.nativeThreadRef?.nativeId;
        const state = nativeId == null ? undefined : transport.threads.get(nativeId);
        return state !== undefined && transport.hasBackground(state);
      }),
    getModelContextWindow: (selection, cwd) =>
      selection.instanceId === services.instanceId
        ? transport.windowOf(cwd === undefined ? transport.session.cwd : cwd, selection.model)
        : undefined,
    ensureThread: Effect.fn("OpenCode2Adapter.ensureThread")(
      function* (threadInput) {
        if (threadInput.existingProviderThread?.nativeThreadRef != null) {
          return yield* runtime.resumeThread({
            providerThread: threadInput.existingProviderThread,
            threadId: threadInput.threadId,
            modelSelection: threadInput.modelSelection,
            runtimePolicy: threadInput.runtimePolicy,
          });
        }
        yield* access.readModelsOnce(threadInput.runtimePolicy.cwd);
        const model = transport.listedModelRef(
          threadInput.modelSelection,
          threadInput.runtimePolicy.cwd,
        );
        if (model === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: OPENCODE_PROVIDER,
            detail: malformedModel(threadInput.modelSelection.model),
          });
        }
        const directory = threadInput.runtimePolicy.cwd ?? services.host.paths.cwd;
        const policy = threadInput.runtimePolicy;
        const permissions = yield* access.rulesFor(
          { directory, agent: "build", grants: [] },
          policy,
          threadInput.threadId,
        );
        const title = threadInput.title?.trim() || undefined;
        // A session created with a title is never titled by OpenCode's own model.
        const created = yield* transport.client.session.create({
          location: Location.PublicRef.make({ directory: AbsolutePath.make(directory) }),
          model,
          permissions,
          ...(title === undefined ? {} : { title }),
        });
        const createdAt = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread = {
          ...(threadInput.existingProviderThread ?? {
            id: services.idAllocator.derive.providerThread({
              driver: services.driver,
              nativeThreadId: created.id,
            }),
            driver: services.driver,
            providerInstanceId: services.instanceId,
            appThreadId: threadInput.threadId,
            ownerNodeId: null,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
          }),
          providerSessionId: transport.input.providerSessionId,
          nativeThreadRef: ref(created.id),
          nativeConversationHeadRef: null,
          status: "idle",
          updatedAt: createdAt,
        };
        const state = threadHistory.register(
          providerThread,
          {
            id: created.id,
            model: created.model,
            agent: created.agent,
            title: title ?? created.title,
            permissions,
          },
          directory,
        );
        state.policy = policy;
        return state.providerThread;
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: services.driver,
                  threadId: threadInput.threadId,
                  cause,
                }),
          ),
        ),
    ),
    resumeThread: Effect.fn("OpenCode2Adapter.resumeThread")(
      function* (threadInput) {
        const sessionId = yield* sessionIdOf(threadInput.providerThread);
        if (threadInput.runtimePolicy !== undefined) {
          yield* access.readModelsOnce(threadInput.runtimePolicy.cwd);
        }
        const native = yield* transport.client.session.get({
          sessionID: Session.ID.make(sessionId),
        });
        const providerThread: OrchestrationV2ProviderThread = {
          ...threadInput.providerThread,
          providerSessionId: transport.input.providerSessionId,
          status: "idle",
          updatedAt: yield* DateTime.now,
        };
        const cwd = threadInput.runtimePolicy?.cwd;
        const loaded = transport.threads.has(sessionId);
        const state = threadHistory.register(
          providerThread,
          native,
          cwd ?? native.location.directory,
        );
        if (!loaded) yield* requests.stopLeftoverRequests(state);
        if (!loaded && transport.supportsNativeGoals()) {
          yield* transport
            .readGoal(state)
            .pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.ignore({ log: true }));
        }
        if (!loaded) yield* terminal.recoverShells(state).pipe(Effect.ignore({ log: true }));
        yield* access.writeRules(state, threadInput.runtimePolicy ?? state.policy);
        if (cwd != null && native.location.directory !== cwd) {
          yield* transport.client.session.move({
            sessionID: Session.ID.make(sessionId),
            directory: AbsolutePath.make(cwd),
          });
        }
        return state.providerThread;
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: services.driver,
                  providerSessionId: transport.input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
          ),
        ),
    ),
    compactThread: (turnInput) =>
      runtime.startTurn({ ...turnInput, message: { ...turnInput.message, text: "/compact" } }),
    resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
    startTurn: Effect.fn("OpenCode2Adapter.startTurn")(
      function* (turnInput) {
        // Waited out before the session's gate, so a rollback or fork is not
        // held behind a reconnect.
        if (recovery.streamFailure !== undefined) {
          yield* Deferred.await(recovery.reconnected).pipe(
            Effect.timeout(RECONNECT_WAIT),
            Effect.ignore,
          );
        }
        if (recovery.streamFailure !== undefined) {
          return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: services.driver,
            providerSessionId: transport.input.providerSessionId,
            cause: recovery.streamFailure,
          });
        }
        // Gate checks/setup so rollback/fork sees either no turn or the installed turn; prompt outside it.
        const started = yield* transport.exclusive(turnInput.providerThread)(
          Effect.gen(function* () {
            const sessionId = yield* sessionIdOf(turnInput.providerThread);
            const state = transport.threads.get(sessionId);
            if (state === undefined) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENCODE_PROVIDER,
                detail: `OpenCode session ${sessionId} is not registered`,
              });
            }
            if (state.active !== undefined) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENCODE_PROVIDER,
                detail: `OpenCode session ${sessionId} already has an active turn`,
                reason: "previous_turn_active",
              });
            }
            if (isContinuation(turnInput)) return yield* backgroundWork.runWake(state, turnInput);
            const afterUnsettled = state.unsettled;
            let stillStopping = false;
            if (state.unsettled) {
              const active = yield* transport.client.session
                .active()
                .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT));
              stillStopping = sessionId in active;
              if (stillStopping) {
                yield* transport.client.session
                  .interrupt({ sessionID: Session.ID.make(sessionId) })
                  .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
              } else {
                state.unsettled = false;
              }
            }
            const begin = turnSubmission.beginTurn(state, turnInput, afterUnsettled);
            if (stillStopping) {
              yield* begin;
              return yield* settlement.finishTurn(state, {
                status: "failed",
                failure: makeProviderFailure({
                  message: OPENCODE_2_STILL_STOPPING,
                  class: "provider_error",
                }),
              });
            }
            const model = transport.listedModelRef(
              turnInput.modelSelection,
              turnInput.runtimePolicy.cwd,
            );
            if (model === undefined) {
              yield* begin;
              return yield* settlement.finishTurn(state, {
                status: "failed",
                failure: makeProviderFailure({
                  message: malformedModel(turnInput.modelSelection.model),
                  class: "validation_error",
                }),
              });
            }
            // Switch to the plan agent before writing rules to retain its own path allows.
            const agent = agentFor(turnInput);
            if (agent !== state.agent) {
              yield* transport.client.session.switchAgent({
                sessionID: Session.ID.make(sessionId),
                agent: Agent.ID.make(agent),
              });
              state.agent = agent;
            }
            // Refresh stale mode rules; running subagent updates are best effort because they outlive this turn.
            yield* access.writeRules(state, turnInput.runtimePolicy);
            yield* access
              .writeTitle(state, turnInput.appThread.title)
              .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));
            for (const call of transport.runningCalls(state)) {
              if (call.child === undefined) continue;
              yield* access
                .writeRules(call.child, turnInput.runtimePolicy)
                .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));
            }
            if (!sameModel(model, state.model)) {
              yield* transport.client.session.switchModel({
                sessionID: Session.ID.make(sessionId),
                model,
              });
              state.model = model;
            }
            // Old undelivered steers would run first; failed rollback stages would commit on this prompt.
            yield* threadHistory.cancelStrandedSteers(state);
            if (transport.stagedReverts.has(sessionId)) yield* threadHistory.clearRevert(sessionId);
            yield* turnSubmission.prepareTurn(sessionId, state, turnInput);
            const turn = yield* begin;
            turn.unsent = true;
            yield* transport.lock.withPermit(backgroundWork.takeRunningWake(state));
            return { state, sessionId, turn };
          }),
        );
        if (started === undefined) return;
        const { state, sessionId, turn } = started;
        yield* turnSubmission.submit(sessionId, turnInput, state, turn).pipe(
          // Forget externally deleted sessions so the next turn recreates them with handoff.
          Effect.catchTags({
            SessionNotFoundError: () =>
              settlement
                .finishTurn(
                  state,
                  {
                    status: "failed",
                    failure: makeProviderFailure({
                      message:
                        "The OpenCode session no longer exists. Send the message again to continue in a new session.",
                      class: "provider_error",
                    }),
                  },
                  "broken",
                )
                .pipe(Effect.andThen(Effect.sync(() => transport.threads.delete(sessionId)))),
          }),
          Effect.tapError((cause) =>
            state.active === turn
              ? Effect.gen(function* () {
                  if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) transport.markUnsettled(state);
                  yield* settlement.finishTurn(state, {
                    status: "failed",
                    failure: makeProviderFailure({ cause, class: "provider_error" }),
                  });
                })
              : Effect.void,
          ),
        );
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: services.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause,
                }),
          ),
        ),
    ),
    steerTurn: Effect.fn("OpenCode2Adapter.steerTurn")(
      function* (steerInput) {
        const sessionId = yield* sessionIdOf(steerInput.providerThread);
        const state = transport.threads.get(sessionId);
        const turn = state?.active;
        if (
          state === undefined ||
          turn === undefined ||
          turn.providerTurn.id !== steerInput.providerTurnId ||
          turn.interrupted
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: OPENCODE_PROVIDER,
            detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
          });
        }
        const inboxID = steerPromptId(sessionId, steerInput.message.messageId);
        if (turn.settledInbox.has(inboxID)) return;
        turn.steers.add(inboxID);
        state.strandedSteers.delete(inboxID);
        const { files, messageText } = yield* Effect.gen(function* () {
          const files = yield* turnSubmission.promptFiles(steerInput.message.attachments);
          const messageText = (yield* providerMessageTextWithAttachmentPaths({
            text: steerInput.message.text,
            attachments: steerInput.message.attachments,
            resolveAttachmentPath: services.host.resolveAttachmentPath,
            resolveExtractedTextPath: services.host.resolveExtractedTextPath,
          })).trim();
          return { files, messageText };
        }).pipe(
          Effect.onInterrupt(() =>
            transport.lock.withPermit(
              Effect.gen(function* () {
                turn.steers.delete(inboxID);
                state.strandedSteers.delete(inboxID);
                if (state.active === turn) yield* settlement.endIfSettled(state, turn);
              }),
            ),
          ),
        );
        if (state.active !== turn || turn.interrupted) {
          yield* transport.lock.withPermit(
            Effect.gen(function* () {
              turn.steers.delete(inboxID);
              // Stop may have stranded this steer, but it never reached OpenCode.
              state.strandedSteers.delete(inboxID);
              if (state.active === turn) {
                if (turn.interrupted && turn.heldEnd !== undefined) {
                  turn.heldEnd = { status: "interrupted" };
                }
                yield* settlement.endIfSettled(state, turn);
              }
            }),
          );
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: OPENCODE_PROVIDER,
            detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
          });
        }
        yield* transport.client.session
          .prompt({
            sessionID: Session.ID.make(sessionId),
            id: inboxID,
            text: messageText,
            ...(files.length === 0 ? {} : { files }),
            delivery: "steer",
          })
          .pipe(
            Effect.tapError((cause) =>
              transport.lock.withPermit(
                Effect.gen(function* () {
                  turn.steers.delete(inboxID);
                  if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) state.strandedSteers.add(inboxID);
                  if (state.active === turn) yield* settlement.endIfSettled(state, turn);
                }),
              ),
            ),
          );
      },
      (effect, steerInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: services.driver,
                  providerThreadId: steerInput.providerThread.id,
                  providerTurnId: steerInput.providerTurnId,
                  cause,
                }),
          ),
        ),
    ),
    interruptTurn: Effect.fn("OpenCode2Adapter.interruptTurn")(
      function* (interruptInput) {
        const sessionId = yield* sessionIdOf(interruptInput.providerThread);
        const state = transport.threads.get(sessionId);
        if (state === undefined) return;
        const turn = state.active;
        // User Stop must end background children and their report execution; steering leaves them running.
        if (interruptInput.requestRuntimeRestart === true)
          yield* backgroundWork.stopBackground(state);
        if (turn === undefined || turn.providerTurn.id !== interruptInput.providerTurnId) {
          return;
        }
        turn.interrupted = true;
        const reply = yield* transport.client.session
          .interrupt({ sessionID: Session.ID.make(sessionId) })
          .pipe(
            Effect.timeoutOption(INTERRUPT_TIMEOUT),
            Effect.tapError(() =>
              Effect.sync(() => {
                turn.interrupted = false;
              }),
            ),
          );
        if (reply._tag === "None") {
          if (state.active !== turn) return;
          // The turn stays open: its tools may still run, and the user decides whether to Force stop.
          return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
            driver: OPENCODE_PROVIDER,
            providerThreadId: interruptInput.providerThread.id,
            providerTurnId: interruptInput.providerTurnId,
            timeoutMs: INTERRUPT_TIMEOUT,
          });
        }
        // Recovery may hold the terminal event behind a blocked history read.
        if (reply.value.interrupted && recovery.streamFailure !== undefined) {
          return yield* transport.lock.withPermit(
            Effect.gen(function* () {
              if (state.active !== turn) return;
              transport.markUnsettled(state);
              yield* settlement.finishTurn(state, { status: "interrupted" });
            }),
          );
        }
        // Stop between steer executions retracts pending steers and skips any run they already started.
        if (!reply.value.interrupted && state.active === turn && turn.heldEnd !== undefined) {
          transport.markUnsettled(state);
          yield* transport.lock.withPermit(settlement.finishTurn(state, { status: "interrupted" }));
          return yield* threadHistory.cancelStrandedSteers(state);
        }
        if (!reply.value.interrupted && state.active === turn && turn.unsent) {
          return yield* transport.lock.withPermit(
            settlement.finishTurn(state, { status: "interrupted" }),
          );
        }
        if (!reply.value.interrupted && state.active === turn) {
          turn.interrupted = false;
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: OPENCODE_PROVIDER,
            detail: `OpenCode session ${sessionId} had nothing running to stop`,
          });
        }
      },
      (effect, interruptInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: services.driver,
                  providerThreadId: interruptInput.providerThread.id,
                  providerTurnId: interruptInput.providerTurnId,
                  cause,
                }),
          ),
        ),
    ),
    awaitBackgroundTasks: Effect.fn("OpenCode2Adapter.awaitBackgroundTasks")(
      function* ({ providerThread, taskIds, awaited }) {
        const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
        const state = nativeThreadId == null ? undefined : transport.threads.get(nativeThreadId);
        if (state === undefined) return { matched: [] };
        const sessions = transport.sessionsOf(state);
        const matched = [...new Set(taskIds)].filter((taskId) => {
          const shell = transport.shells.get(taskId);
          return shell === undefined
            ? transport.wakeLaunchingShell(state, taskId) !== undefined
            : shell.running && sessions.includes(shell.state);
        });
        if (matched.length === 0) return { matched };
        for (const taskId of matched) {
          const shell = transport.shells.get(taskId);
          if (shell === undefined) {
            const held = transport.wakeLaunchingShell(state, taskId)!.awaited;
            if (awaited) held.add(taskId);
            else held.delete(taskId);
            continue;
          }
          shell.awaited = awaited;
          yield* roster.syncRosterAncestors(shell.state);
        }
        return { matched };
      },
      (effect) => effect.pipe(transport.lock.withPermit),
    ),
    stopTask: Effect.fn("OpenCode2Adapter.stopTask")(function* ({ providerThread, taskId }) {
      const shell = transport.shells.get(taskId);
      const state =
        providerThread.nativeThreadRef == null
          ? undefined
          : transport.threads.get(providerThread.nativeThreadRef.nativeId ?? "");
      if (
        state === undefined ||
        shell === undefined ||
        !transport.sessionsOf(state).includes(shell.state)
      )
        return;
      yield* transport.lock.withPermit(terminal.stopShell(taskId)).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: services.driver,
              detail: "Could not stop the OpenCode shell.",
              cause,
            }),
        ),
      );
    }),
    unloadThread: Effect.fn("OpenCode2Adapter.unloadThread")(function* ({ providerThread }) {
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      const state = nativeId == null ? undefined : transport.threads.get(nativeId);
      if (
        nativeId == null ||
        state === undefined ||
        state.active !== undefined ||
        transport.hasBackground(state)
      ) {
        return;
      }
      transport.threads.delete(nativeId);
      transport.sessionCommandPrefixes.clearSession(nativeId);
      for (const [child, owner] of transport.childOwners) {
        if (owner !== state) continue;
        transport.childOwners.delete(child);
        transport.threads.delete(child);
        transport.sessionCommandPrefixes.clearSession(child);
      }
      if (state.mcp !== undefined) yield* turnSubmission.removeMcp(state.mcp);
    }),
    respondToRuntimeRequest: Effect.fn("OpenCode2Adapter.respondToRuntimeRequest")(
      function* (requestInput) {
        const entry = transport.pending.get(requestInput.requestId);
        if (entry === undefined || entry.answering) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: `No pending OpenCode request ${requestInput.requestId}`,
          });
        }
        const { decision, answers } = requestInput;
        const { native } = entry;
        if (native.type === "permission" && decision === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: services.driver,
            detail: `OpenCode approval request ${requestInput.requestId} requires a decision`,
          });
        }
        entry.answering = true;
        // Native always grants persist in the asking subagent's project, not its parent's.
        const asker = transport.threads.get(entry.sessionId) ?? entry.state;
        const hasPrefixInput = requestInput.approvedCommandPrefix !== undefined;
        const isScopedPrefixGrant =
          hasPrefixInput &&
          native.type === "permission" &&
          entry.request.kind === "command" &&
          decision === "acceptForSession";
        if (isScopedPrefixGrant) {
          const runtimeMode = transport.rootOf(asker).policy.runtimeMode;
          transport.sessionCommandPrefixes.allow(
            entry.sessionId,
            requestInput.approvedCommandPrefix,
            runtimeMode,
          );
        } else if (
          !hasPrefixInput &&
          native.type === "permission" &&
          (decision === "acceptForSession" || decision === "acceptAlways")
        ) {
          const state = asker;
          for (const resource of native.save) {
            if (
              !state.grants.some(
                (grant) => grant.action === native.action && grant.resource === resource,
              )
            ) {
              state.grants.push({ action: native.action, resource, effect: "allow" });
            }
          }
          yield* access
            .writeRules(state, transport.rootOf(state).policy)
            .pipe(Effect.ignore({ log: true }));
        }
        const sessionID = Session.ID.make(entry.sessionId);
        if (native.type === "permission" && decision === "decline") {
          yield* transport.client.session
            .synthetic({
              sessionID,
              text: declinedNote(native.action, native.resources),
              delivery: "steer",
              resume: false,
            })
            .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));
        }
        const delivered = yield* native.type === "permission"
          ? deliver(
              transport.client.permission
                .reply({
                  sessionID,
                  requestID: Permission.ID.make(native.id),
                  decision: decision !== undefined && approves(decision) ? "once" : "reject",
                  ...(decision === "decline" ? { message: DECLINED } : {}),
                })
                .pipe(Effect.catchTags(permissionGone)),
            )
          : deliver(
              (answers === undefined || decision === "decline" || decision === "cancel"
                ? transport.client.session.form.cancel({
                    sessionID: entry.sessionId,
                    formID: Form.ID.make(native.id),
                    // Without a message OpenCode aborts the step, and a background subagent never reports.
                    ...(asker.subagent === undefined ? {} : { message: DISMISSED }),
                  })
                : transport.client.session.form.reply({
                    sessionID: entry.sessionId,
                    formID: Form.ID.make(native.id),
                    answer: formAnswer(native.form, answers),
                  })
              ).pipe(Effect.catchTags(formGone)),
            );
        yield* requests.forgetRequest(entry);
        if (!delivered) yield* requestRouting.abandonRequest(asker, "answer not delivered");
      },
      (effect, requestInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: services.driver,
                  requestId: requestInput.requestId,
                  cause,
                }),
          ),
        ),
    ),
    readThreadSnapshot: Effect.fn("OpenCode2Adapter.readThreadSnapshot")(
      function* ({ providerThread }) {
        const sessionId = yield* sessionIdOf(providerThread);
        return yield* threadHistory.snapshotOf(providerThread, sessionId);
      },
      (effect, { providerThread }) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: services.driver,
                  providerThreadId: providerThread.id,
                  cause,
                }),
          ),
        ),
    ),
    rollbackThread: Effect.fn("OpenCode2Adapter.rollbackThread")(
      function* (rollbackInput) {
        const { providerThread, target } = rollbackInput;
        const sessionId = yield* sessionIdOf(providerThread);
        yield* threadHistory.ensureQuiet(sessionId, "roll back");
        if (!transport.threads.has(sessionId)) {
          yield* runtime.resumeThread({ providerThread });
          yield* threadHistory.ensureQuiet(sessionId, "roll back");
        }
        const boundary = yield* boundaryAfter(
          rollbackInput.providerThreadTurns,
          providerThread.id,
          target.type === "provider_turn" ? target.providerTurn : undefined,
          yield* threadHistory.userMessages(sessionId),
        );
        if (boundary !== null) {
          yield* threadHistory.rollBackTo(sessionId, SessionMessage.ID.make(boundary));
        }
        const keptOrdinal = target.type === "provider_turn" ? target.providerTurn.ordinal : 0;
        const loaded = transport.threads.get(sessionId);
        for (const [id, turn] of loaded?.providerTurns ?? []) {
          if (turn.ordinal > keptOrdinal) loaded?.providerTurns.delete(id);
        }
        const snapshot = yield* threadHistory.snapshotOf(providerThread, sessionId);
        const kept = new Map(
          rollbackInput.providerThreadTurns
            .filter(
              (turn) => turn.providerThreadId === providerThread.id && turn.ordinal <= keptOrdinal,
            )
            .map((turn) => [turn.id, turn] as const),
        );
        for (const turn of snapshot.providerTurns) kept.set(turn.id, turn);
        return { ...snapshot, providerTurns: [...kept.values()] };
      },
      (effect, rollbackInput) =>
        effect.pipe(
          transport.exclusive(rollbackInput.providerThread),
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: services.driver,
                  providerThreadId: rollbackInput.providerThread.id,
                  checkpointId: rollbackInput.target.checkpointId,
                  cause,
                }),
          ),
        ),
    ),
    forkThread: Effect.fn("OpenCode2Adapter.forkThread")(
      function* (forkInput) {
        const source = forkInput.sourceProviderThread;
        const sourceId = yield* sessionIdOf(source);
        // Fork only quiet history; OpenCode otherwise copies partially written runs.
        yield* threadHistory.ensureQuiet(sourceId, "fork");
        const selected =
          forkInput.providerTurnId === undefined
            ? undefined
            : forkInput.sourceProviderTurns?.find((turn) => turn.id === forkInput.providerTurnId);
        if (forkInput.providerTurnId !== undefined && selected === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: OPENCODE_PROVIDER,
            detail: `OpenCode fork boundary turn ${forkInput.providerTurnId} was not found`,
          });
        }
        const before =
          selected === undefined
            ? null
            : yield* boundaryAfter(
                forkInput.sourceProviderTurns ?? [],
                source.id,
                selected,
                yield* threadHistory.userMessages(sourceId, ["user", "synthetic"]),
              );
        const forked = yield* transport.client.session.fork({
          sessionID: Session.ID.make(sourceId),
          ...(before === null ? {} : { before: SessionMessage.ID.make(before) }),
        });
        const createdAt = yield* DateTime.now;
        const inheritedInstructions =
          transport.threads.get(sourceId)?.instructions ??
          source.nativeMetadata?.openCodeFrozenInstructions;
        const providerThread: OrchestrationV2ProviderThread = {
          id: services.idAllocator.derive.providerThread({
            driver: services.driver,
            nativeThreadId: forked.id,
          }),
          driver: services.driver,
          providerInstanceId: services.instanceId,
          providerSessionId: transport.input.providerSessionId,
          appThreadId: forkInput.targetThreadId,
          ownerNodeId: forkInput.ownerNodeId ?? null,
          nativeThreadRef: ref(forked.id),
          nativeConversationHeadRef: null,
          ...(inheritedInstructions === undefined
            ? {}
            : {
                nativeMetadata: {
                  openCodeFrozenInstructions: inheritedInstructions,
                },
              }),
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: {
            providerThreadId: source.id,
            ...(forkInput.providerTurnId === undefined
              ? {}
              : { providerTurnId: forkInput.providerTurnId }),
          },
          createdAt,
          updatedAt: createdAt,
        };
        // Forks inherit source worktrees and skip initial resume; relocate to the destination now.
        const cwd = forkInput.runtimePolicy?.cwd;
        const state = threadHistory.register(
          providerThread,
          forked,
          cwd ?? forked.location.directory,
        );
        yield* access.writeRules(state, forkInput.runtimePolicy ?? state.policy);
        if (cwd != null && forked.location.directory !== cwd) {
          yield* transport.client.session.move({
            sessionID: Session.ID.make(forked.id),
            directory: AbsolutePath.make(cwd),
          });
        }
        return state.providerThread;
      },
      (effect, forkInput) =>
        effect.pipe(
          transport.exclusive(forkInput.sourceProviderThread),
          Effect.mapError((cause) =>
            isProviderAdapterError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver: services.driver,
                  providerThreadId: forkInput.sourceProviderThread.id,
                  cause,
                }),
          ),
        ),
    ),
  };
  return runtime;
}
