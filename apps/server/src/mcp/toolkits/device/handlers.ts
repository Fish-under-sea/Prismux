import {
  type DeviceError,
  type DeviceHostId,
  type DeviceHostSummary,
  type DeviceId,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSummary,
  DeviceToolUnavailableError,
  LOCAL_DEVICE_HOST_ID,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as DeviceService from "../../../device/DeviceService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DeviceScreenshotToolkit, DeviceStandardToolkit, DeviceToolkit } from "./tools.ts";

function agentDeviceTargetArgs(device: DeviceSummary): ReadonlyArray<string> {
  return device.platform === "ios"
    ? ["--platform", "ios", "--udid", device.id]
    : ["--platform", "android", "--serial", device.id];
}

const shellWord = (value: string) =>
  /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** `targetArgs` are the flags the command still needs; a bound launcher needs none. */
export function agentDeviceQuickStart(
  device: DeviceSummary,
  targetArgs = agentDeviceTargetArgs(device),
  command = "agent-device",
  host?:
    | { readonly kind: "eas" }
    | { readonly kind: "simlock"; readonly installDirectory?: string },
): string {
  const executable = shellWord(command);
  const target = targetArgs.map(shellWord).join(" ");
  const run = (args: string) => [executable, args, target].filter(Boolean).join(" ");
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
    "Prefer the structured Prismux MCP tools first (they run server-side without shell or localhost sandbox issues and stream live status to the user):",
    "  - device_inspect(mode: 'snapshot' | 'logs' | 'apps')  # inspect @eN accessibility refs, Android logcat / iOS logs, or installed apps",
    "  - device_act(action: 'launch_app' | 'open_url' | 'tap' | 'type' | 'swipe' | 'press_key' | 'alert' | 'appearance' | 'terminate_app', ...)",
    "  - device_screenshot()  # inspect pixels visually",
    "  - device_record(action: 'start' | 'stop')  # capture a video clip",
    target === ""
      ? `For advanced flows, drive it with ${executable}. It is bound to this device and session, so it needs no --platform, --udid, --serial, --config or --session flags. Use this exact path; login shells may reset PATH.`
      : `For advanced flows, drive it with ${executable}. Use this exact path; login shells may reset PATH. Always pass ${target}.`,
    "Every app launch, deep link, tap, text entry, alert, setting, screenshot and recording on this device goes through Prismux device MCP tools or this CLI. Run open <bundle-or-package-id> (apps lists them) before snapshots, CLI screenshots or input; it starts the session they need. Use device_screenshot just to look.",
    `  ${run("open <bundle-or-package-id> --relaunch")}  # restarts the app; Expo dev clients connect to their Metro, --metro-port <port> picks it`,
    `  ${run("open <bundle-or-package-id> <deep-link-url>")}`,
    `  ${run("snapshot -i")}  # accessibility tree with @eN refs`,
    `  ${run("press @e3 --settle")}`,
    `  ${run('fill @e5 "text" --settle')}`,
    `  ${run("alert accept")}`,
    `  ${run("settings appearance dark")}  # also text-size, permission grant <name>`,
    `  ${run("screenshot /tmp/shot.png")}  # ${device.platform === "ios" ? "iOS saves 1x points; add --pixel-density <n> (3 on most iPhones) for device resolution, " : ""}or call device_screenshot to look`,
    `  ${run("record start --scope device /tmp/run.mp4")}  # then record stop`,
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

const pickDevice = Effect.fn("handlers.pickDevice")(function* (
  state: {
    readonly hosts: ReadonlyArray<DeviceHostSummary>;
    readonly hostStatuses: DeviceServiceState["hostStatuses"];
    readonly devices: ReadonlyArray<DeviceSummary>;
  },
  input: {
    readonly deviceId?: DeviceId | undefined;
    readonly platform?: DevicePlatform | undefined;
    readonly hostId?: DeviceHostId | undefined;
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
  if (input.platform === undefined && platforms.size > 1) {
    return yield* new DeviceToolUnavailableError({
      reason: "Both iOS and Android devices are available; pass platform or deviceId.",
    });
  }
  return candidates.find((device) => device.booted) ?? candidates[0]!;
});

const toolError = (error: DeviceError | DeviceToolUnavailableError) => error;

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
  type: "输入文本",
  swipe: "滑动屏幕",
  press_key: "按下按键",
  alert: "处理弹窗",
  appearance: "切换外观主题",
};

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
      let target: DeviceSummary;
      const picked = yield* Effect.result(pickDevice(state, { ...input, hostId }));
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
        const avdStep = inspected?.steps.find((step) => step.id === "android-avd");
        if (hasSdk && avdStep && avdStep.status !== "done") {
          yield* Effect.suspend(() =>
            devices.bootstrap({
              platform: "android",
              autoCreateAvd: true,
              enableAgentAccess: true,
            }),
          ).pipe(Effect.catchCause(() => Effect.void));
          state = yield* devices.list;
          target = yield* pickDevice(state, { ...input, hostId });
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
          reveal: input.reveal ?? true,
        },
        { workspaceRoot: yield* threadWorkspaceRoot(scope.thread.threadId) },
      );
      if (typeof devices.reportAgentActivity === "function") {
        yield* Effect.suspend(() =>
          devices.reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: session.hostId,
            deviceId: session.deviceId,
            aiActive: true,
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
        ),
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
      const deviceSummary: DeviceSummary = currentState.devices.find(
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

      if (mode === "logs") {
        const logResult = yield* devices.logs({
          hostId: target.hostId,
          deviceId: target.deviceId,
          platform: target.platform,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.filter !== undefined ? { filter: input.filter } : {}),
        });
        return {
          device: deviceSummary,
          mode,
          logs: logResult.entries,
          logsRaw: logResult.raw.slice(-12_000),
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

      // Default: snapshot (interactive accessibility tree + foreground app + optional screenshot)
      const detail = yield* devices
        .detail({ hostId: target.hostId, deviceId: target.deviceId })
        .pipe(Effect.orElseSucceed(() => undefined));
      const snapRes = yield* devices
        .runAgentDeviceCommand({
          threadId: scope.thread.threadId,
          hostId: target.hostId,
          deviceId: target.deviceId,
          platform: target.platform,
          args: ["snapshot", "-i"],
        })
        .pipe(
          Effect.orElseSucceed((err) => ({
            code: 1,
            stdout: "",
            stderr: err instanceof Error ? err.message : String(err),
          })),
        );
      const snapshotText = (snapRes.stdout || snapRes.stderr || "").trim();
      let screenshot:
        | {
            readonly mimeType: "image/png";
            readonly data: string;
            readonly width: number;
            readonly height: number;
          }
        | undefined;
      if (input.includeScreenshot) {
        const shot = yield* devices.screenshot(target).pipe(Effect.orElseSucceed(() => null));
        if (shot) {
          screenshot = {
            mimeType: "image/png",
            data: Buffer.from(shot.png).toString("base64"),
            ...pngDimensions(shot.png),
          };
        }
      }
      return {
        device: deviceSummary,
        mode,
        ...(detail ? { foregroundApp: detail.foregroundApp } : {}),
        snapshot: snapshotText.slice(0, 24_000),
        ...(screenshot ? { screenshot } : {}),
      };
    }).pipe(Effect.mapError(toolError)),
  ),
  device_act: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const devices = yield* DeviceService.DeviceService;
      const target = yield* resolveOpenSession({
        threadId: scope.thread.threadId,
        hostId: input.hostId,
        deviceId: input.deviceId,
      });
      // Mutual exclusion check: block AI writes while user holds manual takeover control.
      const controlMode =
        typeof devices.getSessionControlMode === "function"
          ? yield* devices.getSessionControlMode({
              threadId: scope.thread.threadId,
              hostId: target.hostId,
              deviceId: target.deviceId,
            })
          : "ai";
      if (controlMode === "user") {
        return yield* new DeviceToolUnavailableError({
          reason:
            "用户正在接管控制当前手机模拟器，已暂停 AI 操作。请等待用户点击顶部「交还 AI」后再继续调试。",
        });
      }

      const currentState = yield* devices.state;
      const deviceSummary: DeviceSummary = currentState.devices.find(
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

      const actionLabel = ACTION_LABELS[input.action] ?? input.action;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const touchIndicator =
        input.action === "tap" && input.x !== undefined && input.y !== undefined
          ? {
              x: input.x,
              y: input.y,
              at: nowIso,
            }
          : undefined;
      if (typeof devices.reportAgentActivity === "function") {
        yield* devices
          .reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            aiActive: true,
            lastAction: `AI 正在${actionLabel}${input.ref ? ` (${input.ref})` : ""}`,
            ...(touchIndicator ? { lastTouch: touchIndicator } : {}),
          })
          .pipe(Effect.ignore);
      }

      const finishActivity = (summaryLabel: string) =>
        typeof devices.reportAgentActivity === "function"
          ? devices
              .reportAgentActivity({
                threadId: scope.thread.threadId,
                hostId: target.hostId,
                deviceId: target.deviceId,
                aiActive: true,
                lastAction: summaryLabel,
              })
              .pipe(Effect.ignore)
          : Effect.void;

      // Direct hub-supported actions
      if (input.action === "open_url") {
        if (!input.url) {
          return yield* new DeviceToolUnavailableError({
            reason: "action='open_url' requires the `url` parameter.",
          });
        }
        yield* devices.action({
          hostId: target.hostId,
          deviceId: target.deviceId,
          type: "openUrl",
          url: input.url,
        });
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
        yield* devices.action({
          hostId: target.hostId,
          deviceId: target.deviceId,
          type: "setAppearance",
          value: appearance,
        });
        yield* finishActivity(`已切换${appearance === "dark" ? "深色" : "浅色"}外观`);
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: `已切换${appearance === "dark" ? "深色" : "浅色"}外观`,
        };
      }
      if (input.action === "launch_app") {
        if (!input.appId) {
          return yield* new DeviceToolUnavailableError({
            reason: "action='launch_app' requires `appId` (bundleId or packageName).",
          });
        }
        const cliArgs = ["open", input.appId, ...(input.url ? [input.url] : [])];
        const res = yield* devices.runAgentDeviceCommand({
          threadId: scope.thread.threadId,
          hostId: target.hostId,
          deviceId: target.deviceId,
          platform: target.platform,
          args: cliArgs,
        });
        if (res.code !== 0) {
          yield* devices.action({
            hostId: target.hostId,
            deviceId: target.deviceId,
            type: "launchApp",
            appId: input.appId,
          });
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
        if (!input.appId) {
          return yield* new DeviceToolUnavailableError({
            reason: "action='terminate_app' requires `appId`.",
          });
        }
        yield* devices.action({
          hostId: target.hostId,
          deviceId: target.deviceId,
          type: "terminateApp",
          appId: input.appId,
        });
        yield* finishActivity(`已关闭 ${input.appId}`);
        return {
          device: deviceSummary,
          action: input.action,
          ok: true,
          summary: `已关闭应用 ${input.appId}`,
        };
      }

      // Structured agent-device server-side UI actions
      const settleFlag = input.settle === false ? [] : ["--settle"];
      let cliArgs: Array<string> = [];
      if (input.action === "tap") {
        if (input.ref) {
          cliArgs = ["press", input.ref, ...settleFlag];
        } else if (input.x !== undefined && input.y !== undefined) {
          cliArgs = [
            "press",
            String(Math.round(input.x)),
            String(Math.round(input.y)),
            ...settleFlag,
          ];
        } else {
          return yield* new DeviceToolUnavailableError({
            reason: "action='tap' requires either `ref` (e.g. '@e3') or `x` & `y` coordinates.",
          });
        }
      } else if (input.action === "type") {
        if (input.text === undefined) {
          return yield* new DeviceToolUnavailableError({
            reason: "action='type' requires `text`.",
          });
        }
        cliArgs = input.ref ? ["fill", input.ref, input.text, ...settleFlag] : ["type", input.text];
      } else if (input.action === "swipe") {
        if (
          input.x !== undefined &&
          input.y !== undefined &&
          input.endX !== undefined &&
          input.endY !== undefined
        ) {
          cliArgs = [
            "swipe",
            String(Math.round(input.x)),
            String(Math.round(input.y)),
            String(Math.round(input.endX)),
            String(Math.round(input.endY)),
          ];
        } else {
          return yield* new DeviceToolUnavailableError({
            reason: "action='swipe' requires `x`, `y`, `endX`, and `endY` coordinates.",
          });
        }
      } else if (input.action === "press_key") {
        if (!input.key) {
          return yield* new DeviceToolUnavailableError({
            reason:
              "action='press_key' requires `key` (home/back/enter/menu/volume_up/volume_down).",
          });
        }
        if (input.key === "home" || input.key === "back") {
          cliArgs = [input.key];
        } else {
          cliArgs = ["key", input.key];
        }
      } else if (input.action === "alert") {
        cliArgs = ["alert", input.alertAction ?? "accept"];
      }

      const res = yield* devices.runAgentDeviceCommand({
        threadId: scope.thread.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
        platform: target.platform,
        args: cliArgs,
      });
      const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      const ok = res.code === 0;
      const summary = ok ? `已完成${actionLabel}` : `${actionLabel}执行失败（exit ${res.code}）`;
      yield* finishActivity(summary);
      return {
        device: deviceSummary,
        action: input.action,
        ok,
        summary,
        ...(output ? { output } : {}),
      };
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
      const cliArgs =
        input.action === "start"
          ? [
              "record",
              "start",
              "--scope",
              "device",
              ...(input.outputPath ? [input.outputPath] : []),
            ]
          : ["record", "stop"];
      if (typeof devices.reportAgentActivity === "function") {
        yield* devices
          .reportAgentActivity({
            threadId: scope.thread.threadId,
            hostId: target.hostId,
            deviceId: target.deviceId,
            aiActive: true,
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
      const deviceSummary: DeviceSummary = current.devices.find(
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
      const ok = res.code === 0;
      return {
        device: deviceSummary,
        action: input.action,
        recording: input.action === "start" && ok,
        ...(input.outputPath ? { outputPath: input.outputPath } : {}),
        summary:
          output ||
          (ok
            ? input.action === "start"
              ? "录屏已开始"
              : "录屏已停止"
            : `录屏命令失败（exit ${res.code}）`),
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
      return {
        device: shot.device,
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(shot.png).toString("base64"),
          ...pngDimensions(shot.png),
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

const { device_screenshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(DeviceStandardToolkit, standardHandlers);

export const layerScreenshot = McpToolAccess.toLayer(DeviceScreenshotToolkit, {
  device_screenshot,
});
