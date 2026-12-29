import type { OrchestrationV2ProviderTurn } from "@prismux/core-contracts";
import { buildContextInjectionTurnItem } from "@prismux/provider-core/server/contextInjectionTracker";
import {
  parseLeadingPlanCommand,
  stripLeadingPlanCommandForProvider,
} from "@prismux/provider-core/server/proposedPlanExtraction";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { createTurnStepTimingTracker } from "@prismux/provider-core/server/turnStepTiming";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { parsePiCompactCommand } from "../commands.js";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
} from "../rpc.js";
import type { PiEventLoop } from "./events.js";
import type { PiExtensions } from "./extensionUi.js";
import { piIsShellCommandApprovalTitle, piUiResponse } from "./questions.js";
import type { PiRequests } from "./requests.js";
import { PI_PROVIDER, type PiServices } from "./services.js";
import type { PiSession } from "./session.js";
import {
  type PiForkBoundary,
  piForkBoundary,
  piForkEntry,
  piThreadSnapshot,
} from "./sessionTree.js";
import type { PiUpdates } from "./sessionUpdates.js";
import type { PiSettlement } from "./settlement.js";
import type { PiStream } from "./streaming.js";
import type { PiThreads } from "./threads.js";
import { contentText } from "./toolOutput.js";
import { providerRef, type ActivePiTurn, isLiveSessionOf } from "./turnState.js";

