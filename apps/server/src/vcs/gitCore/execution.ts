// @effect-diagnostics nodeBuiltinImport:off - Incremental Trace2 tailing needs FileHandle.read at an explicit byte offset.
import * as NodeFSP from "node:fs/promises";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { GitCommandError } from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { compactTraceAttributes } from "@prismux/core-shared/observability";
import { decodeJsonResult } from "@prismux/core-shared/schemaJson";
import { resolveSpawnCommand, runsGitWithoutConsole } from "@prismux/core-shared/shell";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../../observability/Metrics.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import { BackgroundGitWork } from "../GitVcsDriverContext.ts";
import {
  explicitBareRepositoryEnv,
  gitConfigEnv,
  unsetInheritedRepositoryEnv,
} from "../VcsProcess.ts";
import { extractErrnoCode } from "../worktreeRemoval.ts";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  OUTPUT_TRUNCATED_MARKER,
  type ExecuteGitOptions,
} from "./constants.ts";
import {
  classifyGitFailure,
  gitCommandContext,
  gitFailureDetail,
  retryWhileConfigLocked,
} from "./errors.ts";

const gitProcesses = Semaphore.makeUnsafe(12);
const backgroundGitProcesses = Semaphore.makeUnsafe(2);

export interface SharedConfigLockPool {
  readonly withLock: <A, E>(key: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly size: number;
}

export function createSharedConfigLockPool(): SharedConfigLockPool {
  const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
  return {
    withLock: <A, E>(key: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          let entry = locks.get(key);
          if (entry === undefined) {
            entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
            locks.set(key, entry);
          }
          entry.users += 1;
          return entry;
        }),
        (entry) => entry.semaphore.withPermit(effect),
        (entry) =>
          Effect.sync(() => {
            entry.users -= 1;
            if (entry.users <= 0 && locks.get(key) === entry) {
              locks.delete(key);
            }
          }),
      ),
    get size(): number {
      return locks.size;
    },
  };
}

/** Windows Git needs core.longpaths beyond MAX_PATH (260); OS LongPathsEnabled alone is insufficient. */
export const windowsLongPathConfigEnv = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv =>
  platform === "win32" ? gitConfigEnv(env, "core.longpaths", "true", platform) : {};

/**
 * Returns a shallow copy of `env` with `ELECTRON_RUN_AS_NODE` removed (case-insensitively on Windows),
 * so spawned Git processes and hooks never inherit Electron's Node-mode switch.
 */
export function stripElectronRunAsNodeFromEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const isElectronRunAsNode =
      platform === "win32"
        ? name.toUpperCase() === "ELECTRON_RUN_AS_NODE"
        : name === "ELECTRON_RUN_AS_NODE";
    if (!isElectronRunAsNode) {
      cleaned[name] = value;
    }
  }
  return cleaned;
}

export interface Trace2Monitor {
  readonly env: NodeJS.ProcessEnv;
  readonly flush: Effect.Effect<void, never>;
}

const nowUnixNano = DateTime.now.pipe(
  Effect.map((now) => BigInt(DateTime.toEpochMillis(now)) * 1_000_000n),
);

const addCurrentSpanEvent =
  /* This helper annotates the existing operation span. */
  Effect.fnUntraced(
    function* (name: string, attributes: Record<string, unknown>) {
      const span = yield* Effect.currentSpan;
      const timestamp = yield* nowUnixNano;
      yield* Effect.sync(() => {
        span.event(name, timestamp, compactTraceAttributes(attributes));
      });
    },
    Effect.catchTags({
      NoSuchElementError: () => Effect.void,
    }),
  );

// Nested Git processes share the trace file but reuse child IDs in their own sessions.
function trace2ChildKey(record: Record<string, unknown>): string | null {
  const childId = record.child_id;
  if (typeof childId === "number" || typeof childId === "string") {
    return typeof record.sid === "string" ? `${record.sid}\n${childId}` : String(childId);
  }
  const hookName = record.hook_name;
  return typeof hookName === "string" && hookName.trim().length > 0 ? hookName.trim() : null;
}

const Trace2Record = Schema.Record(Schema.String, Schema.Unknown);
const decodeTrace2Record = decodeJsonResult(Trace2Record);
const TRACE2_READ_CHUNK_BYTES = 16 * 1024;

