import type * as Electron from "electron";
import {
  type BackgroundBooleanState,
  type DesktopElectronProcessMetric,
  type DesktopElectronProcessType,
  DesktopHostTelemetryMessage,
  type DesktopHostTelemetrySnapshot,
  type DesktopTelemetryControlMessage,
  type HostPowerThermalState,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as ElectronApp from "../electron/ElectronApp.ts";
import type * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";

export const DEFAULT_ACTIVE_INTERVAL_MS = 30_000;
export const DEFAULT_IDLE_INTERVAL_MS = 120_000;
export const DEFAULT_DIAGNOSTICS_MAX_INTERVAL_MS = 2_000;
export const DEFAULT_IDLE_THRESHOLD_SECONDS = 60;
const MIN_POLL_INTERVAL_MS = 10;
const OUTBOX_CAPACITY = 32;

const ALLOWED_ELECTRON_PROCESS_TYPES = new Set<DesktopElectronProcessType>([
  "Browser",
  "Tab",
  "Utility",
  "Zygote",
  "Sandbox helper",
  "GPU",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "Unknown",
]);

const ALLOWED_THERMAL_STATES = new Set<HostPowerThermalState>([
  "unknown",
  "nominal",
  "fair",
  "serious",
  "critical",
]);

const encodeTelemetryMessage = Schema.encodeSync(
  Schema.fromJsonString(DesktopHostTelemetryMessage),
);
const lineEncoder = new TextEncoder();

export interface DesktopHostTelemetryBridge {
  readonly stream: Stream.Stream<Uint8Array>;
  readonly handleControlMessage: (message: DesktopTelemetryControlMessage) => Effect.Effect<void>;
  readonly sampleNow: Effect.Effect<void>;
}

export interface MakeDesktopHostTelemetryBridgeOptions {
  readonly electronPid?: number;
  readonly electronApp?: Option.Option<ElectronApp.ElectronApp["Service"]>;
  readonly powerMonitor?: Option.Option<ElectronPowerMonitor.ElectronPowerMonitor["Service"]>;
  readonly activeIntervalMs?: number;
  readonly idleIntervalMs?: number;
  readonly diagnosticsMaxIntervalMs?: number;
  readonly idleThresholdSeconds?: number;
}

interface BridgeState {
  readonly sequence: number;
  readonly diagnosticsDemand: boolean;
  readonly activeIntervalMs: number;
  readonly idleIntervalMs: number;
  readonly lockedOverride: BackgroundBooleanState;
  readonly suspended: boolean;
  readonly onBatteryOverride: BackgroundBooleanState;
  readonly thermalStateOverride: HostPowerThermalState;
  readonly speedLimitPercent: Option.Option<number>;
}

interface EventSamplingOverrides {
  readonly onBattery?: BackgroundBooleanState;
  readonly locked?: BackgroundBooleanState;
  readonly thermalState?: HostPowerThermalState;
}

type WakeSignal =
  | { readonly kind: "reschedule" }
  | { readonly kind: "sample"; readonly overrides?: EventSamplingOverrides };

function safeNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function kibToBytes(kib: unknown): number {
  const valid = safeNonNegativeNumber(kib);
  return valid === null ? 0 : Math.round(valid * 1024);
}

export function normalizeElectronProcessType(value: unknown): DesktopElectronProcessType {
  if (
    typeof value === "string" &&
    ALLOWED_ELECTRON_PROCESS_TYPES.has(value as DesktopElectronProcessType)
  ) {
    return value as DesktopElectronProcessType;
  }
  return "Unknown";
}

export function normalizeElectronThermalState(value: unknown): HostPowerThermalState {
  if (typeof value === "string" && ALLOWED_THERMAL_STATES.has(value as HostPowerThermalState)) {
    return value as HostPowerThermalState;
  }
  return "unknown";
}

export function normalizeElectronProcessMetric(
  metric: Electron.ProcessMetric,
): DesktopElectronProcessMetric | null {
  if (!Number.isInteger(metric.pid) || metric.pid <= 0) {
    return null;
  }
  const creationTimeMs = Math.round(safeNonNegativeNumber(metric.creationTime) ?? 0);
  const workingSetBytes = kibToBytes(metric.memory?.workingSetSize);
  const peakWorkingSetBytes = Math.max(
    workingSetBytes,
    kibToBytes(metric.memory?.peakWorkingSetSize),
  );
  const cpuPercent = safeNonNegativeNumber(metric.cpu?.percentCPUUsage) ?? 0;
  const cumulativeCpuSeconds = safeNonNegativeNumber(metric.cpu?.cumulativeCPUUsage);
  const idleWakeupsPerSecond = safeNonNegativeNumber(metric.cpu?.idleWakeupsPerSecond) ?? 0;
  const name = typeof metric.name === "string" && metric.name.length > 0 ? metric.name : undefined;
  const serviceName =
    typeof metric.serviceName === "string" && metric.serviceName.length > 0
      ? metric.serviceName
      : undefined;

  return {
    pid: metric.pid,
    creationTimeMs,
    type: normalizeElectronProcessType(metric.type),
    ...(name !== undefined ? { name } : {}),
    ...(serviceName !== undefined ? { serviceName } : {}),
    cpuPercent,
    ...(cumulativeCpuSeconds !== null ? { cumulativeCpuSeconds } : {}),
    idleWakeupsPerSecond,
    workingSetBytes,
    peakWorkingSetBytes,
  };
}

export function resolveTelemetryPollIntervalMs(input: {
  readonly diagnosticsDemand: boolean;
  readonly activeIntervalMs: number;
  readonly idleIntervalMs: number;
  readonly diagnosticsMaxIntervalMs: number;
}): number {
  if (input.diagnosticsDemand) {
    return Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.min(input.activeIntervalMs, input.diagnosticsMaxIntervalMs),
    );
  }
  return Math.max(MIN_POLL_INTERVAL_MS, input.idleIntervalMs);
}

