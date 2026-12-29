import {
  type ThreadId,
  type RunId,
  type OrchestrationV2Run,
  CommandId,
  type OrchestrationV2StoredEvent,
  isOrchestrationV2WorkActive,
} from "@prismux/core-contracts";
import * as KeyedLock from "@prismux/core-shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@prismux/core-shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings } from "@prismux/core-shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Stream from "effect/Stream";
import { isNativeMaintenanceCommand } from "../../CommandPolicy.ts";
import type { CommandEvents } from "./commandEvents.ts";
import type { CommandReads } from "./commandReads.ts";
import type { CommandReceipts } from "./commandReceipts.ts";
import type { CompletionDelivery } from "./delegation/completionDelivery.ts";
import { parentTaskSyncRetry, delegatedTaskTerminalStatus } from "./delegation/delegateState.ts";
import type { DelegateFinalization } from "./delegation/finalization.ts";
import type { ProviderAccess } from "./providerAccess.ts";
import type { QueueRecovery } from "./runs/queueRecovery.ts";
import type { QueueStart } from "./runs/queueStart.ts";

/** 从同一事件序号启动订阅。相同线程串行处理，独立线程的结束事件可以并行推进。 */
export const startRunReactions = Effect.fnUntraced(function* ({
  reads,
  writes,
  providers,
  delivery,
  queueRecovery,
  queueStart,
  receipts,
  finalization,
}: {
  readonly reads: CommandReads;
  readonly writes: CommandEvents;
  readonly providers: ProviderAccess;
  readonly delivery: CompletionDelivery;
  readonly queueRecovery: QueueRecovery;
  readonly queueStart: QueueStart;
  readonly receipts: CommandReceipts;
  readonly finalization: DelegateFinalization;
}) {
  const { appOwnedSubagentParentThreadId, threadDispatch, projectionStore } = reads;
  const { eventSink } = writes;
  const { serverSettings } = providers;
  const { offerChildTaskDeliveries } = delivery;
  const { retryContinuationStart, releaseUnattendedHolds } = queueRecovery;
  const { startNextQueuedRun } = queueStart;
  const { dispatchWithReceiptEffect, requeueUnreadSteers } = receipts;
  const { finalizeAppOwnedSubagent, finalizeDelegatedCompletionDelivery } = finalization;

  const parentTaskSyncRetries = yield* FiberSet.make();

  const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
    if (parentThreadId === undefined) return;
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* threadDispatch.withLock(
      parentThreadId,
      // 上次尝试可能已提交结果，却在发出唤醒前失败。
      options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize,
    );
  });

  // 重启前只有这些事件处理器能将子线程进展通知父线程，遗漏一次就可能使任务一直处于运行状态。
  const updateDelegatedParentTask = Effect.fn("Orchestrator.updateDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) {
    const context = {
      threadId: childThreadId,
      ...(syncRunId === undefined ? {} : { runId: syncRunId }),
    };
    yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Retrying a delegated task update for its parent", {
              ...context,
              cause,
            }).pipe(
              Effect.andThen(
                syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }).pipe(
                  Effect.retry({ schedule: parentTaskSyncRetry }),
                  Effect.delay("1 second"),
                  Effect.catchCause((retryCause) =>
                    Cause.hasInterrupts(retryCause)
                      ? Effect.interrupt
                      : Effect.logWarning("Failed to update a delegated task for its parent", {
                          ...context,
                          cause: retryCause,
                        }),
                  ),
                  FiberSet.run(parentTaskSyncRetries),
                ),
              ),
            ),
      ),
    );
  });

  const MAX_TRACKED_AUTO_TITLE_RUN_IDS = 2_000;

  const autoTitleRegeneratedRunIds = new Set<RunId>();

  const trackAutoTitleRegeneratedRunId = (runId: RunId) => {
    autoTitleRegeneratedRunIds.add(runId);
    if (autoTitleRegeneratedRunIds.size > MAX_TRACKED_AUTO_TITLE_RUN_IDS) {
      const oldest = autoTitleRegeneratedRunIds.values().next().value;
      if (oldest !== undefined) autoTitleRegeneratedRunIds.delete(oldest);
    }
  };

  /** 普通代理轮次完成后异步安排去重的标题生成。跳过子代理、维护轮次以及用户已手动重命名的线程。 */
  const scheduleAutoThreadTitleRegeneration = Effect.fn(
    "Orchestrator.scheduleAutoThreadTitleRegeneration",
  )(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    if (run.status !== "completed" || run.delegatedTaskId !== undefined) return;
    if (autoTitleRegeneratedRunIds.has(run.id)) return;
    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
      messageRoles: ["user", "assistant"],
    });
    const { thread } = projection;
    if (thread.deletedAt !== null || thread.archivedAt !== null) return;
    if (thread.lineage.relationshipToParent === "subagent") return;
    // 用户主动重命名后，禁止自动生成或覆盖标题。
    if (thread.titleRenamed === true) return;
    // 已有标题生成请求在处理时不再重复提交。
    if (thread.titleRegeneration !== null && thread.titleRegeneration !== undefined) return;
    const effectiveSettings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      thread.projectId,
    ).settings;
    // 随对话自动刷新标题开关关闭时：仅首次消息生成一次标题，不再在对话结束后自动重写。
    if (effectiveSettings.threadTitleAutoRefreshEnabled !== true) return;
    const userMessage = projection.messages.find((message) => message.id === run.userMessageId);
    if (
      userMessage === undefined ||
      isNativeMaintenanceCommand(userMessage) ||
      userMessage.idleCompaction !== undefined ||
      userMessage.delegatedCompletion !== undefined ||
      userMessage.notification !== undefined
    ) {
      return;
    }
    const hasCompletedAssistantReply = projection.messages.some(
      (message) =>
        message.role === "assistant" &&
        !message.streaming &&
        message.runId === run.id &&
        message.text.trim().length > 0,
    );
    if (!hasCompletedAssistantReply) return;
    // 统计已完成正常对话轮次：第 1 轮因发消息时已触发 initial 标题生成，绝不在首轮结束时双调；
    // 之后严格按配置的刷新间隔（默认每 3 轮，范围 1–20 轮）触发自动刷新。
    const completedNormalTurns = projection.runs.filter((candidate) => {
      if (
        candidate.ordinal > run.ordinal ||
        candidate.status !== "completed" ||
        candidate.delegatedTaskId !== undefined
      ) {
        return false;
      }
      const candidateUser = projection.messages.find((msg) => msg.id === candidate.userMessageId);
      if (
        candidateUser === undefined ||
        isNativeMaintenanceCommand(candidateUser) ||
        candidateUser.idleCompaction !== undefined ||
        candidateUser.delegatedCompletion !== undefined ||
        candidateUser.notification !== undefined
      ) {
        return false;
      }
      return projection.messages.some(
        (msg) =>
          msg.role === "assistant" &&
          !msg.streaming &&
          msg.runId === candidate.id &&
          msg.text.trim().length > 0,
      );
    }).length;
    const refreshInterval = Math.max(
      1,
      Math.min(20, Math.floor(effectiveSettings.threadTitleAutoRefreshIntervalTurns)),
    );
    if (
      completedNormalTurns < Math.max(2, refreshInterval) ||
      completedNormalTurns % refreshInterval !== 0
    ) {
      return;
    }
    // 若还有排队或运行中的轮次，等待它完成后再生成标题，合并密集触发。
    const hasQueuedOrActiveRun = projection.runs.some(
      (candidate) =>
        candidate.id !== run.id &&
        (candidate.status === "queued" ||
          candidate.status === "preparing" ||
          candidate.status === "starting" ||
          candidate.status === "running"),
    );
    if (hasQueuedOrActiveRun) return;

    trackAutoTitleRegeneratedRunId(run.id);
    yield* dispatchWithReceiptEffect({
      type: "thread.metadata.update",
      commandId: CommandId.make(`command:auto-title-regenerate:${run.id}`),
      threadId,
      regenerateTitle: true,
    });
  });

  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // 父子锁依次获取，禁止嵌套。委派持有父锁时会写入子事件，在子锁内请求父锁会颠倒顺序。
      // 按键分配的信号量不可重入，也不会检测死锁。
      if (delegatedTaskTerminalStatus(run.status) !== null) {
        // 通知父线程失败前先检查续跑，仍待续跑的任务应保持开放。
        if (run.status === "failed" && run.restartContinuationOfRunId !== undefined) {
          yield* threadDispatch.withLock(threadId, retryContinuationStart(threadId, run.id)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to schedule a restart continuation retry", {
                    threadId,
                    runId: run.id,
                    cause,
                  }),
            ),
          );
        }
        yield* threadDispatch
          .withLock(threadId, finalizeDelegatedCompletionDelivery(threadId, run.id))
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to settle a delegated completion delivery", {
                    threadId,
                    runId: run.id,
                    cause,
                  }),
            ),
          );
        yield* threadDispatch
          .withLock(
            threadId,
            (run.status === "completed"
              ? releaseUnattendedHolds(threadId, run.id)
              : Effect.void
            ).pipe(
              Effect.andThen(
                requeueUnreadSteers(threadId, [run.id]).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterrupts(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                ),
              ),
              Effect.andThen(
                startNextQueuedRun(threadId, {
                  endedRunId: run.id,
                  ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                }),
              ),
              Effect.andThen(
                run.status === "completed"
                  ? scheduleAutoThreadTitleRegeneration(threadId, run).pipe(
                      Effect.catchCause((cause) =>
                        Cause.hasInterrupts(cause)
                          ? Effect.interrupt
                          : Effect.logWarning(
                              "Failed to schedule automatic thread title regeneration",
                              {
                                threadId,
                                runId: run.id,
                                cause,
                              },
                            ),
                      ),
                    )
                  : Effect.void,
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
      }
      yield* updateDelegatedParentTask(threadId, run.id);
    },
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to react to V2 run update", {
                threadId: stored.event.threadId,
                sequence: stored.sequence,
                cause,
              }),
        ),
      ),
  );

  // 同一线程按事件顺序执行响应。等待某个线程的锁不得阻塞其他线程。
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // 历史终态已写入投影。重新回放会使启动时的队列晋升耗时随数据库增长。
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);

  // 在缓冲前筛选运行更新，避免队列晋升受阻时滞留无关工具输出。
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (!String(stored.commandId).startsWith("command:runtime-reconcile:") ||
            (stored.event.payload.delegatedTaskId !== undefined &&
              stored.event.payload.status === "queued" &&
              stored.event.payload.queueHeld === true)) &&
          ((stored.event.payload.delegatedTaskId !== undefined &&
            (stored.event.payload.status === "queued" ||
              stored.event.payload.status === "starting" ||
              stored.event.payload.status === "waiting")) ||
            stored.event.payload.status === "completed" ||
            stored.event.payload.status === "interrupted" ||
            stored.event.payload.status === "failed" ||
            stored.event.payload.status === "cancelled" ||
            stored.event.payload.status === "rolled_back"),
      ),
      Stream.runForEach((stored) =>
        threadReactions.run(stored.event.threadId, handleRunUpdate(stored)),
      ),
      Effect.forkScoped,
    );

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running",
      ),
      Stream.runForEach(
        Effect.fn("Orchestrator.deliverDeferredSteers")(
          function* (stored) {
            if (stored.event.type !== "provider-turn.updated") return;
            const threadId = stored.event.threadId;
            const turn = stored.event.payload;
            const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued", "running"],
            });
            const run = projection.runs.find(
              (candidate) =>
                candidate.activeAttemptId === turn.runAttemptId && candidate.status === "running",
            );
            if (run === undefined) return;
            const pending = projection.runs
              .filter(
                (queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id,
              )
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              );
            for (const queued of pending) {
              yield* dispatchWithReceiptEffect({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(
                  `command:deferred-steer:${queued.id}:${run.id}:${turn.runAttemptId}`,
                ),
                threadId,
                queuedRunId: queued.id,
                targetRunId: run.id,
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Failed to deliver a deferred steer", {
                        threadId,
                        runId: queued.id,
                        cause,
                      }),
                ),
              );
            }
          },
          (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Failed to deliver deferred steering", { cause }),
          ),
          (effect, stored) => threadReactions.run(stored.event.threadId, effect),
        ),
      ),
      Effect.forkScoped,
    );

  // 子线程的运行结束时，若后台任务或下级子代理仍活跃，结果尚未就绪。
  // 后续工作结束后不会再有运行更新，改由这些事件触发结算。阻塞过任务的条目离开列表时也要处理，
  // 因为它可能属于某次续跑。
  const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();

  const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
    const { event } = stored;
    if (event.type === "subagent.updated")
      return !isOrchestrationV2WorkActive(event.payload.status);
    if (event.type !== "provider-thread.updated") return false;
    const holding = new Set(
      (event.payload.pendingBackgroundTasks ?? [])
        .filter((task) => backgroundWorkHoldsCompletion([task]))
        .map((task) => task.taskId),
    );
    const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
    if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
    else holdingTaskIdsByProviderThread.delete(event.payload.id);
    return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
  };

  yield* Stream.merge(
    eventSink.stream({
      afterSequence: terminalEventsAfterSequence,
      eventType: "provider-thread.updated",
    }),
    eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType: "subagent.updated" }),
  ).pipe(
    Stream.filter(settlesChildWork),
    Stream.runForEach((stored) =>
      threadReactions.run(stored.event.threadId, updateDelegatedParentTask(stored.event.threadId)),
    ),
    Effect.forkScoped,
  );
});
