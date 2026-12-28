import {
  DEFAULT_ANDROID_AVD_NAME,
  DeviceControlInterruptedError,
  type DeviceError,
  type DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DeviceImageVariant,
  DeviceOperationError,
  type DevicePlatform,
  type DeviceSessionTouchIndicator,
  type DeviceServiceState,
  type DeviceSummary,
  type DeviceToolActInput,
  DeviceToolUnavailableError,
  LOCAL_DEVICE_HOST_ID,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ServerConfig from "../../../config.ts";
import { defaultAvdNameForVariant } from "../../../device/AndroidAvdManager.ts";
import {
  filterDeviceLogEntries,
  persistDeviceScreenshotPng,
} from "../../../device/DeviceBootstrapService.ts";
import {
  assertPrivilegedControlAllowed,
  executeDeviceApp,
  executeDeviceFile,
  executeDeviceShell,
  executeDeviceSystem,
  resolveDevicePlatformCapability,
} from "../../../device/DeviceFullControl.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import {
  prepareThreadDevicePullPath,
  prepareThreadRecordingOutputPath,
} from "../../../workspaceArtifactsDirectory.ts";
import { resolveThreadManagedArtifactLocation } from "../../threadArtifactLocation.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DeviceImageToolkit, DeviceStandardToolkit, DeviceToolkit } from "./tools.ts";

const activeDeviceRecordingPaths = new Map<string, string>();

function deviceRecordingKey(threadId: string, hostId: string, deviceId: string): string {
  return `${threadId}\u0000${hostId}\u0000${deviceId}`;
}

function agentDeviceTargetArgs(device: DeviceSummary): ReadonlyArray<string> {
  return device.platform === "ios"
    ? ["--platform", "ios", "--udid", device.id]
    : ["--platform", "android", "--serial", device.id];
}

const shellWord = (value: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

const shellWordWin = (value: string) =>
  /^[a-zA-Z0-9_./:\\-]+$/.test(value) ? value : `"${value.replaceAll('"', '`"')}"`;

function isWindowsLauncherCommand(command: string, platform?: NodeJS.Platform): boolean {
  if (platform !== undefined) return platform === "win32";
  return /\.(?:cmd|bat|exe)$/iu.test(command) || /^[A-Za-z]:[\\/]/u.test(command);
}

/** `targetArgs` are the flags the command still needs; a bound launcher needs none. */
export function agentDeviceQuickStart(
  device: DeviceSummary,
  targetArgs = agentDeviceTargetArgs(device),
  command = "agent-device",
  host?:
    | { readonly kind: "eas" }
    | { readonly kind: "simlock"; readonly installDirectory?: string },
  options?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly otherDevices?: ReadonlyArray<DeviceSummary> | undefined;
  },
): string {
  const isWindows = isWindowsLauncherCommand(command, options?.platform);
  const quoteArg = isWindows ? shellWordWin : shellWord;
  const executable = isWindows ? `& "${command.replaceAll('"', '`"')}"` : shellWord(command);
  const target = targetArgs.map(quoteArg).join(" ");
  const run = (args: string) => [executable, args, target].filter(Boolean).join(" ");
  const shotPath = isWindows ? "$env:TEMP\\shot.png" : "/tmp/shot.png";
  const recordPath = isWindows ? "$env:TEMP\\run.mp4" : "/tmp/run.mp4";
  const cap = resolveDevicePlatformCapability(device);
  const editionLine = (() => {
    if (device.platform !== "android") return "";
    if (cap.hasPlayStore || !cap.supportsRoot) {
      const rootAvd = options?.otherDevices?.find(
        (candidate) =>
          candidate.hostId === device.hostId &&
          candidate.platform === "android" &&
          candidate.id !== device.id &&
          candidate.supportsRoot !== false &&
          candidate.hasPlayStore !== true,
      );
      const switchHint = rootAvd
        ? ` Switch to '${rootAvd.name}' (deviceId: '${rootAvd.id}') or call device_open(preferredVariant: 'root') if you need adb root or /data/data access.`
        : " Call device_open(preferredVariant: 'root') or create a google_apis AVD via device_manage if you need adb root or /data/data access.";
      return `Edition: Google Play (release-signed, non-root; supports Google Play Store testing).${switchHint}`;
    }
    return "Edition: Root Dev (google_apis; supports adb root shell and /data/data/* access).";
  })();
  const platformNotes =
    host?.kind === "simlock"
      ? [
          "This device is leased from a Simlock pool (alpha in Prismux). The lease returns it to the pool, wiped, when it ends, so call device_close with shutdown: true when you are done. It starts with no apps installed.",
          host.installDirectory
            ? `agent-device accepts install for this lease only when run from ${host.installDirectory}.`
            : "",
        ]
          .filter(Boolean)
          .join(" ")
      : host?.kind === "eas"
        ? "This is an Expo Simulators session in the cloud. It bills the Expo account per minute until it stops, so call device_close with shutdown: true when you are done. It starts with no apps installed: install-from-source <url> installs a build from a URL (iOS needs a .tar.gz containing a .app), and install uploads one from this machine."
        : device.platform === "ios"
          ? "First use builds an XCTest runner and can take a couple of minutes; later commands are fast."
          : "The Android snapshot helper installs itself on first use.";
  return [
    `The user is watching ${device.name} (${device.version}) in the right-sidebar Device panel.`,
    ...(editionLine ? [editionLine] : []),
    "Prefer the structured Prismux MCP tools first (they run server-side without shell or localhost sandbox issues and stream live status to the user):",
    "  - device_status()  # check control owner (agent/human), generation, root & Play Store capabilities, and live settings",
    "  - device_inspect(mode: 'snapshot' | 'logs' | 'apps' | 'window_stack' | 'processes' | 'network')  # inspect @eN refs, filtered logs (level/hideSystemNoise), apps, stacks, processes, network/proxy",
    "  - device_act(action: 'launch_app' | 'terminate_app' | 'open_url' | 'tap' | 'long_press' | 'type' | 'swipe' | 'press_key' | 'alert' | 'appearance', ...)  # 长按和滑动可传 durationMs；需要差异回执时对点击、长按或按引用输入传 settle: true",
    device.platform === "android" && !cap.supportsRoot
      ? "  - device_shell(command)  # non-root shell on this Google Play image (call device_open(preferredVariant: 'root') for root shell)"
      : "  - device_shell(command, root?)  # root-capable shell on Root Dev local emulators (supports background jobs)",
    "  - device_app(action: 'install' | 'uninstall' | 'clear_data' | 'start' | 'stop' | 'list' | 'info' | 'permissions' | 'list_data', ...)",
    "  - device_file(action: 'push' | 'pull' | 'ls' | 'read' | 'rm', ...)  # supports root /data/data/* staging on Root Dev emulators",
    "  - device_system(action: 'settings_get' | 'settings_put' | 'ime_list' | 'ime_set' | 'ime_restore' | 'input_text' | 'input_key' | 'clipboard_get' | 'clipboard_set' | 'permission_grant' | 'permission_revoke' | 'appops' | 'proxy_set' | 'proxy_sync' | 'port_reverse' | 'port_reverse_remove' | 'locale_set' | 'network_diagnostics' | 'broadcast', ...)",
    "  - device_manage(action: 'list_avds' | 'create' | 'clone' | 'rename' | 'delete' | 'reboot' | 'shutdown' | 'upgrade_image', ...)",
    "  - device_screenshot()  # inspect pixels visually (returns MCP image + local filePath)",
    "  - device_record(action: 'start' | 'stop')  # capture a video clip",
    target === ""
      ? `For advanced flows${isWindows ? " (Windows PowerShell syntax)" : ""}, drive it with ${executable}. It is bound to this device and session, so it needs no --platform, --udid, --serial, --config or --session flags. Use this exact path; login shells may reset PATH.`
      : `For advanced flows${isWindows ? " (Windows PowerShell syntax)" : ""}, drive it with ${executable}. Use this exact path; login shells may reset PATH. Always pass ${target}.`,
    "Every app launch, deep link, tap, text entry, alert, setting, screenshot and recording on this device goes through Prismux device MCP tools or this CLI. Run open <bundle-or-package-id> (apps lists them) before snapshots, CLI screenshots or input; it starts the session they need. Use device_screenshot just to look.",
    `  ${run("open <bundle-or-package-id> --relaunch")}  # restarts the app; Expo dev clients connect to their Metro, --metro-port <port> picks it`,
    `  ${run("open <bundle-or-package-id> <deep-link-url>")}`,
    `  ${run("snapshot -i")}  # accessibility tree with @eN refs`,
    `  ${run("press @e3")}`,
    `  ${run('fill @e5 "text"')}`,
    `  ${run("alert accept")}`,
    `  ${run("settings appearance dark")}  # also text-size, permission grant <name>`,
    `  ${run(`screenshot ${shotPath}`)}  # ${device.platform === "ios" ? "iOS saves 1x points; add --pixel-density <n> (3 on most iPhones) for device resolution, " : ""}or call device_screenshot to look`,
    `  ${run(`record start --scope device ${recordPath}`)}  # then record stop`,
    `  ${run("install <app> <path-to-.app-or-.apk>")}`,
    `Prefer snapshot refs over coordinates. Run ${executable} help <command> for flags and ${executable} help workflow for guides.`,
    "Do not use simctl, idb, adb or ssh for those actions. Come back to device_act / device_inspect / device_screenshot or this command so the user can watch live and take over control when needed.",
    "Each device_open returns its own command; opening another device does not retarget this one.",
    ...(target === ""
      ? [
          "The command is removed when the device closes or Prismux restarts. If it is missing, call device_open again.",
        ]
      : []),
    platformNotes,
  ].join("\n");
}

