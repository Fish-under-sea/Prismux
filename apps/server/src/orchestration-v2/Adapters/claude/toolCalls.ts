import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@prismux/core-shared/toolActivity";
import { isWorkspaceImagePreviewPath } from "@prismux/core-shared/filePreview";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type {
  ActiveClaudeTurnContext,
  ActiveClaudeToolCall,
  ActiveClaudeSubagent,
  ClaudeSubagentProjectionTarget,
} from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import {
  type ClaudeToolClassification,
  type ClaudeNativeToolInput,
  type ClaudeNativeToolOutput,
  type ClaudeToolPresentation,
  firstStringInputField,
  claudeNativeToolInputValue,
  webSearchPatternsFromClaudeTool,
  webSearchResultsFromClaudeOutput,
  claudeNativeToolOutputValue,
  claudeCommandOutputText,
  claudeFileChangeText,
  claudeNativeToolOutputText,
  commandInputFromClaudeTool,
  fileNameFromClaudeTool,
  withoutTrailingHighSurrogate,
  WEB_FETCH_SNIPPET_MAX_CHARS,
  NO_CLAUDE_NATIVE_TOOL_OUTPUT,
  classifyClaudeNativeTool,
  type ClaudeToolResultContentBlock,
  claudeToolNonExecutionKind,
  isClaudeToolResultError,
} from "./nativeTools.ts";

