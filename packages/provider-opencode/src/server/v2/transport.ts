/** 会话共享连接与投影索引。重连时替换客户端，后续请求始终读取本次会话的活动连接。 */
import type * as Shell from "@opencode/schema/shell";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ModelSelection,
  type RunId,
  type RuntimeRequestId,
} from "@prismux/core-contracts";
import { SessionCommandPrefixAllowlist } from "@prismux/core-shared/commandPrefixAllowlist";
import * as KeyedLock from "@prismux/core-shared/KeyedLock";
import { compareSemverVersions } from "@prismux/core-shared/semver";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { type NativeGoal, decodeGoal, stringField, modelRef } from "./eventModel.js";
import type * as OpenCode2Server from "./OpenCode2Server.js";
import { OpenCode2ProviderCapabilities, type OpenCode2Services } from "./services.js";
import type {
  EventOf,
  ActiveTurn,
  SubagentCall,
  Wake,
  ThreadState,
  PendingRequest,
} from "./sessionModel.js";

export const makeOpenCode2Transport = Effect.fnUntraced(function* (
  services: OpenCode2Services,
  input: Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0],
  initial: {
    readonly connection: OpenCode2Server.OpenCode2Connection;
    readonly scope: Scope.Closeable;
  },
) {
  let connection = initial.connection;
  const supportsNativeGoals = () => compareSemverVersions(connection.version, "2.2.5") >= 0;
  services.nativeGoalSupport = supportsNativeGoals();
  const goalHoldsTurn = (state: ThreadState) =>
    supportsNativeGoals() &&
    (state.goalRefreshing || (state.goalFresh && state.providerThread.goal?.status === "active"));
  let client = connection.client;
  const sessionScope = yield* Effect.scope;
  // Project config changes model limits; key by directory because this runtime serves all instance threads.
  const contextWindows = new Map<string, Map<string, number>>();
  const modelVariants = new Map<string, Map<string, ReadonlySet<string>>>();
  const directoryOf = (cwd: string | null | undefined) => cwd ?? services.host.paths.cwd;
  const windowOf = (cwd: string | null | undefined, model: string) =>
    contextWindows.get(directoryOf(cwd))?.get(model);
  const listedModelRef = (selection: ModelSelection, cwd: string | null | undefined) =>
    modelRef(selection, modelVariants.get(directoryOf(cwd))?.get(selection.model));
  const now = yield* DateTime.now;
  let session: OrchestrationV2ProviderSession = {
    id: input.providerSessionId,
    driver: services.driver,
    providerInstanceId: services.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? services.host.paths.cwd,
    model: input.modelSelection.model,
    capabilities: {
      ...OpenCode2ProviderCapabilities,
      turns: {
        ...OpenCode2ProviderCapabilities.turns,
        supportsNativeGoals: supportsNativeGoals(),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
  const threads = new Map<string, ThreadState>();
  const sessionCommandPrefixes = new SessionCommandPrefixAllowlist();
  const childOwners = new Map<string, ThreadState>();
  const announced = new Map<string, EventOf<"session.created">["data"]>();
  const strays = new Map<string, ThreadState>();
  const busy = new Set<string>();
  const pending = new Map<RuntimeRequestId, PendingRequest>();
  const lock = yield* Semaphore.make(1);
  const clearing = new Map<string, Deferred.Deferred<void>>();
  const stagedReverts = new Set<string>();
  const sessionGates = yield* KeyedLock.make<string>();
  const exclusive =
    (providerThread: OrchestrationV2ProviderThread) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      if (sessionId == null) return effect;
      return sessionGates.withLock(sessionId, effect);
    };
  const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Queue.offer(events, event).pipe(Effect.asVoid);
  const ownerOf = (sessionId: string) => childOwners.get(sessionId) ?? threads.get(sessionId);
  const markUnsettled = (state: ThreadState) => {
    state.unsettled = true;
    state.unsettledStarted = busy.has(state.sessionId);
  };

  const newThreadState = (
    sessionId: string,
    providerThread: OrchestrationV2ProviderThread,
    directory: string,
    subagent: ThreadState["subagent"],
  ): ThreadState => ({
    sessionId,
    providerThread,
    imageJobs: new Map(),
    goalRevision: 0,
    goalFresh: false,
    goalRefreshing: false,
    providerTurns: new Map(),
    active: undefined,
    model: undefined,
    unsettled: false,
    unsettledStarted: false,
    starts: 0,
    directory,
    agent: "build",
    title: undefined,
    rules: undefined,
    policy: input.runtimePolicy,
    grants: [],
    calls: new Map(),
    subagent,
    wakes: [],
    reports: new Map(),
    stoppedChildren: new Set(),
    strandedSteers: new Set(),
    externalPrompts: new Map(),
    mcp: undefined,
    instructions: undefined,
  });

  const rootOf = (state: ThreadState): ThreadState => {
    let current = state;
    while (current.subagent !== undefined) current = current.subagent.call.state;
    return current;
  };

  const sessionsOf = (thread: ThreadState): ReadonlyArray<ThreadState> => [
    thread,
    ...[...threads.values()].filter((state) => {
      for (let above = state.subagent?.call.state; above; above = above.subagent?.call.state) {
        if (above === thread) return true;
      }
      return false;
    }),
  ];

  const runningCalls = (thread: ThreadState): ReadonlyArray<SubagentCall> =>
    sessionsOf(thread).flatMap((state) => [...state.calls.values()]);

  /**
   * The calls a subagent session answers for: the one that launched it and
   * the ones that joined it while it ran.
   */
  const callsAttachedTo = (child: ThreadState): ReadonlyArray<SubagentCall> => {
    const parent = child.subagent?.call.state;
    if (parent === undefined) return [];
    return [...parent.calls.values()].filter((candidate) => candidate.child === child);
  };

  const callsAbove = (sessionId: string) => {
    const calls: Array<SubagentCall> = [];
    let current = threads.get(sessionId);
    while (current?.subagent !== undefined) {
      calls.push(current.subagent.call);
      current = current.subagent.call.state;
    }
    return calls;
  };

  const requestTurn = (sessionId: string) => {
    const state = ownerOf(sessionId);
    if (state === undefined) return undefined;
    const background = callsAbove(sessionId).findLast((call) => call.background);
    if (background !== undefined) {
      return isOrchestrationV2WorkActive(background.status)
        ? { state, turn: background.turn }
        : undefined;
    }
    return state.active === undefined ? undefined : { state, turn: state.active };
  };

  const shellInfo = new Map<string, Shell.Info>();
  const shells = new Map<
    string,
    {
      state: ThreadState;
      turn?: ActiveTurn;
      toolId?: string;
      tool?: { name: string; input: Record<string, unknown> };
      command: string;
      running: boolean;
      awaited?: boolean;
      stopping?: boolean;
      output: string;
      cursor: number;
      startedAt?: DateTime.Utc;
      recoveredRunId?: RunId | null;
      published?: boolean;
    }
  >();

  // A held wake routes its shell launches only when T3 starts its run, so marks wait on the wake.
  const heldLaunch = (state: ThreadState, taskId: string) =>
    sessionsOf(state)
      .flatMap((session) => session.wakes)
      .find((wake) =>
        wake.events.some(
          (event) =>
            event.type === "session.tool.success" &&
            stringField(event.data.metadata, "shellID") === taskId &&
            event.data.metadata?.["exit"] === undefined &&
            event.data.metadata?.["signal"] === undefined &&
            event.data.metadata?.["timeout"] !== true,
        ),
      );
  const wakeLaunchingShell = (state: ThreadState, taskId: string) => {
    const wake = heldLaunch(state, taskId);
    return wake === undefined ||
      wake.ended.has(taskId) ||
      (shellInfo.get(taskId)?.status ?? "running") !== "running" ||
      // An end report held with the launch replays after it.
      wake.events.some(
        (event) =>
          event.type === "session.inbox.enqueued" &&
          event.data.item.type === "synthetic" &&
          stringField(event.data.item.payload.metadata, "source") === "shell" &&
          stringField(event.data.item.payload.metadata, "shellID") === taskId,
      )
      ? undefined
      : wake;
  };
  let replaying: Wake | undefined;

  const owesWork = (state: ThreadState) =>
    [...shells.values()].some((shell) => shell.state === state && shell.running) ||
    [...state.imageJobs.values()].some((job) => job.status === "running") ||
    state.wakes.length > 0 ||
    state.reports.size > 0 ||
    (state.subagent !== undefined && busy.has(state.sessionId)) ||
    [...state.calls.values()].some((call) => call.background);

  const hasBackground = (thread: ThreadState) => sessionsOf(thread).some(owesWork);

  const emitProviderThread = Effect.fnUntraced(function* (state: ThreadState) {
    const pendingBackgroundWork = hasBackground(state);
    state.publishedBackgroundWork = pendingBackgroundWork;
    yield* emit({
      type: "provider_thread.updated",
      driver: services.driver,
      providerThread: state.providerThread,
      pendingBackgroundWork,
      ...(state.sessionScopedBackground === true ? { sessionScoped: true } : {}),
    });
  });

  // Goal changes share the event stream, so do not create a span per notification.
  const updateGoal = Effect.fnUntraced(function* (
    state: ThreadState,
    goal: typeof NativeGoal.Type,
  ) {
    state.goalRevision += 1;
    state.goalFresh = true;
    state.goalRefreshing = false;
    state.providerThread = {
      ...state.providerThread,
      goal:
        goal === null
          ? null
          : {
              objective: goal.objective,
              status: goal.status,
              checks: goal.rounds,
              ...(goal.reason === undefined ? {} : { lastCheck: goal.reason }),
            },
      updatedAt: yield* DateTime.now,
    };
    yield* emitProviderThread(state);
  });

  const readGoal = Effect.fn("OpenCode2Adapter.readGoal")(function* (state: ThreadState) {
    const revision = state.goalRevision;
    const result = yield* client.rpc.call({
      rpcID: "opencode.goal",
      method: "get",
      location: { directory: state.directory },
      input: { sessionID: state.sessionId },
    });
    const goal = yield* decodeGoal(result.output);
    return yield* lock.withPermit(
      Effect.gen(function* () {
        if (state.goalRevision !== revision) return false;
        yield* updateGoal(state, goal);
        return true;
      }),
    );
  });

  const setSessionStatus =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      status: OrchestrationV2ProviderSession["status"],
      lastError: string | null,
    ) {
      // The session is shared by every thread on this instance and is persisted
      // once per attached thread, so a repeat of the same state is not worth a write.
      if (session.status === status && session.lastError === lastError) return;
      session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
      yield* emit({
        type: "provider_session.updated",
        driver: services.driver,
        providerSession: session,
      });
    });
  return {
    input,
    initial,
    get connection() {
      return connection;
    },
    set connection(value) {
      connection = value;
    },
    supportsNativeGoals,
    goalHoldsTurn,
    get client() {
      return client;
    },
    set client(value) {
      client = value;
    },
    sessionScope,
    contextWindows,
    modelVariants,
    directoryOf,
    windowOf,
    listedModelRef,
    get session() {
      return session;
    },
    set session(value) {
      session = value;
    },
    events,
    threads,
    sessionCommandPrefixes,
    childOwners,
    announced,
    strays,
    busy,
    pending,
    lock,
    clearing,
    stagedReverts,
    exclusive,
    emit,
    ownerOf,
    markUnsettled,
    newThreadState,
    rootOf,
    sessionsOf,
    runningCalls,
    callsAttachedTo,
    callsAbove,
    requestTurn,
    shellInfo,
    shells,
    heldLaunch,
    wakeLaunchingShell,
    get replaying() {
      return replaying;
    },
    set replaying(value) {
      replaying = value;
    },
    owesWork,
    hasBackground,
    emitProviderThread,
    updateGoal,
    readGoal,
    setSessionStatus,
  };
});
export type OpenCode2Transport = Effect.Success<ReturnType<typeof makeOpenCode2Transport>>;
