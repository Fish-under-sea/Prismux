import {
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  parseGoalCommand,
  type ThreadId,
  type CommandId,
  type MessageId,
  type OrchestrationV2AppThread,
} from "@prismux/core-contracts";
import { expandAssistantCitationsForProvider } from "@prismux/core-shared/assistantCitations";
import * as Effect from "effect/Effect";
import { isNativeMaintenanceCommand } from "../../../CommandPolicy.ts";
import type { PendingOrchestrationEffectV2 } from "../../../EffectOutbox.ts";
import { isPlaceholderThreadTitle } from "../../../placeholderThreadTitle.ts";
import { OrchestratorCommandRejectedError, OrchestratorDispatchError } from "../contracts.ts";

export const ensureSteeringMessage = Effect.fn("Orchestrator.ensureSteeringMessage")(function* (
  command: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
  >,
  message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">,
) {
  if (
    expandAssistantCitationsForProvider(message.text).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  ) {
    return yield* new OrchestratorCommandRejectedError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
    });
  }
  if (isNativeMaintenanceCommand(message)) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause:
        message.text.trim().toLowerCase() === "/compact"
          ? "Context compaction must run as a separate turn. Queue it or wait for the active turn to finish."
          : "Signing out must run as a separate turn. Queue it or wait for the active turn to finish.",
    });
  }
  if (parseGoalCommand(message) !== null) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause:
        "Goal commands must run as a separate turn. Queue it or wait for the active turn to finish.",
    });
  }
});

// 首条消息若另发命令，新线程会先以无运行状态提交，各客户端在消息到达前都会显示空闲。
export function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

// 变更工作区会解除会话绑定，可能立即结算发起运行。若续发消息另行排队，
// 委派任务可能提前报告结果。
export function metadataUpdateContinuation(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  return command.continuation === undefined
    ? undefined
    : {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: command.continuation.messageId,
        text: command.continuation.text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      };
}

export function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

export function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// 客户端以首条消息创建线程。空线程只有默认标题或代理占位标题，其他标题均为主动命名。
// 分叉或旁聊的初始标题会由首条消息替换，只有主动重命名才能保留。
export function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  if (thread.titleRenamed === true) return true;
  const title = thread.title.trim();
  return (
    thread.forkedFrom === null &&
    thread.lineage.sideChat !== true &&
    title.length > 0 &&
    title !== "New thread" &&
    !isPlaceholderThreadTitle(title) &&
    title !== titleSeed?.trim()
  );
}
