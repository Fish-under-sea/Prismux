import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import type { SqliteMemoryStore } from "@prismux/memory-core";
import {
  CHIEF_SESSION_ROUTING_MODES,
  CHIEF_SESSION_SOURCES,
  DEFAULT_CHIEF_SECRETARY_NAME,
  formatQqGroupNamespace,
  parseQqGroupScope,
  type CallerScope,
  type ChiefDreamPolicy,
  type ChiefSessionArchiveReason,
  type ChiefSessionDetail,
  type ChiefSessionListResponse,
  type ChiefSessionPolicy,
  type ChiefSessionRoutingMode,
  type ChiefSessionSource,
  type ChiefSessionStatus,
  type ChiefSessionStorageSummary,
  type ChiefSessionSummary,
  type ChiefSessionSweepResult,
  type ChiefSessionTurn,
  type MemoryEntry,
  type MemoryNamespace,
} from "@prismux/protocol";
import {
  DEFAULT_CHIEF_DREAM_POLICY,
  denoiseMemoryText,
  detectExplicitMemoryIntent,
  normalizeChiefDreamPolicy,
} from "./ChiefMemoryDreamEngine.js";

const SESSIONS_DIRNAME = "chief-sessions" as const;
const SESSIONS_SUBDIR = "sessions" as const;
const INDEX_FILENAME = "index.json" as const;
const POLICY_FILENAME = "policy.json" as const;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;
const MAX_TURN_CONTENT_CHARS = 32_000;
const MAX_STORED_TURNS_HARD_CAP = 500;
const RECENT_ACTIVE_GRACE_MS = 10 * 60_000;

export const MIN_SINGLE_SESSION_TOKENS = 100_000_000; // 100M tokens
export const MAX_SINGLE_SESSION_TOKENS = 1_000_000_000; // 1000M tokens
export const DEFAULT_SINGLE_SESSION_TOKENS = 300_000_000; // 300M tokens neutral default

export const DEFAULT_CHIEF_SESSION_POLICY: Readonly<ChiefSessionPolicy> = {
  autoCleanupEnabled: true,
  cleanupIntervalMinutes: 60,
  maxSessionTokens: DEFAULT_SINGLE_SESSION_TOKENS, // 300M tokens neutral default (configurable 100M–1000M)
  maxSessionTurns: 200,
  maxSessionBytes: 16 * 1024 * 1024, // 16 MB local JSON file safety guardrail
  idleArchiveHours: 72,
  // Archive pool cleanup uses retention TTL + archive count cap + local disk cap (never cumulative token total)
  maxTotalStorageMb: 500,
  archiveRetentionDays: 30,
  maxArchivedSessions: 200,
  distillMemoryOnArchive: true,
  autoRememberExplicitIntent: true,
  dream: { ...DEFAULT_CHIEF_DREAM_POLICY },
};

export interface ChiefSessionManagerOptions {
  readonly dataDir: string;
  readonly memoryStore?: SqliteMemoryStore;
  readonly machineId?: string;
  readonly now?: () => number;
  readonly onExternalRefDeleted?: (
    source: ChiefSessionSource,
    externalRefId: string,
  ) => void | Promise<void>;
}

export interface ResolveChiefSessionInput {
  readonly scopeKey: string;
  readonly callerScope: CallerScope;
  readonly source: ChiefSessionSource;
  readonly routingMode?: ChiefSessionRoutingMode;
  readonly secretaryName?: string;
  readonly provider: string;
  readonly model?: string;
  readonly titleHint?: string;
  readonly workspacePath?: string | null;
  readonly groupId?: string | null;
  readonly externalRefId?: string | null;
  readonly forceNew?: boolean;
}

export interface ResolveChiefSessionResult {
  readonly session: ChiefSessionDetail;
  readonly reused: boolean;
  readonly rotatedFromSessionId: string | null;
  readonly continuationSummary: string | null;
  readonly providerChanged: boolean;
}

export interface RecordChiefTurnPairInput {
  readonly sessionId: string;
  readonly userContent: string;
  readonly assistantContent: string;
  readonly provider: string;
  readonly model?: string;
  readonly senderName?: string;
  readonly providerSessionId?: string | null;
  readonly cacheReused?: boolean;
  readonly titleHint?: string;
  readonly explicitTokens?: number;
}

export interface UpsertTraceSessionInput {
  readonly scopeKey: string;
  readonly callerScope?: CallerScope;
  readonly source: ChiefSessionSource;
  readonly routingMode?: ChiefSessionRoutingMode;
  readonly title: string;
  readonly summary?: string;
  readonly secretaryName?: string;
  readonly provider: string;
  readonly model?: string;
  readonly providerSessionId?: string | null;
  readonly externalRefId?: string | null;
  readonly workspacePath?: string | null;
  readonly groupId?: string | null;
  readonly status?: ChiefSessionStatus;
  readonly archiveReason?: ChiefSessionArchiveReason | null;
  readonly turns?: ReadonlyArray<{
    readonly role: "user" | "assistant" | "system";
    readonly content: string;
    readonly timestamp?: number;
    readonly senderName?: string;
    readonly cacheReused?: boolean;
    readonly estimatedTokens?: number;
  }>;
  readonly appendTurns?: ReadonlyArray<{
    readonly role: "user" | "assistant" | "system";
    readonly content: string;
    readonly timestamp?: number;
    readonly senderName?: string;
    readonly cacheReused?: boolean;
    readonly estimatedTokens?: number;
  }>;
}

