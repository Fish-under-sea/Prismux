/* oxlint-disable prismux/no-untranslated-copy -- collaborator auth badges and compliance tooltips use concise Chinese copy aligned with SubscriptionRiskWaiverSection */
import type {
  ComposerContextId,
  OrchestrationMessageContext,
  ProviderInstanceId,
  ServerProvider,
  UnknownContextRecord,
} from "@prismux/core-contracts";
import { BTW_GUARDRAIL_CONTEXT_KIND } from "@prismux/core-shared/composerContextReferences";

import type { AppModelOption } from "../../modelSelection";
import { resolveAcpAgentBrandKey, resolveAgentBrandId } from "../../prismux/agentBrand";
import type { DaemonProviderProbeItemDto } from "../../prismux/daemonClient";
import { isAntigravityThirdPartyModelSlug } from "../../prismux/antigravityModelCompliance";
import type { ProviderInstanceEntry } from "../../providerInstances";

export const COLLABORATOR_WAIVER_ROUTE = "/settings/providers#subscription-risk-waiver" as const;

export type CollaboratorProviderProbeLike = Pick<
  DaemonProviderProbeItemDto,
  "providerId" | "authMode"
> & {
  readonly authLabel?: string | null | undefined;
};

export interface CollaboratorWaiverPolicy {
  readonly signed: boolean;
  readonly allowAntigravityAsControlledAgent: boolean;
  readonly allowExternalSubscriptionAgentsInSwarm: boolean;
}

