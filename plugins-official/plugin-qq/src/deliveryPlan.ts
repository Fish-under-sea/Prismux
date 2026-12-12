import { humanizeReplyText } from "./humanize.js";
import { sanitizeInternalPrismuxLinks } from "./reportCardRenderer.js";

export const QQ_MSG_SPLIT_TOKEN = "<<<MSG>>>";
export const QQ_CARD_OPEN_TOKEN = "<<<CARD>>>";
export const QQ_CARD_CLOSE_TOKEN = "<<<END_CARD>>>";
export const QQ_HTML_CARD_OPEN_TOKEN = "<<<HTML_CARD>>>";
export const QQ_HTML_CARD_CLOSE_TOKEN = "<<<END_HTML_CARD>>>";
export const QQ_FORWARD_OPEN_TOKEN = "<<<FORWARD>>>";
export const QQ_FORWARD_CLOSE_TOKEN = "<<<END_FORWARD>>>";
export const QQ_ATTACH_TOKEN_RE = /<<<ATTACH:([^>\r\n]+)>>>/gi;

export interface QqForwardNodePlan {
  readonly senderName?: string;
  readonly text?: string;
  readonly attachmentPath?: string;
  readonly reportCardMarkdown?: string;
  readonly htmlCard?: string;
  readonly title?: string;
}

export type QqDeliveryItem =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly delayMs: number;
    }
  | {
      readonly kind: "report_card";
      readonly markdown: string;
      readonly plainFallback: string;
      readonly title?: string;
      readonly delayMs: number;
    }
  | {
      readonly kind: "html_card";
      readonly html: string;
      readonly plainFallback: string;
      readonly title?: string;
      readonly delayMs: number;
    }
  | {
      readonly kind: "attachment";
      readonly path: string;
      readonly delayMs: number;
    }
  | {
      readonly kind: "forward";
      readonly title: string;
      readonly nodes: readonly QqForwardNodePlan[];
      readonly plainFallback: string;
      readonly delayMs: number;
    };

export interface BuildQqDeliveryPlanOptions {
  /** Allow multi-bubble delivery (honoring Agent's `<<<MSG>>>` / natural conversational breaks). */
  readonly enableMultiSegment?: boolean;
  /** Strip Markdown symbols from plain conversational text bubbles. */
  readonly stripMarkdown?: boolean;
  /** Render explicit `<<<CARD>>>` / `<<<HTML_CARD>>>` or auto-detected structured reports/specs as PNG cards. */
  readonly enableReportCards?: boolean;
  /** Extract `<<<ATTACH:path>>>` inline file attachments (owner private DM & owner-verified group ONLY). */
  readonly enableAttachments?: boolean;
  /** Delivery mode preference (`auto` intelligently wraps long/code/multi-step outputs into a native merged-forward chat record to avoid spam). */
  readonly deliveryMode?: "auto" | "text" | "forward" | "card";
  /** Target channel context used by `deliveryMode: "auto"` anti-spam heuristics. */
  readonly channel?: "private" | "group";
  /** Optional custom title for merged-forward chat records. */
  readonly forwardTitle?: string;
  /** Default sender display name on merged-forward nodes. */
  readonly defaultSenderName?: string;
  /** Default report card header title. */
  readonly reportCardTitle?: string;
  /** Base typing delay per bubble (ms). Defaults to 360. */
  readonly baseTypingDelayMs?: number;
  /** Per-char typing delay (ms). Defaults to 24. */
  readonly perCharDelayMs?: number;
  /** Max typing delay between bubbles (ms). Defaults to 1800. */
  readonly maxBubbleDelayMs?: number;
}

const THINKING_BLOCK_RE = /<(?:thinking|thought)>[\s\S]*?<\/(?:thinking|thought)>/gi;
const CONTROL_TOKEN_RE = /\[(?:SILENT|REPLY|POKE|AT:[^\]]*|REACT:[^\]]*|STICKER:[^\]]*)\]/gi;
const FORWARD_BLOCK_RE = /<<<FORWARD(?::([^>\r\n]+))?>>>([\s\S]*?)<<<END_FORWARD>>>/gi;
const FORWARD_NODE_SPLIT_RE = /(?:^|\n)\s*<<<NODE(?::([^>\r\n]+))?>>>\s*(?:\n|$)/gi;
const CARD_OR_HTML_BLOCK_RE = /<<<(HTML_CARD|CARD)>>>([\s\S]*?)<<<END_\1>>>/gi;
const MSG_SPLIT_RE = /(?:^|\r?\n)\s*<<<MSG>>>\s*(?:\r?\n|$)|\s*<<<MSG>>>\s*/gi;

