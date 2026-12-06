import type * as Electron from "electron";
import { DesktopHostTelemetryMessage } from "@prismux/core-contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ElectronApp from "../electron/ElectronApp.ts";
import type * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopHostTelemetryBridge from "./DesktopHostTelemetryBridge.ts";

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopHostTelemetryMessage),
);

interface FakePowerMonitorHarness {
  readonly service: ElectronPowerMonitor.ElectronPowerMonitor["Service"];
  setIdleTime: (seconds: number) => void;
  setIdleState: (state: ElectronPowerMonitor.ElectronIdleState) => void;
  setOnBattery: (onBattery: boolean) => void;
  setThermalState: (state: ElectronPowerMonitor.ElectronThermalState) => void;
  emitSimple: (
    eventName: "lock-screen" | "unlock-screen" | "on-ac" | "on-battery" | "suspend" | "resume",
  ) => void;
  emitThermal: (state: ElectronPowerMonitor.ElectronThermalState) => void;
  emitSpeedLimit: (limit: number) => void;
  readonly activeListeners: ReadonlyMap<string, number>;
}

function makeFakePowerMonitor(): FakePowerMonitorHarness {
  let idleTime = 4;
  let idleState: ElectronPowerMonitor.ElectronIdleState = "active";
  let onBattery = false;
  let thermalState: ElectronPowerMonitor.ElectronThermalState = "unknown";
  const simpleListeners = new Map<string, Set<() => void>>();
  const thermalListeners = new Set<(state: ElectronPowerMonitor.ElectronThermalState) => void>();
  const speedLimitListeners = new Set<(limit: number) => void>();
  const activeListeners = new Map<string, number>();

  const bump = (name: string, delta: number) => {
    activeListeners.set(name, (activeListeners.get(name) ?? 0) + delta);
  };

  const service: ElectronPowerMonitor.ElectronPowerMonitor["Service"] = {
    isOnBatteryPower: Effect.sync(() => onBattery),
    getSystemIdleTime: Effect.sync(() => idleTime),
    getSystemIdleState: () => Effect.sync(() => idleState),
    getCurrentThermalState: Effect.sync(() => thermalState),
    onSimpleEvent: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let set = simpleListeners.get(eventName);
          if (!set) {
            set = new Set();
            simpleListeners.set(eventName, set);
          }
          set.add(listener);
          bump(eventName, 1);
        }),
        () =>
          Effect.sync(() => {
            simpleListeners.get(eventName)?.delete(listener);
            bump(eventName, -1);
          }),
      ).pipe(Effect.asVoid),
    onThermalStateChange: (listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          thermalListeners.add(listener);
          bump("thermal-state-change", 1);
        }),
        () =>
          Effect.sync(() => {
            thermalListeners.delete(listener);
            bump("thermal-state-change", -1);
          }),
      ).pipe(Effect.asVoid),
    onSpeedLimitChange: (listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          speedLimitListeners.add(listener);
          bump("speed-limit-change", 1);
        }),
        () =>
          Effect.sync(() => {
            speedLimitListeners.delete(listener);
            bump("speed-limit-change", -1);
          }),
      ).pipe(Effect.asVoid),
  };

  return {
    service,
    setIdleTime: (seconds) => {
      idleTime = seconds;
    },
    setIdleState: (state) => {
      idleState = state;
    },
    setOnBattery: (value) => {
      onBattery = value;
    },
    setThermalState: (state) => {
      thermalState = state;
    },
    emitSimple: (eventName) => {
      for (const listener of simpleListeners.get(eventName) ?? []) {
        listener();
      }
    },
    emitThermal: (state) => {
      thermalState = state;
      for (const listener of thermalListeners) {
        listener(state);
      }
    },
    emitSpeedLimit: (limit) => {
      for (const listener of speedLimitListeners) {
        listener(limit);
      }
    },
    activeListeners,
  };
}

function makeFakeElectronApp(
  getMetrics: () => ReadonlyArray<Electron.ProcessMetric>,
): ElectronApp.ElectronApp["Service"] {
  return {
    getAppMetrics: Effect.sync(getMetrics),
  } as unknown as ElectronApp.ElectronApp["Service"];
}

