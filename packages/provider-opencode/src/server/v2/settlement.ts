import { isOrchestrationV2WorkActive, type OrchestrationV2Subagent } from "@prismux/core-contracts";
import { extractProposedPlanFromAssistantText } from "@prismux/provider-core/server/proposedPlanExtraction";
import { toLiveTurnTimingFields } from "@prismux/provider-core/server/turnStepTiming";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { turnTokenUsage } from "./eventModel.js";
import type { OpenCode2Access } from "./modelAccess.js";
import type { OpenCode2Projection } from "./projection.js";
import { INVENTORY_TIMEOUT } from "./recoveryPolicy.js";
import type { OpenCode2Requests } from "./requests.js";
import type { OpenCode2Services } from "./services.js";
import type { ActiveTurn, SubagentCall, ThreadState, TurnTerminal } from "./sessionModel.js";
import type { OpenCode2Subagents } from "./subagents.js";
import type { OpenCode2Transport } from "./transport.js";

export function makeOpenCode2Settlement({
  services,
  transport,
  projection,
  access,
  subagents,
  requests,
}: {
  readonly services: OpenCode2Services;
  readonly transport: OpenCode2Transport;
  readonly projection: OpenCode2Projection;
  readonly access: OpenCode2Access;
  readonly subagents: OpenCode2Subagents;
  readonly requests: OpenCode2Requests;
}) {
  const settleCall: (
    call: SubagentCall,
    status: OrchestrationV2Subagent["status"],
    result?: string,
  ) => Effect.Effect<void> = Effect.fnUntraced(function* (call, status, result) {
    if (!isOrchestrationV2WorkActive(call.status)) return;
    call.status = status;
    call.completedAt = yield* DateTime.now;
    if (result !== undefined) call.result = result;
    call.state.calls.delete(call.toolId);
    const child = call.child;
    if (child !== undefined) {
      for (const nested of Array.from(child.calls.values())) {
        if (nested.background && status !== "failed") continue;
        yield* settleCall(nested, status === "completed" ? "interrupted" : status);
      }
      if (child.active !== undefined && status !== "completed") {
        yield* finishTurn(child, { status: "interrupted" });
      }
      child.sessionScopedBackground = false;
      child.providerThread = {
        ...child.providerThread,
        status: "idle",
        updatedAt: call.completedAt,
      };
      yield* transport.emitProviderThread(child);
    }
    yield* subagents.emitSubagent(call);
  });

  const finishTurn = Effect.fnUntraced(function* (
    state: ThreadState,
    terminal: TurnTerminal,
    threadDisposition: "reusable" | "broken" = "reusable",
  ) {
    const turn = state.active;
    if (turn === undefined) return;
    state.active = undefined;
    for (const inboxID of turn.steers) state.strandedSteers.add(inboxID);
    for (const entry of transport.pending.values()) {
      const background = transport.callsAbove(entry.sessionId).some((call) => call.background);
      if (
        entry.sessionId === state.sessionId ||
        (entry.turn === turn && !(background && terminal.status !== "failed"))
      ) {
        yield* requests.settleRequest(entry, "cancelled");
      }
    }
    const completedAt = yield* DateTime.now;
    for (const open of turn.texts.values()) {
      yield* projection.emitText(state, turn, open.block, open.kind, (text) => text, true);
    }
    if (
      terminal.status === "completed" &&
      turn.input.runtimePolicy.interactionMode === "plan" &&
      state.subagent === undefined &&
      turn.answer !== undefined
    ) {
      const extractedPlan = extractProposedPlanFromAssistantText(turn.answer);
      if (extractedPlan !== null) {
        const proposedPlanId = yield* services.idAllocator.allocate
          .plan({
            threadId: turn.input.threadId,
            ...(turn.input.runId === null ? {} : { runId: turn.input.runId }),
            driver: services.driver,
          })
          .pipe(Effect.orDie);
        const nativeId = `${state.sessionId}:proposed-plan:${turn.providerTurn.id}`;
        const planStartedAt = turn.providerTurn.startedAt ?? completedAt;
        const base = projection.itemBase(
          state,
          turn,
          nativeId,
          "completed",
          planStartedAt,
          completedAt,
          completedAt,
        );
        yield* projection.emitNode(
          state,
          turn,
          nativeId,
          "plan",
          "completed",
          planStartedAt,
          completedAt,
        );
        yield* transport.emit({
          type: "plan.updated",
          driver: services.driver,
          plan: {
            id: proposedPlanId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            kind: "proposed_plan",
            status: "active",
            markdown: extractedPlan,
          },
        });
        yield* transport.emit({
          type: "turn_item.updated",
          driver: services.driver,
          turnItem: {
            ...base,
            type: "proposed_plan",
            title: null,
            planId: proposedPlanId,
            markdown: extractedPlan,
            streaming: false,
          },
        });
      }
    }
    for (const id of turn.tools.keys()) {
      if ([...state.imageJobs.values()].some((job) => job.turn === turn && job.toolId === id))
        continue;
      yield* projection.emitTool(
        state,
        turn,
        id,
        terminal.status === "completed" ? "completed" : "interrupted",
      );
    }
    for (const call of Array.from(state.calls.values())) {
      if (call.turn !== turn) continue;
      if (call.background && terminal.status !== "failed") continue;
      yield* settleCall(call, terminal.status === "completed" ? "completed" : terminal.status);
    }
    if (state.subagent !== undefined) {
      yield* transport.emit({
        type: "node.updated",
        driver: services.driver,
        node: {
          id: turn.input.rootNodeId,
          threadId: turn.input.threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: turn.input.rootNodeId,
          kind: "root_turn",
          status: terminal.status,
          countsForRun: false,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: turn.providerTurn.nativeTurnRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: turn.providerTurn.startedAt,
          completedAt,
        },
      });
    }
    yield* projection.emitCompaction(
      state,
      turn,
      terminal.status === "failed" ? "failed" : "interrupted",
    );
    yield* projection.emitRetry(
      state,
      turn,
      terminal.status,
      terminal.status === "failed" ? terminal.failure : undefined,
    );
    const window = transport.windowOf(
      turn.input.runtimePolicy.cwd,
      turn.input.modelSelection.model,
    );
    const lastStep = turn.lastStep;
    const timingSummary = turn.stepTiming.summarize();
    const { tokenUsage: _staleTokenUsage, ...baseProviderTurn } = turn.providerTurn;
    yield* projection.emitProviderTurn(state, turn, {
      ...baseProviderTurn,
      status: terminal.status,
      completedAt,
      turnTokenUsage: turnTokenUsage(turn, terminal.status),
      ...(lastStep === undefined
        ? {}
        : {
            tokenUsage: {
              usedTokens:
                lastStep.input + lastStep.cache.read + lastStep.cache.write + lastStep.output,
              maxTokens: window ?? null,
              inputTokens: turn.usage.input,
              cachedInputTokens: turn.usage.cached,
              ...(turn.usage.cacheWrite > 0 ? { cacheCreationTokens: turn.usage.cacheWrite } : {}),
              outputTokens: turn.usage.output,
              reasoningOutputTokens: turn.usage.reasoning,
              ...toLiveTurnTimingFields(timingSummary),
              updatedAt: DateTime.formatIso(completedAt),
            },
          }),
    });
    // Subagent turns are runless; their calls own settlement.
    if (state.subagent !== undefined) {
      const call = state.subagent.call;
      for (const attached of transport.callsAttachedTo(state)) {
        if (attached.run === state.subagent.turns) attached.answer = turn.answer;
      }
      if (!call.background && terminal.status !== "completed") {
        yield* settleCall(call, terminal.status);
      }
      if (terminal.status === "failed") {
        // Background calls settle when the parent reads a report; failed children have no report.
        // Fail every attached call so earlier background calls cannot leave phantom work,
        // regardless of which call joined last or is still foreground.
        for (const attached of transport.callsAttachedTo(state)) {
          yield* settleCall(attached, terminal.status, terminal.failure.message);
        }
      }
      return;
    }
    state.providerThread = {
      ...state.providerThread,
      status: threadDisposition === "broken" ? "error" : "idle",
      updatedAt: completedAt,
    };
    yield* transport.emitProviderThread(state);
    const anyActive = [...transport.threads.values()].some(
      (candidate) => candidate.subagent === undefined && candidate.active !== undefined,
    );
    yield* transport.setSessionStatus(
      transport.pending.size > 0 ? "waiting" : anyActive ? "running" : "ready",
      null,
    );
    const base = {
      type: "turn.terminal" as const,
      driver: services.driver,
      // Native forks change thread IDs; terminal events must retain the recorded start identity.
      providerThreadId: turn.providerTurn.providerThreadId,
      providerTurnId: turn.providerTurn.id,
      runOrdinal: turn.input.runOrdinal,
      threadDisposition,
      ...projection.retainedRequestsOf(turn),
    };
    yield* transport.emit(
      terminal.status === "failed"
        ? {
            ...base,
            status: "failed",
            failure: terminal.failure,
            failureItemOrdinal: projection.ordinalOf(
              turn,
              `terminal-failure:${turn.providerTurn.id}`,
            ),
            ...(turn.retry === undefined
              ? {}
              : { retry: turn.retry.retry, retryStartedAt: turn.retry.startedAt }),
          }
        : { ...base, status: terminal.status, failure: null },
    );
    // Cold servers list models lazily; refresh unknown windows off-stream for the next turn.
    if (window === undefined) {
      yield* Effect.forkIn(
        access.readModels(transport.directoryOf(turn.input.runtimePolicy.cwd)),
        transport.sessionScope,
      );
    }
  });

  // Undelivered steers start another execution owned by this turn; Stop starts nothing.
  const endExecution = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    end: TurnTerminal,
  ) {
    if (end.status === "completed" && (turn.steers.size > 0 || transport.goalHoldsTurn(state))) {
      turn.heldEnd = end;
      // OpenCode can pause a goal without telling this server, such as another process's
      // restart sweep, so confirm the goal is still active before waiting on it.
      if (transport.goalHoldsTurn(state) && !state.goalRefreshing) yield* refreshGoal(state);
      return;
    }
    yield* finishTurn(state, end);
  });

  const endIfSettled = (state: ThreadState, turn: ActiveTurn) =>
    turn.heldEnd !== undefined && turn.steers.size === 0 && !transport.goalHoldsTurn(state)
      ? finishTurn(state, turn.heldEnd)
      : Effect.void;

  // Holds a goal turn until OpenCode's goal is read again; a failed read releases it.
  const refreshGoal = Effect.fnUntraced(function* (state: ThreadState) {
    state.goalFresh = false;
    state.goalRefreshing = true;
    state.goalRevision += 1;
    const revision = state.goalRevision;
    yield* Effect.forkIn(
      transport.readGoal(state).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.catch(() =>
          Effect.logWarning("Could not refresh OpenCode goal state.").pipe(Effect.as(false)),
        ),
        Effect.flatMap((applied) =>
          transport.lock.withPermit(
            Effect.gen(function* () {
              if (state.goalRevision === revision) state.goalRefreshing = false;
              // A newer goal event or a reconnect's read owns settlement now.
              else if (!applied) return;
              if (state.active !== undefined) yield* endIfSettled(state, state.active);
            }),
          ),
        ),
      ),
      transport.sessionScope,
    );
  });
  return { settleCall, finishTurn, endExecution, endIfSettled, refreshGoal };
}
export type OpenCode2Settlement = ReturnType<typeof makeOpenCode2Settlement>;
