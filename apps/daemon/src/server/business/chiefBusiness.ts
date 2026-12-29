import {
  CHIEF_PROVIDER_KINDS,
  DEFAULT_CHIEF_SECRETARY_NAME,
  DIAL_MODES,
  isAntigravityProvider,
  isAntigravityThirdPartyModel,
  isRetiredChiefProviderKind,
  normalizeChiefProviderKind,
  normalizeChiefReasoningEffort,
  normalizeChiefSecretaryName,
  type CallerScope,
  type ChiefAgentsMdResponse,
  type ChiefProviderKind,
  type DialMode,
} from "@prismux/protocol";
import { BusinessRouteError, assertOwnerChief, isPlainRecord } from "./errors.js";
import type { DaemonBusinessContext } from "./types.js";

function parseProvider(value: unknown): ChiefProviderKind {
  if (isRetiredChiefProviderKind(value)) {
    throw new BusinessRouteError(
      400,
      "INVALID_PROVIDER",
      `provider "${String(value)}" is retired and no longer supported. Expected a valid non-retired agent identifier (builtin: ${CHIEF_PROVIDER_KINDS.join(", ")}, or a configured ACP/custom provider ID).`,
    );
  }
  const normalized = normalizeChiefProviderKind(value);
  if (normalized !== null) {
    return normalized;
  }
  throw new BusinessRouteError(
    400,
    "INVALID_PROVIDER",
    `Invalid provider "${String(value)}". Expected a valid non-retired agent identifier (builtin: ${CHIEF_PROVIDER_KINDS.join(", ")}, or a configured ACP/custom provider ID).`,
  );
}

function parseReasoningEffort(value: unknown): string | undefined {
  const normalized = normalizeChiefReasoningEffort(value);
  if (normalized === null) {
    throw new BusinessRouteError(
      400,
      "INVALID_REASONING_EFFORT",
      "reasoningEffort must be a valid effort token or empty.",
    );
  }
  return normalized;
}

function parseSecretaryName(value: unknown): string | undefined {
  const normalized = normalizeChiefSecretaryName(value);
  if (normalized === null) {
    throw new BusinessRouteError(
      400,
      "INVALID_SECRETARY_NAME",
      "secretaryName must be a string up to 32 characters.",
    );
  }
  return normalized;
}

function parseDialMode(value: unknown): DialMode {
  if (typeof value === "string" && (DIAL_MODES as readonly string[]).includes(value)) {
    return value as DialMode;
  }
  throw new BusinessRouteError(
    400,
    "INVALID_DIAL_MODE",
    `dialMode must be one of: ${DIAL_MODES.join(", ")}.`,
  );
}

async function parseQqGroupFallbackAsync(
  ctx: DaemonBusinessContext,
  rawBody: Record<string, unknown>,
): Promise<{
  qqGroupFallbackProvider: ChiefProviderKind | null | undefined;
  qqGroupFallbackModel: string | null | undefined;
}> {
  let qqGroupFallbackProvider: ChiefProviderKind | null | undefined;
  if ("qqGroupFallbackProvider" in rawBody) {
    const rawFallback = rawBody["qqGroupFallbackProvider"];
    if (rawFallback === null || (typeof rawFallback === "string" && rawFallback.trim() === "")) {
      qqGroupFallbackProvider = null;
    } else {
      const parsedFallback = parseProvider(rawFallback);
      if (isAntigravityProvider(parsedFallback)) {
        throw new BusinessRouteError(
          403,
          "AGY_MULTI_USER_FORBIDDEN",
          "QQ 授权群聊独立回退引擎禁止设置为个人版 Antigravity（AGY），请选择 DSH / GEMINI_API_KEY / API-Key 等合规引擎。",
        );
      }
      if (ctx.policyGuard) {
        const decision = await ctx.policyGuard.evaluateDispatchAsync({
          callerKind: "secretary_qq",
          callerScope: "qq_group:config",
          targetProvider: parsedFallback,
          ownerVerified: false,
        });
        if (!decision.allowed) {
          throw new BusinessRouteError(
            403,
            decision.reasonCode ?? "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED",
            decision.reason,
          );
        }
      }
      qqGroupFallbackProvider = parsedFallback;
    }
  }
  const qqGroupFallbackModel: string | null | undefined =
    "qqGroupFallbackModel" in rawBody
      ? typeof rawBody["qqGroupFallbackModel"] === "string" &&
        rawBody["qqGroupFallbackModel"].trim().length > 0
        ? rawBody["qqGroupFallbackModel"].trim()
        : null
      : undefined;
  return { qqGroupFallbackProvider, qqGroupFallbackModel };
}

