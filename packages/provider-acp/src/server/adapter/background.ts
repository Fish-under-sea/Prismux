/** 跟踪跨回合的后台任务与唤醒请求。续跑许可和代次共同防止重复投递。 */
import type { ProviderThreadId, ThreadId } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@prismux/provider-core/server/notification";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { parseSessionUpdateEvent } from "../runtimeModel.js";
import type { AcpSessionContext } from "./identities.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import { toolStatus } from "./toolModel.js";
import type { ActiveAcpTurn, AcpCarryoverSubagents } from "./turnState.js";

export const makeAcpBackground = Effect.fnUntraced(function* (
  services: AcpServices,
  sessionContext: AcpSessionContext,
  sessionState: AcpSessionState,
) {
  const lastTurnRoute = yield* Ref.make<{
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  } | null>(null);
  const wakeBuffer = yield* Ref.make<Array<EffectAcpSchema.SessionNotification>>([]);
  const noWakeReports = {
    reports: new Map<string, BackgroundWorkReport>(),
    offered: new Set<string>(),
  };
  const wakeReports = yield* Ref.make<{
    readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
    readonly offered: ReadonlySet<string>;
  }>(noWakeReports);
  const recordWakeReport = Effect.fnUntraced(function* (key: string, report: BackgroundWorkReport) {
    const context = yield* Ref.get(sessionState.activeTurn);
    if (context !== null && !context.promptSettled && !context.finalized) return;
    yield* Ref.update(wakeReports, ({ reports, offered }) => ({
      reports: new Map(reports).set(key, report),
      offered,
    }));
  });
  const continuationRequested = yield* Ref.make(false);
  const continuationGeneration = yield* Ref.make(0);
  const continuationPermit = yield* Semaphore.make(1);
  const continuationClosed = yield* Ref.make(false);
  // Quarantine stopped-run events so they cannot wake or attach to later runs.
  const stoppedRunQuarantine = yield* Ref.make(false);
  // Native subagents can outlive interrupts; carry lineage forward to finish their original turn items.
  const carryoverSubagents = yield* Ref.make<AcpCarryoverSubagents | null>(null);
  const handledBackgroundTaskIdsInActiveTurn = yield* Ref.make<ReadonlySet<string>>(new Set());
  const midTurnUnreportedCompletedTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Grok re-prompts on stale monitor notices; suppress output until a genuine terminal or app turn.
  const suppressPostSettleMonitorPrompt = yield* Ref.make(false);
  const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Background command task id → the completed turn that owns its row. Ended commands stay,
  // bounded, so a later authoritative terminal still corrects the row on its run.
  const detachedBackgroundCommands = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(new Map());
  const endedDetachedBackgroundCommandLimit = 16;
  const detachedBackgroundCommandTurn = (taskId: string) =>
    Ref.get(detachedBackgroundCommands).pipe(Effect.map((turns) => turns.get(taskId)));
  /** The turn a background task's terminal belongs to: its detached turn, else the live one. */
  const backgroundCommandTurn = Effect.fnUntraced(function* (taskId: string) {
    const detached = yield* detachedBackgroundCommandTurn(taskId);
    if (detached !== undefined) return detached;
    const active = yield* Ref.get(sessionState.activeTurn);
    return active?.finalized === false ? active : undefined;
  });
  const detachBackgroundCommands = (context: ActiveAcpTurn) =>
    Ref.update(detachedBackgroundCommands, (current) => {
      const next = new Map(current);
      for (const taskId of context.backgroundCommands.keys()) next.set(taskId, context);
      const ended = [...next].filter(([taskId, turn]) => {
        const toolCallId = turn.toolCallIdsByBackgroundTaskId.get(taskId);
        const tool = toolCallId === undefined ? undefined : turn.tools.get(toolCallId);
        const status = tool === undefined ? "completed" : toolStatus(tool.status);
        return status !== "pending" && status !== "running";
      });
      for (const [taskId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
        next.delete(taskId);
      }
      return next;
    });
  // Tombstones prevent mid-stream exit_code 0 and stale monitor events from resurrecting ended tasks.
  const endedBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  const endedBackgroundTaskIdLimit = 128;

  const setBackgroundTaskRunning =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (taskId: string, running: boolean) {
      if (running && (yield* Ref.get(endedBackgroundTaskIds)).has(taskId)) {
        return;
      }
      yield* Ref.update(runningBackgroundTaskIds, (current) => {
        if (current.has(taskId) === running) return current;
        const next = new Set(current);
        if (running) {
          next.add(taskId);
        } else {
          next.delete(taskId);
        }
        return next;
      });
    });

  const markBackgroundTaskEnded = (taskId: string) =>
    Ref.update(endedBackgroundTaskIds, (current) => {
      if (current.has(taskId)) return current;
      const next = new Set(current).add(taskId);
      for (const oldest of next) {
        if (next.size <= endedBackgroundTaskIdLimit) break;
        next.delete(oldest);
      }
      return next;
    }).pipe(Effect.andThen(setBackgroundTaskRunning(taskId, false)));

  const applyBackgroundTaskMutationRunning = (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) =>
    mutation.status === "running"
      ? setBackgroundTaskRunning(mutation.taskId, true)
      : markBackgroundTaskEnded(mutation.taskId);

  const trackRunningBackgroundTools =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      notification: EffectAcpSchema.SessionNotification,
    ): Effect.fn.Return<void> {
      if (services.flavor.extractBackgroundTaskId === undefined) return;
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = services.flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const taskId = services.flavor.extractBackgroundTaskId(toolCall);
        if (taskId === undefined) continue;
        const status = toolStatus(toolCall.status);
        yield* setBackgroundTaskRunning(taskId, status === "pending" || status === "running");
      }
    });

  const offerContinuationRun = Effect.fnUntraced(function* (_sessionId: string) {
    if (services.continuationRequests === undefined) {
      return false;
    }
    const pending = yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        if (yield* Ref.get(continuationClosed)) return Option.none();
        if (yield* Ref.get(stoppedRunQuarantine)) return Option.none();
        if (yield* Ref.get(continuationRequested)) return Option.none();
        const route = yield* Ref.get(lastTurnRoute);
        if (route === null) return Option.none();
        yield* Ref.set(continuationRequested, true);
        const generation = yield* Ref.updateAndGet(continuationGeneration, (value) => value + 1);
        const reports = yield* Ref.modify(wakeReports, ({ reports }) => [
          reports,
          { reports, offered: new Set(reports.keys()) },
        ]);
        return Option.some({ route, generation, reports });
      }),
    );
    if (Option.isNone(pending)) return false;
    const { route, generation, reports } = pending.value;
    const notification = backgroundWorkNotification([...reports.values()]);
    yield* Effect.logInfo("orchestration-v2.acp-wake-turn-detected", {
      driver: services.driver,
      providerSessionId: sessionContext.input.providerSessionId,
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
    });
    yield* services.continuationRequests.offer({
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
      driver: services.driver,
      detail: null,
      ...(notification === null ? {} : { notification }),
      clearIfCurrent: () =>
        continuationPermit.withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(continuationGeneration)) === generation) {
              yield* Ref.set(continuationRequested, false);
            }
          }),
        ),
      dispatchIfCurrent: (effect) =>
        continuationPermit.withPermit(
          Effect.gen(function* () {
            const clearIfOwner = Effect.gen(function* () {
              if ((yield* Ref.get(continuationGeneration)) === generation) {
                yield* Ref.set(continuationRequested, false);
              }
            });
            if (yield* Ref.get(stoppedRunQuarantine)) {
              yield* clearIfOwner;
              return Option.none();
            }
            if ((yield* Ref.get(continuationGeneration)) !== generation) {
              return Option.none();
            }
            if (!(yield* Ref.get(continuationRequested))) return Option.none();
            // Retain the dispatch flag until continuation starts so late frames cannot enqueue duplicates.
            const exit = yield* Effect.exit(effect);
            if (Exit.isFailure(exit)) {
              yield* clearIfOwner;
              return yield* Effect.failCause(exit.cause);
            }
            return Option.some(exit.value);
          }),
        ),
    });
    return true;
  });
  return {
    lastTurnRoute,
    wakeBuffer,
    noWakeReports,
    wakeReports,
    recordWakeReport,
    continuationRequested,
    continuationGeneration,
    continuationPermit,
    continuationClosed,
    stoppedRunQuarantine,
    carryoverSubagents,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    suppressPostSettleMonitorPrompt,
    runningBackgroundTaskIds,
    detachedBackgroundCommands,
    detachedBackgroundCommandTurn,
    backgroundCommandTurn,
    detachBackgroundCommands,
    endedBackgroundTaskIds,
    setBackgroundTaskRunning,
    applyBackgroundTaskMutationRunning,
    trackRunningBackgroundTools,
    offerContinuationRun,
  };
});
export type AcpBackground = Effect.Success<ReturnType<typeof makeAcpBackground>>;
