import { humanizeReplyText } from "./humanize.js";
import { sanitizeInternalPrismuxLinks } from "./reportCardRenderer.js";

export const QQ_MSG_SPLIT_TOKEN = "<<<MSG>>>";
export const QQ_CARD_OPEN_TOKEN = "<<<CARD>>>";
export const QQ_CARD_CLOSE_TOKEN = "<<<END_CARD>>>";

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
    };

export interface BuildQqDeliveryPlanOptions {
  /** Allow multi-bubble delivery (honoring Agent's `<<<MSG>>>` / natural paragraph breaks). */
  readonly enableMultiSegment?: boolean;
  /** Strip Markdown symbols from plain conversational text bubbles. */
  readonly stripMarkdown?: boolean;
  /** Render explicit `<<<CARD>>>` or auto-detected structured Markdown reports as PNG cards. */
  readonly enableReportCards?: boolean;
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
const CARD_BLOCK_RE = /<<<CARD>>>([\s\S]*?)<<<END_CARD>>>/gi;
const MSG_SPLIT_RE = /(?:^|\r?\n)\s*<<<MSG>>>\s*(?:\r?\n|$)/gi;

const SECTION_HEADING_LINE_RE =
  /^(?:#{1,6}\s+.+|(?:\*\*)?\d{1,2}\s*[.、]\s*[^\s].+)$/;
const BULLET_LINE_RE = /^[-*•·]\s+.+$/;
const TABLE_SEP_LINE_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;

function computeBubbleDelay(
  charCount: number,
  index: number,
  options?: BuildQqDeliveryPlanOptions
): number {
  const base = Math.max(40, Math.floor(options?.baseTypingDelayMs ?? 360));
  const perChar = Math.max(4, Math.floor(options?.perCharDelayMs ?? 24));
  const maxDelay = Math.max(base, Math.floor(options?.maxBubbleDelayMs ?? 1800));
  // First bubble sends promptly; subsequent bubbles simulate natural human pause.
  if (index === 0) {
    return Math.min(maxDelay, Math.round(base * 0.6));
  }
  return Math.min(maxDelay, base + Math.min(charCount, 80) * perChar);
}

function cleanTextBubble(raw: string, stripMarkdown: boolean): string {
  const sanitized = sanitizeInternalPrismuxLinks(raw);
  const humanized = humanizeReplyText(sanitized, { stripMarkdown });
  return humanized.text.trim();
}

/**
 * Splits a conversational intro (before a structured report card) into natural human bubbles
 * WITHOUT chopping short interjections or kaomoji.
 * Example:
 *   `*竖起猫耳，快速翻完手头的工作台面板，乖巧地向主人敬了个礼*\n\n主人晚上好！主秘书「区区」为您汇报当前全局状态喵～`
 * ->
 *   1) `*竖起猫耳，快速翻完手头的工作台面板，乖巧地向主人敬了个礼*`
 *   2) `主人晚上好！`
 *   3) `主秘书「区区」为您汇报当前全局状态喵～`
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
    // Keep pure roleplay action lines (`*...*`) intact as their own natural bubble.
    if (/^\*[^*]+\*$/.test(cleaned)) {
      bubbles.push(cleaned);
      continue;
    }
    // Split a two-part greeting line ONLY when separated by `!`/`！` and both halves are
    // complete utterances (>= 4 chars each), e.g. `主人晚上好！主秘书「区区」为您汇报...`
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
 * Detects whether a plain reply without explicit `<<<CARD>>>` tags is a structured
 * multi-section Markdown report (such as a workspace/session/task status summary) and
 * cleanly separates its conversational lead-in from the report card body.
 */
export function detectImplicitStructuredReport(
  rawText: string
): { readonly intro: string; readonly reportMarkdown: string } | null {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (normalized.length < 110) return null;

  const lines = normalized.split("\n");
  let firstSectionIdx = -1;
  let sectionHeadingCount = 0;
  let bulletCount = 0;
  let hasTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (SECTION_HEADING_LINE_RE.test(line)) {
      if (firstSectionIdx === -1) firstSectionIdx = i;
      sectionHeadingCount += 1;
    } else if (BULLET_LINE_RE.test(line)) {
      bulletCount += 1;
    } else if (TABLE_SEP_LINE_RE.test(line) && i > 0 && (lines[i - 1] ?? "").includes("|")) {
      if (firstSectionIdx === -1) firstSectionIdx = i - 1;
      hasTable = true;
    }
  }

  const isStructuredReport =
    (sectionHeadingCount >= 2 && bulletCount >= 2) ||
    (sectionHeadingCount >= 2 && normalized.length >= 180) ||
    (hasTable && normalized.length >= 120) ||
    (sectionHeadingCount >= 1 && bulletCount >= 4 && normalized.length >= 160);

  if (!isStructuredReport || firstSectionIdx < 0) {
    return null;
  }

  const intro = lines.slice(0, firstSectionIdx).join("\n").trim();
  const reportMarkdown = lines.slice(firstSectionIdx).join("\n").trim();
  if (reportMarkdown.length < 80) {
    return null;
  }
  return { intro, reportMarkdown };
}

/**
 * Splits a natural conversational block without mechanical sentence/comma chopping.
 * - Honors explicit `<<<MSG>>>` delimiters written by the Agent 1:1.
 * - Without `<<<MSG>>>`, preserves paragraph breaks (`\n\n+`) while merging tiny fragments
 *   (< 10 chars, e.g. `呜......` or `(//ฅωฅ//)`) into an adjacent bubble so replies never
 *   shatter into awkward spam bubbles.
 */
function splitConversationalBlock(
  rawBlock: string,
  options?: BuildQqDeliveryPlanOptions
): string[] {
  const stripMd = options?.stripMarkdown !== false;
  const allowMulti = options?.enableMultiSegment !== false;
  const trimmed = rawBlock.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];

