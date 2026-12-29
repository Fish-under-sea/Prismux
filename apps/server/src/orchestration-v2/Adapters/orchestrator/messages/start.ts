import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import { notificationTurnItem } from "@prismux/provider-core/server/notification";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2 } from "../../../EffectOutbox.ts";
import { modelSwitchSince } from "../../../modelSwitch.ts";
import type { CommandEvents } from "../commandEvents.ts";
import type { CommandReads } from "../commandReads.ts";
import { OrchestratorProviderAdapterError, mapDispatchError } from "../contracts.ts";
import type { ProviderAccess } from "../providerAccess.ts";
import { wakeWorkStartedAt, WORKSPACE_PREPARATION_INPUT } from "../runs/runState.ts";
import {
  shouldPrepareLegacyImportHandoff,
  appendContextHandoffId,
  pendingForkTransferForThread,
  forkTransferSupersededEvent,
  FRESH_CONTEXT_DETACH_REASON,
} from "./contextHistory.ts";
import type { MessageStart } from "./planning.ts";

/** 无跨线程交接的正常启动路径，包括延迟启动、工作区准备和全新会话。 */
export function makeMessageStarter(
  reads: CommandReads,
  writes: CommandEvents,
  providers: ProviderAccess,
) {
  const { nextTurnItemOrdinal, notificationTasks } = reads;
  const { idAllocator, emit } = writes;
  const {
    providerAdapters,
    providerSessionIdFor,
    contextHandoffService,
    runtimePolicy,
    checkpointService,
  } = providers;

  const startMessage = Effect.fnUntraced(function* (start: MessageStart) {
    const {
      message: planned,
      runId,
      latestCompletedRun,
      legacyImportItems,
      now,
      ordinal,
      supersedesForkTransfer,
      sessionsToDetach,
    } = start;
    const {
      command,
      events,
      effects,
      projection,
      continuedTaskId,
      activeProviderThread,
      freshContext,
      modelSelection,
      dispatchMode,
      output,
      followsThreadSelection,
      dispatchText,
      delegatedCompletion,
      notification,
      completeSourcePlan,
    } = planned;
    const reusableProviderThread = freshContext ? undefined : activeProviderThread;
    const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const providerSessionId =
      reusableProviderThread?.providerSessionId ??
      (yield* mapDispatchError(command)(
        providerSessionIdFor({
          adapter,
          providerInstanceId: modelSelection.instanceId,
          threadId: command.threadId,
        }),
      ));
    const providerThreadId =
      reusableProviderThread?.id ??
      idAllocator.derive.providerThread({
        driver: adapter.driver,
        nativeThreadId: `pending:${runId}`,
      });
    const legacyImportHandoff = shouldPrepareLegacyImportHandoff({
      hasNativeHistory:
        activeProviderThread !== undefined && activeProviderThread.nativeThreadRef !== null,
      historyOrigin: projection.thread.historyOrigin,
      hasCompletedRun: latestCompletedRun !== undefined,
      legacyImportItemCount: legacyImportItems.length,
    })
      ? yield* contextHandoffService
          .prepareLegacyImport({
            threadId: command.threadId,
            targetRunId: runId,
            toProviderThreadId: providerThreadId,
            toProviderInstanceId: modelSelection.instanceId,
            items: legacyImportItems,
            createdAt: now,
          })
          .pipe(mapDispatchError(command))
      : null;
    const providerThread: OrchestrationV2ProviderThread =
      reusableProviderThread === undefined
        ? {
            id: providerThreadId,
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            appThreadId: command.threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: ordinal,
            lastRunOrdinal: ordinal,
            handoffIds: legacyImportHandoff === null ? [] : [legacyImportHandoff.id],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }
        : {
            ...reusableProviderThread,
            providerSessionId,
            lastRunOrdinal: ordinal,
            handoffIds: appendContextHandoffId(
              reusableProviderThread.handoffIds,
              legacyImportHandoff?.id ?? null,
            ),
            updatedAt: now,
          };
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const checkpointScope =
      dispatchMode.type === "defer_start"
        ? null
        : yield* runtimePolicy
            .resolve({
              thread: projection.thread,
              modelSelection,
            })
            .pipe(
              mapDispatchError(command),
              Effect.flatMap((resolvedRuntimePolicy) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId,
                  cwd: resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath ?? process.cwd(),
                  createdAt: now,
                }),
              ),
              mapDispatchError(command),
            );
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: command.threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: command.messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
      queuePosition: null,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: legacyImportHandoff?.id ?? null,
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
      ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
        ? { workspacePreparation: dispatchMode.workspaceStrategy }
        : {}),
      ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
      ...wakeWorkStartedAt(projection, command),
      ...(freshContext ? { freshContext: true } : {}),
      ...output,
    };
    const attempt: OrchestrationV2RunAttempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId,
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
      providerThreadId,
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
    const turnItem: OrchestrationV2TurnItem = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(projection),
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: command.messageId,
      inputIntent: "turn_start",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      ...(freshContext ? { freshContext: true } : {}),
      ...(run.contextHandoffId === null ? modelSwitchSince(projection, modelSelection) : {}),
    };
    const preparationTurnItem: OrchestrationV2TurnItem | null =
      dispatchMode.type === "defer_start"
        ? {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: adapter.driver,
              nativeItemId: `workspace-preparation:${runId}`,
            }),
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: turnItem.ordinal + 1,
            status: "running",
            title: WORKSPACE_PREPARATION_INPUT,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "command_execution",
            input: WORKSPACE_PREPARATION_INPUT,
          }
        : null;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      driver: adapter.driver,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: providerThread,
    });
    if (legacyImportHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: legacyImportHandoff,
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
    yield* completeSourcePlan(now);
    const supersededForkTransfer = supersedesForkTransfer
      ? pendingForkTransferForThread(projection)
      : undefined;
    if (supersededForkTransfer !== undefined) {
      yield* emitEvent(
        forkTransferSupersededEvent(supersededForkTransfer, runId, modelSelection.instanceId, now),
      );
    }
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
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: notificationTurnItem(
        turnItem,
        message,
        yield* notificationTasks(command.threadId, message, projection.subagents),
      ),
    });
    if (preparationTurnItem !== null) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: preparationTurnItem,
      });
    }
    for (const session of sessionsToDetach) {
      if (session.id === providerSessionId) continue;
      yield* emitEvent({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          reason: FRESH_CONTEXT_DETACH_REASON,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-session.detach",
            providerSessionId: session.id,
            detail: FRESH_CONTEXT_DETACH_REASON,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    const pendingEffect = {
      id: `effect:${command.commandId}:provider-turn.start:${runId}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "provider-turn.start", runId },
    } satisfies PendingOrchestrationEffectV2;
    if (dispatchMode.type !== "defer_start") {
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    }
  });

  return { startMessage };
}
