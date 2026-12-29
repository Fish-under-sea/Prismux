import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import { HTML_RENDER_TOOL_NAME } from "@prismux/core-shared/htmlRender";
import { isWorkspaceImagePreviewPath } from "@prismux/core-shared/mediaPreview";
import { resolvePrismuxMcpToolId } from "@prismux/core-shared/prismuxMcpToolPresentation";
import { formatReadToolLabel, formatSearchToolLabel } from "@prismux/core-shared/toolActivity";
import { compactDynamicToolOutput, htmlRenderFromToolItem } from "@prismux/core-shared/toolOutput";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import { mcpToolPresentation } from "@prismux/provider-core/server/mcpToolPresentation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { unknownRecord } from "../clientPolicy.ts";
import {
  applyAcpAgentTerminalUpdate,
  extractAcpTodoToolPlanUpdate,
  extractMcpToolCallIdentity,
  mergeToolCallState,
  type AcpToolCallState,
} from "../runtimeModel.ts";
import type { AcpBackground } from "./background.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import type { AcpHistory } from "./history.ts";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpChildSessions } from "./nativeChildren.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpSubagents } from "./subagents.ts";
import type { AcpTerminal } from "./terminalEnvironment.ts";
import type { AcpStreams } from "./textStreams.ts";
import {
  acpMcpToolCallOutput,
  nonEmptyText,
  textFromUnknown,
  commandExitCode,
  acpProjectedCommandExitCode,
  structuredFileChanges,
  acpToolCallSnippetEdit,
  acpToolCallDiffUnpreviewable,
  acpToolCallDiffPatch,
  resolvedPathInfo,
  pathFromToolCall,
  acpBackendWebSearch,
  toolStatus,
  type ProjectedToolStatus,
  stoppedToolStatus,
  nodeStatus,
  completedAtForStatus,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  shouldPersistToolUpdate,
} from "./toolModel.ts";
import type { ActiveAcpTurn } from "./turnState.ts";

