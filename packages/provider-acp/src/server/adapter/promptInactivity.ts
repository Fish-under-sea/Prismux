import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type { AcpSessionContext } from "./identities.js";
import {
  ACP_PROMPT_INACTIVITY_SLICE_MILLIS,
  ACP_HOST_SLEEP_TOLERANCE_MILLIS,
} from "./promptPolicy.js";
import type { AcpApprovals } from "./requests.js";
import type { AcpRuntimeState } from "./runtimeState.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import { toolStatus } from "./toolModel.js";
import type { AcpTransport } from "./transport.js";
import type { AcpTurnCompletion } from "./turnCompletion.js";
import { type ActiveAcpTurn, acpSubagentStatusBlocksTurnSettlement } from "./turnState.js";

export function makeAcpInactivity({
  services,
  sessionContext,
  sessionState,
  transport,
  runtimeState,
  turnCompletion,
  approvals,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly runtimeState: AcpRuntimeState;
  readonly turnCompletion: AcpTurnCompletion;
  readonly approvals: AcpApprovals;
}) {
  const promptInactivityPaused = Effect.fn("AcpAdapterV2.promptInactivityPaused")(function* (
    context: ActiveAcpTurn,
  ) {
    if (runtimeState.openAgentRequests.size > 0) return true;
    if ((yield* Ref.get(transport.pendingRuntimeRequests)).size > 0) return true;
    for (const tool of context.tools.values()) {
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running" || status === "waiting") return true;
    }
    for (const subagent of context.subagents.values()) {
      if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return true;
    }
    return false;
  });

  /**
   * Holds the transition permit from the deadline check through process teardown,
   * so Stop and the next turn see either a running prompt or a replaced runtime.
   */
  const retireInactivePrompt = Effect.fn("AcpAdapterV2.retireInactivePrompt")(function* (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
  ) {
    const retired = yield* transport.runRuntimeCallbackAtGeneration(
      generation,
      Effect.gen(function* () {
        if (context.finalized || context.interrupted) return "done" as const;
        if ((yield* Ref.get(sessionState.activeTurn)) !== context) return "done" as const;
        if (yield* Deferred.isDone(context.promptWireSettled)) return "done" as const;
        const now = yield* Clock.currentTimeMillis;
        if (context.lastProgressAt + timeoutMillis > now) return "rearm" as const;
        if (yield* promptInactivityPaused(context)) {
          context.lastProgressAt = now;
          return "rearm" as const;
        }
        context.inactivityWatchdog = undefined;
        runtimeState.openAgentRequests.clear();
        yield* transport.quarantineNativeTransportAtGeneration(generation);
        yield* transport.advanceRuntimeCallbackGeneration;
        yield* Ref.set(transport.runtimeRestartRequired, true);
        yield* approvals.cancelPendingRuntimeRequests();
        yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed");
        const minutes = Math.max(1, Math.round(timeoutMillis / 60_000));
        yield* turnCompletion.finalizeTurn(
          context,
          "failed",
          makeProviderFailure({
            class: "provider_error",
            message: `${services.flavor.runtimeHarness ?? services.driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so Prismux stopped the turn and restarted the agent. Send a message to continue.`,
          }),
        );
        return "retired" as const;
      }),
    );
    if (Option.isNone(retired) || retired.value !== "retired") {
      return Option.getOrElse(retired, () => "done" as const);
    }
    yield* Effect.logWarning("orchestration-v2.acp-prompt-inactive", {
      driver: services.driver,
      providerSessionId: sessionContext.input.providerSessionId,
      providerTurnId: context.providerTurnId,
      timeoutMillis,
    });
    if (runtimeState.runtimeScope !== undefined) {
      yield* Scope.close(runtimeState.runtimeScope, Exit.void).pipe(Effect.ignore);
    }
    return "retired" as const;
  });

  const watchPromptInactivity = Effect.fn("AcpAdapterV2.watchPromptInactivity")(function* (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
  ) {
    yield* Deferred.await(context.promptDispatched);
    context.lastProgressAt = yield* Clock.currentTimeMillis;
    while (true) {
      const sliceStartedAt = yield* Clock.currentTimeMillis;
      const remaining = context.lastProgressAt + timeoutMillis - sliceStartedAt;
      if (remaining > 0) {
        const slice = Math.min(remaining, ACP_PROMPT_INACTIVITY_SLICE_MILLIS);
        yield* Effect.sleep(Duration.millis(slice));
        // Host sleep is not agent silence. Timers either fire late on wake (macOS, Windows)
        // or pause while the wall clock jumps (Linux); both overrun a short slice.
        const now = yield* Clock.currentTimeMillis;
        if (now - sliceStartedAt > slice + ACP_HOST_SLEEP_TOLERANCE_MILLIS) {
          context.lastProgressAt = now;
        }
        continue;
      }
      const outcome = yield* transport.runtimeTransitionPermit.withPermit(
        retireInactivePrompt(context, generation, timeoutMillis),
      );
      if (outcome !== "rearm") return;
    }
  });
  return { watchPromptInactivity };
}
export type AcpInactivity = ReturnType<typeof makeAcpInactivity>;