interface PersistedSessionIndexFile {
  schemaVersion: 1;
  updatedAt: number;
  lastSweepAt: number | null;
  lastSweepResult: ChiefSessionSweepResult | null;
  lastActivityAt?: number | null;
  sessions: ChiefSessionSummary[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Estimates LLM token count for mixed CJK + ASCII text without external tokenizer deps:
 * ~0.65 tokens per CJK ideograph/fullwidth char and ~0.25 tokens per ASCII char.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return Math.max(1, Math.ceil(cjkChars * 0.65 + otherChars * 0.25));
}

export function normalizeChiefSessionPolicy(
  raw: unknown,
  base: ChiefSessionPolicy = DEFAULT_CHIEF_SESSION_POLICY,
): ChiefSessionPolicy {
  const rec = isPlainRecord(raw) ? raw : {};
  const dreamInput = isPlainRecord(rec["dream"]) ? rec["dream"] : undefined;
  return {
    autoCleanupEnabled:
      typeof rec["autoCleanupEnabled"] === "boolean"
        ? rec["autoCleanupEnabled"]
        : base.autoCleanupEnabled,
    cleanupIntervalMinutes: clampInt(
      rec["cleanupIntervalMinutes"],
      5,
      1440,
      base.cleanupIntervalMinutes,
    ),
    maxSessionTokens: clampInt(
      rec["maxSessionTokens"],
      MIN_SINGLE_SESSION_TOKENS,
      MAX_SINGLE_SESSION_TOKENS,
      base.maxSessionTokens,
    ),
    maxSessionTurns: clampInt(rec["maxSessionTurns"], 10, 2000, base.maxSessionTurns),
    maxSessionBytes: clampInt(
      rec["maxSessionBytes"],
      256 * 1024,
      128 * 1024 * 1024,
      base.maxSessionBytes,
    ),
    idleArchiveHours: clampInt(rec["idleArchiveHours"], 1, 720, base.idleArchiveHours),
    maxTotalStorageMb: clampInt(rec["maxTotalStorageMb"], 50, 4096, base.maxTotalStorageMb),
    archiveRetentionDays: clampInt(rec["archiveRetentionDays"], 1, 365, base.archiveRetentionDays),
    maxArchivedSessions: clampInt(rec["maxArchivedSessions"], 10, 2000, base.maxArchivedSessions),
    distillMemoryOnArchive:
      typeof rec["distillMemoryOnArchive"] === "boolean"
        ? rec["distillMemoryOnArchive"]
        : base.distillMemoryOnArchive,
    autoRememberExplicitIntent:
      typeof rec["autoRememberExplicitIntent"] === "boolean"
        ? rec["autoRememberExplicitIntent"]
        : base.autoRememberExplicitIntent,
    dream: normalizeChiefDreamPolicy(dreamInput, base.dream),
  };
}

function isValidSessionSource(value: unknown): value is ChiefSessionSource {
  return typeof value === "string" && (CHIEF_SESSION_SOURCES as readonly string[]).includes(value);
}

function isValidRoutingMode(value: unknown): value is ChiefSessionRoutingMode {
  return (
    typeof value === "string" && (CHIEF_SESSION_ROUTING_MODES as readonly string[]).includes(value)
  );
}

const LEGACY_CHIEF_MAIL_SUMMARY_RE =
  /主秘书已通过(?:邮件)?工具(?:直接)?回(?:复|邮)|已交由主秘书工作区统一受理|主秘书已受理并委派处理|已通过邮件回复主人/;

/**
 * Normalizes legacy persisted trace entries that were routed into the Chief Main Thread
 * (e.g. unified owner inbox emails logged under `overnight_factory` before v0.3.6-rc.2) so
 * their source, title, and `routingMode` match the unified Chief Main Thread vs Isolated Pool contract.
 */
export function normalizeChiefSessionClassification(input: {
  readonly source: ChiefSessionSource;
  readonly routingMode?: ChiefSessionRoutingMode | undefined;
  readonly scopeKey: string;
  readonly title: string;
  readonly summary: string;
}): {
  readonly source: ChiefSessionSource;
  readonly routingMode: ChiefSessionRoutingMode;
  readonly title: string;
} {
  if (input.routingMode) {
    return {
      source: input.source,
      routingMode: input.routingMode,
      title: input.title,
    };
  }
  const looksLikeUnifiedChiefMail =
    input.scopeKey.startsWith("chief-mail:") ||
    (input.source === "overnight_factory" &&
      (LEGACY_CHIEF_MAIL_SUMMARY_RE.test(input.summary) ||
        (input.title.startsWith("夜间工场 · 回复：") &&
          /主秘书|回邮|邮件|邮箱|私聊/.test(input.summary))));
  if (looksLikeUnifiedChiefMail) {
    return {
      source: "email",
      routingMode: "chief_main_thread",
      title: input.title.startsWith("夜间工场 · ")
        ? `邮件队列 · ${input.title.slice("夜间工场 · ".length)}`
        : input.title,
    };
  }
  return {
    source: input.source,
    routingMode: "isolated_session",
    title: input.title,
  };
}

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${basename(filePath)}-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

function truncateSafe(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function deriveTitleFromText(raw: string, fallback: string): string {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("<!--")) ?? "";
  if (firstLine.length === 0) return fallback;
  return truncateSafe(firstLine, 64);
}

function buildCompactSessionSummary(detail: {
  readonly title: string;
  readonly turns: readonly ChiefSessionTurn[];
  readonly fallbackSummary?: string;
}): string {
  if (detail.turns.length === 0) {
    return detail.fallbackSummary?.trim() || detail.title;
  }
  const recent = detail.turns.slice(-4);
  const lines = recent.map((turn) => {
    const label = turn.role === "user" ? "问" : turn.role === "assistant" ? "答" : "记";
    return `${label}：${truncateSafe(turn.content.replace(/\s+/g, " "), 120)}`;
  });
  return truncateSafe(lines.join(" | "), 360);
}

function estimateDetailBytes(detail: ChiefSessionDetail): number {
  let bytes = 512;
  for (const turn of detail.turns) {
    bytes += turn.bytes + 128;
  }
  return bytes;
}

function sumTurnsTokens(turns: readonly ChiefSessionTurn[]): number {
  let total = 0;
  for (const turn of turns) {
    total += turn.estimatedTokens;
  }
  return total;
}

function stripSummaryFromDetail(detail: ChiefSessionDetail): ChiefSessionSummary {
  const { turns: _turns, ...summary } = detail;
  return { ...summary };
}

/**
 * Unified persistent lifecycle manager for all Chief Secretary, QQ bridge,
 * Obsidian curation, Overnight Factory, Dispatch, and Dream sessions:
 *
 * - Reuses active sessions per `(scopeKey, callerScope)` within configurable single-session
 *   token thresholds (100M–1000M tokens, neutral default 300M tokens) to maximize KV/prompt cache hits.
 * - Immediately captures user-emphasized memory intents into physically isolated SQLite namespaces.
 * - Automatically distills clean, natural (scaffold-free) long-term memory notes before archiving.
 * - Cleans archives strictly by retention days, max archive count, and local disk cap (never by cumulative token sum).
 */
export class ChiefSessionManager {
  readonly rootDir: string;
  readonly sessionsDir: string;
  readonly indexPath: string;
  readonly policyPath: string;

  private readonly memoryStore: SqliteMemoryStore | undefined;
  private readonly machineId: string;
  private readonly now: () => number;
  private readonly onExternalRefDeleted:
    | ((source: ChiefSessionSource, externalRefId: string) => void | Promise<void>)
    | undefined;

  private policy: ChiefSessionPolicy;
  private readonly summaries = new Map<string, ChiefSessionSummary>();
  private lastSweepAt: number | null = null;
  private lastSweepResult: ChiefSessionSweepResult | null = null;
  private lastActivityAt: number | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ChiefSessionManagerOptions) {
    this.rootDir = resolve(options.dataDir, "data", SESSIONS_DIRNAME);
    this.sessionsDir = join(this.rootDir, SESSIONS_SUBDIR);
    this.indexPath = join(this.rootDir, INDEX_FILENAME);
    this.policyPath = join(this.rootDir, POLICY_FILENAME);
    this.memoryStore = options.memoryStore;
    this.machineId = options.machineId ?? "prismux-local";
    this.now = options.now ?? (() => Date.now());
    this.onExternalRefDeleted = options.onExternalRefDeleted;
    this.policy = this.loadPolicyFromDisk();
    this.loadIndexFromDisk();
  }

  getPolicy(): ChiefSessionPolicy {
    return {
      ...this.policy,
      dream: { ...this.policy.dream },
    };
  }

  getDreamPolicy(): ChiefDreamPolicy {
    return { ...this.policy.dream };
  }

