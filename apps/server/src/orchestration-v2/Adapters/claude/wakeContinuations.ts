import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { backgroundWorkNotification } from "@prismux/provider-core/server/notification";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import {
  claudeSettledSubagentToolUseIds,
  parentToolUseIdFromSdkMessage,
  claudeWakeBufferDetail,
} from "./nativeTools.ts";
import { isClaudeEmptyTaskNotificationSuccess } from "./promptLifecycle.ts";
import {
  isClaudeNonSubagentTask,
  isClaudeTurnStartMessage,
  isClaudeRootTurnFrame,
} from "./taskMessages.ts";

export function makeClaudeWakeContinuations(
  { continuationRequests }: ClaudeAdapterEnvironment,
  {
    wakeBuffers,
    sessionSubagentsByTaskId,
    requestedContinuations,
    bufferedResultArrivals,
    possibleScheduledWakeStarts,
    monitorEventWakeStarts,
    lastTurnRouteByNativeThread,
    input,
    wakeReportsByNativeThread,
    sdkMessageLock,
    wakeEligibleBackgroundTasksByNativeThread,
    lastProviderThreadByNativeThread,
  }: ClaudeSessionState,
  {
    isWakeEligibleOpaqueBackgroundTaskOnNativeThread,
    isNestedSubagentTask,
    releaseContinuationLatch,
    recordWakeReport,
    opaqueTaskWakeReport,
    claudeTaskOutcome,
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
  }: ClaudeBackgroundTasks,
) {
  const bufferWakeMessage = Effect.fnUntraced(function* (wakeInput: {
    readonly nativeThreadId: string;
    readonly message: SDKMessage;
  }) {
    const message = wakeInput.message;
    const isNotification = message.type === "system" && message.subtype === "task_notification";
    const isPendingTaskNotification =
      isNotification &&
      (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
        wakeInput.nativeThreadId,
        message.task_id,
      ));
    const bufferedMessages =
      (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.messages ?? [];
    const isNestedSubagentNotification =
      isNotification &&
      !isPendingTaskNotification &&
      (yield* isNestedSubagentTask(message.task_id));
    const isPendingSubagentNotification =
      isNotification &&
      !isPendingTaskNotification &&
      !isNestedSubagentNotification &&
      ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.status === "running" ||
        bufferedMessages.some(
          (entry) =>
            entry.type === "system" &&
            entry.subtype === "task_started" &&
            entry.task_id === message.task_id,
        ));
    // Idle-wake task_started must reach the continuation drain before child frames can find their owner.
    const isNewSubagentTaskStarted =
      message.type === "system" &&
      message.subtype === "task_started" &&
      !isClaudeNonSubagentTask(message);
    const isKnownSubagentTaskStarted =
      message.type === "system" &&
      message.subtype === "task_started" &&
      (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
    // A completed subagent that Claude resumes on its own (under its launch
    // call, unlike SendMessage) has no live run left to show it while the
    // root is idle; only a continuation does.
    let isResumedSubagentTaskStarted = false;
    if (
      isKnownSubagentTaskStarted &&
      message.type === "system" &&
      message.subtype === "task_started"
    ) {
      const now = yield* DateTime.now;
      isResumedSubagentTaskStarted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
        const registered = current.get(message.task_id);
        if (registered === undefined || registered.task.status === "running") {
          return [false, current] as const;
        }
        const { progress: _staleProgress, ...priorTask } = registered.task;
        return [
          registered.runToolUseId === message.tool_use_id,
          new Map(current).set(message.task_id, {
            ...registered,
            confirmedOutcome: undefined,
            ...(message.run_id === undefined
              ? {}
              : { resultNativeItemId: `task:${message.task_id}:result:${message.run_id}` }),
            resultItemOrdinal: null,
            task: {
              ...priorTask,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          }),
        ] as const;
      });
    }
    const isWakeTurnStart = isClaudeTurnStartMessage(message);
    const isWakeEvidence =
      isPendingTaskNotification ||
      isPendingSubagentNotification ||
      isNestedSubagentNotification ||
      isKnownSubagentTaskStarted ||
      isNewSubagentTaskStarted ||
      isWakeTurnStart ||
      message.type === "assistant" ||
      message.type === "user" ||
      message.type === "result" ||
      message.type === "rate_limit_event";
    if (!isWakeEvidence) {
      return;
    }
    const retired = (yield* Ref.get(requestedContinuations)).get(wakeInput.nativeThreadId)?.retired;
    if (retired === "unopened" && (isPendingTaskNotification || isPendingSubagentNotification)) {
      yield* releaseContinuationLatch(wakeInput.nativeThreadId);
    } else if (
      retired != null &&
      (isClaudeRootTurnFrame(message) ||
        message.type === "result" ||
        message.type === "rate_limit_event")
    ) {
      if (isClaudeEmptyTaskNotificationSuccess(message)) {
        yield* setRetiredLatch(wakeInput.nativeThreadId, "unopened");
      } else if (message.type === "result") {
        yield* releaseContinuationLatch(wakeInput.nativeThreadId);
        yield* offerBufferedWake(wakeInput.nativeThreadId);
      } else if (isClaudeRootTurnFrame(message)) {
        yield* setRetiredLatch(wakeInput.nativeThreadId, "opened");
        yield* dropSettledSubagents(
          wakeInput.nativeThreadId,
          claudeSettledSubagentToolUseIds([message]),
        );
      }
      return;
    }
    const notificationSummary =
      isNotification && typeof message.summary === "string" && message.summary.length > 0
        ? message.summary
        : null;
    if (isPendingTaskNotification) {
      yield* recordWakeReport(
        wakeInput.nativeThreadId,
        message.task_id,
        yield* opaqueTaskWakeReport(wakeInput.nativeThreadId, message),
      );
    } else if (isPendingSubagentNotification) {
      const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
      const started = bufferedMessages.find(
        (entry) =>
          entry.type === "system" &&
          entry.subtype === "task_started" &&
          entry.task_id === message.task_id,
      );
      yield* recordWakeReport(wakeInput.nativeThreadId, message.task_id, {
        kind: "subagent",
        label:
          registered?.task.title ??
          (started?.type === "system" && started.subtype === "task_started"
            ? started.description
            : undefined),
        outcome: claudeTaskOutcome(message.status),
        childThreadId: registered?.childThreadId,
      });
    }
    if (message.type === "result") {
      bufferedResultArrivals.set(message, yield* DateTime.now);
    }
    if (isClaudeRootTurnFrame(message)) {
      yield* forgetAbsorbedWake(wakeInput.nativeThreadId);
    }
    if (
      isWakeTurnStart &&
      !possibleScheduledWakeStarts.has(message) &&
      (yield* hasRunningClaudeMonitor(wakeInput.nativeThreadId))
    ) {
      monitorEventWakeStarts.add(message);
    }
    yield* Ref.update(wakeBuffers, (current) => {
      const existing = current.get(wakeInput.nativeThreadId);
      const updated = new Map(current);
      updated.set(wakeInput.nativeThreadId, {
        messages: [...(existing?.messages ?? []), message],
        detail: notificationSummary ?? existing?.detail ?? null,
      });
      return updated;
    });
    if (isPendingTaskNotification) {
      yield* consumeWakeEligibilityForBufferedNotification(
        wakeInput.nativeThreadId,
        message.task_id,
      );
    }
    if (message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message)) {
      yield* Ref.update(requestedContinuations, (current) => {
        const latch = current.get(wakeInput.nativeThreadId);
        if (latch === undefined || latch.end !== undefined) return current;
        return new Map(current).set(wakeInput.nativeThreadId, { ...latch, end: message });
      });
    }
    // Open continuations only after root init, user, assistant, or result frames prove a wake began.
    // Background child frames can stream while the root is idle.
    const buffered = (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId);
    const hasBufferedNotification =
      buffered?.messages.some(
        (entry) => entry.type === "system" && entry.subtype === "task_notification",
      ) ?? false;
    const isNativeOpaqueWakeFrame =
      hasBufferedNotification &&
      (message.type === "assistant" || message.type === "user") &&
      parentToolUseIdFromSdkMessage(message) === null;
    if (
      !isPendingSubagentNotification &&
      !isResumedSubagentTaskStarted &&
      !isNativeOpaqueWakeFrame &&
      !isWakeTurnStart &&
      message.type !== "result"
    ) {
      return;
    }
    yield* offerWakeContinuation(wakeInput.nativeThreadId);
  });

  const offerWakeContinuation = Effect.fnUntraced(function* (nativeThreadId: string) {
    const route = (yield* Ref.get(lastTurnRouteByNativeThread)).get(nativeThreadId);
    if (route === undefined) {
      yield* Effect.logWarning("orchestration-v2.claude-wake-turn-unroutable", {
        providerSessionId: input.providerSessionId,
        nativeThreadId,
      });
      return;
    }
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
    const token = Symbol(nativeThreadId);
    // A recorded report names finished work, which outranks Monitor progress.
    const monitorEvent =
      ((yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId)?.size ?? 0) === 0 &&
      isClaudeMonitorEventWake(buffered?.messages ?? []);
    const shouldOffer = yield* Ref.modify(requestedContinuations, (current) => {
      if (current.has(nativeThreadId)) {
        return [false, current] as const;
      }
      const updated = new Map(current);
      updated.set(nativeThreadId, {
        token,
        end: buffered?.messages.find(
          (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
        ),
        retired: null,
        monitorEvent,
      });
      return [true, updated] as const;
    });
    if (!shouldOffer) {
      return;
    }
    const reports = yield* takeWakeReports(nativeThreadId);
    const notification = backgroundWorkNotification(
      monitorEvent
        ? [{ kind: "monitor", outcome: "updated" }]
        : [...(reports?.values() ?? [])].map((entry) => entry.report),
    );
    yield* Effect.logInfo("orchestration-v2.claude-wake-turn-detected", {
      providerSessionId: input.providerSessionId,
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
    });
    // A process reset can clear and re-latch this thread; a stale request must not retire the newer wake.
    const retire = (): Effect.Effect<void> =>
      sdkMessageLock.withPermits(1)(retireOfferedWake(nativeThreadId, token));
    yield* continuationRequests.offer({
      threadId: route.threadId,
      providerThreadId: route.providerThreadId,
      driver: CLAUDE_PROVIDER,
      detail: buffered?.detail ?? null,
      ...(notification === null ? {} : { notification }),
      clearIfCurrent: retire,
      onRunEndedWithoutStarting: retire,
    });
  });

  // Drops what the unstarted continuation would have shown. Starts of subagents still running stay
  // because later child frames and notifications resolve their owner from them.
  const retireOfferedWake = Effect.fnUntraced(function* (nativeThreadId: string, token: symbol) {
    const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
    if (latch?.token !== token) return;
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
    const messages = buffered ?? [];
    const endIndex = latch.end === undefined ? messages.length - 1 : messages.indexOf(latch.end);
    const retired = messages.slice(0, endIndex + 1);
    const later = messages.slice(endIndex + 1);
    const retiredTaskIds = new Set(
      retired.flatMap((entry) =>
        entry.type === "system" && entry.subtype === "task_notification" ? [entry.task_id] : [],
      ),
    );
    const settledToolUseIds = claudeSettledSubagentToolUseIds(retired);
    const kept = [
      ...retired.filter(
        (entry) =>
          entry.type === "system" &&
          entry.subtype === "task_started" &&
          !retiredTaskIds.has(entry.task_id) &&
          (entry.tool_use_id === undefined || !settledToolUseIds.has(entry.tool_use_id)),
      ),
      ...later,
    ];
    if (!(yield* replaceWakeBuffer(nativeThreadId, buffered, kept, retiredTaskIds))) return;
    for (const taskId of retiredTaskIds) {
      yield* clearPendingBackgroundTask(nativeThreadId, taskId);
      yield* clearTaskIdFromNativeThreadSet(
        wakeEligibleBackgroundTasksByNativeThread,
        nativeThreadId,
        taskId,
      );
      yield* clearOpaqueBackgroundTaskReplayTombstone(nativeThreadId, taskId);
    }
    yield* endClaudeMonitorTasks((taskId) => retiredTaskIds.has(taskId));
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (providerThread !== undefined)
      yield* emitProviderThreadRoster({ nativeThreadId, providerThread });
    if (latch.end === undefined) {
      // A lifecycle result closes the root frames before it without opening the wake's turn.
      const sinceLifecycleResult = retired.slice(
        retired.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1,
      );
      yield* setRetiredLatch(
        nativeThreadId,
        sinceLifecycleResult.some(isClaudeRootTurnFrame) ? "opened" : "unopened",
      );
      return;
    }
    yield* releaseContinuationLatch(nativeThreadId);
    yield* forgetAbsorbedWake(nativeThreadId);
    yield* offerBufferedWake(nativeThreadId);
  });

  const setRetiredLatch = (nativeThreadId: string, retired: "unopened" | "opened") =>
    Ref.update(requestedContinuations, (current) => {
      const latch = current.get(nativeThreadId);
      return latch === undefined || latch.retired === retired
        ? current
        : new Map(current).set(nativeThreadId, { ...latch, retired });
    });

  // Compare-and-set: a process reset clears the buffer without the SDK message lock, and must not be undone.
  const replaceWakeBuffer = Effect.fnUntraced(function* (
    nativeThreadId: string,
    expected: ReadonlyArray<SDKMessage> | undefined,
    messages: ReadonlyArray<SDKMessage>,
    droppedTaskIds: ReadonlySet<string>,
  ) {
    const replaced = yield* Ref.modify(wakeBuffers, (current) => {
      if (current.get(nativeThreadId)?.messages !== expected) return [false, current] as const;
      const updated = new Map(current);
      if (messages.length === 0) updated.delete(nativeThreadId);
      else updated.set(nativeThreadId, { messages, detail: claudeWakeBufferDetail(messages) });
      return [true, updated] as const;
    });
    if (!replaced) return false;
    yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
      const threadReports = reports.get(nativeThreadId);
      if (threadReports === undefined) return { userTurns, reports };
      const remaining = new Map(
        [...threadReports].filter(([taskId]) => !droppedTaskIds.has(taskId)),
      );
      const updatedReports = new Map(reports);
      if (remaining.size === 0) updatedReports.delete(nativeThreadId);
      else updatedReports.set(nativeThreadId, remaining);
      return { userTurns, reports: updatedReports };
    });
    return true;
  });

  // A retired wake's dropped tool results still settle the subagents it kept for later frames.
  const dropSettledSubagents = Effect.fnUntraced(function* (
    nativeThreadId: string,
    settledToolUseIds: ReadonlySet<string>,
  ) {
    if (settledToolUseIds.size === 0) return;
    const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
    const messages = buffered ?? [];
    const settledTaskIds = new Set(
      messages.flatMap((entry) =>
        entry.type === "system" &&
        entry.subtype === "task_started" &&
        entry.tool_use_id !== undefined &&
        settledToolUseIds.has(entry.tool_use_id)
          ? [entry.task_id]
          : [],
      ),
    );
    const kept = messages.filter((entry) => {
      const parentToolUseId = parentToolUseIdFromSdkMessage(entry);
      return (
        (parentToolUseId === null || !settledToolUseIds.has(parentToolUseId)) &&
        !(entry.type === "system" && "task_id" in entry && settledTaskIds.has(entry.task_id))
      );
    });
    if (kept.length === messages.length) return;
    yield* replaceWakeBuffer(nativeThreadId, buffered, kept, settledTaskIds);
  });

  // After a retired wake releases its latch, a wake buffered behind it has had no offer of its own.
  const offerBufferedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
    const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
    if (yield* holdsBufferedWake(nativeThreadId, messages))
      yield* offerWakeContinuation(nativeThreadId);
  });

  const holdsBufferedWake = Effect.fnUntraced(function* (
    nativeThreadId: string,
    messages: ReadonlyArray<SDKMessage>,
  ) {
    const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId);
    // A lifecycle result ends no turn, and closes the root frames before it.
    return (
      messages
        .slice(messages.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1)
        .some(isClaudeRootTurnFrame) ||
      messages.some(
        (entry) =>
          (entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry)) ||
          (entry.type === "system" &&
            entry.subtype === "task_notification" &&
            reports?.get(entry.task_id)?.report.kind === "subagent"),
      )
    );
  });
  return { bufferWakeMessage, holdsBufferedWake, offerBufferedWake } as const;
}

export type ClaudeWakeContinuations = ReturnType<typeof makeClaudeWakeContinuations>;
