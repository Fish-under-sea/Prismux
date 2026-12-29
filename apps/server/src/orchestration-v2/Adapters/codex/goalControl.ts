import { createTurnStepTimingTracker } from "@prismux/provider-core/server/turnStepTiming";
import type {
  OrchestrationV2GoalCommand,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  ProviderTurnId,
} from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ActiveCodexTurnContext } from "./turnContext.ts";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexMessageInput } from "./messageInput.ts";
import type { CodexNativeTurns } from "./nativeTurns.ts";
import type { CodexRootCompletion } from "./rootCompletion.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTextStream } from "./textStream.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { getNativeThreadId } from "./protocol.ts";
import { providerGoalFromCodex, validateCodexGoalObjective, describeCodexGoal } from "./goals.ts";

export function makeCodexGoalControl({
  adapterEnvironment: { idAllocator },
  connection: { client, rejectIfRetired },
  sessionState: {
    emitProviderEvent,
    goalHolds,
    goalStops,
    latestRunTurnId,
    continuedRuns,
    activeTurns,
    goalActivations,
    goalsByNativeThread,
    turnTerminalizationPermit,
    goalsPausedForWake,
    applyThreadName,
    rootProviderThreads,
  },
  turnRegistration: { rememberRootProviderThread, goalUpdatesHeld, releaseGoalUpdates },
  messageInput: { toCodexInput },
  textStream: { buildAgentMessageArtifacts },
  rootCompletion: { emitRootTerminal, settleGoalHold, releaseGoalHold },
  nativeTurns: { startNativeTurn },
}: {
  readonly adapterEnvironment: CodexAdapterEnvironment;
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly turnRegistration: CodexTurnRegistration;
  readonly messageInput: CodexMessageInput;
  readonly textStream: CodexTextStream;
  readonly rootCompletion: CodexRootCompletion;
  readonly nativeTurns: CodexNativeTurns;
}) {
  /** Settles a /goal turn that never reaches Codex. State changes reply through the goal row. */
  const completeGoalCommandTurn = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    reply: string | null,
  ) {
    const now = yield* DateTime.now;
    const nativeId = `goal-command:${turnInput.attemptId}`;
    const context: ActiveCodexTurnContext = {
      input: turnInput,
      projectionAppThread: turnInput.appThread,
      projectionThreadId: turnInput.threadId,
      projectionRunId: turnInput.runId,
      nativeTurnId: nativeId,
      providerThread: turnInput.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: CODEX_PROVIDER,
        nativeTurnId: nativeId,
      }),
      providerTurnOrdinal: turnInput.providerTurnOrdinal,
      providerNodeId: turnInput.rootNodeId,
      providerNodeStartedAt: now,
      itemParentNodeId: turnInput.rootNodeId,
      rootNodeId: turnInput.rootNodeId,
      subagent: null,
      startedAt: now,
      itemPositions: new Map(),
      stepTiming: createTurnStepTimingTracker(),
      fileChangeKindsByItem: new Map(),
      messagePhases: new Map(),
      runningCompactionItemIds: new Set(),
      runningWebSearchItems: new Map(),
    };
    context.stepTiming.startStep(yield* Clock.currentTimeMillis);
    const providerTurn = {
      id: context.providerTurnId,
      providerThreadId: turnInput.providerThread.id,
      nodeId: turnInput.rootNodeId,
      runAttemptId: turnInput.attemptId,
      nativeTurnRef: null,
      ordinal: turnInput.providerTurnOrdinal,
      status: "running",
      startedAt: now,
      completedAt: null,
    } satisfies OrchestrationV2ProviderTurn;
    yield* emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: turnInput.threadId,
      providerTurn,
    });
    yield* rememberRootProviderThread(turnInput.providerThread);
    if (reply !== null) {
      const artifacts = yield* buildAgentMessageArtifacts(
        context,
        { id: nativeId, text: reply },
        true,
      );
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "message.updated",
        driver: CODEX_PROVIDER,
        message: artifacts.message,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
    }
    yield* emitProviderEvent({
      type: "provider_turn.updated",
      driver: CODEX_PROVIDER,
      threadId: turnInput.threadId,
      providerTurn: { ...providerTurn, status: "completed", completedAt: now },
    });
    yield* emitRootTerminal(context, {
      type: "turn.terminal",
      driver: CODEX_PROVIDER,
      providerThreadId: turnInput.providerThread.id,
      providerTurnId: context.providerTurnId,
      runOrdinal: turnInput.runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
  });

  const heldGoalTurn = (
    providerThread: OrchestrationV2ProviderThread,
    providerTurnId: ProviderTurnId,
  ) => {
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    const hold = nativeThreadId == null ? undefined : goalHolds.get(nativeThreadId);
    return hold?.context.providerTurnId === providerTurnId && nativeThreadId != null
      ? { nativeThreadId, hold }
      : undefined;
  };

  /** Resolve Stop after pausing; Codex can settle or continue to a newer turn while pause is in flight. */
  const resolveGoalStopTarget = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) {
    const goalThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
    if (goalThreadId == null) {
      return { turnInput, goalTurns: [] as ReadonlyArray<ActiveCodexTurnContext> };
    }
    goalStops.set(goalThreadId, (goalStops.get(goalThreadId) ?? 0) + 1);
    return yield* Effect.gen(function* () {
      // The run can settle while the pause is in flight, which drops its record.
      const requestedTurnId = latestRunTurnId(turnInput.providerTurnId);
      const heldBefore = goalHolds.get(goalThreadId)?.context;
      const turnsBefore = [
        ...(continuedRuns.get(requestedTurnId) ?? []),
        ...Array.from((yield* Ref.get(activeTurns)).values()).filter(
          (context) => context.providerTurnId === requestedTurnId,
        ),
        ...(heldBefore?.providerTurnId === requestedTurnId ? [heldBefore] : []),
      ];
      const activation = goalActivations.get(goalThreadId);
      if (activation !== undefined) activation.stopped = true;
      if (goalsByNativeThread.get(goalThreadId)?.status === "active") {
        yield* client.request("thread/goal/set", { threadId: goalThreadId, status: "paused" }).pipe(
          Effect.tap(({ goal }) =>
            Effect.sync(() => goalsByNativeThread.set(goalThreadId, providerGoalFromCodex(goal))),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("orchestration-v2.codex-goal-pause-failed", { cause }),
          ),
        );
      }
      return yield* turnTerminalizationPermit.withPermits(1)(
        Effect.gen(function* () {
          const providerTurnId = latestRunTurnId(turnInput.providerTurnId);
          const hold = goalHolds.get(goalThreadId);
          const held = hold !== undefined && hold.context.providerTurnId === providerTurnId;
          const goalTurns: ReadonlyArray<ActiveCodexTurnContext> = Array.from(
            new Set([
              ...turnsBefore,
              ...(continuedRuns.get(providerTurnId) ?? []),
              ...(held ? [hold.context] : []),
            ]),
          );
          if (!held) return { turnInput: { ...turnInput, providerTurnId }, goalTurns };
          goalHolds.delete(goalThreadId);
          yield* settleGoalHold(hold, "interrupted");
          return {
            turnInput: { ...turnInput, providerTurnId, requestRuntimeRestart: true },
            goalTurns,
          };
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const stops = (goalStops.get(goalThreadId) ?? 1) - 1;
          if (stops > 0) goalStops.set(goalThreadId, stops);
          else goalStops.delete(goalThreadId);
        }),
      ),
    );
  });

  /** Starts a turn and then activates its paused goal; Stop cancels activation. */
  const activateGoal = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    threadId: string,
    codexInput: ReturnType<typeof toCodexInput>,
  ) {
    goalsPausedForWake.delete(threadId);
    // Hold fast first turns until activation.
    const activation = { stopped: false };
    goalActivations.set(threadId, activation);
    yield* Effect.gen(function* () {
      yield* applyThreadName(threadId, turnInput.appThread.title);
      yield* startNativeTurn(turnInput, yield* codexInput);
      if (activation.stopped) return;
      const { goal } = yield* client.request("thread/goal/set", {
        threadId,
        status: "active",
      });
      goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
      if (activation.stopped) {
        const paused = yield* client.request("thread/goal/set", {
          threadId,
          status: "paused",
        });
        goalsByNativeThread.set(threadId, providerGoalFromCodex(paused.goal));
      }
    }).pipe(
      Effect.ensuring(
        turnTerminalizationPermit.withPermits(1)(
          Effect.gen(function* () {
            if (goalActivations.get(threadId) === activation) {
              goalActivations.delete(threadId);
            }
            if (goalsByNativeThread.get(threadId)?.status !== "active") {
              yield* releaseGoalHold(threadId);
            }
          }),
        ),
      ),
    );
  });

  /**
   * Setting or resuming a goal starts the first goal turn with this run's
   * turn configuration (approvals, sandbox, model, plan mode), since a
   * turn Codex starts on its own reuses the last turn's settings.
   */
  const runGoalCommand = Effect.fn("CodexAdapterV2.runGoalCommand")(
    function* (
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      command: OrchestrationV2GoalCommand,
    ) {
      yield* rejectIfRetired;
      if (command.type === "set") yield* validateCodexGoalObjective(command.objective);
      const threadId = yield* getNativeThreadId(turnInput.providerThread);
      rootProviderThreads.set(threadId, turnInput.providerThread);
      const readGoal = client
        .request("thread/goal/get", { threadId })
        .pipe(
          Effect.map((response) =>
            response.goal == null ? null : providerGoalFromCodex(response.goal),
          ),
        );
      const current = yield* readGoal;
      goalsByNativeThread.set(threadId, current);
      if (command.type === "show") {
        return yield* completeGoalCommandTurn(
          turnInput,
          current === null ? "No goal is set." : describeCodexGoal(current),
        );
      }
      goalsPausedForWake.delete(threadId);
      if (command.type === "clear") {
        const { cleared } = yield* client.request("thread/goal/clear", { threadId });
        goalsByNativeThread.set(threadId, null);
        return yield* completeGoalCommandTurn(turnInput, cleared ? null : "No goal is set.");
      }
      if (current === null && command.type !== "set") {
        return yield* completeGoalCommandTurn(turnInput, "No goal is set.");
      }
      if (command.type === "pause") {
        const { goal } = yield* client.request("thread/goal/set", {
          threadId,
          status: "paused",
        });
        goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
        return yield* completeGoalCommandTurn(turnInput, null);
      }
      if (command.type === "set") {
        goalUpdatesHeld.add(threadId);
        if (current !== null) yield* client.request("thread/goal/clear", { threadId });
        // Keep paused until our turn starts so Codex cannot start one first.
        const { goal } = yield* client.request("thread/goal/set", {
          threadId,
          objective: command.objective,
          status: "paused",
        });
        goalsByNativeThread.set(threadId, providerGoalFromCodex(goal));
      }
      // A bare objective gets echoed back, and "start this goal" gets a
      // create_goal call that Codex rejects because the goal already exists.
      yield* activateGoal(
        turnInput,
        threadId,
        command.type === "set"
          ? toCodexInput({
              ...turnInput,
              message: {
                ...turnInput.message,
                text: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${command.objective}`,
              },
            })
          : Effect.succeed([]),
      );
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            const threadId = turnInput.providerThread.nativeThreadRef?.nativeId;
            return threadId == null || !goalUpdatesHeld.has(threadId)
              ? Effect.void
              : releaseGoalUpdates(threadId);
          }),
        ),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: CODEX_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      ),
  );
  return { resolveGoalStopTarget, runGoalCommand, activateGoal, heldGoalTurn } as const;
}

export type CodexGoalControl = ReturnType<typeof makeCodexGoalControl>;