export function getChiefStatus(
  ctx: DaemonBusinessContext,
  trustedCallerScope: CallerScope,
): Record<string, unknown> {
  assertOwnerChief(trustedCallerScope, "/v1/chief");
  if (!ctx.chiefManager) {
    throw new BusinessRouteError(
      503,
      "CHIEF_UNAVAILABLE",
      "ChiefThreadManager is not initialized.",
    );
  }
  const slot = ctx.chiefManager.getSlot();
  const dialMode = ctx.chiefManager.getDialMode();
  return {
    ok: true,
    enabled: slot.enabled !== false,
    slot: {
      ...slot,
      enabled: slot.enabled !== false,
      provider: slot.activeProvider,
      secretaryName: slot.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME,
      ...(slot.avatarRevision !== undefined ? { avatarRevision: slot.avatarRevision } : {}),
      agentsMdPath: slot.agentsMdPath,
      ...(slot.reasoningEffort !== undefined ? { defaultEffort: slot.reasoningEffort } : {}),
    },
    secretaryName: slot.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME,
    avatarRevision: slot.avatarRevision ?? null,
    agentsMdPath: slot.agentsMdPath,
    dialMode,
    availableProviders: (CHIEF_PROVIDER_KINDS as readonly string[]).includes(slot.activeProvider)
      ? [...CHIEF_PROVIDER_KINDS]
      : [...CHIEF_PROVIDER_KINDS, slot.activeProvider],
    availableDialModes: [...DIAL_MODES],
    t3Connected: (ctx.coreRpcClient ?? ctx.t3RpcClient)?.isConnected() ?? false,
  };
}

export async function switchChief(
  ctx: DaemonBusinessContext,
  rawBody: unknown,
  trustedCallerScope: CallerScope,
): Promise<Record<string, unknown>> {
  assertOwnerChief(trustedCallerScope, "/v1/chief/switch");
  if (!ctx.chiefManager) {
    throw new BusinessRouteError(
      503,
      "CHIEF_UNAVAILABLE",
      "ChiefThreadManager is not initialized.",
    );
  }
  if (!isPlainRecord(rawBody)) {
    throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
  }

  const provider = parseProvider(rawBody["provider"]);
  const model =
    typeof rawBody["model"] === "string" && rawBody["model"].trim().length > 0
      ? rawBody["model"].trim()
      : undefined;
  const dialMode =
    rawBody["dialMode"] !== undefined ? parseDialMode(rawBody["dialMode"]) : undefined;
  const reasoningEffort = parseReasoningEffort(
    rawBody["reasoningEffort"] !== undefined
      ? rawBody["reasoningEffort"]
      : rawBody["defaultEffort"],
  );
  const secretaryName = parseSecretaryName(rawBody["secretaryName"]);
  const { qqGroupFallbackProvider, qqGroupFallbackModel } = await parseQqGroupFallbackAsync(
    ctx,
    rawBody,
  );

  if (isAntigravityProvider(provider) && isAntigravityThirdPartyModel(model)) {
    const waiver = ctx.policyGuard?.getWaiver();
    if (!(waiver?.signed && waiver.allowAntigravityAsControlledAgent)) {
      throw new BusinessRouteError(
        403,
        "AGY_THIRD_PARTY_MODEL_LOCKED",
        `Antigravity 内置第三方模型（${model}）按 2026-12-01 条款限指定合作编辑器调用，默认不开放。请改用 Gemini 系列模型（免签直通），或在「设置 → 智能体配置 → 个人订阅风险免责」签署并开启高风险解锁。`,
      );
    }
  }

  const switchOptions = {
    ...(secretaryName !== undefined ? { secretaryName } : {}),
    ...(dialMode !== undefined ? { dialMode } : {}),
    ...(qqGroupFallbackProvider !== undefined ? { qqGroupFallbackProvider } : {}),
    ...(qqGroupFallbackModel !== undefined ? { qqGroupFallbackModel } : {}),
  };
  const slot = await ctx.chiefManager.switchProvider(
    provider,
    model,
    reasoningEffort,
    Object.keys(switchOptions).length > 0 ? switchOptions : undefined,
  );
  const effectiveDialMode = ctx.chiefManager.getDialMode();
  if (ctx.handoffEngine) {
    ctx.handoffEngine.setDialMode(slot.threadId, effectiveDialMode);
  }

  return {
    ok: true,
    enabled: slot.enabled !== false,
    slot: {
      ...slot,
      enabled: slot.enabled !== false,
      provider: slot.activeProvider,
      secretaryName: slot.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME,
      ...(slot.avatarRevision !== undefined ? { avatarRevision: slot.avatarRevision } : {}),
      agentsMdPath: slot.agentsMdPath,
      ...(slot.reasoningEffort !== undefined ? { defaultEffort: slot.reasoningEffort } : {}),
    },
    secretaryName: slot.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME,
    avatarRevision: slot.avatarRevision ?? null,
    agentsMdPath: slot.agentsMdPath,
    dialMode: effectiveDialMode,
  };
}

