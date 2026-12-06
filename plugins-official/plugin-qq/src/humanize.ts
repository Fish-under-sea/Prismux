export interface HumanizedReplyPlan {
  readonly silent: boolean;
  readonly text: string;
  readonly reactEmojiId?: string;
  readonly stickerId?: string;
  readonly shouldQuoteReply: boolean;
  readonly shouldPoke: boolean;
  readonly atUserId?: string;
}

const THINKING_BLOCK_RE = /<(?:thinking|thought)>[\s\S]*?<\/(?:thinking|thought)>/gi;
const SILENT_TOKEN_RE = /\[SILENT\]/gi;
const REPLY_TOKEN_RE = /\[REPLY\]/gi;
const POKE_TOKEN_RE = /\[POKE\]/gi;
const AT_TOKEN_RE = /\[AT:(\d{5,15}|all)\]/i;
const REACT_TOKEN_RE = /\[REACT:([a-zA-Z0-9_-]{1,32})\]/i;
const STICKER_TOKEN_RE = /\[STICKER:([a-zA-Z0-9_-]{1,64})\]/i;

/**
 * Strips LLM chain-of-thought XML tags, converts Markdown formatting into natural QQ prose,
 * and parses strictly whitelisted control tokens (`[SILENT]`, `[REACT:<id>]`, `[STICKER:<id>]`,
 * `[REPLY]`, `[POKE]`, `[AT:<qq|all>]`).
 */
