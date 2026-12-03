/* oxlint-disable prismux/no-untranslated-copy -- Prismux-native Chinese overnight factory settings logic */
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  MUSE_DEFAULT_MODEL,
  type ServerProvider,
} from "@prismux/core-contracts";
import type { UnifiedSettings } from "@prismux/core-contracts/settings";

import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  brandProviderInstanceEntries,
  containsUuidNoise,
  deriveProviderInstanceEntries,
  disambiguateProviderInstanceDisplayNames,
  orderItemsByConfiguredProviderOrder,
  orderProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import {
  formatAgentBrandName,
  resolveAgentBrandId,
  resolveProviderEntryDisplayName,
  toCanonicalChiefProviderId,
} from "../agentBrand";
import {
  filterAntigravityModelsForCompliance,
  isAntigravityControlledAutomationAllowed,
  isAntigravityThirdPartyModelSlug,
  type SubscriptionWaiverState,
} from "../SubscriptionRiskWaiverSection";
import type {
  DaemonOvernightConfigPatch,
  DaemonOvernightConfigSnapshot,
  DaemonOvernightExecutionStage,
  DaemonOvernightImapSmtpConfigDto,
  DaemonOvernightInboundMode,
  DaemonOvernightMailPreset,
  DaemonOvernightMailTestResponse,
  DaemonOvernightRunStatus,
  DaemonOvernightWindowMode,
} from "../daemonClient";

export const DEFAULT_DAEMON_ORIGIN = "http://127.0.0.1:47777";
export const GMAIL_OAUTH_CALLBACK_PATH = "/v1/overnight/oauth/gmail/callback";
export const GMAIL_OAUTH_SCOPES_TEXT =
  "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send";
export const OVERNIGHT_DEFAULT_MODEL_SENTINEL = "__overnight_provider_default__";

export const AGENT_MAIL_PORTAL_URL = "https://agent.qq.com/page";
export const AGENT_MAIL_DOC_URL = "https://agent.qq.com/doc/cli-setup.md";
export const AGENT_MAIL_INSTALL_CMD = "npm install -g @tencent-qqmail/agently-cli";
export const AGENT_MAIL_LOGIN_CMD = "agently-cli auth login";
export const AGENT_MAIL_VERIFY_CMD = "agently-cli +me";
export const AGENT_MAIL_OFFICIAL_PROMPT =
  "请阅读 https://agent.qq.com/doc/cli-setup.md 文档，按照步骤为我安装并配置 Agent Mail CLI。";

export type OvernightMailboxPresetId =
  | "gmail"
  | "qq"
  | "agent_mail"
  | "outlook"
  | "netease"
  | "custom";
export type OvernightNeteaseDomain = "163.com" | "126.com";
export type OvernightEmailProvider = "imap_smtp" | "gmail_oauth2" | "agent_mail";
export type OvernightAgentMailAction = "status" | "install" | "login";

export interface OvernightAgentMailStatus {
  readonly cliInstalled: boolean;
  readonly installed?: boolean;
  readonly version?: string | null;
  readonly cliPath?: string;
  readonly binaryPath?: string | null;
  readonly loggedIn?: boolean;
  readonly authorizedEmail: string | null;
  readonly address?: string | null;
  readonly configured?: boolean;
  readonly scopes?: readonly string[];
  readonly dailySendQuota?: number | null;
  readonly authInProgress: boolean;
  readonly pendingAuthUrl: string | null;
  readonly lastError: string | null;
}

export interface OvernightAgentMailActionResult {
  readonly ok: boolean;
  readonly installed: boolean;
  readonly version?: string | null;
  readonly cliPath?: string;
  readonly binaryPath?: string | null;
  readonly loggedIn?: boolean;
  readonly configured?: boolean;
  readonly authorizedEmail: string | null;
  readonly address?: string | null;
  readonly authUrl: string | null;
  readonly authInProgress: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly message: string;
  readonly agentMail?: OvernightAgentMailStatus;
}

export interface OvernightNeteaseDomainSpec {
  readonly domain: OvernightNeteaseDomain;
  readonly label: string;
  readonly note: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecure: boolean;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpSecure: boolean;
}

export const NETEASE_DOMAIN_PRESETS: Readonly<
  Record<OvernightNeteaseDomain, OvernightNeteaseDomainSpec>