function isAntigravityIdentifier(raw: string | null | undefined): boolean {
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

function isAntigravityEntry(entry: {
  readonly driverKind?: string | null | undefined;
  readonly instanceId?: string | null | undefined;
  readonly acpRegistryAgentId?: string | null | undefined;
}): boolean {
  return (
    isAntigravityIdentifier(entry.driverKind) ||
    isAntigravityIdentifier(entry.instanceId) ||
    isAntigravityIdentifier(entry.acpRegistryAgentId)
  );
}

function isAntigravityControlledAllowed(
  waiver:
    | Pick<CollaboratorWaiverPolicy, "signed" | "allowAntigravityAsControlledAgent">
    | null
    | undefined,
): boolean {
  return waiver?.signed === true && waiver.allowAntigravityAsControlledAgent === true;
}

function isDshEntry(entry: {
  readonly driverKind: string;
  readonly displayName?: string | null | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly instanceId?: string | undefined;
  readonly acpCommandPath?: string | null | undefined;
}): boolean {
  return (
    resolveAgentBrandId(entry.driverKind) === "dsh" ||
    resolveAcpAgentBrandKey({
      agentId: entry.acpRegistryAgentId,
      instanceId: entry.instanceId,
      displayName: entry.displayName,
      commandPath: entry.acpCommandPath,
    }) === "dsh"
  );
}

export const MIN_COLLABORATOR_COUNT = 1 as const;
export const MAX_COLLABORATOR_COUNT_PER_AGENT = 10 as const;
export const MAX_TOTAL_COLLABORATOR_COUNT = 10 as const;

export const COLLABORATORS_DIRECTIVE_CONTEXT_ID =
  "btw-guardrail_collaborators" as ComposerContextId;

export interface ComposerCollaboratorSelection {
  readonly id?: string | undefined;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly maxCount: number;
}

export type CollaboratorAuthMode =
  | "api_or_custom"
  | "local"
  | "personal_agy"
  | "subscription_oauth";

export type CollaboratorLockReason = "external_subscription_waiver_required";

export interface CollaboratorGovernanceState {
  readonly authMode: CollaboratorAuthMode;
  readonly authBadgeLabel: string;
  readonly locked: boolean;
  readonly lockReason: CollaboratorLockReason | null;
  readonly lockTooltip: string | null;
  readonly waiverRoute: typeof COLLABORATOR_WAIVER_ROUTE;
}

export interface ResolvedCollaboratorDescriptor {
  readonly providerInstanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly model: string;
  readonly maxCount: number;
}

let cachedProviderProbes: ReadonlyArray<CollaboratorProviderProbeLike> = [];

export function getCachedProviderProbes(): ReadonlyArray<CollaboratorProviderProbeLike> {
  return cachedProviderProbes;
}

export function setCachedProviderProbes(
  probes: ReadonlyArray<CollaboratorProviderProbeLike> | null | undefined,
): void {
  cachedProviderProbes = Array.isArray(probes) ? [...probes] : [];
}

export function resetCachedProviderProbes(): void {
  cachedProviderProbes = [];
}

export function clampSingleCollaboratorCount(raw: number): number {
  if (!Number.isFinite(raw)) return MIN_COLLABORATOR_COUNT;
  return Math.max(
    MIN_COLLABORATOR_COUNT,
    Math.min(MAX_COLLABORATOR_COUNT_PER_AGENT, Math.floor(raw)),
  );
}

export function getTotalCollaboratorCount(
  selections: ReadonlyArray<Pick<ComposerCollaboratorSelection, "maxCount">>,
): number {
  let total = 0;
  for (const item of selections) {
    total += clampSingleCollaboratorCount(item.maxCount);
  }
  return total;
}

export function getRemainingCollaboratorCapacity(
  selections: ReadonlyArray<Pick<ComposerCollaboratorSelection, "maxCount">>,
): number {
  return Math.max(0, MAX_TOTAL_COLLABORATOR_COUNT - getTotalCollaboratorCount(selections));
}

export function getProviderCollaboratorCount(
  selections: ReadonlyArray<Pick<ComposerCollaboratorSelection, "providerInstanceId" | "maxCount">>,
  providerInstanceId: ProviderInstanceId,
): number {
  let total = 0;
  for (const item of selections) {
    if (item.providerInstanceId === providerInstanceId) {
      total += clampSingleCollaboratorCount(item.maxCount);
    }
  }
  return total;
}

export function getRemainingProviderCollaboratorCapacity(
  selections: ReadonlyArray<Pick<ComposerCollaboratorSelection, "providerInstanceId" | "maxCount">>,
  providerInstanceId: ProviderInstanceId,
): number {
  const remainingProvider = Math.max(
    0,
    MAX_COLLABORATOR_COUNT_PER_AGENT - getProviderCollaboratorCount(selections, providerInstanceId),
  );
  return Math.min(remainingProvider, getRemainingCollaboratorCapacity(selections));
}

function allocateNextCollaboratorRowId(
  selections: ReadonlyArray<Pick<ComposerCollaboratorSelection, "id" | "providerInstanceId">>,
  providerInstanceId: string,
): string {
  const usedIds = new Set<string>();
  const prefix = `${providerInstanceId}#`;
  let maxSeq = 0;
  for (const item of selections) {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    usedIds.add(id);
    if (id.startsWith(prefix)) {
      const suffix = id.slice(prefix.length);
      if (/^[1-9]\d*$/.test(suffix)) {
        const parsed = Number.parseInt(suffix, 10);
        if (parsed > maxSeq) maxSeq = parsed;
      }
    }
  }
  let seq = maxSeq + 1;
  while (usedIds.has(`${prefix}${seq}`)) {
    seq += 1;
  }
  return `${prefix}${seq}`;
}

function findCollaboratorRowIndex(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  targetIdOrProviderId: string,
): number {
  const normalizedTarget = targetIdOrProviderId.trim();
  if (!normalizedTarget) return -1;
  const byRowId = selections.findIndex((item) => item.id === normalizedTarget);
  if (byRowId >= 0) return byRowId;
  return selections.findIndex((item) => item.providerInstanceId === normalizedTarget);
}

export function normalizeCollaboratorSelections(
  selections: ReadonlyArray<ComposerCollaboratorSelection> | null | undefined,
): ComposerCollaboratorSelection[] {
  if (!Array.isArray(selections) || selections.length === 0) {
    return [];
  }
  const reservedExplicitIds = new Set<string>();
  for (const raw of selections) {
    if (!raw || typeof raw !== "object") continue;
    const explicitId = typeof raw.id === "string" ? raw.id.trim() : "";
    if (explicitId) {
      reservedExplicitIds.add(explicitId);
    }
  }

  const seenIds = new Set<string>();
  const usedByProvider = new Map<string, number>();
  const nextSeqByProvider = new Map<string, number>();
  const normalized: ComposerCollaboratorSelection[] = [];
  let remainingGlobal = MAX_TOTAL_COLLABORATOR_COUNT;

  for (const raw of selections) {
    if (!raw || typeof raw !== "object") continue;
    const providerInstanceId =
      typeof raw.providerInstanceId === "string" ? raw.providerInstanceId.trim() : "";
    if (!providerInstanceId) continue;

    const explicitId = typeof raw.id === "string" ? raw.id.trim() : "";
    let rowId: string;
    if (explicitId) {
      if (seenIds.has(explicitId)) continue;
      rowId = explicitId;
    } else {
      let seq = nextSeqByProvider.get(providerInstanceId) ?? 1;
      while (
        seenIds.has(`${providerInstanceId}#${seq}`) ||
        reservedExplicitIds.has(`${providerInstanceId}#${seq}`)
      ) {
        seq += 1;
      }
      rowId = `${providerInstanceId}#${seq}`;
      nextSeqByProvider.set(providerInstanceId, seq + 1);
    }

    if (remainingGlobal < MIN_COLLABORATOR_COUNT) break;
    const providerUsed = usedByProvider.get(providerInstanceId) ?? 0;
    const remainingForProvider = MAX_COLLABORATOR_COUNT_PER_AGENT - providerUsed;
    if (remainingForProvider < MIN_COLLABORATOR_COUNT) continue;

    const clampedCount = Math.min(
      remainingGlobal,
      remainingForProvider,
      clampSingleCollaboratorCount(raw.maxCount),
    );
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    seenIds.add(rowId);
    usedByProvider.set(providerInstanceId, providerUsed + clampedCount);
    normalized.push({
      id: rowId,
      providerInstanceId: providerInstanceId as ProviderInstanceId,
      model,
      maxCount: clampedCount,
    });
    remainingGlobal -= clampedCount;
  }

  return normalized;
}

export function resolveDefaultModelForEntry(
  entry: Pick<ProviderInstanceEntry, "models">,
  modelOptions?: ReadonlyArray<Pick<AppModelOption, "slug">> | null,
): string {
  const firstOption = modelOptions?.find((option) => option.slug.trim().length > 0)?.slug.trim();
  if (firstOption) return firstOption;
  const firstModel = entry.models.find((model) => model.slug.trim().length > 0)?.slug.trim();
  return firstModel ?? "";
}

export function toggleCollaboratorSelection(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly defaultModel: string;
  },
): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(selections);
  const existing = normalized.some((item) => item.providerInstanceId === input.providerInstanceId);
  if (existing) {
    return normalized.filter((item) => item.providerInstanceId !== input.providerInstanceId);
  }
  if (getRemainingCollaboratorCapacity(normalized) < MIN_COLLABORATOR_COUNT) {
    return normalized;
  }
  return normalizeCollaboratorSelections([
    ...normalized,
    {
      id: allocateNextCollaboratorRowId(normalized, input.providerInstanceId),
      providerInstanceId: input.providerInstanceId,
      model: input.defaultModel.trim(),
      maxCount: MIN_COLLABORATOR_COUNT,
    },
  ]);
}

