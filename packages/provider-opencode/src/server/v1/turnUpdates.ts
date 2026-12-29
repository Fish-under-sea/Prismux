import type { Part as OpenCodePart } from "@opencode-ai/sdk/v2";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import { toTurnTokenTimingFields } from "@prismux/provider-core/server/turnStepTiming";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { OPENCODE_PROVIDER } from "../protocol.ts";
import { dateTimeFromEpoch, providerRef, unwrapData } from "./sdk.ts";
import type { OpenCodeV1Services } from "./services.ts";
import {
  openCodeContextUsage,
  type ActiveOpenCodeTurn,
  type OpenCodeThreadState,
} from "./state.ts";
import type { OpenCodeV1Transport } from "./transport.ts";

export function makeOpenCodeV1Updates(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
) {
  const emitProviderTurn = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    status: OrchestrationV2ProviderTurn["status"],
    completedAt: DateTime.Utc | null,
    liveUpdatedAt?: DateTime.Utc,
  ) {
    const timingSummary = turn.stepTiming.summarize();
    const { tokenUsage: _staleTokenUsage, ...baseProviderTurn } = turn.providerTurn;
    const providerTurn: OrchestrationV2ProviderTurn = {
      ...baseProviderTurn,
      nativeTurnRef:
        turn.nativeUserMessageId === null
          ? turn.providerTurn.nativeTurnRef
          : providerRef(turn.nativeUserMessageId, "weak"),
      status,
      completedAt,
      ...(completedAt === null
        ? liveUpdatedAt !== undefined && turn.usage.lastStep !== null
          ? openCodeContextUsage(
              turn.usage.lastStep,
              transport.variantCache.get(turn.modelSelection.model.trim())?.contextWindow,
              liveUpdatedAt,
              turn.usage,
              timingSummary,
            )
          : turn.usage.lastStep !== null && _staleTokenUsage !== undefined
            ? { tokenUsage: _staleTokenUsage }
            : {}
        : {
            turnTokenUsage:
              turn.usage.partIds.size === 0
                ? {
                    usageScope: "main_agent" as const,
                    usageStatus: "unavailable" as const,
                    hasSubagents: turn.usage.hasSubagents,
                  }
                : {
                    usageScope: "main_agent" as const,
                    usageStatus:
                      status === "completed" &&
                      turn.usage.complete &&
                      turn.usage.unresolvedStepsByMessageId.size === 0
                        ? ("complete" as const)
                        : ("partial" as const),
                    inputTokens: turn.usage.inputTokens,
                    cachedInputTokens: turn.usage.cachedInputTokens,
                    cacheCreationTokens: turn.usage.cacheCreationTokens,
                    outputTokens: turn.usage.outputTokens,
                    reasoningTokens: turn.usage.reasoningTokens,
                    ...toTurnTokenTimingFields(timingSummary),
                    hasSubagents: turn.usage.hasSubagents,
                  },
            ...openCodeContextUsage(
              turn.usage.lastStep,
              transport.variantCache.get(turn.modelSelection.model.trim())?.contextWindow,
              completedAt,
              turn.usage,
              timingSummary,
            ),
          }),
    };
    Object.assign(turn.providerTurn, providerTurn);
    state.providerTurns.set(String(providerTurn.id), providerTurn);
    return yield* transport.emitProviderEvent({
      type: "provider_turn.updated",
      driver: OPENCODE_PROVIDER,
      threadId: turn.threadId,
      providerTurn,
    });
  });

  const emitTextPart = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    part: Extract<OpenCodePart, { type: "text" | "reasoning" }>,
    forceCompleted = false,
  ) {
    if (part.type === "text" && (part.ignored === true || part.synthetic === true)) return;
    if (part.text.length === 0) return;
    const emittedAt = yield* DateTime.now;
    const isCompleted = forceCompleted || part.time?.end !== undefined;
    const startedAt = dateTimeFromEpoch(part.time?.start, emittedAt);
    const completedAt = isCompleted ? dateTimeFromEpoch(part.time?.end, emittedAt) : null;
    const nativeItemRef = providerRef(part.id);
    const nodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.id,
    });
    const turnItemId = services.idAllocator.derive.turnItemFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.id,
    });
    const ordinal = transport.itemOrdinal(turn, part.id);
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: nodeId,
        threadId: turn.threadId,
        runId: turn.runId,
        parentNodeId: turn.rootNodeId,
        rootNodeId: turn.rootNodeId,
        kind: part.type === "text" ? "assistant_message" : "reasoning",
        status: isCompleted ? "completed" : "running",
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
    if (part.type === "text") {
      const messageId = services.idAllocator.derive.messageFromProviderItem({
        driver: OPENCODE_PROVIDER,
        nativeItemId: part.id,
      });
      const message: OrchestrationV2ConversationMessage = {
        createdBy: "agent",
        creationSource: "provider",
        id: messageId,
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId,
        role: "assistant",
        text: part.text,
        attachments: [],
        streaming: !isCompleted,
        createdAt: startedAt,
        updatedAt: emittedAt,
      };
      yield* transport.emitProviderEvent({
        type: "message.updated",
        driver: OPENCODE_PROVIDER,
        message,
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
          nativeItemRef,
          parentItemId: null,
          ordinal,
          status: isCompleted ? "completed" : "running",
          title: null,
          startedAt,
          completedAt,
          updatedAt: emittedAt,
          type: "assistant_message",
          messageId,
          text: part.text,
          streaming: !isCompleted,
        },
      });
      return;
    }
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
        nativeItemRef,
        parentItemId: null,
        ordinal,
        status: isCompleted ? "completed" : "running",
        title: null,
        startedAt,
        completedAt,
        updatedAt: emittedAt,
        type: "reasoning",
        text: part.text,
        streaming: !isCompleted,
      },
    });
  });

  // A child turn's ordinal never exceeds its user message's position in the session, and that
  // position survives restarts, so it stays above every ordinal allocated before.
  const storedUserMessagePosition = Effect.fnUntraced(function* (
    childSessionId: string,
    messageId: string,
  ) {
    const response = yield* transport.sdkCall(
      "session.messages",
      { sessionID: childSessionId },
      () => transport.client.session.messages({ sessionID: childSessionId }),
    );
    const userMessageIds = unwrapData("session.messages", response).flatMap((entry) =>
      entry.info.role === "user" ? [entry.info.id] : [],
    );
    const index = userMessageIds.indexOf(messageId);
    return (index === -1 ? userMessageIds.length : index) + 1;
  });
  return { emitProviderTurn, emitTextPart, storedUserMessagePosition };
}
export type OpenCodeV1Updates = ReturnType<typeof makeOpenCodeV1Updates>;
