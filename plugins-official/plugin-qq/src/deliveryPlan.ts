import { humanizeReplyText } from "./humanize.js";
import { sanitizeInternalPrismuxLinks } from "./reportCardRenderer.js";

export const QQ_MSG_SPLIT_TOKEN = "<<<MSG>>>";
export const QQ_CARD_OPEN_TOKEN = "<<<CARD>>>";
export const QQ_CARD_CLOSE_TOKEN = "<<<END_CARD>>>";
export const QQ_HTML_CARD_OPEN_TOKEN = "<<<HTML_CARD>>>";
export const QQ_HTML_CARD_CLOSE_TOKEN = "<<<END_HTML_CARD>>>";
export const QQ_ATTACH_TOKEN_RE = /<<<ATTACH:([^>\r\n]+)>>>/gi;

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
    };

export interface BuildQqDeliveryPlanOptions {
  /** Allow multi-bubble delivery (honoring Agent's `<<<MSG>>>` / natural conversational breaks). */
  readonly enableMultiSegment?: boolean;
  /** Strip Markdown symbols from plain conversational text bubbles. */
  readonly stripMarkdown?: boolean;
  /** Render explicit `<<<CARD>>>` / `<<<HTML_CARD>>>` or auto-detected structured reports/specs as PNG cards. */
  readonly enableReportCards?: boolean;
  /** Extract `<<<ATTACH:path>>>` inline file attachments (owner private DM ONLY; NEVER enable for groups). */
  readonly enableAttachments?: boolean;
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
const CONTROL_TOKEN_RE = /\[(?:SILENT|REPLY|REACT:[^\]]*|STICKER:[^\]]*)\]/gi;
const CARD_OR_HTML_BLOCK_RE =
  /<<<(HTML_CARD|CARD)>>>([\s\S]*?)<<<END_\1>>>/gi;
const MSG_SPLIT_RE = /(?:^|\r?\n)\s*<<<MSG>>>\s*(?:\r?\n|$)/gi;