export function addCollaboratorModelRow(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly fallbackModel: string;
  },
): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(selections);
  if (
    getRemainingProviderCollaboratorCapacity(normalized, input.providerInstanceId) <
    MIN_COLLABORATOR_COUNT
  ) {
    return normalized;
  }

  let lastProviderIndex = -1;
  let inheritedModel = "";
  for (let index = 0; index < normalized.length; index += 1) {
    const item = normalized[index]!;
    if (item.providerInstanceId === input.providerInstanceId) {
      lastProviderIndex = index;
      inheritedModel = item.model;
    }
  }

  const nextRow: ComposerCollaboratorSelection = {
    id: allocateNextCollaboratorRowId(normalized, input.providerInstanceId),
    providerInstanceId: input.providerInstanceId,
    model: inheritedModel || input.fallbackModel.trim(),
    maxCount: MIN_COLLABORATOR_COUNT,
  };

  if (lastProviderIndex < 0) {
    return normalizeCollaboratorSelections([...normalized, nextRow]);
  }
  return normalizeCollaboratorSelections([
    ...normalized.slice(0, lastProviderIndex + 1),
    nextRow,
    ...normalized.slice(lastProviderIndex + 1),
  ]);
}

export function setCollaboratorModel(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  targetIdOrProviderId: string,
  model: string,
): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(selections);
  const targetIndex = findCollaboratorRowIndex(normalized, targetIdOrProviderId);
  if (targetIndex < 0) return normalized;
  const trimmedModel = model.trim();
  const current = normalized[targetIndex]!;
  if (current.model === trimmedModel) return normalized;
  return normalized.map((item, index) =>
    index === targetIndex ? { ...item, model: trimmedModel } : item,
  );
}

