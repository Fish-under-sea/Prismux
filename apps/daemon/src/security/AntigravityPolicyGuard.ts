import {
  SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
  SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
  isAntigravityProvider,
  isAntigravityThirdPartyModel,
  parseQqGroupScope,
  resolveCanonicalProviderDisplayName,
  type AntigravityGuardDecision,
  type AntigravityGuardErrorCode,
  type AntigravityPolicyResponse,
  type DispatchCallerKind,
  type PrismuxProviderProbeSnapshot,
  type ProviderAuthMode,
  type SubscriptionOrchestrationBlockedPayload,
  type SubscriptionOrchestrationBlockedReasonCode,
  type SubscriptionWaiverResponse,
} from "@prismux/protocol";
import {
  AUTH_LABEL_AGY_OFFICIAL_CLI,
  AUTH_LABEL_API_CUSTOM,
  AUTH_LABEL_CODEX_CHATGPT_OAUTH,
  AUTH_LABEL_GOOGLE_PERSONAL_OAUTH,
  AUTH_LABEL_LOCAL_RUNTIME,
  AUTH_LABEL_SUBSCRIPTION_OAUTH,
  canonicalizeProbeProviderId,
  classifySubscriptionOAuthVendor,
  type PrismuxProviderProbeService,
} from "../system/PrismuxProviderProbeService.js";
import { SubscriptionWaiverStore } from "./AntigravityPolicyStore.js";

export type GuardProbeSnapshotOverride = Partial<
  Pick<
    PrismuxProviderProbeSnapshot,
    "providerId" | "authMode" | "authSource" | "authLabel" | "endpoint"
  >
>;

export interface AntigravityGuardEvaluationInput {
  callerKind: DispatchCallerKind;
  targetProvider: string;
  targetModelId?: string;
  explicitAntigravityRequested?: boolean;
  isStopHookCallback?: boolean;
  humanConfirmed?: boolean;
  /** Optional caller scope (e.g. `"owner_chief"` or `"qq_group:<gid>"`) for multi-user hard-lock checks. */
  callerScope?: string;
  /** When explicitly `false`, indicates an unverified/non-owner external caller (hard-blocked for personal AGY). */
  ownerVerified?: boolean;
  /**
   * Host-verified single-owner QQ group mode (`ownerVerified === true` and group responder allowlist
   * contains ONLY the owner with zero third-party QQs). Exempts personal subscriptions from multi-user
   * blocking because no third party can trigger the model.
   */
  singleOwnerGroupMode?: boolean;
  /** When `true`, indicates a public/external webhook trigger (hard-blocked for personal AGY). */
  isWebhook?: boolean;
  /** Optional explicit probe snapshot override for deterministic tests or pre-resolved auth state. */
  probeSnapshot?: GuardProbeSnapshotOverride | null;
}

export type SubscriptionGuardEvaluationInput = AntigravityGuardEvaluationInput;

export interface SubscriptionOrchestrationGuardOptions {
  store?: SubscriptionWaiverStore;
  probeService?: PrismuxProviderProbeService;
}

export class AntigravityGuardDeniedError extends Error {
  readonly statusCode: 403;
  readonly code: AntigravityGuardErrorCode;
  readonly reasonCode?: SubscriptionOrchestrationBlockedReasonCode;
  readonly providerId?: string;
  readonly authMode?: ProviderAuthMode;
  readonly authLabel?: string;
  readonly settingsRoute?: typeof SUBSCRIPTION_WAIVER_SETTINGS_ROUTE;
  readonly decision?: AntigravityGuardDecision;

  constructor(
    code: AntigravityGuardErrorCode,
    message: string,
    decision?: AntigravityGuardDecision,
  ) {
    super(message);
    this.name = "AntigravityGuardDeniedError";
    this.statusCode = 403;
    this.code = code;
    this.decision = decision;
    this.reasonCode = decision?.reasonCode;
    this.providerId = decision?.providerId;
    this.authMode = decision?.authMode;
    this.authLabel = decision?.authLabel;
    this.settingsRoute = decision?.settingsRoute;
  }

