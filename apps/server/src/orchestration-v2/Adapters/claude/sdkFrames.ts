import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { isCompactionCommandMessage } from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { claudeSignedOutMessage } from "../../../provider/Drivers/ClaudeHome.ts";
import { resolveClaudeReportedModelSlug } from "../../../provider/ClaudeModelCatalog.ts";
import {
  makeProviderFailure,
  PROVIDER_RETRY_BUDGET_MS,
} from "@prismux/provider-core/server/failure";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeAgentSdkQuerySession } from "./queryProtocol.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeInterruption } from "./interruption.ts";
import type { ClaudeResponseStream } from "./responseStream.ts";
import type { ClaudeResultFrames } from "./resultFrames.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeStreamFrames } from "./streamFrames.ts";
import type { ClaudeSubagents } from "./subagents.ts";
import type { ClaudeTaskFrames } from "./taskFrames.ts";
import type { ClaudeTaskRoster } from "./taskRoster.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import type { ClaudeToolFrames } from "./toolFrames.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";
import type { ClaudeWakeContinuations } from "./wakeContinuations.ts";
import type { ClaudeWorkflowMembers } from "./workflowMembers.ts";
import {
  canonicalClaudeSubagentModel,
  rememberPendingClaudeSubagentLaunch,
  PENDING_CLAUDE_SUBAGENT_FRAME_CAP,
  PENDING_CLAUDE_SUBAGENT_CAP,
} from "./subagentLaunch.ts";
import { claudeFocusRequestedPanePlugin } from "./taskList.ts";
import { claudeMessageInputTokens, optionalClaudeUsageTokenCount } from "./usage.ts";
import {
  claudeWritesUpdatesAsThinking,
  assistantTextFromSdkMessage,
  isClaudeGoalAcknowledgement,
  normalizeClaudeResultText,
  resultTextFromSdkMessage,
} from "./assistantMessages.ts";
import {
  isClaudeBlockedAssistantRateLimit,
  claudeUsageLimitResetAt,
  terminalStatusFromResult,
} from "./results.ts";
import {
  isClaudeNonSubagentTask,
  isClaudeLocalCommandEcho,
  isClaudeBackgroundTasksChangedMessage,
} from "./taskMessages.ts";
import {
  isClaudeProviderContinuationTurn,
  claudePromptLifecycle,
  isClaudeTaskNotificationOriginResult,
} from "./promptLifecycle.ts";
import { parentToolUseIdFromSdkMessage } from "./nativeTools.ts";