export function stepCollaboratorCount(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  targetIdOrProviderId: string,
  delta: 1 | -1,
): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(selections);
  const targetIndex = findCollaboratorRowIndex(normalized, targetIdOrProviderId);
  if (targetIndex < 0) return normalized;
  const current = normalized[targetIndex]!;
  const remainingProvider = getRemainingProviderCollaboratorCapacity(
    normalized,
    current.providerInstanceId,
  );
  const nextCount =
    delta > 0
      ? current.maxCount + Math.min(1, remainingProvider)
      : Math.max(MIN_COLLABORATOR_COUNT, current.maxCount - 1);
  if (nextCount === current.maxCount) return normalized;
  return normalized.map((item, index) =>
    index === targetIndex ? { ...item, maxCount: nextCount } : item,
  );
}

export function removeCollaboratorSelection(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  targetIdOrProviderId: string,
): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(selections);
  const targetIndex = findCollaboratorRowIndex(normalized, targetIdOrProviderId);
  if (targetIndex < 0) return normalized;
  return normalized.filter((_, index) => index !== targetIndex);
}

export function removeCollaboratorProvider(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  providerInstanceId: ProviderInstanceId,
): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(selections);
  return normalized.filter((item) => item.providerInstanceId !== providerInstanceId);
}

function canonicalProbeAliasesForEntry(entry: ProviderInstanceEntry): ReadonlyArray<string> {
  const aliases = new Set<string>();
  const add = (value: string | null | undefined) => {
    const normalized = value?.trim().toLowerCase();
    if (normalized) aliases.add(normalized);
  };
  add(entry.instanceId);
  add(entry.driverKind);
  add(entry.acpRegistryAgentId);

  if (isAntigravityEntry(entry)) {
    add("antigravity");
    add("agy");
  }
  if (entry.driverKind === "claudeAgent") {
    add("claude");
    add("claude-code");
    add("claude_code");
    add("claudeagent");
  }
  if (entry.driverKind === "codex") {
    add("codex");
  }
  if (isDshEntry(entry)) {
    add("dsh");
    add("deepseek-harness");
  }
  const normalizedAcpId = entry.acpRegistryAgentId?.trim().toLowerCase() ?? "";
  const normalizedInstanceId = entry.instanceId.trim().toLowerCase();
  if (
    normalizedAcpId === "gemini" ||
    normalizedAcpId === "gemini-cli" ||
    normalizedInstanceId === "gemini" ||
    normalizedInstanceId === "gemini-cli"
  ) {
    add("gemini");
    add("gemini-cli");
  }
  if (
    normalizedAcpId === "pi" ||
    normalizedAcpId === "pi-coding-agent" ||
    normalizedAcpId === "@earendil-works/pi-coding-agent" ||
    normalizedInstanceId === "pi"
  ) {
    add("pi");
    add("pi-coding-agent");
    add("@earendil-works/pi-coding-agent");
  }
  if (normalizedAcpId === "opencode" || normalizedInstanceId === "opencode") {
    add("opencode");
  }
  return [...aliases];
}