function safeRead<A, E>(effect: Effect.Effect<A, E>, fallback: A): Effect.Effect<A> {
  return effect.pipe(Effect.catchCause(() => Effect.succeed(fallback)));
}

function encodeNdjsonFrame(message: DesktopHostTelemetryMessage): Uint8Array | null {
  try {
    return lineEncoder.encode(`${encodeTelemetryMessage(message)}\n`);
  } catch {
    return null;
  }
}

/**
 * Creates a per-backend-run Electron host telemetry bridge bound to the caller's `Scope`.
 *
 * - Immediately emits `desktopTelemetryHello` as the very first frame on `fd 4`, followed by
 *   an initial `desktopTelemetry` snapshot so `DesktopTelemetryReceiver` enters `healthy` right away.
 * - Subscribes to Electron `powerMonitor` events for instant incremental frames and polls
 *   `powerMonitor` + `app.getAppMetrics()` at a cadence governed by `setDiagnosticsDemand` and
 *   `setHostPowerIntervals`.
 * - Shuts down cleanly when the owning backend `runScope` closes so restarted backends always
 *   receive a fresh, never-closed stream.
 */
export const make = Effect.fn("desktop.telemetry.hostBridge.make")(function* (
  options: MakeDesktopHostTelemetryBridgeOptions = {},
): Effect.fn.Return<DesktopHostTelemetryBridge, never, Scope.Scope> {
  const electronPid =
    options.electronPid !== undefined &&
    Number.isInteger(options.electronPid) &&
    options.electronPid > 0
      ? options.electronPid
      : process.pid;
  const electronAppOption = options.electronApp ?? Option.none();
  const powerMonitorOption = options.powerMonitor ?? Option.none();
  const idleThresholdSeconds = Math.max(
    1,
    Math.round(options.idleThresholdSeconds ?? DEFAULT_IDLE_THRESHOLD_SECONDS),
  );
  const diagnosticsMaxIntervalMs = Math.max(
    MIN_POLL_INTERVAL_MS,
    Math.round(options.diagnosticsMaxIntervalMs ?? DEFAULT_DIAGNOSTICS_MAX_INTERVAL_MS),
  );

  const stateRef = yield* Ref.make<BridgeState>({
    sequence: 0,
    diagnosticsDemand: false,
    activeIntervalMs: Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.round(options.activeIntervalMs ?? DEFAULT_ACTIVE_INTERVAL_MS),
    ),
    idleIntervalMs: Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.round(options.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS),
    ),
    lockedOverride: "unknown",
    suspended: false,
    onBatteryOverride: "unknown",
    thermalStateOverride: "unknown",
    speedLimitPercent: Option.none(),
  });

  const outbox = yield* Queue.sliding<Uint8Array, Cause.Done>(OUTBOX_CAPACITY);
  const wakeQueue = yield* Queue.sliding<WakeSignal>(8);

  // Register queue end/shutdown first so sequential LIFO scope teardown interrupts the polling fiber
  // and detaches powerMonitor listeners before closing the queues cleanly.
  yield* Effect.addFinalizer(() =>
    Effect.all([Queue.end(outbox), Queue.shutdown(wakeQueue)], {
      concurrency: "unbounded",
      discard: true,
    }),
  );

  const collectAndOfferSnapshot = (overrides?: EventSamplingOverrides): Effect.Effect<void> =>
    Effect.gen(function* () {
      const sampledAtUnixMs = Math.max(0, Math.round(yield* Clock.currentTimeMillis));
      const sampledAt = DateTime.makeUnsafe(sampledAtUnixMs);

      const rawMetrics = yield* Option.match(electronAppOption, {
        onNone: () => Effect.succeed([] as ReadonlyArray<Electron.ProcessMetric>),
        onSome: (app) => safeRead(app.getAppMetrics, [] as ReadonlyArray<Electron.ProcessMetric>),
      });
      const electronProcesses: DesktopElectronProcessMetric[] = [];
      for (const metric of rawMetrics) {
        const normalized = normalizeElectronProcessMetric(metric);
        if (normalized !== null) {
          electronProcesses.push(normalized);
        }
      }

      const [rawIdleSeconds, rawIdleState, rawOnBattery, rawThermalState] = yield* Option.match(
        powerMonitorOption,
        {
          onNone: () =>
            Effect.succeed([null, null, null, null] as readonly [
              number | null,
              ElectronPowerMonitor.ElectronIdleState | null,
              boolean | null,
              ElectronPowerMonitor.ElectronThermalState | null,
            ]),
          onSome: (pm) =>
            Effect.all([
              safeRead(pm.getSystemIdleTime, null),
              safeRead(pm.getSystemIdleState(idleThresholdSeconds), null),
              safeRead(pm.isOnBatteryPower, null),
              safeRead(pm.getCurrentThermalState, null),
            ]),
        },
      );

      const idleSeconds =
        typeof rawIdleSeconds === "number" && Number.isFinite(rawIdleSeconds) && rawIdleSeconds >= 0
          ? Math.floor(rawIdleSeconds)
          : null;

      const [sequence, currentState] = yield* Ref.modify(stateRef, (current) => {
        const nextSequence = current.sequence + 1;
        return [[nextSequence, current] as const, { ...current, sequence: nextSequence }] as const;
      });

      const locked: BackgroundBooleanState =
        overrides?.locked !== undefined
          ? overrides.locked
          : rawIdleState === "locked"
            ? "true"
            : currentState.lockedOverride !== "unknown"
              ? currentState.lockedOverride
              : rawIdleState === "active" || rawIdleState === "idle"
                ? "false"
                : "unknown";

      const idle: BackgroundBooleanState =
        rawIdleState === "idle"
          ? "true"
          : rawIdleState === "active"
            ? "false"
            : idleSeconds !== null
              ? idleSeconds >= idleThresholdSeconds
                ? "true"
                : "false"
              : "unknown";

      const onBattery: BackgroundBooleanState =
        overrides?.onBattery !== undefined
          ? overrides.onBattery
          : typeof rawOnBattery === "boolean"
            ? rawOnBattery
              ? "true"
              : "false"
            : currentState.onBatteryOverride;

      const polledThermalState = normalizeElectronThermalState(rawThermalState);
      const thermalState: HostPowerThermalState =
        overrides?.thermalState !== undefined
          ? overrides.thermalState
          : polledThermalState !== "unknown"
            ? polledThermalState
            : currentState.thermalStateOverride;

      const snapshot: DesktopHostTelemetrySnapshot = {
        version: 1,
        type: "desktopTelemetry",
        sequence,
        sampledAtUnixMs,
        electronPid,
        power: {
          source: "electron-main",
          idle,
          idleSeconds,
          locked,
          suspended: currentState.suspended,
          onBattery,
          lowPowerMode: "unknown",
          thermalState,
          stale: false,
          updatedAt: sampledAt,
        },
        speedLimitPercent: currentState.speedLimitPercent,
        electronProcesses,
      };

      const encoded = encodeNdjsonFrame(snapshot);
      if (encoded !== null) {
        yield* Queue.offer(outbox, encoded).pipe(Effect.ignore);
      }
    });

  // Subscribe to Electron powerMonitor events for immediate incremental updates.
  if (Option.isSome(powerMonitorOption)) {
    const powerMonitor = powerMonitorOption.value;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());

    const onPowerEvent = (
      update: (current: BridgeState) => BridgeState,
      overrides?: EventSamplingOverrides,
    ) => {
      runFork(
        Ref.update(stateRef, update).pipe(
          Effect.andThen(
            Queue.offer(
              wakeQueue,
              overrides !== undefined ? { kind: "sample", overrides } : { kind: "sample" },
            ),
          ),
          Effect.ignore,
        ),
      );
    };

    const registerSafe = <E>(effect: Effect.Effect<void, E, Scope.Scope>) =>
      effect.pipe(Effect.ignoreCause);

    yield* registerSafe(
      powerMonitor.onSimpleEvent("lock-screen", () => {
        onPowerEvent((current) => ({ ...current, lockedOverride: "true" }), { locked: "true" });
      }),
    );
    yield* registerSafe(
      powerMonitor.onSimpleEvent("unlock-screen", () => {
        onPowerEvent((current) => ({ ...current, lockedOverride: "false" }), { locked: "false" });
      }),
    );
    yield* registerSafe(
      powerMonitor.onSimpleEvent("suspend", () => {
        onPowerEvent((current) => ({ ...current, suspended: true }));
      }),
    );
    yield* registerSafe(
      powerMonitor.onSimpleEvent("resume", () => {
        onPowerEvent((current) => ({ ...current, suspended: false }));
      }),
    );
    yield* registerSafe(
      powerMonitor.onSimpleEvent("on-ac", () => {
        onPowerEvent((current) => ({ ...current, onBatteryOverride: "false" }), {
          onBattery: "false",
        });
      }),
    );
    yield* registerSafe(
      powerMonitor.onSimpleEvent("on-battery", () => {
        onPowerEvent((current) => ({ ...current, onBatteryOverride: "true" }), {
          onBattery: "true",
        });
      }),
    );
    yield* registerSafe(
      powerMonitor.onThermalStateChange((nextThermalState) => {
        const normalized = normalizeElectronThermalState(nextThermalState);
        onPowerEvent((current) => ({ ...current, thermalStateOverride: normalized }), {
          thermalState: normalized,
        });
      }),
    );
    yield* registerSafe(
      powerMonitor.onSpeedLimitChange((limit) => {
        const nextLimit =
          typeof limit === "number" && Number.isFinite(limit) && limit >= 0 && limit <= 100
            ? Option.some(limit)
            : Option.none<number>();
        onPowerEvent((current) => ({ ...current, speedLimitPercent: nextLimit }));
      }),
    );
  }

  // Queue initial snapshot immediately behind the handshake frame.
  yield* collectAndOfferSnapshot();

  // Periodic + event-driven loop, automatically interrupted when the backend runScope closes.
  yield* Effect.forever(
    Effect.gen(function* () {
      const current = yield* Ref.get(stateRef);
      const intervalMs = resolveTelemetryPollIntervalMs({
        diagnosticsDemand: current.diagnosticsDemand,
        activeIntervalMs: current.activeIntervalMs,
        idleIntervalMs: current.idleIntervalMs,
        diagnosticsMaxIntervalMs,
      });
      const wake = yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(intervalMs)).pipe(Effect.as<WakeSignal>({ kind: "sample" })),
        Queue.take(wakeQueue),
      );
      if (wake.kind === "reschedule") {
        return;
      }
      yield* collectAndOfferSnapshot(wake.overrides);
    }),
  ).pipe(Effect.ignoreCause, Effect.forkScoped);

  const handleControlMessage: DesktopHostTelemetryBridge["handleControlMessage"] = (message) => {
    switch (message.type) {
      case "setDiagnosticsDemand":
        return Ref.modify(stateRef, (current) => [
          current.diagnosticsDemand !== message.enabled,
          { ...current, diagnosticsDemand: message.enabled },
        ]).pipe(
          Effect.flatMap((changed) =>
            !changed
              ? Effect.void
              : Queue.offer(
                  wakeQueue,
                  message.enabled ? { kind: "sample" } : { kind: "reschedule" },
                ).pipe(Effect.asVoid),
          ),
          Effect.ignore,
        );
      case "setHostPowerIntervals": {
        const nextActive = Math.max(MIN_POLL_INTERVAL_MS, Math.round(message.activeIntervalMs));
        const nextIdle = Math.max(MIN_POLL_INTERVAL_MS, Math.round(message.idleIntervalMs));
        return Ref.update(stateRef, (current) => ({
          ...current,
          activeIntervalMs: nextActive,
          idleIntervalMs: nextIdle,
        })).pipe(
          Effect.andThen(Queue.offer(wakeQueue, { kind: "reschedule" })),
          Effect.asVoid,
          Effect.ignore,
        );
      }
      default:
        return Effect.void;
    }
  };

  const helloFrame = encodeNdjsonFrame({
    version: 1,
    type: "desktopTelemetryHello",
    electronPid,
  });

  const stream: Stream.Stream<Uint8Array> =
    helloFrame !== null
      ? Stream.concat(Stream.make(helloFrame), Stream.fromQueue(outbox))
      : Stream.fromQueue(outbox);

  return {
    stream,
    handleControlMessage,
    sampleNow: collectAndOfferSnapshot(),
  };
});
