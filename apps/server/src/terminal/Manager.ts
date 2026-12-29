// @effect-diagnostics-next-line nodeBuiltinImport:off -- managerId is generated synchronously during manager creation.
import * as NodeCrypto from "node:crypto";

import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  ProviderInstanceId,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProviderEnvironmentError,
  TerminalProviderInstanceNotFoundError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
  type ResourceMonitorProcessTableEntry,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalClearInput,
  type TerminalCloseInput,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type TerminalObserveInput,
  type TerminalOpenInput,
  type TerminalResizeInput,
  type TerminalSessionSnapshot,
  type TerminalWriteInput,
} from "@prismux/core-contracts";
import { AgentScope } from "@prismux/core-shared/AgentScope";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as KeyedLock from "@prismux/core-shared/KeyedLock";
import * as PtyAdapter from "@prismux/core-shared/PtyAdapter";
import { SpawnExecutableResolution } from "@prismux/core-shared/shell";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";
import { increment, terminalSessionsTotal } from "../observability/Metrics.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import {
  BoundedTerminalHistory,
  DEFAULT_HISTORY_BYTE_LIMIT,
  DEFAULT_HISTORY_LINE_LIMIT,
  makeTerminalHistoryStore,
  neutralizeInheritedHistory,
  toSessionKey,
} from "./TerminalHistoryStore.ts";
import {
  DEFAULT_PROCESS_KILL_GRACE_MS,
  makeKillEscalationManager,
  resumePtyProcess,
} from "./TerminalProcessKill.ts";
import {
  advanceEventSequence,
  cleanupProcessHandles,
  clearSessionQueuedOutput,
  createInitialSessionState,
  dequeueSessionProcessEvent,
  detachSessionProcess,
  enqueueSessionProcessEvent,
  isSessionLiveForPid,
  resetSessionQueue,
  resizePtyProcess,
  snapshot,
  terminalActivityMark,
  terminalWireLabel,
  type TerminalManagerState,
  type TerminalSessionState,
  type TerminalStartInput,
} from "./TerminalSessionState.ts";
import {
  appendManagedBinaryDirectoriesToEnv,
  createTerminalSpawnEnv,
  defaultShellResolver,
  normalizedRuntimeEnv,
  resolveProviderInstanceTerminalEnvironment,
  resolveShellCandidates,
  trySpawnShell,
  type ShellCandidate,
} from "./TerminalShellEnv.ts";
import { makeTerminalStreamBroker } from "./TerminalStreamBroker.ts";
import {
  CLOSE_IDLE_QUERY_TIMEOUT,
  DEFAULT_SUBPROCESS_POLL_INTERVAL_MS,
  makeSubprocessInspectorFactory,
  startSubprocessPollingLoop,
  TerminalSubprocessCheckError,
  type TerminalSubprocessInspector,
} from "./TerminalSubprocessMonitor.ts";
import { makeTerminalViewerRegistry } from "./TerminalViewerRegistry.ts";

export {
  BoundedTerminalHistory,
  resolveProviderInstanceTerminalEnvironment,
  TerminalCwdError,
  TerminalCwdNotDirectoryError,
  TerminalCwdNotFoundError,
  TerminalCwdStatError,
  TerminalError,
  TerminalHistoryError,
  TerminalNotRunningError,
  TerminalProviderEnvironmentError,
  TerminalProviderInstanceNotFoundError,
  TerminalResizeError,
  TerminalSessionLookupError,
  TerminalWriteError,
};
export type { ShellCandidate };

export const DEFAULT_MAX_CLOSED_SESSION_KEYS = 512;

const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 24;
const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
const DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_LOW_WATER_BYTES = 512 * 1024;
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export class TerminalCwdRecovery extends Context.Reference<
  (error: TerminalCwdNotFoundError) => Effect.Effect<void, TerminalCwdNotFoundError>
>("prismux/terminal/TerminalCwdRecovery", { defaultValue: () => (error) => Effect.fail(error) }) {}

