import type {
  OrchestrationV2ThreadProjection,
  ThreadId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Subagent,
  RunId,
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  CommandId,
} from "@prismux/core-contracts";
import { runRanAfter } from "@prismux/core-shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { readInheritedHandoffItems } from "../../ContextHandoffService.ts";
import * as EffectOutbox from "../../EffectOutbox.ts";
import type { PendingOrchestrationEffectV2 } from "../../EffectOutbox.ts";
import {
  ProjectionStoreV2,
  type ProjectionRecordFilter,
  emptyProjection,
  applyToProjection,
  type ProjectionRecordField,
} from "../../ProjectionStore.ts";
import * as ProjectStore from "../../ProjectStore.ts";
import * as ThreadCommandExecutor from "../../ThreadCommandExecutor.ts";
import { OrchestratorProjectionError, mapDispatchError } from "./contracts.ts";

/** 命令的加锁、回执和指标统一采用同一个目标线程。 */
export function commandThreadId(command: OrchestrationV2ServerCommand): ThreadId {
  switch (command.type) {
    case "thread.create":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.guest-share.open":
    case "thread.guest-share.redeem":
    case "thread.guest-share.close":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tag.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.pull-request.watch":
    case "thread.pull-request-watch.sync":
    case "thread.pull-request-watch.checks-reopen":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.project.adopt-folder":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "run.interrupt":
    case "run.output.submit":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "runtime-request.delivery.fail":
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.background-work.settle":
    case "thread.interrupt.unresponsive":
    case "thread.stop":
    case "provider.switch":
      return command.threadId;
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "secret_request.record":
    case "user_input_request.record":
    case "link_request.record":
      return command.threadId;
    case "thread.fork":
    case "thread.merge_back":
      return command.targetThreadId;
  }
}