  toBlockedPayload(): SubscriptionOrchestrationBlockedPayload | null {
    if (
      this.code !== SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE ||
      !this.reasonCode ||
      !this.providerId
    ) {
      return null;
    }
    return {
      ok: false,
      code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
      reasonCode: this.reasonCode,
      providerId: this.providerId,
      authMode: "subscription_oauth",
      authLabel: this.authLabel ?? AUTH_LABEL_SUBSCRIPTION_OAUTH,
      settingsRoute: this.settingsRoute ?? SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
      message: this.message,
    };
  }
}

export class SubscriptionOrchestrationBlockedError extends AntigravityGuardDeniedError {
  constructor(message: string, decision: AntigravityGuardDecision) {
    super(SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE, message, decision);
    this.name = "SubscriptionOrchestrationBlockedError";
  }
}

const AGY_EXEMPT_SINGLE_USER_CALLERS: ReadonlySet<DispatchCallerKind> = new Set([
  "human_desktop",
  "agent_subtask",
  "swarm",
  "internal_script",
  "antigravity_commander",
  "cron",
  "overnight_factory",
]);

const REMOTE_SECRETARY_CALLER_KINDS: ReadonlySet<DispatchCallerKind> = new Set([
  "secretary_qq",
  "secretary_gmail",
]);

const GOOGLE_PERSONAL_INTERACTIVE_CALLERS: ReadonlySet<DispatchCallerKind> = new Set([
  "human_desktop",
  "agent_subtask",
  "swarm",
  "internal_script",
  "antigravity_commander",
]);

const CODEX_EXEMPT_SINGLE_USER_CALLERS: ReadonlySet<DispatchCallerKind> = new Set([
  "human_desktop",
  "agent_subtask",
  "swarm",
  "internal_script",
  "antigravity_commander",
  "cron",
  "overnight_factory",
]);

const EXTERNAL_SWARM_OR_CROSS_AGENT_CALLERS: ReadonlySet<DispatchCallerKind> = new Set([
  "agent_subtask",
  "swarm",
  "internal_script",
  "secretary_qq",
  "secretary_gmail",
  "cron",
  "overnight_factory",
  "post_stop_loop",
  "antigravity_commander",
]);

function isWaiverStore(value: unknown): value is SubscriptionWaiverStore {
  return (
    value instanceof SubscriptionWaiverStore ||
    (typeof value === "object" &&
      value !== null &&
      typeof (value as SubscriptionWaiverStore).getWaiver === "function")
  );
}

/**
 * Central unified subscription guard aligned with 2026 vendor Terms of Service:
 * API/custom/local, single-user AGY Gemini, single-user Codex, interactive Google AI Ultra,
 * and owner remote secretary pass without waiver; restricted OAuth automation requires Switch A/B.
 */
export class SubscriptionOrchestrationGuard {
  private readonly store: SubscriptionWaiverStore;
  private readonly probeService: PrismuxProviderProbeService | undefined;

  constructor(
    storeOrOptions?: SubscriptionWaiverStore | SubscriptionOrchestrationGuardOptions,
    options?: { probeService?: PrismuxProviderProbeService },
  ) {
    if (isWaiverStore(storeOrOptions)) {
      this.store = storeOrOptions;
      this.probeService = options?.probeService;
    } else {
      this.store = storeOrOptions?.store ?? new SubscriptionWaiverStore();
      this.probeService = storeOrOptions?.probeService ?? options?.probeService;
    }
  }

  getWaiver(): SubscriptionWaiverResponse {
    return this.store.getWaiver();
  }

  getPolicy(): AntigravityPolicyResponse {
    return this.store.getPolicy();
  }

  async evaluateDispatchAsync(
    input: AntigravityGuardEvaluationInput,
  ): Promise<AntigravityGuardDecision> {
    let resolvedProbe = input.probeSnapshot;
    if (resolvedProbe === undefined && this.probeService !== undefined) {
      resolvedProbe = await this.probeService.probeProvider(input.targetProvider);
    }
    return this.evaluateDispatch({
      ...input,
      probeSnapshot: resolvedProbe,
    });
  }

