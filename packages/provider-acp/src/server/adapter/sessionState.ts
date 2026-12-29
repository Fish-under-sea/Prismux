/** 只在打开会话时分配状态。每次激活原生会话都按协商结果刷新能力。 */
import type {
  ModelSelection,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
  ProviderInteractionMode,
  ProviderRequestKind,
  ThreadTokenUsageSnapshot,
} from "@prismux/core-contracts";
import { SessionCommandPrefixAllowlist } from "@prismux/core-shared/commandPrefixAllowlist";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import type * as EffectAcpErrors from "@prismux/effect-acp/errors";
import type { PrismuxAcpInstructionState } from "@prismux/provider-core/server/orchestrationInstructions";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as AcpSessionRuntime from "../AcpSessionRuntime.js";
import { makeAcpClientPolicyGrants } from "../clientPolicy.js";
import type { AcpToolCallState } from "../runtimeModel.js";
import { readNegotiatedFlag } from "./capabilities.js";
import type { AcpSessionContext } from "./identities.js";
import type { AcpServices } from "./services.js";
import type {
  AcpNativeBuildConfiguration,
  ActiveAcpTurn,
  AcpNativeChildSession,
} from "./turnState.js";

export const makeAcpSessionState = Effect.fnUntraced(function* (
  services: AcpServices,
  sessionContext: AcpSessionContext,
) {
  // Client terminals run with server privileges; apply turn policy and prior user approvals.
  const clientPolicyGrants = makeAcpClientPolicyGrants();
  // Per-session standing approval memory for `acceptForSession`, ensuring subsequent tool
  // permission requests of the same kind within this session auto-approve reliably even if
  // the upstream ACP agent does not cache `allow_always` across tool calls or only offers `allow_once`.
  const sessionApprovedRequestKindsBySessionId = new Map<string, Set<ProviderRequestKind>>();
  const sessionCommandPrefixes = new SessionCommandPrefixAllowlist();
  const hasSessionApprovedRequestKind = (
    sessionId: string,
    requestKind: ProviderRequestKind,
  ): boolean => sessionApprovedRequestKindsBySessionId.get(sessionId)?.has(requestKind) === true;
  const recordSessionApprovedRequestKind = (
    sessionId: string,
    requestKind: ProviderRequestKind,
  ): void => {
    let kinds = sessionApprovedRequestKindsBySessionId.get(sessionId);
    if (kinds === undefined) {
      kinds = new Set<ProviderRequestKind>();
      sessionApprovedRequestKindsBySessionId.set(sessionId, kinds);
    }
    kinds.add(requestKind);
  };
  let latestRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy =
    sessionContext.input.runtimePolicy;
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const activeTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
  // Keyed by the agent's steer id; an injection can arrive before its send returns.
  const steerInjections = new Map<string, Deferred.Deferred<void>>();
  const steerInjection = (steerId: string) => {
    const existing = steerInjections.get(steerId);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<void>();
    steerInjections.set(steerId, created);
    return created;
  };
  let pendingStopCloseTurn: ActiveAcpTurn | null = null;
  let followsAgentWorkState = false;
  let postSettleContinuationEnabled = false;
  let defersFinalizeForBackgroundWork = false;
  let agentWork: Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "state_update" }> | null =
    null;
  // The root's last reportForegroundWork state; undefined until the agent reports one.
  let rootForegroundWork: "running" | "idle" | undefined;
  const agentRequests = new Set<object>();
  const nativeChildren = new Map<string, AcpNativeChildSession>();
  const extractSubagentUpdate = (tool: AcpToolCallState) =>
    services.flavor.extractSubagentSessionEvent !== undefined && !followsAgentWorkState
      ? undefined
      : services.flavor.extractSubagentUpdate?.(tool);
  let turnAttached = yield* Deferred.make<boolean>();
  const activeSessionId = yield* Ref.make<string | null>(null);
  // session/load replays history before activeSessionId names the loaded session.
  const loadingSessionId = yield* Ref.make<string | null>(null);
  const contextUsageBySessionId = yield* Ref.make(new Map<string, ThreadTokenUsageSnapshot>());
  const nativeMetadataBySessionId = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
  );
  const providerThreadByNativeSessionId = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThread>(),
  );
  const nativeBuildConfigurationBySessionId = new Map<string, AcpNativeBuildConfiguration>();
  const plansBySessionId = new Map<string, ActiveAcpTurn["plans"]>();
  const initialSessionActivationFailure = yield* Ref.make<{
    readonly sessionId: string;
    readonly error: EffectAcpErrors.AcpError;
  } | null>(null);
  const activeSessionSetup = yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>(
    null,
  );
  const setActiveSessionSetup = Effect.fnUntraced(function* (
    setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) {
    followsAgentWorkState =
      services.flavor.followAgentWorkState === true &&
      services.continuationRequests !== undefined &&
      setup.initializeResult.protocolVersion === 2;
    postSettleContinuationEnabled =
      services.continuationRequests !== undefined &&
      readNegotiatedFlag(services.flavor.enablePostSettleContinuation, setup.initializeResult);
    defersFinalizeForBackgroundWork = readNegotiatedFlag(
      services.flavor.deferFinalizeForBackgroundWork,
      setup.initializeResult,
    );
    agentWork = null;
    rootForegroundWork = undefined;
    agentRequests.clear();
    nativeChildren.clear();
    yield* Ref.set(activeSessionSetup, setup);
  });
  const activeSelection = yield* Ref.make<ModelSelection | null>(null);
  const activeInteractionMode = yield* Ref.make<ProviderInteractionMode | null>(null);
  // Mode values configureSession left the agent in; a later difference is the agent's own change.
  const configuredModes = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const configuredRuntimeMode = yield* Ref.make<
    ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"] | null
  >(null);
  const promptInstructionStates = yield* Ref.make(new Map<string, PrismuxAcpInstructionState>());
  const promptRuntimeInstructions = yield* Ref.make(new Map<string, string>());
  // Unique markers keep delayed prompt completions from clearing later compactions.
  const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
  // ACP may patch a completed compaction again; each compaction id marks its session once.
  const completedCompactionIds = yield* Ref.make(new Set<string>());
  // The next prompt in a compacted session resends T3's instructions and runtime notes.
  // Only root sessions get prompts, so a marker on a child session is never read.
  const markSessionCompacted = Effect.fn("AcpAdapterV2.markSessionCompacted")(function* (
    sessionId: string,
    compactionId?: string,
  ) {
    if (compactionId !== undefined) {
      const key = `${sessionId}\u0000${compactionId}`;
      const alreadyMarked = yield* Ref.modify(
        completedCompactionIds,
        (current): [boolean, Set<string>] =>
          current.has(key) ? [true, current] : [false, new Set(current).add(key)],
      );
      if (alreadyMarked) return;
    }
    yield* Ref.update(compactionMarkers, (current) => new Map(current).set(sessionId, Symbol()));
  });
  const advertisedCommandNames = yield* SubscriptionRef.make(
    new Map<string, ReadonlySet<string>>(),
  );
  const compactsContext =
    services.flavor.supportsCompaction === true ||
    services.flavor.compactSession !== undefined ||
    services.flavor.compactViaAdvertisedCommand === true;

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Queue.offer(events, event).pipe(Effect.asVoid);
  return {
    clientPolicyGrants,
    sessionCommandPrefixes,
    hasSessionApprovedRequestKind,
    recordSessionApprovedRequestKind,
    get latestRuntimePolicy() {
      return latestRuntimePolicy;
    },
    set latestRuntimePolicy(value) {
      latestRuntimePolicy = value;
    },
    events,
    activeTurn,
    steerInjections,
    steerInjection,
    get pendingStopCloseTurn() {
      return pendingStopCloseTurn;
    },
    set pendingStopCloseTurn(value) {
      pendingStopCloseTurn = value;
    },
    get followsAgentWorkState() {
      return followsAgentWorkState;
    },
    get postSettleContinuationEnabled() {
      return postSettleContinuationEnabled;
    },
    get defersFinalizeForBackgroundWork() {
      return defersFinalizeForBackgroundWork;
    },
    get agentWork() {
      return agentWork;
    },
    set agentWork(value) {
      agentWork = value;
    },
    get rootForegroundWork() {
      return rootForegroundWork;
    },
    set rootForegroundWork(value) {
      rootForegroundWork = value;
    },
    agentRequests,
    nativeChildren,
    extractSubagentUpdate,
    get turnAttached() {
      return turnAttached;
    },
    set turnAttached(value) {
      turnAttached = value;
    },
    activeSessionId,
    loadingSessionId,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    providerThreadByNativeSessionId,
    nativeBuildConfigurationBySessionId,
    plansBySessionId,
    initialSessionActivationFailure,
    activeSessionSetup,
    setActiveSessionSetup,
    activeSelection,
    activeInteractionMode,
    configuredModes,
    configuredRuntimeMode,
    promptInstructionStates,
    promptRuntimeInstructions,
    compactionMarkers,
    completedCompactionIds,
    markSessionCompacted,
    advertisedCommandNames,
    compactsContext,
    emitProviderEvent,
  };
});
export type AcpSessionState = Effect.Success<ReturnType<typeof makeAcpSessionState>>;
