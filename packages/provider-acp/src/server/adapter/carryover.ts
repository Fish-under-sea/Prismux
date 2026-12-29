import type { OrchestrationV2Subagent } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { parseSessionUpdateEvent } from "../runtimeModel.js";
import type { AcpBackground } from "./background.js";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.js";
import type { AcpAdapterV2SubagentUpdate } from "./flavor.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpSubagents } from "./subagents.js";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  acpSubagentStatusIsTerminal,
  acpSubagentStatusBlocksTurnSettlement,
  type AcpCarryoverSubagents,
} from "./turnState.js";

export function makeAcpDeferredChildren({
  services,
  sessionState,
  background,
  subagents,
  backgroundSettlement,
}: {
  readonly services: AcpServices;
  readonly sessionState: AcpSessionState;
  readonly background: AcpBackground;
  readonly subagents: AcpSubagents;
  readonly backgroundSettlement: AcpBackgroundSettlement;
}) {
  let applyFinalizedActiveTurnSubagentTerminal: (
    context: ActiveAcpTurn,
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<boolean> = () => Effect.succeed(false);

  const mutateCarryoverSubagentStatus = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
    resultOverride?: string | null,
  ) {
    const now = yield* DateTime.now;
    const result =
      resultOverride !== undefined && resultOverride !== null && resultOverride.length > 0
        ? resultOverride
        : (subagent.task.result ?? (subagent.assistantText || null));
    const completedAt = acpSubagentStatusIsTerminal(status) ? now : null;
    subagent.task = {
      ...subagent.task,
      status,
      result,
      completedAt,
      updatedAt: now,
    };
  });

  const projectCarryoverSubagentStatus = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
    resultOverride?: string | null,
  ) {
    yield* subagents.flushSubagentAssistant(subagent);
    yield* mutateCarryoverSubagentStatus(subagent, status, resultOverride);
    const now = subagent.task.updatedAt;
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id;
    const nativeItemRef = {
      driver: services.driver,
      nativeId: nativeTaskId,
      strength: "strong" as const,
    };
    const parentProviderThreadId = subagent.parentProviderThreadId;
    const result = subagent.task.result;
    const completedAt = subagent.task.completedAt;
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: subagent.task.id,
        threadId: subagent.task.threadId,
        runId: subagent.task.runId,
        parentNodeId: subagent.task.parentNodeId,
        rootNodeId: subagent.task.parentNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: parentProviderThreadId,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt,
      },
    });
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: subagent.childRootNodeId,
        threadId: subagent.childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: subagent.childRootNodeId,
        kind: "root_turn",
        status,
        countsForRun: false,
        providerThreadId: subagent.task.providerThreadId,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt,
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
        id: subagent.turnItemId,
        threadId: subagent.task.threadId,
        runId: subagent.task.runId,
        nodeId: subagent.task.id,
        providerThreadId: parentProviderThreadId,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: subagent.turnItemOrdinal,
        status,
        title: subagent.task.title,
        startedAt: subagent.task.startedAt,
        completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: subagent.task.id,
        origin: "provider_native",
        driver: services.driver,
        providerInstanceId: subagent.task.providerInstanceId,
        childThreadId: subagent.childThreadId,
        prompt: subagent.task.prompt,
        result,
      },
    });
    if (acpSubagentStatusIsTerminal(status)) {
      subagent.terminalStatusProjected = true;
    }
  });

  const updateCarryoverSubagentStatus = Effect.fnUntraced(function* (
    nativeIdOrChildSessionId: string,
    status: OrchestrationV2Subagent["status"],
    result?: string | null,
    options?: { readonly project?: boolean },
  ) {
    const carryover = yield* Ref.get(background.carryoverSubagents);
    if (carryover === null) return false;
    const match = carryover.subagents.find((subagent) => {
      const nativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
      return (
        nativeId === nativeIdOrChildSessionId ||
        subagent.childSessionId === nativeIdOrChildSessionId
      );
    });
    if (match === undefined) return false;
    const shouldProject = options?.project !== false;
    if (match.task.status === status) {
      if (!shouldProject || match.terminalStatusProjected) {
        return true;
      }
      yield* projectCarryoverSubagentStatus(match, status, result);
      return true;
    }
    if (match.task.status !== "running" && match.task.status !== "pending") {
      return false;
    }
    if (!shouldProject) {
      yield* mutateCarryoverSubagentStatus(match, status, result);
    } else {
      yield* projectCarryoverSubagentStatus(match, status, result);
    }
    return true;
  });

  const finishSubagentFromNotice = Effect.fnUntraced(function* (notice: {
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) {
    const context = yield* Ref.get(sessionState.activeTurn);
    const subagent =
      context === null ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
    const known =
      subagent ??
      (yield* Ref.get(background.carryoverSubagents))?.subagents.find(
        (candidate) =>
          candidate.childSessionId === notice.childSessionId ||
          candidate.task.nativeTaskRef?.nativeId === notice.childSessionId,
      );
    if (known !== undefined && acpSubagentStatusBlocksTurnSettlement(known.task.status)) {
      yield* background.recordWakeReport(notice.childSessionId, {
        kind: "subagent",
        label: known.task.title ?? known.task.prompt,
        outcome: notice.status,
        childThreadId: known.childThreadId,
      });
    }
    if (context !== null && subagent !== undefined && !context.finalized) {
      if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return;
      yield* subagents.emitSubagent(context, {
        nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: notice.status,
        childSessionId: notice.childSessionId,
        result: notice.result,
        suppressNormalTool: true,
      });
      yield* backgroundSettlement.rearmDeferredFinalize(context);
      return;
    }
    const carryover = yield* Ref.get(background.carryoverSubagents);
    yield* updateCarryoverSubagentStatus(notice.childSessionId, notice.status, notice.result, {
      project:
        carryover !== null &&
        carryover.sessionId === (yield* Ref.get(sessionState.activeSessionId)) &&
        carryover.projectsLateTerminals,
    });
  });

  applyFinalizedActiveTurnSubagentTerminal = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    notification: EffectAcpSchema.SessionNotification,
  ) {
    if (services.flavor.extractSubagentUpdate === undefined) return false;

    const applyTerminal = Effect.fnUntraced(function* (
      subagent: ActiveAcpSubagent,
      update: AcpAdapterV2SubagentUpdate,
    ) {
      if (!acpSubagentStatusIsTerminal(update.status)) return false;
      if (acpSubagentStatusIsTerminal(subagent.task.status)) {
        if (subagent.terminalStatusProjected || context.finalizedStatus !== "completed") {
          return true;
        }
      }
      if (context.finalizedStatus === "completed") {
        yield* subagents.emitSubagent(context, update);
      } else {
        yield* mutateCarryoverSubagentStatus(subagent, update.status, update.result);
      }
      return true;
    });

    const sessionUpdate = notification.update;
    if (
      sessionUpdate.sessionUpdate === "tool_call" ||
      sessionUpdate.sessionUpdate === "tool_call_update"
    ) {
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = services.flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const subagentUpdate = sessionState.extractSubagentUpdate(toolCall);
        if (subagentUpdate === undefined || !acpSubagentStatusIsTerminal(subagentUpdate.status)) {
          continue;
        }
        const subagent =
          context.subagents.get(subagentUpdate.nativeTaskId) ??
          (subagentUpdate.childSessionId === null
            ? undefined
            : context.subagentsBySessionId.get(subagentUpdate.childSessionId)) ??
          context.subagentsBySessionId.get(notification.sessionId);
        if (subagent === undefined) continue;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        if (
          subagentUpdate.nativeTaskId !== nativeTaskId &&
          (subagentUpdate.childSessionId === null ||
            (subagentUpdate.childSessionId !== subagent.childSessionId &&
              subagentUpdate.childSessionId !== notification.sessionId))
        ) {
          continue;
        }
        if (yield* applyTerminal(subagent, subagentUpdate)) return true;
      }
    }

    if (
      sessionUpdate.sessionUpdate === "user_message_chunk" &&
      sessionUpdate.content.type === "text" &&
      services.flavor.extractSubagentEndNotice !== undefined
    ) {
      const notice = services.flavor.extractSubagentEndNotice(sessionUpdate.content.text);
      const subagent =
        notice === undefined ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
      if (notice !== undefined && subagent !== undefined) {
        return yield* applyTerminal(subagent, {
          nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
          prompt: subagent.task.prompt,
          title: subagent.task.title,
          model: subagent.task.model,
          status: notice.status,
          childSessionId: notice.childSessionId,
          result: null,
          suppressNormalTool: true,
        });
      }
    }

    return false;
  });

  const projectDeferredCarryoverTerminals = Effect.fnUntraced(function* (
    subagents: ReadonlyArray<ActiveAcpSubagent>,
  ) {
    for (const subagent of subagents) {
      if (
        subagent.task.status === "running" ||
        subagent.task.status === "pending" ||
        subagent.terminalStatusProjected
      ) {
        continue;
      }
      yield* projectCarryoverSubagentStatus(subagent, subagent.task.status, subagent.task.result);
    }
  });

  const terminalizeCarryoverSubagents = Effect.fnUntraced(function* (
    carryover: AcpCarryoverSubagents | null,
  ) {
    if (carryover === null) return;
    for (const subagent of carryover.subagents) {
      yield* subagents.terminalizeSubagentTools(subagent);
      if (acpSubagentStatusIsTerminal(subagent.task.status)) {
        if (!subagent.terminalStatusProjected) {
          yield* projectCarryoverSubagentStatus(
            subagent,
            subagent.task.status,
            subagent.task.result,
          );
        }
        continue;
      }
      yield* projectCarryoverSubagentStatus(subagent, "interrupted");
    }
  });
  return {
    applyFinalizedActiveTurnSubagentTerminal,
    updateCarryoverSubagentStatus,
    finishSubagentFromNotice,
    projectDeferredCarryoverTerminals,
    terminalizeCarryoverSubagents,
  };
}
export type AcpDeferredChildren = ReturnType<typeof makeAcpDeferredChildren>;
