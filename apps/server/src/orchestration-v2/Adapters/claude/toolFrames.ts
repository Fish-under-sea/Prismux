import { parseClaudeWorkflowRunHandles } from "../claudeWorkflowProgress.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { mcpToolPresentation } from "@prismux/provider-core/server/mcpToolPresentation";
import type { ActiveClaudeTurnContext, ClaudeLiveQueryContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeMcpApps } from "./mcpApps.ts";
import type { ClaudePlans } from "./plans.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeSubagents } from "./subagents.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import {
  claudeTodoSteps,
  CLAUDE_TASK_TOOL_NAMES,
  claudeTaskField,
  readClaudeTaskList,
  applyClaudeTaskTool,
  claudeTaskSteps,
} from "./taskList.ts";
import {
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeNativeToolInputFromUnknown,
  parentToolUseIdFromSdkMessage,
  claudeToolResultEntriesFromMessage,
  claudeNativeToolOutputValue,
  claudeToolResultSettlesSubagent,
  claudeSubagentResultText,
  isClaudeToolResultError,
  toolNameFromClaudeToolResult,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
  claudeToolNonExecutionKind,
  claudeNativeToolInputValue,
} from "./nativeTools.ts";
import { rememberClaudeSubagentLaunch } from "./subagentLaunch.ts";
import { withoutForgedMcpApp } from "./mcpTools.ts";

export function makeClaudeToolFrames({
  adapterEnvironment: { modelCatalog, adapterOptions, fileSystem, path },
  sessionState: {
    pendingSubagentLaunchesByToolUseId,
    heldProposedPlansByToolUseId,
    taskListsByNativeThread,
  },
  toolCalls: {
    ensureToolCallStarted,
    resolveSubagentByToolUseId,
    findToolCall,
    settleToolCall,
    toolCallsFor,
  },
  mcpApps: { captureClaudeMcpApp },
  subagents: { updateClaudeSubagentNode },
  plans: { emitClaudePlanProjection },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly toolCalls: ClaudeToolCalls;
  readonly mcpApps: ClaudeMcpApps;
  readonly subagents: ClaudeSubagents;
  readonly plans: ClaudePlans;
}) {
  function* projectToolFrame(
    message: SDKMessage,
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
  ) {
    const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
      const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
      if (toolUse.name === "Agent") {
        rememberClaudeSubagentLaunch(
          modelCatalog.current,
          context,
          pendingSubagentLaunchesByToolUseId,
          toolUse.id,
          nativeToolInput,
          parentToolUseIdFromSdkMessage(message),
        );
        continue;
      }
      if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
        yield* emitClaudePlanProjection({
          context,
          nativeItemId: toolUse.id,
          kind: "todo_list",
          steps: claudeTodoSteps(nativeToolInput),
        }).pipe(Effect.orDie);
      }
      yield* ensureToolCallStarted({
        context,
        nativeItemId: toolUse.id,
        toolName: toolUse.name,
        toolInput: nativeToolInput,
        parentToolUseId: parentToolUseIdFromSdkMessage(message),
        presentation:
          toolPresentations.get(toolUse.id) ??
          mcpToolPresentation({
            toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
          }),
      });
      const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
      if (heldPlan !== undefined) {
        heldProposedPlansByToolUseId.delete(toolUse.id);
        yield* emitClaudePlanProjection({
          context,
          nativeItemId: toolUse.id,
          kind: "proposed_plan",
          markdown: heldPlan,
        }).pipe(Effect.orDie);
      }
    }

    for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
      // A foreground fork's stream opens with a placeholder result for its own launch call.
      if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
      const subagent = yield* resolveSubagentByToolUseId(context, toolResult.tool_use_id);
      const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
      if (subagent !== undefined && runHandles !== undefined) {
        yield* updateClaudeSubagentNode({
          context,
          taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
          toolUseId: toolResult.tool_use_id,
          workflowRunHandles: runHandles,
          status: "running",
        });
      }
      // Resume tool results only acknowledge delivery; only Agent launch results may settle subagents.
      // Agent tool_uses project as subagent rows and never enter toolCalls.
      if (subagent !== undefined && findToolCall(context, toolResult.tool_use_id) === undefined) {
        if (!claudeToolResultSettlesSubagent(toolResult, output)) continue;
        const result = claudeSubagentResultText(output);
        yield* updateClaudeSubagentNode({
          context,
          taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
          toolUseId: toolResult.tool_use_id,
          ...(result.length === 0 ? {} : { result }),
          status: isClaudeToolResultError(toolResult) ? "failed" : "completed",
        });
        continue;
      }
      const parentToolUseId = parentToolUseIdFromSdkMessage(message);
      const toolCall =
        findToolCall(context, toolResult.tool_use_id) ??
        (yield* ensureToolCallStarted({
          context,
          nativeItemId: toolResult.tool_use_id,
          toolName: toolNameFromClaudeToolResult(toolResult),
          toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
          parentToolUseId,
        }));
      const appOutput =
        parentToolUseId === null && toolCall.runId !== null && !isClaudeToolResultError(toolResult)
          ? yield* captureClaudeMcpApp({ liveQuery, toolCall, output })
          : undefined;
      yield* settleToolCall({
        context,
        toolCall,
        registry: toolCallsFor(context, toolCall),
        message,
        toolResult,
        output:
          appOutput ??
          (toolCall.toolName.startsWith("mcp__") ? withoutForgedMcpApp(output) : output),
        completedAt: yield* DateTime.now,
      });
      // Subagents write to the session's shared task store, so their
      // task tools update the parent turn's list. Failed or never-run
      // calls changed nothing.
      if (
        claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
        !isClaudeToolResultError(toolResult) &&
        CLAUDE_TASK_TOOL_NAMES.has(toolCall.toolName)
      ) {
        const taskLists = yield* Ref.get(taskListsByNativeThread);
        const knownTaskList = taskLists.get(liveQuery.nativeThreadId);
        const outputValue = claudeNativeToolOutputValue(output);
        // A structured TaskList already supplies a snapshot. Anything else, including
        // a subagent's text-only TaskList, needs Claude's persisted list once;
        // afterward the cache also records an unavailable store.
        const storedTaskList =
          !taskLists.has(liveQuery.nativeThreadId) &&
          !(
            toolCall.toolName === "TaskList" && Array.isArray(claudeTaskField(outputValue, "tasks"))
          )
            ? yield* readClaudeTaskList({
                environment: adapterOptions.environment,
                cwd: context.input.runtimePolicy.cwd,
                nativeThreadId: liveQuery.nativeThreadId,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )
            : undefined;
        const taskList =
          applyClaudeTaskTool(
            knownTaskList ?? storedTaskList ?? new Map(),
            toolCall.toolName,
            claudeNativeToolInputValue(toolCall.input),
            outputValue,
          ) ?? storedTaskList;
        yield* Ref.set(
          taskListsByNativeThread,
          new Map(taskLists).set(liveQuery.nativeThreadId, taskList ?? knownTaskList),
        );
        if (taskList !== undefined) {
          yield* emitClaudePlanProjection({
            context,
            nativeItemId: `claude-tasks:${context.providerTurnId}`,
            kind: "todo_list",
            steps: claudeTaskSteps(taskList),
          }).pipe(Effect.orDie);
        }
      }
    }
  }
  return { projectToolFrame } as const;
}

export type ClaudeToolFrames = ReturnType<typeof makeClaudeToolFrames>;