export function makePiApi({
  services,
  session,
  updates,
  requests,
  stream,
  extensions,
  settlement,
  eventLoop,
  threads,
}: {
  readonly services: PiServices;
  readonly session: PiSession;
  readonly updates: PiUpdates;
  readonly requests: PiRequests;
  readonly stream: PiStream;
  readonly extensions: PiExtensions;
  readonly settlement: PiSettlement;
  readonly eventLoop: PiEventLoop;
  readonly threads: PiThreads;
}) {
  const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
    instanceId: services.options.instanceId,
    driver: PI_PROVIDER,
    providerSessionId: session.input.providerSessionId,
    get providerSession() {
      return session.sessionEntity;
    },
    events: Stream.fromQueue(session.events),
    backgroundTasksEndWithProcess: true,
    hasPendingBackgroundWork: Effect.sync(() => session.pendingWake !== null),
    hasPendingBackgroundWorkForThread: (providerThread) =>
      Effect.sync(
        () =>
          session.pendingWake !== null &&
          session.pendingWake.state.providerThread.id === providerThread.id,
      ),
    getModelContextWindow: updates.getModelContextWindow,
    ensureThread: (threadInput) =>
      threads.registerThread(threadInput).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterEnsureThreadError({
              driver: PI_PROVIDER,
              threadId: threadInput.threadId,
              cause,
            }),
        ),
      ),
    resumeThread: (threadInput) =>
      threads
        .registerThread({
          threadId:
            threadInput.threadId ??
            threadInput.providerThread.appThreadId ??
            session.input.threadId,
          modelSelection: threadInput.modelSelection ?? session.input.modelSelection,
          runtimePolicy: threadInput.runtimePolicy ?? session.input.runtimePolicy,
          existingProviderThread: threadInput.providerThread,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterResumeThreadError({
                driver: PI_PROVIDER,
                providerSessionId: session.input.providerSessionId,
                providerThreadId: threadInput.providerThread.id,
                cause,
              }),
          ),
        ),
    compactThread: (turnInput) => {
      const trimmed = turnInput.message.text.trim();
      const compactText =
        parsePiCompactCommand(trimmed) !== null
          ? trimmed
          : trimmed.length > 0
            ? `/compact ${trimmed}`
            : "/compact";
      return runtime.startTurn({
        ...turnInput,
        message: { ...turnInput.message, text: compactText },
      });
    },
    startTurn: Effect.fn("PiAdapter.startTurn")(
      function* (turnInput) {
        if (session.registrationInProgress)
          return yield* services.protocolError("Cannot start a Pi turn during registration");
        if (session.rollbackBarrier !== null)
          return yield* services.protocolError("Cannot start a Pi turn during rollback");
        const state = session.threadState;
        if (state === null) {
          return yield* services.protocolError("Pi session has no registered thread");
        }
        while (true) {
          if (state.activeTurn !== null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: PI_PROVIDER,
              detail: `Pi provider thread ${turnInput.providerThread.id} already has an active turn`,
              reason: "previous_turn_active",
            });
          }
          if (session.closed || session.stopRequested)
            return yield* services.protocolError("Cannot start a Pi turn after session closure");
          if (session.pendingPromptResponsesDrained === null) break;
          yield* Deferred.await(session.pendingPromptResponsesDrained);
        }
        if (!isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)) {
          return yield* services.protocolError("Pi turn requested for a different native session");
        }
        // Fork adoption uses the orchestrator-allocated row; preserve that identity in later updates.
        const continuation =
          turnInput.message.createdBy === "agent" &&
          turnInput.message.creationSource === "provider";
        if (!continuation) {
          yield* threads.applySelection(turnInput.modelSelection);
          yield* threads.applyInteractionMode(turnInput.runtimePolicy.interactionMode);
        }
        if (turnInput.appThread.title !== session.appliedSessionName) {
          yield* requests
            .request({
              type: "set_session_name",
              name: turnInput.appThread.title,
            })
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => (session.appliedSessionName = turnInput.appThread.title)),
              ),
              Effect.ignore,
            );
        }
        // Resolve attachments before turn installation so failures cannot strand activeTurn.
        // Inject instructions through before_agent_start; wrapping user text breaks slash-command expansion.
        const compactCommand = continuation ? null : parsePiCompactCommand(turnInput.message.text);
        const effectiveUserText =
          turnInput.runtimePolicy.interactionMode === "plan" &&
          parseLeadingPlanCommand(turnInput.message.text).matched
            ? stripLeadingPlanCommandForProvider(turnInput.message.text)
            : turnInput.message.text;
        const payload =
          !continuation && compactCommand === null
            ? yield* threads.resolvePromptPayload(effectiveUserText, turnInput.message.attachments)
            : null;
        const startedAt = yield* DateTime.now;
        const syntheticNativeTurnId = `${state.providerThread.id}:attempt:${turnInput.attemptId}`;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: services.idAllocator.derive.providerTurn({
            driver: PI_PROVIDER,
            nativeTurnId: syntheticNativeTurnId,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: providerRef(syntheticNativeTurnId, "weak"),
          ...(state.providerThread.nativeThreadRef === null
            ? {}
            : { nativeThreadRef: state.providerThread.nativeThreadRef }),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };
        const activeTurn: ActivePiTurn = {
          turnInput,
          providerTurn,
          startedAt,
          itemOrdinals: new Map(),
          nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          messageOrdinal: 0,
          streamItems: new Map(),
          toolArgs: new Map(),
          toolStartedAt: new Map(),
          commandOutputBytes: new Map(),
          interrupted: false,
          nativeAborted: false,
          sawAgentActivity: false,
          adoptedWake: false,
          promptMayBeCommandOnly:
            compactCommand !== null || (payload?.message.trimStart().startsWith("/") ?? false),
          compactedThisTurn: false,
          completedCompactionEmitted: false,
          latestCompactionAfterTokens: null,
          lastLiveUsedTokens: null,
          lastLiveUsageSignature: null,
          lastMessageUsage: undefined,
          currentMessageUsage: undefined,
          turnUsageAccumulator: {
            steps: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            models: [],
          },
          stepTiming: createTurnStepTimingTracker(),
          settleProbeGeneration: 0,
          settleWhenIdle: false,
          compactionCancelled: false,
          manualCompactInFlight: compactCommand !== null,
          activeCompaction: null,
          activeProviderRetry: null,
          failure: null,
          rejectedPromptFailure: null,
          unreadSteers: [],
        };
        // Lock only install/send/start events; correlated setup must leave the pump free for dialogs.
        while (true) {
          const pendingAck = yield* Effect.gen(function* () {
            if (
              session.threadState !== state ||
              session.registrationInProgress ||
              state.activeTurn !== null ||
              session.closed ||
              session.stopRequested ||
              session.rollbackBarrier !== null ||
              !isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)
            ) {
              return yield* services.protocolError(
                "Pi turn ownership changed before it could start",
              );
            }
            if (session.pendingPromptResponsesDrained !== null)
              return session.pendingPromptResponsesDrained;
            const wake = session.pendingWake?.state === state ? session.pendingWake : null;
            if (wake !== null && wake.state.providerThread.appThreadId !== turnInput.threadId) {
              return yield* services.protocolError(
                "Pi native wake belongs to a different app thread",
              );
            }
            session.pendingWake = null;
            state.providerThread = {
              ...turnInput.providerThread,
              nativeThreadRef: state.providerThread.nativeThreadRef,
            };
            state.activeTurn = activeTurn;
            session.currentRuntimeMode = turnInput.runtimePolicy.runtimeMode;
            session.sessionCommandPrefixes.syncRuntimeMode("pi", session.currentRuntimeMode);
            activeTurn.adoptedWake = wake !== null && !continuation;
            if (compactCommand !== null) {
              yield* session.connection.send(requests.compactRpcRecord(compactCommand));
              session.pendingCompactResponses.push({
                providerTurnId: providerTurn.id,
                kind: "turn_start",
              });
            } else if (payload !== null) {
              activeTurn.stepTiming.startStep(DateTime.toEpochMillis(startedAt));
              yield* requests.sendPrompt({
                providerTurnId: providerTurn.id,
                kind: "turn_start",
                record: {
                  type: "prompt",
                  message: payload.message,
                  streamingBehavior: "steer",
                  ...(payload.images.length === 0 ? {} : { images: payload.images }),
                },
              });
            }
            yield* updates.emit({
              type: "provider_turn.updated",
              driver: PI_PROVIDER,
              threadId: turnInput.threadId,
              providerTurn,
            });
            if (
              !continuation &&
              !turnInput.resume &&
              turnInput.restartContinuationOfRunId === undefined
            ) {
              const observedInjections = services.contextInjectionTracker.observeTurn({
                providerThreadId: String(turnInput.providerThread.id),
                agent: "pi",
                cwd: turnInput.runtimePolicy.cwd ?? session.cwd,
                homeDir: services.hostHomeDir,
                env: { ...services.hostEnvironment, ...services.options.environment },
                platform: services.hostPlatform,
                branch: turnInput.appThread.branch,
                runtimeMode: turnInput.runtimePolicy.runtimeMode,
                interactionMode: turnInput.runtimePolicy.interactionMode,
                model: turnInput.modelSelection.model,
                alreadyHasTurns:
                  turnInput.providerTurnOrdinal > 1 || turnInput.nativeThreadHasTurns === true,
              });
              for (const injection of observedInjections) {
                const nativeItemId = `context-injection:${providerTurn.id}:${injection.sourceKey}:${injection.digest.slice(0, 12)}`;
                const base = stream.baseItemFields(activeTurn, nativeItemId, startedAt, startedAt);
                yield* updates.emit({
                  type: "turn_item.updated",
                  driver: PI_PROVIDER,
                  turnItem: buildContextInjectionTurnItem({
                    id: base.id,
                    threadId: base.threadId,
                    runId: base.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: base.providerThreadId,
                    providerTurnId: base.providerTurnId,
                    nativeItemRef: {
                      driver: PI_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    ordinal: base.ordinal,
                    occurredAt: startedAt,
                    payload: injection,
                  }),
                });
              }
            }
            yield* updates.updateProviderThread(state, {
              status: "active",
              firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
              lastRunOrdinal: turnInput.runOrdinal,
            });
            yield* updates.updateProviderSession("running", null);
            if (wake !== null) {
              for (const event of wake.events) {
                if (!continuation && event["type"] === "agent_settled") {
                  activeTurn.nativeAborted = event["aborted"] === true;
                  activeTurn.settleWhenIdle = true;
                  continue;
                }
                yield* eventLoop.handleSessionEvent(event);
              }
            } else if (continuation) {
              yield* settlement.finalizeTurn(state);
            }
            if (session.outOfTurnExtensionErrors.length > 0) {
              yield* Queue.offer(session.connection.events, {
                type: "prismux.flush_extension_errors",
              });
            }
            return null;
          }).pipe(
            session.sessionEventPermit.withPermits(1),
            Effect.tapError(() =>
              Effect.sync(() => {
                if (state.activeTurn === activeTurn) state.activeTurn = null;
              }),
            ),
          );
          if (pendingAck === null) break;
          // The native event pump needs the permit to consume the actual ACK.
          yield* Deferred.await(pendingAck);
        }
        // Pi acks `prompt` only after slash-command expansion completes,
        // and extension commands may block on user dialogs indefinitely.
        // Correlated responses therefore return later through the event pump.
      },
      (effect, turnInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: PI_PROVIDER,
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
                runId: turnInput.runId,
                cause,
              }),
          ),
        ),
    ),
    steerTurn: Effect.fn("PiAdapter.steerTurn")(
      function* (steerInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
        const turn = session.threadState?.activeTurn ?? null;
        if (turn === null || turn.providerTurn.id !== steerInput.providerTurnId) {
          return yield* services.protocolError(
            `Pi turn ${steerInput.providerTurnId} is not active`,
          );
        }
        const compactCommand = parsePiCompactCommand(steerInput.message.text);
        const payload =
          compactCommand === null
            ? yield* threads.resolvePromptPayload(
                steerInput.message.text,
                steerInput.message.attachments,
              )
            : null;
        // prompt with steer atomically queues or starts; fire-and-forget under the permit avoids dialog deadlocks.
        // /compact uses its RPC, which aborts the agent first.
        yield* session.sessionEventPermit.withPermits(1)(
          Effect.gen(function* () {
            if (session.threadState?.activeTurn !== turn) {
              return yield* services.protocolError(
                `Pi turn ${steerInput.providerTurnId} is not active`,
              );
            }
            if (compactCommand !== null) {
              turn.manualCompactInFlight = true;
              yield* session.connection.send(requests.compactRpcRecord(compactCommand));
              session.pendingCompactResponses.push({
                providerTurnId: turn.providerTurn.id,
                kind: "steer",
              });
            } else if (payload !== null) {
              yield* requests.sendPrompt({
                providerTurnId: turn.providerTurn.id,
                kind: "steer",
                messageId: steerInput.message.messageId,
                record: {
                  type: "prompt",
                  message: payload.message,
                  streamingBehavior: "steer",
                  ...(payload.images.length === 0 ? {} : { images: payload.images }),
                },
              });
            }
            turn.settleProbeGeneration += 1;
          }),
        );
      },
      (effect, steerInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterSteerRunError({
                driver: PI_PROVIDER,
                providerThreadId: steerInput.providerThread.id,
                providerTurnId: steerInput.providerTurnId,
                cause,
              }),
          ),
        ),
    ),
    interruptTurn: Effect.fn("PiAdapter.interruptTurn")(
      function* (interruptInput) {
        const turn = session.threadState?.activeTurn ?? null;
        if (turn === null && interruptInput.requestRuntimeRestart === true) {
          if (session.pendingWake !== null)
            yield* session.sessionEventPermit.withPermits(1)(
              settlement.stopPendingWake(session.pendingWake),
            );
          return;
        }
        if (turn === null || turn.providerTurn.id !== interruptInput.providerTurnId) {
          return yield* services.protocolError(
            `Pi turn ${interruptInput.providerTurnId} is not active`,
          );
        }
        turn.interrupted = true;
        if (
          interruptInput.requestRuntimeRestart === true ||
          turn.settleWhenIdle ||
          turn.activeCompaction !== null ||
          turn.manualCompactInFlight ||
          session.nativeCompacting
        ) {
          // Generic abort misses manual compaction; terminate so Stop covers /compact and recovery.
          session.stopRequested = true;
          if (interruptInput.requestRuntimeRestart === true && !turn.settleWhenIdle) {
            yield* extensions.clearNativeQueue(turn);
            yield* requests.request({ type: "abort" }, 2_000).pipe(Effect.ignore);
          }
          // Capture session identity and rollback refs while Pi can still answer; serialize with settlement.
          yield* session.sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              const state = session.threadState;
              if (state?.activeTurn === turn) {
                // Probes answered before Stop may carry a session file the extension already left.
                turn.settleProbeGeneration += 1;
                const liveState = yield* requests
                  .request({ type: "get_state" }, 2_000)
                  .pipe(Effect.orElseSucceed(() => undefined));
                settlement.adoptLiveSessionFile(state, liveState);
                if (turn.stopTreeRefs === undefined) {
                  turn.stopTreeRefs = yield* settlement.captureTurnTreeRefs(2_000);
                }
              }
              yield* session.connection.terminate;
            }),
          );
          return;
        }
        yield* extensions.clearNativeQueue(turn);
        yield* requests
          .request({ type: "abort" })
          .pipe(Effect.tapError(() => Effect.sync(() => (turn.interrupted = false))));
      },
      (effect, interruptInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterInterruptError({
                driver: PI_PROVIDER,
                providerThreadId: interruptInput.providerThread.id,
                providerTurnId: interruptInput.providerTurnId,
                cause,
              }),
          ),
        ),
    ),
    respondToRuntimeRequest: Effect.fn("PiAdapter.respondToRuntimeRequest")(
      function* (requestInput) {
        const pending = session.pendingPrompts.get(String(requestInput.requestId));
        if (pending === undefined) {
          return yield* services.protocolError(
            `No pending Pi extension request ${requestInput.requestId}`,
          );
        }
        const answeredAt = yield* DateTime.now;
        if (pending.expiresAt !== null && DateTime.toEpochMillis(answeredAt) >= pending.expiresAt) {
          session.pendingPrompts.delete(String(requestInput.requestId));
          yield* requests.cancelPrompt(pending, answeredAt);
          return yield* services.protocolError(
            `Pi extension request ${requestInput.requestId} has expired`,
          );
        }
        let response = piUiResponse(pending, requestInput.decision, requestInput.answers);
        const route = pending.customAnswerRoute;
        if (
          route !== undefined &&
          typeof response["value"] === "string" &&
          response["value"].trim().length > 0 &&
          !route.lines.includes(response["value"])
        ) {
          session.customAnswerFollowUps.set(route.followUpTitlePrefix, [
            ...(session.customAnswerFollowUps.get(route.followUpTitlePrefix) ?? []),
            response["value"],
          ]);
          response = { value: route.sentinel };
        }
        yield* session.connection.send({
          type: "extension_ui_response",
          id: pending.nativeRequestId,
          ...response,
        });
        session.pendingPrompts.delete(String(requestInput.requestId));
        if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
        const hasPrefixInput = requestInput.approvedCommandPrefix !== undefined;
        const pendingTitle =
          pending.turnItem.type === "approval_request" ? (pending.turnItem.title ?? "") : "";
        const activeRuntimeMode =
          session.threadState?.activeTurn?.turnInput.runtimePolicy.runtimeMode ??
          session.currentRuntimeMode;
        if (
          hasPrefixInput &&
          pending.method === "confirm" &&
          requestInput.decision === "acceptForSession" &&
          piIsShellCommandApprovalTitle(pendingTitle)
        ) {
          session.sessionCommandPrefixes.allow(
            "pi",
            requestInput.approvedCommandPrefix,
            activeRuntimeMode,
          );
        } else if (
          !hasPrefixInput &&
          pending.method === "confirm" &&
          (requestInput.decision === "acceptForSession" || requestInput.decision === "acceptAlways")
        ) {
          session.sessionApprovals.add(pending.approvalKey);
        }
        const resolvedAt = yield* DateTime.now;
        pending.runtimeRequest = {
          ...pending.runtimeRequest,
          status: "resolved",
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
          node: { ...pending.node, status: "completed", completedAt: resolvedAt },
        });
        yield* updates.emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...pending.turnItem,
            status: "completed",
            completedAt: resolvedAt,
            updatedAt: resolvedAt,
          },
        });
      },
      (effect, requestInput) =>
        effect.pipe(
          session.sessionEventPermit.withPermits(1),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver: PI_PROVIDER,
                requestId: requestInput.requestId,
                cause,
              }),
          ),
        ),
    ),
    readThreadSnapshot: Effect.fn("PiAdapter.readThreadSnapshot")(
      function* (snapshotInput) {
        const state = session.threadState;
        const boundNativeId = state?.providerThread.nativeThreadRef?.nativeId;
        const wantedNativeId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
        if (state === null || wantedNativeId == null || boundNativeId !== wantedNativeId) {
          return yield* services.protocolError(
            "Pi snapshot requested for a thread this session does not host",
          );
        }
        // get_messages contains only the active branch; get_entries would leak abandoned branches into handoffs.
        const messagesData = yield* requests.request({ type: "get_messages" });
        const activeMessages = recordField(messagesData, "messages");
        const threadId = state.providerThread.appThreadId ?? session.input.threadId;
        const messages = (Array.isArray(activeMessages) ? activeMessages : []).flatMap(
          (message, index) => {
            const role = recordString(message, "role");
            if (role !== "user" && role !== "assistant") return [];
            const text = contentText(recordField(message, "content"));
            if (text.length === 0) return [];
            const timestamp = recordNumber(message, "timestamp");
            const at = Option.getOrElse(
              DateTime.make(timestamp ?? Number.NaN),
              () => state.providerThread.createdAt,
            );
            return [
              {
                id: services.idAllocator.derive.messageFromProviderItem({
                  driver: PI_PROVIDER,
                  nativeItemId: `${wantedNativeId}:snapshot-message:${index}`,
                }),
                threadId,
                runId: null,
                nodeId: null,
                role: role as "user" | "assistant",
                text,
                attachments: [],
                streaming: false,
                createdBy: role === "user" ? ("user" as const) : ("agent" as const),
                creationSource: "provider" as const,
                createdAt: at,
                updatedAt: at,
              },
            ];
          },
        );
        return {
          providerThread: state.providerThread,
          providerTurns: [],
          messages,
          runtimeRequests: [],
        };
      },
      (effect, snapshotInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: PI_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause,
              }),
          ),
        ),
    ),
    rollbackThread: Effect.fn("PiAdapter.rollbackThread")(
      function* (rollbackInput) {
        if (session.registrationInProgress)
          return yield* services.protocolError("Cannot roll back a Pi thread during registration");
        // A fresh runtime (restart or idle release) must load the persisted session before forking.
        // Unpublished: the rollback service persists the returned snapshot.
        if (
          session.threadState === null &&
          rollbackInput.providerThread.nativeThreadRef?.nativeId != null
        ) {
          yield* threads.registerThread(
            {
              threadId: rollbackInput.providerThread.appThreadId ?? session.input.threadId,
              modelSelection: session.input.modelSelection,
              runtimePolicy: session.input.runtimePolicy,
              existingProviderThread: rollbackInput.providerThread,
            },
            false,
          );
        }
        const state = session.threadState;
        if (state === null) {
          return yield* services.protocolError("Pi session has no registered thread");
        }
        if (state.providerThread.id !== rollbackInput.providerThread.id) {
          return yield* services.protocolError(
            "Pi rollback requested for a thread this session does not host",
          );
        }
        if (state.activeTurn !== null) {
          return yield* services.protocolError("Cannot roll back while a Pi turn is active");
        }
        if (session.pendingWake !== null) {
          return yield* services.protocolError(
            "Cannot roll back while native Pi work awaits a turn",
          );
        }
        const boundary = piForkBoundary(rollbackInput);
        if (boundary.type === "nothing") {
          return piThreadSnapshot(state.providerThread);
        }
        const forkEntryId = yield* piForkEntry(
          boundary,
          rollbackInput.providerThread.createdAt,
          requests.request({ type: "get_entries" }),
        );
        return yield* Effect.acquireUseRelease(
          session.sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              if (
                session.rollbackBarrier !== null ||
                session.registrationInProgress ||
                session.threadState !== state ||
                state.activeTurn !== null ||
                session.pendingWake !== null ||
                session.closed ||
                session.stopRequested
              )
                return yield* services.protocolError(
                  "Pi rollback ownership changed before its fork could start",
                );
              const barrier = yield* Deferred.make<
                void,
                ProviderAdapter.ProviderAdapterProtocolError
              >();
              session.rollbackBarrier = barrier;
              return barrier;
            }),
          ),
          (barrier) =>
            Effect.gen(function* () {
              const forkData = yield* requests.lifecycleRequest({
                type: "fork",
                entryId: forkEntryId,
              });
              if (recordField(forkData, "cancelled") === true)
                return yield* services.protocolError("A Pi extension cancelled the session fork");
              const forkState = yield* requests.request({ type: "get_state" }).pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    session.threadState = null;
                  }),
                ),
              );
              const forkSessionFile = recordString(forkState, "sessionFile");
              if (forkSessionFile === undefined) {
                session.threadState = null;
                return yield* services.protocolError(
                  "Pi fork did not return a persisted session file",
                );
              }
              const entriesData = yield* requests
                .request({ type: "get_entries" })
                .pipe(Effect.orElseSucceed(() => undefined));
              const leafId = recordString(entriesData, "leafId") ?? null;
              // RPC responses bypass the pump; drain prior native events before replacing their binding.
              const queued = yield* Queue.offer(session.connection.events, {
                type: "prismux.rollback_barrier",
                barrier,
              });
              if (!queued)
                return yield* services.protocolError("Pi transport closed during rollback");
              yield* Deferred.await(barrier);
              return yield* session.sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (session.pendingWake !== null) {
                    yield* settlement.stopPendingWake(session.pendingWake);
                    return yield* services.protocolError(
                      "Native Pi work started while rollback was changing the session",
                    );
                  }
                  if (
                    session.threadState !== state ||
                    state.activeTurn !== null ||
                    session.closed ||
                    session.stopRequested
                  )
                    return yield* services.protocolError(
                      "Pi rollback ownership changed during its fork",
                    );
                  session.lastNativeThreadId = forkSessionFile;
                  session.appliedModel = null;
                  session.appliedThinking = null;
                  session.appliedSessionName = null;
                  session.lastKnownLeaf = leafId;
                  session.leafCursorStale = entriesData === undefined;
                  yield* updates.updateProviderThread(state, {
                    nativeThreadRef: providerRef(forkSessionFile),
                    nativeConversationHeadRef: leafId === null ? null : providerRef(leafId),
                  });
                  session.rollbackBarrier = null;
                  return piThreadSnapshot(state.providerThread);
                }),
              );
            }).pipe(Effect.onInterrupt(() => session.connection.terminate)),
          (barrier) =>
            Effect.sync(() => {
              if (session.rollbackBarrier === barrier) session.rollbackBarrier = null;
            }),
        );
      },
      (effect, rollbackInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterRollbackThreadError({
                driver: PI_PROVIDER,
                providerThreadId: rollbackInput.providerThread.id,
                checkpointId: rollbackInput.target.checkpointId,
                cause,
              }),
          ),
        ),
    ),
    forkThread: Effect.fn("PiAdapter.forkThread")(
      function* (forkInput) {
        if (session.threadState?.activeTurn != null) {
          return yield* services.protocolError("Cannot fork while a Pi turn is active");
        }
        const source = forkInput.sourceProviderThread;
        const currentFile = source.nativeThreadRef?.nativeId;
        if (currentFile == null)
          return yield* services.protocolError("Pi fork source has no session file");
        const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
          (turn) => turn.providerThreadId === source.id,
        );
        const target = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
        if (forkInput.providerTurnId !== undefined && target === undefined) {
          return yield* services.protocolError("Pi fork target turn is missing");
        }
        const targetFile = target?.nativeThreadRef?.nativeId ?? undefined;
        const boundary: PiForkBoundary =
          target === undefined
            ? { type: "nothing" }
            : piForkBoundary({
                target: { type: "provider_turn", providerTurn: target },
                providerThreadTurns: sourceTurns,
                sessionFile: targetFile,
              });
        const boundaryFile =
          boundary.type === "nothing" ? undefined : boundary.turn.nativeThreadRef?.nativeId;
        const sourceFile = targetFile ?? boundaryFile ?? currentFile;
        const nativeId = yield* threads
          .forkSessionIntoCwd(sourceFile, boundary, source.createdAt)
          .pipe(
            Effect.catchTags({
              PiRpcError: (error) => {
                if (
                  boundary.type !== "entry" ||
                  boundaryFile != null ||
                  error.operation !== "fork" ||
                  error.detail !== "Invalid entry ID for forking"
                ) {
                  return Effect.fail(error);
                }
                return threads
                  .findHistoricalForkSession(currentFile, boundary)
                  .pipe(
                    Effect.flatMap((file) =>
                      file === undefined
                        ? Effect.fail(error)
                        : threads.forkSessionIntoCwd(file, boundary, source.createdAt),
                    ),
                  );
              },
            }),
          );
        const now = yield* DateTime.now;
        return yield* threads.registerThread(
          {
            threadId: forkInput.targetThreadId,
            modelSelection: forkInput.modelSelection ?? session.input.modelSelection,
            runtimePolicy: forkInput.runtimePolicy ?? session.input.runtimePolicy,
            existingProviderThread: {
              ...source,
              id: services.idAllocator.derive.providerThread({
                driver: PI_PROVIDER,
                nativeThreadId: nativeId,
              }),
              appThreadId: forkInput.targetThreadId,
              providerSessionId: session.input.providerSessionId,
              providerInstanceId: services.options.instanceId,
              ownerNodeId: forkInput.ownerNodeId ?? null,
              nativeThreadRef: providerRef(nativeId),
              nativeConversationHeadRef: null,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              pendingBackgroundTasks: [],
              forkedFrom: {
                providerThreadId: source.id,
                ...(forkInput.providerTurnId === undefined
                  ? {}
                  : { providerTurnId: forkInput.providerTurnId }),
              },
              createdAt: now,
              updatedAt: now,
            },
          },
          false,
        );
      },
      (effect, forkInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: PI_PROVIDER,
                providerThreadId: forkInput.sourceProviderThread.id,
                cause,
              }),
          ),
        ),
    ),
  };
  return runtime;
}
