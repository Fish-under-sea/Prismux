import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DeviceControlInterruptedError,
  DeviceHostUnavailableError,
  DeviceId,
  DeviceOperationError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import { DeviceControlRegistry } from "../device/DeviceControlState.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-device-test");
const threadId = ThreadId.make("thread-device-test");
const invocation = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => ({
  environmentId,
  requestNamespace: "provider-session-device-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-device-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const device = {
  hostId: "local",
  id: "UDID-1",
  platform: "ios" as const,
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: true,
  physical: false,
};
const state = {
  hosts: [
    {
      id: "local",
      kind: "local" as const,
      label: "This machine",
      platforms: [
        { platform: "ios" as const, available: true },
        { platform: "android" as const, available: false, reason: "No SDK" },
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready" as const,
  hostStatuses: { local: { status: "ready" as const } },
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const png = new Uint8Array(24);
new DataView(png.buffer).setUint32(0, 0x89504e47);
new DataView(png.buffer).setUint32(4, 0x0d0a1a0a);
new DataView(png.buffer).setUint32(12, 0x49484452);
new DataView(png.buffer).setUint32(16, 1206);
new DataView(png.buffer).setUint32(20, 2622);

const unused = Effect.die("not used");
const readiness = {
  hostId: "local",
  nodePath: process.execPath,
  hub: { origin: "http://hub.test" },
  devices: {
    list: unused,
    boot: () => unused,
    attach: () => unused,
    shutdown: () => unused,
    screenshot: () => unused,
  },
  run: () => unused,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  agentDevice: null,
};
const layerProjectsMock = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

const openSession = {
  threadId,
  hostId: "local",
  deviceId: DeviceId.make("UDID-1"),
  platform: "ios" as const,
  openedAt: "2026-09-08T00:00:00.000Z",
};
const layerDeviceServiceMock = Layer.mock(DeviceService.DeviceService)({
  state: Effect.succeed(state),
  list: Effect.succeed(state),
  agentReadinessIfSupported: () => Effect.succeed(readiness),
  open: (input) =>
    Effect.succeed({
      threadId: input.threadId,
      hostId: "local",
      deviceId: input.deviceId ?? openSession.deviceId,
      platform: input.platform ?? openSession.platform,
      openedAt: "2026-09-08T00:00:00.000Z",
    }),

  sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
  locateSession: (input) =>
    Effect.succeed(
      input.threadId === threadId && input.deviceId === openSession.deviceId
        ? Option.some(openSession)
        : Option.none(),
    ),
  screenshot: () => Effect.succeed({ device, png }),
  close: () => Effect.void,
  testHost: () => Effect.die("not used"),
  // As for an Expo device, agent-device knows the device by a different id than T3.
  agentTarget: () =>
    Effect.succeed({
      agentDeviceId: "SIM-UDID",
      session: "thread-device",
      args: ["--config", "/host.json", "--session", "thread-device"],
    }),
  agentLauncher: ({ targetArgs }) =>
    Effect.succeedSome(`/state/device/targets/thread-device/${targetArgs.join("_")}/agent-device`),
});

const layerTest = McpHttpServer.layerDeviceToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(layerDeviceServiceMock),
  Layer.provide(layerProjectsMock),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("registers the device tools and returns the screenshot as image content", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name).toSorted();
      expect(names).toEqual([
        "device_act",
        "device_app",
        "device_close",
        "device_file",
        "device_inspect",
        "device_list",
        "device_manage",
        "device_open",
        "device_record",
        "device_screenshot",
        "device_shell",
        "device_status",
        "device_system",
      ]);

      const callWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities));

      const opened = yield* server
        .callTool({ name: "device_open", arguments: { platform: "ios" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(opened.isError).toBe(false);
      const openedContent = opened.structuredContent as {
        agentDevice: { command: string; targetArgs: ReadonlyArray<string>; session: string };
        quickStart: string;
      };
      // Callers that pass the target flags, like test-t3-mobile's pair-client.sh, keep working.
      expect(openedContent.agentDevice).toMatchObject({
        targetArgs: [
          "--platform",
          "ios",
          "--udid",
          "SIM-UDID",
          "--config",
          "/host.json",
          "--session",
          "thread-device",
        ],
        session: "thread-device",
      });
      expect(openedContent.quickStart).toContain(
        `${openedContent.agentDevice.command} snapshot -i`,
      );
      // The launcher selects the device by agent-device's id for it, not T3's.
      expect(openedContent.agentDevice.command).toBe(
        "/state/device/targets/thread-device/--platform_ios_--udid_SIM-UDID_--config_/host.json_--session_thread-device/agent-device",
      );

      const shot = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-1" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(shot.isError).toBe(false);
      expect(shot.content.map((entry) => entry.type)).toEqual(["text", "image"]);
      expect(shot.structuredContent).toMatchObject({
        screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
      });

      const foreign = yield* server
        .callTool({ name: "device_screenshot", arguments: { deviceId: "UDID-2" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(foreign.isError).toBe(true);
      expect(foreign.content.map((entry) => entry.type)).toEqual(["text"]);

      const listed = yield* server
        .callTool({ name: "device_list", arguments: { hostId: "THIS MACHINE" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(listed.structuredContent).toMatchObject({
        hosts: [{ id: "local" }],
        devices: [device],
      });

      const unknownHost = yield* server
        .callTool({ name: "device_screenshot", arguments: { hostId: "oliverMac" } })
        .pipe(callWith(["device"]), Effect.provideService(McpSchema.McpServerClient, client));
      expect(unknownHost.isError).toBe(true);
      expect(unknownHost.content).toEqual([
        { type: "text", text: "No device host oliverMac. Known hosts: This machine (local)." },
      ]);

      // Without the `device` capability, device tools are hidden from the session entirely.
      const denied = yield* server
        .callTool({ name: "device_list", arguments: {} })
        .pipe(
          callWith(["preview"]),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(denied.code).toBe(-32602);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rejects unavailable agent access before booting or opening a device", () => {
  const layerUnavailable = Layer.mock(DeviceService.DeviceService)({
    list: Effect.succeed(state),
    agentReadinessIfSupported: () =>
      Effect.fail(
        new DeviceHostUnavailableError({ hostId: "local", reason: "Agent access is disabled." }),
      ),
    open: () => Effect.die("Must not boot or register a device when agent access fails"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "device_open", arguments: { platform: "ios" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Agent access is disabled."),
        }),
      ]),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(layerUnavailable),
        Layer.provide(layerProjectsMock),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

it.effect("device_open reports a failed host's setup error instead of no devices", () => {
  const failure = "Device support failed: npm was not found. Install Node.js, which includes npm.";
  const failedState = {
    ...state,
    hostStatus: "failed" as const,
    hostStatusDetail: failure,
    hostStatuses: { local: { status: "failed" as const, detail: failure } },
    devices: [],
  };
  const layerFailed = Layer.mock(DeviceService.DeviceService)({
    state: Effect.succeed(failedState),
    list: Effect.succeed(failedState),
    locateDevice: () => Effect.succeedNone,
    open: () => Effect.die("Must not open a device on a host whose setup failed"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const args of [
      { platform: "android" },
      { deviceId: "Pixel_API_35", hostId: "local" },
      { deviceId: "Pixel_API_35" },
    ]) {
      const result = yield* server
        .callTool({ name: "device_open", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const text = result.content
        .flatMap((entry) => (entry.type === "text" ? [entry.text] : []))
        .join("\n");
      expect(result.isError).toBe(true);
      expect(text).not.toContain("No android devices were found");
      expect(text).toContain(failure);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      McpHttpServer.layerDeviceToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(layerFailed),
        Layer.provide(layerProjectsMock),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

describe("device targeting across hosts", () => {
  const macHost = {
    id: "mac-mini",
    kind: "ssh" as const,
    label: "Mac Mini",
    platforms: [
      { platform: "ios" as const, available: true },
      { platform: "android" as const, available: true },
    ],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const macIphone = { ...device, hostId: "mac-mini", id: "MAC-UDID" };
  const localPixel = {
    hostId: "local",
    id: "Pixel_10",
    platform: "android" as const,
    name: "Pixel 10",
    version: "Android 16",
    booted: false,
    physical: false,
  };
  const macPixel = { ...localPixel, hostId: "mac-mini" };
  const multiHostState = {
    ...state,
    hosts: [...state.hosts, macHost],
    hostStatuses: {
      local: { status: "ready" as const },
      "mac-mini": { status: "ready" as const },
    },
    devices: [device, macIphone, localPixel, macPixel],
  };
  const session = (hostId: string, deviceId: string, platform: "ios" | "android") => ({
    threadId,
    hostId,
    deviceId: DeviceId.make(deviceId),
    platform,
    openedAt: "2026-09-08T00:00:00.000Z",
  });
  const thisMachine = { id: "local", label: "This machine" };
  const macMini = { id: macHost.id, label: macHost.label };
  // DeviceService's lookup errors; DeviceService.test.ts covers when each arises.
  const onTwoHosts = new DeviceService.DeviceHostAmbiguousError({
    deviceId: DeviceId.make("Pixel_10"),
    hosts: [thisMachine, macMini],
  });
  const onTheMac = new DeviceService.DeviceOnOtherHostError({
    deviceId: DeviceId.make("MAC-UDID"),
    host: thisMachine,
    hosts: [macMini],
  });

  const run = <A, E>(
    sessions: ReadonlyArray<ReturnType<typeof session>>,
    program: (calls: {
      readonly opened: Array<{ hostId: string; deviceId: string }>;
      readonly closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }>;
      readonly call: (
        name: string,
        args: Record<string, unknown>,
      ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.McpErrorBase, McpServer.McpServer>;
    }) => Effect.Effect<A, E, McpServer.McpServer>,
    overrides: Partial<DeviceService.DeviceService["Service"]> = {},
  ) => {
    const opened: Array<{ hostId: string; deviceId: string }> = [];
    const closed: Array<{ hostId?: string | undefined; deviceId?: string | undefined }> = [];
    const layerDevices = Layer.mock(DeviceService.DeviceService)({
      state: Effect.succeed(multiHostState),
      list: Effect.succeed(multiHostState),
      agentReadinessIfSupported: () => Effect.succeed(readiness),
      open: (input) =>
        Effect.sync(() => {
          const {
            hostId = "local",
            deviceId = openSession.deviceId,
            platform = openSession.platform,
          } = input;
          opened.push({ hostId, deviceId });
          return session(hostId, deviceId, platform);
        }),
      sessionsForThread: () => Effect.succeed(sessions),
      locateDevice: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            multiHostState.devices.find(
              (candidate) =>
                candidate.id === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      locateSession: (input) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            sessions.find(
              (candidate) =>
                candidate.deviceId === input.deviceId &&
                (input.hostId === undefined || candidate.hostId === input.hostId),
            ),
          ),
        ),
      screenshot: (target) =>
        Effect.succeed({
          device:
            multiHostState.devices.find(
              (candidate) => candidate.hostId === target.hostId && candidate.id === target.deviceId,
            ) ?? device,
          png,
        }),
      close: (input) =>
        Effect.sync(() => {
          closed.push({ hostId: input.hostId, deviceId: input.deviceId });
        }),
      agentTarget: () =>
        Effect.succeed({
          agentDeviceId: "MAC-UDID",
          session: "thread-device",
          args: ["--config", "/mac.json", "--session", "thread-device"],
        }),
      agentLauncher: () => Effect.succeedSome("/state/device/targets/thread-device/agent-device"),
      ...overrides,
    });
    const call = (name: string, args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(["device"])),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    return program({ opened, closed, call }).pipe(
      Effect.scoped,
      Effect.provide(
        McpHttpServer.layerDeviceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(layerDevices),
          Layer.provide(layerProjectsMock),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-toolkit-test-" }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  };
  const text = (result: McpSchema.CallToolResult) =>
    result.content.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n");

  const pixel = session("local", localPixel.id, "android");
  const actionFixture = () => {
    const control = new DeviceControlRegistry();
    const nowIso = openSession.openedAt;
    const commands: Array<
      Parameters<DeviceService.DeviceService["Service"]["runAgentDeviceCommand"]>[0]
    > = [];
    const hostCalls: Array<ReadonlyArray<string>> = [];
    const audit: string[] = [];
    const reply = { code: 0, stdout: "", stderr: "" };
    const service = {
      assertAgentControl: (input) => control.assertAgentCanControl(input),
      reportAgentActivity: (input) =>
        Effect.sync(() => {
          const before = control.getState(input.hostId, input.deviceId, nowIso);
          const owner = control.claimForAgent({ ...input, nowIso });
          return {
            ...owner,
            threadId: input.threadId,
            controlMode: "ai" as const,
            aiActive:
              owner.controllerThreadId === input.threadId &&
              before.generation === input.expectedGeneration,
          };
        }),
      recordAgentSnapshot: (input) =>
        Effect.sync(() =>
          control.recordSnapshot(
            input.hostId,
            input.deviceId,
            input.threadId,
            nowIso,
            input.expectedGeneration,
          ),
        ),
      appendAudit: (entry) =>
        Effect.sync(() => {
          audit.push(entry.summary);
        }),
      dispatchAction: (input) =>
        Effect.sync(() => {
          hostCalls.push([input.type]);
        }),
      getPrivilegedConfig: Effect.succeed({
        allowRemoteDevicePrivilegedControl: false,
        preferredDeviceLocale: null,
      }),
      readiness: () =>
        Effect.succeed({
          ...readiness,
          run: (_command: string, args: ReadonlyArray<string>) =>
            Effect.sync(() => {
              hostCalls.push(args);
              return reply;
            }),
        }),
      runAgentDeviceCommand: (input) =>
        Effect.sync(() => {
          commands.push(input);
          return reply;
        }),
    } satisfies Partial<DeviceService.DeviceService["Service"]>;
    return { control, nowIso, service, commands, hostCalls, audit, reply };
  };

  it.effect("触点回执只在命令成功后发布一次，失败不显示新落点", () => {
    const { service, reply } = actionFixture();
    const reported: Array<{ readonly x: number; readonly y: number }> = [];
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          reply.code = 1;
          reply.stderr = "Command failed";
          const failed = yield* call("device_act", { action: "tap", x: 71, y: 18 });
          expect(failed.isError).toBe(true);
          expect.soft(reported).toEqual([]);
          reply.code = 0;
          reply.stderr = "";
          const tap = yield* call("device_act", { action: "tap", x: 72, y: 19 });
          expect(tap.isError).toBe(false);
          expect(reported).toMatchObject([{ x: 72, y: 19, gesture: "tap" }]);
        }),
      {
        ...service,
        reportAgentActivity: (input) => {
          if (input.lastTouch) reported.push(input.lastTouch);
          return service.reportAgentActivity(input);
        },
      },
    );
  });

  it.effect("快照截断只保留完整的引用行，超长首行和表情不产生假引用", () => {
    const { service, reply } = actionFixture();
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          const first = "@e12 [button] 付款";
          const overlong = "@e13 [group] " + "🧭".repeat(12_000);
          for (const prefix of [first + "\r\n", ""]) {
            reply.stdout = prefix + overlong;
            const result = yield* call("device_inspect", { mode: "snapshot" });
            expect(result.isError).toBe(false);
            const { snapshot } = result.structuredContent as { snapshot: string };
            expect.soft(snapshot.length).toBeLessThanOrEqual(24_000);
            expect.soft(snapshot.includes("截断")).toBe(true);
            expect.soft(snapshot.includes("@e13")).toBe(false);
            expect.soft(snapshot.startsWith(first)).toBe(Boolean(prefix));
          }
          reply.stdout = first.padEnd(24_000, "字");
          const short = yield* call("device_inspect", { mode: "snapshot" });
          expect(short.structuredContent).toMatchObject({ snapshot: reply.stdout });
        }),
      {
        ...service,
        detail: () =>
          Effect.succeed({
            hostId: pixel.hostId,
            deviceId: pixel.deviceId,
            settings: { appearance: "dark" as const },
            foregroundApp: null,
            readAt: openSession.openedAt,
          }),
      },
    );
  });

  it.effect("缺少必填参数时不认领设备，也不发布活动或下发命令", () => {
    const { service, control, commands, hostCalls, audit } = actionFixture();
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          for (const args of [
            { action: "type" },
            { action: "type", ref: "@e3" },
            { action: "type", text: "" },
            { action: "type", text: "a\0b" },
            { action: "open_url" },
            { action: "launch_app" },
            { action: "terminate_app" },
            { action: "launch_app", appId: "--help" },
            { action: "launch_app", appId: "com.example", url: "--session=other" },
            { action: "press_key" },
            { action: "tap", x: 1 },
            { action: "long_press", y: 1 },
            { action: "swipe", x: 1, y: 2, endX: 3 },
            { action: "tap", x: 1, y: 2, durationMs: 100 },
          ]) {
            const result = yield* call("device_act", args);
            expect.soft(result.isError, JSON.stringify(args)).toBe(true);
            expect.soft(control.listStates(), JSON.stringify(args)).toEqual([]);
          }
          expect(commands).toEqual([]);
          expect(hostCalls).toEqual([]);
          expect(audit).toEqual([]);
        }),
      service,
    );
  });

  it.effect("拒绝可能被当成选项的引用，不改变已有快照的控制状态", () => {
    const { service, control, commands, nowIso } = actionFixture();
    control.recordSnapshot(pixel.hostId, pixel.deviceId, threadId, nowIso);
    const before = control.listStates();
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          for (const ref of ["--", "--help", "--text-stdin"]) {
            const result = yield* call("device_act", { action: "type", ref, text: "--settle" });
            expect.soft(result.isError).toBe(true);
            expect.soft(text(result)).not.toContain("--settle");
          }
          expect.soft(control.listStates()).toEqual(before);
          expect(commands).toEqual([]);
        }),
      service,
    );
  });

  it.effect("按键使用平台支持的命令，保留认领后的控制代次，失败不报成功", () => {
    const { service, commands, hostCalls, reply, audit } = actionFixture();
    return run(
      [pixel, openSession],
      ({ call }) =>
        Effect.gen(function* () {
          for (const target of [pixel, openSession]) {
            for (const [key, args] of [
              ["home", ["home"]],
              ["back", ["back"]],
              ["enter", ["keyboard", "enter"]],
              ...(target === pixel
                ? [
                    ["volume_up", ["hardware-button", "volume-up"]],
                    ["volume_down", ["hardware-button", "volume-down"]],
                  ]
                : []),
            ]) {
              const result = yield* call("device_act", {
                deviceId: target.deviceId,
                action: "press_key",
                key,
              });
              expect(result.isError).toBe(false);
              expect.soft(commands.at(-1)).toMatchObject({
                args,
                threadId,
                deviceId: target.deviceId,
                expectedGeneration: target === pixel ? 1 : 2,
              });
            }
          }
          const menu = { action: "press_key", key: "menu", deviceId: pixel.deviceId };
          expect((yield* call("device_act", menu)).isError).toBe(false);
          expect
            .soft(hostCalls)
            .toEqual([["-s", pixel.deviceId, "shell", "input", "keyevent", "KEYCODE_MENU"]]);
          reply.code = 1;
          reply.stderr = "按键未发送，not settled after 500ms";
          for (const key of ["menu", "enter", "volume_down"]) {
            const result = yield* call("device_act", { ...menu, key, settle: true });
            expect(result.isError).toBe(true);
            expect(audit.at(-1)).toContain("失败");
          }
        }),
      service,
    );
  });

  it.effect("iOS 模拟器不支持菜单键和音量键，远程菜单键遵循系统控制权限", () => {
    const { service, control, commands, hostCalls } = actionFixture();
    return run(
      [openSession, session(macHost.id, macPixel.id, "android")],
      ({ call }) =>
        Effect.gen(function* () {
          for (const key of ["menu", "volume_up", "volume_down"]) {
            const result = yield* call("device_act", {
              action: "press_key",
              key,
              deviceId: device.id,
            });
            expect.soft(result.isError).toBe(true);
            expect.soft(text(result)).toContain("iOS");
            expect.soft(text(result)).toContain(key);
          }
          const remote = yield* call("device_act", {
            action: "press_key",
            key: "menu",
            deviceId: macPixel.id,
          });
          expect.soft(remote.isError).toBe(true);
          expect.soft(text(remote)).toContain("remote");
          expect.soft(control.listStates()).toEqual([]);
          expect.soft(commands).toEqual([]);
          expect(hostCalls).toEqual([]);
        }),
      service,
    );
  });

  it.effect("系统写入在校验通过后才认领，参数错误和只读检查均保留空闲状态", () => {
    const { service, control, nowIso, hostCalls } = actionFixture();
    const owner = () => control.getState(pixel.hostId, pixel.deviceId, nowIso).owner;
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          for (const action of ["input_key", "input_text", "settings_put", "ime_set"]) {
            const bad = yield* call("device_system", { action });
            expect.soft(bad.isError).toBe(true);
            expect.soft(owner()).toBe("unclaimed");
          }
          expect.soft(hostCalls).toHaveLength(0);
          expect((yield* call("device_system", { action: "ime_list" })).isError).toBe(false);
          expect.soft(owner()).toBe("unclaimed");
          expect(
            (yield* call("device_system", { action: "input_key", keycode: "66" })).isError,
          ).toBe(false);
          expect(owner()).toBe("agent");
          expect(hostCalls.at(-1)).toContain("keyevent");
        }),
      service,
    );
  });

  it.effect("系统输入准备时接管再交还也要阻断旧动作，只读请求仍然可用", () => {
    const { service, control, nowIso, hostCalls } = actionFixture();
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_system", { action: "input_key", keycode: "66" });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("device_inspect");
          expect(hostCalls).toEqual([]);
          const read = yield* call("device_system", { action: "ime_list" });
          expect(read.isError).toBe(false);
          expect(hostCalls).toHaveLength(1);
        }),
      {
        ...service,
        readiness: () =>
          Effect.suspend(() => {
            control.takeOverByHuman({ ...pixel, nowIso });
            control.returnToAgent({ ...pixel, nowIso });
            return service.readiness();
          }),
      },
    );
  });

  it.effect("系统多步中文输入在中途接管后停止，保留输入法恢复", () => {
    const { service, control, nowIso, hostCalls, reply } = actionFixture();
    const previous = "input.previous/.Keyboard";
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_system", { action: "input_text", text: "私有测试" });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("device_inspect");
          expect(text(result)).not.toContain("私有测试");
          expect(
            hostCalls.some((args) => args.includes("broadcast") || args.includes("clipboard")),
          ).toBe(false);
          expect(hostCalls.at(-1)).toContain(previous);
        }),
      {
        ...service,
        readiness: () =>
          Effect.succeed({
            ...readiness,
            run: (_command: string, args: ReadonlyArray<string>) =>
              Effect.sync(() => {
                hostCalls.push(args);
                if (args.includes("default_input_method")) return { ...reply, stdout: previous };
                if (args.includes("ime") && args.includes("set") && !args.includes(previous)) {
                  control.takeOverByHuman({ ...pixel, nowIso });
                  control.returnToAgent({ ...pixel, nowIso });
                }
                return reply;
              }),
          }),
      },
    );
  });

  it.effect(
    "Issue #105: 中文拼音 Gboard 激活时，device_system input_text 与 device_act type 均原样输入 URL 且不走 adb input text",
    () => {
      const { service, control, commands, hostCalls, nowIso, reply } = actionFixture();
      const gboard = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
      const url = "https://lite.duckduckgo.com/lite/";
      control.recordSnapshot(pixel.hostId, pixel.deviceId, threadId, nowIso);
      return run(
        [pixel],
        ({ call }) =>
          Effect.gen(function* () {
            const sysResult = yield* call("device_system", { action: "input_text", text: url });
            expect(sysResult.isError).toBe(false);
            expect(hostCalls.some((args) => args.slice(3, 5).join(" ") === "input text")).toBe(
              false,
            );
            const broadcast = hostCalls.find((args) =>
              args.some((arg) => arg.includes("ACTION_INPUT_TEXT_B64")),
            );
            expect(broadcast?.at(-1)).toBe(Buffer.from(url, "utf8").toString("base64"));
            expect(hostCalls.at(-1)?.slice(3)).toEqual(["ime", "set", gboard]);

            const actRef = yield* call("device_act", {
              action: "type",
              ref: "@e3~s23",
              text: url,
            });
            expect(actRef.isError).toBe(false);
            expect(commands.at(-1)?.args).toEqual(["fill", "@e3~s23", "--", url]);

            const actNoRef = yield* call("device_act", { action: "type", text: url });
            expect(actNoRef.isError).toBe(false);
            expect(hostCalls.at(-1)).toEqual(["inputText"]);
          }),
        {
          ...service,
          readiness: () =>
            Effect.succeed({
              ...readiness,
              run: (_command: string, args: ReadonlyArray<string>) =>
                Effect.sync(() => {
                  hostCalls.push(args);
                  if (args.includes("default_input_method")) return { ...reply, stdout: gboard };
                  return reply;
                }),
            }),
        },
      );
    },
  );

  it.effect("菜单键准备期间接管并归还后，旧代次不得下发按键", () => {
    const { service, control, nowIso, commands, hostCalls } = actionFixture();
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_act", { action: "press_key", key: "menu" });
          expect.soft(result.isError).toBe(true);
          expect.soft(text(result)).toContain("device_inspect");
          expect.soft(commands).toEqual([]);
          expect(hostCalls).toEqual([]);
        }),
      {
        ...service,
        readiness: () =>
          Effect.suspend(() => {
            control.takeOverByHuman({ ...pixel, nowIso });
            control.returnToAgent({ ...pixel, nowIso });
            return service.readiness();
          }),
      },
    );
  });

  it.effect("按原文传递输入，保留稳定引用且不回显输入内容", () => {
    const { service, control, commands, nowIso, reply, audit } = actionFixture();
    return run(
      [pixel, openSession],
      ({ call }) =>
        Effect.gen(function* () {
          const value = "--session=私密输入";
          for (const target of [pixel, openSession]) {
            control.recordSnapshot(target.hostId, target.deviceId, threadId, nowIso);
            for (const original of [
              "-",
              "--",
              "-hello",
              "--help",
              "--settle",
              "",
              " 中 文 🌊\n",
              value,
            ]) {
              const settle = original !== "--settle";
              reply.stdout = `Filled ${value}\nsettled after 120ms: +1 -0 (~1 unchanged)\n+ @e5~s24 [text-field] "${value}"\n= @e7~s24 [button] 确认`;
              reply.stderr = `警告 ${value}`;
              const result = yield* call("device_act", {
                deviceId: target.deviceId,
                action: "type",
                ref: "@e3~s23",
                text: original,
                settle,
              });
              expect(result.isError).toBe(false);
              expect
                .soft(commands.at(-1)?.args)
                .toEqual(["fill", "@e3~s23", ...(settle ? ["--settle"] : []), "--", original]);
              if (settle) {
                expect(result.structuredContent).toMatchObject({
                  settled: true,
                  changed: true,
                  refHint: expect.stringContaining("~s"),
                });
                expect(text(result)).toContain("+ @e5~s24");
                expect(text(result)).toContain("= @e7~s24");
              }
              if (original === value) expect.soft(JSON.stringify(result)).not.toContain(value);
            }
          }
          const type = { deviceId: device.id, action: "type", text: value };
          const typed = yield* call("device_act", type);
          expect(typed.isError).toBe(false);
          expect.soft(commands.at(-1)?.args).toEqual(["type", "--", value]);
          expect.soft(JSON.stringify(typed)).not.toContain(value);
          reply.code = 1;
          const failed = yield* call("device_act", type);
          expect(failed.isError).toBe(true);
          expect.soft(JSON.stringify(failed)).not.toContain(value);
          expect(audit.join("\n")).not.toContain(value);
        }),
      service,
    );
  });

  it.effect("文本输入的底层错误不会把原文或参数透传到 MCP", () => {
    const { service } = actionFixture();
    const value = "-离线口令";
    const failed = () =>
      Effect.fail(
        new DeviceOperationError({
          operation: "inputText",
          reason: "command_failed",
          cause: `输入失败 ${value}`,
        }),
      );
    return run(
      [pixel, openSession],
      ({ call }) =>
        Effect.gen(function* () {
          for (const target of [pixel, openSession]) {
            const result = yield* call("device_act", {
              deviceId: target.deviceId,
              action: "type",
              text: value,
            });
            expect(result.isError).toBe(true);
            expect.soft(JSON.stringify(result)).not.toContain(value);
          }
        }),
      { ...service, dispatchAction: failed, runAgentDeviceCommand: failed },
    );
  });

  it.effect("只把协议明确报告的等待超时识别为已下发，忽略标签中的相似字样", () => {
    const { service, control, reply, nowIso } = actionFixture();
    control.recordSnapshot(pixel.hostId, pixel.deviceId, threadId, nowIso);
    return run(
      [pixel],
      ({ call }) =>
        Effect.gen(function* () {
          reply.code = 1;
          reply.stderr = "Command failed: page not settled after 10252ms";
          const timedOut = yield* call("device_act", {
            action: "type",
            ref: "@e3",
            text: "--help",
            settle: true,
          });
          expect.soft(timedOut.isError).toBe(false);
          expect.soft(timedOut.structuredContent).toMatchObject({ ok: true, settled: false });
          expect.soft(text(timedOut)).not.toContain("--help");
          reply.stderr = "Target not found: label 'not settled after 2ms'.";
          const failed = yield* call("device_act", { action: "tap", ref: "@e2", settle: true });
          expect.soft(failed.isError).toBe(true);
        }),
      service,
    );
  });

  it.effect("device_open 省略展示参数时保留用户偏好，并透传显式的 true 和 false", () => {
    const reveals: Array<boolean | undefined> = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          for (const args of [{}, { reveal: true }, { reveal: false }]) {
            const result = yield* call("device_open", { deviceId: macIphone.id, ...args });
            expect(result.isError).toBe(false);
          }
          expect(reveals).toEqual([undefined, true, false]);
        }),
      {
        open: (input) =>
          Effect.sync(() => {
            reveals.push(input.reveal);
            return session(macHost.id, macIphone.id, "ios");
          }),
      },
    );
  });

  it.effect("opens a device id that exists only on another host", () =>
    run([], ({ opened, call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_open", { deviceId: "MAC-UDID" });
        const byLabel = yield* call("device_open", { platform: "ios", hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(text(result)).not.toContain("No device");
        expect(result.isError).toBe(false);
        expect(opened).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
        ]);
      }),
    ),
  );

  it.effect("binds the launcher to the id the device booted with", () => {
    const targets: Array<string> = [];
    return run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10", hostId: "mac-mini" });
          expect(result.isError).toBe(false);
          expect(targets).toEqual(["emulator-5554", "emulator-5554"]);
        }),
      {
        open: (input) =>
          Effect.succeed(session(input.hostId ?? "local", "emulator-5554", "android")),
        agentTarget: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return { agentDeviceId: target.deviceId, session: "thread-device", args: [] };
          }),
        agentLauncher: (target) =>
          Effect.sync(() => {
            targets.push(target.deviceId);
            return Option.some("/state/device/targets/thread-device/agent-device");
          }),
      },
    );
  });

  it.effect("says a device closed during device_open was closed, not that its host is down", () =>
    run(
      [],
      ({ call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "MAC-UDID" });
          expect(result.isError).toBe(true);
          expect(text(result)).toBe(
            "The device was closed while device_open was preparing it. Call device_open again only if you still need it.",
          );
        }),
      { agentLauncher: () => Effect.succeedNone },
    ),
  );

  it.effect("refuses a device id that exists on two hosts and names both", () =>
    run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "Pixel_10" });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("hostId local");
          expect(text(result)).toContain("hostId mac-mini");
          expect(text(result)).toBe(
            "Device Pixel_10 is on more than one host: 'This machine' (hostId local), 'Mac Mini' (hostId mac-mini). Pass hostId.",
          );
          expect(opened).toEqual([]);
        }),
      { locateDevice: () => Effect.fail(onTwoHosts) },
    ),
  );

  it.effect("keeps an explicit hostId and says which host has the device", () =>
    run(
      [],
      ({ opened, call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_open", { deviceId: "MAC-UDID", hostId: "local" });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("hostId mac-mini");
          expect(text(result)).toBe(
            "Device MAC-UDID is not on 'This machine' (hostId local). It is on 'Mac Mini' (hostId mac-mini); pass that hostId.",
          );
          expect(opened).toEqual([]);
        }),
      { locateDevice: () => Effect.fail(onTheMac) },
    ),
  );

  it.effect("says no host has a device id, naming the host it was asked on", () =>
    run([], ({ opened, call }) =>
      Effect.gen(function* () {
        const missing = (args: Record<string, unknown>) =>
          call("device_open", { deviceId: "Pixel_9", ...args }).pipe(Effect.map(text));
        expect(yield* missing({})).toBe(
          "No device Pixel_9 on any host. Call device_list for current ids.",
        );
        expect(yield* missing({ hostId: "mac-mini" })).toBe(
          "No device Pixel_9 on 'Mac Mini' (hostId mac-mini). Call device_list for current ids.",
        );
        expect(yield* missing({ hostId: "unknown-host" })).toBe(
          "No device host unknown-host. Known hosts: This machine (local), Mac Mini (mac-mini).",
        );
        expect(opened).toEqual([]);
      }),
    ),
  );

  it.effect("screenshots an open device by id on whichever host it is on", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
        const byLabel = yield* call("device_screenshot", { hostId: "MAC MINI" });
        expect(byLabel.isError).toBe(false);
        expect(byLabel.structuredContent).toMatchObject({ device: { hostId: "mac-mini" } });
      }),
    ),
  );

  it.effect("says why device_screenshot failed instead of a generic error", () =>
    run(
      [session("mac-mini", "MAC-UDID", "ios")],
      ({ call }) =>
        Effect.gen(function* () {
          const wrongHost = yield* call("device_screenshot", {
            deviceId: "MAC-UDID",
            hostId: "local",
          });
          expect(wrongHost.isError).toBe(true);
          expect(text(wrongHost)).toContain("It is on 'Mac Mini' (hostId mac-mini)");
          expect(text(wrongHost)).toBe(
            "Device MAC-UDID is not on 'This machine' (hostId local). It is on 'Mac Mini' (hostId mac-mini); pass that hostId.",
          );
        }),
      { locateSession: () => Effect.fail(onTheMac) },
    ),
  );

  it.effect("names a device_screenshot argument the tool does not declare", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", {
          deviceId: "MAC-UDID",
          includeImage: false,
        });
        expect(result.isError).toBe(true);
        expect(text(result)).toContain('Unknown argument "includeImage"');
      }),
    ),
  );

  it.effect("tells an agent to open a device id before screenshotting it", () =>
    run([], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", { deviceId: "MAC-UDID" });
        expect(result.isError).toBe(true);
        expect(text(result)).toBe(
          "Device MAC-UDID is not open in this thread. Call device_open first.",
        );
      }),
    ),
  );

  it.effect("tells an agent with no open device to call device_open before a screenshot", () =>
    run([], ({ call }) =>
      Effect.gen(function* () {
        const result = yield* call("device_screenshot", {});
        expect(result.isError).toBe(true);
        expect(text(result)).toBe("No device is open in this thread. Call device_open first.");
        expect(result.structuredContent).toMatchObject({
          error: { _tag: "DeviceToolUnavailableError" },
        });
      }),
    ),
  );

  it.effect("refuses to close an id open on two hosts instead of closing both", () =>
    run(
      [session("local", "Pixel_10", "android"), session("mac-mini", "Pixel_10", "android")],
      ({ closed, call }) =>
        Effect.gen(function* () {
          const result = yield* call("device_close", { deviceId: "Pixel_10" });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("hostId mac-mini");
          expect(text(result)).toBe(
            "Device Pixel_10 is on more than one host: 'This machine' (hostId local), 'Mac Mini' (hostId mac-mini). Pass hostId.",
          );
          expect(closed).toEqual([]);
        }),
      { locateSession: () => Effect.fail(onTwoHosts) },
    ),
  );

  it.effect("closes an open device on its host and treats an unopened one as closed", () =>
    run([session("mac-mini", "MAC-UDID", "ios")], ({ closed, call }) =>
      Effect.gen(function* () {
        expect((yield* call("device_close", { deviceId: "MAC-UDID" })).isError).toBe(false);
        expect((yield* call("device_close", { deviceId: "Pixel_9" })).isError).toBe(false);
        expect((yield* call("device_close", { hostId: "MAC MINI" })).isError).toBe(false);
        const unknown = yield* call("device_close", { hostId: "unknown-host" });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("No device host unknown-host.");
        expect(closed).toEqual([
          { hostId: "mac-mini", deviceId: "MAC-UDID" },
          { hostId: undefined, deviceId: "Pixel_9" },
          { hostId: "mac-mini", deviceId: undefined },
        ]);
      }),
    ),
  );
});

