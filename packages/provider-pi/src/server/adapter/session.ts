/** 每次打开会话都独立分配进程连接、互斥量和待处理队列。运行时切换连接后，所有调用方读取同一份状态。 */
import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import { SessionCommandPrefixAllowlist } from "@prismux/core-shared/commandPrefixAllowlist";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  buildPiRpcLaunch,
  materializePiPrismuxMcpExtension,
  resolvePiLaunchArgs,
} from "../mcpInjection.js";
import {
  makePiRpcConnection,
  piRecordString as recordString,
  type PiRpcConnection,
  type PiRpcRecord,
} from "../rpc.js";
import { PI_PROVIDER, PiProviderCapabilitiesV2, type PiServices } from "./services.js";
import { decodeSessionLine } from "./sessionTree.js";
import type {
  ActivePiTurn,
  PendingPiPrompt,
  PiPromptSend,
  PiThreadState,
  PiWake,
} from "./turnState.js";

interface PiSessionState {
  connection: PiRpcConnection;
  initialActivationPending: boolean;
  initialRequestStarted: boolean;
  sessionEntity: OrchestrationV2ProviderSession;
  currentRuntimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"];
  latestAsyncSnapshotRuns: ReadonlyArray<unknown>;
  latestTodoPlan: OrchestrationV2PlanArtifact | null;
  threadState: PiThreadState | null;
  registrationAttempted: boolean;
  registrationInProgress: boolean;
  lastNativeThreadId: string | null;
  stopRequested: boolean;
  unsolicitedActivityDetected: boolean;
  runtimeRetired: boolean;
  pendingWake: PiWake | null;
  extensionStatusReset: {
    previous: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>;
    readonly touched: Set<string>;
    readonly ready: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
  } | null;
  rollbackBarrier: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError> | null;
  pendingPromptResponsesDrained: Deferred.Deferred<
    void,
    ProviderAdapter.ProviderAdapterProtocolError
  > | null;
  closed: boolean;
  appliedModel: string | null;
  appliedThinking: string | null;
  serviceTierMayBeSet: boolean;
  interactionModeMayBePlan: boolean;
  appliedSessionName: string | null;
  lastKnownLeaf: string | null;
  leafCursorStale: boolean;
  baselineModel: { provider: string; modelId: string } | null;
  baselineThinking: string | null;
  contextWindow: number | null;
  discoveredModels: ReadonlyArray<unknown> | null;
  nextPromptId: number;
  nativeCompacting: boolean;
  rejectedHeldCount: number;
  releasedPromptTurnId: OrchestrationV2ProviderTurn["id"] | null;
}