describe("DesktopHostTelemetryBridge", () => {
  it("normalizes Electron ProcessMetric KiB values, types, and filters invalid PIDs", () => {
    assert.isNull(
      DesktopHostTelemetryBridge.normalizeElectronProcessMetric({
        pid: 0,
        type: "Browser",
        creationTime: 1000,
        cpu: { percentCPUUsage: 1, idleWakeupsPerSecond: 2 },
        memory: { workingSetSize: 100, peakWorkingSetSize: 200 },
      } as Electron.ProcessMetric),
    );

    const normalized = DesktopHostTelemetryBridge.normalizeElectronProcessMetric({
      pid: 4242,
      type: "GPU",
      name: "GPU Process",
      serviceName: "viz",
      creationTime: 1_700_000_000_000.6,
      cpu: { percentCPUUsage: 3.5, cumulativeCPUUsage: 12.25, idleWakeupsPerSecond: 9 },
      memory: { workingSetSize: 100, peakWorkingSetSize: 80 },
    } as Electron.ProcessMetric);

    assert.deepEqual(normalized, {
      pid: 4242,
      creationTimeMs: 1_700_000_000_001,
      type: "GPU",
      name: "GPU Process",
      serviceName: "viz",
      cpuPercent: 3.5,
      cumulativeCpuSeconds: 12.25,
      idleWakeupsPerSecond: 9,
      workingSetBytes: 100 * 1024,
      peakWorkingSetBytes: 100 * 1024,
    });

    assert.equal(
      DesktopHostTelemetryBridge.normalizeElectronProcessType("FutureWorker"),
      "Unknown",
    );
  });

  it.effect(
    "emits immediate hello + snapshot, pushes powerMonitor events, responds to control intervals, and cleans up on scope close",
    () =>
      Effect.gen(function* () {
        const power = makeFakePowerMonitor();
        const metrics: Array<Electron.ProcessMetric> = [
          {
            pid: 9001,
            type: "Browser",
            name: "Prismux",
            creationTime: 5_000,
            cpu: { percentCPUUsage: 1.2, cumulativeCPUUsage: 4.5, idleWakeupsPerSecond: 5 },
            memory: { workingSetSize: 512, peakWorkingSetSize: 1024 },
          } as Electron.ProcessMetric,
          {
            pid: 9002,
            type: "Tab",
            name: "Renderer",
            creationTime: 5_100,
            cpu: { percentCPUUsage: 2.4, idleWakeupsPerSecond: 12 },
            memory: { workingSetSize: 1024, peakWorkingSetSize: 2048 },
          } as Electron.ProcessMetric,
        ];

        const runScope = yield* Scope.make("sequential");
        const bridge = yield* DesktopHostTelemetryBridge.make({
          electronPid: 9001,
          electronApp: Option.some(makeFakeElectronApp(() => metrics)),
          powerMonitor: Option.some(power.service),
          activeIntervalMs: 1_000,
          idleIntervalMs: 10_000,
          diagnosticsMaxIntervalMs: 1_000,
        }).pipe(Scope.provide(runScope));

        const received = yield* Queue.unbounded<DesktopHostTelemetryMessage>();
        const readerFiber = yield* bridge.stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.trim().length > 0),
          Stream.mapEffect((line) => decodeMessage(line)),
          Stream.runForEach((msg) => Queue.offer(received, msg).pipe(Effect.asVoid)),
          Effect.forkChild,
        );

        // 1. Handshake hello + initial snapshot arrive immediately without waiting on any timer.
        const first = yield* Queue.take(received);
        assert.deepEqual(first, {
          version: 1,
          type: "desktopTelemetryHello",
          electronPid: 9001,
        });

        const initial = yield* Queue.take(received);
        assert.equal(initial.type, "desktopTelemetry");
        if (initial.type !== "desktopTelemetry") {
          throw new Error("Expected initial desktopTelemetry snapshot");
        }
        assert.equal(initial.sequence, 1);
        assert.equal(initial.electronPid, 9001);
        assert.equal(initial.power.source, "electron-main");
        assert.equal(initial.power.idle, "false");
        assert.equal(initial.power.idleSeconds, 4);
        assert.equal(initial.power.locked, "false");
        assert.equal(initial.power.onBattery, "false");
        assert.equal(initial.electronProcesses.length, 2);
        assert.equal(initial.electronProcesses[0]!.workingSetBytes, 512 * 1024);

        // 2. Event-driven lock-screen / unlock-screen / thermal / speedLimit updates push immediately.
        power.emitSimple("lock-screen");
        const lockedMsg = yield* Queue.take(received);
        assert.equal(lockedMsg.type, "desktopTelemetry");
        if (lockedMsg.type === "desktopTelemetry") {
          assert.equal(lockedMsg.power.locked, "true");
        }

        power.emitSimple("unlock-screen");
        const unlockedMsg = yield* Queue.take(received);
        assert.equal(unlockedMsg.type, "desktopTelemetry");
        if (unlockedMsg.type === "desktopTelemetry") {
          assert.equal(unlockedMsg.power.locked, "false");
        }

        power.emitThermal("serious");
        const thermalMsg = yield* Queue.take(received);
        assert.equal(thermalMsg.type, "desktopTelemetry");
        if (thermalMsg.type === "desktopTelemetry") {
          assert.equal(thermalMsg.power.thermalState, "serious");
        }

        power.emitSpeedLimit(75);
        const speedMsg = yield* Queue.take(received);
        assert.equal(speedMsg.type, "desktopTelemetry");
        if (speedMsg.type === "desktopTelemetry") {
          assert.deepEqual(speedMsg.speedLimitPercent, Option.some(75));
        }

        // 3. Control messages switch between fast diagnostics polling and low-overhead idle polling.
        yield* bridge.handleControlMessage({
          version: 1,
          type: "setHostPowerIntervals",
          activeIntervalMs: 500,
          idleIntervalMs: 5_000,
        });
        yield* bridge.handleControlMessage({
          version: 1,
          type: "setDiagnosticsDemand",
          enabled: true,
        });
        // Enabling diagnostics triggers an immediate sample.
        const demandMsg = yield* Queue.take(received);
        assert.equal(demandMsg.type, "desktopTelemetry");

        // Advancing 500ms while diagnosticsDemand=true produces another periodic sample.
        yield* TestClock.adjust(Duration.millis(500));
        const fastTickMsg = yield* Queue.take(received);
        assert.equal(fastTickMsg.type, "desktopTelemetry");

        // Disabling diagnosticsDemand drops cadence to idleIntervalMs (5000ms).
        yield* bridge.handleControlMessage({
          version: 1,
          type: "setDiagnosticsDemand",
          enabled: false,
        });
        yield* TestClock.adjust(Duration.millis(1_000));
        assert.isTrue(Option.isNone(yield* Queue.poll(received)));

        yield* TestClock.adjust(Duration.millis(4_000));
        const idleTickMsg = yield* Queue.take(received);
        assert.equal(idleTickMsg.type, "desktopTelemetry");

        // 4. Closing runScope unregisters every powerMonitor listener and ends the stream cleanly.
        yield* Scope.close(runScope, Exit.void);
        yield* Fiber.join(readerFiber);
        for (const count of power.activeListeners.values()) {
          assert.equal(count, 0);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("absorbs Electron API defects gracefully on unsupported platforms", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const throwingApp = {
          getAppMetrics: Effect.sync(() => {
            throw new Error("Electron app unavailable");
          }),
        } as unknown as ElectronApp.ElectronApp["Service"];
        const throwingPower = {
          isOnBatteryPower: Effect.sync(() => {
            throw new Error("unsupported");
          }),
          getSystemIdleTime: Effect.sync(() => {
            throw new Error("unsupported");
          }),
          getSystemIdleState: () =>
            Effect.sync(() => {
              throw new Error("unsupported");
            }),
          getCurrentThermalState: Effect.sync(() => {
            throw new Error("unsupported");
          }),
          onSimpleEvent: () =>
            Effect.sync(() => {
              throw new Error("unsupported");
            }),
          onThermalStateChange: () =>
            Effect.sync(() => {
              throw new Error("unsupported");
            }),
          onSpeedLimitChange: () =>
            Effect.sync(() => {
              throw new Error("unsupported");
            }),
        } as unknown as ElectronPowerMonitor.ElectronPowerMonitor["Service"];

        const bridge = yield* DesktopHostTelemetryBridge.make({
          electronPid: 1234,
          electronApp: Option.some(throwingApp),
          powerMonitor: Option.some(throwingPower),
        });

        const frames = yield* bridge.stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.trim().length > 0),
          Stream.take(2),
          Stream.mapEffect((line) => decodeMessage(line)),
          Stream.runCollect,
        );
        assert.equal(frames.length, 2);
        assert.equal(frames[0]!.type, "desktopTelemetryHello");
        assert.equal(frames[1]!.type, "desktopTelemetry");
        if (frames[1]!.type === "desktopTelemetry") {
          assert.deepEqual(frames[1]!.electronProcesses, []);
          assert.equal(frames[1]!.power.idle, "unknown");
          assert.equal(frames[1]!.power.locked, "unknown");
        }
      }),
    ),
  );
});
