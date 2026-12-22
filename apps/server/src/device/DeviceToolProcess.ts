// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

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
    const child = NodeChildProcess.spawn(command, [...args], {
      env: options.env ?? process.env,
      windowsHide: true,
      shell: options.shell ?? false,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.timeoutMs !== undefined
        ? { timeout: options.timeoutMs, killSignal: "SIGKILL" as const }
        : {}),
    });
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
    child.once("error", (cause) => {
      error = cause;
    });
    // 有些工具提前退出，不再读取剩余输入，此时以进程的实际退出码为准。
    child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
      if (cause.code !== "EPIPE") error ??= cause;
    });
    child.once("exit", () => {
      if (child.killed) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
    });
    child.once("close", (code) => {
      resolve({
        code: child.killed ? 124 : error ? 1 : (code ?? 1),
        stdout: stdout(),
        stderr: (stderr() + (error?.message ?? "")).slice(0, limit),
      });
    });
    child.stdin.end(options.stdinText);
  });
}
