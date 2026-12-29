import type { ThreadTokenUsageSnapshot, TurnTokenUsage } from "@prismux/core-contracts";
import { extractProposedPlanFromAssistantText } from "@prismux/provider-core/server/proposedPlanExtraction";
import { toTurnTokenTimingFields } from "@prismux/provider-core/server/turnStepTiming";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { piRecordString as recordString } from "../rpc.ts";
import { PI_REQUEST_TIMEOUT_MS } from "./limits.ts";
import type { PiRequests } from "./requests.ts";
import { PI_PROVIDER, type PiServices } from "./services.ts";
import type { PiSession } from "./session.ts";
import { piSessionListing, walkPiBranch } from "./sessionTree.ts";
import type { PiUpdates } from "./sessionUpdates.ts";
import type { PiStream } from "./streaming.ts";
import type { PiMetrics } from "./tokenUsage.ts";
import {
  providerRef,
  type ActivePiTurn,
  type PiTurnTreeRefs,
  type PiThreadState,
  type PiWake,
} from "./turnState.ts";

export function makePiSettlement({
  services,
  session,
  updates,
  requests,
  metrics,
  stream,
}: {
  readonly services: PiServices;
  readonly session: PiSession;
  readonly updates: PiUpdates;
  readonly requests: PiRequests;
  readonly metrics: PiMetrics;
  readonly stream: PiStream;
}) {
  const listSessionEntries = (since: string | null, timeoutMs: number) =>
    requests.request({ type: "get_entries", ...(since === null ? {} : { since }) }, timeoutMs).pipe(
      Effect.map(piSessionListing),
      Effect.orElseSucceed(() => null),
    );

  // get_entries includes abandoned branches in append order; follow leaf parentId ancestry instead.
  const captureTurnTreeRefs = Effect.fnUntraced(function* (
    timeoutMs = PI_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<PiTurnTreeRefs | null> {
    const cursorWasStale = session.leafCursorStale;
    const previousLeaf = session.lastKnownLeaf;
    const fullListing = cursorWasStale || previousLeaf === null;
    const listing = yield* listSessionEntries(fullListing ? null : previousLeaf, timeoutMs);
    const turnWalk =
      listing === null ? null : walkPiBranch(listing.entries, listing.leafId, previousLeaf);
    const rewound = turnWalk !== null && previousLeaf !== null && !turnWalk.reachedStop;
    // since ends at the previous leaf; rewound ancestry requires the whole tree.
    const tree = rewound && !fullListing ? yield* listSessionEntries(null, timeoutMs) : listing;
    if (listing === null || turnWalk === null || tree === null) {
      session.leafCursorStale = true;
      return null;
    }
    session.lastKnownLeaf = listing.leafId;
    session.leafCursorStale = false;
    const turnStartEntryId = turnWalk.userEntryIds.at(-1);
    // Only a complete acyclic root walk proves all survivors.
    // The old leaf must remain in this tree to prove rewind rather than session replacement.
    const branch =
      rewound && previousLeaf !== null && tree.entries.has(previousLeaf)
        ? walkPiBranch(tree.entries, listing.leafId, null)
        : undefined;
    return {
      // Stale cursors span earlier turns; keep a synthetic ref to avoid rolling back too far.
      nativeTurnRef: cursorWasStale
        ? undefined
        : turnStartEntryId !== undefined
          ? providerRef(turnStartEntryId)
          : turnWalk.entryCount === 0
            ? null
            : undefined,
      leafId: listing.leafId,
      retainedNativeTurnIds: branch?.reachedStop === true ? branch.userEntryIds : undefined,
    };
  });

  const finalizeTurn = Effect.fnUntraced(function* (state: PiThreadState, readUsage = true) {
    const turn = state.activeTurn;
    if (turn === null) return;
    state.activeTurn = null;
    const interrupted = turn.interrupted || turn.nativeAborted;
    const completedAt = yield* DateTime.now;
    yield* stream.completeOpenStreamItems(turn);
    const turnFailure = interrupted ? null : (turn.rejectedPromptFailure ?? turn.failure);
    if (
      !interrupted &&
      turnFailure === null &&
      turn.turnInput.runtimePolicy.interactionMode === "plan"
    ) {
      const assistantText = Array.from(turn.streamItems.values())
        .filter((item) => item.kind === "assistant_message" && item.text.trim().length > 0)
        .map((item) => item.text)
        .join("\n\n")
        .trim();
      const extractedPlan = extractProposedPlanFromAssistantText(assistantText);
      if (extractedPlan !== null) {
        const proposedPlanId = yield* services.idAllocator.allocate
          .plan({
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            driver: PI_PROVIDER,
          })
          .pipe(Effect.orDie);
        const nativeItemId = `${turn.providerTurn.id}:proposed-plan`;
        const base = stream.baseItemFields(turn, nativeItemId, turn.startedAt, completedAt);
        yield* stream.emitItemNode(
          turn,
          nativeItemId,
          "plan",
          "completed",
          turn.startedAt,
          completedAt,
        );
        yield* updates.emit({
          type: "plan.updated",
          driver: PI_PROVIDER,
          plan: {
            id: proposedPlanId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: base.nodeId,
            kind: "proposed_plan",
            status: "active",
            markdown: extractedPlan,
          },
        });
        yield* updates.emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...base,
            status: "completed",
            title: null,
            completedAt,
            type: "proposed_plan",
            planId: proposedPlanId,
            markdown: extractedPlan,
            streaming: false,
          },
        });
      }
    }
    if (turn.activeCompaction !== null) {
      const status = interrupted ? "cancelled" : turn.failure === null ? "completed" : "failed";
      yield* stream.emitCompaction(turn, turn.activeCompaction, status);
      turn.activeCompaction = null;
    }
    if (turn.activeProviderRetry !== null) {
      if (interrupted) {
        yield* stream.emitProviderRetry(turn, turn.activeProviderRetry, "interrupted", completedAt);
        turn.activeProviderRetry = null;
      } else if (turn.failure === null) {
        yield* stream.emitProviderRetry(turn, turn.activeProviderRetry, "completed", completedAt);
        turn.activeProviderRetry = null;
      }
    }
    yield* requests.cancelPendingPrompts(completedAt);
    // Stop clears Pi's queue, so an unread steer was dropped; otherwise Pi read it before settling.
    for (const messageId of turn.unreadSteers.splice(0)) {
      yield* updates.emitSteerStatus(turn, messageId, interrupted ? "cancelled" : "completed");
    }
    const treeRefs =
      turn.stopTreeRefs !== undefined ? turn.stopTreeRefs : yield* captureTurnTreeRefs();
    const tokenUsage = readUsage ? yield* metrics.readTokenUsage(turn, completedAt) : undefined;
    const failure = interrupted ? null : (turn.rejectedPromptFailure ?? turn.failure);
    if (turn.currentMessageUsage !== undefined) {
      metrics.recordPiTurnStepUsage(turn, turn.currentMessageUsage, turn.reportedModel);
      turn.currentMessageUsage = undefined;
    }
    const acc = turn.turnUsageAccumulator;
    const fallbackModel =
      turn.reportedModel ??
      (turn.turnInput.modelSelection.model && turn.turnInput.modelSelection.model !== "default"
        ? turn.turnInput.modelSelection.model
        : undefined);
    const models =
      acc.models.length > 0 ? acc.models : fallbackModel !== undefined ? [fallbackModel] : [];
    const timingSummary = turn.stepTiming.summarize();
    const turnTokenUsage: TurnTokenUsage | undefined =
      acc.steps > 0
        ? {
            usageScope: "main_agent",
            usageStatus: interrupted || failure !== null ? "partial" : "complete",
            hasSubagents: false,
            inputTokens: acc.inputTokens,
            cachedInputTokens: acc.cachedInputTokens,
            cacheCreationTokens: acc.cacheCreationTokens,
            outputTokens: acc.outputTokens,
            ...(acc.reasoningTokens > 0 ? { reasoningTokens: acc.reasoningTokens } : {}),
            ...toTurnTokenTimingFields(timingSummary),
            ...(models.length > 0 ? { models } : {}),
          }
        : undefined;
    const enrichedTokenUsage =
      tokenUsage === undefined
        ? undefined
        : {
            ...metrics.buildPiLiveTokenUsage(turn, tokenUsage.usedTokens, completedAt),
            maxTokens: tokenUsage.maxTokens,
          };
    yield* updates.emit({
      type: "provider_turn.updated",
      driver: PI_PROVIDER,
      threadId: turn.turnInput.threadId,
      providerTurn: {
        ...turn.providerTurn,
        ...(treeRefs === null || treeRefs.nativeTurnRef === undefined
          ? {}
          : { nativeTurnRef: treeRefs.nativeTurnRef }),
        ...(state.providerThread.nativeThreadRef === null
          ? {}
          : { nativeThreadRef: state.providerThread.nativeThreadRef }),
        status: interrupted ? "interrupted" : failure !== null ? "failed" : "completed",
        completedAt,
        ...(enrichedTokenUsage === undefined ? {} : { tokenUsage: enrichedTokenUsage }),
        ...(turnTokenUsage === undefined ? {} : { turnTokenUsage }),
        ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
      },
    });
    const knownContextMax =
      enrichedTokenUsage?.maxTokens ??
      state.providerThread.contextUsage?.maxTokens ??
      updates.getModelContextWindow(turn.turnInput.modelSelection);
    const nextContextUsage: ThreadTokenUsageSnapshot | null | undefined =
      enrichedTokenUsage !== undefined
        ? {
            usedTokens: enrichedTokenUsage.usedTokens,
            ...(knownContextMax != null && knownContextMax > 0
              ? { maxTokens: knownContextMax }
              : {}),
          }
        : turn.compactedThisTurn
          ? turn.latestCompactionAfterTokens !== null
            ? {
                usedTokens: turn.latestCompactionAfterTokens,
                ...(knownContextMax != null && knownContextMax > 0
                  ? { maxTokens: knownContextMax }
                  : {}),
              }
            : null
          : undefined;
    yield* updates.updateProviderThread(
      state,
      {
        status: "idle",
        ...(nextContextUsage === undefined ? {} : { contextUsage: nextContextUsage }),
        ...(treeRefs === null
          ? {}
          : {
              nativeConversationHeadRef:
                treeRefs.leafId === null ? null : providerRef(treeRefs.leafId),
            }),
      },
      treeRefs?.retainedNativeTurnIds,
    );
    yield* updates.updateProviderSession(
      failure !== null ? "error" : "ready",
      failure?.message ?? null,
    );
    if (failure !== null) {
      const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
      if (turn.activeProviderRetry !== null) {
        yield* stream.emitProviderRetry(
          turn,
          { ...turn.activeProviderRetry, failure },
          "failed",
          completedAt,
        );
      } else {
        yield* updates.emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...stream.baseItemFields(turn, failureItemId, completedAt, completedAt),
            status: "failed",
            title: null,
            completedAt,
            type: "error",
            failure,
          },
        });
      }
      yield* updates.emit({
        type: "turn.terminal",
        driver: PI_PROVIDER,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        runOrdinal: turn.turnInput.runOrdinal,
        failureItemOrdinal: updates.itemOrdinal(turn, failureItemId),
        status: "failed",
        failure,
        ...(turn.activeProviderRetry === null
          ? {}
          : {
              retry: turn.activeProviderRetry.retry,
              retryStartedAt: turn.activeProviderRetry.startedAt,
            }),
        threadDisposition: "reusable",
      });
    } else {
      yield* updates.emit({
        type: "turn.terminal",
        driver: PI_PROVIDER,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        runOrdinal: turn.turnInput.runOrdinal,
        status: interrupted ? "interrupted" : "completed",
        failure: null,
        threadDisposition: "reusable",
      });
    }
  });

  // Extensions can move Pi to another session file (ctx.newSession); resume that one.
  const adoptLiveSessionFile = (state: PiThreadState, stateData: unknown) => {
    const sessionFile = recordString(stateData, "sessionFile");
    const previousFile = state.providerThread.nativeThreadRef?.nativeId;
    if (sessionFile === undefined || sessionFile === previousFile) return;
    if (previousFile != null) state.supersededSessionFiles.add(previousFile);
    state.supersededSessionFiles.delete(sessionFile);
    state.providerThread = {
      ...state.providerThread,
      nativeThreadRef: providerRef(sessionFile),
    };
    session.lastNativeThreadId = sessionFile;
  };

  const scheduleSettleProbe = (
    turn: ActivePiTurn,
    settleAfterAgentActivity = false,
    attempt = 1,
  ) => {
    const providerTurnId = turn.providerTurn.id;
    const settleProbeGeneration = turn.settleProbeGeneration;
    return requests.request({ type: "get_state" }, 2_000).pipe(
      Effect.matchEffect({
        onSuccess: (data) =>
          Queue.offer(session.connection.events, {
            type: "prismux.settle_probe",
            providerTurnId,
            settleAfterAgentActivity,
            settleProbeGeneration,
            attempt,
            data,
          }),
        // Failed probes must reach the pump; command-only turns emit no agent events to settle them.
        onFailure: () =>
          Queue.offer(session.connection.events, {
            type: "prismux.settle_probe",
            providerTurnId,
            settleAfterAgentActivity,
            settleProbeGeneration,
            attempt,
            probeFailed: true,
          }),
      }),
      Effect.ignore,
      Effect.forkIn(session.scope),
    );
  };

  const stopPendingWake = Effect.fnUntraced(function* (wake: PiWake) {
    if (session.pendingWake !== wake || session.threadState !== wake.state || session.closed)
      return;
    session.pendingWake = null;
    session.stopRequested = true;
    yield* requests.cancelPendingPrompts(yield* DateTime.now);
    yield* session.connection.terminate;
  });
  return {
    captureTurnTreeRefs,
    finalizeTurn,
    adoptLiveSessionFile,
    scheduleSettleProbe,
    stopPendingWake,
  };
}
export type PiSettlement = ReturnType<typeof makePiSettlement>;
