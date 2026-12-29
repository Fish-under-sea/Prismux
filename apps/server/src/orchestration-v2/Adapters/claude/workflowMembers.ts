import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import { field, text } from "../../unknownField.ts";
import { mergeWorkflowAgentMetadata } from "../../workflowAgentAnswers.ts";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
  type WorkflowAgentTranscriptCursor,
} from "../../workflowAgentTranscript.ts";
import {
  hasClaudeWorkflowSnapshot,
  mergeClaudeWorkflowProgress,
} from "../claudeWorkflowProgress.ts";
import type { SDKAssistantMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentWorkflow,
  ThreadId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { mcpToolPresentation } from "@prismux/provider-core/server/mcpToolPresentation";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
} from "@prismux/provider-core/server/subagentProjection";
import type {
  ActiveClaudeSubagent,
  ActiveClaudeToolCall,
  ClaudeSubagentProjectionTarget,
} from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import {
  claudeToolPresentationsFromAssistantMessage,
  claudeToolUseBlocksFromAssistantMessage,
  claudeNativeToolInputFromUnknown,
  claudeToolResultEntriesFromMessage,
  toolNameFromClaudeToolResult,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
} from "./nativeTools.ts";
import { isClaudeTranscriptTurnEnd, isClaudeTranscriptConversationLine } from "./subagentLaunch.ts";
import { textFromClaudeContent } from "./assistantMessages.ts";

// Claude Code flushes transcript writes every 100 ms, so a workflow member's
// reply can land after the progress frame that settles it. Its transcript
// stays the source of its answer this long after it settles.
export const WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS = 500;