describe("structured server-side mobile debugging MCP tools", () => {
  it.effect(
    "runs device_inspect (snapshot/logs/apps), device_act with takeover lock, and device_record",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let controlMode: "ai" | "user" = "ai";
          const recordedCommands: Array<ReadonlyArray<string>> = [];
          const details: Array<string | undefined> = [];
          const dispatched: string[] = [];
          const snapshots: Array<number | undefined> = [];
          const reportedActivities: Array<{
            readonly aiActive: boolean;
            readonly lastAction?: string | undefined;
            readonly lastTouch?: { readonly x: number; readonly y: number } | undefined;
          }> = [];
          const customMock = Layer.mock(DeviceService.DeviceService)({
            state: Effect.succeed(state),
            list: Effect.succeed(state),
            agentReadinessIfSupported: () => Effect.succeed(readiness),
            sessionsForThread: (id) => Effect.succeed(id === threadId ? [openSession] : []),
            locateSession: (input) =>
              Effect.succeed(
                input.threadId === threadId && input.deviceId === openSession.deviceId
                  ? Option.some(openSession)
                  : Option.none(),
              ),
            detail: (_target, scope) => {
              details.push(scope);
              return Effect.succeed({
                hostId: "local",
                deviceId: DeviceId.make("UDID-1"),
                settings: { appearance: "dark" as const },
                foregroundApp: { id: "com.example.demo", name: "Demo" },
                readAt: "2026-12-17T00:00:00.000Z",
              });
            },
            dispatchAction: (input) =>
              Effect.sync(() => {
                dispatched.push(input.type);
              }),
            recordAgentSnapshot: (input) =>
              Effect.sync(() => {
                snapshots.push(input.expectedGeneration);
                return input.expectedGeneration ?? 0;
              }),
            appendAudit: () => Effect.void,
            getControlState: (input) =>
              Effect.succeed({
                hostId: input.hostId,
                deviceId: input.deviceId,
                owner: "unclaimed" as const,
                generation: 0,
                updatedAt: "2026-12-17T00:00:00.000Z",
              }),
            getPrivilegedConfig: Effect.succeed({
              allowRemoteDevicePrivilegedControl: false,
              preferredDeviceLocale: null,
            }),
            logs: (input) =>
              Effect.succeed({
                hostId: "local",
                deviceId: input.deviceId,
                platform: input.platform,
                entries: [
                  {
                    timestamp: "12-17 18:00:00.000",
                    level: "I",
                    tag: "GmsCore",
                    message: "background ping",
                  },
                  {
                    timestamp: "12-17 18:00:00.000",
                    level: "D",
                    tag: "DemoApp",
                    message: "debug trace",
                  },
                  {
                    timestamp: "12-17 18:00:00.001",
                    level: "E",
                    tag: "DemoApp",
                    message: "NullPointerException",
                  },
                ],
                raw: "12-17 18:00:00.001 E/DemoApp: NullPointerException",
                readAt: "2026-12-17T00:00:00.000Z",
              }),
            getSessionControlMode: () => Effect.succeed(controlMode),
            assertAgentControl: (input) =>
              controlMode === "user"
                ? Effect.fail(
                    new DeviceControlInterruptedError({
                      hostId: input.hostId,
                      deviceId: input.deviceId,
                      reason: "humanControl",
                    }),
                  )
                : Effect.succeed(1),
            reportAgentActivity: (input) => {
              reportedActivities.push({
                aiActive: input.aiActive,
                lastAction: input.lastAction,
                lastTouch: input.lastTouch,
              });
              return Effect.succeed({
                threadId: input.threadId,
                hostId: input.hostId,
                deviceId: input.deviceId,
                controlMode,
                aiActive: input.aiActive,
                ...(input.lastAction ? { lastAction: input.lastAction } : {}),
                ...(input.lastTouch ? { lastTouch: input.lastTouch } : {}),
                updatedAt: "2026-12-17T00:00:00.000Z",
              });
            },
            runAgentDeviceCommand: (input) => {
              recordedCommands.push(input.args);
              if (input.args[0] === "snapshot") {
                return Effect.succeed({ code: 0, stdout: "@e1 Button 'Login'\n", stderr: "" });
              }
              if (input.args[0] === "apps") {
                return Effect.succeed({
                  code: 0,
                  stdout: "com.example.demo\ncom.apple.Preferences\n",
                  stderr: "",
                });
              }
              if (
                (input.args[0] === "press" || input.args[0] === "click") &&
                input.args[1] === "@missing"
              ) {
                return Effect.succeed({
                  code: 1,
                  stdout: "",
                  stderr: "Element @missing not found in accessibility tree",
                });
              }
              if (input.args[0] === "press" && input.args[1] === "50") {
                return Effect.succeed({
                  code: 0,
                  stdout:
                    "Tapped (50, 90)\nsettled after 150ms: +1 -2 (~3 unchanged)\n- @e1~s23 [button]\n+ @e5~s23 [group] 语言\n= @e3~s23 [text] 系统",
                  stderr: "",
                });
              }
              if (input.args[0] === "press" && input.args[1] === "@e5~s23") {
                return Effect.succeed({
                  code: 0,
                  stdout: "Tapped @e5 (30, 80)\nnot settled after 900ms: +0 -0 (~3 unchanged)",
                  stderr: "",
                });
              }
              if (input.args[0] === "press" && input.args.includes("--settle")) {
                return Effect.succeed({
                  code: 1,
                  stdout: "",
                  stderr: "Command failed: page not settled after 10252ms",
                });
              }
              if (input.args[0] === "press" && input.args[1] === "@e1~s2") {
                return Effect.succeed({
                  code: 0,
                  stdout: "Tapped @e1 (22.5, 130)\n",
                  stderr: "",
                });
              }
              if (input.args[0] === "longpress" && input.args[1] === "@e4~s23") {
                return Effect.succeed({
                  code: 0,
                  stdout:
                    "Long pressed @e4 (80, 160)\r\nsettled after 320ms: +0 -0 (~8 unchanged)\r\nunchanged interactive (1):\r\n= @e4~s24 [button] 系统",
                  stderr: "",
                });
              }
              if (input.args[0] === "longpress" && input.args[1] === "@e4~s24") {
                return Effect.succeed({
                  code: 0,
                  stdout: "Long pressed @e4~s23 (80, 160)",
                  stderr: "",
                });
              }
              return Effect.succeed({ code: 0, stdout: "ok", stderr: "" });
            },
            action: (input) =>
              Effect.succeed({
                hostId: "local",
                deviceId: input.deviceId,
                settings: { appearance: "dark" as const },
                foregroundApp: { id: "com.example.demo" },
                readAt: "2026-12-17T00:00:00.000Z",
              }),
            screenshot: () => Effect.succeed({ device, png }),
          });

          const layer = McpHttpServer.layerDeviceToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provideMerge(customMock),
            Layer.provide(layerProjectsMock),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-structured-test-" }),
            ),
            Layer.provide(NodeServices.layer),
          );

          return yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const call = (name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    invocation(["device"]),
                  ),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            const shot = yield* call("device_screenshot", {});
            expect(shot.isError).toBe(false);
            const shotMeta = shot.structuredContent as {
              screenshot?: { filePath?: string; width?: number; height?: number };
            };
            expect(shotMeta.screenshot?.width).toBe(1206);
            expect(shotMeta.screenshot?.filePath).toMatch(/\.png$/u);
            expect(shot.content.some((part) => part.type === "image")).toBe(true);

            const snap = yield* call("device_inspect", {
              mode: "snapshot",
              includeScreenshot: true,
            });
            expect(snap.isError).toBe(false);
            expect(snap.content.map((item) => item.type)).toEqual(["text", "image"]);
            expect(snap.structuredContent).not.toHaveProperty("screenshot.data");
            const [text, image] = snap.content;
            expect(text?.type === "text" ? text.text : "").not.toContain(
              Buffer.from(png).toString("base64"),
            );
            expect(image?.type === "image" ? image.data : null).toEqual(new Uint8Array(png));
            expect.soft(details).toEqual(["foregroundApp"]);
            expect(snap.structuredContent).toMatchObject({
              mode: "snapshot",
              snapshot: "@e1 Button 'Login'",
              foregroundApp: { id: "com.example.demo" },
              screenshot: { mimeType: "image/png", width: 1206, height: 2622 },
            });
            expect(
              (snap.structuredContent as { screenshot?: { filePath?: string } }).screenshot
                ?.filePath,
            ).toMatch(/\.png$/u);

            const logs = yield* call("device_inspect", {
              mode: "logs",
              filter: "DemoApp",
              level: "W",
            });
            expect(logs.isError).toBe(false);
            expect(logs.structuredContent).toMatchObject({
              mode: "logs",
              logs: [{ tag: "DemoApp", level: "E" }],
            });
            // Duplicate logsRaw is omitted by default unless raw: true is explicitly requested
            expect((logs.structuredContent as { logsRaw?: string }).logsRaw).toBeUndefined();

            const rawLogs = yield* call("device_inspect", {
              mode: "logs",
              raw: true,
              hideSystemNoise: false,
            });
            expect(rawLogs.isError).toBe(false);
            expect(
              (rawLogs.structuredContent as { logs?: ReadonlyArray<unknown>; logsRaw?: string })
                .logs,
            ).toHaveLength(3);
            expect((rawLogs.structuredContent as { logsRaw?: string }).logsRaw).toContain(
              "NullPointerException",
            );

            const apps = yield* call("device_inspect", { mode: "apps" });
            expect(apps.isError).toBe(false);
            expect(apps.structuredContent).toMatchObject({
              mode: "apps",
              apps: ["com.example.demo", "com.apple.Preferences"],
            });

            // Tap with coordinates defaults to settle: false (no --settle flag) so animated pages never stall
            const tap = yield* call("device_act", { action: "tap", x: 120, y: 340 });
            expect(tap.isError).toBe(false);
            expect(tap.structuredContent).toMatchObject({ action: "tap", ok: true });
            expect(recordedCommands.at(-1)).toEqual(["press", "120", "340"]);
            expect(
              reportedActivities.some((a) => a.lastTouch?.x === 120 && a.lastTouch?.y === 340),
            ).toBe(true);

            const priorCommands = recordedCommands.length;
            const refTap = yield* call("device_act", { action: "tap", ref: "@e1~s2", x: 1, y: 2 });
            expect(refTap.isError).toBe(false);
            expect(recordedCommands.slice(priorCommands)).toEqual([["press", "@e1~s2"]]);
            expect.soft(reportedActivities.at(-1)?.lastTouch).toMatchObject({ x: 22.5, y: 130 });
            expect.soft(reportedActivities.at(-2)?.lastTouch).toBeUndefined();

            const previousSnapshots = snapshots.length;
            const changed = yield* call("device_act", {
              action: "tap",
              x: 50,
              y: 90,
              settle: true,
            });
            expect.soft(changed.structuredContent).toMatchObject({
              ok: true,
              settled: true,
              changed: true,
              refHint: expect.stringContaining("~s"),
            });
            expect.soft(snapshots.slice(previousSnapshots)).toEqual([1]);
            const unchanged = yield* call("device_act", {
              action: "tap",
              ref: "@e5~s23",
              settle: true,
            });
            expect.soft(recordedCommands.at(-1)).toEqual(["press", "@e5~s23", "--settle"]);
            expect.soft(unchanged.structuredContent).toMatchObject({
              ok: true,
              settled: false,
              changed: false,
            });
            expect.soft(snapshots.slice(previousSnapshots)).toEqual([1]);

            const held = yield* call("device_act", {
              action: "long_press",
              ref: "@e4~s23",
              settle: true,
            });
            expect
              .soft(recordedCommands.at(-1))
              .toEqual(["longpress", "@e4~s23", "600", "--settle"]);
            expect.soft(held.structuredContent).toMatchObject({ settled: true, changed: false });
            expect
              .soft(reportedActivities.at(-1)?.lastTouch)
              .toMatchObject({ gesture: "long_press", x: 80, y: 160, durationMs: 600 });
            yield* call("device_act", {
              action: "long_press",
              ref: "@e4~s23",
              durationMs: 875,
            });
            expect(recordedCommands.at(-1)).toEqual(["longpress", "@e4~s23", "875"]);
            expect.soft(reportedActivities.at(-1)?.lastTouch).toMatchObject({
              gesture: "long_press",
              x: 80,
              y: 160,
              durationMs: 875,
            });
            const unknown = yield* call("device_act", {
              action: "long_press",
              ref: "@e4~s24",
              settle: true,
            });
            expect.soft(unknown.structuredContent).not.toHaveProperty("settled");
            expect.soft(unknown.structuredContent).not.toHaveProperty("changed");
            expect.soft(reportedActivities.at(-1)?.lastTouch).toBeUndefined();

            const swipe = yield* call("device_act", {
              action: "swipe",
              x: 20.4,
              y: 448.9,
              endX: 320,
              endY: 30.6,
              durationMs: 440,
            });
            expect(swipe.isError).toBe(false);
            expect
              .soft(recordedCommands.at(-1))
              .toEqual(["gesture", "pan", "20", "449", "300", "-418", "440"]);
            expect.soft(reportedActivities.at(-2)?.lastTouch).toBeUndefined();
            expect.soft(reportedActivities.at(-1)?.lastTouch).toMatchObject({
              x: 20,
              y: 449,
              endX: 320,
              endY: 31,
              durationMs: 440,
              gesture: "swipe",
            });
            yield* call("device_act", { action: "swipe", x: 0, y: 0, endX: 10, endY: 20 });
            expect(recordedCommands.at(-1)).toEqual(["swipe", "0", "0", "10", "20"]);
            expect.soft(reportedActivities.at(-2)?.lastTouch).toBeUndefined();
            expect.soft(reportedActivities.at(-1)?.lastTouch).toMatchObject({
              x: 0,
              y: 0,
              endX: 10,
              endY: 20,
              gesture: "swipe",
            });

            const launchUrl = yield* call("device_act", {
              action: "open_url",
              url: "https://example.test/",
            });
            expect(launchUrl.isError).toBe(false);
            expect.soft(dispatched).toEqual(["openUrl"]);
            const longPress = yield* call("device_act", {
              action: "long_press",
              x: 30,
              y: 70,
              durationMs: 850,
            });
            expect.soft(longPress.isError).toBe(false);
            expect.soft(recordedCommands.at(-1)).toEqual(["longpress", "30", "70", "850"]);
            expect.soft(reportedActivities.at(-2)?.lastTouch).toBeUndefined();
            expect.soft(reportedActivities.at(-1)?.lastTouch).toMatchObject({
              x: 30,
              y: 70,
              gesture: "long_press",
              durationMs: 850,
            });

            // Explicit settle: true degrades gracefully on continuously animated pages instead of hard-failing
            const animatedTap = yield* call("device_act", {
              action: "tap",
              x: 120,
              y: 340,
              settle: true,
            });
            expect(animatedTap.isError).toBe(false);
            expect(animatedTap.structuredContent).toMatchObject({
              action: "tap",
              ok: true,
              settled: false,
            });

            // Non-zero agent-device command exit MUST fail with isError: true so AI detects it
            const failedTap = yield* call("device_act", { action: "tap", ref: "@missing" });
            expect(failedTap.isError).toBe(true);
            expect(JSON.stringify(failedTap)).toContain("Element @missing not found");

            // Mutual-exclusion lock: user takeover blocks AI device_act
            controlMode = "user";
            const blocked = yield* call("device_act", { action: "tap", ref: "@e1" });
            expect(blocked.isError).toBe(true);
            expect((blocked.content[0] as { text?: string })?.text ?? "").toContain(
              "A human controls this device",
            );

            // device_status reports ownership and capability flags cleanly
            const statusRes = yield* call("device_status", {});
            expect(statusRes.isError).toBe(false);
            expect(statusRes.structuredContent).toMatchObject({
              control: { owner: "unclaimed", ownedByCaller: false },
              capabilities: { isLocalHost: true, privilegedControlAllowed: true },
            });

            // Hand back to AI -> succeeds again
            controlMode = "ai";
            const rec = yield* call("device_record", {
              action: "start",
              outputPath: "/tmp/demo.mp4",
            });
            expect(rec.isError).toBe(false);
            expect(rec.structuredContent).toMatchObject({
              action: "start",
              recording: true,
              outputPath: "/tmp/demo.mp4",
            });
            expect(
              recordedCommands.some((args) => args[0] === "record" && args[1] === "start"),
            ).toBe(true);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "reuses an already-booted free emulator instead of booting a second AVD, and avoids hijacking another workspace's AI-occupied emulator",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const otherThreadId = ThreadId.make("thread-other-workspace");
          const openedIds: Array<string> = [];
          const stoppedDefault = {
            hostId: "local",
            id: "prismux_pixel",
            avdName: "prismux_pixel",
            platform: "android" as const,
            name: "prismux_pixel",
            version: "Android 15",
            booted: false,
            physical: false,
            isDefault: true,
            supportsRoot: true,
            hasPlayStore: false,
          };
          const bootedOther = {
            hostId: "local",
            id: "emulator-5554",
            avdName: "Prismux_Pixel_API35",
            platform: "android" as const,
            name: "Prismux_Pixel_API35",
            version: "Android 15",
            booted: true,
            physical: false,
            isDefault: false,
            supportsRoot: true,
            hasPlayStore: false,
          };
          let occupiedByOther = false;
          const currentState = () => ({
            ...state,
            hosts: [
              {
                ...state.hosts[0]!,
                platforms: [{ platform: "android" as const, available: true }],
              },
            ],
            devices: [stoppedDefault, bootedOther],
            controlStates: occupiedByOther
              ? [
                  {
                    hostId: "local",
                    deviceId: DeviceId.make("emulator-5554"),
                    owner: "agent" as const,
                    controllerThreadId: otherThreadId,
                    generation: 1,
                    updatedAt: "2026-12-18T00:00:00.000Z",
                  },
                ]
              : [],
            sessionActivities: occupiedByOther
              ? [
                  {
                    threadId: otherThreadId,
                    hostId: "local",
                    deviceId: DeviceId.make("emulator-5554"),
                    controlMode: "ai" as const,
                    aiActive: true,
                    owner: "agent" as const,
                    updatedAt: "2026-12-18T00:00:00.000Z",
                  },
                ]
              : [],
          });
          const mockDevices = Layer.mock(DeviceService.DeviceService)({
            state: Effect.sync(currentState),
            list: Effect.sync(currentState),
            agentReadinessIfSupported: () => Effect.succeed(readiness),
            open: (input) => {
              openedIds.push(input.deviceId ?? "");
              return Effect.succeed({
                threadId: input.threadId,
                hostId: input.hostId ?? "local",
                deviceId: input.deviceId ?? DeviceId.make("emulator-5554"),
                platform: "android" as const,
                openedAt: "2026-12-18T00:00:00.000Z",
              });
            },
            agentTarget: (input) =>
              Effect.succeed({
                agentDeviceId: input.deviceId,
                args: [],
                session: "s-reuse",
              }),
            agentLauncher: () => Effect.succeedSome("/bin/agent-device"),
          });
          const layer = McpHttpServer.layerDeviceToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provideMerge(mockDevices),
            Layer.provide(layerProjectsMock),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-device-reuse-test-" }),
            ),
            Layer.provide(NodeServices.layer),
          );
          return yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const callOpen = () =>
              server
                .callTool({ name: "device_open", arguments: {} })
                .pipe(
                  Effect.provideService(
                    McpInvocationContext.McpInvocationContext,
                    invocation(["device"]),
                  ),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            // Free booted emulator is reused instead of booting stopped default `prismux_pixel`.
            const first = yield* callOpen();
            expect(first.isError).toBe(false);
            expect(openedIds.at(-1)).toBe("emulator-5554");

            // When another workspace's AI actively occupies the booted emulator, pick the stopped AVD instead of hijacking.
            occupiedByOther = true;
            const second = yield* callOpen();
            expect(second.isError).toBe(false);
            expect(openedIds.at(-1)).toBe("prismux_pixel");
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
