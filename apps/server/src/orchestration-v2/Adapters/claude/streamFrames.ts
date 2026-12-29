import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
} from "@prismux/provider-core/server/failure";
import type { ActiveClaudeTurnContext, ActiveClaudeProviderRetry } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeInterruption } from "./interruption.ts";
import type { ClaudeResponseStream } from "./responseStream.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import { providerFailureFromApiRetry } from "./results.ts";
import {
  type ClaudeMessageUsage,
  mergeClaudeStreamUsage,
  optionalClaudeUsageTokenCount,
} from "./usage.ts";

export function makeClaudeStreamFrames({
  adapterEnvironment: { idAllocator },
  sessionState: {
    interruptedTurns,
    pdfBudgets,
    deliveredAppContext,
    session,
    providerRetries,
    sessionScope,
  },
  turnEvents: {
    emitContextUsage,
    resolveItemOrdinal,
    emitProviderEvent,
    persistAttachmentBudget,
    rememberProviderThread,
  },
  responseStream: { ensureReasoningBlock, reasoningDeltas, assistantDeltas },
  interruption: { failExpiredProviderRetry },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly responseStream: ClaudeResponseStream;
  readonly interruption: ClaudeInterruption;
}) {
  function* handleStreamEvent(
    message: Extract<SDKMessage, { type: "stream_event" }>,
    context: ActiveClaudeTurnContext,
  ) {
    const event = message.event;
    const reasoning = context.reasoning;
    if (event.type === "message_start") {
      reasoning.messageId = event.message.id;
      reasoning.streamBlocks.clear();
      context.assistant.streamBlocks.clear();
      const usage: ClaudeMessageUsage = event.message.usage ?? {};
      const rawEventTtft = Reflect.get(event.message, "ttft_ms") ?? Reflect.get(event, "ttft_ms");
      const explicitTtftMs =
        typeof rawEventTtft === "number" && Number.isFinite(rawEventTtft) && rawEventTtft > 0
          ? Math.round(rawEventTtft)
          : undefined;
      context.streamUsage = {
        messageId: event.message.id,
        usage,
        ...(explicitTtftMs === undefined ? {} : { explicitTtftMs }),
      };
      context.stepTiming.startStep(
        yield* Clock.currentTimeMillis,
        event.message.id,
        explicitTtftMs === undefined ? {} : { explicitTtftMs },
      );
      yield* emitContextUsage(context, usage, true);
    } else if (event.type === "message_delta") {
      const usage: typeof event.usage | null | undefined = event.usage;
      const stream = context.streamUsage;
      if (stream?.usage && usage != null) {
        stream.usage = mergeClaudeStreamUsage(stream.usage, usage);
        const stepOutputTokens = optionalClaudeUsageTokenCount(stream.usage.output_tokens) ?? 0;
        if (stepOutputTokens > 0) {
          context.stepTiming.completeStep(stepOutputTokens, yield* Clock.currentTimeMillis, {
            stepId: stream.messageId,
            keepOpen: true,
            ...(stream.explicitTtftMs === undefined
              ? {}
              : { explicitTtftMs: stream.explicitTtftMs }),
          });
        }
        yield* emitContextUsage(context, stream.usage);
      }
    } else if (event.type === "message_stop") {
      context.stepTiming.finishActiveStep(
        yield* Clock.currentTimeMillis,
        context.streamUsage?.messageId,
      );
    } else if (
      event.type === "content_block_start" &&
      event.content_block.type === "thinking" &&
      reasoning.messageId !== null
    ) {
      if (event.content_block.thinking.length > 0) {
        context.stepTiming.recordTokenDelta(
          yield* Clock.currentTimeMillis,
          context.streamUsage?.messageId,
        );
      }
      const index = reasoning.nextBlockIndex.get(reasoning.messageId) ?? 0;
      reasoning.nextBlockIndex.set(reasoning.messageId, index + 1);
      const itemId = `${reasoning.messageId}:thinking:${index}`;
      reasoning.streamBlocks.set(event.index, itemId);
      yield* ensureReasoningBlock(context, itemId);
      yield* reasoningDeltas.append({
        turnId: context.nativeTurnId,
        itemId,
        delta: event.content_block.thinking,
      });
    } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta") {
      if (event.delta.thinking.length > 0) {
        context.stepTiming.recordTokenDelta(
          yield* Clock.currentTimeMillis,
          context.streamUsage?.messageId,
        );
      }
      const itemId = reasoning.streamBlocks.get(event.index);
      if (itemId !== undefined) {
        yield* reasoningDeltas.append({
          turnId: context.nativeTurnId,
          itemId,
          delta: event.delta.thinking,
        });
      }
    } else if (
      event.type === "content_block_start" &&
      event.content_block.type === "text" &&
      reasoning.messageId !== null
    ) {
      if (event.content_block.text.length > 0) {
        context.stepTiming.recordTokenDelta(
          yield* Clock.currentTimeMillis,
          context.streamUsage?.messageId,
        );
      }
      const assistant = context.assistant;
      const index = assistant.nextBlockIndex.get(reasoning.messageId) ?? 0;
      assistant.nextBlockIndex.set(reasoning.messageId, index + 1);
      const itemId = `${reasoning.messageId}:text:${index}`;
      assistant.streamBlocks.set(event.index, itemId);
      assistant.lastReply = null;
      assistant.streamItems.set(itemId, {
        startedAt: yield* DateTime.now,
        status: "completed",
        text: null,
      });
      yield* resolveItemOrdinal(context, itemId);
      yield* assistantDeltas.append({
        turnId: context.nativeTurnId,
        itemId,
        delta: event.content_block.text,
      });
    } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      if (event.delta.text.length > 0) {
        context.stepTiming.recordTokenDelta(
          yield* Clock.currentTimeMillis,
          context.streamUsage?.messageId,
        );
      }
      const itemId = context.assistant.streamBlocks.get(event.index);
      if (itemId !== undefined) {
        yield* assistantDeltas.append({
          turnId: context.nativeTurnId,
          itemId,
          delta: event.delta.text,
        });
      }
    } else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
      if (event.delta.partial_json.length > 0) {
        context.stepTiming.recordTokenDelta(
          yield* Clock.currentTimeMillis,
          context.streamUsage?.messageId,
        );
      }
    } else if (event.type === "content_block_stop") {
      const itemId = reasoning.streamBlocks.get(event.index);
      if (itemId !== undefined) {
        yield* reasoningDeltas.complete({
          turnId: context.nativeTurnId,
          itemId,
          emitEmpty: false,
        });
        reasoning.streamBlocks.delete(event.index);
      }
      const textItemId = context.assistant.streamBlocks.get(event.index);
      const textItem =
        textItemId === undefined ? undefined : context.assistant.streamItems.get(textItemId);
      if (textItemId !== undefined && textItem !== undefined) {
        textItem.text = yield* assistantDeltas.complete({
          turnId: context.nativeTurnId,
          itemId: textItemId,
          emitEmpty: false,
        });
        context.assistant.streamBlocks.delete(event.index);
      }
    }
    return;
  }

  // 返回 true 表示该帧已经处理完毕。其余系统帧还需交给任务和工具投影。
  function* consumeSystemFrame(
    message: Extract<SDKMessage, { type: "system" | "conversation_reset" }>,
    context: ActiveClaudeTurnContext,
  ) {
    if (
      message.type === "system" &&
      message.subtype === "status" &&
      (message.compact_result !== undefined ||
        (message.status === null && message.permissionMode === undefined))
    ) {
      // The CLI reports a compaction it aborted for our interrupt as failed.
      const failed =
        message.compact_result === "failed" &&
        !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
      if (message.compact_result !== undefined) {
        context.compactionFailure = failed ? { message: message.compact_error } : null;
      }
      if (context.compaction?.status === "running") {
        const now = yield* DateTime.now;
        context.compaction = {
          ...context.compaction,
          status:
            message.compact_result === "success" ? "completed" : failed ? "failed" : "interrupted",
          title:
            message.compact_result === "success"
              ? "Context compacted"
              : failed
                ? "Context compaction failed"
                : "Context compaction stopped",
          ...(failed && message.compact_error ? { summary: message.compact_error } : {}),
          completedAt: now,
          updatedAt: now,
        };
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: context.compaction,
        });
        if (message.compact_result !== "success") {
          context.compaction = null;
          const budget = pdfBudgets.get(context.nativeThreadId);
          if (budget !== undefined) budget.compacting = null;
        }
      }
    }

    // Every trigger discards the conversation, so reset whatever the trigger is.
    if (message.type === "conversation_reset") {
      deliveredAppContext.delete(context.nativeThreadId);
      context.appContextOffered = undefined;
      if (context.streamUsage !== null) context.streamUsage.usage = null;
      context.compactionTokens = 0;
      yield* emitContextUsage(context, 0);
      return true;
    }

    if (
      message.type === "system" &&
      (message.subtype === "compact_boundary" ||
        (message.subtype === "status" && message.status === "compacting"))
    ) {
      if (message.subtype === "status" && context.compaction?.status === "running") return true;
      const now = yield* DateTime.now;
      const nativeItemId = message.uuid;
      const compaction =
        (message.subtype === "compact_boundary" ? context.compaction : null) ??
        ({
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: nativeItemId,
            strength: "strong",
          },
          parentItemId: null,
          ordinal: yield* resolveItemOrdinal(context, nativeItemId),
          type: "compaction",
          driver: CLAUDE_PROVIDER,
          status: "running",
          title: "Compacting context",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        } satisfies OrchestrationV2TurnItem);
      if (message.subtype === "status") {
        const budget = pdfBudgets.get(context.nativeThreadId);
        // Offers made while compaction runs are outside the history it
        // removes. Pending reservations must survive its boundary too.
        if (budget !== undefined) budget.compacting = { ...budget.committed };
        context.compaction = compaction;
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: compaction,
        });
        return true;
      }
      const budget = pdfBudgets.get(context.nativeThreadId);
      if (budget !== undefined) {
        // Aggregate persisted usage cannot identify attachments in a
        // preserved segment. Retain it conservatively on partial compacts.
        if (
          message.compact_metadata.preserved_segment === undefined &&
          message.compact_metadata.preserved_messages === undefined
        ) {
          const compacted = budget.compacting ?? { ...budget.committed };
          budget.committed.pages -= compacted.pages;
          budget.committed.bytes -= compacted.bytes;
        }
        budget.compacting = null;
        yield* persistAttachmentBudget(context.nativeThreadId);
      }
      deliveredAppContext.delete(context.nativeThreadId);
      context.appContextOffered = undefined;
      if (context.streamUsage !== null) context.streamUsage.usage = null;
      const postTokens = message.compact_metadata.post_tokens;
      const afterTokenCount =
        typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens > 0
          ? Math.round(postTokens)
          : undefined;
      context.compactionTokens = afterTokenCount;
      if (afterTokenCount !== undefined) {
        yield* emitContextUsage(context, afterTokenCount);
      } else {
        context.latestContextUsage = null;
        const clearedProviderThread: OrchestrationV2ProviderThread = {
          ...context.input.providerThread,
          providerSessionId: session.id,
          contextUsage: null,
          updatedAt: now,
        };
        yield* rememberProviderThread(clearedProviderThread);
        yield* emitProviderEvent({
          type: "provider_thread.updated",
          driver: CLAUDE_PROVIDER,
          providerThread: clearedProviderThread,
        });
      }
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          ...compaction,
          status: "completed",
          title: "Context compacted",
          completedAt: compaction.completedAt ?? now,
          updatedAt: now,
          ...(message.compact_metadata.pre_tokens === undefined
            ? {}
            : { beforeTokenCount: message.compact_metadata.pre_tokens }),
          ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
        },
      });
      context.compaction = null;
      return true;
    }

    if (
      message.type === "system" &&
      (message.subtype === "model_refusal_fallback" ||
        (message.subtype === "informational" && message.level !== "info"))
    ) {
      context.assistant.noticeTexts.add(message.content);
      // A Stop hook's systemMessage arrives as a passive notice after every turn.
      // Warnings and notices that prevent continuation explain a blocked turn.
      if (
        message.subtype === "informational" &&
        message.level === "notice" &&
        message.content.startsWith("Stop says: ") &&
        message.prevent_continuation !== true
      ) {
        return true;
      }
      const now = yield* DateTime.now;
      const nativeItemId = message.uuid;
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: nativeItemId,
            strength: "strong",
          },
          parentItemId: null,
          ordinal: yield* resolveItemOrdinal(context, nativeItemId),
          type: "system_notice",
          status: "completed",
          title: message.content,
          message: message.content,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      return true;
    }

    if (message.type === "system" && message.subtype === "api_retry") {
      const updatedAt = yield* DateTime.now;
      const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
      const retry: OrchestrationV2ProviderRetry = {
        attempt: Math.max(1, Math.trunc(message.attempt)),
        maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
        retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
      };
      const failure = providerFailureFromApiRetry(message);
      const itemOrdinal =
        previous?.itemOrdinal ??
        (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
      const state: ActiveClaudeProviderRetry = {
        retry,
        failure,
        startedAt: previous?.startedAt ?? updatedAt,
        itemOrdinal,
      };
      yield* Ref.update(providerRetries, (current) => {
        const updated = new Map(current);
        updated.set(context.providerTurnId, state);
        return updated;
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: makeProviderRetryTurnItem({
          driver: CLAUDE_PROVIDER,
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          itemOrdinal,
          failure,
          retry,
          status: "running",
          startedAt: state.startedAt,
          updatedAt,
        }),
      });
      if (previous === undefined) {
        yield* failExpiredProviderRetry(context, state.startedAt).pipe(
          Effect.delay(PROVIDER_RETRY_BUDGET_MS),
          Effect.forkIn(sessionScope),
        );
      }
      return true;
    }
    return false;
  }
  return { handleStreamEvent, consumeSystemFrame } as const;
}

export type ClaudeStreamFrames = ReturnType<typeof makeClaudeStreamFrames>;
