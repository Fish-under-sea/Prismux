import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeTaskRoster } from "./taskRoster.ts";

export function makeClaudeBackgroundControl(
  {
    scheduledWakeupsByNativeThread,
    pendingBackgroundTasksByNativeThread,
    sessionSubagentsByTaskId,
    wakeBuffers,
    queryContext,
    workflowStopRequestedAt,
    awaitedBackgroundTasksByNativeThread,
    activeTurn,
    sdkMessageLock,
    subagentStopOutcomes,
  }: ClaudeSessionState,
  {
    liveProcessRunsBackgroundWork,
    rosterForNativeThread,
    addTaskIdsToNativeThreadSet,
    clearTaskIdFromNativeThreadSet,
  }: ClaudeBackgroundTasks,
  { emitRosterUpdate }: ClaudeTaskRoster,
) {
  const hasPendingBackgroundWork: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["hasPendingBackgroundWork"]
  > = Effect.gen(function* () {
    // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
    if (scheduledWakeupsByNativeThread.size > 0) {
      return true;
    }
    for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
      if (roster.size > 0) {
        return true;
      }
    }
    for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
      if (subagent.task.status === "running") {
        return true;
      }
    }
    const buffers = yield* Ref.get(wakeBuffers);
    for (const entry of buffers.values()) {
      if (
        entry.messages.some(
          (message) =>
            message.type === "user" || message.type === "assistant" || message.type === "result",
        )
      ) {
        return true;
      }
    }
    return false;
  });

  // Untraced: the run's event stream calls this once per provider event.
  const hasPendingBackgroundWorkForThread: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["hasPendingBackgroundWorkForThread"]
  > = Effect.fnUntraced(function* (providerThread, options) {
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (nativeThreadId === undefined || nativeThreadId === null) {
      return false;
    }
    if (options?.includeSubagents) {
      const live = yield* Ref.get(queryContext);
      if (
        live?.nativeThreadId === nativeThreadId &&
        !live.stopping &&
        (yield* liveProcessRunsBackgroundWork(live))
      )
        return true;
    }
    return (
      rosterForNativeThread(yield* Ref.get(pendingBackgroundTasksByNativeThread), nativeThreadId)
        .size > 0
    );
  });

  const stopTask: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["stopTask"]> =
    Effect.fn("ClaudeAdapterV2.stopTask")(function* ({ providerThread, taskId }) {
      const liveQuery = yield* Ref.get(queryContext);
      const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
      if (
        liveQuery === null ||
        liveQuery.stopping ||
        liveQuery.nativeThreadId !== providerThread.nativeThreadRef?.nativeId ||
        task === undefined ||
        task.task.threadId !== providerThread.appThreadId ||
        task.task.workflow === undefined ||
        task.task.status !== "running" ||
        liveQuery.subagentsFromEarlierProcesses.has(task)
      ) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: "No running workflow task belongs to this provider thread",
        });
      }
      workflowStopRequestedAt.set(taskId, DateTime.toEpochMillis(yield* DateTime.now));
      yield* liveQuery.query.stopTask(taskId).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "Workflow stop request failed",
              cause,
            }),
        ),
        Effect.onError(() => Effect.sync(() => workflowStopRequestedAt.delete(taskId))),
      );
    });

  const awaitBackgroundTasks: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["awaitBackgroundTasks"]
  > = Effect.fn("ClaudeAdapterV2.awaitBackgroundTasks")(
    function* ({ providerThread, taskIds, awaited }) {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId == null) return { matched: [] };
      const roster = rosterForNativeThread(
        yield* Ref.get(pendingBackgroundTasksByNativeThread),
        nativeThreadId,
      );
      const matched = [...new Set(taskIds)].filter((taskId) => roster.has(taskId));
      if (matched.length === 0) return { matched };
      if (awaited) {
        yield* addTaskIdsToNativeThreadSet(
          awaitedBackgroundTasksByNativeThread,
          nativeThreadId,
          matched,
        );
      } else {
        for (const taskId of matched) {
          yield* clearTaskIdFromNativeThreadSet(
            awaitedBackgroundTasksByNativeThread,
            nativeThreadId,
            taskId,
          );
        }
      }
      const active = yield* Ref.get(activeTurn);
      yield* emitRosterUpdate(
        nativeThreadId,
        active?.nativeThreadId === nativeThreadId ? active : null,
      );
      return { matched };
    },
    (effect) => sdkMessageLock.withPermits(1)(effect),
  );

  const stopSubagent: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["stopSubagent"]> =
    Effect.fn("ClaudeAdapterV2.stopSubagent")(function* (input) {
      const existing = yield* Ref.get(queryContext);
      const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
      const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
      if (subagent?.task.threadId !== input.providerThread.appThreadId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: "Claude subagent has no known owning task to confirm its outcome.",
        });
      }
      if (
        input.requestedAt !== undefined &&
        subagent.task.startedAt !== null &&
        DateTime.toEpochMillis(subagent.task.startedAt) > DateTime.toEpochMillis(input.requestedAt)
      )
        return;
      const confirmed = subagent.confirmedOutcome;
      if (confirmed !== undefined) return confirmed;
      if (
        existing === null ||
        existing.nativeThreadId !== nativeThreadId ||
        existing.subagentsFromEarlierProcesses.has(subagent)
      ) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: "Claude subagent has no live owning query with task stopping support.",
        });
      }
      const outcome =
        subagentStopOutcomes.get(input.nativeTaskId) ??
        (yield* Deferred.make<ProviderAdapter.ProviderAdapterV2SubagentOutcome>());
      subagentStopOutcomes.set(input.nativeTaskId, outcome);
      const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
      if (
        recorded?.task.startedAt === subagent.task.startedAt &&
        recorded.confirmedOutcome !== undefined
      ) {
        if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
          subagentStopOutcomes.delete(input.nativeTaskId);
        return recorded.confirmedOutcome;
      }
      const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
        Effect.andThen(Deferred.await(outcome)),
        Effect.timeout("2 seconds"),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "Claude subagent Stop was not confirmed by a native outcome.",
              cause,
            }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
              subagentStopOutcomes.delete(input.nativeTaskId);
          }),
        ),
      );
      const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
      return current?.task.startedAt === subagent.task.startedAt ? confirmedOutcome : undefined;
    });
  return {
    hasPendingBackgroundWork,
    hasPendingBackgroundWorkForThread,
    stopTask,
    awaitBackgroundTasks,
    stopSubagent,
  } as const;
}

export type ClaudeBackgroundControl = ReturnType<typeof makeClaudeBackgroundControl>;
