import type { ServerProvider, ServerProviderUsageWindow } from "@prismux/core-contracts";

import { orderItemsByConfiguredProviderOrder } from "../../providerInstances";
import { CANONICAL_PROVIDER_DISPLAY_NAMES } from "../agentBrand";
import { resolveConfiguredProviderDisplayName } from "../providerDisplayName";
import type {
  DaemonOfficialQuotaProviderStatus,
  DaemonOfficialQuotaSummaryResponse,
  DaemonOfficialQuotaWindowKind,
} from "../daemonClient";
import {
  canonicalProviderDisplayName,
  type StatusBarProviderDisplayOptions,
} from "./statusBarUsage";
import type { StorageLike, UsagePercentMode, UsagePopoverDensity } from "./statusBarVisibility";

export type QuotaViewMode = UsagePopoverDensity;
export type QuotaPercentMode = UsagePercentMode;
export type QuotaTone = "normal" | "warning" | "critical";

export interface QuotaWindowItem {
  readonly id: string;
  readonly group: string;
  readonly window: DaemonOfficialQuotaWindowKind;
  readonly shortLabel: string;
  readonly detailLabel: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetAtIso: string | null;
  readonly resetAtMs: number | null;
  readonly tone: QuotaTone;
}

export interface QuotaAgentEntry {
  readonly id: string;
  readonly brandProvider: string;
  readonly displayName: string;
  readonly source: "official-cli" | "upstream-provider";
  readonly available: boolean;
  readonly status: DaemonOfficialQuotaProviderStatus;
  readonly error: string | null;
  readonly fetchedAt: number | null;
  readonly remainingCredits: number | null;
  readonly windows: readonly QuotaWindowItem[];
  /** Primary window shown in the bottom status bar pill & compact row (prefers weekly window). */
  readonly primaryWindow: QuotaWindowItem | null;
  /** Soonest upcoming reset timestamp across all windows (shown beside agent name in detailed view). */
  readonly soonestResetAtMs: number | null;
}

export interface QuotaStatusSummary {
  readonly agents: readonly QuotaAgentEntry[];
  readonly availableAgents: readonly QuotaAgentEntry[];
  readonly primaryAgent: QuotaAgentEntry | null;
  readonly primaryWindow: QuotaWindowItem | null;
  readonly antigravityStatus: DaemonOfficialQuotaProviderStatus | "idle";
  readonly antigravityError: string | null;
  readonly fetchedAt: number | null;
  readonly resetTimes: readonly number[];
}

export interface QuotaStatusBarPillData {
  readonly available: boolean;
  readonly brandProvider: string;
  readonly modePrefix: "已用" | "剩余";
  readonly shortLabel: string;
  readonly displayPercent: number;
  readonly tone: QuotaTone;
  readonly text: string;
}

export interface QuotaStatusBarWindowItem {
  readonly id: string;
  readonly shortLabel: string;
  readonly displayPercent: number;
  readonly tone: QuotaTone;
  readonly text: string;
}

export interface QuotaStatusBarSegmentData {
  readonly agentId: string;
  readonly brandProvider: string;
  readonly displayName: string;
  readonly tone: QuotaTone;
  readonly barWidthPercent: number;
  readonly primaryPercent: number;
  readonly windows: readonly QuotaStatusBarWindowItem[];
  readonly summaryText: string;
}

export interface QuotaStatusBarDisplayData {
  readonly viewMode: QuotaViewMode;
  readonly percentMode: QuotaPercentMode;
  readonly modePrefix: "已用" | "剩余";
  readonly tone: QuotaTone;
  readonly segments: readonly QuotaStatusBarSegmentData[];
  readonly fullText: string;
}

export interface QuotaPreferences {
  readonly viewMode: QuotaViewMode;
  readonly percentMode: QuotaPercentMode;
}

export const QUOTA_PREFS_STORAGE_KEY = "prismux.statusBar.quotaPrefs.v1";

export const DEFAULT_QUOTA_PREFERENCES: QuotaPreferences = Object.freeze({
  viewMode: "detailed",
  percentMode: "used",
});

export const QUOTA_WARNING_USED_PERCENT = 75;
export const QUOTA_CRITICAL_USED_PERCENT = 90;

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadQuotaPreferences(
  storage: StorageLike | null = defaultStorage(),
): QuotaPreferences {
  if (!storage) return { ...DEFAULT_QUOTA_PREFERENCES };
  try {
    const raw = storage.getItem(QUOTA_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_QUOTA_PREFERENCES };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      viewMode: parsed?.viewMode === "compact" ? "compact" : "detailed",
      percentMode: parsed?.percentMode === "remaining" ? "remaining" : "used",
    };
  } catch {
    return { ...DEFAULT_QUOTA_PREFERENCES };
  }
}

