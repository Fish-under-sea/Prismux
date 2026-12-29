import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  BRAND,
  CANONICAL_PROVIDER_DISPLAY_NAMES,
  DISPATCH_CALLER_KINDS,
  DISPATCH_MODES,
  SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
  type ProtocolDispatchEnvelope as ProtocolEnvelope,
} from "./protocol.ts";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  isAntigravityThirdPartyModel,
  OrchestratorMcpFailure,
  OrchestratorMcpSubscriptionBlockedReasonCode,
  PrismuxDispatchEnvelopeSchema,
  PrismuxDispatchModeSchema,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type PrismuxDispatchEnvelope,
} from "./index.ts";

const isDispatchMode = Schema.is(PrismuxDispatchModeSchema);
const isBlockedReason = Schema.is(OrchestratorMcpSubscriptionBlockedReasonCode);

describe("协议与桌面契约兼容性", () => {
  const decode = Schema.decodeUnknownSync(PrismuxDispatchEnvelopeSchema);
  const task: ProtocolEnvelope = {
    taskId: "task",
    status: "queued",
    mode: "send",
    workspacePath: "/workspace",
    prompt: "检查类型",
    provider: "codex",
    modelId: "model",
    reasoningEffort: "low",
    callerKind: "swarm",
    replyChannel: { kind: "desktop", threadId: "main" },
    createdAt: "2026-12-29T00:00:00Z",
    requiresHumanConfirmation: false,
  };

  it("桌面接收协议中的全部调用者和派发模式，但拒绝未知模式", () => {
    const desktop: PrismuxDispatchEnvelope = task;
    for (const mode of DISPATCH_MODES) {
      for (const callerKind of DISPATCH_CALLER_KINDS) {
        const payload = { ...desktop, mode, callerKind };
        expect(decode(payload)).toEqual(payload);
      }
    }
    expect(isDispatchMode("unknown")).toBe(false);
  });

  it("保留旧版字符串渠道、空值、扩展调用者与自定义状态", () => {
    for (const replyChannel of ["desktop", { kind: "custom", label: "前台" }, null]) {
      const legacy = {
        ...task,
        callerKind: "extension",
        status: "paused",
        worktreePath: null,
        branchName: null,
        confirmationReason: null,
        memoryContextSummary: null,
        threadId: null,
        replyChannel,
      };
      expect(decode(legacy)).toEqual(legacy);
    }
  });

  it("MCP 仅暴露当前可用的订阅拦截原因，保留旧码的协议兼容性", () => {
    const reasonCode = "AGY_MULTI_USER_FORBIDDEN";
    const failure = new OrchestratorMcpFailure({
      code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
      reasonCode,
      message: "多人调用受限",
    });
    expect(isBlockedReason(failure.reasonCode)).toBe(true);
    expect(isBlockedReason("AGY_HUMAN_CONFIRMATION_REQUIRED")).toBe(false);
  });

  it("共享品牌与驱动显示名，保留默认模型占位符", () => {
    expect(DEFAULT_SERVER_SETTINGS.branchNamePrefix).toBe(BRAND.appSlug);
    expect(ANTIGRAVITY_DEFAULT_MODEL).toBe("antigravity-default");
    for (const [driver, label] of Object.entries(PROVIDER_DISPLAY_NAMES)) {
      if (driver === "acpRegistry") continue;
      expect(ProviderDriverKind.make(driver)).toBe(driver);
      expect(CANONICAL_PROVIDER_DISPLAY_NAMES).toHaveProperty(driver, label);
    }
  });

  it("跨层统一 AGY 第一方与第三方模型分类口径（兼容 vertex/、google: 与 Orchestrator 变体）", () => {
    expect(isAntigravityThirdPartyModel("gemini-2.5-pro")).toBe(false);
    expect(isAntigravityThirdPartyModel("google:gemini-2.5-pro")).toBe(false);
    expect(isAntigravityThirdPartyModel("vertex/gemini-2.5-flash")).toBe(false);
    expect(isAntigravityThirdPartyModel("Orchestrator (Neon)")).toBe(false);
    expect(isAntigravityThirdPartyModel("antigravity-default")).toBe(false);
    expect(isAntigravityThirdPartyModel("claude-sonnet-4-6")).toBe(true);
    expect(isAntigravityThirdPartyModel("gpt-6.3-astra")).toBe(true);
  });
});
