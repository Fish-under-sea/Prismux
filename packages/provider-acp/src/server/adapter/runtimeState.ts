/** 共享当前运行时句柄。代理允许在会话内替换，延迟回调必须读取最新句柄。 */
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type * as AcpSessionRuntime from "../AcpSessionRuntime.js";
import type { AcpMcpOverAcpBridge } from "../mcpOverAcpBridge.js";
import { ACP_SESSION_MODE_OPTION_ID } from "../sessionConfig.js";
import type { AcpSessionContext } from "./identities.js";
import { ACP_PROMPT_ACTIVITY_UPDATES } from "./promptPolicy.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { ActiveAcpTurn } from "./turnState.js";

export const makeAcpRuntimeState = Effect.fnUntraced(function* (
  services: AcpServices,
  sessionContext: AcpSessionContext,
  sessionState: AcpSessionState,
) {
  const readModes = Effect.gen(function* () {
    const modes = new Map<string, string>();
    for (const option of yield* runtime.getConfigOptions) {
      if (
        option.type === "select" &&
        (option.category === "mode" || option.category === "collaboration_mode")
      ) {
        modes.set(option.id, option.currentValue);
      }
    }
    const modeId = (yield* runtime.getModeState)?.currentModeId;
    if (modeId !== undefined && !modes.has(ACP_SESSION_MODE_OPTION_ID)) {
      modes.set(ACP_SESSION_MODE_OPTION_ID, modeId);
    }
    return modes;
  });
  let scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void> = () => Effect.void;
  let refreshModelSwitchCapability: Effect.Effect<void> = Effect.void;
  // openSession configures the session itself; a late setup that lands
  // first waits here and is adopted once that configuration is in place.
  const lateSessionSetup: {
    openSessionConfigured: boolean;
    pending: Effect.Effect<void> | null;
  } = { openSessionConfigured: false, pending: null };

  const nativeLogging = services.options.nativeLogging?.(sessionContext.input.threadId);
  const promptInactivityTimeoutMillis =
    services.flavor.promptInactivityTimeout === undefined
      ? undefined
      : Duration.toMillis(services.flavor.promptInactivityTimeout);
  // Each runtime owns its unanswered agent requests, so a dead process's leftovers
  // and late callbacks never reach its replacement.
  let openAgentRequests = new Set<string>();
  const notePromptProgress =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (notification?: EffectAcpSchema.SessionNotification) {
      if (promptInactivityTimeoutMillis === undefined) return;
      if (
        notification !== undefined &&
        !ACP_PROMPT_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)
      ) {
        return;
      }
      const context = yield* Ref.get(sessionState.activeTurn);
      if (
        context === null ||
        (notification !== undefined &&
          notification.sessionId !== context.nativeThreadId &&
          !context.subagentsBySessionId.has(notification.sessionId))
      ) {
        return;
      }
      context.lastProgressAt = yield* Clock.currentTimeMillis;
    });
  const closeAgentRequest = (agentRequests: Set<string>, requestId: string) =>
    Effect.suspend(() =>
      agentRequests.delete(requestId) && agentRequests === openAgentRequests
        ? notePromptProgress()
        : Effect.void,
    );
  let runtimeScope: Scope.Closeable | undefined;
  let runtime!: AcpSessionRuntime.AcpSessionRuntime["Service"];
  let runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
  yield* Effect.addFinalizer(() =>
    runtimeScope === undefined
      ? Effect.void
      : Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore),
  );
  return {
    readModes,
    get scheduleDeferredFinalize() {
      return scheduleDeferredFinalize;
    },
    set scheduleDeferredFinalize(value) {
      scheduleDeferredFinalize = value;
    },
    get refreshModelSwitchCapability() {
      return refreshModelSwitchCapability;
    },
    set refreshModelSwitchCapability(value) {
      refreshModelSwitchCapability = value;
    },
    lateSessionSetup,
    nativeLogging,
    promptInactivityTimeoutMillis,
    get openAgentRequests() {
      return openAgentRequests;
    },
    set openAgentRequests(value) {
      openAgentRequests = value;
    },
    notePromptProgress,
    closeAgentRequest,
    get runtimeScope() {
      return runtimeScope;
    },
    set runtimeScope(value) {
      runtimeScope = value;
    },
    get runtime() {
      return runtime;
    },
    set runtime(value) {
      runtime = value;
    },
    get runtimeMcpBridge() {
      return runtimeMcpBridge;
    },
    set runtimeMcpBridge(value) {
      runtimeMcpBridge = value;
    },
  };
});
export type AcpRuntimeState = Effect.Success<ReturnType<typeof makeAcpRuntimeState>>;
