import {
  BrowserNavigationTarget,
  clampedPositiveInt,
  NonNegativeInt,
  OrchestratorMcpFailure,
  PreviewAutomationActInput,
  PreviewAutomationColorScheme,
  PreviewAutomationError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeResult,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
  PreviewListResult,
  PreviewViewportPresetId,
  PreviewViewportSize,
  ToolActivityIcon,
  TrimmedNonEmptyString,
} from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as FileSystem from "effect/FileSystem";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

const PreviewToolFailure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const presentationFields = { toolIcon: Schema.optional(ToolActivityIcon) };

const PreviewActionResult = Schema.Struct(presentationFields);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPreview) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutPreview) as T;

const PreviewSessionTool = safeBrowserTool(
  Tool.make("preview_session", {
    description:
      "Manage preview tabs. `action:'status'` reports state/tabs/profiles. `action:'open'` opens/reuses a tab (`url` or dev-server `target`, `open`, `reuseExistingTab`, `profileId`). `action:'navigate'` navigates (`url` or `target`, `readiness`, `timeoutMs`). `action:'list'` lists thread tabs (`cursor`, `limit`; only `runtime:'server'` can be automated). `action:'close'` closes `tabId`. `action:'resize'` sets viewport (`mode`: fill/freeform/preset, `width`, `height`, `preset`, `orientation`). `action:'appearance'` sets `colorScheme` (dark/light/system).",
    parameters: Schema.Struct({
      action: Schema.Literals([
        "status",
        "open",
        "navigate",
        "list",
        "close",
        "resize",
        "appearance",
      ]),
      ...PreviewAutomationTabTargetInput.fields,
      url: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
      target: Schema.optional(BrowserNavigationTarget),
      open: Schema.optional(Schema.Boolean),
      show: Schema.optional(Schema.Boolean),
      reuseExistingTab: Schema.optional(Schema.Boolean),
      profileId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
      readiness: Schema.optional(Schema.Literals(["load", "domContentLoaded", "none"])),
      cursor: Schema.optional(NonNegativeInt),
      limit: Schema.optional(clampedPositiveInt(50)),
      mode: Schema.optional(Schema.Literals(["fill", "freeform", "preset"])),
      preset: Schema.optional(PreviewViewportPresetId),
      width: Schema.optional(PreviewViewportSize.fields.width),
      height: Schema.optional(PreviewViewportSize.fields.height),
      orientation: Schema.optional(Schema.Literals(["portrait", "landscape"])),
      colorScheme: Schema.optional(PreviewAutomationColorScheme),
      timeoutMs: Schema.optional(
        Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThanOrEqualTo(60_000)),
      ),
    }),
    success: Schema.Union([
      PreviewAutomationStatus,
      Schema.Struct({
        ...PreviewListResult.fields,
        nextCursor: Schema.NullOr(NonNegativeInt),
      }),
      Schema.Struct({ ...PreviewAutomationResizeResult.fields, ...presentationFields }),
      Schema.Struct({ ...PreviewAutomationSetColorSchemeResult.fields, ...presentationFields }),
      Schema.Struct({}),
    ]),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, PreviewManager.PreviewManager],
  }).annotate(Tool.Title, "Manage browser preview session"),
);

/** Wrap non-objects: MCP requires object structuredContent, and Claude Code rejects invalid results entirely. */
export const PreviewEvaluateResult = Schema.Struct({
  ...presentationFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
});

