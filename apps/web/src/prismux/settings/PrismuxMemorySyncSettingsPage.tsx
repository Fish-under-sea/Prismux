import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  PrismuxReasoningEffortSlider,
  formatEffortLabel,
  getEffortPresetForFamily,
  normalizeReasoningEffortOptions,
  resolveReasoningModelThemeMeta,
  type NormalizedReasoningEffortOption,
  type ReasoningEffortOption,
} from "@prismux/appearance";
import {
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@prismux/client-runtime/model-traits";
import { providerClients } from "@prismux/client-runtime/provider-clients";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  MUSE_DEFAULT_MODEL,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  isProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
} from "@prismux/core-contracts";
import type { UnifiedSettings } from "@prismux/core-contracts/settings";
import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  AlertTriangleIcon,
  BanIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  DatabaseIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  TerminalIcon,
} from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import {
  SETTINGS_CONTROL_LG,
  SETTINGS_CONTROL_MD,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import {
  SettingsSegmentedTabs,
  type SettingsSegmentedTabItem,
} from "../../components/settings/SettingsSegmentedTabs";
import { unwrapUsageModelSlug } from "../../components/usage/usageCallTelemetryStore";
import { updateClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { unlockNotificationAudio } from "../../threadNotifications";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  brandProviderInstanceEntries,
  containsUuidNoise,
  deriveProviderInstanceEntries,
  disambiguateProviderInstanceDisplayNames,
  orderItemsByConfiguredProviderOrder,
  orderProviderInstanceEntries,
} from "../../providerInstances";
import { primaryServerProvidersAtom } from "../../state/server";
import {
  AgentBrandLogo,
  formatAgentBrandName,
  resolveAgentBrandId,
  toCanonicalChiefProviderId,
} from "../agentBrand";
import { DEFAULT_CHIEF_DISPLAY_NAME, normalizeChiefDisplayName } from "../chiefMention";
import { prismuxDaemonClient, type PrismuxDaemonClient } from "../daemonClient";
import { emitChiefSlotUpdated } from "../PrismuxChiefStatusPill";
import {
  useOptionalPrismuxReasoningSlider,
  useOptionalPrismuxRuntime,
} from "../PrismuxRuntimeProvider";
import {
  SUBSCRIPTION_WAIVER_ANCHOR_ID,
  filterAntigravityModelsForCompliance,
  isAntigravityControlledAutomationAllowed,
  isAntigravityProviderLike,
  isAntigravityThirdPartyModelSlug,
  useSubscriptionWaiverState,
  type SubscriptionWaiverState,
} from "../SubscriptionRiskWaiverSection";
import {
  ChiefIdentityAndAgentsMdSection,
  type ActiveChiefSlotSnapshot,
} from "./ChiefIdentityAndAgentsMdSection";
import { ChiefUnifiedChannelMatrixCard } from "./ChiefUnifiedChannelMatrixCard";
import { ChiefSessionManagerSection } from "./ChiefSessionManagerSection";
import { ObsidianAgentImportCard } from "./ObsidianAgentImportCard";
import { PrismuxMemoryEngineSection } from "./PrismuxMemoryEngineSection";
import { PrismuxSyncEngineSection } from "./PrismuxSyncEngineSection";

type DialModeValue = "agent" | "oracle" | "review";

export type PrismuxMemorySettingsTabId = "chief" | "sessions" | "memory" | "obsidian" | "sync";

export type PrismuxMemorySyncSectionKey =
  | "chiefSlot"
  | "identityAgentsMd"
  | "sessions"
  | "memory"
  | "obsidian"
  | "sync";

export const CHIEF_DEFAULT_MODEL_SENTINEL = "__chief_provider_default__";
export const CHIEF_DEFAULT_EFFORT_SENTINEL = "__chief_effort_default__";
export const QQ_FALLBACK_CUSTOM_MODEL_SENTINEL = "__qq_fallback_custom_model__";
export const GEMINI_CLI_INSTALL_COMMAND = "npm install -g @google/gemini-cli";
export const GEMINI_QQ_FALLBACK_RECOMMENDED_LABEL = "Google Gemini CLI（官方免费额度 · 推荐）";
export const BUILTIN_CHIEF_FALLBACK_PROVIDERS = [
  "codex",
  "claude-code",
  "antigravity",
  "gemini",
  "dsh",
] as const;

export interface GeminiCliProbeSummary {
  readonly installed: boolean;
  readonly version: string | null;
  readonly authLabel: string;
  readonly status: string;
}

export interface ChiefModelDropdownOption {
  readonly slug: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly isCustom?: boolean;
  readonly isDefault?: boolean;
  readonly isCompatibilityFallback?: boolean;
  readonly rawModel?: ServerProviderModel;
}

export interface ChiefProviderDropdownOption {
  readonly value: string;
  readonly label: string;
  readonly configured: boolean;
  readonly available: boolean;
  readonly models: readonly ChiefModelDropdownOption[];
}

export interface ResolvedChiefEffortSpec {
  readonly familyId: string;
  readonly familyDisplayName: string;
  readonly stops: readonly NormalizedReasoningEffortOption[];
  readonly source: "model-capabilities" | "model-family-preset";
}

interface ChiefStateView {
  readonly enabled: boolean;
  readonly threadId: string;
  readonly provider: string;
  readonly secretaryName: string;
  readonly agentsMdPath: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly dialMode: DialModeValue;
  readonly qqGroupFallbackProvider: string;
  readonly qqGroupFallbackModel: string;
  readonly availableProviders: readonly string[];
  readonly coreConnected: boolean;
  readonly updatedAt: number | null;
}

interface ChiefCommittedSummary {
  readonly enabled: boolean;
  readonly secretaryName: string;
  readonly agentsMdPath: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly dialMode: DialModeValue;
  readonly coreConnected: boolean;
}

type MemorySyncDaemonSubset = Pick<
  PrismuxDaemonClient,
  "requestJson" | "switchChief" | "triggerSyncNow" | "testSyncConnection"
>;

export interface PrismuxMemorySyncSettingsPageProps {
  /** Optional overrides for isolated unit testing without full runtime/server providers. */
  readonly serverProvidersOverride?: ReadonlyArray<ServerProvider>;
  readonly settingsOverride?: UnifiedSettings | null;
  readonly daemonOverride?: MemorySyncDaemonSubset;
  readonly daemonReadyOverride?: boolean;
  /** Optional default tab override for deterministic unit testing. */
  readonly initialTabOverride?: PrismuxMemorySettingsTabId;
  /** Optional render probe used by unit tests to verify sibling sections skip re-rendering on Provider/Model switches. */
  readonly onSectionRender?: (section: PrismuxMemorySyncSectionKey) => void;
}

const DIAL_MODES: ReadonlyArray<{
  readonly value: DialModeValue;
  readonly label: string;
  readonly desc: string;
}> = [
  { value: "agent", label: "Agent · 自主执行", desc: "读写工作区、执行命令与自主闭环" },
  { value: "oracle", label: "Oracle · 深度架构", desc: "高推理深度规划、方案研判与代码审计" },
  { value: "review", label: "Review · 只读挑刺", desc: "只读检查 Diff、拦截风险与验收把关" },
];

const MemoizedReasoningEffortSlider = memo(PrismuxReasoningEffortSlider);
const chiefStateCache = new WeakMap<object, ChiefStateView>();

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asDialMode(value: unknown, fallback: DialModeValue = "agent"): DialModeValue {
  return value === "agent" || value === "oracle" || value === "review" ? value : fallback;
}

function isPlaceholderModelSlug(slug: string): boolean {
  const trimmed = slug.trim();
  return (
    trimmed.length === 0 || trimmed === ANTIGRAVITY_DEFAULT_MODEL || trimmed === MUSE_DEFAULT_MODEL
  );
}

const SAFE_CHIEF_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const GENERIC_ACP_IDENTIFIERS = new Set([
  "acp",
  "acpregistry",
  "acp-registry",
  "acp_registry",
  "acp registry",
]);
const DISALLOWED_CHIEF_PROVIDER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRetiredChiefProviderId(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return false;
  const stripped = normalized.replace(/^(?:acp[-_]?registry|local)[:/_-]+/, "");
  const candidates = stripped && stripped !== normalized ? [normalized, stripped] : [normalized];
  return candidates.some(
    (candidate) =>
      candidate === "omp" ||
      candidate === "oh-my-pi" ||
      candidate === "oh_my_pi" ||
      candidate === "oh my pi" ||
      candidate.startsWith("omp:") ||
      candidate.startsWith("omp-") ||
      candidate.startsWith("omp_") ||
      candidate.startsWith("oh-my-pi") ||
      candidate.startsWith("oh_my_pi") ||
      candidate.startsWith("oh my pi"),
  );
}

function isSafeChiefProviderIdentifier(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const key = raw.trim().toLowerCase();
  return (
    key.length > 0 &&
    !key.includes("..") &&
    !DISALLOWED_CHIEF_PROVIDER_KEYS.has(key) &&
    !isRetiredChiefProviderId(key) &&
    SAFE_CHIEF_PROVIDER_ID_PATTERN.test(key)
  );
}

function normalizeChiefOptionProviderId(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return "codex";
  }
  const brand = resolveAgentBrandId(trimmed);
  if (brand !== "custom" && brand !== "acp") {
    return toCanonicalChiefProviderId(trimmed).toLowerCase();
  }
  const lower = trimmed.toLowerCase();
  if (GENERIC_ACP_IDENTIFIERS.has(lower)) {
    return "acp";
  }
  if (isSafeChiefProviderIdentifier(lower)) {
    return lower;
  }
  return brand === "acp" ? "acp" : "codex";
}

const RAW_CLAUDE_IDENTIFIERS = new Set([
  "claude",
  "claudeagent",
  "claude-agent",
  "claude_agent",
  "claude agent",
  "claude-code",
  "claude_code",
  "claudecode",
  "claude-acp",
  "claude_acp",
  "claude acp",
  "claude-agent-acp",
  "claude_agent_acp",
]);

function resolveConfiguredDefaultProviderLabel(
  providerIdOrDriver: string | null | undefined,
): string {
  const trimmed = typeof providerIdOrDriver === "string" ? providerIdOrDriver.trim() : "";
  if (!trimmed) {
    return formatAgentBrandName(providerIdOrDriver);
  }
  const canonicalId = normalizeChiefOptionProviderId(trimmed);
  if (canonicalId === "claude-code") {
    return (
      providerClients.get(ProviderDriverKind.make("claudeAgent"))?.label ??
      PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("claudeAgent")] ??
      "Claude"
    );
  }
  const directDriver = isProviderDriverKind(trimmed)
    ? trimmed
    : isProviderDriverKind(canonicalId)
      ? canonicalId
      : null;
  if (directDriver && directDriver !== "acpRegistry") {
    const configuredLabel =
      providerClients.get(directDriver)?.label ?? PROVIDER_DISPLAY_NAMES[directDriver];
    if (configuredLabel) {
      return configuredLabel;
    }
  }
  return formatAgentBrandName(canonicalId);
}

