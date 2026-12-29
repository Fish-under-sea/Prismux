import type { OrchestrationV2Subagent } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import { mcpToolPresentation } from "@prismux/provider-core/server/mcpToolPresentation";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@prismux/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { unknownRecord } from "../clientPolicy.js";
import {
  acpContentBlockDisplayText,
  extractMcpToolCallIdentity,
  mergeToolCallState,
  type AcpToolCallState,
} from "../runtimeModel.js";
import type { AcpAdapterV2SubagentUpdate } from "./flavor.js";
import type { AcpSessionContext } from "./identities.js";
import type { AcpPlanning } from "./planning.js";
import { ACP_SUBAGENT_TEXT_FLUSH_INTERVAL } from "./promptPolicy.js";
import { makeProviderThread } from "./providerIdentity.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpTerminal } from "./terminalEnvironment.js";
import type { AcpStreams } from "./textStreams.js";
import {
  appendToolContentText,
  toolStatus,
  type ProjectedToolStatus,
  stoppedToolStatus,
  completedAtForStatus,
  shouldPersistToolUpdate,
} from "./toolModel.js";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  acpSubagentStatusIsTerminal,
} from "./turnState.js";

export function makeAcpSubagents({
  services,
  sessionContext,
  terminal,
  sessionState,
  planning,
  streams,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
}) {
  const emitSubagentAssistant = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    text: string,
    mode: "append" | "replace" = "append",
    messageId?: string | null,
  ) {
    if (text.length === 0 && mode === "append") return;
    const nativeItemId = `${subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id}:message:${messageId ?? "result"}`;
    const previous = subagent.assistantMessages.get(nativeItemId);
    const messageText = mode === "replace" ? text : `${previous ?? ""}${text}`;
    subagent.assistantMessages.set(nativeItemId, messageText);
    subagent.assistantText = messageText;
    if (mode === "append" && previous !== undefined) {
      if (subagent.pendingAssistantMessages.has(nativeItemId)) return;
      subagent.pendingAssistantMessages.add(nativeItemId);
      yield* writeSubagentAssistant(subagent, nativeItemId, true).pipe(
        Effect.delay(ACP_SUBAGENT_TEXT_FLUSH_INTERVAL),
        Effect.forkIn(sessionContext.sessionScope),
      );
      return;
    }
    subagent.pendingAssistantMessages.delete(nativeItemId);
    yield* writeSubagentAssistant(subagent, nativeItemId, false);
  });

  // Reads the pending set under the permit, so it also waits for a write in progress.
  const flushPendingSubagentAssistant = (subagent: ActiveAcpSubagent) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...subagent.pendingAssistantMessages],
        (nativeItemId) => writeSubagentAssistantUnlocked(subagent, nativeItemId, true),
        { discard: true },
      ),
    );

  const flushSubagentAssistant = (subagent: ActiveAcpSubagent) =>
    streams.textEmissionPermit.withPermit(flushPendingSubagentAssistant(subagent));

  const writeSubagentAssistant = (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
    onlyIfPending: boolean,
  ) =>
    streams.textEmissionPermit.withPermit(
      writeSubagentAssistantUnlocked(subagent, nativeItemId, onlyIfPending),
    );

  const writeSubagentAssistantUnlocked = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
    onlyIfPending: boolean,
  ) {
    if (onlyIfPending && !subagent.pendingAssistantMessages.delete(nativeItemId)) return;
    const text = subagent.assistantMessages.get(nativeItemId);
    if (text === undefined) return;
    const now = yield* DateTime.now;
    const ordinal = planning.resolveSubagentChildOrdinal(subagent, nativeItemId);
    const artifacts = makeSubagentConversationArtifacts({
      messageId: sessionContext.providerMessageId(nativeItemId),
      turnItemId: sessionContext.providerTurnItemId(nativeItemId),
      threadId: subagent.childThreadId,
      rootNodeId: subagent.childRootNodeId,
      providerThreadId: subagent.task.providerThreadId,
      providerTurnId: null,
      nativeItemRef: { driver: services.driver, nativeId: nativeItemId, strength: "weak" },
      role: "assistant",
      text,
      ordinal,
      now,
    });
    yield* sessionState.emitProviderEvent({
      type: "message.updated",
      driver: services.driver,
      message: artifacts.message,
    });
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: artifacts.turnItem,
    });
  });

  const projectSubagentNotification = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    notification: EffectAcpSchema.SessionNotification,
    owner: ActiveAcpTurn,
  ) {
    const update = notification.update;
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = acpContentBlockDisplayText(update.content);
      if (text !== undefined) {
        yield* emitSubagentAssistant(subagent, text, "append", update.messageId);
      }
    } else if (update.sessionUpdate === "tool_call_content_chunk") {
      yield* projectSubagentTool(subagent, notification.sessionId, update, undefined, owner);
    } else if (update.sessionUpdate === "agent_message") {
      if (update.content === undefined) return;
      const text = (update.content ?? [])
        .flatMap((content) => {
          const display = acpContentBlockDisplayText(content);
          return display === undefined ? [] : [display];
        })
        .join("\n");
      yield* emitSubagentAssistant(subagent, text, "replace", update.messageId);
    }
  });

  const projectSubagentTool = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    sessionId: string,
    toolCall:
      | AcpToolCallState
      | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
    projectedStatus?: ProjectedToolStatus,
    owner?: ActiveAcpTurn,
  ) {
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const key =
      sessionId === subagent.childSessionId
        ? `${nativeTaskId}:tool:${toolCall.toolCallId}`
        : `${nativeTaskId}:session:${sessionId}:tool:${toolCall.toolCallId}`;
    const context = subagent.toolState;
    const rootSessionId = yield* Ref.get(sessionState.activeSessionId);
    subagent.toolSessionIds.set(key, sessionId);
    const previous = context.tools.get(key);
    if ("sessionUpdate" in toolCall) {
      if (toolCall.content.type !== "content") return;
      const text = acpContentBlockDisplayText(toolCall.content.content);
      if (text === undefined || text.length === 0) return;
      toolCall = {
        toolCallId: toolCall.toolCallId,
        data: { content: appendToolContentText(previous?.data.content, text) },
      };
    }
    const merged = mergeToolCallState(previous, toolCall);
    projectedStatus ??= owner === undefined ? undefined : stoppedToolStatus(owner, merged);
    if (merged.status !== "failed") subagent.interruptedToolIds.delete(key);
    if (projectedStatus === "interrupted") subagent.interruptedToolIds.add(key);
    if (merged.status === "failed" && subagent.interruptedToolIds.has(key))
      projectedStatus = "interrupted";
    context.tools.set(key, merged);
    if (
      projectedStatus === undefined &&
      !shouldPersistToolUpdate(context, key, previous, merged, merged.status)
    )
      return;
    const mcpIdentity = extractMcpToolCallIdentity(merged, {
      embeddedTerminalCommands: [
        ...terminal.embeddedTerminalCommands(sessionId, toolCall.toolCallId),
        ...(rootSessionId === null
          ? []
          : terminal.embeddedTerminalCommands(rootSessionId, toolCall.toolCallId)),
      ],
    });
    const now = yield* DateTime.now;
    const status = projectedStatus ?? toolStatus(merged.status);
    const startedAt = context.toolStartedAt.get(key) ?? now;
    context.toolStartedAt.set(key, startedAt);
    const ordinal = planning.resolveSubagentChildOrdinal(subagent, key);
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: {
        id: sessionContext.providerTurnItemId(key),
        threadId: subagent.childThreadId,
        runId: null,
        nodeId: subagent.childRootNodeId,
        providerThreadId: subagent.task.providerThreadId,
        providerTurnId: null,
        nativeItemRef: { driver: services.driver, nativeId: key, strength: "strong" },
        parentItemId: null,
        ordinal,
        status,
        title: merged.title ?? merged.kind ?? "Tool",
        startedAt,
        completedAt: completedAtForStatus(status, now),
        updatedAt: now,
        type: "dynamic_tool",
        ...(mcpIdentity === undefined
          ? {}
          : mcpToolPresentation({
              serverName: mcpIdentity.server,
              toolName: mcpIdentity.tool,
              source: unknownRecord(
                (
                  unknownRecord(unknownRecord(merged.data.rawOutput)?.result) ??
                  unknownRecord(merged.data.rawOutput)
                )?._meta,
              )?.source,
            })),
        toolName:
          mcpIdentity === undefined
            ? (merged.title ?? merged.kind ?? "Tool")
            : `${mcpIdentity.server}.${mcpIdentity.tool}`,
        input: merged.data.rawInput ?? null,
        output: merged.data.rawOutput ?? merged.data.content ?? null,
      },
    });
  });

  const terminalizeSubagentTools = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    for (const [key, tool] of subagent.toolState.tools) {
      if (
        toolStatus(tool.status) !== "running" &&
        toolStatus(tool.status) !== "pending" &&
        toolStatus(tool.status) !== "waiting"
      )
        continue;
      const sessionId = subagent.toolSessionIds.get(key);
      if (sessionId !== undefined)
        yield* projectSubagentTool(
          subagent,
          sessionId,
          { ...tool, status: "failed" },
          "interrupted",
        );
    }
  });

  const emitSubagent = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) {
    // Providers with cancellation detection already classify their subagent failures.
    const update: AcpAdapterV2SubagentUpdate =
      services.flavor.isCancelledToolCall === undefined &&
      context.interrupted &&
      reported.status === "failed"
        ? { ...reported, status: "interrupted" }
        : reported;
    // Hydration uses a new toolCallId but references the original child by subagent_id or task id.
    const existing =
      context.subagents.get(update.nativeTaskId) ??
      (update.childSessionId !== null
        ? context.subagentsBySessionId.get(update.childSessionId)
        : undefined);
    const updateIsTerminal = acpSubagentStatusIsTerminal(update.status);
    if (
      existing !== undefined &&
      acpSubagentStatusIsTerminal(existing.task.status) &&
      !updateIsTerminal
    ) {
      return;
    }
    if (
      existing !== undefined &&
      existing.task.status === update.status &&
      updateIsTerminal &&
      existing.terminalStatusProjected
    ) {
      return;
    }
    // Empty-prompt hydration must match existing lineage; only spawn ACKs can create it.
    if (existing === undefined) {
      const isHydrationOnly = update.prompt === "" && update.title === null;
      if (isHydrationOnly || update.suppressNormalTool === false) {
        return;
      }
    }
    const now = yield* DateTime.now;
    const nativeTaskId = existing?.task.nativeTaskRef?.nativeId ?? update.nativeTaskId;
    const nativeItemRef = {
      driver: services.driver,
      nativeId: nativeTaskId,
      strength: "strong" as const,
    };
    const nodeId = existing?.task.id ?? sessionContext.providerNodeId(nativeTaskId);
    const childThreadId =
      existing?.childThreadId ??
      services.idAllocator.derive.subagentThread({
        driver: services.driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        nativeThreadId: `${context.nativeThreadId}:task:${nativeTaskId}`,
      });
    const childRootNodeId =
      existing?.childRootNodeId ?? sessionContext.providerNodeId(`${nativeTaskId}:child-root`);
    const turnItemId = existing?.turnItemId ?? sessionContext.providerTurnItemId(nativeTaskId);
    const turnItemOrdinal =
      existing?.turnItemOrdinal ?? (yield* planning.resolveItemOrdinal(context, nativeTaskId));
    const taskStatus = update.status;
    const task: OrchestrationV2Subagent = {
      ...(existing?.task ?? {
        id: nodeId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        parentNodeId: context.input.rootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver: services.driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: nativeItemRef,
        prompt: update.prompt,
        title: update.title,
        result: null,
        startedAt: now,
      }),
      model: update.model?.trim() || existing?.task.model || null,
      status: taskStatus,
      result: update.result ?? existing?.task.result ?? null,
      completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
      updatedAt: now,
    };
    const subagent: ActiveAcpSubagent = existing ?? {
      task,
      childThreadId,
      childRootNodeId,
      turnItemId,
      turnItemOrdinal,
      providerTurnId: context.providerTurnId,
      parentProviderThreadId: context.input.providerThread.id,
      childSessionId: null,
      assistantText: "",
      assistantMessages: new Map(),
      pendingAssistantMessages: new Set(),
      childItemOrdinals: new Map(),
      nextChildOrdinal: 101,
      terminalStatusProjected: false,
      toolState: {
        tools: new Map(),
        toolUpdatesSkipped: new Map(),
        toolStartedAt: new Map(),
      },
      interruptedToolIds: new Set(),
      toolSessionIds: new Map(),
    };
    subagent.task = task;
    context.subagents.set(nativeTaskId, subagent);

    if (existing === undefined) {
      yield* sessionState.emitProviderEvent({
        type: "app_thread.created",
        driver: services.driver,
        appThread: makeSubagentChildThread({
          parentThread: context.input.appThread,
          childThreadId,
          parentNodeId: nodeId,
          activeProviderThreadId: null,
          providerInstanceId: context.input.modelSelection.instanceId,
          modelSelection: {
            ...context.input.modelSelection,
            model: task.model ?? context.input.modelSelection.model,
          },
          title: subagentThreadTitle({
            parentTitle: context.input.appThread.title,
            title: update.title,
            prompt: update.prompt,
            ordinal: context.subagents.size,
          }),
          now,
          createdBy: "agent",
          creationSource: "provider",
        }),
      });
      const promptNativeItemId = `${nativeTaskId}:prompt`;
      const promptArtifacts = makeSubagentConversationArtifacts({
        senderThreadId: context.input.threadId,
        messageId: sessionContext.providerMessageId(promptNativeItemId),
        turnItemId: sessionContext.providerTurnItemId(promptNativeItemId),
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver: services.driver, nativeId: promptNativeItemId, strength: "weak" },
        role: "user",
        text: update.prompt,
        ordinal: 100,
        now,
      });
      yield* sessionState.emitProviderEvent({
        type: "message.updated",
        driver: services.driver,
        message: promptArtifacts.message,
      });
      yield* sessionState.emitProviderEvent({
        type: "turn_item.updated",
        driver: services.driver,
        turnItem: promptArtifacts.turnItem,
      });
    }

    const childSessionId = update.childSessionId;
    if (childSessionId !== null && subagent.childSessionId === null) {
      subagent.childSessionId = childSessionId;
      context.subagentsBySessionId.set(childSessionId, subagent);
      const providerThread = makeProviderThread({
        driver: services.driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        idAllocator: services.idAllocator,
        appThreadId: childThreadId,
        providerSessionId: sessionContext.input.providerSessionId,
        nativeThreadId: childSessionId,
        ...(sessionContext.itemIdentityVersion === undefined
          ? {}
          : { itemIdentityVersion: sessionContext.itemIdentityVersion }),
        forkedFrom: {
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
        },
        now,
      });
      subagent.task = { ...subagent.task, providerThreadId: providerThread.id };
      yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
        new Map(current).set(childSessionId, providerThread),
      );
      yield* sessionState.emitProviderEvent({
        type: "provider_thread.updated",
        driver: services.driver,
        providerThread: { ...providerThread, status: "idle" },
      });
      const buffered = context.pendingSubagentNotifications.get(childSessionId) ?? [];
      context.pendingSubagentNotifications.delete(childSessionId);
      yield* Effect.forEach(
        buffered,
        (notification) => projectSubagentNotification(subagent, notification, context),
        { concurrency: 1, discard: true },
      );
    }

    yield* flushSubagentAssistant(subagent);
    // A failed child's result explains the failure; it is not the child's reply.
    if (
      taskStatus !== "running" &&
      reported.status !== "failed" &&
      subagent.assistantText.length === 0 &&
      update.result !== null
    ) {
      yield* emitSubagentAssistant(subagent, update.result);
    }
    const result = update.result ?? subagent.task.result ?? (subagent.assistantText || null);
    subagent.task = {
      ...subagent.task,
      status: taskStatus,
      result,
      completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
      updatedAt: now,
    };
    const providerThreadId = subagent.task.providerThreadId;
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: subagent.task.runId,
        parentNodeId: subagent.task.parentNodeId,
        rootNodeId: subagent.task.parentNodeId,
        kind: "subagent",
        status: taskStatus,
        countsForRun: false,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
      },
    });
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: childRootNodeId,
        threadId: childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: childRootNodeId,
        kind: "root_turn",
        status: taskStatus,
        countsForRun: false,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
      },
    });
    yield* sessionState.emitProviderEvent({
      type: "subagent.updated",
      driver: services.driver,
      subagent: subagent.task,
    });
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: subagent.task.runId,
        nodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: turnItemOrdinal,
        status: taskStatus,
        title: subagent.task.title,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: subagent.task.id,
        origin: "provider_native",
        driver: services.driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        childThreadId,
        prompt: subagent.task.prompt,
        result,
      },
    });
    if (acpSubagentStatusIsTerminal(taskStatus)) {
      subagent.terminalStatusProjected = true;
    }
  });
  return {
    flushPendingSubagentAssistant,
    flushSubagentAssistant,
    projectSubagentNotification,
    projectSubagentTool,
    terminalizeSubagentTools,
    emitSubagent,
  };
}
export type AcpSubagents = ReturnType<typeof makeAcpSubagents>;
