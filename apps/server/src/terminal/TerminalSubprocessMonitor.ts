import type { ResourceMonitorProcessTableEntry } from "@prismux/core-contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ProcessRunner from "../processRunner.ts";

export const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 1_000;
export const MAX_SUBPROCESS_POLL_INTERVAL_MS = 60_000;
// `ps` and WMI can take seconds on a loaded host and their tables are still
// valid then; the timeout only ends a query that is truly stuck.
export const PROCESS_TABLE_QUERY_TIMEOUT = "15 seconds";
// closeIdle queries while holding the thread lock, so it keeps a short budget
// rather than stalling other operations on that thread behind a slow table.
export const CLOSE_IDLE_QUERY_TIMEOUT = { posix: "1 second", win32: "1500 millis" } as const;
// Discover children started without terminal input or output.
export const QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS = 30;
export const MAX_TERMINAL_LABEL_LENGTH = 128;

export class TerminalSubprocessCheckError extends Schema.TaggedError<TerminalSubprocessCheckError>()(
  "TerminalSubprocessCheckError",
  {
    cause: Schema.optional(Schema.Defect()),
    command: Schema.Literals(["powershell", "ps", "resource-monitor"]),
    exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
    timedOut: Schema.optional(Schema.Boolean),
    stdoutTruncated: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    const details = [
      this.exitCode !== undefined && this.exitCode !== null ? `exit code ${this.exitCode}` : null,
      this.timedOut ? "timed out" : null,
      this.stdoutTruncated ? "output truncated" : null,
    ]
      .filter((detail) => detail !== null)
      .join(", ");
    return `Failed to inspect terminal subprocesses with ${this.command}${details.length > 0 ? ` (${details})` : ""}`;
  }
}

export interface TerminalSubprocessInspectResult {
  readonly hasRunningSubprocess: boolean;
  readonly childCommand: string | null;
  readonly processIds: ReadonlyArray<number>;
}

export interface TerminalSubprocessInspector {
  (
    terminalPid: number,
    shell: string | null,
  ): Effect.Effect<TerminalSubprocessInspectResult, TerminalSubprocessCheckError>;
}

export interface TerminalProcessTableSnapshot {
  readonly childrenByParent: ReadonlyMap<number, ReadonlyArray<number>>;
  readonly commandById: ReadonlyMap<number, string>;
}

export interface SubprocessInspectorAcquisition {
  readonly inspector: Result.Result<TerminalSubprocessInspector, TerminalSubprocessCheckError>;
  readonly snapshotSucceeded: boolean;
  readonly queryElapsedMs: number;
}

export function truncateTerminalWireLabel(value: string): string {
  if (value.length <= MAX_TERMINAL_LABEL_LENGTH) return value;
  return value.slice(0, MAX_TERMINAL_LABEL_LENGTH);
}

export function normalizeChildCommandName(raw: string, platform: NodeJS.Platform): string | null {
  let trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("(") && trimmed.endsWith(")"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  // Process names and macOS `comm` paths can contain spaces ("Google Chrome").
  const separators = platform === "win32" ? /[\\/]/ : /\//;
  const base = (trimmed.split(separators).at(-1) ?? trimmed).trim();
  const withoutExe =
    platform === "win32" && base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
  return withoutExe.length > 0 ? withoutExe : null;
}

// Idles at least four times as long as the last fallback query took, so a slow
// process table never keeps the poll loop busy most of the time.
export function subprocessSnapshotPollDelayMs(
  pollIntervalMs: number,
  failureCount: number,
  queryElapsedMs: number,
): number {
  return Math.min(
    Math.max(pollIntervalMs * 2 ** failureCount, queryElapsedMs * 4),
    MAX_SUBPROCESS_POLL_INTERVAL_MS,
  );
}

export function parsePosixProcessTable(stdout: string): TerminalProcessTableSnapshot {
  const childrenByParent = new Map<number, number[]>();
  const commandById = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/g)) {
    // The final comm column can contain spaces; only the first two tokens are structural.
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    commandById.set(pid, (match[3] ?? "").trim());
    const children = childrenByParent.get(ppid) ?? [];
    children.push(pid);
    childrenByParent.set(ppid, children);
  }
  return { childrenByParent, commandById };
}