export const makePiSession = Effect.fnUntraced(function* (
  services: PiServices,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const scope = yield* Effect.scope;
  const cwd = input.runtimePolicy.cwd ?? services.host.paths.cwd;
  const mcpSession = yield* services.mcpSessions.read(input.threadId);
  const provideCacheFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, services.fileSystem),
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: PI_PROVIDER,
            providerSessionId: input.providerSessionId,
            cause,
          }),
      ),
    );
  // Always inject the permission hook even without MCP credentials; otherwise Supervised becomes unrestricted.
  const extensionPath = yield* provideCacheFs(
    materializePiPrismuxMcpExtension(services.host.paths.providerStatusCacheDir),
  );
  const resolvedLaunchArgs = resolvePiLaunchArgs(services.options.settings.launchArgs);
  if (!resolvedLaunchArgs.ok) {
    return yield* services.protocolError(resolvedLaunchArgs.message);
  }
  // A workspace handoff restarts Pi in a new cwd, but the session header still names the old one.
  const sessionHeaderNamesCwd = Effect.fnUntraced(function* (sessionFile: string) {
    const header = yield* services.fileSystem.stream(sessionFile).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (header === undefined) return true;
    const sessionCwd = recordString(Option.getOrUndefined(decodeSessionLine(header)), "cwd");
    if (sessionCwd === undefined || sessionCwd === cwd) return true;
    const realCwd = yield* services.fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    return sessionCwd === realCwd;
  });
  // Spawning on a session from another cwd would skip the handoff fork in registerThread.
  const initialSessionPath =
    input.initialNativeThreadId !== undefined &&
    (yield* sessionHeaderNamesCwd(input.initialNativeThreadId))
      ? input.initialNativeThreadId
      : undefined;
  const startConnection = Effect.fnUntraced(function* (sessionPath?: string) {
    const connectionScope = yield* Scope.fork(scope, "sequential");
    return yield* Effect.gen(function* () {
      const launch = buildPiRpcLaunch({
        launchArgs: resolvedLaunchArgs.args,
        // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
        environment: { ...services.options.environment, PRISMUX_THREAD_ID: input.threadId },
        mcpSession,
        extensionPath,
        sessionPath,
        runtimeMode: input.runtimePolicy.runtimeMode,
      });
      const scopedLaunch = yield* services.agentScope.wrap({
        command: services.options.settings.binaryPath || "pi",
        args: launch.args,
        name: "pi",
        threadId: input.threadId,
        env: launch.env,
      });
      // Finalizers run in reverse order: reap detached work after terminating Pi.
      const scopeUnit = scopedLaunch.unit;
      const stopScope =
        scopeUnit === undefined
          ? Effect.void
          : yield* Effect.cached(services.agentScope.stop(scopeUnit));
      yield* Effect.addFinalizer(() => stopScope);
      const connection = yield* makePiRpcConnection({
        command: scopedLaunch.command,
        args: scopedLaunch.args,
        cwd,
        env: launch.env,
      });
      // Its tools carry PRISMUX_THREAD_ID, so port discovery must scan while Pi runs.
      const trackAgent = services.host.trackAgent;
      if (trackAgent !== undefined) {
        yield* Effect.acquireRelease(Effect.sync(trackAgent), (release) => Effect.sync(release));
      }
      // Detached children can keep stdout open after Pi exits.
      if (scopeUnit !== undefined) {
        yield* connection.exited.pipe(
          Effect.matchEffect({ onFailure: () => stopScope, onSuccess: () => stopScope }),
          Effect.forkIn(connectionScope),
        );
      }
      return { connection, scope: connectionScope };
    }).pipe(
      Effect.provideService(Scope.Scope, connectionScope),
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? Scope.close(connectionScope, exit) : Effect.void,
      ),
    );
  });
  const started = yield* startConnection(initialSessionPath).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner),
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: PI_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause,
        }),
    ),
  );
  const initialActivationDone = yield* Deferred.make<void>();
  const now = yield* DateTime.now;
  const events = yield* Queue.unbounded<
    ProviderAdapter.ProviderAdapterV2Event,
    ProviderAdapter.ProviderAdapterV2Error | Cause.Done
  >();
  const pendingPrompts = new Map<string, PendingPiPrompt>();
  // Custom answers waiting for their ask_user_question follow-up input, keyed by title prefix.
  // FIFO per prefix: the extension asks each follow-up right after its own select is answered.
  const customAnswerFollowUps = new Map<string, string[]>();
  const sessionApprovals = new Set<string>();
  const sessionCommandPrefixes = new SessionCommandPrefixAllowlist();
  // Async pi-subagents runs launched in this session, by async id, until they settle.
  const piAsyncRuns = new Map<
    string,
    {
      readonly turn: ActivePiTurn;
      readonly toolCallId: string;
      readonly emitted: Map<string, string>;
    }
  >();
  const todoPlansByTurn = new Map<
    string,
    {
      readonly id: OrchestrationV2PlanArtifact["id"];
      readonly nativeItemId: string;
      readonly startedAt: DateTime.Utc;
    }
  >();
  // Pi can settle immediately after dialog response; serialize so terminal cannot overtake request resolution.
  const sessionEventPermit = yield* Semaphore.make(1);
  const outOfTurnExtensionErrors: Array<PiRpcRecord> = [];
  const modelContextWindows = new Map<string, number>();
  const pendingPromptResponses: Array<PiPromptSend & { readonly id: string }> = [];
  const pendingCompactResponses: Array<{
    readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
    readonly kind: "turn_start" | "steer";
  }> = [];
  const heldPrompts: Array<PiPromptSend> = [];

  const mutable: PiSessionState = {
    connection: started.connection,
    initialActivationPending: initialSessionPath !== undefined,
    initialRequestStarted: false,
    sessionEntity: {
      id: input.providerSessionId,
      driver: PI_PROVIDER,
      providerInstanceId: services.options.instanceId,
      status: "ready",
      cwd,
      model: input.modelSelection.model,
      capabilities: PiProviderCapabilitiesV2,
      extensionStatuses: [],
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    currentRuntimeMode: input.runtimePolicy.runtimeMode,
    // The launch snapshot arrives before the tool result that names its run.
    latestAsyncSnapshotRuns: [],
    latestTodoPlan: null,
    threadState: null,
    registrationAttempted: initialSessionPath !== undefined,
    registrationInProgress: false,
    lastNativeThreadId: initialSessionPath ?? null,
    stopRequested: false,
    unsolicitedActivityDetected: false,
    // Turn failures can leave Pi alive; pump termination retires the runtime.
    runtimeRetired: false,
    pendingWake: null,
    extensionStatusReset: null,
    rollbackBarrier: null,
    pendingPromptResponsesDrained: null,
    closed: false,
    appliedModel: null,
    appliedThinking: null,
    // Pi reloads extensions (resetting the tier) on paths the adapter cannot see, so a chosen tier
    // is resent every turn; Standard sends a clear only when an earlier tier may still be set.
    serviceTierMayBeSet: false,
    interactionModeMayBePlan: false,
    appliedSessionName: null,
    lastKnownLeaf: null,
    // Failed get_entries leaves an untrustworthy turn boundary; re-sync the cursor on next capture.
    leafCursorStale: false,
    // Pi has no unset commands; capture initial defaults so Pi default can replay them.
    baselineModel: null,
    baselineThinking: null,
    contextWindow: null,
    discoveredModels: null,
    nextPromptId: 0,
    // Pi rejects every prompt while it compacts, including compaction an
    // extension starts after the turn settled. Hold prompts until it ends.
    nativeCompacting: false,
    // Prompts sent before the pump observed compaction_start are rejected
    // after it; they precede every prompt held since.
    rejectedHeldCount: 0,
    // A just-released prompt has not started its run yet, so a settle probe
    // racing it would see Pi idle. Its ack re-arms the probe instead.
    releasedPromptTurnId: null,
  };
  return {
    ...mutable,
    instanceId: services.options.instanceId,
    input,
    scope,
    cwd,
    resolvedLaunchArgs,
    sessionHeaderNamesCwd,
    startConnection,
    started,
    initialActivationDone,
    events,
    pendingPrompts,
    customAnswerFollowUps,
    sessionApprovals,
    sessionCommandPrefixes,
    piAsyncRuns,
    todoPlansByTurn,
    sessionEventPermit,
    outOfTurnExtensionErrors,
    modelContextWindows,
    pendingPromptResponses,
    pendingCompactResponses,
    heldPrompts,
  };
});
export type PiSession = Effect.Success<ReturnType<typeof makePiSession>>;