/**
 * Formats a provider display name on the Chief settings page in alignment with `智能体配置`:
 * honors explicit custom names, defaults Claude to `"Claude"`, and normalizes raw driver IDs.
 */
export function formatChiefProviderLabel(
  providerIdOrDriver: string | null | undefined,
  customDisplayName?: string | null,
  options?: {
    readonly explicitCustomName?: boolean;
    readonly driverKind?: string | null;
  },
): string {
  const defaultLabel = resolveConfiguredDefaultProviderLabel(providerIdOrDriver);
  const trimmedCustom = typeof customDisplayName === "string" ? customDisplayName.trim() : "";
  if (trimmedCustom.length === 0) {
    return defaultLabel;
  }
  if (options?.explicitCustomName === true && !containsUuidNoise(trimmedCustom)) {
    return trimmedCustom;
  }
  if (containsUuidNoise(trimmedCustom)) {
    return defaultLabel;
  }
  const canonicalId = normalizeChiefOptionProviderId(providerIdOrDriver);
  const customLower = trimmedCustom.toLowerCase();
  if (canonicalId !== "acp" && (customLower === "acp" || customLower === "acp registry")) {
    return defaultLabel;
  }
  if (canonicalId === "claude-code" && RAW_CLAUDE_IDENTIFIERS.has(customLower)) {
    return defaultLabel;
  }
  if (
    customLower === canonicalId ||
    (typeof options?.driverKind === "string" &&
      customLower === options.driverKind.trim().toLowerCase())
  ) {
    return defaultLabel;
  }
  const formatted = formatAgentBrandName(canonicalId, trimmedCustom);
  if (
    canonicalId === "claude-code" &&
    formatted === "Claude Code" &&
    trimmedCustom !== "Claude Code"
  ) {
    return trimmedCustom;
  }
  return formatted;
}

function resolveCanonicalChiefProviderInput(entry: {
  readonly driverKind: string;
  readonly acpRegistryAgentId?: string | undefined;
  readonly instanceId: string;
  readonly displayName: string;
}): string {
  if (entry.driverKind !== "acpRegistry") {
    return entry.driverKind;
  }
  for (const candidate of [entry.acpRegistryAgentId, entry.instanceId, entry.displayName]) {
    if (typeof candidate !== "string" || candidate.trim().length === 0) {
      continue;
    }
    const brand = resolveAgentBrandId(candidate);
    if (brand !== "custom" && brand !== "acp") {
      return candidate;
    }
  }
  for (const safeCandidate of [entry.acpRegistryAgentId, entry.instanceId]) {
    if (
      typeof safeCandidate === "string" &&
      isSafeChiefProviderIdentifier(safeCandidate) &&
      !GENERIC_ACP_IDENTIFIERS.has(safeCandidate.trim().toLowerCase())
    ) {
      return safeCandidate.trim().toLowerCase();
    }
  }
  return "acp";
}

function createInitialChiefState(
  runtimeChiefProvider: string,
  runtimeDialMode: DialModeValue,
): ChiefStateView {
  return {
    enabled: true,
    threadId: "",
    provider: normalizeChiefOptionProviderId(runtimeChiefProvider),
    secretaryName: DEFAULT_CHIEF_DISPLAY_NAME,
    agentsMdPath: "~/.prismux/chief/AGENTS.md",
    model: "",
    reasoningEffort: "",
    dialMode: runtimeDialMode,
    qqGroupFallbackProvider: "",
    qqGroupFallbackModel: "",
    availableProviders: [],
    coreConnected: false,
    updatedAt: null,
  };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameChiefSummary(a: ChiefCommittedSummary, b: ChiefCommittedSummary): boolean {
  return (
    a.secretaryName === b.secretaryName &&
    a.agentsMdPath === b.agentsMdPath &&
    a.provider === b.provider &&
    a.providerLabel === b.providerLabel &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort &&
    a.dialMode === b.dialMode &&
    a.coreConnected === b.coreConnected
  );
}

/**
 * Derives canonical, de-duplicated Chief Provider dropdown options strictly from
 * live configured & enabled Prismux server providers (plus live custom models).
 * Never injects unconfigured providers or retired drivers (e.g. `omp`); during
 * cold start before live providers arrive, falls back gracefully only to `currentProvider`.
 */
export function buildChiefProviderOptions(input: {
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly settings?: UnifiedSettings | null;
  readonly daemonAvailableProviders?: readonly string[];
  readonly currentProvider?: string | null;
  readonly waiver?:
    | Pick<SubscriptionWaiverState, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined;
}): ChiefProviderDropdownOption[] {
  const providerOrder = input.settings?.providerOrder;
  const derivedEntries = deriveProviderInstanceEntries(input.serverProviders);
  const branded = input.settings
    ? brandProviderInstanceEntries(derivedEntries, input.settings)
    : derivedEntries;
  const brandedEntries = disambiguateProviderInstanceDisplayNames(
    orderProviderInstanceEntries(branded, providerOrder),
  );

  interface ProviderBucket {
    value: string;
    label: string;
    configured: boolean;
    available: boolean;
    models: ChiefModelDropdownOption[];
    seenModelSlugs: Set<string>;
    customNames: Set<string>;
    enabledInstanceCount: number;
  }

  const buckets = new Map<string, ProviderBucket>();

  const ensureBucket = (rawId: string, customDisplayName?: string | null): ProviderBucket => {
    const canonicalId = normalizeChiefOptionProviderId(rawId);
    const existing = buckets.get(canonicalId);
    if (existing) {
      return existing;
    }
    const created: ProviderBucket = {
      value: canonicalId,
      label: formatChiefProviderLabel(canonicalId, customDisplayName),
      configured: false,
      available: false,
      models: [],
      seenModelSlugs: new Set<string>(),
      customNames: new Set<string>(),
      enabledInstanceCount: 0,
    };
    buckets.set(canonicalId, created);
    return created;
  };

  for (const entry of brandedEntries) {
    if (!entry.enabled || !entry.isAvailable) {
      continue;
    }
    if (
      isRetiredChiefProviderId(entry.driverKind) ||
      isRetiredChiefProviderId(entry.acpRegistryAgentId) ||
      isRetiredChiefProviderId(entry.instanceId) ||
      isRetiredChiefProviderId(entry.displayName)
    ) {
      continue;
    }
    const rawCanonicalInput = resolveCanonicalChiefProviderInput(entry);
    if (isRetiredChiefProviderId(rawCanonicalInput)) {
      continue;
    }
    const canonicalId = normalizeChiefOptionProviderId(rawCanonicalInput);
    if (isRetiredChiefProviderId(canonicalId)) {
      continue;
    }
    const defaultBrandLabel = formatChiefProviderLabel(canonicalId);
    const explicitSettingsName =
      input.settings?.providerInstances?.[entry.instanceId]?.displayName?.trim() ?? "";
    const hasExplicitSettingsName =
      explicitSettingsName.length > 0 && !containsUuidNoise(explicitSettingsName);
    const candidateDisplayName = hasExplicitSettingsName
      ? explicitSettingsName
      : entry.hasCustomDisplayName
        ? formatChiefProviderLabel(canonicalId, entry.displayName, {
            explicitCustomName: true,
            driverKind: entry.driverKind,
          })
        : formatChiefProviderLabel(canonicalId, entry.displayName, {
            driverKind: entry.driverKind,
          });
    const resolvedEntryLabel =
      canonicalId !== "acp" && candidateDisplayName.trim().toLowerCase() === "acp"
        ? defaultBrandLabel
        : candidateDisplayName;
    const bucket = ensureBucket(canonicalId);
    bucket.configured = true;
    bucket.available = true;
    bucket.enabledInstanceCount += 1;
    if (
      hasExplicitSettingsName ||
      (resolvedEntryLabel.length > 0 &&
        resolvedEntryLabel.toLowerCase() !== defaultBrandLabel.toLowerCase())
    ) {
      bucket.customNames.add(resolvedEntryLabel);
    }
    if (bucket.enabledInstanceCount === 1 && bucket.customNames.size === 1) {
      bucket.label = [...bucket.customNames][0]!;
    } else if (entry.driverKind === "acpRegistry" && bucket.customNames.size === 1) {
      bucket.label = [...bucket.customNames][0]!;
    } else {
      bucket.label = defaultBrandLabel;
    }

    const rawModelsBySlug = new Map<string, ServerProviderModel>();
    for (const rawModel of entry.models) {
      rawModelsBySlug.set(rawModel.slug, rawModel);
    }

    const appOptions: ReadonlyArray<{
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
    const compliantOptions = isAntigravityProviderLike(canonicalId)
      ? filterAntigravityModelsForCompliance(appOptions, input.waiver)
      : appOptions;

    for (const opt of compliantOptions) {
      if (isPlaceholderModelSlug(opt.slug) || bucket.seenModelSlugs.has(opt.slug)) {
        continue;
      }
      bucket.seenModelSlugs.add(opt.slug);
      const rawModel = rawModelsBySlug.get(opt.slug);
      const readableSlug = unwrapUsageModelSlug(opt.slug) || opt.slug;
      const rawName = opt.name?.trim() ?? "";
      const displayName = rawName ? unwrapUsageModelSlug(rawName) || rawName : readableSlug;
      const sourceParts: string[] = [];
      if (opt.subProvider && opt.subProvider.trim().length > 0) {
        sourceParts.push(opt.subProvider.trim());
      } else if (!entry.isDefault && entry.displayName.trim().length > 0) {
        sourceParts.push(entry.displayName.trim());
      }
      if (readableSlug.length > 0 && displayName.toLowerCase() !== readableSlug.toLowerCase()) {
        sourceParts.push(readableSlug);
      }
      if (opt.isCustom) {
        sourceParts.push("自定义");
      }
      bucket.models.push({
        slug: opt.slug,
        label: displayName,
        ...(sourceParts.length > 0 ? { subtitle: sourceParts.join(" · ") } : {}),
        ...(opt.isCustom ? { isCustom: true } : {}),
        ...(opt.isDefault ? { isDefault: true } : {}),
        ...(rawModel ? { rawModel } : {}),
      });
    }
  }

  // Only fall back to the active currentProvider during cold start before serverProviders arrive.
  if (
    input.serverProviders.length === 0 &&
    typeof input.currentProvider === "string" &&
    input.currentProvider.trim().length > 0 &&
    !isRetiredChiefProviderId(input.currentProvider)
  ) {
    const canonicalCurrent = normalizeChiefOptionProviderId(input.currentProvider);
    if (!isRetiredChiefProviderId(canonicalCurrent)) {
      ensureBucket(canonicalCurrent);
    }
  }

  const fallbackOrder = new Map<string, number>(
    BUILTIN_CHIEF_FALLBACK_PROVIDERS.map((id, idx) => [id, idx]),
  );

  const sortedOptions: ChiefProviderDropdownOption[] = [...buckets.values()]
    .sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      if (a.configured !== b.configured) return a.configured ? -1 : 1;
      const aRank = fallbackOrder.get(a.value) ?? 100;
      const bRank = fallbackOrder.get(b.value) ?? 100;
      if (aRank !== bRank) return aRank - bRank;
      return a.label.localeCompare(b.label);
    })
    .map(({ value, label, configured, available, models }) => ({
      value,
      label,
      configured,
      available,
      models,
    }));

  return providerOrder && providerOrder.length > 0
    ? [
        ...orderItemsByConfiguredProviderOrder(
          sortedOptions,
          (option) => option.value,
          brandedEntries,
          providerOrder,
        ),
      ]
    : sortedOptions;
}

