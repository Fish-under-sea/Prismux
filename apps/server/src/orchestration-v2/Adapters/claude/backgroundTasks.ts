import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { BackgroundWorkReport } from "@prismux/provider-core/server/notification";
import type { ActiveClaudeTurnContext, ClaudeLiveQueryContext } from "./turnContext.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import {
  claudeToolUseBlocksFromAssistantMessage,
  claudeToolResultBlocksFromAssistantMessage,
  claudeToolResultBlocksFromUserMessage,
} from "./nativeTools.ts";
import {
  isClaudeTaskNotificationOriginResult,
  isClaudeEmptyTaskNotificationSuccess,
} from "./promptLifecycle.ts";
import {
  isClaudeTurnStartMessage,
  CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS,
  claudePendingBackgroundTasksFromRoster,
  CLAUDE_SCHEDULED_WAKEUP_TASK,
  isClaudeRootTurnFrame,
  CLAUDE_GOAL_DEFERRING_TASK_TYPES,
} from "./taskMessages.ts";
import { nextClaudeGoal, providerGoalsEqual } from "./assistantMessages.ts";

export function makeClaudeBackgroundTasks(
  {
    nestedSubagentTaskIds,
    wakeReportsByNativeThread,
    claudeMonitors,
    scheduledWakeupsByNativeThread,
    possibleScheduledWakeStarts,
    activeTurn,
    possibleEarlyWakeNativeThreads,
    scheduleWakeupCalls,
    monitorEventWakeStarts,
    pendingBackgroundTasksByNativeThread,
    lastKnownOpaqueTasks,
    wakeEligibleBackgroundTasksByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    lastProviderThreadByNativeThread,
    awaitedBackgroundTasksByNativeThread,
    session,
    goalsByNativeThread,
    goalCheckedTurns,
    absorbedWakes,
    wakeBuffers,
    requestedContinuations,
    sessionSubagentsByTaskId,
  }: ClaudeSessionState,
  { rememberProviderThread, emitProviderEvent }: ClaudeEvents,
) {
  const isNestedSubagentTask = (taskId: string) =>
    Ref.get(nestedSubagentTaskIds).pipe(Effect.map((ids) => ids.has(taskId)));
  const recordWakeReport = (nativeThreadId: string, taskId: string, report: BackgroundWorkReport) =>
    Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => ({
      userTurns,
      reports: new Map(reports).set(
        nativeThreadId,
        new Map(reports.get(nativeThreadId)).set(taskId, {
          report,
          turn: userTurns.get(nativeThreadId) ?? 0,
        }),
      ),
    }));
  const startUserTurnForWakeReports = (nativeThreadId: string) =>
    Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
      const turn = (userTurns.get(nativeThreadId) ?? 0) + 1;
      const updatedTurns = new Map(userTurns).set(nativeThreadId, turn);
      const threadReports = reports.get(nativeThreadId);
      if (threadReports === undefined) return { userTurns: updatedTurns, reports };
      const kept = new Map([...threadReports].filter(([, entry]) => entry.turn >= turn - 1));
      const updatedReports = new Map(reports);
      if (kept.size === 0) updatedReports.delete(nativeThreadId);
      else updatedReports.set(nativeThreadId, kept);
      return { userTurns: updatedTurns, reports: updatedReports };
    });
  const takeWakeReports = (nativeThreadId: string) =>
    Ref.modify(wakeReportsByNativeThread, (current) => {
      const taken = current.reports.get(nativeThreadId);
      if (taken === undefined) return [taken, current] as const;
      const reports = new Map(current.reports);
      reports.delete(nativeThreadId);
      return [taken, { userTurns: current.userTurns, reports }] as const;
    });
  const clearWakeReports = (nativeThreadId: string) =>
    takeWakeReports(nativeThreadId).pipe(Effect.asVoid);
  const trackClaudeMonitorCalls = (message: SDKMessage) => {
    const started = claudeToolUseBlocksFromAssistantMessage(message).flatMap((toolUse) =>
      toolUse.name === "Monitor" ? [toolUse.id] : [],
    );
    const returned = [
      ...claudeToolResultBlocksFromAssistantMessage(message),
      ...claudeToolResultBlocksFromUserMessage(message),
    ].map((toolResult) => toolResult.tool_use_id);
    if (started.length === 0 && returned.length === 0) return Effect.void;
    return Ref.update(claudeMonitors, (current) => {
      const linked = new Set([...current.tasks.values()].map((task) => task.toolUseId));
      const opened = started.filter((id) => !linked.has(id) && !current.calls.has(id));
      const closed = returned.filter((id) => current.calls.has(id));
      if (opened.length === 0 && closed.length === 0) return current;
      const calls = new Set([...current.calls, ...opened]);
      for (const id of closed) calls.delete(id);
      return { ...current, calls };
    });
  };
  const trackClaudeScheduledWakeup = Effect.fnUntraced(function* (
    nativeThreadId: string,
    message: SDKMessage,
  ) {
    if (isClaudeTurnStartMessage(message)) {
      const scheduledFor = scheduledWakeupsByNativeThread.get(nativeThreadId);
      if (scheduledFor === undefined) return;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS) {
        possibleScheduledWakeStarts.add(message);
      }
      if (now >= scheduledFor) {
        scheduledWakeupsByNativeThread.delete(nativeThreadId);
      } else if (
        (yield* Ref.get(activeTurn)) === null &&
        now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS
      ) {
        possibleEarlyWakeNativeThreads.add(nativeThreadId);
      }
      return;
    }
    // A task notification also starts a turn by itself, so an early turn is the wake only
    // when its result is not a task notification's.
    if (message.type === "result") {
      if (
        possibleEarlyWakeNativeThreads.delete(nativeThreadId) &&
        !isClaudeTaskNotificationOriginResult(message)
      ) {
        scheduledWakeupsByNativeThread.delete(nativeThreadId);
      }
      return;
    }
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
      if (toolUse.name === "ScheduleWakeup") scheduleWakeupCalls.add(toolUse.id);
    }
    if (message.type !== "user") return;
    const returned = claudeToolResultBlocksFromUserMessage(message).filter((toolResult) =>
      scheduleWakeupCalls.delete(toolResult.tool_use_id),
    );
    if (returned.length === 0) return;
    const result = message.tool_use_result;
    const scheduledFor =
      returned.length === 1 && typeof result === "object" && result !== null
        ? Reflect.get(result, "scheduledFor")
        : undefined;
    // stop:true reports scheduledFor 0. A failed call also clears: losing the hold early
    // is recoverable, a hold that outlives its wakeup is not.
    possibleEarlyWakeNativeThreads.delete(nativeThreadId);
    if (typeof scheduledFor === "number" && scheduledFor > 0) {
      scheduledWakeupsByNativeThread.set(nativeThreadId, scheduledFor);
    } else {
      scheduledWakeupsByNativeThread.delete(nativeThreadId);
    }
  });
  const publishedPendingBackgroundTasks = (
    nativeThreadId: string | null,
    roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
    awaitedTaskIds: ReadonlySet<string>,
  ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> => {
    const tasks = claudePendingBackgroundTasksFromRoster(roster, awaitedTaskIds);
    return nativeThreadId !== null && scheduledWakeupsByNativeThread.has(nativeThreadId)
      ? [...tasks, CLAUDE_SCHEDULED_WAKEUP_TASK]
      : tasks;
  };
  const isClaudeMonitorTask = (input: {
    readonly nativeThreadId: string;
    readonly taskId: string;
    readonly toolUseId: string | undefined;
  }) =>
    Ref.modify(claudeMonitors, (current) => {
      if (current.tasks.has(input.taskId)) return [true, current] as const;
      if (input.toolUseId === undefined || !current.calls.has(input.toolUseId)) {
        return [false, current] as const;
      }
      const calls = new Set(current.calls);
      calls.delete(input.toolUseId);
      const tasks = new Map(current.tasks).set(input.taskId, {
        toolUseId: input.toolUseId,
        nativeThreadId: input.nativeThreadId,
      });
      return [true, { calls, tasks }] as const;
    });
  const endClaudeMonitorTasks = (
    ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
  ) =>
    Ref.modify(claudeMonitors, (current) => {
      const endedIds = [...current.tasks].filter(([taskId, task]) => ended(taskId, task));
      if (endedIds.length === 0) return [current.tasks, current] as const;
      const tasks = new Map(current.tasks);
      for (const [taskId] of endedIds) tasks.delete(taskId);
      return [tasks, { ...current, tasks }] as const;
    });
  const hasRunningClaudeMonitor = (nativeThreadId: string) =>
    Ref.get(claudeMonitors).pipe(
      Effect.map((current) =>
        [...current.tasks.values()].some((task) => task.nativeThreadId === nativeThreadId),
      ),
    );
  // The buffer's first wake is a Monitor event: its result, once known, is a task notification's.
  const isClaudeMonitorEventWake = (messages: ReadonlyArray<SDKMessage>) => {
    const startIndex = messages.findIndex(isClaudeTurnStartMessage);
    const start = messages[startIndex];
    if (start === undefined || !monitorEventWakeStarts.has(start)) return false;
    const result = messages
      .slice(startIndex + 1)
      .find((entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry));
    return result === undefined || isClaudeTaskNotificationOriginResult(result);
  };
  const claudeTaskOutcome = (status: "completed" | "failed" | "stopped") =>
    status === "completed" ? "completed" : status === "stopped" ? "cancelled" : "failed";
  // Reads the roster, so call it before the notification clears the task from it.
  const opaqueTaskWakeReport = Effect.fnUntraced(function* (
    nativeThreadId: string,
    message: Extract<SDKMessage, { readonly subtype: "task_notification" }>,
  ): Effect.fn.Return<BackgroundWorkReport> {
    const task =
      rosterForNativeThread(
        yield* Ref.get(pendingBackgroundTasksByNativeThread),
        nativeThreadId,
      ).get(message.task_id) ?? (yield* Ref.get(lastKnownOpaqueTasks)).get(message.task_id);
    yield* Ref.update(lastKnownOpaqueTasks, (current) => {
      if (!current.has(message.task_id)) return current;
      const updated = new Map(current);
      updated.delete(message.task_id);
      return updated;
    });
    const outcome = claudeTaskOutcome(message.status);
    const label = task?.description;
    switch (task?.kind) {
      case "subagent":
        return { kind: "subagent", label, outcome, childThreadId: task.childThreadId };
      case "monitor":
      case "background_task":
        return { kind: task.kind, label, outcome };
      case "command":
      case undefined:
        return { kind: "command", label, outcome };
    }
  });

  const rosterForNativeThread = (
    all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
    nativeThreadId: string,
  ): Map<string, OrchestrationV2PendingBackgroundTask> =>
    all.get(nativeThreadId) ?? new Map<string, OrchestrationV2PendingBackgroundTask>();

  const hasPendingBackgroundTaskOnNativeThread = (nativeThreadId: string, taskId: string) =>
    Ref.get(pendingBackgroundTasksByNativeThread).pipe(
      Effect.map((all) => rosterForNativeThread(all, nativeThreadId).has(taskId)),
    );

  const taskIdSetForNativeThread = (
    all: ReadonlyMap<string, Set<string>>,
    nativeThreadId: string,
  ): Set<string> => all.get(nativeThreadId) ?? new Set<string>();

  const addTaskIdsToNativeThreadSet = (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
    taskIds: ReadonlyArray<string>,
  ) =>
    Ref.update(ref, (current) => {
      if (taskIds.length === 0) {
        return current;
      }
      const next = new Set(taskIdSetForNativeThread(current, nativeThreadId));
      let changed = false;
      for (const taskId of taskIds) {
        if (!next.has(taskId)) {
          next.add(taskId);
          changed = true;
        }
      }
      return changed ? new Map(current).set(nativeThreadId, next) : current;
    });

  const clearTaskIdFromNativeThreadSet = (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
    taskId: string,
  ) =>
    Ref.update(ref, (current) => {
      const existing = taskIdSetForNativeThread(current, nativeThreadId);
      if (!existing.has(taskId)) {
        return current;
      }
      const next = new Set(existing);
      next.delete(taskId);
      const updated = new Map(current);
      if (next.size === 0) {
        updated.delete(nativeThreadId);
      } else {
        updated.set(nativeThreadId, next);
      }
      return updated;
    });

  const clearNativeThreadTaskIdSet = (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
  ) =>
    Ref.update(ref, (current) => {
      if (!current.has(nativeThreadId)) {
        return current;
      }
      const updated = new Map(current);
      updated.delete(nativeThreadId);
      return updated;
    });

  const isWakeEligibleOpaqueBackgroundTaskOnNativeThread = (
    nativeThreadId: string,
    taskId: string,
  ) =>
    Ref.get(wakeEligibleBackgroundTasksByNativeThread).pipe(
      Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
    );

  const hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread = (
    nativeThreadId: string,
    taskId: string,
  ) =>
    Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread).pipe(
      Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
    );

  const isKnownOpaqueBackgroundTaskOnNativeThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
      if (yield* hasPendingBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
        return true;
      }
      if (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
        return true;
      }
      return yield* hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread(nativeThreadId, taskId);
    });

  const markWakeEligibleOpaqueBackgroundTasks = (
    nativeThreadId: string,
    taskIds: ReadonlyArray<string>,
  ) =>
    addTaskIdsToNativeThreadSet(wakeEligibleBackgroundTasksByNativeThread, nativeThreadId, taskIds);

  const consumeWakeEligibilityForBufferedNotification =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
      yield* clearTaskIdFromNativeThreadSet(
        wakeEligibleBackgroundTasksByNativeThread,
        nativeThreadId,
        taskId,
      );
      yield* addTaskIdsToNativeThreadSet(
        opaqueBackgroundTaskReplayTombstonesByNativeThread,
        nativeThreadId,
        [taskId],
      );
    });

  const clearOpaqueBackgroundTaskReplayTombstone = (nativeThreadId: string, taskId: string) =>
    clearTaskIdFromNativeThreadSet(
      opaqueBackgroundTaskReplayTombstonesByNativeThread,
      nativeThreadId,
      taskId,
    );

  // Untraced with roster emission: this runs for each streamed roster update.
  const owedWakeTasksForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
    const previous = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    const roster = rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      nativeThreadId,
    );
    const tasks: OrchestrationV2PendingBackgroundTask[] = [];
    for (const task of previous?.pendingBackgroundTasks ?? []) {
      if (
        !roster.has(task.taskId) &&
        (yield* isKnownOpaqueBackgroundTaskOnNativeThread(nativeThreadId, task.taskId))
      )
        tasks.push(task);
    }
    return tasks;
  });

  const emitProviderThreadRoster = Effect.fnUntraced(function* (input: {
    readonly nativeThreadId: string;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly status?: OrchestrationV2ProviderThread["status"];
  }) {
    const roster = rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      input.nativeThreadId,
    );
    const awaitedTaskIds = taskIdSetForNativeThread(
      yield* Ref.get(awaitedBackgroundTasksByNativeThread),
      input.nativeThreadId,
    );
    const owedWakeTasks = yield* owedWakeTasksForNativeThread(input.nativeThreadId);
    const now = yield* DateTime.now;
    const providerThread: OrchestrationV2ProviderThread = {
      ...input.providerThread,
      providerSessionId: session.id,
      ...(input.status === undefined ? {} : { status: input.status }),
      pendingBackgroundTasks: [
        ...publishedPendingBackgroundTasks(input.nativeThreadId, roster, awaitedTaskIds),
        ...owedWakeTasks,
      ],
      ...(goalsByNativeThread.has(input.nativeThreadId)
        ? { goal: goalsByNativeThread.get(input.nativeThreadId) ?? null }
        : {}),
      updatedAt: now,
    };
    yield* rememberProviderThread(providerThread);
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver: CLAUDE_PROVIDER,
      providerThread,
      pendingBackgroundWork: owedWakeTasks.length > 0,
    });
  });

  const trackClaudeGoal = Effect.fnUntraced(function* (input: {
    readonly nativeThreadId: string;
    readonly context: ActiveClaudeTurnContext;
    readonly message: SDKMessage;
  }) {
    const current = goalsByNativeThread.get(input.nativeThreadId) ?? null;
    if (
      current?.status === "active" &&
      input.message.type === "assistant" &&
      input.message.parent_tool_use_id === null &&
      input.message.message.model !== "<synthetic>"
    ) {
      goalCheckedTurns.add(input.context.providerTurnId);
    }
    const next = nextClaudeGoal(current, input.message);
    if (next === undefined || providerGoalsEqual(current, next)) return;
    goalsByNativeThread.set(input.nativeThreadId, next);
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
      input.nativeThreadId,
    );
    if (providerThread === undefined) return;
    const updated = { ...providerThread, goal: next, updatedAt: yield* DateTime.now };
    yield* rememberProviderThread(updated);
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver: CLAUDE_PROVIDER,
      providerThread: updated,
    });
  });

  const rememberOpaqueTasks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
    tasks.length === 0
      ? Effect.void
      : Ref.update(lastKnownOpaqueTasks, (current) => {
          const updated = new Map(current);
          for (const task of tasks) updated.set(task.taskId, task);
          for (const oldest of updated.keys()) {
            if (updated.size <= 64) break;
            updated.delete(oldest);
          }
          return updated;
        });

  const replacePendingBackgroundTasks =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      nativeThreadId: string,
      tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
    ) {
      yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
        const updated = new Map(current);
        if (tasks.length === 0) {
          updated.delete(nativeThreadId);
        } else {
          updated.set(
            nativeThreadId,
            new Map(
              tasks.map((task) => {
                const previous = current.get(nativeThreadId)?.get(task.taskId);
                return [task.taskId, { ...previous, ...task }] as const;
              }),
            ),
          );
        }
        return updated;
      });
      yield* rememberOpaqueTasks(tasks);
      if (tasks.length > 0) {
        yield* markWakeEligibleOpaqueBackgroundTasks(
          nativeThreadId,
          tasks.map((task) => task.taskId),
        );
      }
      const listed = new Set(tasks.map((task) => task.taskId));
      yield* Ref.update(awaitedBackgroundTasksByNativeThread, (current) => {
        const awaited = current.get(nativeThreadId);
        if (awaited === undefined) return current;
        const kept = new Set([...awaited].filter((taskId) => listed.has(taskId)));
        if (kept.size === awaited.size) return current;
        const updated = new Map(current);
        if (kept.size === 0) updated.delete(nativeThreadId);
        else updated.set(nativeThreadId, kept);
        return updated;
      });
    });

  const upsertPendingBackgroundTask =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      nativeThreadId: string,
      task: OrchestrationV2PendingBackgroundTask,
    ) {
      const startedMonitor = yield* Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
        const roster = new Map(rosterForNativeThread(current, nativeThreadId));
        const startedMonitor =
          task.kind === "monitor" && roster.get(task.taskId)?.kind !== "monitor";
        roster.set(task.taskId, task);
        return [startedMonitor, new Map(current).set(nativeThreadId, roster)] as const;
      });
      if (startedMonitor) {
        yield* addTaskIdsToNativeThreadSet(awaitedBackgroundTasksByNativeThread, nativeThreadId, [
          task.taskId,
        ]);
      }
      yield* rememberOpaqueTasks([task]);
      yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [task.taskId]);
    });

  const clearPendingBackgroundTask = (nativeThreadId: string, taskId: string) =>
    Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
      const roster = rosterForNativeThread(current, nativeThreadId);
      if (!roster.has(taskId)) {
        return [false, current] as const;
      }
      const nextRoster = new Map(roster);
      nextRoster.delete(taskId);
      const updated = new Map(current);
      if (nextRoster.size === 0) {
        updated.delete(nativeThreadId);
      } else {
        updated.set(nativeThreadId, nextRoster);
      }
      return [true, updated] as const;
    }).pipe(
      Effect.tap(() =>
        clearTaskIdFromNativeThreadSet(
          awaitedBackgroundTasksByNativeThread,
          nativeThreadId,
          taskId,
        ),
      ),
    );

  const clearPendingBackgroundTasksForNativeThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string) {
      yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
        if (!current.has(nativeThreadId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeThreadId);
        return updated;
      });
      yield* clearNativeThreadTaskIdSet(awaitedBackgroundTasksByNativeThread, nativeThreadId);
      yield* endClaudeMonitorTasks((_taskId, task) => task.nativeThreadId === nativeThreadId);
    });

  const forgetAbsorbedWake = (nativeThreadId: string) =>
    Ref.update(absorbedWakes, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const updated = new Set(current);
      updated.delete(nativeThreadId);
      return updated;
    });

  const clearWakeStateForNativeThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeThreadId: string) {
      yield* clearWakeReports(nativeThreadId);
      yield* Ref.update(wakeBuffers, (current) => {
        if (!current.has(nativeThreadId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeThreadId);
        return updated;
      });
      yield* Ref.update(requestedContinuations, (current) => {
        if (!current.has(nativeThreadId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeThreadId);
        return updated;
      });
      yield* forgetAbsorbedWake(nativeThreadId);
    });

  const releaseContinuationLatch = (nativeThreadId: string) =>
    Ref.update(requestedContinuations, (current) => {
      if (!current.has(nativeThreadId)) return current;
      const updated = new Map(current);
      updated.delete(nativeThreadId);
      return updated;
    });

  // Claude runs one root turn at a time, so a user turn's result also ends a wake turn it
  // folded in. The continuation replays that wake's buffered frames but gets no result of its own.
  const markAbsorbedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
    const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
    if (latch !== undefined && latch.retired !== null) {
      yield* releaseContinuationLatch(nativeThreadId);
      return;
    }
    const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
    const lastResult = messages.findLastIndex((entry) => entry.type === "result");
    if (!messages.slice(lastResult + 1).some(isClaudeRootTurnFrame)) return;
    yield* Ref.update(absorbedWakes, (current) => new Set(current).add(nativeThreadId));
    if (latch !== undefined && latch.end === undefined) {
      yield* Ref.update(requestedContinuations, (current) =>
        new Map(current).set(nativeThreadId, {
          ...latch,
          end: messages.findLast(isClaudeRootTurnFrame),
        }),
      );
    }
  });

  // The SDK emits no initial roster; reset roster and wake eligibility when opening a live query.
  const resetBackgroundTaskStateForNativeThreadProcess = Effect.fnUntraced(function* (
    nativeThreadId: string,
    options?: {
      readonly status?: OrchestrationV2ProviderThread["status"];
      /** The process exited on its own, taking work whose outcome had not reached the agent. */
      readonly exitedUnexpectedly?: boolean;
    },
  ) {
    const roster = rosterForNativeThread(
      yield* Ref.get(pendingBackgroundTasksByNativeThread),
      nativeThreadId,
    );
    const hadRoster = roster.size > 0;
    const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    const hadPersistedRoster = (remembered?.pendingBackgroundTasks?.length ?? 0) > 0;
    const priorOpaqueTombstones = taskIdSetForNativeThread(
      yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
      nativeThreadId,
    );
    const bufferedTaskNotificationIds = new Set<string>();
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
    if (buffered !== undefined) {
      for (const message of buffered.messages) {
        if (message.type === "system" && message.subtype === "task_notification") {
          bufferedTaskNotificationIds.add(message.task_id);
        }
      }
    }
    const preservedOpaqueTombstones = [...priorOpaqueTombstones].filter((taskId) =>
      bufferedTaskNotificationIds.has(taskId),
    );
    // Idle outcomes reach Claude only through a wake; a requested one still delivers its buffer.
    const wakeRequested = (yield* Ref.get(requestedContinuations)).has(nativeThreadId);
    const lostBackgroundTasks =
      options?.exitedUnexpectedly === true
        ? [
            ...claudePendingBackgroundTasksFromRoster(
              roster,
              taskIdSetForNativeThread(
                yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                nativeThreadId,
              ),
            ),
            ...(yield* owedWakeTasksForNativeThread(nativeThreadId)),
          ].filter((task) => !(wakeRequested && bufferedTaskNotificationIds.has(task.taskId)))
        : [];
    scheduledWakeupsByNativeThread.delete(nativeThreadId);
    possibleEarlyWakeNativeThreads.delete(nativeThreadId);
    yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
    yield* clearNativeThreadTaskIdSet(wakeEligibleBackgroundTasksByNativeThread, nativeThreadId);
    yield* clearNativeThreadTaskIdSet(
      opaqueBackgroundTaskReplayTombstonesByNativeThread,
      nativeThreadId,
    );
    if (preservedOpaqueTombstones.length > 0) {
      yield* addTaskIdsToNativeThreadSet(
        opaqueBackgroundTaskReplayTombstonesByNativeThread,
        nativeThreadId,
        preservedOpaqueTombstones,
      );
    }
    if (remembered === undefined) {
      return;
    }
    if (lostBackgroundTasks.length > 0 && remembered.appThreadId !== null) {
      yield* emitProviderEvent({
        type: "background_work.lost",
        driver: CLAUDE_PROVIDER,
        threadId: remembered.appThreadId,
        providerThreadId: remembered.id,
        tasks: lostBackgroundTasks,
      });
    }
    if (!hadRoster && !hadPersistedRoster) {
      return;
    }
    const activeContext = yield* Ref.get(activeTurn);
    const status =
      options?.status ??
      (activeContext === null
        ? ("idle" as const)
        : remembered.status === "idle"
          ? ("active" as const)
          : remembered.status);
    yield* emitProviderThreadRoster({
      nativeThreadId,
      providerThread: remembered,
      status,
    });
  });

  const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    options?: { readonly forGoalCheck?: boolean },
  ) {
    if (
      rosterForNativeThread(
        yield* Ref.get(pendingBackgroundTasksByNativeThread),
        live.nativeThreadId,
      ).size > 0
    ) {
      return true;
    }
    const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
    for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
      if (
        subagent.task.status === "running" &&
        !live.subagentsFromEarlierProcesses.has(subagent) &&
        (options?.forGoalCheck !== true ||
          subagent.nativeTaskType === undefined ||
          CLAUDE_GOAL_DEFERRING_TASK_TYPES.has(subagent.nativeTaskType)) &&
        !buffered.some(
          (message) =>
            message.type === "system" &&
            message.subtype === "task_notification" &&
            message.task_id === taskId,
        )
      ) {
        return true;
      }
    }
    return false;
  });
  return {
    clearPendingBackgroundTasksForNativeThread,
    clearNativeThreadTaskIdSet,
    rosterForNativeThread,
    taskIdSetForNativeThread,
    owedWakeTasksForNativeThread,
    liveProcessRunsBackgroundWork,
    publishedPendingBackgroundTasks,
    claudeTaskOutcome,
    resetBackgroundTaskStateForNativeThreadProcess,
    isWakeEligibleOpaqueBackgroundTaskOnNativeThread,
    isNestedSubagentTask,
    releaseContinuationLatch,
    recordWakeReport,
    opaqueTaskWakeReport,
    forgetAbsorbedWake,
    hasRunningClaudeMonitor,
    consumeWakeEligibilityForBufferedNotification,
    isClaudeMonitorEventWake,
    takeWakeReports,
    clearPendingBackgroundTask,
    clearTaskIdFromNativeThreadSet,
    clearOpaqueBackgroundTaskReplayTombstone,
    endClaudeMonitorTasks,
    emitProviderThreadRoster,
    replacePendingBackgroundTasks,
    upsertPendingBackgroundTask,
    isClaudeMonitorTask,
    clearWakeStateForNativeThread,
    hasPendingBackgroundTaskOnNativeThread,
    isKnownOpaqueBackgroundTaskOnNativeThread,
    markAbsorbedWake,
    trackClaudeMonitorCalls,
    trackClaudeScheduledWakeup,
    trackClaudeGoal,
    clearWakeReports,
    startUserTurnForWakeReports,
    addTaskIdsToNativeThreadSet,
  } as const;
}

export type ClaudeBackgroundTasks = ReturnType<typeof makeClaudeBackgroundTasks>;
