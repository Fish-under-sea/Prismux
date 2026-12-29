import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  type TerminalEvent,
  type TerminalOpenInput,
} from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as PtyAdapter from "@prismux/core-shared/PtyAdapter";
import { SpawnExecutableResolution } from "@prismux/core-shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as TerminalManager from "./Manager.ts";
import { BoundedTerminalHistory, makeTerminalHistoryStore } from "./TerminalHistoryStore.ts";
import { makeKillEscalationManager, type ExtendedPtyProcess } from "./TerminalProcessKill.ts";
import { createTerminalSpawnEnv, isRetryableShellSpawnError } from "./TerminalShellEnv.ts";

class ControllablePtyProcess implements ExtendedPtyProcess {
  readonly pid: number;
  readonly killSignals: Array<string | undefined> = [];
  pauseCalls = 0;
  resumeCalls = 0;
  treeKillCalls = 0;
  private readonly enableTreeKill: boolean;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();

  constructor(pid: number, enableTreeKill = false) {
    this.pid = pid;
    this.enableTreeKill = enableTreeKill;
  }

  write(_data: string | Buffer): void {}
  resize(_cols: number, _rows: number): void {}

  pause(): void {
    this.pauseCalls += 1;
  }

  resume(): void {
    this.resumeCalls += 1;
  }

  kill(signal?: string): void {
    this.killSignals.push(signal);
  }

  get killProcessTree(): (() => Promise<void>) | undefined {
    if (!this.enableTreeKill) return undefined;
    return () => {
      this.treeKillCalls += 1;
      return Promise.resolve();
    };
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const listener of this.exitListeners) listener(event);
  }
}

class ControllablePtyAdapter {
  readonly processes: ControllablePtyProcess[] = [];
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly spawnFailures: Error[] = [];
  private nextPid = 30_000;
  gate: {
    readonly spawning: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;

  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const gate = this.gate;
    this.gate = null;
    const perform = Effect.suspend(() => {
      const failure = this.spawnFailures.shift();
      if (failure) {
        return Effect.fail(
          new PtyAdapter.PtySpawnError({
            adapter: "controllable",
            shell: input.shell,
            cause: failure,
          }),
        );
      }
      const proc = new ControllablePtyProcess(this.nextPid++);
      this.processes.push(proc);
      return Effect.succeed(proc);
    });
    return gate
      ? Deferred.succeed(gate.spawning, undefined).pipe(
          Effect.andThen(Deferred.await(gate.release)),
          Effect.andThen(perform),
        )
      : perform;
  }
}

function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

