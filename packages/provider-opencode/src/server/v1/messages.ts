import type {
  Event as OpenCodeEvent,
  Message as OpenCodeMessage,
  Part as OpenCodePart,
} from "@opencode-ai/sdk/v2";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import { createTurnStepTimingTracker } from "@prismux/provider-core/server/turnStepTiming";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { OPENCODE_PROVIDER } from "../protocol.js";
import { advanceOpenCodePromptAdmission } from "./admission.js";
import { dateTimeFromEpoch, providerRef } from "./sdk.js";
import type { OpenCodeV1Services } from "./services.js";
import type { OpenCodeV1Settlement } from "./settlement.js";
import {
  type OpenCodeStepUsage,
  makeOpenCodeTurnTokenUsageAccumulator,
  accumulateOpenCodeStepUsage,
  type ActiveOpenCodeTurn,
  type OpenCodeThreadState,
} from "./state.js";
import type { OpenCodeV1Tools } from "./tools.js";
import type { OpenCodeV1Transport } from "./transport.js";
import type { OpenCodeV1Updates } from "./turnUpdates.js";

export function makeOpenCodeV1Messages({
  services,
  transport,
  updates,
  tools,
  settlement,
}: {
  readonly services: OpenCodeV1Services;
  readonly transport: OpenCodeV1Transport;
  readonly updates: OpenCodeV1Updates;
  readonly tools: OpenCodeV1Tools;
  readonly settlement: OpenCodeV1Settlement;
}) {
  const createChildTurn = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    message: Extract<OpenCodeMessage, { role: "user" }>,
  ) {
    if (state.appThread === null || state.parentSubagent === null) return null;
    const ordinal =
      state.nextChildTurnOrdinal ??
      (yield* updates.storedUserMessagePosition(state.nativeSessionId, message.id));
    state.nextChildTurnOrdinal = ordinal + 1;
    const now = yield* DateTime.now;
    const startedAt = dateTimeFromEpoch(message.time.created, now);
    const rootNodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: `${state.nativeSessionId}:root:${message.id}`,
    });
    const providerTurnId = services.idAllocator.derive.providerTurn({
      driver: OPENCODE_PROVIDER,
      nativeTurnId: message.id,
    });
    const providerTurn: OrchestrationV2ProviderTurn = {
      id: providerTurnId,
      providerThreadId: state.providerThread.id,
      nodeId: rootNodeId,
      runAttemptId: null,
      nativeTurnRef: providerRef(message.id, "weak"),
      ordinal,
      status: "running",
      startedAt,
      completedAt: null,
    };
    const turn: ActiveOpenCodeTurn = {
      isRoot: false,
      threadId: state.appThread.id,
      runId: null,
      rootNodeId,
      appThread: state.appThread,
      modelSelection: state.appThread.modelSelection,
      runtimePolicy: state.parentSubagent.parentTurn.runtimePolicy,
      providerTurnId,
      providerThreadId: providerTurn.providerThreadId,
      runOrdinal: state.parentSubagent.parentTurn.runOrdinal,
      startedAt,
      itemOrdinals: new Map(),
      usage: makeOpenCodeTurnTokenUsageAccumulator(),
      stepTiming: createTurnStepTimingTracker(),
      parts: new Map(),
      partIdsByMessage: new Map(),
      toolNamesByCallId: new Map(),
      providerTurn,
      nextItemOrdinal: 1,
      nativeUserMessageId: message.id,
      admissionMessageId: null,
      priorWakePromptIds: new Set(),
      priorWakeSettled: null,
      interrupted: false,
      finalized: false,
      contextOverflow: null,
      planId: null,
      admissionGeneration: 0,
      admissionReconciliationGeneration: null,
      admissionPending: false,
      admissionAccepted: true,
      admissionMessageObserved: true,
      idleDuringAdmission: false,
      admissionUncertain: false,
      admissionStatusSequence: 0,
      admissionSettled: Deferred.makeUnsafe<void>(),
      admissionAbortController: null,
    };
    state.activeTurn = turn;
    turn.stepTiming.startStep(yield* Clock.currentTimeMillis);
    state.providerTurns.set(String(providerTurnId), providerTurn);
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: rootNodeId,
        threadId: turn.threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId,
        nativeItemRef: providerRef(message.id, "weak"),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt: null,
      },
    });
    yield* updates.emitProviderTurn(state, turn, "running", null);
    return turn;
  });

  const projectChildUserPart = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    part: Extract<OpenCodePart, { type: "text" }>,
  ) {
    const now = yield* DateTime.now;
    const messageId = services.idAllocator.derive.messageFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.messageID,
    });
    const turnItemId = services.idAllocator.derive.turnItemFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.messageID,
    });
    const projected: OrchestrationV2ConversationMessage = {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: turn.threadId,
      runId: null,
      nodeId: turn.rootNodeId,
      role: "user",
      text: part.text,
      attachments: [],
      streaming: false,
      createdAt: turn.startedAt,
      updatedAt: now,
    };
    yield* transport.emitProviderEvent({
      type: "message.updated",
      driver: OPENCODE_PROVIDER,
      message: projected,
    });
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem: {
        createdBy: "agent",
        creationSource: "provider",
        id: turnItemId,
        threadId: turn.threadId,
        runId: null,
        nodeId: turn.rootNodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef: providerRef(part.messageID),
        parentItemId: null,
        ordinal: transport.itemOrdinal(turn, part.messageID),
        status: "completed",
        title: null,
        startedAt: projected.createdAt,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: part.text,
        attachments: [],
      },
    });
  });

  const emitCompactionItem = Effect.fn("OpenCodeAdapterV2.emitCompactionItem")(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
  ) {
    const nativeItemId = `${turn.providerTurnId}:compaction`;
    if (turn.itemOrdinals.has(nativeItemId)) return;
    const now = yield* DateTime.now;
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem: {
        id: services.idAllocator.derive.turnItemFromProviderItem({
          driver: OPENCODE_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId: turn.rootNodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef: providerRef(nativeItemId, "weak"),
        parentItemId: null,
        ordinal: transport.itemOrdinal(turn, nativeItemId),
        type: "compaction",
        driver: OPENCODE_PROVIDER,
        status: "completed",
        title: "Context compacted",
        startedAt: turn.startedAt,
        completedAt: now,
        updatedAt: now,
      },
    });
    // The pre-compaction step would otherwise settle the turn as its newest usage.
    turn.usage.lastStep = null;
    if (state.providerThread.contextUsage !== null) {
      yield* transport.updateProviderThread(state, { contextUsage: null });
    }
  });

  const handleMessageUpdated = Effect.fnUntraced(function* (
    event: Extract<OpenCodeEvent, { type: "message.updated" }>,
  ) {
    const state = transport.threads.get(event.properties.sessionID);
    if (state === undefined) return;
    const message = event.properties.info;
    state.messageRoles.set(message.id, message.role);
    if (message.role === "assistant") {
      const usage = state.activeTurn?.usage;
      if (usage === undefined) return;
      const prior = usage.assistantOwnershipByMessageId.get(message.id);
      const ownership =
        prior !== undefined && prior !== "unknown"
          ? prior
          : !message.parentID
            ? "unknown"
            : usage.promptMessageIds.has(message.parentID)
              ? "owned"
              : "other";
      usage.assistantOwnershipByMessageId.set(message.id, ownership);
      if (ownership !== "unknown") {
        if (ownership === "owned") {
          for (const step of usage.unresolvedStepsByMessageId.get(message.id)?.values() ?? []) {
            accumulateOpenCodeStepUsage(usage, step);
          }
        }
        usage.unresolvedStepsByMessageId.delete(message.id);
      }
      return;
    }
    const commandReceipt = transport.commandReceipts.get(message.id);
    if (commandReceipt) yield* Deferred.succeed(commandReceipt, undefined);
    const isNewUserMessage = !state.userMessageIds.includes(message.id);
    if (isNewUserMessage) state.userMessageIds.push(message.id);
    let turn = state.activeTurn;
    if (turn === null && state.parentSubagent !== null && isNewUserMessage) {
      turn = yield* createChildTurn(state, message);
    }
    const matchesAdmission =
      turn !== null && (turn.admissionMessageId === null || turn.admissionMessageId === message.id);
    if (turn !== null && matchesAdmission) turn.usage.promptMessageIds.add(message.id);
    if (turn !== null && matchesAdmission && turn.nativeUserMessageId === null) {
      turn.nativeUserMessageId = message.id;
      yield* updates.emitProviderTurn(state, turn, "running", null);
    }
    if (turn !== null && matchesAdmission && turn.admissionPending) {
      if (advanceOpenCodePromptAdmission(turn, "user-message") === "reconcile-idle") {
        yield* settlement.reconcilePromptAdmission(state, turn);
      }
    }
  });

  const handlePartUpdated = Effect.fnUntraced(function* (
    event: Extract<OpenCodeEvent, { type: "message.part.updated" }>,
  ) {
    const part = event.properties.part;
    const state = transport.threads.get(part.sessionID);
    const turn = state?.activeTurn;
    if (state === undefined || turn === null || turn === undefined || turn.finalized) return;
    if (part.type === "text" && state.messageRoles.get(part.messageID) === "user") {
      if (!turn.isRoot) yield* projectChildUserPart(state, turn, part);
      return;
    }
    if (part.type === "step-start") {
      if (!turn.parts.has(part.id)) {
        turn.parts.set(part.id, part);
        turn.stepTiming.startStep(yield* Clock.currentTimeMillis);
      }
      return;
    }
    if (part.type === "step-finish") {
      const usage = turn.usage;
      const ownership = usage.assistantOwnershipByMessageId.get(part.messageID);
      if (ownership === "owned") {
        accumulateOpenCodeStepUsage(usage, part);
        turn.stepTiming.completeStep(
          part.tokens.output + part.tokens.reasoning,
          yield* Clock.currentTimeMillis,
          { stepId: part.id, fallbackStartedAtMs: DateTime.toEpochMillis(turn.startedAt) },
        );
        yield* updates.emitProviderTurn(state, turn, "running", null, yield* DateTime.now);
      } else if (
        ownership === "unknown" ||
        (ownership === undefined && !state.messageRoles.has(part.messageID))
      ) {
        const steps =
          usage.unresolvedStepsByMessageId.get(part.messageID) ??
          new Map<string, OpenCodeStepUsage>();
        steps.set(part.id, { id: part.id, tokens: part.tokens });
        usage.unresolvedStepsByMessageId.set(part.messageID, steps);
      }
      return;
    }
    if (part.type === "tool") {
      turn.toolNamesByCallId.set(part.callID, part.tool);
      if (part.state.status === "pending") {
        turn.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
      } else if (part.state.status === "running") {
        turn.stepTiming.finishActiveStep(yield* Clock.currentTimeMillis);
      } else if (part.state.status === "completed" || part.state.status === "error") {
        turn.stepTiming.startStep(yield* Clock.currentTimeMillis);
      }
    } else {
      if ((part.type === "text" || part.type === "reasoning") && part.text.length > 0) {
        turn.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
      }
      turn.parts.set(part.id, part);
      const ids = turn.partIdsByMessage.get(part.messageID) ?? new Set<string>();
      ids.add(part.id);
      turn.partIdsByMessage.set(part.messageID, ids);
    }
    switch (part.type) {
      case "text":
      case "reasoning":
        yield* updates.emitTextPart(state, turn, part);
        return;
      case "tool":
        yield* tools.emitToolPart(state, turn, part);
        return;
      default:
        return;
    }
  });

  const handlePartDelta = Effect.fnUntraced(function* (
    event: Extract<OpenCodeEvent, { type: "message.part.delta" }>,
  ) {
    const state = transport.threads.get(event.properties.sessionID);
    const turn = state?.activeTurn;
    if (state === undefined || turn === null || turn === undefined || turn.finalized) {
      return;
    }
    if (
      event.properties.delta.length > 0 &&
      state.messageRoles.get(event.properties.messageID) !== "user"
    ) {
      turn.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
    }
    if (event.properties.field !== "text") return;
    const current = turn.parts.get(event.properties.partID);
    if (current === undefined || (current.type !== "text" && current.type !== "reasoning")) {
      return;
    }
    const updated = { ...current, text: current.text + event.properties.delta };
    turn.parts.set(updated.id, updated);
    yield* updates.emitTextPart(state, turn, updated);
  });

  const handleAssistantCompleted = Effect.fnUntraced(function* (
    event: Extract<OpenCodeEvent, { type: "message.updated" }>,
    admitsPrompt = true,
  ) {
    const message = event.properties.info;
    if (message.role !== "assistant" || message.time.completed === undefined) return;
    const state = transport.threads.get(message.sessionID);
    const turn = state?.activeTurn;
    if (state === undefined || turn === null || turn === undefined) return;
    // Versions may ignore supplied message IDs; completed assistant output admits settlement on idle.
    if (admitsPrompt && !turn.priorWakePromptIds.has(message.parentID ?? "")) {
      advanceOpenCodePromptAdmission(turn, "assistant-completed");
    }
    for (const partId of turn.partIdsByMessage.get(message.id) ?? []) {
      const part = turn.parts.get(partId);
      if (part?.type === "text" || part?.type === "reasoning") {
        yield* updates.emitTextPart(state, turn, part, true);
      }
    }
  });
  return {
    emitCompactionItem,
    handleMessageUpdated,
    handlePartUpdated,
    handlePartDelta,
    handleAssistantCompleted,
  };
}
export type OpenCodeV1Messages = ReturnType<typeof makeOpenCodeV1Messages>;
