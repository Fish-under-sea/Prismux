/* oxlint-disable prismux/no-untranslated-copy -- Prismux v3 spec mandates verbatim Chinese unified personal-subscription risk waiver copy */
import { useAtomValue } from "@effect/atom-react";
import type { ServerProvider } from "@prismux/core-contracts";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  LockIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useEffect, useId, useState, type MouseEvent } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { useStableCallback } from "../hooks/useStableCallback";
import { cn } from "../lib/utils";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
  disambiguateProviderInstanceDisplayNames,
  orderItemsByConfiguredProviderOrder,
  orderProviderInstanceEntries,
  type ProviderInstanceOrderSettings,
} from "../providerInstances";
import { primaryServerProvidersAtom, primaryServerSettingsAtom } from "../state/server";
import { AgentBrandLogo, formatAgentBrandName } from "./agentBrand";
import { prismuxDaemonClient, type PrismuxDaemonClient } from "./daemonClient";
import { resolveConfiguredProviderDisplayName } from "./providerDisplayName";
import { isAntigravityThirdPartyModelSlug } from "./antigravityModelCompliance";
export { isAntigravityThirdPartyModelSlug };

export const SUBSCRIPTION_WAIVER_ENDPOINT = "/v1/security/subscription-waiver" as const;
export const PROVIDERS_PROBE_ENDPOINT = "/v1/providers/probe" as const;
export const SUBSCRIPTION_WAIVER_VERSION = "v3-unified-2026" as const;
export const WAIVER_READ_WAIT_SECONDS = 5 as const;
export const SUBSCRIPTION_WAIVER_CONFIRM_TEXT =
  "我已完整阅读并充分知晓：将 Google Antigravity、Google AI Ultra（Pi / Gemini CLI OAuth）、OpenCode、Anthropic Claude 或 OpenAI Codex 的官方个人订阅 OAuth 账号用于蜂群或跨代理自动化调用，存在违反厂商服务条款、触发限流、账号冻结及 403 封号等高风险；签署本免责不代表免疫任何平台风控，Prismux 作为纯本地工具不承担由此引发的账号或订阅损失责任，本人自愿承担全部后果。" as const;
export const SUBSCRIPTION_WAIVER_ANCHOR_ID = "subscription-risk-waiver" as const;
export const SUBSCRIPTION_WAIVER_ROUTE = "/settings/providers#subscription-risk-waiver" as const;
export const LEGACY_ANTIGRAVITY_LOCK_ANCHOR_ID = "antigravity-controlled-lock" as const;
export const SUBSCRIPTION_WAIVER_CHANGE_EVENT = "prismux:subscription-waiver-change" as const;
export const UNIFORM_API_CUSTOM_AUTH_LABEL = "API / 自定义端点注入（已放行）" as const;
export const AGY_OFFICIAL_CLI_EXEMPT_LABEL = "官方 agy CLI（Gemini 单人免签已放行）" as const;
export const CODEX_CHATGPT_EXEMPT_LABEL = "ChatGPT 订阅 OAuth（单人免签已放行）" as const;
export const GOOGLE_AI_ULTRA_EXEMPT_LABEL = "Google AI Ultra（单人协作已放行）" as const;
export const GOOGLE_PERSONAL_EXEMPT_LABEL = "Google 个人订阅 OAuth（单人协作已放行）" as const;
export const AGY_WAIVER_REQUIRED_BADGE_TEXT = "需签署免责" as const;
export const AGY_WEBHOOK_FORBIDDEN_BADGE_TEXT = "Webhook 禁止个人 AGY · 查看合规" as const;

export type ProviderProbeAuthMode =
  | "api_or_custom"
  | "subscription_oauth"
  | "local"
  | "unauthenticated";

export type ProviderProbeStatus = "ready" | "degraded" | "not_installed" | "unauthenticated";

export interface ProviderProbeSnapshot {
  readonly providerId: string;
  readonly displayName: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly binaryPath: string | null;
  readonly status: ProviderProbeStatus;
  readonly authMode: ProviderProbeAuthMode;
  readonly authSource: string;
  readonly endpoint: string | null;
  readonly authLabel: string;
  readonly checkedAt: string;
}

export interface ProvidersProbeResponse {
  readonly ok: boolean;
  readonly generatedAt: string;
  readonly providers: ReadonlyArray<ProviderProbeSnapshot>;
}

export interface SubscriptionWaiverState {
  readonly signed: boolean;
  readonly waiverVersion: string | null;
  readonly signedAt: string | null;
  readonly allowAntigravityAsControlledAgent: boolean;
  readonly allowExternalSubscriptionAgentsInSwarm: boolean;
  readonly requireDesktopConfirmationForRemoteAgy?: boolean;
  readonly defaultLocked: true;
}

export interface ProviderComplianceBlock {
  readonly badgeText: string;
  readonly tooltip?: string | undefined;
  readonly onOpenWaiver: () => void;
}

export interface AntigravityProviderLikeInput {
  readonly driverKind?: string | null | undefined;
  readonly instanceId?: string | null | undefined;
  readonly acpRegistryAgentId?: string | null | undefined;
}

export interface AgyWaiverRequiredBadgeProps {
  readonly label?: string | undefined;
  readonly title?: string | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly className?: string | undefined;
  readonly size?: "xs" | "sm" | undefined;
  readonly variant?: "inline" | "overlay" | undefined;
  readonly interactive?: boolean | undefined;
}

export function isAntigravityProviderLike(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "antigravity" ||
    normalized === "agy" ||
    normalized.startsWith("antigravity") ||
    normalized.startsWith("agy-") ||
    normalized.startsWith("agy_") ||
    normalized.startsWith("agy:") ||
    /(?:^|[:/_\-\s(])(?:antigravity|agy)(?:$|[:/_\-\s)])/.test(normalized)
  );
}

export function isAntigravityProviderInstance(
  entry: AntigravityProviderLikeInput | null | undefined,
): boolean {
  if (!entry) return false;
  return (
    isAntigravityProviderLike(entry.driverKind) ||
    isAntigravityProviderLike(entry.instanceId) ||
    isAntigravityProviderLike(entry.acpRegistryAgentId)
  );
}

/**
 * Filters Antigravity model lists across UI pickers: hides bundled third-party models
 * (such as Claude) whenever the user has not signed the unified waiver + enabled Switch A.
 */
