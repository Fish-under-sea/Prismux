// @effect-diagnostics nodeBuiltinImport:off - a socket observes fixture processes after their parent exits.
import * as NodeNet from "node:net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { isProcessAlive } from "../serverRuntimeState.ts";

export const makeProcessProbe = Effect.gen(function* () {
  const isWindows = yield* HostProcess.isWindows;
  const started = yield* Deferred.make<number>();
  const exited = yield* Deferred.make<void>();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    let output = "";
    let reportedPid: number | undefined;
    socket.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("\n")) {
        const pid = Number(output.trim());
        if (Number.isSafeInteger(pid) && pid > 0) {
          reportedPid = pid;
          Deferred.doneUnsafe(started, Effect.succeed(pid));
        }
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // Windows 强制结束子进程时可能先收到连接重置。只有已登记的进程确实退出才按断开处理。
      if (
        isWindows &&
        error.code === "ECONNRESET" &&
        reportedPid !== undefined &&
        !isProcessAlive(reportedPid)
      ) {
        return;
      }
      if (reportedPid === undefined) Deferred.doneUnsafe(started, Effect.die(error));
      Deferred.doneUnsafe(exited, Effect.die(error));
    });
    socket.on("close", () => {
      sockets.delete(socket);
      Deferred.doneUnsafe(exited, Effect.void);
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* Effect.die("Missing process probe port");
  }
  return {
    port: address.port,
    started: Deferred.await(started).pipe(
      Effect.timeout("4 seconds"),
      TestClock.withLive,
      Effect.tap((pid) =>
        Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (yield* Deferred.isDone(exited)) return;
            // Only a PID reported by this fixture is eligible for failure cleanup.
            yield* Effect.sync(() => {
              try {
                process.kill(pid, "SIGKILL");
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
              }
            });
          }),
        ),
      ),
    ),
    exited: Deferred.await(exited).pipe(Effect.timeout("4 seconds"), TestClock.withLive),
  };
});

export const processProbeSource = (port: number) => `
  const { createConnection } = await import("node:net");
  const probe = createConnection(${port}, "127.0.0.1", () => {
    probe.write(process.pid + "\\n");
  });
`;
