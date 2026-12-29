// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@prismux/core-shared/HostProcess";

const TASKKILL_TIMEOUT_MS = 5_000;

function stripElectronRunAsNode(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...(env ?? process.env) };
  delete sanitized.ELECTRON_RUN_AS_NODE;
  return sanitized;
}

function terminateChildProcessTree(child: NodeChildProcess.ChildProcess): void {
  if (HostProcess.Platform.defaultValue() === "win32" && child.pid !== undefined) {
    NodeChildProcess.execFile(
      "taskkill",
      ["/PID", String(child.pid), "/T", "/F"],
      {
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
        env: stripElectronRunAsNode(process.env),
      },
      () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 进程树已结束。
        }
      },
    );
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // 子进程已退出。
  }
}

export function runDeviceTool(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly stdinText?: string;
    readonly shell?: boolean;
    readonly onOutputLine?: (line: string) => void;
  } = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    let child: NodeChildProcess.ChildProcessWithoutNullStreams;
    try {
      child = NodeChildProcess.spawn(command, [...args], {
        env: stripElectronRunAsNode(options.env),
        windowsHide: true,
        shell: options.shell ?? false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (cause) {
      resolve({
        code: 1,
        stdout: "",
        stderr: cause instanceof Error ? cause.message : String(cause),
      });
      return;
    }
    const limit = 256_000;
    const capture = (stream: NodeJS.ReadableStream) => {
      let output = "";
      let tail = "";
      const emit = (line: string) => {
        const trimmed = line.trim();
        if (trimmed.length > 0) options.onOutputLine?.(trimmed);
      };
      // 使用流的 UTF-8 解码器保留跨块字符。进度逐行发送，保留的输出和未换行尾部分别限长。
      stream.setEncoding("utf8");
      stream.on("data", (text: string) => {
        if (output.length < limit) output += text.slice(0, limit - output.length);
        if (!options.onOutputLine) return;
        const lines = text.split(/[\r\n]+/u);
        for (let index = 0; index < lines.length; index++) {
          tail += lines[index]!.slice(0, limit - tail.length);
          if (index + 1 < lines.length) {
            emit(tail);
            tail = "";
          }
        }
      });
      return () => {
        if (tail) emit(tail);
        return output;
      };
    };
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let error: Error | undefined;
    let timedOut = false;
    const timeoutTimer =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChildProcessTree(child);
          }, options.timeoutMs)
        : null;
    timeoutTimer?.unref?.();
    const clearTimer = () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    };
    child.once("error", (cause) => {
      error = cause;
      clearTimer();
    });
    // 有些工具提前退出，不再读取剩余输入，此时以进程的实际退出码为准。
    child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
      if (
        cause.code !== "EPIPE" &&
        cause.code !== "EOF" &&
        cause.code !== "ECONNRESET" &&
        cause.code !== "ERR_STREAM_DESTROYED"
      ) {
        error ??= cause;
      }
    });
    child.once("exit", () => {
      clearTimer();
      if (timedOut || child.killed) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
    });
    child.once("close", (code) => {
      clearTimer();
      resolve({
        code: timedOut || child.killed ? 124 : error ? 1 : (code ?? 1),
        stdout: stdout(),
        stderr: (stderr() + (error?.message ?? "")).slice(0, limit),
      });
    });
    child.stdin.end(options.stdinText);
  });
}
