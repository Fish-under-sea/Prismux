export type GroupTriggerMode = "at_only" | "at_and_keywords" | "at_keywords_and_chime";

export type GroupResponderFilterMode = "all" | "allowlist";

export const DEFAULT_NON_ALLOWED_GROUP_REPLIES: readonly string[] = [
  "略略略，才不想理你呢～",
  "哼，主人没把你写进小本本，本喵今天先装作没看见～",
  "呜哇，信号不好听不见听不见～（其实是不想理你啦）",
  "本喵今天只认名单里的人哦，你先排队去吧～",
  "唔……本喵正在摸鱼，暂时不想搭理你呢～",
];

const VALID_RESPONDER_QQ_RE = /^\d{5,15}$/;

export function normalizeResponderQqIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim();
    if (!VALID_RESPONDER_QQ_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

export function normalizeNonAllowedReplyTemplates(
  templates: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(templates)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of templates) {
    if (typeof raw !== "string") continue;
    const clean = raw.replace(/\s+/g, " ").trim().slice(0, 160);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
    if (normalized.length >= 20) break;
  }
  return normalized;
}

export function isSenderAllowedForGroupReply(
  userId: string,
  config: Pick<
    GroupPacingConfig,
    "responderFilterMode" | "includeOwnerInAllowedResponders" | "allowedResponderQqIds"
  >,
  ownerQqId?: string,
): boolean {
  if (config.responderFilterMode !== "allowlist") {
    return true;
  }
  const cleanSender = userId.trim();
  if (!cleanSender) return false;
  const includeOwner = config.includeOwnerInAllowedResponders !== false;
  const cleanOwner = ownerQqId?.trim() ?? "";
  if (includeOwner && VALID_RESPONDER_QQ_RE.test(cleanOwner) && cleanSender === cleanOwner) {
    return true;
  }
  const allowed = normalizeResponderQqIds(config.allowedResponderQqIds);
  return allowed.includes(cleanSender);
}

/** Returns any valid non-owner QQ IDs configured in the group responder allowlist. */
export function extractNonOwnerResponderQqIds(
  config: Pick<GroupPacingConfig, "allowedResponderQqIds">,
  ownerQqId?: string,
): string[] {
  const cleanOwner = ownerQqId?.trim() ?? "";
  return normalizeResponderQqIds(config.allowedResponderQqIds).filter(
    (id) => !cleanOwner || id !== cleanOwner,
  );
}

/**
 * True ONLY when the group responder filter strictly permits the configured owner alone
 * (`responderFilterMode === "allowlist"`, owner included, and zero non-owner QQs configured).
 * Used as the host-verified single-owner gate allowing personal subscriptions without waiver.
 */
export function isStrictlyOwnerOnlyGroupPacing(
  config: Pick<
    GroupPacingConfig,
    "responderFilterMode" | "includeOwnerInAllowedResponders" | "allowedResponderQqIds"
  >,
  ownerQqId?: string,
): boolean {
  if (config.responderFilterMode !== "allowlist") {
    return false;
  }
  if (config.includeOwnerInAllowedResponders === false) {
    return false;
  }
  return extractNonOwnerResponderQqIds(config, ownerQqId).length === 0;
}

export function pickPlayfulNonAllowedReply(
  config: Pick<GroupPacingConfig, "nonAllowedReplyTemplates">,
  randomFn: () => number = Math.random,
): string {
  const custom = normalizeNonAllowedReplyTemplates(config.nonAllowedReplyTemplates);
  const pool = custom.length > 0 ? custom : DEFAULT_NON_ALLOWED_GROUP_REPLIES;
  const roll = randomFn();
  const clamped = Number.isFinite(roll) ? Math.max(0, Math.min(0.999999, roll)) : 0;
  const idx = Math.floor(clamped * pool.length);
  return pool[idx] ?? DEFAULT_NON_ALLOWED_GROUP_REPLIES[0]!;
}

export type AnthropomorphismPresetId =
  | "restrained_secretary"
  | "group_buddy"
  | "immersive_companion";