const requireDeviceAccess = McpInvocationContext.requireThreadMcpCapability("device").pipe(
  Effect.mapError(
    () =>
      new DeviceToolUnavailableError({
        reason:
          "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
      }),
  ),
);

export const resolveHostId = Effect.fn("handlers.resolveHostId")(function* (
  hosts: ReadonlyArray<DeviceHostSummary>,
  hostId: string | undefined,
): Effect.fn.Return<DeviceHostId | undefined, DeviceToolUnavailableError> {
  if (!hostId) return undefined;
  const exact = hosts.find((host) => host.id === hostId);
  if (exact) return exact.id;
  const labelMatches = hosts.filter((host) => host.label.toLowerCase() === hostId.toLowerCase());
  if (labelMatches.length === 1) return labelMatches[0]!.id;
  const candidates = labelMatches.length > 1 ? labelMatches : hosts;
  const listed = [
    ...candidates.slice(0, 10).map((host) => `${host.label.slice(0, 64)} (${host.id})`),
    ...(candidates.length > 10 ? [`${candidates.length - 10} more`] : []),
  ].join(", ");
  const selector = hostId.slice(0, 128);
  return yield* new DeviceToolUnavailableError({
    reason:
      labelMatches.length > 1
        ? `Several device hosts are named ${selector}; pass one id: ${listed}.`
        : `No device host ${selector}. Known hosts: ${listed || "none"}.`,
  });
});

const hostName = (host: { readonly id: DeviceHostId; readonly label?: string | undefined }) =>
  host.label === undefined ? `hostId ${host.id}` : `'${host.label}' (hostId ${host.id})`;

