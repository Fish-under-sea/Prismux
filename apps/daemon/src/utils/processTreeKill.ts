import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import { sanitizeChildEnv } from "../core/CoreServerSupervisor.js";

const DEFAULT_TASKKILL_TIMEOUT_MS = 5_000;

export interface TerminateProcessTreeOptions {
  /** POSIX 平台发送给进程组/子进程的信号（默认 `"SIGTERM"`）。 */
  readonly posixSignal?: NodeJS.Signals;
  /** Windows `taskkill` 失败或进程尚未退出时的兜底直接信号（默认 `"SIGKILL"`）。 */
  readonly win32FallbackSignal?: NodeJS.Signals;
  /** 是否在 POSIX 平台优先尝试 `-pid` 进程组终止（默认 `true`）。 */
  readonly killProcessGroup?: boolean;
  /** POSIX 平台发送非 SIGKILL 信号后升级至 SIGKILL 的毫秒数（可选）。 */
  readonly escalateToSigkillAfterMs?: number;
  /** Windows `taskkill` 执行超时毫秒数（默认 5000ms）。 */
  readonly taskkillTimeoutMs?: number;
}

/**
 * Daemon 统一的跨平台子进程树终止原语（SSOT）：
 * - Windows：优先执行 `taskkill /pid <pid> /T /F` 完整回收子进程树，待完成后按需回退 `child.kill()`；
 * - POSIX：优先向进程组 `-pid`（含 `pid > 1 && pid !== process.pid` 守卫）发信号，再兜底 `child.kill()`。
 */
export function terminateProcessTreeBestEffort(
  child: NodeChildProcess.ChildProcess,
  options: TerminateProcessTreeOptions = {},
): void {
  const posixSignal = options.posixSignal ?? "SIGTERM";
  const win32FallbackSignal = options.win32FallbackSignal ?? "SIGKILL";
  const killProcessGroup = options.killProcessGroup ?? true;
  const taskkillTimeoutMs = options.taskkillTimeoutMs ?? DEFAULT_TASKKILL_TIMEOUT_MS;

  const fallbackKill = (signal: NodeJS.Signals): void => {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  };

  const pid = child.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    fallbackKill(NodeProcess.platform === "win32" ? win32FallbackSignal : posixSignal);
    return;
  }

  if (NodeProcess.platform === "win32") {
    try {
      const killer = NodeChildProcess.execFile(
        "taskkill",
        ["/pid", String(pid), "/T", "/F"],
        {
          windowsHide: true,
          timeout: taskkillTimeoutMs,
          env: sanitizeChildEnv(NodeProcess.env),
        },
        (err) => {
          if (err || (child.exitCode === null && child.signalCode === null)) {
            fallbackKill(win32FallbackSignal);
          }
        },
      );
      killer.unref?.();
    } catch {
      fallbackKill(win32FallbackSignal);
    }
    return;
  }

  if (killProcessGroup && pid > 1 && pid !== NodeProcess.pid) {
    try {
      NodeProcess.kill(-pid, posixSignal);
    } catch {
      fallbackKill(posixSignal);
    }
  } else {
    fallbackKill(posixSignal);
  }

  if (
    posixSignal !== "SIGKILL" &&
    typeof options.escalateToSigkillAfterMs === "number" &&
    options.escalateToSigkillAfterMs > 0
  ) {
    const escalateTimer = setTimeout(() => {
      if (killProcessGroup && pid > 1 && pid !== NodeProcess.pid) {
        try {
          NodeProcess.kill(-pid, "SIGKILL");
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
      }
      fallbackKill("SIGKILL");
    }, options.escalateToSigkillAfterMs);
    escalateTimer.unref?.();
  }
}