const SECTION_HEADING_LINE_RE = /^(?:#{1,6}\s+.+|(?:\*\*)?\d{1,2}\s*[.、]\s*[^\s].+)$/;
const BULLET_LINE_RE = /^\s*[-*•·]\s+.+$/;
const KV_SPEC_LINE_RE =
  /^\s*(?:[-*•·]\s+)?(?:\*\*)?[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\s/+-]{0,20}(?:\*\*)?\s*[：:]\s*\S+/;
const KV_GROUP_HEADER_RE =
  /^\s*[-*•·]\s+(?:\*\*)?[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\s/+-]{0,18}(?:\*\*)?\s*[：:]\s*$/;
const TABLE_SEP_LINE_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;
const ROLEPLAY_ACTION_LINE_RE = /^\*[^*\n]{2,}\*$/;
const KAOMOJI_ONLY_RE =
  /^(?:[\s~～!！?？。…]*)(?:\(\/\/[^)\n]{1,14}\/\/\)|[^\s]{0,3}[oO]\(=[^)\n]{1,14}=\)[^\s]{0,4}|[>＞][﹏_ωw][<＜]|[（(][*^≧≦´'`・•ฅ=><T;；][^）)\n]{1,14}[）)]|ฅ\^[^ฅ\n]{1,10}\^ฅ|QAQ|T_T)[\s~～!！?？。…]*$/;
const FENCED_CODE_OR_TABLE_RE =
  /```[\s\S]*?```|(?:^|\n)(?:[^\n]*\|[^\n]*\n\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?(?:\n[^\n]*\|[^\n]*)*)/gm;
const PROTECTED_PROSE_UNIT_RE =
  /https?:\/\/[^\s，。！？；：、（）()【】[\]"'<>]+|[a-zA-Z0-9_/-]+(?:\.[a-zA-Z0-9_-]+)+|[^\s]{0,3}[oO]\(=[^)\n]{1,14}=\)[^\s]{0,4}|\(\/\/[^)\n]{1,14}\/\/\)|[（(][*^≧≦´'`・•ฅ=><T;；][^）)\n]{1,14}[）)]|ฅ\^[^ฅ\n]{1,10}\^ฅ/g;

const MAX_AUTO_BUBBLES = 6;
const AUTO_SPLIT_PARAGRAPH_THRESHOLD = 48;
const SOFT_CLAUSE_SPLIT_THRESHOLD = 54;
const TARGET_BUBBLE_CHARS = 42;
const MAX_BUBBLE_CHARS = 68;
const EXPLICIT_CHUNK_OVERFLOW_CHARS = 96;

function computeBubbleDelay(
  textSample: string,
  charCount: number,
  index: number,
  options?: BuildQqDeliveryPlanOptions,
): number {
  const base = Math.max(40, Math.floor(options?.baseTypingDelayMs ?? 360));
  const perChar = Math.max(4, Math.floor(options?.perCharDelayMs ?? 24));
  const maxDelay = Math.max(base, Math.floor(options?.maxBubbleDelayMs ?? 1800));
  if (index === 0) {
    return Math.min(maxDelay, Math.round(base * 0.55));
  }
  // Subtle organic cadence variance (deterministic by content+index) so bubbles feel human, not metronomic.
  let hash = (index + 3) * 2654435761;
  for (let i = 0; i < textSample.length; i += 1) {
    hash = Math.imul(hash ^ textSample.charCodeAt(i), 16777619);
  }
  const rhythmMultiplier = 0.84 + ((hash >>> 0) % 35) / 100; // 0.84..1.18
  const punctuationPause = /[…？?]$/.test(textSample)
    ? 140
    : ROLEPLAY_ACTION_LINE_RE.test(textSample)
      ? 100
      : 0;
  const raw = Math.round(
    (base + Math.min(charCount, 84) * perChar + punctuationPause) * rhythmMultiplier,
  );
  return Math.max(Math.round(base * 0.65), Math.min(maxDelay, raw));
}

function cleanTextBubble(raw: string, stripMarkdown: boolean): string {
  const sanitized = sanitizeInternalPrismuxLinks(raw);
  const humanized = humanizeReplyText(sanitized, { stripMarkdown });
  return humanized.text.trim();
}

function htmlToPlainFallback(rawHtml: string): string {
  const stripped = rawHtml
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:div|p|li|tr|h[1-6]|section|header|footer)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return stripped || "主秘书已发送可视化卡片（当前终端暂不支持图片显示）。";
}

/**
 * Infers a tailored report card title (e.g. hardware specs vs workspace status vs engineering update)
 * while preserving the user's configured secretary prefix (`主秘书「区区」`).
 */
export function inferReportCardTitle(markdown: string, defaultTitle?: string): string | undefined {
  const base = defaultTitle?.trim();
  const prefixMatch = base ? /^(主秘书「[^」]+」)/.exec(base) : null;
  const prefix = prefixMatch ? prefixMatch[1]! : base ? base.split("·")[0]!.trim() : "";

  const looksLikeHardwareSpec =
    /(?:操作系统|处理器|显卡|内存|磁盘空间|硬盘|主板|CPU|GPU|RAM)/i.test(markdown) &&
    /(?:GB|TB|MHz|GHz|核|线程|RTX|GTX|Intel|AMD|Apple|Windows|Linux|macOS)/i.test(markdown);
  if (looksLikeHardwareSpec) {
    return prefix ? `${prefix}· 本机系统配置面板` : "本机系统配置面板";
  }

  if (base) {
    return base;
  }

  if (/(?:工作区|会话|定时任务|邮箱通道|运行中)/.test(markdown)) {
    return "工作台状态汇报";
  }
  return undefined;
}

/**
 * Splits a single prose paragraph into complete sentences STRICTLY outside parentheses,
 * quotes, inline code, URLs, versions, and kaomoji. Never splits on commas or colons.
 */
function splitSentencesOutsideEnclosures(paragraph: string): string[] {
  const protectedTokens: string[] = [];
  const masked = paragraph.replace(PROTECTED_PROSE_UNIT_RE, (match) => {
    const tokenId = `__PMX_UNIT_${protectedTokens.length}__`;
    protectedTokens.push(match);
    return tokenId;
  });
  const restore = (s: string): string =>
    s.replace(/__PMX_UNIT_(\d+)__/g, (_m, idxStr: string) => protectedTokens[Number(idxStr)] ?? "");

  const splitPass = (input: string, allowSoftMoodOrCommaBreaks: boolean): string[] => {
    const out: string[] = [];
    let buf = "";
    let parenDepth = 0;
    let bracketDepth = 0;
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

      if (parenDepth === 0 && bracketDepth === 0 && !inDoubleQuote) {
        const isCjkTerminator =
          ch === "。" || ch === "！" || ch === "？" || ch === "～" || ch === "~" || ch === "…";
        const isAsciiTerminator =
          (ch === "!" || ch === "?" || ch === ".") && (nextCh === undefined || /\s/.test(nextCh));
        const isSoftClausePause =
          allowSoftMoodOrCommaBreaks &&
          buf.length >= 22 &&
          (ch === "；" ||
            ch === ";" ||
            ch === "，" ||
            (/[吧呢呀啦嘛哦哈啊]/.test(ch) && nextCh !== undefined && /[\s、，,]/.test(nextCh)));

        if (isCjkTerminator || isAsciiTerminator || isSoftClausePause) {
          while (i + 1 < input.length && /[。！？!?～~…，,；;）)」』”"\]】]/.test(input[i + 1]!)) {
            i += 1;
            buf += input[i]!;
          }
          const candidate = restore(buf).trim();
          if (candidate.length > 0) {
            out.push(candidate);
          }
          buf = "";
        }
      }
    }

    const tail = restore(buf).trim();
    if (tail.length > 0) {
      out.push(tail);
    }
    return out;
  };

  const primary = splitPass(masked, false);
  // Gently break any individual overlong run-on sentence (> SOFT_CLAUSE_SPLIT_THRESHOLD)
  // at Chinese mood-particle / top-level semicolon or comma pauses outside enclosures.
  const refined: string[] = [];
  for (const sentence of primary) {
    if (sentence.length > SOFT_CLAUSE_SPLIT_THRESHOLD) {
      const sentenceMasked = sentence.replace(PROTECTED_PROSE_UNIT_RE, (match) => {
        const tokenId = `__PMX_UNIT_${protectedTokens.length}__`;
        protectedTokens.push(match);
        return tokenId;
      });
      const soft = splitPass(sentenceMasked, true);
      if (soft.length > 1) {
        refined.push(...soft);
        continue;
      }
    }
    refined.push(sentence);
  }
  return refined;
}

/**
 * Packs complete sentences of a long casual paragraph into comfortable human-paced chat bubbles
 * (avoiding both 1-giant-lump dumps and choppy 3-char spam bubbles).
 */
function packSentencesNaturally(sentences: ReadonlyArray<string>): string[] {
  if (sentences.length <= 1) {
    return [...sentences];
  }

  // First glue isolated kaomoji or tiny reaction tails onto their neighbor ONLY when the neighbor
  // is still compact (never bloat a long sentence past TARGET_BUBBLE_CHARS + 12 with a tail remark).
  const cohesive: string[] = [];
  for (const s of sentences) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    const isKaomojiOnly = KAOMOJI_ONLY_RE.test(trimmed);
    const isTinyTail =
      isKaomojiOnly ||
      (trimmed.length <= 10 && /^(?:呼噜|呜|唔|嗯|哎|呀|啦|喵|晚安|早安|好的|收到)/.test(trimmed));
    const prev = cohesive.length > 0 ? cohesive[cohesive.length - 1]! : undefined;
    const maxGlueLen = isKaomojiOnly ? MAX_BUBBLE_CHARS + 16 : TARGET_BUBBLE_CHARS + 10;
    if (isTinyTail && prev !== undefined && prev.length + trimmed.length <= maxGlueLen) {
      const sep =
        /[a-zA-Z0-9~～!！?？。…]$/.test(prev) && !/^[~～!！?？。…]/.test(trimmed) ? " " : "";
      cohesive[cohesive.length - 1] = `${prev}${sep}${trimmed}`;
    } else {
      cohesive.push(trimmed);
    }
  }

  if (cohesive.length <= 1) {
    return cohesive;
  }

  // Pack consecutive short sentences up to TARGET_BUBBLE_CHARS while keeping longer sentences clean.
  const bubbles: string[] = [];
  let current = "";
  for (const unit of cohesive) {
    if (!current) {
      current = unit;
      continue;
    }
    const needsSpace = /[a-zA-Z0-9]$/.test(current) && /^[a-zA-Z0-9]/.test(unit);
    const combinedLen = current.length + (needsSpace ? 1 : 0) + unit.length;
    if (
      (current.length < 18 && combinedLen <= TARGET_BUBBLE_CHARS + 8) ||
      (combinedLen <= TARGET_BUBBLE_CHARS && unit.length <= 20)
    ) {
      current = `${current}${needsSpace ? " " : ""}${unit}`;
    } else {
      bubbles.push(current);
      current = unit;
    }
  }
  if (current) {
    bubbles.push(current);
  }
  return bubbles;
}