export interface AnthropomorphismPresetSpec {
  readonly id: AnthropomorphismPresetId;
  readonly label: string;
  readonly description: string;
  readonly triggerMode: GroupTriggerMode;
  readonly cooldownMs: number;
  readonly randomChimeProbability: number;
  readonly stickerReplyProbability: number;
  readonly enableTypingIndicator: boolean;
  readonly enableMarkRead: boolean;
  readonly enableEmojiReaction: boolean;
  readonly enableStickerReply: boolean;
  readonly enablePokeReply: boolean;
  readonly enableMarkdownClean: boolean;
  readonly enableMultiSegment: boolean;
  readonly quietHoursEnabled: boolean;
  readonly staleCancelThreshold: number;
}

export const ANTHROPOMORPHISM_PRESETS: Readonly<
  Record<AnthropomorphismPresetId, AnthropomorphismPresetSpec>
> = {
  restrained_secretary: {
    id: "restrained_secretary",
    label: "克制秘书",
    description:
      "默认推荐：仅 @ 触发、零随机插话、清晰短句去 Markdown、开启夜间静音与频控保护，稳妥且自然。",
    triggerMode: "at_only",
    cooldownMs: 25_000,
    randomChimeProbability: 0,
    stickerReplyProbability: 0.45,
    enableTypingIndicator: true,
    enableMarkRead: true,
    enableEmojiReaction: false,
    enableStickerReply: false,
    enablePokeReply: false,
    enableMarkdownClean: true,
    enableMultiSegment: true,
    quietHoursEnabled: true,
    staleCancelThreshold: 3,
  },
  group_buddy: {
    id: "group_buddy",
    label: "群友搭子",
    description:
      "温和活跃：支持 @ + 自定义关键词、偶尔贴表情回应与表情包互动，保持反刷屏冷却与防注入隔离。",
    triggerMode: "at_and_keywords",
    cooldownMs: 18_000,
    randomChimeProbability: 0.04,
    stickerReplyProbability: 0.55,
    enableTypingIndicator: true,
    enableMarkRead: true,
    enableEmojiReaction: true,
    enableStickerReply: true,
    enablePokeReply: true,
    enableMarkdownClean: true,
    enableMultiSegment: true,
    quietHoursEnabled: true,
    staleCancelThreshold: 3,
  },
  immersive_companion: {
    id: "immersive_companion",
    label: "沉浸拟人",
    description:
      "高拟人表现：开启低频随机接茬、输入态/已读/表情贴纸/戳一戳回戳全链路体验，仍受安全风控与群沙箱约束。",
    triggerMode: "at_keywords_and_chime",
    cooldownMs: 15_000,
    randomChimeProbability: 0.08,
    stickerReplyProbability: 0.7,
    enableTypingIndicator: true,
    enableMarkRead: true,
    enableEmojiReaction: true,
    enableStickerReply: true,
    enablePokeReply: true,
    enableMarkdownClean: true,
    enableMultiSegment: true,
    quietHoursEnabled: true,
    staleCancelThreshold: 3,
  },
};

export interface GroupPacingConfig {
  triggerMode?: GroupTriggerMode;
  responderFilterMode?: GroupResponderFilterMode;
  includeOwnerInAllowedResponders?: boolean;
  allowedResponderQqIds?: string[];
  nonAllowedReplyTemplates?: string[];
  cooldownMs: number;
  keywords: string[];
  randomChimeProbability: number;
  maxSegmentsPerReply?: number;
  maxCharsPerSegment?: number;
  baseTypingDelayMs?: number;
  perCharDelayMs?: number;
  maxSegmentDelayMs?: number;
}

export interface GroupMessageSignal {
  groupId: string;
  userId: string;
  text: string;
  mentionsBot: boolean;
  ownerQqId?: string;
  bypassResponderFilter?: boolean;
  timestamp?: number;
}

export type GroupPacingTriggerReason =
  | "at_mention"
  | "keyword_match"
  | "random_chime"
  | "sender_not_allowed"
  | "cooldown_suppressed"
  | "no_trigger";

export interface GroupPacingDecision {
  shouldReply: boolean;
  reason: GroupPacingTriggerReason;
  matchedKeyword?: string;
  /** Zero-token playful refusal reply when a non-allowlisted member explicitly triggers the bot. */
  playfulRefusalText?: string;
  cooldownRemainingMs: number;
  bypassedCooldown: boolean;
}

export interface HumanReplySegment {
  index: number;
  text: string;
  delayMs: number;
  cumulativeDelayMs: number;
}