export function saveQuotaPreferences(
  prefs: QuotaPreferences,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(QUOTA_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function clampPercent(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export function classifyQuotaTone(usedPercent: number): QuotaTone {
  const clamped = clampPercent(usedPercent);
  if (clamped >= QUOTA_CRITICAL_USED_PERCENT) return "critical";
  if (clamped >= QUOTA_WARNING_USED_PERCENT) return "warning";
  return "normal";
}

export function getQuotaDisplayPercent(
  window: Pick<QuotaWindowItem, "usedPercent" | "remainingPercent">,
  percentMode: QuotaPercentMode,
): number {
  return percentMode === "remaining" ? window.remainingPercent : window.usedPercent;
}

export function getQuotaBarWidthPercent(
  window: Pick<QuotaWindowItem, "usedPercent" | "remainingPercent">,
  percentMode: QuotaPercentMode,
): number {
  const value = getQuotaDisplayPercent(window, percentMode);
  if (value <= 0) return 0;
  return Math.max(4, Math.min(100, value));
}

/**
 * Formats remaining time until quota reset in concise Chinese WITHOUT suffix,
 * matching Fig 4 compact view (`6天 14小时`, `3小时 34分钟`, `45分钟`).
 */
export function formatQuotaResetDuration(
  resetAtMs: number | null | undefined,
  now = Date.now(),
): string | null {
  if (resetAtMs === null || resetAtMs === undefined || !Number.isFinite(resetAtMs)) {
    return null;
  }
  const diffMs = resetAtMs - now;
  if (diffMs <= 0) {
    return null;
  }
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) {
    return "1分钟";
  }
  if (totalMinutes < 60) {
    return `${totalMinutes}分钟`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}小时 ${remMinutes}分钟` : `${totalHours}小时`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}天 ${remHours}小时` : `${days}天`;
}

/**
 * Formats reset countdown with `后重置` suffix, matching Fig 3 & Fig 5
 * (`6天 14小时后重置`, `3小时 34分钟后重置`, `4小时 59分钟后重置`).
 */
export function formatQuotaResetLabel(
  resetAtMs: number | null | undefined,
  now = Date.now(),
): string | null {
  if (resetAtMs === null || resetAtMs === undefined || !Number.isFinite(resetAtMs)) {
    return null;
  }
  if (resetAtMs - now <= 0) {
    return "即将重置";
  }
  const duration = formatQuotaResetDuration(resetAtMs, now);
  return duration ? `${duration}后重置` : "即将重置";
}

/**
 * Formats relative "updated at" timestamp matching Fig 5 (`更新于 刚刚`, `更新于 2 分钟前`).
 */
export function formatQuotaUpdatedAgo(
  fetchedAtMs: number | null | undefined,
  now = Date.now(),
): string {
  if (fetchedAtMs === null || fetchedAtMs === undefined || !Number.isFinite(fetchedAtMs)) {
    return "尚未更新";
  }
  const elapsedMs = Math.max(0, now - fetchedAtMs);
  if (elapsedMs < 60_000) {
    return "更新于 刚刚";
  }
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) {
    return `更新于 ${minutes} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `更新于 ${hours} 小时前`;
  }
  const days = Math.floor(hours / 24);
  return `更新于 ${days} 天前`;
}

function isAntigravityGeminiWindow(win: QuotaWindowItem): boolean {
  const id = win.id.toLowerCase();
  const group = win.group.toLowerCase();
  const shortLabel = win.shortLabel.toLowerCase();
  const detailLabel = win.detailLabel.toLowerCase();
  const combined = `${id} ${group} ${shortLabel} ${detailLabel}`;
  if (combined.includes("claude") || combined.includes("gpt")) {
    return false;
  }
  return id.startsWith("gemini") || group.includes("gemini") || shortLabel.includes("gemini");
}

function selectPrimaryAgentWindow(
  windows: readonly QuotaWindowItem[],
  brandProvider?: string,
): QuotaWindowItem | null {
  if (windows.length === 0) return null;
  // Compact mode for Antigravity MUST display Gemini quota only (never Claude/GPT, even if Claude/GPT hits 100%).
  const candidates =
    brandProvider === "antigravity" ? windows.filter(isAntigravityGeminiWindow) : windows;
  if (candidates.length === 0) return null;
  // Critical short windows take immediate visibility priority.
  const critical = candidates
    .filter((w) => w.usedPercent >= QUOTA_CRITICAL_USED_PERCENT)
    .sort((a, b) => b.usedPercent - a.usedPercent);
  if (critical[0]) {
    return critical[0];
  }
  // Prefer weekly window (matches Fig 1 `Gemini 周 7%` & Fig 4 `6天 14小时 7%`), highest used first.
  const weeklyWindows = candidates.filter((w) => w.window === "weekly");
  if (weeklyWindows.length > 0) {
    return [...weeklyWindows].sort((a, b) => b.usedPercent - a.usedPercent)[0] ?? weeklyWindows[0]!;
  }
  return [...candidates].sort((a, b) => b.usedPercent - a.usedPercent)[0] ?? candidates[0]!;
}

function findSoonestFutureResetMs(windows: readonly QuotaWindowItem[], now: number): number | null {
  let soonest: number | null = null;
  for (const win of windows) {
    if (win.resetAtMs === null || !Number.isFinite(win.resetAtMs)) continue;
    if (win.resetAtMs <= now) continue;
    if (soonest === null || win.resetAtMs < soonest) {
      soonest = win.resetAtMs;
    }
  }
  return soonest;
}

function readUpstreamWindowPercent(win: ServerProviderUsageWindow): number | null {
  if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
    return clampPercent(win.usedPercent);
  }
  const maybeRemaining = (win as { remainingPercent?: unknown }).remainingPercent;
  if (typeof maybeRemaining === "number" && Number.isFinite(maybeRemaining)) {
    return clampPercent(100 - maybeRemaining);
  }
  return null;
}

function normalizeUpstreamWindowKind(win: ServerProviderUsageWindow): {
  kind: DaemonOfficialQuotaWindowKind;
  shortLabel: string;
  detailLabel: string;
} {
  const rawLabel = (win.label || win.id || "").trim();
  const lower = `${win.kind ?? ""} ${rawLabel} ${win.id ?? ""}`.toLowerCase();
  if (win.kind === "weekly" || lower.includes("week") || /\b7\s*d\b/.test(lower)) {
    return {
      kind: "weekly",
      shortLabel: rawLabel && rawLabel !== "7d" ? rawLabel : "周",
      detailLabel: rawLabel && rawLabel !== "7d" ? rawLabel : "每周",
    };
  }
  if (win.kind === "session" || /\b5\s*h\b/.test(lower) || lower.includes("five hour")) {
    return {
      kind: "5h",
      shortLabel: "5h",
      detailLabel: "5h",
    };
  }
  const fallback = rawLabel || "额度";
  return {
    kind: "other",
    shortLabel: fallback,
    detailLabel: fallback,
  };
}

export interface DaemonOfficialQuotaCreditsResponse {
  readonly ok: true;
  readonly cached: boolean;
  readonly cacheTtlMs: number;
  readonly fetchedAt: number;
  readonly fetchedAtIso: string;
  readonly remainingCredits: number | null;
  readonly status: DaemonOfficialQuotaProviderStatus;
  readonly available: boolean;
  readonly error: string | null;
  readonly antigravity?: {
    readonly id: "antigravity" | string;
    readonly status: DaemonOfficialQuotaProviderStatus;
    readonly available: boolean;
    readonly remainingCredits: number | null;
    readonly fetchedAt: number;
    readonly fetchedAtIso: string;
    readonly error: string | null;
  };
}

export interface AgyTurnTrackerThreadInput {
  readonly key: string;
  readonly providerInstanceId: string;
  readonly runtimeProviderInstanceId?: string | null;
  readonly modelInstanceId?: string | null;
  readonly status: string | null | undefined;
  readonly latestRunStatus?: string | null;
  readonly isInteractive?: boolean;
}

export interface AgyTurnTrackerMemoryEntry {
  readonly wasRunning: boolean;
  readonly isAntigravity: boolean;
}

export type AgyTurnTrackerMemory = ReadonlyMap<string, AgyTurnTrackerMemoryEntry>;

export interface AgyTurnCompletionResult {
  readonly memory: AgyTurnTrackerMemory;
  readonly completedAntigravityThreadKeys: readonly string[];
  readonly shouldRefreshAntigravityQuota: boolean;
}

const ACTIVE_TURN_STATUSES = new Set<string>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * Strict check for whether Antigravity is explicitly enabled, installed, active,
 * AND authenticated in upstream provider snapshots. Used to gate cold-start and
 * event-driven AGY quota requests so unauthenticated/unconfigured users NEVER spawn `agy`.
 */
export function isAntigravityEnabledAndAuthenticated(
  upstreamProviders: readonly ServerProvider[],
): boolean {
  return upstreamProviders.some(
    (provider) =>
      provider.driver === "antigravity" &&
      provider.enabled &&
      provider.installed !== false &&
      provider.status !== "disabled" &&
      provider.auth?.status === "authenticated",
  );
}

/**
 * Trigger 1 (Cold Start Once): fire a single initial `/v1/quota/summary` request on
 * desktop mount ONLY when Daemon is ready, cold start hasn't fired yet, and Antigravity
 * is explicitly enabled AND authenticated.
 */
export function shouldTriggerAntigravityColdStartFetch(input: {
  readonly daemonReady: boolean;
  readonly hasTriggeredColdStart: boolean;
  readonly upstreamProviders: readonly ServerProvider[];
}): boolean {
  return (
    input.daemonReady &&
    !input.hasTriggeredColdStart &&
    isAntigravityEnabledAndAuthenticated(input.upstreamProviders)
  );
}

/**
 * Trigger 3 (Manual Refresh): allow refreshing AGY `/v1/quota/summary?force=1` on manual
 * user click ONLY if Antigravity is enabled & authenticated (or in a standalone harness
 * with no upstream provider list). NEVER invokes `agy` when only Codex/Claude are configured
 * or when AGY is disabled/unauthenticated.
 */
export function shouldRefreshAntigravityOnManualClick(
  upstreamProviders: readonly ServerProvider[],
): boolean {
  const agyProviders = upstreamProviders.filter((provider) => provider.driver === "antigravity");
  if (agyProviders.length === 0) {
    return upstreamProviders.length === 0;
  }
  return isAntigravityEnabledAndAuthenticated(upstreamProviders);
}

/**
 * On-demand `/v1/quota/credits` gate when the user opens `QuotaStatusPopover`:
 * strictly requires AGY to be authenticated (never fires for unauthenticated or non-AGY setups).
 */
export function shouldFetchAntigravityCreditsOnPopoverOpen(
  upstreamProviders: readonly ServerProvider[],
  daemonQuota: DaemonOfficialQuotaSummaryResponse | null | undefined,
): boolean {
  if (!isAntigravityQuotaAuthAllowed(upstreamProviders)) {
    return false;
  }
  if (isAntigravityEnabledAndAuthenticated(upstreamProviders)) {
    return true;
  }
  const hasAgyEntry = upstreamProviders.some((provider) => provider.driver === "antigravity");
  if (hasAgyEntry) {
    return false;
  }
  return Boolean(daemonQuota?.antigravity?.available && daemonQuota.antigravity.status === "ok");
}

export function buildProviderDriverMap(
  upstreamProviders: readonly ServerProvider[],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const provider of upstreamProviders) {
    if (provider.instanceId && provider.driver) {
      map.set(provider.instanceId, provider.driver);
    }
  }
  return map;
}

function inferDriverFromInstanceId(rawId: string | null | undefined): string | null {
  if (!rawId) return null;
  const trimmed = rawId.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "antigravity" || /^antigravity(?:[:_-]|$)/.test(trimmed)) {
    return "antigravity";
  }
  if (trimmed === "codex" || /^codex(?:[:_-]|$)/.test(trimmed)) {
    return "codex";
  }
  if (trimmed === "claudeagent" || trimmed === "claude" || /^claude(?:[:_-]|$)/.test(trimmed)) {
    return "claudeAgent";
  }
  if (trimmed === "opencode" || /^opencode(?:[:_-]|$)/.test(trimmed)) {
    return "opencode";
  }
  if (trimmed === "dsh" || /^dsh(?:[:_-]|$)/.test(trimmed)) {
    return "dsh";
  }
  return null;
}

export function resolveThreadProviderDriver(
  thread: Pick<
    AgyTurnTrackerThreadInput,
    "providerInstanceId" | "runtimeProviderInstanceId" | "modelInstanceId"
  >,
  providerDriverByInstanceId: ReadonlyMap<string, string>,
): string | null {
  const candidates = [
    thread.runtimeProviderInstanceId,
    thread.providerInstanceId,
    thread.modelInstanceId,
  ];
  for (const id of candidates) {
    if (!id) continue;
    const mapped = providerDriverByInstanceId.get(id);
    if (mapped) {
      return mapped;
    }
  }
  for (const id of candidates) {
    const inferred = inferDriverFromInstanceId(id);
    if (inferred) {
      return inferred;
    }
  }
  return null;
}

export function isThreadStatusRunning(status: string | null | undefined): boolean {
  return typeof status === "string" && ACTIVE_TURN_STATUSES.has(status);
}

/**
 * Trigger 2 (AGY turn end): detects running -> completed/idle on interactive AGY threads only.
 * Silent on initial baseline (`previous === null`) and ignores Codex/Claude/OpenCode/DSH/subagents.
 */
export function detectCompletedAntigravityTurns(
  previous: AgyTurnTrackerMemory | null,
  threads: readonly AgyTurnTrackerThreadInput[],
  upstreamProviders: readonly ServerProvider[] = [],
): AgyTurnCompletionResult {
  const driverMap = buildProviderDriverMap(upstreamProviders);
  const memory = new Map<string, AgyTurnTrackerMemoryEntry>();
  const completedAntigravityThreadKeys: string[] = [];

  for (const thread of threads) {
    if (thread.isInteractive === false) {
      continue;
    }
    const driver = resolveThreadProviderDriver(thread, driverMap);
    const isAntigravity = driver === "antigravity";
    const effectiveStatus = thread.status ?? thread.latestRunStatus ?? null;
    const isRunning = isThreadStatusRunning(effectiveStatus);

    memory.set(thread.key, {
      wasRunning: isRunning,
      isAntigravity,
    });

    if (previous === null) {
      continue;
    }

    const before = previous.get(thread.key);
    if (before && before.wasRunning && !isRunning && (before.isAntigravity || isAntigravity)) {
      completedAntigravityThreadKeys.push(thread.key);
    }
  }

  return {
    memory,
    completedAntigravityThreadKeys,
    shouldRefreshAntigravityQuota: completedAntigravityThreadKeys.length > 0,
  };
}

/**
 * Strict real-time auth gate for non-Antigravity upstream providers (Codex / Claude Code / etc.):
 * a provider may appear in the bottom status bar ONLY when enabled, installed, active,
 * and currently authenticated (`auth.status === "authenticated"`).
 */
export function isUpstreamProviderQuotaEligible(provider: ServerProvider): boolean {
  if (!provider.enabled) return false;
  if (provider.installed === false) return false;
  if (provider.status === "disabled") return false;
  if (provider.auth?.status !== "authenticated") return false;
  return true;
}

/**
 * Strict real-time auth gate for Antigravity official CLI quota against T3 provider snapshots:
 * blocks immediately if configured Antigravity instances are disabled, uninstalled, or unauthenticated.
 */
export function isAntigravityQuotaAuthAllowed(
  upstreamProviders: readonly ServerProvider[],
): boolean {
  const agyProviders = upstreamProviders.filter((provider) => provider.driver === "antigravity");
  if (agyProviders.length === 0) {
    return true;
  }
  return agyProviders.some(
    (provider) =>
      provider.enabled &&
      provider.installed !== false &&
      provider.status !== "disabled" &&
      provider.auth?.status !== "unauthenticated",
  );
}

/**
 * Returns true iff the bottom status bar quota capsule should be rendered at all.
 * Hides completely when 0 authenticated providers have live quota windows (no static placeholder).
 */
export function shouldShowStatusBarQuota(
  summary: QuotaStatusSummary,
  visibilityQuota: boolean,
): boolean {
  return visibilityQuota && summary.availableAgents.length > 0;
}

/**
 * Aggregates 100% compliant, strictly auth-gated quota data from:
 * 1. Prismux Daemon's official `agy -p "/usage"` CLI snapshot (Antigravity)
 * 2. Prismux upstream compliant provider snapshots (Codex / Claude Code / etc., strictly excluding Antigravity)
 */
export function aggregateQuotaSummary(
  daemonQuota: DaemonOfficialQuotaSummaryResponse | null | undefined,
  upstreamProviders: readonly ServerProvider[] = [],
  now = Date.now(),
  agyCredits?: DaemonOfficialQuotaCreditsResponse | number | null,
  displayOptions?: StatusBarProviderDisplayOptions,
): QuotaStatusSummary {
  const configuredEntries = displayOptions?.entries ?? [];
  const agents: QuotaAgentEntry[] = [];
  const resetTimes: number[] = [];

  // 1. Official Antigravity quota from Prismux Daemon (`agy -p "/usage"`), strictly auth-gated.
  const agy = daemonQuota?.antigravity ?? null;
  const agyCreditsUnauth =
    agyCredits !== null &&
    agyCredits !== undefined &&
    typeof agyCredits === "object" &&
    (agyCredits.status === "unauthenticated" || agyCredits.status === "not_installed");
  const agyAuthAllowed = isAntigravityQuotaAuthAllowed(upstreamProviders) && !agyCreditsUnauth;
  const agyLiveOk =
    agy !== null &&
    agy.status === "ok" &&
    agy.available &&
    agyAuthAllowed &&
    Array.isArray(agy.windows) &&
    agy.windows.length > 0;

  if (agyLiveOk) {
    const windows: QuotaWindowItem[] = agy.windows.map((win) => {
      const parsedMs =
        typeof win.resetAtMs === "number" && Number.isFinite(win.resetAtMs)
          ? win.resetAtMs
          : win.resetAtIso
            ? Date.parse(win.resetAtIso)
            : Number.NaN;
      const resetAtMs = Number.isFinite(parsedMs) ? parsedMs : null;
      if (resetAtMs !== null) {
        resetTimes.push(resetAtMs);
      }
      const usedPercent = clampPercent(win.usedPercent);
      const remainingPercent = clampPercent(
        typeof win.remainingPercent === "number" ? win.remainingPercent : 100 - usedPercent,
      );
      return {
        id: win.id,
        group: win.group,
        window: win.window,
        shortLabel: win.shortLabel,
        detailLabel: win.detailLabel,
        usedPercent,
        remainingPercent,
        resetAtIso: win.resetAtIso ?? null,
        resetAtMs,
        tone: classifyQuotaTone(usedPercent),
      };
    });

    const hydratedCredits =
      typeof agyCredits === "number" && Number.isFinite(agyCredits)
        ? agyCredits
        : agyCredits !== null &&
            agyCredits !== undefined &&
            typeof agyCredits === "object" &&
            agyCredits.available &&
            typeof agyCredits.remainingCredits === "number" &&
            Number.isFinite(agyCredits.remainingCredits)
          ? agyCredits.remainingCredits
          : agyCredits !== null &&
              agyCredits !== undefined &&
              typeof agyCredits === "object" &&
              agyCredits.antigravity?.available &&
              typeof agyCredits.antigravity.remainingCredits === "number" &&
              Number.isFinite(agyCredits.antigravity.remainingCredits)
            ? agyCredits.antigravity.remainingCredits
            : typeof agy.remainingCredits === "number"
              ? agy.remainingCredits
              : null;

    const agyDisplayName = resolveConfiguredProviderDisplayName({
      provider: "antigravity",
      driverKind: "antigravity",
      providerInstances: configuredEntries,
      fallbackDisplayName: agy.displayName || CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity,
    });

    agents.push({
      id: "antigravity",
      brandProvider: "antigravity",
      displayName: agyDisplayName,
      source: "official-cli",
      available: true,
      status: agy.status,
      error: null,
      fetchedAt:
        typeof agy.fetchedAt === "number" ? agy.fetchedAt : (daemonQuota?.fetchedAt ?? null),
      remainingCredits: hydratedCredits,
      windows,
      primaryWindow: selectPrimaryAgentWindow(windows, "antigravity"),
      soonestResetAtMs: findSoonestFutureResetMs(windows, now),
    });
  }

  // 2. Upstream compliant providers from Prismux (Codex / Claude Code / etc., never Antigravity),
  //    strictly gated on enabled + installed + live authenticated status + actual windows.
  for (const provider of upstreamProviders) {
    if (provider.driver === "antigravity" || !isUpstreamProviderQuotaEligible(provider)) continue;
    const rawWindows = provider.usageLimits?.windows;
    if (!Array.isArray(rawWindows) || rawWindows.length === 0) continue;

    const providerDisplayName = resolveConfiguredProviderDisplayName({
      provider: provider.instanceId,
      instanceId: provider.instanceId,
      driverKind: provider.driver,
      providerInstances: configuredEntries,
      fallbackDisplayName: canonicalProviderDisplayName(provider.displayName, provider.driver),
    });

    const windows: QuotaWindowItem[] = [];
    for (const rawWin of rawWindows) {
      const usedPercent = readUpstreamWindowPercent(rawWin);
      if (usedPercent === null) continue;
      const remainingPercent = clampPercent(100 - usedPercent);
      const resetAtIso =
        typeof rawWin.resetsAt === "string" && rawWin.resetsAt.trim().length > 0
          ? rawWin.resetsAt.trim()
          : null;
      const parsedReset = resetAtIso ? Date.parse(resetAtIso) : Number.NaN;
      const resetAtMs = Number.isFinite(parsedReset) ? parsedReset : null;
      if (resetAtMs !== null) {
        resetTimes.push(resetAtMs);
      }
      const normalized = normalizeUpstreamWindowKind(rawWin);
      windows.push({
        id: `${provider.instanceId}:${rawWin.id}`,
        group: providerDisplayName,
        window: normalized.kind,
        shortLabel: normalized.shortLabel,
        detailLabel: normalized.detailLabel,
        usedPercent,
        remainingPercent,
        resetAtIso,
        resetAtMs,
        tone: classifyQuotaTone(usedPercent),
      });
    }

    if (windows.length === 0) continue;

    const checkedAtMs =
      typeof provider.usageLimits?.checkedAt === "string"
        ? Date.parse(provider.usageLimits.checkedAt)
        : Number.NaN;

    agents.push({
      id: provider.instanceId,
      brandProvider: provider.driver,
      displayName: providerDisplayName,
      source: "upstream-provider",
      available: true,
      status: "ok",
      error: null,
      fetchedAt: Number.isFinite(checkedAtMs) ? checkedAtMs : null,
      remainingCredits: null,
      windows,
      primaryWindow: selectPrimaryAgentWindow(windows, provider.driver),
      soonestResetAtMs: findSoonestFutureResetMs(windows, now),
    });
  }

  const orderedAgents =
    (displayOptions?.providerOrder && displayOptions.providerOrder.length > 0) ||
    configuredEntries.length > 0
      ? orderItemsByConfiguredProviderOrder(
          agents,
          (agent) => agent.id || agent.brandProvider,
          configuredEntries,
          displayOptions?.providerOrder,
        )
      : agents;

  const availableAgents = orderedAgents.filter((a) => a.available && a.windows.length > 0);
  const primaryAgent = availableAgents[0] ?? null;
  const primaryWindow = primaryAgent?.primaryWindow ?? null;
  const hasExplicitUnauthAgy = upstreamProviders.some(
    (provider) =>
      provider.driver === "antigravity" &&
      provider.enabled &&
      provider.auth?.status === "unauthenticated",
  );
  const effectiveAntigravityStatus: DaemonOfficialQuotaProviderStatus | "idle" = !agyAuthAllowed
    ? hasExplicitUnauthAgy
      ? "unauthenticated"
      : "idle"
    : agy
      ? agy.status
      : "idle";
  const effectiveAntigravityError = !agyAuthAllowed
    ? hasExplicitUnauthAgy
      ? "未检测到官方 agy CLI 登录态"
      : null
    : agy && (!agy.available || agy.status !== "ok")
      ? (agy.error ?? "未检测到官方 agy CLI 登录态")
      : null;

  return {
    agents: orderedAgents,
    availableAgents,
    primaryAgent,
    primaryWindow,
    antigravityStatus: effectiveAntigravityStatus,
    antigravityError: effectiveAntigravityError,
    fetchedAt:
      (agyLiveOk ? agy.fetchedAt : null) ??
      primaryAgent?.fetchedAt ??
      (agyAuthAllowed ? (daemonQuota?.fetchedAt ?? null) : null),
    resetTimes,
  };
}

function toneRank(tone: QuotaTone): number {
  if (tone === "critical") return 2;
  if (tone === "warning") return 1;
  return 0;
}

function pickMoreSevereTone(a: QuotaTone, b: QuotaTone): QuotaTone {
  return toneRank(b) > toneRank(a) ? b : a;
}

/**
 * Builds the compact bottom status-bar pill representation matching Fig 1:
 * `已用 [AGY] Gemini 周 7%` or `剩余 [AGY] Gemini 周 93%`.
 */
export function buildQuotaStatusBarPill(
  summary: QuotaStatusSummary,
  percentMode: QuotaPercentMode,
): QuotaStatusBarPillData | null {
  const agent = summary.primaryAgent;
  const win = summary.primaryWindow;
  if (!agent || !win) {
    return null;
  }
  const modePrefix = percentMode === "remaining" ? "剩余" : "已用";
  const displayPercent = getQuotaDisplayPercent(win, percentMode);
  return {
    available: true,
    brandProvider: agent.brandProvider,
    modePrefix,
    shortLabel: win.shortLabel,
    displayPercent,
    tone: win.tone,
    text: `${modePrefix} ${win.shortLabel} ${displayPercent}%`,
  };
}

/**
 * Builds the bottom status-bar quota readout synced with `prefs.viewMode` (`detailed` vs `compact`)
 * and `prefs.percentMode` (`used` vs `remaining`), mirroring Orca's `StatusBarProviderSegment`:
 * - `compact`: 1 primary window per available agent (`剩余 [AGY] Gemini 周 90%`)
 * - `detailed`: inline mini progress bar + all quota windows separated by ` · `
 *   (`剩余 [AGY] [████░] Gemini 周 90% · Gemini 5h 84% · Claude/GPT 周 100% · Claude/GPT 5h 100%`)
 */
export function buildQuotaStatusBarDisplay(
  summary: QuotaStatusSummary,
  prefs: QuotaPreferences,
): QuotaStatusBarDisplayData | null {
  if (summary.availableAgents.length === 0) {
    return null;
  }

  const modePrefix: "已用" | "剩余" = prefs.percentMode === "remaining" ? "剩余" : "已用";
  const segments: QuotaStatusBarSegmentData[] = [];
  let overallTone: QuotaTone = "normal";

  for (const agent of summary.availableAgents) {
    const primaryWin =
      agent.primaryWindow ??
      (agent.brandProvider === "antigravity" ? null : (agent.windows[0] ?? null));
    if (!primaryWin) {
      if (prefs.viewMode !== "detailed" || agent.windows.length === 0) continue;
    }

    const selectedWindows =
      prefs.viewMode === "detailed" ? agent.windows : primaryWin ? [primaryWin] : [];
    const barSourceWin = primaryWin ?? agent.windows[0];
    if (!barSourceWin || selectedWindows.length === 0) continue;
    const windows: QuotaStatusBarWindowItem[] = [];
    let segmentTone: QuotaTone = barSourceWin.tone;

    for (const win of selectedWindows) {
      const displayPercent = getQuotaDisplayPercent(win, prefs.percentMode);
      segmentTone = pickMoreSevereTone(segmentTone, win.tone);
      windows.push({
        id: win.id,
        shortLabel: win.shortLabel,
        displayPercent,
        tone: win.tone,
        text: `${win.shortLabel} ${displayPercent}%`,
      });
    }

    if (windows.length === 0) continue;

    overallTone = pickMoreSevereTone(overallTone, segmentTone);
    segments.push({
      agentId: agent.id,
      brandProvider: agent.brandProvider,
      displayName: agent.displayName,
      tone: segmentTone,
      barWidthPercent: getQuotaBarWidthPercent(barSourceWin, prefs.percentMode),
      primaryPercent: getQuotaDisplayPercent(barSourceWin, prefs.percentMode),
      windows,
      summaryText: windows.map((w) => w.text).join(" · "),
    });
  }

  if (segments.length === 0) {
    return null;
  }

  const fullText =
    segments.length === 1
      ? `${modePrefix} ${segments[0]!.summaryText}`
      : `${modePrefix} ${segments.map((seg) => `${seg.displayName} ${seg.summaryText}`).join(" | ")}`;

  return {
    viewMode: prefs.viewMode,
    percentMode: prefs.percentMode,
    modePrefix,
    tone: overallTone,
    segments,
    fullText,
  };
}

export function isSwrRefreshingPayload(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { readonly refreshing?: unknown }).refreshing === true
  );
}

/**
 * Joins Daemon's active singleflight revalidation after a `?swr=1` stale hit without spawning a
 * duplicate `agy` CLI process, delivering the fresh payload only if the request generation still wins.
 */
export function scheduleSwrQuotaFollowUp<T>(options: {
  readonly force: boolean;
  readonly payload: T;
  readonly endpoint: "/v1/quota/summary" | "/v1/quota/credits";
  readonly requestGen: number;
  readonly getCurrentGen: () => number;
  readonly requestJson: <R>(path: string) => Promise<R>;
  readonly onFresh: (fresh: T) => void;
}): Promise<void> | null {
  if (options.force || !isSwrRefreshingPayload(options.payload)) {
    return null;
  }
  if (options.requestGen !== options.getCurrentGen()) {
    return null;
  }
  return options.requestJson<T>(options.endpoint).then(
    (fresh) => {
      if (options.requestGen !== options.getCurrentGen()) return;
      options.onFresh(fresh);
    },
    () => {
      // Best-effort join; keep already-rendered stale snapshot visible on transient failure.
    },
  );
}
