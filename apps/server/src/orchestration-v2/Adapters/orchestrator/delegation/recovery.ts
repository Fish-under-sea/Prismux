import {
  type ThreadId,
  type NodeId,
  type RunId,
  isOrchestrationV2WorkActive,
} from "@prismux/core-contracts";
import { delegatedTaskProgress } from "@prismux/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  delegatedTaskRuns,
  delegatedTaskResultRun,
  delegatedTaskAwaitsWork,
  runOutcome,
} from "../../../RestartBackgroundNote.ts";
import { commandThreadId, type CommandReads } from "../commandReads.ts";
import type { CommandReceipts } from "../commandReceipts.ts";
import {
  OrchestratorProjectionError,
  type OrchestratorV2Shape,
  mapDispatchError,
} from "../contracts.ts";
import { isLiveRun } from "../runs/runState.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";
import { delegatedTaskTerminalStatus } from "./delegateState.ts";
import type { DelegateTimers } from "./delegateTimers.ts";
import type { DelegateFinalization } from "./finalization.ts";
import type { DelegateSessions } from "./sessions.ts";

/** 恢复中断的结果投递、未读引导消息和父子任务关联，并处理显式取消。 */
export function makeDelegateRecovery({
  reads,
  delegateTimers,
  delivery,
  receipts,
  delegateSessions,
  finalization,
}: {
  readonly reads: CommandReads;
  readonly delegateTimers: DelegateTimers;
  readonly delivery: CompletionDelivery;
  readonly receipts: CommandReceipts;
  readonly delegateSessions: DelegateSessions;
  readonly finalization: DelegateFinalization;
}) {
  const {
    projectionStore,
    threadDispatch,
    childAwaitsRestartContinuation,
    appOwnedSubagentParentThreadId,
  } = reads;
  const { inDelegateRecovery } = delegateTimers;
  const { offerDelegatedCompletionDelivery, offerChildTaskDeliveries } = delivery;
  const { requeueUnreadSteers, dispatchWithReceiptEffect, dispatchWithReceipt } = receipts;
  const { flushWarmDelegateReleasesNow } = delegateSessions;
  const { finalizeAppOwnedSubagent, finalizeDelegatedCompletionDelivery, progressAfterTurn } =
    finalization;

  const recoverDelegatedTasks = inDelegateRecovery(
    Effect.gen(function* () {
      yield* flushWarmDelegateReleasesNow;
      yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
        Effect.tap((threadIds) =>
          Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
        ),
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              Effect.gen(function* () {
                const thread = yield* projectionStore.getThreadShell(threadId);
                const parentThreadId = thread?.lineage.parentThreadId;
                if (parentThreadId === undefined || parentThreadId === null) return;
                yield* threadDispatch.withLock(
                  parentThreadId,
                  finalizeAppOwnedSubagent(threadId, { immediateSessionRelease: true }),
                );
              }).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Failed to recover terminal app-owned subagent", {
                        childThreadId: threadId,
                        cause,
                      }),
                ),
              ),
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
                cause,
              }),
        ),
      );
      yield* flushWarmDelegateReleasesNow;
      yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
        Effect.tap((threadIds) =>
          Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
        ),
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              threadDispatch
                .withLock(
                  threadId,
                  Effect.gen(function* () {
                    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                    // 只有当前投递对应的运行可以结算同批任务，回访历史投递会反复加载线程。
                    const openDeliveryMessageIds = new Set(
                      projection.runs.flatMap((run) =>
                        run.delegatedCompletion?.delivery == null
                          ? []
                          : [run.delegatedCompletion.delivery.messageId],
                      ),
                    );
                    const terminalDeliveryRunIds = projection.runs
                      .filter(
                        (run) =>
                          delegatedTaskTerminalStatus(run.status) !== null &&
                          openDeliveryMessageIds.has(run.userMessageId),
                      )
                      .map((run) => run.id);
                    for (const runId of terminalDeliveryRunIds) {
                      yield* finalizeDelegatedCompletionDelivery(threadId, runId);
                    }
                    const refreshed =
                      terminalDeliveryRunIds.length === 0
                        ? projection
                        : yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                    for (const run of refreshed.runs) {
                      if (
                        run.delegatedCompletion?.delivery !== null &&
                        run.delegatedCompletion !== undefined
                      ) {
                        yield* offerDelegatedCompletionDelivery(threadId, run.id);
                      }
                    }
                  }),
                )
                .pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterrupts(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Failed to recover delegated completion delivery", {
                          threadId,
                          cause,
                        }),
                  ),
                ),
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
                cause,
              }),
        ),
      );
      // 恢复后提供方未读的引导消息仍待处理，之后不会再有运行更新来触发处理。
      yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Failed to requeue an unread steer during recovery", {
                        threadId,
                        cause,
                      }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
        ),
      );
      yield* flushWarmDelegateReleasesNow;
    }),
  );

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (childThreadId: ThreadId, taskId?: NodeId) {
      const child = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "providerTurns", "attempts"],
        { messageRoles: ["user"] },
      );
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsRestartContinuation(runs, run);
      }
      const progress = delegatedTaskProgress(child);
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsRestartContinuation(child.runs, progress.resultRun);
    },
    (effect, childThreadId, _taskId?) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
    function* (
      threadId: ThreadId,
      options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
    ) {
      const completedRunId = options?.completedRunId;
      if (completedRunId !== undefined) {
        yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            const message = yield* projectionStore.getRunMessage(threadId, completedRunId);
            if (message?.delegatedCompletion === undefined) return;
            // 上次尝试可能已提交下一代记录，尚未发出唤醒。
            yield* offerDelegatedCompletionDelivery(
              threadId,
              message.delegatedCompletion.parentRunId,
            );
            yield* finalizeDelegatedCompletionDelivery(threadId, completedRunId);
          }),
        );
      }
      const sourceRunId = options?.sourceRunId;
      const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
      if (parentThreadId === undefined) return;
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* threadDispatch.withLock(
        parentThreadId,
        offerChildTaskDeliveries(parentThreadId, threadId).pipe(
          Effect.andThen(
            finalizeAppOwnedSubagent(
              threadId,
              sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
            ),
          ),
        ),
      );
    },
    (effect, threadId, _options) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = Effect.fn(
    "Orchestrator.cancelDelegatedTask",
  )(function* (input) {
    const { command } = input;
    return yield* threadDispatch.withLock(
      input.parentThreadId,
      Effect.gen(function* () {
        const { subagents } = yield* projectionStore
          .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
          .pipe(mapDispatchError(command));
        const task = subagents.find(
          (candidate) =>
            candidate.id === input.taskId &&
            candidate.origin === "app_owned" &&
            candidate.childThreadId === command.threadId &&
            isOrchestrationV2WorkActive(candidate.status),
        );
        const child = yield* projectionStore
          .getThreadRecords(
            command.threadId,
            ["runs", "messages", "subagents", "providerThreads"],
            { messageRoles: ["user"] },
          )
          .pipe(mapDispatchError(command));
        const followUpRun = child.runs
          .filter((run) => run.delegatedTaskId === input.taskId)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const unsettled =
          followUpRun === undefined
            ? child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === input.taskId &&
              progressAfterTurn(child).state !== "result_available"
            : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
              delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child);
        yield* threadDispatch.withLock(
          command.threadId,
          Effect.gen(function* () {
            // 在所有后代停止且当前线程的停止操作提交前，暂停接收新任务。
            yield* input.stopDescendants((command) =>
              commandThreadId(command) === input.command.threadId
                ? dispatchWithReceiptEffect(command)
                : dispatchWithReceipt(command),
            );
            const child = yield* projectionStore
              .getThreadRecords(
                command.threadId,
                ["runs", "messages", "subagents", "providerThreads"],
                { messageRoles: ["user"] },
              )
              .pipe(mapDispatchError(command));
            const followUpRun = child.runs
              .filter((run) => run.delegatedTaskId === input.taskId)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const monitorRunIds = new Set(
              child.messages
                .filter((message) => message.notification?.source.kind === "monitor")
                .map((message) => message.runId),
            );
            const activeRun = child.runs
              .filter((run) => isLiveRun(run) && !monitorRunIds.has(run.id))
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const cancelledRun = followUpRun ?? activeRun ?? progressAfterTurn(child).resultRun;
            const now = yield* DateTime.now;
            const cancelledTask =
              task !== undefined && unsettled && cancelledRun !== undefined
                ? { ...task, cancelledRunId: cancelledRun.id, updatedAt: now }
                : undefined;
            // 持有两把锁时一并提交停止标记、停止回执和中断请求。
            yield* dispatchWithReceiptEffect(command, [], cancelledTask);
          }),
        );
        yield* finalizeAppOwnedSubagent(command.threadId, {
          immediateSessionRelease: true,
          reclaimReason: "task_cancelled",
        }).pipe(mapDispatchError(command));
      }),
    );
  });

  return {
    recoverDelegatedTasks,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
  };
}
