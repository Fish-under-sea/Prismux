import type * as PtyAdapter from "@prismux/core-shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;

export interface ExtendedPtyProcess extends PtyAdapter.PtyProcess {
  readonly pause?: (() => void) | undefined;
  readonly resume?: (() => void) | undefined;
  readonly killProcessTree?: ((signal?: AbortSignal) => Promise<void> | void) | undefined;
}

export function pausePtyProcess(process: PtyAdapter.PtyProcess | null): void {
  const extended: ExtendedPtyProcess | null = process;
  if (!extended || typeof extended.pause !== "function") return;
  try {
    extended.pause();
  } catch {
    // Ignore pause failures when the PTY handle is already closing.
  }
}

export function resumePtyProcess(process: PtyAdapter.PtyProcess | null): void {
  const extended: ExtendedPtyProcess | null = process;
  if (!extended || typeof extended.resume !== "function") return;
  try {
    extended.resume();
  } catch {
    // Ignore resume failures when the PTY handle is already closing.
  }
}

export class TerminalProcessSignalError extends Schema.TaggedError<TerminalProcessSignalError>()(
  "TerminalProcessSignalError",
  {
    cause: Schema.optional(Schema.Defect()),
    signal: Schema.Literals(["SIGTERM", "SIGKILL"]),
    terminalPid: Schema.Number,
  },
) {
  override get message(): string {
    return `Failed to send ${this.signal} to terminal process ${this.terminalPid}`;
  }
}

export interface KillEscalationManagerOptions {
  readonly platform: NodeJS.Platform;
  readonly processKillGraceMs: number;
  readonly workerScope: Scope.Scope;
  readonly takeKillFiber: (
    process: PtyAdapter.PtyProcess,
  ) => Effect.Effect<Option.Option<Fiber.Fiber<void, never>>>;
  readonly setKillFiber: (
    process: PtyAdapter.PtyProcess,
    fiber: Fiber.Fiber<void, never>,
  ) => Effect.Effect<void>;
  readonly removeKillFiber: (process: PtyAdapter.PtyProcess) => Effect.Effect<void>;
}

export interface KillEscalationManager {
  readonly clearKillFiber: (process: PtyAdapter.PtyProcess | null) => Effect.Effect<void>;
  readonly registerKillFiber: (
    process: PtyAdapter.PtyProcess,
    fiber: Fiber.Fiber<void, never>,
  ) => Effect.Effect<void>;
  readonly runKillEscalation: (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<void>;
  readonly startKillEscalation: (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<void>;
}

export function makeKillEscalationManager(
  options: KillEscalationManagerOptions,
): KillEscalationManager {
  const { platform, processKillGraceMs, workerScope } = options;

  const clearKillFiber = Effect.fn("terminal.clearKillFiber")(function* (
    process: PtyAdapter.PtyProcess | null,
  ) {
    if (!process) return;
    const fiber = yield* options.takeKillFiber(process);
    if (Option.isSome(fiber)) {
      yield* Fiber.interrupt(fiber.value).pipe(Effect.ignore);
    }
  });

  const registerKillFiber = Effect.fn("terminal.registerKillFiber")(function* (
    process: PtyAdapter.PtyProcess,
    fiber: Fiber.Fiber<void, never>,
  ) {
    yield* options.setKillFiber(process, fiber);
  });

  const invokeKillProcessTree = Effect.fn("terminal.invokeKillProcessTree")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    const extended: ExtendedPtyProcess = process;
    if (typeof extended.killProcessTree !== "function") {
      return;
    }
    const killTree = extended.killProcessTree.bind(extended);
    yield* Effect.tryPromise({
      try: (signal) => Promise.resolve(killTree(signal)),
      catch: (cause) =>
        new TerminalProcessSignalError({
          cause,
          signal: "SIGKILL",
          terminalPid: process.pid,
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to force-kill terminal process tree", {
          threadId,
          terminalId,
          signal: "SIGKILL",
          cause: error,
        }),
      ),
    );
  });

  const runKillEscalation = Effect.fn("terminal.runKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    // Subscribe before SIGTERM to catch immediate exits; Effect.ensuring releases even on interruption, unlike JS finally.
    const exited = Deferred.makeUnsafe<void>();
    const unsubscribeExit = process.onExit(() => {
      Deferred.doneUnsafe(exited, Effect.void);
    });
    yield* Effect.gen(function* () {
      // Interactive shells ignore SIGTERM but pass SIGHUP to their background jobs, skipping nohup'd and disowned ones.
      if (platform !== "win32") {
        yield* Effect.sync(() => {
          try {
            process.kill("SIGHUP");
          } catch {
            // The SIGTERM below reports a shell that can no longer be signalled.
          }
        });
      }
      const terminated = yield* Effect.try({
        try: () => process.kill("SIGTERM"),
        catch: (cause) =>
          new TerminalProcessSignalError({
            cause,
            signal: "SIGTERM",
            terminalPid: process.pid,
          }),
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("failed to kill terminal process", {
            threadId,
            terminalId,
            signal: "SIGTERM",
            cause: error,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!terminated) {
        return;
      }

      const exitedBeforeGrace = yield* Deferred.await(exited).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: processKillGraceMs,
          orElse: () => Effect.succeed(false),
        }),
      );
      if (exitedBeforeGrace) {
        return;
      }

      // On Windows, terminate the full process tree BEFORE calling node-pty kill() so
      // `taskkill /PID <pid> /T /F` still sees the parent-child chain before the root shell exits.
      if (platform === "win32") {
        yield* invokeKillProcessTree(process, threadId, terminalId);
      }

      yield* Effect.try({
        try: () => process.kill("SIGKILL"),
        catch: (cause) =>
          new TerminalProcessSignalError({
            cause,
            signal: "SIGKILL",
            terminalPid: process.pid,
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to force-kill terminal process", {
            threadId,
            terminalId,
            signal: "SIGKILL",
            cause: error,
          }),
        ),
      );

      // Clean up detached POSIX process-group children after SIGKILL when supported by the real adapter.
      if (platform !== "win32") {
        yield* invokeKillProcessTree(process, threadId, terminalId);
      }
    }).pipe(Effect.ensuring(Effect.sync(unsubscribeExit)));
  });

  const startKillEscalation = Effect.fn("terminal.startKillEscalation")(function* (
    process: PtyAdapter.PtyProcess,
    threadId: string,
    terminalId: string,
  ) {
    const fiber = yield* runKillEscalation(process, threadId, terminalId).pipe(
      Effect.ensuring(options.removeKillFiber(process)),
      Effect.forkIn(workerScope),
    );

    yield* registerKillFiber(process, fiber);
  });

  return {
    clearKillFiber,
    registerKillFiber,
    runKillEscalation,
    startKillEscalation,
  };
}