export class TerminalManager extends Context.Service<
  TerminalManager,
  {
    readonly open: (
      input: TerminalOpenInput,
    ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

    readonly getShell: (input: TerminalObserveInput) => Effect.Effect<string, TerminalError>;

    /**
     * Attached viewers share one PTY sized to the smallest of them, so a narrow client
     * still sees the whole TUI. Streams and resizes with the same `viewerId` (one client
     * connection) count as one viewer; streams without one are each their own viewer.
     */
    readonly attachStream: (
      input: TerminalAttachInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
      viewerId?: string,
    ) => Effect.Effect<() => void, TerminalError>;

    /**
     * The `terminal.attach` RPC stream. Overflow recovery swaps the inner subscription, so
     * `viewerId` and the size it reported stay attached until the whole stream ends.
     */
    readonly attachOutputStream: (
      input: TerminalAttachInput,
      viewerId: string,
    ) => Stream.Stream<TerminalAttachStreamEvent, TerminalError>;

    readonly observeStream: (
      input: TerminalObserveInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) => Effect.Effect<() => void, TerminalError>;

    readonly resyncStream: (
      input: TerminalObserveInput,
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) => Effect.Effect<() => void, TerminalError>;

    /**
     * Attached viewers share one reply owner per PTY until it detaches. Marked replies
     * from other or detached viewer IDs are dropped; identity-free writes do not claim ownership.
     */
    readonly write: (
      input: TerminalWriteInput,
      viewerId?: string,
    ) => Effect.Effect<void, TerminalError>;

    readonly resize: (
      input: TerminalResizeInput,
      viewerId?: string,
    ) => Effect.Effect<void, TerminalError>;

    readonly clear: (input: TerminalClearInput) => Effect.Effect<void, TerminalError>;

    /** Omit terminalId to close all sessions for the thread. */
    readonly close: (input: TerminalCloseInput) => Effect.Effect<void, TerminalError>;

    readonly closeOnSettle: (input: { readonly threadId: string }) => Effect.Effect<void>;

    readonly closeIdle: (input: {
      readonly threadId: string;
      readonly terminalId?: string;
    }) => Effect.Effect<void>;

    readonly hasActiveSubprocess: (input: { readonly threadId: string }) => Effect.Effect<boolean>;

    readonly subscribe: (
      listener: (event: TerminalEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) => Effect.Effect<() => void>;

    readonly subscribeMetadata: (
      listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
  }
>()("@prismux/server/terminal/Manager/TerminalManager") {}

interface TerminalManagerOptions {
  logsDir: string;
  historyLineLimit?: number;
  historyByteLimit?: number;
  ptyAdapter: PtyAdapter.PtyAdapter["Service"];
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
  subprocessInspector?: TerminalSubprocessInspector;
  processTable?: Effect.Effect<
    ReadonlyArray<ResourceMonitorProcessTableEntry>,
    TerminalSubprocessCheckError
  >;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  maxClosedSessionKeys?: number;
  backpressureHighWaterBytes?: number;
  backpressureLowWaterBytes?: number;
  registerTerminalProcesses?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
  unregisterTerminal?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<void>;
  resolveProviderInstanceEnvironment?: (
    providerInstanceId: string,
    env: Record<string, string> | undefined,
  ) => Effect.Effect<
    Record<string, string>,
    TerminalProviderInstanceNotFoundError | TerminalProviderEnvironmentError
  >;
}

/** @public */
export const make = Effect.fn("TerminalManager.make")(function* (
  deriveConfigMap: typeof deriveProviderInstanceConfigMap,
) {
  const { terminalLogsDir, providerStatusCacheDir, baseDir } = yield* ServerConfig.ServerConfig;
  const ptyAdapter = yield* PtyAdapter.PtyAdapter;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const resolveProviderInstanceEnvironment = Effect.fn(
    "terminal.resolveProviderInstanceEnvironment",
  )((rawProviderInstanceId: string, env: Record<string, string> | undefined) =>
    resolveProviderInstanceTerminalEnvironment({
      deriveProviderInstanceConfigMap: deriveConfigMap,
      serverSettings,
      path,
      rawProviderInstanceId,
      env,
    }),
  );
  return yield* makeWithOptions({
    logsDir: terminalLogsDir,
    ptyAdapter,
    processTable: nativeTelemetry.processTable.pipe(
      Effect.mapError(
        (cause) => new TerminalSubprocessCheckError({ cause, command: "resource-monitor" }),
      ),
    ),
    managedBinaryCacheDir: providerStatusCacheDir,
    managedBinaryToolsDir: path.join(baseDir, "tools"),
    registerTerminalProcesses: portDiscovery.registerTerminalProcesses,
    unregisterTerminal: portDiscovery.unregisterTerminal,
    resolveProviderInstanceEnvironment,
  });
});

export const makeWithOptions = Effect.fn("TerminalManager.makeWithOptions")(function* (
  options: TerminalManagerOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const logsDir = options.logsDir;
  const historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
  const historyByteLimit = options.historyByteLimit ?? DEFAULT_HISTORY_BYTE_LIMIT;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const agentScope = yield* AgentScope;
  const resolveExecutable = yield* SpawnExecutableResolution;
  // Inherit the full environment minus createTerminalSpawnEnv's blocklist; allowlists silently drop user tooling variables.
  const baseEnv = options.env ?? process.env;
  const shellResolver = options.shellResolver ?? (() => defaultShellResolver(platform, baseEnv));
  const subprocessPollIntervalMs =
    options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
  const processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
  const maxRetainedInactiveSessions =
    options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
  const maxClosedSessionKeys = Math.max(
    1,
    Math.floor(options.maxClosedSessionKeys ?? DEFAULT_MAX_CLOSED_SESSION_KEYS),
  );
  const backpressureHighWaterBytes =
    options.backpressureHighWaterBytes ?? DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES;
  const backpressureLowWaterBytes = Math.min(
    options.backpressureLowWaterBytes ?? DEFAULT_BACKPRESSURE_LOW_WATER_BYTES,
    backpressureHighWaterBytes,
  );
  const registerTerminalProcesses = options.registerTerminalProcesses ?? (() => Effect.void);
  const unregisterTerminal = options.unregisterTerminal ?? (() => Effect.void);

  yield* fileSystem.makeDirectory(logsDir, { recursive: true }).pipe(Effect.orDie);

  const managerId = NodeCrypto.randomUUID();
  const managerStateRef = yield* SynchronizedRef.make<TerminalManagerState>({
    sessions: new Map(),
    killFibers: new Map(),
  });
  // Keep bounded close markers in memory so unknown IDs recover after a server restart
  // without allowing closedSessionKeys to grow indefinitely over long uptime.
  const closedSessionKeys = new Set<string>();
  const rememberClosedSessionKey = (key: string) => {
    closedSessionKeys.delete(key);
    closedSessionKeys.add(key);
    while (closedSessionKeys.size > maxClosedSessionKeys) {
      const oldestKey = closedSessionKeys.values().next().value;
      if (oldestKey === undefined) break;
      closedSessionKeys.delete(oldestKey);
    }
  };
  const threadLocks = yield* KeyedLock.make<string>();
  const workerScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));

  const readManagerState = SynchronizedRef.get(managerStateRef);
  const modifyManagerState = <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => SynchronizedRef.modify(managerStateRef, f);
  const withThreadLock = <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => threadLocks.withLock(threadId, effect);

  const viewers = makeTerminalViewerRegistry();
  const historyStore = yield* makeTerminalHistoryStore({
    logsDir,
    historyLineLimit,
    historyByteLimit,
    workerScope,
  });
  const killEscalation = makeKillEscalationManager({
    platform,
    processKillGraceMs,
    workerScope,
    takeKillFiber: (process) =>
      modifyManagerState<Option.Option<Fiber.Fiber<void, never>>>((state) => {
        const existing = Option.fromNullishOr(state.killFibers.get(process));
        if (Option.isNone(existing)) return [Option.none(), state] as const;
        const killFibers = new Map(state.killFibers);
        killFibers.delete(process);
        return [existing, { ...state, killFibers }] as const;
      }),
    setKillFiber: (process, fiber) =>
      modifyManagerState((state) => {
        // Children may finalize before registration; check inside the synchronized update to avoid retaining finished fibers.
        if (fiber.pollUnsafe() !== undefined) return [undefined, state] as const;
        const killFibers = new Map(state.killFibers);
        killFibers.set(process, fiber);
        return [undefined, { ...state, killFibers }] as const;
      }),
    removeKillFiber: (process) =>
      modifyManagerState((state) => {
        if (!state.killFibers.has(process)) return [undefined, state] as const;
        const killFibers = new Map(state.killFibers);
        killFibers.delete(process);
        return [undefined, { ...state, killFibers }] as const;
      }),
  });
  const acquireSubprocessInspector = yield* makeSubprocessInspectorFactory({
    platform,
    subprocessInspector: options.subprocessInspector,
    processTable: options.processTable,
    foregroundProcessGroup: options.foregroundProcessGroup,
  });

  const resolveLaunchInputEnvironment = Effect.fn("terminal.resolveLaunchInputEnvironment")(
    function* <Input extends TerminalOpenInput | TerminalAttachInput>(
      input: Input,
    ): Effect.fn.Return<
      Input,
      TerminalProviderInstanceNotFoundError | TerminalProviderEnvironmentError
    > {
      if (input.providerInstanceId === undefined) return input;
      const resolver = options.resolveProviderInstanceEnvironment;
      if (resolver === undefined) {
        return yield* new TerminalProviderInstanceNotFoundError({
          providerInstanceId: ProviderInstanceId.make(input.providerInstanceId),
        });
      }
      const env = yield* resolver(input.providerInstanceId, input.env);
      return { ...input, env };
    },
  );

  const assertValidCwd = Effect.fn("terminal.assertValidCwd")(function* (cwd: string) {
    const stat = fileSystem.stat(cwd).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? new TerminalCwdNotFoundError({ cwd })
            : new TerminalCwdStatError({ cwd, cause }),
      }),
    );
    const stats = yield* stat.pipe(
      Effect.catchTags({
        TerminalCwdNotFoundError: (error) =>
          Effect.flatMap(TerminalCwdRecovery, (recover) =>
            recover(error).pipe(Effect.andThen(stat)),
          ),
      }),
    );
    if (stats.type !== "Directory") {
      return yield* new TerminalCwdNotDirectoryError({ cwd });
    }
  });

  const getSession = Effect.fn("terminal.getSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<Option.Option<TerminalSessionState>> {
    return yield* Effect.map(readManagerState, (state) =>
      Option.fromNullishOr(state.sessions.get(toSessionKey(threadId, terminalId))),
    );
  });

  const requireSession = Effect.fn("terminal.requireSession")(function* (
    threadId: string,
    terminalId: string,
  ): Effect.fn.Return<TerminalSessionState, TerminalSessionLookupError> {
    return yield* Effect.flatMap(getSession(threadId, terminalId), (session) =>
      Effect.fromOption(session, () => new TerminalSessionLookupError({ threadId, terminalId })),
    );
  });

  const sessionsForThread = Effect.fn("terminal.sessionsForThread")(function* (threadId: string) {
    return yield* readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()].filter((session) => session.threadId === threadId),
      ),
    );
  });

  const evictInactiveSessionsIfNeeded = Effect.fn("terminal.evictInactiveSessionsIfNeeded")(
    function* () {
      yield* modifyManagerState((state) => {
        const inactiveSessions = [...state.sessions.values()].filter(
          (session) => session.status !== "running",
        );
        if (inactiveSessions.length <= maxRetainedInactiveSessions) {
          return [undefined, state] as const;
        }
        inactiveSessions.sort(
          (left, right) =>
            left.updatedAt.localeCompare(right.updatedAt) ||
            left.threadId.localeCompare(right.threadId) ||
            left.terminalId.localeCompare(right.terminalId),
        );
        const sessions = new Map(state.sessions);
        const toEvict = inactiveSessions.length - maxRetainedInactiveSessions;
        for (const session of inactiveSessions.slice(0, toEvict)) {
          const key = toSessionKey(session.threadId, session.terminalId);
          sessions.delete(key);
          rememberClosedSessionKey(key);
        }
        return [undefined, { ...state, sessions }] as const;
      });
    },
  );

  // Renderers draw the PTY grid, so every size change reaches them. It rides on activity
  // because older clients reject unknown event types.
  const resizeSession = Effect.fnUntraced(function* (
    session: TerminalSessionState,
    process: PtyAdapter.PtyProcess,
    cols: number,
    rows: number,
  ) {
    yield* resizePtyProcess(session, process, cols, rows);
    session.cols = cols;
    session.rows = rows;
    session.updatedAt = yield* nowIso;
    const eventStamp = advanceEventSequence(session);
    yield* streamBroker.publishEvent({
      type: "activity",
      threadId: session.threadId,
      terminalId: session.terminalId,
      sequence: eventStamp.sequence,
      hasRunningSubprocess: session.hasRunningSubprocess,
      label: terminalWireLabel(session),
      cols,
      rows,
    });
  });

  const applySharedGrid = Effect.fnUntraced(function* (threadId: string, terminalId: string) {
    const session = yield* getSession(threadId, terminalId);
    if (Option.isNone(session)) return;
    const process = session.value.process;
    const shared = viewers.sharedGrid(toSessionKey(threadId, terminalId));
    if (
      !process ||
      session.value.status !== "running" ||
      !shared ||
      (shared.cols === session.value.cols && shared.rows === session.value.rows)
    ) {
      return;
    }
    yield* resizeSession(session.value, process, shared.cols, shared.rows);
  });

  const drainProcessEvents = Effect.fn("terminal.drainProcessEvents")(function* (
    session: TerminalSessionState,
    expectedPid: number,
  ) {
    while (true) {
      const action = yield* Effect.sync(() =>
        dequeueSessionProcessEvent(session, expectedPid, backpressureLowWaterBytes),
      );
      if (action.type === "idle") {
        return;
      }

      if (action.type === "output") {
        // Re-check liveness before persisting or emitting so closed sessions never resurrect deleted logs or emit ghost output.
        if (!isSessionLiveForPid(session, expectedPid)) {
          return;
        }
        if (action.history !== null) {
          yield* historyStore.queuePersist(action.threadId, action.terminalId, action.history);
        }
        if (!isSessionLiveForPid(session, expectedPid)) {
          return;
        }
        yield* streamBroker.publishEvent({
          type: "output",
          threadId: action.threadId,
          terminalId: action.terminalId,
          sequence: action.sequence,
          data: action.data,
        });
        continue;
      }

      yield* killEscalation.clearKillFiber(action.process);
      yield* unregisterTerminal({
        threadId: action.threadId,
        terminalId: action.terminalId,
      });
      if (!session.closed) {
        yield* streamBroker.publishEvent({
          type: "exited",
          threadId: action.threadId,
          terminalId: action.terminalId,
          sequence: action.sequence,
          exitCode: action.exitCode,
          exitSignal: action.exitSignal,
        });
      }
      yield* evictInactiveSessionsIfNeeded();
      return;
    }
  });

  const stopProcess = Effect.fn("terminal.stopProcess")(function* (session: TerminalSessionState) {
    const process = session.process;
    if (!process) return;

    const updatedAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      detachSessionProcess(session, "exited");
      session.updatedAt = updatedAt;
      return [undefined, state] as const;
    });

    yield* killEscalation.clearKillFiber(process);
    yield* unregisterTerminal({
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
    yield* killEscalation.startKillEscalation(process, session.threadId, session.terminalId);
    yield* evictInactiveSessionsIfNeeded();
  });

  const startSession = Effect.fn("terminal.startSession")(function* (
    session: TerminalSessionState,
    input: TerminalStartInput,
    eventType: "started" | "restarted",
  ) {
    yield* stopProcess(session);
    yield* Effect.annotateCurrentSpan({
      "terminal.thread_id": session.threadId,
      "terminal.id": session.terminalId,
      "terminal.event_type": eventType,
      "terminal.cwd": input.cwd,
    });

    const startingAt = yield* nowIso;
    yield* modifyManagerState((state) => {
      session.status = "starting";
      session.closed = false;
      session.startupError = null;
      session.shell = null;
      session.cwd = input.cwd;
      session.worktreePath = input.worktreePath ?? null;
      session.cols = input.cols;
      session.rows = input.rows;
      session.exitCode = null;
      session.exitSignal = null;
      session.hasRunningSubprocess = false;
      if (eventType === "started") {
        session.hasUserInput = false;
      }
      session.childCommandLabel = null;
      resetSessionQueue(session);
      session.updatedAt = startingAt;
      return [undefined, state] as const;
    });

    let ptyProcess: PtyAdapter.PtyProcess | null = null;
    let startedShell: string | null = null;
    let attached = false;

    const cleanupInterruptedStart = Effect.fn("terminal.cleanupInterruptedStart")(function* () {
      if (attached) return;
      const orphaned = ptyProcess;
      ptyProcess = null;
      yield* modifyManagerState((state) => {
        if (session.status === "starting" || (orphaned !== null && session.process === orphaned)) {
          detachSessionProcess(session, "exited");
          advanceEventSequence(session);
        }
        return [undefined, state] as const;
      });
      if (orphaned !== null) {
        yield* killEscalation.startKillEscalation(orphaned, session.threadId, session.terminalId);
      }
      yield* unregisterTerminal({
        threadId: session.threadId,
        terminalId: session.terminalId,
      });
      yield* evictInactiveSessionsIfNeeded();
    });

    const startResult = yield* Effect.result(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* restore(increment(terminalSessionsTotal, { lifecycle: eventType }));
          const shellCandidates = yield* restore(
            resolveShellCandidates(
              shellResolver,
              platform,
              baseEnv,
              session.runtimeEnv?.PRISMUX_TERMINAL_SHELL ?? baseEnv.PRISMUX_TERMINAL_SHELL,
            ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
          );
          const terminalEnv = createTerminalSpawnEnv(
            baseEnv,
            session.runtimeEnv,
            platform,
            yield* HostProcess.HomeDirectory,
            session.threadId,
          );
          // Append managed install directories so agent commands resolve without shadowing user/system tools.
          yield* restore(
            appendManagedBinaryDirectoriesToEnv({
              terminalEnv,
              cacheDir: options.managedBinaryCacheDir,
              toolsDir: options.managedBinaryToolsDir,
              platform,
              architecture,
              fileSystem,
              path,
            }),
          );

          const spawnResult = yield* trySpawnShell({
            shellCandidates,
            spawnEnv: terminalEnv,
            cwd: session.cwd,
            cols: session.cols,
            rows: session.rows,
            platform,
            ptyAdapter: options.ptyAdapter,
            agentScope,
            resolveExecutable,
            path,
            restoreInterruptibility: restore,
          });
          ptyProcess = spawnResult.process;
          startedShell = spawnResult.shellLabel;

          const processPid = ptyProcess.pid;
          let eventsActivated = false;
          let eventStamp: ReturnType<typeof advanceEventSequence> = {
            updatedAt: session.updatedAt,
            sequence: session.eventSequence,
          };
          yield* modifyManagerState((state) => {
            session.process = ptyProcess;
            session.shell = spawnResult.shell;
            session.pid = processPid;
            session.status = "running";
            // onExit may replay an exit immediately; accept it before subscribing.
            session.unsubscribeData = spawnResult.process.onData((data) => {
              if (
                !enqueueSessionProcessEvent(
                  session,
                  processPid,
                  { type: "output", data, bytes: Buffer.byteLength(data) },
                  backpressureHighWaterBytes,
                )
              ) {
                return;
              }
              if (eventsActivated) runFork(drainProcessEvents(session, processPid));
            });
            session.unsubscribeExit = spawnResult.process.onExit((event) => {
              if (
                !enqueueSessionProcessEvent(
                  session,
                  processPid,
                  { type: "exit", event },
                  backpressureHighWaterBytes,
                )
              ) {
                return;
              }
              if (eventsActivated) runFork(drainProcessEvents(session, processPid));
            });
            eventStamp = advanceEventSequence(session);
            return [undefined, state] as const;
          });
          attached = true;

          yield* restore(
            streamBroker.publishEvent({
              type: eventType,
              threadId: session.threadId,
              terminalId: session.terminalId,
              sequence: eventStamp.sequence,
              snapshot: snapshot(session),
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                // Publish startup before draining any events replayed during subscription.
                eventsActivated = true;
                if (session.processEventDrainRunning) {
                  runFork(drainProcessEvents(session, processPid));
                }
              }),
            ),
          );
        }),
      ),
    ).pipe(Effect.onInterrupt(() => cleanupInterruptedStart()));

    if (startResult._tag === "Success") {
      return;
    }

    const error = startResult.failure;
    const message = error.message;
    if (ptyProcess) {
      yield* killEscalation.startKillEscalation(ptyProcess, session.threadId, session.terminalId);
    }

    yield* modifyManagerState((state) => {
      detachSessionProcess(session, "error");
      session.startupError = message;
      advanceEventSequence(session);
      return [undefined, state] as const;
    });
    yield* unregisterTerminal({
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
    yield* evictInactiveSessionsIfNeeded();

    yield* streamBroker.publishEvent({
      type: "error",
      threadId: session.threadId,
      terminalId: session.terminalId,
      sequence: session.eventSequence,
      message,
    });
    yield* Effect.logError("failed to start terminal", {
      threadId: session.threadId,
      terminalId: session.terminalId,
      cause: error,
      ...(startedShell ? { shell: startedShell } : {}),
    });
  });

  const closeSession = Effect.fn("terminal.closeSession")(function* (
    threadId: string,
    terminalId: string,
    deleteHistoryOnClose: boolean,
  ) {
    const key = toSessionKey(threadId, terminalId);
    const session = yield* getSession(threadId, terminalId);
    const closedEventSequence = Option.isSome(session) ? session.value.eventSequence + 1 : 0;

    if (Option.isSome(session)) {
      session.value.closed = true;
      yield* stopProcess(session.value);
      yield* unregisterTerminal({ threadId, terminalId });
      if (deleteHistoryOnClose) {
        yield* historyStore.cancelAndFlushPersist(threadId, terminalId);
      } else {
        yield* historyStore.persistHistory(threadId, terminalId, session.value.history);
      }
    } else if (deleteHistoryOnClose) {
      yield* historyStore.cancelAndFlushPersist(threadId, terminalId);
    }

    yield* historyStore.flushPersist(threadId, terminalId);

    const removed = yield* modifyManagerState((state) => {
      rememberClosedSessionKey(key);
      if (!state.sessions.has(key)) {
        return [false, state] as const;
      }
      const sessions = new Map(state.sessions);
      sessions.delete(key);
      return [true, { ...state, sessions }] as const;
    });

    if (removed) {
      yield* streamBroker.publishEvent({
        type: "closed",
        threadId,
        terminalId,
        sequence: closedEventSequence,
      });
    }

    if (deleteHistoryOnClose) {
      yield* historyStore.deleteHistory(threadId, terminalId);
    }
  });

  const openWithWorkspaceLease = Effect.fn("terminal.openLocked")(function* (
    requestedInput: TerminalOpenInput,
  ) {
    const terminalId = requestedInput.terminalId;
    yield* assertValidCwd(requestedInput.cwd);

    const sessionKey = toSessionKey(requestedInput.threadId, terminalId);
    const input = viewers.withSharedGrid(sessionKey, requestedInput);
    const existing = yield* getSession(input.threadId, terminalId);
    if (Option.isNone(existing)) {
      yield* historyStore.flushPersist(input.threadId, terminalId);
      const inherited = yield* historyStore.readHistory(input.threadId, terminalId);
      const history = new BoundedTerminalHistory(
        historyLineLimit,
        neutralizeInheritedHistory(
          inherited.value(),
          historyLineLimit,
          Math.min(historyByteLimit, DEFAULT_MAX_TERMINAL_BUFFER_BYTES),
        ),
        historyByteLimit,
      );
      const cols = input.cols ?? DEFAULT_OPEN_COLS;
      const rows = input.rows ?? DEFAULT_OPEN_ROWS;
      const session = createInitialSessionState({
        threadId: input.threadId,
        terminalId,
        cwd: input.cwd,
        worktreePath: input.worktreePath ?? null,
        history,
        updatedAt: yield* nowIso,
        cols,
        rows,
        runtimeEnv: normalizedRuntimeEnv(input.env),
        stopOnSettle: input.stopOnSettle ?? false,
      });

      yield* modifyManagerState((state) => {
        const sessions = new Map(state.sessions);
        sessions.set(sessionKey, session);
        closedSessionKeys.delete(sessionKey);
        return [undefined, { ...state, sessions }] as const;
      });

      yield* evictInactiveSessionsIfNeeded();
      yield* startSession(
        session,
        {
          cwd: input.cwd,
          ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
          cols,
          rows,
        },
        "started",
      );
      return snapshot(session);
    }

    const liveSession = existing.value;
    if (input.stopOnSettle !== undefined) liveSession.stopOnSettle = input.stopOnSettle;
    const nextRuntimeEnv = normalizedRuntimeEnv(input.env);
    const targetCols = input.cols ?? liveSession.cols;
    const targetRows = input.rows ?? liveSession.rows;
    const nextWorktreePath =
      input.worktreePath !== undefined ? (input.worktreePath ?? null) : liveSession.worktreePath;
    const launchContextChanged =
      liveSession.cwd !== input.cwd ||
      !Equal.equals(liveSession.runtimeEnv, nextRuntimeEnv) ||
      liveSession.worktreePath !== nextWorktreePath;

    if (launchContextChanged || liveSession.status === "exited" || liveSession.status === "error") {
      if (launchContextChanged) {
        yield* stopProcess(liveSession);
        liveSession.cwd = input.cwd;
      }
      liveSession.worktreePath = nextWorktreePath;
      liveSession.runtimeEnv = nextRuntimeEnv;
      liveSession.history.clear();
      resetSessionQueue(liveSession);
      yield* historyStore.persistHistory(
        liveSession.threadId,
        liveSession.terminalId,
        liveSession.history,
      );
    }

    if (!liveSession.process) {
      yield* startSession(
        liveSession,
        {
          cwd: input.cwd,
          worktreePath: liveSession.worktreePath,
          cols: targetCols,
          rows: targetRows,
        },
        "started",
      );
      return snapshot(liveSession);
    }

    if (liveSession.cols !== targetCols || liveSession.rows !== targetRows) {
      yield* resizeSession(liveSession, liveSession.process, targetCols, targetRows);
    }

    return snapshot(liveSession);
  });

  const openLocked = (input: TerminalOpenInput) =>
    withWorkspaceLease(
      path.resolve(input.worktreePath ?? input.cwd),
      openWithWorkspaceLease(input),
    );

  const openOrAttachForStream = Effect.fnUntraced(function* (requestedInput: TerminalAttachInput) {
    const terminalId = requestedInput.terminalId;
    const input = viewers.withSharedGrid(
      toSessionKey(requestedInput.threadId, terminalId),
      requestedInput,
    );
    const existing = yield* getSession(input.threadId, terminalId);

    if (Option.isNone(existing)) {
      if (input.resume && closedSessionKeys.has(toSessionKey(input.threadId, terminalId))) {
        return null;
      }
      if (!input.cwd) {
        return yield* new TerminalSessionLookupError({
          threadId: input.threadId,
          terminalId,
        });
      }
      const resolvedInput = yield* resolveLaunchInputEnvironment({
        ...input,
        terminalId,
        cwd: input.cwd,
      });
      return yield* Effect.uninterruptible(openLocked(resolvedInput));
    }

    const session = existing.value;
    const targetCols = input.cols ?? session.cols;
    const targetRows = input.rows ?? session.rows;

    if (!input.resume && !session.process && input.cwd && input.restartIfNotRunning === true) {
      const resolvedInput = yield* resolveLaunchInputEnvironment({
        ...input,
        terminalId,
        cwd: input.cwd,
      });
      return yield* Effect.uninterruptible(openLocked(resolvedInput));
    }

    if (
      session.process &&
      session.status === "running" &&
      (session.cols !== targetCols || session.rows !== targetRows)
    ) {
      yield* resizeSession(session, session.process, targetCols, targetRows);
    }

    return snapshot(session);
  });

  const streamBroker = makeTerminalStreamBroker({
    managerId,
    viewers,
    runFork,
    withThreadLock,
    listSessions: readManagerState.pipe(Effect.map((state) => [...state.sessions.values()])),
    getSession,
    requireSession,
    openOrAttachForStream,
    applySharedGrid,
  });

  yield* startSubprocessPollingLoop<TerminalSessionState>({
    acquireSubprocessInspector,
    pollIntervalMs: subprocessPollIntervalMs,
    workerScope,
    hasRunningSessions: readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()].some((session) => session.status === "running"),
      ),
    ),
    listRunningSessions: readManagerState.pipe(
      Effect.map((state) =>
        [...state.sessions.values()]
          .filter(
            (session): session is TerminalSessionState & { pid: number } =>
              session.status === "running" && Number.isInteger(session.pid),
          )
          .map((session) => ({
            session,
            terminalPid: session.pid,
            process: session.process,
            mark: terminalActivityMark(session),
          })),
      ),
    ),
    getActivityMark: terminalActivityMark,
    registerTerminalProcesses,
    applyActivityUpdate: Effect.fn("terminal.applySubprocessActivity")(function* (candidate, next) {
      const { session, terminalPid, process } = candidate;
      const nextChildLabel = next.hasRunningSubprocess ? next.childCommand : null;
      const event = yield* modifyManagerState((state) => {
        const liveSession = Option.fromNullishOr(
          state.sessions.get(toSessionKey(session.threadId, session.terminalId)),
        );
        if (
          Option.isNone(liveSession) ||
          liveSession.value !== session ||
          liveSession.value.status !== "running" ||
          liveSession.value.pid !== terminalPid ||
          liveSession.value.process !== process ||
          (liveSession.value.hasRunningSubprocess === next.hasRunningSubprocess &&
            liveSession.value.childCommandLabel === nextChildLabel)
        ) {
          return [Option.none(), state] as const;
        }
        liveSession.value.hasRunningSubprocess = next.hasRunningSubprocess;
        liveSession.value.childCommandLabel = nextChildLabel;
        const eventStamp = advanceEventSequence(liveSession.value);
        return [
          Option.some({
            type: "activity" as const,
            threadId: liveSession.value.threadId,
            terminalId: liveSession.value.terminalId,
            sequence: eventStamp.sequence,
            hasRunningSubprocess: next.hasRunningSubprocess,
            label: terminalWireLabel(liveSession.value),
          }),
          state,
        ] as const;
      });
      if (Option.isSome(event)) {
        yield* streamBroker.publishEvent(event.value);
        return true;
      }
      return false;
    }),
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const [sessions, pendingKills] = yield* modifyManagerState(
        (state) =>
          [
            [[...state.sessions.values()], [...state.killFibers.values()]],
            { ...state, sessions: new Map() },
          ] as const,
      );

      const cleanupSession = Effect.fn("terminal.cleanupSession")(function* (
        session: TerminalSessionState,
      ) {
        session.closed = true;
        if (session.outputPaused) {
          session.outputPaused = false;
          resumePtyProcess(session.process);
        }
        cleanupProcessHandles(session);
        if (!session.process) return;
        yield* killEscalation.clearKillFiber(session.process);
        yield* killEscalation.runKillEscalation(
          session.process,
          session.threadId,
          session.terminalId,
        );
      });

      // Closing workerScope next would interrupt escalations of already stopped terminals.
      yield* Effect.all(
        [
          Effect.forEach(sessions, cleanupSession, { concurrency: "unbounded", discard: true }),
          Fiber.awaitAll(pendingKills),
        ],
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  const open: TerminalManager["Service"]["open"] = (input) =>
    withThreadLock(
      input.threadId,
      resolveLaunchInputEnvironment(input).pipe(Effect.flatMap(openLocked)),
    );

  const getShell = Effect.fn("terminal.getShell")(function* (input: TerminalObserveInput) {
    const session = yield* requireSession(input.threadId, input.terminalId);
    if (session.status !== "running" || session.shell === null) {
      return yield* new TerminalNotRunningError(input);
    }
    return session.shell;
  });

  const write: TerminalManager["Service"]["write"] = Effect.fn("terminal.write")(
    function* (input, viewerId) {
      const terminalId = input.terminalId;
      const session = yield* requireSession(input.threadId, terminalId);
      const process = session.process;
      if (!process || session.status !== "running") {
        if (session.status === "exited") return;
        return yield* new TerminalNotRunningError({ threadId: input.threadId, terminalId });
      }
      if (
        input.reply &&
        !viewers.acceptsQueryReply(toSessionKey(input.threadId, terminalId), viewerId)
      ) {
        return;
      }
      const isUserInput = !input.reply && input.data.length > 0;
      const becameUsed = isUserInput && !session.hasUserInput;
      session.inputCount += 1;
      if (becameUsed) {
        session.hasUserInput = true;
      }
      yield* Effect.try({
        try: () => process.write(PtyAdapter.ptyInput(input.data, input.binary)),
        catch: (cause) =>
          new TerminalWriteError({
            threadId: input.threadId,
            terminalId,
            terminalPid: process.pid,
            cause,
          }),
      });
      if (becameUsed) {
        const eventStamp = advanceEventSequence(session);
        yield* streamBroker.publishEvent({
          type: "activity",
          threadId: input.threadId,
          terminalId,
          sequence: eventStamp.sequence,
          hasRunningSubprocess: session.hasRunningSubprocess,
          label: terminalWireLabel(session),
        });
      }
    },
  );

  const resizeLocked = Effect.fn("terminal.resize")(function* (
    input: TerminalResizeInput,
    viewerId: string | undefined,
  ) {
    const sessionKey = toSessionKey(input.threadId, input.terminalId);
    if (
      viewerId !== undefined &&
      viewers.updateGrid(sessionKey, viewerId, { cols: input.cols, rows: input.rows })
    ) {
      return yield* applySharedGrid(input.threadId, input.terminalId);
    }
    // A caller that is not attached cannot override the viewers that are.
    if (viewers.sharedGrid(sessionKey)) return;
    const session = yield* getSession(input.threadId, input.terminalId);
    if (Option.isNone(session)) return;
    const process = session.value.process;
    if (
      !process ||
      session.value.status !== "running" ||
      (session.value.cols === input.cols && session.value.rows === input.rows)
    ) {
      return;
    }
    yield* resizeSession(session.value, process, input.cols, input.rows);
  });

  const resize: TerminalManager["Service"]["resize"] = (input, viewerId) =>
    withThreadLock(input.threadId, resizeLocked(input, viewerId));

  const clear: TerminalManager["Service"]["clear"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const terminalId = input.terminalId;
        const session = yield* requireSession(input.threadId, terminalId);
        session.history.clear();
        clearSessionQueuedOutput(session);
        const eventStamp = advanceEventSequence(session);
        // A drain waits for the key to go idle, which never happens while the shell keeps
        // printing; every reader of the file flushes it first.
        yield* historyStore.enqueueImmediatePersist(input.threadId, terminalId, session.history);
        yield* streamBroker.publishEvent({
          type: "cleared",
          threadId: input.threadId,
          terminalId,
          sequence: eventStamp.sequence,
        });
      }),
    );

  const close: TerminalManager["Service"]["close"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        if (input.terminalId) {
          yield* closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
          return;
        }
        const threadSessions = yield* sessionsForThread(input.threadId);
        yield* Effect.forEach(
          threadSessions,
          (session) => closeSession(input.threadId, session.terminalId, false),
          { discard: true },
        );
        if (input.deleteHistory) {
          yield* historyStore.deleteAllHistoryForThread(input.threadId);
        }
      }),
    );

  const closeIdle: TerminalManager["Service"]["closeIdle"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const running = (yield* sessionsForThread(input.threadId)).filter(
          (session): session is TerminalSessionState & { pid: number } =>
            session.status === "running" &&
            Number.isInteger(session.pid) &&
            (input.terminalId === undefined || session.terminalId === input.terminalId),
        );
        if (running.length === 0) return;
        const marks = new Map(
          running.map((session) => [session.terminalId, terminalActivityMark(session)]),
        );
        // Inspect now so commands started after the last poll still protect their terminals.
        const { inspector: inspectorResult } = yield* acquireSubprocessInspector(
          platform === "win32" ? CLOSE_IDLE_QUERY_TIMEOUT.win32 : CLOSE_IDLE_QUERY_TIMEOUT.posix,
        );
        const inspector = yield* Effect.fromResult(inspectorResult);
        yield* Effect.forEach(
          running,
          (session) =>
            inspector(session.pid, session.shell).pipe(
              Effect.flatMap((result) =>
                result.hasRunningSubprocess ||
                terminalActivityMark(session) !== marks.get(session.terminalId)
                  ? Effect.void
                  : closeSession(input.threadId, session.terminalId, false),
              ),
            ),
          { discard: true },
        );
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to close idle terminals", {
          threadId: input.threadId,
          error: error.message,
        }),
      ),
    );

  const closeOnSettle = Effect.fn("terminal.closeOnSettle")(function* (input: {
    readonly threadId: string;
  }) {
    yield* withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        const sessions = yield* sessionsForThread(input.threadId);
        yield* Effect.forEach(
          sessions.filter((session) => session.stopOnSettle),
          (session) => closeSession(input.threadId, session.terminalId, false),
          { discard: true },
        );
      }),
    );
    yield* closeIdle(input);
  });

  const hasActiveSubprocess = Effect.fn("terminal.hasActiveSubprocess")(function* (input: {
    readonly threadId: string;
  }) {
    // Settling closes stopOnSettle sessions, so their work must not hold settlement back.
    const running = (yield* sessionsForThread(input.threadId)).filter(
      (session): session is TerminalSessionState & { pid: number } =>
        session.status === "running" && Number.isInteger(session.pid) && !session.stopOnSettle,
    );
    if (running.length === 0) return false;
    const { inspector } = yield* acquireSubprocessInspector(
      platform === "win32" ? CLOSE_IDLE_QUERY_TIMEOUT.win32 : CLOSE_IDLE_QUERY_TIMEOUT.posix,
    );
    // A failed process query falls back to the last poll's answer.
    const isActive = (session: (typeof running)[number]) =>
      Result.isFailure(inspector)
        ? Effect.succeed(session.hasRunningSubprocess)
        : inspector.success(session.pid, session.shell).pipe(
            Effect.map((result) => result.hasRunningSubprocess),
            Effect.orElseSucceed(() => session.hasRunningSubprocess),
          );
    return Option.isSome(yield* Effect.findFirst(running, isActive));
  });

  return TerminalManager.of({
    open,
    getShell,
    attachStream: streamBroker.attachStream,
    attachOutputStream: streamBroker.attachOutputStream,
    observeStream: streamBroker.observeStream,
    resyncStream: streamBroker.resyncStream,
    write,
    resize,
    clear,
    close,
    closeIdle,
    closeOnSettle,
    hasActiveSubprocess,
    subscribe: streamBroker.subscribe,
    subscribeMetadata: streamBroker.subscribeMetadata,
  });
});

export const layer = (deriveConfigMap: typeof deriveProviderInstanceConfigMap) =>
  Layer.effect(TerminalManager, make(deriveConfigMap)).pipe(Layer.provide(ProcessRunner.layer));
