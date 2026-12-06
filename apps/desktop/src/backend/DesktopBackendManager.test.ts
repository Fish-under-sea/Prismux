import {
  SERVER_EXIT_CODE_MANAGED_POLICY,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
  DesktopHostTelemetryMessage,
  DesktopTelemetryControlMessage,
} from "@prismux/core-contracts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@prismux/core-shared/databaseMigrationLog";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";

const decodeDesktopBackendBootstrap = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendBootstrap),
);
const decodeDesktopHostTelemetry = Schema.decodeEffect(
  Schema.fromJsonString(DesktopHostTelemetryMessage),
);
const encodeDesktopTelemetryControl = Schema.encodeSync(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    prismuxHome: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    desktopTelemetryFd: 4,
    desktopTelemetryControlFd: 5,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
  preflightFailure: Option.none(),
};

const configWithObservability: DesktopBackendBootstrapValue = {
  ...baseConfig.bootstrap,
  tailscaleServeEnabled: true,
  desktopTelemetryFd: 4,
  otlpTracesUrl: "http://127.0.0.1:4318/v1/traces",
};

function makeProcess(options?: {
  readonly stdout?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
  readonly kill?: ChildProcessSpawner.ChildProcessHandle["kill"];
  readonly getOutputFd?: ChildProcessSpawner.ChildProcessHandle["getOutputFd"];
}): ChildProcessSpawner.ChildProcessHandle {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: Stream.merge(options?.stdout ?? Stream.empty, options?.stderr ?? Stream.empty),
    exitCode: options?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: options?.kill ?? (() => Effect.void),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: options?.getOutputFd ?? (() => Stream.empty),
    unref: Effect.succeed(Effect.void),
  });
}

function responseForRequest(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(request, new Response(null, { status }));
}

function layerHttpClient(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

const layerHealthyHttpClient = layerHttpClient((request) =>
  Effect.succeed(responseForRequest(request, 200)),
);

function decodeBootstrap(raw: string) {
  return decodeDesktopBackendBootstrap(raw);
}

interface MakeInstanceInput {
  readonly spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLogShape>;
  readonly onReady?: Effect.Effect<void>;
  readonly onShutdown?: Effect.Effect<void>;
  readonly onStateDirOwned?: Effect.Effect<void>;
  readonly onStartupFailure?: (
    failure: DesktopBackendManager.BackendStartupFailure,
  ) => Effect.Effect<void>;
  readonly onPreflightFailed?: (
    failure: DesktopBackendManager.PreflightFailure,
  ) => Effect.Effect<boolean>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
  readonly configResolve?: Effect.Effect<
    DesktopBackendManager.DesktopBackendStartConfig,
    PlatformError.PlatformError
  >;
  readonly pruneRuntimes?: (distro: string | null, runtimeId: string) => Effect.Effect<void>;
}

function makeTestInstance(input: MakeInstanceInput) {
  const stubLog: DesktopObservability.DesktopBackendOutputLogShape = {
    beginSession: () => Effect.void,
    writeOutputChunk: () => Effect.void,
    persistFailureSnapshot: () => Effect.void,
    persistFailure: () => Effect.void,
    discardSession: Effect.void,
    ...input.backendOutputLog,
  };
  const layerServices = Layer.mergeAll(
    FileSystem.layerNoop({
      exists: () => Effect.succeed(true),
    }),
    input.spawnerLayer,
    input.httpClientLayer ?? layerHealthyHttpClient,
    Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
      forInstance: () => Effect.succeed(stubLog),
    } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
    DesktopBrowserHost.layer,
    DesktopWslEnvironment.layerTest(
      input.pruneRuntimes === undefined ? {} : { pruneRuntimes: input.pruneRuntimes },
    ),
  );

  const instance = DesktopBackendManager.makeBackendInstance({
    id: DesktopBackendManager.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    configResolve: input.configResolve ?? Effect.succeed(input.config ?? baseConfig),
    ...(input.onReady ? { onReady: () => input.onReady! } : {}),
    ...(input.onShutdown ? { onShutdown: () => input.onShutdown! } : {}),
    ...(input.onStateDirOwned ? { onStateDirOwned: () => input.onStateDirOwned! } : {}),
    ...(input.onPreflightFailed ? { onPreflightFailed: input.onPreflightFailed } : {}),
    ...(input.onStartupFailure ? { onStartupFailure: input.onStartupFailure } : {}),
  });

  return instance.pipe(Effect.provide(layerServices));
}