export function findProviderProbeForEntry(
  entry: ProviderInstanceEntry,
  probes: ReadonlyArray<CollaboratorProviderProbeLike> | null | undefined,
): CollaboratorProviderProbeLike | null {
  if (!probes || probes.length === 0) return null;
  const aliases = canonicalProbeAliasesForEntry(entry);
  for (const alias of aliases) {
    const exact = probes.find((probe) => probe.providerId.trim().toLowerCase() === alias);
    if (exact) return exact;
  }
  return null;
}

const COLLABORATOR_GOOGLE_AI_ULTRA_SUBS = new Set(["google-ai-ultra"]);
const COLLABORATOR_GOOGLE_PERSONAL_SUBS = new Set([
  "google-ai-ultra",
  "google-gemini-cli",
  "antigravity",
  "google-antigravity",
  "google-oauth",
]);
const COLLABORATOR_CODEX_SUBS = new Set(["openai-codex", "chatgpt", "codex-oauth", "openai-oauth"]);
const COLLABORATOR_ANTHROPIC_SUBS = new Set([
  "anthropic-oauth",
  "claude-oauth",
  "claude-pro",
  "claude-max",
]);

function extractCollaboratorModelSubProviders(
  entry: Pick<ProviderInstanceEntry, "models" | "snapshot">,
): string[] {
  const subs = new Set<string>();
  const collect = (
    models: ReadonlyArray<{ readonly slug: string; readonly subProvider?: string | undefined }>,
  ) => {
    for (const model of models) {
      const explicitSub = model.subProvider?.trim().toLowerCase();
      if (explicitSub && explicitSub !== "default") {
        subs.add(explicitSub);
        continue;
      }
      const slug = model.slug.trim().toLowerCase();
      const slash = slug.indexOf("/");
      if (slash > 0) {
        subs.add(slug.slice(0, slash));
      }
    }
  };
  collect(entry.models);
  if (entry.snapshot?.models) {
    collect(entry.snapshot.models);
  }
  return [...subs];
}

function isExplicitSnapshotSubscriptionOAuth(snapshot: ServerProvider): boolean {
  const auth = snapshot.auth;
  if (!auth) return false;
  const authType = typeof auth.type === "string" ? auth.type.trim().toLowerCase() : "";
  const subscriptionType =
    typeof auth.subscriptionType === "string" ? auth.subscriptionType.trim().toLowerCase() : "";
  const authLabel = typeof auth.label === "string" ? auth.label.trim().toLowerCase() : "";

  if (
    authType.includes("api") ||
    authType.includes("custom") ||
    authType.includes("key") ||
    authType.includes("local") ||
    authLabel.includes("api") ||
    authLabel.includes("custom")
  ) {
    return false;
  }
  if (subscriptionType.length > 0) {
    return true;
  }
  if (
    authType === "oauth" ||
    authType === "chatgpt" ||
    authType === "claudeai" ||
    authType === "claude_ai" ||
    authType === "subscription" ||
    authType === "subscription_oauth"
  ) {
    return true;
  }
  // Multi-upstream harnesses (Pi / OpenCode): recognize personal OAuth sub-providers from non-secret model catalog.
  if (auth.status === "authenticated" && Array.isArray(snapshot.models)) {
    for (const model of snapshot.models) {
      const sub =
        model.subProvider?.trim().toLowerCase() ||
        (() => {
          const slug = model.slug.trim().toLowerCase();
          const slash = slug.indexOf("/");
          return slash > 0 ? slug.slice(0, slash) : "";
        })();
      if (
        COLLABORATOR_GOOGLE_PERSONAL_SUBS.has(sub) ||
        COLLABORATOR_CODEX_SUBS.has(sub) ||
        COLLABORATOR_ANTHROPIC_SUBS.has(sub)
      ) {
        return true;
      }
    }
  }
  return false;
}

type CollaboratorSubscriptionVendor =
  | "codex_chatgpt"
  | "google_ai_ultra"
  | "google_personal"
  | "anthropic_claude"
  | "unknown_oauth";

