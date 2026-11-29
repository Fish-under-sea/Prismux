import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as NetService from "@prismux/core-shared/Net";

import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import type {
  DesktopBackendSnapshot,
  DesktopBackendStartConfig,
} from "../backend/DesktopBackendManager.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "./DesktopWslEnvironment.ts";
import * as DesktopWslBackend from "./DesktopWslBackend.ts";

function makeStubInstance(input: {
  readonly id: DesktopBackendPool.BackendInstanceId;
  readonly label: string;
  readonly snapshot: DesktopBackendSnapshot;
  readonly start?: Effect.Effect<void>;
}): DesktopBackendPool.DesktopBackendInstance {
  return {
    id: input.id,
    label: Effect.succeed(input.label),
    start: input.start ?? Effect.void,
    stop: () => Effect.void,
    currentConfig: Effect.succeed(Option.none<DesktopBackendStartConfig>()),
    snapshot: Effect.succeed(input.snapshot),
    waitForReady: (_timeout: Duration.Duration) => Effect.succeed(false),
  };
}

const idleSnapshot: DesktopBackendSnapshot = {
  desiredRunning: false,
  ready: false,
  activePid: Option.none(),
  restartAttempt: 5,
  restartScheduled: false,
};

const primarySnapshot: DesktopBackendSnapshot = {
  desiredRunning: true,
  ready: true,
  activePid: Option.some(123),
  restartAttempt: 0,
  restartScheduled: false,
};

const layerServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerBackendConfiguration = Layer.succeed(
  DesktopBackendConfiguration.DesktopBackendConfiguration,
  {
    resolvePrimary: Effect.die("unexpected resolvePrimary"),
    resolvePrimaryLabel: Effect.succeed("Windows"),
    resolveWsl: () => Effect.die("unexpected resolveWsl"),
    currentBootstrapToken: Effect.die("unexpected currentBootstrapToken"),
  } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"],
);

const layerNet = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(41773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
} satisfies NetService.NetService["Service"]);