/**
 * Balances an over-long list of auto-split bubbles by merging the shortest adjacent pair
 * instead of dumping everything after index N into one giant tail lump.
 */
function balanceAutoBubbles(bubbles: ReadonlyArray<string>, maxBubbles: number): string[] {
  const result = [...bubbles];
  while (result.length > maxBubbles) {
    let bestIdx = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < result.length - 1; i += 1) {
      const a = result[i]!;
      const b = result[i + 1]!;
      const actionPenalty =
        ROLEPLAY_ACTION_LINE_RE.test(a) || ROLEPLAY_ACTION_LINE_RE.test(b) ? 60 : 0;
      const score = a.length + b.length + actionPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    const left = result[bestIdx]!;
    const right = result[bestIdx + 1]!;
    const joiner = ROLEPLAY_ACTION_LINE_RE.test(left) ? "\n" : " ";
    result.splice(bestIdx, 2, `${left}${joiner}${right}`);
  }
  return result;
}

/**
 * Splits a conversational intro (before a structured report/spec card) into natural human bubbles
 * WITHOUT chopping short interjections or kaomoji.
 */
function splitConversationalIntro(introText: string, stripMarkdown: boolean): string[] {
  const lines = introText
    .replace(/\r\n/g, "\n")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const bubbles: string[] = [];
  for (const line of lines) {
    const cleaned = cleanTextBubble(line, stripMarkdown);
    if (!cleaned) continue;
    if (ROLEPLAY_ACTION_LINE_RE.test(cleaned)) {
      bubbles.push(cleaned);
      continue;
    }
    const greetMatch = /^([^!！]{4,20}[!！])\s*(.{6,})$/.exec(cleaned);
    if (greetMatch) {
      bubbles.push(greetMatch[1]!.trim(), greetMatch[2]!.trim());
    } else {
      bubbles.push(cleaned);
    }
  }
  return bubbles;
}

/**
 * Detects whether a plain reply without explicit `<<<CARD>>>` tags is a structured report,
 * table, or key-value spec sheet (such as system hardware specs or workspace status) and
 * cleanly separates its conversational lead-in from the card body.
 */