export const createTrace2Monitor = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  progress: GitVcsDriver.ExecuteGitProgress | undefined,
): Effect.fn.Return<
  Trace2Monitor,
  GitCommandError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  if (!progress?.onHookStarted && !progress?.onHookFinished) {
    return {
      env: {},
      flush: Effect.void,
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const toTraceMonitorError = (cause: unknown) =>
    new GitCommandError({
      ...gitCommandContext(input),
      detail: "Failed to create Git trace monitor.",
      cause,
    });

  // Finalizer 1 (runs LAST on scope close): deletes the temp file after handle & watcher close.
  const traceFilePath = yield* fs
    .makeTempFileScoped({
      prefix: `prismux-git-trace2-${process.pid}-`,
      suffix: ".json",
    })
    .pipe(Effect.mapError(toTraceMonitorError));

  const hookStartByChildKey = new Map<string, { hookName: string; startedAtMs: number }>();
  const deltaMutex = yield* Semaphore.make(1);
  const readBuffer = Buffer.allocUnsafe(TRACE2_READ_CHUNK_BYTES);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let byteOffset = 0;
  let remainder = "";
  let closed = false;

  // Finalizer 2 (runs BEFORE temp file deletion): closes FileHandle under deltaMutex so Windows unlink never sees EBUSY.
  const fileHandle = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.open(traceFilePath, "r"),
      catch: toTraceMonitorError,
    }),
    (handle) =>
      deltaMutex
        .withPermit(
          Effect.promise(async () => {
            closed = true;
            await handle.close().catch(() => undefined);
          }),
        )
        .pipe(Effect.ignore),
  );

  const handleTraceLine = Effect.fn("handleTraceLine")(function* (line: string) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      return;
    }

    const traceRecord = decodeTrace2Record(trimmedLine);
    if (Result.isFailure(traceRecord)) {
      yield* Effect.logDebug(
        `GitVcsDriver.trace2: failed to parse trace line for ${input.operation} in ${input.cwd} (${input.args.length} arguments)`,
        traceRecord.failure,
      );
      return;
    }

    const event = traceRecord.success.event;
    const childKey = trace2ChildKey(traceRecord.success);
    if (childKey === null) {
      return;
    }
    const started = hookStartByChildKey.get(childKey);
    const hookNameFromEvent =
      typeof traceRecord.success.hook_name === "string" ? traceRecord.success.hook_name.trim() : "";
    const hookName = hookNameFromEvent.length > 0 ? hookNameFromEvent : (started?.hookName ?? "");
    if (hookName.length === 0) {
      return;
    }

    if (event === "child_start") {
      if (traceRecord.success.child_class !== "hook") {
        return;
      }
      const now = yield* DateTime.now;
      hookStartByChildKey.set(childKey, { hookName, startedAtMs: DateTime.toEpochMillis(now) });
      yield* addCurrentSpanEvent("git.hook.started", {
        hookName,
      });
      if (progress.onHookStarted) {
        yield* progress.onHookStarted(hookName);
      }
      return;
    }

    if (event === "child_exit" && started) {
      hookStartByChildKey.delete(childKey);
      const code = traceRecord.success.code;
      const exitCode = typeof code === "number" && Number.isInteger(code) ? code : null;
      const now = yield* DateTime.now;
      const durationMs = Math.max(0, DateTime.toEpochMillis(now) - started.startedAtMs);
      yield* addCurrentSpanEvent("git.hook.finished", {
        hookName: started.hookName,
        exitCode,
        durationMs,
      });
      if (progress.onHookFinished) {
        yield* progress.onHookFinished({
          hookName: started.hookName,
          exitCode,
          durationMs,
        });
      }
    }
  });

  // Incremental byte-offset reads avoid O(N^2) full-file re-reads on every fs.watch notification.
  const readTraceDelta = deltaMutex.withPermit(
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (closed) {
          return;
        }
        const pendingLines: string[] = [];
        while (true) {
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => fileHandle.read(readBuffer, 0, readBuffer.length, byteOffset),
            catch: toTraceMonitorError,
          });
          if (bytesRead === 0) {
            break;
          }
          byteOffset += bytesRead;
          const appended = decoder.decode(readBuffer.subarray(0, bytesRead), { stream: true });
          const combined = remainder + appended;
          const lines = combined.split("\n");
          remainder = lines.pop() ?? "";
          for (const line of lines) {
            pendingLines.push(line.replace(/\r$/, ""));
          }
        }
        yield* Effect.forEach(pendingLines, handleTraceLine, { discard: true });
      }),
    ).pipe(Effect.ignore({ log: true })),
  );

  // Finalizer 3 (LIFO: runs AFTER fs.watch fiber stops and BEFORE FileHandle closes):
  // drains remaining trace bytes and flushes TextDecoder without concurrent watcher races.
  const finalizeTrace2Monitor = Effect.fn("finalizeTrace2Monitor")(function* () {
    yield* readTraceDelta;
    yield* deltaMutex.withPermit(
      Effect.gen(function* () {
        const tail = (remainder + decoder.decode()).trim();
        remainder = "";
        if (tail.length > 0) {
          yield* handleTraceLine(tail);
        }
      }),
    );
  });

  yield* Effect.addFinalizer(finalizeTrace2Monitor);

  // Finalizer 4 (LIFO: runs FIRST on scope close): stops the fs.watch fiber cleanly before draining.
  const traceFileName = path.basename(traceFilePath);
  yield* Stream.runForEach(fs.watch(traceFilePath), (event) => {
    const eventPath = event.path;
    const isTargetTraceEvent =
      eventPath === traceFilePath ||
      eventPath === traceFileName ||
      path.basename(eventPath) === traceFileName;
    if (!isTargetTraceEvent) return Effect.void;
    return readTraceDelta;
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  return {
    env: {
      GIT_TRACE2_EVENT: traceFilePath,
    },
    flush: readTraceDelta,
  };
});