/**
 * Builds selectable model options for the active Chief provider.
 * Preserves a legacy/custom compatibility fallback entry if the currently saved model
 * is absent from the auto-fetched provider catalog so saved configs are never lost.
 */
export function buildChiefModelDropdownItems(input: {
  readonly providerOption: ChiefProviderDropdownOption | undefined;
  readonly selectedModel: string;
}): ChiefModelDropdownOption[] {
  const models = input.providerOption?.models ?? [];
  const trimmedSelected = input.selectedModel.trim();
  if (trimmedSelected.length > 0 && !models.some((item) => item.slug === trimmedSelected)) {
    const readableSelected = unwrapUsageModelSlug(trimmedSelected) || trimmedSelected;
    return [
      {
        slug: trimmedSelected,
        label: `当前配置：${readableSelected}`,
        subtitle: "已保存模型（当前目录未返回，保留防丢值）",
        isCompatibilityFallback: true,
      },
      ...models,
    ];
  }
  return [...models];
}

/**
 * Builds the compliant QQ Group fallback engine dropdown options:
 * - Always excludes personal Antigravity (`AGY_MULTI_USER_FORBIDDEN`);
 * - Pins official Google Gemini CLI (`gemini`) at the top with recommended free-tier label;
 * - Dynamically attaches discovered Gemini CLI models (Gemini 4 / 3 / 2.5 / future models + Auto)
 *   without ever hardcoding stale model lists.
 */
export function buildQqGroupFallbackProviderOptions(
  providerOptions: readonly ChiefProviderDropdownOption[],
): ChiefProviderDropdownOption[] {
  const nonAgy = providerOptions.filter((opt) => !isAntigravityProviderLike(opt.value));
  const existingGemini = nonAgy.find((opt) => opt.value === "gemini");
  const rest = nonAgy.filter((opt) => opt.value !== "gemini");

  const rawGeminiModels = existingGemini?.models ?? [];
  const hasAuto = rawGeminiModels.some((m) => m.slug.trim().toLowerCase() === "auto");
  const normalizedGeminiModels: ChiefModelDropdownOption[] = hasAuto
    ? [...rawGeminiModels]
    : [
        {
          slug: "auto",
          label: "Auto（跟随 CLI 自动路由）",
          subtitle: "自动路由至官方最新可用模型（含 Gemini 4 / 3 / 2.5）",
          isDefault: true,
        },
        ...rawGeminiModels,
      ];

  const recommendedGeminiOption: ChiefProviderDropdownOption = {
    value: "gemini",
    label: GEMINI_QQ_FALLBACK_RECOMMENDED_LABEL,
    configured: existingGemini?.configured ?? false,
    available: existingGemini?.available ?? true,
    models: normalizedGeminiModels,
  };

  return [recommendedGeminiOption, ...rest];
}

/**
 * Resolves supported reasoning effort stops for the selected Chief Provider + Model,
 * preferring live Prismux model capabilities and falling back to `@prismux/appearance`'s
 * model-aware family presets (Codex minimal..max, Claude low..ultracode, Gemini off..max, etc.).
 * Effort stop labels always use clear English tier names (Minimal / Low / Medium / High / XHigh / Max / Ultracode).
 */
export function resolveChiefEffortSpec(input: {
  readonly provider: string;
  readonly modelSlug: string;
  readonly modelOption?: ChiefModelDropdownOption | undefined;
}): ResolvedChiefEffortSpec {
  const readableModelSlug = unwrapUsageModelSlug(input.modelSlug).trim();
  const theme = resolveReasoningModelThemeMeta(
    readableModelSlug || null,
    input.modelOption?.label ?? null,
    input.provider,
  );
  const descriptors = input.modelOption?.rawModel?.capabilities?.optionDescriptors ?? [];
  const reasoningDescriptor = descriptors.find(
    (descriptor): descriptor is Extract<typeof descriptor, { type: "select" }> =>
      descriptor.type === "select" && isReasoningControl(descriptor),
  );
  if (reasoningDescriptor) {
    const choices = selectableProviderOptionChoices(reasoningDescriptor);
    if (choices.length > 0) {
      const sliderChoices: ReasoningEffortOption[] = choices.map((choice) => {
        const englishLabel = formatEffortLabel(choice.id);
        return {
          value: choice.id,
          label: englishLabel,
          shortLabel: englishLabel,
          ...(choice.description ? { description: choice.description } : {}),
        };
      });
      return {
        familyId: theme.id,
        familyDisplayName: theme.displayName,
        stops: normalizeReasoningEffortOptions(sliderChoices, theme.id, "en"),
        source: "model-capabilities",
      };
    }
  }
  return {
    familyId: theme.id,
    familyDisplayName: theme.displayName,
    stops: getEffortPresetForFamily(theme.id, "en"),
    source: "model-family-preset",
  };
}

/**
 * Reconciles model and reasoning effort when switching Chief Provider:
 * - Resets model to `""` (follow provider default) if the previously selected model
 *   does not belong to the newly chosen provider's model catalog.
 * - Resets reasoning effort to `""` (follow provider default) if the previous effort
 *   is not supported by the new provider + model combination.
 */
export function reconcileChiefSelectionOnProviderChange(input: {
  readonly nextProviderRaw: string;
  readonly providerOptions: readonly ChiefProviderDropdownOption[];
  readonly currentModel: string;
  readonly currentEffort: string;
}): {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort: string;
} {
  const nextProvider = normalizeChiefOptionProviderId(input.nextProviderRaw);
  const nextProviderOpt = input.providerOptions.find((opt) => opt.value === nextProvider);
  const trimmedModel = input.currentModel.trim();
  const nextModelStillValid =
    trimmedModel.length > 0 &&
    Boolean(nextProviderOpt?.models.some((item) => item.slug === trimmedModel));
  const nextModel = nextModelStillValid ? trimmedModel : "";

  const nextModelOpt = nextProviderOpt?.models.find((item) => item.slug === nextModel);
  const nextEffortSpec = resolveChiefEffortSpec({
    provider: nextProvider,
    modelSlug: nextModel,
    modelOption: nextModelOpt,
  });
  const trimmedEffort = input.currentEffort.trim();
  const nextEffortStillValid =
    trimmedEffort.length > 0 && nextEffortSpec.stops.some((stop) => stop.value === trimmedEffort);

  return {
    provider: nextProvider,
    model: nextModel,
    reasoningEffort: nextEffortStillValid ? trimmedEffort : "",
  };
}

interface ChiefSlotControlsSectionProps {
  readonly daemon: Pick<PrismuxDaemonClient, "requestJson" | "switchChief">;
  readonly refreshTick: number;
  readonly runtimeChiefProvider: string;
  readonly runtimeDialMode: DialModeValue;
  readonly serverProvidersOverride?: ReadonlyArray<ServerProvider> | undefined;
  readonly settingsOverride?: UnifiedSettings | null | undefined;
  readonly activeSlotRef: RefObject<ActiveChiefSlotSnapshot>;
  readonly secretaryNameRef: RefObject<string>;
  readonly agentsMdPathRef: RefObject<string>;
  readonly onChiefSummaryChange: (summary: ChiefCommittedSummary) => void;
  readonly onRender?: (() => void) | undefined;
  readonly onError: (message: string | null) => void;
  readonly onStatus: (message: string | null) => void;
}

/**
 * Strictly memo-isolated Chief Provider / Model / Reasoning Effort / Dial controls card.
 * All draft dropdown state stays local to this component so switching Provider or Model
 * NEVER re-renders SettingsPageContainer, AGENTS.md editor, Memory search, Obsidian card,
 * or E2EE Sync forms.
 */
