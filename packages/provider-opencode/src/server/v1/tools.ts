import type { Todo as OpenCodeTodo, ToolPart } from "@opencode-ai/sdk/v2";
import type { OrchestrationV2PlanStep, OrchestrationV2TurnItem } from "@prismux/core-contracts";
import { mcpToolPresentation } from "@prismux/provider-core/server/mcpToolPresentation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as OpenCodeRuntime from "../OpenCodeRuntime.js";
import { OPENCODE_PROVIDER } from "../protocol.js";
import { openCodeToolOutput, openCodeToolTurnItem } from "../toolItems.js";
import {
  toolStatus,
  toolInput,
  toolOutput,
  toolStartedAt,
  toolCompletedAt,
  toolTitle,
  providerRef,
} from "./sdk.js";
import type { OpenCodeV1Services } from "./services.js";
import type { ActiveOpenCodeTurn, OpenCodeThreadState } from "./state.js";
import type { OpenCodeV1Subagents } from "./subagents.js";
import type { OpenCodeV1Transport } from "./transport.js";

export function makeOpenCodeV1Tools(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
  subagents: OpenCodeV1Subagents,
) {
  const emitToolPart = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    part: ToolPart,
  ) {
    const normalizedTool = part.tool.toLowerCase();
    if (normalizedTool === "task") {
      yield* subagents.emitSubagent(state, turn, part);
      return;
    }
    if (normalizedTool === "question") return;
    const now = yield* DateTime.now;
    const status = toolStatus(part);
    const startedAt = toolStartedAt(part, now);
    const completedAt = toolCompletedAt(part, now);
    const nativeItemRef = providerRef(part.id);
    const nodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.id,
    });
    const turnItemId = services.idAllocator.derive.turnItemFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.id,
    });
    const base = {
      id: turnItemId,
      threadId: turn.threadId,
      runId: turn.runId,
      nodeId,
      providerThreadId: state.providerThread.id,
      providerTurnId: turn.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal: transport.itemOrdinal(turn, part.id),
      status: status.item,
      title: toolTitle(part),
      startedAt,
      completedAt,
      updatedAt: now,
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
    const input = toolInput(part);
    const output = toolOutput(part);
    const isNativeTool = part.tool === "code_search" || part.tool === "apply_patch";
    if (!isNativeTool && part.tool.includes("_") && turn.mcpServerNames === undefined) {
      const serverNames = yield* OpenCodeRuntime.runOpenCodeSdk("mcp.status", (signal) =>
        transport.client.mcp.status(undefined, { signal, throwOnError: true }),
      ).pipe(
        Effect.timeout("1 second"),
        Effect.map((response) => Object.keys(response.data ?? {})),
        Effect.catch(() => Effect.void),
      );
      if (serverNames !== undefined) turn.mcpServerNames = serverNames;
    }
    const matchingServers = turn.mcpServerNames?.filter(
      (name) => !isNativeTool && part.tool.startsWith(`${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_`),
    );
    const serverName = matchingServers?.length === 1 ? matchingServers[0] : undefined;
    const presentation =
      serverName === undefined
        ? {}
        : mcpToolPresentation({
            serverName,
            toolName: part.tool.slice(serverName.replace(/[^a-zA-Z0-9_-]/g, "_").length + 1),
            title: toolTitle(part) === part.tool ? undefined : toolTitle(part),
          });
    const files =
      part.state.status === "completed"
        ? part.state.attachments?.map((file) => ({ uri: file.url, mime: file.mime }))
        : undefined;
    const turnItem: OrchestrationV2TurnItem = matchingServers?.length
      ? {
          ...base,
          type: "dynamic_tool",
          ...presentation,
          toolName: part.tool,
          input,
          ...(output === undefined && !files?.length
            ? {}
            : { output: openCodeToolOutput(output, files) }),
        }
      : openCodeToolTurnItem(base, {
          name: part.tool,
          input,
          output,
          files,
          completedMetadata: part.state.status === "completed" ? part.state.metadata : undefined,
        });
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: nodeId,
        threadId: turn.threadId,
        runId: turn.runId,
        parentNodeId: turn.rootNodeId,
        rootNodeId: turn.rootNodeId,
        kind: "tool_call",
        status: status.node,
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem,
    });
  });

  const emitTodo = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    todos: ReadonlyArray<OpenCodeTodo>,
  ) {
    const now = yield* DateTime.now;
    if (turn.planId === null) {
      turn.planId = yield* services.idAllocator.allocate.plan({
        threadId: turn.threadId,
        ...(turn.runId === null ? {} : { runId: turn.runId }),
        driver: OPENCODE_PROVIDER,
      });
    }
    const planId = turn.planId;
    const nativeItemId = `${state.nativeSessionId}:todo:${turn.providerTurnId}`;
    const nodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId,
    });
    const turnItemId = services.idAllocator.derive.turnItemFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId,
    });
    // A cancelled todo is not outstanding work, and plan steps have no
    // cancelled status, so drop it rather than show it as pending.
    const steps: Array<OrchestrationV2PlanStep> = todos.flatMap((todo, index) =>
      todo.status === "cancelled"
        ? []
        : [
            {
              id: `${nativeItemId}:${index + 1}`,
              text: todo.content.trim() || `Todo ${index + 1}`,
              status:
                todo.status === "completed"
                  ? "completed"
                  : todo.status === "in_progress"
                    ? "running"
                    : "pending",
            },
          ],
    );
    const completed = todos.length > 0 && steps.every((step) => step.status === "completed");
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: nodeId,
        threadId: turn.threadId,
        runId: turn.runId,
        parentNodeId: turn.rootNodeId,
        rootNodeId: turn.rootNodeId,
        kind: "todo_list",
        status: completed ? "completed" : "running",
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef: providerRef(nativeItemId, "weak"),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: turn.startedAt,
        completedAt: completed ? now : null,
      },
    });
    yield* transport.emitProviderEvent({
      type: "plan.updated",
      driver: OPENCODE_PROVIDER,
      plan: {
        id: planId,
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId,
        status: completed ? "completed" : "active",
        kind: "todo_list",
        steps,
      },
    });
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem: {
        id: turnItemId,
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef: providerRef(nativeItemId, "weak"),
        parentItemId: null,
        ordinal: transport.itemOrdinal(turn, nativeItemId),
        status: completed ? "completed" : "running",
        title: "Todo list",
        startedAt: turn.startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
        type: "todo_list",
        planId,
        steps,
      },
    });
  });
  return { emitToolPart, emitTodo };
}
export type OpenCodeV1Tools = ReturnType<typeof makeOpenCodeV1Tools>;
