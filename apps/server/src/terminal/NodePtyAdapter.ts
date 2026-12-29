// @effect-diagnostics-next-line nodeBuiltinImport:off -- NodePtyProcess.killProcessTree is invoked as a plain Promise callback on SIGKILL escalation.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as PtyAdapter from "@prismux/core-shared/PtyAdapter";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ExtendedPtyProcess } from "./TerminalProcessKill.ts";

export const DEFAULT_WINDOWS_PID_TIMEOUT = Duration.seconds(20);
const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;

export class NodePtyModuleLoadError extends Schema.TaggedError<NodePtyModuleLoadError>()(
  "NodePtyModuleLoadError",
  {
    platform: Schema.String,
    architecture: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load node-pty for ${this.platform}-${this.architecture}.`;
  }
}

class NodePtyCancelError extends Schema.TaggedError<NodePtyCancelError>()("NodePtyCancelError", {
  terminalPid: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to cancel Windows terminal startup for ${this.terminalPid}.`;
  }
}

type NodePtyModuleLoader = () => Promise<typeof import("node-pty")>;
export type NodePtyTreeKill = (
  pid: number,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
) => Promise<void>;

// node-pty's native addon stays external; single-executables need require to resolve disk modules and spawn helpers.
const requireForNodePty = NodeModule.createRequire(import.meta.url);

const loadNodePty: NodePtyModuleLoader = () =>
  Promise.resolve().then(() => requireForNodePty("node-pty") as typeof import("node-pty"));

export const NodePtyModuleLoaderRef = Context.Reference<NodePtyModuleLoader>(
  "server/terminal/NodePtyModuleLoader",
  { defaultValue: () => loadNodePty },
);

export const NodePtyWindowsPidTimeoutRef = Context.Reference<Duration.Input>(
  "server/terminal/NodePtyWindowsPidTimeout",
  { defaultValue: () => DEFAULT_WINDOWS_PID_TIMEOUT },
);

function sanitizedSystemCommandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "ELECTRON_RUN_AS_NODE" ||
      upper === "ELECTRON_RENDERER_PORT" ||
      upper.startsWith("PRISMUX_") ||
      upper.startsWith("VITE_")
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function defaultKillProcessTree(
  pid: number,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve();
  }
  if (platform === "win32") {
    return new Promise<void>((resolve) => {
      try {
        NodeChildProcess.execFile(
          "taskkill",
          ["/PID", String(pid), "/T", "/F"],
          {
            windowsHide: true,
            timeout: WINDOWS_TASKKILL_TIMEOUT_MS,
            env: sanitizedSystemCommandEnv(process.env),
            ...(signal ? { signal } : {}),
          },
          () => resolve(),
        );
      } catch {
        resolve();
      }
    });
  }
  if (pid <= 1 || pid === process.pid) {
    return Promise.resolve();
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Ignore ESRCH / EPERM when the process group has already exited or cannot be signalled.
  }
  return Promise.resolve();
}

export const NodePtyTreeKillRef = Context.Reference<NodePtyTreeKill>(
  "server/terminal/NodePtyTreeKill",
  { defaultValue: () => defaultKillProcessTree },
);

function normalizeWindowsTermEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let termValue: string | undefined;
  let needsCopy = false;
  let hasUpperTerm = false;

  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== "term") continue;
    if (key === "TERM") {
      hasUpperTerm = true;
    } else {
      needsCopy = true;
    }
    if (value !== undefined && value.length > 0) {
      termValue = value;
    }
  }

  if (!needsCopy && hasUpperTerm && termValue !== undefined) {
    return env;
  }

  const normalized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "term") continue;
    normalized[key] = value;
  }
  normalized.TERM = termValue ?? "xterm-256color";
  return normalized;
}

const resolveNodePtySpawnHelperPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const packageJsonPath = requireForNodePty.resolve("node-pty/package.json");
  const packageDir = path.dirname(packageJsonPath);
  const candidates = [
    path.join(packageDir, "build", "Release", "spawn-helper"),
    path.join(packageDir, "build", "Debug", "spawn-helper"),
    path.join(packageDir, "prebuilds", `${platform}-${architecture}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    if (yield* fs.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}).pipe(Effect.orElseSucceed(() => null));

const ensureNodePtySpawnHelperExecutable = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return;

  const helperPath = yield* resolveNodePtySpawnHelperPath;
  if (!helperPath) return;

  if (!(yield* fs.exists(helperPath))) {
    return;
  }

  yield* fs.chmod(helperPath, 0o755).pipe(Effect.orElseSucceed(() => undefined));
});

// node-pty has no public readiness event; ready_datapipe sets pid before our listener.
// Deferred pipe creation: https://github.com/microsoft/node-pty/pull/885
const waitForWindowsPid = (
  nativeProcess: import("node-pty").IPty,
  trackedProcess: NodePtyProcess,
  shell: string,
  timeout: Duration.Input,
) => {
  const timeoutDuration = Duration.fromInputUnsafe(timeout);
  const wait = Effect.callback<void, PtyAdapter.PtySpawnError>((resume) => {
    const hasPid = () => Number.isInteger(nativeProcess.pid) && nativeProcess.pid > 0;
    const failure = (cause: unknown) =>
      Effect.fail(new PtyAdapter.PtySpawnError({ adapter: "node-pty", shell, cause }));

    if (hasPid()) {
      resume(Effect.void);
      return;
    }

    if (!("_socket" in nativeProcess) || !(nativeProcess._socket instanceof NodeNet.Socket)) {
      resume(failure(new Error("Windows PTY readiness socket is unavailable.")));
      return;
    }

    const socket = nativeProcess._socket;
    const onReady = () => {
      cleanup();
      resume(
        hasPid()
          ? Effect.void
          : failure(new Error("Windows PTY became ready without a valid PID.")),
      );
    };
    const onError = (cause: Error) => {
      cleanup();
      resume(failure(cause));
    };
    const onClose = () => onError(new Error("Windows PTY closed before its PID was available."));
    let stopExit = () => {};
    const cleanup = () => {
      socket.off("ready_datapipe", onReady);
      socket.off("error", onError);
      socket.off("close", onClose);
      stopExit();
    };
    socket.once("ready_datapipe", onReady);
    socket.once("error", onError);
    socket.once("close", onClose);
    stopExit = trackedProcess.onExit(({ exitCode }) =>
      onError(
        new Error(`Windows PTY exited before its PID was available (exit code ${exitCode}).`),
      ),
    );
    return Effect.sync(cleanup);
  });

  return wait.pipe(
    Effect.timeoutOption(timeoutDuration),
    Effect.flatMap((result) =>
      Option.isSome(result)
        ? Effect.void
        : Effect.fail(
            new PtyAdapter.PtySpawnError({
              adapter: "node-pty",
              shell,
              cause: new Error(
                `Timed out after ${Duration.toMillis(timeoutDuration)}ms waiting for Windows PTY PID.`,
              ),
            }),
          ),
    ),
  );
};

// The private agent cancels pending connections before a child exists; public kill waits for first output.
const killStartingWindowsPty = (nativeProcess: import("node-pty").IPty) =>
  Effect.try({
    try: () => {
      if (
        "_agent" in nativeProcess &&
        typeof nativeProcess._agent === "object" &&
        nativeProcess._agent !== null &&
        "kill" in nativeProcess._agent &&
        typeof nativeProcess._agent.kill === "function"
      ) {
        nativeProcess._agent.kill();
      } else {
        nativeProcess.kill();
      }
    },
    catch: (cause) => new NodePtyCancelError({ terminalPid: nativeProcess.pid, cause }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to cancel Windows terminal startup", {
        terminalPid: nativeProcess.pid,
        cause: error,
      }),
    ),
  );

class NodePtyProcess implements ExtendedPtyProcess {
  private readonly process: import("node-pty").IPty;
  private readonly platform: NodeJS.Platform;
  private readonly treeKill: NodePtyTreeKill;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly exitSubscription: import("node-pty").IDisposable;

  constructor(
    nativeProcess: import("node-pty").IPty,
    platform: NodeJS.Platform,
    treeKill: NodePtyTreeKill,
  ) {
    this.process = nativeProcess;
    this.platform = platform;
    this.treeKill = treeKill;
    this.exitSubscription = nativeProcess.onExit((event) => {
      if (this.exitEvent) return;
      this.exitEvent = { exitCode: event.exitCode, signal: event.signal ?? null };
      this.exitSubscription.dispose();
      for (const listener of this.exitListeners) listener(this.exitEvent);
      this.exitListeners.clear();
    });
  }

  get pid(): number {
    return this.process.pid;
  }

  write(data: string | Buffer): void {
    this.process.write(data);
  }

  resize(cols: number, rows: number): void {
    this.process.resize(cols, rows);
  }

  pause(): void {
    if (typeof this.process.pause === "function") {
      this.process.pause();
    }
  }

  resume(): void {
    if (typeof this.process.resume === "function") {
      this.process.resume();
    }
  }

  kill(signal?: string): void {
    // node-pty terminates the Windows process tree without a POSIX signal.
    this.process.kill(this.platform === "win32" ? undefined : signal);
  }

  killProcessTree(signal?: AbortSignal): Promise<void> {
    return this.treeKill(this.process.pid, this.platform, signal);
  }

  onData(callback: (data: string) => void): () => void {
    const disposable = this.process.onData(callback);
    return () => {
      disposable.dispose();
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  disposeExitSubscription(): void {
    this.exitSubscription.dispose();
    this.exitListeners.clear();
  }
}

const make = Effect.fn("NodePtyAdapter.make")(function* () {
  const loadNodePtyModule = yield* NodePtyModuleLoaderRef;
  const windowsPidTimeout = yield* NodePtyWindowsPidTimeoutRef;
  const treeKill = yield* NodePtyTreeKillRef;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const nodePty = yield* Effect.tryPromise({
    try: loadNodePtyModule,
    catch: (cause) =>
      new NodePtyModuleLoadError({
        platform,
        architecture,
        cause,
      }),
  }).pipe(Effect.orDie);

  const ensureNodePtySpawnHelperExecutableCached = yield* Effect.cached(
    ensureNodePtySpawnHelperExecutable().pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Architecture, architecture),
      Effect.orElseSucceed(() => undefined),
    ),
  );

  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("NodePtyAdapter.spawn")(function* (input) {
      yield* ensureNodePtySpawnHelperExecutableCached;
      // ConPTY ignores node-pty's name option for TERM; set it explicitly while deduplicating case variants.
      const env = platform === "win32" ? normalizeWindowsTermEnv(input.env) : input.env;
      const ptyProcess = yield* Effect.try({
        try: () => {
          const nativeProcess = nodePty.spawn(input.shell, input.args ?? [], {
            cwd: input.cwd,
            cols: input.cols,
            rows: input.rows,
            env,
            name: "xterm-256color",
          });
          return {
            nativeProcess,
            process: new NodePtyProcess(nativeProcess, platform, treeKill),
          };
        },
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: input.shell,
            cause,
          }),
      });
      if (platform === "win32") {
        yield* waitForWindowsPid(
          ptyProcess.nativeProcess,
          ptyProcess.process,
          input.shell,
          windowsPidTimeout,
        ).pipe(
          Effect.onError(() =>
            Effect.sync(() => ptyProcess.process.disposeExitSubscription()).pipe(
              Effect.andThen(killStartingWindowsPty(ptyProcess.nativeProcess)),
            ),
          ),
        );
      }
      return ptyProcess.process;
    }),
  });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