const ChiefSlotControlsSection = memo(function ChiefSlotControlsSection({
  daemon,
  refreshTick,
  runtimeChiefProvider,
  runtimeDialMode,
  serverProvidersOverride,
  settingsOverride,
  activeSlotRef,
  secretaryNameRef,
  agentsMdPathRef,
  onChiefSummaryChange,
  onRender,
  onError,
  onStatus,
}: ChiefSlotControlsSectionProps) {
  onRender?.();

  const navigate = useNavigate();
  const reasoningSliderConfig = useOptionalPrismuxReasoningSlider();
  const waiver = useSubscriptionWaiverState(daemon);
  const agyAllowed = isAntigravityControlledAutomationAllowed(waiver);
  const openSubscriptionWaiver = useCallback(() => {
    void navigate({
      to: "/settings/providers",
      hash: SUBSCRIPTION_WAIVER_ANCHOR_ID,
    });
  }, [navigate]);

  const liveServerProviders = useAtomValue(primaryServerProvidersAtom);
  const liveSettings = usePrimarySettings();
  const serverProviders = serverProvidersOverride ?? liveServerProviders;
  const unifiedSettings = settingsOverride !== undefined ? settingsOverride : liveSettings;

  const [chief, setChief] = useState<ChiefStateView>(
    () =>
      chiefStateCache.get(daemon as object) ??
      createInitialChiefState(runtimeChiefProvider, runtimeDialMode),
  );
  const [selectedProvider, setSelectedProvider] = useState(() => chief.provider);
  const [selectedModel, setSelectedModel] = useState(() => chief.model);
  const [selectedEffort, setSelectedEffort] = useState(() => chief.reasoningEffort);
  const [selectedDial, setSelectedDial] = useState<DialModeValue>(() => chief.dialMode);
  const [selectedQqFallbackProvider, setSelectedQqFallbackProvider] = useState(
    () => chief.qqGroupFallbackProvider,
  );
  const [selectedQqFallbackModel, setSelectedQqFallbackModel] = useState(
    () => chief.qqGroupFallbackModel,
  );
  const [qqFallbackCustomModelMode, setQqFallbackCustomModelMode] = useState(false);
  const [geminiProbe, setGeminiProbe] = useState<GeminiCliProbeSummary | null>(null);
  const [copiedGeminiInstall, setCopiedGeminiInstall] = useState(false);
  const [savingChief, setSavingChief] = useState(false);
  const [togglingChiefEnabled, setTogglingChiefEnabled] = useState(false);

  const selectedModelRef = useRef(selectedModel);
  selectedModelRef.current = selectedModel;
  const selectedEffortRef = useRef(selectedEffort);
  selectedEffortRef.current = selectedEffort;
  const selectedDialRef = useRef(selectedDial);
  selectedDialRef.current = selectedDial;
  const runtimeChiefProviderRef = useRef(runtimeChiefProvider);
  runtimeChiefProviderRef.current = runtimeChiefProvider;
  const runtimeDialModeRef = useRef(runtimeDialMode);
  runtimeDialModeRef.current = runtimeDialMode;
  const chiefRequestSeqRef = useRef(0);

  // Base catalog derives strictly from live configured serverProviders so switching between
  // configured providers hits cache in O(1) without recomputing provider instance metadata.
  const baseProviderOptions = useMemo(
    () =>
      buildChiefProviderOptions({
        serverProviders,
        settings: unifiedSettings,
        waiver,
      }),
    [serverProviders, unifiedSettings, waiver],
  );

  const providerOptions = useMemo(() => {
    if (serverProviders.length > 0) {
      return baseProviderOptions;
    }
    const canonicalSelected = normalizeChiefOptionProviderId(selectedProvider);
    if (baseProviderOptions.some((opt) => opt.value === canonicalSelected)) {
      return baseProviderOptions;
    }
    return buildChiefProviderOptions({
      serverProviders,
      settings: unifiedSettings,
      currentProvider: selectedProvider,
      waiver,
    });
  }, [baseProviderOptions, selectedProvider, serverProviders, unifiedSettings, waiver]);

  const activeProviderOption = useMemo(
    () => providerOptions.find((opt) => opt.value === selectedProvider) ?? providerOptions[0],
    [providerOptions, selectedProvider],
  );

  const effectiveSelectedProvider = activeProviderOption?.value ?? selectedProvider;
  const isSelectedAgy = isAntigravityProviderLike(effectiveSelectedProvider);
  const isSelectedAgyThirdPartyModelBlocked =
    isSelectedAgy && !agyAllowed && isAntigravityThirdPartyModelSlug(selectedModel);

  const qqFallbackProviderOptions = useMemo(
    () => buildQqGroupFallbackProviderOptions(providerOptions),
    [providerOptions],
  );
  const activeQqFallbackProviderOption = useMemo(
    () => qqFallbackProviderOptions.find((opt) => opt.value === selectedQqFallbackProvider),
    [qqFallbackProviderOptions, selectedQqFallbackProvider],
  );
  const showQqFallbackRow = isSelectedAgy || selectedQqFallbackProvider.trim().length > 0;
  const isQqFallbackGemini = selectedQqFallbackProvider.trim().toLowerCase() === "gemini";
  const qqFallbackCatalogModels = activeQqFallbackProviderOption?.models ?? [];
  const trimmedQqFallbackModel = selectedQqFallbackModel.trim();
  const isQqFallbackModelInCatalog =
    trimmedQqFallbackModel.length === 0 ||
    qqFallbackCatalogModels.some((item) => item.slug === trimmedQqFallbackModel);
  const showQqFallbackCustomInput =
    selectedQqFallbackProvider.trim().length > 0 &&
    (qqFallbackCustomModelMode || !isQqFallbackModelInCatalog);

  useEffect(() => {
    if (!showQqFallbackRow) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await daemon.requestJson<{
          readonly providers?: ReadonlyArray<{
            readonly providerId?: string;
            readonly installed?: boolean;
            readonly version?: string | null;
            readonly authLabel?: string;
            readonly status?: string;
          }>;
        }>("/v1/providers/probe?provider=gemini");
        if (cancelled) return;
        const entry = Array.isArray(res?.providers)
          ? res.providers.find((p) => p?.providerId === "gemini")
          : undefined;
        if (!entry || typeof entry.installed !== "boolean") return;
        const next: GeminiCliProbeSummary = {
          installed: entry.installed,
          version: typeof entry.version === "string" ? entry.version : null,
          authLabel: typeof entry.authLabel === "string" ? entry.authLabel : "",
          status: typeof entry.status === "string" ? entry.status : "",
        };
        setGeminiProbe((prev) =>
          prev &&
          prev.installed === next.installed &&
          prev.version === next.version &&
          prev.authLabel === next.authLabel &&
          prev.status === next.status
            ? prev
            : next,
        );
      } catch {
        // Non-fatal: isolated test mocks or older daemons may not serve /v1/providers/probe.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [daemon, refreshTick, showQqFallbackRow]);

  const handleCopyGeminiInstallCmd = useCallback(() => {
    try {
      void navigator.clipboard?.writeText(GEMINI_CLI_INSTALL_COMMAND);
      setCopiedGeminiInstall(true);
      setTimeout(() => setCopiedGeminiInstall(false), 1_800);
    } catch {
      // Ignore clipboard permission denial.
    }
  }, []);

  const activeProviderLabel =
    activeProviderOption?.label ?? formatChiefProviderLabel(effectiveSelectedProvider);
  const providerOptionsRef = useRef(providerOptions);
  providerOptionsRef.current = providerOptions;
  const committedProviderLabel =
    providerOptions.find((opt) => opt.value === chief.provider)?.label ??
    formatChiefProviderLabel(chief.provider);
  const lastReportedCommittedLabelRef = useRef(committedProviderLabel);

  useEffect(() => {
    if (committedProviderLabel === lastReportedCommittedLabelRef.current) {
      return;
    }
    lastReportedCommittedLabelRef.current = committedProviderLabel;
    startTransition(() => {
      onChiefSummaryChange({
        enabled: chief.enabled,
        secretaryName: chief.secretaryName,
        agentsMdPath: chief.agentsMdPath,
        provider: chief.provider,
        providerLabel: committedProviderLabel,
        model: chief.model,
        reasoningEffort: chief.reasoningEffort,
        dialMode: chief.dialMode,
        coreConnected: chief.coreConnected,
      });
    });
  }, [
    chief.agentsMdPath,
    chief.coreConnected,
    chief.dialMode,
    chief.enabled,
    chief.model,
    chief.provider,
    chief.reasoningEffort,
    chief.secretaryName,
    committedProviderLabel,
    onChiefSummaryChange,
  ]);

  // Keep shared draft snapshot ref synced without triggering parent re-renders.
  activeSlotRef.current = {
    provider: effectiveSelectedProvider,
    providerLabel: activeProviderLabel,
    model: selectedModel,
    reasoningEffort: selectedEffort,
    dialMode: selectedDial,
  };

  const modelDropdownItems = useMemo(() => {
    const rawItems = buildChiefModelDropdownItems({
      providerOption: activeProviderOption,
      selectedModel,
    });
    if (!isSelectedAgy || agyAllowed) {
      return rawItems;
    }
    return [...filterAntigravityModelsForCompliance(rawItems, waiver)];
  }, [activeProviderOption, agyAllowed, isSelectedAgy, selectedModel, waiver]);

  const activeModelOption = useMemo(
    () => modelDropdownItems.find((item) => item.slug === selectedModel.trim()),
    [modelDropdownItems, selectedModel],
  );

  const effortSpec = useMemo(
    () =>
      resolveChiefEffortSpec({
        provider: effectiveSelectedProvider,
        modelSlug: selectedModel,
        modelOption: activeModelOption,
      }),
    [activeModelOption, effectiveSelectedProvider, selectedModel],
  );

  // Cache rendered <SelectItem> trees so opening dropdowns or switching unrelated fields
  // avoids recreating every option node & SVG logo on each render.
  const providerSelectItems = useMemo(
    () =>
      providerOptions.map((opt) => (
        <SelectItem key={opt.value} value={opt.value}>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-2">
              <AgentBrandLogo
                provider={opt.value}
                size={14}
                iconClassName="size-3.5 opacity-100 text-current"
              />
              <span className="truncate font-medium">{opt.label}</span>
            </span>
            {opt.configured ? (
              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                已配置
              </span>
            ) : null}
          </div>
        </SelectItem>
      )),
    [providerOptions],
  );

  const modelSelectItems = useMemo(
    () =>
      modelDropdownItems.map((item) => (
        <SelectItem key={item.slug} value={item.slug}>
          <div className="flex flex-col">
            <span className="truncate font-medium">{item.label}</span>
            {item.subtitle ? (
              <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                {item.subtitle}
              </span>
            ) : null}
          </div>
        </SelectItem>
      )),
    [modelDropdownItems],
  );

  const loadChiefState = useCallback(async () => {
    const requestSeq = ++chiefRequestSeqRef.current;
    try {
      const chiefRes = await daemon.requestJson<unknown>("/v1/chief");
      if (requestSeq !== chiefRequestSeqRef.current) {
        return;
      }
      const root = asRecord(chiefRes);
      const slot = asRecord(root?.slot);
      const rawProvider =
        asString(slot?.activeProvider) ||
        asString(slot?.provider) ||
        runtimeChiefProviderRef.current ||
        "codex";
      const provider = normalizeChiefOptionProviderId(rawProvider);
      const secretaryName = normalizeChiefDisplayName(
        asString(root?.secretaryName) || asString(slot?.secretaryName),
      );
      const agentsMdPath =
        asString(root?.agentsMdPath) ||
        asString(slot?.agentsMdPath) ||
        "~/.prismux/chief/AGENTS.md";
      const model = asString(slot?.model);
      const reasoningEffort = asString(slot?.reasoningEffort) || asString(slot?.defaultEffort);
      const qqGroupFallbackProvider = asString(slot?.qqGroupFallbackProvider).trim();
      const qqGroupFallbackModel = asString(slot?.qqGroupFallbackModel).trim();
      const mode = asDialMode(root?.dialMode, runtimeDialModeRef.current);
      const providers = Array.isArray(root?.availableProviders)
        ? root.availableProviders.filter(
            (p): p is string => typeof p === "string" && !isRetiredChiefProviderId(p),
          )
        : [];
      const nextAvailableProviders = providers;
      const chiefEnabled =
        asBoolean(root?.enabled, true) && asBoolean(slot?.enabled, true);
      const nextChief: ChiefStateView = {
        enabled: chiefEnabled,
        threadId: asString(slot?.threadId),
        provider,
        secretaryName,
        agentsMdPath,
        model,
        reasoningEffort,
        dialMode: mode,
        qqGroupFallbackProvider,
        qqGroupFallbackModel,
        availableProviders: nextAvailableProviders,
        coreConnected: asBoolean(root?.coreConnected ?? root?.t3Connected, false),
        updatedAt: typeof slot?.updatedAt === "number" ? slot.updatedAt : null,
      };
      chiefStateCache.set(daemon as object, nextChief);
      const resolvedProviderLabel =
        providerOptionsRef.current.find((opt) => opt.value === provider)?.label ??
        formatChiefProviderLabel(provider);
      lastReportedCommittedLabelRef.current = resolvedProviderLabel;

      startTransition(() => {
        setChief((prev) => ({
          ...nextChief,
          availableProviders: sameStringArray(prev.availableProviders, nextAvailableProviders)
            ? prev.availableProviders
            : nextAvailableProviders,
        }));
        setSelectedProvider(provider);
        setSelectedModel(model);
        setSelectedEffort(reasoningEffort);
        setSelectedDial(mode);
        setSelectedQqFallbackProvider(qqGroupFallbackProvider);
        setSelectedQqFallbackModel(qqGroupFallbackModel);
        onChiefSummaryChange({
          enabled: chiefEnabled,
          secretaryName,
          agentsMdPath,
          provider,
          providerLabel: resolvedProviderLabel,
          model,
          reasoningEffort,
          dialMode: mode,
          coreConnected: nextChief.coreConnected,
        });
      });

      emitChiefSlotUpdated({
        enabled: chiefEnabled,
        provider,
        model: model || null,
        reasoningEffort: reasoningEffort || null,
        dialMode: mode,
        secretaryName,
        agentsMdPath,
      });
    } catch (err) {
      if (requestSeq !== chiefRequestSeqRef.current) {
        return;
      }
      onError(`主秘书状态：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [daemon, onChiefSummaryChange, onError]);

  useEffect(() => {
    void loadChiefState();
  }, [loadChiefState, refreshTick]);

  const handleProviderChange = useCallback(
    (nextRaw: string | null) => {
      if (!nextRaw) return;
      const reconciled = reconcileChiefSelectionOnProviderChange({
        nextProviderRaw: nextRaw,
        providerOptions,
        currentModel: selectedModelRef.current,
        currentEffort: selectedEffortRef.current,
      });
      const sanitizedModel =
        isAntigravityProviderLike(reconciled.provider) &&
        !agyAllowed &&
        isAntigravityThirdPartyModelSlug(reconciled.model)
          ? ""
          : reconciled.model;
      const nextOpt = providerOptions.find((opt) => opt.value === reconciled.provider);
      activeSlotRef.current = {
        provider: reconciled.provider,
        providerLabel: nextOpt?.label ?? formatChiefProviderLabel(reconciled.provider),
        model: sanitizedModel,
        reasoningEffort: reconciled.reasoningEffort,
        dialMode: selectedDialRef.current,
      };
      setSelectedProvider(reconciled.provider);
      setSelectedModel(sanitizedModel);
      setSelectedEffort(reconciled.reasoningEffort);
    },
    [activeSlotRef, agyAllowed, providerOptions],
  );

  const handleModelChange = useCallback(
    (nextRaw: string | null) => {
      if (!nextRaw) return;
      const nextModel = nextRaw === CHIEF_DEFAULT_MODEL_SENTINEL ? "" : nextRaw;
      const nextModelOpt = activeProviderOption?.models.find((item) => item.slug === nextModel);
      const nextEffortSpec = resolveChiefEffortSpec({
        provider: effectiveSelectedProvider,
        modelSlug: nextModel,
        modelOption: nextModelOpt,
      });
      const currentEffort = selectedEffortRef.current.trim();
      const nextEffort =
        currentEffort.length > 0 &&
        !nextEffortSpec.stops.some((stop) => stop.value === currentEffort)
          ? ""
          : selectedEffortRef.current;

      activeSlotRef.current = {
        ...activeSlotRef.current,
        model: nextModel,
        reasoningEffort: nextEffort,
      };
      setSelectedModel(nextModel);
      if (nextEffort !== selectedEffortRef.current) {
        setSelectedEffort(nextEffort);
      }
    },
    [activeProviderOption, activeSlotRef, effectiveSelectedProvider],
  );

  const handleSliderEffortChange = useCallback(
    (nextValue: string) => {
      activeSlotRef.current = {
        ...activeSlotRef.current,
        reasoningEffort: nextValue,
      };
      setSelectedEffort(nextValue);
    },
    [activeSlotRef],
  );

  const handleResetEffort = useCallback(() => {
    activeSlotRef.current = {
      ...activeSlotRef.current,
      reasoningEffort: "",
    };
    setSelectedEffort("");
  }, [activeSlotRef]);

  const handleSaveChief = useCallback(async () => {
    const normalizedProvider = normalizeChiefOptionProviderId(effectiveSelectedProvider);
    const trimmedModel = selectedModel.trim();
    if (
      !agyAllowed &&
      isAntigravityProviderLike(normalizedProvider) &&
      isAntigravityThirdPartyModelSlug(trimmedModel)
    ) {
      openSubscriptionWaiver();
      return;
    }
    if (providerOptions.length === 0) {
      return;
    }
    const requestSeq = ++chiefRequestSeqRef.current;
    setSavingChief(true);
    onError(null);
    onStatus(null);
    try {
      const trimmedEffort = selectedEffort.trim();
      const trimmedFallbackProvider = selectedQqFallbackProvider.trim();
      const trimmedFallbackModel = trimmedFallbackProvider ? selectedQqFallbackModel.trim() : "";
      const currentSecretaryName = secretaryNameRef.current;
      const currentAgentsMdPath = agentsMdPathRef.current;
      const switchRes = await daemon.switchChief({
        provider: normalizedProvider,
        model: trimmedModel,
        dialMode: selectedDial,
        reasoningEffort: trimmedEffort,
        defaultEffort: trimmedEffort,
        secretaryName: currentSecretaryName,
        ...(trimmedFallbackProvider !== chief.qqGroupFallbackProvider ||
        trimmedFallbackModel !== chief.qqGroupFallbackModel
          ? {
              qqGroupFallbackProvider: trimmedFallbackProvider,
              qqGroupFallbackModel: trimmedFallbackModel,
            }
          : {}),
      });
      if (requestSeq !== chiefRequestSeqRef.current) {
        return;
      }

      const switchRoot = asRecord(switchRes);
      const switchSlot = asRecord(switchRoot?.slot);
      const finalProvider = normalizeChiefOptionProviderId(
        asString(switchSlot?.activeProvider) ||
          asString(switchSlot?.provider) ||
          normalizedProvider,
      );
      const finalModel =
        switchSlot && typeof switchSlot.model === "string" ? switchSlot.model.trim() : trimmedModel;
      const finalEffort =
        switchSlot &&
        (typeof switchSlot.reasoningEffort === "string" ||
          typeof switchSlot.defaultEffort === "string")
          ? (asString(switchSlot.reasoningEffort) || asString(switchSlot.defaultEffort)).trim()
          : trimmedEffort;
      const finalFallbackProvider =
        switchSlot && typeof switchSlot.qqGroupFallbackProvider === "string"
          ? switchSlot.qqGroupFallbackProvider.trim()
          : trimmedFallbackProvider;
      const finalFallbackModel =
        switchSlot && typeof switchSlot.qqGroupFallbackModel === "string"
          ? switchSlot.qqGroupFallbackModel.trim()
          : trimmedFallbackModel;
      const finalDialMode = asDialMode(switchRoot?.dialMode, selectedDial);
      const finalSecretaryName = normalizeChiefDisplayName(
        asString(switchRoot?.secretaryName) ||
          asString(switchSlot?.secretaryName) ||
          currentSecretaryName,
      );
      const finalAgentsMdPath =
        asString(switchRoot?.agentsMdPath) ||
        asString(switchSlot?.agentsMdPath) ||
        currentAgentsMdPath;
      const finalCoreConnected = asBoolean(
        switchRoot?.coreConnected ?? switchRoot?.t3Connected,
        chief.coreConnected,
      );
      const finalProviders = Array.isArray(switchRoot?.availableProviders)
        ? switchRoot.availableProviders.filter(
            (p): p is string => typeof p === "string" && !isRetiredChiefProviderId(p),
          )
        : chief.availableProviders;

      const finalEnabled = asBoolean(
        switchRoot?.enabled ?? switchSlot?.enabled,
        chief.enabled,
      );
      const nextChief: ChiefStateView = {
        enabled: finalEnabled,
        threadId: asString(switchSlot?.threadId) || chief.threadId,
        provider: finalProvider,
        secretaryName: finalSecretaryName,
        agentsMdPath: finalAgentsMdPath,
        model: finalModel,
        reasoningEffort: finalEffort,
        dialMode: finalDialMode,
        qqGroupFallbackProvider: finalFallbackProvider,
        qqGroupFallbackModel: finalFallbackModel,
        availableProviders: finalProviders,
        coreConnected: finalCoreConnected,
        updatedAt: typeof switchSlot?.updatedAt === "number" ? switchSlot.updatedAt : Date.now(),
      };
      chiefStateCache.set(daemon as object, nextChief);

      const brandLabel =
        providerOptionsRef.current.find((opt) => opt.value === finalProvider)?.label ??
        formatChiefProviderLabel(finalProvider);
      lastReportedCommittedLabelRef.current = brandLabel;

      emitChiefSlotUpdated({
        enabled: finalEnabled,
        provider: finalProvider,
        model: finalModel || null,
        reasoningEffort: finalEffort || null,
        dialMode: finalDialMode,
        secretaryName: finalSecretaryName,
        agentsMdPath: finalAgentsMdPath,
      });

      const readableModelLabel =
        finalModel.length > 0
          ? (providerOptionsRef.current
              .find((opt) => opt.value === finalProvider)
              ?.models.find((m) => m.slug === finalModel)?.label ??
            unwrapUsageModelSlug(finalModel) ??
            finalModel)
          : "";
      const modelSummary = readableModelLabel.length > 0 ? ` · 模型：${readableModelLabel}` : "";
      const effortSummary =
        finalEffort.length > 0
          ? ` · 思考强度：${formatEffortLabel(finalEffort)}`
          : " · 思考强度：跟随默认";
      onStatus(
        `主秘书「${finalSecretaryName}」底层引擎已切换为 ${brandLabel}${modelSummary}${effortSummary}（档位：${finalDialMode}；独立 AGENTS.md 与称呼已完整保留）。`,
      );
      startTransition(() => {
        setChief((prev) => ({
          ...nextChief,
          availableProviders: sameStringArray(prev.availableProviders, finalProviders)
            ? prev.availableProviders
            : finalProviders,
        }));
        setSelectedProvider(finalProvider);
        setSelectedModel(finalModel);
        setSelectedEffort(finalEffort);
        setSelectedDial(finalDialMode);
        setSelectedQqFallbackProvider(finalFallbackProvider);
        setSelectedQqFallbackModel(finalFallbackModel);
        onChiefSummaryChange({
          enabled: finalEnabled,
          secretaryName: finalSecretaryName,
          agentsMdPath: finalAgentsMdPath,
          provider: finalProvider,
          providerLabel: brandLabel,
          model: finalModel,
          reasoningEffort: finalEffort,
          dialMode: finalDialMode,
          coreConnected: finalCoreConnected,
        });
      });
    } catch (err) {
      if (requestSeq !== chiefRequestSeqRef.current) {
        return;
      }
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestSeq === chiefRequestSeqRef.current) {
        setSavingChief(false);
      }
    }
  }, [
    agentsMdPathRef,
    agyAllowed,
    chief.availableProviders,
    chief.coreConnected,
    chief.qqGroupFallbackModel,
    chief.qqGroupFallbackProvider,
    chief.threadId,
    daemon,
    effectiveSelectedProvider,
    onChiefSummaryChange,
    onError,
    onStatus,
    openSubscriptionWaiver,
    providerOptions.length,
    secretaryNameRef,
    selectedDial,
    selectedEffort,
    selectedModel,
    selectedQqFallbackModel,
    selectedQqFallbackProvider,
  ]);

  const trimmedSelectedModel = selectedModel.trim();
  const trimmedSelectedEffort = selectedEffort.trim();
  const hasUnsavedChiefChanges =
    effectiveSelectedProvider !== chief.provider ||
    trimmedSelectedModel !== chief.model.trim() ||
    trimmedSelectedEffort !== chief.reasoningEffort.trim() ||
    selectedDial !== chief.dialMode ||
    selectedQqFallbackProvider.trim() !== chief.qqGroupFallbackProvider.trim() ||
    selectedQqFallbackModel.trim() !== chief.qqGroupFallbackModel.trim();

  const handleToggleChiefEnabled = useCallback(
    async (nextEnabled: boolean) => {
      if (togglingChiefEnabled) return;
      setTogglingChiefEnabled(true);
      onError(null);
      try {
        await daemon.requestJson<{ ok?: boolean; enabled?: boolean }>("/v1/chief/enabled", {
          method: "PUT",
          body: JSON.stringify({ enabled: nextEnabled }),
        });
        const nextChief: ChiefStateView = {
          ...chief,
          enabled: nextEnabled,
          updatedAt: Date.now(),
        };
        chiefStateCache.set(daemon as object, nextChief);
        setChief(nextChief);
        onChiefSummaryChange({
          enabled: nextEnabled,
          secretaryName: nextChief.secretaryName,
          agentsMdPath: nextChief.agentsMdPath,
          provider: nextChief.provider,
          providerLabel: committedProviderLabel,
          model: nextChief.model,
          reasoningEffort: nextChief.reasoningEffort,
          dialMode: nextChief.dialMode,
          coreConnected: nextChief.coreConnected,
        });
        emitChiefSlotUpdated({
          enabled: nextEnabled,
          provider: nextChief.provider,
          model: nextChief.model || null,
          reasoningEffort: nextChief.reasoningEffort || null,
          dialMode: nextChief.dialMode,
          secretaryName: nextChief.secretaryName,
          agentsMdPath: nextChief.agentsMdPath,
        });
        onStatus(
          nextEnabled
            ? "已重新启用主秘书功能：桌面主秘书工作区、QQ/邮件智能受理与夜间工场已恢复。"
            : "已关闭主秘书功能：侧栏主秘书工作区已隐藏，QQ/群沙箱/智能邮件受理与夜间工场均已暂停且不再注入主秘书 MCP；普通对话仍可使用独立邮箱 MCP。",
        );
      } catch (err) {
        onError(`切换主秘书开关失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setTogglingChiefEnabled(false);
      }
    },
    [chief, committedProviderLabel, daemon, onChiefSummaryChange, onError, onStatus, togglingChiefEnabled],
  );

  return (
    <>
      <SettingsRow
        title="启用主秘书"
        description="开启后启用桌面主秘书工作区、QQ 私聊/群沙箱、邮件智能受理与夜间工场；关闭后上述功能同步暂停并标记封禁（不再创建主秘书 MCP），普通对话仍可正常使用独立邮箱 MCP。"
        control={
          <div className="flex items-center gap-2">
            {!chief.enabled ? (
              <Badge variant="error" size="sm" className="gap-1">
                <BanIcon className="size-3" />
                主秘书已关闭 · 已禁用
              </Badge>
            ) : null}
            <Switch
              data-testid="chief-master-enabled-switch"
              aria-label="启用主秘书"
              disabled={togglingChiefEnabled}
              checked={chief.enabled !== false}
              onCheckedChange={(checked) => void handleToggleChiefEnabled(checked)}
            />
          </div>
        }
      >
        {!chief.enabled ? (
          <div
            role="status"
            data-testid="chief-disabled-banner"
            className="mt-2.5 mb-2 flex items-center gap-2 rounded-lg border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <BanIcon className="size-3.5 shrink-0" aria-hidden />
            <span>
              主秘书当前已关闭：已隐藏侧栏工作区、停用 QQ 路由与夜间工场且不再向模型注入主秘书 MCP；你仍可在「邮箱管理」开启邮箱通道并在普通对话中调用独立邮箱 MCP（prismux_email_check / prismux_email_send）。
            </span>
          </div>
        ) : null}
      </SettingsRow>

      <SettingsRow
        title="主秘书引擎"
        description="选择负责主秘书对话的代理引擎，热切换保留当前上下文。"
        control={
          providerOptions.length === 0 ? (
            <div
              data-pmx-chief-empty-providers="true"
              className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground"
            >
              <span>暂无已配置的智能体</span>
              <Button size="xs" variant="outline" render={<Link to="/settings/providers" />}>
                前往智能体配置 →
              </Button>
            </div>
          ) : (
            <div className={`${SETTINGS_CONTROL_MD} max-w-full`}>
              <Select
                modal={false}
                value={effectiveSelectedProvider}
                onValueChange={handleProviderChange}
              >
                <SelectTrigger size="sm" data-pmx-chief-provider-select="">
                  <SelectValue>
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <AgentBrandLogo
                        provider={effectiveSelectedProvider}
                        size={14}
                        iconClassName="size-3.5 opacity-100 text-current"
                      />
                      <span className="truncate font-medium">{activeProviderLabel}</span>
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>{providerSelectItems}</SelectPopup>
              </Select>
            </div>
          )
        }
      >
        {isSelectedAgyThirdPartyModelBlocked ? (
          <div
            role="alert"
            data-pmx-chief-agy-waiver-banner="true"
            className="mt-2.5 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
              <span>
                Antigravity 内置第三方模型需签署免责后解锁；切换为第一方 Gemini 模型可直接免签使用
              </span>
            </span>
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              data-pmx-chief-open-waiver="true"
              onClick={openSubscriptionWaiver}
            >
              前往签署免责 →
            </Button>
          </div>
        ) : null}
      </SettingsRow>

      <SettingsRow
        title="默认模型"
        description={
          activeProviderOption && activeProviderOption.models.length > 0
            ? `已同步 ${activeProviderOption.label} 的 ${activeProviderOption.models.length} 个可用模型，留空则跟随引擎默认。`
            : "留空则跟随所选引擎的默认模型。"
        }
        control={
          <div className={`${SETTINGS_CONTROL_LG} max-w-full`}>
            <Select
              modal={false}
              value={
                trimmedSelectedModel.length > 0
                  ? trimmedSelectedModel
                  : CHIEF_DEFAULT_MODEL_SENTINEL
              }
              onValueChange={handleModelChange}
            >
              <SelectTrigger size="sm" data-pmx-chief-model-select="">
                <SelectValue>
                  <span className="truncate">
                    {trimmedSelectedModel.length === 0
                      ? "跟随该提供方默认模型（留空）"
                      : (activeModelOption?.label ??
                        `当前配置：${unwrapUsageModelSlug(trimmedSelectedModel) || trimmedSelectedModel}`)}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false} className="max-h-72">
                <SelectItem value={CHIEF_DEFAULT_MODEL_SENTINEL}>
                  <div className="flex flex-col">
                    <span className="font-medium">跟随该提供方默认模型（留空）</span>
                    <span className="text-[11px] text-muted-foreground">
                      使用 {activeProviderLabel} 当前默认模型
                    </span>
                  </div>
                </SelectItem>
                {modelSelectItems}
              </SelectPopup>
            </Select>
          </div>
        }
      />

      {showQqFallbackRow ? (
        <SettingsRow
          title="QQ 群聊独立合规引擎"
          description="QQ 群聊属于多人场景，永久禁止调用个人版 Antigravity；推荐优先使用官方 Google Gemini CLI（免费官方额度，支持动态发现 Gemini 4 / 3 / 2.5 全系列与任意自定义模型 ID），留空则群聊自动硬锁拦截。"
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <div className={`${SETTINGS_CONTROL_MD} max-w-full`}>
                <Select
                  modal={false}
                  value={selectedQqFallbackProvider || "__disabled__"}
                  onValueChange={(nextRaw) => {
                    if (!nextRaw) return;
                    const nextProv = nextRaw === "__disabled__" ? "" : nextRaw;
                    setSelectedQqFallbackProvider(nextProv);
                    setSelectedQqFallbackModel("");
                    setQqFallbackCustomModelMode(false);
                  }}
                >
                  <SelectTrigger size="sm" data-pmx-chief-qq-fallback-provider="">
                    <SelectValue>
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium">
                        {selectedQqFallbackProvider ? (
                          <>
                            <AgentBrandLogo
                              provider={selectedQqFallbackProvider}
                              size={13}
                              iconClassName="size-3.5 shrink-0 opacity-100 text-current"
                            />
                            <span className="truncate">
                              {activeQqFallbackProviderOption?.label ??
                                formatChiefProviderLabel(selectedQqFallbackProvider)}
                            </span>
                          </>
                        ) : (
                          "不启用（QQ 群聊拦截个人 AGY）"
                        )}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="__disabled__">不启用（QQ 群聊拦截个人 AGY）</SelectItem>
                    {qqFallbackProviderOptions.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        <span className="inline-flex items-center gap-1.5">
                          <AgentBrandLogo
                            provider={opt.value}
                            size={13}
                            iconClassName="size-3.5 shrink-0 opacity-100 text-current"
                          />
                          <span>{opt.label}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {selectedQqFallbackProvider ? (
                <div className={`${SETTINGS_CONTROL_MD} max-w-full`}>
                  <Select
                    modal={false}
                    value={
                      showQqFallbackCustomInput
                        ? QQ_FALLBACK_CUSTOM_MODEL_SENTINEL
                        : trimmedQqFallbackModel || CHIEF_DEFAULT_MODEL_SENTINEL
                    }
                    onValueChange={(nextRaw) => {
                      if (!nextRaw) return;
                      if (nextRaw === QQ_FALLBACK_CUSTOM_MODEL_SENTINEL) {
                        setQqFallbackCustomModelMode(true);
                        return;
                      }
                      setQqFallbackCustomModelMode(false);
                      setSelectedQqFallbackModel(
                        nextRaw === CHIEF_DEFAULT_MODEL_SENTINEL ? "" : nextRaw,
                      );
                    }}
                  >
                    <SelectTrigger size="sm" data-pmx-chief-qq-fallback-model="">
                      <SelectValue>
                        <span className="truncate">
                          {showQqFallbackCustomInput
                            ? trimmedQqFallbackModel
                              ? `自定义：${trimmedQqFallbackModel}`
                              : "手动输入自定义模型 ID…"
                            : trimmedQqFallbackModel
                              ? (qqFallbackCatalogModels.find(
                                  (m) => m.slug === trimmedQqFallbackModel,
                                )?.label ?? trimmedQqFallbackModel)
                              : isQqFallbackGemini
                                ? "Auto（跟随 CLI 自动路由）"
                                : "跟随回退引擎默认模型"}
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false} className="max-h-72">
                      <SelectItem value={CHIEF_DEFAULT_MODEL_SENTINEL}>
                        {isQqFallbackGemini
                          ? "Auto（跟随 CLI 自动路由）"
                          : "跟随回退引擎默认模型"}
                      </SelectItem>
                      {qqFallbackCatalogModels
                        .filter((item) => !(isQqFallbackGemini && item.slug.toLowerCase() === "auto"))
                        .map((item) => (
                          <SelectItem key={item.slug} value={item.slug}>
                            {item.label}
                          </SelectItem>
                        ))}
                      <SelectItem value={QQ_FALLBACK_CUSTOM_MODEL_SENTINEL}>
                        手动输入自定义模型 ID…
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>
          }
        >
          {showQqFallbackCustomInput ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 pb-1">
              <Input
                size="sm"
                data-pmx-chief-qq-fallback-custom-model=""
                className="max-w-sm font-mono text-xs"
                value={selectedQqFallbackModel}
                onChange={(event) => setSelectedQqFallbackModel(event.target.value)}
                placeholder={
                  isQqFallbackGemini
                    ? "输入任意 Gemini 模型 ID（如 gemini-4-pro、gemini-3.5-pro，留空走 Auto）"
                    : "输入任意自定义模型 ID（留空跟随引擎默认）"
                }
              />
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setQqFallbackCustomModelMode(false);
                  setSelectedQqFallbackModel("");
                }}
              >
                恢复自动路由
              </Button>
            </div>
          ) : null}

          {isQqFallbackGemini && geminiProbe ? (
            geminiProbe.installed ? (
              <div
                data-pmx-chief-gemini-ready="true"
                className="mt-2 mb-1 flex flex-wrap items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/8 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
              >
                <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden />
                <span>
                  已检测到官方 Gemini CLI
                  {geminiProbe.version ? ` v${geminiProbe.version}` : ""}
                  {geminiProbe.authLabel ? ` · ${geminiProbe.authLabel}` : ""}
                </span>
              </div>
            ) : (
              <div
                role="status"
                data-pmx-chief-gemini-install-guide="true"
                className="mt-2 mb-1 space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/8 px-3 py-2.5 text-xs text-foreground"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
                    <TerminalIcon className="size-3.5 shrink-0" aria-hidden />
                    尚未在本机检测到官方 Google Gemini CLI（gemini）
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-pmx-chief-copy-gemini-install=""
                    onClick={handleCopyGeminiInstallCmd}
                  >
                    {copiedGeminiInstall ? (
                      <>
                        <CheckIcon className="size-3" />
                        已复制命令
                      </>
                    ) : (
                      <>
                        <CopyIcon className="size-3" />
                        复制安装命令
                      </>
                    )}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded border border-border/60 bg-background/70 px-2.5 py-1.5 font-mono text-[11px] text-foreground select-all">
                  {GEMINI_CLI_INSTALL_COMMAND}
                </pre>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  安装完成后，请在终端直接运行 <code className="font-mono text-foreground">gemini</code>{" "}
                  完成官方 Google 账号 OAuth 免费登录（Prismux 零触碰凭据，仅走本机官方 CLI），随后点击右上角「刷新状态」即可使用。
                </p>
              </div>
            )
          ) : null}
        </SettingsRow>
      ) : null}

      <SettingsRow
        title="思考强度"
        description="拖动或点选档位调整主秘书的默认推理深度。"
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Badge variant={trimmedSelectedEffort.length > 0 ? "info" : "outline"} size="sm">
              {trimmedSelectedEffort.length === 0
                ? "跟随提供方默认"
                : formatEffortLabel(trimmedSelectedEffort)}
            </Badge>
            {trimmedSelectedEffort.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={handleResetEffort}
                title="恢复跟随提供方默认思考强度"
              >
                <RotateCcwIcon className="size-3" />
                跟随默认
              </Button>
            ) : null}
          </div>
        }
      >
        <div className="mt-2.5 space-y-1.5 pb-2" data-pmx-chief-effort-slider="">
          <MemoizedReasoningEffortSlider
            modelId={trimmedSelectedModel || null}
            modelName={activeModelOption?.label ?? null}
            provider={effectiveSelectedProvider}
            options={effortSpec.stops}
            value={trimmedSelectedEffort || undefined}
            locale="zh"
            label={
              trimmedSelectedEffort.length > 0
                ? `${effortSpec.familyDisplayName} · 已指定 ${formatEffortLabel(trimmedSelectedEffort)}`
                : `${effortSpec.familyDisplayName} · 跟随默认（点击档位可覆盖）`
            }
            showStops
            showRunner
            runnerPreference={reasoningSliderConfig?.preference}
            runnerSizePercent={reasoningSliderConfig?.runnerSizePercent}
            deepseekDefaultRunner={reasoningSliderConfig?.deepseekDefaultRunner}
            compact
            onChange={handleSliderEffortChange}
          />
        </div>
      </SettingsRow>

      <SettingsRow title="工作模式" description="切换主秘书的执行权限与分析深度。">
        <div className="mt-2.5 space-y-3 pb-2">
          <div className="grid gap-2 sm:grid-cols-3">
            {DIAL_MODES.map((item) => {
              const active = selectedDial === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => {
                    activeSlotRef.current = {
                      ...activeSlotRef.current,
                      dialMode: item.value,
                    };
                    setSelectedDial(item.value);
                  }}
                  className={
                    active
                      ? "rounded-lg border border-primary bg-primary/10 px-3 py-2.5 text-left transition-colors"
                      : "rounded-lg border border-border/60 bg-foreground/[0.025] px-3 py-2.5 text-left transition-colors hover:bg-accent/60 dark:bg-white/[0.03]"
                  }
                >
                  <div className="text-xs font-semibold text-foreground">{item.label}</div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">{item.desc}</div>
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {hasUnsavedChiefChanges ? (
              <Badge variant="warning" size="sm" data-pmx-chief-dirty-badge="">
                有未保存配置
              </Badge>
            ) : null}
            <Button
              size="sm"
              data-pmx-chief-save-button=""
              disabled={
                savingChief || isSelectedAgyThirdPartyModelBlocked || providerOptions.length === 0
              }
              onClick={() => {
                void handleSaveChief();
              }}
            >
              <SaveIcon className="size-3.5" />
              {savingChief ? "应用中…" : "应用主秘书配置"}
            </Button>
          </div>
        </div>
      </SettingsRow>

      <SettingsRow
        title="秘书区专用权限模式"
        description="主秘书工作区默认全权限放开，常规读写、MCP 与子代理编排零打扰直通；仅命中极度高危操作（强制删库/删目录、git push --force、修改敏感凭据等）时才会暂停审批，并同步推送审批卡片到主人 QQ 私聊，支持直接回复「批准」/「拒绝」远程审批。"
        control={
          <Badge variant="success" size="sm">
            全放开 · 极度高危 QQ 私聊审批
          </Badge>
        }
      />

      <SettingsRow
        title="主秘书工作区提示音"
        description="普通工作区的权限审批与任务完成默认开启提示音；主秘书工作区默认静音（避免 QQ/邮件常驻任务频繁响铃），如需开启请切换右侧开关。"
        control={
          <Switch
            checked={liveSettings.chiefSoundEnabled}
            aria-label="主秘书工作区提示音"
            onCheckedChange={(checked) => {
              if (checked) unlockNotificationAudio();
              void updateClientSettings({ chiefSoundEnabled: Boolean(checked) });
            }}
          />
        }
      />
    </>
  );
});