const OUTPUT_LINE_SEPARATOR = /\r\n|\r|\n/;
// Bound newline-free output both before and after truncation; oversized lines are not useful to callbacks.
export const MAX_PENDING_LINE_BYTES = 64 * 1024;

/**
 * Collects stream output up to `maxOutputBytes`. When `allowTruncation` is true, returns raw
 * truncated text with `truncated: true` (markers are appended by `runGitStdoutWithOptions`);
 * when false, exceeding `maxOutputBytes` fails with `GitCommandError`.
 */
export const collectOutput = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxOutputBytes: number,
  allowTruncation: boolean,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  keepLineCallbacksAfterTruncation = false,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, GitCommandError> {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const lineDecoder =
    allowTruncation && keepLineCallbacksAfterTruncation && onLine
      ? new TextDecoder("utf-8", { ignoreBOM: true })
      : null;
  let bytes = 0;
  let text = "";
  let lineBuffer = "";
  let droppingOversizedLine = false;
  let truncated = false;

  // Git redraws progress with bare CR; treat it as a line break.
  const emitCompleteLines = Effect.fnUntraced(function* (flush: boolean) {
    let separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    while (separator) {
      const line = lineBuffer.slice(0, separator.index);
      lineBuffer = lineBuffer.slice(separator.index + separator[0].length);
      if (droppingOversizedLine) {
        droppingOversizedLine = false;
      } else if (line.length > 0 && onLine) {
        yield* onLine(line);
      }
      separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    }

    if (flush) {
      const trailing = lineBuffer;
      lineBuffer = "";
      if (!droppingOversizedLine && trailing.length > 0 && onLine) {
        yield* onLine(trailing);
      }
      droppingOversizedLine = false;
    } else if (lineBuffer.length > MAX_PENDING_LINE_BYTES) {
      lineBuffer = "";
      droppingOversizedLine = true;
    }
  });

  const processChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (allowTruncation && truncated) {
      if (lineDecoder) {
        lineBuffer += lineDecoder.decode(chunk, { stream: true });
        yield* emitCompleteLines(false);
      }
      return;
    }
    const nextBytes = bytes + chunk.byteLength;
    if (!allowTruncation && nextBytes > maxOutputBytes) {
      return yield* new GitCommandError({
        ...gitCommandContext(input),
        detail: `Git output exceeded ${maxOutputBytes} bytes and was truncated.`,
        outputLength: nextBytes,
      });
    }

    const chunkToDecode =
      allowTruncation && nextBytes > maxOutputBytes
        ? chunk.subarray(0, Math.max(0, maxOutputBytes - bytes))
        : chunk;
    bytes += chunkToDecode.byteLength;
    truncated = allowTruncation && nextBytes > maxOutputBytes;

    const decoded = decoder.decode(chunkToDecode, { stream: !truncated });
    text += decoded;
    if (onLine) {
      lineBuffer += lineDecoder ? lineDecoder.decode(chunk, { stream: true }) : decoded;
      yield* emitCompleteLines(false);
    }
  });

  yield* Stream.runForEach(stream, processChunk).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new GitCommandError({
          ...gitCommandContext(input),
          detail: "Failed to read Git process output.",
          cause,
        }),
    }),
  );

  const remainder = truncated ? "" : decoder.decode();
  text += remainder;
  if (onLine) {
    // Only flush the decoder that actually fed `lineBuffer` so EOF never double-decodes.
    lineBuffer += lineDecoder ? lineDecoder.decode() : remainder;
    yield* emitCompleteLines(true);
  }
  return {
    text,
    truncated,
  };
});