> = {
  "163.com": {
    domain: "163.com",
    label: "163.com",
    note: "imap.163.com:993 · smtp.163.com:465 (SSL)",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  "126.com": {
    domain: "126.com",
    label: "126.com",
    note: "imap.126.com:993 · smtp.126.com:465 (SSL)",
    imapHost: "imap.126.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.126.com",
    smtpPort: 465,
    smtpSecure: true,
  },
};

export interface OvernightExternalLinkSpec {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

export const GMAIL_APP_PASSWORD_LINKS: ReadonlyArray<OvernightExternalLinkSpec> = [
  {
    id: "twosv",
    label: "打开 Google 两步验证",
    url: "https://myaccount.google.com/signinoptions/twosv",
  },
  {
    id: "apppasswords",
    label: "直达生成应用专用密码",
    url: "https://myaccount.google.com/apppasswords",
  },
];

export const GMAIL_OAUTH_QUICK_LINKS: ReadonlyArray<OvernightExternalLinkSpec> = [
  {
    id: "projectcreate",
    label: "1. 创建项目",
    url: "https://console.cloud.google.com/projectcreate",
  },
  {
    id: "gmail-api",
    label: "2. 启用 Gmail API",
    url: "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
  },
  {
    id: "consent",
    label: "3. 配置同意屏幕",
    url: "https://console.cloud.google.com/apis/credentials/consent",
  },
  {
    id: "oauthclient",
    label: "4. 创建 OAuth 客户端",
    url: "https://console.cloud.google.com/apis/credentials/oauthclient",
  },
];

export type GmailOAuthTutorialStepNumber = 1 | 2 | 3 | 4 | 5;

export interface GmailOAuthTutorialStepSpec {
  readonly step: GmailOAuthTutorialStepNumber;
  readonly shortLabel: string;
  readonly title: string;
  readonly description: string;
  readonly pitfall?: string;
  readonly actionLabel?: string;
  readonly actionUrl?: string;
}

export const GMAIL_OAUTH_TUTORIAL_STEPS: ReadonlyArray<GmailOAuthTutorialStepSpec> = [
  {
    step: 1,
    shortLabel: "1. 创建项目",
    title: "Step 1 · 创建或选择 Google Cloud 项目",
    description:
      "打开 Google Cloud Console，新建一个专属项目（例如命名为 Prismux-Overnight），或选择你已有的个人项目。创建完成后请确认页面左上角项目选择器已切换到该项目。",
    actionLabel: "直达创建项目",
    actionUrl: "https://console.cloud.google.com/projectcreate",
  },
  {
    step: 2,
    shortLabel: "2. 启用 API",
    title: "Step 2 · 启用 Gmail API",
    description:
      "在当前项目下打开 Gmail API 控制台页面，点击蓝色「启用 (Enable)」按钮，开通邮件读取与发送接口权限。",
    actionLabel: "直达启用 Gmail API",
    actionUrl: "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
  },
  {
    step: 3,
    shortLabel: "3. 同意屏幕",
    title: "Step 3 · 配置 OAuth 同意屏幕并添加测试用户",
    description:
      "在「OAuth 同意屏幕 (OAuth consent screen)」中选择 External (外部)，填写应用名称与联系邮箱，并在权限范围中添加下方两条 Gmail Scope（读写与发送）。",
    pitfall:
      "最常见踩坑点：请务必在「Test users (测试用户)」列表中手动添加你自己的 Gmail 邮箱地址，否则授权登录时 Google 会直接报错 Access blocked (403)！",
    actionLabel: "直达 OAuth 同意屏幕",
    actionUrl: "https://console.cloud.google.com/apis/credentials/consent",
  },
  {
    step: 4,
    shortLabel: "4. 客户端 ID",
    title: "Step 4 · 创建「Web 应用」OAuth 客户端 ID 并填入回调地址",
    description:
      "在「创建 OAuth 客户端 ID」页面中，将应用类型（Application type）设为「Web application (Web 应用)」，然后在「Authorized redirect URIs (已获授权的重定向 URI)」中粘贴下方本地回调地址并点击创建。",
    actionLabel: "直达创建 OAuth 客户端",
    actionUrl: "https://console.cloud.google.com/apis/credentials/oauthclient",
  },
  {
    step: 5,
    shortLabel: "5. 粘贴授权",
    title: "Step 5 · 粘贴 Client ID / Client Secret 并一键授权",
    description:
      "将 Google 生成的 Client ID 与 Client Secret 粘贴到下方表单，待两项均显示就绪后点击「保存凭据并启动浏览器授权」，在浏览器中完成同意即可自动回填绑定邮箱。",
  },
];

export interface OvernightMailPresetOption {
  readonly id: OvernightMailboxPresetId;
  readonly label: string;
  readonly note: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecure: boolean;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpSecure: boolean;
}

export const OVERNIGHT_MAIL_PRESETS: ReadonlyArray<OvernightMailPresetOption> = [
  {
    id: "gmail",
    label: "谷歌邮箱 (Gmail)",
    note: "imap.gmail.com:993 · smtp.gmail.com:465 (SSL)",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  {
    id: "qq",
    label: "QQ 邮箱",
    note: "imap.qq.com:993 · smtp.qq.com:465 (SSL)",
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  {
    id: "agent_mail",
    label: "Agent 邮箱",
    note: "agent.qq.com · 腾讯 Agent 原生邮箱 / agently-cli",
    imapHost: "",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "",
    smtpPort: 465,
    smtpSecure: true,
  },
  {
    id: "outlook",
    label: "Outlook / Exchange",
    note: "outlook.office365.com:993 · smtp.office365.com:587",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpSecure: false,
  },
  {
    id: "netease",
    label: "网易邮箱（163 / 126）",
    note: "imap.163.com / imap.126.com:993 · smtp:465 (SSL)",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  {
    id: "custom",
    label: "自定义",
    note: "手动填写任意企业或自建 IMAP / SMTP 服务",
    imapHost: "",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "",
    smtpPort: 465,
    smtpSecure: true,
  },
];

export const MAILBOX_PRESETS = OVERNIGHT_MAIL_PRESETS;

export interface OvernightLiveModelOption {
  readonly slug: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly isCustom?: boolean;
  readonly isDefault?: boolean;
  readonly isLegacyFallback?: boolean;
}

export interface OvernightLiveProviderOption {
  readonly id: string;
  readonly brandProvider: string;
  readonly label: string;
  readonly isChief?: boolean;
  readonly isAntigravity?: boolean;
  readonly available: boolean;
  readonly models: ReadonlyArray<OvernightLiveModelOption>;
}

export interface OvernightAgyComplianceCheck {
  readonly blocked: boolean;
  readonly reason: "direct_agy" | "chief_agy" | "third_party_model_locked" | null;
  readonly waiverAllowed: boolean;
  readonly isAgyActive: boolean;
  readonly hasWildcardSenders: boolean;
  readonly senderWhitelistWarning: string | null;
  readonly badgeLabel: string;
  readonly warningTitle: string;
  readonly warningMessage: string;
}

export function hasWildcardAllowedSenders(senders: ReadonlyArray<string>): boolean {
  return senders.some((rule) => {
    const trimmed = rule.trim().toLowerCase();
    return trimmed === "*" || trimmed.startsWith("*@") || trimmed.includes("*");
  });
}

const OBSOLETE_OVERNIGHT_PROVIDER_IDS = new Set(["omp", "oh-my-pi", "oh_my_pi"]);

export function isObsoleteOvernightProvider(rawId: string | null | undefined): boolean {
  if (!rawId) return false;
  const normalized = rawId.trim().toLowerCase();
  return OBSOLETE_OVERNIGHT_PROVIDER_IDS.has(normalized);
}

export function isAntigravityOvernightProvider(rawId: string | null | undefined): boolean {
  if (!rawId) return false;
  return resolveAgentBrandId(rawId) === "antigravity";
}

export function normalizeOvernightAgentProviderId(rawId: string | null | undefined): string {
  const trimmed = (rawId ?? "").trim();
  if (!trimmed || isObsoleteOvernightProvider(trimmed)) {
    return "chief";
  }
  if (trimmed.toLowerCase() === "chief") {
    return "chief";
  }
  return toCanonicalChiefProviderId(trimmed);
}

function isPlaceholderModelSlug(slug: string): boolean {
  const trimmed = slug.trim();
  return (
    trimmed.length === 0 || trimmed === ANTIGRAVITY_DEFAULT_MODEL || trimmed === MUSE_DEFAULT_MODEL
  );
}

function resolveCanonicalOvernightEntryId(entry: ProviderInstanceEntry): string {
  if (entry.driverKind !== "acpRegistry") {
    return toCanonicalChiefProviderId(entry.driverKind);
  }
  if (entry.acpRegistryAgentId && entry.acpRegistryAgentId.trim().length > 0) {
    return toCanonicalChiefProviderId(entry.acpRegistryAgentId);
  }
  const instanceBrand = resolveAgentBrandId(entry.instanceId);
  if (instanceBrand !== "custom" && instanceBrand !== "acp") {
    return toCanonicalChiefProviderId(entry.instanceId);
  }
  const displayBrand = resolveAgentBrandId(entry.displayName);
  if (displayBrand !== "custom" && displayBrand !== "acp") {
    return toCanonicalChiefProviderId(entry.displayName);
  }
  return toCanonicalChiefProviderId(
    entry.acpRegistryAgentId || entry.instanceId || entry.displayName || entry.driverKind,
  );
}

/**
 * Derives live configured & enabled server providers for Overnight Factory (NO hardcoded provider list,
 * zero obsolete `omp` entries, deduplicated `acpRegistry` agents such as `dsh`), always appended with
 * the `chief` ("跟随主秘书槽位") option.
 */
export function buildOvernightLiveProviderOptions(input: {
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly settings?: UnifiedSettings | null;
  readonly waiver?:
    | Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined;
}): OvernightLiveProviderOption[] {
  const providerOrder = input.settings?.providerOrder;
  const derivedEntries = deriveProviderInstanceEntries(input.serverProviders);
  const branded = input.settings
    ? brandProviderInstanceEntries(derivedEntries, input.settings)
    : derivedEntries;
  const brandedEntries = disambiguateProviderInstanceDisplayNames(
    orderProviderInstanceEntries(branded, providerOrder),
  );

  interface ProviderBucket {
    id: string;
    brandProvider: string;
    label: string;
    isAntigravity: boolean;
    available: boolean;
    models: OvernightLiveModelOption[];
    seenModelSlugs: Set<string>;
    customNames: Set<string>;
    instanceCount: number;
  }

  const buckets = new Map<string, ProviderBucket>();

  for (const entry of brandedEntries) {
    if (!entry.enabled) {
      continue;
    }

    const canonicalId = resolveCanonicalOvernightEntryId(entry);
    if (
      isObsoleteOvernightProvider(canonicalId) ||
      isObsoleteOvernightProvider(entry.instanceId) ||
      isObsoleteOvernightProvider(entry.driverKind)
    ) {
      continue;
    }

    const defaultLabel =
      canonicalId === "dsh" ? "DeepSeek Harness (dsh)" : formatAgentBrandName(canonicalId);
    const defaultBrandName = formatAgentBrandName(canonicalId);
    const explicitSettingsName =
      input.settings?.providerInstances?.[entry.instanceId]?.displayName?.trim() ?? "";
    const hasExplicitSettingsName =
      explicitSettingsName.length > 0 && !containsUuidNoise(explicitSettingsName);
    const resolvedDisplayName = hasExplicitSettingsName
      ? explicitSettingsName
      : entry.hasCustomDisplayName
        ? resolveProviderEntryDisplayName(entry)
        : defaultLabel;

    let bucket = buckets.get(canonicalId);
    if (!bucket) {
      bucket = {
        id: canonicalId,
        brandProvider: canonicalId,
        label: defaultLabel,
        isAntigravity: isAntigravityOvernightProvider(canonicalId),
        available: false,
        models: [],
        seenModelSlugs: new Set<string>(),
        customNames: new Set<string>(),
        instanceCount: 0,
      };
      buckets.set(canonicalId, bucket);
    }

    bucket.instanceCount += 1;
    if (entry.isAvailable) {
      bucket.available = true;
    }

    if (
      hasExplicitSettingsName ||
      (resolvedDisplayName.length > 0 &&
        resolvedDisplayName.toLowerCase() !== defaultBrandName.toLowerCase() &&
        resolvedDisplayName.toLowerCase() !== defaultLabel.toLowerCase())
    ) {
      bucket.customNames.add(resolvedDisplayName);
    }

    if (
      bucket.customNames.size === 1 &&
      (bucket.instanceCount === 1 || entry.driverKind === "acpRegistry")
    ) {
      bucket.label = [...bucket.customNames][0]!;
    } else {
      bucket.label = defaultLabel;
    }

    const appModelOptions: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly subProvider?: string | undefined;
      readonly isCustom?: boolean | undefined;
      readonly isDefault?: boolean | undefined;
    }> = input.settings
      ? getAppModelOptionsForInstance(input.settings, entry, null)
      : entry.models.map((m) => ({
          slug: m.slug,
          name: m.name,
          subProvider: m.subProvider,
          isCustom: m.isCustom,
          isDefault: m.isDefault,
        }));
    const compliantModelOptions = bucket.isAntigravity
      ? filterAntigravityModelsForCompliance(appModelOptions, input.waiver)
      : appModelOptions;

    for (const opt of compliantModelOptions) {
      if (isPlaceholderModelSlug(opt.slug) || bucket.seenModelSlugs.has(opt.slug)) {
        continue;
      }
      bucket.seenModelSlugs.add(opt.slug);
      const displayName = opt.name?.trim() || opt.slug;
      const subtitleParts: string[] = [];
      if (opt.subProvider && opt.subProvider.trim().length > 0) {
        subtitleParts.push(opt.subProvider.trim());
      } else if (!entry.isDefault && entry.displayName.trim().length > 0) {
        subtitleParts.push(entry.displayName.trim());
      }
      if (displayName.toLowerCase() !== opt.slug.toLowerCase()) {
        subtitleParts.push(opt.slug);
      }
      if (opt.isCustom) {
        subtitleParts.push("自定义");
      }
      bucket.models.push({
        slug: opt.slug,
        label: displayName,
        ...(subtitleParts.length > 0 ? { subtitle: subtitleParts.join(" · ") } : {}),
        ...(opt.isCustom ? { isCustom: true } : {}),
        ...(opt.isDefault ? { isDefault: true } : {}),
      });
    }
  }

  const sortedLiveProviders: OvernightLiveProviderOption[] = [...buckets.values()]
    .sort((a, b) => {
      if (a.isAntigravity !== b.isAntigravity) return a.isAntigravity ? 1 : -1;
      if (a.available !== b.available) return a.available ? -1 : 1;
      return a.label.localeCompare(b.label);
    })
    .map(({ id, brandProvider, label, isAntigravity, available, models }) => ({
      id,
      brandProvider,
      label,
      isAntigravity,
      available,
      models,
    }));

  const liveProviders =
    providerOrder && providerOrder.length > 0
      ? orderItemsByConfiguredProviderOrder(
          sortedLiveProviders,
          (provider) => provider.id,
          brandedEntries,
          providerOrder,
        )
      : sortedLiveProviders;

  return [
    ...liveProviders,
    {
      id: "chief",
      brandProvider: "chief",
      label: "跟随主秘书槽位",
      isChief: true,
      isAntigravity: false,
      available: true,
      models: [],
    },
  ];
}

/**
 * Derives live selectable model options for the active Overnight provider, preserving an already-saved
 * legacy model value as a compatibility fallback entry only when absent from live models.
 */
export function buildOvernightModelOptions(input: {
  readonly selectedProvider: OvernightLiveProviderOption | undefined;
  readonly currentModel: string;
  readonly waiver?:
    | Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined;
}): OvernightLiveModelOption[] {
  const rawLiveModels = input.selectedProvider?.models ?? [];
  const liveModels = input.selectedProvider?.isAntigravity
    ? [...filterAntigravityModelsForCompliance(rawLiveModels, input.waiver)]
    : [...rawLiveModels];
  const trimmedCurrent = input.currentModel.trim();
  if (!trimmedCurrent) {
    return liveModels;
  }
  if (
    input.selectedProvider?.isAntigravity &&
    !isAntigravityControlledAutomationAllowed(input.waiver) &&
    isAntigravityThirdPartyModelSlug(trimmedCurrent)
  ) {
    return liveModels;
  }
  if (liveModels.some((m) => m.slug === trimmedCurrent)) {
    return liveModels;
  }
  return [
    ...liveModels,
    {
      slug: trimmedCurrent,
      label: trimmedCurrent,
      subtitle: "已保存配置（非当前实时列表）",
      isLegacyFallback: true,
    },
  ];
}

/**
 * Evaluates Antigravity compliance for 2026-12-01 Section 6 Overnight Factory execution:
 * - Single-user official `agy` + first-party Gemini models are exempt WITHOUT waiver (protected by
 *   the 4-layer anti-loop circuit breaker and exact personal sender whitelist).
 * - Bundled third-party models (such as Claude inside AGY) remain locked unless waiver + Switch A
 *   are signed (`third_party_model_locked`).
 * - Wildcard sender rules (`*@domain`) are flagged for personal AGY to uphold the single-user boundary.
 */
export function evaluateOvernightAgyCompliance(input: {
  readonly agentProvider: string;
  readonly agentModel?: string | null;
  readonly chiefProvider?: string | null;
  readonly allowedSenders?: ReadonlyArray<string>;
  readonly waiver:
    | Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined;
}): OvernightAgyComplianceCheck {
  const waiverAllowed = isAntigravityControlledAutomationAllowed(input.waiver);
  const directAgy = isAntigravityOvernightProvider(input.agentProvider);
  const chiefAgy =
    input.agentProvider === "chief" && isAntigravityOvernightProvider(input.chiefProvider);
  const isAgyActive = directAgy || chiefAgy;
  const senders = input.allowedSenders ?? [];
  const wildcardSenders = isAgyActive && hasWildcardAllowedSenders(senders);
  const senderWhitelistWarning = !isAgyActive
    ? null
    : wildcardSenders
      ? "个人版 Antigravity 入站邮件仅允许精确个人邮箱白名单，禁止使用 *@domain 等通配域名（防踩多用户共享红线）。"
      : null;

  if (isAgyActive && isAntigravityThirdPartyModelSlug(input.agentModel) && !waiverAllowed) {
    return {
      blocked: true,
      reason: "third_party_model_locked",
      waiverAllowed,
      isAgyActive,
      hasWildcardSenders: wildcardSenders,
      senderWhitelistWarning,
      badgeLabel: "第三方模型需签署免责",
      warningTitle: "Antigravity 内置第三方模型（如 Claude）需签署免责后解锁",
      warningMessage:
        "依据 2026-12-01 服务条款第 6 条，夜间工场使用个人版 Antigravity 时 Google 第一方 Gemini 模型免签直通；内置第三方模型（如 Claude）默认锁定。请改选 Gemini 模型或留空跟随默认，或前往「订阅风控免责」签署并开启高风险扩展。",
    };
  }

  return {
    blocked: false,
    reason: null,
    waiverAllowed,
    isAgyActive,
    hasWildcardSenders: wildcardSenders,
    senderWhitelistWarning,
    badgeLabel: "官方 agy · Gemini 免签",
    warningTitle: "",
    warningMessage: "",
  };
}

export interface OvernightFactoryDraft {
  enabled: boolean;
  emailEnabled: boolean;
  mode: DaemonOvernightInboundMode;
  emailProvider: OvernightEmailProvider;
  agentMailAddress: string;
  testRecipient: string;
  agentMailCliInstalled: boolean;
  agentMailVersion: string | null;
  agentMailCliPath: string;
  agentMailLoggedIn: boolean;
  agentMailConfigured: boolean;
  agentMailAuthorizedEmail: string | null;
  agentMailScopes: string[];
  agentMailDailySendQuota: number | null;
  agentMailAuthInProgress: boolean;
  agentMailPendingAuthUrl: string | null;
  agentMailLastError: string | null;
  gmailClientId: string;
  /** Write-only input buffer; cleared immediately after saving. */
  gmailClientSecretInput: string;
  gmailRedirectUri: string;
  gmailBoundEmail: string;
  gmailConnected: boolean;
  gmailConnectedAt: number | null;
  preset: OvernightMailboxPresetId;
  neteaseDomain: OvernightNeteaseDomain;
  email: string;
  imapHost: string;
  imapPort: string;
  imapSecure: boolean;
  imapUsername: string;
  mailbox: string;
  smtpHost: string;
  smtpPort: string;
  smtpSecure: boolean;
  smtpUsername: string;
  fromName: string;
  /** Write-only input buffers; NEVER populated from server responses. */
  imapPasswordInput: string;
  smtpPasswordInput: string;
  useSeparateSmtpPassword: boolean;
  triggerTag: string;
  emailIntakeMode: "unified_chief" | "factory_tag_only";
  allowedSendersText: string;
  windowMode: DaemonOvernightWindowMode;
  windowStart: string;
  windowEnd: string;
  pollIntervalMinutes: string;
  targetWorkspaceDir: string;
  agentProvider: string;
  agentModel: string;
  oracleReviewEnabled: boolean;
  localWorktreeOnlyNoPush: boolean;
  cbTaskTimeoutMinutes: string;
  cbMaxRetries: string;
  cbCooldownSeconds: string;
  cbConsecutiveFailureThreshold: string;
  cbTripPauseMinutes: string;
  cbDailyTaskCap: string;
  hasGmailClientSecret: boolean;
  hasGmailRefreshToken: boolean;
  hasImapPassword: boolean;
  hasSmtpPassword: boolean;
}

export interface OvernightMailSavePayload extends Omit<DaemonOvernightConfigPatch, "imapSmtp"> {
  emailProvider?: OvernightEmailProvider;
  agentMailAddress?: string;
  testRecipient?: string;
  imapSmtp?: Omit<Partial<DaemonOvernightImapSmtpConfigDto>, "preset"> & {
    preset?: OvernightMailboxPresetId | DaemonOvernightMailPreset;
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function detectNeteaseDomain(email: string): OvernightNeteaseDomain | null {
  const normalized = email.trim().toLowerCase();
  if (normalized.endsWith("@126.com")) return "126.com";
  if (normalized.endsWith("@163.com")) return "163.com";
  return null;
}

export function normalizeOvernightPresetId(raw: unknown): OvernightMailboxPresetId {
  if (raw === "163" || raw === "126" || raw === "netease") return "netease";
  if (
    raw === "gmail" ||
    raw === "qq" ||
    raw === "agent_mail" ||
    raw === "outlook" ||
    raw === "custom"
  ) {
    return raw;
  }
  return "qq";
}

export function extractEmailProviderFromSnapshot(
  snapshot: DaemonOvernightConfigSnapshot,
): OvernightEmailProvider {
  const cfg = asRecord(snapshot.config);
  const rawProvider = cfg?.["emailProvider"];
  if (
    rawProvider === "agent_mail" ||
    rawProvider === "gmail_oauth2" ||
    rawProvider === "imap_smtp"
  ) {
    return rawProvider;
  }
  if (snapshot.config.mode === "gmail-oauth2" && hasSavedGmailOAuthConfig(snapshot)) {
    return "gmail_oauth2";
  }
  const rawPreset = asRecord(snapshot.config.imapSmtp)?.["preset"];
  if (rawPreset === "agent_mail") {
    return "agent_mail";
  }
  return "imap_smtp";
}

export function extractAgentMailStatusFromSnapshot(
  snapshot: DaemonOvernightConfigSnapshot,
): OvernightAgentMailStatus {
  const root = asRecord(snapshot);
  const am = asRecord(root?.["agentMail"]);
  const cfg = asRecord(snapshot.config);
  const persistedAddr =
    typeof cfg?.["agentMailAddress"] === "string" ? cfg["agentMailAddress"].trim() : "";
  const authorizedEmail =
    typeof am?.["authorizedEmail"] === "string" && am["authorizedEmail"].trim().length > 0
      ? am["authorizedEmail"].trim()
      : typeof am?.["address"] === "string" && am["address"].trim().length > 0
        ? am["address"].trim()
        : persistedAddr || null;
  const cliPath =
    typeof am?.["cliPath"] === "string" && am["cliPath"].trim().length > 0
      ? am["cliPath"].trim()
      : typeof am?.["binaryPath"] === "string" && am["binaryPath"].trim().length > 0
        ? am["binaryPath"].trim()
        : undefined;
  const cliInstalled = am?.["cliInstalled"] === true || am?.["installed"] === true;
  const version =
    typeof am?.["version"] === "string" && am["version"].trim().length > 0
      ? am["version"].trim()
      : undefined;
  const scopes = Array.isArray(am?.["scopes"])
    ? am["scopes"].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : undefined;
  const dailySendQuota =
    typeof am?.["dailySendQuota"] === "number" && Number.isFinite(am["dailySendQuota"])
      ? am["dailySendQuota"]
      : undefined;
  const loggedIn = typeof am?.["loggedIn"] === "boolean" ? am["loggedIn"] : undefined;
  const configured = typeof am?.["configured"] === "boolean" ? am["configured"] : undefined;

  return {
    cliInstalled,
    ...(cliPath ? { cliPath } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(loggedIn !== undefined ? { loggedIn } : {}),
    ...(configured !== undefined ? { configured } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
    ...(dailySendQuota !== undefined ? { dailySendQuota } : {}),
    authorizedEmail,
    authInProgress: am?.["authInProgress"] === true,
    pendingAuthUrl:
      typeof am?.["pendingAuthUrl"] === "string" && am["pendingAuthUrl"].trim().length > 0
        ? am["pendingAuthUrl"]
        : null,
    lastError:
      typeof am?.["lastError"] === "string" && am["lastError"].trim().length > 0
        ? am["lastError"].trim()
        : null,
  };
}

export function toDaemonOvernightPatch(
  payload: OvernightMailSavePayload | Record<string, unknown>,
): DaemonOvernightConfigPatch {
  return payload as unknown as DaemonOvernightConfigPatch;
}

export function buildAgentMailActionTestPayload(
  action: OvernightAgentMailAction,
): DaemonOvernightConfigPatch {
  return toDaemonOvernightPatch({
    emailProvider: "agent_mail",
    agentMailAction: action,
  });
}

export function parseAgentMailTestResponse(
  response: DaemonOvernightMailTestResponse,
): OvernightAgentMailActionResult {
  const rec = asRecord(response);
  const nestedAm = asRecord(rec?.["agentMail"]);
  const cliPath =
    typeof rec?.["cliPath"] === "string" && rec["cliPath"].trim().length > 0
      ? rec["cliPath"].trim()
      : typeof rec?.["binaryPath"] === "string" && rec["binaryPath"].trim().length > 0
        ? rec["binaryPath"].trim()
        : typeof nestedAm?.["cliPath"] === "string" && nestedAm["cliPath"].trim().length > 0
          ? nestedAm["cliPath"].trim()
          : typeof nestedAm?.["binaryPath"] === "string" && nestedAm["binaryPath"].trim().length > 0
            ? nestedAm["binaryPath"].trim()
            : undefined;
  const version =
    typeof rec?.["version"] === "string" && rec["version"].trim().length > 0
      ? rec["version"].trim()
      : typeof nestedAm?.["version"] === "string" && nestedAm["version"].trim().length > 0
        ? nestedAm["version"].trim()
        : null;
  const authorizedEmail =
    typeof rec?.["authorizedEmail"] === "string" && rec["authorizedEmail"].trim().length > 0
      ? rec["authorizedEmail"].trim()
      : typeof rec?.["address"] === "string" && rec["address"].trim().length > 0
        ? rec["address"].trim()
        : typeof nestedAm?.["authorizedEmail"] === "string" &&
            nestedAm["authorizedEmail"].trim().length > 0
          ? nestedAm["authorizedEmail"].trim()
          : typeof nestedAm?.["address"] === "string" && nestedAm["address"].trim().length > 0
            ? nestedAm["address"].trim()
            : null;
  const authUrl =
    typeof rec?.["authUrl"] === "string" && rec["authUrl"].length > 0
      ? rec["authUrl"]
      : typeof nestedAm?.["pendingAuthUrl"] === "string" && nestedAm["pendingAuthUrl"].length > 0
        ? nestedAm["pendingAuthUrl"]
        : null;
  const installed =
    rec?.["installed"] === true ||
    nestedAm?.["cliInstalled"] === true ||
    nestedAm?.["installed"] === true;
  const loggedIn =
    rec?.["loggedIn"] === true ||
    nestedAm?.["loggedIn"] === true ||
    Boolean(installed && authorizedEmail);
  const configured =
    rec?.["configured"] === true ||
    nestedAm?.["configured"] === true ||
    Boolean(installed && authorizedEmail);
  const authInProgress = rec?.["authInProgress"] === true || nestedAm?.["authInProgress"] === true;
  const scopes = Array.isArray(nestedAm?.["scopes"])
    ? nestedAm["scopes"].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : undefined;
  const dailySendQuota =
    typeof nestedAm?.["dailySendQuota"] === "number" && Number.isFinite(nestedAm["dailySendQuota"])
      ? nestedAm["dailySendQuota"]
      : null;

  const agentMail: OvernightAgentMailStatus | undefined = nestedAm
    ? {
        cliInstalled: nestedAm["cliInstalled"] === true || nestedAm["installed"] === true,
        installed: nestedAm["cliInstalled"] === true || nestedAm["installed"] === true,
        version,
        ...(cliPath ? { cliPath } : {}),
        binaryPath: cliPath ?? null,
        loggedIn,
        authorizedEmail,
        address: authorizedEmail,
        configured,
        ...(scopes && scopes.length > 0 ? { scopes } : {}),
        dailySendQuota,
        authInProgress,
        pendingAuthUrl: authUrl,
        lastError:
          typeof nestedAm["lastError"] === "string" && nestedAm["lastError"].trim().length > 0
            ? nestedAm["lastError"].trim()
            : null,
      }
    : undefined;

  return {
    ok: response.ok,
    installed,
    version,
    ...(cliPath ? { cliPath } : {}),
    binaryPath: cliPath ?? null,
    loggedIn,
    configured,
    authorizedEmail,
    address: authorizedEmail,
    authUrl,
    authInProgress,
    stdout: typeof rec?.["stdout"] === "string" ? rec["stdout"] : "",
    stderr: typeof rec?.["stderr"] === "string" ? rec["stderr"] : "",
    message: response.message,
    ...(agentMail ? { agentMail } : {}),
  };
}

export function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveGmailOAuthRedirectUri(options: {
  readonly draftRedirectUri?: string | null;
  readonly daemonBaseUrl?: string | null;
}): string {
  const explicit = options.draftRedirectUri?.trim();
  if (explicit) return explicit;
  const normalizedBase = options.daemonBaseUrl?.trim().replace(/\/+$/, "");
  const origin = normalizedBase || DEFAULT_DAEMON_ORIGIN;
  return `${origin}${GMAIL_OAUTH_CALLBACK_PATH}`;
}

export function hasSavedGmailOAuthConfig(snapshot: DaemonOvernightConfigSnapshot): boolean {
  return (
    snapshot.config.gmail.connected ||
    Boolean(snapshot.config.gmail.clientId.trim()) ||
    snapshot.secrets.hasGmailClientSecret ||
    snapshot.secrets.hasGmailRefreshToken
  );
}

export function evaluateGmailOAuthReadiness(
  draft: Pick<
    OvernightFactoryDraft,
    "gmailClientId" | "gmailClientSecretInput" | "hasGmailClientSecret"
  >,
): {
  readonly clientIdReady: boolean;
  readonly clientSecretReady: boolean;
  readonly canStartOAuth: boolean;
} {
  const clientIdReady = draft.gmailClientId.trim().length > 0;
  const clientSecretReady =
    draft.gmailClientSecretInput.trim().length > 0 || draft.hasGmailClientSecret;
  return {
    clientIdReady,
    clientSecretReady,
    canStartOAuth: clientIdReady && clientSecretReady,
  };
}

export function toggleTutorialStepCompletion(
  completedSteps: ReadonlyArray<GmailOAuthTutorialStepNumber>,
  step: GmailOAuthTutorialStepNumber,
): GmailOAuthTutorialStepNumber[] {
  if (completedSteps.includes(step)) {
    return completedSteps.filter((item) => item !== step);
  }
  return [...completedSteps, step].sort((a, b) => a - b);
}

export function createDefaultOvernightDraft(): OvernightFactoryDraft {
  const qq = OVERNIGHT_MAIL_PRESETS.find((item) => item.id === "qq") ?? OVERNIGHT_MAIL_PRESETS[0]!;
  return {
    enabled: false,
    emailEnabled: false,
    mode: "imap",
    emailProvider: "imap_smtp",
    agentMailAddress: "",
    testRecipient: "",
    agentMailCliInstalled: false,
    agentMailVersion: null,
    agentMailCliPath: "",
    agentMailLoggedIn: false,
    agentMailConfigured: false,
    agentMailAuthorizedEmail: null,
    agentMailScopes: [],
    agentMailDailySendQuota: null,
    agentMailAuthInProgress: false,
    agentMailPendingAuthUrl: null,
    agentMailLastError: null,
    gmailClientId: "",
    gmailClientSecretInput: "",
    gmailRedirectUri: "",
    gmailBoundEmail: "",
    gmailConnected: false,
    gmailConnectedAt: null,
    preset: "qq",
    neteaseDomain: "163.com",
    email: "",
    imapHost: qq.imapHost,
    imapPort: String(qq.imapPort),
    imapSecure: qq.imapSecure,
    imapUsername: "",
    mailbox: "INBOX",
    smtpHost: qq.smtpHost,
    smtpPort: String(qq.smtpPort),
    smtpSecure: qq.smtpSecure,
    smtpUsername: "",
    fromName: "Prismux Overnight Factory",
    imapPasswordInput: "",
    smtpPasswordInput: "",
    useSeparateSmtpPassword: false,
    triggerTag: "#factory",
    emailIntakeMode: "unified_chief",
    allowedSendersText: "",
    windowMode: "scheduled",
    windowStart: "23:00",
    windowEnd: "07:00",
    pollIntervalMinutes: "5",
    targetWorkspaceDir: "",
    agentProvider: "chief",
    agentModel: "",
    oracleReviewEnabled: true,
    localWorktreeOnlyNoPush: true,
    cbTaskTimeoutMinutes: "15",
    cbMaxRetries: "3",
    cbCooldownSeconds: "120",
    cbConsecutiveFailureThreshold: "3",
    cbTripPauseMinutes: "30",
    cbDailyTaskCap: "10",
    hasGmailClientSecret: false,
    hasGmailRefreshToken: false,
    hasImapPassword: false,
    hasSmtpPassword: false,
  };
}

export function formatAllowedSendersInput(senders: readonly string[]): string {
  return senders.join("\n");
}

export function parseAllowedSendersInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n,;]+/)) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed.length > 0 && trimmed.includes("@") && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function hydrateOvernightDraftFromSnapshot(
  snapshot: DaemonOvernightConfigSnapshot,
): OvernightFactoryDraft {
  const { config, secrets } = snapshot;
  const rawEmailProvider = extractEmailProviderFromSnapshot(snapshot);
  const agentMail = extractAgentMailStatusFromSnapshot(snapshot);
  const cfgRecord = asRecord(config);
  const rawAgentMailAddr =
    typeof cfgRecord?.["agentMailAddress"] === "string" ? cfgRecord["agentMailAddress"].trim() : "";
  const rawTestRecipient =
    typeof cfgRecord?.["testRecipient"] === "string" ? cfgRecord["testRecipient"].trim() : "";

  const imapConfiguredOnDisk = Boolean(config.imapSmtp.email.trim()) || secrets.hasImapPassword;
  const gmailConfiguredOnDisk = hasSavedGmailOAuthConfig(snapshot);
  const agentMailReadyOnDisk = Boolean(agentMail.cliInstalled && agentMail.authorizedEmail);

  // If the user installed & logged in `agently-cli` (even outside Prismux!) and has not
  // configured IMAP/SMTP or Gmail OAuth2 yet, automatically surface Agent Mail as active & configured!
  const autoPromoteAgentMail =
    rawEmailProvider === "imap_smtp" &&
    !imapConfiguredOnDisk &&
    !gmailConfiguredOnDisk &&
    agentMailReadyOnDisk;

  const emailProvider: OvernightEmailProvider = autoPromoteAgentMail
    ? "agent_mail"
    : rawEmailProvider;

  // Unconfigured snapshots always land on Generic IMAP/SMTP ("imap"), while already-saved
  // Gmail OAuth2 setups stay on "gmail-oauth2" untouched.
  const effectiveMode: DaemonOvernightInboundMode =
    emailProvider === "gmail_oauth2"
      ? "gmail-oauth2"
      : config.mode === "gmail-oauth2" && !gmailConfiguredOnDisk
        ? "imap"
        : config.mode;

  const rawPreset = asRecord(config.imapSmtp)?.["preset"];
  const normalizedPreset: OvernightMailboxPresetId =
    emailProvider === "agent_mail" ? "agent_mail" : normalizeOvernightPresetId(rawPreset);

  const detectedFromEmail = detectNeteaseDomain(config.imapSmtp.email);
  const neteaseDomain: OvernightNeteaseDomain =
    rawPreset === "126" ||
    detectedFromEmail === "126.com" ||
    config.imapSmtp.imapHost.toLowerCase().includes("126.com")
      ? "126.com"
      : "163.com";

  const resolvedAgentMailAddr = rawAgentMailAddr || agentMail.authorizedEmail || "";

  return {
    enabled: config.enabled,
    emailEnabled: typeof config.emailEnabled === "boolean" ? config.emailEnabled : config.enabled,
    mode: effectiveMode,
    emailProvider: effectiveMode === "gmail-oauth2" ? "gmail_oauth2" : emailProvider,
    agentMailAddress: resolvedAgentMailAddr,
    testRecipient: rawTestRecipient,
    agentMailCliInstalled: agentMail.cliInstalled,
    agentMailVersion: agentMail.version ?? null,
    agentMailCliPath: agentMail.cliPath ?? "",
    agentMailLoggedIn: Boolean(
      agentMail.loggedIn || (agentMail.cliInstalled && resolvedAgentMailAddr),
    ),
    agentMailConfigured: Boolean(
      agentMail.configured || (agentMail.cliInstalled && resolvedAgentMailAddr),
    ),
    agentMailAuthorizedEmail: agentMail.authorizedEmail,
    agentMailScopes: agentMail.scopes ? [...agentMail.scopes] : [],
    agentMailDailySendQuota: agentMail.dailySendQuota ?? null,
    agentMailAuthInProgress: agentMail.authInProgress,
    agentMailPendingAuthUrl: agentMail.pendingAuthUrl,
    agentMailLastError: agentMail.lastError,
    gmailClientId: config.gmail.clientId,
    gmailClientSecretInput: "",
    gmailRedirectUri: config.gmail.redirectUri,
    gmailBoundEmail: config.gmail.boundEmail,
    gmailConnected: config.gmail.connected,
    gmailConnectedAt: config.gmail.connectedAt,
    preset: normalizedPreset,
    neteaseDomain,
    email: config.imapSmtp.email,
    imapHost: config.imapSmtp.imapHost,
    imapPort: String(config.imapSmtp.imapPort),
    imapSecure: config.imapSmtp.imapSecure,
    imapUsername: config.imapSmtp.imapUsername,
    mailbox: config.imapSmtp.mailbox || "INBOX",
    smtpHost: config.imapSmtp.smtpHost,
    smtpPort: String(config.imapSmtp.smtpPort),
    smtpSecure: config.imapSmtp.smtpSecure,
    smtpUsername: config.imapSmtp.smtpUsername,
    fromName: config.imapSmtp.fromName || "Prismux Overnight Factory",
    imapPasswordInput: "",
    smtpPasswordInput: "",
    useSeparateSmtpPassword: config.imapSmtp.useSeparateSmtpPassword === true,
    triggerTag: config.strategy.triggerTag || "#factory",
    emailIntakeMode:
      config.strategy.emailIntakeMode === "factory_tag_only" ? "factory_tag_only" : "unified_chief",
    allowedSendersText: formatAllowedSendersInput(config.strategy.allowedSenders),
    windowMode: config.strategy.windowMode,
    windowStart: config.strategy.windowStart || "23:00",
    windowEnd: config.strategy.windowEnd || "07:00",
    pollIntervalMinutes: String(config.strategy.pollIntervalMinutes || 5),
    targetWorkspaceDir: config.strategy.targetWorkspaceDir,
    agentProvider: normalizeOvernightAgentProviderId(config.strategy.agentProvider),
    agentModel: config.strategy.agentModel || "",
    oracleReviewEnabled: config.strategy.oracleReviewEnabled,
    localWorktreeOnlyNoPush: config.strategy.localWorktreeOnlyNoPush,
    cbTaskTimeoutMinutes: String(config.strategy.circuitBreaker?.taskTimeoutMinutes ?? 15),
    cbMaxRetries: String(config.strategy.circuitBreaker?.maxRetries ?? 3),
    cbCooldownSeconds: String(config.strategy.circuitBreaker?.cooldownSeconds ?? 120),
    cbConsecutiveFailureThreshold: String(
      config.strategy.circuitBreaker?.consecutiveFailureThreshold ?? 3,
    ),
    cbTripPauseMinutes: String(config.strategy.circuitBreaker?.tripPauseMinutes ?? 30),
    cbDailyTaskCap: String(config.strategy.circuitBreaker?.dailyTaskCap ?? 10),
    hasGmailClientSecret: secrets.hasGmailClientSecret,
    hasGmailRefreshToken: secrets.hasGmailRefreshToken,
    hasImapPassword: secrets.hasImapPassword,
    hasSmtpPassword: secrets.hasSmtpPassword,
  };
}

export function applyNeteaseDomain(
  draft: OvernightFactoryDraft,
  domain: OvernightNeteaseDomain,
): OvernightFactoryDraft {
  const spec = NETEASE_DOMAIN_PRESETS[domain];
  return {
    ...draft,
    mode: "imap",
    emailProvider: "imap_smtp",
    preset: "netease",
    neteaseDomain: domain,
    imapHost: spec.imapHost,
    imapPort: String(spec.imapPort),
    imapSecure: spec.imapSecure,
    smtpHost: spec.smtpHost,
    smtpPort: String(spec.smtpPort),
    smtpSecure: spec.smtpSecure,
  };
}

export function applyOvernightEmailInput(
  draft: OvernightFactoryDraft,
  nextEmail: string,
): OvernightFactoryDraft {
  const base: OvernightFactoryDraft = {
    ...draft,
    email: nextEmail,
    imapUsername: nextEmail,
    smtpUsername: nextEmail,
  };
  if (draft.preset === "custom" || draft.preset === "agent_mail") {
    return base;
  }
  const detectedDomain = detectNeteaseDomain(nextEmail);
  if (detectedDomain !== null) {
    return applyNeteaseDomain(base, detectedDomain);
  }
  return base;
}

export function applyOvernightMailPreset(
  draft: OvernightFactoryDraft,
  presetId: OvernightMailboxPresetId | DaemonOvernightMailPreset | "126",
): OvernightFactoryDraft {
  if (presetId === "163") {
    return applyNeteaseDomain(draft, "163.com");
  }
  if (presetId === "126") {
    return applyNeteaseDomain(draft, "126.com");
  }
  if (presetId === "netease") {
    const inferred = detectNeteaseDomain(draft.email) ?? draft.neteaseDomain;
    return applyNeteaseDomain(draft, inferred);
  }
  if (presetId === "agent_mail") {
    return {
      ...draft,
      mode: "imap",
      emailProvider: "agent_mail",
      preset: "agent_mail",
    };
  }
  const preset = OVERNIGHT_MAIL_PRESETS.find((item) => item.id === presetId);
  if (!preset) return draft;
  if (presetId === "custom") {
    return {
      ...draft,
      mode: "imap",
      emailProvider: "imap_smtp",
      preset: "custom",
    };
  }
  return {
    ...draft,
    mode: "imap",
    emailProvider: "imap_smtp",
    preset: presetId,
    imapHost: preset.imapHost,
    imapPort: String(preset.imapPort),
    imapSecure: preset.imapSecure,
    smtpHost: preset.smtpHost,
    smtpPort: String(preset.smtpPort),
    smtpSecure: preset.smtpSecure,
  };
}

function parsePortNumber(raw: string, fallback: number): number {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function parsePollMinutes(raw: string, fallback = 5): number {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1440, Math.max(1, n));
}

/**
 * Builds a write-only sanitized config update payload:
 * - Only attaches non-empty secret strings so sealed secrets on disk are never cleared unintentionally.
 * - Never includes blank password fields in serialized JSON.
 */
export function buildOvernightMailSavePayload(
  draft: OvernightFactoryDraft,
  testRecipientOverride?: string,
): OvernightMailSavePayload {
  const secrets: NonNullable<DaemonOvernightConfigPatch["secrets"]> = {};
  if (draft.gmailClientSecretInput.trim().length > 0) {
    secrets.gmailClientSecret = draft.gmailClientSecretInput.trim();
  }
  if (draft.imapPasswordInput.trim().length > 0) {
    secrets.imapPassword = draft.imapPasswordInput.trim();
  }
  if (draft.useSeparateSmtpPassword && draft.smtpPasswordInput.trim().length > 0) {
    secrets.smtpPassword = draft.smtpPasswordInput.trim();
  }

  const resolvedProvider: OvernightEmailProvider =
    draft.mode === "gmail-oauth2"
      ? "gmail_oauth2"
      : draft.preset === "agent_mail" || draft.emailProvider === "agent_mail"
        ? "agent_mail"
        : "imap_smtp";
  const resolvedTestRecipient = (
    testRecipientOverride !== undefined ? testRecipientOverride : draft.testRecipient
  ).trim();

  return {
    mode: resolvedProvider === "gmail_oauth2" ? "gmail-oauth2" : "imap",
    emailProvider: resolvedProvider,
    agentMailAddress: (draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim(),
    testRecipient: resolvedTestRecipient,
    gmail: {
      clientId: draft.gmailClientId.trim(),
      redirectUri: draft.gmailRedirectUri.trim(),
      boundEmail: draft.gmailBoundEmail.trim(),
    },
    imapSmtp: {
      preset: draft.preset,
      email: draft.email.trim(),
      imapHost: draft.imapHost.trim(),
      imapPort: parsePortNumber(draft.imapPort, 993),
      imapSecure: draft.imapSecure,
      imapUsername: draft.imapUsername.trim() || draft.email.trim(),
      mailbox: draft.mailbox.trim() || "INBOX",
      smtpHost: draft.smtpHost.trim(),
      smtpPort: parsePortNumber(draft.smtpPort, draft.smtpSecure ? 465 : 587),
      smtpSecure: draft.smtpSecure,
      smtpUsername: draft.smtpUsername.trim() || draft.email.trim(),
      fromName: draft.fromName.trim() || "Prismux Overnight Factory",
      useSeparateSmtpPassword: draft.useSeparateSmtpPassword,
    },
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
  };
}

function parseClampedInt(raw: string, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function buildOvernightEmailPolicySavePayload(
  draft: OvernightFactoryDraft,
): DaemonOvernightConfigPatch {
  return {
    emailEnabled: draft.emailEnabled,
    strategy: {
      emailIntakeMode: draft.emailIntakeMode,
      allowedSenders: parseAllowedSendersInput(draft.allowedSendersText),
      pollIntervalMinutes: parsePollMinutes(draft.pollIntervalMinutes, 5),
    },
  };
}

export function buildOvernightStrategySavePayload(
  draft: OvernightFactoryDraft,
): DaemonOvernightConfigPatch {
  return {
    enabled: draft.enabled,
    strategy: {
      triggerTag: draft.triggerTag.trim() || "#factory",
      emailIntakeMode: draft.emailIntakeMode,
      allowedSenders: parseAllowedSendersInput(draft.allowedSendersText),
      windowMode: draft.windowMode,
      windowStart: draft.windowStart.trim() || "23:00",
      windowEnd: draft.windowEnd.trim() || "07:00",
      pollIntervalMinutes: parsePollMinutes(draft.pollIntervalMinutes, 5),
      targetWorkspaceDir: draft.targetWorkspaceDir.trim(),
      agentProvider: normalizeOvernightAgentProviderId(draft.agentProvider),
      agentModel: draft.agentModel.trim(),
      oracleReviewEnabled: draft.oracleReviewEnabled,
      localWorktreeOnlyNoPush: draft.localWorktreeOnlyNoPush,
      circuitBreaker: {
        taskTimeoutMinutes: parseClampedInt(draft.cbTaskTimeoutMinutes, 15, 1, 60),
        maxRetries: parseClampedInt(draft.cbMaxRetries, 3, 0, 5),
        cooldownSeconds: parseClampedInt(draft.cbCooldownSeconds, 120, 0, 3600),
        consecutiveFailureThreshold: parseClampedInt(
          draft.cbConsecutiveFailureThreshold,
          3,
          1,
          10,
        ),
        tripPauseMinutes: parseClampedInt(draft.cbTripPauseMinutes, 30, 5, 240),
        dailyTaskCap: parseClampedInt(draft.cbDailyTaskCap, 10, 1, 50),
      },
    },
  };
}

export function isMailChannelConfigured(draft: OvernightFactoryDraft): boolean {
  if (draft.mode === "gmail-oauth2" || draft.emailProvider === "gmail_oauth2") {
    return (
      draft.gmailConnected || Boolean(draft.gmailClientId.trim() && draft.hasGmailClientSecret)
    );
  }
  if (draft.preset === "agent_mail" || draft.emailProvider === "agent_mail") {
    return Boolean((draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim());
  }
  return Boolean(draft.email.trim() && draft.imapHost.trim() && draft.hasImapPassword);
}

export type OvernightMailSectionViewMode =
  | "agent_mail_verified_compact"
  | "expanded_setup"
  | "collapsed_summary";

export type OvernightAgentMailVerificationDraft = Pick<
  OvernightFactoryDraft,
  | "mode"
  | "emailProvider"
  | "preset"
  | "agentMailCliInstalled"
  | "agentMailLoggedIn"
  | "agentMailConfigured"
  | "agentMailAuthorizedEmail"
  | "agentMailAddress"
  | "agentMailAuthInProgress"
  | "agentMailPendingAuthUrl"
>;

/**
 * Returns true when Tencent Agent Mail (`agently-cli`) is the active mail channel AND has
 * completed CLI installation, login, and identity verification (with no OAuth browser login
 * currently in progress).
 */
export function isAgentMailVerified(draft: OvernightAgentMailVerificationDraft): boolean {
  const isAgentMail =
    draft.mode === "imap" &&
    (draft.preset === "agent_mail" || draft.emailProvider === "agent_mail");
  if (!isAgentMail) {
    return false;
  }
  if (draft.agentMailAuthInProgress || Boolean(draft.agentMailPendingAuthUrl?.trim())) {
    return false;
  }
  const activeEmail = (draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim();
  if (!activeEmail) {
    return false;
  }
  return Boolean(
    draft.agentMailCliInstalled &&
    (draft.agentMailLoggedIn ||
      draft.agentMailConfigured ||
      Boolean(draft.agentMailAuthorizedEmail?.trim())),
  );
}

/**
 * Auto-collapses verified Agent Mail onboarding into the compact test-only pathway unless
 * the user explicitly expanded setup (`userExpandedSetup: true`) to edit or switch mailboxes.
 */
export function shouldAutoCollapseAgentMailSetup(input: {
  readonly draft: OvernightAgentMailVerificationDraft;
  readonly userExpandedSetup: boolean;
}): boolean {
  if (input.userExpandedSetup) {
    return false;
  }
  return isAgentMailVerified(input.draft);
}

/**
 * Resolves the active render mode of the Mail Channel section:
 * - `"agent_mail_verified_compact"`: Verified Agent Mail auto-collapsed (compact summary + test pathway only).
 * - `"expanded_setup"`: Full onboarding / preset / IMAP / Gmail OAuth2 setup + inline test pathway.
 * - `"collapsed_summary"`: Compact unconfigured/collapsed summary bar.
 */
export function resolveMailSectionViewMode(input: {
  readonly draft: OvernightAgentMailVerificationDraft;
  readonly mailExpanded: boolean;
  readonly userExpandedSetup: boolean;
}): OvernightMailSectionViewMode {
  if (
    shouldAutoCollapseAgentMailSetup({
      draft: input.draft,
      userExpandedSetup: input.userExpandedSetup,
    })
  ) {
    return "agent_mail_verified_compact";
  }
  return input.mailExpanded ? "expanded_setup" : "collapsed_summary";
}

/**
 * Pure state transition when clicking the Mail Channel expand/collapse toggle button.
 * Expanding a verified Agent Mail card locks `userExpandedSetup: true` so background refreshes
 * never re-collapse while the user is editing; collapsing returns cleanly to the compact verified bar.
 */
export function toggleMailSectionState(input: {
  readonly draft: OvernightAgentMailVerificationDraft;
  readonly mailExpanded: boolean;
  readonly userExpandedSetup: boolean;
}): { readonly mailExpanded: boolean; readonly userExpandedSetup: boolean } {
  const verified = isAgentMailVerified(input.draft);
  const autoCollapsed = shouldAutoCollapseAgentMailSetup({
    draft: input.draft,
    userExpandedSetup: input.userExpandedSetup,
  });

  if (autoCollapsed) {
    return { mailExpanded: true, userExpandedSetup: true };
  }
  if (verified && input.mailExpanded) {
    return { mailExpanded: true, userExpandedSetup: false };
  }
  return {
    mailExpanded: !input.mailExpanded,
    userExpandedSetup: false,
  };
}

export function isValidPersistedTestRecipient(
  raw: string,
  options: { readonly strictDomain?: boolean } = {},
): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  if (/\s/.test(trimmed)) return false;
  if (options.strictDomain) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  }
  return trimmed.includes("@");
}

export function resolveFallbackTestRecipient(draft: OvernightFactoryDraft): string {
  if (draft.mode === "gmail-oauth2" || draft.emailProvider === "gmail_oauth2") {
    if (draft.gmailBoundEmail.trim()) return draft.gmailBoundEmail.trim();
  } else if (draft.preset === "agent_mail" || draft.emailProvider === "agent_mail") {
    const addr = (draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim();
    if (addr) return addr;
  } else if (draft.email.trim()) {
    return draft.email.trim();
  }
  const senders = parseAllowedSendersInput(draft.allowedSendersText);
  return senders.find((s) => !s.startsWith("*@")) ?? "";
}

export function resolveDefaultTestRecipient(draft: OvernightFactoryDraft): string {
  const persisted = draft.testRecipient.trim();
  if (persisted) return persisted;
  return resolveFallbackTestRecipient(draft);
}

export function resolveNextTestRecipientInputOnSnapshot(input: {
  readonly currentInput: string;
  readonly isDirty: boolean;
  readonly userCleared: boolean;
  readonly nextDraft: OvernightFactoryDraft;
}): {
  readonly nextInput: string;
  readonly clearDirty: boolean;
  readonly clearUserCleared: boolean;
} {
  const persisted = input.nextDraft.testRecipient.trim();
  if (input.isDirty) {
    return {
      nextInput: input.currentInput,
      clearDirty: persisted === input.currentInput.trim(),
      clearUserCleared: false,
    };
  }
  if (persisted.length > 0) {
    return {
      nextInput: persisted,
      clearDirty: false,
      clearUserCleared: true,
    };
  }
  if (input.userCleared || input.currentInput.trim().length > 0) {
    return {
      nextInput: input.currentInput,
      clearDirty: false,
      clearUserCleared: false,
    };
  }
  return {
    nextInput: resolveDefaultTestRecipient(input.nextDraft),
    clearDirty: false,
    clearUserCleared: false,
  };
}

export function resolveNextTestRecipientInputOnBackgroundSync(input: {
  readonly currentInput: string;
  readonly isDirty: boolean;
  readonly userCleared: boolean;
  readonly snapshotTestRecipient?: string | null;
  readonly agentMailAuthorizedEmail?: string | null;
}): string {
  if (input.isDirty || input.userCleared || input.currentInput.trim().length > 0) {
    return input.currentInput;
  }
  const persisted = input.snapshotTestRecipient?.trim() ?? "";
  if (persisted.length > 0) {
    return persisted;
  }
  return input.agentMailAuthorizedEmail?.trim() ?? "";
}

export function resolveEffectiveTestRecipientForSave(input: {
  readonly currentInput: string;
  readonly isDirty: boolean;
  readonly userCleared: boolean;
  readonly lastPersisted: string;
}): string {
  const trimmed = input.currentInput.trim();
  if (trimmed.length === 0 && input.userCleared) {
    return "";
  }
  if (input.isDirty && isValidPersistedTestRecipient(trimmed)) {
    return trimmed;
  }
  return input.lastPersisted.trim();
}

export function resolveTestReportRecipientState(input: {
  readonly currentInput: string;
  readonly isDirty: boolean;
  readonly userCleared: boolean;
  readonly lastPersisted: string;
  readonly fallbackRecipient: string;
  readonly hasConfiguredMailboxAddr: boolean;
}): {
  readonly explicitInput: string;
  readonly hasCustomRecipient: boolean;
  readonly effectiveTestRecipient: string;
  readonly recipientToPass: string;
} {
  const explicitInput = input.currentInput.trim();
  const persisted = input.lastPersisted.trim();
  if (explicitInput.length === 0 && input.userCleared) {
    return {
      explicitInput: "",
      hasCustomRecipient: false,
      effectiveTestRecipient: "",
      recipientToPass: !input.hasConfiguredMailboxAddr ? input.fallbackRecipient : "",
    };
  }
  const hasCustomRecipient =
    explicitInput.length > 0 &&
    (input.isDirty || persisted.length > 0 || explicitInput !== input.fallbackRecipient);
  const validExplicitCustom =
    hasCustomRecipient && isValidPersistedTestRecipient(explicitInput) && explicitInput.length > 0;
  const effectiveTestRecipient = validExplicitCustom ? explicitInput : persisted;
  const recipientToPass = hasCustomRecipient
    ? explicitInput
    : !input.hasConfiguredMailboxAddr
      ? explicitInput || input.fallbackRecipient
      : "";
  return {
    explicitInput,
    hasCustomRecipient,
    effectiveTestRecipient,
    recipientToPass,
  };
}

export type OvernightChecklistStepStatus = "passed" | "pending" | "warning" | "error";

export interface OvernightConnectionChecklistStep {
  readonly id: "credentials" | "inbound" | "outbound" | "ready";
  readonly label: string;
  readonly status: OvernightChecklistStepStatus;
  readonly detail: string;
}

export function buildOvernightConnectionChecklist(
  draft: OvernightFactoryDraft,
  testResult: DaemonOvernightMailTestResponse | null,
): readonly OvernightConnectionChecklistStep[] {
  const configured = isMailChannelConfigured(draft);
  const isAgentMail =
    draft.mode === "imap" &&
    (draft.preset === "agent_mail" || draft.emailProvider === "agent_mail");
  const isGmail = draft.mode === "gmail-oauth2" || draft.emailProvider === "gmail_oauth2";
  const agentEmail = (draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim();

  const credStep: OvernightConnectionChecklistStep = isAgentMail
    ? configured
      ? {
          id: "credentials",
          label: "CLI / 身份检测",
          status: "passed",
          detail: `已配置 · ${agentEmail}${draft.agentMailVersion ? ` (v${draft.agentMailVersion})` : ""}`,
        }
      : draft.agentMailCliInstalled
        ? {
            id: "credentials",
            label: "CLI / 身份检测",
            status: "warning",
            detail: `已安装 CLI${draft.agentMailVersion ? ` v${draft.agentMailVersion}` : ""} · 待授权登录`,
          }
        : {
            id: "credentials",
            label: "CLI / 身份检测",
            status: "pending",
            detail: "未检测到 agently-cli",
          }
    : isGmail
      ? draft.gmailConnected && draft.hasGmailRefreshToken
        ? {
            id: "credentials",
            label: "OAuth 凭据",
            status: "passed",
            detail: `已配置 · ${draft.gmailBoundEmail || "Gmail 已绑定"}`,
          }
        : {
            id: "credentials",
            label: "OAuth 凭据",
            status: "pending",
            detail: "待完成 Google 浏览器授权",
          }
      : configured
        ? {
            id: "credentials",
            label: "账号 / 授权码",
            status: "passed",
            detail: `已配置 · ${draft.email}`,
          }
        : {
            id: "credentials",
            label: "账号 / 授权码",
            status: "pending",
            detail: draft.email.trim() ? "待保存邮箱授权码" : "待填写邮箱与授权码",
          };

  const matchesCurrentProvider =
    testResult !== null &&
    (isAgentMail
      ? testResult.emailProvider === "agent_mail"
      : isGmail
        ? testResult.mode === "gmail-oauth2"
        : testResult.mode === "imap" && testResult.emailProvider !== "agent_mail");

  const inboundStep: OvernightConnectionChecklistStep = matchesCurrentProvider
    ? {
        id: "inbound",
        label: "收信连通",
        status: testResult.inbound.ok ? "passed" : "error",
        detail: testResult.inbound.ok
          ? `通过 (${testResult.inbound.latencyMs}ms)`
          : testResult.inbound.message,
      }
    : {
        id: "inbound",
        label: "收信连通",
        status: configured ? "passed" : "pending",
        detail: configured ? "凭据就绪 · 可测试校验" : "等待配置",
      };

  const outboundStep: OvernightConnectionChecklistStep = matchesCurrentProvider
    ? {
        id: "outbound",
        label: "发信连通",
        status: testResult.outbound.ok ? "passed" : "error",
        detail: testResult.outbound.ok
          ? `通过 (${testResult.outbound.latencyMs}ms)`
          : testResult.outbound.message,
      }
    : {
        id: "outbound",
        label: "发信连通",
        status: configured ? "passed" : "pending",
        detail: configured ? "发信就绪 · 可发送测试邮件" : "等待配置",
      };

  const allOk =
    credStep.status === "passed" &&
    inboundStep.status === "passed" &&
    outboundStep.status === "passed";
  const hasErr = inboundStep.status === "error" || outboundStep.status === "error";

  const readyStep: OvernightConnectionChecklistStep = {
    id: "ready",
    label: "工场就绪",
    status: hasErr ? "error" : allOk ? "passed" : "pending",
    detail: hasErr
      ? "请先修复收发通道异常"
      : allOk
        ? draft.enabled
          ? "已就绪 · 自动值守运行中"
          : "邮箱已就绪 · 可立即执行或开启自动值守"
        : "完成邮箱配置后即可收发早报",
  };

  return [credStep, inboundStep, outboundStep, readyStep];
}

export function shouldDefaultExpandMailChannel(
  snapshot: DaemonOvernightConfigSnapshot,
  standalone = false,
): boolean {
  if (standalone) {
    return true;
  }
  const provider = extractEmailProviderFromSnapshot(snapshot);
  const am = extractAgentMailStatusFromSnapshot(snapshot);
  if (provider === "agent_mail" || (am.cliInstalled && am.authorizedEmail)) {
    return Boolean(am.authorizedEmail || am.cliInstalled);
  }
  if (snapshot.config.mode === "gmail-oauth2") {
    return hasSavedGmailOAuthConfig(snapshot);
  }
  return Boolean(snapshot.config.imapSmtp.email.trim()) || snapshot.secrets.hasImapPassword;
}

export function shouldDefaultExpandStrategy(snapshot: DaemonOvernightConfigSnapshot): boolean {
  return (
    snapshot.config.enabled ||
    snapshot.config.strategy.allowedSenders.length > 0 ||
    Boolean(snapshot.config.strategy.targetWorkspaceDir.trim())
  );
}

export function formatOvernightExecutionStageLabel(
  stage: DaemonOvernightExecutionStage | undefined,
): string {
  switch (stage) {
    case "queued":
      return "排队中";
    case "preparing_worktree":
      return "准备工作树";
    case "running_agent":
      return "代理编码中";
    case "verifying":
      return "验收测试";
    case "reporting":
      return "生成早报";
    case "completed":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已取消";
    default:
      return "就绪";
  }
}

export function formatOvernightRunStatusBadge(status: DaemonOvernightRunStatus): {
  readonly label: string;
  readonly variant: "success" | "error" | "warning" | "secondary";
} {
  switch (status) {
    case "queued":
      return { label: "排队中", variant: "secondary" };
    case "running":
      return { label: "执行中", variant: "warning" };
    case "completed":
      return { label: "已完成", variant: "success" };
    case "failed":
      return { label: "执行失败", variant: "error" };
    case "cancelled":
      return { label: "已取消", variant: "secondary" };
    case "blocked_whitelist":
      return { label: "白名单拦截", variant: "warning" };
    case "blocked_policy":
      return { label: "策略拦截", variant: "error" };
    case "awaiting_human_confirmation":
      return { label: "待人工确认", variant: "warning" };
    case "skipped":
      return { label: "已跳过", variant: "secondary" };
  }
}

export function formatOvernightTimestamp(timestampMs: number | null | undefined): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "尚未执行";
  }
  try {
    return new Date(timestampMs).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "-";
  }
}
