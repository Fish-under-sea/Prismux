import { makeProviderTextDeltaCoalescer } from "../ProviderTextDeltaCoalescer.ts";
import { appendGeneratedImageEmbeds } from "@prismux/core-shared/generatedImageMarkdown";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { makeSubagentConversationArtifacts } from "@prismux/provider-core/server/subagentProjection";
import type { ActiveCodexTurnContext } from "./turnContext.ts";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexNativeItemRef, codexUserMessageText } from "./protocol.ts";

const CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS = 50;

export const makeCodexTextStream = Effect.fnUntraced(function* (
  { idAllocator }: CodexAdapterEnvironment,
  {
    resolveItemPosition,
    settledTurns,
    terminalizedNonCompletedNativeTurns,
    emitProviderEvent,
    finalAnswerItemIdsByTurn,
    completedFinalAnswerTextsByTurn,
    imageTurn,
    imageTurns,
  }: CodexSessionState,
  { awaitActiveTurn, completeProviderRetry }: CodexTurnRegistration,
) {
  // Reasoning and assistant-text coalescers build these artifacts on every streamed update.
  const buildAgentMessageArtifacts = Effect.fnUntraced(function* (
    context: ActiveCodexTurnContext,
    item: { readonly id: string; readonly text: string },
    completed: boolean,
    startedAtOverride?: DateTime.Utc,
  ) {
    const updatedAt = yield* DateTime.now;
    const completedAt = completed ? updatedAt : null;
    const nodeId = idAllocator.derive.nodeFromProviderItem({
      driver: CODEX_PROVIDER,
      nativeItemId: item.id,
    });
    const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id, startedAtOverride);
    const messageId = idAllocator.derive.messageFromProviderItem({
      driver: CODEX_PROVIDER,
      nativeItemId: item.id,
    });
    const turnItemId = idAllocator.derive.turnItemFromProviderItem({
      driver: CODEX_PROVIDER,
      nativeItemId: item.id,
    });
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: context.projectionThreadId,
      runId: context.projectionRunId,
      parentNodeId: context.itemParentNodeId,
      rootNodeId: context.rootNodeId,
      kind: "assistant_message",
      status: completed ? "completed" : "running",
      countsForRun: false,
      providerThreadId: context.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef: codexNativeItemRef(item.id),
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt,
      completedAt,
    };
    const message: OrchestrationV2ConversationMessage = {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: context.projectionThreadId,
      runId: context.projectionRunId,
      nodeId,
      role: "assistant",
      text: item.text,
      attachments: [],
      streaming: !completed,
      createdAt: startedAt,
      updatedAt,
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
      status: completed ? "completed" : "running",
      title: null,
      startedAt,
      completedAt,
      updatedAt,
      type: "assistant_message",
      ...(context.messagePhases.has(item.id) ? { phase: context.messagePhases.get(item.id) } : {}),
      messageId,
      text: item.text,
      streaming: !completed,
    };
    return { node, message, turnItem };
  });

  // Coalesce token bursts to avoid a database write per token.
  const reasoningParts = new Map<
    string,
    { turnId: string; nativeItemId: string; stream: "summary" | "content"; index: number }
  >();
  const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const part = reasoningParts.get(update.itemId);
        if (part === undefined) return;
        const context =
          (yield* awaitActiveTurn(update.turnId)) ??
          (yield* Ref.get(settledTurns)).get(update.turnId);
        if (context === undefined) return;
        const artifacts = yield* buildAgentMessageArtifacts(
          context,
          { id: update.itemId, text: update.text },
          update.completed,
          context.reasoningStartedAtByItem?.get(part.nativeItemId),
        );
        const interrupted = (yield* Ref.get(terminalizedNonCompletedNativeTurns)).has(
          update.turnId,
        );
        const { messageId: _messageId, ...item } = artifacts.turnItem;
        const nativeItemRef = codexNativeItemRef(part.nativeItemId);
        yield* emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: {
            ...artifacts.node,
            kind: "reasoning",
            nativeItemRef,
            ...(interrupted ? { status: "interrupted" as const } : {}),
          },
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: {
            ...item,
            type: "reasoning",
            nativeItemRef,
            ...(interrupted ? { status: "interrupted" as const } : {}),
          },
        });
      }),
  });
  const reasoningPartKey = (
    turnId: string,
    nativeItemId: string,
    stream: "summary" | "content",
    index: number,
  ) => {
    const key = JSON.stringify([turnId, nativeItemId, stream, index]);
    reasoningParts.set(key, { turnId, nativeItemId, stream, index });
    return key;
  };
  const appendReasoning = Effect.fn("CodexAdapterV2.appendReasoning")(function* (
    payload: { turnId: string; itemId: string; delta: string },
    stream: "summary" | "content",
    index: number,
  ) {
    const context =
      (yield* awaitActiveTurn(payload.turnId)) ??
      (yield* Ref.get(settledTurns)).get(payload.turnId);
    if (context === undefined || payload.delta.length === 0) return;
    context.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
    yield* completeProviderRetry(context, yield* DateTime.now);
    const itemId = reasoningPartKey(payload.turnId, payload.itemId, stream, index);
    // Reserve positions before delayed flushes so later tools stay after them.
    yield* resolveItemPosition(
      context,
      itemId,
      context.reasoningStartedAtByItem?.get(payload.itemId),
    );
    yield* reasoningDeltas.append({ turnId: payload.turnId, itemId, delta: payload.delta });
  });
  const completeReasoning = Effect.fn("CodexAdapterV2.completeReasoning")(function* (
    turnId: string,
    item: { id: string; summary?: ReadonlyArray<string>; content?: ReadonlyArray<string> },
  ) {
    for (const stream of ["summary", "content"] as const) {
      for (const [index] of (item[stream] ?? []).entries()) {
        reasoningPartKey(turnId, item.id, stream, index);
      }
    }
    for (const [key, part] of reasoningParts) {
      if (part.turnId !== turnId || part.nativeItemId !== item.id) continue;
      const finalText = item[part.stream]?.[part.index];
      yield* reasoningDeltas.complete({
        turnId,
        itemId: key,
        ...(finalText ? { finalText } : {}),
        emitEmpty: false,
      });
      reasoningParts.delete(key);
    }
  });

  const agentMessageDeltas = yield* makeProviderTextDeltaCoalescer({
    flushIntervalMs: CODEX_ASSISTANT_DELTA_FLUSH_INTERVAL_MS,
    emit:
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (update) {
        const context = yield* awaitActiveTurn(update.turnId);
        if (context === undefined) {
          return;
        }
        const finalAnswerItem = (yield* Ref.get(finalAnswerItemIdsByTurn))
          .get(update.turnId)
          ?.has(update.itemId);
        if (finalAnswerItem) {
          const finalAnswerItemIds = (yield* Ref.get(finalAnswerItemIdsByTurn)).get(update.turnId);
          const completedTexts =
            (yield* Ref.get(completedFinalAnswerTextsByTurn)).get(update.turnId) ??
            new Set<string>();
          const firstFinalAnswerItemId = finalAnswerItemIds?.values().next().value;
          const duplicateCompletion =
            update.completed &&
            completedTexts.size > 0 &&
            (update.text.length === 0 || completedTexts.has(update.text));
          const deferredStreamingUpdate =
            !update.completed &&
            (completedTexts.size > 0 || firstFinalAnswerItemId !== update.itemId);
          if (deferredStreamingUpdate || duplicateCompletion) {
            return;
          }
        }
        const artifacts = yield* buildAgentMessageArtifacts(
          context,
          { id: update.itemId, text: update.text },
          update.completed,
        );
        yield* emitProviderEvent({
          type: "node.updated",
          driver: CODEX_PROVIDER,
          node: artifacts.node,
        });
        if (update.completed) {
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CODEX_PROVIDER,
            message: artifacts.message,
          });
        }
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: artifacts.turnItem,
        });
        if (finalAnswerItem && update.completed) {
          imageTurn(update.turnId).answer = { id: update.itemId, text: update.text };
          yield* Ref.update(completedFinalAnswerTextsByTurn, (current) => {
            const updated = new Map(current);
            const texts = new Set(updated.get(update.turnId) ?? []);
            texts.add(update.text);
            updated.set(update.turnId, texts);
            return updated;
          });
        }
      }),
  });

  const emitSubagentUserMessage =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      context: ActiveCodexTurnContext,
      item: Extract<
        | CodexSchema.V2ItemStartedNotification__ThreadItem
        | CodexSchema.V2ItemCompletedNotification__ThreadItem,
        { type: "userMessage" }
      >,
      nativeStartedAt?: DateTime.Utc,
    ) {
      if (context.subagent === null || context.providerTurnOrdinal === 1) {
        return false;
      }
      const text = codexUserMessageText(item.content);
      if (text.length === 0) {
        return false;
      }
      const { ordinal, startedAt } = yield* resolveItemPosition(context, item.id, nativeStartedAt);
      const artifacts = makeSubagentConversationArtifacts({
        senderThreadId: context.subagent.parentContext.projectionThreadId,
        messageId: idAllocator.derive.messageFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: item.id,
        }),
        turnItemId: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: item.id,
        }),
        threadId: context.projectionThreadId,
        rootNodeId: context.rootNodeId,
        providerThreadId: context.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: codexNativeItemRef(item.id),
        role: "user",
        text,
        ordinal,
        now: startedAt,
      });
      yield* emitProviderEvent({
        type: "message.updated",
        driver: CODEX_PROVIDER,
        message: artifacts.message,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      return true;
    });

  const projectGeneratedImages = Effect.fn("CodexAdapterV2.projectGeneratedImages")(function* (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
  ) {
    const state = imageTurns.get(nativeTurnId);
    const firstImageItemId = state?.saved.keys().next().value;
    if (state === undefined || firstImageItemId === undefined) return;
    const finalAnswer = state.answer;
    const text = appendGeneratedImageEmbeds(finalAnswer?.text ?? "", state.saved.values());
    if (text === (finalAnswer?.text ?? "")) {
      state.saved.clear();
      return;
    }
    const message = {
      id: finalAnswer?.id ?? `generated-image-message:${firstImageItemId}`,
      text,
    };
    state.answer = message;
    const artifacts = yield* buildAgentMessageArtifacts(context, message, true);
    yield* emitProviderEvent({
      type: "node.updated",
      driver: CODEX_PROVIDER,
      node: artifacts.node,
    });
    yield* emitProviderEvent({
      type: "message.updated",
      driver: CODEX_PROVIDER,
      message: artifacts.message,
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CODEX_PROVIDER,
      turnItem: artifacts.turnItem,
    });
    state.saved.clear();
  });
  return {
    agentMessageDeltas,
    reasoningDeltas,
    reasoningParts,
    projectGeneratedImages,
    buildAgentMessageArtifacts,
    appendReasoning,
    emitSubagentUserMessage,
    completeReasoning,
  } as const;
});

export type CodexTextStream = Effect.Success<ReturnType<typeof makeCodexTextStream>>;
