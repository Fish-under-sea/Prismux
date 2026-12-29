import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAgentSdkQuerySession } from "./queryProtocol.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSdkFrames } from "./sdkFrames.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";
import type { ClaudeWakeContinuations } from "./wakeContinuations.ts";
import {
  claudeEchoedPromptUuids,
  claudePromptLifecycle,
  isClaudePromptEchoGatedFrame,
  claudeFrameToolUseIds,
  isClaudeResultForOtherTurn,
  isClaudeTaskNotificationOriginResult,
} from "./promptLifecycle.ts";
import { isClaudeRootTurnFrame } from "./taskMessages.ts";
import {
  parentToolUseIdFromSdkMessage,
  claudeToolUseBlocksFromAssistantMessage,
} from "./nativeTools.ts";

export function makeClaudeMessageRouting({
  sessionState: {
    sessionSubagentsByTaskId,
    sessionSubagentTaskIdsByToolUseId,
    pendingSubagentFramesByToolUseId,
    queryContext,
    activeTurn,
  },
  turnEvents: { completeProviderRetry },
  backgroundTasks: { clearWakeReports },
  turnFinalization: { markSteersAccepted, finalizeActiveTurn },
  wakeContinuations: { bufferWakeMessage },
  sdkFrames: { handleSdkMessageFrame },
}: {
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly turnFinalization: ClaudeTurnFinalization;
  readonly wakeContinuations: ClaudeWakeContinuations;
  readonly sdkFrames: ClaudeSdkFrames;
}) {
  const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
    if (
      message.type !== "system" ||
      (message.subtype !== "task_started" &&
        message.subtype !== "task_progress" &&
        message.subtype !== "task_notification") ||
      message.tool_use_id === undefined ||
      !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
    ) {
      return [];
    }
    const toolUseId = message.tool_use_id;
    const taskId = message.task_id;
    yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
      current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
    );
    return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
      const frames = current.get(toolUseId);
      if (frames === undefined) {
        return [[] as ReadonlyArray<SDKMessage>, current] as const;
      }
      const next = new Map(current);
      next.delete(toolUseId);
      return [frames, next] as const;
    });
  });

  const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    if (input.message.type !== "system" || input.message.subtype !== "task_started") {
      for (const message of yield* takeReleasableSubagentFrames(input.message)) {
        yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
      }
    }
    yield* handleSdkMessageFrame(input);
    for (const message of yield* takeReleasableSubagentFrames(input.message)) {
      yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
    }
  });

  const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
    new Set(
      context.heldRootFrames.flatMap((frame) =>
        parentToolUseIdFromSdkMessage(frame) === null
          ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
          : [],
      ),
    );

  const releaseHeldRootFrames = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
    context.promptEcho = "confirmed";
    const liveQuery = yield* Ref.get(queryContext);
    const held = context.heldRootFrames.splice(0);
    if (liveQuery === null) {
      return;
    }
    for (const message of held) {
      yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
    }
  });

  const handleSdkMessage = Effect.fnUntraced(function* (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) {
    const message = input.message;
    const context = yield* Ref.get(activeTurn);
    const liveQuery = yield* Ref.get(queryContext);
    // The API answering again is recovery; a long text or tool input block emits nothing
    // else. Judged here, in arrival order: held and buffered frames are handled later.
    if (
      context !== null &&
      liveQuery?.query === input.query &&
      message.type === "stream_event" &&
      message.event.type === "message_start"
    ) {
      yield* completeProviderRetry(context, yield* DateTime.now);
    }
    if (context !== null && context.pendingSteers.size > 0 && liveQuery?.query === input.query) {
      yield* markSteersAccepted(context, message);
    }
    if (
      context?.promptUuid === null &&
      liveQuery?.query === input.query &&
      isClaudeRootTurnFrame(message)
    ) {
      context.nativeWakeStarted = true;
    }
    if (
      context === null ||
      context.promptUuid === null ||
      context.promptEcho === "confirmed" ||
      liveQuery?.query !== input.query
    ) {
      yield* handleRoutedSdkMessage(input);
      return;
    }
    if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
      if (liveQuery.promptEchoMode === "unknown" || liveQuery.promptEchoMode === "acknowledged") {
        liveQuery.promptEchoMode =
          message.type !== "result" && context.gatedFramesBeforeEcho === 0
            ? "early"
            : "result_only";
      }
      yield* releaseHeldRootFrames(context);
      yield* handleRoutedSdkMessage(input);
      return;
    }
    const lifecycle = claudePromptLifecycle(message);
    if (lifecycle?.uuid === context.promptUuid) {
      if (liveQuery.promptEchoMode === "unknown") {
        liveQuery.promptEchoMode = "acknowledged";
      }
      if (lifecycle.state === "started") {
        context.promptStarted = true;
      }
      // Previously recorded prompt uuids complete without starting a turn.
      if (lifecycle.state === "completed" && !context.promptStarted) {
        yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
          providerTurnId: context.providerTurnId,
          promptUuid: context.promptUuid,
        });
        yield* finalizeActiveTurn({
          context,
          status: "failed",
          completedAt: yield* DateTime.now,
          failure: makeProviderFailure({
            class: "provider_error",
            message: "Claude acknowledged the message but never started a turn for it.",
          }),
        });
        return;
      }
    }
    if (!isClaudePromptEchoGatedFrame(message)) {
      if (
        context.heldRootFrames.length > 0 &&
        claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
      ) {
        context.heldRootFrames.push(message);
        return;
      }
      yield* handleRoutedSdkMessage(input);
      return;
    }
    context.gatedFramesBeforeEcho += 1;
    if (
      message.type === "result" &&
      isClaudeResultForOtherTurn({
        message,
        promptUuid: context.promptUuid,
        steerUuids: context.steerUuids,
        promptEchoMode: liveQuery.promptEchoMode,
      })
    ) {
      const held = context.heldRootFrames.splice(0);
      context.gatedFramesBeforeEcho = 0;
      if (message.num_turns === 0) {
        context.heldRootFrames.push(...held);
        yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
          providerTurnId: context.providerTurnId,
          origin: message.origin?.kind,
          uuid: message.uuid,
        });
        return;
      }
      if (liveQuery.promptEchoMode === "early") {
        yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
          providerTurnId: context.providerTurnId,
          origin: message.origin?.kind,
          heldFrames: held.length,
        });
        for (const frame of [...held, message]) {
          yield* bufferWakeMessage({
            nativeThreadId: liveQuery.nativeThreadId,
            message: frame,
          });
        }
        return;
      }
      // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
      if (isClaudeTaskNotificationOriginResult(message)) {
        yield* clearWakeReports(liveQuery.nativeThreadId);
      }
      yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
        providerTurnId: context.providerTurnId,
        origin: message.origin?.kind,
        num_turns: message.num_turns,
        uuid: message.uuid,
      });
      return;
    }
    if (liveQuery.promptEchoMode !== "early") {
      yield* handleRoutedSdkMessage(input);
      return;
    }
    if (message.type !== "result") {
      context.heldRootFrames.push(message);
      return;
    }
    yield* releaseHeldRootFrames(context);
    yield* handleRoutedSdkMessage(input);
  });
  return { releaseHeldRootFrames, heldToolUseIds, handleSdkMessage } as const;
}

export type ClaudeMessageRouting = ReturnType<typeof makeClaudeMessageRouting>;
