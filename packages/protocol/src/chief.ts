export const CHIEF_PROVIDER_KINDS = [
  "claude-code",
  "codex",
  "antigravity",
  "gemini",
  "opencode",
  "cursor",
  "acp",
  "dsh",
  "pi"
] as const;

export type BuiltinChiefProviderKind = (typeof CHIEF_PROVIDER_KINDS)[number];
export type ChiefProviderKind = BuiltinChiefProviderKind | (string & {});

export const CHIEF_PROVIDER_ALIASES: Readonly<Record<string, BuiltinChiefProviderKind>> = {
  "claude-code": "claude-code",
  claude: "claude-code",
  claudeagent: "claude-code",
  "claude-agent": "claude-code",
  claude_agent: "claude-code",
  claudecode: "claude-code",
  claude_code: "claude-code",
  "claude code": "claude-code",
  codex: "codex",
  "openai-codex": "codex",
  openai_codex: "codex",
  "openai codex": "codex",
  antigravity: "antigravity",
  "antigravity-cli": "antigravity",
  antigravity_cli: "antigravity",
  "antigravity cli": "antigravity",
  agy: "antigravity",
  gemini: "gemini",
  "gemini-cli": "gemini",
  gemini_cli: "gemini",
  "gemini cli": "gemini",
  opencode: "opencode",
  "open-code": "opencode",
  open_code: "opencode",
  "open code": "opencode",
  cursor: "cursor",
  "cursor-cli": "cursor",
  "cursor-agent": "cursor",
  acp: "acp",
  acpregistry: "acp",
  "acp-registry": "acp",
  acp_registry: "acp",
  dsh: "dsh",
  "dsh-acp": "dsh",
  dsh_acp: "dsh",
  "dsh-cli": "dsh",
  dsh_cli: "dsh",
  "dsh-next": "dsh",
  dsh_next: "dsh",
  "deepseek-harness": "dsh",
  deepseek_harness: "dsh",
  "deepseek harness": "dsh",
  "deepseek-harness-acp": "dsh",
  deepseek_harness_acp: "dsh",
  "deepseek harness (dsh)": "dsh",
  "acpregistry:dsh": "dsh",
  acpregistry_dsh: "dsh",
  "acp-registry:dsh": "dsh",
  "acp_registry:dsh": "dsh",
  pi: "pi",
  "pi-acp": "pi",
  pi_acp: "pi",
  "pi acp": "pi",
  "pi-coding-agent": "pi",
  pi_coding_agent: "pi",
  "pi coding agent": "pi"
};

const CUSTOM_CHIEF_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const CONTROL_CHAR_PATTERN = /[\r\n\t\u0000-\u001f\u007f]/;
const DISALLOWED_CHIEF_PROVIDER_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype"
]);

/**
 * Returns `true` if the value names a retired Chief provider (such as `omp` / `oh-my-pi`)
 * that must always be rejected even though arbitrary configured ACP/custom IDs are allowed.
 */