  evaluateDispatch(input: AntigravityGuardEvaluationInput): AntigravityGuardDecision {
    const canonicalProvider = canonicalizeProbeProviderId(input.targetProvider);
    const targetIsAntigravity = isAntigravityProvider(canonicalProvider);

    const resolvedProbe =
      input.probeSnapshot !== undefined
        ? input.probeSnapshot
        : this.probeService?.getCachedOrClassifySync(canonicalProvider);

    const authMode = this.resolveEffectiveAuthMode(
      canonicalProvider,
      targetIsAntigravity,
      resolvedProbe,
    );
    const authLabel =
      resolvedProbe?.authLabel ??
      (authMode === "subscription_oauth"
        ? targetIsAntigravity
          ? AUTH_LABEL_AGY_OFFICIAL_CLI
          : canonicalProvider === "codex"
            ? AUTH_LABEL_CODEX_CHATGPT_OAUTH
            : canonicalProvider === "gemini"
              ? AUTH_LABEL_GOOGLE_PERSONAL_OAUTH
              : AUTH_LABEL_SUBSCRIPTION_OAUTH
        : authMode === "local"
          ? AUTH_LABEL_LOCAL_RUNTIME
          : AUTH_LABEL_API_CUSTOM);

    // 1. API / Custom / CCS / Magpie / Local runtimes -> 100% ALLOWED with ZERO waiver!
    if (authMode === "api_or_custom" || authMode === "local") {
      return {
        allowed: true,
        decision: "allow",
        mode: "send",
        status: "dispatched",
        requiresHumanConfirmation: false,
        httpStatus: 200,
        providerId: canonicalProvider,
        authMode,
        authLabel,
        reason: `Provider "${canonicalProvider}" runs in "${authMode}" (${authLabel}); allowed without waiver.`,
        targetIsAntigravity,
      };
    }

    // 2. Non-Antigravity unauthenticated/unknown -> NEVER misclassify as subscription_oauth!
    if (!targetIsAntigravity && authMode !== "subscription_oauth") {
      return {
        allowed: true,
        decision: "allow",
        mode: "send",
        status: "dispatched",
        requiresHumanConfirmation: false,
        httpStatus: 200,
        providerId: canonicalProvider,
        authMode,
        authLabel,
        reason: `Dispatch from "${input.callerKind}" to worker "${canonicalProvider}" (${authMode}) is allowed.`,
        targetIsAntigravity: false,
      };
    }

    const waiver = this.store.getWaiver();

    // 3. Personal Antigravity (`subscription_oauth`) 2026-12-01 Section 6 protection matrix
    if (targetIsAntigravity) {
      // 3a. Multi-user / QQ group / public webhook / unverified external sender -> PERMANENT HARD-LOCK (Section 6(c)),
      // EXCEPT strictly host-verified single-owner QQ group mode (`ownerVerified && singleOwnerGroupMode`, zero third-party access).
      const isGroupCaller =
        typeof input.callerScope === "string" && parseQqGroupScope(input.callerScope) !== null;
      const isSingleOwnerQqGroup =
        isGroupCaller &&
        input.isWebhook !== true &&
        input.ownerVerified === true &&
        input.singleOwnerGroupMode === true;
      if (
        !isSingleOwnerQqGroup &&
        (isGroupCaller || input.isWebhook === true || input.ownerVerified === false)
      ) {
        return {
          allowed: false,
          decision: "deny",
          mode: "draft_only",
          status: "denied",
          requiresHumanConfirmation: false,
          httpStatus: 403,
          code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
          reasonCode: "AGY_MULTI_USER_FORBIDDEN",
          providerId: "antigravity",
          authMode: "subscription_oauth",
          authLabel,
          settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
          reason:
            "AGY_MULTI_USER_FORBIDDEN: 个人版 Antigravity（AGY）禁止向他人共享（群聊仅限「白名单只有主人」单人免签可用；若需回复其他群友或接入公网 Webhook，请配置 DSH / GEMINI_API_KEY / API-Key 合规群聊引擎）。",
          targetIsAntigravity: true,
        };
      }

      // 3b. Bundled third-party non-Gemini models (e.g. Claude inside AGY) -> restricted to partner IDEs;
      // locked by default across all Prismux surfaces unless unified waiver + AGY high-risk switch is enabled.
      if (
        isAntigravityThirdPartyModel(input.targetModelId) &&
        !(waiver.signed && waiver.allowAntigravityAsControlledAgent)
      ) {
        return {
          allowed: false,
          decision: "deny",
          mode: "draft_only",
          status: "denied",
          requiresHumanConfirmation: false,
          httpStatus: 403,
          code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
          reasonCode: "AGY_THIRD_PARTY_MODEL_LOCKED",
          providerId: "antigravity",
          authMode: "subscription_oauth",
          authLabel,
          settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
          reason: `AGY_THIRD_PARTY_MODEL_LOCKED: Antigravity 内置第三方模型（${input.targetModelId}）在 2026-12-01 条款中仅限指定合作编辑器调用；默认不对非合作界面开放。请改用 Google 一方 Gemini 模型（免签直通），或在设置中签署风险免责并开启高风险解锁。`,
          targetIsAntigravity: true,
        };
      }

      // 3c. Stop-hook auto-callback anti-loop guard: prevent runaway recursive Stop-hook callbacks without confirmation.
      if (
        (input.isStopHookCallback === true || input.callerKind === "post_stop_loop") &&
        input.humanConfirmed !== true
      ) {
        return {
          allowed: false,
          decision: "deny",
          mode: "draft_only",
          status: "denied",
          requiresHumanConfirmation: true,
          httpStatus: 403,
          code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
          reasonCode: "AGY_HUMAN_CONFIRMATION_REQUIRED",
          providerId: "antigravity",
          authMode: "subscription_oauth",
          authLabel,
          settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
          reason:
            "为防止 Stop 钩子异常自激死循环触发滥用限流，未经确认的 post_stop_loop 自动回调个人版 Antigravity（AGY）默认拦截。",
          targetIsAntigravity: true,
        };
      }

      // 3d. Owner-only remote secretary (QQ DM / whitelisted Gmail) -> allowed directly under 2026-12-01 Section 6.
      // Legacy frontend draft-staging (`stage_draft_only` / simulated desktop composer hijack) was removed in Chief v5.
      if (REMOTE_SECRETARY_CALLER_KINDS.has(input.callerKind)) {
        return {
          allowed: true,
          decision: "allow",
          mode: "send",
          status: "dispatched",
          requiresHumanConfirmation: false,
          httpStatus: 200,
          providerId: "antigravity",
          authMode: "subscription_oauth",
          authLabel,
          reason: `Owner-verified remote secretary (${input.callerKind}) targeting unmodified official Antigravity (agy) is allowed without waiver under 2026-12-01 Section 6.`,
          targetIsAntigravity: true,
        };
      }

      // 3e. Single-user official `agy` paths (desktop, subagent/tool delegation, swarm, overnight factory, local cron) -> 100% ALLOWED without waiver!
      if (
        AGY_EXEMPT_SINGLE_USER_CALLERS.has(input.callerKind) ||
        (input.callerKind === "post_stop_loop" && input.humanConfirmed === true)
      ) {
        return {
          allowed: true,
          decision: "allow",
          mode: "send",
          status: "dispatched",
          requiresHumanConfirmation: false,
          httpStatus: 200,
          providerId: "antigravity",
          authMode: "subscription_oauth",
          authLabel,
          reason: `Single-user unmodified official Antigravity (agy) invocation from "${input.callerKind}" is allowed without waiver under 2026-12-01 Section 6.`,
          targetIsAntigravity: true,
        };
      }

      // Fail-closed fallback for unrecognized caller targeting AGY.
      return {
        allowed: false,
        decision: "deny",
        mode: "draft_only",
        status: "denied",
        requiresHumanConfirmation: false,
        httpStatus: 403,
        code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
        reasonCode: "AGY_MULTI_USER_FORBIDDEN",
        providerId: "antigravity",
        authMode: "subscription_oauth",
        authLabel,
        settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
        reason: `Unrecognized callerKind "${String(input.callerKind)}" is blocked from targeting Antigravity.`,
        targetIsAntigravity: true,
      };
    }

    // 4. External / Pilot `subscription_oauth` agent (OpenAI Codex / Google AI Ultra / Gemini OAuth / Claude personal OAuth via direct CLI, Pi, or OpenCode)
    const cachedServerAuth =
      typeof this.probeService?.getCachedServerAuth === "function"
        ? this.probeService.getCachedServerAuth(canonicalProvider)
        : null;
    const cachedCatalogModels =
      typeof this.probeService?.getCachedProviderModels === "function"
        ? this.probeService.getCachedProviderModels(canonicalProvider)
        : undefined;
    const oauthVendor = classifySubscriptionOAuthVendor({
      providerId: canonicalProvider,
      targetModelId: input.targetModelId,
      authLabel,
      subscriptionType: cachedServerAuth?.subscriptionType,
      catalogModels: cachedCatalogModels,
    });

    const isGroupCaller =
      typeof input.callerScope === "string" && parseQqGroupScope(input.callerScope) !== null;
    const isSingleOwnerQqGroup =
      isGroupCaller &&
      input.isWebhook !== true &&
      input.ownerVerified === true &&
      input.singleOwnerGroupMode === true;
    if (isSingleOwnerQqGroup) {
      return {
        allowed: true,
        decision: "allow",
        mode: "send",
        status: "dispatched",
        requiresHumanConfirmation: false,
        httpStatus: 200,
        providerId: canonicalProvider,
        authMode: "subscription_oauth",
        authLabel,
        reason: `Single-owner QQ group mode (ownerVerified + owner-only allowlist) targeting personal subscription "${canonicalProvider}" is allowed without waiver.`,
        targetIsAntigravity: false,
      };
    }
    if (isGroupCaller || input.isWebhook === true || input.ownerVerified === false) {
      const targetModelLower = input.targetModelId?.trim().toLowerCase() ?? "";
      const isGoogleTargetModel =
        targetModelLower.startsWith("google-ai-ultra/") ||
        targetModelLower.startsWith("google-gemini-cli/") ||
        targetModelLower.startsWith("antigravity/") ||
        targetModelLower.startsWith("google-antigravity/") ||
        targetModelLower.startsWith("google-oauth/") ||
        targetModelLower.startsWith("google/") ||
        targetModelLower.startsWith("gemini/");
      const isGoogleSubscriptionChannel =
        oauthVendor === "google_personal" ||
        canonicalProvider === "gemini" ||
        (canonicalProvider === "pi" &&
          oauthVendor !== "codex_chatgpt" &&
          oauthVendor !== "anthropic_claude" &&
          (targetModelLower.length === 0 || isGoogleTargetModel)) ||
        (canonicalProvider === "opencode" && isGoogleTargetModel);
      // Option A: Non-Google external personal OAuth subscriptions may serve allowlisted group
      // members ONLY after the user explicitly signs the unified risk waiver + Switch B.
      // Google AI Ultra / Google OAuth channels remain permanently single-owner-only in groups.
      if (
        isGroupCaller &&
        !isGoogleSubscriptionChannel &&
        input.isWebhook !== true &&
        waiver.signed &&
        waiver.allowExternalSubscriptionAgentsInSwarm
      ) {
        return {
          allowed: true,
          decision: "allow",
          mode: "send",
          status: "dispatched",
          requiresHumanConfirmation: false,
          httpStatus: 200,
          providerId: canonicalProvider,
          authMode: "subscription_oauth",
          authLabel,
          reason: `Non-Google personal subscription "${canonicalProvider}" authorized for QQ group under signed waiver + external subscription switch.`,
          targetIsAntigravity: false,
        };
      }
      return {
        allowed: false,
        decision: "deny",
        mode: "draft_only",
        status: "denied",
        requiresHumanConfirmation: false,
        httpStatus: 403,
        code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
        reasonCode: isGoogleSubscriptionChannel
          ? "AGY_MULTI_USER_FORBIDDEN"
          : "EXTERNAL_SUBSCRIPTION_SWARM_LOCKED",
        providerId: canonicalProvider,
        authMode: "subscription_oauth",
        authLabel,
        settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
        reason: isGoogleSubscriptionChannel
          ? `AGY_MULTI_USER_FORBIDDEN: 个人 Google AI Ultra / Google OAuth 订阅通道（${resolveCanonicalProviderDisplayName(canonicalProvider)}）在群聊中仅限「白名单只有主人」单人免签使用，禁止向其他群友共享或接入公网 Webhook；若需回复群友请改用 DSH / GEMINI_API_KEY / API-Key 通道。`
          : `个人订阅 OAuth 模式（${resolveCanonicalProviderDisplayName(canonicalProvider)}）未签协议时仅限「白名单只有主人」单人使用；如需回复其他群友，请切换 API 群聊引擎或在设置中签署统一风险协议。`,
        targetIsAntigravity: false,
      };
    }

    if (input.callerKind === "human_desktop") {
      return {
        allowed: true,
        decision: "allow",
        mode: "send",
        status: "dispatched",
        requiresHumanConfirmation: false,
        httpStatus: 200,
        providerId: canonicalProvider,
        authMode: "subscription_oauth",
        authLabel,
        reason: `Direct human desktop session for "${canonicalProvider}" is allowed.`,
        targetIsAntigravity: false,
      };
    }

    // 4a. Owner-verified direct remote secretary (owner QQ DM / whitelisted personal Gmail):
    // allowed without waiver across all single-user personal subscriptions (owner operating own unmodified CLI).
    if (REMOTE_SECRETARY_CALLER_KINDS.has(input.callerKind)) {
      return {
        allowed: true,
        decision: "allow",
        mode: "send",
        status: "dispatched",
        requiresHumanConfirmation: false,
        httpStatus: 200,
        providerId: canonicalProvider,
        authMode: "subscription_oauth",
        authLabel,
        reason: `Owner-only remote secretary (${input.callerKind}) targeting unmodified local "${canonicalProvider}" is allowed without waiver.`,
        targetIsAntigravity: false,
      };
    }

    // 4b. OpenAI Codex (`codex` ChatGPT Plus/Pro/Team OAuth & Pi/OpenCode `openai-codex`/`chatgpt`):
    // 2026 OpenAI official stance permits unmodified `codex` CLI / app-server / exec for single-user
    // cross-agent collaboration, local cron, and overnight runs without requiring a risk waiver.
    // Unconfirmed Stop-hook recursion still stays protected unless confirmed or Switch B is enabled.
    if (oauthVendor === "codex_chatgpt") {
      if (
        (input.isStopHookCallback === true || input.callerKind === "post_stop_loop") &&
        input.humanConfirmed !== true &&
        !(waiver.signed && waiver.allowExternalSubscriptionAgentsInSwarm)
      ) {
        return {
          allowed: false,
          decision: "deny",
          mode: "draft_only",
          status: "denied",
          requiresHumanConfirmation: true,
          httpStatus: 403,
          code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
          reasonCode: "EXTERNAL_SUBSCRIPTION_SWARM_LOCKED",
          providerId: canonicalProvider,
          authMode: "subscription_oauth",
          authLabel,
          settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
          reason:
            "为防止 Stop 钩子异常自激死循环触发限流，未经确认的 post_stop_loop 自动回调个人订阅态 Codex 默认拦截。",
          targetIsAntigravity: false,
        };
      }
      if (
        CODEX_EXEMPT_SINGLE_USER_CALLERS.has(input.callerKind) ||
        (input.callerKind === "post_stop_loop" && input.humanConfirmed === true)
      ) {
        return {
          allowed: true,
          decision: "allow",
          mode: "send",
          status: "dispatched",
          requiresHumanConfirmation: false,
          httpStatus: 200,
          providerId: canonicalProvider,
          authMode: "subscription_oauth",
          authLabel,
          reason: `Single-user OpenAI Codex ChatGPT subscription invocation from "${input.callerKind}" is allowed without waiver.`,
          targetIsAntigravity: false,
        };
      }
    }

    // 4c. Google AI Ultra / Gemini CLI personal OAuth (`pi` `google-ai-ultra/*`, `gemini`, `opencode` Google OAuth):
    // Single-user interactive delegation / collaboration is allowed without waiver;
    // unattended background loops (`overnight_factory`, `cron`, `post_stop_loop`) remain gated by Switch B.
    if (
      oauthVendor === "google_personal" &&
      GOOGLE_PERSONAL_INTERACTIVE_CALLERS.has(input.callerKind)
    ) {
      return {
        allowed: true,
        decision: "allow",
        mode: "send",
        status: "dispatched",
        requiresHumanConfirmation: false,
        httpStatus: 200,
        providerId: canonicalProvider,
        authMode: "subscription_oauth",
        authLabel,
        reason: `Single-user interactive collaboration (${input.callerKind}) targeting Google personal subscription "${canonicalProvider}" is allowed without waiver.`,
        targetIsAntigravity: false,
      };
    }

    // 4d. Remaining restricted personal OAuth automation:
    // - Pure Anthropic Claude Code Pro/Max OAuth (or Pi/OpenCode mounting Claude OAuth) in cross-agent swarm / cron / overnight
    // - Google AI Ultra / Gemini personal OAuth in unattended background cron / overnight / stop-hook loops
    if (
      EXTERNAL_SWARM_OR_CROSS_AGENT_CALLERS.has(input.callerKind) &&
      !(waiver.signed && waiver.allowExternalSubscriptionAgentsInSwarm)
    ) {
      const vendorSpecificReason =
        oauthVendor === "google_personal"
          ? `当前 ${resolveCanonicalProviderDisplayName(canonicalProvider)} 运行在 Google 个人订阅 OAuth（${authLabel}），单人交互协作与私聊已免签放行，但无人值守定时/夜间后台自动化默认锁定；若需无人值守运行请配置 GEMINI_API_KEY / API 端点，或前往设置签署统一风险免责并开启对应开关。`
          : `当前 ${resolveCanonicalProviderDisplayName(canonicalProvider)} 运行在官方个人订阅模式（${authLabel}），受厂商个人订阅条款限制，默认禁止跨代理自动化 / 蜂群或无人值守调用；若你使用 API Key、Cloud IAM 或 CCS / Magpie 自定义端点注入则不受限制，或前往设置签署统一风险免责声明并开启对应开关。`;
      return {
        allowed: false,
        decision: "deny",
        mode: "draft_only",
        status: "denied",
        requiresHumanConfirmation: false,
        httpStatus: 403,
        code: SUBSCRIPTION_ORCHESTRATION_BLOCKED_CODE,
        reasonCode: "EXTERNAL_SUBSCRIPTION_SWARM_LOCKED",
        providerId: canonicalProvider,
        authMode: "subscription_oauth",
        authLabel,
        settingsRoute: SUBSCRIPTION_WAIVER_SETTINGS_ROUTE,
        reason: vendorSpecificReason,
        targetIsAntigravity: false,
      };
    }

    return {
      allowed: true,
      decision: "allow",
      mode: "send",
      status: "dispatched",
      requiresHumanConfirmation: false,
      httpStatus: 200,
      providerId: canonicalProvider,
      authMode: "subscription_oauth",
      authLabel,
      reason: `Unified risk waiver (${waiver.waiverVersion ?? "signed"}) + Switch B active; allowing swarm/cross-agent dispatch to "${canonicalProvider}".`,
      targetIsAntigravity: false,
    };
  }