const baseLayer = Layer.mergeAll(
  NodeServices.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

describe("Terminal hardening", () => {
  it.effect("preserves queued exit event when clear() runs during an active drain", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-clear-race-" });
      const ptyAdapter = new ControllablePtyAdapter();
      const manager = yield* TerminalManager.makeWithOptions({
        logsDir: path.join(baseDir, "logs"),
        ptyAdapter,
        processKillGraceMs: 1,
        subprocessPollIntervalMs: 60_000,
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));

      const enteredFirstOutput = yield* Deferred.make<void>();
      const releaseFirstOutput = yield* Deferred.make<void>();
      const exitedDelivered = yield* Deferred.make<void>();
      const seenEvents: TerminalEvent[] = [];

      const unsubscribe = yield* manager.subscribe((event) =>
        Effect.gen(function* () {
          seenEvents.push(event);
          if (event.type === "output" && event.data === "first") {
            yield* Deferred.succeed(enteredFirstOutput, undefined);
            yield* Deferred.await(releaseFirstOutput);
          }
          if (event.type === "exited") {
            yield* Deferred.succeed(exitedDelivered, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.open(openInput());
      const proc = ptyAdapter.processes[0]!;
      proc.emitData("first");
      yield* Deferred.await(enteredFirstOutput);

      // Queue another output chunk and an exit event while drain is mid-flight, then clear.
      proc.emitData("dropped-output");
      proc.emitExit({ exitCode: 42, signal: null });
      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
      yield* Deferred.succeed(releaseFirstOutput, undefined);
      yield* Deferred.await(exitedDelivered);

      expect(seenEvents.filter((event) => event.type === "output").map((e) => e.data)).toEqual([
        "first",
      ]);
      expect(seenEvents.some((event) => event.type === "cleared")).toBe(true);
      expect(seenEvents.find((event) => event.type === "exited")).toMatchObject({
        type: "exited",
        exitCode: 42,
      });
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("applies PTY output backpressure pause() and resume() across watermarks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-backpressure-" });
      const ptyAdapter = new ControllablePtyAdapter();
      const manager = yield* TerminalManager.makeWithOptions({
        logsDir: path.join(baseDir, "logs"),
        ptyAdapter,
        processKillGraceMs: 1,
        subprocessPollIntervalMs: 60_000,
        backpressureHighWaterBytes: 1_024,
        backpressureLowWaterBytes: 256,
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));

      const enteredFirst = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const allDrained = yield* Deferred.make<void>();
      let outputCount = 0;

      const unsubscribe = yield* manager.subscribe((event) =>
        Effect.gen(function* () {
          if (event.type !== "output") return;
          outputCount += 1;
          if (outputCount === 1) {
            yield* Deferred.succeed(enteredFirst, undefined);
            yield* Deferred.await(releaseFirst);
          }
          if (outputCount === 4) {
            yield* Deferred.succeed(allDrained, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.open(openInput());
      const proc = ptyAdapter.processes[0]!;
      proc.emitData("kick");
      yield* Deferred.await(enteredFirst);

      proc.emitData("a".repeat(600));
      expect(proc.pauseCalls).toBe(0);
      proc.emitData("b".repeat(600));
      expect(proc.pauseCalls).toBe(1);
      // Extra bursts while already paused must not call pause() redundantly.
      proc.emitData("c".repeat(600));
      expect(proc.pauseCalls).toBe(1);
      expect(proc.resumeCalls).toBe(0);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Deferred.await(allDrained);
      expect(proc.resumeCalls).toBe(1);

      yield* manager.close({ threadId: "thread-1" });
      yield* TestClock.adjust("10 millis");
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "flushes terminal B immediately without blocking behind terminal A's debounce sleep",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logsDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-history-hol-" });
        const workerScope = yield* Scope.make("sequential");
        yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));

        const store = yield* makeTerminalHistoryStore({
          logsDir,
          historyLineLimit: 100,
          historyByteLimit: 64 * 1024,
          workerScope,
          persistDebounceMs: 250,
        });

        const historyA = new BoundedTerminalHistory(100, "from-terminal-a\n");
        const historyB = new BoundedTerminalHistory(100, "from-terminal-b\n");

        // Terminal A enters a 250ms debounce sleep under TestClock.
        yield* store.queuePersist("thread-a", DEFAULT_TERMINAL_ID, historyA);

        // Terminal B must persist and flush without advancing TestClock at all.
        yield* store.persistHistory("thread-b", DEFAULT_TERMINAL_ID, historyB);

        const pathA = path.join(logsDir, `terminal_${Base64Url.encode("thread-a")}.log`);
        const pathB = path.join(logsDir, `terminal_${Base64Url.encode("thread-b")}.log`);
        expect(yield* fs.exists(pathB)).toBe(true);
        expect(yield* fs.readFileString(pathB)).toBe("from-terminal-b\n");
        expect(yield* fs.exists(pathA)).toBe(false);

        // Advancing TestClock completes Terminal A's debounced write normally.
        yield* TestClock.adjust("250 millis");
        yield* store.flushPersist("thread-a", DEFAULT_TERMINAL_ID);
        expect(yield* fs.readFileString(pathA)).toBe("from-terminal-a\n");
      }).pipe(Effect.provide(Layer.merge(baseLayer, TestClock.layer()))),
  );

  it.effect(
    "prevents drainProcessEvents from resurrecting deleted logs or emitting output after close",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-close-race-" });
        const logsDir = path.join(baseDir, "logs");
        const ptyAdapter = new ControllablePtyAdapter();
        const manager = yield* TerminalManager.makeWithOptions({
          logsDir,
          ptyAdapter,
          processKillGraceMs: 1,
          subprocessPollIntervalMs: 60_000,
        }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));

        const enteredFirst = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const eventTypesAfterClose: Array<TerminalEvent["type"]> = [];
        let sawClosed = false;

        const unsubscribe = yield* manager.subscribe((event) =>
          Effect.gen(function* () {
            if (sawClosed) {
              eventTypesAfterClose.push(event.type);
            }
            if (event.type === "closed") {
              sawClosed = true;
            }
            if (event.type === "output" && event.data === "chunk-1") {
              yield* Deferred.succeed(enteredFirst, undefined);
              yield* Deferred.await(releaseFirst);
            }
          }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

        yield* manager.open(openInput());
        const proc = ptyAdapter.processes[0]!;
        proc.emitData("chunk-1");
        yield* Deferred.await(enteredFirst);
        proc.emitData("chunk-2-must-not-resurrect");

        yield* manager.close({
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          deleteHistory: true,
        });
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* TestClock.adjust("300 millis");

        const logFile = path.join(logsDir, `terminal_${Base64Url.encode("thread-1")}.log`);
        expect(yield* fs.exists(logFile)).toBe(false);
        expect(eventTypesAfterClose).toEqual([]);
      }).pipe(Effect.provide(Layer.merge(baseLayer, TestClock.layer()))),
  );

  it.effect(
    "recovers cleanly without sticking in starting when open() is interrupted during spawn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-open-interrupt-" });
        const ptyAdapter = new ControllablePtyAdapter();
        const gate = {
          spawning: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        ptyAdapter.gate = gate;

        const manager = yield* TerminalManager.makeWithOptions({
          logsDir: path.join(baseDir, "logs"),
          ptyAdapter,
          processKillGraceMs: 1,
          subprocessPollIntervalMs: 60_000,
        }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));

        const opening = yield* manager
          .open(openInput())
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(gate.spawning);
        yield* Fiber.interrupt(opening);

        const observed: string[] = [];
        const stop = yield* manager.observeStream(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
          (event) =>
            Effect.sync(() => {
              if (event.type === "snapshot") observed.push(event.snapshot.status);
            }),
        );
        stop();
        expect(observed).toEqual(["exited"]);

        // A subsequent open restarts cleanly.
        const reopened = yield* manager.open(openInput());
        expect(reopened.status).toBe("running");
        yield* manager.close({ threadId: "thread-1" });
        yield* TestClock.adjust("10 millis");
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "invokes killProcessTree on SIGKILL escalation only when the process survives grace",
    () =>
      Effect.gen(function* () {
        const workerScope = yield* Scope.make("sequential");
        yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));
        const killFibers = new Map<PtyAdapter.PtyProcess, Fiber.Fiber<void, never>>();
        const killManager = makeKillEscalationManager({
          platform: "win32",
          processKillGraceMs: 100,
          workerScope,
          takeKillFiber: (process) =>
            Effect.sync(() => {
              const existing = Option.fromNullishOr(killFibers.get(process));
              killFibers.delete(process);
              return existing;
            }),
          setKillFiber: (process, fiber) =>
            Effect.sync(() => {
              killFibers.set(process, fiber);
            }),
          removeKillFiber: (process) =>
            Effect.sync(() => {
              killFibers.delete(process);
            }),
        });

        const stubborn = new ControllablePtyProcess(40_001, true);
        const fiber = yield* killManager
          .runKillEscalation(stubborn, "thread-1", DEFAULT_TERMINAL_ID)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(fiber);
        expect(stubborn.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(stubborn.treeKillCalls).toBe(1);

        const cooperative = new ControllablePtyProcess(40_002, true);
        const coopFiber = yield* killManager
          .runKillEscalation(cooperative, "thread-1", DEFAULT_TERMINAL_ID)
          .pipe(Effect.forkChild({ startImmediately: true }));
        cooperative.emitExit({ exitCode: 0, signal: null });
        yield* Fiber.join(coopFiber);
        expect(cooperative.killSignals).toEqual(["SIGTERM"]);
        expect(cooperative.treeKillCalls).toBe(0);

        // Plain test PtyProcess without killProcessTree completes safely without OS tree-kill.
        const plain = new ControllablePtyProcess(40_003, false);
        const plainFiber = yield* killManager
          .runKillEscalation(plain, "thread-1", DEFAULT_TERMINAL_ID)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(plainFiber);
        expect(plain.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "strips security blocklist keys from runtimeEnv and falls back on non-English Win32 error codes",
    () =>
      Effect.gen(function* () {
        const env = createTerminalSpawnEnv(
          { PATH: "C:\\Windows", KEEP_BASE: "1" },
          {
            ELECTRON_RUN_AS_NODE: "1",
            electron_renderer_port: "9999",
            PRISMUX_DAEMON_TOKEN: "secret-token",
            prismux_internal_flag: "hidden",
            CUSTOM_KEEP: "ok",
          },
          "win32",
          "C:\\Users\\Test",
          "thread-1",
        );
        expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(env.electron_renderer_port).toBeUndefined();
        expect(env.PRISMUX_DAEMON_TOKEN).toBeUndefined();
        expect(env.prismux_internal_flag).toBeUndefined();
        expect(env.CUSTOM_KEEP).toBe("ok");
        expect(env.KEEP_BASE).toBe("1");

        const retryableErrors = [
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: "pwsh.exe",
            cause: new Error("Cannot create process: 系统找不到指定的文件。 (error code: 2)"),
          }),
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: "pwsh.exe",
            cause: new Error("CreateProcessW failed: 0x80070002"),
          }),
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: "pwsh.exe",
            cause: new Error("ERROR_FILE_NOT_FOUND"),
          }),
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: "pwsh.exe",
            cause: Object.assign(new Error("localized failure"), { code: 2 }),
          }),
        ];
        for (const error of retryableErrors) {
          expect(isRetryableShellSpawnError(error)).toBe(true);
        }

        const nonRetryableErrors = [
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: "pwsh.exe",
            cause: new Error("Cannot create process, error code: 5"),
          }),
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: "pwsh.exe",
            cause: new Error("Windows PTY exited before its PID was available (exit code 2)."),
          }),
        ];
        for (const error of nonRetryableErrors) {
          expect(isRetryableShellSpawnError(error)).toBe(false);
        }

        // End-to-end Windows shell fallback from localized missing pwsh.exe to built-in PowerShell.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-win32-fallback-" });
        const ptyAdapter = new ControllablePtyAdapter();
        ptyAdapter.spawnFailures.push(
          new Error("Cannot create process: 系统找不到指定的文件。 (error code: 2)"),
        );
        const manager = yield* TerminalManager.makeWithOptions({
          logsDir: path.join(baseDir, "logs"),
          ptyAdapter,
          env: {
            ComSpec: "C:\\Windows\\System32\\cmd.exe",
            PATH: "C:\\Windows\\System32",
            SystemRoot: "C:\\Windows",
          },
          processKillGraceMs: 1,
          subprocessPollIntervalMs: 60_000,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, (command) => command),
        );
        const snapshot = yield* manager.open(openInput());
        expect(snapshot.status).toBe("running");
        expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
          "pwsh.exe",
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ]);
        yield* manager.close({ threadId: "thread-1" });
        yield* TestClock.adjust("10 millis");
      }).pipe(Effect.provide(baseLayer)),
  );
});