export function isRetiredChiefProviderKind(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const key = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (!key) {
    return false;
  }
  const stripped = key.replace(/^(?:acp[-_]?registry|local)[:/_-]+/, "");
  const candidates = stripped && stripped !== key ? [key, stripped] : [key];
  for (const candidate of candidates) {
    if (
      candidate === "omp" ||
      candidate === "oh-my-pi" ||
      candidate === "oh_my_pi" ||
      candidate === "oh my pi" ||
      candidate.startsWith("omp:") ||
      candidate.startsWith("omp-") ||
      candidate.startsWith("omp_") ||
      candidate.startsWith("oh-my-pi") ||
      candidate.startsWith("oh_my_pi") ||
      candidate.startsWith("oh my pi")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a Chief provider ID, well-known alias (e.g. `claudeAgent` -> `claude-code`,
 * `agy` -> `antigravity`, `deepseek-harness` -> `dsh`), or configured ACP/custom provider ID
 * into a canonical `ChiefProviderKind`, returning `null` if invalid or retired.
 */
export function normalizeChiefProviderKind(value: unknown): ChiefProviderKind | null {
  if (typeof value !== "string" || CONTROL_CHAR_PATTERN.test(value)) {
    return null;
  }
  const key = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (!key || isRetiredChiefProviderKind(key)) {
    return null;
  }
  if (DISALLOWED_CHIEF_PROVIDER_KEYS.has(key) || key.includes("..")) {
    return null;
  }
  if (Object.hasOwn(CHIEF_PROVIDER_ALIASES, key)) {
    return CHIEF_PROVIDER_ALIASES[key] ?? null;
  }
  if (CUSTOM_CHIEF_PROVIDER_ID_PATTERN.test(key)) {
    return key;
  }
  return null;
}

const REASONING_EFFORT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;

export const DEFAULT_CHIEF_SECRETARY_NAME = "主秘书" as const;
export const CHIEF_AGENTS_MD_DIR = "chief" as const;
export const CHIEF_AGENTS_MD_FILENAME = "AGENTS.md" as const;
export const MAX_CHIEF_SECRETARY_NAME_LENGTH = 32;

/**
 * Normalizes an optional Chief Secretary custom name.
 * - `undefined` -> `undefined` (leave unchanged)
 * - `null` / empty string -> `DEFAULT_CHIEF_SECRETARY_NAME` (`"主秘书"`)
 * - Non-string or > 32 chars -> `null` (invalid)
 */
export function normalizeChiefSecretaryName(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return DEFAULT_CHIEF_SECRETARY_NAME;
  }
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return DEFAULT_CHIEF_SECRETARY_NAME;
  }
  if (Array.from(cleaned).length > MAX_CHIEF_SECRETARY_NAME_LENGTH) {
    return null;
  }
  return cleaned;
}

/**
 * Normalizes an optional reasoning effort token (`undefined`/`null`/`""`/`"default"` -> `undefined`).
 * Returns `null` when the supplied value is syntactically invalid.
 */
export function normalizeChiefReasoningEffort(value: unknown): string | undefined | null {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "default") {
    return undefined;
  }
  if (!REASONING_EFFORT_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

export interface ChiefSwitchRecord {
  fromProvider?: ChiefProviderKind;
  toProvider: ChiefProviderKind;
  model?: string;
  reasoningEffort?: string;
  switchedAt: number;
}

export interface ChiefSwitchRequest {
  provider: ChiefProviderKind;
  model?: string;
  reasoningEffort?: string;
  defaultEffort?: string;
  secretaryName?: string;
  qqGroupFallbackProvider?: ChiefProviderKind | null;
  qqGroupFallbackModel?: string | null;
}

export interface ChiefProfileUpdateRequest {
  secretaryName?: string;
  qqGroupFallbackProvider?: ChiefProviderKind | null;
  qqGroupFallbackModel?: string | null;
}

export interface ChiefAgentsMdResponse {
  ok: boolean;
  path: string;
  content: string;
  updatedAt: number;
  secretaryName: string;
}

export interface ChiefAgentsMdUpdateRequest {
  content?: string;
  reset?: boolean;
}

export interface ChiefSystemContext {
  secretaryName: string;
  agentsMdPath: string;
  agentsMdContent: string;
  activeProvider: ChiefProviderKind;
  model?: string;
  systemPrompt: string;
}

export interface ChiefThreadSlotState {
  threadId: string;
  workspacePath: string;
  activeProvider: ChiefProviderKind;
  secretaryName?: string;
  agentsMdPath: string;
  model?: string;
  reasoningEffort?: string;
  defaultEffort?: string;
  /**
   * Optional dedicated non-Antigravity compliant provider used for authorized QQ group chats
   * when the primary Chief slot runs on personal Antigravity (which is hard-locked against
   * multi-user group chats under Section 6(c)).
   */
  qqGroupFallbackProvider?: ChiefProviderKind;
  qqGroupFallbackModel?: string;
  injectedMcpServers: string[];
  createdAt: number;
  updatedAt: number;
  switchHistory: ChiefSwitchRecord[];
}

export type CoreSupervisorState =
  | "stopped"
  | "starting"
  | "running"
  | "restarting"
  | "failed";

/** @deprecated Use CoreSupervisorState */
export type T3SupervisorState = CoreSupervisorState;

export interface CoreBridgeStatus {
  supervisorState: CoreSupervisorState;
  rpcConnected: boolean;
  wsUrl: string;
  protocolVersion: string;
  pid?: number;
  restartCount: number;
  lastError?: string;
}

/** @deprecated Use CoreBridgeStatus */
export type T3BridgeStatus = CoreBridgeStatus;

export interface DaemonPairingInfo {
  pairingCode: string;
  expiresAt: number;
  daemonUrl: string;
}

export interface DaemonHealthResponse {
  ok: boolean;
  headless: boolean;
  version: string;
  t3Connected: boolean;
  coreConnected?: boolean;
  supervisorState: CoreSupervisorState;
  activeProvider: ChiefProviderKind;
  ptyCount: number;
  uptimeMs: number;
}

export const CHIEF_SESSION_SOURCES = [
  "chief_direct",
  "qq_private",
  "qq_group",
  "obsidian_import",
  "overnight_factory",
  "dispatch_task",
  "chief_dream"
] as const;

export type ChiefSessionSource = (typeof CHIEF_SESSION_SOURCES)[number];

export const CHIEF_SESSION_STATUSES = ["active", "archived"] as const;

export type ChiefSessionStatus = (typeof CHIEF_SESSION_STATUSES)[number];

export type ChiefSessionArchiveReason =
  | "token_limit"
  | "turn_limit"
  | "size_limit"
  | "idle_timeout"
  | "quota_pressure"
  | "provider_switch"
  | "manual"
  | "completed";

export const CHIEF_DREAM_MODES = ["nightly", "idle", "off"] as const;

export type ChiefDreamMode = (typeof CHIEF_DREAM_MODES)[number];

export type ChiefMemoryNoiseCategory =
  | "obsolete_history"
  | "pure_negative_constraint"
  | "mechanical_scaffold";

export interface ChiefDreamPolicy {
  /** Mutually exclusive schedule mode: nightly fixed clock OR idle during active window, or off (default: "nightly"). */
  mode: ChiefDreamMode;
  /** Local HH:mm wall-clock time for nightly dreaming (default: "04:00"). */
  nightlyTime: string;
  /** Local HH:mm start of active window for idle dreaming (default: "08:00"). */
  activeWindowStart: string;
  /** Local HH:mm end of active window for idle dreaming (default: "23:00"). */
  activeWindowEnd: string;
  /** Idle duration in minutes during the active window before dreaming begins (default: 45). */
  idleTriggerMinutes: number;
  /** Minimum cooldown in minutes between consecutive idle dream runs (default: 180). */
  idleCooldownMinutes: number;
}

export interface ChiefDreamRunAction {
  entryId: string;
  namespace: string;
  title: string;
  action: "cleaned" | "merged" | "removed";
  categories: ChiefMemoryNoiseCategory[];
  mergedFromIds?: string[];
  note: string;
}

export interface ChiefDreamRunReport {
  runId: string;
  trigger: "nightly" | "idle" | "manual";
  startedAt: number;
  completedAt: number;
  namespacesProcessed: string[];
  scannedEntries: number;
  cleanedEntries: number;
  mergedClusters: number;
  mergedRemovedEntries: number;
  removedNoiseEntries: number;
  noiseCounts: {
    obsoleteHistory: number;
    pureNegativeConstraint: number;
    mechanicalScaffold: number;
  };
  actions: ChiefDreamRunAction[];
  summary: string;
}

export interface ChiefDreamStatusResponse {
  ok: true;
  policy: ChiefDreamPolicy;
  running: boolean;
  lastRunAt: number | null;
  lastReport: ChiefDreamRunReport | null;
  history: ChiefDreamRunReport[];
  lastSecretaryActivityAt: number | null;
  nextScheduledHint: string;
}

export interface ChiefSessionTurn {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
  provider?: string;
  model?: string;
  senderName?: string;
  cacheReused?: boolean;
  estimatedTokens: number;
  bytes: number;
}

export interface ChiefSessionSummary {
  id: string;
  scopeKey: string;
  callerScope: string;
  source: ChiefSessionSource;
  status: ChiefSessionStatus;
  title: string;
  summary: string;
  secretaryName: string;
  provider: string;
  model?: string;
  providerSessionId?: string | null;
  externalRefId?: string | null;
  groupId?: string | null;
  workspacePath?: string | null;
  turnCount: number;
  cacheReuseCount: number;
  estimatedTokens: number;
  sizeBytes: number;
  createdAt: number;
  lastActiveAt: number;
  archivedAt: number | null;
  archiveReason?: ChiefSessionArchiveReason | null;
  memoryDistilledEntryId?: string | null;
  directRememberedCount?: number;
}

export interface ChiefSessionDetail extends ChiefSessionSummary {
  turns: ChiefSessionTurn[];
}

export interface ChiefSessionPolicy {
  autoCleanupEnabled: boolean;
  cleanupIntervalMinutes: number;
  /** Single-session cumulative token rotation threshold (100M–1000M tokens, neutral default 300M tokens). */
  maxSessionTokens: number;
  maxSessionTurns: number;
  maxSessionBytes: number;
  idleArchiveHours: number;
  /** Archive cleanup uses retention TTL + archive count cap + local disk cap (never cumulative token total). */
  maxTotalStorageMb: number;
  archiveRetentionDays: number;
  maxArchivedSessions: number;
  distillMemoryOnArchive: boolean;
  /** Detect explicit user remember intent and write directly into scoped SQLite long-term memory. */
  autoRememberExplicitIntent: boolean;
  /** Dreaming schedule for automatic memory clue consolidation and 3-class denoising. */
  dream: ChiefDreamPolicy;
}

export interface ChiefSessionSweepResult {
  ranAt: number;
  archivedCount: number;
  purgedCount: number;
  freedTokens: number;
  freedBytes: number;
  memoryNotesDistilled: number;
  totalTokensAfter: number;
  totalBytesAfter: number;
}

export interface ChiefSessionStorageSummary {
  totalTokens: number;
  activeTokens: number;
  archivedTokens: number;
  singleSessionTokenLimit: number;
  totalBytes: number;
  activeBytes: number;
  archivedBytes: number;
  quotaBytes: number;
  usagePercent: number;
  archiveCountCap: number;
  archiveCountPercent: number;
  archiveRetentionDays: number;
  activeCount: number;
  archivedCount: number;
  totalSessions: number;
  totalTurns: number;
  totalCacheReuseHits: number;
  lastSweepAt: number | null;
  lastSweepResult: ChiefSessionSweepResult | null;
}

export interface ChiefSessionListResponse {
  ok: true;
  sessions: ChiefSessionSummary[];
  storage: ChiefSessionStorageSummary;
  policy: ChiefSessionPolicy;
}