export function filterAntigravityModelsForCompliance<T extends { readonly slug: string }>(
  models: ReadonlyArray<T>,
  waiver:
    | Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined,
): ReadonlyArray<T> {
  if (isAntigravityControlledAutomationAllowed(waiver)) {
    return models;
  }
  return models.filter((model) => !isAntigravityThirdPartyModelSlug(model.slug));
}

export function resolveAntigravityComplianceBlock(input: {
  readonly entry: AntigravityProviderLikeInput | null | undefined;
  readonly waiver: Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">;
  readonly mode: "controlled" | "unattended" | "webhook";
  readonly onOpenWaiver: () => void;
}): ProviderComplianceBlock | null {
  if (!isAntigravityProviderInstance(input.entry)) {
    return null;
  }
  if (input.mode === "webhook") {
    return {
      badgeText: AGY_WEBHOOK_FORBIDDEN_BADGE_TEXT,
      tooltip:
        "外部 Webhook 触发属于对外/多人场景，永久禁止调用个人版 Antigravity（AGY）：请改用 API / 本地引擎或查看合规说明",
      onOpenWaiver: input.onOpenWaiver,
    };
  }
  if (isAntigravityControlledAutomationAllowed(input.waiver)) {
    return null;
  }
  return {
    badgeText: AGY_WAIVER_REQUIRED_BADGE_TEXT,
    tooltip:
      "需签署免责：辅助纯文本生成与 AGY 内置第三方模型默认锁定，点击前往签署个人订阅风险免责协议",
    onOpenWaiver: input.onOpenWaiver,
  };
}

export function AgyWaiverRequiredBadge({
  label = AGY_WAIVER_REQUIRED_BADGE_TEXT,
  title = "需签署免责：点击前往签署个人订阅风险免责协议",
  onClick,
  className,
  size = "xs",
  variant = "inline",
  interactive = true,
}: AgyWaiverRequiredBadgeProps) {
  const sharedClassName = cn(
    "inline-flex shrink-0 items-center gap-1 rounded-md border font-semibold leading-tight text-destructive transition-colors",
    variant === "overlay"
      ? "border-destructive bg-background/95 shadow-xs hover:bg-destructive/10"
      : "border-destructive/90 bg-destructive/10 hover:bg-destructive/18",
    size === "sm" ? "px-2 py-0.5 text-xs" : "px-1.5 py-0.5 text-2xs",
    interactive &&
      "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-destructive/40",
    className,
  );

  if (!interactive) {
    return (
      <span data-pmx-agy-waiver-badge="true" aria-label={title} className={sharedClassName}>
        {label}
      </span>
    );
  }

  return (
    <button
      type="button"
      data-pmx-agy-waiver-badge="true"
      aria-label={title}
      className={sharedClassName}
      onMouseDown={(event) => {
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick?.(event);
      }}
    >
      {label}
    </button>
  );
}

export interface SubscriptionRiskWaiverSectionProps {
  readonly daemon?: Pick<PrismuxDaemonClient, "requestJson">;
  readonly readOnly?: boolean;
  readonly className?: string;
  readonly onWaiverChange?: (state: SubscriptionWaiverState) => void;
  readonly serverProvidersOverride?: ReadonlyArray<ServerProvider>;
  readonly settingsOverride?: ProviderInstanceOrderSettings | null;
}

const DEFAULT_WAIVER_STATE: SubscriptionWaiverState = {
  signed: false,
  waiverVersion: null,
  signedAt: null,
  allowAntigravityAsControlledAgent: false,
  allowExternalSubscriptionAgentsInSwarm: false,
  requireDesktopConfirmationForRemoteAgy: false,
  defaultLocked: true,
};

type WaiverStateListener = (state: SubscriptionWaiverState) => void;
const waiverStateListeners = new Set<WaiverStateListener>();
let cachedWaiverState: SubscriptionWaiverState = DEFAULT_WAIVER_STATE;

export function isAntigravityControlledAutomationAllowed(
  waiver:
    | Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined,
): boolean {
  return waiver?.signed === true && waiver.allowAntigravityAsControlledAgent === true;
}

export function getCachedSubscriptionWaiverState(): SubscriptionWaiverState {
  return cachedWaiverState;
}

export function publishSubscriptionWaiverState(next: SubscriptionWaiverState): void {
  const normalized = normalizeSubscriptionWaiverResponse(next);
  cachedWaiverState = normalized;
  for (const listener of waiverStateListeners) {
    listener(normalized);
  }
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function" &&
    typeof CustomEvent === "function"
  ) {
    window.dispatchEvent(
      new CustomEvent<SubscriptionWaiverState>(SUBSCRIPTION_WAIVER_CHANGE_EVENT, {
        detail: normalized,
      }),
    );
  }
}

export function subscribeSubscriptionWaiverState(listener: WaiverStateListener): () => void {
  waiverStateListeners.add(listener);
  return () => {
    waiverStateListeners.delete(listener);
  };
}

export function resetSubscriptionWaiverStateCache(): void {
  cachedWaiverState = DEFAULT_WAIVER_STATE;
}

export function useSubscriptionWaiverState(
  daemon: Pick<PrismuxDaemonClient, "requestJson"> = prismuxDaemonClient,
): SubscriptionWaiverState {
  const [waiver, setWaiver] = useState<SubscriptionWaiverState>(cachedWaiverState);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to local waiver updates and fetches live waiver policy from local daemon
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeSubscriptionWaiverState((next) => {
      if (active) setWaiver(next);
    });
    const handleWindowWaiverChange = (event: Event) => {
      if (!active) return;
      const detail = (event as CustomEvent<unknown>).detail;
      const normalized = normalizeSubscriptionWaiverResponse(detail);
      cachedWaiverState = normalized;
      setWaiver(normalized);
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener(SUBSCRIPTION_WAIVER_CHANGE_EVENT, handleWindowWaiverChange);
    }

    void daemon
      .requestJson<SubscriptionWaiverState>(SUBSCRIPTION_WAIVER_ENDPOINT)
      .then((response) => {
        if (!active) return;
        const normalized = normalizeSubscriptionWaiverResponse(response);
        cachedWaiverState = normalized;
        setWaiver(normalized);
      })
      .catch(() => {
        // Keep safe default locked state if daemon is temporarily unavailable.
      });

    return () => {
      active = false;
      unsubscribe();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener(SUBSCRIPTION_WAIVER_CHANGE_EVENT, handleWindowWaiverChange);
      }
    };
  }, [daemon]);

  return waiver;
}