export function detectImplicitStructuredReport(
  rawText: string,
): { readonly intro: string; readonly reportMarkdown: string } | null {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (normalized.length < 85) return null;

  const lines = normalized.split("\n");
  let firstSectionIdx = -1;
  let firstKvBulletIdx = -1;
  let sectionHeadingCount = 0;
  let bulletCount = 0;
  let kvSpecLineCount = 0;
  let hasTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;

    if (SECTION_HEADING_LINE_RE.test(line)) {
      if (firstSectionIdx === -1) firstSectionIdx = i;
      sectionHeadingCount += 1;
    } else if (TABLE_SEP_LINE_RE.test(line) && i > 0 && (lines[i - 1] ?? "").includes("|")) {
      if (firstSectionIdx === -1) firstSectionIdx = i - 1;
      hasTable = true;
    } else if (BULLET_LINE_RE.test(line)) {
      bulletCount += 1;
      if (KV_SPEC_LINE_RE.test(line) || KV_GROUP_HEADER_RE.test(line)) {
        kvSpecLineCount += 1;
        if (firstKvBulletIdx === -1) firstKvBulletIdx = i;
      } else if (firstKvBulletIdx === -1 && bulletCount === 1) {
        firstKvBulletIdx = i;
      }
    } else if (KV_SPEC_LINE_RE.test(line) && !ROLEPLAY_ACTION_LINE_RE.test(line)) {
      kvSpecLineCount += 1;
      if (firstKvBulletIdx === -1) firstKvBulletIdx = i;
    }
  }

  const isMultiSectionReport =
    (sectionHeadingCount >= 2 && bulletCount >= 2) ||
    (sectionHeadingCount >= 2 && normalized.length >= 160) ||
    (hasTable && normalized.length >= 90) ||
    (sectionHeadingCount >= 1 && bulletCount >= 3 && normalized.length >= 130);

  const isSpecOrChecklistCard =
    (kvSpecLineCount >= 3 && normalized.length >= 85) ||
    (bulletCount >= 4 && normalized.length >= 120);

  if (!isMultiSectionReport && !isSpecOrChecklistCard) {
    return null;
  }

  const startIdx =
    firstSectionIdx >= 0 && (firstKvBulletIdx < 0 || firstSectionIdx <= firstKvBulletIdx)
      ? firstSectionIdx
      : firstKvBulletIdx;

  if (startIdx < 0) {
    return null;
  }

  const intro = lines.slice(0, startIdx).join("\n").trim();
  const reportMarkdown = lines.slice(startIdx).join("\n").trim();
  if (reportMarkdown.length < 65) {
    return null;
  }
  return { intro, reportMarkdown };
}

function splitAutoConversationalSegment(
  rawSegment: string,
  stripMd: boolean,
  maxBubbles: number,
): string[] {
  const trimmed = rawSegment.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];

  const atomicBlocks: string[] = [];
  FENCED_CODE_OR_TABLE_RE.lastIndex = 0;
  const shielded = trimmed.replace(FENCED_CODE_OR_TABLE_RE, (match) => {
    const token = `__PMX_ATOMIC_${atomicBlocks.length}__`;
    atomicBlocks.push(match.trim());
    return `\n\n${token}\n\n`;
  });

  const rawParagraphs = shielded
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const expanded: string[] = [];
  for (const para of rawParagraphs) {
    const atomicMatch = /^__PMX_ATOMIC_(\d+)__$/.exec(para);
    if (atomicMatch) {
      const restoredAtomic = atomicBlocks[Number(atomicMatch[1])] ?? "";
      const cleanedAtomic = cleanTextBubble(restoredAtomic, stripMd);
      if (cleanedAtomic) {
        expanded.push(cleanedAtomic);
      }
      continue;
    }
    // Separate standalone `*action*` lines from dialogue so roleplay actions never glue onto speech.
    const lines = para
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const subBlocks: string[] = [];
    let proseAccum: string[] = [];
    for (const line of lines) {
      if (ROLEPLAY_ACTION_LINE_RE.test(line)) {
        if (proseAccum.length > 0) {
          subBlocks.push(proseAccum.join("\n"));
          proseAccum = [];
        }
        subBlocks.push(line);
      } else {
        proseAccum.push(line);
      }
    }
    if (proseAccum.length > 0) {
      subBlocks.push(proseAccum.join("\n"));
    }

    for (const block of subBlocks) {
      const cleaned = cleanTextBubble(block, stripMd);
      if (!cleaned) continue;

      if (
        ROLEPLAY_ACTION_LINE_RE.test(cleaned) ||
        cleaned.length <= AUTO_SPLIT_PARAGRAPH_THRESHOLD ||
        cleaned.includes("\n") ||
        /^[-*•·]\s+/.test(cleaned)
      ) {
        expanded.push(cleaned);
        continue;
      }

      const sentences = splitSentencesOutsideEnclosures(cleaned);
      if (sentences.length <= 1) {
        expanded.push(cleaned);
      } else {
        expanded.push(...packSentencesNaturally(sentences));
      }
    }
  }

  if (expanded.length <= 1) {
    return expanded;
  }

  // Merge tiny isolated non-action fragments (< 8 chars or pure kaomoji) cleanly without
  // bloating an already full bubble.
  const merged: string[] = [];
  let pendingTinyPrefix = "";
  for (const bubble of expanded) {
    const isAction = ROLEPLAY_ACTION_LINE_RE.test(bubble);
    const isKaomoji = KAOMOJI_ONLY_RE.test(bubble);
    const isTinyFragment = !isAction && (bubble.length < 8 || isKaomoji);

    if (isAction) {
      if (pendingTinyPrefix) {
        merged.push(pendingTinyPrefix);
        pendingTinyPrefix = "";
      }
      merged.push(bubble);
      continue;
    }

    if (pendingTinyPrefix) {
      const combined = `${pendingTinyPrefix}${KAOMOJI_ONLY_RE.test(pendingTinyPrefix) ? " " : ""}${bubble}`;
      pendingTinyPrefix = "";
      merged.push(combined);
      continue;
    }

    if (isTinyFragment) {
      const prev = merged.length > 0 ? merged[merged.length - 1]! : undefined;
      if (
        prev !== undefined &&
        !ROLEPLAY_ACTION_LINE_RE.test(prev) &&
        (isKaomoji || prev.length + bubble.length <= TARGET_BUBBLE_CHARS + 12)
      ) {
        merged[merged.length - 1] = `${prev}${isKaomoji ? " " : "\n"}${bubble}`;
      } else if (prev !== undefined && !ROLEPLAY_ACTION_LINE_RE.test(prev)) {
        merged.push(bubble);
      } else {
        // Tiny interjection right at start or right after `*action*` -> attach onto next dialogue bubble!
        pendingTinyPrefix = bubble;
      }
    } else {
      merged.push(bubble);
    }
  }
  if (pendingTinyPrefix) {
    merged.push(pendingTinyPrefix);
  }

  return balanceAutoBubbles(merged, maxBubbles);
}

