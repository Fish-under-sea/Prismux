import type { ThreadId } from "@prismux/core-contracts";
import { AgentScope, AgentScopeThreadId } from "@prismux/core-shared/AgentScope";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import type * as EffectAcpErrors from "@prismux/effect-acp/errors";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type * as AcpSessionRuntime from "../AcpSessionRuntime.js";
import { makeAcpMcpOverAcpBridge, type AcpMcpOverAcpBridge } from "../mcpOverAcpBridge.js";
import type { AcpBackground } from "./background.js";
import type { AcpAdapterV2RuntimeInput } from "./flavor.js";
import type { AcpMcpContext } from "./mcpContext.js";
import type { AcpApprovals } from "./requests.js";
import type { AcpRuntimeHandlers } from "./runtimeHandlers.js";
import type { AcpRuntimeInput } from "./runtimeInput.js";
import type { AcpRuntimeState } from "./runtimeState.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionEvents } from "./sessionEvents.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpTerminal } from "./terminalEnvironment.js";
import type { AcpTransport } from "./transport.js";
import { emptySnapshotState } from "./turnState.js";

export function makeAcpRuntimeLifecycle({
  services,
  terminal,
  sessionState,
  transport,
  background,
  runtimeState,
  approvals,
  runtimeInput,
  sessionEvents,
  runtimeHandlers,
}: {
  readonly services: AcpServices;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly approvals: AcpApprovals;
  readonly runtimeInput: AcpRuntimeInput;
  readonly sessionEvents: AcpSessionEvents;
  readonly runtimeHandlers: AcpRuntimeHandlers;
}) {
  const makeRuntimeMcpBridge = Effect.fnUntraced(function* (
    mcpContext: AcpMcpContext,
    scope: Scope.Scope,
  ) {
    if (mcpContext.endpoint === undefined || mcpContext.authorization === undefined) {
      return undefined;
    }
    const mcpBridge = yield* makeAcpMcpOverAcpBridge({
      endpoint: mcpContext.endpoint,
      authorization: mcpContext.authorization,
      allocateConnectionId: services.random.uuidV4(),
    });
    yield* Scope.addFinalizer(scope, mcpBridge.dispose);
    return mcpBridge;
  });

  const spawnAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    resumeSessionId?: string,
  ) {
    if (runtimeState.runtimeScope !== undefined) {
      yield* Scope.close(runtimeState.runtimeScope, Exit.void);
    }
    runtimeState.runtimeScope = yield* Scope.make();
    const mcpContext = yield* services.readMcpContext(threadId);
    runtimeState.runtimeMcpBridge = yield* makeRuntimeMcpBridge(
      mcpContext,
      runtimeState.runtimeScope,
    );
    const runtimeGeneration = yield* Ref.get(transport.runtimeCallbackGeneration);
    runtimeState.openAgentRequests = new Set();
    runtimeState.runtime = yield* services.flavor
      .makeRuntime(
        runtimeInput.makeRuntimeInput(
          runtimeGeneration,
          runtimeState.openAgentRequests,
          mcpContext,
          resumeSessionId,
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeState.runtimeScope),
        Effect.provideService(SecureRandom.SecureRandom, services.random),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          services.childProcessSpawner,
        ),
        Effect.provideService(AgentScope, services.agentScope),
        Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
      );
  });

  const startAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    resumeSessionId?: string,
  ) {
    if (resumeSessionId !== undefined)
      yield* Ref.set(sessionState.loadingSessionId, resumeSessionId);
    const startup = Effect.gen(function* () {
      yield* spawnAcpRuntime(threadId, resumeSessionId);
      yield* runtimeHandlers.wireAcpRuntimeHandlers(
        runtimeState.runtime,
        yield* Ref.get(transport.runtimeCallbackGeneration),
      );
      return yield* runtimeState.runtime.start();
    });
    return yield* (services.flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
      Effect.onError(() => Ref.set(sessionState.loadingSessionId, null)),
    );
  });

  const restartAcpRuntime = Effect.fnUntraced(function* (threadId: ThreadId | null) {
    yield* spawnAcpRuntime(threadId);
    yield* runtimeHandlers.wireAcpRuntimeHandlers(
      runtimeState.runtime,
      yield* Ref.get(transport.runtimeCallbackGeneration),
    );
  });

  const startReplacementAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    commitSessionState: (
      replacement: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    ) => Effect.Effect<void>,
  ) {
    const previousScope = runtimeState.runtimeScope;
    const previousGeneration = yield* Ref.get(transport.runtimeCallbackGeneration);
    yield* transport.runtimeCallbackPermit.withPermit(transport.awaitAdmittedNativeResponses);

    // Keep live callbacks active until replacement startup succeeds.
    const replacementGeneration = yield* transport.allocateRuntimeCallbackGeneration;
    const replacementScope = yield* Scope.make();
    const replacementAgentRequests = new Set<string>();
    type CandidateLifecycle =
      | { readonly _tag: "Starting" }
      | { readonly _tag: "Terminated"; readonly error: EffectAcpErrors.AcpError }
      | { readonly _tag: "Committed" };
    const candidateLifecycle = yield* Ref.make<CandidateLifecycle>({ _tag: "Starting" });
    const handleCandidateTermination: AcpAdapterV2RuntimeInput["onTermination"] = (error) =>
      Ref.modify(
        candidateLifecycle,
        (current): readonly [Effect.Effect<void>, CandidateLifecycle] => {
          if (current._tag === "Committed") {
            return [
              runtimeInput.handleRuntimeTerminationAtGeneration(replacementGeneration),
              current,
            ];
          }
          return [
            Effect.void,
            current._tag === "Terminated" ? current : ({ _tag: "Terminated", error } as const),
          ];
        },
      ).pipe(Effect.flatten);
    const stagedSessionUpdates: Array<EffectAcpSchema.SessionNotification> = [];
    let handleCandidateSessionUpdate: (
      notification: EffectAcpSchema.SessionNotification,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError> = (notification) =>
      Effect.sync(() => {
        stagedSessionUpdates.push(notification);
      });
    let replacementMcpBridge: AcpMcpOverAcpBridge | undefined;
    const startup = Effect.gen(function* () {
      const mcpContext = yield* services.readMcpContext(threadId);
      replacementMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, replacementScope);
      const replacementRuntime = yield* services.flavor
        .makeRuntime(
          runtimeInput.makeRuntimeInput(
            replacementGeneration,
            replacementAgentRequests,
            mcpContext,
            undefined,
            handleCandidateTermination,
          ),
        )
        .pipe(
          Effect.provideService(Scope.Scope, replacementScope),
          Effect.provideService(SecureRandom.SecureRandom, services.random),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            services.childProcessSpawner,
          ),
          Effect.provideService(AgentScope, services.agentScope),
          Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
        );
      yield* replacementRuntime.handleSessionUpdate((notification) =>
        Effect.suspend(() => handleCandidateSessionUpdate(notification)),
      );
      yield* runtimeHandlers.wireAcpRuntimeMcpHandlers(replacementRuntime, replacementMcpBridge);
      const started = yield* replacementRuntime.start();
      return { replacementRuntime, started };
    });
    const replacementExit = yield* Effect.exit(
      (services.flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
        Effect.onInterrupt(() => Scope.close(replacementScope, Exit.void).pipe(Effect.ignore)),
      ),
    );
    if (Exit.isFailure(replacementExit)) {
      yield* transport.runtimeCallbackPermit.withPermit(
        transport.quarantineNativeTransportAtGeneration(replacementGeneration),
      );
      yield* Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
      return yield* Effect.failCause(replacementExit.cause);
    }

    yield* transport.runtimeCallbackPermit
      .withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* transport.awaitAdmittedNativeResponses;
            yield* runtimeHandlers.wireAcpRuntimeHandlers(
              replacementExit.value.replacementRuntime,
              replacementGeneration,
              {
                sessionUpdates: false,
                terminals: false,
                mcp: false,
                scope: replacementScope,
              },
            );
            const lifecycle = yield* Ref.modify(
              candidateLifecycle,
              (current): readonly [CandidateLifecycle, CandidateLifecycle] =>
                current._tag === "Terminated"
                  ? [current, current]
                  : [{ _tag: "Committed" }, { _tag: "Committed" }],
            );
            if (lifecycle._tag === "Terminated") {
              return yield* lifecycle.error;
            }
            yield* transport.quarantineNativeTransportAtGeneration(previousGeneration);
            runtimeState.runtime = replacementExit.value.replacementRuntime;
            runtimeState.runtimeScope = replacementScope;
            runtimeState.runtimeMcpBridge = replacementMcpBridge;
            runtimeState.openAgentRequests = replacementAgentRequests;
            yield* Ref.set(transport.runtimeCallbackGeneration, replacementGeneration);
            terminal.prepareTerminalEnvironment(
              yield* services.readMcpContext(threadId),
              replacementExit.value.started.sessionId,
            );
            yield* runtimeHandlers.wireAcpRuntimeTerminalHandlers(
              replacementExit.value.replacementRuntime,
            );
            yield* commitSessionState(replacementExit.value.started);
            while (true) {
              const buffered = stagedSessionUpdates.splice(0, stagedSessionUpdates.length);
              if (buffered.length === 0) {
                handleCandidateSessionUpdate = (notification) =>
                  sessionEvents.projectAcpRuntimeSessionUpdate(replacementGeneration, notification);
                break;
              }
              yield* Effect.forEach(
                buffered,
                (notification) =>
                  sessionEvents.projectAcpRuntimeSessionUpdateEffect(notification).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logError("failed to replay staged ACP session update", {
                        driver: services.driver,
                        cause,
                      }),
                    ),
                  ),
                { discard: true },
              );
            }
            yield* approvals.cancelPendingRuntimeRequests();
            if (previousScope !== undefined) {
              yield* Scope.close(previousScope, Exit.void).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("failed to close replaced ACP runtime scope", {
                    driver: services.driver,
                    cause,
                  }),
                ),
              );
            }
          }),
        ),
      )
      .pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Ref.get(candidateLifecycle).pipe(
                Effect.flatMap((lifecycle) =>
                  lifecycle._tag === "Committed"
                    ? Effect.void
                    : Scope.close(replacementScope, Exit.void).pipe(Effect.ignore),
                ),
              )
            : Effect.void,
        ),
      );
    return replacementExit.value.started;
  });

  const commitReplacementSession = Effect.fn("AcpAdapterV2.commitReplacementSession")(function* (
    threadId: ThreadId | null,
    candidate: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) {
    terminal.rememberTerminalEnvironment(
      candidate.sessionId,
      yield* services.readMcpContext(threadId),
    );
    yield* Ref.set(transport.runtimeRestartRequired, false);
    yield* Ref.set(sessionState.activeSessionId, candidate.sessionId);
    yield* sessionState.setActiveSessionSetup(candidate);
    yield* Ref.set(sessionState.activeSelection, null);
    yield* Ref.set(sessionState.activeInteractionMode, null);
    yield* Ref.set(sessionState.promptInstructionStates, new Map());
    yield* Ref.set(sessionState.promptRuntimeInstructions, new Map());
    yield* Ref.set(sessionState.compactionMarkers, new Map());
    yield* Ref.set(sessionState.completedCompactionIds, new Set());
    yield* Ref.set(transport.providerTurns, new Map());
    yield* Ref.set(transport.snapshot, emptySnapshotState());
    yield* background.continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(background.continuationGeneration, (value) => value + 1);
        yield* Ref.set(background.stoppedRunQuarantine, false);
        yield* Ref.set(background.wakeBuffer, []);
        yield* Ref.set(background.wakeReports, background.noWakeReports);
        yield* Ref.set(background.continuationRequested, false);
        yield* Ref.set(background.runningBackgroundTaskIds, new Set());
        yield* Ref.set(background.detachedBackgroundCommands, new Map());
        yield* Ref.set(background.endedBackgroundTaskIds, new Set());
        yield* Ref.set(background.midTurnUnreportedCompletedTaskIds, new Set());
        yield* Ref.set(background.handledBackgroundTaskIdsInActiveTurn, new Set());
        yield* Ref.set(background.carryoverSubagents, null);
        yield* Ref.set(background.suppressPostSettleMonitorPrompt, false);
        yield* Ref.set(background.lastTurnRoute, null);
      }),
    );
  });

  const restartRuntimeAfterTeardownIfRequired = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
  ) {
    const restartRequired = yield* Ref.get(transport.runtimeRestartRequired);
    if (!restartRequired) return false;
    yield* restartAcpRuntime(threadId);
    yield* Ref.set(transport.runtimeRestartRequired, false);
    yield* Ref.set(sessionState.activeSessionId, null);
    yield* Ref.set(sessionState.activeSessionSetup, null);
    yield* Ref.set(sessionState.activeSelection, null);
    yield* Ref.set(sessionState.activeInteractionMode, null);
    // A failed prompt may have been dropped, so the fresh runtime sends T3's notes again.
    yield* Ref.set(sessionState.promptInstructionStates, new Map());
    yield* Ref.set(sessionState.promptRuntimeInstructions, new Map());
    yield* Ref.set(sessionState.compactionMarkers, new Map());
    yield* Ref.set(sessionState.completedCompactionIds, new Set());
    yield* Ref.set(transport.snapshot, emptySnapshotState());
    return true;
  });
  return {
    startAcpRuntime,
    startReplacementAcpRuntime,
    commitReplacementSession,
    restartRuntimeAfterTeardownIfRequired,
  };
}
export type AcpRuntimeLifecycle = ReturnType<typeof makeAcpRuntimeLifecycle>;