function resolveCollaboratorSubscriptionVendor(
  entry: ProviderInstanceEntry,
  probe: CollaboratorProviderProbeLike | null,
): CollaboratorSubscriptionVendor {
  const aliases = canonicalProbeAliasesForEntry(entry);
  if (entry.driverKind === "codex" || aliases.includes("codex")) {
    return "codex_chatgpt";
  }
  if (entry.driverKind === "claudeAgent" || aliases.includes("claudeagent")) {
    return "anthropic_claude";
  }
  if (aliases.includes("gemini")) {
    return "google_personal";
  }

  const subs = extractCollaboratorModelSubProviders(entry);
  const subType = entry.snapshot.auth?.subscriptionType?.trim().toLowerCase() ?? "";
  const authLabel = entry.snapshot.auth?.label?.trim().toLowerCase() ?? "";
  const probeLabel = probe?.authLabel?.trim().toLowerCase() ?? "";

  if (
    subs.some((sub) => COLLABORATOR_ANTHROPIC_SUBS.has(sub)) ||
    subType.includes("claude") ||
    subType.includes("anthropic")
  ) {
    return "anthropic_claude";
  }
  if (
    subs.some((sub) => COLLABORATOR_GOOGLE_AI_ULTRA_SUBS.has(sub)) ||
    subType === "google-ai-ultra" ||
    authLabel.includes("google ai ultra") ||
    probeLabel.includes("google ai ultra")
  ) {
    return "google_ai_ultra";
  }
  if (
    subs.some((sub) => COLLABORATOR_GOOGLE_PERSONAL_SUBS.has(sub)) ||
    subType.startsWith("google") ||
    subType.includes("antigravity") ||
    probeLabel.includes("google 个人订阅")
  ) {
    return "google_personal";
  }
  if (
    subs.some((sub) => COLLABORATOR_CODEX_SUBS.has(sub)) ||
    subType.includes("chatgpt") ||
    subType.includes("codex") ||
    authLabel.includes("chatgpt") ||
    probeLabel.includes("chatgpt")
  ) {
    return "codex_chatgpt";
  }
  return "unknown_oauth";
}

export function resolveCollaboratorAuthMode(
  entry: ProviderInstanceEntry,
  probes?: ReadonlyArray<CollaboratorProviderProbeLike> | null,
): CollaboratorAuthMode {
  const probe = findProviderProbeForEntry(entry, probes);

  if (isAntigravityEntry(entry)) {
    if (probe?.authMode === "api_or_custom") return "api_or_custom";
    if (probe?.authMode === "local") return "local";
    return "personal_agy";
  }

  if (probe) {
    if (probe.authMode === "subscription_oauth") return "subscription_oauth";
    if (probe.authMode === "local") return "local";
    if (probe.authMode === "api_or_custom") return "api_or_custom";
  }

  const aliases = canonicalProbeAliasesForEntry(entry);
  const isSubscriptionCapableHarness =
    entry.driverKind === "codex" ||
    entry.driverKind === "claudeAgent" ||
    aliases.includes("gemini") ||
    aliases.includes("pi") ||
    aliases.includes("opencode");
  if (isSubscriptionCapableHarness && isExplicitSnapshotSubscriptionOAuth(entry.snapshot)) {
    return "subscription_oauth";
  }

  if (entry.driverKind === "ollama") {
    return "local";
  }

  return "api_or_custom";
}

export function isExternalSubscriptionCollaborationAllowed(
  waiver: CollaboratorWaiverPolicy | null | undefined,
): boolean {
  return waiver?.signed === true && waiver.allowExternalSubscriptionAgentsInSwarm === true;
}