/**
 * Splits a natural conversational block without mechanical comma/mid-parenthesis chopping
 * and without dumping trailing bubbles into one giant wall-of-text bubble.
 * - Honors explicit `<<<MSG>>>` delimiters written by the Agent (both standalone-line & inline),
 *   while still cleanly detaching standalone `*action*\n\n对话` or overly massive unsplit chunks.
 * - Without `<<<MSG>>>`, preserves `*action*` lines and paragraph breaks, splits long
 *   multi-sentence prose paragraphs at enclosure-safe sentence boundaries, merges tiny
 *   isolated interjections/kaomoji into their companion bubble, and balances cleanly.
 */
function splitConversationalBlock(
  rawBlock: string,
  options?: BuildQqDeliveryPlanOptions,
): string[] {
  const stripMd = options?.stripMarkdown !== false;
  const allowMulti = options?.enableMultiSegment !== false;
  const trimmed = rawBlock.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];

  // 1. Agent explicitly chose bubble breaks with `<<<MSG>>>` -> honor primary intent!
  if (trimmed.includes(QQ_MSG_SPLIT_TOKEN)) {
    MSG_SPLIT_RE.lastIndex = 0;
    const rawExplicitParts = trimmed
      .split(MSG_SPLIT_RE)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (!allowMulti) {
      const combined = rawExplicitParts
        .map((part) => cleanTextBubble(part, stripMd))
        .filter((part) => part.length > 0);
      return combined.length > 1 ? [combined.join("\n\n")] : combined;
    }
    const resolved: string[] = [];
    for (const rawPart of rawExplicitParts) {
      const cleaned = cleanTextBubble(rawPart, stripMd);
      if (!cleaned) continue;
      // Preserve intentional short/tight explicit bubbles 1:1; only gently split if an explicit
      // chunk still lumps a standalone `*action*` + `\n\n` dialogue or exceeds EXPLICIT_CHUNK_OVERFLOW_CHARS.
      const hasActionParagraphSplit =
        cleaned.includes("\n\n") &&
        cleaned.split(/\n{2,}/).some((para) => ROLEPLAY_ACTION_LINE_RE.test(para.trim()));
      const isOverstuffedProse =
        cleaned.length > EXPLICIT_CHUNK_OVERFLOW_CHARS &&
        !cleaned.includes("```") &&
        !/^\s*[-*•·]\s+/m.test(cleaned);
      if (hasActionParagraphSplit || isOverstuffedProse) {
        resolved.push(...splitAutoConversationalSegment(rawPart, stripMd, 4));
      } else {
        resolved.push(cleaned);
      }
    }
    return resolved;
  }

  if (!allowMulti) {
    const single = cleanTextBubble(trimmed, stripMd);
    return single ? [single] : [];
  }

  // 2. No explicit `<<<MSG>>>`: preserve `*action*`, paragraph breaks, and natural sentence cadence.
  return splitAutoConversationalSegment(trimmed, stripMd, MAX_AUTO_BUBBLES);
}

type RawDeliveryItem =
  | { kind: "text"; text: string }
  | { kind: "report_card"; markdown: string; plainFallback: string; title?: string }
  | { kind: "html_card"; html: string; plainFallback: string; title?: string }
  | { kind: "attachment"; path: string }
  | { kind: "forward"; title: string; nodes: QqForwardNodePlan[]; plainFallback: string };

const IMAGE_ATTACHMENT_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