describe("DesktopBackendManager", () => {
  it.effect("notifies readiness waiters on HTTP readiness and stop without clock advancement", () =>
    Effect.gen(function* () {
      const probe = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Deferred.succeed(probe, undefined).pipe(
              Effect.andThen(Deferred.await(ready)),
              Effect.as(HttpClientResponse.fromWeb(request, new Response("{}"))),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* Deferred.await(probe);
      const waiter = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* Deferred.succeed(ready, undefined);
      assert.isTrue(yield* Fiber.join(waiter));
      yield* instance.stop();
      assert.isFalse(yield* instance.waitForReady(Duration.seconds(15)));
    }),
  );

  it.effect("notices a WSL backend soon after it listens despite slow refused connects", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: { ...baseConfig, httpBaseUrl: new URL("http://172.20.84.98:3773") },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) })),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        // Before the server listens at 300 ms, each refused connect takes a second to fail.
        httpClientLayer: layerHttpClient((request) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              now < 300
                ? Effect.sleep(Duration.seconds(1)).pipe(
                    Effect.as(responseForRequest(request, 503)),
                  )
                : Effect.succeed(responseForRequest(request, 200)),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.millis(600));

      assert.isTrue(yield* Deferred.isDone(ready));
      yield* instance.stop();
    }),
  );

  it.effect("spawns the backend with fd3 bootstrap and fd4 telemetry", () =>
    Effect.gen(function* () {
      let spawnedCommand: ChildProcess.Command | undefined;
      let bootstrapJson = "";
      let telemetryLines: ReadonlyArray<string> = [];
      let readyCount = 0;
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            spawnedCommand = command;
            if (command._tag === "StandardCommand") {
              const fd3 = command.options.additionalFds?.fd3;
              if (fd3?.type === "input" && fd3.stream) {
                bootstrapJson = yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
              const fd4 = command.options.additionalFds?.fd4;
              if (fd4?.type === "input" && fd4.stream) {
                telemetryLines = yield* fd4.stream.pipe(
                  Stream.decodeText(),
                  Stream.splitLines,
                  Stream.filter((line) => line.trim().length > 0),
                  Stream.take(2),
                  Stream.runCollect,
                );
              }
            }

            return makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        config: {
          ...baseConfig,
          bootstrap: configWithObservability,
        },
        spawnerLayer: layerSpawner,
        onReady: Effect.sync(() => {
          readyCount += 1;
        }).pipe(Effect.andThen(Deferred.succeed(ready, void 0)), Effect.asVoid),
        backendOutputLog: {
          persistFailure: () => Queue.offer(exited, void 0).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      yield* Queue.take(exited);

      assert.equal(readyCount, 1);
      assert.isDefined(spawnedCommand);
      if (spawnedCommand._tag !== "StandardCommand") {
        throw new Error("Expected backend to spawn a standard command.");
      }

      assert.equal(spawnedCommand.command, "/electron");
      assert.deepEqual(spawnedCommand.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
      assert.equal(spawnedCommand.options.cwd, "/server");
      assert.equal(spawnedCommand.options.extendEnv, true);
      assert.equal(spawnedCommand.options.stdout, "pipe");
      assert.equal(spawnedCommand.options.stderr, "pipe");
      assert.equal(spawnedCommand.options.killSignal, "SIGTERM");
      assert.isDefined(spawnedCommand.options.forceKillAfter);
      assert.equal(spawnedCommand.options.additionalFds?.fd4?.type, "input");
      assert.equal(spawnedCommand.options.additionalFds?.fd5?.type, "output");
      assert.equal(
        Duration.toMillis(Duration.fromInputUnsafe(spawnedCommand.options.forceKillAfter)),
        5_000,
      );

      assert.deepEqual(yield* decodeBootstrap(bootstrapJson), configWithObservability);
      assert.equal(telemetryLines.length, 2);
      const helloMessage = yield* decodeDesktopHostTelemetry(telemetryLines[0]!);
      assert.deepEqual(helloMessage, {
        version: 1,
        type: "desktopTelemetryHello",
        electronPid: process.pid,
      });
      const initialSnapshot = yield* decodeDesktopHostTelemetry(telemetryLines[1]!);
      assert.equal(initialSnapshot.type, "desktopTelemetry");
      if (initialSnapshot.type === "desktopTelemetry") {
        assert.equal(initialSnapshot.electronPid, process.pid);
        assert.equal(initialSnapshot.sequence, 1);
        assert.equal(initialSnapshot.power.source, "electron-main");
      }
    }),
  );

  it.effect("reports a SIGKILL exit without an exit code", () =>
    Effect.gen(function* () {
      const exitCause = PlatformError.systemError({
        _tag: "Unknown",
        module: "ChildProcess",
        method: "exitCode",
        cause: new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
      });
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(makeProcess({ exitCode: Effect.fail(exitCause) })),
        ),
      );

      const exit = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        desktopTelemetryStream: Stream.empty,
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSpawner, layerHealthyHttpClient)));

      assert.deepEqual(exit, { code: Option.none(), reason: "killed by SIGKILL" });
    }),
  );

  it.effect("reports child exit before waiting for trailing output to drain", () =>
    Effect.gen(function* () {
      const exitObserved = yield* Deferred.make<void>();
      const finishOutputDrain = yield* Deferred.make<void>();
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              stdout: Stream.fromEffect(
                Deferred.await(finishOutputDrain).pipe(
                  Effect.as(new TextEncoder().encode("trailing output\n")),
                ),
              ),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        ),
      );

      const runFiber = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        desktopTelemetryStream: Stream.empty,
        onExitObserved: () => Deferred.succeed(exitObserved, void 0).pipe(Effect.asVoid),
      }).pipe(Effect.provide(Layer.merge(layerSpawner, layerHealthyHttpClient)), Effect.forkChild);

      yield* Deferred.await(exitObserved);
      assert.isUndefined(runFiber.pollUnsafe());

      yield* Deferred.succeed(finishOutputDrain, void 0);
      assert.equal((yield* Fiber.join(runFiber)).code.pipe(Option.getOrUndefined), 1);
    }),
  );

  it.effect("becomes ready from the server ready line while HTTP probes stall", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const probeStarted = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const readyLine = encodeDesktopTelemetryControl({ version: 1, type: "serverReady" });
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  getOutputFd: (fd) =>
                    fd === 5
                      ? Stream.fromEffect(Deferred.await(probeStarted)).pipe(
                          Stream.flatMap(() => Stream.encodeText(Stream.make(`${readyLine}\n`))),
                        )
                      : Stream.empty,
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient(() =>
            Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        });

        yield* instance.start;
        assert.isTrue(yield* instance.waitForReady(Duration.seconds(15)));
      }),
    ),
  );

  it.effect("stops the scoped process with output still pending", () =>
    Effect.gen(function* () {
      let startCount = 0;
      let closedCount = 0;
      const closed = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const startedPids = yield* Queue.unbounded<number>();
      const ready = yield* Deferred.make<void>();
      const backendReadyFlag = yield* Ref.make(false);
      let shutdownCount = 0;
      let persistedFailureCount = 0;
      let discardedSessionCount = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            startCount += 1;
            yield* Queue.offer(startedPids, 123);
            const close = Deferred.succeed(teardownStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishTeardown)),
              Effect.andThen(
                Effect.sync(() => {
                  closedCount += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(closed, void 0)),
              Effect.asVoid,
            );

            yield* Scope.addFinalizer(scope, close);

            return makeProcess({
              stdout: Stream.never,
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              kill: () => close,
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        onReady: Ref.set(backendReadyFlag, true).pipe(
          Effect.andThen(Deferred.succeed(ready, void 0)),
          Effect.asVoid,
        ),
        onShutdown: Ref.set(backendReadyFlag, false).pipe(
          Effect.andThen(
            Effect.sync(() => {
              shutdownCount += 1;
            }),
          ),
        ),
        backendOutputLog: {
          persistFailure: () =>
            Effect.sync(() => {
              persistedFailureCount += 1;
            }),
          discardSession: Effect.sync(() => {
            discardedSessionCount += 1;
          }),
        },
      });
      assert.isTrue(Option.isNone(yield* instance.currentConfig));

      yield* instance.start;
      assert.equal(yield* Queue.take(startedPids), 123);
      yield* Deferred.await(ready);
      assert.isTrue(yield* Ref.get(backendReadyFlag));
      assert.deepEqual(yield* instance.currentConfig, Option.some(baseConfig));

      const runningSnapshot = yield* instance.snapshot;
      assert.equal(runningSnapshot.ready, true);
      assert.deepEqual(runningSnapshot.activePid, Option.some(123));

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      assert.equal(startCount, 1);
      assert.equal(closedCount, 1);
      assert.equal(persistedFailureCount, 0);
      assert.equal(discardedSessionCount, 1);

      const stoppedSnapshot = yield* instance.snapshot;
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      assert.equal(stoppedSnapshot.desiredRunning, false);
      assert.equal(stoppedSnapshot.ready, false);
      assert.equal(Option.isNone(stoppedSnapshot.activePid), true);
    }),
  );

  it.effect("restarts when start is requested during stop teardown", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      let startCount = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            startCount += 1;
            yield* Queue.offer(starts, startCount);
            if (startCount === 1) {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishTeardown)),
                  Effect.andThen(Deferred.succeed(closed, undefined)),
                  Effect.asVoid,
                ),
              );
            } else {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
              );
            }
            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        httpClientLayer: layerHttpClient(() => Effect.never),
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(starts), 1);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      yield* instance.start;
      assert.equal((yield* instance.snapshot).desiredRunning, true);

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      yield* TestClock.adjust(Duration.millis(500));

      assert.equal(yield* Queue.take(starts).pipe(Effect.timeout("1 second")), 2);
      const restarted = yield* instance.snapshot;
      assert.equal(restarted.desiredRunning, true);
      assert.deepEqual(restarted.activePid, Option.some(123));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports state-directory ownership once without scheduling another backend", () =>
    Effect.gen(function* () {
      let startCount = 0;
      const refused = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              startCount += 1;
              return makeProcess({
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
        onStateDirOwned: Deferred.succeed(refused, undefined).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* Deferred.await(refused);
      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(startCount, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // A policy refusal is reported on the first exit, since retrying cannot fix it.
  it.effect.each([
    { code: 1, exits: 3, managedPolicy: false },
    { code: SERVER_EXIT_CODE_MANAGED_POLICY, exits: 1, managedPolicy: true },
  ])(
    "reports exit $code with the server output after $exits exits",
    ({ code, exits, managedPolicy }) =>
      Effect.gen(function* () {
        const message = "Error: Cannot find module 'zod/v4' in /Users/René";
        let exitCount = 0;
        const firstExit = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<{
          readonly exitCount: number;
          readonly failure: DesktopBackendManager.BackendStartupFailure;
        }>();
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  // "é" split across chunks must not decode as U+FFFD, and the 4,000-char cut
                  // lands inside the emoji's surrogate pair.
                  stderr: Stream.make(
                    new TextEncoder().encode(
                      `😀${"x".repeat(3_999 - message.length)}${message.slice(0, -1)}`,
                    ),
                    new Uint8Array([0xc3]),
                    new Uint8Array([0xa9]),
                  ),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient(() => Effect.never),
          backendOutputLog: {
            persistFailure: () => {
              exitCount += 1;
              return Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid);
            },
          },
          onStartupFailure: (failure) =>
            Queue.offer(reports, { exitCount, failure }).pipe(Effect.asVoid),
        });
        yield* instance.start;
        yield* Deferred.await(firstExit);
        yield* TestClock.adjust(Duration.minutes(1));
        const { exitCount: exitsWhenReported, failure } = yield* Queue.take(reports);
        assert.equal(exitsWhenReported, exits);
        assert.equal(failure.reason, `The server could not start (code=${code}).`);
        assert.equal(failure.managedPolicy, managedPolicy);
        assert.isTrue(failure.output.endsWith(message));
        assert.isTrue(failure.output.isWellFormed());
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits out a slow startup and reports one that never becomes ready", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
      const startInstance = (status: Ref.Ref<number>, onReady?: Effect.Effect<void>, stdout = "") =>
        makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  exitCode: Effect.never,
                  stdout: Stream.make(new TextEncoder().encode(stdout)),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Ref.get(status).pipe(Effect.map((code) => responseForRequest(request, code))),
          ),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
          ...(onReady ? { onReady } : {}),
        }).pipe(Effect.tap((instance) => instance.start));

      const slowStatus = yield* Ref.make(503);
      const ready = yield* Deferred.make<void>();
      yield* startInstance(slowStatus, Deferred.succeed(ready, undefined).pipe(Effect.asVoid));
      yield* TestClock.adjust(Duration.seconds(66));
      yield* Ref.set(slowStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(ready);
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));

      const migratingStatus = yield* Ref.make(503);
      const migrated = yield* Deferred.make<void>();
      yield* startInstance(
        migratingStatus,
        Deferred.succeed(migrated, undefined).pipe(Effect.asVoid),
        // Enough progress lines that the start line scrolls out of the output tail.
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n` +
          Array.from(
            { length: 80 },
            (_, index) =>
              `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=${index}_Migration progress="${index + 1} of 80"\n`,
          ).join(""),
      );
      yield* TestClock.adjust(Duration.minutes(10));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* Ref.set(migratingStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(migrated);

      yield* startInstance(
        yield* Ref.make(503),
        undefined,
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`,
      );
      yield* TestClock.adjust(Duration.seconds(179));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* TestClock.adjust(Duration.seconds(1));
      const failure = yield* Queue.take(reports);
      assert.equal(failure.reason, "The server started but did not become ready in time.");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("the quit stop keeps waiting for a backend that outlasts its deadline", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const teardownFinished = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              yield* Deferred.succeed(spawned, undefined);
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep(Duration.seconds(10))),
                  Effect.andThen(Deferred.succeed(teardownFinished, undefined)),
                  Effect.asVoid,
                ),
              );
              return makeProcess({
                exitCode: Deferred.await(teardownFinished).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
      });
      yield* instance.start;
      yield* Deferred.await(spawned);

      // App quit and the updater stop every backend with this deadline.
      const quitDone = yield* Deferred.make<void>();
      const quitFiber = yield* instance
        .stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT })
        .pipe(Effect.andThen(Deferred.succeed(quitDone, undefined)), Effect.forkChild);

      yield* Deferred.await(teardownStarted);
      // Past the quit deadline, quit must still wait for the backend to exit.
      yield* TestClock.adjust(Duration.seconds(9));
      assert.isFalse(yield* Deferred.isDone(quitDone));

      yield* TestClock.adjust(Duration.seconds(1));
      yield* Fiber.join(quitFiber);
      assert.isTrue(yield* Deferred.isDone(teardownFinished));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it("injects strictly 127.0.0.1 daemon credentials only into local fd3 server spawns and strips WSL/non-loopback", () => {
    try {
      assert.equal(
        DesktopBackendManager.normalizeLoopbackDaemonUrl("http://127.0.0.1:4199/"),
        "http://127.0.0.1:4199",
      );
      assert.equal(DesktopBackendManager.normalizeLoopbackDaemonUrl("http://0.0.0.0:4199"), null);
      assert.equal(DesktopBackendManager.normalizeLoopbackDaemonUrl("http://localhost:4199"), null);
      assert.equal(
        DesktopBackendManager.normalizeLoopbackDaemonUrl("https://127.0.0.1:4199"),
        null,
      );
      assert.equal(
        DesktopBackendManager.normalizeLoopbackDaemonUrl("http://192.168.1.5:4199"),
        null,
      );

      DesktopBackendManager.setLoopbackDaemonCredentials({
        url: "http://127.0.0.1:4199",
        token: "secret-loopback-token",
      });

      const localEnv = DesktopBackendManager.buildBackendSpawnEnv({
        env: { FOO: "bar" },
        bootstrapDelivery: "fd3",
        httpBaseUrl: new URL("http://127.0.0.1:3773"),
      });
      assert.equal(localEnv.PRISMUX_DAEMON_URL, "http://127.0.0.1:4199");
      assert.equal(localEnv.PRISMUX_DAEMON_TOKEN, "secret-loopback-token");
      assert.equal(localEnv.FOO, "bar");

      const wslEnv = DesktopBackendManager.buildBackendSpawnEnv({
        env: {
          FOO: "bar",
          PRISMUX_DAEMON_URL: "http://127.0.0.1:4199",
          PRISMUX_DAEMON_TOKEN: "secret-loopback-token",
        },
        bootstrapDelivery: "stdin",
        httpBaseUrl: new URL("http://172.20.10.2:3773"),
      });
      assert.equal(wslEnv.PRISMUX_DAEMON_URL, undefined);
      assert.equal(wslEnv.PRISMUX_DAEMON_TOKEN, undefined);

      const badOverrideEnv = DesktopBackendManager.buildBackendSpawnEnv(
        {
          env: { FOO: "bar" },
          bootstrapDelivery: "fd3",
          httpBaseUrl: new URL("http://127.0.0.1:3773"),
        },
        { url: "http://192.168.1.99:4199", token: "secret" },
      );
      assert.equal(badOverrideEnv.PRISMUX_DAEMON_URL, undefined);
      assert.equal(badOverrideEnv.PRISMUX_DAEMON_TOKEN, undefined);
    } finally {
      DesktopBackendManager.setLoopbackDaemonCredentials(null);
    }
  });

  it("detects native V8/OS startup crashes and strips compileCache on fallback", () => {
    assert.isTrue(DesktopBackendManager.isNativeStartupCrashExit(4294930435, "code=4294930435"));
    assert.isTrue(DesktopBackendManager.isNativeStartupCrashExit(-36861, "code=-36861"));
    assert.isTrue(DesktopBackendManager.isNativeStartupCrashExit(0xc0000005, "code=3221225477"));
    assert.isTrue(DesktopBackendManager.isNativeStartupCrashExit(undefined, "killed by SIGABRT"));
    assert.isTrue(DesktopBackendManager.isNativeStartupCrashExit(undefined, "killed by SIGSEGV"));
    assert.isFalse(DesktopBackendManager.isNativeStartupCrashExit(0, "code=0"));
    assert.isFalse(DesktopBackendManager.isNativeStartupCrashExit(1, "code=1"));
    assert.isFalse(DesktopBackendManager.isNativeStartupCrashExit(undefined, "killed by SIGTERM"));

    const sanitized = DesktopBackendManager.withCompileCacheDisabled({
      ...baseConfig,
      args: [
        "--require",
        "C:\\Users\\Fish\\AppData\\Local\\Programs\\Prismux\\resources\\app.asar\\apps\\desktop\\dist-electron\\compileCache.cjs",
        "/server/bin.mjs",
        "--bootstrap-fd",
        "3",
      ],
    });
    assert.deepEqual(sanitized.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
    assert.equal(sanitized.env.PRISMUX_DISABLE_COMPILE_CACHE, "1");
    assert.equal(sanitized.env.NODE_DISABLE_COMPILE_CACHE, "1");
  });

  it.effect(
    "self-heals after a 0xFFFF7003 (4294930435) native startup crash by disabling compile cache on retry",
    () =>
      Effect.gen(function* () {
        const spawnedCommands: Array<ChildProcess.StandardCommand> = [];
        const firstExit = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const exitSecond = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();

        const packagedConfig: DesktopBackendManager.DesktopBackendStartConfig = {
          ...baseConfig,
          args: [
            "--require",
            "C:\\Program Files\\Prismux\\resources\\app.asar\\apps\\desktop\\dist-electron\\compileCache.cjs",
            "/server/bin.mjs",
            "--bootstrap-fd",
            "3",
          ],
        };

        const instance = yield* makeTestInstance({
          config: packagedConfig,
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                const attempt = spawnedCommands.length + 1;
                if (command._tag === "StandardCommand") {
                  spawnedCommands.push(command);
                }
                if (attempt === 1) {
                  // Simulate Electron 44 / V8 CodeCache CHECK abort 0xFFFF7003 (4294930435).
                  return makeProcess({
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(4294930435)),
                  });
                }
                const scope = yield* Scope.Scope;
                yield* Scope.addFinalizer(
                  scope,
                  Deferred.succeed(exitSecond, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                );
                return makeProcess({
                  exitCode: Deferred.await(exitSecond),
                  kill: () =>
                    Deferred.succeed(exitSecond, ChildProcessSpawner.ExitCode(0)).pipe(
                      Effect.asVoid,
                    ),
                });
              }),
            ),
          ),
          httpClientLayer: layerHttpClient((request) =>
            spawnedCommands.length >= 2
              ? Effect.succeed(responseForRequest(request, 200))
              : Effect.never,
          ),
          backendOutputLog: {
            persistFailure: () => Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid),
          },
          onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
        });

        yield* instance.start;
        yield* Deferred.await(firstExit);
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Deferred.await(ready);

        assert.equal(spawnedCommands.length, 2);
        assert.include(spawnedCommands[0]!.args, "--require");
        assert.equal(spawnedCommands[0]!.options.env?.PRISMUX_DISABLE_COMPILE_CACHE, undefined);
        assert.deepEqual(spawnedCommands[1]!.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
        assert.equal(spawnedCommands[1]!.options.env?.PRISMUX_DISABLE_COMPILE_CACHE, "1");
        assert.equal(spawnedCommands[1]!.options.env?.NODE_DISABLE_COMPILE_CACHE, "1");
        assert.isTrue(Option.isNone(yield* Queue.poll(reports)));

        yield* instance.stop();
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