export function processTableSnapshotFromProcesses(
  processes: ReadonlyArray<ResourceMonitorProcessTableEntry>,
): TerminalProcessTableSnapshot {
  const childrenByParent = new Map<number, number[]>();
  const commandById = new Map<number, string>();
  for (const process of processes) {
    const { pid, ppid: parentPid, name } = process;
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) continue;
    commandById.set(pid, name.trim());
    const children = childrenByParent.get(parentPid) ?? [];
    children.push(pid);
    childrenByParent.set(parentPid, children);
  }
  return { childrenByParent, commandById };
}

// A root with one of these names is still an interactive shell, e.g. after `.bashrc` runs `exec zsh`.
const INTERACTIVE_SHELL_NAMES = new Set([
  "bash",
  "zsh",
  "fish",
  "sh",
  "dash",
  "ksh",
  "mksh",
  "tcsh",
  "csh",
  "nu",
]);

export function deriveSubprocessInspectResult(
  snapshot: TerminalProcessTableSnapshot,
  terminalPid: number,
  shell: string | null,
  platform: NodeJS.Platform,
  foregroundProcessGroup?: number | null,
): TerminalSubprocessInspectResult {
  const commandName = (pid: number) =>
    normalizeChildCommandName(snapshot.commandById.get(pid) ?? "", platform);
  const shellName = commandName(terminalPid);
  // `exec <command>` replaces the shell, leaving the command itself as the root.
  const rootIsCommand =
    platform !== "win32" &&
    shell !== null &&
    shellName !== null &&
    shellName !== normalizeChildCommandName(shell, platform) &&
    !INTERACTIVE_SHELL_NAMES.has(shellName.replace(/^-/, ""));
  // Async prompt themes fork childless shell helpers that are not user commands;
  // a foreground job owns the terminal's process group, and an unknown one counts as foreground.
  const childPid = rootIsCommand
    ? terminalPid
    : (snapshot.childrenByParent.get(terminalPid) ?? []).find(
        (pid) =>
          shellName === null ||
          commandName(pid) !== shellName ||
          (snapshot.childrenByParent.get(pid)?.length ?? 0) > 0 ||
          (foregroundProcessGroup !== undefined && foregroundProcessGroup !== terminalPid),
      );
  if (childPid === undefined) {
    return { hasRunningSubprocess: false, childCommand: null, processIds: [] };
  }
  const processIds = new Set<number>([terminalPid]);
  const pending = [terminalPid];
  while (pending.length > 0) {
    const parentPid = pending.pop();
    if (parentPid === undefined) continue;
    for (const pid of snapshot.childrenByParent.get(parentPid) ?? []) {
      if (processIds.has(pid)) continue;
      processIds.add(pid);
      pending.push(pid);
    }
  }
  const normalized = commandName(childPid);
  return {
    hasRunningSubprocess: true,
    childCommand: normalized ? truncateTerminalWireLabel(normalized) : null,
    processIds: [...processIds],
  };
}

// Field 8 of /proc/<pid>/stat is the tty's foreground process group; comm (field 2) may hold spaces or parens.
export function parseProcStatForegroundProcessGroup(stat: string): number | null {
  const tpgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[5]);
  return Number.isInteger(tpgid) ? tpgid : null;
}

const POSIX_PS_ABSOLUTE_PATHS = ["/bin/ps", "/usr/bin/ps"] as const;

// Resolve ps once; bare-name spawns repeatedly probe long PATHs during one-second polling.
const resolvePosixPsCommand = Effect.fn("terminal.resolvePosixPsCommand")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  for (const candidate of POSIX_PS_ABSOLUTE_PATHS) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) return candidate;
  }
  return "ps";
});

const posixProcessTableSnapshot = Effect.fn("terminal.posixProcessTableSnapshot")(function* (
  psCommand: string,
  timeout: Duration.Input,
): Effect.fn.Return<
  TerminalProcessTableSnapshot,
  TerminalSubprocessCheckError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const result = yield* processRunner
    .run({
      command: psCommand,
      args: ["-eo", "pid=,ppid=,comm="],
      timeout,
      maxOutputBytes: 524_288,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new TerminalSubprocessCheckError({
            cause,
            command: "ps",
          }),
      ),
    );
  if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
    // Reject partial tables; treating them as authoritative would clear process ids and mark terminals idle.
    return yield* new TerminalSubprocessCheckError({
      command: "ps",
      exitCode: result.code,
      timedOut: result.timedOut,
      stdoutTruncated: result.stdoutTruncated,
    });
  }
  return parsePosixProcessTable(result.stdout);
});

