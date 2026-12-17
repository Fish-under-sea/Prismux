import {
  OrchestratorMcpFailure,
  DeviceToolActInput,
  DeviceToolActResult,
  DeviceToolCloseInput,
  DeviceToolError,
  DeviceToolInspectInput,
  DeviceToolInspectResult,
  DeviceToolListResult,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  DeviceToolRecordInput,
  DeviceToolRecordResult,
  DeviceToolScreenshotResult,
  DeviceToolTargetInput,
} from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../../config.ts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DeviceService.DeviceService,
];

const DeviceToolFailure = Schema.Union([DeviceToolError, OrchestratorMcpFailure]);

const DeviceListTool = Tool.make("device_list", {
  description:
    "List iOS Simulators and Android Emulators on every device host, what each host can run, and what is open in this thread's Device panel. Call before `device_open` when you do not know a device id.",
  // An empty struct serializes as `anyOf [object, array]`, which some
  // providers reject and then drop every tool on the server with it.
  parameters: Schema.Struct({
    hostId: Schema.optional(
      Schema.String.annotate({ description: "Limit to one device host. Defaults to all hosts." }),
    ),
  }),
  success: DeviceToolListResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List devices")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

const DeviceOpenTool = Tool.make("device_open", {
  description:
    "Open a simulator or emulator for this thread. Pass `deviceId` and `hostId` from `device_list` (or omit `deviceId` to pick/auto-boot the first available device). Boots it if needed, reveals it in the user's right-sidebar Device panel (`reveal` defaults to true), and enables structured debugging with `device_inspect`, `device_act`, `device_screenshot`, and `device_record`.",
  parameters: DeviceToolOpenInput,
  success: DeviceToolOpenResult,
  failure: DeviceToolFailure,
  dependencies: [
    ...dependencies,
    FileSystem.FileSystem,
    Path.Path,
    ServerConfig.ServerConfig,
    // The thread's project can name the Expo project a cloud device runs under.
    ProjectService.ProjectService,
  ],
})
  .annotate(Tool.Title, "Open device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

const DeviceInspectTool = Tool.make("device_inspect", {
  description:
    "Inspect an open mobile simulator/emulator directly via MCP (no shell required): `snapshot` returns the interactive accessibility tree with `@eN` refs and current app metadata, `logs` streams Android logcat / iOS simulator logs, and `apps` lists installed apps.",
  parameters: DeviceToolInspectInput,
  success: DeviceToolInspectResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Inspect device")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

const DeviceActTool = Tool.make("device_act", {
  description:
    "Perform structured UI and app actions on an open simulator/emulator directly via MCP (no shell required): `launch_app`, `terminate_app`, `open_url`, `tap` (by `@eN` ref or x/y), `type`, `swipe`, `press_key`, `alert`, or `appearance`. Respects user takeover control locks.",
  parameters: DeviceToolActInput,
  success: DeviceToolActResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Act on device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

const DeviceRecordTool = Tool.make("device_record", {
  description: "Start or stop screen recording on an open simulator/emulator (`start` / `stop`).",
  parameters: DeviceToolRecordInput,
  success: DeviceToolRecordResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Record device screen")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

export const DeviceScreenshotTool = Tool.make("device_screenshot", {
  description:
    "Get a PNG of an open device's screen. Pair with `device_inspect` and `device_act` to debug apps interactively.",
  parameters: DeviceToolTargetInput,
  success: DeviceToolScreenshotResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Screenshot device")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

const DeviceCloseTool = Tool.make("device_close", {
  description:
    "Remove a device from this thread's Device panel. `shutdown=true` also turns it off.",
  parameters: DeviceToolCloseInput,
  success: Schema.Record(Schema.String, Schema.Never),
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Close device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDevice);

export const DeviceStandardToolkit = Toolkit.make(
  DeviceListTool,
  DeviceOpenTool,
  DeviceInspectTool,
  DeviceActTool,
  DeviceRecordTool,
  DeviceCloseTool,
);

export const DeviceScreenshotToolkit = Toolkit.make(DeviceScreenshotTool);

export const DeviceToolkit = Toolkit.make(
  DeviceListTool,
  DeviceOpenTool,
  DeviceInspectTool,
  DeviceActTool,
  DeviceRecordTool,
  DeviceScreenshotTool,
  DeviceCloseTool,
);
