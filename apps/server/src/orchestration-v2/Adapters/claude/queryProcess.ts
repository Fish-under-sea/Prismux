import type {
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- SDK 需要 Node.js 原生子进程句柄。
import * as NodeChildProcess from "node:child_process";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { signalProcessGroup } from "@prismux/provider-core/server/processGroup";

export const CLAUDE_SCRIPT_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx"];
// Matches the stderr tail the SDK keeps for a CLI it spawns itself.
export const CLAUDE_STDERR_TAIL_LENGTH = 2_048;
// The process group is killed on exit, so its stderr closes promptly.
export const CLAUDE_STDERR_DRAIN_TIMEOUT = Duration.seconds(1);
// How often the CLI's process tree is recorded when no agent scope will stop what it leaves.
export const CLAUDE_DESCENDANT_POLL = "1 second";
// Claude Code's answer to a --resume whose session store is gone, as a result error and on stderr.
export const CLAUDE_CONVERSATION_NOT_FOUND = "No conversation found with session ID:";

// fd 4 gates the launch until the server has recorded the process it is about to become.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "read -r _ <&4 || exit 1",
  "exec 4<&-",
  "{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

/**
 * Kill the CLI's group on exit to stop MCP grandchildren; `onExit` stops its agent scope for
 * setsid daemons. The CLI keeps working after its pipes close, so a watcher stops the group on
 * EOF from a pipe only this server holds, including when the server crashes. `register` records
 * the CLI before it may run, so a restarted server can reap it if the watcher did not.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  onExit?: () => void,
  onStderr: (text: string) => void = () => {},
  onStderrClose: () => void = () => {},
  register?: (pid: number) => () => void,
): ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid"> {
  // Relative to the server's cwd, as a native cwd is; the `./` keeps CDPATH out of it.
  const cwd = options.cwd ?? ".";
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      CLAUDE_GROUP_WATCH_SCRIPT,
      "prismux-claude",
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      options.command,
      ...options.args,
    ],
    {
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  let forget: (() => void) | undefined;
  // Always drained, so a chatty CLI never blocks on a full stderr pipe.
  child.stderr?.setEncoding("utf8").on("data", onStderr).once("close", onStderrClose);
  child.once("exit", () => {
    try {
      signalProcessGroup(child.pid ?? 0, "SIGKILL");
    } catch {}
    try {
      forget?.();
    } catch {}
    onExit?.();
  });
  const gate = child.stdio[4];
  if (child.pid !== undefined && gate !== null && gate !== undefined && "end" in gate) {
    try {
      forget = register?.(child.pid);
      gate.on("error", () => child.kill("SIGKILL"));
      gate.end("ready\n");
    } catch (cause) {
      child.kill("SIGKILL");
      gate.destroy();
      throw cause;
    }
  }
  // Node's typings make stdin and stdout nullable once stdio has a fourth entry; both are pipes.
  return child as ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid">;
}

interface ClaudeProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly started: string;
}

/** Parses `ps -A -o pid=,ppid=,pgid=,lstart=`; pid plus start time tells a process from a reused pid. */
export function parseClaudeProcessTable(table: string): ReadonlyArray<ClaudeProcessRow> {
  return table.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, ...started] = line.trim().split(/\s+/);
    const row = {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      started: started.join(" "),
    };
    return Number.isSafeInteger(row.pid) &&
      Number.isSafeInteger(row.ppid) &&
      Number.isSafeInteger(row.pgid) &&
      row.started
      ? [row]
      : [];
  });
}

// A job leading its own group takes the processes it started since with it.
export function killClaudeDescendant(row: ClaudeProcessRow) {
  try {
    if (row.pgid === row.pid) signalProcessGroup(row.pid, "SIGKILL");
    else process.kill(row.pid, "SIGKILL");
  } catch {}
}

function claudeDescendants(
  rows: ReadonlyArray<ClaudeProcessRow>,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ClaudeProcessRow> {
  const children = Map.groupBy(rows, (row) => row.ppid);
  const found: Array<ClaudeProcessRow> = [];
  const seen = new Set<number>(rootPids);
  const pending = [...rootPids];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      pending.push(child.pid);
    }
  }
  return found;
}

/** What a CLI started, by pid and start time, recorded from each process table read while it runs. */
export function makeClaudeDescendantTracker(
  cliPid: number,
  readProcessTable: Effect.Effect<ReadonlyArray<ClaudeProcessRow>>,
) {
  const tracked = new Map<string, ClaudeProcessRow>();
  const identity = (row: ClaudeProcessRow) => `${row.pid} ${row.started}`;
  // The poll, a session close and the exit read one at a time, so each table is newer than all
  // recorded here, and a pid and start time it no longer lists never run again.
  const reading = Semaphore.makeUnsafe(1);
  // After exit the CLI's pid may belong to an unrelated process, so only tracked jobs are roots.
  const refresh = Effect.fn("ClaudeAgentSdkQueryRunner.trackDescendants")(
    function* (cliRunning: boolean) {
      const rows = yield* readProcessTable;
      const running = new Set(rows.map(identity));
      // `ps -A` lists itself, so no rows is a failed read.
      if (rows.length === 0) return running;
      const roots = cliRunning ? [cliPid] : [];
      for (const [key, row] of tracked) {
        if (running.has(key)) roots.push(row.pid);
        else tracked.delete(key);
      }
      for (const row of claudeDescendants(rows, roots)) tracked.set(identity(row), row);
      return running;
    },
    (effect) => reading.withPermits(1)(effect),
  );
  return {
    tracked: tracked as ReadonlyMap<string, ClaudeProcessRow>,
    refresh: refresh(true).pipe(Effect.asVoid),
    /** Reads the table after the CLI exited: what it left that is still the same process. */
    leftovers: refresh(false).pipe(
      Effect.map((running) => [...tracked.values()].filter((row) => running.has(identity(row)))),
    ),
  };
}