export function makeClaudeSdkFrames({
  adapterEnvironment: { modelCatalog, adapterOptions, path },
  sessionState: {
    queryContext,
    settledTurnByNativeThread,
    activeTurn,
    nestedSubagentTaskIds,
    sessionSubagentsByTaskId,
    wakeBuffers,
    subagentStopOutcomes,
    sessionScope,
    pendingSubagentLaunchesByToolUseId,
    pendingSubagentFramesByToolUseId,
  },
  turnEvents: { emitProviderEvent, completeProviderRetry, emitContextUsage },
  backgroundTasks: {
    trackClaudeMonitorCalls,
    trackClaudeScheduledWakeup,
    claudeTaskOutcome,
    trackClaudeGoal,
    clearWakeReports,
  },
  toolCalls: { resolveSubagentByToolUseId, subagentProjectionTarget },
  workflowMembers: {
    applyWorkflowProgressWithoutTurn,
    emitSubagentThinking,
    emitSubagentConversationMessage,
  },
  subagents: { discardBufferedSubagentStarts, updateClaudeSubagentNode },
  responseStream: {
    assistantDeltas,
    emitAssistantTextArtifacts,
    ensureReasoningBlock,
    reasoningDeltas,
  },
  turnFinalization: { finalizeActiveTurn },
  wakeContinuations: { bufferWakeMessage },
  taskRoster: { settledTurnForSubagentFrame, applyBackgroundTaskRosterMessage },
  interruption: { failUnansweredRequest },
  streamFrames: { handleStreamEvent, consumeSystemFrame },
  taskFrames: { projectTaskFrame },
  toolFrames: { projectToolFrame },
  resultFrames: { handleRateLimit, handleResult },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly toolCalls: ClaudeToolCalls;
  readonly workflowMembers: ClaudeWorkflowMembers;
  readonly subagents: ClaudeSubagents;
  readonly responseStream: ClaudeResponseStream;
  readonly turnFinalization: ClaudeTurnFinalization;
  readonly wakeContinuations: ClaudeWakeContinuations;
  readonly taskRoster: ClaudeTaskRoster;
  readonly interruption: ClaudeInterruption;
  readonly streamFrames: ClaudeStreamFrames;
  readonly taskFrames: ClaudeTaskFrames;
  readonly toolFrames: ClaudeToolFrames;
  readonly resultFrames: ClaudeResultFrames;
}) {
  const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
    readonly replayed?: boolean;
  }) {
    const liveQuery = yield* Ref.get(queryContext);
    if (liveQuery?.query !== input.query) {
      return;
    }

    const message = input.message;
    if (message.type === "prompt_suggestion") {
      // Arrives after `result`; offer it only while the completed turn is still the latest.
      // A continuation can settle from buffered frames first, so its suggestion may be a user turn's.
      const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
      const text = message.suggestion.trim();
      if (
        settled !== undefined &&
        !isClaudeProviderContinuationTurn(settled.input) &&
        text.length > 0 &&
        (yield* Ref.get(activeTurn)) === null
      ) {
        yield* emitProviderEvent({
          type: "prompt_suggestion.updated",
          driver: CLAUDE_PROVIDER,
          threadId: settled.input.threadId,
          runId: settled.input.runId,
          text,
        });
      }
      return;
    }
    // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
    yield* trackClaudeMonitorCalls(message);
    yield* trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
    // Update before routing because the idle wake gate reads this.
    if (
      message.type === "system" &&
      message.subtype === "task_started" &&
      !isClaudeNonSubagentTask(message) &&
      (message.spawn_depth ?? 1) > 1
    ) {
      yield* Ref.update(nestedSubagentTaskIds, (current) =>
        current.has(message.task_id) ? current : new Set(current).add(message.task_id),
      );
    }
    if (message.type === "rate_limit_event") {
      return yield* handleRateLimit(message, liveQuery);
    }
    const context =
      (yield* Ref.get(activeTurn)) ??
      (yield* settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
    if (context === null) {
      if (isClaudeLocalCommandEcho(message)) {
        return;
      }
      yield* applyWorkflowProgressWithoutTurn(message);
      // Buffer wake evidence before clearing the task from the roster.
      if (message.type === "system" && message.subtype === "task_notification") {
        yield* bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
        yield* applyBackgroundTaskRosterMessage({
          nativeThreadId: liveQuery.nativeThreadId,
          message,
          activeContext: null,
        });
        const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
        const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
        const hasBufferedStart =
          (yield* Ref.get(wakeBuffers))
            .get(liveQuery.nativeThreadId)
            ?.messages.some(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                entry.task_id === message.task_id,
            ) ?? false;
        const canApplyOutcome =
          subagentStopOutcomes.has(message.task_id) ||
          (!hasBufferedStart && registered?.task.workflow === undefined);
        if (registered !== undefined && settled !== undefined && canApplyOutcome) {
          yield* discardBufferedSubagentStarts(liveQuery.nativeThreadId, message.task_id, message);
          yield* updateClaudeSubagentNode({
            context: settled,
            taskId: message.task_id,
            ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
            workflowFrame: message,
            nativeOutcome: message,
            result: message.summary,
            status: claudeTaskOutcome(message.status),
            onlyIfRunningInRun: registered.task.runId,
          });
        }
      } else {
        yield* applyBackgroundTaskRosterMessage({
          nativeThreadId: liveQuery.nativeThreadId,
          message,
          activeContext: null,
        });
        yield* bufferWakeMessage({ nativeThreadId: liveQuery.nativeThreadId, message });
      }
      return;
    }
    if (context === (yield* Ref.get(activeTurn))) {
      const lifecycle = claudePromptLifecycle(message);
      if (
        (message.type === "system" &&
          message.subtype === "status" &&
          message.status === "requesting") ||
        (lifecycle?.state === "started" && lifecycle.uuid === context.promptUuid)
      ) {
        context.stepTiming.startStep(yield* Clock.currentTimeMillis);
        const since = yield* DateTime.now;
        context.unansweredRequestSince = since;
        yield* failUnansweredRequest(context, since).pipe(
          Effect.delay(PROVIDER_RETRY_BUDGET_MS),
          Effect.forkIn(sessionScope),
        );
      } else if (
        // Background tasks from earlier turns keep streaming while the root request hangs.
        // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
        Reflect.get(message, "parent_tool_use_id") == null &&
        !(
          message.type === "system" &&
          message.subtype.startsWith("task_") &&
          !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
        )
      ) {
        context.unansweredRequestSince = undefined;
      }
    }
    const focusedPlugin = claudeFocusRequestedPanePlugin(message);
    if (focusedPlugin !== null && context === (yield* Ref.get(activeTurn))) {
      yield* Effect.logWarning("orchestration-v2.claude-mod-pane-focus-unsupported", {
        providerTurnId: context.providerTurnId,
        plugin: focusedPlugin,
      });
      liveQuery.stopping = true;
      yield* finalizeActiveTurn({
        context,
        status: "failed",
        completedAt: yield* DateTime.now,
        failure: makeProviderFailure({
          class: "provider_error",
          code: "claude_mod_ui_unsupported",
          message: `The Claude Code mod "${focusedPlugin}" is waiting for input in its terminal pane, which Prismux cannot show. Disable the mod for sessions run from Prismux, or run the task in the Claude Code terminal.`,
        }),
      });
      // Closing ends the CLI process and abandons the held tool call
      // without answering it. Not interrupt: the held CLI may never ack it.
      yield* liveQuery.query.close.pipe(Effect.ignore);
      return;
    }
    yield* trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });

    if (message.type === "stream_event" && !message.parent_tool_use_id) {
      return yield* handleStreamEvent(message, context);
    }
    // Snapshot text the stream did not deliver, once any of it streamed.
    const unstreamedSnapshotText: Array<string> = [];
    let streamedSnapshotReply: NonNullable<
      ActiveClaudeTurnContext["assistant"]["lastReply"]
    > | null = null;
    if (
      message.type === "assistant" &&
      !message.parent_tool_use_id &&
      !context.reasoning.snapshots.has(message.uuid)
    ) {
      context.reasoning.snapshots.add(message.uuid);
      // The SDK snapshots each completed block; count thinking blocks separately to preserve streamed ids.
      for (const block of message.message.content) {
        if (block.type === "text") {
          const assistant = context.assistant;
          const index = assistant.snapshotBlockIndex.get(message.message.id) ?? 0;
          assistant.snapshotBlockIndex.set(message.message.id, index + 1);
          const itemId = `${message.message.id}:text:${index}`;
          const streamed = assistant.streamItems.get(itemId);
          if (streamed === undefined) {
            unstreamedSnapshotText.push(block.text);
          } else {
            const text =
              streamed.text !== null && (!block.text || block.text === streamed.text)
                ? streamed.text
                : yield* assistantDeltas.complete({
                    turnId: context.nativeTurnId,
                    itemId,
                    ...(block.text ? { finalText: block.text } : {}),
                    emitEmpty: false,
                  });
            streamed.text = text;
            if (text.length > 0) {
              streamedSnapshotReply = {
                nativeItemId: itemId,
                text,
                startedAt: streamed.startedAt,
              };
            }
          }
        }
        if (block.type !== "thinking") {
          const update = context.reasoning.lastThinking;
          context.reasoning.lastThinking = null;
          if (
            block.type === "tool_use" &&
            update !== null &&
            update.messageId === message.message.id &&
            update.followsThinking &&
            claudeWritesUpdatesAsThinking(message.message.model)
          ) {
            yield* emitAssistantTextArtifacts({
              context,
              nativeItemId: update.itemId,
              text: update.text,
            });
          }
          continue;
        }
        const index = context.reasoning.snapshotBlockIndex.get(message.message.id) ?? 0;
        context.reasoning.snapshotBlockIndex.set(message.message.id, index + 1);
        const itemId = `${message.message.id}:thinking:${index}`;
        yield* ensureReasoningBlock(context, itemId);
        const finalText = block.thinking || context.reasoning.blocks.get(itemId)?.text;
        const completedText = yield* reasoningDeltas.complete({
          turnId: context.nativeTurnId,
          itemId,
          ...(finalText ? { finalText } : {}),
          emitEmpty: false,
        });
        const previous = context.reasoning.lastThinking;
        context.reasoning.lastThinking = completedText.trim()
          ? {
              messageId: message.message.id,
              itemId,
              text: completedText,
              followsThinking: previous !== null && previous.messageId === message.message.id,
            }
          : null;
      }
      // A repeated snapshot frame must not re-emit streamed text under its uuid.
      if (streamedSnapshotReply !== null && unstreamedSnapshotText.join("").length === 0) {
        context.assistant.emittedNativeItemIds.add(message.uuid);
      }
    }

    if (message.type === "assistant" && input.replayed !== true) {
      if (message.parent_tool_use_id === null) {
        // CLI notices and API errors arrive as assistant messages from "<synthetic>".
        if (message.message.model && message.message.model !== "<synthetic>") {
          context.rootModels.add(message.message.model);
          context.executedModel = resolveClaudeReportedModelSlug(
            modelCatalog.current,
            message.message.model,
          );
        }
        // Subagent uuids exist only in the sidechain transcript, so resume and fork cannot target them.
        context.nativeMessageCursor = message.uuid;
        context.latestAssistantRateLimit =
          message.error === "rate_limit" ? { type: null, resetAt: null } : null;
        if (message.error === "rate_limit" && isClaudeBlockedAssistantRateLimit(message)) {
          const info = message.api_error_params.rate_limit_info;
          const overageAllowed =
            info.overageStatus === "allowed" ||
            info.overageStatus === "allowed_warning" ||
            info.isUsingOverage === true ||
            info.overageInUse === true;
          if (!overageAllowed) {
            context.latestAssistantRateLimit = {
              type: typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown",
              resetAt: claudeUsageLimitResetAt(info.resetsAt),
            };
          }
        }
        if (message.error === "authentication_failed") {
          context.authenticationFailureMessage = claudeSignedOutMessage({
            configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
            cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
          });
        }
      }
    }
    if (
      (message.type === "system" || message.type === "conversation_reset") &&
      (yield* consumeSystemFrame(message, context))
    ) {
      return;
    }

    if (message.type === "assistant" && input.replayed !== true) {
      if (message.message.model !== "<synthetic>") {
        const now = yield* DateTime.now;
        yield* completeProviderRetry(context, now);
      }
      // CLI-generated <synthetic> frames report zero usage, not context usage.
      if (
        message.parent_tool_use_id === null &&
        message.message.usage != null &&
        message.message.model !== "<synthetic>"
      ) {
        const snapshotUsage = message.message.usage;
        const stream = context.streamUsage;
        if (stream === null || stream.messageId !== message.message.id) {
          context.streamUsage = { messageId: message.message.id, usage: snapshotUsage };
          yield* emitContextUsage(context, snapshotUsage);
        } else if (
          stream.usage !== null &&
          claudeMessageInputTokens(stream.usage) <= 0 &&
          claudeMessageInputTokens(snapshotUsage) > 0
        ) {
          stream.usage = {
            ...snapshotUsage,
            output_tokens: Math.max(
              optionalClaudeUsageTokenCount(snapshotUsage.output_tokens) ?? 0,
              optionalClaudeUsageTokenCount(stream.usage.output_tokens) ?? 0,
            ),
          };
          yield* emitContextUsage(context, stream.usage);
        }
      }
      const parentToolUseId = message.parent_tool_use_id;
      const snapshotModel =
        typeof message.message.model === "string" ? message.message.model.trim() : "";
      // "<synthetic>" identifies CLI notices, not the subagent model.
      const model =
        snapshotModel.length === 0 || snapshotModel === "<synthetic>"
          ? undefined
          : canonicalClaudeSubagentModel(modelCatalog.current, snapshotModel);
      if (parentToolUseId !== null && model !== undefined) {
        const subagent = yield* resolveSubagentByToolUseId(context, parentToolUseId);
        if (subagent === undefined) {
          rememberPendingClaudeSubagentLaunch(pendingSubagentLaunchesByToolUseId, parentToolUseId, {
            model,
          });
        } else if (subagent.task.status === "running" && subagent.task.model !== model) {
          yield* updateClaudeSubagentNode({
            context,
            taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
            toolUseId: parentToolUseId,
            model,
            status: subagent.task.status,
          });
        }
      }
    }

    const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
    if (
      frameParentToolUseId !== null &&
      (yield* resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
    ) {
      const droppedToolUseId = yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
        const frames = current.get(frameParentToolUseId) ?? [];
        if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
          return [frameParentToolUseId, current] as const;
        }
        const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
        const oldest = next.keys().next();
        if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
          next.delete(oldest.value);
          return [oldest.value, next] as const;
        }
        return [null, next] as const;
      });
      if (droppedToolUseId !== null) {
        yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
          providerTurnId: context.providerTurnId,
          parentToolUseId: droppedToolUseId,
        });
      }
      return;
    }

    if (isClaudeBackgroundTasksChangedMessage(message)) {
      yield* applyBackgroundTaskRosterMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
        activeContext: context,
      });
      return;
    }
    yield* projectTaskFrame(message, context, liveQuery);

    yield* projectToolFrame(message, context, liveQuery);

    const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
    if (message.type === "assistant" && assistantParentToolUseId !== null) {
      const thinking = message.message.content.flatMap((block) =>
        block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
      );
      const subagent =
        thinking.length === 0
          ? undefined
          : yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
      if (subagent !== undefined) {
        yield* emitSubagentThinking(
          subagentProjectionTarget(subagent),
          message,
          yield* DateTime.now,
        );
      }
    }
    const assistantText = assistantTextFromSdkMessage(message);
    if (message.type === "assistant" && assistantParentToolUseId === null) {
      context.assistant.lastReply = streamedSnapshotReply;
    }
    if (
      assistantText !== null &&
      assistantText.text.length > 0 &&
      assistantParentToolUseId !== null
    ) {
      const subagent = yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
      if (subagent === undefined) {
        return;
      }
      const now = yield* DateTime.now;
      const nativeMessageId =
        message.type === "assistant" && typeof message.message.id === "string"
          ? message.message.id
          : null;
      subagent.lastAssistantText =
        nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
          ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
          : assistantText.text;
      subagent.lastAssistantMessageId = nativeMessageId;
      yield* emitSubagentConversationMessage({
        nativeItemId: assistantText.nativeItemId,
        threadId: subagent.childThreadId,
        rootNodeId: subagent.childRootNodeId,
        role: "assistant",
        text: assistantText.text,
        ordinal: ++subagent.nextChildItemOrdinal,
        now,
      });
      return;
    }
    if (isClaudeGoalAcknowledgement(message)) {
      // The CLI repeats a local command's output as the turn's result text.
      if (assistantText !== null) {
        context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
      }
      return;
    }
    // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
    // synthetic assistant message. The compaction item reports that outcome; it is not a
    // reply.
    if (
      message.type === "assistant" &&
      "local_command_source" in message &&
      isCompactionCommandMessage({ role: "user", ...context.input.message })
    ) {
      return;
    }
    if (assistantText !== null && assistantText.text.length > 0) {
      const text =
        streamedSnapshotReply === null ? assistantText.text : unstreamedSnapshotText.join("");
      if (text.length === 0) return;
      const startedAt = yield* emitAssistantTextArtifacts({
        context,
        nativeItemId: assistantText.nativeItemId,
        text,
      });
      if (startedAt !== undefined) {
        context.assistant.lastReply = {
          nativeItemId: assistantText.nativeItemId,
          text,
          startedAt,
        };
      }
      return;
    }

    if (
      isClaudeTaskNotificationOriginResult(message) &&
      !isClaudeProviderContinuationTurn(context.input) &&
      message.num_turns === 0
    ) {
      yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
        providerTurnId: context.providerTurnId,
        num_turns: message.num_turns,
        stop_reason: message.stop_reason,
        terminal_reason: message.terminal_reason,
        uuid: message.uuid,
        session_id: message.session_id,
        createdBy: context.input.message.createdBy,
        creationSource: context.input.message.creationSource,
      });
      return;
    }

    if (
      isClaudeTaskNotificationOriginResult(message) &&
      !isClaudeProviderContinuationTurn(context.input)
    ) {
      yield* clearWakeReports(liveQuery.nativeThreadId);
      yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
        providerTurnId: context.providerTurnId,
        num_turns: message.num_turns,
        stop_reason: message.stop_reason,
        terminal_reason: message.terminal_reason,
        uuid: message.uuid,
        session_id: message.session_id,
        createdBy: context.input.message.createdBy,
        creationSource: context.input.message.creationSource,
      });
    }

    const resultText =
      message.type === "result" &&
      ((message.subtype === "success" && message.is_error) ||
        terminalStatusFromResult(message) === "failed")
        ? null
        : resultTextFromSdkMessage(message);
    if (
      // A /compact's result text reports the compaction ("Not enough messages to
      // compact."), which its compaction item already carries; it is not a reply.
      !(
        message.type === "result" &&
        message.subtype === "success" &&
        message.local_command === "compact"
      ) &&
      context.assistant.emittedNativeItemIds.size === 0 &&
      context.assistant.fallbackText.length === 0 &&
      resultText !== null &&
      resultText.text.length > 0 &&
      !context.assistant.noticeTexts.has(resultText.text) &&
      !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
    ) {
      context.assistant.fallbackText = resultText.text;
      context.assistant.fallbackNativeItemId = resultText.nativeItemId;
    }

    if (message.type === "result") {
      return yield* handleResult(message, context, liveQuery);
    }
  });
  return { handleSdkMessageFrame } as const;
}

export type ClaudeSdkFrames = ReturnType<typeof makeClaudeSdkFrames>;