export function normalizeSubscriptionWaiverResponse(raw: unknown): SubscriptionWaiverState {
  if (typeof raw !== "object" || raw === null) {
    return DEFAULT_WAIVER_STATE;
  }
  const record = raw as Record<string, unknown>;
  const signed = record.signed === true;
  return {
    signed,
    waiverVersion:
      signed && typeof record.waiverVersion === "string" && record.waiverVersion.trim().length > 0
        ? record.waiverVersion
        : null,
    signedAt:
      signed && typeof record.signedAt === "string" && record.signedAt.trim().length > 0
        ? record.signedAt
        : null,
    // Defense-in-depth: both switches remain strictly locked OFF whenever waiver is unsigned.
    allowAntigravityAsControlledAgent: signed && record.allowAntigravityAsControlledAgent === true,
    allowExternalSubscriptionAgentsInSwarm:
      signed && record.allowExternalSubscriptionAgentsInSwarm === true,
    // Deprecated legacy draft-confirmation flag always converges to false under Chief v5.
    requireDesktopConfirmationForRemoteAgy: false,
    defaultLocked: true,
  };
}

function normalizeProbeResponse(raw: unknown): ReadonlyArray<ProviderProbeSnapshot> {
  if (typeof raw !== "object" || raw === null) {
    return [];
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.providers)) {
    return [];
  }
  const results: ProviderProbeSnapshot[] = [];
  for (const item of record.providers) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.providerId !== "string" || entry.providerId.trim().length === 0) continue;
    const authMode: ProviderProbeAuthMode =
      entry.authMode === "api_or_custom" ||
      entry.authMode === "subscription_oauth" ||
      entry.authMode === "local" ||
      entry.authMode === "unauthenticated"
        ? entry.authMode
        : "unauthenticated";
    const status: ProviderProbeStatus =
      entry.status === "ready" ||
      entry.status === "degraded" ||
      entry.status === "not_installed" ||
      entry.status === "unauthenticated"
        ? entry.status
        : "unauthenticated";
    results.push({
      providerId: entry.providerId,
      displayName:
        typeof entry.displayName === "string" && entry.displayName.trim().length > 0
          ? entry.displayName
          : formatAgentBrandName(entry.providerId),
      installed: entry.installed === true,
      version: typeof entry.version === "string" ? entry.version : null,
      binaryPath: typeof entry.binaryPath === "string" ? entry.binaryPath : null,
      status,
      authMode,
      authSource: typeof entry.authSource === "string" ? entry.authSource : "none",
      endpoint:
        typeof entry.endpoint === "string" && entry.endpoint.trim().length > 0
          ? entry.endpoint.trim()
          : null,
      authLabel:
        authMode === "api_or_custom"
          ? UNIFORM_API_CUSTOM_AUTH_LABEL
          : typeof entry.authLabel === "string" && entry.authLabel.trim().length > 0
            ? entry.authLabel.trim()
            : authMode === "local"
              ? "本地运行时（已放行）"
              : authMode === "subscription_oauth"
                ? "官方个人订阅 OAuth（默认锁定）"
                : "未检测到登录态",
      checkedAt: typeof entry.checkedAt === "string" ? entry.checkedAt : "",
    });
  }
  return results;
}

function canonicalProbeKeyForServerProvider(provider: ServerProvider): string {
  const driver = provider.driver.trim().toLowerCase();
  const instance = provider.instanceId.trim().toLowerCase();
  const harness = provider.canonicalHarnessId?.trim().toLowerCase() ?? "";
  if (
    isAntigravityProviderLike(driver) ||
    isAntigravityProviderLike(instance) ||
    isAntigravityProviderLike(harness)
  ) {
    return "antigravity";
  }
  if (driver === "claudeagent" || instance === "claudeagent" || harness === "claude-code") {
    return "claudeAgent";
  }
  if (driver === "codex" || instance === "codex" || harness === "codex") return "codex";
  if (driver === "pi" || instance === "pi" || harness === "pi" || harness === "pi-coding-agent") {
    return "pi";
  }
  if (driver === "opencode" || instance === "opencode" || harness === "opencode") return "opencode";
  if (driver === "dsh" || instance === "dsh" || harness === "dsh") return "dsh";
  if (
    harness === "gemini" ||
    harness === "gemini-cli" ||
    instance === "gemini" ||
    instance === "gemini-cli"
  ) {
    return "gemini";
  }
  return provider.driver;
}

function hydrateProbeSnapshotWithServerProvider(
  entry: ProviderProbeSnapshot,
  serverProviders: ReadonlyArray<ServerProvider>,
): ProviderProbeSnapshot {
  if (
    !entry.installed ||
    entry.authMode !== "unauthenticated" ||
    entry.authSource !== "none" ||
    serverProviders.length === 0
  ) {
    return entry;
  }

  const probeKey = entry.providerId.trim().toLowerCase();
  const matched =
    serverProviders.find(
      (provider) =>
        provider.enabled &&
        provider.instanceId.trim().toLowerCase() === probeKey &&
        provider.auth.status === "authenticated",
    ) ??
    serverProviders.find(
      (provider) =>
        provider.enabled &&
        canonicalProbeKeyForServerProvider(provider).toLowerCase() === probeKey &&
        provider.auth.status === "authenticated",
    );
  if (!matched) {
    return entry;
  }

  const authType = matched.auth.type?.trim().toLowerCase() ?? "";
  const subType = matched.auth.subscriptionType?.trim().toLowerCase() ?? "";
  const authEndpoint = matched.auth.endpoint?.trim() || null;

  if (authType.includes("api") || authType.includes("custom") || authEndpoint !== null) {
    return {
      ...entry,
      status: "ready",
      authMode: "api_or_custom",
      authSource: authEndpoint ? "custom_endpoint" : "cli_config",
      endpoint: authEndpoint,
      authLabel: UNIFORM_API_CUSTOM_AUTH_LABEL,
    };
  }

  if (
    probeKey === "codex" &&
    (authType === "chatgpt" || authType === "oauth" || subType.length > 0)
  ) {
    return {
      ...entry,
      status: "ready",
      authMode: "subscription_oauth",
      authSource: "official_oauth",
      authLabel: CODEX_CHATGPT_EXEMPT_LABEL,
    };
  }

  if (probeKey === "pi" || probeKey === "opencode" || probeKey === "gemini") {
    const subs = matched.models
      .map((model) => {
        const explicitSub = model.subProvider?.trim().toLowerCase();
        if (explicitSub && explicitSub !== "default") return explicitSub;
        const slash = model.slug.indexOf("/");
        return slash > 0 ? model.slug.slice(0, slash).trim().toLowerCase() : "";
      })
      .filter((s) => s.length > 0);
    if (
      subs.some(
        (s) =>
          s === "anthropic-oauth" ||
          s === "claude-oauth" ||
          s === "claude-pro" ||
          s === "claude-max",
      ) ||
      subType.includes("claude") ||
      subType.includes("anthropic")
    ) {
      return {
        ...entry,
        status: "ready",
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        authLabel: "官方个人订阅 OAuth（默认锁定）",
      };
    }
    if (subs.includes("google-ai-ultra") || subType === "google-ai-ultra") {
      return {
        ...entry,
        status: "ready",
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        authLabel: GOOGLE_AI_ULTRA_EXEMPT_LABEL,
      };
    }
    if (
      probeKey === "gemini" ||
      subs.some(
        (s) =>
          s === "google-gemini-cli" ||
          s === "antigravity" ||
          s === "google-antigravity" ||
          s === "google-oauth",
      ) ||
      subType.startsWith("google")
    ) {
      return {
        ...entry,
        status: "ready",
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        authLabel: GOOGLE_PERSONAL_EXEMPT_LABEL,
      };
    }
    if (
      subs.some(
        (s) =>
          s === "openai-codex" || s === "chatgpt" || s === "codex-oauth" || s === "openai-oauth",
      ) ||
      subType.includes("chatgpt") ||
      subType.includes("codex")
    ) {
      return {
        ...entry,
        status: "ready",
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        authLabel: CODEX_CHATGPT_EXEMPT_LABEL,
      };
    }
  }

  if (
    probeKey === "claudeagent" &&
    (subType.length > 0 ||
      authType === "oauth" ||
      authType === "subscription" ||
      authType === "claudeai")
  ) {
    return {
      ...entry,
      status: "ready",
      authMode: "subscription_oauth",
      authSource: "official_oauth",
      authLabel: "官方个人订阅 OAuth（默认锁定）",
    };
  }

  return entry;
}

