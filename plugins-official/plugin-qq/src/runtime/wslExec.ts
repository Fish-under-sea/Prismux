import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

/**
 * 防止单元测试在宿主机 Windows 上误触发真实 `wsl.exe` 命令（特别是 `stop.sh`），
 * 避免开发/CI 跑单测时意外杀停用户正在运行的生产 WSL NeroNet 实例。
 * 若需在集成测试中显式调用真实 WSL，可设置 `PRISMUX_QQ_ALLOW_LIVE_WSL_IN_TESTS=1`。
 */
export function isLiveWslBlockedByTestGuard(): boolean {
  if (process.env["PRISMUX_QQ_DISABLE_LIVE_WSL"] === "1") {
    return true;
  }
  const isNodeTestRunner =
    Boolean(process.env["NODE_TEST_CONTEXT"]) ||
    process.execArgv.some((arg) => arg === "--test" || arg.startsWith("--test-"));
  return isNodeTestRunner && process.env["PRISMUX_QQ_ALLOW_LIVE_WSL_IN_TESTS"] !== "1";
}

function assertLiveWslAllowedInProcess(allowInTest?: boolean): void {
  if (!allowInTest && isLiveWslBlockedByTestGuard()) {
    throw new Error(
      "LIVE_WSL_BLOCKED_IN_TEST: Live wsl.exe execution is blocked under test runner (set PRISMUX_QQ_ALLOW_LIVE_WSL_IN_TESTS=1 to opt in explicitly).",
    );
  }
}

/**
 * 返回独立于 Prismux 安装目录的中性工作目录，避免 `wsl.exe` / 脱离式 `wslhost.exe`
 * 继承 `$INSTDIR\resources\prismux-daemon` 目录句柄从而阻塞 Windows NSIS 覆盖升级。
 */
export function resolveNeutralWslCwd(): string {
  return NodeOS.tmpdir() || NodeOS.homedir();
}

export interface WslBashCommandOptions {
  readonly distro: string;
  readonly user?: string;
  readonly login?: boolean;
}

export interface ExecWslBashScriptOptions extends WslBashCommandOptions {
  readonly script: string;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly onOutputLine?: (line: string, stream: "stdout" | "stderr") => void;
  /** Explicit opt-in ONLY for read-only bash syntax check tests running under `node --test`. */
  readonly allowInTest?: boolean;
}

export interface ExecWslBashResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface WslExecError extends Error {
  code?: number | string | null;
  stdout?: string;
  stderr?: string;
}

/**
 * Safely single-quotes an arbitrary value for POSIX/bash shells so spaces,
 * `$VAR`, `$(...)`, backticks, double quotes, and apostrophes are treated
 * strictly as literal characters.
 */