function parseExplicitForwardBlock(
  rawBody: string,
  title: string,
  options?: BuildQqDeliveryPlanOptions,
): { forwardItem: Extract<RawDeliveryItem, { kind: "forward" }>; nonImageAttachments: string[] } {
  const defaultSender = options?.defaultSenderName?.trim() || "主秘书";
  const allowAttach = options?.enableAttachments === true;
  const allowCards = options?.enableReportCards !== false;
  const nonImageAttachments: string[] = [];
  const nodes: QqForwardNodePlan[] = [];

  const pushNodeBody = (senderName: string, bodyRaw: string): void => {
    let body = bodyRaw.trim();
    if (!body) return;
    const nodeAttachments: string[] = [];
    QQ_ATTACH_TOKEN_RE.lastIndex = 0;
    body = body
      .replace(QQ_ATTACH_TOKEN_RE, (_m, p: string) => {
        const cleaned = p.trim();
        if (allowAttach && cleaned.length > 0 && nodeAttachments.length < 8) {
          nodeAttachments.push(cleaned);
        }
        return "";
      })
      .trim();

    CARD_OR_HTML_BLOCK_RE.lastIndex = 0;
    if (allowCards && CARD_OR_HTML_BLOCK_RE.test(body)) {
      CARD_OR_HTML_BLOCK_RE.lastIndex = 0;
      let cursor = 0;
      let m: RegExpExecArray | null;
      while ((m = CARD_OR_HTML_BLOCK_RE.exec(body)) !== null) {
        const before = body.slice(cursor, m.index).trim();
        if (before) {
          nodes.push({ senderName, text: sanitizeInternalPrismuxLinks(before) });
        }
        const tagKind = (m[1] ?? "CARD").toUpperCase();
        const inner = (m[2] ?? "").trim();
        if (inner) {
          if (tagKind === "HTML_CARD") {
            nodes.push({ senderName, htmlCard: inner, title });
          } else {
            nodes.push({
              senderName,
              reportCardMarkdown: sanitizeInternalPrismuxLinks(inner),
              title,
            });
          }
        }
        cursor = m.index + m[0].length;
      }
      const after = body.slice(cursor).trim();
      if (after) {
        nodes.push({ senderName, text: sanitizeInternalPrismuxLinks(after) });
      }
    } else if (body.length > 0) {
      nodes.push({ senderName, text: sanitizeInternalPrismuxLinks(body) });
    }

    for (const attPath of nodeAttachments) {
      if (IMAGE_ATTACHMENT_EXT_RE.test(attPath)) {
        nodes.push({ senderName, attachmentPath: attPath });
      } else {
        nonImageAttachments.push(attPath);
      }
    }
  };

  FORWARD_NODE_SPLIT_RE.lastIndex = 0;
  const nodeMatches: Array<{ index: number; end: number; sender?: string }> = [];
  let nm: RegExpExecArray | null;
  while ((nm = FORWARD_NODE_SPLIT_RE.exec(rawBody)) !== null) {
    nodeMatches.push({
      index: nm.index,
      end: nm.index + nm[0].length,
      sender: nm[1]?.trim() || undefined,
    });
  }

  if (nodeMatches.length > 0) {
    const leading = rawBody.slice(0, nodeMatches[0]!.index).trim();
    if (leading) {
      pushNodeBody(defaultSender, leading);
    }
    for (let i = 0; i < nodeMatches.length; i += 1) {
      const cur = nodeMatches[i]!;
      const nextIdx = i + 1 < nodeMatches.length ? nodeMatches[i + 1]!.index : rawBody.length;
      const chunk = rawBody.slice(cur.end, nextIdx).trim();
      pushNodeBody(cur.sender || defaultSender, chunk);
    }
  } else {
    const parts = rawBody.includes(QQ_MSG_SPLIT_TOKEN)
      ? rawBody
          .split(MSG_SPLIT_RE)
          .map((p) => p.trim())
          .filter(Boolean)
      : rawBody
          .split(/\n{2,}/)
          .map((p) => p.trim())
          .filter(Boolean);
    for (const part of parts) {
      pushNodeBody(defaultSender, part);
    }
  }

  if (nodes.length === 0) {
    nodes.push({ senderName: defaultSender, text: title });
  }

  const plainFallback = [
    `【${title}】`,
    ...nodes
      .map((n) => {
        if (n.text) return n.text;
        if (n.reportCardMarkdown) return cleanTextBubble(n.reportCardMarkdown, true);
        if (n.htmlCard) return htmlToPlainFallback(n.htmlCard);
        if (n.attachmentPath) return `[图片附件]`;
        return "";
      })
      .filter(Boolean),
  ].join("\n\n");

  return {
    forwardItem: {
      kind: "forward",
      title,
      nodes,
      plainFallback,
    },
    nonImageAttachments,
  };
}

function inferAutoForwardTitle(rawText: string, options?: BuildQqDeliveryPlanOptions): string {
  if (options?.forwardTitle?.trim()) {
    return options.forwardTitle.trim();
  }
  const headingMatch = /^\s*#{1,4}\s+([^\r\n]{2,40})/m.exec(rawText);
  if (headingMatch?.[1]) {
    return headingMatch[1].replace(/[*`]/g, "").trim();
  }
  const bracketMatch = /【([^】\r\n]{2,36})】/.exec(rawText);
  if (bracketMatch?.[1]) {
    return bracketMatch[1].trim();
  }
  if (/```/.test(rawText)) {
    return `${options?.defaultSenderName?.trim() || "主秘书"} · 代码与演示记录`;
  }
  return `${options?.defaultSenderName?.trim() || "主秘书"} · 完整回复记录`;
}

function shouldAutoWrapAsForward(
  items: readonly RawDeliveryItem[],
  rawText: string,
  options?: BuildQqDeliveryPlanOptions,
): boolean {
  if (items.some((item) => item.kind === "forward")) {
    return false;
  }
  if (options?.deliveryMode === "forward") {
    return true;
  }
  if (options?.deliveryMode === "text" || options?.deliveryMode === "card") {
    return false;
  }
  const nonEmptyLines = rawText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean).length;
  const hasCodeFence = /```[\s\S]*?```/.test(rawText);
  const textBubbles = items.filter((i) => i.kind === "text");
  const visualItems = items.filter(
    (i) =>
      i.kind === "report_card" ||
      i.kind === "html_card" ||
      (i.kind === "attachment" && IMAGE_ATTACHMENT_EXT_RE.test(i.path)),
  );
  const totalTextChars = textBubbles.reduce((acc, i) => acc + i.text.length, 0);

  if (options?.channel === "group") {
    if (hasCodeFence && rawText.length >= 180) return true;
    if (rawText.length >= 320 || nonEmptyLines >= 9) return true;
    if (textBubbles.length >= 5) return true;
    if (visualItems.length >= 3) return true;
    if (visualItems.length >= 1 && totalTextChars >= 180) return true;
    return false;
  }

  // Private DM: only auto-pack truly huge code/log walls when deliveryMode is explicitly "auto"
  if (options?.channel === "private" && options?.deliveryMode === "auto") {
    if (hasCodeFence && rawText.length >= 600 && nonEmptyLines >= 16) return true;
    if (rawText.length >= 900 && nonEmptyLines >= 20 && visualItems.length === 0) return true;
  }
  return false;
}

function packItemsIntoForward(
  items: readonly RawDeliveryItem[],
  rawText: string,
  options?: BuildQqDeliveryPlanOptions,
): RawDeliveryItem[] {
  const defaultSender = options?.defaultSenderName?.trim() || "主秘书";
  const title = inferAutoForwardTitle(rawText, options);
  const nodes: QqForwardNodePlan[] = [];
  const trailingNonImageFiles: RawDeliveryItem[] = [];

  const hasCodeFence = /```[\s\S]*?```/.test(rawText);
  if (hasCodeFence && !items.some((i) => i.kind === "report_card" || i.kind === "html_card")) {
    // Preserve code blocks neatly inside separate forward nodes instead of stripping code formatting!
    const parts = sanitizeInternalPrismuxLinks(rawText)
      .split(/(```[\s\S]*?```)/g)
      .map((p) => p.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.startsWith("```")) {
        nodes.push({ senderName: `${defaultSender} · 代码`, text: part });
      } else {
        for (const para of part
          .split(/\n{2,}/)
          .map((p) => p.trim())
          .filter(Boolean)) {
          const cleaned = cleanTextBubble(para, options?.stripMarkdown !== false);
          if (cleaned) nodes.push({ senderName: defaultSender, text: cleaned });
        }
      }
    }
    for (const item of items) {
      if (item.kind === "attachment") {
        if (IMAGE_ATTACHMENT_EXT_RE.test(item.path)) {
          nodes.push({ senderName: defaultSender, attachmentPath: item.path });
        } else {
          trailingNonImageFiles.push(item);
        }
      }
    }
  } else {
    for (const item of items) {
      if (item.kind === "text") {
        nodes.push({ senderName: defaultSender, text: item.text });
      } else if (item.kind === "report_card") {
        nodes.push({
          senderName: defaultSender,
          reportCardMarkdown: item.markdown,
          ...(item.title ? { title: item.title } : {}),
        });
      } else if (item.kind === "html_card") {
        nodes.push({
          senderName: defaultSender,
          htmlCard: item.html,
          ...(item.title ? { title: item.title } : {}),
        });
      } else if (item.kind === "attachment") {
        if (IMAGE_ATTACHMENT_EXT_RE.test(item.path)) {
          nodes.push({ senderName: defaultSender, attachmentPath: item.path });
        } else {
          trailingNonImageFiles.push(item);
        }
      }
    }
  }

  if (nodes.length === 0) {
    return [...items];
  }

  const plainFallback = [
    `【${title}】`,
    ...nodes
      .map((n) => {
        if (n.text) return n.text;
        if (n.reportCardMarkdown) return cleanTextBubble(n.reportCardMarkdown, true);
        if (n.htmlCard) return htmlToPlainFallback(n.htmlCard);
        if (n.attachmentPath) return "[图片附件]";
        return "";
      })
      .filter(Boolean),
  ].join("\n\n");

  return [
    {
      kind: "forward",
      title,
      nodes,
      plainFallback,
    },
    ...trailingNonImageFiles,
  ];
}