export async function updateChiefProfile(
  ctx: DaemonBusinessContext,
  rawBody: unknown,
  trustedCallerScope: CallerScope,
): Promise<Record<string, unknown>> {
  assertOwnerChief(trustedCallerScope, "/v1/chief/profile");
  if (!ctx.chiefManager) {
    throw new BusinessRouteError(
      503,
      "CHIEF_UNAVAILABLE",
      "ChiefThreadManager is not initialized.",
    );
  }
  if (!isPlainRecord(rawBody)) {
    throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
  }
  const secretaryName = parseSecretaryName(rawBody["secretaryName"]);
  const { qqGroupFallbackProvider, qqGroupFallbackModel } = await parseQqGroupFallbackAsync(
    ctx,
    rawBody,
  );
  const slot = ctx.chiefManager.updateProfile({
    ...(secretaryName !== undefined ? { secretaryName } : {}),
    ...(qqGroupFallbackProvider !== undefined ? { qqGroupFallbackProvider } : {}),
    ...(qqGroupFallbackModel !== undefined ? { qqGroupFallbackModel } : {}),
  });
  return {
    ok: true,
    enabled: slot.enabled !== false,
    slot: {
      ...slot,
      enabled: slot.enabled !== false,
      provider: slot.activeProvider,
      secretaryName: slot.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME,
      ...(slot.avatarRevision !== undefined ? { avatarRevision: slot.avatarRevision } : {}),
      agentsMdPath: slot.agentsMdPath,
      ...(slot.reasoningEffort !== undefined ? { defaultEffort: slot.reasoningEffort } : {}),
    },
    secretaryName: slot.secretaryName ?? DEFAULT_CHIEF_SECRETARY_NAME,
    avatarRevision: slot.avatarRevision ?? null,
    agentsMdPath: slot.agentsMdPath,
    dialMode: ctx.chiefManager.getDialMode(),
  };
}

export function getChiefAgentsMd(
  ctx: DaemonBusinessContext,
  trustedCallerScope: CallerScope,
): ChiefAgentsMdResponse {
  assertOwnerChief(trustedCallerScope, "/v1/chief/agents-md");
  if (!ctx.chiefManager) {
    throw new BusinessRouteError(
      503,
      "CHIEF_UNAVAILABLE",
      "ChiefThreadManager is not initialized.",
    );
  }
  return ctx.chiefManager.getAgentsMd();
}

export function saveChiefAgentsMd(
  ctx: DaemonBusinessContext,
  rawBody: unknown,
  trustedCallerScope: CallerScope,
): ChiefAgentsMdResponse {
  assertOwnerChief(trustedCallerScope, "/v1/chief/agents-md");
  if (!ctx.chiefManager) {
    throw new BusinessRouteError(
      503,
      "CHIEF_UNAVAILABLE",
      "ChiefThreadManager is not initialized.",
    );
  }
  if (!isPlainRecord(rawBody)) {
    throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
  }
  const reset = rawBody["reset"] === true;
  const content = typeof rawBody["content"] === "string" ? rawBody["content"] : undefined;
  if (!reset && content === undefined) {
    throw new BusinessRouteError(
      400,
      "INVALID_PARAMS",
      "Request body must include string 'content' or 'reset: true'.",
    );
  }
  return ctx.chiefManager.saveAgentsMd({
    ...(content !== undefined ? { content } : {}),
    ...(reset ? { reset: true } : {}),
  });
}
