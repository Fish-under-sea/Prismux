import {
  type ThreadId,
  type RunId,
  type NodeId,
  CommandId,
  DEFAULT_DELEGATE_SESSION_WARM_TTL_MS,
} from "@prismux/core-contracts";
import { delegatedTaskProgress } from "@prismux/provider-core/server/subagentProjection";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { CommandReads } from "../commandReads.ts";
import type { CommandReceipts } from "../commandReceipts.ts";
import type { ProviderAccess } from "../providerAccess.ts";
import { isLiveRun } from "../runs/runState.ts";
import {
  type DelegatedChildControls,
  DELEGATED_CHILD_RUN_WINDOW,
  ranSince,
} from "./delegateState.ts";
import type { DelegateTimers } from "./delegateTimers.ts";

/** 子代理完成后按保温时间释放会话。计时器触发时重新读取线程，避免误关已复用的会话。 */
export function makeDelegateSessions(
  reads: CommandReads,
  providers: ProviderAccess,
  delegateTimers: DelegateTimers,
  receipts: CommandReceipts,
) {
  const { threadDispatch, projectionStore } = reads;
  const { serverSettings } = providers;
  const {
    isRecoveringDelegates,
    cancelWarmDelegateRelease,
    nextReleaseGeneration,
    warmDelegateReleases,
    warmDelegateReleaseScope,
  } = delegateTimers;
  const { dispatchWithReceiptEffect } = receipts;

  const detachFinishedDelegateSessionsNow = Effect.fn(
    "Orchestrator.detachFinishedDelegateSessionsNow",
  )(
    function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId, reason: string) {
      yield* threadDispatch.withLock(
        childThreadId,
        Effect.gen(function* () {
          const { controls: child, progress } = yield* readDelegatedChildControls(childThreadId, [
            taskId,
          ]);
          // 即使仍有无需等待的后台任务也可返回结果，但进程退出会中断它们，
          // 因此空闲计时器需保留该进程。
          if (
            child.thread.deletedAt !== null ||
            child.thread.archivedAt !== null ||
            child.runs.some(isLiveRun) ||
            progress.state !== "result_available" ||
            child.providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0)
          )
            return;
          const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
            "providerSessions",
          ]);
          for (const session of providerSessions) {
            // 共享进程自行卸载线程，只有独占进程需要延迟回收。
            if (
              session.status === "stopped" ||
              session.status === "error" ||
              session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
            )
              continue;
            yield* dispatchWithReceiptEffect({
              type: "provider-session.detach",
              commandId: CommandId.make(
                `command:system:delegated-task-release:${resultRunId}:${session.id}`,
              ),
              threadId: childThreadId,
              providerSessionId: session.id,
              reason,
            });
          }
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
    ),
  );

  // 按配置的空闲期限保留已结束的委派会话，方便续发复用，期间不消耗令牌。
  // 到期后解除会话绑定并撤销 MCP 凭据。
  const releaseFinishedDelegateSessions = Effect.fn("Orchestrator.releaseFinishedDelegateSessions")(
    function* (
      childThreadId: ThreadId,
      resultRunId: RunId,
      taskId: NodeId,
      options?: { readonly immediate?: boolean },
    ) {
      const ttlMs =
        options?.immediate === true || isRecoveringDelegates()
          ? 0
          : yield* serverSettings.getSettings.pipe(
              Effect.map((settings) => settings.delegateSessionWarmTtlMs),
              Effect.orElseSucceed(() => DEFAULT_DELEGATE_SESSION_WARM_TTL_MS),
            );
      yield* cancelWarmDelegateRelease(childThreadId);
      if (ttlMs <= 0 || isRecoveringDelegates()) {
        yield* detachFinishedDelegateSessionsNow(
          childThreadId,
          resultRunId,
          taskId,
          "Delegated task finished.",
        );
        return;
      }
      const generation = nextReleaseGeneration();
      const fiber = yield* Effect.sleep(Duration.millis(ttlMs)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (warmDelegateReleases.get(childThreadId)?.generation !== generation) {
              return Effect.void;
            }
            warmDelegateReleases.delete(childThreadId);
            return detachFinishedDelegateSessionsNow(
              childThreadId,
              resultRunId,
              taskId,
              "Delegated task warm session TTL expired.",
            );
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Failed to release expired warm delegate session", {
                childThreadId,
                cause,
              }),
        ),
        Effect.forkIn(warmDelegateReleaseScope),
      );
      warmDelegateReleases.set(childThreadId, { generation, fiber, resultRunId, taskId });
    },
  );

  const flushWarmDelegateReleasesNow = Effect.gen(function* () {
    const entries = [...warmDelegateReleases.entries()];
    for (const [childThreadId, entry] of entries) {
      warmDelegateReleases.delete(childThreadId);
      yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore);
      yield* detachFinishedDelegateSessionsNow(
        childThreadId,
        entry.resultRunId,
        entry.taskId,
        "Delegated task finished.",
      );
    }
  });

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads"],
      { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (childThreadId: ThreadId, taskIds: ReadonlyArray<NodeId>) {
      const controls: DelegatedChildControls = yield* projectionStore.getDelegatedChildControls(
        childThreadId,
        { taskIds, windowSize: DELEGATED_CHILD_RUN_WINDOW },
      );
      const progress = delegatedTaskProgress(controls);
      // 最新结果可能早于上面读出的所有运行，此时再读取完整列表。
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all = yield* readAllDelegatedChildControls(childThreadId);
        return { controls: all, progress: delegatedTaskProgress(all) };
      }
      return { controls, progress };
    },
  );

  return {
    readAllDelegatedChildControls,
    releaseFinishedDelegateSessions,
    readDelegatedChildControls,
    flushWarmDelegateReleasesNow,
  };
}

export type DelegateSessions = ReturnType<typeof makeDelegateSessions>;