const windowsProcessTableSnapshot = Effect.fn("terminal.windowsProcessTableSnapshot")(function* (
  timeout: Duration.Input,
): Effect.fn.Return<
  TerminalProcessTableSnapshot,
  TerminalSubprocessCheckError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const command =
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { Write-Output "$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)" }';
  const result = yield* processRunner
    .run({
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
      timeout,
      maxOutputBytes: 262_144,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.mapError(
        (cause) => new TerminalSubprocessCheckError({ cause, command: "powershell" }),
      ),
    );
  if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
    return yield* new TerminalSubprocessCheckError({
      command: "powershell",
      exitCode: result.code,
      timedOut: result.timedOut,
      stdoutTruncated: result.stdoutTruncated,
    });
  }
  const processes = result.stdout.split(/\r?\n/g).flatMap((line) => {
    const [pidRaw, ppidRaw, name = ""] = line.trim().split("|", 3);
    const pid = Number(pidRaw);
    const ppid = Number(ppidRaw);
    return Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) ? [{ pid, ppid, name }] : [];
  });
  return processTableSnapshotFromProcesses(processes);
});

export interface SubprocessInspectorFactoryOptions {
  readonly platform: NodeJS.Platform;
  readonly subprocessInspector?: TerminalSubprocessInspector | undefined;
  readonly processTable?:
    | Effect.Effect<ReadonlyArray<ResourceMonitorProcessTableEntry>, TerminalSubprocessCheckError>
    | undefined;
  readonly foregroundProcessGroup?:
    | ((terminalPid: number) => Effect.Effect<number | null>)
    | undefined;
}

