import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ActiveCodexTurnContext,
  CodexWebSearchItem,
  CodexDynamicToolItem,
} from "./turnContext.ts";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexSessionState } from "./sessionState.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import {
  codexItemStatus,
  webSearchPatterns,
  type CodexDynamicToolProjection,
} from "./toolItems.ts";
import { codexNativeItemRef } from "./protocol.ts";

export function makeCodexToolProjection(
  { idAllocator, continuationRequests, digest }: CodexAdapterEnvironment,
  { imageTurns, emitProviderEvent, resolveItemPosition }: CodexSessionState,
  projectCodexDynamicToolItem: (
    item: CodexDynamicToolItem,
  ) => Effect.Effect<CodexDynamicToolProjection, never, Digest.Digest>,
) {
  const emitImageWorkState =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveCodexTurnContext, pending: boolean) {
      const state = imageTurns.get(context.nativeTurnId);
      if (state === undefined || state.pending === pending) return;
      state.pending = pending;
      yield* emitProviderEvent({
        type: "background_work.updated",
        driver: CODEX_PROVIDER,
        providerTurnId: context.providerTurnId,
        pending,
      });
    });

  const clearImageWork = Effect.fn("CodexAdapterV2.clearImageWork")(function* (
    context: ActiveCodexTurnContext,
  ) {
    for (const [id, input] of imageTurns.get(context.nativeTurnId)?.running ?? []) {
      yield* emitImageGenerationItem(
        context,
        {
          type: "imageGeneration",
          id,
          ...input,
          status: "cancelled",
          result: "",
        },
        true,
      );
    }
    yield* emitImageWorkState(context, false);
    imageTurns.delete(context.nativeTurnId);
  });

  const buildCommandExecutionArtifacts = Effect.fn("CodexAdapterV2.buildCommandExecutionArtifacts")(
    function* (
      context: ActiveCodexTurnContext,
      item: Extract<
        | CodexSchema.V2ItemStartedNotification__ThreadItem
        | CodexSchema.V2ItemCompletedNotification__ThreadItem,
        { type: "commandExecution" }
      >,
    ) {
      const updatedAt = yield* DateTime.now;
      const status = codexItemStatus(item.status);
      const completedAt = status.completed ? updatedAt : null;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      });
      const turnItemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      });
      const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        parentNodeId: context.itemParentNodeId,
        rootNodeId: context.rootNodeId,
        kind: "tool_call",
        status: status.node,
        countsForRun: false,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        nodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        parentItemId: null,
        ordinal,
        status: status.turnItem,
        title: null,
        startedAt,
        completedAt,
        updatedAt,
        type: "command_execution",
        input: item.command,
        ...(item.aggregatedOutput === null || item.aggregatedOutput === undefined
          ? {}
          : { output: item.aggregatedOutput }),
        ...(item.exitCode === null || item.exitCode === undefined
          ? {}
          : { exitCode: item.exitCode }),
        // Matches the continuation offered when it completes after the turn.
        ...(context.subagent === null && continuationRequests !== undefined
          ? { completionWake: "always" as const }
          : {}),
      };
      return { node, turnItem };
    },
  );

  const buildFileChangeArtifacts = Effect.fn("CodexAdapterV2.buildFileChangeArtifacts")(function* (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "fileChange" }>,
  ) {
    const firstChange = item.changes[0];
    if (firstChange === undefined) {
      return null;
    }

    const updatedAt = yield* DateTime.now;
    const status = codexItemStatus(item.status);
    const completedAt = status.completed ? updatedAt : null;
    const nodeId = idAllocator.derive.nodeFromProviderItem({
      driver: CODEX_PROVIDER,
      nativeItemId: item.id,
    });
    const turnItemId = idAllocator.derive.turnItemFromProviderItem({
      driver: CODEX_PROVIDER,
      nativeItemId: item.id,
    });
    const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: context.projectionThreadId,
      runId: context.projectionRunId,
      parentNodeId: context.itemParentNodeId,
      rootNodeId: context.rootNodeId,
      kind: "tool_call",
      status: status.node,
      countsForRun: false,
      providerThreadId: context.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef: codexNativeItemRef(item.id),
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt,
      completedAt,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: turnItemId,
      threadId: context.projectionThreadId,
      runId: context.projectionRunId,
      nodeId,
      providerThreadId: context.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef: codexNativeItemRef(item.id),
      parentItemId: null,
      ordinal,
      status: status.turnItem,
      title: null,
      startedAt,
      completedAt,
      updatedAt,
      type: "file_change",
      fileName: firstChange.path,
      diffStr: firstChange.diff,
      changes: item.changes.map((change) => {
        const movePath = change.kind.type === "update" ? change.kind.move_path : undefined;
        return movePath
          ? { operation: change.kind.type, path: movePath, oldPath: change.path }
          : { operation: change.kind.type, path: change.path };
      }),
    };
    return { node, turnItem };
  });

  const buildWebSearchArtifacts = Effect.fn("CodexAdapterV2.buildWebSearchArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly item: CodexWebSearchItem;
      readonly status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
      readonly updatedAt?: DateTime.Utc;
    }) {
      const updatedAt = input.updatedAt ?? (yield* DateTime.now);
      const completedAt = input.status === "running" ? null : updatedAt;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.item.id,
      });
      const turnItemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.item.id,
      });
      const { ordinal, startedAt } = yield* resolveItemPosition(input.context, input.item.id);
      const patterns = webSearchPatterns(input.item);
      const { status } = input;
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        parentNodeId: input.context.itemParentNodeId,
        rootNodeId: input.context.rootNodeId,
        kind: "tool_call",
        status,
        countsForRun: false,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.item.id),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        nodeId,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.item.id),
        parentItemId: null,
        ordinal,
        status,
        title: null,
        startedAt,
        completedAt,
        updatedAt,
        type: "web_search",
        ...(patterns.length === 0 ? {} : { patterns: [...patterns] }),
      };
      return { node, turnItem };
    },
  );

  const buildDynamicToolArtifacts = Effect.fn("CodexAdapterV2.buildDynamicToolArtifacts")(
    function* (context: ActiveCodexTurnContext, item: CodexDynamicToolItem) {
      const updatedAt = yield* DateTime.now;
      const status = codexItemStatus(item.status);
      const completedAt = status.completed ? updatedAt : null;
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      });
      const turnItemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: item.id,
      });
      const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id);
      const projection = yield* projectCodexDynamicToolItem(item).pipe(
        Effect.provideService(Digest.Digest, digest),
      );
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        parentNodeId: context.itemParentNodeId,
        rootNodeId: context.rootNodeId,
        kind: "tool_call",
        status: status.node,
        countsForRun: false,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        nodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        parentItemId: null,
        ordinal,
        title: projection.title ?? null,
        startedAt,
        completedAt,
        updatedAt,
        type: "dynamic_tool",
        ...projection,
      };
      return { node, turnItem };
    },
  );

  const emitImageGenerationItem = Effect.fn("CodexAdapterV2.emitImageGenerationItem")(function* (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "imageGeneration" }>,
    completed: boolean,
  ) {
    const cancelled = completed && item.status === "cancelled";
    const failed = item.status === "failed" || item.failure != null;
    const artifacts = yield* buildDynamicToolArtifacts(context, {
      type: "dynamicToolCall",
      id: item.id,
      namespace: "image_gen",
      tool: "imagegen",
      status: completed ? (failed ? "failed" : "completed") : "inProgress",
      arguments: {
        ...(item.revisedPrompt == null ? {} : { prompt: item.revisedPrompt }),
        ...(item.transparentBackground == null
          ? {}
          : { transparent_background: item.transparentBackground }),
      },
    });
    yield* emitProviderEvent({
      type: "node.updated",
      driver: CODEX_PROVIDER,
      node: { ...artifacts.node, ...(cancelled ? { status: "cancelled" } : {}) },
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CODEX_PROVIDER,
      turnItem: {
        ...artifacts.turnItem,
        title: "Generate image",
        ...(cancelled ? { status: "cancelled" } : {}),
        ...(completed
          ? {
              output: {
                status: item.status,
                ...(item.savedPath == null ? {} : { savedPath: item.savedPath }),
                ...(item.failure == null ? {} : { failure: item.failure }),
              },
            }
          : {}),
      },
    });
  });

  const emitCompactionItem = Effect.fn("CodexAdapterV2.emitCompactionItem")(function* (
    context: ActiveCodexTurnContext,
    nativeItemId: string,
    status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
    updatedAt: DateTime.Utc,
  ) {
    const { ordinal, startedAt } = yield* resolveItemPosition(context, nativeItemId, updatedAt);
    if (status === "running") context.runningCompactionItemIds.add(nativeItemId);
    else context.runningCompactionItemIds.delete(nativeItemId);
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CODEX_PROVIDER,
      turnItem: {
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId,
        }),
        threadId: context.projectionThreadId,
        runId: context.projectionRunId,
        nodeId: context.providerNodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(nativeItemId),
        parentItemId: null,
        ordinal,
        type: "compaction",
        driver: CODEX_PROVIDER,
        status,
        title:
          status === "running"
            ? "Compacting context"
            : status === "completed"
              ? "Context compacted"
              : status === "failed"
                ? "Context compaction failed"
                : "Context compaction stopped",
        startedAt,
        completedAt: status === "running" ? null : updatedAt,
        updatedAt,
      },
    });
    if (status === "completed") {
      context.compactedThisTurn = true;
      context.latestContextUsage = null;
      if (context.subagent === null && context.providerThread.contextUsage !== null) {
        yield* emitProviderEvent({
          type: "provider_thread.updated",
          driver: CODEX_PROVIDER,
          providerThread: {
            ...context.providerThread,
            contextUsage: null,
            updatedAt,
          },
        });
      }
    }
  });
  return {
    buildDynamicToolArtifacts,
    emitCompactionItem,
    clearImageWork,
    emitImageWorkState,
    buildWebSearchArtifacts,
    emitImageGenerationItem,
    buildCommandExecutionArtifacts,
    buildFileChangeArtifacts,
  } as const;
}

export type CodexToolProjection = ReturnType<typeof makeCodexToolProjection>;