export interface SplitHumanSegmentsOptions {
  maxSegments?: number;
  maxCharsPerSegment?: number;
  baseTypingDelayMs?: number;
  perCharDelayMs?: number;
  maxSegmentDelayMs?: number;
}

export const DEFAULT_GROUP_PACING_CONFIG: GroupPacingConfig = {
  triggerMode: "at_only",
  responderFilterMode: "all",
  includeOwnerInAllowedResponders: true,
  allowedResponderQqIds: [],
  nonAllowedReplyTemplates: [],
  cooldownMs: 25_000,
  keywords: ["棱镜", "Prismux", "早报"],
  randomChimeProbability: 0,
  maxSegmentsPerReply: 5,
  maxCharsPerSegment: 46,
  baseTypingDelayMs: 320,
  perCharDelayMs: 42,
  maxSegmentDelayMs: 2400,
};

function clampProbability(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function splitOutsideEnclosures(
  input: string,
  isDelimiter: (ch: string, nextCh: string | undefined, text: string, idx: number) => boolean,
): string[] {
  const parts: string[] = [];
  let buf = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inDoubleQuote = false;
  let inBacktick = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const nextCh = input[i + 1];
    buf += ch;

    if (ch === "`") {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;

    if (ch === '"' || ch === "“") {
      inDoubleQuote = ch === '"' ? !inDoubleQuote : true;
      continue;
    }
    if (ch === "”") {
      inDoubleQuote = false;
      continue;
    }
    if (ch === "(" || ch === "（") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" || ch === "）") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "[" || ch === "【" || ch === "「" || ch === "『") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" || ch === "】" || ch === "」" || ch === "』") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      !inDoubleQuote &&
      isDelimiter(ch, nextCh, input, i)
    ) {
      // Absorb consecutive trailing sentence terminators / closing quotes (e.g. `……`, `？！`, `~`)
      while (i + 1 < input.length && /[。！？!?～~…\.）)」』”"\]】]/.test(input[i + 1]!)) {
        i += 1;
        buf += input[i]!;
      }
      const trimmedPart = buf.trim();
      if (trimmedPart.length > 0) {
        parts.push(trimmedPart);
      }
      buf = "";
    }
  }

  const tail = buf.trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

const EXPLICIT_MSG_TOKEN_RE = /(?:^|\r?\n)\s*<<<MSG>>>\s*(?:\r?\n|$)|\s*<<<MSG>>>\s*/gi;
const PROTECTED_BLOCK_RE =
  /```[\s\S]*?```|(?:^|\r?\n)(?:[^\r\n]*\|[^\r\n]*\r?\n\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?(?:\r?\n[^\r\n]*\|[^\r\n]*)*)/gm;
const PROTECTED_INLINE_RE =
  /https?:\/\/[^\s，。！？；：、（）()【】[\]"'<>]+|[a-zA-Z0-9_/-]+(?:\.[a-zA-Z0-9_-]+)+|[^\s]{0,3}[oO]\(=[^)\n]{1,14}=\)[^\s]{0,4}|\(\/\/[^)\n]{1,14}\/\/\)|[（(][*^≧≦´'`・•ฅ=><T;；][^）)\n]{1,14}[）)]|ฅ\^[^ฅ\n]{1,10}\^ฅ/g;
const KAOMOJI_OR_TINY_FRAGMENT_RE =
  /^(?:[~～!！?？。…、，,.]+|(?:\(\/\/[^)]+\/\/\)|[^\s]{0,3}[oO]\(=[^)]+=\)[^\s]{0,4}|[（(][*^≧≦´'`・•ฅ=><T;；][^）)\n]{1,14}[）)]|ฅ\^[^ฅ\n]{1,10}\^ฅ|QAQ|T_T|>_<|＞_＜))$/;
const SHORT_INTERJECTION_RE =
  /^(?:呜+|唔+|嗯+|哎+|呀+|啦+|喵+|哈+|嘿+|好哒|好的|在呢|来啦|晚安|早安|呼噜[~～…!！]*)[~～…!！。?？]*$/;

function computeOrganicDelayMs(
  text: string,
  index: number,
  baseTypingDelayMs: number,
  perCharDelayMs: number,
  maxSegmentDelayMs: number,
): number {
  let hash = (index + 1) * 2654435761;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  }
  // Natural ±16% rhythmic variation so consecutive bubbles never feel like a fixed metronome.
  const jitterFactor = 0.86 + ((hash >>> 0) % 33) / 100;
  // Brief thoughtful pause after ellipsis/questions or roleplay action lines.
  const toneBonus = /[…？?]$/.test(text)
    ? 140
    : /^\*[^*]+\*$/.test(text)
      ? 90
      : text.length <= 10
        ? -60
        : 0;
  const raw = Math.round(
    (baseTypingDelayMs + text.length * perCharDelayMs + toneBonus) * jitterFactor,
  );
  const floorMs = Math.max(40, Math.round(baseTypingDelayMs * 0.65));
  return Math.max(floorMs, Math.min(maxSegmentDelayMs, raw));
}

function splitLongClause(clause: string, maxChars: number): string[] {
  const trimmed = clause.trim();
  // Never mechanically chop structured bullet/spec lines, protected blocks, or short clauses.
  if (trimmed.length <= maxChars || /^[-*•·]\s+/.test(trimmed) || /__PMX_BLK_\d+__/.test(trimmed)) {
    return trimmed.length > 0 ? [trimmed] : [];
  }

  // Split on top-level commas/semicolons or Chinese mood-particle pauses strictly OUTSIDE enclosures.
  const clausePieces = splitOutsideEnclosures(trimmed, (ch, nextCh, text, idx) => {
    if (ch === "，" || ch === "," || ch === "；" || ch === ";") {
      return true;
    }
    if (
      /[吧呢呀啦嘛哦哈啊]/.test(ch) &&
      idx >= 6 &&
      nextCh !== undefined &&
      /[\s、，,]/.test(nextCh)
    ) {
      return true;
    }
    return false;
  });

  const subParts: string[] = [];
  let buffer = "";
  for (const piece of clausePieces) {
    const cleanPiece = piece.trim();
    if (cleanPiece.length === 0) continue;
    if (buffer.length === 0) {
      buffer = cleanPiece;
    } else if (buffer.length + 1 + cleanPiece.length <= maxChars) {
      buffer = `${buffer}${/[a-zA-Z0-9]$/.test(buffer) && /^[a-zA-Z0-9]/.test(cleanPiece) ? " " : ""}${cleanPiece}`;
    } else {
      subParts.push(buffer);
      buffer = cleanPiece;
    }
  }
  if (buffer.length > 0) {
    subParts.push(buffer);
  }

  return subParts.length > 0 ? subParts : [trimmed];
}

/**
 * Splits a conversational reply into short, human-like segments and plans
 * organic typing delays:
 * 1) Honors model-authored `<<<MSG>>>` boundaries 1:1 when present;
 * 2) Protects code blocks, Markdown tables, URLs, file paths, versions, parentheses,
 *    kaomoji, and short interjections from mid-token chopping;
 * 3) Splits long unsegmented replies (>70 chars) at Chinese sentence/mood-particle boundaries.
 */
export function splitHumanSegments(
  replyText: string,
  options?: SplitHumanSegmentsOptions,
): HumanReplySegment[] {
  const trimmed = replyText.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const maxSegments = Math.max(1, Math.floor(options?.maxSegments ?? 5));
  const maxCharsPerSegment = Math.max(24, Math.floor(options?.maxCharsPerSegment ?? 72));
  const baseTypingDelayMs = Math.max(40, Math.floor(options?.baseTypingDelayMs ?? 320));
  const perCharDelayMs = Math.max(5, Math.floor(options?.perCharDelayMs ?? 42));
  const maxSegmentDelayMs = Math.max(
    baseTypingDelayMs,
    Math.floor(options?.maxSegmentDelayMs ?? 2400),
  );

  // 1. Honor explicit `<<<MSG>>>` delimiters chosen by the model 1:1!
  if (trimmed.includes("<<<MSG>>>")) {
    EXPLICIT_MSG_TOKEN_RE.lastIndex = 0;
    const explicitParts = trimmed
      .split(EXPLICIT_MSG_TOKEN_RE)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (explicitParts.length > 0) {
      let cumulativeDelayMs = 0;
      return explicitParts.map((text, index) => {
        const delayMs = computeOrganicDelayMs(
          text,
          index,
          baseTypingDelayMs,
          perCharDelayMs,
          maxSegmentDelayMs,
        );
        cumulativeDelayMs += delayMs;
        return { index, text, delayMs, cumulativeDelayMs };
      });
    }
  }

  // 2. Protect fenced code blocks & Markdown pipe tables atomically so they are NEVER split.
  const protectedBlocks: string[] = [];
  const blockMasked = trimmed.replace(PROTECTED_BLOCK_RE, (match) => {
    const leadingNl = match.startsWith("\n") || match.startsWith("\r\n") ? "\n" : "";
    const tokenId = `__PMX_BLK_${protectedBlocks.length}__`;
    protectedBlocks.push(match.trim());
    return `${leadingNl}${tokenId}\n`;
  });

  // 3. Protect URLs, file names, kaomoji, and decimal/version numbers from mid-token splitting.
  const protectedTokens: string[] = [];
  const masked = blockMasked.replace(PROTECTED_INLINE_RE, (match) => {
    const tokenId = `__PMX_TOK_${protectedTokens.length}__`;
    protectedTokens.push(match);
    return tokenId;
  });

  const restoreTokens = (text: string): string =>
    text
      .replace(/__PMX_TOK_(\d+)__/g, (_full, idxStr: string) => {
        const idx = Number(idxStr);
        return protectedTokens[idx] ?? "";
      })
      .replace(/__PMX_BLK_(\d+)__/g, (_full, idxStr: string) => {
        const idx = Number(idxStr);
        return protectedBlocks[idx] ?? "";
      });

  const lines = masked
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const rawSentences: string[] = [];
  for (const line of lines) {
    // Keep atomic code/table blocks, roleplay action lines (`*...*`), and bullet items intact.
    if (/^__PMX_BLK_\d+__$/.test(line) || /^\*[^*]+\*$/.test(line) || /^[-*•·]\s+/.test(line)) {
      const restored = restoreTokens(line).trim();
      if (restored.length > 0) rawSentences.push(restored);
      continue;
    }

    const parts = splitOutsideEnclosures(line, (ch, nextCh) => {
      if (
        ch === "。" ||
        ch === "！" ||
        ch === "？" ||
        ch === "～" ||
        ch === "~" ||
        ch === "…" ||
        ch === "；" ||
        ch === ";"
      ) {
        return true;
      }
      if ((ch === "." || ch === "!" || ch === "?") && (nextCh === undefined || /\s/.test(nextCh))) {
        return true;
      }
      return false;
    });

    for (const part of parts) {
      for (const piece of splitLongClause(part, maxCharsPerSegment)) {
        const restored = restoreTokens(piece).trim();
        if (restored.length > 0) {
          rawSentences.push(restored);
        }
      }
    }
  }

  if (rawSentences.length === 0) {
    rawSentences.push(trimmed);
  }

  // Merge tiny trailing punctuation/kaomoji/short-interjection fragments into neighbor so they aren't isolated.
  const merged: string[] = [];
  for (const sentence of rawSentences) {
    const lastIdx = merged.length - 1;
    const isTinyAttachment =
      KAOMOJI_OR_TINY_FRAGMENT_RE.test(sentence) ||
      (sentence.length <= 6 && SHORT_INTERJECTION_RE.test(sentence));
    if (lastIdx >= 0 && isTinyAttachment) {
      const prev = merged[lastIdx] ?? "";
      const needsSpace = /^[（(a-zA-Z0-9>＞]/.test(sentence);
      merged[lastIdx] = `${prev}${needsSpace ? " " : ""}${sentence}`;
    } else {
      merged.push(sentence);
    }
  }

  // Balance segment count by repeatedly merging the shortest adjacent pair instead of
  // dumping all remaining sentences into one giant last bubble!
  while (merged.length > maxSegments) {
    let bestIdx = 0;
    let bestCombined = Number.POSITIVE_INFINITY;
    for (let i = 0; i < merged.length - 1; i += 1) {
      const a = merged[i]!;
      const b = merged[i + 1]!;
      // Prefer not merging a pure `*action*` line or code block with dialogue unless unavoidable.
      const actionPenalty =
        /^\*[^*]+\*$/.test(a) || /^\*[^*]+\*$/.test(b) || a.includes("```") || b.includes("```")
          ? 60
          : 0;
      const score = a.length + b.length + actionPenalty;
      if (score < bestCombined) {
        bestCombined = score;
        bestIdx = i;
      }
    }
    const left = merged[bestIdx]!;
    const right = merged[bestIdx + 1]!;
    const joiner =
      /^[-*•·]/.test(right) ||
      /^\*[^*]+\*$/.test(left) ||
      left.includes("```") ||
      right.includes("```")
        ? "\n"
        : " ";
    merged.splice(bestIdx, 2, `${left}${joiner}${right}`);
  }

  let cumulativeDelayMs = 0;
  return merged.map((text, index) => {
    const delayMs = computeOrganicDelayMs(
      text,
      index,
      baseTypingDelayMs,
      perCharDelayMs,
      maxSegmentDelayMs,
    );
    cumulativeDelayMs += delayMs;
    return {
      index,
      text,
      delayMs,
      cumulativeDelayMs,
    };
  });
}

export interface GroupPacingEvaluateOptions {
  randomFn?: () => number;
  dryRun?: boolean;
}

/**
 * Anti-spam human-like group pacing engine:
 * 1) `@` bot mentions always reply (bypassing cooldown);
 * 2) Non-mention replies are suppressed inside the group `cooldownMs` window;
 * 3) Matches configured keywords or triggers random chime-ins by probability;
 * 4) Splits replies into timed natural short segments and tracks timers for clean disposal.
 */
export class GroupPacingEngine {
  private config: GroupPacingConfig;
  private readonly lastReplyByGroup = new Map<string, number>();
  private readonly lastRefusalByGroupUser = new Map<string, number>();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(config?: Partial<GroupPacingConfig>) {
    const inferredTriggerMode: GroupTriggerMode =
      config?.triggerMode ??
      (config?.randomChimeProbability !== undefined && config.randomChimeProbability > 0
        ? "at_keywords_and_chime"
        : config?.keywords !== undefined && config.keywords.length > 0
          ? "at_and_keywords"
          : (DEFAULT_GROUP_PACING_CONFIG.triggerMode ?? "at_only"));

    this.config = {
      triggerMode: inferredTriggerMode,
      responderFilterMode:
        config?.responderFilterMode === "allowlist" || config?.responderFilterMode === "all"
          ? config.responderFilterMode
          : (DEFAULT_GROUP_PACING_CONFIG.responderFilterMode ?? "all"),
      includeOwnerInAllowedResponders:
        config?.includeOwnerInAllowedResponders !== undefined
          ? config.includeOwnerInAllowedResponders !== false
          : true,
      allowedResponderQqIds: normalizeResponderQqIds(config?.allowedResponderQqIds),
      nonAllowedReplyTemplates: normalizeNonAllowedReplyTemplates(config?.nonAllowedReplyTemplates),
      cooldownMs: Math.max(0, config?.cooldownMs ?? DEFAULT_GROUP_PACING_CONFIG.cooldownMs),
      keywords: [...(config?.keywords ?? DEFAULT_GROUP_PACING_CONFIG.keywords)],
      randomChimeProbability: clampProbability(
        config?.randomChimeProbability ?? DEFAULT_GROUP_PACING_CONFIG.randomChimeProbability,
      ),
      maxSegmentsPerReply:
        config?.maxSegmentsPerReply ?? DEFAULT_GROUP_PACING_CONFIG.maxSegmentsPerReply,
      maxCharsPerSegment:
        config?.maxCharsPerSegment ?? DEFAULT_GROUP_PACING_CONFIG.maxCharsPerSegment,
      baseTypingDelayMs: config?.baseTypingDelayMs ?? DEFAULT_GROUP_PACING_CONFIG.baseTypingDelayMs,
      perCharDelayMs: config?.perCharDelayMs ?? DEFAULT_GROUP_PACING_CONFIG.perCharDelayMs,
      maxSegmentDelayMs: config?.maxSegmentDelayMs ?? DEFAULT_GROUP_PACING_CONFIG.maxSegmentDelayMs,
    };
  }

  getConfig(): GroupPacingConfig {
    return {
      ...this.config,
      keywords: [...this.config.keywords],
      allowedResponderQqIds: [...(this.config.allowedResponderQqIds ?? [])],
      nonAllowedReplyTemplates: [...(this.config.nonAllowedReplyTemplates ?? [])],
    };
  }

  updateConfig(partial: Partial<GroupPacingConfig>): void {
    const prevMode = this.config.triggerMode ?? "at_only";
    const nextMode = partial.triggerMode ?? prevMode;
    let nextChimeProb =
      partial.randomChimeProbability !== undefined
        ? clampProbability(partial.randomChimeProbability)
        : this.config.randomChimeProbability;
    if (nextMode !== "at_keywords_and_chime") {
      if (partial.triggerMode !== undefined && partial.triggerMode !== prevMode) {
        nextChimeProb = 0;
      }
    } else if (
      partial.triggerMode === "at_keywords_and_chime" &&
      prevMode !== "at_keywords_and_chime" &&
      nextChimeProb <= 0
    ) {
      nextChimeProb = 0.06;
    }
    this.config = {
      ...this.config,
      ...partial,
      triggerMode: nextMode,
      responderFilterMode:
        partial.responderFilterMode === "allowlist" || partial.responderFilterMode === "all"
          ? partial.responderFilterMode
          : (this.config.responderFilterMode ?? "all"),
      includeOwnerInAllowedResponders:
        partial.includeOwnerInAllowedResponders !== undefined
          ? partial.includeOwnerInAllowedResponders !== false
          : (this.config.includeOwnerInAllowedResponders ?? true),
      allowedResponderQqIds:
        partial.allowedResponderQqIds !== undefined
          ? normalizeResponderQqIds(partial.allowedResponderQqIds)
          : [...(this.config.allowedResponderQqIds ?? [])],
      nonAllowedReplyTemplates:
        partial.nonAllowedReplyTemplates !== undefined
          ? normalizeNonAllowedReplyTemplates(partial.nonAllowedReplyTemplates)
          : [...(this.config.nonAllowedReplyTemplates ?? [])],
      cooldownMs:
        partial.cooldownMs !== undefined ? Math.max(0, partial.cooldownMs) : this.config.cooldownMs,
      keywords: partial.keywords !== undefined ? [...partial.keywords] : [...this.config.keywords],
      randomChimeProbability: nextChimeProb,
    };
  }

  getCooldownRemainingMs(groupId: string, now = Date.now()): number {
    const lastReplyAt = this.lastReplyByGroup.get(groupId);
    if (lastReplyAt === undefined) {
      return 0;
    }
    const elapsed = now - lastReplyAt;
    if (elapsed >= this.config.cooldownMs) {
      return 0;
    }
    return Math.max(0, this.config.cooldownMs - elapsed);
  }

  markReplied(groupId: string, now = Date.now()): void {
    this.lastReplyByGroup.set(groupId, now);
  }

  resetGroupCooldown(groupId: string): void {
    this.lastReplyByGroup.delete(groupId);
  }

  evaluate(signal: GroupMessageSignal, options?: GroupPacingEvaluateOptions): GroupPacingDecision {
    const now = signal.timestamp ?? Date.now();
    const cooldownRemainingMs = this.getCooldownRemainingMs(signal.groupId, now);
    const inCooldown = cooldownRemainingMs > 0;
    const dryRun = options?.dryRun === true;
    const triggerMode = this.config.triggerMode ?? "at_only";
    const randomFn = options?.randomFn ?? Math.random;

    const findMatchedKeyword = (): string | undefined => {
      if (triggerMode === "at_only") return undefined;
      const lowerText = signal.text.toLowerCase();
      for (const keyword of this.config.keywords) {
        const normalized = keyword.trim();
        if (normalized.length > 0 && lowerText.includes(normalized.toLowerCase())) {
          return normalized;
        }
      }
      return undefined;
    };

    const senderAllowed =
      signal.bypassResponderFilter === true ||
      isSenderAllowedForGroupReply(signal.userId, this.config, signal.ownerQqId);

    if (!senderAllowed) {
      // Non-allowlisted member: ordinary chatter that does NOT trigger stays completely silent
      // (`no_trigger`) and never consumes group cooldown; explicit triggers (`@bot`, or keyword/quote
      // in keyword/chime modes) receive a zero-token playful refusal reply (rate-limited per user).
      const matchedKeyword = !signal.mentionsBot ? findMatchedKeyword() : undefined;
      const explicitlyTriggered = signal.mentionsBot || matchedKeyword !== undefined;
      if (!explicitlyTriggered) {
        return {
          shouldReply: false,
          reason: "no_trigger",
          cooldownRemainingMs: 0,
          bypassedCooldown: false,
        };
      }
      const refusalKey = `${signal.groupId}:${signal.userId.trim()}`;
      const refusalCooldownMs = Math.max(20_000, this.config.cooldownMs);
      const lastRefusalAt = this.lastRefusalByGroupUser.get(refusalKey);
      const inRefusalCooldown =
        lastRefusalAt !== undefined && now - lastRefusalAt < refusalCooldownMs;
      if (!inRefusalCooldown && !dryRun) {
        this.lastRefusalByGroupUser.set(refusalKey, now);
        if (this.lastRefusalByGroupUser.size > 500) {
          const oldest = this.lastRefusalByGroupUser.keys().next().value;
          if (oldest !== undefined) this.lastRefusalByGroupUser.delete(oldest);
        }
      }
      return {
        shouldReply: false,
        reason: "sender_not_allowed",
        ...(matchedKeyword !== undefined ? { matchedKeyword } : {}),
        ...(!inRefusalCooldown
          ? { playfulRefusalText: pickPlayfulNonAllowedReply(this.config, randomFn) }
          : {}),
        cooldownRemainingMs: inRefusalCooldown
          ? Math.max(0, refusalCooldownMs - (now - lastRefusalAt!))
          : 0,
        bypassedCooldown: false,
      };
    }

    if (signal.mentionsBot) {
      if (!dryRun) {
        this.lastReplyByGroup.set(signal.groupId, now);
      }
      return {
        shouldReply: true,
        reason: "at_mention",
        cooldownRemainingMs: 0,
        bypassedCooldown: inCooldown,
      };
    }

    if (inCooldown) {
      return {
        shouldReply: false,
        reason: "cooldown_suppressed",
        cooldownRemainingMs,
        bypassedCooldown: false,
      };
    }

    if (triggerMode === "at_only") {
      return {
        shouldReply: false,
        reason: "no_trigger",
        cooldownRemainingMs: 0,
        bypassedCooldown: false,
      };
    }

    const matchedKeyword = findMatchedKeyword();
    if (matchedKeyword !== undefined) {
      if (!dryRun) {
        this.lastReplyByGroup.set(signal.groupId, now);
      }
      return {
        shouldReply: true,
        reason: "keyword_match",
        matchedKeyword,
        cooldownRemainingMs: 0,
        bypassedCooldown: false,
      };
    }

    if (triggerMode === "at_keywords_and_chime") {
      const probability = this.config.randomChimeProbability;
      if (probability > 0 && signal.text.trim().length > 0 && randomFn() < probability) {
        if (!dryRun) {
          this.lastReplyByGroup.set(signal.groupId, now);
        }
        return {
          shouldReply: true,
          reason: "random_chime",
          cooldownRemainingMs: 0,
          bypassedCooldown: false,
        };
      }
    }

    return {
      shouldReply: false,
      reason: "no_trigger",
      cooldownRemainingMs: 0,
      bypassedCooldown: false,
    };
  }

  planSegments(replyText: string): HumanReplySegment[] {
    return splitHumanSegments(replyText, {
      maxSegments: this.config.maxSegmentsPerReply,
      maxCharsPerSegment: this.config.maxCharsPerSegment,
      baseTypingDelayMs: this.config.baseTypingDelayMs,
      perCharDelayMs: this.config.perCharDelayMs,
      maxSegmentDelayMs: this.config.maxSegmentDelayMs,
    });
  }

  async dispatchSegmentedReply(
    replyText: string,
    sendSegment: (segment: HumanReplySegment) => Promise<void> | void,
    options?: { immediate?: boolean },
  ): Promise<HumanReplySegment[]> {
    if (this.disposed) {
      return [];
    }
    const segments = this.planSegments(replyText);
    for (const segment of segments) {
      if (this.disposed) {
        break;
      }
      if (!options?.immediate && segment.delayMs > 0) {
        const continued = await this.waitDelay(segment.delayMs);
        if (!continued || this.disposed) {
          break;
        }
      }
      await sendSegment(segment);
    }
    return segments;
  }

  getActiveTimerCount(): number {
    return this.activeTimers.size;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of Array.from(this.activeTimers)) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.lastReplyByGroup.clear();
    this.lastRefusalByGroupUser.clear();
  }

  private waitDelay(delayMs: number): Promise<boolean> {
    if (this.disposed) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.activeTimers.delete(timer);
        resolve(!this.disposed);
      }, delayMs);
      this.activeTimers.add(timer);
    });
  }
}