export function makeClaudeToolCalls(
  { idAllocator }: ClaudeAdapterEnvironment,
  {
    sessionSubagentTaskIdsByToolUseId,
    sessionSubagentsByTaskId,
    subagentToolCalls,
    interruptedTurns,
    stopTaskOutputTail,
    settledTurnByNativeThread,
  }: ClaudeSessionState,
  { emitProviderEvent, resolveItemOrdinal }: ClaudeEvents,
) {
  const buildToolCallArtifacts = (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly classification: ClaudeToolClassification;
    readonly toolInput: ClaudeNativeToolInput;
    readonly threadId: ThreadId;
    readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
    readonly ordinal: number;
    readonly output: ClaudeNativeToolOutput;
    readonly status: Extract<
      OrchestrationV2TurnItem["status"],
      "running" | "completed" | "failed" | "interrupted" | "cancelled"
    >;
    readonly startedAt: DateTime.Utc;
    readonly updatedAt: DateTime.Utc;
    readonly presentation: ClaudeToolPresentation | undefined;
    readonly toolNonExecutionKind?: string;
  }) => {
    const completedAt = input.status === "running" ? null : input.updatedAt;
    const nodeId = idAllocator.derive.nodeFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: input.nativeItemId,
    });
    const turnItemId = idAllocator.derive.turnItemFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: input.nativeItemId,
    });
    const nativeItemRef = {
      driver: CLAUDE_PROVIDER,
      nativeId: input.nativeItemId,
      strength: "strong" as const,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: input.threadId,
      runId: input.runId,
      parentNodeId: input.parentNodeId,
      rootNodeId: input.rootNodeId,
      kind: "tool_call",
      status: input.status,
      countsForRun: false,
      providerThreadId:
        input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
      providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: input.startedAt,
      completedAt,
    };
    const readPath = ["read", "read file"].includes(input.classification.normalizedName)
      ? firstStringInputField(input.toolInput, ["file_path", "path"])?.trim()
      : undefined;
    const nativeToolInput = claudeNativeToolInputValue(input.toolInput);
    const searchTitle = ["grep", "glob", "ls"].includes(input.classification.normalizedName)
      ? formatSearchToolLabel({
          input:
            nativeToolInput !== null &&
            typeof nativeToolInput === "object" &&
            !Array.isArray(nativeToolInput)
              ? (nativeToolInput as Record<string, unknown>)
              : undefined,
        })
      : undefined;
    const itemBase = {
      ...(input.toolNonExecutionKind === undefined
        ? {}
        : { toolNonExecutionKind: input.toolNonExecutionKind }),
      id: turnItemId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId,
      providerThreadId:
        input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
      providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
      nativeItemRef,
      parentItemId: null,
      ordinal: input.ordinal,
      status: input.status,
      title:
        readPath !== undefined
          ? formatReadToolLabel(readPath)
          : (searchTitle ??
            dynamicToolTitle(input.toolName, nativeToolInput) ??
            input.presentation?.title ??
            null),
      startedAt: input.startedAt,
      completedAt,
      updatedAt: input.updatedAt,
    } satisfies Pick<
      OrchestrationV2TurnItem,
      | "id"
      | "threadId"
      | "runId"
      | "nodeId"
      | "providerThreadId"
      | "providerTurnId"
      | "nativeItemRef"
      | "parentItemId"
      | "ordinal"
      | "status"
      | "title"
      | "startedAt"
      | "completedAt"
      | "updatedAt"
    >;
    const viewedImagePath =
      readPath &&
      readPath.length <= 4096 &&
      !/[\r\n]/.test(readPath) &&
      isWorkspaceImagePreviewPath(readPath)
        ? readPath
        : undefined;
    const itemType = input.classification.itemType;
    const webSearchPatterns = webSearchPatternsFromClaudeTool({
      toolInput: input.toolInput,
      output: input.output,
    });
    const webSearchResults = webSearchResultsFromClaudeOutput(input.output);
    const webFetchUrl = firstStringInputField(input.toolInput, ["url"])?.trim();
    const outputValue = claudeNativeToolOutputValue(input.output);
    const outputText =
      itemType === "command_execution"
        ? claudeCommandOutputText(input.output)
        : itemType === "file_change"
          ? claudeFileChangeText(input.output)
          : claudeNativeToolOutputText(input.output);
    const turnItem: OrchestrationV2TurnItem =
      itemType === "command_execution"
        ? {
            ...itemBase,
            type: "command_execution",
            input: commandInputFromClaudeTool(input.toolName, input.toolInput),
            ...(outputText.length === 0 ? {} : { output: outputText }),
          }
        : itemType === "file_change"
          ? {
              ...itemBase,
              type: "file_change",
              fileName: fileNameFromClaudeTool(input.toolName, input.toolInput),
              ...(outputText.length === 0 ? {} : { diffStr: outputText }),
            }
          : itemType === "web_search"
            ? {
                ...itemBase,
                type: "web_search",
                ...(webSearchPatterns.length === 0 ? {} : { patterns: [...webSearchPatterns] }),
                ...(webSearchResults.length > 0
                  ? { results: [...webSearchResults] }
                  : input.classification.normalizedName === "webfetch" &&
                      outputText.trim().length > 0
                    ? {
                        results: [
                          {
                            ...(webFetchUrl === undefined ? {} : { url: webFetchUrl }),
                            snippet: withoutTrailingHighSurrogate(
                              outputText.slice(0, WEB_FETCH_SNIPPET_MAX_CHARS),
                            ),
                          },
                        ],
                      }
                    : {}),
              }
            : {
                ...itemBase,
                type: "dynamic_tool",
                ...(input.presentation?.toolIcon === undefined
                  ? {}
                  : { toolIcon: input.presentation.toolIcon }),
                ...(input.presentation?.toolSource === undefined
                  ? {}
                  : { toolSource: input.presentation.toolSource }),
                toolName: input.toolName,
                ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
                input: claudeNativeToolInputValue(input.toolInput),
                ...(outputValue === undefined ? {} : { output: outputValue }),
              };
    return { node, turnItem };
  };

  const emitToolCallArtifacts = Effect.fnUntraced(function* (artifacts: {
    readonly node: OrchestrationV2ExecutionNode;
    readonly turnItem: OrchestrationV2TurnItem;
  }) {
    yield* emitProviderEvent({
      type: "node.updated",
      driver: CLAUDE_PROVIDER,
      node: artifacts.node,
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: artifacts.turnItem,
    });
  });

  const resolveSubagentByToolUseId = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    toolUseId: string,
  ) {
    const taskId = (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(toolUseId);
    const registered =
      taskId === undefined ? undefined : (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    return registered ?? context.subagentsByToolUseId.get(toolUseId);
  });

  const findToolCall = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
    context.toolCalls.get(nativeItemId) ?? subagentToolCalls.get(nativeItemId);
  const toolCallsFor = (context: ActiveClaudeTurnContext, toolCall: ActiveClaudeToolCall) =>
    toolCall.runId === null ? subagentToolCalls : context.toolCalls;

  const ensureToolCallStarted = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly toolInput: ClaudeNativeToolInput;
    readonly parentToolUseId: string | null;
    readonly presentation?: ClaudeToolPresentation | undefined;
  }) {
    const existing = findToolCall(input.context, input.nativeItemId);
    if (existing !== undefined) {
      // Permission callbacks can start calls before assistant frames provide their display name and icon.
      if (input.presentation === undefined || existing.presentation !== undefined) {
        return existing;
      }
      const presented = { ...existing, presentation: input.presentation };
      toolCallsFor(input.context, presented).set(input.nativeItemId, presented);
      const updatedAt = yield* DateTime.now;
      yield* emitToolCallArtifacts(
        buildToolCallArtifacts({
          context: input.context,
          nativeItemId: presented.nativeItemId,
          toolName: presented.toolName,
          classification: presented.classification,
          toolInput: presented.input,
          threadId: presented.threadId,
          runId: presented.runId,
          rootNodeId: presented.rootNodeId,
          parentNodeId: presented.parentNodeId,
          ordinal: presented.ordinal,
          output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
          status: "running",
          startedAt: presented.startedAt,
          updatedAt,
          presentation: input.presentation,
        }),
      );
      return presented;
    }
    const subagent =
      input.parentToolUseId === null
        ? undefined
        : yield* resolveSubagentByToolUseId(input.context, input.parentToolUseId);
    const call = {
      nativeItemId: input.nativeItemId,
      toolName: input.toolName,
      toolInput: input.toolInput,
      presentation: input.presentation,
      startedAt: yield* DateTime.now,
    };
    if (subagent !== undefined) {
      return yield* startSubagentToolCall(subagentProjectionTarget(subagent), call);
    }
    return yield* startToolCall({
      ...call,
      context: input.context,
      threadId: input.context.input.threadId,
      runId: input.context.input.runId,
      rootNodeId: input.context.input.rootNodeId,
      ordinal: yield* resolveItemOrdinal(input.context, input.nativeItemId),
      registry: input.context.toolCalls,
    });
  });

  const startToolCall = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly toolInput: ClaudeNativeToolInput;
    readonly presentation: ClaudeToolPresentation | undefined;
    readonly threadId: ThreadId;
    readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly ordinal: number;
    readonly startedAt: DateTime.Utc;
    readonly registry: Map<string, ActiveClaudeToolCall>;
  }) {
    const toolCall: ActiveClaudeToolCall = {
      nativeItemId: input.nativeItemId,
      toolName: input.toolName,
      classification: classifyClaudeNativeTool(input.toolName),
      input: input.toolInput,
      threadId: input.threadId,
      runId: input.runId,
      rootNodeId: input.rootNodeId,
      parentNodeId: input.rootNodeId,
      ordinal: input.ordinal,
      startedAt: input.startedAt,
      ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
    };
    input.registry.set(input.nativeItemId, toolCall);
    yield* emitToolCallArtifacts(
      buildToolCallArtifacts({
        context: input.context,
        nativeItemId: toolCall.nativeItemId,
        toolName: toolCall.toolName,
        classification: toolCall.classification,
        toolInput: toolCall.input,
        threadId: toolCall.threadId,
        runId: toolCall.runId,
        rootNodeId: toolCall.rootNodeId,
        parentNodeId: toolCall.parentNodeId,
        ordinal: toolCall.ordinal,
        output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
        status: "running",
        startedAt: toolCall.startedAt,
        updatedAt: toolCall.startedAt,
        presentation: input.presentation,
      }),
    );
    return toolCall;
  });

  const subagentProjectionTarget = (
    subagent: ActiveClaudeSubagent,
  ): ClaudeSubagentProjectionTarget => ({
    childThreadId: subagent.childThreadId,
    childRootNodeId: subagent.childRootNodeId,
    nextOrdinal: () => ++subagent.nextChildItemOrdinal,
    toolCalls: subagentToolCalls,
  });

  const startSubagentToolCall = (
    target: ClaudeSubagentProjectionTarget,
    call: {
      readonly nativeItemId: string;
      readonly toolName: string;
      readonly toolInput: ClaudeNativeToolInput;
      readonly presentation: ClaudeToolPresentation | undefined;
      readonly startedAt: DateTime.Utc;
    },
  ) =>
    startToolCall({
      ...call,
      context: null,
      threadId: target.childThreadId,
      runId: null,
      rootNodeId: target.childRootNodeId,
      ordinal: target.nextOrdinal(),
      registry: target.toolCalls,
    });

  const settleToolCall = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly toolCall: ActiveClaudeToolCall;
    readonly registry: Map<string, ActiveClaudeToolCall>;
    readonly message: SDKMessage;
    readonly toolResult: ClaudeToolResultContentBlock;
    readonly output: ClaudeNativeToolOutput;
    readonly completedAt: DateTime.Utc;
    readonly stopped?: boolean;
  }) {
    const { toolCall } = input;
    const toolNonExecutionKind = claudeToolNonExecutionKind(
      input.message,
      input.toolResult.tool_use_id,
    );
    // Stop denial metadata distinguishes cancelled work from a real error
    // that happens to arrive after the turn was interrupted.
    const stopped =
      input.stopped === true ||
      (toolNonExecutionKind === "user-rejected" &&
        input.context !== null &&
        (yield* Ref.get(interruptedTurns)).has(input.context.providerTurnId));
    yield* stopTaskOutputTail(toolCall.nativeItemId);
    yield* emitToolCallArtifacts(
      buildToolCallArtifacts({
        context: input.context,
        nativeItemId: toolCall.nativeItemId,
        toolName: toolCall.toolName,
        classification: toolCall.classification,
        toolInput: toolCall.input,
        threadId: toolCall.threadId,
        runId: toolCall.runId,
        rootNodeId: toolCall.rootNodeId,
        parentNodeId: toolCall.parentNodeId,
        ordinal: toolCall.ordinal,
        output: input.output,
        status:
          toolNonExecutionKind === "cancelled" || toolNonExecutionKind === "interrupted"
            ? toolNonExecutionKind
            : isClaudeToolResultError(input.toolResult)
              ? stopped
                ? "interrupted"
                : "failed"
              : "completed",
        ...(toolNonExecutionKind === undefined ? {} : { toolNonExecutionKind }),
        startedAt: toolCall.startedAt,
        updatedAt: input.completedAt,
        presentation: toolCall.presentation,
      }),
    );
    input.registry.delete(toolCall.nativeItemId);
  });

  const endToolCalls = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
    readonly status: Extract<
      OrchestrationV2ProviderTurn["status"],
      "interrupted" | "failed" | "cancelled"
    >;
    readonly completedAt: DateTime.Utc;
  }) {
    for (const toolCall of input.toolCalls) {
      yield* stopTaskOutputTail(toolCall.nativeItemId);
      yield* emitToolCallArtifacts(
        buildToolCallArtifacts({
          context: input.context,
          nativeItemId: toolCall.nativeItemId,
          toolName: toolCall.toolName,
          classification: toolCall.classification,
          toolInput: toolCall.input,
          threadId: toolCall.threadId,
          runId: toolCall.runId,
          rootNodeId: toolCall.rootNodeId,
          parentNodeId: toolCall.parentNodeId,
          ordinal: toolCall.ordinal,
          output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
          status: input.status,
          startedAt: toolCall.startedAt,
          updatedAt: input.completedAt,
          presentation: toolCall.presentation,
        }),
      );
    }
  });
  const endSubagentCallsOfClosedQuery = Effect.fnUntraced(function* (
    nativeThreadId: string,
    status: "interrupted" | "failed",
  ) {
    const settled = settledTurnByNativeThread.get(nativeThreadId);
    if (settled === undefined || subagentToolCalls.size === 0) {
      return;
    }
    yield* endToolCalls({
      context: settled,
      toolCalls: [...subagentToolCalls.values()],
      status,
      completedAt: yield* DateTime.now,
    });
    subagentToolCalls.clear();
  });
  return {
    endToolCalls,
    startSubagentToolCall,
    settleToolCall,
    findToolCall,
    endSubagentCallsOfClosedQuery,
    resolveSubagentByToolUseId,
    ensureToolCallStarted,
    toolCallsFor,
    subagentProjectionTarget,
  } as const;
}

export type ClaudeToolCalls = ReturnType<typeof makeClaudeToolCalls>;