interface PrismuxMemorySyncSettingsPageShellProps {
  readonly mode?: "all" | "memory";
  readonly daemon: MemorySyncDaemonSubset;
  readonly daemonReady: boolean;
  readonly runtimeChiefProvider: string;
  readonly runtimeDialMode: DialModeValue;
  readonly serverProvidersOverride?: ReadonlyArray<ServerProvider> | undefined;
  readonly settingsOverride?: UnifiedSettings | null | undefined;
  readonly initialTabOverride?: PrismuxMemorySettingsTabId | undefined;
  readonly onSectionRender?: ((section: PrismuxMemorySyncSectionKey) => void) | undefined;
}

const PrismuxMemorySyncSettingsPageShell = memo(function PrismuxMemorySyncSettingsPageShell({
  mode = "all",
  daemon,
  daemonReady,
  runtimeChiefProvider,
  runtimeDialMode,
  serverProvidersOverride,
  settingsOverride,
  initialTabOverride,
  onSectionRender,
}: PrismuxMemorySyncSettingsPageShellProps) {
  const showSyncSection = mode === "all";
  const cachedChief = chiefStateCache.get(daemon as object);
  const initialProvider = normalizeChiefOptionProviderId(
    cachedChief?.provider ?? runtimeChiefProvider,
  );

  const [refreshTick, setRefreshTick] = useState(0);
  const [memoryRefreshTick, setMemoryRefreshTick] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [chiefSummary, setChiefSummary] = useState<ChiefCommittedSummary>(() => ({
    enabled: cachedChief?.enabled ?? true,
    secretaryName: cachedChief?.secretaryName ?? DEFAULT_CHIEF_DISPLAY_NAME,
    agentsMdPath: cachedChief?.agentsMdPath ?? "~/.prismux/chief/AGENTS.md",
    provider: initialProvider,
    providerLabel: formatChiefProviderLabel(initialProvider),
    model: cachedChief?.model ?? "",
    reasoningEffort: cachedChief?.reasoningEffort ?? "",
    dialMode: cachedChief?.dialMode ?? runtimeDialMode,
    coreConnected: cachedChief?.coreConnected ?? false,
  }));

  const activeSlotRef = useRef<ActiveChiefSlotSnapshot>({
    provider: chiefSummary.provider,
    providerLabel: chiefSummary.providerLabel,
    model: chiefSummary.model,
    reasoningEffort: chiefSummary.reasoningEffort,
    dialMode: chiefSummary.dialMode,
  });
  const secretaryNameRef = useRef(chiefSummary.secretaryName);
  secretaryNameRef.current = chiefSummary.secretaryName;
  const agentsMdPathRef = useRef(chiefSummary.agentsMdPath);
  agentsMdPathRef.current = chiefSummary.agentsMdPath;
  const onSectionRenderRef = useRef(onSectionRender);
  onSectionRenderRef.current = onSectionRender;

  const handleChiefSlotRender = useCallback(() => {
    onSectionRenderRef.current?.("chiefSlot");
  }, []);
  const handleIdentityRender = useCallback(() => {
    onSectionRenderRef.current?.("identityAgentsMd");
  }, []);
  const handleSessionsRender = useCallback(() => {
    onSectionRenderRef.current?.("sessions");
  }, []);
  const handleMemoryRender = useCallback(() => {
    onSectionRenderRef.current?.("memory");
  }, []);
  const handleObsidianRender = useCallback(() => {
    onSectionRenderRef.current?.("obsidian");
  }, []);
  const handleSyncRender = useCallback(() => {
    onSectionRenderRef.current?.("sync");
  }, []);

  const handleChiefSummaryChange = useCallback((next: ChiefCommittedSummary) => {
    setChiefSummary((prev) => (sameChiefSummary(prev, next) ? prev : next));
  }, []);

  const handleIdentityUpdated = useCallback(
    ({
      secretaryName,
      agentsMdPath,
    }: {
      readonly secretaryName: string;
      readonly agentsMdPath: string;
    }) => {
      setChiefSummary((prev) =>
        prev.secretaryName === secretaryName && prev.agentsMdPath === agentsMdPath
          ? prev
          : { ...prev, secretaryName, agentsMdPath },
      );
    },
    [],
  );

  const handleError = useCallback((msg: string | null) => {
    if (msg !== null) {
      setStatusMsg(null);
    }
    setErrorMsg(msg);
  }, []);

  const handleStatus = useCallback((msg: string | null) => {
    if (msg !== null) {
      setErrorMsg(null);
    }
    setStatusMsg(msg);
  }, []);

  const handleMemoryDataChanged = useCallback(() => {
    startTransition(() => {
      setMemoryRefreshTick((prev) => prev + 1);
    });
  }, []);

  const handleRefreshAll = useCallback(() => {
    setErrorMsg(null);
    startTransition(() => {
      setRefreshTick((prev) => prev + 1);
    });
  }, []);

  const tabs: SettingsSegmentedTabItem[] = [
    {
      id: "chief",
      label: "主秘书与人设",
      hashAnchors: [
        "prismux-memory",
        "prismux-memory-sync",
        "prismux-chief-slot",
        "chief-identity",
        "chief-agents-md",
      ],
      content: (
        <SettingsSection id="prismux-chief-slot" title="主秘书引擎与人设">
          <ChiefSlotControlsSection
            daemon={daemon}
            refreshTick={refreshTick}
            runtimeChiefProvider={runtimeChiefProvider}
            runtimeDialMode={runtimeDialMode}
            serverProvidersOverride={serverProvidersOverride}
            settingsOverride={settingsOverride}
            activeSlotRef={activeSlotRef}
            secretaryNameRef={secretaryNameRef}
            agentsMdPathRef={agentsMdPathRef}
            onChiefSummaryChange={handleChiefSummaryChange}
            onRender={handleChiefSlotRender}
            onError={handleError}
            onStatus={handleStatus}
          />

          <ChiefIdentityAndAgentsMdSection
            daemon={daemon}
            secretaryName={chiefSummary.secretaryName}
            agentsMdPath={chiefSummary.agentsMdPath}
            activeProvider={chiefSummary.provider}
            activeProviderLabel={chiefSummary.providerLabel}
            activeModel={chiefSummary.model}
            activeEffort={chiefSummary.reasoningEffort}
            activeDialMode={chiefSummary.dialMode}
            activeSlotRef={activeSlotRef}
            onRender={handleIdentityRender}
            onIdentityUpdated={handleIdentityUpdated}
            onError={handleError}
            onStatus={handleStatus}
          />

          <div className="px-4 pt-1 pb-4 sm:px-5">
            <ChiefUnifiedChannelMatrixCard
              daemon={daemon}
              secretaryName={chiefSummary.secretaryName}
              chiefEnabled={chiefSummary.enabled}
              daemonReady={daemonReady}
              onError={handleError}
              onStatus={handleStatus}
            />
          </div>
        </SettingsSection>
      ),
    },
    {
      id: "sessions",
      label: "会话管理",
      hashAnchors: ["prismux-chief-sessions", "chief-sessions"],
      content: (
        <ChiefSessionManagerSection
          daemon={daemon}
          refreshTick={refreshTick}
          onRender={handleSessionsRender}
          onMemoryChanged={handleMemoryDataChanged}
          onError={handleError}
          onStatus={handleStatus}
        />
      ),
    },
    {
      id: "memory",
      label: "混合记忆库",
      hashAnchors: ["prismux-memory-engine", "memory-search"],
      content: (
        <PrismuxMemoryEngineSection
          daemon={daemon}
          refreshTick={refreshTick + memoryRefreshTick}
          secretaryName={chiefSummary.secretaryName}
          activeProvider={chiefSummary.provider}
          activeProviderLabel={chiefSummary.providerLabel}
          activeModel={chiefSummary.model}
          activeSlotRef={activeSlotRef}
          includeObsidian={false}
          onRender={handleMemoryRender}
          onObsidianRender={handleObsidianRender}
          onError={handleError}
          onStatus={handleStatus}
        />
      ),
    },
    {
      id: "obsidian",
      label: "Obsidian 迁移",
      hashAnchors: ["prismux-obsidian-import", "obsidian-import"],
      content: (
        <SettingsSection id="prismux-obsidian-import" title="Obsidian 笔记迁移">
          <ObsidianAgentImportCard
            daemon={daemon}
            secretaryName={chiefSummary.secretaryName}
            activeProvider={chiefSummary.provider}
            activeProviderLabel={chiefSummary.providerLabel}
            activeModel={chiefSummary.model}
            activeSlotRef={activeSlotRef}
            onRender={handleObsidianRender}
            onCommitted={handleMemoryDataChanged}
            onError={handleError}
            onStatus={handleStatus}
          />
        </SettingsSection>
      ),
    },
    ...(showSyncSection
      ? [
          {
            id: "sync",
            label: "加密同步",
            hashAnchors: ["prismux-e2ee-sync", "prismux-sync"],
            content: (
              <PrismuxSyncEngineSection
                daemon={daemon}
                daemonReady={daemonReady}
                refreshTick={refreshTick}
                onRender={handleSyncRender}
                onSynced={handleMemoryDataChanged}
                onError={handleError}
                onStatus={handleStatus}
              />
            ),
          } satisfies SettingsSegmentedTabItem,
        ]
      : []),
  ];

  return (
    <SettingsPageContainer>
      <div
        id={showSyncSection ? "prismux-memory-sync" : "prismux-memory"}
        data-pmx-memory-settings-page={showSyncSection ? undefined : ""}
        className="flex flex-wrap items-center justify-between gap-3 px-1"
      >
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <DatabaseIcon className="size-4 text-primary" />
            <h1 className="text-base font-semibold tracking-tight text-foreground">秘书与记忆</h1>
            <Badge variant={daemonReady ? "success" : "warning"} size="sm">
              {daemonReady ? "服务在线" : "服务未连接"}
            </Badge>
            <Badge
              variant={chiefSummary.coreConnected ? "info" : "outline"}
              size="sm"
              className="gap-1"
            >
              <BotIcon className="size-3" />
              {chiefSummary.coreConnected ? "已桥接" : "本地模式"}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            管理主秘书引擎与人设、统一溯源清理秘书与桥接会话、检索长期记忆或后台迁移 Obsidian 笔记。
          </p>
        </div>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          <AlertTriangleIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{errorMsg}</span>
        </div>
      ) : null}

      {statusMsg ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-2 rounded-lg border border-success/35 bg-success/10 px-3.5 py-2.5 text-xs text-success-foreground"
        >
          <CheckCircle2Icon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">{statusMsg}</span>
        </div>
      ) : null}

      <SettingsSegmentedTabs
        tabs={tabs}
        defaultTabId={initialTabOverride ?? "chief"}
        ariaLabel="秘书与记忆分区"
        trailingAction={
          <Button type="button" size="xs" variant="outline" onClick={handleRefreshAll}>
            <RefreshCwIcon className="size-3.5" />
            刷新状态
          </Button>
        }
      />
    </SettingsPageContainer>
  );
});