export function humanizeReplyText(
  rawText: string,
  options?: { stripMarkdown?: boolean },
): HumanizedReplyPlan {
  const stripMd = options?.stripMarkdown !== false;
  let working = rawText.replace(THINKING_BLOCK_RE, "").trim();

  const silent = SILENT_TOKEN_RE.test(working);
  working = working.replace(SILENT_TOKEN_RE, "");

  const shouldQuoteReply = REPLY_TOKEN_RE.test(working);
  working = working.replace(REPLY_TOKEN_RE, "");

  const shouldPoke = POKE_TOKEN_RE.test(working);
  working = working.replace(POKE_TOKEN_RE, "");

  const atMatch = AT_TOKEN_RE.exec(working);
  const atUserId = atMatch?.[1]?.trim();
  working = working.replace(/\[AT:[^\]]*\]/gi, "");

  const reactMatch = REACT_TOKEN_RE.exec(working);
  const reactEmojiId = reactMatch?.[1]?.trim();
  working = working.replace(/\[REACT:[^\]]*\]/gi, "");

  const stickerMatch = STICKER_TOKEN_RE.exec(working);
  const stickerId = stickerMatch?.[1]?.trim();
  working = working.replace(/\[STICKER:[^\]]*\]/gi, "");

  if (stripMd) {
    // Protect URLs during markdown stripping.
    const urls: string[] = [];
    working = working.replace(/https?:\/\/[^\s)>"']+/g, (m) => {
      const idx = urls.length;
      urls.push(m);
      return `__PMX_URL_${idx}__`;
    });

    // Unwrap fenced code blocks while keeping short content readable.
    working = working.replace(/```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)```/g, (_m, body: string) =>
      body.trim(),
    );
    // Strip markdown links `[label](url)` -> `label (url)`
    working = working.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
    // Strip markdown headings & blockquotes
    working = working.replace(/^\s{0,3}#{1,6}\s+/gm, "");
    working = working.replace(/^\s*>\s?/gm, "");
    // Strip bold/italic/strikethrough/inline code backticks
    working = working.replace(/\*\*([^*]+)\*\*/g, "$1");
    working = working.replace(/__([^_]+)__/g, "$1");
    working = working.replace(/~~([^~]+)~~/g, "$1");
    working = working.replace(/`([^`]+)`/g, "$1");
    // Collapse markdown table separator lines
    working = working.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, "");
    working = working.replace(/^\s*\|(.+)\|\s*$/gm, (_m, row: string) =>
      row
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean)
        .join(" / "),
    );
    // Normalize list bullets to concise Chinese middle dot
    working = working.replace(/^\s*[-*]\s+/gm, "· ");

    working = working.replace(/__PMX_URL_(\d+)__/g, (_m, idxStr: string) => {
      return urls[Number(idxStr)] ?? "";
    });
  }

  working = working
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    silent: silent && working.length === 0 && !reactEmojiId && !stickerId && !shouldPoke,
    text: working,
    ...(reactEmojiId ? { reactEmojiId } : {}),
    ...(stickerId ? { stickerId } : {}),
    shouldQuoteReply,
    shouldPoke,
    ...(atUserId ? { atUserId } : {}),
  };
}

export interface GroupAtmosphereGuardConfig {
  /** Abort stale pending reply if >= N newer messages arrived in the same group during LLM generation. */
  staleCancelThreshold: number;
  /** Quiet hours window in local HH:MM format (group-only; never blocks Owner DM). */
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  /** Allow explicit `@` mentions to wake the bot even during quiet hours. */
  allowMentionDuringQuietHours: boolean;
  /** Known bot QQ accounts to prevent bot-to-bot ping-pong loops. */
  botQqBlacklist: string[];
}

export const DEFAULT_GROUP_ATMOSPHERE_CONFIG: GroupAtmosphereGuardConfig = {
  staleCancelThreshold: 3,
  quietHoursEnabled: true,
  quietStart: "01:00",
  quietEnd: "07:30",
  allowMentionDuringQuietHours: true,
  botQqBlacklist: [],
};

function parseHmToMinutes(hm: string, fallback: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return fallback;
  }
  return h * 60 + min;
}

export function isTimeInQuietWindow(now: Date, startHm: string, endHm: string): boolean {
  const start = parseHmToMinutes(startHm, 60);
  const end = parseHmToMinutes(endHm, 450);
  if (start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  // Wraps midnight (e.g., 01:00..07:30 or 23:00..07:00)
  return current >= start || current < end;
}

/**
 * Protects group chat quality with Stale-Cancel, Quiet Hours (group-only),
 * and Bot-to-Bot loop prevention.
 */
export class GroupAtmosphereGuard {
  private config: GroupAtmosphereGuardConfig;
  private readonly groupSeq = new Map<string, number>();

  constructor(config?: Partial<GroupAtmosphereGuardConfig>) {
    this.config = {
      ...DEFAULT_GROUP_ATMOSPHERE_CONFIG,
      ...config,
      botQqBlacklist: [
        ...(config?.botQqBlacklist ?? DEFAULT_GROUP_ATMOSPHERE_CONFIG.botQqBlacklist),
      ],
    };
  }

  getConfig(): GroupAtmosphereGuardConfig {
    return {
      ...this.config,
      botQqBlacklist: [...this.config.botQqBlacklist],
    };
  }

  updateConfig(patch: Partial<GroupAtmosphereGuardConfig>): void {
    this.config = {
      ...this.config,
      ...patch,
      staleCancelThreshold:
        patch.staleCancelThreshold !== undefined
          ? Math.max(1, Math.min(20, Math.floor(patch.staleCancelThreshold)))
          : this.config.staleCancelThreshold,
      botQqBlacklist:
        patch.botQqBlacklist !== undefined
          ? Array.from(new Set(patch.botQqBlacklist.map((id) => id.trim()).filter(Boolean)))
          : [...this.config.botQqBlacklist],
    };
  }

  isBlacklistedBot(userId: string, selfId?: string): boolean {
    const clean = userId.trim();
    if (!clean) return false;
    if (selfId && clean === selfId.trim()) return true;
    return this.config.botQqBlacklist.includes(clean);
  }

  recordGroupMessage(groupId: string): number {
    const next = (this.groupSeq.get(groupId) ?? 0) + 1;
    this.groupSeq.set(groupId, next);
    return next;
  }

  getGroupSequence(groupId: string): number {
    return this.groupSeq.get(groupId) ?? 0;
  }

  isReplyStale(groupId: string, capturedSeq: number): boolean {
    const current = this.groupSeq.get(groupId) ?? capturedSeq;
    return current - capturedSeq >= this.config.staleCancelThreshold;
  }

  shouldSuppressForQuietHours(mentionsBot: boolean, now = new Date()): boolean {
    if (!this.config.quietHoursEnabled) {
      return false;
    }
    if (mentionsBot && this.config.allowMentionDuringQuietHours) {
      return false;
    }
    return isTimeInQuietWindow(now, this.config.quietStart, this.config.quietEnd);
  }
}

export type RateLimitKind = "message" | "reaction" | "poke" | "sticker";

export interface AntiRiskRateLimits {
  readonly messagesPerMinute: number;
  readonly reactionsPerMinute: number;
  readonly pokesPerTwoMinutes: number;
  readonly stickersPerThreeMinutes: number;
  readonly consecutiveErrorThreshold: number;
  readonly circuitBreakerCooldownMs: number;
}

export const DEFAULT_ANTI_RISK_LIMITS: AntiRiskRateLimits = {
  messagesPerMinute: 4,
  reactionsPerMinute: 2,
  pokesPerTwoMinutes: 1,
  stickersPerThreeMinutes: 1,
  consecutiveErrorThreshold: 3,
  circuitBreakerCooldownMs: 30 * 60_000,
};

export interface CircuitBreakerStatus {
  open: boolean;
  consecutiveErrors: number;
  openedAt: number | null;
  resumeAt: number | null;
  lastError: string | null;
}

/**
 * Per-group sliding-window rate limiter + global OneBot risk circuit breaker.
 */
export class AntiRiskRateLimiter {
  private readonly limits: AntiRiskRateLimits;
  private readonly buckets = new Map<string, number[]>();
  private consecutiveErrors = 0;
  private breakerOpenedAt: number | null = null;
  private breakerResumeAt: number | null = null;
  private lastError: string | null = null;

  constructor(limits?: Partial<AntiRiskRateLimits>) {
    this.limits = { ...DEFAULT_ANTI_RISK_LIMITS, ...limits };
  }

  getCircuitBreakerStatus(now = Date.now()): CircuitBreakerStatus {
    const open = this.breakerResumeAt !== null && now < this.breakerResumeAt;
    if (!open && this.breakerResumeAt !== null) {
      // Automatically half-open / close after cooldown expires
      this.breakerOpenedAt = null;
      this.breakerResumeAt = null;
      this.consecutiveErrors = 0;
    }
    return {
      open,
      consecutiveErrors: this.consecutiveErrors,
      openedAt: this.breakerOpenedAt,
      resumeAt: this.breakerResumeAt,
      lastError: this.lastError,
    };
  }

  tryConsume(
    groupId: string,
    kind: RateLimitKind,
    now = Date.now(),
  ): { allowed: boolean; reason?: string } {
    const breaker = this.getCircuitBreakerStatus(now);
    if (breaker.open) {
      return {
        allowed: false,
        reason: `风控熔断器已触发，将于 ${new Date(breaker.resumeAt!).toLocaleTimeString()} 后自动恢复（可手动复位）。`,
      };
    }

    const { limit, windowMs } = this.getRule(kind);
    const key = `${groupId}:${kind}`;
    const cutoff = now - windowMs;
    const timestamps = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (timestamps.length >= limit) {
      this.buckets.set(key, timestamps);
      return {
        allowed: false,
        reason: `群 ${groupId} 触发 ${kind} 频控（${limit} 次 / ${Math.round(windowMs / 1000)}s）。`,
      };
    }
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return { allowed: true };
  }

  recordSendSuccess(): void {
    this.consecutiveErrors = 0;
    this.lastError = null;
  }

  /**
   * Records a OneBot risk / delivery error (excluding 1404 unsupported-action errors).
   * Returns `true` on the exact transition that opens the circuit breaker so the caller
   * can alert the owner once.
   */
  recordSendError(errorMessage: string, now = Date.now()): boolean {
    this.consecutiveErrors += 1;
    this.lastError = errorMessage;
    if (
      this.consecutiveErrors >= this.limits.consecutiveErrorThreshold &&
      (this.breakerResumeAt === null || now >= this.breakerResumeAt)
    ) {
      this.breakerOpenedAt = now;
      this.breakerResumeAt = now + this.limits.circuitBreakerCooldownMs;
      return true;
    }
    return false;
  }

  resetCircuitBreaker(): void {
    this.consecutiveErrors = 0;
    this.breakerOpenedAt = null;
    this.breakerResumeAt = null;
    this.lastError = null;
  }

  private getRule(kind: RateLimitKind): { limit: number; windowMs: number } {
    switch (kind) {
      case "message":
        return { limit: this.limits.messagesPerMinute, windowMs: 60_000 };
      case "reaction":
        return { limit: this.limits.reactionsPerMinute, windowMs: 60_000 };
      case "poke":
        return { limit: this.limits.pokesPerTwoMinutes, windowMs: 120_000 };
      case "sticker":
        return { limit: this.limits.stickersPerThreeMinutes, windowMs: 180_000 };
    }
  }
}
