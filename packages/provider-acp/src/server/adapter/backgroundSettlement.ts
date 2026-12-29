import * as Effect from "effect/Effect";
import type { AcpToolCallState } from "../runtimeModel.js";
import type { AcpRuntimeState } from "./runtimeState.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpSubagents } from "./subagents.js";
import { textFromUnknown, toolStatus } from "./toolModel.js";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  acpSubagentStatusBlocksTurnSettlement,
} from "./turnState.js";

export function makeAcpBackgroundSettlement(
  services: AcpServices,
  sessionState: AcpSessionState,
  runtimeState: AcpRuntimeState,
  subagents: AcpSubagents,
) {
  const toolOutputText = (toolCall: AcpToolCallState): string => {
    if (typeof toolCall.data.rawOutput === "string") {
      return toolCall.data.rawOutput;
    }
    if (typeof (toolCall.data.rawOutput as { text?: unknown } | undefined)?.text === "string") {
      return String((toolCall.data.rawOutput as { text: string }).text);
    }
    return textFromUnknown(toolCall.data.rawOutput) ?? "";
  };

  const setToolOutputText = (toolCall: AcpToolCallState, text: string): AcpToolCallState => ({
    ...toolCall,
    data: {
      ...toolCall.data,
      rawOutput: {
        type: "Text",
        text,
      },
    },
  });

  const appendToolOutputText = (
    toolCall: AcpToolCallState,
    appendOutput: string,
  ): AcpToolCallState => {
    if (appendOutput.length === 0) return toolCall;
    return setToolOutputText(toolCall, `${toolOutputText(toolCall)}${appendOutput}`);
  };

  const isMonitorEndNoticeText = (text: string): boolean =>
    /Monitor\s+["']?[0-9a-f-]{8,}/i.test(text) && /ended/i.test(text);

  const hasDeferredBackgroundWork = (context: ActiveAcpTurn): boolean => {
    if (services.flavor.wakeOnDetachedRequest && sessionState.agentRequests.size > 0) return true;
    if (services.flavor.toolOutlivesPrompt !== undefined) {
      // A tool that never started has nothing to report later.
      for (const tool of context.tools.values()) {
        if (toolStatus(tool.status) === "running" && services.flavor.toolOutlivesPrompt(tool))
          return true;
      }
    }
    if (context.awaitingBackgroundHydration.size > 0) return true;
    if (context.pendingInjectedReport.size > 0) return true;
    for (const [taskId, toolCallId] of context.toolCallIdsByBackgroundTaskId) {
      if (context.persistentBackgroundTaskIds.has(taskId)) continue;
      // Commands are as often a dev server as a wait; only their wake follows up.
      if (context.backgroundCommands.has(taskId)) continue;
      const tool = context.tools.get(toolCallId);
      if (tool === undefined) continue;
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running") return true;
    }
    // finalizeTurn idles these subagents, so waiting on them would never settle.
    if (
      services.flavor.subagentsIdleOnTurnCompletion === true &&
      services.flavor.subagentsOutlivingPrompt === undefined
    )
      return false;
    for (const subagent of context.subagents.values()) {
      if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
        return true;
      }
    }
    return false;
  };

  const idleReportedSubagents = Effect.fn("AcpAdapterV2.idleReportedSubagents")(function* (
    context: ActiveAcpTurn,
  ) {
    if (services.flavor.subagentsOutlivingPrompt === undefined) return;
    const nativeTaskId = (subagent: ActiveAcpSubagent) =>
      subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const running = [...context.subagents.values()].filter((subagent) =>
      acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
    );
    if (running.length === 0) return;
    const atWork = yield* services.flavor.subagentsOutlivingPrompt({
      sessionId: context.nativeThreadId,
      nativeTaskIds: running.map(nativeTaskId),
    });
    if (context.finalized) return;
    for (const subagent of running) {
      if (
        atWork.includes(nativeTaskId(subagent)) ||
        !acpSubagentStatusBlocksTurnSettlement(subagent.task.status)
      )
        continue;
      yield* subagents.emitSubagent(context, {
        nativeTaskId: nativeTaskId(subagent),
        prompt: subagent.task.prompt,
        title: subagent.task.title,
        model: subagent.task.model,
        status: "idle",
        childSessionId: subagent.childSessionId,
        result: null,
      });
    }
  });

  const hasSurvivingBackgroundWork = (context: ActiveAcpTurn): boolean =>
    [...context.toolCallIdsByBackgroundTaskId.values()].some((toolCallId) => {
      const tool = context.tools.get(toolCallId);
      const status = tool === undefined ? undefined : toolStatus(tool.status);
      return status === "pending" || status === "running";
    }) ||
    [...context.subagents.values()].some((subagent) =>
      acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
    );

  const rearmDeferredFinalize =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (context: ActiveAcpTurn) {
      if (!sessionState.defersFinalizeForBackgroundWork) return;
      if (!context.promptSettled || context.finalized) return;
      if (hasDeferredBackgroundWork(context)) return;
      yield* runtimeState.scheduleDeferredFinalize(context);
    });
  return {
    toolOutputText,
    setToolOutputText,
    appendToolOutputText,
    isMonitorEndNoticeText,
    hasDeferredBackgroundWork,
    idleReportedSubagents,
    hasSurvivingBackgroundWork,
    rearmDeferredFinalize,
  };
}
export type AcpBackgroundSettlement = ReturnType<typeof makeAcpBackgroundSettlement>;