export function makeAcpTools({
  services,
  sessionContext,
  terminal,
  sessionState,
  background,
  planning,
  streams,
  subagents,
  childSessions,
  backgroundSettlement,
  history,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly background: AcpBackground;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
  readonly subagents: AcpSubagents;
  readonly childSessions: AcpChildSessions;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly history: AcpHistory;
}) {
  // let breaks circular inference from monitor hydration re-entry.
  let emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void> = () => Effect.void;

  const markAwaitingBackgroundHydration =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
      if (context.awaitingBackgroundHydration.has(taskId)) return;
      context.awaitingBackgroundHydration.add(taskId);
      yield* Effect.gen(function* () {
        yield* Effect.sleep("60000 millis");
        if (context.finalized || !context.awaitingBackgroundHydration.has(taskId)) return;
        context.awaitingBackgroundHydration.delete(taskId);
        const toolCallId = context.toolCallIdsByBackgroundTaskId.get(taskId);
        const tool = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
        if (tool !== undefined) {
          const status = toolStatus(tool.status);
          if (status === "pending" || status === "running") {
            yield* emitTool(context, { ...tool, status: "completed" });
          }
        }
        yield* backgroundSettlement.rearmDeferredFinalize(context);
      }).pipe(Effect.forkIn(sessionContext.sessionScope), Effect.asVoid);
    });

  const markPendingInjectedReport =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
      if (!context.promptSettled) return;
      if (context.pendingInjectedReport.has(taskId)) return;
      context.pendingInjectedReport.add(taskId);
      yield* Effect.gen(function* () {
        yield* Effect.sleep("25000 millis");
        if (context.finalized || !context.pendingInjectedReport.has(taskId)) return;
        context.pendingInjectedReport.delete(taskId);
        yield* backgroundSettlement.rearmDeferredFinalize(context);
      }).pipe(Effect.forkIn(sessionContext.sessionScope), Effect.asVoid);
    });

  const clearMidTurnUnreportedTaskIds = (taskIds: ReadonlyArray<string>) =>
    Ref.update(background.midTurnUnreportedCompletedTaskIds, (current) => {
      let next: Set<string> | null = null;
      for (const taskId of taskIds) {
        if (!current.has(taskId)) continue;
        if (next === null) next = new Set(current);
        next.delete(taskId);
      }
      return next ?? current;
    });

  emitTool = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) {
    if (context.assistant.current?.sourceMessageId == null)
      yield* streams.closeTextStream(context, "assistant");
    if (context.reasoning.current?.sourceMessageId == null)
      yield* streams.closeTextStream(context, "reasoning");
    yield* streams.closeTextStream(context, "user");
    const previous = context.tools.get(incoming.toolCallId);
    const merged = mergeToolCallState(previous, incoming);
    const normalized = services.flavor.normalizeToolCall?.(merged) ?? merged;
    const backgroundTaskId = services.flavor.extractBackgroundTaskId?.(normalized);
    const backgroundCommandTaskId =
      services.flavor.isBackgroundCommandTool?.(normalized) === true
        ? backgroundTaskId
        : previous?.backgroundCommandTaskId;
    if (
      backgroundCommandTaskId !== undefined &&
      !context.backgroundCommands.has(backgroundCommandTaskId)
    ) {
      context.backgroundCommands.set(backgroundCommandTaskId, null);
    }
    const completion =
      context.promptSettled && backgroundCommandTaskId !== undefined
        ? (context.backgroundCommands.get(backgroundCommandTaskId) ?? undefined)
        : undefined;
    // Preserve hydrated output; only a replayed start ACK needs its output restored.
    const toolCall =
      completion === undefined
        ? normalized
        : {
            ...(backgroundTaskId === undefined || completion.output === undefined
              ? normalized
              : backgroundSettlement.setToolOutputText(normalized, completion.output)),
            status: completion.status,
          };
    context.tools.set(
      toolCall.toolCallId,
      backgroundCommandTaskId === undefined ? toolCall : { ...toolCall, backgroundCommandTaskId },
    );
    // A failure racing Stop needs the provider's cancellation signal before relabeling it.
    const previousStatus = previous === undefined ? undefined : toolStatus(previous.status);
    if (
      context.interrupted &&
      toolCall.status === "failed" &&
      services.flavor.isCancelledToolCall?.(rawPayload) === true &&
      (previousStatus === undefined ||
        previousStatus === "pending" ||
        previousStatus === "running" ||
        previousStatus === "waiting")
    ) {
      context.stoppedToolCallIds.add(toolCall.toolCallId);
    }
    const stoppedStatus =
      projectedStatus ??
      (toolCall.status === "failed" && context.stoppedToolCallIds.has(toolCall.toolCallId)
        ? "interrupted"
        : undefined);
    if (
      sessionState.followsAgentWorkState &&
      projectedStatus === undefined &&
      services.flavor.isProvisionalSubagentTool?.(toolCall)
    ) {
      yield* backgroundSettlement.rearmDeferredFinalize(context);
      return;
    }
    if (backgroundTaskId !== undefined) {
      context.toolCallIdsByBackgroundTaskId.set(backgroundTaskId, toolCall.toolCallId);
      if (services.flavor.isPersistentBackgroundTool?.(toolCall) === true) {
        context.persistentBackgroundTaskIds.add(backgroundTaskId);
      }
      const backgroundStatus = projectedStatus ?? toolStatus(toolCall.status);
      yield* background.setBackgroundTaskRunning(
        backgroundTaskId,
        backgroundStatus === "pending" || backgroundStatus === "running",
      );
      if (
        !context.promptSettled &&
        backgroundStatus !== "pending" &&
        backgroundStatus !== "running"
      ) {
        yield* Ref.update(background.handledBackgroundTaskIdsInActiveTurn, (current) =>
          new Set(current).add(backgroundTaskId),
        );
        yield* Ref.update(background.midTurnUnreportedCompletedTaskIds, (current) => {
          if (!current.has(backgroundTaskId)) return current;
          const next = new Set(current);
          next.delete(backgroundTaskId);
          return next;
        });
      }
    }

    const backgroundCompletions =
      projectedStatus === undefined
        ? (services.flavor.extractBackgroundTaskCompletion?.(toolCall) ?? [])
        : [];
    let hydratedRegisteredMonitor = false;
    for (const backgroundCompletion of backgroundCompletions) {
      yield* background.applyBackgroundTaskMutationRunning(backgroundCompletion);
      if (backgroundCompletion.status !== "running") {
        yield* Ref.update(background.handledBackgroundTaskIdsInActiveTurn, (current) =>
          new Set(current).add(backgroundCompletion.taskId),
        );
        yield* Ref.update(background.midTurnUnreportedCompletedTaskIds, (current) => {
          if (!current.has(backgroundCompletion.taskId)) return current;
          const next = new Set(current);
          next.delete(backgroundCompletion.taskId);
          return next;
        });
      }
      if (backgroundCompletion.status !== "running") {
        context.awaitingBackgroundHydration.delete(backgroundCompletion.taskId);
      }
      const owner = context.toolCallIdsByBackgroundTaskId.has(backgroundCompletion.taskId)
        ? context
        : ((yield* background.detachedBackgroundCommandTurn(backgroundCompletion.taskId)) ??
          context);
      const targetToolCallId = owner.toolCallIdsByBackgroundTaskId.get(backgroundCompletion.taskId);
      if (targetToolCallId !== undefined) {
        hydratedRegisteredMonitor = true;
      }
      const target = targetToolCallId !== undefined ? owner.tools.get(targetToolCallId) : undefined;
      if (target !== undefined && target.toolCallId !== toolCall.toolCallId) {
        const nextStatus =
          backgroundCompletion.status === "running"
            ? ("inProgress" as const)
            : backgroundCompletion.status === "failed"
              ? ("failed" as const)
              : ("completed" as const);
        const hydrated =
          backgroundCompletion.appendOutput.length > 0
            ? backgroundSettlement.isMonitorEndNoticeText(
                backgroundSettlement.toolOutputText(target),
              ) || backgroundSettlement.toolOutputText(target).trim().length === 0
              ? backgroundSettlement.setToolOutputText(
                  { ...target, status: nextStatus },
                  backgroundCompletion.appendOutput,
                )
              : backgroundSettlement.appendToolOutputText(
                  { ...target, status: nextStatus },
                  backgroundCompletion.appendOutput,
                )
            : { ...target, status: nextStatus };
        // BackgroundTaskStarted normalization can reopen this row, so keep the
        // completion for settlement when no task_completed recorded one.
        if (
          backgroundCompletion.status !== "running" &&
          owner.backgroundCommands.get(backgroundCompletion.taskId) === null
        ) {
          owner.backgroundCommands.set(backgroundCompletion.taskId, {
            status: backgroundCompletion.status,
            output: backgroundSettlement.toolOutputText(hydrated),
          });
        }
        yield* emitTool(owner, hydrated);
      }
    }

    // Monitor TaskOutput resembles subagent hydration; do not invent a subagent.
    const subagentUpdate = hydratedRegisteredMonitor
      ? undefined
      : sessionState.extractSubagentUpdate(toolCall);
    if (subagentUpdate !== undefined) {
      yield* subagents.emitSubagent(
        context,
        stoppedStatus === "interrupted" && subagentUpdate.status === "failed"
          ? { ...subagentUpdate, status: "interrupted" }
          : subagentUpdate,
      );
      if (sessionState.followsAgentWorkState) yield* childSessions.syncNativeChildren(context);
      if (subagentUpdate.suppressNormalTool !== false) {
        yield* backgroundSettlement.rearmDeferredFinalize(context);
        return;
      }
    }
    const proposedPlanMarkdown = services.flavor.extractProposedPlanMarkdown?.(toolCall);
    if (proposedPlanMarkdown !== undefined && proposedPlanMarkdown.length > 0) {
      yield* planning.captureProposedPlan({ planMarkdown: proposedPlanMarkdown });
    }
    const todoPlanUpdate =
      services.flavor.extractTodoPlanUpdate?.(toolCall) ?? extractAcpTodoToolPlanUpdate(toolCall);
    if (
      todoPlanUpdate !== undefined &&
      (todoPlanUpdate.kind === "removed" ||
        (todoPlanUpdate.kind === "items" && todoPlanUpdate.plan.length > 0))
    ) {
      yield* history.emitPlan(context, todoPlanUpdate, false).pipe(Effect.orDie);
      if (todoPlanUpdate.kind === "removed") {
        yield* history.emitPlan(context, todoPlanUpdate, true).pipe(Effect.orDie);
      }
      if (previous === undefined || context.todoPlanToolCallIds.has(toolCall.toolCallId)) {
        context.todoPlanToolCallIds.add(toolCall.toolCallId);
        yield* backgroundSettlement.rearmDeferredFinalize(context);
        return;
      }
    }
    if (
      stoppedStatus === undefined &&
      !shouldPersistToolUpdate(context, toolCall.toolCallId, previous, toolCall, merged.status)
    ) {
      yield* backgroundSettlement.rearmDeferredFinalize(context);
      return;
    }
    const status =
      stoppedStatus ??
      (services.flavor.isCancelledToolCall === undefined
        ? stoppedToolStatus(context, toolCall)
        : undefined) ??
      toolStatus(toolCall.status);
    const now = yield* DateTime.now;
    const nativeItemId = `${context.nativeThreadId}:tool:${toolCall.toolCallId}`;
    const ordinal = yield* planning.resolveItemOrdinal(context, nativeItemId);
    const nodeId = sessionContext.providerNodeId(nativeItemId);
    const turnItemId = sessionContext.providerTurnItemId(nativeItemId);
    const nativeItemRef = {
      driver: services.driver,
      nativeId: toolCall.toolCallId,
      strength: "strong" as const,
    };
    const startedAt = context.toolStartedAt.get(toolCall.toolCallId) ?? now;
    context.toolStartedAt.set(toolCall.toolCallId, startedAt);
    const completedAt = completedAtForStatus(status, now);
    const title = toolCall.title ?? null;
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        parentNodeId: context.input.rootNodeId,
        rootNodeId: context.input.rootNodeId,
        kind: "tool_call",
        status: nodeStatus(status),
        countsForRun: true,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });

    const base = {
      id: turnItemId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      nodeId,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status,
      title,
      startedAt,
      completedAt,
      updatedAt: now,
    } as const;
    const rawInput = toolCall.data.rawInput;
    const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
    const changes = structuredFileChanges(toolCall);
    const path = changes[0]?.path ?? pathFromToolCall(toolCall);
    const diffText = acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
    const rawInputRecord = unknownRecord(rawInput);
    const inputVariant =
      typeof rawInputRecord?.variant === "string"
        ? rawInputRecord.variant.trim().toLowerCase()
        : "";
    const rawOutputRecord = unknownRecord(rawOutput);
    const outputCommand =
      typeof rawOutputRecord?.command === "string" && rawOutputRecord.command.trim().length > 0
        ? rawOutputRecord.command.trim()
        : undefined;
    const monitorCommand =
      (typeof rawInputRecord?.command === "string" && rawInputRecord.command.trim().length > 0
        ? rawInputRecord.command.trim()
        : undefined) ?? outputCommand;
    const outputIsBashResult =
      typeof rawOutputRecord?.type === "string" &&
      rawOutputRecord.type.trim().toLowerCase() === "bash" &&
      commandExitCode(rawOutput) !== undefined;
    const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
    const mcpIdentity = extractMcpToolCallIdentity(toolCall, {
      embeddedTerminalCommands: terminal.embeddedTerminalCommands(
        context.nativeThreadId,
        toolCall.toolCallId,
      ),
    });
    let turnItem: OrchestrationV2TurnItem;
    if (toolCall.toolCallId.startsWith("acp-compaction:")) {
      const summary =
        (status === "failed" ? textFromUnknown(toolCall.data.compactionError) : undefined) ||
        textFromUnknown(rawOutput);
      turnItem = {
        ...base,
        type: "compaction",
        driver: services.driver,
        ...(summary === undefined ? {} : { summary }),
        ...(context.contextUsage?.usedTokens === undefined
          ? {}
          : { beforeTokenCount: context.contextUsage.usedTokens }),
      };
      if (status === "completed") {
        context.compactedThisTurn = true;
        context.contextUsage = null;
        context.liveTokenUsage = undefined;
        yield* Ref.update(sessionState.contextUsageBySessionId, (current) => {
          const updated = new Map(current);
          updated.delete(context.nativeThreadId);
          return updated;
        });
        const knownProviderThread = (yield* Ref.get(
          sessionState.providerThreadByNativeSessionId,
        )).get(context.nativeThreadId);
        if (knownProviderThread !== undefined && knownProviderThread.contextUsage !== null) {
          const clearedProviderThread: OrchestrationV2ProviderThread = {
            ...knownProviderThread,
            contextUsage: null,
            updatedAt: now,
          };
          yield* Ref.update(sessionState.providerThreadByNativeSessionId, (current) =>
            new Map(current).set(context.nativeThreadId, clearedProviderThread),
          );
          yield* sessionState.emitProviderEvent({
            type: "provider_thread.updated",
            driver: services.driver,
            providerThread: clearedProviderThread,
          });
        }
        // A completion projected at turn end must not swallow the agent's later real one.
        yield* sessionState.markSessionCompacted(
          context.nativeThreadId,
          projectedStatus === undefined
            ? toolCall.toolCallId.slice("acp-compaction:".length)
            : undefined,
        );
      }
    } else if (mcpIdentity !== undefined) {
      const toolName = `${mcpIdentity.server}.${mcpIdentity.tool}`;
      const input =
        mcpIdentity.input ?? unknownRecord(rawInputRecord?.arguments) ?? rawInputRecord ?? {};
      let output = rawOutput === undefined ? undefined : acpMcpToolCallOutput(rawOutput);
      const isHtmlRender = resolvePrismuxMcpToolId(toolName) === HTML_RENDER_TOOL_NAME;
      const isError =
        compactDynamicToolOutput(output)?.isError === true ||
        compactDynamicToolOutput(rawOutputRecord?.result)?.isError === true;
      if (
        isHtmlRender &&
        (status === "failed" || (status === "completed" && isError)) &&
        previous?.status !== "failed" &&
        previous?.status !== "completed"
      ) {
        // A failed call may have published before the provider lost its result.
        yield* services.mcpSessions.takeHtmlRender(
          context.input.threadId,
          input,
          htmlRenderFromToolItem({ toolName, output }),
        );
      }
      if (status === "completed" && isHtmlRender && !isError) {
        const reportedPage = htmlRenderFromToolItem({ toolName, output });
        // Antigravity replaces MCP results with summaries, including on repeated completions.
        const previousPage = htmlRenderFromToolItem({
          toolName,
          output: acpMcpToolCallOutput(previous?.data.rawOutput ?? previous?.data.content),
        });
        const page = reportedPage
          ? yield* services.mcpSessions.takeHtmlRender(context.input.threadId, input, reportedPage)
          : (previousPage ??
            (yield* services.mcpSessions.takeHtmlRender(context.input.threadId, input)));
        if (reportedPage === undefined && page !== undefined) {
          output = { htmlRender: page };
          context.tools.set(toolCall.toolCallId, {
            ...toolCall,
            data: { ...toolCall.data, rawOutput: output },
          });
        }
      }
      turnItem = {
        ...base,
        title: null,
        ...mcpToolPresentation({
          serverName: mcpIdentity.server,
          toolName: mcpIdentity.tool,
          source: unknownRecord((unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta)
            ?.source,
        }),
        type: "dynamic_tool",
        toolName,
        input,
        ...(output === undefined ? {} : { output }),
      };
      yield* sessionState.emitProviderEvent({
        type: "turn_item.updated",
        driver: services.driver,
        turnItem,
      });
      yield* backgroundSettlement.rearmDeferredFinalize(context);
      return;
    } else if (changes.length > 0) {
      turnItem = {
        ...base,
        type: "file_change",
        fileName: changes[0]!.path,
        changes,
        ...(diffText === undefined ? {} : { diffStr: diffText }),
      };
    } else {
      switch (toolCall.kind) {
        case "read":
          turnItem = {
            ...base,
            title: path ? formatReadToolLabel(path) : (title ?? "Read file"),
            type: "dynamic_tool",
            toolName: "Read",
            ...(path !== undefined &&
            path.length <= 4096 &&
            !/[\r\n]/.test(path) &&
            isWorkspaceImagePreviewPath(path)
              ? { viewedImagePath: path }
              : {}),
            input:
              path === undefined ||
              ["path", "filePath", "file_path"].some((key) => rawInputRecord?.[key] === path)
                ? (rawInputRecord ?? {})
                : { ...rawInputRecord, path },
            ...(rawOutput === undefined ? {} : { output: rawOutput }),
          };
          break;
        case "search": {
          const backendSearch = acpBackendWebSearch(
            rawInputRecord,
            rawOutput,
            typeof toolCall.data.title === "string" ? toolCall.data.title : title,
          );
          if (backendSearch !== undefined) {
            const label = nonEmptyText(toolCall.data.title, title ?? "Web search")
              .replace(/:\s*$/u, "")
              // Antigravity titles the call "Running search_web".
              .replace(/^\s*(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$/iu, "Web search");
            turnItem = {
              ...base,
              title: backendSearch.query === undefined ? label : `${label}: ${backendSearch.query}`,
              type: "web_search",
              ...(backendSearch.query === undefined ? {} : { patterns: [backendSearch.query] }),
              ...(backendSearch.results.length === 0 ? {} : { results: backendSearch.results }),
            };
            break;
          }
          const pathIsQuery = resolvedPathInfo(toolCall)?.fromQuery === true;
          turnItem = {
            ...base,
            title:
              formatSearchToolLabel({
                rawInput: rawInputRecord,
                input: rawInputRecord,
                ...(path === undefined ? {} : { pattern: path }),
              }) ?? title,
            type: "file_search",
            ...(path === undefined ? {} : { pattern: path }),
            ...(path === undefined || (pathIsQuery && textFromUnknown(rawOutput) === undefined)
              ? {}
              : {
                  results: [
                    {
                      fileName: path,
                      ...(textFromUnknown(rawOutput) === undefined
                        ? {}
                        : { preview: textFromUnknown(rawOutput) }),
                    },
                  ],
                }),
          };
          break;
        }
        case "execute": {
          const exitCode = acpProjectedCommandExitCode(status, rawOutput);
          turnItem = {
            ...base,
            type: "command_execution",
            input: toolCall.command ?? monitorCommand ?? "",
            ...(textFromUnknown(rawOutput) === undefined
              ? {}
              : { output: textFromUnknown(rawOutput) }),
            ...(exitCode === undefined ? {} : { exitCode }),
          };
          break;
        }
        case "edit":
        case "delete":
        case "move": {
          const snippet = acpToolCallSnippetEdit(toolCall.data.content);
          const unpreviewable = acpToolCallDiffUnpreviewable(toolCall.data.content);
          turnItem = {
            ...base,
            type: "file_change",
            fileName: path ?? toolCall.title ?? "File change",
            ...(snippet ?? (unpreviewable || diffText === undefined ? {} : { diffStr: diffText })),
          };
          break;
        }
        case "fetch": {
          // Grok rawOutput.Content is unreadable by textFromUnknown; bounded content blocks duplicate it.
          const snippet = textFromUnknown(toolCall.data.content) ?? textFromUnknown(rawOutput);
          turnItem = {
            ...base,
            type: "web_search",
            ...(path === undefined ? {} : { patterns: [path] }),
            ...(path === undefined
              ? {}
              : {
                  results: [
                    {
                      url: path,
                      ...(snippet === undefined ? {} : { snippet }),
                    },
                  ],
                }),
          };
          break;
        }
        default:
          if (projectAsCommandExecution) {
            const exitCode = acpProjectedCommandExitCode(status, rawOutput);
            turnItem = {
              ...base,
              type: "command_execution",
              input: toolCall.command ?? monitorCommand ?? "",
              ...(textFromUnknown(rawOutput) === undefined
                ? {}
                : { output: textFromUnknown(rawOutput) }),
              ...(exitCode === undefined ? {} : { exitCode }),
              ...(inputVariant === "monitor" ? { monitor: true } : {}),
            };
          } else {
            const toolMeta = unknownRecord(toolCall.data.meta);
            const dshToolName =
              typeof toolMeta?.dshToolName === "string"
                ? toolMeta.dshToolName.trim().toLowerCase()
                : undefined;
            turnItem = {
              ...base,
              type: "dynamic_tool",
              toolName:
                dshToolName === "skill" ? "skill" : (toolCall.title ?? toolCall.kind ?? null),
              input: rawInput ?? {},
              ...(rawOutput === undefined ? {} : { output: rawOutput }),
            };
          }
      }
    }
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem,
    });
    yield* backgroundSettlement.rearmDeferredFinalize(context);
  });

  const projectAgentTerminalUpdate = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (
      update.sessionUpdate !== "terminal_update" &&
      update.sessionUpdate !== "terminal_output_chunk"
    ) {
      return false;
    }
    const terminalKey = terminal.sessionScopedId(notification.sessionId, update.terminalId);
    const next = applyAcpAgentTerminalUpdate(terminal.agentTerminalsById.get(terminalKey), update);
    terminal.agentTerminalsById.set(terminalKey, next);
    if (context === null || notification.sessionId !== context.nativeThreadId) return true;
    const status =
      next.exitStatus === undefined
        ? ("inProgress" as const)
        : next.exitStatus.exitCode === 0
          ? ("completed" as const)
          : ("failed" as const);
    const embeddedToolCallIds = terminal.toolCallIdsByAgentTerminalId.get(terminalKey);
    const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
    const projectedToolCallIds = linked
      ? [...embeddedToolCallIds]
      : [`acp-agent-terminal:${update.terminalId}`];
    const output = next.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS);
    for (const toolCallId of projectedToolCallIds) {
      const existing = context.tools.get(toolCallId);
      const seeded: AcpToolCallState =
        existing ??
        ({
          toolCallId,
          kind: "execute",
          title: next.command ?? "Terminal",
          status,
          ...(next.command === undefined ? {} : { command: next.command }),
          data: { toolCallId },
        } satisfies AcpToolCallState);
      yield* emitTool(
        context,
        backgroundSettlement.setToolOutputText(
          {
            ...seeded,
            // An agent-reported tool owns its status; terminal state only drives the synthetic one.
            status: (linked ? existing?.status : undefined) ?? status,
            ...(next.command === undefined ? {} : { command: next.command }),
          },
          output,
        ),
      );
    }
    return true;
  });
  return {
    emitTool,
    markAwaitingBackgroundHydration,
    markPendingInjectedReport,
    clearMidTurnUnreportedTaskIds,
    projectAgentTerminalUpdate,
  };
}
export type AcpTools = ReturnType<typeof makeAcpTools>;