const SECTION_HEADING_LINE_RE =
  /^(?:#{1,6}\s+.+|(?:\*\*)?\d{1,2}\s*[.、]\s*[^\s].+)$/;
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
const AUTO_SPLIT_PARAGRAPH_THRESHOLD = 70;
const TARGET_BUBBLE_CHARS = 58;
const MAX_BUBBLE_CHARS = 86;

function computeBubbleDelay(
  textSample: string,
  charCount: number,
  index: number,
  options?: BuildQqDeliveryPlanOptions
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
  const punctuationPause =
    /[…？?]$/.test(textSample) ? 140 : ROLEPLAY_ACTION_LINE_RE.test(textSample) ? 100 : 0;
  const raw = Math.round((base + Math.min(charCount, 84) * perChar + punctuationPause) * rhythmMultiplier);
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
export function inferReportCardTitle(
  markdown: string,
  defaultTitle?: string
): string | undefined {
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
  const masked = paragraph.replace(
    PROTECTED_PROSE_UNIT_RE,
    (match) => {
      const tokenId = `__PMX_UNIT_${protectedTokens.length}__`;
      protectedTokens.push(match);
      return tokenId;
    }
  );
  const restore = (s: string): string =>
    s.replace(/__PMX_UNIT_(\d+)__/g, (_m, idxStr: string) => protectedTokens[Number(idxStr)] ?? "");

  const splitPass = (
    input: string,
    allowSoftMoodOrCommaBreaks: boolean
  ): string[] => {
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
          (ch === "!" || ch === "?" || ch === ".") &&
          (nextCh === undefined || /\s/.test(nextCh));
        const isSoftClausePause =
          allowSoftMoodOrCommaBreaks &&
          buf.length >= 22 &&
          (ch === "；" ||
            ch === ";" ||
            ch === "，" ||
            (/[吧呢呀啦嘛哦哈啊]/.test(ch) &&
              nextCh !== undefined &&
              /[\s、，,]/.test(nextCh)));

        if (isCjkTerminator || isAsciiTerminator || isSoftClausePause) {
          while (
            i + 1 < input.length &&
            /[。！？!?～~…，,；;）)」』”"\]】]/.test(input[i + 1]!)
          ) {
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
  // If a single long run-on sentence (> AUTO_SPLIT_PARAGRAPH_THRESHOLD) has no sentence-ending
  // punctuation, gently break at Chinese mood-particle / top-level comma pauses.
  if (primary.length === 1 && paragraph.length > AUTO_SPLIT_PARAGRAPH_THRESHOLD) {
    const soft = splitPass(masked, true);
    if (soft.length > 1) {
      return soft;
    }
  }
  return primary;
}

/**
 * Packs complete sentences of a long casual paragraph into comfortable human-paced chat bubbles
 * (avoiding both 1-giant-lump dumps and choppy 3-char spam bubbles).
 */
function packSentencesNaturally(sentences: ReadonlyArray<string>): string[] {
  if (sentences.length <= 1) {
    return [...sentences];
  }

  // First glue trailing kaomoji / tiny sound-effect / short tail interjections to their neighbor.
  const cohesive: string[] = [];
  for (const s of sentences) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    const isTinyTail =
      KAOMOJI_ONLY_RE.test(trimmed) ||
      (trimmed.length <= 12 && /^(?:呼噜|呜|唔|嗯|哎|呀|啦|喵|晚安|早安|好的|收到)/.test(trimmed));
    if (isTinyTail && cohesive.length > 0 && cohesive[cohesive.length - 1]!.length + trimmed.length <= MAX_BUBBLE_CHARS) {
      const prev = cohesive[cohesive.length - 1]!;
      const sep = /[a-zA-Z0-9~～!！?？。…]$/.test(prev) && !/^[~～!！?？。…]/.test(trimmed) ? " " : "";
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
    const combinedLen = current.length + 1 + unit.length;
    if (
      (current.length < 22 && combinedLen <= MAX_BUBBLE_CHARS) ||
      (combinedLen <= TARGET_BUBBLE_CHARS && unit.length <= 24)
    ) {
      current = `${current} ${unit}`;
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
      const actionPenalty = ROLEPLAY_ACTION_LINE_RE.test(a) || ROLEPLAY_ACTION_LINE_RE.test(b) ? 60 : 0;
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
  rawText: string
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

/**
 * Splits a natural conversational block without mechanical comma/mid-parenthesis chopping
 * and without dumping trailing bubbles into one giant wall-of-text bubble.
 * - Honors explicit `<<<MSG>>>` delimiters written by the Agent 1:1.
 * - Without `<<<MSG>>>`, preserves `*action*` lines and paragraph breaks, splits long
 *   multi-sentence prose paragraphs at enclosure-safe sentence boundaries, merges tiny
 *   isolated interjections/kaomoji into their companion bubble, and balances cleanly.
 */
function splitConversationalBlock(
  rawBlock: string,
  options?: BuildQqDeliveryPlanOptions
): string[] {
  const stripMd = options?.stripMarkdown !== false;
  const allowMulti = options?.enableMultiSegment !== false;
  const trimmed = rawBlock.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];

  // 1. Agent explicitly chose bubble breaks with `<<<MSG>>>` -> honor exact choice 1:1!
  if (trimmed.includes(QQ_MSG_SPLIT_TOKEN)) {
    const explicitParts = trimmed
      .split(MSG_SPLIT_RE)
      .map((part) => cleanTextBubble(part, stripMd))
      .filter((part) => part.length > 0);
    if (!allowMulti && explicitParts.length > 1) {
      return [explicitParts.join("\n\n")];
    }
    return explicitParts;
  }

  if (!allowMulti) {
    const single = cleanTextBubble(trimmed, stripMd);
    return single ? [single] : [];
  }

  // 2. No explicit `<<<MSG>>>`: protect fenced code blocks & Markdown pipe tables atomically,
  //    then separate paragraphs & standalone `*action*` lines and naturally split long prose paragraphs.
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
    // Check if the paragraph starts with a standalone `*action*` line followed by dialogue on next line
    const lines = para.split("\n").map((l) => l.trim()).filter(Boolean);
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

  // Merge tiny isolated non-action fragments (< 10 chars, e.g. `唔唔……`, `(//ฅωฅ//)`) cleanly.
  const merged: string[] = [];
  let pendingTinyPrefix = "";
  for (const bubble of expanded) {
    const isAction = ROLEPLAY_ACTION_LINE_RE.test(bubble);
    const isTinyFragment = !isAction && (bubble.length < 10 || KAOMOJI_ONLY_RE.test(bubble));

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
      if (
        merged.length > 0 &&
        !ROLEPLAY_ACTION_LINE_RE.test(merged[merged.length - 1]!)
      ) {
        const prev = merged[merged.length - 1]!;
        merged[merged.length - 1] = `${prev}${KAOMOJI_ONLY_RE.test(bubble) ? " " : "\n"}${bubble}`;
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

  return balanceAutoBubbles(merged, MAX_AUTO_BUBBLES);
}

/**
 * Builds an ordered Agent-driven QQ delivery plan containing natural text bubbles,
 * auto-rendered Markdown/spec HTML+SVG cards, and Agent-authored custom `<<<HTML_CARD>>>` cards.
 */
export function buildQqDeliveryPlan(
  rawReply: string,
  options?: BuildQqDeliveryPlanOptions
): QqDeliveryItem[] {
  let strippedThinking = rawReply
    .replace(THINKING_BLOCK_RE, "")
    .replace(CONTROL_TOKEN_RE, "")
    .replace(/\r\n/g, "\n")
    .trim();

  const inlineAttachmentPaths: string[] = [];
  QQ_ATTACH_TOKEN_RE.lastIndex = 0;
  strippedThinking = strippedThinking
    .replace(QQ_ATTACH_TOKEN_RE, (_match, rawPath: string) => {
      const cleaned = rawPath.trim();
      if (options?.enableAttachments === true && cleaned.length > 0 && inlineAttachmentPaths.length < 8) {
        inlineAttachmentPaths.push(cleaned);
      }
      return "";
    })
    .trim();

  if (!strippedThinking && inlineAttachmentPaths.length === 0) {
    return [];
  }

  const stripMd = options?.stripMarkdown !== false;
  const allowCards = options?.enableReportCards !== false;
  const items: Array<
    | { kind: "text"; text: string }
    | { kind: "report_card"; markdown: string; plainFallback: string; title?: string }
    | { kind: "html_card"; html: string; plainFallback: string; title?: string }
    | { kind: "attachment"; path: string }
  > = [];

  // Path 1: Agent explicitly wrapped one or more `<<<CARD>>>` or `<<<HTML_CARD>>>` blocks.
  CARD_OR_HTML_BLOCK_RE.lastIndex = 0;
  if (allowCards && CARD_OR_HTML_BLOCK_RE.test(strippedThinking)) {
    CARD_OR_HTML_BLOCK_RE.lastIndex = 0;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = CARD_OR_HTML_BLOCK_RE.exec(strippedThinking)) !== null) {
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
            ...(options?.reportCardTitle ? { title: options.reportCardTitle } : {})
          });
        } else {
          const cardMd = sanitizeInternalPrismuxLinks(body).trim();
          const cardTitle = inferReportCardTitle(cardMd, options?.reportCardTitle);
          items.push({
            kind: "report_card",
            markdown: cardMd,
            plainFallback: cleanTextBubble(cardMd, true),
            ...(cardTitle ? { title: cardTitle } : {})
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
        ...(cardTitle ? { title: cardTitle } : {})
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
        htmlToPlainFallback(inner)
      )
      .replace(/<<<(?:END_)?(?:HTML_)?CARD>>>/gi, "");
    for (const bubble of splitConversationalBlock(unwrapped, options)) {
      items.push({ kind: "text", text: bubble });
    }
  }

  for (const attPath of inlineAttachmentPaths) {
    items.push({ kind: "attachment", path: attPath });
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
    if (item.kind === "html_card") {
      return {
        kind: "html_card",
        html: item.html,
        plainFallback: item.plainFallback,
        ...(item.title ? { title: item.title } : {}),
        delayMs
      };
    }
    return {
      kind: "report_card",
      markdown: item.markdown,
      plainFallback: item.plainFallback,
      ...(item.title ? { title: item.title } : {}),
      delayMs
    };
  });
}