export function evaluateCollaboratorGovernance(input: {
  readonly entry: ProviderInstanceEntry;
  readonly probes?: ReadonlyArray<CollaboratorProviderProbeLike> | null | undefined;
  readonly waiver: CollaboratorWaiverPolicy | null | undefined;
}): CollaboratorGovernanceState {
  const authMode = resolveCollaboratorAuthMode(input.entry, input.probes);

  if (authMode === "personal_agy") {
    // 2026-12-01 Section 6 explicitly allows calling unmodified official `agy` as a
    // tool/subagent from another harness for single-user workflows (first-party Gemini models
    // require no waiver; bundled third-party models remain filtered unless Switch A is signed).
    return {
      authMode,
      authBadgeLabel: "官方 agy · Gemini",
      locked: false,
      lockReason: null,
      lockTooltip: null,
      waiverRoute: COLLABORATOR_WAIVER_ROUTE,
    };
  }

  if (authMode === "subscription_oauth") {
    const probe = findProviderProbeForEntry(input.entry, input.probes);
    const vendor = resolveCollaboratorSubscriptionVendor(input.entry, probe);

    // 2026 OpenAI Codex official ToS permits single-user cross-agent collaboration via unmodified Codex CLI.
    if (vendor === "codex_chatgpt") {
      return {
        authMode,
        authBadgeLabel: "ChatGPT 订阅",
        locked: false,
        lockReason: null,
        lockTooltip: null,
        waiverRoute: COLLABORATOR_WAIVER_ROUTE,
      };
    }

    // Google AI Ultra / Gemini CLI personal OAuth: single-user interactive collaboration is unlocked without waiver.
    if (vendor === "google_ai_ultra" || vendor === "google_personal") {
      return {
        authMode,
        authBadgeLabel: vendor === "google_ai_ultra" ? "Google AI Ultra" : "Google 订阅 · 单人",
        locked: false,
        lockReason: null,
        lockTooltip: null,
        waiverRoute: COLLABORATOR_WAIVER_ROUTE,
      };
    }

    // Anthropic Claude Code pure consumer OAuth (or Pi/OpenCode mounting Claude OAuth): locked by default unless Switch B is active.
    const allowed = isExternalSubscriptionCollaborationAllowed(input.waiver);
    return {
      authMode,
      authBadgeLabel: vendor === "anthropic_claude" ? "Claude 订阅 OAuth" : "订阅 OAuth",
      locked: !allowed,
      lockReason: allowed ? null : "external_subscription_waiver_required",
      lockTooltip: allowed
        ? null
        : vendor === "anthropic_claude"
          ? "Anthropic 个人订阅 OAuth 默认锁定：受官方条款限制，跨代理协作请改用 API / CCS / Magpie，或签署统一免责并允许订阅协作"
          : "外部个人订阅 OAuth 默认锁定：需先在提供商合规设置签署统一免责并允许订阅协作",
      waiverRoute: COLLABORATOR_WAIVER_ROUTE,
    };
  }

  return {
    authMode,
    authBadgeLabel: "API / 本地",
    locked: false,
    lockReason: null,
    lockTooltip: null,
    waiverRoute: COLLABORATOR_WAIVER_ROUTE,
  };
}

export function pruneLockedCollaborators(input: {
  readonly selections: ReadonlyArray<ComposerCollaboratorSelection>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly probes?: ReadonlyArray<CollaboratorProviderProbeLike> | null | undefined;
  readonly waiver: CollaboratorWaiverPolicy | null | undefined;
}): ComposerCollaboratorSelection[] {
  const normalized = normalizeCollaboratorSelections(input.selections);
  if (normalized.length === 0) return [];
  const entriesById = new Map(input.entries.map((entry) => [entry.instanceId, entry]));
  const allowThirdPartyAgyModels = isAntigravityControlledAllowed(input.waiver);

  return normalized.filter((selection) => {
    const entry = entriesById.get(selection.providerInstanceId);
    if (!entry) {
      if (
        isAntigravityEntry({ instanceId: selection.providerInstanceId }) &&
        !allowThirdPartyAgyModels &&
        isAntigravityThirdPartyModelSlug(selection.model)
      ) {
        return false;
      }
      return true;
    }
    const governance = evaluateCollaboratorGovernance({
      entry,
      probes: input.probes,
      waiver: input.waiver,
    });
    if (governance.locked) {
      return false;
    }
    if (
      governance.authMode === "personal_agy" &&
      !allowThirdPartyAgyModels &&
      isAntigravityThirdPartyModelSlug(selection.model)
    ) {
      return false;
    }
    return true;
  });
}

