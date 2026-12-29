import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { acpContentBlockDisplayText, parseSessionUpdateEvent } from "../runtimeModel.ts";
import type { AcpBackground } from "./background.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import type { AcpHistory } from "./history.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpTools } from "./toolEvents.ts";
import { toolStatus } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { ActiveAcpTurn } from "./turnState.ts";
import {
  acpIsMonitorChatter,
  acpPostSettleWakeEvidence,
  acpPostSettleContinuationOfferEvidence,
  acpPostSettleWakeShouldBuffer,
  acpPostSettleMonitorPromptShouldSuppress,
} from "./wakeEvidence.ts";

export function makeAcpPostSettleEvents({
  services,
  sessionState,
  transport,
  background,
  planning,
  backgroundSettlement,
  history,
  tools,
}: {
  readonly services: AcpServices;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly planning: AcpPlanning;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly history: AcpHistory;
  readonly tools: AcpTools;
}) {
  const applyLateBackgroundMutation = Effect.fnUntraced(function* (
    sessionId: string,
    mutation: {
      readonly taskId: string;
      readonly status: "running" | "completed" | "failed";
    },
  ) {
    const taskAlreadyEnded = (yield* Ref.get(background.endedBackgroundTaskIds)).has(
      mutation.taskId,
    );
    yield* background.applyBackgroundTaskMutationRunning(mutation);
    if (mutation.status === "running") {
      if (taskAlreadyEnded && acpPostSettleMonitorPromptShouldSuppress(mutation)) {
        yield* Ref.set(background.suppressPostSettleMonitorPrompt, true);
      }
      return;
    }
    // Only a new terminal may un-suppress output; re-delivery must not revive monitor ACK chatter.
    if (!taskAlreadyEnded) {
      yield* Ref.set(background.suppressPostSettleMonitorPrompt, false);
    }
    const activeContext = yield* Ref.get(sessionState.activeTurn);
    if (activeContext !== null && !activeContext.finalized) {
      const handled = yield* Ref.get(background.handledBackgroundTaskIdsInActiveTurn);
      if (
        !activeContext.promptSettled &&
        !handled.has(mutation.taskId) &&
        activeContext.toolCallIdsByBackgroundTaskId.has(mutation.taskId)
      ) {
        yield* Ref.update(background.midTurnUnreportedCompletedTaskIds, (current) =>
          new Set(current).add(mutation.taskId),
        );
      }
      return;
    }
    if (
      sessionState.postSettleContinuationEnabled &&
      (yield* Ref.get(sessionState.activeSessionId)) === sessionId &&
      (yield* Ref.get(background.runningBackgroundTaskIds)).size === 0 &&
      (yield* Ref.get(background.wakeBuffer)).some((notification) =>
        acpPostSettleContinuationOfferEvidence(notification, services.flavor),
      )
    ) {
      yield* background.offerContinuationRun(sessionId);
    }
  });

  // Structured task ends are authoritative, but emitting before prompt
  // settlement marks the result handled and suppresses its continuation.
  const finishRegisteredBackgroundTool = Effect.fnUntraced(function* (mutation: {
    readonly taskId: string;
    readonly status: "completed" | "failed";
    readonly output?: string;
  }) {
    const context = yield* background.backgroundCommandTurn(mutation.taskId);
    if (context === undefined || !context.promptSettled) return;
    const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
    const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
    if (tool === undefined) return;
    const status = toolStatus(tool.status);
    if (
      status !== "pending" &&
      status !== "running" &&
      !context.backgroundCommands.has(mutation.taskId)
    ) {
      return;
    }
    context.awaitingBackgroundHydration.delete(mutation.taskId);
    const finished = { ...tool, status: mutation.status };
    yield* tools.emitTool(
      context,
      mutation.output === undefined
        ? finished
        : backgroundSettlement.setToolOutputText(finished, mutation.output),
      mutation.status,
    );
    yield* backgroundSettlement.rearmDeferredFinalize(context);
  });

  // Output and replays for a detached command land on its row, not in the wake buffer.
  const projectDetachedBackgroundCommand = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
    if (notification.sessionId !== (yield* Ref.get(sessionState.activeSessionId))) return false;
    const owner = [...(yield* Ref.get(background.detachedBackgroundCommands)).values()].find(
      (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
    );
    if (owner === undefined) return false;
    for (const event of parseSessionUpdateEvent(notification).events) {
      if (event._tag === "ToolCallUpdated") yield* tools.emitTool(owner, event.toolCall);
    }
    return true;
  });

  const bufferPostSettleWake = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ) {
    if (
      !sessionState.postSettleContinuationEnabled ||
      services.continuationRequests === undefined
    ) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    if (yield* Ref.get(background.stoppedRunQuarantine)) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    const rootSessionId = yield* Ref.get(sessionState.activeSessionId);
    if (rootSessionId === null || notification.sessionId !== rootSessionId) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    if (!acpPostSettleWakeEvidence(notification, services.flavor)) {
      return {
        buffered: false,
        offerContinuation: false,
        stopProcessing: false,
      };
    }
    const update = notification.update;
    let alreadyHandledToolUpdate = false;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      yield* background.trackRunningBackgroundTools(notification);
      // Long-timeout get_command_or_subagent_output consumption ends with TaskOutput alone.
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag !== "ToolCallUpdated") continue;
        const toolCall = services.flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
        const proposedPlanMarkdown = services.flavor.extractProposedPlanMarkdown?.(toolCall);
        if (proposedPlanMarkdown !== undefined && proposedPlanMarkdown.length > 0) {
          yield* planning.captureProposedPlan({ planMarkdown: proposedPlanMarkdown });
        }
        const toolTaskId = services.flavor.extractBackgroundTaskId?.(toolCall);
        if (
          toolTaskId !== undefined &&
          (yield* Ref.get(background.handledBackgroundTaskIdsInActiveTurn)).has(toolTaskId)
        ) {
          alreadyHandledToolUpdate = true;
        }
        if (services.flavor.extractBackgroundTaskCompletion !== undefined) {
          for (const completion of services.flavor.extractBackgroundTaskCompletion(toolCall)) {
            alreadyHandledToolUpdate =
              alreadyHandledToolUpdate ||
              (yield* Ref.get(background.handledBackgroundTaskIdsInActiveTurn)).has(
                completion.taskId,
              );
            yield* background.applyBackgroundTaskMutationRunning(completion);
          }
        }
      }
    }
    const backgroundWorkRunning = (yield* Ref.get(background.runningBackgroundTaskIds)).size > 0;
    const handledInTurnCount = (yield* Ref.get(background.handledBackgroundTaskIdsInActiveTurn))
      .size;
    // Chunks carry no task id: while an unpolled completion awaits its report, keep them.
    const isInTurnHandledAgentChatter =
      handledInTurnCount > 0 &&
      (yield* Ref.get(background.midTurnUnreportedCompletedTaskIds)).size === 0 &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk");
    // Grok re-prompts for each post-settle monitor event; retaining them would replay the whole burst.
    let buffered = false;
    if (
      !alreadyHandledToolUpdate &&
      !isInTurnHandledAgentChatter &&
      acpPostSettleWakeShouldBuffer(notification, backgroundWorkRunning)
    ) {
      yield* Ref.update(background.wakeBuffer, (current) => [...current, notification]);
      buffered = true;
    }
    if (!acpPostSettleContinuationOfferEvidence(notification, services.flavor)) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    if (backgroundWorkRunning) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    if (alreadyHandledToolUpdate) {
      if (!(yield* Ref.get(background.continuationRequested))) {
        yield* Ref.set(background.wakeBuffer, []);
      }
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    // Preserve wake frames for other tasks until their completion offers.
    if (isInTurnHandledAgentChatter) {
      return {
        buffered,
        offerContinuation: false,
        stopProcessing: true,
      };
    }
    return {
      buffered,
      offerContinuation: true,
      stopProcessing: true,
    };
  });

  const recordLoadedHistory = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) {
    const update = notification.update;
    if (
      notification.sessionId !==
      ((yield* Ref.get(sessionState.loadingSessionId)) ??
        (yield* Ref.get(sessionState.activeSessionId)))
    )
      return;
    if (
      update.sessionUpdate === "user_message_chunk" ||
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk"
    ) {
      const text = acpContentBlockDisplayText(update.content);
      if (text === undefined) return;
      const lateBackgroundMutations =
        update.content.type === "text"
          ? (services.flavor.extractBackgroundToolMutation?.(text) ?? [])
          : [];
      if (live) {
        for (const lateBackgroundMutation of lateBackgroundMutations) {
          yield* applyLateBackgroundMutation(notification.sessionId, lateBackgroundMutation);
        }
      }
      if (lateBackgroundMutations.length === 0 && !acpIsMonitorChatter(text)) {
        yield* history.appendLoadedHistory(
          notification,
          update.sessionUpdate === "user_message_chunk"
            ? "user"
            : update.sessionUpdate === "agent_thought_chunk"
              ? "thought"
              : "assistant",
          text,
        );
      }
    } else if (
      update.sessionUpdate === "user_message" ||
      update.sessionUpdate === "agent_message" ||
      update.sessionUpdate === "agent_thought"
    ) {
      if (update.content === undefined) return;
      const text = (update.content ?? [])
        .flatMap((content) => {
          const display = acpContentBlockDisplayText(content);
          return display === undefined ? [] : [display];
        })
        .join("\n");
      yield* history.appendLoadedHistory(
        notification,
        update.sessionUpdate === "user_message"
          ? "user"
          : update.sessionUpdate === "agent_thought"
            ? "thought"
            : "assistant",
        text,
        true,
      );
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update" ||
      update.sessionUpdate === "plan" ||
      update.sessionUpdate === "plan_update" ||
      update.sessionUpdate === "plan_removed"
    ) {
      yield* Ref.update(transport.snapshot, (current) => ({
        ...current,
        loadingRole: null,
        loadingMessageId: null,
      }));
    }
  });
  return {
    applyLateBackgroundMutation,
    finishRegisteredBackgroundTool,
    projectDetachedBackgroundCommand,
    bufferPostSettleWake,
    recordLoadedHistory,
  };
}
export type AcpPostSettleEvents = ReturnType<typeof makeAcpPostSettleEvents>;
