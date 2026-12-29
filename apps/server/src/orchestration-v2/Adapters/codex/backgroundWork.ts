import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { resolveAttachmentPathById } from "../../../attachmentStore.ts";
import { MCP_APP_OUTPUT_KEY } from "@prismux/core-shared/mcpApp";
import { snapshotMcpApp } from "../../../mcpApps/McpAppSnapshot.ts";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexToolProjection } from "./toolProjection.ts";
import type {
  TrackedRunningCommandItem,
  CodexDynamicToolItem,
  ActiveCodexTurnContext,
} from "./turnContext.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import {
  codexNativeItemRef,
  isCodexThreadNotFoundError,
  toProtocolError,
  getNativeThreadId,
} from "./protocol.ts";
import { isPersistentCodexDynamicTool, MCP_APP_CAPTURE_TIMEOUT } from "./toolItems.ts";

const CodexBackgroundTerminalTerminateResponse = Schema.Struct({
  terminated: Schema.Boolean,
});
const CodexBackgroundTerminalsListResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      processId: Schema.String,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});
type CodexBackgroundTerminalsListPage = typeof CodexBackgroundTerminalsListResponse.Type;
const decodeCodexBackgroundTerminalTerminateResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalTerminateResponse,
);
const decodeCodexBackgroundTerminalsListResponse = Schema.decodeUnknownEffect(
  CodexBackgroundTerminalsListResponse,
);