export const makeSubprocessInspectorFactory = Effect.fn("terminal.makeSubprocessInspectorFactory")(
  function* (
    options: SubprocessInspectorFactoryOptions,
  ): Effect.fn.Return<
    (fallbackTimeout: Duration.Input) => Effect.Effect<SubprocessInspectorAcquisition>,
    never,
    FileSystem.FileSystem | ProcessRunner.ProcessRunner
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const { platform } = options;

    // Share one process table per poll; per-terminal scans can exhaust PIDs on busy hosts.
    // Timed on success and failure so the poll loop can pace the next query.
    const posixPsCommand = platform === "win32" ? undefined : yield* resolvePosixPsCommand();
    const fallbackProcessTableSnapshot = (timeout: Duration.Input) =>
      (posixPsCommand === undefined
        ? windowsProcessTableSnapshot(timeout)
        : posixProcessTableSnapshot(posixPsCommand, timeout)
      ).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.result,
        Effect.timed,
        Effect.map(([elapsed, snapshot]) => ({
          snapshot,
          queryElapsedMs: Duration.toMillis(elapsed),
        })),
      );

    // `fallbackTimeout` only bounds the ps/WMI fallback; a native process table
    // or custom inspector is unaffected.
    const fetchProcessTableSnapshot = (
      fallbackTimeout: Duration.Input,
    ): Effect.Effect<{
      readonly snapshot: Result.Result<TerminalProcessTableSnapshot, TerminalSubprocessCheckError>;
      readonly snapshotSucceeded: boolean;
      readonly queryElapsedMs: number;
    }> =>
      options.processTable
        ? options.processTable.pipe(
            Effect.map((entries) => ({
              snapshot: Result.succeed(processTableSnapshotFromProcesses(entries)),
              snapshotSucceeded: true,
              queryElapsedMs: 0,
            })),
            Effect.catch(() =>
              fallbackProcessTableSnapshot(fallbackTimeout).pipe(
                Effect.map((fallback) => ({ ...fallback, snapshotSucceeded: false })),
              ),
            ),
          )
        : fallbackProcessTableSnapshot(fallbackTimeout).pipe(
            Effect.map((fallback) => ({
              ...fallback,
              snapshotSucceeded: Result.isSuccess(fallback.snapshot),
            })),
          );

    const foregroundProcessGroup =
      options.foregroundProcessGroup ??
      ((terminalPid: number) =>
        platform === "linux"
          ? fileSystem.readFileString(`/proc/${terminalPid}/stat`).pipe(
              Effect.map(parseProcStatForegroundProcessGroup),
              Effect.orElseSucceed(() => null),
            )
          : processRunner
              .run({
                command: posixPsCommand ?? "ps",
                args: ["-o", "tpgid=", "-p", String(terminalPid)],
                timeout: CLOSE_IDLE_QUERY_TIMEOUT.posix,
                timeoutBehavior: "timedOutResult",
              })
              .pipe(
                Effect.map((result) => {
                  const tpgid = Number(result.stdout.trim());
                  return result.code === 0 &&
                    !result.timedOut &&
                    Number.isInteger(tpgid) &&
                    tpgid > 0
                    ? tpgid
                    : null;
                }),
                Effect.orElseSucceed(() => null),
              ));

    const customSubprocessInspector = options.subprocessInspector;

    return (fallbackTimeout: Duration.Input): Effect.Effect<SubprocessInspectorAcquisition> =>
      customSubprocessInspector !== undefined
        ? Effect.succeed({
            inspector: Result.succeed(customSubprocessInspector),
            snapshotSucceeded: true,
            queryElapsedMs: 0,
          })
        : Effect.map(
            fetchProcessTableSnapshot(fallbackTimeout),
            ({ snapshot, snapshotSucceeded, queryElapsedMs }) => ({
              inspector: Result.map(
                snapshot,
                (table): TerminalSubprocessInspector =>
                  (terminalPid, shell) => {
                    const result = deriveSubprocessInspectResult(
                      table,
                      terminalPid,
                      shell,
                      platform,
                    );
                    // Only shell-named childless children are ambiguous; read the foreground group for those alone.
                    if (
                      result.hasRunningSubprocess ||
                      platform === "win32" ||
                      (table.childrenByParent.get(terminalPid)?.length ?? 0) === 0
                    ) {
                      return Effect.succeed(result);
                    }
                    return Effect.map(foregroundProcessGroup(terminalPid), (group) =>
                      deriveSubprocessInspectResult(table, terminalPid, shell, platform, group),
                    );
                  },
              ),
              snapshotSucceeded,
              queryElapsedMs,
            }),
          );
  },
);

export interface SubprocessPollSession {
  readonly threadId: string;
  readonly terminalId: string;
  readonly pid: number | null;
  readonly shell: string | null;
  readonly status: string;
  readonly process: object | null;
  readonly hasRunningSubprocess: boolean;
}

interface QuietTerminalSession {
  readonly process: object | null;
  readonly mark: number;
  readonly idleSnapshots: number;
}

export interface SubprocessPollingLoopOptions<Session extends SubprocessPollSession> {
  readonly acquireSubprocessInspector: (
    fallbackTimeout: Duration.Input,
  ) => Effect.Effect<SubprocessInspectorAcquisition>;
  readonly pollIntervalMs: number;
  readonly workerScope: Scope.Scope;
  readonly hasRunningSessions: Effect.Effect<boolean>;
  readonly listRunningSessions: Effect.Effect<
    ReadonlyArray<{
      readonly session: Session;
      readonly terminalPid: number;
      readonly process: object | null;
      readonly mark: number;
    }>
  >;
  readonly getActivityMark: (session: Session) => number;
  readonly registerTerminalProcesses: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
  readonly applyActivityUpdate: (
    candidate: {
      readonly session: Session;
      readonly terminalPid: number;
      readonly process: object | null;
    },
    next: TerminalSubprocessInspectResult,
  ) => Effect.Effect<boolean>;
}