// Not read-only: snapshot with save=true writes PNG to disk; evaluate can mutate page state.
export const PreviewInspectTool = safeBrowserTool(
  Tool.make("preview_inspect", {
    description:
      "检查浏览器标签。`snapshot` 默认读取当前视口，附图与文字对齐，大页面自动精简。返回 `viewport`（CSS 像素）、`screenshot`（内联 PNG 像素，宽度上限 1280px，超宽或高 DPR 时等比降采样）、`devicePixelRatio` 与 `screenshotScale`（`screenshot / viewport` 轴向比例）。`scope:'page'` 从整页读取，`compact:true` 适合连续操作，`compact:false` 保留更多上下文。`includeImage:true` 附图，`save:true` 保存完整分辨率 PNG 并返回 `screenshotPath` 与 `savedScreenshot`。`wait_for` 等待 locator、selector、text 或 urlIncludes。`evaluate` 在本人或无主标签执行 expression，支持 awaitPromise，返回值上限 64 KB。",
    parameters: Schema.Struct({
      action: Schema.Literals(["snapshot", "wait_for", "evaluate"]),
      ...PreviewAutomationTabTargetInput.fields,
      scope: Schema.optional(Schema.Literals(["viewport", "page"])),
      compact: Schema.optional(Schema.Boolean),
      includeImage: Schema.optional(Schema.Boolean),
      save: Schema.optional(Schema.Boolean),
      selector: Schema.optional(TrimmedNonEmptyString),
      locator: Schema.optional(TrimmedNonEmptyString),
      text: Schema.optional(TrimmedNonEmptyString),
      urlIncludes: Schema.optional(TrimmedNonEmptyString),
      expression: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64_000))),
      awaitPromise: Schema.optional(Schema.Boolean),
      timeoutMs: Schema.optional(
        Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThanOrEqualTo(60_000)),
      ),
    }),
    success: Schema.Union([
      PreviewAutomationSnapshot,
      PreviewAutomationSnapshotMetadata,
      PreviewEvaluateResult,
      PreviewActionResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser preview page"),
);

// 保留未知字段，交给每种动作的严格解码器拒绝，避免悄悄丢弃子步骤中的 tabId 等参数。
const PreviewBatchStep = Schema.StructWithRest(
  Schema.Struct({
    action: Schema.Literals(["click", "type", "press", "hover", "scroll", "select", "wait_for"]),
    ...Struct.pick(PreviewAutomationActInput.fields, [
      "locator",
      "selector",
      "x",
      "y",
      "button",
      "clickCount",
      "text",
      "clear",
      "values",
      "key",
      "modifiers",
      "deltaX",
      "deltaY",
    ]),
    urlIncludes: PreviewAutomationWaitForInput.fields.urlIncludes,
    timeoutMs: PreviewAutomationWaitForInput.fields.timeoutMs,
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const PreviewActionReceipt = Schema.Struct({
  completed: NonNegativeInt,
  selected: Schema.optional(PreviewAutomationSelectResult.fields.selected),
  snapshot: Schema.optional(
    Schema.Struct({
      ...Struct.omit(PreviewAutomationSnapshotMetadata.fields, ["fullScreenshot"]),
      accessibilityTree: Schema.optional(Schema.String),
      omitted: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  snapshotError: Schema.optional(Schema.String),
});

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "使用快照的 locator='aria-ref=<ref>'、CSS selector 或页面 CSS 像素坐标 x/y（0..viewport.width/height）。从 screenshot 取点时按 `x = imgX / screenshotScale.x`、`y = imgY / screenshotScale.y`（等价于 `imgX * viewport.width / screenshot.width`）换算；从 `save:true` 落盘的 `savedScreenshot` 取点时请按 `viewport / savedScreenshot` 换算。click(button,clickCount)、type(text,clear)、hover、select(values)、press(key,modifiers)、scroll(deltaX,deltaY) 可单步执行，也可搭配 wait_for 组成 action:'batch'。批量必传 tabId 和 2–8 个 steps，共用 timeoutMs（默认 15000），遇错即停，勿重放。drag(source,target)、upload(paths)、dialog(accept,promptText) 仅支持单步。加 snapshot:true 回读一次紧凑文本视口。",
    parameters: Schema.Struct({
      ...PreviewAutomationActInput.fields,
      action: Schema.Literals([
        "click",
        "type",
        "hover",
        "select",
        "drag",
        "upload",
        "press",
        "scroll",
        "dialog",
        "batch",
      ]),
      steps: Schema.optional(
        Schema.Array(PreviewBatchStep).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
      ),
      snapshot: Schema.optional(Schema.Boolean),
      accept: Schema.optional(Schema.Boolean),
      promptText: Schema.optional(Schema.String),
    }),
    success: Schema.Union([
      PreviewActionReceipt,
      Schema.Struct({ ...PreviewAutomationSelectResult.fields, ...presentationFields }),
      PreviewAutomationStatus,
      PreviewActionResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

const PreviewRecordTool = safeBrowserTool(
  Tool.make("preview_record", {
    description:
      "Record the chosen preview tab. `action:'start'` begins recording; `action:'stop'` stops and returns the local recording file path (max 50 MiB).",
    parameters: Schema.Struct({
      action: Schema.Literals(["start", "stop"]),
      ...PreviewAutomationTabTargetInput.fields,
    }),
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationRecordingStatus.fields, ...presentationFields }),
      Schema.Struct({ ...PreviewAutomationRecordingArtifact.fields, ...presentationFields }),
    ]),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, FileSystem.FileSystem, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Record browser preview"),
);

export const PreviewToolkit = Toolkit.make(
  PreviewSessionTool,
  PreviewInspectTool,
  PreviewActTool,
  PreviewRecordTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewSessionTool,
  PreviewActTool,
  PreviewRecordTool,
);

export const PreviewInspectToolkit = Toolkit.make(PreviewInspectTool);