export function shellQuotePosix(value: string): string {
  if (value.includes("\0")) {
    throw new Error("WSL shell argument cannot contain NUL bytes.");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Validates a WSL distro name before passing it to `wsl.exe -d <distro>`.
 */
export function validateWslDistroName(distro: string): string {
  const trimmed = distro.trim();
  if (!trimmed) {
    throw new Error("未指定有效的 WSL2 发行版名称。");
  }
  if (trimmed.startsWith("-") || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`非法的 WSL2 发行版名称：${JSON.stringify(distro)}`);
  }
  return trimmed;
}

/**
 * Validates an optional WSL Linux username before passing it to `wsl.exe -u <user>`.
 */
export function validateWslUserName(user: string): string {
  const trimmed = user.trim();
  if (!trimmed || !/^[a-zA-Z0-9._-]+$/.test(trimmed) || trimmed.startsWith("-")) {
    throw new Error(`非法的 WSL 用户名：${JSON.stringify(user)}`);
  }
  return trimmed;
}

/**
 * Builds `wsl.exe` arguments using `--exec bash [-l] -s` (stdin) instead of
 * `-- bash -lc`, preventing the outer WSL default shell from double-expanding
 * `$WORKDIR` or executing `$(...)` before bash runs.
 */
export function buildWslBashArgs(options: WslBashCommandOptions): string[] {
  const distro = validateWslDistroName(options.distro);
  const args: string[] = ["-d", distro];
  if (options.user !== undefined) {
    args.push("-u", validateWslUserName(options.user));
  }
  args.push("--exec", "bash");
  if (options.login !== false) {
    args.push("-l");
  }
  args.push("-s");
  return args;
}

/**
 * Normalizes script line endings to LF and guarantees a trailing newline so
 * bash reading from stdin never sees stray `\r` characters.
 */
export function normalizeWslScript(script: string): string {
  const lf = script.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return lf.endsWith("\n") ? lf : `${lf}\n`;
}

/**
 * Shared defensive prologue for every WSL script that operates on
 * `$HOME/.prismux-qq-wsl`. Guarantees `HOME` and `WORKDIR` are non-empty,
 * absolute, never `/`, and never symlinks before any `mkdir` or `rm -rf`.
 */
export function buildWslWorkdirGuardLines(): string[] {
  return [
    "set -eu",
    'HOME_CLEAN="${HOME:-}"',
    'HOME_CLEAN="${HOME_CLEAN%/}"',
    'if [ -z "$HOME_CLEAN" ] || [ "$HOME_CLEAN" = "/" ] || [ ! -d "$HOME_CLEAN" ]; then',
    "  echo '[prismux] Refusing unsafe HOME directory.' >&2",
    "  exit 31",
    "fi",
    'WORKDIR="$HOME_CLEAN/.prismux-qq-wsl"',
    'if [ -z "${WORKDIR:-}" ] || [ "$WORKDIR" = "/" ] || [ "$WORKDIR" = "/.prismux-qq-wsl" ]; then',
    "  echo '[prismux] Refusing unsafe WORKDIR.' >&2",
    "  exit 32",
    "fi",
    'case "$WORKDIR" in',
    "  /*/.prismux-qq-wsl) ;;",
    "  *) echo '[prismux] Refusing unsafe WORKDIR.' >&2; exit 32 ;;",
    "esac",
    'if [ -L "$WORKDIR" ]; then',
    "  echo '[prismux] Refusing symlink WORKDIR.' >&2",
    "  exit 33",
    "fi",
  ];
}

/**
 * Spawns a long-running WSL bash process by piping the script over stdin.
 */
export function spawnWslBashScript(
  options: WslBashCommandOptions & { readonly script: string },
): NodeChildProcess.ChildProcess {
  const args = buildWslBashArgs(options);
  assertLiveWslAllowedInProcess();
  const child = NodeChildProcess.spawn("wsl.exe", args, {
    cwd: resolveNeutralWslCwd(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin?.on("error", () => {
    // Ignore EPIPE when the child exits before consuming all of stdin.
  });
  child.stdin?.end(normalizeWslScript(options.script), "utf8");
  return child;
}

/**
 * Spawns a non-login bash command inside WSL via `--exec bash -c <script>`
 * leaving `stdin` and `stdout` open as clean binary pipes (e.g. for TCP tunneling
 * into WSL loopback ports without login-shell stdout noise).
 */
export function spawnWslStdioPipe(options: {
  readonly distro: string;
  readonly script: string;
}): NodeChildProcess.ChildProcess {
  const distro = validateWslDistroName(options.distro);
  assertLiveWslAllowedInProcess();
  const child = NodeChildProcess.spawn(
    "wsl.exe",
    ["-d", distro, "--exec", "bash", "-c", options.script],
    {
      cwd: resolveNeutralWslCwd(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin?.on("error", () => {
    // Ignore EPIPE on peer close.
  });
  return child;
}

/**
 * Executes a bash script inside WSL via `--exec bash -l -s` + stdin and
 * resolves with its captured stdout/stderr.
 */
export async function execWslBashScript(
  options: ExecWslBashScriptOptions,
): Promise<ExecWslBashResult> {
  const args = buildWslBashArgs(options);
  assertLiveWslAllowedInProcess(options.allowInTest);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
  const scriptPayload = normalizeWslScript(options.script);

  return new Promise<ExecWslBashResult>((resolveExec, rejectExec) => {
    const child = NodeChildProcess.spawn("wsl.exe", args, {
      cwd: resolveNeutralWslCwd(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutPendingLine = "";
    let stderrPendingLine = "";
    let settled = false;

    const emitBufferedLines = (
      chunkText: string,
      stream: "stdout" | "stderr",
      flush = false,
    ): void => {
      if (!options.onOutputLine) return;
      const combined = (stream === "stdout" ? stdoutPendingLine : stderrPendingLine) + chunkText;
      const parts = combined.split(/\r?\n/);
      const tail = flush ? "" : (parts.pop() ?? "");
      if (stream === "stdout") {
        stdoutPendingLine = tail;
      } else {
        stderrPendingLine = tail;
      }
      for (const line of parts) {
        if (line.trim().length > 0) {
          options.onOutputLine(line, stream);
        }
      }
      if (flush && tail.trim().length > 0) {
        options.onOutputLine(tail, stream);
      }
    };

    const finishReject = (err: WslExecError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      emitBufferedLines("", "stdout", true);
      emitBufferedLines("", "stderr", true);
      rejectExec(err);
    };

    const finishResolve = (res: ExecWslBashResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      emitBufferedLines("", "stdout", true);
      emitBufferedLines("", "stderr", true);
      resolveExec(res);
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Best-effort termination
            }
            const err: WslExecError = new Error(`WSL bash script timed out after ${timeoutMs}ms`);
            err.code = "ETIMEDOUT";
            err.stdout = Buffer.concat(stdoutChunks).toString("utf8");
            err.stderr = Buffer.concat(stderrChunks).toString("utf8");
            finishReject(err);
          }, timeoutMs)
        : null;
    timer?.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxBufferBytes) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Best-effort termination
        }
        const err: WslExecError = new Error("WSL bash stdout exceeded maxBufferBytes.");
        err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        err.stdout = Buffer.concat(stdoutChunks).toString("utf8");
        err.stderr = Buffer.concat(stderrChunks).toString("utf8");
        finishReject(err);
        return;
      }
      stdoutChunks.push(chunk);
      emitBufferedLines(chunk.toString("utf8"), "stdout");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maxBufferBytes) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Best-effort termination
        }
        const err: WslExecError = new Error("WSL bash stderr exceeded maxBufferBytes.");
        err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        err.stdout = Buffer.concat(stdoutChunks).toString("utf8");
        err.stderr = Buffer.concat(stderrChunks).toString("utf8");
        finishReject(err);
        return;
      }
      stderrChunks.push(chunk);
      emitBufferedLines(chunk.toString("utf8"), "stderr");
    });

    child.on("error", (spawnErr) => {
      const err: WslExecError = spawnErr instanceof Error ? spawnErr : new Error(String(spawnErr));
      err.stdout = Buffer.concat(stdoutChunks).toString("utf8");
      err.stderr = Buffer.concat(stderrChunks).toString("utf8");
      finishReject(err);
    });

    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        finishResolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || stdout.trim() || `exit code ${code ?? signal ?? "unknown"}`;
      const err: WslExecError = new Error(detail);
      err.code = code ?? signal ?? null;
      err.stdout = stdout;
      err.stderr = stderr;
      finishReject(err);
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE if child exits before reading all of stdin.
    });
    child.stdin?.end(scriptPayload, "utf8");
  });
}
