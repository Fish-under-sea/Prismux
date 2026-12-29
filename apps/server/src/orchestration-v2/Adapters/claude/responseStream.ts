import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import { makeProviderTextDeltaCoalescer } from "../ProviderTextDeltaCoalescer.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import { buildAssistantArtifacts } from "./assistantMessages.ts";

export const makeClaudeResponseStream = Effect.fnUntraced(function* (
  { idAllocator }: ClaudeAdapterEnvironment,
  { activeTurn }: ClaudeSessionState,
  { resolveItemOrdinal, emitProviderEvent }: ClaudeEvents,
) {
  const ensureReasoningBlock = Effect.fnUntraced(function* (
    context: ActiveClaudeTurnContext,
    itemId: string,
  ) {
    if (!context.reasoning.blocks.has(itemId)) {
      context.reasoning.blocks.set(itemId, {
        startedAt: yield* DateTime.now,
        ordinal: yield* resolveItemOrdinal(context, itemId),
        text: "",
      });
    }
  });
  const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: 50,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const context = yield* Ref.get(activeTurn);
        if (context === null || context.nativeTurnId !== update.turnId) return;
        const block = context.reasoning.blocks.get(update.itemId);
        if (block === undefined || update.text.length === 0) return;
        block.text = update.text;
        const now = yield* DateTime.now;
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: update.itemId,
            }),
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId: context.input.rootNodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: update.itemId,
              strength: "strong",
            },
            parentItemId: null,
            ordinal: block.ordinal,
            type: "reasoning",
            title: "Thinking",
            text: update.text,
            streaming: !update.completed,
            status: update.completed ? "completed" : "running",
            startedAt: block.startedAt,
            completedAt: update.completed ? now : null,
            updatedAt: now,
          },
        });
      }),
  });

  const publishAssistantArtifacts = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly text: string;
    readonly status: "running" | "completed" | "interrupted";
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc;
    readonly createdAt?: DateTime.Utc;
    readonly finalAnswer?: boolean;
  }) {
    const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
    const artifacts = buildAssistantArtifacts({
      idAllocator,
      turnInput: input.context.input,
      providerTurnId: input.context.providerTurnId,
      nativeItemId: input.nativeItemId,
      text: input.text,
      ordinal,
      status: input.status,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
      ...(input.finalAnswer === undefined ? {} : { finalAnswer: input.finalAnswer }),
    });
    yield* Effect.all(
      [
        emitProviderEvent({
          type: "node.updated",
          driver: CLAUDE_PROVIDER,
          node: artifacts.node,
        }),
        emitProviderEvent({
          type: "message.updated",
          driver: CLAUDE_PROVIDER,
          message: artifacts.message,
        }),
        emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: artifacts.turnItem,
        }),
      ],
      { concurrency: 1 },
    );
  });

  const assistantDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: 50,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const context = yield* Ref.get(activeTurn);
        if (context === null || context.nativeTurnId !== update.turnId) return;
        const item = context.assistant.streamItems.get(update.itemId);
        if (item === undefined || update.text.length === 0) return;
        context.assistant.emittedNativeItemIds.add(update.itemId);
        yield* publishAssistantArtifacts({
          context,
          nativeItemId: update.itemId,
          text: update.text,
          status: update.completed ? item.status : "running",
          startedAt: item.startedAt,
          createdAt: item.startedAt,
          completedAt: yield* DateTime.now,
        });
      }),
  });

  // Streamed text no snapshot will complete ends where the stream stopped.
  const cutOffStreamedText = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
    for (const item of context.assistant.streamItems.values()) item.status = "interrupted";
    yield* assistantDeltas.flushTurn(context.nativeTurnId);
  });

  const emitAssistantTextArtifacts = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly text: string;
  }) {
    if (input.context.assistant.emittedNativeItemIds.has(input.nativeItemId)) {
      return undefined;
    }
    input.context.assistant.emittedNativeItemIds.add(input.nativeItemId);
    const now = yield* DateTime.now;
    yield* publishAssistantArtifacts({
      ...input,
      status: "completed",
      startedAt: now,
      completedAt: now,
    });
    return now;
  });
  return {
    reasoningDeltas,
    assistantDeltas,
    cutOffStreamedText,
    ensureReasoningBlock,
    publishAssistantArtifacts,
    emitAssistantTextArtifacts,
  } as const;
});

export type ClaudeResponseStream = Effect.Success<ReturnType<typeof makeClaudeResponseStream>>;