/**
 * Builds an ordered Agent-driven QQ delivery plan containing natural text bubbles,
 * native merged-forward chat records (`<<<FORWARD>>>` or anti-spam auto-wrapping),
 * auto-rendered Markdown/spec HTML+SVG cards, Agent-authored custom `<<<HTML_CARD>>>` cards,
 * and owner-authorized file attachments.
 */
export function buildQqDeliveryPlan(
  rawReply: string,
  options?: BuildQqDeliveryPlanOptions,
): QqDeliveryItem[] {
  let strippedThinking = rawReply
    .replace(THINKING_BLOCK_RE, "")
    .replace(CONTROL_TOKEN_RE, "")
    .replace(/\r\n/g, "\n")
    .trim();

  const stripMd = options?.stripMarkdown !== false;
  const allowCards = options?.enableReportCards !== false;
  let items: RawDeliveryItem[] = [];

  // Path 0: Explicit `<<<FORWARD:标题>>>...<<<END_FORWARD>>>` merged-forward chat record.
  const forwardBlockRe = new RegExp(FORWARD_BLOCK_RE.source, "gi");
  if (forwardBlockRe.test(strippedThinking)) {
    forwardBlockRe.lastIndex = 0;
    let cursor = 0;
    let match: RegExpExecArray | null;
    const deferredNonImageAttachments: string[] = [];
    while ((match = forwardBlockRe.exec(strippedThinking)) !== null) {
      const before = strippedThinking.slice(cursor, match.index).trim();
      if (before.length > 0) {
        const beforePlan = buildQqDeliveryPlan(before, {
          ...options,
          deliveryMode: "text",
        });
        for (const sub of beforePlan) {
          if (sub.kind === "text") items.push({ kind: "text", text: sub.text });
          else if (sub.kind === "attachment") items.push({ kind: "attachment", path: sub.path });
          else if (sub.kind === "report_card") {
            items.push({
              kind: "report_card",
              markdown: sub.markdown,
              plainFallback: sub.plainFallback,
              ...(sub.title ? { title: sub.title } : {}),
            });
          } else if (sub.kind === "html_card") {
            items.push({
              kind: "html_card",
              html: sub.html,
              plainFallback: sub.plainFallback,
              ...(sub.title ? { title: sub.title } : {}),
            });
          }
        }
      }
      const title =
        match[1]?.trim() ||
        options?.forwardTitle?.trim() ||
        `${options?.defaultSenderName?.trim() || "主秘书"} · 聊天记录`;
      const body = (match[2] ?? "").trim();
      const parsed = parseExplicitForwardBlock(body, title, options);
      items.push(parsed.forwardItem);
      deferredNonImageAttachments.push(...parsed.nonImageAttachments);
      cursor = match.index + match[0].length;
    }
    const after = strippedThinking.slice(cursor).trim();
    if (after.length > 0) {
      const afterPlan = buildQqDeliveryPlan(after, {
        ...options,
        deliveryMode: "text",
      });
      for (const sub of afterPlan) {
        if (sub.kind === "text") items.push({ kind: "text", text: sub.text });
        else if (sub.kind === "attachment") items.push({ kind: "attachment", path: sub.path });
        else if (sub.kind === "report_card") {
          items.push({
            kind: "report_card",
            markdown: sub.markdown,
            plainFallback: sub.plainFallback,
            ...(sub.title ? { title: sub.title } : {}),
          });
        } else if (sub.kind === "html_card") {
          items.push({
            kind: "html_card",
            html: sub.html,
            plainFallback: sub.plainFallback,
            ...(sub.title ? { title: sub.title } : {}),
          });
        }
      }
    }
    for (const p of deferredNonImageAttachments) {
      items.push({ kind: "attachment", path: p });
    }
  } else {
    const inlineAttachmentPaths: string[] = [];
    QQ_ATTACH_TOKEN_RE.lastIndex = 0;
    strippedThinking = strippedThinking
      .replace(QQ_ATTACH_TOKEN_RE, (_match, rawPath: string) => {
        const cleaned = rawPath.trim();
        if (
          options?.enableAttachments === true &&
          cleaned.length > 0 &&
          inlineAttachmentPaths.length < 8
        ) {
          inlineAttachmentPaths.push(cleaned);
        }
        return "";
      })
      .trim();

    if (!strippedThinking && inlineAttachmentPaths.length === 0) {
      return [];
    }

    // Path 1: Agent explicitly wrapped one or more `<<<CARD>>>` or `<<<HTML_CARD>>>` blocks.
    const cardBlockRe = new RegExp(CARD_OR_HTML_BLOCK_RE.source, "gi");
    if (allowCards && cardBlockRe.test(strippedThinking)) {
      cardBlockRe.lastIndex = 0;
      let cursor = 0;
      let match: RegExpExecArray | null;
      while ((match = cardBlockRe.exec(strippedThinking)) !== null) {
        const before = strippedThinking.slice(cursor, match.index).trim();
        if (before.length > 0) {
          for (const bubble of splitConversationalBlock(before, options)) {
            items.push({ kind: "text", text: bubble });
          }
        }
        const tagKind = (match[1] ?? "CARD").toUpperCase();
        const body = (match[2] ?? "").trim();
        if (body.length > 0) {
          if (tagKind === "HTML_CARD") {
            items.push({
              kind: "html_card",
              html: body,
              plainFallback: htmlToPlainFallback(body),
              ...(options?.reportCardTitle ? { title: options.reportCardTitle } : {}),
            });
          } else {
            const cardMd = sanitizeInternalPrismuxLinks(body).trim();
            const cardTitle = inferReportCardTitle(cardMd, options?.reportCardTitle);
            items.push({
              kind: "report_card",
              markdown: cardMd,
              plainFallback: cleanTextBubble(cardMd, true),
              ...(cardTitle ? { title: cardTitle } : {}),
            });
          }
        }
        cursor = match.index + match[0].length;
      }
      const after = strippedThinking.slice(cursor).trim();
      if (after.length > 0) {
        for (const bubble of splitConversationalBlock(after, options)) {
          items.push({ kind: "text", text: bubble });
        }
      }
    } else if (allowCards) {
      // Path 2: Auto-detect structured reports, tables, or key-value spec sheets (e.g. hardware specs).
      const implicit = detectImplicitStructuredReport(strippedThinking);
      if (implicit) {
        if (implicit.intro.length > 0) {
          const introBubbles = implicit.intro.includes(QQ_MSG_SPLIT_TOKEN)
            ? splitConversationalBlock(implicit.intro, options)
            : options?.enableMultiSegment !== false
              ? splitConversationalIntro(implicit.intro, stripMd)
              : [cleanTextBubble(implicit.intro, stripMd)].filter(Boolean);
          for (const bubble of introBubbles) {
            items.push({ kind: "text", text: bubble });
          }
        }
        const cardMd = sanitizeInternalPrismuxLinks(implicit.reportMarkdown);
        const cardTitle = inferReportCardTitle(cardMd, options?.reportCardTitle);
        items.push({
          kind: "report_card",
          markdown: cardMd,
          plainFallback: cleanTextBubble(cardMd, true),
          ...(cardTitle ? { title: cardTitle } : {}),
        });
      } else {
        for (const bubble of splitConversationalBlock(strippedThinking, options)) {
          items.push({ kind: "text", text: bubble });
        }
      }
    } else {
      // Cards disabled: strip any card tags and treat as conversational prose.
      const unwrapped = strippedThinking
        .replace(/<<<HTML_CARD>>>([\s\S]*?)<<<END_HTML_CARD>>>/gi, (_m, inner: string) =>
          htmlToPlainFallback(inner),
        )
        .replace(/<<<(?:END_)?(?:HTML_)?CARD>>>/gi, "");
      for (const bubble of splitConversationalBlock(unwrapped, options)) {
        items.push({ kind: "text", text: bubble });
      }
    }

    for (const attPath of inlineAttachmentPaths) {
      items.push({ kind: "attachment", path: attPath });
    }

    // Smart anti-spam auto-packing into a native QQ merged-forward chat record when appropriate.
    if (shouldAutoWrapAsForward(items, strippedThinking, options)) {
      items = packItemsIntoForward(items, strippedThinking, options);
    }
  }

  return items.map((item, idx) => {
    const textSample = item.kind === "text" ? item.text : "";
    const charLen = item.kind === "text" ? item.text.length : 48;
    const delayMs = computeBubbleDelay(textSample, charLen, idx, options);
    if (item.kind === "text") {
      return { kind: "text", text: item.text, delayMs };
    }
    if (item.kind === "attachment") {
      return { kind: "attachment", path: item.path, delayMs };
    }
    if (item.kind === "forward") {
      return {
        kind: "forward",
        title: item.title,
        nodes: item.nodes,
        plainFallback: item.plainFallback,
        delayMs,
      };
    }
    if (item.kind === "html_card") {
      return {
        kind: "html_card",
        html: item.html,
        plainFallback: item.plainFallback,
        ...(item.title ? { title: item.title } : {}),
        delayMs,
      };
    }
    return {
      kind: "report_card",
      markdown: item.markdown,
      plainFallback: item.plainFallback,
      ...(item.title ? { title: item.title } : {}),
      delayMs,
    };
  });
}