  // 1. Agent explicitly chose bubble breaks with `<<<MSG>>>` -> honor exact choice!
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

  // 2. No explicit `<<<MSG>>>`: ONLY respect genuine blank-line paragraphs (never chop single
  //    paragraphs on `。！？` or 46-char commas!), and merge tiny fragments (< 10 chars) cleanly.
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => cleanTextBubble(p, stripMd))
    .filter((p) => p.length > 0);

  if (paragraphs.length <= 1) {
    return paragraphs;
  }

  const merged: string[] = [];
  for (const para of paragraphs) {
    const isTinyFragment = para.length < 10 && !/^\*[^*]+\*$/.test(para);
    if (isTinyFragment && merged.length > 0) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}\n${para}`;
    } else if (
      merged.length === 1 &&
      merged[0]!.length < 10 &&
      !/^\*[^*]+\*$/.test(merged[0]!)
    ) {
      merged[0] = `${merged[0]}\n${para}`;
    } else {
      merged.push(para);
    }
  }

  // Cap at 4 natural bubbles without losing content or mangling newlines.
  if (merged.length > 4) {
    const head = merged.slice(0, 3);
    const tail = merged.slice(3).join("\n\n");
    return [...head, tail];
  }

  return merged;
}

/**
 * Builds an ordered Agent-driven QQ delivery plan containing natural text bubbles and
 * high-DPI rich Markdown report cards.
 */
export function buildQqDeliveryPlan(
  rawReply: string,
  options?: BuildQqDeliveryPlanOptions
): QqDeliveryItem[] {
  const strippedThinking = rawReply
    .replace(THINKING_BLOCK_RE, "")
    .replace(CONTROL_TOKEN_RE, "")
    .replace(/\r\n/g, "\n")
    .trim();

  if (!strippedThinking) {
    return [];
  }

  const stripMd = options?.stripMarkdown !== false;
  const allowCards = options?.enableReportCards !== false;
  const items: Array<
    | { kind: "text"; text: string }
    | { kind: "report_card"; markdown: string; plainFallback: string; title?: string }
  > = [];

  // Path 1: Agent explicitly wrapped one or more `<<<CARD>>>...<<<END_CARD>>>` sections.
  if (allowCards && CARD_BLOCK_RE.test(strippedThinking)) {
    CARD_BLOCK_RE.lastIndex = 0;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = CARD_BLOCK_RE.exec(strippedThinking)) !== null) {
      const before = strippedThinking.slice(cursor, match.index).trim();
      if (before.length > 0) {
        for (const bubble of splitConversationalBlock(before, options)) {
          items.push({ kind: "text", text: bubble });
        }
      }
      const cardMd = sanitizeInternalPrismuxLinks(match[1] ?? "").trim();
      if (cardMd.length > 0) {
        items.push({
          kind: "report_card",
          markdown: cardMd,
          plainFallback: cleanTextBubble(cardMd, true),
          ...(options?.reportCardTitle ? { title: options.reportCardTitle } : {})
        });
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
    // Path 2: Auto-detect structured multi-section reports even if Agent didn't add `<<<CARD>>>`.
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
      items.push({
        kind: "report_card",
        markdown: cardMd,
        plainFallback: cleanTextBubble(cardMd, true),
        ...(options?.reportCardTitle ? { title: options.reportCardTitle } : {})
      });
    } else {
      for (const bubble of splitConversationalBlock(strippedThinking, options)) {
        items.push({ kind: "text", text: bubble });
      }
    }
  } else {
    // Cards disabled: strip any card tags and treat as conversational prose.
    const unwrapped = strippedThinking
      .replace(/<<<CARD>>>/gi, "")
      .replace(/<<<END_CARD>>>/gi, "");
    for (const bubble of splitConversationalBlock(unwrapped, options)) {
      items.push({ kind: "text", text: bubble });
    }
  }

  return items.map((item, idx) => {
    const charLen = item.kind === "text" ? item.text.length : 48;
    const delayMs = computeBubbleDelay(charLen, idx, options);
    if (item.kind === "text") {
      return { kind: "text", text: item.text, delayMs };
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
