import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import {
  mergeWorkflowAgentMetadata,
  type WorkflowAgentMetadata,
} from "../../workflowAgentAnswers.ts";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
} from "../../workflowAgentTranscript.ts";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  mergeClaudeWorkflowProgress,
} from "../claudeWorkflowProgress.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2Subagent,
  OrchestrationV2WorkflowRunHandles,
  RunId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import {
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@prismux/provider-core/server/subagentProjection";
import type { ActiveClaudeTurnContext, ActiveClaudeSubagent } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import {
  WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS,
  type ClaudeWorkflowMembers,
} from "./workflowMembers.ts";
import { canonicalClaudeSubagentModel, claudeSubagentModelSelection } from "./subagentLaunch.ts";
import { normalizeClaudeResultText } from "./assistantMessages.ts";

export function makeClaudeSubagents({
  adapterEnvironment: { idAllocator, queryRunner, modelCatalog, adapterOptions, path, fileSystem },
  sessionState: {
    sessionSubagentsByTaskId,
    input,
    sessionSubagentTaskIdsByToolUseId,
    wakeBuffers,
    appliedSubagentOutcomes,
    subagentToolCalls,
    subagentStopOutcomes,
  },
  turnEvents: { resolveItemOrdinal, emitProviderEvent },
  toolCalls: { findToolCall, endToolCalls },
  workflowMembers: {
    withWorkflowMemberThreadIds,
    emitSubagentConversationMessage,
    projectClaudeWorkflowMembers,
  },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly toolCalls: ClaudeToolCalls;
  readonly workflowMembers: ClaudeWorkflowMembers;
}) {
  const claudeSubagentIds = (context: ActiveClaudeTurnContext, taskId: string) => ({
    nodeId: idAllocator.derive.nodeFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: `task:${taskId}`,
    }),
    childRootNodeId: idAllocator.derive.nodeFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: `task:${taskId}:thread-root`,
    }),
    childThreadId: idAllocator.derive.subagentThread({
      driver: CLAUDE_PROVIDER,
      nativeThreadId: `${context.input.providerThread.id}:${taskId}`,
    }),
    turnItemId: idAllocator.derive.turnItemFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: `task:${taskId}:subagent`,
    }),
  });

  // A `context: fork` skill has no Agent call and streams none of its own frames;
  // only its transcript records the model, written after the fork reports its outcome.
  const forkedSkillModel = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    nativeThreadId: string,
    taskId: string,
  ) {
    const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
    if (
      registered === undefined ||
      registered.runToolUseId !== null ||
      registered.task.model !== null ||
      registered.task.status === "running"
    ) {
      return undefined;
    }
    const model = yield* queryRunner
      .subagentModel({
        sessionId: nativeThreadId,
        agentId: taskId,
        dir: context.input.runtimePolicy.cwd,
        threadId: context.input.threadId,
        providerSessionId: input.providerSessionId,
      })
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("orchestration-v2.claude-subagent-model-lookup-failed", {
            taskId,
          }).pipe(Effect.as(null)),
        ),
      );
    return model === null || model === "<synthetic>"
      ? undefined
      : canonicalClaudeSubagentModel(modelCatalog.current, model);
  });

  // Resume frames reference the launch call, but task_started names SendMessage; recover the mapping from CLI storage.
  const recoverResumedClaudeSubagent = Effect.fnUntraced(function* (resume: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeThreadId: string;
    readonly taskId: string;
    readonly toolUseId: string | undefined;
    readonly title: string;
  }) {
    if (
      resume.toolUseId === undefined ||
      findToolCall(resume.context, resume.toolUseId) === undefined ||
      resume.context.subagentsByTaskId.has(resume.taskId) ||
      (yield* Ref.get(sessionSubagentsByTaskId)).has(resume.taskId)
    ) {
      return;
    }
    const launchToolUseId = yield* queryRunner
      .subagentLaunchToolUseId({
        sessionId: resume.nativeThreadId,
        agentId: resume.taskId,
        dir: resume.context.input.runtimePolicy.cwd,
        threadId: resume.context.input.threadId,
        providerSessionId: input.providerSessionId,
      })
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("orchestration-v2.claude-subagent-launch-lookup-failed", {
            taskId: resume.taskId,
          }).pipe(Effect.as(null)),
        ),
      );
    if (launchToolUseId === null || launchToolUseId === resume.toolUseId) {
      return;
    }
    const ids = claudeSubagentIds(resume.context, resume.taskId);
    const now = yield* DateTime.now;
    const subagent: ActiveClaudeSubagent = {
      nativeTaskType: undefined,
      confirmedOutcome: undefined,
      childThread: null,
      task: {
        id: ids.nodeId,
        threadId: resume.context.input.threadId,
        runId: resume.context.input.runId,
        parentNodeId: resume.context.input.rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: CLAUDE_PROVIDER,
        providerInstanceId: resume.context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId: ids.childThreadId,
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: resume.taskId,
          strength: "strong",
        },
        prompt: "",
        title: resume.title,
        model: null,
        result: null,
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
      rootNodeId: resume.context.input.rootNodeId,
      childThreadId: ids.childThreadId,
      childRootNodeId: ids.childRootNodeId,
      turnItemId: ids.turnItemId,
      turnItemOrdinal: yield* resolveItemOrdinal(resume.context, `task:${resume.taskId}:subagent`),
      runToolUseId: launchToolUseId,
      effort: undefined,
      nextChildItemOrdinal: 100,
      resultNativeItemId: `task:${resume.taskId}:result`,
      resultItemOrdinal: null,
      lastAssistantText: null,
      lastAssistantMessageId: null,
    };
    yield* Ref.update(sessionSubagentsByTaskId, (current) =>
      new Map(current).set(resume.taskId, subagent),
    );
    yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
      new Map(current).set(launchToolUseId, resume.taskId),
    );
  });

  const confirmedSubagentOutcome = (task: OrchestrationV2Subagent | undefined) => {
    if (
      task === undefined ||
      task.completedAt === null ||
      (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
    )
      return;
    return { status: task.status, completedAt: task.completedAt, result: task.result };
  };

  const discardBufferedSubagentStarts = (
    nativeThreadId: string,
    taskId: string,
    outcome: SDKMessage,
  ) =>
    Ref.update(wakeBuffers, (current) => {
      const entry = current.get(nativeThreadId);
      if (entry === undefined) return current;
      const outcomeIndex = entry.messages.indexOf(outcome);
      const messages = entry.messages.filter(
        (buffered, index) =>
          !(
            (outcomeIndex === -1 || index < outcomeIndex) &&
            buffered.type === "system" &&
            (buffered.subtype === "task_started" || buffered.subtype === "task_progress") &&
            buffered.task_id === taskId
          ),
      );
      return messages.length === entry.messages.length
        ? current
        : new Map(current).set(nativeThreadId, { ...entry, messages });
    });

  // Claude Code records the effort a subagent ran at only in its transcript.
  const readSubagentTranscriptEffort = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    taskId: string,
    completed: boolean,
  ) {
    const cwd = context.input.runtimePolicy.cwd;
    if (cwd === null) return undefined;
    const configured = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim();
    const configDir = configured ? path.resolve(cwd, configured) : undefined;
    const projectsDir = path.join(
      configDir ?? path.join(yield* HostProcess.HomeDirectory, ".claude"),
      "projects",
    );
    // Claude names the project folder after the resolved, possibly hashed, cwd; find the session instead.
    let found: string | undefined;
    for (const project of yield* fileSystem
      .readDirectory(projectsDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))) {
      const candidate = path.join(projectsDir, project, context.nativeThreadId, "subagents");
      if (
        yield* fileSystem
          .exists(path.join(candidate, `agent-${taskId}.jsonl`))
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        found = candidate;
        break;
      }
    }
    if (found === undefined) return undefined;
    const transcriptDir = found;
    let metadata: WorkflowAgentMetadata = {};
    let cursor = initialWorkflowAgentTranscriptCursor;
    const read = Effect.fnUntraced(function* () {
      while (metadata.messageId === undefined) {
        const next = yield* readWorkflowAgentTranscript({
          transcriptDir,
          agentId: taskId,
          cursor,
          ...(configDir === undefined ? {} : { configDir }),
        }).pipe(Effect.option);
        if (Option.isNone(next)) return false;
        metadata = mergeWorkflowAgentMetadata(next.value.lines, metadata);
        const advanced = next.value.cursor.offset !== cursor.offset;
        cursor = next.value.cursor;
        if (!next.value.truncated || !advanced) break;
      }
      return true;
    });
    // A completed subagent can settle before its first reply is flushed; wait out the flush once.
    if ((yield* read()) && completed && metadata.messageId === undefined) {
      yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
      yield* read();
    }
    return metadata.effort;
  });

  const updateClaudeSubagentNode = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly prompt?: string;
    readonly title?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly owner?: ActiveClaudeSubagent;
    readonly nativeTaskType?: string;
    readonly progress?: string;
    readonly workflowFrame?: unknown;
    readonly workflowName?: string;
    readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
    readonly result?: string;
    readonly status: Extract<
      OrchestrationV2ExecutionNode["status"],
      "running" | "completed" | "failed" | "cancelled"
    >;
    readonly reopen?: boolean;
    readonly nativeRunId?: string;
    readonly nativeOutcome?: Extract<
      SDKMessage,
      { readonly type: "system"; readonly subtype: "task_notification" }
    >;
    // The process that ran it exited, which confirms the outcome as a native one would.
    readonly processExited?: true;
    readonly onlyIfRunningInRun?: RunId | null;
  }) {
    const registeredSubagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId);
    const existingSubagent =
      input.onlyIfRunningInRun !== undefined
        ? registeredSubagent
        : (input.context.subagentsByTaskId.get(input.taskId) ??
          (input.toolUseId === undefined
            ? undefined
            : input.context.subagentsByToolUseId.get(input.toolUseId)) ??
          registeredSubagent);
    if (existingSubagent === undefined && input.status !== "running") {
      return;
    }
    if (
      input.onlyIfRunningInRun !== undefined &&
      (existingSubagent?.task.status !== "running" ||
        existingSubagent.task.runId !== input.onlyIfRunningInRun)
    )
      return;
    // Only task_started may reopen a terminal task id on resume; late task_progress must not.
    const isReopen =
      input.reopen === true &&
      existingSubagent !== undefined &&
      existingSubagent.task.status !== "running" &&
      input.status === "running";
    if (
      existingSubagent !== undefined &&
      existingSubagent.task.status !== "running" &&
      input.status === "running" &&
      !isReopen
    ) {
      return;
    }
    // Resume task_started uses the SendMessage tool_use_id and sent message as its prompt.
    const resumeToolUseId =
      input.reopen === true &&
      existingSubagent !== undefined &&
      input.toolUseId !== undefined &&
      input.toolUseId !== existingSubagent.runToolUseId &&
      input.prompt !== undefined
        ? input.toolUseId
        : null;
    const lifecycleChanged =
      existingSubagent === undefined ||
      existingSubagent.task.status !== input.status ||
      (input.reopen === true && input.status === "running");

    const now = yield* DateTime.now;
    const nativeItemId = `task:${input.taskId}`;
    const derivedIds = claudeSubagentIds(input.context, input.taskId);
    const nodeId = existingSubagent?.task.id ?? derivedIds.nodeId;
    const childRootNodeId = existingSubagent?.childRootNodeId ?? derivedIds.childRootNodeId;
    const childThreadId = existingSubagent?.childThreadId ?? derivedIds.childThreadId;
    const turnItemOrdinal =
      existingSubagent?.turnItemOrdinal ??
      (yield* resolveItemOrdinal(input.context, `${nativeItemId}:subagent`));
    const priorTask =
      existingSubagent === undefined
        ? undefined
        : isReopen
          ? (({ progress: _staleProgress, ...rest }) => ({ ...rest, result: null }))(
              existingSubagent.task,
            )
          : existingSubagent.task;
    const workflow = mergeClaudeWorkflowProgress({
      previous: priorTask?.workflow,
      ...(input.workflowName === undefined ? {} : { name: input.workflowName }),
      ...(input.workflowRunHandles === undefined ? {} : { runHandles: input.workflowRunHandles }),
      message: input.workflowFrame,
    });
    const workflowWithThreads =
      workflow === undefined ? undefined : withWorkflowMemberThreadIds(workflow, childThreadId);
    // Unstated effort stays unknown until the transcript reports it: a custom agent definition may override the owner's.
    // Read it before the settle: a run stops consuming events once its subagents settle.
    const effort =
      existingSubagent === undefined
        ? input.effort
        : (existingSubagent.effort ??
          (lifecycleChanged &&
          input.status !== "running" &&
          existingSubagent.task.modelSelection !== undefined &&
          (input.nativeTaskType ?? existingSubagent.nativeTaskType) !== CLAUDE_WORKFLOW_TASK_TYPE
            ? yield* readSubagentTranscriptEffort(
                input.context,
                input.taskId,
                input.status === "completed",
              )
            : undefined));
    const model = input.model ?? priorTask?.model ?? null;
    const task = {
      ...(priorTask ?? {
        id: nodeId,
        threadId: input.context.input.threadId,
        runId: input.context.input.runId,
        parentNodeId: input.owner?.task.id ?? input.context.input.rootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: input.taskId,
          strength: "strong" as const,
        },
        prompt: input.prompt ?? "",
        title: input.title ?? null,
        model: input.model ?? null,
        result: null,
        startedAt: now,
      }),
      status: input.status,
      ...(input.reopen === true && input.status === "running" && existingSubagent !== undefined
        ? { runId: input.context.input.runId }
        : {}),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.title === undefined ? {} : { title: input.title }),
      model,
      ...(existingSubagent === undefined || existingSubagent.task.modelSelection !== undefined
        ? {
            modelSelection: claudeSubagentModelSelection(
              modelCatalog.current,
              input.context.input.modelSelection.instanceId,
              model || input.context.input.modelSelection.model,
              effort,
            ),
          }
        : {}),
      ...(input.progress === undefined ? {} : { progress: input.progress }),
      ...(workflowWithThreads === undefined ? {} : { workflow: workflowWithThreads }),
      ...(input.result === undefined ? {} : { result: input.result }),
      ...(isReopen ? { startedAt: now } : {}),
      completedAt: input.status === "running" ? null : (priorTask?.completedAt ?? now),
      updatedAt: now,
    } satisfies OrchestrationV2Subagent;
    const subagent = {
      task,
      nativeTaskType: input.nativeTaskType ?? existingSubagent?.nativeTaskType,
      confirmedOutcome:
        input.nativeOutcome !== undefined || input.processExited === true
          ? confirmedSubagentOutcome(task)
          : isReopen
            ? undefined
            : existingSubagent?.confirmedOutcome,
      rootNodeId: existingSubagent?.rootNodeId ?? input.context.input.rootNodeId,
      childThreadId,
      childRootNodeId,
      turnItemId: existingSubagent?.turnItemId ?? derivedIds.turnItemId,
      turnItemOrdinal,
      runToolUseId:
        existingSubagent === undefined
          ? (input.toolUseId ?? null)
          : (resumeToolUseId ?? existingSubagent.runToolUseId),
      childThread: existingSubagent?.childThread ?? null,
      effort,
      nextChildItemOrdinal: existingSubagent?.nextChildItemOrdinal ?? 100,
      resultNativeItemId:
        existingSubagent === undefined
          ? `${nativeItemId}:result`
          : isReopen && input.nativeRunId !== undefined
            ? `${nativeItemId}:result:${input.nativeRunId}`
            : existingSubagent.resultNativeItemId,
      resultItemOrdinal: isReopen ? null : (existingSubagent?.resultItemOrdinal ?? null),
      lastAssistantText:
        input.reopen === true ? null : (existingSubagent?.lastAssistantText ?? null),
      lastAssistantMessageId:
        input.reopen === true ? null : (existingSubagent?.lastAssistantMessageId ?? null),
    } satisfies ActiveClaudeSubagent;
    // Ingestion can terminalize after lookup; reopen only that generation to preserve newer results.
    const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
      const registered = current.get(input.taskId);
      if (
        (input.onlyIfRunningInRun !== undefined &&
          (registered?.task.status !== "running" ||
            registered.task.runId !== input.onlyIfRunningInRun)) ||
        (registered !== undefined &&
          registered.task.status !== "running" &&
          input.status === "running" &&
          !(isReopen && registered === existingSubagent))
      ) {
        return [false, current] as const;
      }
      return [true, new Map(current).set(input.taskId, subagent)] as const;
    });
    if (!accepted) return;
    if (input.nativeOutcome !== undefined) appliedSubagentOutcomes.add(input.nativeOutcome);
    if (existingSubagent !== undefined && input.status !== "running") {
      const openCalls = [...subagentToolCalls.values()].filter(
        (toolCall) => toolCall.threadId === existingSubagent.childThreadId,
      );
      yield* endToolCalls({
        context: input.context,
        toolCalls: openCalls,
        status: input.status === "cancelled" ? "interrupted" : "failed",
        completedAt: yield* DateTime.now,
      });
      for (const toolCall of openCalls) {
        subagentToolCalls.delete(toolCall.nativeItemId);
      }
    }
    input.context.subagentsByTaskId.set(input.taskId, subagent);
    if (input.toolUseId !== undefined) {
      input.context.subagentsByToolUseId.set(input.toolUseId, subagent);
      const toolUseId = input.toolUseId;
      yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
        current.get(toolUseId) === input.taskId
          ? current
          : new Map(current).set(toolUseId, input.taskId),
      );
    }

    if (subagent.childThread === null) {
      const childThread = makeSubagentChildThread({
        parentThread: input.context.input.appThread,
        childThreadId,
        parentNodeId: nodeId,
        activeProviderThreadId: null,
        providerInstanceId: input.context.input.modelSelection.instanceId,
        modelSelection: task.modelSelection ?? input.context.input.modelSelection,
        title: subagentThreadTitle({
          parentTitle: input.context.input.appThread.title,
          prompt: task.prompt,
          title:
            workflowWithThreads === undefined
              ? task.title
              : `Workflow · ${workflowWithThreads.name ?? task.title ?? "Untitled"}`,
          ordinal: input.context.subagentsByTaskId.size,
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      // Recovery cannot tell whether the child thread was already persisted.
      yield* emitProviderEvent({
        type: "app_thread.created",
        driver: CLAUDE_PROVIDER,
        appThread: childThread,
        ...(existingSubagent === undefined ? {} : { createOnly: true }),
      });
      subagent.childThread = childThread;
    }

    if (lifecycleChanged) {
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CLAUDE_PROVIDER,
        node: {
          id: nodeId,
          threadId: task.threadId,
          runId: task.runId,
          parentNodeId: task.parentNodeId,
          rootNodeId: subagent.rootNodeId,
          kind: "subagent",
          status: input.status,
          countsForRun: false,
          providerThreadId: input.context.input.providerThread.id,
          providerTurnId: input.context.providerTurnId,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: input.taskId,
            strength: "strong",
          },
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        },
      });
    }
    // Emit before child records so the resumed run can adopt the child thread.
    yield* emitProviderEvent({
      type: "subagent.updated",
      driver: CLAUDE_PROVIDER,
      subagent: task,
    });
    if (lifecycleChanged) {
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CLAUDE_PROVIDER,
        node: {
          id: childRootNodeId,
          threadId: childThreadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: childRootNodeId,
          kind: "root_turn",
          status: input.status,
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: task.nativeTaskRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        },
      });
    }
    const promptNativeItemId =
      existingSubagent === undefined
        ? `${nativeItemId}:prompt`
        : resumeToolUseId === null
          ? null
          : `${nativeItemId}:prompt:${resumeToolUseId}`;
    if (promptNativeItemId !== null) {
      yield* emitSubagentConversationMessage({
        nativeItemId: promptNativeItemId,
        senderThreadId: input.context.input.threadId,
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        role: "user",
        text: task.prompt,
        // Workflow prompts are collapsed scripts; clients open with the plan. A brief must not be mistaken for a script.
        ...(existingSubagent === undefined ? { workflowScript: task.workflow !== undefined } : {}),
        ordinal: existingSubagent === undefined ? 100 : ++subagent.nextChildItemOrdinal,
        now,
      });
    }
    if (workflowWithThreads !== undefined) {
      yield* projectClaudeWorkflowMembers({
        coordinator: subagent,
        workflow: workflowWithThreads,
      });
      if ((yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId) !== subagent) return;
    }
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: {
        id: subagent.turnItemId,
        threadId: task.threadId,
        runId: task.runId,
        nodeId: task.id,
        providerThreadId: input.context.input.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: task.nativeTaskRef,
        parentItemId: null,
        ordinal: subagent.turnItemOrdinal,
        status: task.status,
        title: task.title,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
        updatedAt: task.updatedAt,
        type: "subagent",
        subagentId: task.id,
        origin: task.origin,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        childThreadId: task.childThreadId,
        prompt: task.prompt,
        ...(task.progress === undefined ? {} : { progress: task.progress }),
        result: task.result,
      },
    });

    if (input.nativeOutcome !== undefined && subagent.confirmedOutcome !== undefined) {
      const outcome = subagentStopOutcomes.get(input.taskId);
      if (outcome !== undefined) yield* Deferred.succeed(outcome, subagent.confirmedOutcome);
    }

    const resultAlreadyShown =
      input.status === "completed" &&
      input.result !== undefined &&
      normalizeClaudeResultText(subagent.lastAssistantText ?? "") ===
        normalizeClaudeResultText(input.result);
    if (
      input.result !== undefined &&
      input.result.trim().length > 0 &&
      input.status !== "running" &&
      !resultAlreadyShown
    ) {
      const resultItemOrdinal = subagent.resultItemOrdinal ?? ++subagent.nextChildItemOrdinal;
      subagent.resultItemOrdinal = resultItemOrdinal;
      yield* emitSubagentConversationMessage({
        nativeItemId: subagent.resultNativeItemId,
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        role: "assistant",
        text: input.result,
        ordinal: resultItemOrdinal,
        now,
      });
    }
  });
  return {
    updateClaudeSubagentNode,
    recoverResumedClaudeSubagent,
    discardBufferedSubagentStarts,
    forkedSkillModel,
  } as const;
}

export type ClaudeSubagents = ReturnType<typeof makeClaudeSubagents>;
