import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ConversationMessage,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { CommandEvents } from "../commandEvents.ts";
import type { CommandReads } from "../commandReads.ts";
import { OrchestratorDispatchError, mapDispatchError } from "../contracts.ts";
import type { ProviderAccess } from "../providerAccess.ts";
import type { Interrupts } from "../runs/interrupts.ts";
import { nextRunOrdinal } from "../runs/runState.ts";
import { rootProviderThreadsForProvider } from "./contextHistory.ts";
import type { MessagePlan } from "./planning.ts";

/** 保留排队时的选项和占位消息。实际模型、线程及上下文由队列启动阶段再次确认。 */
export function makeMessageQueue(
  reads: CommandReads,
  writes: CommandEvents,
  providers: ProviderAccess,
  interrupts: Interrupts,
) {
  const { stopReachedRun, getProjectionWithPendingEvents } = reads;
  const { idAllocator, emit } = writes;
  const { providerAdapters, commandPolicy, runtimePolicy, checkpointService } = providers;
  const { stopRunForQueuedCommand } = interrupts;

  const queueMessage = Effect.fnUntraced(function* ({
    message: planned,
    queue,
  }: Extract<MessagePlan, { readonly type: "queue" }>) {
    const {
      command,
      events,
      effects,
      projection,
      continuedTaskId,
      pendingMergeBackTransfers,
      activeProviderThread,
      freshContext,
      modelSelection,
      output,
      followsThreadSelection,
      dispatchText,
      delegatedCompletion,
      notification,
      completeSourcePlan,
    } = planned;
    const {
      queueBehindRun,
      worktreeMissingRun,
      worktreeSetupUnresolved,
      activeRun,
      steerWhenReadyRunId,
      steerFollowUpSource,
      heldRunsToRelease,
      queuedRunStop,
    } = queue;
    if (pendingMergeBackTransfers.length > 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has a pending merge-back transfer; queued merge-back consumption is not implemented yet.`,
      });
    }
    const queueProviderThread =
      activeProviderThread ??
      projection.providerThreads.find(
        (candidate) => candidate.id === queueBehindRun.providerThreadId,
      );
    if (queueProviderThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Active run ${queueBehindRun.id} has no provider thread for queued dispatch.`,
      });
    }
    const now = yield* DateTime.now;
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const targetProviderThread = freshContext
      ? undefined
      : modelSelection.instanceId === queueProviderThread.providerInstanceId
        ? queueProviderThread
        : rootProviderThreadsForProvider(projection, modelSelection.instanceId)[0];
    const queuedAdapter = yield* providerAdapters
      .get(modelSelection.instanceId)
      .pipe(mapDispatchError(command));
    const selectedProviderSession =
      targetProviderThread?.providerSessionId === null ||
      targetProviderThread?.providerSessionId === undefined
        ? undefined
        : projection.providerSessions.find(
            (candidate) => candidate.id === targetProviderThread.providerSessionId,
          );
    const queuedCapabilities =
      selectedProviderSession?.capabilities ??
      (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
    yield* mapDispatchError(command)(
      commandPolicy.ensureQueuedMessages({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        capabilities: queuedCapabilities,
      }),
    );
    const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
      id: idAllocator.derive.providerThread({
        driver: queuedAdapter.driver,
        nativeThreadId: `pending:${runId}`,
      }),
      driver: queuedAdapter.driver,
      providerInstanceId: modelSelection.instanceId,
      providerSessionId: null,
      appThreadId: command.threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "not_loaded",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const checkpointScope =
      queueBehindRun.status === "preparing" || worktreeMissingRun !== undefined
        ? null
        : yield* runtimePolicy.resolve({ thread: projection.thread, modelSelection }).pipe(
            Effect.flatMap((resolvedRuntimePolicy) =>
              checkpointService.prepareRootRunScope({
                threadId: command.threadId,
                runId,
                rootNodeId,
                providerThreadId: queuedProviderThread.id,
                cwd:
                  resolvedRuntimePolicy.cwd ??
                  selectedProviderSession?.cwd ??
                  projection.thread.worktreePath ??
                  process.cwd(),
                createdAt: now,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause,
                }),
            ),
          );
    const queueIsHeld = projection.runs.some(
      (candidate) => candidate.status === "queued" && candidate.queueHeld === true,
    );
    // 缓存的唤醒需要对应运行来接收 CLI 已开始产生的输出。活跃运行结算前到达的唤醒仍会被停止
    // 操作暂缓。
    const wakeSkipsHold =
      !worktreeSetupUnresolved &&
      activeRun !== undefined &&
      queueIsHeld &&
      command.createdBy === "agent" &&
      command.creationSource === "provider" &&
      !(yield* stopReachedRun(command, command.threadId, activeRun.id));
    let steerFollowUpQueuePosition: number | undefined;
    if (command.steerFollowUpAfterRunOrdinal !== undefined) {
      const afterRunOrdinal = command.steerFollowUpAfterRunOrdinal;
      const steerOrdinal =
        projection.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === command.messageId,
        )?.ordinal ?? -1;
      // 较早被拒的引导对应较新的运行，但保留原轮次条目的序号。
      const earlierSteerMessageIds = new Set(
        projection.turnItems.flatMap((item) =>
          item.type === "user_message" && item.ordinal < steerOrdinal ? [item.messageId] : [],
        ),
      );
      steerFollowUpQueuePosition =
        Math.max(
          0,
          ...projection.runs
            .filter(
              (candidate) =>
                candidate.status === "queued" &&
                (candidate.ordinal <= afterRunOrdinal ||
                  earlierSteerMessageIds.has(candidate.userMessageId)),
            )
            .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
        ) + 1;
    }
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: command.threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: queuedProviderThread.id,
      userMessageId: command.messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "queued",
      ...(steerWhenReadyRunId === undefined ? {} : { steerWhenReadyRunId }),
      // 重启会取消原运行，无法确认提供方是否已读引导，应交由用户决定。
      ...(worktreeMissingRun !== undefined ||
      steerFollowUpSource?.status === "cancelled" ||
      (heldRunsToRelease.length === 0 &&
        queueIsHeld &&
        !wakeSkipsHold &&
        queuedRunStop?.skipsHeldQueue !== true)
        ? { queueHeld: true }
        : {}),
      queuePosition:
        queuedRunStop !== undefined
          ? 1
          : (steerFollowUpQueuePosition ??
            Math.max(
              0,
              ...projection.runs
                .filter((candidate) => candidate.status === "queued")
                .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
            ) + 1),
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
      ...(command.restartContinuationOfRunId === undefined
        ? {}
        : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
      ...(command.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
      ...(command.usageLimitContinuationOfRunId === undefined
        ? {}
        : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
      ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
      ...(freshContext ? { freshContext: true } : {}),
      ...output,
    };
    const attempt: OrchestrationV2RunAttempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: queuedProviderThread.id,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const rootNode: OrchestrationV2ExecutionNode = {
      id: rootNodeId,
      threadId: command.threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: queuedProviderThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope?.id ?? null,
      startedAt: null,
      completedAt: null,
    };
    const message: OrchestrationV2ConversationMessage = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
      id: command.messageId,
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      streaming: false,
      createdAt: now,
      updatedAt: now,
      ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
      ...(notification === undefined ? {} : { notification }),
    };
    const emitEvent = emit(events, command);
    if (targetProviderThread === undefined) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: queuedProviderThread,
      });
    }
    yield* emitEvent({
      type: "run.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: run,
    });
    if (steerFollowUpQueuePosition !== undefined) {
      for (const queued of projection.runs) {
        if (
          queued.status !== "queued" ||
          (queued.queuePosition ?? queued.ordinal) < steerFollowUpQueuePosition
        )
          continue;
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: queued.id,
          providerInstanceId: queued.providerInstanceId,
          occurredAt: now,
          payload: {
            ...queued,
            ...(heldRunsToRelease.includes(queued) ? { queueHeld: false } : {}),
            queuePosition: (queued.queuePosition ?? queued.ordinal) + 1,
          },
        });
      }
    }
    yield* completeSourcePlan(now);
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: attempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: rootNode,
    });
    if (checkpointScope !== null) {
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: checkpointScope,
      });
    }
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: message,
    });
    const existingItem = projection.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === command.messageId,
    );
    if (existingItem?.type === "user_message") {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...existingItem,
          runId,
          nodeId: rootNodeId,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          inputIntent: "queued_turn",
          status: "pending",
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        },
      });
    }
    if (queuedRunStop !== undefined) {
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection: yield* getProjectionWithPendingEvents(command.threadId, events),
        queuedRunId: runId,
        targetRunId: queuedRunStop.runId,
        reason: queuedRunStop.reason,
        now,
      });
    }
  });

  return { queueMessage };
}