/**
 * Dedicated `/settings/memory` control center ("秘书与记忆"), organized into 3 segmented tabs:
 * 1. `chief` (主秘书与人设)
 * 2. `memory` (混合记忆库)
 * 3. `obsidian` (Obsidian 迁移)
 */
export function PrismuxMemorySettingsPage({
  serverProvidersOverride,
  settingsOverride,
  daemonOverride,
  daemonReadyOverride,
  initialTabOverride,
  onSectionRender,
}: PrismuxMemorySyncSettingsPageProps = {}) {
  const runtime = useOptionalPrismuxRuntime();
  const daemon = daemonOverride ?? runtime?.daemon ?? prismuxDaemonClient;
  const daemonReady = daemonReadyOverride ?? runtime?.daemonInfo.ready ?? false;
  const runtimeChiefProvider = runtime?.chiefProvider ?? "codex";
  const runtimeDialMode = runtime?.dialMode ?? "agent";

  return (
    <PrismuxMemorySyncSettingsPageShell
      mode="memory"
      daemon={daemon}
      daemonReady={daemonReady}
      runtimeChiefProvider={runtimeChiefProvider}
      runtimeDialMode={runtimeDialMode}
      serverProvidersOverride={serverProvidersOverride}
      settingsOverride={settingsOverride}
      initialTabOverride={initialTabOverride}
      onSectionRender={onSectionRender}
    />
  );
}