  updatePolicy(patch: unknown): ChiefSessionPolicy {
    const next = normalizeChiefSessionPolicy(patch, this.policy);
    this.policy = next;
    writeJsonAtomic(this.policyPath, next);
    if (this.sweepTimer !== null) {
      this.stopPeriodicCleanup();
      this.startPeriodicCleanup();
    } else if (next.autoCleanupEnabled) {
      this.startPeriodicCleanup();
    }
    return this.getPolicy();
  }

  updateDreamPolicy(patch: unknown): ChiefDreamPolicy {
    const nextDream = normalizeChiefDreamPolicy(patch, this.policy.dream);
    this.policy = {
      ...this.policy,
      dream: nextDream,
    };
    writeJsonAtomic(this.policyPath, this.policy);
    return { ...nextDream };
  }

  touchActivity(timestampMs?: number): void {
    this.lastActivityAt = timestampMs ?? this.now();
  }

  getLastActivityAt(): number | null {
    return this.lastActivityAt;
  }

  startPeriodicCleanup(): void {
    this.stopPeriodicCleanup();
    if (!this.policy.autoCleanupEnabled) {
      return;
    }
    const intervalMs = Math.max(5 * 60_000, this.policy.cleanupIntervalMinutes * 60_000);
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.runMaintenanceSweep().catch(() => {
        // Non-fatal background maintenance failure
      });
    }, 15_000);
    this.startupTimer.unref?.();

    this.sweepTimer = setInterval(() => {
      void this.runMaintenanceSweep().catch(() => {
        // Non-fatal periodic maintenance failure
      });
    }, intervalMs);
    this.sweepTimer.unref?.();
  }

  stopPeriodicCleanup(): void {
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Detects explicit user intent to remember something and immediately persists a clean,
   * denoised long-term memory entry into the physically isolated namespace (`private/chief`
   * for `owner_chief`, `social/qq-group-<gid>` for `qq_group:<gid>`).
   */
  async captureExplicitUserMemory(input: {
    readonly callerScope: CallerScope;
    readonly message: string;
    readonly sessionId?: string | null;
  }): Promise<MemoryEntry | null> {
    if (!this.policy.autoRememberExplicitIntent || !this.memoryStore) {
      return null;
    }
    const detected = detectExplicitMemoryIntent(input.message);
    if (!detected) {
      return null;
    }
    const groupId = parseQqGroupScope(input.callerScope);
    const namespace: MemoryNamespace =
      groupId !== null ? formatQqGroupNamespace(groupId) : "private/chief";

    try {
      const entry = await this.memoryStore.upsert({
        namespace,
        kind: detected.kind,
        title: detected.title,
        content: detected.content,
        sourceRef: input.sessionId ? `chief-explicit:${input.sessionId}` : "chief-explicit",
        importance: detected.importance,
        machineId: this.machineId,
      });

      if (input.sessionId) {
        const detail = this.getSessionDetail(input.sessionId);
        if (detail) {
          this.saveSessionDetail({
            ...detail,
            directRememberedCount: (detail.directRememberedCount ?? 0) + 1,
          });
        }
      }
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Resolves an active persistent session for `(scopeKey, callerScope)` if within
   * configured single-session thresholds; otherwise smoothly archives the old session
   * (distilling memory first) and opens a fresh active session.
   */
  async resolveOrReuseSession(input: ResolveChiefSessionInput): Promise<ResolveChiefSessionResult> {
    const nowMs = this.now();
    if (input.source !== "chief_dream") {
      this.lastActivityAt = nowMs;
    }
    const scopeKey = input.scopeKey.trim();
    const existingSummary = this.findActiveSummaryForScope(scopeKey, input.callerScope);

    if (existingSummary) {
      const existingDetail = this.getSessionDetail(existingSummary.id);
      if (existingDetail) {
        const rotateReason = this.checkRotationReason(
          existingDetail,
          nowMs,
          input.forceNew === true,
        );
        if (rotateReason === null) {
          const providerChanged =
            existingDetail.provider !== input.provider ||
            (input.model !== undefined && existingDetail.model !== input.model);
          if (providerChanged) {
            const updated: ChiefSessionDetail = {
              ...existingDetail,
              provider: input.provider,
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.secretaryName ? { secretaryName: input.secretaryName } : {}),
              providerSessionId: null,
            };
            this.saveSessionDetail(updated);
            return {
              session: updated,
              reused: true,
              rotatedFromSessionId: null,
              continuationSummary: null,
              providerChanged: true,
            };
          }
          return {
            session: existingDetail,
            reused: true,
            rotatedFromSessionId: null,
            continuationSummary: null,
            providerChanged: false,
          };
        }

        const archived = await this.archiveSession(existingDetail.id, rotateReason);
        const continuationSummary = archived?.summary ?? existingDetail.summary;
        const fresh = this.createSessionDetail({
          ...input,
          nowMs,
          summary: continuationSummary
            ? `接续上一会话归档摘要：${truncateSafe(continuationSummary, 260)}`
            : "",
        });
        return {
          session: fresh,
          reused: false,
          rotatedFromSessionId: existingDetail.id,
          continuationSummary,
          providerChanged: false,
        };
      }
    }

    const created = this.createSessionDetail({ ...input, nowMs });
    return {
      session: created,
      reused: false,
      rotatedFromSessionId: null,
      continuationSummary: null,
      providerChanged: false,
    };
  }

  /**
   * Appends a completed user/assistant turn pair to a session, updating token count,
   * byte size, provider session ID (for KV cache resume), and cache hit counters.
   */
  async recordTurnPair(input: RecordChiefTurnPairInput): Promise<ChiefSessionDetail | null> {
    const detail = this.getSessionDetail(input.sessionId);
    if (!detail) {
      return null;
    }
    const nowMs = this.now();
    this.lastActivityAt = nowMs;
    const userText = truncateSafe(input.userContent, MAX_TURN_CONTENT_CHARS);
    const assistantText = truncateSafe(input.assistantContent, MAX_TURN_CONTENT_CHARS);
    const userTokens = estimateTextTokens(userText);
    const assistantTokens =
      typeof input.explicitTokens === "number" &&
      Number.isFinite(input.explicitTokens) &&
      input.explicitTokens > 0
        ? Math.max(1, Math.round(input.explicitTokens - userTokens))
        : estimateTextTokens(assistantText);

    const userTurn: ChiefSessionTurn = {
      id: `turn-${nowMs}-${randomUUID().slice(0, 6)}`,
      role: "user",
      content: userText,
      timestamp: nowMs,
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      ...(input.senderName ? { senderName: input.senderName } : {}),
      estimatedTokens: userTokens,
      bytes: Buffer.byteLength(userText, "utf8"),
    };
    const assistantTurn: ChiefSessionTurn = {
      id: `turn-${nowMs}-${randomUUID().slice(0, 6)}`,
      role: "assistant",
      content: assistantText,
      timestamp: nowMs + 1,
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      ...(input.cacheReused === true ? { cacheReused: true } : {}),
      estimatedTokens: assistantTokens,
      bytes: Buffer.byteLength(assistantText, "utf8"),
    };

    const nextTurns = [...detail.turns, userTurn, assistantTurn];
    if (nextTurns.length > MAX_STORED_TURNS_HARD_CAP) {
      nextTurns.splice(0, nextTurns.length - MAX_STORED_TURNS_HARD_CAP);
    }

    const nextTitle =
      detail.turnCount === 0 && input.titleHint
        ? deriveTitleFromText(input.titleHint, detail.title)
        : detail.turnCount === 0 &&
            (detail.title === "主秘书会话" ||
              detail.title === "QQ 私聊主秘书" ||
              detail.title.startsWith("QQ 群 "))
          ? deriveTitleFromText(userText, detail.title)
          : detail.title;

    const nextProviderSessionId =
      input.providerSessionId !== undefined
        ? input.providerSessionId
        : (detail.providerSessionId ?? null);

    const turnDeltaTokens = userTokens + assistantTokens;
    const updated: ChiefSessionDetail = {
      ...detail,
      title: nextTitle,
      provider: input.provider,
      ...(input.model !== undefined ? { model: input.model } : {}),
      providerSessionId: nextProviderSessionId,
      turnCount: detail.turnCount + 1,
      cacheReuseCount: detail.cacheReuseCount + (input.cacheReused === true ? 1 : 0),
      estimatedTokens: detail.estimatedTokens + turnDeltaTokens,
      lastActiveAt: nowMs,
      turns: nextTurns,
      summary: buildCompactSessionSummary({
        title: nextTitle,
        turns: nextTurns,
        fallbackSummary: detail.summary,
      }),
      sizeBytes: 0,
    };
    updated.sizeBytes = estimateDetailBytes(updated);
    this.saveSessionDetail(updated);

    // Enforce local disk safety cap immediately if crossed (never purge archives based on token totals).
    const quotaBytes = this.policy.maxTotalStorageMb * 1024 * 1024;
    if (this.computeTotalBytes() > quotaBytes) {
      void this.runMaintenanceSweep().catch(() => {
        // Non-fatal background disk guardrail enforcement
      });
    }

    return updated;
  }

  /**
   * Records or updates a traceable session for automated secretary workflows
   * (Obsidian memory import, Overnight Factory runs, Dispatch Hub envelopes, Dream cycles).
   */
  upsertTraceSession(input: UpsertTraceSessionInput): ChiefSessionDetail {
    const nowMs = this.now();
    if (input.source !== "chief_dream") {
      this.lastActivityAt = nowMs;
    }
    const callerScope: CallerScope = input.callerScope ?? "owner_chief";
    const existing = this.findLatestSummaryByScopeOrExternalRef(
      input.scopeKey,
      input.externalRefId ?? undefined,
      callerScope,
    );
    const existingDetail = existing ? this.getSessionDetail(existing.id) : null;

    const toTurns = (rawList: UpsertTraceSessionInput["turns"]): ChiefSessionTurn[] =>
      (rawList ?? []).map((item, idx) => {
        const content = truncateSafe(item.content, MAX_TURN_CONTENT_CHARS);
        return {
          id: `trace-${nowMs}-${idx}-${randomUUID().slice(0, 6)}`,
          role: item.role,
          content,
          timestamp: item.timestamp ?? nowMs + idx,
          provider: input.provider,
          ...(input.model ? { model: input.model } : {}),
          ...(item.senderName ? { senderName: item.senderName } : {}),
          ...(item.cacheReused === true ? { cacheReused: true } : {}),
          estimatedTokens:
            typeof item.estimatedTokens === "number" &&
            Number.isFinite(item.estimatedTokens) &&
            item.estimatedTokens > 0
              ? Math.round(item.estimatedTokens)
              : estimateTextTokens(content),
          bytes: Buffer.byteLength(content, "utf8"),
        };
      });

    let turns: ChiefSessionTurn[];
    if (input.turns !== undefined) {
      turns = toTurns(input.turns);
    } else if (existingDetail) {
      turns = [...existingDetail.turns, ...toTurns(input.appendTurns)];
    } else {
      turns = toTurns(input.appendTurns);
    }
    if (turns.length > MAX_STORED_TURNS_HARD_CAP) {
      turns.splice(0, turns.length - MAX_STORED_TURNS_HARD_CAP);
    }

    const cacheReuseHitsAdded = (input.appendTurns ?? input.turns ?? []).filter(
      (t) => t.cacheReused === true,
    ).length;

    const nextStatus: ChiefSessionStatus = input.status ?? existingDetail?.status ?? "active";
    const nextArchivedAt = nextStatus === "archived" ? (existingDetail?.archivedAt ?? nowMs) : null;

    const detail: ChiefSessionDetail = {
      id: existingDetail?.id ?? `csess-${nowMs}-${randomUUID().slice(0, 8)}`,
      scopeKey: input.scopeKey.trim(),
      callerScope,
      source: input.source,
      routingMode: input.routingMode ?? existingDetail?.routingMode ?? "isolated_session",
      status: nextStatus,
      title: truncateSafe(input.title || existingDetail?.title || "主秘书任务会话", 80),
      summary:
        input.summary !== undefined
          ? truncateSafe(input.summary, 360)
          : buildCompactSessionSummary({
              title: input.title,
              turns,
              fallbackSummary: existingDetail?.summary,
            }),
      secretaryName:
        input.secretaryName?.trim() ||
        existingDetail?.secretaryName ||
        DEFAULT_CHIEF_SECRETARY_NAME,
      provider: input.provider || existingDetail?.provider || "unknown",
      ...(input.model !== undefined
        ? { model: input.model }
        : existingDetail?.model !== undefined
          ? { model: existingDetail.model }
          : {}),
      providerSessionId:
        input.providerSessionId !== undefined
          ? input.providerSessionId
          : (existingDetail?.providerSessionId ?? null),
      externalRefId:
        input.externalRefId !== undefined
          ? input.externalRefId
          : (existingDetail?.externalRefId ?? null),
      groupId: input.groupId !== undefined ? input.groupId : (existingDetail?.groupId ?? null),
      workspacePath:
        input.workspacePath !== undefined
          ? input.workspacePath
          : (existingDetail?.workspacePath ?? null),
      turnCount: Math.max(
        existingDetail?.turnCount ?? 0,
        Math.ceil(turns.filter((t) => t.role !== "system").length / 2) || turns.length,
      ),
      cacheReuseCount:
        (existingDetail?.cacheReuseCount ?? 0) +
        (input.turns !== undefined ? 0 : cacheReuseHitsAdded),
      estimatedTokens: Math.max(existingDetail?.estimatedTokens ?? 0, sumTurnsTokens(turns)),
      sizeBytes: 0,
      createdAt: existingDetail?.createdAt ?? nowMs,
      lastActiveAt: nowMs,
      archivedAt: nextArchivedAt,
      archiveReason:
        nextStatus === "archived"
          ? (input.archiveReason ?? existingDetail?.archiveReason ?? "completed")
          : null,
      memoryDistilledEntryId: existingDetail?.memoryDistilledEntryId ?? null,
      directRememberedCount: existingDetail?.directRememberedCount ?? 0,
      turns,
    };
    detail.sizeBytes = estimateDetailBytes(detail);
    this.saveSessionDetail(detail);
    return detail;
  }

  async archiveSession(
    sessionId: string,
    reason: ChiefSessionArchiveReason = "manual",
  ): Promise<ChiefSessionSummary | null> {
    const detail = this.getSessionDetail(sessionId);
    if (!detail) {
      return null;
    }
    const nowMs = this.now();
    let memoryDistilledEntryId = detail.memoryDistilledEntryId ?? null;

    if (
      this.policy.distillMemoryOnArchive &&
      this.memoryStore &&
      !memoryDistilledEntryId &&
      detail.source !== "chief_dream" &&
      detail.turns.length >= 2
    ) {
      memoryDistilledEntryId = await this.distillSessionMemorySafe(detail);
    }

    const updated: ChiefSessionDetail = {
      ...detail,
      status: "archived",
      archivedAt: detail.archivedAt ?? nowMs,
      archiveReason: reason,
      providerSessionId: null,
      memoryDistilledEntryId,
    };
    this.saveSessionDetail(updated);
    return stripSummaryFromDetail(updated);
  }

  activateSession(sessionId: string): ChiefSessionSummary | null {
    const detail = this.getSessionDetail(sessionId);
    if (!detail) {
      return null;
    }
    const nowMs = this.now();
    for (const candidate of this.summaries.values()) {
      if (
        candidate.id !== detail.id &&
        candidate.status === "active" &&
        candidate.scopeKey === detail.scopeKey &&
        candidate.callerScope === detail.callerScope
      ) {
        const other = this.getSessionDetail(candidate.id);
        if (other) {
          this.saveSessionDetail({
            ...other,
            status: "archived",
            archivedAt: nowMs,
            archiveReason: "manual",
          });
        }
      }
    }
    const updated: ChiefSessionDetail = {
      ...detail,
      status: "active",
      archivedAt: null,
      archiveReason: null,
      lastActiveAt: nowMs,
    };
    this.saveSessionDetail(updated);
    return stripSummaryFromDetail(updated);
  }

  async deleteSession(
    sessionId: string,
  ): Promise<{ deleted: boolean; freedTokens: number; freedBytes: number }> {
    const trimmed = sessionId.trim();
    if (!SAFE_SESSION_ID_RE.test(trimmed)) {
      return { deleted: false, freedTokens: 0, freedBytes: 0 };
    }
    const summary = this.summaries.get(trimmed);
    if (!summary) {
      return { deleted: false, freedTokens: 0, freedBytes: 0 };
    }
    const filePath = this.resolveSessionFilePath(trimmed);
    let freedBytes = summary.sizeBytes;
    const freedTokens = summary.estimatedTokens;
    if (filePath && existsSync(filePath)) {
      try {
        freedBytes = Math.max(freedBytes, statSync(filePath).size);
        rmSync(filePath, { force: true });
      } catch {
        // Best-effort unlink
      }
    }
    this.summaries.delete(trimmed);
    this.persistIndexToDisk();

    if (summary.externalRefId && this.onExternalRefDeleted) {
      try {
        await this.onExternalRefDeleted(summary.source, summary.externalRefId);
      } catch {
        // External cleanup is best-effort
      }
    }
    return { deleted: true, freedTokens, freedBytes };
  }

  async deleteSessions(options: {
    readonly ids?: readonly string[];
    readonly scope?: "archived" | "all" | "by_source";
    readonly source?: ChiefSessionSource;
  }): Promise<{
    deletedCount: number;
    freedTokens: number;
    freedBytes: number;
    deletedIds: string[];
  }> {
    const targets = new Set<string>();
    if (Array.isArray(options.ids)) {
      for (const id of options.ids) {
        if (typeof id === "string" && this.summaries.has(id.trim())) {
          targets.add(id.trim());
        }
      }
    }
    if (options.scope === "archived") {
      for (const s of this.summaries.values()) {
        if (s.status === "archived") targets.add(s.id);
      }
    } else if (options.scope === "all") {
      for (const s of this.summaries.values()) {
        targets.add(s.id);
      }
    } else if (options.scope === "by_source" && options.source) {
      for (const s of this.summaries.values()) {
        if (s.source === options.source) targets.add(s.id);
      }
    }

    let freedTokens = 0;
    let freedBytes = 0;
    const deletedIds: string[] = [];
    for (const id of targets) {
      const res = await this.deleteSession(id);
      if (res.deleted) {
        freedTokens += res.freedTokens;
        freedBytes += res.freedBytes;
        deletedIds.push(id);
      }
    }
    return {
      deletedCount: deletedIds.length,
      freedTokens,
      freedBytes,
      deletedIds,
    };
  }

  listSessions(filter?: {
    readonly status?: "all" | ChiefSessionStatus;
    readonly source?: "all" | ChiefSessionSource;
    readonly routingMode?: "all" | ChiefSessionRoutingMode;
    readonly query?: string;
    readonly limit?: number;
  }): ChiefSessionListResponse {
    const statusFilter = filter?.status ?? "all";
    const sourceFilter = filter?.source ?? "all";
    const routingModeFilter = filter?.routingMode ?? "all";
    const q = filter?.query?.trim().toLowerCase() ?? "";
    const limit = clampInt(filter?.limit, 1, 500, 200);

    const all = [...this.summaries.values()].sort((a, b) => {
      if (a.status !== b.status) {
        return a.status === "active" ? -1 : 1;
      }
      return b.lastActiveAt - a.lastActiveAt;
    });

    const filtered = all.filter((item) => {
      const effectiveRouting: ChiefSessionRoutingMode = item.routingMode ?? "isolated_session";
      if (routingModeFilter !== "all" && effectiveRouting !== routingModeFilter) return false;
      if (statusFilter !== "all" && item.status !== statusFilter) return false;
      if (sourceFilter !== "all" && item.source !== sourceFilter) return false;
      if (q.length > 0) {
        const hay = [
          item.title,
          item.summary,
          item.provider,
          item.model ?? "",
          item.scopeKey,
          item.groupId ?? "",
          item.workspacePath ?? "",
          item.externalRefId ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return {
      ok: true,
      sessions: filtered.slice(0, limit).map((item) => ({ ...item })),
      storage: this.getStorageSummary(),
      policy: this.getPolicy(),
    };
  }

  getSessionDetail(sessionId: string): ChiefSessionDetail | null {
    const trimmed = sessionId.trim();
    if (!SAFE_SESSION_ID_RE.test(trimmed)) {
      return null;
    }
    const filePath = this.resolveSessionFilePath(trimmed);
    if (!filePath || !existsSync(filePath)) {
      const summary = this.summaries.get(trimmed);
      return summary ? { ...summary, turns: [] } : null;
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (!isPlainRecord(parsed) || typeof parsed["id"] !== "string") {
        return null;
      }
      const turnsRaw = Array.isArray(parsed["turns"]) ? parsed["turns"] : [];
      const turns: ChiefSessionTurn[] = [];
      for (const item of turnsRaw) {
        if (!isPlainRecord(item) || typeof item["content"] !== "string") continue;
        const role =
          item["role"] === "user" || item["role"] === "assistant" || item["role"] === "system"
            ? item["role"]
            : "system";
        turns.push({
          id: typeof item["id"] === "string" ? item["id"] : `t-${turns.length}`,
          role,
          content: item["content"],
          timestamp:
            typeof item["timestamp"] === "number" && Number.isFinite(item["timestamp"])
              ? item["timestamp"]
              : Date.now(),
          ...(typeof item["provider"] === "string" ? { provider: item["provider"] } : {}),
          ...(typeof item["model"] === "string" ? { model: item["model"] } : {}),
          ...(typeof item["senderName"] === "string" ? { senderName: item["senderName"] } : {}),
          ...(item["cacheReused"] === true ? { cacheReused: true } : {}),
          estimatedTokens:
            typeof item["estimatedTokens"] === "number" && Number.isFinite(item["estimatedTokens"])
              ? item["estimatedTokens"]
              : estimateTextTokens(item["content"]),
          bytes:
            typeof item["bytes"] === "number" && Number.isFinite(item["bytes"])
              ? item["bytes"]
              : Buffer.byteLength(item["content"], "utf8"),
        });
      }
      const summary = this.summaries.get(trimmed);
      const base = summary ?? (parsed as unknown as ChiefSessionSummary);
      return {
        ...base,
        turns,
      };
    } catch {
      return null;
    }
  }

  getStorageSummary(): ChiefSessionStorageSummary {
    let activeTokens = 0;
    let archivedTokens = 0;
    let activeBytes = 0;
    let archivedBytes = 0;
    let activeCount = 0;
    let archivedCount = 0;
    let chiefMainRoutedCount = 0;
    let chiefMainRoutedBytes = 0;
    let totalTurns = 0;
    let totalCacheReuseHits = 0;

    for (const s of this.summaries.values()) {
      // Main Chief Thread conversations and unified queue entries routed into the Chief Main Thread
      // are managed by the desktop Chief workspace and are strictly excluded from isolated pool metrics.
      if (s.routingMode === "chief_main_thread") {
        chiefMainRoutedCount += 1;
        chiefMainRoutedBytes += s.sizeBytes;
        continue;
      }
      totalTurns += s.turnCount;
      totalCacheReuseHits += s.cacheReuseCount;
      if (s.status === "active") {
        activeCount += 1;
        activeTokens += s.estimatedTokens;
        activeBytes += s.sizeBytes;
      } else {
        archivedCount += 1;
        archivedTokens += s.estimatedTokens;
        archivedBytes += s.sizeBytes;
      }
    }

    const totalTokens = activeTokens + archivedTokens;
    const totalBytes = activeBytes + archivedBytes;
    const quotaBytes = this.policy.maxTotalStorageMb * 1024 * 1024;
    const usagePercent =
      quotaBytes > 0 ? Math.min(100, Math.round((totalBytes / quotaBytes) * 1000) / 10) : 0;
    const archiveCountCap = this.policy.maxArchivedSessions;
    const archiveCountPercent =
      archiveCountCap > 0
        ? Math.min(100, Math.round((archivedCount / archiveCountCap) * 1000) / 10)
        : 0;

    return {
      totalTokens,
      activeTokens,
      archivedTokens,
      singleSessionTokenLimit: this.policy.maxSessionTokens,
      totalBytes,
      activeBytes,
      archivedBytes,
      quotaBytes,
      usagePercent,
      archiveCountCap,
      archiveCountPercent,
      archiveRetentionDays: this.policy.archiveRetentionDays,
      activeCount,
      archivedCount,
      totalSessions: activeCount + archivedCount,
      chiefMainRoutedCount,
      chiefMainRoutedBytes,
      totalTurns,
      totalCacheReuseHits,
      lastSweepAt: this.lastSweepAt,
      lastSweepResult: this.lastSweepResult ? { ...this.lastSweepResult } : null,
    };
  }

  /**
   * Executes a full lifecycle maintenance sweep:
   * 1. Auto-archives active sessions exceeding single-session thresholds (`maxSessionTokens` 100M–1000M,
   *    `maxSessionTurns`, `maxSessionBytes`, or `idleArchiveHours`), distilling natural memories first.
   * 2. Purges archived sessions exceeding `archiveRetentionDays`.
   * 3. Enforces archive count cap (`maxArchivedSessions`) and local disk quota (`maxTotalStorageMb`)
   *    — archive retention is measured by age / count / local disk footprint, NEVER cumulative token sum.
   */
  async runMaintenanceSweep(): Promise<ChiefSessionSweepResult> {
    const nowMs = this.now();
    let archivedCount = 0;
    let purgedCount = 0;
    let freedTokens = 0;
    let freedBytes = 0;
    let memoryNotesDistilled = 0;

    // 1. Rotate idle / over-token / oversized active isolated sessions to archived
    for (const summary of [...this.summaries.values()]) {
      if (summary.status !== "active") continue;
      if (summary.routingMode === "chief_main_thread") continue;
      const reason = this.checkRotationReason(summary, nowMs, false);
      if (reason !== null) {
        const beforeDistilled = summary.memoryDistilledEntryId ?? null;
        const archived = await this.archiveSession(summary.id, reason);
        if (archived) {
          archivedCount += 1;
          if (!beforeDistilled && archived.memoryDistilledEntryId) {
            memoryNotesDistilled += 1;
          }
        }
      }
    }

    // 2. Purge expired archives (> archiveRetentionDays)
    const archiveRetentionMs = this.policy.archiveRetentionDays * 24 * 3_600_000;
    for (const summary of [...this.summaries.values()]) {
      if (summary.status !== "archived") continue;
      const refTime = summary.archivedAt ?? summary.lastActiveAt;
      if (nowMs - refTime >= archiveRetentionMs) {
        const res = await this.deleteSession(summary.id);
        if (res.deleted) {
          purgedCount += 1;
          freedTokens += res.freedTokens;
          freedBytes += res.freedBytes;
        }
      }
    }

    // 3. Enforce maxArchivedSessions and maxTotalStorageMb (oldest archived isolated sessions first)
    const quotaBytes = this.policy.maxTotalStorageMb * 1024 * 1024;
    const archivedSorted = [...this.summaries.values()]
      .filter((s) => s.status === "archived" && s.routingMode !== "chief_main_thread")
      .sort((a, b) => (a.archivedAt ?? a.lastActiveAt) - (b.archivedAt ?? b.lastActiveAt));

    let currentArchivedCount = archivedSorted.length;
    let currentTotalBytes = this.computeTotalBytes();

    for (const candidate of archivedSorted) {
      if (
        currentArchivedCount <= this.policy.maxArchivedSessions &&
        currentTotalBytes <= quotaBytes
      ) {
        break;
      }
      const res = await this.deleteSession(candidate.id);
      if (res.deleted) {
        purgedCount += 1;
        freedTokens += res.freedTokens;
        freedBytes += res.freedBytes;
        currentArchivedCount -= 1;
        currentTotalBytes = Math.max(0, currentTotalBytes - res.freedBytes);
      }
    }

    // 4. Extreme local disk pressure: if active sessions alone exceed local disk quota, archive & prune oldest idle active sessions
    if (this.computeTotalBytes() > quotaBytes) {
      const activeOldest = [...this.summaries.values()]
        .filter((s) => s.status === "active" && nowMs - s.lastActiveAt > RECENT_ACTIVE_GRACE_MS)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

      for (const candidate of activeOldest) {
        if (this.computeTotalBytes() <= quotaBytes) {
          break;
        }
        const beforeDistilled = candidate.memoryDistilledEntryId ?? null;
        const archived = await this.archiveSession(candidate.id, "quota_pressure");
        if (archived) {
          archivedCount += 1;
          if (!beforeDistilled && archived.memoryDistilledEntryId) {
            memoryNotesDistilled += 1;
          }
        }
        const res = await this.deleteSession(candidate.id);
        if (res.deleted) {
          purgedCount += 1;
          freedTokens += res.freedTokens;
          freedBytes += res.freedBytes;
        }
      }
    }

    const result: ChiefSessionSweepResult = {
      ranAt: nowMs,
      archivedCount,
      purgedCount,
      freedTokens,
      freedBytes,
      memoryNotesDistilled,
      totalTokensAfter: this.computeTotalTokens(),
      totalBytesAfter: this.computeTotalBytes(),
    };
    this.lastSweepAt = nowMs;
    this.lastSweepResult = result;
    this.persistIndexToDisk();
    return result;
  }

  private checkRotationReason(
    session: Pick<
      ChiefSessionSummary,
      "estimatedTokens" | "turnCount" | "sizeBytes" | "lastActiveAt"
    >,
    nowMs: number,
    forceNew: boolean,
  ): ChiefSessionArchiveReason | null {
    if (forceNew) return "manual";
    if (session.estimatedTokens >= this.policy.maxSessionTokens) return "token_limit";
    if (session.turnCount >= this.policy.maxSessionTurns) return "turn_limit";
    if (session.sizeBytes >= this.policy.maxSessionBytes) return "size_limit";
    const idleMs = this.policy.idleArchiveHours * 3_600_000;
    if (session.turnCount > 0 && nowMs - session.lastActiveAt >= idleMs) {
      return "idle_timeout";
    }
    return null;
  }

  private createSessionDetail(
    input: ResolveChiefSessionInput & { readonly nowMs: number; readonly summary?: string },
  ): ChiefSessionDetail {
    const id = `csess-${input.nowMs}-${randomUUID().slice(0, 8)}`;
    const defaultTitle =
      input.titleHint?.trim() ||
      (input.source === "qq_private"
        ? "QQ 私聊主秘书"
        : input.source === "qq_group"
          ? `QQ 群 ${input.groupId ?? ""} 会话`.trim()
          : input.source === "obsidian_import"
            ? "Obsidian 记忆整理"
            : input.source === "overnight_factory"
              ? "夜间工场任务"
              : input.source === "dispatch_task"
                ? "派发任务会话"
                : input.source === "chief_dream"
                  ? "主秘书做梦整理"
                  : "主秘书会话");

    const detail: ChiefSessionDetail = {
      id,
      scopeKey: input.scopeKey.trim(),
      callerScope: input.callerScope,
      source: input.source,
      routingMode: input.routingMode ?? "isolated_session",
      status: "active",
      title: truncateSafe(defaultTitle, 80),
      summary: input.summary ?? "",
      secretaryName: input.secretaryName?.trim() || DEFAULT_CHIEF_SECRETARY_NAME,
      provider: input.provider,
      ...(input.model !== undefined ? { model: input.model } : {}),
      providerSessionId: null,
      externalRefId: input.externalRefId ?? null,
      groupId: input.groupId ?? null,
      workspacePath: input.workspacePath ?? null,
      turnCount: 0,
      cacheReuseCount: 0,
      estimatedTokens: 0,
      sizeBytes: 512,
      createdAt: input.nowMs,
      lastActiveAt: input.nowMs,
      archivedAt: null,
      archiveReason: null,
      memoryDistilledEntryId: null,
      directRememberedCount: 0,
      turns: [],
    };
    this.saveSessionDetail(detail);
    return detail;
  }

  private findActiveSummaryForScope(
    scopeKey: string,
    callerScope: CallerScope,
  ): ChiefSessionSummary | null {
    let best: ChiefSessionSummary | null = null;
    for (const s of this.summaries.values()) {
      if (s.status !== "active") continue;
      if (s.scopeKey !== scopeKey || s.callerScope !== callerScope) continue;
      if (!best || s.lastActiveAt > best.lastActiveAt) {
        best = s;
      }
    }
    return best;
  }

  private findLatestSummaryByScopeOrExternalRef(
    scopeKey: string,
    externalRefId: string | undefined,
    callerScope: CallerScope,
  ): ChiefSessionSummary | null {
    let best: ChiefSessionSummary | null = null;
    for (const s of this.summaries.values()) {
      if (s.callerScope !== callerScope) continue;
      const matchesExternal =
        externalRefId !== undefined &&
        externalRefId.length > 0 &&
        s.externalRefId === externalRefId;
      const matchesScope = s.scopeKey === scopeKey;
      if (!matchesExternal && !matchesScope) continue;
      if (!best || s.lastActiveAt > best.lastActiveAt) {
        best = s;
      }
    }
    return best;
  }

  /**
   * Distills natural, denoised memory content from a session before archiving — prioritizing
   * user-emphasized intents/preferences and strictly avoiding rigid boilerplate scaffolding.
   */
  private async distillSessionMemorySafe(detail: ChiefSessionDetail): Promise<string | null> {
    if (!this.memoryStore) return null;
    try {
      const groupId = parseQqGroupScope(detail.callerScope);
      // Physical 3-domain memory isolation: qq_group:<gid> sessions NEVER write to private/chief.
      const namespace: MemoryNamespace =
        groupId !== null ? formatQqGroupNamespace(groupId) : "private/chief";

      const highlightedPoints: string[] = [];
      const fallbackExcerpts: string[] = [];
      let detectedPreference = false;

      for (const turn of detail.turns.slice(-12)) {
        if (turn.role === "user") {
          const intent = detectExplicitMemoryIntent(turn.content);
          if (intent) {
            if (intent.kind === "preference") detectedPreference = true;
            highlightedPoints.push(intent.content);
            continue;
          }
          const compact = truncateSafe(turn.content.replace(/\s+/g, " "), 200);
          if (compact.length >= 6) {
            fallbackExcerpts.push(compact);
          }
        } else if (turn.role === "assistant") {
          const compact = truncateSafe(turn.content.replace(/\s+/g, " "), 220);
          if (compact.length >= 12) {
            fallbackExcerpts.push(compact);
          }
        }
      }

      const naturalBody =
        highlightedPoints.length > 0
          ? highlightedPoints.join("\n")
          : fallbackExcerpts.slice(-4).join("\n");

      const rawTitle = truncateSafe(detail.title, 56);
      const denoised = denoiseMemoryText(rawTitle, naturalBody);
      if (denoised.shouldRemove || denoised.cleanedContent.trim().length < 4) {
        return null;
      }

      const kind =
        groupId !== null
          ? "episodic"
          : detectedPreference
            ? "preference"
            : highlightedPoints.length > 0
              ? "fact"
              : "handoff_note";

      const entry = await this.memoryStore.upsert({
        namespace,
        kind,
        title: denoised.cleanedTitle || rawTitle,
        content: denoised.cleanedContent,
        sourceRef: `chief-session:${detail.id}`,
        importance: highlightedPoints.length > 0 ? 0.85 : 0.6,
        machineId: this.machineId,
      });
      return entry.id;
    } catch {
      return null;
    }
  }

  private computeTotalTokens(): number {
    let total = 0;
    for (const s of this.summaries.values()) {
      if (s.routingMode === "chief_main_thread") continue;
      total += s.estimatedTokens;
    }
    return total;
  }

  private computeTotalBytes(): number {
    let total = 0;
    for (const s of this.summaries.values()) {
      if (s.routingMode === "chief_main_thread") continue;
      total += s.sizeBytes;
    }
    return total;
  }

  private resolveSessionFilePath(sessionId: string): string | null {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      return null;
    }
    const candidate = resolve(this.sessionsDir, `${sessionId}.json`);
    return isPathInsideDir(candidate, this.sessionsDir) ? candidate : null;
  }

  private saveSessionDetail(detail: ChiefSessionDetail): void {
    const filePath = this.resolveSessionFilePath(detail.id);
    if (!filePath) return;
    writeJsonAtomic(filePath, detail);
    try {
      const actualSize = statSync(filePath).size;
      if (actualSize > 0) {
        detail.sizeBytes = actualSize;
      }
    } catch {
      // Keep estimated size if stat fails
    }
    this.summaries.set(detail.id, stripSummaryFromDetail(detail));
    this.persistIndexToDisk();
  }

  private loadPolicyFromDisk(): ChiefSessionPolicy {
    if (!existsSync(this.policyPath)) {
      return {
        ...DEFAULT_CHIEF_SESSION_POLICY,
        dream: { ...DEFAULT_CHIEF_DREAM_POLICY },
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.policyPath, "utf8")) as unknown;
      return normalizeChiefSessionPolicy(parsed, DEFAULT_CHIEF_SESSION_POLICY);
    } catch {
      return {
        ...DEFAULT_CHIEF_SESSION_POLICY,
        dream: { ...DEFAULT_CHIEF_DREAM_POLICY },
      };
    }
  }

  private loadIndexFromDisk(): void {
    if (!existsSync(this.indexPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.indexPath, "utf8")) as unknown;
      if (!isPlainRecord(parsed)) return;
      if (typeof parsed["lastSweepAt"] === "number" && Number.isFinite(parsed["lastSweepAt"])) {
        this.lastSweepAt = parsed["lastSweepAt"];
      }
      if (
        typeof parsed["lastActivityAt"] === "number" &&
        Number.isFinite(parsed["lastActivityAt"])
      ) {
        this.lastActivityAt = parsed["lastActivityAt"];
      }
      if (isPlainRecord(parsed["lastSweepResult"])) {
        this.lastSweepResult = parsed["lastSweepResult"] as unknown as ChiefSessionSweepResult;
      }
      if (!Array.isArray(parsed["sessions"])) return;
      for (const item of parsed["sessions"]) {
        if (!isPlainRecord(item) || typeof item["id"] !== "string") continue;
        if (!SAFE_SESSION_ID_RE.test(item["id"])) continue;
        if (!isValidSessionSource(item["source"])) continue;
        const status: ChiefSessionStatus = item["status"] === "archived" ? "archived" : "active";
        const rawScopeKey = typeof item["scopeKey"] === "string" ? item["scopeKey"] : item["id"];
        const rawTitle = typeof item["title"] === "string" ? item["title"] : "主秘书会话";
        const rawSummary = typeof item["summary"] === "string" ? item["summary"] : "";
        const classified = normalizeChiefSessionClassification({
          source: item["source"],
          routingMode: isValidRoutingMode(item["routingMode"]) ? item["routingMode"] : undefined,
          scopeKey: rawScopeKey,
          title: rawTitle,
          summary: rawSummary,
        });
        const summary: ChiefSessionSummary = {
          id: item["id"],
          scopeKey: rawScopeKey,
          callerScope:
            typeof item["callerScope"] === "string" ? item["callerScope"] : "owner_chief",
          source: classified.source,
          routingMode: classified.routingMode,
          status,
          title: classified.title,
          summary: rawSummary,
          secretaryName:
            typeof item["secretaryName"] === "string"
              ? item["secretaryName"]
              : DEFAULT_CHIEF_SECRETARY_NAME,
          provider: typeof item["provider"] === "string" ? item["provider"] : "unknown",
          ...(typeof item["model"] === "string" && item["model"].length > 0
            ? { model: item["model"] }
            : {}),
          providerSessionId:
            typeof item["providerSessionId"] === "string" ? item["providerSessionId"] : null,
          externalRefId: typeof item["externalRefId"] === "string" ? item["externalRefId"] : null,
          groupId: typeof item["groupId"] === "string" ? item["groupId"] : null,
          workspacePath: typeof item["workspacePath"] === "string" ? item["workspacePath"] : null,
          turnCount:
            typeof item["turnCount"] === "number" && Number.isFinite(item["turnCount"])
              ? item["turnCount"]
              : 0,
          cacheReuseCount:
            typeof item["cacheReuseCount"] === "number" && Number.isFinite(item["cacheReuseCount"])
              ? item["cacheReuseCount"]
              : 0,
          estimatedTokens:
            typeof item["estimatedTokens"] === "number" && Number.isFinite(item["estimatedTokens"])
              ? item["estimatedTokens"]
              : 0,
          sizeBytes:
            typeof item["sizeBytes"] === "number" && Number.isFinite(item["sizeBytes"])
              ? item["sizeBytes"]
              : 512,
          createdAt:
            typeof item["createdAt"] === "number" && Number.isFinite(item["createdAt"])
              ? item["createdAt"]
              : this.now(),
          lastActiveAt:
            typeof item["lastActiveAt"] === "number" && Number.isFinite(item["lastActiveAt"])
              ? item["lastActiveAt"]
              : this.now(),
          archivedAt:
            typeof item["archivedAt"] === "number" && Number.isFinite(item["archivedAt"])
              ? item["archivedAt"]
              : null,
          archiveReason:
            typeof item["archiveReason"] === "string"
              ? (item["archiveReason"] as ChiefSessionArchiveReason)
              : null,
          memoryDistilledEntryId:
            typeof item["memoryDistilledEntryId"] === "string"
              ? item["memoryDistilledEntryId"]
              : null,
          directRememberedCount:
            typeof item["directRememberedCount"] === "number" &&
            Number.isFinite(item["directRememberedCount"])
              ? item["directRememberedCount"]
              : 0,
        };
        this.summaries.set(summary.id, summary);
      }
    } catch {
      // Start clean if index is corrupted
    }
  }

  private persistIndexToDisk(): void {
    const payload: PersistedSessionIndexFile = {
      schemaVersion: 1,
      updatedAt: this.now(),
      lastSweepAt: this.lastSweepAt,
      lastSweepResult: this.lastSweepResult,
      lastActivityAt: this.lastActivityAt,
      sessions: [...this.summaries.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt),
    };
    writeJsonAtomic(this.indexPath, payload);
  }
}