function isProbeSubscriptionAllowedByDefault(entry: ProviderProbeSnapshot): boolean {
  if (entry.authMode !== "subscription_oauth") {
    return false;
  }
  const key = entry.providerId.trim().toLowerCase();
  if (isAntigravityProviderLike(key) || key === "codex") {
    return true;
  }
  return entry.authLabel.includes("已放行");
}

function matchesWaiverConfirmText(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === SUBSCRIPTION_WAIVER_CONFIRM_TEXT) return true;
  if (!/[\r\n]/.test(trimmed)) return false;
  return (
    trimmed.replace(/\r?\n/g, "") === SUBSCRIPTION_WAIVER_CONFIRM_TEXT ||
    trimmed.replace(/\s*\r?\n\s*/g, " ") === SUBSCRIPTION_WAIVER_CONFIRM_TEXT
  );
}

export function SubscriptionRiskWaiverSection({
  daemon = prismuxDaemonClient,
  readOnly = false,
  className,
  onWaiverChange,
  serverProvidersOverride,
  settingsOverride,
}: SubscriptionRiskWaiverSectionProps) {
  const liveServerProviders = useAtomValue(primaryServerProvidersAtom);
  const liveServerSettings = useAtomValue(primaryServerSettingsAtom);
  const effectiveProviders = serverProvidersOverride ?? liveServerProviders;
  const effectiveSettings = settingsOverride !== undefined ? settingsOverride : liveServerSettings;
  const derivedProviderEntries = deriveProviderInstanceEntries(effectiveProviders);
  const brandedProviderEntries = effectiveSettings
    ? brandProviderInstanceEntries(derivedProviderEntries, effectiveSettings)
    : derivedProviderEntries;
  const configuredEntries = disambiguateProviderInstanceDisplayNames(
    orderProviderInstanceEntries(brandedProviderEntries, effectiveSettings?.providerOrder),
  );

  const [waiver, setWaiver] = useState<SubscriptionWaiverState>(DEFAULT_WAIVER_STATE);
  const [probes, setProbes] = useState<ReadonlyArray<ProviderProbeSnapshot>>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [probeLoading, setProbeLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [modalOpen, setModalOpen] = useState<boolean>(false);
  const [secondsLeft, setSecondsLeft] = useState<number>(WAIVER_READ_WAIT_SECONDS);
  const [typedText, setTypedText] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const confirmInputId = useId();
  const modalTitleId = useId();
  const isConfirmTextMatched = matchesWaiverConfirmText(typedText);
  const waiverChecked = secondsLeft === 0 && isConfirmTextMatched;
  const compactTypedText = typedText.trim().replace(/\r?\n/g, "");
  const compactTypedLength = compactTypedText.length;
  const isConfirmTextPrefix =
    compactTypedLength > 0 && SUBSCRIPTION_WAIVER_CONFIRM_TEXT.startsWith(compactTypedText);

  const loadProbeSnapshot = async (refresh = false) => {
    setProbeLoading(true);
    try {
      const endpoint = refresh ? `${PROVIDERS_PROBE_ENDPOINT}?refresh=1` : PROVIDERS_PROBE_ENDPOINT;
      const response = await daemon.requestJson<ProvidersProbeResponse>(endpoint);
      setProbes(normalizeProbeResponse(response));
    } catch {
      // Keep previous probe state if daemon probe is temporarily unavailable.
    }
    setProbeLoading(false);
  };

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- fetches initial persisted unified subscription waiver policy and live provider auth probe from local daemon
  useEffect(() => {
    let active = true;

    const waiverTask = daemon
      .requestJson<SubscriptionWaiverState>(SUBSCRIPTION_WAIVER_ENDPOINT)
      .then((response) => {
        if (!active) return;
        const normalized = normalizeSubscriptionWaiverResponse(response);
        setWaiver(normalized);
        publishSubscriptionWaiverState(normalized);
        onWaiverChange?.(normalized);
      })
      .catch(() => {
        // Keep safe locked default when daemon is unavailable.
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const probeTask = daemon
      .requestJson<ProvidersProbeResponse>(PROVIDERS_PROBE_ENDPOINT)
      .then((response) => {
        if (!active) return;
        setProbes(normalizeProbeResponse(response));
      })
      .catch(() => {
        // Probe card gracefully falls back to summary note when daemon is offline.
      })
      .finally(() => {
        if (active) setProbeLoading(false);
      });

    void Promise.allSettled([waiverTask, probeTask]);

    return () => {
      active = false;
    };
  }, [daemon, onWaiverChange]);

  const closeModal = useStableCallback(() => {
    if (saving) return;
    setModalOpen(false);
    setTypedText("");
    setSecondsLeft(WAIVER_READ_WAIT_SECONDS);
    setErrorMessage(null);
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- drives mandatory 5-second reading countdown while unified risk waiver modal is open
  useEffect(() => {
    if (!modalOpen) return;
    let remaining: number = WAIVER_READ_WAIT_SECONDS;
    const timer = setInterval(() => {
      remaining = Math.max(0, remaining - 1);
      setSecondsLeft(remaining);
      if (remaining <= 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [modalOpen]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- binds Escape dismissal while unified risk waiver modal is open
  useEffect(() => {
    if (!modalOpen || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeModal();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [closeModal, modalOpen]);

  const handleOpenSignModal = () => {
    if (readOnly || saving || loading) return;
    setErrorMessage(null);
    setTypedText("");
    setSecondsLeft(WAIVER_READ_WAIT_SECONDS);
    setModalOpen(true);
  };

  const handleSignWaiver = async () => {
    if (!waiverChecked || saving || readOnly) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      const signedAt = new Date().toISOString();
      const response = await daemon.requestJson<SubscriptionWaiverState>(
        SUBSCRIPTION_WAIVER_ENDPOINT,
        {
          method: "PUT",
          body: JSON.stringify({
            signed: true,
            waiverVersion: SUBSCRIPTION_WAIVER_VERSION,
            signedAt,
          }),
        },
      );
      const normalized = normalizeSubscriptionWaiverResponse(response);
      setWaiver(normalized);
      setModalOpen(false);
      setTypedText("");
      setSecondsLeft(WAIVER_READ_WAIT_SECONDS);
      publishSubscriptionWaiverState(normalized);
      onWaiverChange?.(normalized);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "签署免责声明失败，当前仍保持硬锁。",
      );
    }
    setSaving(false);
  };

  const handleRevokeWaiver = async () => {
    if (saving || readOnly) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      const response = await daemon.requestJson<SubscriptionWaiverState>(
        SUBSCRIPTION_WAIVER_ENDPOINT,
        {
          method: "DELETE",
        },
      );
      const normalized = normalizeSubscriptionWaiverResponse(response);
      setWaiver(normalized);
      setModalOpen(false);
      setTypedText("");
      setSecondsLeft(WAIVER_READ_WAIT_SECONDS);
      publishSubscriptionWaiverState(normalized);
      onWaiverChange?.(normalized);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "撤销免责声明失败，请重试。");
    }
    setSaving(false);
  };

  const handleToggleSwitch = async (
    field: "allowAntigravityAsControlledAgent" | "allowExternalSubscriptionAgentsInSwarm",
    nextChecked: boolean,
  ) => {
    if (!waiver.signed || readOnly || saving || loading) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      const response = await daemon.requestJson<SubscriptionWaiverState>(
        SUBSCRIPTION_WAIVER_ENDPOINT,
        {
          method: "PUT",
          body: JSON.stringify({
            [field]: nextChecked,
          }),
        },
      );
      const normalized = normalizeSubscriptionWaiverResponse(response);
      setWaiver(normalized);
      publishSubscriptionWaiverState(normalized);
      onWaiverChange?.(normalized);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "保存授权开关失败，请重试。");
    }
    setSaving(false);
  };

  const isSigned = waiver.signed === true;
  const anySwitchActive =
    isSigned &&
    (waiver.allowAntigravityAsControlledAgent || waiver.allowExternalSubscriptionAgentsInSwarm);
  const switchesDisabled = !isSigned || readOnly || saving || loading;
  const codexDisplayName = resolveConfiguredProviderDisplayName({
    provider: "codex",
    driverKind: "codex",
    providerInstances: configuredEntries,
    settings: effectiveSettings,
  });
  const claudeDisplayName = resolveConfiguredProviderDisplayName({
    provider: "claudeAgent",
    driverKind: "claudeAgent",
    providerInstances: configuredEntries,
    settings: effectiveSettings,
  });
  const externalSwarmSwitchLabel = `允许将受限个人订阅态 Agent（纯订阅 ${claudeDisplayName} 蜂群 / Google 订阅无人值守定时等）纳入后台自动化`;
  const visibleProbes = orderItemsByConfiguredProviderOrder(
    probes
      .filter((entry) => entry.installed || entry.status !== "not_installed")
      .map((entry) => hydrateProbeSnapshotWithServerProvider(entry, effectiveProviders)),
    (entry) => entry.providerId,
    configuredEntries,
    effectiveSettings?.providerOrder,
  );

  return (
    <section
      id={SUBSCRIPTION_WAIVER_ANCHOR_ID}
      tabIndex={-1}
      data-pmx-subscription-risk-waiver="true"
      data-pmx-waiver-signed={isSigned ? "true" : "false"}
      data-pmx-waiver-state={isSigned ? "signed" : "locked"}
      className={cn(
        "relative rounded-xl border border-border/60 bg-card/45 p-4 text-foreground shadow-xs/5 sm:p-5",
        anySwitchActive && "border-warning/45 bg-warning/8",
        className,
      )}
    >
      {/* Preserve legacy anchor `#antigravity-controlled-lock` so older links land on this unified card */}
      <span
        id={LEGACY_ANTIGRAVITY_LOCK_ANCHOR_ID}
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-5">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "inline-flex size-6.5 shrink-0 items-center justify-center rounded-lg",
                anySwitchActive
                  ? "bg-warning/16 text-warning-foreground"
                  : isSigned
                    ? "bg-primary/14 text-primary"
                    : "bg-muted text-muted-foreground",
              )}
              aria-hidden
            >
              {anySwitchActive ? (
                <ShieldAlertIcon className="size-3.5" />
              ) : (
                <ShieldCheckIcon className="size-3.5" />
              )}
            </span>
            <h3 className="text-sm font-semibold text-foreground">
              个人订阅跨代理编排与自动化风险免责
            </h3>
            {isSigned ? (
              <Badge variant="warning" size="sm" data-pmx-waiver-status-badge="signed">
                已签署统一免责
              </Badge>
            ) : (
              <Badge variant="secondary" size="sm" data-pmx-waiver-status-badge="locked">
                <LockIcon className="size-2.5" aria-hidden />
                默认锁定
              </Badge>
            )}
          </div>

          <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">
            {isSigned
              ? "已签署个人订阅跨代理风险免责声明。你可以按需独立开启下方高风险开关；若要立即恢复锁定，可随时一键撤销免责。单人模式下，官方 agy Gemini、ChatGPT 订阅 Codex 全链路、Google AI Ultra / Gemini 交互协作及各订阅号本人私聊 / 单人 QQ 群均默认免签直通；面向其他群友的多人共享与外部 Webhook 仍受合规保护（Prismux 绝不读取 auth.json / opencode.db 或抓取第三方个人额度）。"
              : "依据 2026 各厂商最新官方服务条款（未签免责默认最大限度放宽单人合法权限）：API Key / Cloud IAM / CCS / Magpie / 本地引擎始终直接放行；个人官方 agy（Gemini 一方模型）与 ChatGPT 订阅 Codex 单人全链路免签直通；Google AI Ultra（Pi / Gemini CLI OAuth）单人交互协作与本人远程私聊免签直通；纯订阅态 Claude Code 本人桌面与私聊免签直通。默认仅锁定厂商明确限制项：AGY 内置第三方模型及无工具纯文本生成、纯订阅态 Claude Code 跨代理蜂群/无人值守自动化、Google 个人订阅无人值守定时任务，以及多人 QQ 群共享与外部 Webhook（Prismux 零读取 auth.json / opencode.db 且不抓取第三方个人额度）。"}
          </p>

          {isSigned ? (
            <p className="text-2xs text-warning-foreground" data-pmx-waiver-signed-meta="true">
              已签署版本 {waiver.waiverVersion ?? SUBSCRIPTION_WAIVER_VERSION}
              {waiver.signedAt ? ` · ${waiver.signedAt}` : ""}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 pt-0.5">
          {isSigned ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readOnly || saving || loading}
              data-pmx-waiver-revoke="true"
              onClick={() => void handleRevokeWaiver()}
            >
              <RotateCcwIcon className="size-3.5" aria-hidden />
              撤销免责并恢复硬锁
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={readOnly || saving || loading}
              data-pmx-waiver-open-modal="true"
              onClick={handleOpenSignModal}
            >
              <AlertTriangleIcon className="size-3.5" aria-hidden />
              签署统一风险免责
            </Button>
          )}
        </div>
      </div>

      {/* Live Unified Provider Auth Probe Badges */}
      <div
        data-pmx-probe-badges-panel="true"
        className="mt-4 rounded-xl border border-border/60 bg-background/55 p-3"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">实时鉴权模式探测（统一探针）</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={probeLoading}
            data-pmx-probe-refresh="true"
            onClick={() => void loadProbeSnapshot(true)}
          >
            <RefreshCwIcon className={cn("size-3", probeLoading && "animate-spin")} aria-hidden />
            {probeLoading ? "探测中…" : "重新探测"}
          </Button>
        </div>

        {visibleProbes.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap gap-2" data-pmx-probe-badge-list="true">
            {visibleProbes.map((entry) => {
              const isAgyEntry = isAntigravityProviderLike(entry.providerId);
              const isCodexEntry = entry.providerId.trim().toLowerCase() === "codex";
              const isExemptSubscription = isProbeSubscriptionAllowedByDefault(entry);
              const isAllowedMode =
                entry.authMode === "api_or_custom" ||
                entry.authMode === "local" ||
                isExemptSubscription;
              const isSubscriptionMode =
                entry.authMode === "subscription_oauth" && !isExemptSubscription;
              const displayAuthLabel =
                isAgyEntry && entry.authMode === "subscription_oauth"
                  ? AGY_OFFICIAL_CLI_EXEMPT_LABEL
                  : isCodexEntry &&
                      entry.authMode === "subscription_oauth" &&
                      !entry.authLabel.includes("已放行")
                    ? CODEX_CHATGPT_EXEMPT_LABEL
                    : entry.authLabel;
              return (
                <div
                  key={entry.providerId}
                  data-pmx-probe-provider={entry.providerId}
                  data-pmx-probe-auth-mode={entry.authMode}
                  className={cn(
                    "inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs",
                    isAllowedMode
                      ? "border-success/35 bg-success/8 text-foreground"
                      : isSubscriptionMode
                        ? "border-warning/40 bg-warning/10 text-foreground"
                        : "border-border/60 bg-muted/40 text-muted-foreground",
                  )}
                >
                  <AgentBrandLogo provider={entry.providerId} size={13} />
                  <span className="font-medium text-foreground">
                    {resolveConfiguredProviderDisplayName({
                      provider: entry.providerId,
                      providerInstances: configuredEntries,
                      settings: effectiveSettings,
                      fallbackDisplayName: entry.displayName,
                    })}
                  </span>
                  <Badge
                    variant={
                      isAllowedMode ? "success" : isSubscriptionMode ? "warning" : "secondary"
                    }
                    size="sm"
                    data-pmx-probe-auth-badge={entry.providerId}
                  >
                    {isAllowedMode ? (
                      <CheckCircle2Icon className="size-2.5" aria-hidden />
                    ) : isSubscriptionMode ? (
                      <LockIcon className="size-2.5" aria-hidden />
                    ) : null}
                    {displayAuthLabel}
                  </Badge>
                  {entry.endpoint ? (
                    <span className="max-w-44 truncate font-mono text-2xs text-muted-foreground">
                      {entry.endpoint}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="mt-2 text-2xs leading-relaxed text-muted-foreground">
            {probeLoading
              ? "正在检测本机已安装 Agent 的 API 注入与个人订阅 OAuth 状态…"
              : "未获取到本机探针数据。使用 API Key、CCS 或 Magpie 自定义端点注入模式将自动识别为「API / 自定义端点注入（已放行）」。"}
          </p>
        )}
      </div>

      {/* 2026-12-01 AGY Single-User Compliant Exemption (NO waiver required) */}
      <div
        data-pmx-agy-compliance-summary="true"
        className="pmx-continuity-card mt-4 rounded-xl border border-success/35 bg-success/6 p-3.5"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">
                单人官方合规直通（默认免签 · 无需签署免责）
              </span>
              <Badge variant="success" size="sm">
                2026 官方条款已放行
              </Badge>
            </div>
            <p className="text-2xs leading-relaxed text-muted-foreground">
              API / Cloud IAM / CCS / Magpie / 本地引擎始终直通；未修改官方{" "}
              <code className="font-mono">agy acp</code>（第一方 Gemini 模型）与 ChatGPT 订阅{" "}
              <code className="font-mono">codex</code> 单人桌面、邀请协作、远程私聊、单人 QQ
              群、夜间工场与本机定时均免签直通；Google AI Ultra（Pi / Gemini CLI
              OAuth）单人交互协作与本人私聊免签直通；纯订阅 {claudeDisplayName}{" "}
              本人桌面与私聊免签直通。面向其他群友的多人 QQ 群与外部 Webhook 仍永久禁止个人 AGY /
              Google 订阅接入。
            </p>
          </div>
        </div>
      </div>

      {/* Two Granular Switches — strictly disabled & locked grey until unified waiver is signed */}
      <div
        className={cn(
          "mt-4 divide-y divide-border/50 rounded-xl border border-border/60 bg-background/50 transition-opacity",
          !isSigned && "opacity-65",
        )}
        data-pmx-waiver-switches="true"
        data-pmx-waiver-switches-locked={isSigned ? "false" : "true"}
      >
        {!isSigned ? (
          <div
            data-pmx-waiver-switches-lock-banner="true"
            className="flex items-center gap-2 bg-muted/50 px-3.5 py-2 text-2xs text-muted-foreground"
          >
            <LockIcon className="size-3 shrink-0" aria-hidden />
            <span>
              请先点击右上角「签署统一风险免责」，完成风险确认后方可解锁以下两项高风险开关。
            </span>
          </div>
        ) : null}

        {/* Switch A */}
        <div className="flex items-start justify-between gap-4 px-3.5 py-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">
                允许 Antigravity 高风险扩展（内置第三方模型如 Claude + 辅助纯文本生成）
              </span>
              {!isSigned ? (
                <Badge variant="secondary" size="sm">
                  未签署已锁灰
                </Badge>
              ) : waiver.allowAntigravityAsControlledAgent ? (
                <Badge variant="warning" size="sm" data-pmx-waiver-switch-a-badge="enabled">
                  已放行高风险扩展
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm" data-pmx-waiver-switch-a-badge="locked">
                  仅限第一方 Gemini
                </Badge>
              )}
            </div>
            <p className="text-2xs leading-relaxed text-muted-foreground">
              依据 2026-12-01 条款，Antigravity 内附带的第三方模型（如 Claude）仅限合作编辑器调用，
              纯文本 JSON 生成也偏向无代理循环调用。开启后将在全部界面解锁 AGY
              内置第三方模型及辅助纯文本生成（Commit/PR、思考翻译、语音整理）；面向其他群友的 QQ
              群聊与外部 Webhook 仍永久硬锁禁止。
            </p>
          </div>
          <div className="shrink-0 pt-0.5">
            <Switch
              aria-label="允许 Antigravity 高风险扩展（内置第三方模型如 Claude + 辅助纯文本生成）"
              data-pmx-waiver-switch="agy-controlled"
              checked={isSigned && waiver.allowAntigravityAsControlledAgent}
              disabled={switchesDisabled}
              onCheckedChange={(next) =>
                void handleToggleSwitch("allowAntigravityAsControlledAgent", next)
              }
            />
          </div>
        </div>

        {/* Switch B */}
        <div className="flex items-start justify-between gap-4 px-3.5 py-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">
                {externalSwarmSwitchLabel}
              </span>
              {isSigned && waiver.allowExternalSubscriptionAgentsInSwarm ? (
                <Badge variant="warning" size="sm" data-pmx-waiver-high-risk-badge="true">
                  订阅态高风险
                </Badge>
              ) : !isSigned ? (
                <Badge variant="secondary" size="sm">
                  未签署已锁灰
                </Badge>
              ) : null}
            </div>
            <p className="text-2xs leading-relaxed text-muted-foreground">
              覆盖仍受厂商条款限制的高风险自动化场景：纯个人订阅 OAuth 态的 {claudeDisplayName}
              （及经由 Pi / OpenCode 挂载 Claude OAuth）参与跨代理蜂群与定时/夜间自动化、Google AI
              Ultra / Gemini CLI OAuth 无人值守后台定时任务，以及非 Google 个人订阅（如{" "}
              {codexDisplayName} / {claudeDisplayName}）面向多位群友的 QQ 群聊白名单。ChatGPT 订阅{" "}
              {codexDisplayName} 与 Google AI Ultra 单人交互协作已默认免签放行；若已配置 API Key 或
              CCS / Magpie 端点则全程不受限制。
            </p>
          </div>
          <div className="shrink-0 pt-0.5">
            <Switch
              aria-label={externalSwarmSwitchLabel}
              data-pmx-waiver-switch="external-swarm"
              checked={isSigned && waiver.allowExternalSubscriptionAgentsInSwarm}
              disabled={switchesDisabled}
              onCheckedChange={(next) =>
                void handleToggleSwitch("allowExternalSubscriptionAgentsInSwarm", next)
              }
            />
          </div>
        </div>
      </div>

      {errorMessage && !modalOpen ? (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {errorMessage}
        </p>
      ) : null}

      {/* Unified Signing Modal covering AGY + Claude + Codex personal subscription OAuth terms */}
      {modalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-md [-webkit-app-region:no-drag]"
          style={{
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
          }}
          data-pmx-waiver-modal-backdrop="true"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeModal();
            }
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={modalTitleId}
            data-pmx-waiver-modal="true"
            data-pmx-glass-zone="overlays"
            className={cn(
              "relative flex max-h-[min(90dvh,780px)] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-warning/45 bg-popover/95 text-popover-foreground shadow-2xl backdrop-blur-2xl",
              "[--waiver-modal-bg:rgba(255,255,255,0.92)] dark:[--waiver-modal-bg:rgba(18,22,32,0.88)]",
              "[--pmx-glass-zone-overlays-bg:rgba(255,255,255,0.92)] dark:[--pmx-glass-zone-overlays-bg:rgba(18,22,32,0.88)]",
              "[--pmx-glass-zone-overlays-backdrop:blur(24px)_saturate(160%)]",
            )}
            style={{
              backgroundColor: "var(--waiver-modal-bg)",
              backdropFilter: "blur(24px) saturate(160%)",
              WebkitBackdropFilter: "blur(24px) saturate(160%)",
            }}
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-6">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-warning/16 text-warning-foreground">
                  <AlertTriangleIcon className="size-5" aria-hidden />
                </span>
                <div className="space-y-1">
                  <h4
                    id={modalTitleId}
                    className="text-base leading-snug font-semibold text-foreground"
                  >
                    统一高风险免责确认：个人订阅跨代理编排与自动化调用
                  </h4>
                  <p className="text-xs text-muted-foreground">
                    版本 {SUBSCRIPTION_WAIVER_VERSION} · 覆盖 Google Antigravity、Google AI Ultra
                    （Pi / Gemini CLI OAuth）、OpenCode、Anthropic Claude 与 OpenAI Codex
                    个人订阅条款
                  </p>
                </div>
              </div>

              <div className="mt-4 space-y-2.5 rounded-xl border border-warning/45 bg-warning/12 p-3.5 text-xs leading-relaxed text-foreground dark:bg-warning/14">
                <p className="font-semibold text-warning-foreground">
                  通过跨代理调度或蜂群自动化调用官方个人订阅 OAuth
                  账号可能违反各厂商服务条款，存在服务端 403
                  限流、账号冻结与订阅封号风险；签署本免责声明不代表免疫平台风控，建议优先使用企业版、付费
                  API Key 或 CCS / Magpie 注入 API 模式，后果自负！
                </p>
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/85">
                  <li>
                    <strong className="font-medium text-foreground">
                      Google Antigravity (AGY) 高风险扩展
                    </strong>
                    ：第一方 Gemini 单人官方 <code className="font-mono">agy</code> 调用已按
                    2026-12-01 条款免签放行；但内置第三方模型（如
                    Claude）仅限合作编辑器，辅助纯文本生成亦存在条款争议，强行开启可能导致
                    Antigravity 访问暂停或 403 拦截；多人 QQ 群共享与外部 Webhook 永久硬锁禁止（QQ
                    群仅限「白名单只有主人」单人免签）。
                  </li>
                  <li>
                    <strong className="font-medium text-foreground">
                      Anthropic {claudeDisplayName}
                    </strong>
                    ：官方个人订阅 OAuth（Free / Pro / Max）用于多代理并发编排可能违反 Anthropic
                    个人订阅条款并触发账号风控封禁。
                  </li>
                  <li>
                    <strong className="font-medium text-foreground">
                      OpenAI {codexDisplayName} (ChatGPT)
                    </strong>
                    ：单人本地调用与协作已按 2026
                    官方条款免签放行；若用于多位群友共享或无人值守极端并发，仍可能触发限流或风控。
                  </li>
                  <li>
                    <strong className="font-medium text-foreground">本地工具责任边界</strong>
                    ：Prismux
                    仅作为纯本地开源编排工具，不介入账号鉴权且不承担任何平台风控或订阅损失连带责任。
                  </li>
                  <li>
                    <strong className="font-medium text-foreground">随时一键回退</strong>
                    ：签署后两项开关仍默认保持关闭，需您手动逐项开启；您可随时点击「撤销免责并恢复硬锁」立即清空授权。
                  </li>
                </ul>
              </div>

              {secondsLeft > 0 ? (
                <div
                  data-waiver-countdown={secondsLeft}
                  className="mt-4 space-y-2.5 rounded-xl border border-warning/40 bg-warning/10 p-3.5 text-xs text-foreground dark:bg-warning/14"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 font-medium text-warning-foreground">
                      <ClockIcon className="size-3.5 shrink-0" aria-hidden />
                      <span>
                        请仔细阅读上方高风险免责条款，停留 {secondsLeft} 秒后显示确认输入框…
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-2xs font-semibold tabular-nums text-warning-foreground">
                      {secondsLeft}s
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="强制阅读等待倒计时"
                    aria-valuemin={0}
                    aria-valuemax={WAIVER_READ_WAIT_SECONDS}
                    aria-valuenow={WAIVER_READ_WAIT_SECONDS - secondsLeft}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-warning/20"
                  >
                    <div
                      className="h-full rounded-full bg-warning transition-[width] duration-700 ease-out motion-reduce:transition-none"
                      style={{
                        width: `${((WAIVER_READ_WAIT_SECONDS - secondsLeft) / WAIVER_READ_WAIT_SECONDS) * 100}%`,
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div
                  data-pmx-waiver-confirm-panel="true"
                  className="mt-4 space-y-2.5 rounded-xl border border-border/75 bg-muted/45 p-3.5 text-xs text-foreground dark:bg-white/[0.04]"
                >
                  <label htmlFor={confirmInputId} className="block font-medium text-foreground">
                    请完整输入以下免责声明以确认签署：
                  </label>
                  <div
                    data-pmx-waiver-confirm-text="true"
                    className="select-text rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs leading-relaxed font-medium text-foreground dark:bg-warning/14"
                    style={{
                      userSelect: "text",
                      WebkitUserSelect: "text",
                    }}
                  >
                    {SUBSCRIPTION_WAIVER_CONFIRM_TEXT}
                  </div>
                  <input
                    id={confirmInputId}
                    type="text"
                    aria-label="输入完整免责声明"
                    data-waiver-confirm-input="1"
                    value={typedText}
                    disabled={saving}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="请完整输入上方免责声明…"
                    onChange={(event) => setTypedText(event.target.value)}
                    className={cn(
                      "w-full rounded-lg border bg-card/90 px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset",
                      isConfirmTextMatched
                        ? "border-success/70 focus-visible:ring-success/35"
                        : compactTypedLength > 0
                          ? "border-warning/65 focus-visible:ring-warning/35"
                          : "border-border/80 focus-visible:ring-primary/35",
                    )}
                  />
                  {isConfirmTextMatched ? (
                    <p
                      data-waiver-confirm-status="matched"
                      className="flex items-center gap-1.5 text-2xs font-medium text-success-foreground"
                    >
                      <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden />
                      <span>已匹配完整免责声明，可点击签署</span>
                    </p>
                  ) : (
                    <p
                      data-waiver-confirm-status="mismatch"
                      className="text-2xs leading-relaxed text-muted-foreground"
                    >
                      {compactTypedLength === 0
                        ? `需与上方免责声明完全一致（已输入 0 / ${SUBSCRIPTION_WAIVER_CONFIRM_TEXT.length} 字，忽略首尾空白差异）`
                        : isConfirmTextPrefix
                          ? `还差 ${Math.max(1, SUBSCRIPTION_WAIVER_CONFIRM_TEXT.length - compactTypedLength)} 字，请继续完整输入上方免责声明`
                          : `输入内容与上方免责声明尚未完全一致（已输入 ${compactTypedLength} / ${SUBSCRIPTION_WAIVER_CONFIRM_TEXT.length} 字，请逐字核对错漏）`}
                    </p>
                  )}
                </div>
              )}

              {errorMessage ? (
                <p
                  role="alert"
                  className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  {errorMessage}
                </p>
              ) : null}

              <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  data-pmx-waiver-cancel="true"
                  onClick={closeModal}
                >
                  取消（保持锁定）
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={!waiverChecked || saving}
                  data-pmx-waiver-confirm="true"
                  onClick={() => void handleSignWaiver()}
                >
                  {saving ? "正在保存…" : "确认签署统一免责"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