describe("DesktopWslBackend", () => {
  it.effect("clears the stored preflight error when a registered WSL backend becomes ready", () => {
    let registeredSpec: DesktopBackendPool.BackendInstanceSpec | undefined;
    let registeredWsl: DesktopBackendPool.DesktopBackendInstance | undefined;
    let startCount = 0;
    const primary = makeStubInstance({
      id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
      label: "Windows",
      snapshot: primarySnapshot,
    });
    const layerPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
      get: (id) =>
        Effect.succeed(
          id === DesktopBackendPool.PRIMARY_INSTANCE_ID
            ? Option.some(primary)
            : Option.none<DesktopBackendPool.DesktopBackendInstance>(),
        ),
      list: Effect.sync(() => (registeredWsl === undefined ? [primary] : [primary, registeredWsl])),
      primary: Effect.succeed(primary),
      register: (spec) =>
        Effect.sync(() => {
          registeredSpec = spec;
          registeredWsl = makeStubInstance({
            id: spec.id,
            label: "WSL",
            snapshot: idleSnapshot,
            start: Effect.sync(() => {
              startCount += 1;
            }),
          });
          return registeredWsl;
        }),
      unregister: () =>
        Effect.sync(() => {
          registeredWsl = undefined;
        }),
    } satisfies DesktopBackendPool.DesktopBackendPool["Service"]);

    return Effect.gen(function* () {
      const backend = yield* DesktopWslBackend.DesktopWslBackend;

      yield* backend.reconcile;
      const spec = registeredSpec;
      assert.isDefined(spec);
      if (spec === undefined) {
        throw new Error("Expected WSL backend registration");
      }
      const recordFailure = spec.onPreflightFailed;
      const recordOwnershipFailure = spec.onStateDirOwned;
      const clearFailure = spec.onReady;
      assert.isDefined(recordFailure);
      assert.isDefined(recordOwnershipFailure);
      assert.isDefined(clearFailure);
      if (
        recordFailure === undefined ||
        recordOwnershipFailure === undefined ||
        clearFailure === undefined
      ) {
        throw new Error("Expected WSL backend callbacks");
      }

      assert.isFalse(yield* recordFailure({ reason: "Node.js not found", fatal: true }));
      assert.deepEqual(yield* backend.lastPreflightError, Option.some("Node.js not found"));

      yield* recordOwnershipFailure();
      const refusal = yield* backend.lastPreflightError;
      assert.include(Option.getOrThrow(refusal), "Another Prismux server");
      yield* backend.reconcile;
      assert.equal(startCount, 1);
      assert.deepEqual(yield* backend.lastPreflightError, refusal);

      yield* clearFailure(new URL("http://127.0.0.1:41773"), 123);
      assert.deepEqual(yield* backend.lastPreflightError, Option.none());
      yield* recordOwnershipFailure();
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      yield* settings.setWslDistro("Debian");
      yield* backend.reconcile;
      assert.equal(startCount, 2);
      assert.deepEqual(yield* backend.lastPreflightError, Option.none());
      const nextSpec = registeredSpec;
      if (nextSpec?.onStateDirOwned === undefined) throw new Error("Expected ownership callback");
      yield* nextSpec.onStateDirOwned();
      yield* settings.setWslBackendEnabled(false);
      yield* backend.reconcile;
      yield* settings.setWslBackendEnabled(true);
      yield* backend.reconcile;
      assert.equal(startCount, 3);
      assert.deepEqual(yield* backend.lastPreflightError, Option.none());
    }).pipe(
      Effect.provide(
        DesktopWslBackend.layer.pipe(
          Layer.provideMerge(layerPool),
          Layer.provideMerge(layerBackendConfiguration),
          Layer.provideMerge(layerServerExposure),
          Layer.provideMerge(layerNet),
          Layer.provideMerge(
            DesktopAppSettings.layerTest({
              ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
              wslBackendEnabled: true,
              wslDistro: "Ubuntu",
              wslOnly: false,
            }),
          ),
          Layer.provideMerge(DesktopWslEnvironment.layerTest({ isAvailable: true })),
        ),
      ),
    );
  });

  it("formats concise actionable startup failure summaries from stderr output tails", () => {
    const withModuleError = DesktopWslBackend.formatWslStartupFailureSummary({
      reason: "Process exited with code 1",
      managedPolicy: false,
      output: [
        "\u001b[33mStarting Prismux server...\u001b[0m",
        "node:internal/modules/cjs/loader:1228",
        "  throw err;",
        "  ^",
        "",
        "\u001b[31mError: Cannot find module '@ff-labs/fff-bin-linux-x64-gnu'\u001b[0m",
        "    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)",
        "Node.js v24.14.0",
      ].join("\n"),
    });
    assert.equal(
      withModuleError,
      "Process exited with code 1: Error: Cannot find module '@ff-labs/fff-bin-linux-x64-gnu'",
    );

    const reasonOnly = DesktopWslBackend.formatWslStartupFailureSummary({
      reason: "Readiness check timed out",
      managedPolicy: false,
      output: "   \n    at Timeout._onTimeout (server.js:12:5)\n",
    });
    assert.equal(reasonOnly, "Readiness check timed out");
  });

  it.effect(
    "records and clears async startup errors and notifies windows on state changes",
    () => {
      let registeredSpec: DesktopBackendPool.BackendInstanceSpec | undefined;
      let registeredWsl: DesktopBackendPool.DesktopBackendInstance | undefined;
      let startCount = 0;
      const sentChannels: string[] = [];
      const primary = makeStubInstance({
        id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
        label: "Windows",
        snapshot: primarySnapshot,
      });
      const layerPool = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
        get: (id) =>
          Effect.succeed(
            id === DesktopBackendPool.PRIMARY_INSTANCE_ID
              ? Option.some(primary)
              : Option.none<DesktopBackendPool.DesktopBackendInstance>(),
          ),
        list: Effect.sync(() => (registeredWsl === undefined ? [primary] : [primary, registeredWsl])),
        primary: Effect.succeed(primary),
        register: (spec) =>
          Effect.sync(() => {
            registeredSpec = spec;
            registeredWsl = makeStubInstance({
              id: spec.id,
              label: "WSL",
              snapshot: idleSnapshot,
              start: Effect.sync(() => {
                startCount += 1;
              }),
            });
            return registeredWsl;
          }),
        unregister: () =>
          Effect.sync(() => {
            registeredWsl = undefined;
          }),
      } satisfies DesktopBackendPool.DesktopBackendPool["Service"]);

      const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
        sendAll: (channel) =>
          Effect.sync(() => {
            sentChannels.push(channel);
          }),
      } as ElectronWindow.ElectronWindow["Service"]);

      return Effect.gen(function* () {
        const backend = yield* DesktopWslBackend.DesktopWslBackend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* backend.reconcile;
        const onStartupFailure = registeredSpec?.onStartupFailure;
        const onReady = registeredSpec?.onReady;
        assert.isDefined(onStartupFailure);
        assert.isDefined(onReady);
        if (onStartupFailure === undefined || onReady === undefined) {
          throw new Error("Expected WSL backend lifecycle callbacks");
        }

        const sampleFailure = {
          reason: "Process exited with code 1",
          managedPolicy: false,
          output:
            "Error: Cannot find module '@ff-labs/fff-bin-linux-x64-gnu'\n    at Module._resolveFilename (loader.js:1:1)",
        };

        yield* onStartupFailure(sampleFailure);
        assert.deepEqual(
          yield* backend.lastStartupError,
          Option.some(
            "Process exited with code 1: Error: Cannot find module '@ff-labs/fff-bin-linux-x64-gnu'",
          ),
        );
        assert.deepEqual(sentChannels, [IpcChannels.WSL_STATE_CHANGED_CHANNEL]);

        yield* onReady(new URL("http://127.0.0.1:41773"), 456);
        assert.deepEqual(yield* backend.lastStartupError, Option.none());
        assert.deepEqual(sentChannels, [
          IpcChannels.WSL_STATE_CHANGED_CHANNEL,
          IpcChannels.WSL_STATE_CHANGED_CHANNEL,
        ]);

        // Clearing on reconcile retry
        yield* onStartupFailure(sampleFailure);
        assert.isTrue(Option.isSome(yield* backend.lastStartupError));
        yield* backend.reconcile;
        assert.equal(startCount, 2);
        assert.deepEqual(yield* backend.lastStartupError, Option.none());

        // Clearing on distro change
        yield* onStartupFailure(sampleFailure);
        yield* settings.setWslDistro("Debian");
        yield* backend.reconcile;
        assert.equal(startCount, 3);
        assert.deepEqual(yield* backend.lastStartupError, Option.none());

        // Clearing on disable
        const debianFailure = registeredSpec?.onStartupFailure;
        assert.isDefined(debianFailure);
        if (debianFailure === undefined) {
          throw new Error("Expected Debian startup failure callback");
        }
        yield* debianFailure(sampleFailure);
        assert.isTrue(Option.isSome(yield* backend.lastStartupError));
        yield* settings.setWslBackendEnabled(false);
        yield* backend.reconcile;
        assert.deepEqual(yield* backend.lastStartupError, Option.none());
      }).pipe(
        Effect.provide(
          DesktopWslBackend.layer.pipe(
            Layer.provideMerge(layerPool),
            Layer.provideMerge(layerBackendConfiguration),
            Layer.provideMerge(layerServerExposure),
            Layer.provideMerge(layerNet),
            Layer.provideMerge(layerElectronWindow),
            Layer.provideMerge(
              DesktopAppSettings.layerTest({
                ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
                wslBackendEnabled: true,
                wslDistro: "Ubuntu",
                wslOnly: false,
              }),
            ),
            Layer.provideMerge(DesktopWslEnvironment.layerTest({ isAvailable: true })),
          ),
        ),
      );
    },
  );
});
