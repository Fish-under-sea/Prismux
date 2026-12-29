import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import { tailClaudeTaskOutput } from "../ClaudeTaskOutputTail.ts";
import { field, text } from "../../unknownField.ts";
import { CLAUDE_WORKFLOW_TASK_TYPE, hasClaudeWorkflowSnapshot } from "../claudeWorkflowProgress.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { ActiveClaudeTurnContext, ClaudeLiveQueryContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeSubagents } from "./subagents.ts";
import type { ClaudeTaskRoster } from "./taskRoster.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import { isClaudeNonSubagentTask, claudeTaskTypeFromSdkMessage } from "./taskMessages.ts";
import { isClaudeProviderContinuationTurn } from "./promptLifecycle.ts";
import { normalizeClaudeSessionTitle } from "./threadHistory.ts";

export function makeClaudeTaskFrames({
  adapterEnvironment: { idAllocator, fileSystem, path },
  sessionState: {
    taskOutputTails,
    sessionScope,
    pendingSubagentLaunchesByToolUseId,
    backgroundedSubagentTaskIds,
    wakeBuffers,
    appliedSessionTitles,
    sessionSubagentsByTaskId,
    appliedSubagentOutcomes,
  },
  turnEvents: { emitProviderEvent },
  backgroundTasks: {
    isNestedSubagentTask,
    hasPendingBackgroundTaskOnNativeThread,
    isKnownOpaqueBackgroundTaskOnNativeThread,
    recordWakeReport,
    opaqueTaskWakeReport,
    claudeTaskOutcome,
    clearOpaqueBackgroundTaskReplayTombstone,
  },
  toolCalls: { findToolCall, resolveSubagentByToolUseId },
  subagents: {
    recoverResumedClaudeSubagent,
    updateClaudeSubagentNode,
    discardBufferedSubagentStarts,
  },
  taskRoster: { applyBackgroundTaskRosterMessage },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly toolCalls: ClaudeToolCalls;
  readonly subagents: ClaudeSubagents;
  readonly taskRoster: ClaudeTaskRoster;
}) {
  function* projectTaskFrame(
    message: SDKMessage,
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
  ) {
    if (message.type === "system" && message.subtype === "task_started") {
      if (isClaudeNonSubagentTask(message)) {
        const tailedCall =
          message.tool_use_id === undefined
            ? undefined
            : findToolCall(context, message.tool_use_id);
        if (
          liveQuery.taskOutputRoot !== undefined &&
          message.task_type === "local_bash" &&
          // Older Claude Code builds omit the flag on foreground calls.
          message.is_backgrounded !== true &&
          tailedCall?.classification.itemType === "command_execution" &&
          !taskOutputTails.has(tailedCall.nativeItemId)
        ) {
          const itemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: tailedCall.nativeItemId,
          });
          const stop = yield* Deferred.make<void>();
          const fiber = yield* tailClaudeTaskOutput({
            root: liveQuery.taskOutputRoot,
            sessionId: message.session_id,
            taskId: message.task_id,
            stop,
            onChunk: (chunk) =>
              emitProviderEvent({
                type: "command_output.delta",
                driver: CLAUDE_PROVIDER,
                threadId: tailedCall.threadId,
                itemId,
                chunk,
              }),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.forkIn(sessionScope),
          );
          taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
        }
        context.ignoredTaskIds.add(message.task_id);
        yield* applyBackgroundTaskRosterMessage({
          nativeThreadId: liveQuery.nativeThreadId,
          message,
          activeContext: context,
        });
      } else {
        const launch =
          message.tool_use_id === undefined
            ? undefined
            : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
        if (message.tool_use_id !== undefined) {
          pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
        }
        const owner =
          launch?.ownerToolUseId === undefined
            ? undefined
            : yield* resolveSubagentByToolUseId(context, launch.ownerToolUseId);
        // Nested subagents default to their owner's model.
        const model = launch?.model ?? owner?.task.model ?? undefined;
        if (message.is_backgrounded === true && !(yield* isNestedSubagentTask(message.task_id))) {
          yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
            new Set(current).add(message.task_id),
          );
        }
        yield* recoverResumedClaudeSubagent({
          context,
          nativeThreadId: liveQuery.nativeThreadId,
          taskId: message.task_id,
          toolUseId: message.tool_use_id,
          title: message.description,
        });
        const isWorkflow = claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
        const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

        yield* updateClaudeSubagentNode({
          context,
          taskId: message.task_id,
          ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
          ...(model === undefined ? {} : { model }),
          ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
          ...(owner === undefined ? {} : { owner }),
          ...(isWorkflow
            ? {
                workflowFrame: message,
                ...(workflowName === undefined ? {} : { workflowName }),
              }
            : {}),

          title: message.description,
          status: "running",
          reopen: true,
          ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
        });
        yield* Ref.update(wakeBuffers, (current) => {
          const entry = current.get(liveQuery.nativeThreadId);
          if (entry === undefined) return current;
          const replayIndex = entry.messages.indexOf(message);
          const messages = entry.messages.filter(
            (buffered, index) =>
              !(
                (replayIndex === -1 || index < replayIndex) &&
                buffered.type === "system" &&
                (buffered.subtype === "task_started" || buffered.subtype === "task_notification") &&
                buffered.task_id === message.task_id
              ),
          );
          return messages.length === entry.messages.length
            ? current
            : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
        });
      }
    }

    if (
      message.type === "system" &&
      (message.subtype as string) === "session_title_changed" &&
      "title" in message &&
      typeof message.title === "string"
    ) {
      context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
    }

    if (
      message.type === "result" &&
      message.subtype === "success" &&
      !message.is_error &&
      message.local_command === "rename" &&
      context.nativeSessionTitle !== null
    ) {
      const title = context.nativeSessionTitle;
      context.nativeSessionTitle = null;
      // The native session already has this title; the next turn must not send it back.
      appliedSessionTitles.set(liveQuery.nativeThreadId, title);
      if (title !== context.input.appThread.title) {
        yield* emitProviderEvent({
          type: "app_thread.created",
          driver: CLAUDE_PROVIDER,
          appThread: { ...context.input.appThread, title },
        });
      }
    }

    if (message.type === "system" && message.subtype === "task_progress") {
      const progress = message.description.trim();
      const isBackgroundTask = yield* hasPendingBackgroundTaskOnNativeThread(
        liveQuery.nativeThreadId,
        message.task_id,
      );
      const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
      const isWorkflowCoordinator =
        (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
        undefined;
      if (
        (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
        !context.ignoredTaskIds.has(message.task_id) &&
        !isBackgroundTask
      ) {
        yield* updateClaudeSubagentNode({
          context,
          taskId: message.task_id,
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          ...(progress.length === 0 ? {} : { progress }),
          workflowFrame: message,
          status: "running",
        });
      }
    }

    if (message.type === "system" && message.subtype === "task_notification") {
      const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
      // A task whose start is still held for the next wake drain has no
      // node to finish yet; hold its outcome behind that start, or the
      // drain replays the start alone and the task stays running.
      if (!isRegistered) {
        yield* Ref.update(wakeBuffers, (current) => {
          const entry = current.get(liveQuery.nativeThreadId);
          if (
            entry === undefined ||
            entry.messages.includes(message) ||
            !entry.messages.some(
              (buffered) =>
                buffered.type === "system" &&
                buffered.subtype === "task_started" &&
                buffered.task_id === message.task_id,
            )
          ) {
            return current;
          }
          return new Map(current).set(liveQuery.nativeThreadId, {
            ...entry,
            messages: [...entry.messages, message],
          });
        });
      }
      if (!appliedSubagentOutcomes.has(message) && isRegistered) {
        yield* discardBufferedSubagentStarts(liveQuery.nativeThreadId, message.task_id, message);
      }
      const wasBackgroundTask = yield* isKnownOpaqueBackgroundTaskOnNativeThread(
        liveQuery.nativeThreadId,
        message.task_id,
      );
      if (!isClaudeProviderContinuationTurn(context.input)) {
        if (wasBackgroundTask) {
          yield* recordWakeReport(
            liveQuery.nativeThreadId,
            message.task_id,
            yield* opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
          );
        } else if (
          !wasBackgroundTask &&
          (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
        ) {
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
          yield* recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
            kind: "subagent",
            label: registered?.task.title ?? undefined,
            outcome: claudeTaskOutcome(message.status),
            childThreadId: registered?.childThreadId,
          });
        }
      }
      yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
        if (!current.has(message.task_id)) return current;
        const updated = new Set(current);
        updated.delete(message.task_id);
        return updated;
      });
      yield* applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: context,
      });
      if (
        !wasBackgroundTask &&
        !context.ignoredTaskIds.has(message.task_id) &&
        !appliedSubagentOutcomes.has(message)
      ) {
        yield* updateClaudeSubagentNode({
          context,
          taskId: message.task_id,
          ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
          workflowFrame: message,
          nativeOutcome: message,
          result: message.summary,
          status:
            message.status === "completed"
              ? "completed"
              : message.status === "stopped"
                ? "cancelled"
                : "failed",
        });
      }
      if (wasBackgroundTask) {
        yield* clearOpaqueBackgroundTaskReplayTombstone(liveQuery.nativeThreadId, message.task_id);
      }
    }
  }
  return { projectTaskFrame } as const;
}

export type ClaudeTaskFrames = ReturnType<typeof makeClaudeTaskFrames>;