function sanitizeDirectiveField(value: string): string {
  return value
    .replaceAll(/[\r\n|<>]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function resolveCollaboratorDescriptors(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ResolvedCollaboratorDescriptor[] {
  const normalized = normalizeCollaboratorSelections(selections);
  if (normalized.length === 0) return [];
  const entriesById = new Map(entries.map((entry) => [entry.instanceId, entry]));

  const aggregated = new Map<
    string,
    {
      providerInstanceId: ProviderInstanceId;
      displayName: string;
      model: string;
      maxCount: number;
    }
  >();

  for (const selection of normalized) {
    const entry = entriesById.get(selection.providerInstanceId);
    const displayName =
      sanitizeDirectiveField(entry?.displayName ?? selection.providerInstanceId) ||
      selection.providerInstanceId;
    const model = sanitizeDirectiveField(
      selection.model || (entry ? resolveDefaultModelForEntry(entry) : "") || "default",
    );
    const key = `${selection.providerInstanceId}\0${model}`;
    const existing = aggregated.get(key);
    if (existing) {
      existing.maxCount += selection.maxCount;
    } else {
      aggregated.set(key, {
        providerInstanceId: selection.providerInstanceId,
        displayName,
        model,
        maxCount: selection.maxCount,
      });
    }
  }

  return [...aggregated.values()];
}

/**
 * Formats an ultra-lean `<prismux_collaborators>` directive (< ~250 bytes for typical multi-agent
 * selections). Returns `""` (0 bytes) when no collaborators are selected.
 */
export function formatCollaboratorsDirective(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): string {
  const descriptors = resolveCollaboratorDescriptors(selections, entries);
  if (descriptors.length === 0) return "";
  const lines = descriptors.map(
    (item) => `- ${item.providerInstanceId}|${item.displayName}|${item.model}|max=${item.maxCount}`,
  );
  return [
    "<prismux_collaborators>",
    "Optional delegate_task targets (use only if helpful; never exceed max):",
    ...lines,
    "</prismux_collaborators>",
  ].join("\n");
}

/**
 * Builds the invisible context record attached to `message.context.records` so `message.text`
 * stays 100% pure user prose with zero raw XML noise in chat bubbles or history recall.
 * Returns `null` when no collaborators are selected (0 bytes injected).
 */
export function buildCollaboratorsContextRecord(
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): UnknownContextRecord | null {
  const descriptors = resolveCollaboratorDescriptors(selections, entries);
  const directive = formatCollaboratorsDirective(selections, entries);
  if (descriptors.length === 0 || directive.length === 0) {
    return null;
  }
  return {
    version: 1,
    kind: BTW_GUARDRAIL_CONTEXT_KIND,
    contextId: COLLABORATORS_DIRECTIVE_CONTEXT_ID,
    label: "Invited Collaborators",
    payload: {
      mode: "collaborators",
      instruction: directive,
      collaborators: descriptors.map((item) => ({
        providerInstanceId: item.providerInstanceId,
        displayName: item.displayName,
        model: item.model,
        maxCount: item.maxCount,
      })),
    },
  };
}

/**
 * Idempotently attaches `<prismux_collaborators>` to an optional `OrchestrationMessageContext`.
 * Strict 0-byte no-op when `selections` is empty: returns `context` verbatim.
 */
export function attachCollaboratorsContext(
  context: OrchestrationMessageContext | undefined,
  selections: ReadonlyArray<ComposerCollaboratorSelection>,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): OrchestrationMessageContext | undefined {
  const record = buildCollaboratorsContextRecord(selections, entries);
  if (record === null) {
    return context;
  }
  const existingRecords = (context?.records ?? []).filter(
    (candidate) => candidate.contextId !== COLLABORATORS_DIRECTIVE_CONTEXT_ID,
  );
  return {
    version: 1,
    ...(context?.guest ? { guest: context.guest } : {}),
    records: [...existingRecords, record],
  };
}