/** 每个编排器实例共享同一组读取服务和线程锁。命令在决定提交前可叠加尚未写入的事件。 */
export const makeCommandReads = Effect.fnUntraced(function* () {
  const projectionStore = yield* ProjectionStoreV2;

  const projects = yield* ProjectStore.ProjectStoreV2;

  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;

  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  // 每次命令事务都执行此查询，跳过可能多达数千条的已结束叶节点。
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["sinceLastCompaction"],
  ) =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
          "nodes",
          "subagents",
          "providerSessions",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "messages",
          "turnItems",
          "checkpointScopes",
          "contextTransfers",
        ],
        {
          turnItemTypes: ["user_message", "error"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          // 只读未投递或仍活跃的任务。调度线程中可能有数千条已投递任务，每条都带有完整提示词。
          omitSettledSubagents: true,
          // 命令无需读取已结算任务的节点和子线程的提供方线程。
          omitSettledSubagentRecords: true,
          // 命令仅处理待执行的分叉和合并回写，已消费的记录无需再读。
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { sinceLastCompaction: recent }),
        },
      )
      .pipe(
        Effect.map((records): OrchestrationV2ThreadProjection => ({
          ...records,
          checkpoints: [],
          plans: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: records.thread.updatedAt,
        })),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  // 命令读取时跳过已结算任务，完成通知仍需统计同批全部任务。
  const notificationTasks = (
    threadId: ThreadId,
    message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
    loaded: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    message.delegatedCompletion === undefined
      ? Effect.succeed(loaded)
      : projectionStore
          .getThreadRecords(threadId, ["subagents"], {
            subagentRunIds: [message.delegatedCompletion.parentRunId],
          })
          .pipe(
            Effect.map((records) => records.subagents),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          );

  const readHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId | null>) =>
    projectionStore
      .getThreadRecords(
        threadId,
        ["turnItems"],
        runIds === undefined ? undefined : { turnItemRunIds: runIds },
      )
      .pipe(
        Effect.map((records) => records.turnItems),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  const readInheritedItems = (thread: OrchestrationV2AppThread) =>
    readInheritedHandoffItems(projectionStore, thread).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  /** 软删除记录仍占用原标识，也要计入。 */
  const findThread = (threadId: ThreadId) =>
    projectionStore
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  /** 旁聊隶属父线程，删除或归档父线程时也要一并处理。 */
  const liveSideChatIds = Effect.fn("Orchestrator.liveSideChatIds")(
    function* (threadId: ThreadId) {
      const { contextTransfers } = yield* projectionStore
        .getThreadRecords(threadId, ["contextTransfers"])
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
          }),
        );
      const sideChatIds: Array<ThreadId> = [];
      for (const transfer of contextTransfers) {
        if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
        const child = yield* projectionStore.findThread(transfer.targetThreadId);
        if (child?.lineage.sideChat === true && child.deletedAt === null) {
          sideChatIds.push(child.id);
        }
      }
      return sideChatIds;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getProjectionWithPendingEvents =
    /** 此处逐条处理编排事件，追踪跨度由外层操作管理。 */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["sinceLastCompaction"],
    ) {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const created = pending.find(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> =>
          event.type === "thread.created",
      );
      // 此处新建的线程没有持久化记录。创建和分叉会拒绝复用标识，委派会派生新标识。
      let projection: OrchestrationV2ThreadProjection;
      if (created === undefined) {
        projection = yield* readCommandProjection(threadId, recent);
      } else {
        projection = emptyProjection(created);
      }

      for (const event of pending) {
        if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
          projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
          continue;
        }
        projection = applyToProjection(projection, event);
      }
      return projection;
    });

  const subagentCount = (threadId: ThreadId) =>
    projectionStore
      .getSubagentCount(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2Command,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: commandThreadId(command), cause }),
        ),
      );

  /** 线程谱系和分叉来源不可变，读取时无需持有任一线程的调度锁。 */
  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    },
  );

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox
      .get(`effect:restart-continuation:${run.id}`)
      .pipe(
        Effect.map(
          Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
        ),
      );

  const childAwaitsRestartContinuation = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) =>
    Effect.forEach(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      awaitsRestartContinuation,
    ).pipe(Effect.map((pending) => pending.includes(true)));

  /** 停止后不得执行迟到的工具调用，也不能通过重启续跑恢复。 */
  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => projectionStore.hasRunInterruptRequest(threadId, runId).pipe(mapDispatchError(command));

  const normalizeWorktreePathKey = (rawPath: string) =>
    rawPath.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

  /** 仅回收子代理独占的临时工作树，避免误删父线程仍在使用的目录。 */
  const buildWorktreeReclaimEffect = Effect.fn("Orchestrator.buildWorktreeReclaimEffect")(
    function* (input: {
      readonly commandId: CommandId;
      readonly thread: Pick<
        OrchestrationV2AppThread,
        "id" | "projectId" | "worktreePath" | "branch" | "lineage" | "delegatedFrom"
      >;
      readonly parentWorktreePath?: string | null;
      readonly reason: "task_finalized" | "task_cancelled" | "thread_archived" | "thread_deleted";
    }) {
      const worktreePath = input.thread.worktreePath;
      if (worktreePath === null) return null;
      if (
        input.thread.lineage.relationshipToParent !== "subagent" &&
        input.thread.delegatedFrom === undefined
      ) {
        return null;
      }
      const project = Option.getOrUndefined(
        yield* projects.get(input.thread.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
      );
      if (project === undefined) return null;
      const worktreeKey = normalizeWorktreePathKey(worktreePath);
      if (worktreeKey === normalizeWorktreePathKey(project.workspaceRoot)) return null;
      const parentPath =
        input.parentWorktreePath !== undefined
          ? input.parentWorktreePath
          : input.thread.lineage.parentThreadId === null
            ? null
            : ((yield* projectionStore
                .getThreadShell(input.thread.lineage.parentThreadId)
                .pipe(Effect.orElseSucceed(() => null)))?.worktreePath ?? null);
      if (parentPath !== null && worktreeKey === normalizeWorktreePathKey(parentPath)) {
        return null;
      }
      return {
        id: `effect:${input.commandId}:worktree.reclaim:${input.thread.id}:${input.reason}`,
        commandId: input.commandId,
        threadId: input.thread.id,
        request: {
          type: "worktree.reclaim",
          projectId: input.thread.projectId,
          worktreePath,
          baseRepoRoot: project.workspaceRoot,
          branch: input.thread.branch,
          reason: input.reason,
        },
      } satisfies PendingOrchestrationEffectV2;
    },
  );

  return {
    findThread,
    projectionStore,
    getProjectionWithPendingEvents,
    nextTurnItemOrdinal,
    effectOutbox,
    readCommandProjection,
    readHandoffItems,
    readInheritedItems,
    notificationTasks,
    threadDispatch,
    loadProjectionForCommand,
    stopReachedRun,
    awaitsRestartContinuation,
    subagentCount,
    projects,
    buildWorktreeReclaimEffect,
    appOwnedSubagentParentThreadId,
    liveSideChatIds,
    childAwaitsRestartContinuation,
  };
});

export type CommandReads = Effect.Success<ReturnType<typeof makeCommandReads>>;