/**
 * Legacy combined view (kept exported for compatibility & render-isolation regression tests).
 * Live routes now split into `/settings/memory` (`PrismuxMemorySettingsPage`) and
 * `/settings/sync` (`PrismuxSyncSettingsPage`), with `/settings/memory-sync` redirecting automatically.
 */
export function PrismuxMemorySyncSettingsPage({
  serverProvidersOverride,
  settingsOverride,
  daemonOverride,
  daemonReadyOverride,
  initialTabOverride,
  onSectionRender,
}: PrismuxMemorySyncSettingsPageProps = {}) {
  const runtime = useOptionalPrismuxRuntime();
  const daemon = daemonOverride ?? runtime?.daemon ?? prismuxDaemonClient;
  const daemonReady = daemonReadyOverride ?? runtime?.daemonInfo.ready ?? false;
  const runtimeChiefProvider = runtime?.chiefProvider ?? "codex";
  const runtimeDialMode = runtime?.dialMode ?? "agent";

  return (
    <PrismuxMemorySyncSettingsPageShell
      mode="all"
      daemon={daemon}
      daemonReady={daemonReady}
      runtimeChiefProvider={runtimeChiefProvider}
      runtimeDialMode={runtimeDialMode}
      serverProvidersOverride={serverProvidersOverride}
      settingsOverride={settingsOverride}
      initialTabOverride={initialTabOverride}
      onSectionRender={onSectionRender}
    />
  );
}
