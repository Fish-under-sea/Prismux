/** 订阅原生 RPC 事件。消息、工具、压缩与主动中断共享会话许可，避免并发结算。 */
import type { ThreadTokenUsageSnapshot } from "@prismux/core-contracts";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcError,
  type PiRpcRecord,
} from "../rpc.ts";
import type { PiExtensions } from "./extensionUi.ts";
import {
  PI_UNSOLICITED_ACTIVITY_ERROR,
  SETTLE_PROBE_MAX_ATTEMPTS,
  SETTLE_PROBE_RETRY_DELAY,
  PI_COMPACTING_PROMPT_REJECTION,
} from "./limits.ts";
import type { PiRequests } from "./requests.ts";
import { PI_PROVIDER, type PiServices } from "./services.ts";
import type { PiSession } from "./session.ts";
import type { PiUpdates } from "./sessionUpdates.ts";
import type { PiSettlement } from "./settlement.ts";
import type { PiStream } from "./streaming.ts";
import type { PiMetrics } from "./tokenUsage.ts";
import type { PiTools } from "./tools.ts";
import type { PiCompactionState, PiProviderRetryState, PiWake } from "./turnState.ts";

export const makePiEventLoop = Effect.fnUntraced(function* ({
  services,
  session,
  updates,
  requests,
  metrics,
  stream,
  tools,
  extensions,
  settlement,
}: {
  readonly services: PiServices;
  readonly session: PiSession;
  readonly updates: PiUpdates;
  readonly requests: PiRequests;
  readonly metrics: PiMetrics;
  readonly stream: PiStream;
  readonly tools: PiTools;
  readonly extensions: PiExtensions;
  readonly settlement: PiSettlement;
}) {
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      session.closed = true;
      session.sessionCommandPrefixes.clearAll();
      session.sessionEntity = { ...session.sessionEntity, extensionStatuses: [] };
      session.pendingWake = null;
      if (session.pendingPromptResponsesDrained !== null)
        yield* Deferred.fail(
          session.pendingPromptResponsesDrained,
          services.protocolError("Pi session closed while awaiting prompt acknowledgment"),
        );
      if (session.extensionStatusReset !== null)
        yield* Deferred.fail(
          session.extensionStatusReset.ready,
          services.protocolError("Pi session closed during status reset"),
        );
      if (session.rollbackBarrier !== null)
        yield* Deferred.fail(
          session.rollbackBarrier,
          services.protocolError("Pi session closed during rollback"),
        );
    }),
  );

  const handleSessionEvent = Effect.fnUntraced(function* (event: PiRpcRecord) {
    if (event["type"] === "prismux.extension_status_reset") {
      const reset = session.extensionStatusReset;
      if (reset !== null && event["reset"] === reset) {
        reset.previous = session.sessionEntity.extensionStatuses ?? [];
        reset.touched.clear();
        yield* updates.clearExtensionStatuses();
        yield* Deferred.succeed(reset.ready, undefined);
      }
      return;
    }
    // A native wake may wait for a turn owner; status belongs to the live session immediately.
    if (event["type"] === "extension_ui_request" && event["method"] === "setStatus") {
      yield* updates.updateExtensionStatus(event);
      return;
    }
    // Model hooks can show dialogs before turn ownership; keep requests session-scoped and buffer output.
    const interactiveUiRequest =
      event["type"] === "extension_ui_request" &&
      ["select", "confirm", "input", "editor"].includes(String(event["method"]));
    if (
      session.threadState?.activeTurn === null &&
      session.pendingWake !== null &&
      !interactiveUiRequest &&
      !String(event["type"]).startsWith("prismux.") &&
      event["type"] !== "response"
    ) {
      session.pendingWake.events.push(event);
      if (event["type"] === "agent_start") yield* updates.updateProviderSession("running", null);
      if (event["type"] === "agent_settled") yield* updates.updateProviderSession("ready", null);
      return;
    }
    const state = session.threadState;
    const turn = state?.activeTurn ?? null;
    switch (event["type"]) {
      case "agent_start": {
        if (
          turn === null &&
          state?.providerThread.appThreadId != null &&
          services.continuationRequests !== undefined &&
          !session.closed &&
          !session.stopRequested
        ) {
          const wake: PiWake = { state, events: [event] };
          session.pendingWake = wake;
          if (session.rollbackBarrier !== null) {
            yield* settlement.stopPendingWake(wake);
            return;
          }
          yield* updates.updateProviderSession("running", null);
          yield* services.continuationRequests
            .offer({
              threadId: state.providerThread.appThreadId,
              providerThreadId: state.providerThread.id,
              driver: PI_PROVIDER,
              detail: null,
              delivery: "adapter_buffered",
              dispatchIfCurrent: (dispatch) =>
                session.sessionEventPermit.withPermits(1)(
                  Effect.suspend(() =>
                    session.pendingWake === wake && session.threadState === state && !session.closed
                      ? dispatch.pipe(
                          Effect.asSome,
                          Effect.tapError(() => settlement.stopPendingWake(wake)),
                        )
                      : Effect.succeedNone,
                  ),
                ),
              clearIfCurrent: () =>
                session.sessionEventPermit.withPermits(1)(settlement.stopPendingWake(wake)),
            })
            .pipe(Effect.tapError(() => settlement.stopPendingWake(wake)));
          return;
        }
        if (turn === null) {
          session.unsolicitedActivityDetected = true;
          yield* updates.updateProviderSession("error", PI_UNSOLICITED_ACTIVITY_ERROR);
          yield* session.connection.terminate;
          return;
        }
        turn.sawAgentActivity = true;
        turn.nativeAborted = false;
        turn.settleProbeGeneration += 1;
        return;
      }
      case "message_start": {
        const role = recordString(event["message"], "role");
        if (turn !== null && role === "assistant") {
          turn.sawAgentActivity = true;
          turn.messageOrdinal += 1;
          turn.currentMessageUsage = undefined;
          turn.stepTiming.startStep(yield* Clock.currentTimeMillis, String(turn.messageOrdinal));
        }
        const readSteer = role === "user" ? turn?.unreadSteers.shift() : undefined;
        if (turn !== null && readSteer !== undefined) {
          yield* updates.emitSteerStatus(turn, readSteer, "completed");
        }
        return;
      }
      case "message_update": {
        if (turn === null) return;
        turn.sawAgentActivity = true;
        // Pi sends auto_retry_end only after the message ends; streamed output is recovery.
        if (turn.activeProviderRetry !== null) {
          const recoveredAt = yield* DateTime.now;
          yield* stream.emitProviderRetry(turn, turn.activeProviderRetry, "completed", recoveredAt);
          turn.activeProviderRetry = null;
        }
        const delta = event["assistantMessageEvent"];
        const deltaType = recordString(delta, "type");
        if (
          deltaType === "text_delta" ||
          deltaType === "thinking_delta" ||
          deltaType === "toolcall_start" ||
          deltaType === "toolcall_delta"
        ) {
          const deltaText = recordString(delta, "delta") ?? "";
          if (deltaType === "toolcall_start" || deltaText.length > 0) {
            turn.stepTiming.recordTokenDelta(
              yield* Clock.currentTimeMillis,
              String(turn.messageOrdinal),
            );
          }
        }
        yield* metrics.reportLiveUsage(turn, event["usage"]);
        const contentIndex = recordNumber(delta, "contentIndex") ?? 0;
        if (deltaType === "text_start" || deltaType === "thinking_start") {
          // A provider that reconnects mid-block starts it again; its earlier text is abandoned.
          const restarted = turn.streamItems.get(stream.streamItemId(turn, contentIndex));
          if (restarted !== undefined && !restarted.completed) restarted.text = "";
          return;
        }
        if (deltaType === "text_delta" || deltaType === "thinking_delta") {
          const item = yield* stream.streamItemFor(
            turn,
            deltaType === "text_delta" ? "assistant_message" : "reasoning",
            contentIndex,
          );
          item.text += recordString(delta, "delta") ?? "";
          yield* stream.scheduleStreamFlush(turn, item);
          return;
        }
        if (deltaType === "text_end" || deltaType === "thinking_end") {
          const item = yield* stream.streamItemFor(
            turn,
            deltaType === "text_end" ? "assistant_message" : "reasoning",
            contentIndex,
          );
          yield* stream.completeStreamItem(
            turn,
            item,
            recordString(delta, "content") ?? recordString(delta, "thinking"),
          );
          return;
        }
        return;
      }
      case "message_end": {
        if (turn === null) return;
        const message = event["message"];
        if (recordString(message, "role") !== "assistant") return;
        yield* stream.completeOpenStreamItems(turn);
        const reportedProvider = recordString(message, "provider");
        const reportedModelId = recordString(message, "model");
        const stepModel =
          reportedProvider && reportedModelId
            ? `${reportedProvider}/${reportedModelId}`
            : (reportedModelId ?? turn.reportedModel);
        if (reportedProvider && reportedModelId) {
          turn.reportedModel = `${reportedProvider}/${reportedModelId}`;
        }
        const rawStepUsage = recordField(message, "usage") ?? event["usage"];
        const parsedStepUsage = metrics.extractPiStepTokenUsage(rawStepUsage);
        if (parsedStepUsage !== undefined) {
          turn.lastMessageUsage = metrics.piMessageTokenUsage(rawStepUsage);
        }
        const committedStepUsage = parsedStepUsage ?? turn.currentMessageUsage;
        turn.currentMessageUsage = undefined;
        if (committedStepUsage !== undefined) {
          turn.stepTiming.completeStep(
            committedStepUsage.outputTokens,
            yield* Clock.currentTimeMillis,
            {
              stepId: String(turn.messageOrdinal),
              fallbackStartedAtMs: DateTime.toEpochMillis(turn.startedAt),
            },
          );
          metrics.recordPiTurnStepUsage(turn, committedStepUsage, stepModel);
          const stepUsedTokens =
            metrics.nonNegativeInteger(rawStepUsage, "totalTokens") ??
            committedStepUsage.inputTokens + committedStepUsage.outputTokens;
          if (stepUsedTokens > 0) {
            const updatedAt = yield* DateTime.now;
            const liveTokenUsage = metrics.buildPiLiveTokenUsage(turn, stepUsedTokens, updatedAt);
            const signature = [
              liveTokenUsage.usedTokens,
              liveTokenUsage.maxTokens ?? "",
              liveTokenUsage.inputTokens ?? "",
              liveTokenUsage.cachedInputTokens ?? "",
              liveTokenUsage.outputTokens ?? "",
              liveTokenUsage.latestStepDecodeMs ?? "",
            ].join("|");
            if (signature !== turn.lastLiveUsageSignature) {
              turn.lastLiveUsedTokens = stepUsedTokens;
              turn.lastLiveUsageSignature = signature;
              yield* updates.emit({
                type: "provider_turn.updated",
                driver: PI_PROVIDER,
                threadId: turn.turnInput.threadId,
                providerTurn: {
                  ...turn.providerTurn,
                  ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
                  tokenUsage: liveTokenUsage,
                },
              });
            }
          }
        } else {
          turn.stepTiming.finishActiveStep(
            yield* Clock.currentTimeMillis,
            String(turn.messageOrdinal),
          );
        }
        if (recordString(message, "stopReason") === "error" && turn.failure === null) {
          turn.failure = makeProviderFailure({
            message: recordString(message, "errorMessage") ?? "Pi reported a model error.",
            class: "provider_error",
          });
        }
        return;
      }
      case "tool_execution_start":
        if (turn !== null) {
          turn.sawAgentActivity = true;
          yield* tools.emitToolItem(turn, event, "start");
        }
        return;
      case "tool_execution_update":
        if (turn !== null) yield* tools.emitToolItem(turn, event, "update");
        return;
      case "tool_execution_end":
        if (turn !== null) {
          yield* tools.emitToolItem(turn, event, "end");
          // Mark the start of the post-tool LLM request step so TTFT accurately covers
          // upstream upload & prefill before message_start arrives (parallel tools safely
          // advance the anonymous step start until message_start adopts it).
          turn.stepTiming.startStep(yield* Clock.currentTimeMillis);
        }
        return;
      case "compaction_start": {
        if (turn === null) return;
        turn.settleProbeGeneration += 1;
        if (turn.activeCompaction !== null) {
          yield* stream.emitCompaction(turn, turn.activeCompaction, "cancelled");
        }
        const startedAt = yield* DateTime.now;
        const compaction = {
          nativeItemId: stream.compactionNativeItemId(turn),
          startedAt,
        } satisfies PiCompactionState;
        turn.activeCompaction = compaction;
        yield* stream.emitCompaction(turn, compaction, "running");
        return;
      }
      case "compaction_end": {
        if (turn === null) return;
        const observedAt = yield* DateTime.now;
        const compaction = turn.activeCompaction ?? {
          nativeItemId: stream.compactionNativeItemId(turn),
          startedAt: observedAt,
        };
        turn.activeCompaction = null;
        turn.compactionCancelled = event["aborted"] === true;
        const result = event["result"];
        if (result === null || result === undefined) {
          if (event["aborted"] === true) {
            yield* stream.emitCompaction(turn, compaction, "cancelled");
            if (
              (turn.settleWhenIdle || !turn.sawAgentActivity) &&
              session.releasedPromptTurnId !== turn.providerTurn.id
            ) {
              yield* settlement.scheduleSettleProbe(turn, turn.settleWhenIdle);
            }
            return;
          }
          const errorMessage =
            recordString(event, "errorMessage") ?? "Pi context compaction failed.";
          yield* stream.emitCompaction(turn, compaction, "failed", {
            summary: errorMessage.slice(0, 1_000),
          });
          if (
            (turn.settleWhenIdle || !turn.sawAgentActivity) &&
            session.releasedPromptTurnId !== turn.providerTurn.id
          ) {
            yield* settlement.scheduleSettleProbe(turn, turn.settleWhenIdle);
          }
          return;
        }
        // Clear overflow failures only when compaction will retry; ordinary compaction must retain exhausted retries.
        if (event["willRetry"] === true) turn.failure = null;
        turn.compactedThisTurn = true;
        turn.completedCompactionEmitted = true;
        const summary = recordString(result, "summary");
        const beforeTokenCount = metrics.nonNegativeInteger(result, "tokensBefore");
        const afterTokenCount = metrics.nonNegativeInteger(result, "estimatedTokensAfter");
        turn.latestCompactionAfterTokens = afterTokenCount ?? null;
        yield* stream.emitCompaction(turn, compaction, "completed", {
          ...(summary === undefined ? {} : { summary }),
          ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
          ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
        });
        if (state !== null) {
          const knownMaxTokens =
            state.providerThread.contextUsage?.maxTokens ??
            updates.getModelContextWindow(turn.turnInput.modelSelection);
          const postCompactionContextUsage: ThreadTokenUsageSnapshot | null =
            afterTokenCount !== undefined
              ? {
                  usedTokens: afterTokenCount,
                  ...(knownMaxTokens != null && knownMaxTokens > 0
                    ? { maxTokens: knownMaxTokens }
                    : {}),
                }
              : null;
          if (
            state.providerThread.contextUsage !== postCompactionContextUsage &&
            (state.providerThread.contextUsage !== null || postCompactionContextUsage !== null)
          ) {
            yield* updates.updateProviderThread(state, {
              contextUsage: postCompactionContextUsage,
            });
          }
        }
        if (
          (turn.settleWhenIdle || !turn.sawAgentActivity) &&
          session.releasedPromptTurnId !== turn.providerTurn.id
        ) {
          yield* settlement.scheduleSettleProbe(turn, turn.settleWhenIdle);
        }
        return;
      }
      case "auto_retry_start": {
        if (turn === null) return;
        const emittedAt = yield* DateTime.now;
        const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
        const maxAttempts = Math.max(
          attempt,
          Math.trunc(recordNumber(event, "maxAttempts") ?? attempt),
        );
        const retryDelayMs = Math.max(0, Math.trunc(recordNumber(event, "delayMs") ?? 0));
        const failure = makeProviderFailure({
          message: recordString(event, "errorMessage") ?? "Pi provider request failed.",
          class: "provider_error",
          retryable: true,
        });
        const current = turn.activeProviderRetry;
        const providerRetry = {
          retry: { attempt, maxAttempts, retryDelayMs },
          failure,
          startedAt: current?.startedAt ?? emittedAt,
          itemOrdinal:
            current?.itemOrdinal ??
            updates.itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
        } satisfies PiProviderRetryState;
        turn.activeProviderRetry = providerRetry;
        yield* stream.emitProviderRetry(turn, providerRetry, "running", emittedAt);
        return;
      }
      case "auto_retry_end": {
        if (turn === null) return;
        const emittedAt = yield* DateTime.now;
        if (event["success"] === true) {
          // Successful retries supersede the failure agent_settled would reuse.
          if (turn.activeProviderRetry !== null) {
            const attempt = Math.max(
              1,
              Math.trunc(recordNumber(event, "attempt") ?? turn.activeProviderRetry.retry.attempt),
            );
            const recoveredRetry = {
              ...turn.activeProviderRetry,
              retry: { ...turn.activeProviderRetry.retry, attempt },
            };
            yield* stream.emitProviderRetry(turn, recoveredRetry, "completed", emittedAt);
            turn.activeProviderRetry = null;
          }
          turn.failure = null;
          return;
        }
        const failure = makeProviderFailure({
          message: recordString(event, "finalError") ?? "Pi auto-retry failed.",
          class: "provider_error",
          retryable: false,
        });
        const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
        const current = turn.activeProviderRetry;
        const providerRetry = {
          retry: {
            attempt,
            maxAttempts: current?.retry.maxAttempts ?? attempt,
            retryDelayMs: current?.retry.retryDelayMs ?? null,
          },
          failure,
          startedAt: current?.startedAt ?? emittedAt,
          itemOrdinal:
            current?.itemOrdinal ??
            updates.itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
        } satisfies PiProviderRetryState;
        turn.activeProviderRetry = providerRetry;
        turn.failure = failure;
        yield* stream.emitProviderRetry(turn, providerRetry, "failed", emittedAt);
        return;
      }
      case "extension_ui_request":
        yield* extensions.handleExtensionUiRequest(event);
        return;
      case "extension_error": {
        yield* extensions.emitExtensionError(event);
        return;
      }
      case "agent_settled": {
        if (turn?.interrupted === true) {
          if (state === null) return;
          const liveState = yield* requests
            .request({ type: "get_state" }, 2_000)
            .pipe(Effect.orElseSucceed(() => undefined));
          settlement.adoptLiveSessionFile(state, liveState);
          yield* settlement.finalizeTurn(state);
          return;
        }
        if (turn !== null) {
          turn.nativeAborted = event["aborted"] === true;
          turn.settleWhenIdle = true;
          turn.settleProbeGeneration += 1;
          if (
            turn.adoptedWake &&
            session.pendingPromptResponses.some(
              (pending) =>
                pending.providerTurnId === turn.providerTurn.id && pending.kind === "turn_start",
            )
          )
            return;
          yield* settlement.scheduleSettleProbe(turn, true);
        }
        return;
      }
      case "response": {
        const command = recordString(event, "command");
        if (command === "compact") {
          const pendingCompact = session.pendingCompactResponses.shift();
          const compactTurn =
            pendingCompact?.providerTurnId === turn?.providerTurn.id ? turn : null;
          if (compactTurn !== null) compactTurn.manualCompactInFlight = false;
          if (event["success"] === true) {
            if (compactTurn !== null) {
              const data = recordField(event, "data");
              const summary = recordString(data, "summary");
              const beforeTokenCount = metrics.nonNegativeInteger(data, "tokensBefore");
              const afterTokenCount = metrics.nonNegativeInteger(data, "estimatedTokensAfter");
              compactTurn.compactedThisTurn = true;
              if (afterTokenCount !== undefined) {
                compactTurn.latestCompactionAfterTokens = afterTokenCount;
              }
              if (!compactTurn.completedCompactionEmitted) {
                const observedAt = yield* DateTime.now;
                const compaction = compactTurn.activeCompaction ?? {
                  nativeItemId: stream.compactionNativeItemId(compactTurn),
                  startedAt: compactTurn.startedAt ?? observedAt,
                };
                compactTurn.activeCompaction = null;
                compactTurn.completedCompactionEmitted = true;
                yield* stream.emitCompaction(compactTurn, compaction, "completed", {
                  ...(summary === undefined ? {} : { summary }),
                  ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
                  ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
                });
                if (state !== null) {
                  const knownMaxTokens =
                    state.providerThread.contextUsage?.maxTokens ??
                    updates.getModelContextWindow(compactTurn.turnInput.modelSelection);
                  const postCompactionContextUsage: ThreadTokenUsageSnapshot | null =
                    afterTokenCount !== undefined
                      ? {
                          usedTokens: afterTokenCount,
                          ...(knownMaxTokens != null && knownMaxTokens > 0
                            ? { maxTokens: knownMaxTokens }
                            : {}),
                        }
                      : null;
                  if (
                    state.providerThread.contextUsage !== postCompactionContextUsage &&
                    (state.providerThread.contextUsage !== null ||
                      postCompactionContextUsage !== null)
                  ) {
                    yield* updates.updateProviderThread(state, {
                      contextUsage: postCompactionContextUsage,
                    });
                  }
                }
              }
            }
            if (
              compactTurn !== null &&
              (compactTurn.settleWhenIdle ||
                (compactTurn.promptMayBeCommandOnly && !compactTurn.sawAgentActivity))
            ) {
              yield* settlement.scheduleSettleProbe(compactTurn, compactTurn.settleWhenIdle);
            }
            return;
          }
          if (event["success"] !== false) return;
          if (compactTurn === null) return;
          if (compactTurn.activeCompaction !== null) return;
          if (pendingCompact?.kind === "steer") {
            yield* Effect.logWarning("Pi rejected a compact steer.", {
              errorLength: recordString(event, "error")?.length,
            });
            if (
              compactTurn.settleWhenIdle ||
              (compactTurn.promptMayBeCommandOnly && !compactTurn.sawAgentActivity)
            ) {
              yield* settlement.scheduleSettleProbe(compactTurn, compactTurn.settleWhenIdle);
            }
            return;
          }
          if (!compactTurn.compactionCancelled) {
            compactTurn.failure = makeProviderFailure({
              message: recordString(event, "error") ?? "Pi compact failed.",
              class: "provider_error",
            });
            if (state !== null) yield* settlement.finalizeTurn(state);
            return;
          }
          if (!compactTurn.sawAgentActivity) {
            yield* settlement.scheduleSettleProbe(compactTurn);
          }
          return;
        }
        const responseId = recordString(event, "id");
        const promptIndex =
          command !== "prompt"
            ? -1
            : responseId === undefined
              ? 0
              : session.pendingPromptResponses.findIndex((pending) => pending.id === responseId);
        const pendingPrompt =
          promptIndex < 0 ? undefined : session.pendingPromptResponses.splice(promptIndex, 1)[0];
        if (
          pendingPrompt !== undefined &&
          session.pendingPromptResponses.length === 0 &&
          session.pendingPromptResponsesDrained !== null
        ) {
          yield* Deferred.succeed(session.pendingPromptResponsesDrained, undefined);
          session.pendingPromptResponsesDrained = null;
        }
        const responseTurn = pendingPrompt?.providerTurnId === turn?.providerTurn.id ? turn : null;
        if (
          event["success"] === false &&
          session.nativeCompacting &&
          recordString(event, "error")?.startsWith(PI_COMPACTING_PROMPT_REJECTION) === true &&
          pendingPrompt !== undefined &&
          responseTurn !== null
        ) {
          session.heldPrompts.splice(session.rejectedHeldCount++, 0, pendingPrompt);
          return;
        }
        if (
          event["success"] === true &&
          pendingPrompt?.kind === "turn_start" &&
          responseTurn !== null &&
          recordString(event["data"], "disposition") === "handled"
        ) {
          responseTurn.promptMayBeCommandOnly = true;
        }
        const consumedInputIsIdleCandidate =
          responseTurn !== null &&
          (responseTurn.settleWhenIdle ||
            (responseTurn.promptMayBeCommandOnly && !responseTurn.sawAgentActivity)) &&
          !session.pendingPromptResponses.some(
            (pending) => pending.providerTurnId === responseTurn.providerTurn.id,
          );
        if (event["success"] === true) {
          if (
            pendingPrompt?.messageId !== undefined &&
            responseTurn !== null &&
            recordString(recordField(event, "data"), "disposition") === "queued"
          ) {
            responseTurn.unreadSteers.push(pendingPrompt.messageId);
            yield* updates.emitSteerStatus(responseTurn, pendingPrompt.messageId, "pending");
          }
          // Consumed input may emit no agent_settled; probe idle behind preceding native events.
          if (
            responseTurn !== null &&
            (consumedInputIsIdleCandidate ||
              (pendingPrompt?.kind === "turn_start" &&
                responseTurn.adoptedWake &&
                (responseTurn.settleWhenIdle || responseTurn.promptMayBeCommandOnly)))
          ) {
            yield* settlement.scheduleSettleProbe(
              responseTurn,
              responseTurn.adoptedWake || responseTurn.settleWhenIdle,
            );
          }
          return;
        }
        if (event["success"] !== false) return;
        if (command === "steer" || pendingPrompt?.kind === "steer") {
          // A rejected steer refuses only that message; its target turn keeps running.
          yield* Effect.logWarning("Pi rejected a steer message.", {
            errorLength: recordString(event, "error")?.length,
          });
          if (consumedInputIsIdleCandidate && responseTurn !== null)
            yield* settlement.scheduleSettleProbe(responseTurn, responseTurn.settleWhenIdle);
          return;
        }
        const failedTurn =
          command === "prompt" && pendingPrompt?.kind === "turn_start"
            ? responseTurn
            : command === "parse"
              ? turn
              : null;
        if (failedTurn !== null) {
          const failure = makeProviderFailure({
            message: recordString(event, "error") ?? "Pi rejected the prompt.",
            class: "provider_error",
          });
          if (failedTurn.adoptedWake && command === "prompt") {
            failedTurn.rejectedPromptFailure = failure;
            failedTurn.settleWhenIdle = true;
            yield* settlement.scheduleSettleProbe(failedTurn, true);
          } else {
            failedTurn.failure = failure;
            if (state !== null) yield* settlement.finalizeTurn(state);
          }
        }
        return;
      }
      case "prismux.ui_request_expired": {
        const requestId = recordString(event, "requestId");
        if (requestId === undefined) return;
        const pending = session.pendingPrompts.get(requestId);
        if (pending === undefined || pending !== event["pending"]) return;
        session.pendingPrompts.delete(requestId);
        yield* requests.cancelPrompt(pending, yield* DateTime.now);
        return;
      }
      case "prismux.flush_extension_errors": {
        for (const extensionError of session.outOfTurnExtensionErrors.splice(0)) {
          yield* extensions.emitExtensionError(extensionError);
        }
        return;
      }
      case "prismux.rollback_barrier": {
        if (session.rollbackBarrier !== null && event["barrier"] === session.rollbackBarrier)
          yield* Deferred.succeed(session.rollbackBarrier, undefined);
        return;
      }
      case "prismux.settle_probe": {
        const data = event["data"];
        const probeFailed = event["probeFailed"] === true;
        const settleAfterAgentActivity = event["settleAfterAgentActivity"] === true;
        const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
        if (
          turn === null ||
          turn.providerTurn.id !== event["providerTurnId"] ||
          turn.settleProbeGeneration !== event["settleProbeGeneration"] ||
          (!settleAfterAgentActivity && turn.sawAgentActivity) ||
          turn.activeCompaction !== null
        ) {
          return;
        }
        if (
          turn.manualCompactInFlight ||
          session.pendingCompactResponses.some(
            (pending) => pending.providerTurnId === turn.providerTurn.id,
          ) ||
          session.pendingPromptResponses.some(
            (pending) => pending.providerTurnId === turn.providerTurn.id,
          )
        ) {
          turn.settleWhenIdle = true;
          return;
        }
        if (probeFailed) {
          if (!settleAfterAgentActivity) {
            if (state !== null) yield* settlement.finalizeTurn(state);
            return;
          }
          if (attempt < SETTLE_PROBE_MAX_ATTEMPTS) {
            yield* Effect.sleep(SETTLE_PROBE_RETRY_DELAY).pipe(
              Effect.andThen(settlement.scheduleSettleProbe(turn, true, attempt + 1)),
              Effect.forkIn(session.scope),
            );
            return;
          }
          session.stopRequested = true;
          yield* session.connection.terminate;
          return;
        }
        if (
          recordField(data, "isStreaming") !== true &&
          recordField(data, "isCompacting") !== true &&
          (recordNumber(data, "pendingMessageCount") ?? 0) === 0
        ) {
          turn.settleWhenIdle = false;
          if (state === null) return;
          settlement.adoptLiveSessionFile(state, data);
          yield* settlement.finalizeTurn(state);
        }
        return;
      }
      default:
        return;
    }
  });

  yield* Effect.gen(function* () {
    while (true) {
      const activeConnection = session.connection;
      const event = yield* Queue.take(activeConnection.events).pipe(
        Effect.catchTags({
          // Untraced: this runs inside the per-event pump loop.
          PiRpcError: Effect.fnUntraced(function* (error: PiRpcError) {
            // Let activation replace the failed startup before publishing its transport error.
            if (session.initialActivationPending)
              yield* Deferred.await(session.initialActivationDone);
            if (activeConnection !== session.connection) return undefined;
            return yield* error;
          }),
        }),
      );
      if (event === undefined || activeConnection !== session.connection) continue;
      yield* session.sessionEventPermit.withPermits(1)(
        Effect.gen(function* () {
          // Tracked here rather than in handleSessionEvent, which also
          // replays buffered wake events after they were observed.
          if (event["type"] === "compaction_start") session.nativeCompacting = true;
          if (event["type"] === "compaction_end") {
            session.nativeCompacting = false;
            // Send before the handler can probe settlement, so Pi sees the
            // prompt first. Prompts whose turn ended or is stopping are dropped.
            session.rejectedHeldCount = 0;
            for (const held of session.heldPrompts.splice(0)) {
              const turn = session.threadState?.activeTurn;
              if (
                turn?.providerTurn.id !== held.providerTurnId ||
                turn.interrupted ||
                session.stopRequested
              )
                continue;
              yield* requests.sendPrompt(held);
              session.releasedPromptTurnId = held.providerTurnId;
            }
          }
          yield* handleSessionEvent(event).pipe(
            Effect.ensuring(Effect.sync(() => (session.releasedPromptTurnId = null))),
          );
        }),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      session.sessionEventPermit.withPermits(1)(
        Effect.gen(function* () {
          session.runtimeRetired = true;
          const state = session.threadState;
          session.closed = true;
          if (session.pendingPromptResponsesDrained !== null)
            yield* Deferred.fail(
              session.pendingPromptResponsesDrained,
              services.protocolError("Pi transport closed while awaiting prompt acknowledgment"),
            );
          if (session.extensionStatusReset !== null)
            yield* Deferred.fail(
              session.extensionStatusReset.ready,
              services.protocolError("Pi transport closed during status reset"),
            );
          if (session.rollbackBarrier !== null)
            yield* Deferred.fail(
              session.rollbackBarrier,
              services.protocolError("Pi transport closed during rollback"),
            );
          session.pendingWake = null;
          const interrupted = state?.activeTurn?.interrupted === true;
          if (state?.activeTurn != null) {
            state.activeTurn.failure = interrupted
              ? null
              : makeProviderFailure({
                  cause,
                  message: "Pi process exited unexpectedly.",
                  class: "transport_error",
                });
            yield* settlement.finalizeTurn(state, false);
          } else {
            yield* requests.cancelPendingPrompts(yield* DateTime.now);
          }
          if (session.unsolicitedActivityDetected) {
            yield* updates.updateProviderSession("error", PI_UNSOLICITED_ACTIVITY_ERROR);
            yield* Queue.end(session.events);
          } else if (session.stopRequested) {
            yield* updates.updateProviderSession("stopped", null);
            yield* Queue.end(session.events);
          } else {
            yield* updates.updateProviderSession(
              "error",
              interrupted ? "Pi process was stopped." : "Pi process exited unexpectedly.",
            );
            yield* Queue.fail(
              session.events,
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: PI_PROVIDER,
                providerSessionId: session.input.providerSessionId,
                cause,
              }),
            );
          }
        }),
      ),
    ),
    Effect.forkIn(session.scope),
  );
  return { handleSessionEvent };
});
export type PiEventLoop = Effect.Success<ReturnType<typeof makePiEventLoop>>;