export const startSubprocessPollingLoop = Effect.fn("terminal.startSubprocessPollingLoop")(
  function* <Session extends SubprocessPollSession>(
    options: SubprocessPollingLoopOptions<Session>,
  ) {
    // Two unchanged snapshots cover children forked just after the first snapshot.
    // Process identity prevents a restarted shell from inheriting quiet state.
    let quietSessions = new WeakMap<Session, QuietTerminalSession>();
    let skippedQuietTicks = 0;

    const isQuiet = (session: Session) => {
      const quiet = quietSessions.get(session);
      return (
        quiet !== undefined &&
        quiet.idleSnapshots === 2 &&
        quiet.process === session.process &&
        quiet.mark === options.getActivityMark(session) &&
        !session.hasRunningSubprocess
      );
    };

    const pollSubprocessActivity = Effect.fn("terminal.pollSubprocessActivity")(function* () {
      const runningSessions = yield* options.listRunningSessions;
      if (runningSessions.length === 0) {
        return { snapshotSucceeded: true, queryElapsedMs: 0 };
      }
      if (
        runningSessions.every(({ session }) => isQuiet(session)) &&
        skippedQuietTicks < QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS - 1
      ) {
        skippedQuietTicks += 1;
        return { snapshotSucceeded: true, queryElapsedMs: 0 };
      }
      skippedQuietTicks = 0;

      const { inspector, snapshotSucceeded, queryElapsedMs } =
        yield* options.acquireSubprocessInspector(PROCESS_TABLE_QUERY_TIMEOUT);
      if (Result.isFailure(inspector)) {
        yield* Effect.logWarning("failed to snapshot processes for terminal subprocess polling", {
          reason: inspector.failure,
        });
        quietSessions = new WeakMap();
        return { snapshotSucceeded: false, queryElapsedMs };
      }

      const subprocessInspector = inspector.success;
      const checkSubprocessActivity = Effect.fn("terminal.checkSubprocessActivity")(function* (
        candidate: (typeof runningSessions)[number],
      ) {
        const { session, terminalPid, process } = candidate;
        let mark = candidate.mark;
        const previous = quietSessions.get(session);
        quietSessions.delete(session);
        const inspectResult = yield* subprocessInspector(terminalPid, session.shell).pipe(
          Effect.asSome,
          Effect.catch((reason) =>
            Effect.logWarning("failed to check terminal subprocess activity", {
              threadId: session.threadId,
              terminalId: session.terminalId,
              terminalPid,
              reason,
            }).pipe(Effect.as(Option.none<TerminalSubprocessInspectResult>())),
          ),
        );

        if (
          Option.isNone(inspectResult) ||
          session.status !== "running" ||
          session.pid !== terminalPid ||
          session.process !== process
        ) {
          return;
        }

        const next = inspectResult.value;
        yield* options.registerTerminalProcesses({
          threadId: session.threadId,
          terminalId: session.terminalId,
          processIds: next.processIds,
        });

        const published = yield* options.applyActivityUpdate(
          { session, terminalPid, process },
          next,
        );
        if (published) {
          // Only this poll's own event may advance the mark without waking it.
          mark += 1;
        }

        if (
          snapshotSucceeded &&
          !next.hasRunningSubprocess &&
          session.status === "running" &&
          session.pid === terminalPid &&
          session.process === process &&
          options.getActivityMark(session) === mark
        ) {
          quietSessions.set(session, {
            process,
            mark,
            idleSnapshots: previous?.process === process && previous.mark === mark ? 2 : 1,
          });
        }
      });

      yield* Effect.forEach(runningSessions, checkSubprocessActivity, {
        concurrency: "unbounded",
        discard: true,
      });

      return { snapshotSucceeded, queryElapsedMs };
    });

    let subprocessSnapshotFailureCount = 0;
    yield* Effect.forever(
      options.hasRunningSessions.pipe(
        Effect.flatMap((active) =>
          active
            ? pollSubprocessActivity().pipe(
                Effect.flatMap(({ snapshotSucceeded, queryElapsedMs }) => {
                  subprocessSnapshotFailureCount = snapshotSucceeded
                    ? 0
                    : Math.min(subprocessSnapshotFailureCount + 1, 30);
                  const delayMs = subprocessSnapshotPollDelayMs(
                    options.pollIntervalMs,
                    subprocessSnapshotFailureCount,
                    queryElapsedMs,
                  );
                  return Effect.sleep(delayMs);
                }),
              )
            : Effect.sync(() => {
                subprocessSnapshotFailureCount = 0;
              }).pipe(Effect.flatMap(() => Effect.sleep(options.pollIntervalMs))),
        ),
      ),
    ).pipe(Effect.forkIn(options.workerScope));
  },
);