export function makeCodexBackgroundWork(
  { idAllocator, serverConfig, fileSystem }: CodexAdapterEnvironment,
  { client, scope }: CodexConnection,
  {
    runningCommandItemsByTurn,
    pendingMcpAppCaptures,
    runningDynamicToolsByTurn,
    imageTurns,
    settledTurns,
    offeredContinuationItemsByTurn,
    completedFinalAnswerTextsByTurn,
    finalAnswerItemIdsByTurn,
    resolveItemPosition,
    emitProviderEvent,
  }: CodexSessionState,
  { buildDynamicToolArtifacts }: CodexToolProjection,
) {
  const trackRunningCommandItem = (nativeTurnId: string, item: TrackedRunningCommandItem) =>
    Ref.update(runningCommandItemsByTurn, (current) => {
      const updated = new Map(current);
      const items = new Map(updated.get(nativeTurnId) ?? []);
      items.set(item.id, item);
      updated.set(nativeTurnId, items);
      return updated;
    });

  const clearRunningCommandItem = (nativeTurnId: string, nativeItemId: string) =>
    Ref.modify(runningCommandItemsByTurn, (current) => {
      const items = current.get(nativeTurnId);
      if (items === undefined || !items.has(nativeItemId)) {
        return [items === undefined || items.size === 0, current] as const;
      }
      const remaining = new Map(items);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) {
        updated.delete(nativeTurnId);
      } else {
        updated.set(nativeTurnId, remaining);
      }
      return [remaining.size === 0, updated] as const;
    });
  const takePendingMcpAppCapture = (nativeTurnId: string, nativeItemId: string) =>
    Ref.modify(pendingMcpAppCaptures, (current) => {
      const captures = current.get(nativeTurnId);
      if (captures === undefined || !captures.has(nativeItemId)) {
        return [false, current] as const;
      }
      const remaining = new Map(captures);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) updated.delete(nativeTurnId);
      else updated.set(nativeTurnId, remaining);
      return [true, updated] as const;
    });

  const trackRunningDynamicTool = (nativeTurnId: string, item: CodexDynamicToolItem) =>
    Ref.update(runningDynamicToolsByTurn, (current) => {
      const updated = new Map(current);
      const items = new Map(updated.get(nativeTurnId) ?? []);
      items.set(item.id, item);
      updated.set(nativeTurnId, items);
      return updated;
    });

  const clearRunningDynamicTool = (nativeTurnId: string, nativeItemId: string) =>
    Ref.update(runningDynamicToolsByTurn, (current) => {
      const items = current.get(nativeTurnId);
      if (items === undefined || !items.has(nativeItemId)) {
        return current;
      }
      const remaining = new Map(items);
      remaining.delete(nativeItemId);
      const updated = new Map(current);
      if (remaining.size === 0) {
        updated.delete(nativeTurnId);
      } else {
        updated.set(nativeTurnId, remaining);
      }
      return updated;
    });

  const turnHasRetainedBackgroundWork =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      const commands = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
      if (commands !== undefined && commands.size > 0) {
        return true;
      }
      if ((yield* Ref.get(pendingMcpAppCaptures)).has(nativeTurnId)) {
        return true;
      }
      const images = imageTurns.get(nativeTurnId);
      if (images !== undefined && (images.running.size > 0 || images.saved.size > 0)) {
        return true;
      }
      const tools = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
      if (tools === undefined) {
        return false;
      }
      for (const item of tools.values()) {
        if (isPersistentCodexDynamicTool(item)) {
          return true;
        }
      }
      return false;
    });

  const releaseSettledTurnIfIdle =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (nativeTurnId: string) {
      if (yield* turnHasRetainedBackgroundWork(nativeTurnId)) {
        return;
      }
      yield* Ref.update(settledTurns, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
      yield* Ref.update(offeredContinuationItemsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
      yield* Ref.update(completedFinalAnswerTextsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
      imageTurns.delete(nativeTurnId);
      yield* Ref.update(finalAnswerItemIdsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const updated = new Map(current);
        updated.delete(nativeTurnId);
        return updated;
      });
    });

  /**
   * When a turn is interrupted or failed, Codex often leaves commandExecution
   * items mid-flight (no item/completed). Emit terminal turn items before
   * turn.terminal so the projection never keeps a forever-running command card.
   */
  const terminalizeRunningCommandItems = Effect.fn("CodexAdapterV2.terminalizeRunningCommandItems")(
    function* (
      context: ActiveCodexTurnContext,
      nativeTurnId: string,
      status: "interrupted" | "failed",
      completedAt: DateTime.Utc,
    ) {
      const items = (yield* Ref.get(runningCommandItemsByTurn)).get(nativeTurnId);
      if (items === undefined || items.size === 0) {
        return;
      }
      for (const tracked of items.values()) {
        const nodeId = idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: tracked.id,
        });
        const turnItemId = idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: tracked.id,
        });
        const { ordinal, startedAt } = yield* resolveItemPosition(context, tracked.id);
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: context.projectionThreadId,
          runId: context.projectionRunId,
          parentNodeId: context.itemParentNodeId,
          rootNodeId: context.rootNodeId,
          kind: "tool_call",
          status,
          countsForRun: false,
          providerThreadId: context.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: codexNativeItemRef(tracked.id),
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
          nativeItemRef: codexNativeItemRef(tracked.id),
          parentItemId: null,
          ordinal,
          status,
          title: null,
          startedAt,
          completedAt,
          updatedAt: completedAt,
          type: "command_execution",
          input: tracked.command,
          ...(tracked.aggregatedOutput === undefined ? {} : { output: tracked.aggregatedOutput }),
        };
        yield* emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node,
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem,
        });
      }
    },
  );

  const terminateBackgroundTerminal = Effect.fn("CodexAdapterV2.terminateBackgroundTerminal")(
    function* (nativeThreadId: string, processId: string) {
      const response = yield* client.raw
        .request("thread/backgroundTerminals/terminate", {
          threadId: nativeThreadId,
          processId,
        })
        .pipe(
          Effect.catchTags({
            CodexAppServerProcessExitedError: () => Effect.succeed({ terminated: true }),
            CodexAppServerInputStreamEndedError: () => Effect.succeed({ terminated: true }),
            // Unloading kills terminals, so "thread not found" means nothing remains to stop.
            CodexAppServerRequestError: (error) =>
              isCodexThreadNotFoundError(error)
                ? Effect.succeed({ terminated: true })
                : Effect.fail(error),
          }),
        );
      const result = yield* decodeCodexBackgroundTerminalTerminateResponse(response);
      if (result.terminated) return;
      let cursor: string | null = null;
      while (true) {
        const response: unknown = yield* client.raw.request("thread/backgroundTerminals/list", {
          threadId: nativeThreadId,
          ...(cursor === null ? {} : { cursor }),
        });
        const page: CodexBackgroundTerminalsListPage =
          yield* decodeCodexBackgroundTerminalsListResponse(response);
        if (page.data.some((terminal) => terminal.processId === processId)) {
          return yield* toProtocolError(
            `Codex background terminal ${processId} remained active after termination.`,
          );
        }
        if (page.nextCursor === null) return;
        cursor = page.nextCursor;
      }
    },
    Effect.timeout("10 seconds"),
  );

  /**
   * Yielded exec cells can start MCP / dynamic tools that never receive
   * item/completed when functions.wait terminates the cell. Persistent tools
   * can outlive the root turn and must stay running.
   */
  const terminalizeRunningDynamicTools = Effect.fn("CodexAdapterV2.terminalizeRunningDynamicTools")(
    function* (
      context: ActiveCodexTurnContext,
      nativeTurnId: string,
      status: "cancelled" | "interrupted" | "failed",
      completedAt: DateTime.Utc,
      includePersistent: boolean,
    ) {
      const items = (yield* Ref.get(runningDynamicToolsByTurn)).get(nativeTurnId);
      if (items === undefined || items.size === 0) {
        return;
      }
      for (const tracked of items.values()) {
        if (!includePersistent && isPersistentCodexDynamicTool(tracked)) {
          continue;
        }
        const artifacts = yield* buildDynamicToolArtifacts(context, tracked);
        yield* emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: {
            ...artifacts.node,
            status,
            completedAt,
          },
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: {
            ...artifacts.turnItem,
            status,
            completedAt,
            updatedAt: completedAt,
          },
        });
      }
      yield* Ref.update(runningDynamicToolsByTurn, (current) => {
        if (!current.has(nativeTurnId)) {
          return current;
        }
        const remaining = new Map(current.get(nativeTurnId) ?? []);
        for (const tracked of remaining.values()) {
          if (includePersistent || !isPersistentCodexDynamicTool(tracked)) {
            remaining.delete(tracked.id);
          }
        }
        const updated = new Map(current);
        if (remaining.size === 0) {
          updated.delete(nativeTurnId);
        } else {
          updated.set(nativeTurnId, remaining);
        }
        return updated;
      });
    },
  );

  /**
   * The item stays running until then, which keeps the run's event
   * ingestion open past turn/completed; it runs off the notification
   * reader so a slow server cannot stall other events.
   */
  const captureMcpApp = Effect.fn("CodexAdapterV2.captureMcpApp")(function* (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
    resourceUri: string,
  ) {
    // Registered before it can run, so a turn ending right away sees it.
    const started = yield* Deferred.make<void>();
    const fiber = yield* Deferred.await(started).pipe(
      Effect.andThen(captureMcpAppItem(context, nativeTurnId, item, resourceUri)),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    yield* Ref.update(pendingMcpAppCaptures, (current) => {
      const updated = new Map(current);
      updated.set(
        nativeTurnId,
        new Map(current.get(nativeTurnId) ?? []).set(item.id, { item, fiber }),
      );
      return updated;
    });
    yield* Deferred.succeed(started, undefined);
  });

  const captureMcpAppItem = (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>,
    resourceUri: string,
  ) =>
    // Only reads and storage are cancellable; remove partial writes. Once stored, attach the app or delete it if the item settled.
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const reference =
          item.result != null && item.error == null
            ? yield* restore(
                getNativeThreadId(context.providerThread).pipe(
                  Effect.flatMap((threadId) =>
                    client.request("mcpServer/resource/read", {
                      threadId,
                      server: item.server,
                      uri: resourceUri,
                    }),
                  ),
                  Effect.timeout(MCP_APP_CAPTURE_TIMEOUT),
                  Effect.flatMap((response) =>
                    snapshotMcpApp({
                      attachmentsDir: serverConfig.attachmentsDir,
                      threadId: context.projectionThreadId,
                      server: item.server,
                      tool: item.tool,
                      resourceUri,
                      contents: response.contents,
                    }),
                  ),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  // Convert failures and defects to plain tool rows; only interruption ends the capture fiber.
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) =>
                      Effect.logWarning("Failed to capture an MCP app; showing a plain tool row.", {
                        server: item.server,
                        tool: item.tool,
                        resourceUri,
                        cause,
                      }).pipe(Effect.as(undefined)),
                  ),
                  Effect.orDie,
                ),
              )
            : undefined;
        const artifacts = yield* buildDynamicToolArtifacts(context, item);
        // Clear before emitting; ingestion rechecks pending work after each event.
        if (!(yield* takePendingMcpAppCapture(nativeTurnId, item.id))) {
          if (reference !== undefined) {
            const filePath = resolveAttachmentPathById({
              attachmentsDir: serverConfig.attachmentsDir,
              attachmentId: reference.attachmentId,
            });
            if (filePath !== null) {
              yield* fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);
            }
          }
          return;
        }
        const turnItem =
          reference === undefined || artifacts.turnItem.type !== "dynamic_tool"
            ? artifacts.turnItem
            : {
                ...artifacts.turnItem,
                output: {
                  [MCP_APP_OUTPUT_KEY]: reference,
                  result:
                    item.status === "failed" ? { ...item.result, isError: true } : item.result,
                },
              };
        yield* emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem,
        });
        if ((yield* Ref.get(settledTurns)).has(nativeTurnId)) {
          yield* releaseSettledTurnIfIdle(nativeTurnId);
        }
      }),
    );

  const terminalizeMcpAppCaptures = Effect.fn("CodexAdapterV2.terminalizeMcpAppCaptures")(
    function* (context: ActiveCodexTurnContext, nativeTurnId: string) {
      const captures = (yield* Ref.get(pendingMcpAppCaptures)).get(nativeTurnId);
      if (captures === undefined) return;
      for (const { item, fiber } of captures.values()) {
        if (!(yield* takePendingMcpAppCapture(nativeTurnId, item.id))) continue;
        yield* Fiber.interrupt(fiber);
        const artifacts = yield* buildDynamicToolArtifacts(context, item);
        yield* emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
        });
      }
    },
  );
  return {
    terminalizeRunningCommandItems,
    terminalizeMcpAppCaptures,
    terminalizeRunningDynamicTools,
    turnHasRetainedBackgroundWork,
    releaseSettledTurnIfIdle,
    terminateBackgroundTerminal,
    trackRunningCommandItem,
    trackRunningDynamicTool,
    clearRunningCommandItem,
    clearRunningDynamicTool,
    captureMcpApp,
  } as const;
}

export type CodexBackgroundWork = ReturnType<typeof makeCodexBackgroundWork>;