export function makeClaudeWorkflowMembers(
  { idAllocator, adapterOptions, path }: ClaudeAdapterEnvironment,
  {
    workflowMemberStates,
    sessionSubagentsByTaskId,
    workflowStopRequestedAt,
    session,
  }: ClaudeSessionState,
  { emitProviderEvent }: ClaudeEvents,
  { endToolCalls, startSubagentToolCall, settleToolCall }: ClaudeToolCalls,
) {
  const withWorkflowMemberThreadIds = (
    workflow: OrchestrationV2SubagentWorkflow,
    coordinatorChildThreadId: ThreadId,
  ): OrchestrationV2SubagentWorkflow => ({
    ...workflow,
    agents: workflow.agents.map((member) => ({
      ...member,
      childThreadId: idAllocator.derive.subagentThread({
        driver: CLAUDE_PROVIDER,
        nativeThreadId: `${coordinatorChildThreadId}:agent:${member.index}`,
      }),
    })),
  });

  const emitSubagentConversationMessage = Effect.fnUntraced(function* (input: {
    readonly nativeItemId: string;
    readonly threadId: ThreadId;
    readonly senderThreadId?: ThreadId;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly workflowScript?: boolean;
    readonly ordinal: number;
    readonly now: DateTime.Utc;
  }) {
    const artifacts = makeSubagentConversationArtifacts({
      messageId: idAllocator.derive.messageFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: input.nativeItemId,
      }),
      turnItemId: idAllocator.derive.turnItemFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: input.nativeItemId,
      }),
      threadId: input.threadId,
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      rootNodeId: input.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: {
        driver: CLAUDE_PROVIDER,
        nativeId: input.nativeItemId,
        strength: "strong",
      },
      role: input.role,
      text: input.text,
      ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
      ordinal: input.ordinal,
      now: input.now,
    });
    yield* emitProviderEvent({
      type: "message.updated",
      driver: CLAUDE_PROVIDER,
      message: artifacts.message,
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: artifacts.turnItem,
    });
  });

  const projectClaudeWorkflowMembers = Effect.fnUntraced(function* (input: {
    readonly coordinator: ActiveClaudeSubagent;
    readonly workflow: OrchestrationV2SubagentWorkflow;
  }) {
    const parentThread = input.coordinator.childThread;
    const taskId = input.coordinator.task.nativeTaskRef?.nativeId;
    if (parentThread === null || taskId === undefined || taskId === null) return;
    const now = yield* DateTime.now;
    const seen = yield* Ref.get(workflowMemberStates);
    const transcriptDir = input.workflow.runHandles?.transcriptDir;
    const membersWithMetadata = input.workflow.agents.slice();

    for (const [memberIndex, member] of input.workflow.agents.entries()) {
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator) return;
      const memberKey = `${input.coordinator.childThreadId}:agent:${member.index}`;
      const previous = seen.get(memberKey);
      const stopRequestedAt = workflowStopRequestedAt.get(taskId);
      const status =
        (member.state === "queued" || member.state === "running") &&
        input.coordinator.task.status !== "running"
          ? input.coordinator.task.status
          : member.state === "queued"
            ? "pending"
            : member.state === "failed" &&
                stopRequestedAt !== undefined &&
                // lastProgressAt (completedAt) is the last tick, often before Stop for a blocked tool.
                previous?.status !== "failed"
              ? "cancelled"
              : member.state;
      const settled = status !== "pending" && status !== "running";
      const prompt = member.prompt ?? member.label;
      const model = member.model ?? parentThread.modelSelection.model;
      const attempt = member.attempt ?? previous?.attempt ?? 1;
      const restarted = previous !== undefined && attempt > previous.attempt;
      const createdAt = previous?.createdAt ?? now;
      const startedAt =
        status === "pending"
          ? null
          : member.startedAt !== undefined
            ? DateTime.makeUnsafe(member.startedAt)
            : ((restarted ? null : previous?.startedAt) ?? (status === "running" ? now : null));
      const completedAt = settled
        ? member.completedAt !== undefined
          ? DateTime.makeUnsafe(member.completedAt)
          : ((restarted ? null : previous?.completedAt) ?? now)
        : null;
      const changed =
        restarted ||
        previous?.status !== status ||
        !Equal.equals(previous?.startedAt, startedAt) ||
        !Equal.equals(previous?.completedAt, completedAt) ||
        previous?.result !== member.result ||
        previous?.label !== member.label ||
        previous?.prompt !== prompt ||
        previous?.model !== model;
      const agentId = member.agentId;
      const readTranscript =
        settled &&
        transcriptDir !== undefined &&
        agentId !== undefined &&
        (input.coordinator.task.status === "running"
          ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
          : restarted || previous?.finalTranscriptRead !== true);
      const readLiveTranscript =
        status === "running" && transcriptDir !== undefined && agentId !== undefined;
      if (!changed && !readTranscript && !readLiveTranscript) continue;

      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: memberKey,
      });
      const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: `${memberKey}:thread-root`,
      });
      const childThreadId = member.childThreadId;
      if (childThreadId === undefined) continue;

      if (previous === undefined || previous.label !== member.label || previous.model !== model) {
        yield* emitProviderEvent({
          type: "app_thread.created",
          driver: CLAUDE_PROVIDER,
          appThread: makeSubagentChildThread({
            parentThread,
            childThreadId,
            parentNodeId: nodeId,
            activeProviderThreadId: null,
            providerInstanceId: parentThread.providerInstanceId,
            modelSelection: { instanceId: parentThread.providerInstanceId, model },
            title: member.label,
            now: createdAt,
            createdBy: "agent",
            creationSource: "provider",
          }),
        });
      }
      if (previous === undefined || previous.prompt !== prompt) {
        yield* emitSubagentConversationMessage({
          nativeItemId: `${memberKey}:prompt`,
          threadId: childThreadId,
          rootNodeId: childRootNodeId,
          role: "user",
          text: prompt,
          ordinal: 100,
          now,
        });
      }

      const task = {
        id: nodeId,
        threadId: parentThread.id,
        runId: null,
        parentNodeId: input.coordinator.childRootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: parentThread.providerInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: memberKey,
          strength: "strong" as const,
        },
        prompt,
        title: member.label,
        model,
        status,
        result: member.result ?? null,
        startedAt,
        completedAt,
        updatedAt: now,
      } satisfies OrchestrationV2Subagent;

      const nodeBase = {
        runId: null,
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: task.nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      };
      if (changed) {
        for (const node of [
          {
            ...nodeBase,
            id: nodeId,
            threadId: parentThread.id,
            parentNodeId: input.coordinator.childRootNodeId,
            rootNodeId: input.coordinator.childRootNodeId,
            kind: "subagent" as const,
          },
          {
            ...nodeBase,
            id: childRootNodeId,
            threadId: childThreadId,
            parentNodeId: null,
            rootNodeId: childRootNodeId,
            kind: "root_turn" as const,
          },
        ]) {
          yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
        }
        yield* emitProviderEvent({
          type: "subagent.updated",
          driver: CLAUDE_PROVIDER,
          subagent: task,
        });
      }

      const toolCalls = previous?.toolCalls ?? new Map<string, ActiveClaudeToolCall>();
      let nextItemOrdinal = previous?.nextItemOrdinal ?? 100;
      const target: ClaudeSubagentProjectionTarget = {
        childThreadId,
        childRootNodeId,
        nextOrdinal: () => ++nextItemOrdinal,
        toolCalls,
        stopRequestedAt,
      };
      const endOpenToolCalls = Effect.fnUntraced(function* () {
        if (toolCalls.size === 0) return;
        yield* endToolCalls({
          context: null,
          toolCalls: [...toolCalls.values()],
          status: "interrupted",
          completedAt: now,
        });
        toolCalls.clear();
      });
      if (restarted) yield* endOpenToolCalls();
      // Retries can rewrite transcripts past the cursor; rereading from zero repeats only already shown items.
      let transcriptCursor =
        previous === undefined || restarted || previous.agentId !== agentId
          ? initialWorkflowAgentTranscriptCursor
          : previous.transcriptCursor;
      let transcriptMetadata =
        previous === undefined || restarted || previous.agentId !== agentId
          ? {}
          : previous.transcriptMetadata;
      let textShown = !restarted && previous?.textShown === true;
      let resultShown = !restarted && previous?.resultShown === true;
      let turnEnded = !restarted && previous?.turnEnded === true;
      let transcriptRead = false;
      let lastReadAt = now;
      // Pre-tool text is not the reply; wait for turn end.
      const awaitingReply = () => settled && transcriptRead && !turnEnded && !resultShown;
      const flushWindowLeft = (at: DateTime.Utc) =>
        completedAt === null
          ? 0
          : WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS -
            (DateTime.toEpochMillis(at) - DateTime.toEpochMillis(completedAt));
      // Drain capped reads; settled replies can lie beyond the cap.
      let transcriptDrained = true;
      if (
        (readTranscript || readLiveTranscript) &&
        transcriptDir !== undefined &&
        agentId !== undefined
      ) {
        const readNext = (cursor: WorkflowAgentTranscriptCursor) =>
          readWorkflowAgentTranscript({
            transcriptDir,
            agentId,
            cursor,
            ...(adapterOptions.environment.CLAUDE_CONFIG_DIR === undefined
              ? {}
              : {
                  configDir: path.resolve(
                    session.cwd,
                    adapterOptions.environment.CLAUDE_CONFIG_DIR,
                  ),
                }),
          }).pipe(Effect.option);
        const drain = Effect.fnUntraced(function* () {
          lastReadAt = yield* DateTime.now;
          transcriptDrained = false;
          while (!transcriptDrained) {
            const read = yield* readNext(transcriptCursor);
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return false;
            if (Option.isNone(read)) break;
            transcriptRead = true;
            const advanced = read.value.cursor.offset !== transcriptCursor.offset;
            transcriptCursor = read.value.cursor;
            transcriptMetadata = mergeWorkflowAgentMetadata(read.value.lines, transcriptMetadata);
            for (const line of read.value.lines) {
              if (yield* projectSubagentTranscriptLine(target, line)) textShown = true;
              turnEnded = isClaudeTranscriptTurnEnd(line);
            }
            // A line longer than the cap can't advance; stop rather than spin.
            transcriptDrained = !read.value.truncated || !advanced;
          }
          return true;
        });
        if (!(yield* drain())) return;
        // The coordinator sends no more frames; wait out the transcript flush before using the excerpt.
        const waitLeft = flushWindowLeft(lastReadAt);
        if (
          input.coordinator.task.status !== "running" &&
          awaitingReply() &&
          member.result !== undefined &&
          waitLeft > 0
        ) {
          yield* Effect.sleep(waitLeft);
          if (!(yield* drain())) return;
        }
      }
      if (
        transcriptRead &&
        (transcriptMetadata.effort !== member.effort || transcriptMetadata.speed !== member.speed)
      ) {
        membersWithMetadata[memberIndex] = {
          ...member,
          effort: transcriptMetadata.effort,
          speed: transcriptMetadata.speed,
        };
      }
      if (settled) {
        // Open calls receive no results after their member settles.
        yield* endOpenToolCalls();
        if (
          !textShown &&
          !resultShown &&
          member.result !== undefined &&
          (!transcriptRead || flushWindowLeft(lastReadAt) <= 0)
        ) {
          yield* emitSubagentConversationMessage({
            nativeItemId: `${memberKey}:result:${attempt}`,
            threadId: childThreadId,
            rootNodeId: childRootNodeId,
            role: "assistant",
            text: `Partial answer from workflow progress:\n\n${member.result}`,
            ordinal: target.nextOrdinal(),
            now,
          });
          resultShown = true;
        }
      }

      yield* Ref.update(workflowMemberStates, (current) =>
        new Map(current).set(memberKey, {
          status,
          attempt,
          agentId,
          result: member.result,
          label: member.label,
          prompt,
          model,
          transcriptReadAttempts:
            (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) + (readTranscript ? 1 : 0),
          finalTranscriptRead:
            (!restarted && previous?.finalTranscriptRead === true) ||
            (readTranscript &&
              transcriptRead &&
              transcriptDrained &&
              textShown &&
              input.coordinator.task.status !== "running"),
          transcriptCursor,
          transcriptMetadata,
          nextItemOrdinal,
          toolCalls,
          textShown,
          turnEnded,
          resultShown,
          createdAt,
          startedAt,
          completedAt,
        }),
      );
    }
    if (membersWithMetadata.some((member, index) => member !== input.workflow.agents[index])) {
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator) return;
      input.coordinator.task = {
        ...input.coordinator.task,
        workflow: { ...input.workflow, agents: membersWithMetadata },
      };
      yield* emitProviderEvent({
        type: "subagent.updated",
        driver: CLAUDE_PROVIDER,
        subagent: input.coordinator.task,
      });
    }
  });

  const emitSubagentThinking = Effect.fnUntraced(function* (
    target: ClaudeSubagentProjectionTarget,
    message: SDKAssistantMessage,
    at: DateTime.Utc,
  ) {
    const thinking = message.message.content.flatMap((block) =>
      block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
    );
    for (const [index, text] of thinking.entries()) {
      const nativeItemId = `${message.uuid}:thinking:${index}`;
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: target.childThreadId,
          runId: null,
          nodeId: target.childRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: nativeItemId,
            strength: "strong",
          },
          parentItemId: null,
          ordinal: target.nextOrdinal(),
          type: "reasoning",
          title: "Thinking",
          text,
          streaming: false,
          status: "completed",
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      });
    }
  });

  const projectSubagentTranscriptLine = Effect.fnUntraced(function* (
    target: ClaudeSubagentProjectionTarget,
    line: unknown,
  ) {
    if (!isClaudeTranscriptConversationLine(line)) return false;
    const at =
      Option.getOrUndefined(DateTime.make(text(field(line, "timestamp")) ?? "")) ??
      (yield* DateTime.now);
    const presentations = claudeToolPresentationsFromAssistantMessage(line);
    for (const toolUse of claudeToolUseBlocksFromAssistantMessage(line)) {
      if (target.toolCalls.has(toolUse.id)) continue;
      yield* startSubagentToolCall(target, {
        nativeItemId: toolUse.id,
        toolName: toolUse.name,
        toolInput: claudeNativeToolInputFromUnknown(toolUse.input),
        presentation:
          presentations.get(toolUse.id) ??
          mcpToolPresentation({
            toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
          }),
        startedAt: at,
      });
    }
    for (const { toolResult, output } of claudeToolResultEntriesFromMessage(line)) {
      const toolCall =
        target.toolCalls.get(toolResult.tool_use_id) ??
        (yield* startSubagentToolCall(target, {
          nativeItemId: toolResult.tool_use_id,
          toolName: toolNameFromClaudeToolResult(toolResult),
          toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
          presentation: undefined,
          startedAt: at,
        }));
      yield* settleToolCall({
        context: null,
        toolCall,
        registry: target.toolCalls,
        message: line,
        toolResult,
        output,
        completedAt: at,
        // A denial written before Stop (a declined approval) is not the Stop's.
        stopped:
          target.stopRequestedAt !== undefined &&
          field(line, "toolDenialKind") !== undefined &&
          DateTime.toEpochMillis(at) >= target.stopRequestedAt,
      });
    }
    if (line.type !== "assistant") return false;
    yield* emitSubagentThinking(target, line, at);
    const assistantText = textFromClaudeContent(line.message.content);
    if (assistantText.length === 0) return false;
    yield* emitSubagentConversationMessage({
      nativeItemId: line.uuid,
      threadId: target.childThreadId,
      rootNodeId: target.childRootNodeId,
      role: "assistant",
      text: assistantText,
      ordinal: target.nextOrdinal(),
      now: at,
    });
    return true;
  });

  const applyWorkflowProgressWithoutTurn = Effect.fnUntraced(function* (message: SDKMessage) {
    if (message.type !== "system" || message.subtype !== "task_progress") return;
    if (!hasClaudeWorkflowSnapshot(message)) return;
    const taskId = message.task_id;
    const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    if (
      registered === undefined ||
      registered.task.workflow === undefined ||
      registered.task.status !== "running"
    )
      return;
    const workflow = mergeClaudeWorkflowProgress({
      previous: registered.task.workflow,
      message,
    });
    if (workflow === undefined) return;
    const now = yield* DateTime.now;
    const progress = text(message.description);
    const workflowWithThreads = withWorkflowMemberThreadIds(workflow, registered.childThreadId);
    const task = {
      ...registered.task,
      ...(progress === undefined ? {} : { progress }),
      workflow: workflowWithThreads,
      updatedAt: now,
    } satisfies OrchestrationV2Subagent;
    const coordinator = { ...registered, task };
    const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
      const latest = current.get(taskId);
      if (latest !== registered || latest.task.status !== "running") {
        return [false, current] as const;
      }
      return [true, new Map(current).set(taskId, coordinator)] as const;
    });
    if (!accepted) return;
    yield* emitProviderEvent({
      type: "subagent.updated",
      driver: CLAUDE_PROVIDER,
      subagent: task,
    });
    yield* projectClaudeWorkflowMembers({
      coordinator,
      workflow: workflowWithThreads,
    });
  });
  return {
    withWorkflowMemberThreadIds,
    emitSubagentConversationMessage,
    projectClaudeWorkflowMembers,
    applyWorkflowProgressWithoutTurn,
    emitSubagentThinking,
  } as const;
}

export type ClaudeWorkflowMembers = ReturnType<typeof makeClaudeWorkflowMembers>;