const mapLocateErrors = <A, R>(
  effect: Effect.Effect<
    A,
    DeviceService.DeviceHostAmbiguousError | DeviceService.DeviceOnOtherHostError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      DeviceHostAmbiguousError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is on more than one host: ${error.hosts.map(hostName).join(", ")}. Pass hostId.`,
          }),
        ),
      DeviceOnOtherHostError: (error) =>
        Effect.fail(
          new DeviceToolUnavailableError({
            reason: `Device ${error.deviceId} is not on ${hostName(error.host)}. It is on ${error.hosts.map(hostName).join(", ")}; pass that hostId.`,
          }),
        ),
    }),
  );

const failedHosts = <H extends { readonly id: DeviceHostId }>(
  state: { readonly hostStatuses: DeviceServiceState["hostStatuses"] },
  hosts: ReadonlyArray<H>,
) =>
  hosts.flatMap((host) => {
    const status = state.hostStatuses[host.id];
    return status?.status === "failed" && status.detail ? [{ host, detail: status.detail }] : [];
  });

const matchesImageVariant = (device: DeviceSummary, variant: DeviceImageVariant): boolean => {
  if (device.platform !== "android") return false;
  const cap = resolveDevicePlatformCapability(device);
  return variant === "playstore" ? cap.hasPlayStore : cap.supportsRoot && !cap.hasPlayStore;
};

const normalizeWorkspaceKey = (root: string | undefined): string | undefined => {
  if (!root) return undefined;
  const trimmed = root.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  if (!trimmed) return undefined;
  return /^[A-Za-z]:/u.test(trimmed) ? trimmed.toLowerCase() : trimmed;
};

const deviceKeyOf = (hostId: DeviceHostId, deviceId: DeviceId) => `${hostId}\u0000${deviceId}`;

/**
 * Classifies currently open/booted devices relative to the calling thread & workspace so
 * `device_open` reuses already-booted emulators whenever they are free or belong to the same
 * workspace, while avoiding hijacking an emulator actively driven by another workspace's AI.
 */
const resolveDeviceReuseSets = Effect.fn("handlers.resolveDeviceReuseSets")(function* (
  state: Pick<DeviceServiceState, "sessions" | "sessionActivities" | "controlStates">,
  callerThreadId: McpInvocationContext.McpThreadCaller["threadId"],
  callerWorkspaceRoot: string | undefined,
) {
  const callerWs = normalizeWorkspaceKey(callerWorkspaceRoot);
  const openInCallerThread = new Set<string>();
  const otherThreadIds = new Set<McpInvocationContext.McpThreadCaller["threadId"]>();
  for (const session of state.sessions) {
    if (session.threadId === callerThreadId) {
      openInCallerThread.add(deviceKeyOf(session.hostId, session.deviceId));
    } else {
      otherThreadIds.add(session.threadId);
    }
  }
  for (const activity of state.sessionActivities ?? []) {
    if (activity.threadId !== callerThreadId && activity.aiActive) {
      otherThreadIds.add(activity.threadId);
    }
  }
  for (const control of state.controlStates ?? []) {
    if (
      control.owner === "agent" &&
      control.controllerThreadId !== undefined &&
      control.controllerThreadId !== callerThreadId
    ) {
      otherThreadIds.add(control.controllerThreadId);
    }
  }

  const workspaceByThread = new Map<string, string | undefined>();
  for (const otherThreadId of otherThreadIds) {
    const root = yield* threadWorkspaceRoot(otherThreadId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    workspaceByThread.set(otherThreadId, normalizeWorkspaceKey(root));
  }

  const isDifferentWorkspace = (otherWs: string | undefined): boolean => {
    if (callerWs === undefined || otherWs === undefined) return true;
    return otherWs !== callerWs;
  };

  const occupiedByOtherWorkspaceAi = new Set<string>();
  for (const control of state.controlStates ?? []) {
    if (
      control.owner === "agent" &&
      control.controllerThreadId !== undefined &&
      control.controllerThreadId !== callerThreadId
    ) {
      if (isDifferentWorkspace(workspaceByThread.get(control.controllerThreadId))) {
        occupiedByOtherWorkspaceAi.add(deviceKeyOf(control.hostId, control.deviceId));
      }
    }
  }
  for (const activity of state.sessionActivities ?? []) {
    if (activity.threadId !== callerThreadId && activity.aiActive) {
      if (isDifferentWorkspace(workspaceByThread.get(activity.threadId))) {
        occupiedByOtherWorkspaceAi.add(deviceKeyOf(activity.hostId, activity.deviceId));
      }
    }
  }

  const openInSameWorkspace = new Set<string>();
  if (callerWs !== undefined) {
    for (const session of state.sessions) {
      if (
        session.threadId !== callerThreadId &&
        workspaceByThread.get(session.threadId) === callerWs
      ) {
        openInSameWorkspace.add(deviceKeyOf(session.hostId, session.deviceId));
      }
    }
  }

  return { openInCallerThread, openInSameWorkspace, occupiedByOtherWorkspaceAi };
});

const pickDevice = Effect.fn("handlers.pickDevice")(function* (
  state: {
    readonly hosts: ReadonlyArray<DeviceHostSummary>;
    readonly hostStatuses: DeviceServiceState["hostStatuses"];
    readonly devices: ReadonlyArray<DeviceSummary>;
    readonly sessions?: DeviceServiceState["sessions"] | undefined;
    readonly sessionActivities?: DeviceServiceState["sessionActivities"] | undefined;
    readonly controlStates?: DeviceServiceState["controlStates"] | undefined;
  },
  input: {
    readonly deviceId?: DeviceId | undefined;
    readonly platform?: DevicePlatform | undefined;
    readonly hostId?: DeviceHostId | undefined;
    readonly preferredVariant?: DeviceImageVariant | undefined;
    readonly reuse?:
      | {
          readonly openInCallerThread: ReadonlySet<string>;
          readonly openInSameWorkspace: ReadonlySet<string>;
          readonly occupiedByOtherWorkspaceAi: ReadonlySet<string>;
        }
      | undefined;
  },
): Effect.fn.Return<DeviceSummary, DeviceToolUnavailableError, DeviceService.DeviceService> {
  if (input.deviceId !== undefined) {
    const { deviceId, hostId } = input;
    const devices = yield* DeviceService.DeviceService;
    const located = yield* devices.locateDevice({ deviceId, hostId }).pipe(mapLocateErrors);
    if (Option.isSome(located)) return located.value;
    const target =
      hostId === undefined
        ? undefined
        : (state.hosts.find((host) => host.id === hostId) ?? { id: hostId });
    const failures = failedHosts(state, target === undefined ? state.hosts : [target]).map(
      ({ host, detail }) => `${hostName(host)} failed to start: ${detail}`,
    );
    return yield* new DeviceToolUnavailableError({
      reason: [
        `No device ${deviceId} on ${target === undefined ? "any host" : hostName(target)}.`,
        ...failures,
        "Call device_list for current ids.",
      ].join(" "),
    });
  }
  const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
  const candidates = state.devices.filter(
    (device) =>
      device.hostId === hostId &&
      (input.platform === undefined || device.platform === input.platform),
  );
  if (candidates.length === 0) {
    const [failure] = failedHosts(state, [{ id: hostId }]);
    return yield* new DeviceToolUnavailableError({
      reason:
        failure !== undefined
          ? failure.detail
          : input.platform === undefined
            ? "No simulators or emulators were found. Call device_list to see why."
            : `No ${input.platform} devices were found on host ${hostId}. Call device_list to see why.`,
    });
  }
  const platforms = new Set(candidates.map((device) => device.platform));
  if (input.platform === undefined && input.preferredVariant === undefined && platforms.size > 1) {
    return yield* new DeviceToolUnavailableError({
      reason: "Both iOS and Android devices are available; pass platform or deviceId.",
    });
  }
  const pool =
    input.preferredVariant !== undefined
      ? candidates.filter((device) => matchesImageVariant(device, input.preferredVariant!))
      : candidates;
  if (pool.length === 0 && input.preferredVariant !== undefined) {
    return yield* new DeviceToolUnavailableError({
      reason: `No Android emulator matching preferredVariant='${input.preferredVariant}' was found on host ${hostId}. Call device_list or device_manage(action: 'create', imageVariant: '${input.preferredVariant}') first.`,
    });
  }
  const preferredAvdName =
    input.preferredVariant !== undefined
      ? defaultAvdNameForVariant(input.preferredVariant)
      : DEFAULT_ANDROID_AVD_NAME;
  const isPreferredDefault = (device: DeviceSummary) =>
    device.isDefault === true ||
    device.avdName === preferredAvdName ||
    device.name === preferredAvdName;

  // Reuse an already-booted compatible emulator before booting a second one,
  // skipping only those actively controlled by an AI thread in another workspace.
  const reuse = input.reuse;
  const reusableBooted = pool.filter(
    (device) =>
      device.booted &&
      !(reuse?.occupiedByOtherWorkspaceAi.has(deviceKeyOf(device.hostId, device.id)) ?? false),
  );
  if (reusableBooted.length > 0) {
    return (
      reusableBooted.find((device) =>
        reuse?.openInCallerThread.has(deviceKeyOf(device.hostId, device.id)),
      ) ??
      reusableBooted.find((device) =>
        reuse?.openInSameWorkspace.has(deviceKeyOf(device.hostId, device.id)),
      ) ??
      reusableBooted.find(isPreferredDefault) ??
      reusableBooted[0]!
    );
  }
  const unbooted = pool.filter((device) => !device.booted);
  return (
    unbooted.find(isPreferredDefault) ?? unbooted[0] ?? pool.find(isPreferredDefault) ?? pool[0]!
  );
});

const toolError = (error: DeviceError | DeviceToolUnavailableError) => error;

const enforceAgentControl = Effect.fn("handlers.enforceAgentControl")(function* (input: {
  readonly devices: DeviceService.DeviceService["Service"];
  readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
  readonly requiresFreshSnapshot?: boolean | undefined;
  readonly expectedGeneration?: number | undefined;
}): Effect.fn.Return<number | undefined, DeviceControlInterruptedError> {
  if (typeof input.devices.assertAgentControl === "function") {
    return yield* input.devices.assertAgentControl({
      hostId: input.hostId,
      deviceId: input.deviceId,
      threadId: input.threadId,
      requiresFreshSnapshot: input.requiresFreshSnapshot,
      expectedGeneration: input.expectedGeneration,
    });
  }
  if (typeof input.devices.getSessionControlMode === "function") {
    const mode = yield* input.devices.getSessionControlMode({
      threadId: input.threadId,
      hostId: input.hostId,
      deviceId: input.deviceId,
    });
    if (mode === "user") {
      return yield* new DeviceControlInterruptedError({
        hostId: input.hostId,
        deviceId: input.deviceId,
        reason: "humanControl",
      });
    }
  }
});

const claimDeviceActivity = Effect.fn("handlers.claimDeviceActivity")(function* (
  devices: DeviceService.DeviceService["Service"],
  input: Parameters<DeviceService.DeviceService["Service"]["reportAgentActivity"]>[0],
) {
  if (typeof devices.reportAgentActivity !== "function") return input.expectedGeneration;
  const activity = yield* devices.reportAgentActivity(input);
  if (!activity.aiActive) {
    return yield* new DeviceControlInterruptedError({
      hostId: input.hostId,
      deviceId: input.deviceId,
      reason: activity.owner === "human" ? "humanControl" : "interrupted",
      generation: activity.generation,
    });
  }
  return activity.generation ?? input.expectedGeneration;
});

const resolveDeviceSummary = (
  state: DeviceServiceState,
  target: {
    readonly hostId: DeviceHostId;
    readonly deviceId: DeviceId;
    readonly platform: DevicePlatform;
  },
): DeviceSummary =>
  state.devices.find(
    (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
  ) ?? {
    hostId: target.hostId,
    id: target.deviceId,
    name: target.deviceId,
    platform: target.platform,
    booted: true,
    physical: false,
    version: "",
  };

const readPrivilegedConfig = (devices: DeviceService.DeviceService["Service"]) =>
  devices.getPrivilegedConfig !== undefined
    ? devices.getPrivilegedConfig
    : Effect.succeed({
        allowRemoteDevicePrivilegedControl: false,
        preferredDeviceLocale: null,
      });

const recordAudit = (
  devices: DeviceService.DeviceService["Service"],
  entry: Omit<
    Parameters<DeviceService.DeviceService["Service"]["appendAudit"]>[0],
    "root" | "durationMs"
  > & {
    readonly root?: boolean | undefined;
    readonly durationMs?: number | undefined;
  },
) =>
  typeof devices.appendAudit === "function"
    ? devices
        .appendAudit({
          ...entry,
          root: entry.root ?? false,
          durationMs: entry.durationMs ?? 0,
        })
        .pipe(Effect.ignore)
    : Effect.void;

const resolveOpenSession = Effect.fn("handlers.resolveOpenSession")(function* (input: {
  readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  readonly hostId?: string | undefined;
  readonly deviceId?: DeviceId | undefined;
}) {
  const devices = yield* DeviceService.DeviceService;
  const hostId =
    input.hostId === undefined
      ? undefined
      : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
  const target =
    input.deviceId === undefined
      ? (yield* devices.sessionsForThread(input.threadId)).findLast(
          (session) => hostId === undefined || session.hostId === hostId,
        )
      : Option.getOrUndefined(
          yield* devices
            .locateSession({ threadId: input.threadId, deviceId: input.deviceId, hostId })
            .pipe(mapLocateErrors),
        );
  if (!target) {
    return yield* new DeviceToolUnavailableError({
      reason:
        input.deviceId === undefined
          ? "No device is open in this thread. Call device_open first."
          : `Device ${input.deviceId} is not open in this thread. Call device_open first.`,
    });
  }
  return target;
});

const ACTION_LABELS: Record<string, string> = {
  launch_app: "启动应用",
  terminate_app: "关闭应用",
  open_url: "打开深链",
  tap: "点击元素",
  long_press: "长按元素",
  type: "输入文本",
  swipe: "滑动屏幕",
  press_key: "按下按键",
  alert: "处理弹窗",
  appearance: "切换外观主题",
};

// agent-device 的系统键分属不同命令，菜单键只能走 Android 的 input_key。
const DEVICE_KEY_ARGS = {
  home: ["home"],
  back: ["back"],
  enter: ["keyboard", "enter"],
  volume_up: ["hardware-button", "volume-up"],
  volume_down: ["hardware-button", "volume-down"],
} satisfies Record<Exclude<NonNullable<DeviceToolActInput["key"]>, "menu">, string[]>;

// 动作共用一份可选字段契约，认领控制权前先收窄每个动作需要的字段。
const prepareDeviceAction = Effect.fn("handlers.prepareDeviceAction")(function* (
  input: DeviceToolActInput,
  device: DeviceSummary,
  devices: DeviceService.DeviceService["Service"],
) {
  const { action, appId, url, text, key } = input;
  // 这些定位参数位于 -- 之前，不能让它们成为帮助、配置或会话选项。
  if ([input.ref, appId, url].some((value) => value?.startsWith("-") || value?.includes("\0"))) {
    return yield* new DeviceToolUnavailableError({
      reason: "ref、appId 和 url 不能以短横线开头或包含空字符 NUL。",
    });
  }
  if (input.durationMs !== undefined && action !== "swipe" && action !== "long_press") {
    return yield* new DeviceToolUnavailableError({ reason: "仅长按和滑动支持 durationMs。" });
  }
  switch (action) {
    case "open_url":
      if (!url) return yield* new DeviceToolUnavailableError({ reason: "open_url 需要 url。" });
      return { ...input, action, url } as const;
    case "launch_app":
    case "terminate_app":
      if (!appId)
        return yield* new DeviceToolUnavailableError({ reason: `${action} 需要 appId。` });
      return { ...input, action, appId } as const;
    case "type":
      if (text === undefined || (!input.ref && text === "")) {
        return yield* new DeviceToolUnavailableError({
          reason: "type 需要 text。清空输入框时请同时传入 ref 和空字符串。",
        });
      }
      if (text.includes("\0")) {
        return yield* new DeviceToolUnavailableError({ reason: "输入文本不能包含空字符 NUL。" });
      }
      return { ...input, action, text } as const;
    case "press_key": {
      if (!key) return yield* new DeviceToolUnavailableError({ reason: "press_key 需要 key。" });
      if (
        device.platform === "ios" &&
        (key === "menu" || (!device.physical && (key === "volume_up" || key === "volume_down")))
      ) {
        return yield* new DeviceToolUnavailableError({
          reason: `iOS${device.physical ? " 设备" : " 模拟器"}不支持按键 ${key}。`,
        });
      }
      if (key === "menu") {
        const { allowRemoteDevicePrivilegedControl } = yield* readPrivilegedConfig(devices);
        yield* assertPrivilegedControlAllowed({
          hostId: device.hostId,
          allowRemotePrivileged: allowRemoteDevicePrivilegedControl,
          operation: "device_system:input_key",
        });
        return {
          ...input,
          action,
          key,
          allowRemotePrivileged: allowRemoteDevicePrivilegedControl,
        } as const;
      }
      return { ...input, action, key } as const;
    }
    case "long_press":
      return { ...input, action, durationMs: input.durationMs ?? 600 } as const;
    default:
      return { ...input, action } as const;
  }
});

// 坐标只取整一次，实际下发参数与动画使用同一组像素。引用操作在命令回执中读取真实落点。
function boundDeviceSnapshot(snapshot: string): string {
  const limit = 24_000;
  if (snapshot.length <= limit) return snapshot;
  // CLI 每行一条引用。即使首行就超限，也不能发布半个可操作引用。
  const notice = "…（快照已截断，请滚动后重新读取）";
  const end = snapshot.lastIndexOf("\n", limit - notice.length - 1);
  return end > 0 ? snapshot.slice(0, end).trimEnd() + "\n" + notice : notice;
}

function deviceGesture(input: DeviceToolActInput):
  | {
      args: string[];
      touch?: Omit<DeviceSessionTouchIndicator, "at">;
    }
  | undefined {
  if (input.action === "tap" || input.action === "long_press") {
    const longPress = input.action === "long_press";
    const command = longPress ? "longpress" : "press";
    const durationMs = longPress ? input.durationMs : undefined;
    const duration = durationMs === undefined ? [] : [String(durationMs)];
    const settle = input.settle ? ["--settle"] : [];
    if (input.ref) return { args: [command, input.ref, ...duration, ...settle] };
    if (input.x === undefined || input.y === undefined) return undefined;
    const x = Math.round(input.x);
    const y = Math.round(input.y);
    return {
      args: [command, String(x), String(y), ...duration, ...settle],
      touch: {
        gesture: input.action,
        x,
        y,
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
    };
  }
  if (
    input.action !== "swipe" ||
    input.x === undefined ||
    input.y === undefined ||
    input.endX === undefined ||
    input.endY === undefined
  )
    return undefined;
  const x = Math.round(input.x);
  const y = Math.round(input.y);
  const endX = Math.round(input.endX);
  const endY = Math.round(input.endY);
  // agent-device 的 swipe 是 100 毫秒的快速手势，定时滑动使用相对位移的单指 pan。
  const args =
    input.durationMs === undefined
      ? ["swipe", x, y, endX, endY]
      : ["gesture", "pan", x, y, endX - x, endY - y, input.durationMs];
  return {
    args: args.map(String),
    touch: { gesture: input.action, x, y, endX, endY, durationMs: input.durationMs ?? 100 },
  };
}

function resolvedTouch(
  input: DeviceToolActInput,
  stdout: string,
  at: string,
): DeviceSessionTouchIndicator | undefined {
  if (!input.ref || (input.action !== "tap" && input.action !== "long_press")) return undefined;
  const receipt =
    /^(Tapped|Long pressed) (@e\d+(?:~s\d+)?) \((\d+(?:\.\d+)?), (\d+(?:\.\d+)?)\)(?:\r?\n|$)/u.exec(
      stdout,
    );
  if (!receipt || receipt[1] !== (input.action === "tap" ? "Tapped" : "Long pressed"))
    return undefined;
  // CLI 可省略已核验的代次，若回执明确带有代次则必须完整匹配。
  if (receipt[2] !== input.ref && receipt[2] !== input.ref.split("~")[0]) return undefined;
  const x = Number(receipt[3]);
  const y = Number(receipt[4]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return {
    gesture: input.action,
    x,
    y,
    at,
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
  };
}

function deviceSettleReceipt(stdout: string) {
  // 只读取 CLI 的固定摘要，不从应用标签、警告或退出码推断页面状态。
  const header =
    /^(?:[^\r\n]*\r?\n)?(not )?settled after \d+ms(?:: \+(\d+) -(\d+) \(~\d+ unchanged\))?(?:\r?\n|$)/u.exec(
      stdout,
    );
  if (!header) return undefined;
  const changed =
    header[2] === undefined ? undefined : Number(header[2]) > 0 || Number(header[3]) > 0;
  const settled = header[1] === undefined;
  const hasRefs = /^[+=] @e\d+~s\d+\b/mu.test(stdout);
  return {
    settled,
    ...(changed !== undefined ? { changed } : {}),
    ...(hasRefs
      ? {
          refHint: settled
            ? "仅使用 + 或 = 行的当前引用，保留 ~s 后缀。重新获取快照后改用新引用。"
            : "页面尚未稳定，请先用 device_inspect 获取新快照，再按新引用操作。",
        }
      : {}),
  };
}

const handlers = {
  device_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const state = yield* devices.list;
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const hostId = yield* resolveHostId(state.hosts, input?.hostId);
      const open = state.sessions
        .filter((session) => session.threadId === scope.thread.threadId)
        .map((session) => ({ hostId: session.hostId, deviceId: session.deviceId }));
      return {
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => !hostId || id === hostId),
        ),
        hosts: hostId ? state.hosts.filter((host) => host.id === hostId) : state.hosts,
        devices: hostId
          ? state.devices.filter((device) => device.hostId === hostId)
          : state.devices,
        open,
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      let state = yield* devices.list;
      if (state.hostStatus === "disabled") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Device support is off. Ask the user to enable it in the Device panel before installing or starting device tools.",
        });
      }
      const hostId = yield* resolveHostId(state.hosts, input.hostId);
      const callerWorkspaceRoot = yield* threadWorkspaceRoot(scope.thread.threadId);
      const reuse = yield* resolveDeviceReuseSets(
        state,
        scope.thread.threadId,
        callerWorkspaceRoot,
      );
      let target: DeviceSummary;
      const picked = yield* Effect.result(pickDevice(state, { ...input, hostId, reuse }));
      if (Result.isSuccess(picked)) {
        target = picked.success;
      } else if (
        input.deviceId === undefined &&
        input.autoCreateAvd !== false &&
        (hostId === undefined || hostId === LOCAL_DEVICE_HOST_ID) &&
        (input.platform === undefined || input.platform === "android") &&
        typeof devices.bootstrapInspect === "function" &&
        typeof devices.bootstrap === "function"
      ) {
        // Attempt auto-creating an Android AVD when local Android SDK is present but no AVDs exist.
        const inspected = yield* Effect.suspend(() => devices.bootstrapInspect({})).pipe(
          Effect.catchCause(() => Effect.succeed(null)),
        );
        const hasSdk = Boolean(inspected?.sdkRoot);
        const avdStep = inspected?.steps.find(
          (step) => step.id === "avd" || step.id === "android-avd",
        );
        if (
          hasSdk &&
          (input.preferredVariant !== undefined || !avdStep || avdStep.status !== "done")
        ) {
          const desiredVariant = input.preferredVariant ?? "root";
          const bootOutcome = yield* Effect.suspend(() =>
            devices.bootstrap({
              platform: "android",
              avdName: defaultAvdNameForVariant(desiredVariant),
              imageVariant: desiredVariant,
              autoCreateAvd: true,
              enableAgentAccess: true,
            }),
          ).pipe(
            Effect.map((bootState) =>
              bootState.error
                ? { ok: false as const, error: bootState.error }
                : { ok: true as const },
            ),
            Effect.catchCause((cause) =>
              Effect.succeed({ ok: false as const, error: String(cause) }),
            ),
          );
          if (!bootOutcome.ok) {
            return yield* new DeviceToolUnavailableError({
              reason: `Auto-creating the default Android emulator failed: ${bootOutcome.error}`,
            });
          }
          state = yield* devices.list;
          const postBootReuse = yield* resolveDeviceReuseSets(
            state,
            scope.thread.threadId,
            callerWorkspaceRoot,
          );
          target = yield* pickDevice(state, { ...input, hostId, reuse: postBootReuse });
        } else {
          return yield* picked.failure;
        }
      } else {
        return yield* picked.failure;
      }
      // Resolve consent and agent connectivity before booting or registering a session.
      if (!(yield* devices.agentReadinessIfSupported(target.hostId))) {
        return yield* new DeviceToolUnavailableError({
          reason:
            "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
        });
      }
      const session = yield* devices.open(
        {
          threadId: scope.thread.threadId,
          hostId: target.hostId,
          deviceId: target.id,
          platform: target.platform,
          ...(input.reveal === undefined ? {} : { reveal: input.reveal }),
        },
        { workspaceRoot: callerWorkspaceRoot },
      );
      if (typeof devices.reportAgentActivity === "function") {
        yield* Effect.suspend(() =>
          devices.reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: session.hostId,
            deviceId: session.deviceId,
            aiActive: true,
            agentName: String(scope.thread.providerInstanceId),
            lastAction: `已打开 ${target.name}`,
          }),
        ).pipe(Effect.catchCause(() => Effect.void));
      }
      const after = yield* devices.state;
      const device =
        after.devices.find(
          (candidate) => candidate.hostId === session.hostId && candidate.id === session.deviceId,
        ) ?? target;
      // Target the opened device: an Expo device and its agent-device daemon
      // exist only once its session runs, and Android ids change on boot.
      const opened = {
        threadId: scope.thread.threadId,
        hostId: session.hostId,
        deviceId: session.deviceId,
      };
      const agent = yield* devices.agentTarget(opened);
      const hostKind = after.hosts.find((host) => host.id === device.hostId)?.kind;
      const targetArgs = [
        ...(agent.agentDeviceId === null
          ? []
          : agentDeviceTargetArgs({ ...device, id: agent.agentDeviceId })),
        ...agent.args,
      ];
      const launcher = yield* devices.agentLauncher({ ...opened, targetArgs });
      if (Option.isNone(launcher)) {
        return yield* new DeviceToolUnavailableError({
          reason:
            "The device was closed while device_open was preparing it. Call device_open again only if you still need it.",
        });
      }
      const command = launcher.value;
      return {
        device,
        agentDevice: { command, targetArgs, session: agent.session },
        quickStart: agentDeviceQuickStart(
          device,
          [],
          command,
          hostKind === "simlock"
            ? {
                kind: "simlock",
                ...(agent.installDirectory ? { installDirectory: agent.installDirectory } : {}),
              }
            : hostKind === "eas"
              ? { kind: "eas" }
              : undefined,
          { otherDevices: after.devices },
        ),
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const controlState =
        typeof devices.getControlState === "function"
          ? yield* devices.getControlState({ hostId: target.hostId, deviceId: target.deviceId })
          : {
              hostId: target.hostId,
              deviceId: target.deviceId,
              owner: "unclaimed" as const,
              generation: 0,
              updatedAt: nowIso,
            };
      const priv = yield* readPrivilegedConfig(devices);
      const cap = resolveDevicePlatformCapability(deviceSummary);
      const isLocalHost = target.hostId === LOCAL_DEVICE_HOST_ID;
      const detail =
        typeof devices.detail === "function"
          ? yield* devices
              .detail({ hostId: target.hostId, deviceId: target.deviceId })
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      return {
        device: deviceSummary,
        control: {
          owner: controlState.owner,
          ownedByCaller:
            controlState.owner === "agent" &&
            controlState.controllerThreadId === scope.thread.threadId,
          ...(controlState.controllerThreadId !== undefined
            ? { controllerThreadId: controlState.controllerThreadId }
            : {}),
          ...(controlState.controllerAgentName !== undefined
            ? { controllerAgentName: controlState.controllerAgentName }
            : {}),
          generation: controlState.generation,
          ...(controlState.lastAction !== undefined ? { lastAction: controlState.lastAction } : {}),
          updatedAt: controlState.updatedAt,
        },
        capabilities: {
          supportsRoot: cap.supportsRoot,
          hasPlayStore: cap.hasPlayStore,
          privilegedControlAllowed: isLocalHost || priv.allowRemoteDevicePrivilegedControl,
          isLocalHost,
        },
        ...(detail ? { settings: detail.settings } : {}),
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_inspect: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      const mode = input.mode ?? "snapshot";
      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);

      if (mode === "logs") {
        const requestedLimit = input.limit ?? 120;
        const hideSystemNoise = input.hideSystemNoise ?? true;
        const shouldOverFetch = input.level !== undefined || hideSystemNoise;
        const fetchLimit = shouldOverFetch
          ? Math.min(500, Math.max(requestedLimit * 3, 240))
          : requestedLimit;
        const logResult = yield* devices.logs({
          hostId: target.hostId,
          deviceId: target.deviceId,
          platform: target.platform,
          limit: fetchLimit,
          ...(input.filter !== undefined ? { filter: input.filter } : {}),
        });
        const filteredEntries = filterDeviceLogEntries(logResult.entries, {
          minLevel: input.level,
          hideSystemNoise,
          explicitFilter: input.filter,
          limit: requestedLimit,
        });
        return {
          device: deviceSummary,
          mode,
          logs: [...filteredEntries],
          ...(input.raw === true ? { logsRaw: logResult.raw.slice(-12_000) } : {}),
        };
      }

      if (mode === "apps") {
        const res = yield* devices.runAgentDeviceCommand({
          threadId: scope.thread.threadId,
          hostId: target.hostId,
          deviceId: target.deviceId,
          platform: target.platform,
          args: ["apps"],
        });
        const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
        if (res.code !== 0) {
          return yield* new DeviceOperationError({
            operation: "device_inspect(apps)",
            reason: "command_failed",
            exitCode: res.code,
            cause: output || `agent-device apps exited with code ${res.code}`,
          });
        }
        const apps = output
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean);
        return {
          device: deviceSummary,
          mode,
          apps,
        };
      }

      if (mode === "window_stack") {
        const ready = yield* devices.readiness(target.hostId);
        const res =
          target.platform === "android"
            ? yield* ready.run(
                "adb",
                ["-s", target.deviceId, "shell", "dumpsys", "activity", "activities"],
                { timeoutMs: 12_000, maxOutputBytes: 65_536 },
              )
            : yield* ready.run("xcrun", ["simctl", "spawn", target.deviceId, "launchctl", "list"], {
                timeoutMs: 12_000,
                maxOutputBytes: 65_536,
              });
        const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
        if (res.code !== 0) {
          return yield* new DeviceOperationError({
            operation: "device_inspect(window_stack)",
            reason: "command_failed",
            exitCode: res.code,
            cause: output || `window_stack command exited with code ${res.code}`,
          });
        }
        return {
          device: deviceSummary,
          mode,
          windowStack: output.slice(0, 24_000),
        };
      }

      if (mode === "processes") {
        const ready = yield* devices.readiness(target.hostId);
        const res =
          target.platform === "android"
            ? yield* ready.run("adb", ["-s", target.deviceId, "shell", "ps", "-A"], {
                timeoutMs: 12_000,
                maxOutputBytes: 65_536,
              })
            : yield* ready.run("xcrun", ["simctl", "spawn", target.deviceId, "ps", "aux"], {
                timeoutMs: 12_000,
                maxOutputBytes: 65_536,
              });
        const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
        if (res.code !== 0) {
          return yield* new DeviceOperationError({
            operation: "device_inspect(processes)",
            reason: "command_failed",
            exitCode: res.code,
            cause: output || `processes command exited with code ${res.code}`,
          });
        }
        return {
          device: deviceSummary,
          mode,
          processes: output.slice(0, 24_000),
        };
      }

      if (mode === "network") {
        const detail = yield* devices.detail({ hostId: target.hostId, deviceId: target.deviceId });
        return {
          device: deviceSummary,
          mode,
          ...(detail.settings.networkDiagnostics
            ? { network: detail.settings.networkDiagnostics }
            : {}),
        };
      }

      const expectedGeneration =
        currentState.controlStates?.find(
          (entry) => entry.hostId === target.hostId && entry.deviceId === target.deviceId,
        )?.generation ?? 0;
      const [snapRes, detail, shot] = yield* Effect.all(
        [
          devices.runAgentDeviceCommand({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            platform: target.platform,
            args: ["snapshot", "-i"],
          }),
          devices
            .detail({ hostId: target.hostId, deviceId: target.deviceId }, "foregroundApp")
            .pipe(Effect.orElseSucceed(() => undefined)),
          input.includeScreenshot ? devices.screenshot(target) : Effect.undefined,
        ],
        { concurrency: 3 },
      );
      const snapshotText = [snapRes.stdout, snapRes.stderr].filter(Boolean).join("\n").trim();
      if (snapRes.code !== 0) {
        return yield* new DeviceOperationError({
          operation: "device_inspect(snapshot)",
          reason: "command_failed",
          exitCode: snapRes.code,
          cause: snapshotText || `snapshot command exited with code ${snapRes.code}`,
        });
      }
      const generation =
        typeof devices.recordAgentSnapshot === "function"
          ? yield* devices
              .recordAgentSnapshot({
                hostId: target.hostId,
                deviceId: target.deviceId,
                threadId: scope.thread.threadId,
                expectedGeneration,
              })
              .pipe(Effect.catchCause(() => Effect.undefined))
          : undefined;
      if (generation !== undefined && generation !== expectedGeneration) {
        return yield* new DeviceControlInterruptedError({
          hostId: target.hostId,
          deviceId: target.deviceId,
          reason: "interrupted",
          generation,
        });
      }
      let screenshot:
        | {
            readonly mimeType: "image/png";
            readonly data: string;
            readonly width: number;
            readonly height: number;
            readonly filePath?: string | undefined;
          }
        | undefined;
      if (shot) {
        const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
        const baseDir = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.baseDir : undefined;
        const { location } = yield* resolveThreadManagedArtifactLocation(scope.thread.threadId);
        const filePath = yield* Effect.promise(() =>
          persistDeviceScreenshotPng(shot.png, target.deviceId, baseDir, location.screenshotsDir),
        );
        screenshot = {
          mimeType: "image/png",
          data: Buffer.from(shot.png).toString("base64"),
          ...pngDimensions(shot.png),
          ...(filePath ? { filePath } : {}),
        };
      }
      return {
        device: deviceSummary,
        mode,
        ...(detail ? { foregroundApp: detail.foregroundApp } : {}),
        ...(generation !== undefined ? { generation } : {}),
        snapshot: boundDeviceSnapshot(snapshotText),
        ...(screenshot ? { screenshot } : {}),
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_act: McpToolAccess.actsAsCaller((request) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: request.hostId,
        deviceId: request.deviceId,
      });
      const checkedGeneration = yield* enforceAgentControl({
        devices,
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        requiresFreshSnapshot: Boolean(request.ref),
      });

      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);
      const input = yield* prepareDeviceAction(request, deviceSummary, devices);
      const agentName = String(scope.thread.providerInstanceId);

      const actionLabel = ACTION_LABELS[input.action] ?? input.action;
      const gesture = deviceGesture(input);
      if (
        !gesture &&
        (input.action === "tap" || input.action === "long_press" || input.action === "swipe")
      ) {
        return yield* new DeviceToolUnavailableError({
          reason:
            input.action === "swipe"
              ? "滑动需要 x、y、endX 和 endY 四个坐标。"
              : "点击或长按需要提供 ref（如 @e3）或 x 和 y 坐标。",
        });
      }
      const actionGeneration = yield* claimDeviceActivity(devices, {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        aiActive: true,
        agentName,
        expectedGeneration: checkedGeneration,
        // 先宣告正在执行，回执确认后再绘制触点，失败命令不能留下点击动画。
        lastAction: `AI 正在${actionLabel}${input.ref ? ` (${input.ref})` : ""}`,
      });

      const finishActivity = (
        summaryLabel: string,
        ok = true,
        lastTouch?: DeviceSessionTouchIndicator,
      ) =>
        Effect.all([
          typeof devices.reportAgentActivity === "function"
            ? devices
                .reportAgentActivity({
                  threadId: scope.thread.threadId,
                  hostId: target.hostId,
                  deviceId: target.deviceId,
                  aiActive: true,
                  agentName,
                  expectedGeneration: actionGeneration,
                  lastTouch,
                  lastAction: summaryLabel,
                })
                .pipe(Effect.ignore)
            : Effect.void,
          recordAudit(devices, {
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            tool: "device_act",
            action: input.action,
            ok,
            summary: summaryLabel,
          }),
        ]).pipe(Effect.asVoid);

      const guard = { threadId: scope.thread.threadId, expectedGeneration: actionGeneration };
      if (input.action === "press_key" && input.key === "menu") {
        const ready = yield* devices.readiness(target.hostId);
        const result = yield* executeDeviceSystem({
          ready,
          device: deviceSummary,
          checkControl: enforceAgentControl({
            devices,
            ...guard,
            hostId: target.hostId,
            deviceId: target.deviceId,
          }),
          params: { action: "input_key", keycode: "KEYCODE_MENU" },
          allowRemotePrivileged: input.allowRemotePrivileged,
        });
        const summary = result.ok ? "已发送菜单键" : "发送菜单键失败";
        yield* finishActivity(summary, result.ok);
        if (!result.ok) {
          return yield* new DeviceOperationError({
            operation: "device_act(press_key)",
            reason: "command_failed",
            cause: summary,
          });
        }
        return { device: deviceSummary, action: input.action, ok: true, summary };
      }
      if (input.action === "open_url") {
        yield* devices.dispatchAction(
          {
            hostId: target.hostId,
            deviceId: target.deviceId,
            type: "openUrl",
            url: input.url,
          },
          guard,
        );
        yield* finishActivity(`已打开链接 ${input.url}`);
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: `已打开链接 ${input.url}`,
        };
      }
      if (input.action === "appearance") {
        const appearance = input.appearance ?? "dark";
        yield* devices.dispatchAction(
          {
            hostId: target.hostId,
            deviceId: target.deviceId,
            type: "setAppearance",
            value: appearance,
          },
          guard,
        );
        yield* finishActivity(`已切换${appearance === "dark" ? "深色" : "浅色"}外观`);
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: `已切换${appearance === "dark" ? "深色" : "浅色"}外观`,
        };
      }
      if (input.action === "launch_app") {
        const cliArgs = ["open", input.appId, ...(input.url ? [input.url] : [])];
        const res = yield* devices.runAgentDeviceCommand({
          ...guard,
          hostId: target.hostId,
          deviceId: target.deviceId,
          platform: target.platform,
          args: cliArgs,
        });
        if (res.code !== 0) {
          yield* devices.dispatchAction(
            {
              hostId: target.hostId,
              deviceId: target.deviceId,
              type: "launchApp",
              appId: input.appId,
            },
            guard,
          );
          yield* finishActivity(`已启动 ${input.appId}`);
          return {
            device: deviceSummary,
            action: input.action,
            ok: true,
            summary: `已启动应用 ${input.appId}`,
          };
        }
        yield* finishActivity(`已启动 ${input.appId}`);
        const output = (res.stdout || "").trim();
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: `已启动应用 ${input.appId}`,
          ...(output ? { output } : {}),
        };
      }
      if (input.action === "terminate_app") {
        yield* devices.dispatchAction(
          {
            hostId: target.hostId,
            deviceId: target.deviceId,
            type: "terminateApp",
            appId: input.appId,
          },
          guard,
        );
        yield* finishActivity(`已关闭 ${input.appId}`);
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: `已关闭应用 ${input.appId}`,
        };
      }
      if (input.action === "type" && !input.ref && target.platform === "android") {
        yield* devices.dispatchAction(
          {
            hostId: target.hostId,
            deviceId: target.deviceId,
            type: "inputText",
            text: input.text,
          },
          guard,
        );
        yield* finishActivity("已完成输入文本");
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: "已完成输入文本",
        };
      }

      const wantsSettle =
        input.settle === true &&
        (input.action === "tap" ||
          input.action === "long_press" ||
          (input.action === "type" && !!input.ref));
      let cliArgs: Array<string> = [];
      if (gesture) {
        cliArgs = gesture.args;
      } else if (input.action === "type") {
        // 设备、会话及等待选项都在首个 -- 之前。原文可为空或恰好为一个选项。
        cliArgs = input.ref
          ? ["fill", input.ref, ...(wantsSettle ? ["--settle"] : []), "--", input.text]
          : ["type", "--", input.text];
      } else if (input.action === "press_key") {
        cliArgs = DEVICE_KEY_ARGS[input.key];
      } else if (input.action === "alert") {
        cliArgs = ["alert", input.alertAction ?? "accept"];
      }

      const res = yield* devices.runAgentDeviceCommand({
        ...guard,
        hostId: target.hostId,
        deviceId: target.deviceId,
        platform: target.platform,
        args: cliArgs,
      });
      const ok = res.code === 0;
      const receipt = wantsSettle && ok ? deviceSettleReceipt(res.stdout.trim()) : undefined;
      // 输入回执、控件标签和错误详情都可能含原文。仅保留可继续操作的引用和控件类型。
      const output =
        input.action === "type"
          ? receipt?.refHint
            ? (res.stdout.match(/^[+=] @e\d+~s\d+\b(?: \[[\w-]+\])?/gmu) ?? []).join("\n")
            : ""
          : [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      // 兼容旧版的独立超时诊断。应用标签和其他错误中也可能出现相同字样。
      const settleTimedOut =
        !ok &&
        wantsSettle &&
        /^(?:Command failed: )?(?:(?:page )?not settled after \d+ms|settle budget (?:exceeded|exhausted)|timed out waiting for (?:the )?(?:page|screen|UI) to settle)[.!]?$/iu.test(
          res.stderr.trim() || res.stdout.trim(),
        );
      if (settleTimedOut) {
        const summary = `${actionLabel}已下发（页面持续动画未静止；高频动画页建议传 settle: false）`;
        yield* finishActivity(summary, true);
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          settled: false,
          summary,
          ...(output ? { output } : {}),
        };
      }
      const summary = ok ? `已完成${actionLabel}` : `${actionLabel}执行失败（exit ${res.code}）`;
      let touch: DeviceSessionTouchIndicator | undefined;
      if (ok && gesture) {
        const at = DateTime.formatIso(yield* DateTime.now);
        touch = gesture.touch
          ? { ...gesture.touch, at }
          : resolvedTouch(input, res.stdout.trim(), at);
      }
      yield* finishActivity(summary, ok, touch);
      // 稳定回执中的新引用由 CLI 本次快照生成，只登记代次，不再额外读取一次设备。
      if (receipt?.settled && receipt.refHint && actionGeneration !== undefined) {
        const generation = yield* devices.recordAgentSnapshot({
          ...guard,
          hostId: target.hostId,
          deviceId: target.deviceId,
        });
        if (generation !== actionGeneration) {
          return yield* new DeviceControlInterruptedError({
            hostId: target.hostId,
            deviceId: target.deviceId,
            reason: "interrupted",
            generation,
          });
        }
      }
      if (!ok) {
        return yield* new DeviceOperationError({
          operation: `device_act(${input.action})`,
          reason: "command_failed",
          exitCode: res.code,
          cause: output || summary,
        });
      }
      return {
        device: deviceSummary,
        action: input.action,
        ok: true,
        ...receipt,
        summary,
        ...(output ? { output } : {}),
      };
    }).pipe(
      Effect.mapError((error) => {
        if (request.action !== "type" || error._tag !== "DeviceOperationError")
          return toolError(error);
        return new DeviceOperationError({
          operation: "device_act(type)",
          reason: error.reason,
          ...(error.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
          cause: "输入文本失败，请检查当前焦点或重新获取快照。",
        });
      }),
    ),
  ),
  device_shell: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      yield* enforceAgentControl({
        devices,
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
      });
      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);
      const ready = yield* devices.readiness(target.hostId);
      const priv = yield* readPrivilegedConfig(devices);
      const agentName = String(scope.thread.providerInstanceId);
      if (typeof devices.reportAgentActivity === "function") {
        yield* devices
          .reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            aiActive: true,
            agentName,
            lastAction: `执行命令 ${input.command?.slice(0, 48) ?? input.jobId ?? "shell"}`,
          })
          .pipe(Effect.ignore);
      }
      const result = yield* executeDeviceShell({
        ready,
        device: deviceSummary,
        params: input,
        allowRemotePrivileged: priv.allowRemoteDevicePrivilegedControl,
      });
      yield* recordAudit(devices, {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        tool: "device_shell",
        action: input.jobId ? `job:${input.jobAction ?? "logs"}` : "exec",
        ok: result.ok,
        root: result.usedRoot,
        exitCode: result.exitCode,
        summary: (input.command ?? input.jobId ?? "shell").slice(0, 120),
      });
      if (!result.ok) {
        const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
        return yield* new DeviceOperationError({
          operation: "device_shell",
          reason: "command_failed",
          exitCode: result.exitCode,
          cause: result.timedOut
            ? `Shell command timed out (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`
            : detail || `Shell command failed with exit code ${result.exitCode}`,
        });
      }
      return result;
    }).pipe(Effect.mapError(toolError)),
  ),
  device_app: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      const isReadonly =
        input.action === "list" || input.action === "info" || input.action === "permissions";
      if (!isReadonly) {
        yield* enforceAgentControl({
          devices,
          threadId: scope.thread.threadId,
          hostId: target.hostId,
          deviceId: target.deviceId,
        });
      }
      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);
      const ready = yield* devices.readiness(target.hostId);
      const priv = yield* readPrivilegedConfig(devices);
      const agentName = String(scope.thread.providerInstanceId);
      if (!isReadonly && typeof devices.reportAgentActivity === "function") {
        yield* devices
          .reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            aiActive: true,
            agentName,
            lastAction: `应用操作 ${input.action}${input.appId ? ` (${input.appId})` : ""}`,
          })
          .pipe(Effect.ignore);
      }
      const result = yield* executeDeviceApp({
        ready,
        device: deviceSummary,
        params: input,
        allowRemotePrivileged: priv.allowRemoteDevicePrivilegedControl,
      });
      yield* recordAudit(devices, {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        tool: "device_app",
        action: input.action,
        ok: result.ok,
        summary: result.summary,
      });
      if (!result.ok) {
        return yield* new DeviceOperationError({
          operation: `device_app(${input.action})`,
          reason: "command_failed",
          cause: [result.summary, result.output].filter(Boolean).join("\n"),
        });
      }
      return result;
    }).pipe(Effect.mapError(toolError)),
  ),
  device_file: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      const isReadonly =
        input.action === "ls" || input.action === "read" || input.action === "pull";
      if (!isReadonly) {
        yield* enforceAgentControl({
          devices,
          threadId: scope.thread.threadId,
          hostId: target.hostId,
          deviceId: target.deviceId,
        });
      }
      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);
      const ready = yield* devices.readiness(target.hostId);
      const priv = yield* readPrivilegedConfig(devices);
      const agentName = String(scope.thread.providerInstanceId);
      if (!isReadonly && typeof devices.reportAgentActivity === "function") {
        yield* devices
          .reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            aiActive: true,
            agentName,
            lastAction: `文件操作 ${input.action} ${input.devicePath}`,
          })
          .pipe(Effect.ignore);
      }
      let effectiveParams = input;
      if (input.action === "pull" && !input.localPath) {
        const { location } = yield* resolveThreadManagedArtifactLocation(scope.thread.threadId);
        const defaultPullPath = yield* Effect.promise(() =>
          prepareThreadDevicePullPath(location, input.devicePath),
        );
        effectiveParams = { ...input, localPath: defaultPullPath };
      }
      const result = yield* executeDeviceFile({
        ready,
        device: deviceSummary,
        params: effectiveParams,
        allowRemotePrivileged: priv.allowRemoteDevicePrivilegedControl,
      });
      yield* recordAudit(devices, {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        tool: "device_file",
        action: input.action,
        ok: result.ok,
        summary: result.summary,
      });
      if (!result.ok) {
        return yield* new DeviceOperationError({
          operation: `device_file(${input.action})`,
          reason: "command_failed",
          cause: result.summary,
        });
      }
      return result;
    }).pipe(Effect.mapError(toolError)),
  ),
  device_system: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      const isReadonly =
        input.action === "settings_get" ||
        input.action === "ime_list" ||
        input.action === "clipboard_get" ||
        input.action === "network_diagnostics";
      const identity = {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
      };
      const checkedGeneration = isReadonly
        ? undefined
        : yield* enforceAgentControl({ devices, ...identity });
      const currentState = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(currentState, target);
      const ready = yield* devices.readiness(target.hostId);
      const priv = yield* readPrivilegedConfig(devices);
      const allowRemotePrivileged = priv.allowRemoteDevicePrivilegedControl;
      // 权限或参数校验失败时不能占用设备。首次真正下发前认领一次，
      // 后续每条宿主命令仍重新验证本线程和同一代次，不能缓存校验结果。
      const claim = yield* Effect.cached(
        claimDeviceActivity(devices, {
          ...identity,
          expectedGeneration: checkedGeneration,
          aiActive: true,
          agentName: String(scope.thread.providerInstanceId),
          lastAction: `系统控制 ${input.action}`,
        }),
      );
      const result = yield* executeDeviceSystem({
        ready,
        device: deviceSummary,
        params: input,
        allowRemotePrivileged,
        checkControl: isReadonly
          ? undefined
          : Effect.flatMap(claim, (expectedGeneration) =>
              enforceAgentControl({ devices, ...identity, expectedGeneration }),
            ),
      });
      yield* recordAudit(devices, {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        tool: "device_system",
        action: input.action,
        ok: result.ok,
        summary: result.summary,
      });
      if (!result.ok) {
        return yield* new DeviceOperationError({
          operation: `device_system(${input.action})`,
          reason: "command_failed",
          cause: result.summary,
        });
      }
      return result;
    }).pipe(Effect.mapError(toolError)),
  ),
  device_manage: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const currentState = yield* devices.state;
      const hostId = yield* resolveHostId(currentState.hosts, input.hostId);
      const effectiveHostId = hostId ?? LOCAL_DEVICE_HOST_ID;
      if (
        (input.action === "reboot" || input.action === "shutdown" || input.action === "delete") &&
        input.deviceId !== undefined
      ) {
        yield* enforceAgentControl({
          devices,
          threadId: scope.thread.threadId,
          hostId: effectiveHostId,
          deviceId: input.deviceId,
        });
      }
      if (typeof devices.manage !== "function") {
        return yield* new DeviceToolUnavailableError({
          reason: "Device management is unavailable in this device service.",
        });
      }
      const result = yield* devices.manage({ ...input, hostId: effectiveHostId });
      yield* recordAudit(devices, {
        threadId: scope.thread.threadId,
        hostId: effectiveHostId,
        deviceId: input.deviceId ?? input.name ?? input.newName ?? DEFAULT_ANDROID_AVD_NAME,
        tool: "device_manage",
        action: input.action,
        ok: result.ok,
        summary: result.summary,
      });
      if (!result.ok) {
        return yield* new DeviceOperationError({
          operation: `device_manage(${input.action})`,
          reason: "command_failed",
          cause: result.summary,
        });
      }
      return result;
    }).pipe(Effect.mapError(toolError)),
  ),
  device_record: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      yield* enforceAgentControl({
        devices,
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
      });
      const recKey = deviceRecordingKey(scope.thread.threadId, target.hostId, target.deviceId);
      let resolvedOutputPath = input.outputPath;
      if (input.action === "start" && !resolvedOutputPath) {
        const { location } = yield* resolveThreadManagedArtifactLocation(scope.thread.threadId);
        resolvedOutputPath = yield* Effect.promise(() =>
          prepareThreadRecordingOutputPath(location, `device-${target.deviceId}`, "mp4"),
        );
      } else if (input.action === "stop" && !resolvedOutputPath) {
        resolvedOutputPath = activeDeviceRecordingPaths.get(recKey);
      }
      const cliArgs =
        input.action === "start"
          ? [
              "record",
              "start",
              "--scope",
              "device",
              ...(resolvedOutputPath ? [resolvedOutputPath] : []),
            ]
          : ["record", "stop"];
      if (typeof devices.reportAgentActivity === "function") {
        yield* devices
          .reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            aiActive: true,
            agentName: String(scope.thread.providerInstanceId),
            lastAction: input.action === "start" ? "AI 正在录制屏幕" : "AI 已停止录屏",
          })
          .pipe(Effect.ignore);
      }
      const res = yield* devices.runAgentDeviceCommand({
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        platform: target.platform,
        args: cliArgs,
      });
      const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      const current = yield* devices.state;
      const deviceSummary = resolveDeviceSummary(current, target);
      const ok = res.code === 0;
      if (ok && input.action === "start" && resolvedOutputPath) {
        activeDeviceRecordingPaths.set(recKey, resolvedOutputPath);
      } else if (input.action === "stop") {
        activeDeviceRecordingPaths.delete(recKey);
      }
      yield* recordAudit(devices, {
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        tool: "device_record",
        action: input.action,
        ok,
        summary: ok
          ? input.action === "start"
            ? "录屏已开始"
            : "录屏已停止"
          : `录屏失败 (${res.code})`,
      });
      if (!ok) {
        return yield* new DeviceOperationError({
          operation: `device_record(${input.action})`,
          reason: "command_failed",
          exitCode: res.code,
          cause: output || `录屏命令失败（exit ${res.code}）`,
        });
      }
      return {
        device: deviceSummary,
        action: input.action,
        recording: input.action === "start",
        ...(resolvedOutputPath ? { outputPath: resolvedOutputPath } : {}),
        summary:
          output ||
          (input.action === "start"
            ? resolvedOutputPath
              ? `录屏已开始（将保存至 ${resolvedOutputPath}）`
              : "录屏已开始"
            : resolvedOutputPath
              ? `录屏已停止并保存至 ${resolvedOutputPath}`
              : "录屏已停止"),
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      const shot = yield* devices.screenshot(target);
      const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const baseDir = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.baseDir : undefined;
      const { location } = yield* resolveThreadManagedArtifactLocation(scope.thread.threadId);
      const filePath = yield* Effect.promise(() =>
        persistDeviceScreenshotPng(shot.png, target.deviceId, baseDir, location.screenshotsDir),
      );
      return {
        device: shot.device,
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(shot.png).toString("base64"),
          ...pngDimensions(shot.png),
          ...(filePath ? { filePath } : {}),
        },
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_close: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const deviceId = input.deviceId;
      const inputHostId =
        input.hostId === undefined
          ? undefined
          : yield* resolveHostId((yield* devices.state).hosts, input.hostId);
      const open =
        deviceId === undefined
          ? Option.none()
          : yield* devices
              .locateSession({ threadId: scope.thread.threadId, deviceId, hostId: inputHostId })
              .pipe(mapLocateErrors);
      const hostId = Option.isSome(open) ? open.value.hostId : inputHostId;
      yield* devices.close({
        threadId: scope.thread.threadId,
        ...(hostId === undefined ? {} : { hostId }),
        ...(deviceId === undefined ? {} : { deviceId }),
        ...(input.shutdown === undefined ? {} : { shutdown: input.shutdown }),
      });
      return {};
    }).pipe(Effect.mapError(toolError)),
  ),
} satisfies McpToolAccess.Handlers<typeof DeviceToolkit.tools>;

export function pngDimensions(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const isPng =
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(12) === 0x49484452;
  return isPng
    ? { width: view.getUint32(16), height: view.getUint32(20) }
    : { width: 0, height: 0 };
}

const { device_screenshot, device_inspect, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(DeviceStandardToolkit, standardHandlers);

export const layerImages = McpToolAccess.toLayer(DeviceImageToolkit, {
  device_screenshot,
  device_inspect,
});