export interface GitCommandExecutorDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly commandSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly hostPlatform: NodeJS.Platform;
  readonly resolveLockKey: (cwd: string) => Effect.Effect<string | null>;
}

export interface GitCommandExecutor {
  readonly sharedConfigLocks: SharedConfigLockPool;
  readonly withSharedConfigLock: <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly executeRaw: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly executeGitWithStableDiagnostics: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly runGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<void, GitCommandError>;
  readonly runGitStdout: (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit?: boolean,
  ) => Effect.Effect<string, GitCommandError>;
  readonly runGitStdoutWithOptions: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<string, GitCommandError>;
  readonly executeWorktreeList: (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options?: ExecuteGitOptions,
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
  readonly readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"];
  readonly writeConfigValue: GitVcsDriver.GitVcsDriver["Service"]["writeConfigValue"];
  readonly readEmptyTreeHash: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly privateObjectDirectoryEnv: (
    privateObjects: string,
    repositoryObjects: string,
    countObjects: string,
  ) => NodeJS.ProcessEnv;
  readonly adoptPrivateObjects: (
    privateObjects: string,
    repositoryObjects: string,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
}

export function makeGitCommandExecutor(deps: GitCommandExecutorDeps): GitCommandExecutor {
  const { fileSystem, path, commandSpawner, hostPlatform, resolveLockKey } = deps;

  const executeRaw: GitVcsDriver.GitVcsDriver["Service"]["execute"] = Effect.fnUntraced(
    function* (input) {
      const commandInput = {
        ...input,
        args: [...input.args],
      } as const;
      const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const appendTruncationMarker = input.appendTruncationMarker ?? false;

      const runGitCommand = Effect.fn("runGitCommand")(function* () {
        const trace2Monitor = yield* createTrace2Monitor(commandInput, input.progress).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        const hostEnv = yield* HostProcess.Environment;
        const sanitizedHostEnv = stripElectronRunAsNodeFromEnv(hostEnv, hostPlatform);
        const mergedEnv: NodeJS.ProcessEnv = {
          ...sanitizedHostEnv,
          ...unsetInheritedRepositoryEnv(sanitizedHostEnv, hostPlatform),
          // English diagnostics without overriding LC_CTYPE or LC_ALL, which hooks inherit.
          LANGUAGE: "C",
          // Concurrent status polls must not take index.lock to save refreshed indexes.
          GIT_OPTIONAL_LOCKS: "0",
          ...input.env,
          ...trace2Monitor.env,
        };
        const baseEnv = stripElectronRunAsNodeFromEnv(mergedEnv, hostPlatform);
        const env = { ...baseEnv, ...explicitBareRepositoryEnv(baseEnv, hostPlatform) };
        const spawnEnv = { ...env, ...windowsLongPathConfigEnv(hostPlatform, env) };
        const resolved = yield* resolveSpawnCommand("git", commandInput.args, { env: spawnEnv });
        const spawnError = (cause: unknown) =>
          new GitCommandError({
            ...gitCommandContext(commandInput),
            detail: "Failed to spawn Git process.",
            cause,
          });
        const child = yield* commandSpawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              cwd: commandInput.cwd,
              env: spawnEnv,
              ...(resolved.shell ? { shell: true } : {}),
              // SIGTERM first lets git remove its lock files; SIGKILL ends one that ignores it.
              forceKillAfter: "1 second",
              ...(!resolved.shell &&
              runsGitWithoutConsole(hostPlatform, resolved.command, resolved.args)
                ? { detached: true, windowsHide: true }
                : {}),
            }),
          )
          .pipe(
            Effect.mapError(spawnError),
            // Synchronous spawn throws (such as E2BIG) arrive as defects.
            Effect.catchDefect((cause) => Effect.fail(spawnError(cause))),
          );

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectOutput(
              commandInput,
              child.stdout,
              maxOutputBytes,
              appendTruncationMarker,
              input.progress?.onStdoutLine,
              input.keepLineCallbacksAfterTruncation,
            ),
            collectOutput(
              commandInput,
              child.stderr,
              maxOutputBytes,
              appendTruncationMarker,
              input.progress?.onStderrLine,
              input.keepLineCallbacksAfterTruncation,
            ),
            child.exitCode.pipe(
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    ...gitCommandContext(commandInput),
                    detail: "Failed to read Git process exit code.",
                    cause,
                  }),
              ),
            ),
            input.stdin === undefined
              ? Effect.void
              : Stream.run(Stream.encodeText(Stream.make(input.stdin)), child.stdin).pipe(
                  Effect.mapError(
                    (cause) =>
                      new GitCommandError({
                        ...gitCommandContext(commandInput),
                        detail: "Failed to write Git process input.",
                        cause,
                      }),
                  ),
                ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const));
        yield* trace2Monitor.flush;

        if (!input.allowNonZeroExit && exitCode !== 0) {
          const reason = classifyGitFailure(stderr.text);
          return yield* new GitCommandError({
            ...gitCommandContext(commandInput),
            ...(reason === null ? {} : { reason }),
            detail: gitFailureDetail(reason),
            exitCode,
            stdoutLength: stdout.text.length,
            stderrLength: stderr.text.length,
          });
        }

        return {
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies GitVcsDriver.ExecuteGitResult;
      });

      const execution = runGitCommand().pipe(Effect.scoped);
      if (timeoutMs === null) {
        return yield* execution;
      }

      return yield* execution.pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap((result) =>
          Effect.fromOption(
            result,
            () =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Git command timed out.",
              }),
          ),
        ),
      );
    },
  );

  const sharedConfigLocks = createSharedConfigLockPool();
  const withSharedConfigLock = <A, E>(cwd: string, effect: Effect.Effect<A, E>) =>
    resolveLockKey(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((lockKey) => {
        if (lockKey === null) return effect;
        return sharedConfigLocks.withLock(lockKey, effect);
      }),
    );

  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    executeRaw(input).pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: input.operation,
        },
      }),
      (execution) =>
        input.timeoutMs === null || (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) > DEFAULT_TIMEOUT_MS
          ? execution
          : Effect.gen(function* () {
              const lane = (yield* BackgroundGitWork) ? backgroundGitProcesses : gitProcesses;
              return yield* lane.withPermits(1)(execution);
            }),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
        },
      }),
      // Outside the process permit: resolving the repository may itself need one.
      (execution) =>
        input.writesSharedConfig ? withSharedConfigLock(input.cwd, execution) : execution,
    );

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    execute({
      operation,
      cwd,
      args,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      allowNonZeroExit: true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options.keepLineCallbacksAfterTruncation
        ? { keepLineCallbacksAfterTruncation: true }
        : {}),
      ...(options.progress ? { progress: options.progress } : {}),
      ...(options.writesSharedConfig ? { writesSharedConfig: true } : {}),
    }).pipe(
      Effect.flatMap((result) => {
        if (options.allowNonZeroExit || result.exitCode === 0) {
          return Effect.succeed(result);
        }
        const reason = classifyGitFailure(result.stderr);
        return Effect.fail(
          new GitCommandError({
            ...gitCommandContext({ operation, cwd, args }),
            ...(reason === null ? {} : { reason }),
            detail: options.fallbackErrorDetail ?? gitFailureDetail(reason),
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
        );
      }),
    );

  const executeGitWithStableDiagnostics = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    executeGit(operation, cwd, args, {
      ...options,
      env: {
        ...options.env,
        // English diagnostics without overriding LC_CTYPE, which hooks inherit.
        LANGUAGE: "C",
      },
    });

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<void, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(Effect.asVoid);

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  const runGitStdoutWithOptions = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(
      Effect.map((result) =>
        options.appendTruncationMarker && result.stdoutTruncated
          ? `${result.stdout}${OUTPUT_TRUNCATED_MARKER}`
          : result.stdout,
      ),
    );

  // Pre-2.36 Git rejects worktree list -z; normalize its line fallback to NUL records.
  const executeWorktreeList = Effect.fn("executeWorktreeList")(function* (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options: ExecuteGitOptions = {},
  ) {
    const args = [...gitArgs, "worktree", "list", "--porcelain"];
    const result = yield* executeGit(operation, cwd, [...args, "-z"], {
      ...options,
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) return result;
    const lineResult = yield* executeGit(operation, cwd, args, options);
    return { ...lineResult, stdout: lineResult.stdout.replaceAll("\n", "\0") };
  });

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], true).pipe(
      Effect.map((stdout) => stdout.trim()),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  const writeConfigValue: GitVcsDriver.GitVcsDriver["Service"]["writeConfigValue"] = Effect.fn(
    "writeConfigValue",
  )(function* (input) {
    yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.writeConfigValue",
      input.cwd,
      ["config", input.key, input.value],
      { writesSharedConfig: true },
    ).pipe(retryWhileConfigLocked);
  });

  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    // `--stdin` with empty input avoids Windows Git prefixing relative `NUL` in subdirectories.
    const stdout = yield* runGitStdoutWithOptions(
      "GitVcsDriver.review.emptyTree",
      cwd,
      ["hash-object", "-t", "tree", "--stdin"],
      { stdin: "" },
    );
    return stdout.trim();
  });

  // Makes Git write new objects to `privateObjects` and read the repository's. Lists every object
  // directory Git resolved (`count-objects -v` output) flat, since nesting the repository's objects
  // one level deeper can pass Git's depth limit.
  const privateObjectDirectoryEnv = (
    privateObjects: string,
    repositoryObjects: string,
    countObjects: string,
  ) => {
    // Git prints an entry C-quoted when it needs quoting; quote the rest the same way, so a
    // path holding the list separator stays one entry (Git 2.11.1+).
    const quoted = (entry: string) =>
      entry.startsWith('"') ? entry : `"${entry.replace(/[\\"]/g, "\\$&")}"`;
    const alternates = [
      repositoryObjects,
      ...countObjects
        .split("\n")
        .flatMap((line) =>
          line.startsWith("alternate: ") ? [line.slice("alternate: ".length)] : [],
        ),
    ];
    return {
      GIT_OBJECT_DIRECTORY: privateObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates
        .map(quoted)
        .join(hostPlatform === "win32" ? ";" : ":"),
    } satisfies NodeJS.ProcessEnv;
  };

  // Moves finished packs and loose objects into the repository, as Git's own quarantine does. A
  // pack's index goes last: Git reads a pack as soon as it sees the index.
  const adoptPrivateObjects = Effect.fn("GitVcsDriver.adoptPrivateObjects")(function* (
    privateObjects: string,
    repositoryObjects: string,
  ) {
    for (const directory of yield* fileSystem.readDirectory(privateObjects)) {
      if (directory !== "pack" && !/^[0-9a-f]{2}$/.test(directory)) continue;
      const names = (yield* fileSystem.readDirectory(path.join(privateObjects, directory)))
        .filter((name) => !name.startsWith("tmp_"))
        .toSorted((a, b) => Number(a.endsWith(".idx")) - Number(b.endsWith(".idx")));
      if (names.length === 0) continue;
      yield* fileSystem.makeDirectory(path.join(repositoryObjects, directory), { recursive: true });
      for (const name of names) {
        const source = path.join(privateObjects, directory, name);
        const target = path.join(repositoryObjects, directory, name);
        if (yield* fileSystem.exists(target)) continue;
        // On Windows, racing another writer on a read-only loose object surfaces as EPERM/EACCES/EBUSY.
        // Content-addressed objects are immutable, so an already-present target is lossless.
        yield* fileSystem.rename(source, target).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const code = extractErrnoCode(error);
              if (
                (code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
                (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)))
              ) {
                return;
              }
              return yield* error;
            }),
          ),
        );
      }
    }
  });

  return {
    sharedConfigLocks,
    withSharedConfigLock,
    executeRaw,
    execute,
    executeGit,
    executeGitWithStableDiagnostics,
    runGit,
    runGitStdout,
    runGitStdoutWithOptions,
    executeWorktreeList,
    readConfigValue,
    writeConfigValue,
    readEmptyTreeHash,
    privateObjectDirectoryEnv,
    adoptPrivateObjects,
  };
}
