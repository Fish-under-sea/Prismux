import {
  type OrchestrationV2ServerCommand,
  type ThreadId,
  type OrchestrationV2DomainEvent,
  type RunId,
  CommandId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { isActiveRun } from "../../CommandPolicy.ts";
import type {
  PendingOrchestrationEffectV2,
  OrchestrationEffectRequestV2,
} from "../../EffectOutbox.ts";
import { withoutGuestAttribution } from "../../GuestShareDecider.ts";
import { queuedRunsInDeliveryOrder } from "../../QueuedRunOrder.ts";
import { planThreadDeletion } from "../../ThreadDeletion.ts";
import type { CommandEvents } from "./commandEvents.ts";
import { commandThreadId, type CommandReads } from "./commandReads.ts";
import {
  OrchestratorDispatchError,
  type OrchestratorV2Error,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./contracts.ts";
import type { CompletionDelivery } from "./delegation/completionDelivery.ts";
import { makeCompletionResolution } from "./delegation/completionResolution.ts";
import { hasRunningDelegatedTasks } from "./delegation/delegateState.ts";
import type { DelegateTimers } from "./delegation/delegateTimers.ts";
import { makeLocalDelegation } from "./delegation/local.ts";
import { makeRemoteDelegation } from "./delegation/remote.ts";
import { makeMessageDispatch } from "./messages/dispatch.ts";
import {
  threadCreateInitialMessage,
  metadataUpdateContinuation,
  delegatedTasksStopEffect,
} from "./messages/messageRules.ts";
import { makeSteering } from "./messages/steering.ts";
import type { ProviderAccess } from "./providerAccess.ts";
import { makeRequestRecords } from "./requests/records.ts";
import { makeRequestResponses } from "./requests/responses.ts";
import { makeBackgroundWork } from "./runs/backgroundWork.ts";
import { makeCheckpointRollback } from "./runs/checkpointRollback.ts";
import { makeInterrupts } from "./runs/interrupts.ts";
import { makeQueuedSteering } from "./runs/queuedSteering.ts";
import { makeQueueEditing } from "./runs/queueEditing.ts";
import type { QueueRecovery } from "./runs/queueRecovery.ts";
import {
  isLiveRun,
  usageLimitHoldsQueue,
  queuedRunModelSelection,
  worktreeSetupPending,
} from "./runs/runState.ts";
import { makeStopping } from "./runs/stopping.ts";
import { makeWorkspacePreparation } from "./runs/workspacePreparation.ts";
import { makeThreadChanges } from "./threads/changes.ts";
import { makeThreadFork } from "./threads/fork.ts";
import { makeGuestSharing } from "./threads/guestSharing.ts";
import { makeThreadLifecycle } from "./threads/lifecycle.ts";
import { makeThreadValidation } from "./threads/validation.ts";

/** 只负责装配命令处理器并把一条命令转换为事件和待执行副作用。提交与去重由回执模块处理。 */
export const makeCommandRouter = Effect.fnUntraced(function* ({
  reads,
  writes,
  providers,
  delegateTimers,
  delivery,
  queueRecovery,
}: {
  readonly reads: CommandReads;
  readonly writes: CommandEvents;
  readonly providers: ProviderAccess;
  readonly delegateTimers: DelegateTimers;
  readonly delivery: CompletionDelivery;
  readonly queueRecovery: QueueRecovery;
}) {
  const resolution = makeCompletionResolution(reads, writes, delivery);
  const queueEditing = makeQueueEditing(reads, writes, providers, resolution);
  const backgroundWork = makeBackgroundWork(reads, writes, providers);
  const interrupts = makeInterrupts({
    reads,
    writes,
    providers,
    resolution,
    queueEditing,
    backgroundWork,
  });
  const stopping = makeStopping(reads, writes, backgroundWork, interrupts);
  const steering = makeSteering(reads, writes, providers, delivery);
  const queuedSteering = makeQueuedSteering({ reads, writes, providers, interrupts, steering });
  const messages = makeMessageDispatch({
    reads,
    writes,
    providers,
    queueRecovery,
    interrupts,
    steering,
  });
  const localDelegation = makeLocalDelegation(reads, writes, providers, messages);
  const remoteDelegation = makeRemoteDelegation(reads, writes, delivery);
  const requestRecords = makeRequestRecords(reads, writes, messages);
  const requestResponses = makeRequestResponses({
    reads,
    writes,
    providers,
    messages,
    localDelegation,
  });
  const threadLifecycle = makeThreadLifecycle(reads, writes);
  const guestSharing = makeGuestSharing(reads, writes);
  const threadValidation = makeThreadValidation(reads, writes, queueEditing, requestResponses);
  const threadChanges = makeThreadChanges({
    reads,
    writes,
    providers,
    resolution,
    interrupts,
    messages,
    guestSharing,
    threadValidation,
  });
  const threadFork = yield* makeThreadFork(reads, writes, providers);
  const preparation = makeWorkspacePreparation(reads, writes, providers);
  const rollback = yield* makeCheckpointRollback(reads, writes, providers);

  const { projectionStore, findThread, buildWorktreeReclaimEffect, loadProjectionForCommand } =
    reads;
  const { idAllocator, emit } = writes;
  const { cancelWarmDelegateRelease } = delegateTimers;
  const { dispatchNotificationAccepted } = delivery;
  const { dispatchDelegatedTaskCompletionDeliveryResolution } = resolution;
  const {
    dispatchQueuedRunReorder,
    dispatchQueuedRunCancel,
    dispatchQueuedRunEdit,
    dispatchRunOutputSubmit,
  } = queueEditing;
  const { dispatchBackgroundWorkSettle, dispatchInterruptUnresponsive } = backgroundWork;
  const { dispatchRunInterrupt } = interrupts;
  const { dispatchSubagentStop, cancelIdleOrphans, dispatchThreadStop } = stopping;
  const { refuseNativeSubagentMessage } = steering;
  const { dispatchQueuedMessagePromoteToSteer } = queuedSteering;
  const { dispatchMessage } = messages;
  const { recordSubagentFollowup, dispatchDelegatedTaskRequest } = localDelegation;
  const {
    dispatchRemoteDelegatedTaskRequest,
    dispatchRemoteDelegatedTaskComplete,
    dispatchRemoteDelegatedTaskStop,
    dispatchDelegatedTaskWakePolicy,
  } = remoteDelegation;
  const {
    dispatchCreatedThreadRecord,
    dispatchSecretRequestRecord,
    dispatchUserInputRequestRecord,
    dispatchLinkRequestRecord,
  } = requestRecords;
  const {
    dispatchRuntimeRequestRespond,
    dispatchThreadUserInputDismiss,
    dispatchRuntimeRequestDeliveryFail,
  } = requestResponses;
  const {
    dispatchThreadCreate,
    dispatchThreadVisit,
    dispatchProviderSessionDetach,
    dispatchThreadProjectAdoptFolder,
  } = threadLifecycle;
  const { dispatchGuestShare, emitGuestMessageSent } = guestSharing;
  const { dispatchThreadMutation, dispatchPullRequestWatchSync } = threadChanges;
  const { dispatchThreadFork, dispatchThreadMergeBack } = threadFork;
  const {
    dispatchPreparedRunRelease,
    dispatchPreparedRunProgress,
    dispatchPreparedRunFail,
    dispatchPreparedRunRetry,
  } = preparation;
  const { dispatchCheckpointRollback, dispatchCheckpointRollbackFail } = rollback;

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  const collectDelegatedChildrenForRoots = Effect.fn(
    "Orchestrator.collectDelegatedChildrenForRoots",
  )(function* (rootIds: ReadonlyArray<ThreadId>) {
    const visited = new Set<ThreadId>(rootIds);
    const delegatedChildIds: Array<ThreadId> = [];
    const queue: Array<ThreadId> = [...rootIds];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      const records = yield* projectionStore
        .getThreadRecords(currentId, ["subagents"])
        .pipe(Effect.option);
      if (Option.isNone(records)) continue;
      for (const task of records.value.subagents) {
        const childId = task.childThreadId;
        if (childId === null || visited.has(childId)) continue;
        const childShell = yield* findThread(childId);
        if (childShell === null || childShell.deletedAt !== null) continue;
        visited.add(childId);
        delegatedChildIds.push(childId);
        queue.push(childId);
      }
    }
    return delegatedChildIds;
  });

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: OrchestrationV2ServerCommand,
    sideChatIds: ReadonlyArray<ThreadId>,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects:
      | {
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
          );
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // 重新读取实时状态，后续变更和显式覆盖优先于扫描快照。
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
        );
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(deletion.threadId, [
              "runs",
              "attempts",
              "nodes",
              "runtimeRequests",
              "subagents",
              "providerSessions",
              "providerThreads",
            ])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
              ),
            );
          return yield* mapDispatchError(command)(
            planThreadDeletion({
              command: deletion,
              projection,
              attachmentIds: yield* projectionStore
                .getThreadAttachmentIds(deletion.threadId)
                .pipe(mapDispatchError(command)),
              now,
              idAllocator,
            }),
          );
        });
        // 在线程锁内检查。客户端查看后若又有消息发出，应保留该线程。
        if (command.onlyIfUnused === true) {
          const usage = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs", "messages"])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (usage.runs.length > 0 || usage.messages.length > 0) {
            return { events: [], effects: [] };
          }
        }
        // 收集尚未删除的所有委派子线程，以便删除父线程时一并清理，并统一回收各驱动的原生会话。
        const delegatedChildIds = yield* collectDelegatedChildrenForRoots([
          command.threadId,
          ...sideChatIds,
        ]);
        for (const id of [command.threadId, ...sideChatIds, ...delegatedChildIds]) {
          yield* cancelWarmDelegateRelease(id);
        }
        const reclaimEffects: Array<PendingOrchestrationEffectV2> = [];
        for (const id of [command.threadId, ...sideChatIds, ...delegatedChildIds]) {
          const threadShell = yield* findThread(id);
          if (threadShell === null) continue;
          const reclaimEffect = yield* buildWorktreeReclaimEffect({
            commandId: CommandId.make(`${command.commandId}:delete-reclaim:${id}`),
            thread: threadShell,
            reason: "thread_deleted",
          });
          if (reclaimEffect !== null) reclaimEffects.push(reclaimEffect);
        }

        // 调度层持有各旁聊的锁，计划生成后不会再有旁聊提交。
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(sideChatIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            }),
          )),
          ...(yield* Effect.forEach(delegatedChildIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:subagent:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: [...plans.flatMap((plan) => plan.effects), ...reclaimEffects],
        };
      }
      case "thread.archive":
      case "thread.unarchive": {
        const parentArchivedAt = (yield* findThread(command.threadId))?.archivedAt ?? null;
        yield* dispatchThreadMutation(command, events, effects);
        if (command.type === "thread.archive") {
          yield* cancelWarmDelegateRelease(command.threadId);
        }
        // 只恢复当初随父线程一同归档的旁聊和委派子线程，保留此前单独归档的状态。
        for (const threadId of sideChatIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          // 仍在等待委派任务的旁聊无法归档，应保持活跃。
          if (command.type === "thread.archive") {
            const { subagents } = yield* projectionStore
              .getThreadRecords(threadId, ["subagents"])
              .pipe(mapDispatchError(command));
            if (hasRunningDelegatedTasks(subagents)) continue;
            yield* cancelWarmDelegateRelease(threadId);
          }
          yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
          );
        }
        const delegatedChildIds = yield* collectDelegatedChildrenForRoots([
          command.threadId,
          ...sideChatIds,
        ]);
        for (const childId of delegatedChildIds) {
          const childThread = yield* findThread(childId);
          if (childThread === null || childThread.deletedAt !== null) continue;
          const childArchivedAt = childThread.archivedAt;
          const follows =
            command.type === "thread.archive"
              ? childArchivedAt === null
              : childArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(childArchivedAt) >= DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          if (command.type === "thread.archive") {
            const childRecords = yield* projectionStore
              .getThreadRecords(childId, ["runs", "subagents"], { turnItemTypes: [] })
              .pipe(mapDispatchError(command));
            if (
              childRecords.runs.some(isLiveRun) ||
              hasRunningDelegatedTasks(childRecords.subagents)
            ) {
              continue;
            }
            yield* cancelWarmDelegateRelease(childId);
          }
          yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:subagent:${childId}`),
              threadId: childId,
            },
            events,
            effects,
          );
        }
        break;
      }
      case "thread.settle":
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.mark-unread":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update": {
        const continuation = metadataUpdateContinuation(command);
        if (continuation !== undefined) yield* refuseNativeSubagentMessage(command);
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "thread.guest-share.open":
      case "thread.guest-share.redeem":
      case "thread.guest-share.close":
      case "thread.guest-message.submit":
      case "thread.guest-message.dismiss":
        yield* dispatchGuestShare(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "message.dispatch": {
        yield* cancelWarmDelegateRelease(command.threadId);
        const thread = yield* refuseNativeSubagentMessage(command);
        const guestSend =
          command.guestMessageId === undefined
            ? undefined
            : yield* emitGuestMessageSent(command, command.guestMessageId, thread, events);
        const dispatched =
          guestSend === undefined
            ? withoutGuestAttribution(command)
            : {
                ...command,
                text: guestSend.text,
                context: { version: 1 as const, records: [], guest: guestSend.guest },
              };
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept":
        updateDelegatedCompletionOnlyRunId = yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events);
        break;
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        if (command.holdQueue === true) {
          // 即使无法读取子线程，停止操作也必须提交。修复失败时丢弃这次修复产生的部分事件。
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume": {
        const projection = yield* loadProjectionForCommand(
          command,
          ["runs", "turnItems", "providerSessions", "messages"],
          { turnItemTypes: ["error"], messageRoles: ["user"] },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        const selectedRun =
          selectedRunId === undefined
            ? undefined
            : projection.runs.find((run) => run.id === selectedRunId && run.status === "queued");
        if (selectedRunId !== undefined) {
          const selectedMessage = projection.messages.find(
            (message) => message.id === selectedRun?.userMessageId,
          );
          if (
            selectedRun === undefined ||
            selectedMessage === undefined ||
            selectedMessage.delegatedCompletion !== undefined ||
            selectedMessage.notification !== undefined ||
            projection.runs.some(isActiveRun)
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "A queued user message can only be sent now while the thread is stopped.",
            });
          }
        }
        const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
        if (
          usageLimitHoldsQueue(
            projection,
            nextRun === undefined
              ? projection.thread.providerInstanceId
              : queuedRunModelSelection(projection, nextRun).instanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Continue the limited thread before resuming its queue.",
          });
        }
        if (worktreeSetupPending(projection)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        const queued = projection.runs.filter((run) => run.status === "queued");
        for (const run of queued) {
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, queueHeld: false },
          });
        }
        if (queued.length === 0) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
        }
        break;
      }
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "thread.background-work.settle":
        yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.remote.request":
        yield* dispatchRemoteDelegatedTaskRequest(command, events);
        break;
      case "delegated_task.remote.complete":
        yield* dispatchRemoteDelegatedTaskComplete(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        updateDelegatedCompletionOnlyRunId =
          yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events);
        break;
      case "user_input_request.record":
        yield* dispatchUserInputRequestRecord(command, events);
        break;
      case "link_request.record":
        yield* dispatchLinkRequestRecord(command, events, effects);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
    };
  });

  return { dispatchOnce };
});

export type CommandRouter = Effect.Success<ReturnType<typeof makeCommandRouter>>;