  /**
   * Enforces that only an explicit human desktop confirmation (`confirmedBy === "human_desktop"`)
   * may release a staged Draft-Only personal Antigravity dispatch.
   */
  assertHumanDesktopConfirmation(confirmedBy: unknown): "human_desktop" {
    if (confirmedBy !== "human_desktop") {
      throw new AntigravityGuardDeniedError(
        "AGY_HUMAN_CONFIRMATION_REQUIRED",
        `仅允许桌面端本人确认放行（confirmedBy 必须为 "human_desktop"，收到 "${String(confirmedBy ?? "")}"）。`,
      );
    }
    return "human_desktop";
  }

  /**
   * Stop-hook safety guard: verifies whether an automated post-Stop callback may target a provider.
   * Personal Antigravity (AGY) MUST NEVER be auto-re-invoked on Stop hook without human confirmation.
   */
  evaluateStopHookCallback(
    targetProvider: string,
    options?: {
      humanConfirmed?: boolean;
      probeSnapshot?: GuardProbeSnapshotOverride | null;
    },
  ): AntigravityGuardDecision {
    return this.evaluateDispatch({
      callerKind: "post_stop_loop",
      targetProvider,
      isStopHookCallback: true,
      humanConfirmed: options?.humanConfirmed === true,
      ...(options?.probeSnapshot !== undefined ? { probeSnapshot: options.probeSnapshot } : {}),
    });
  }

  private resolveEffectiveAuthMode(
    _canonicalProvider: string,
    targetIsAntigravity: boolean,
    probeSnapshot: GuardProbeSnapshotOverride | null | undefined,
  ): ProviderAuthMode {
    if (probeSnapshot?.authMode === "api_or_custom") {
      return "api_or_custom";
    }
    if (probeSnapshot?.authMode === "local") {
      return "local";
    }
    if (probeSnapshot?.authMode === "subscription_oauth") {
      return "subscription_oauth";
    }
    // Fail-closed invariant for personal Antigravity when no API override is detected.
    if (targetIsAntigravity) {
      return "subscription_oauth";
    }
    return probeSnapshot?.authMode ?? "unauthenticated";
  }
}

/**
 * Backward-compatible alias class extending `SubscriptionOrchestrationGuard`.
 */
export class AntigravityPolicyGuard extends SubscriptionOrchestrationGuard {}
