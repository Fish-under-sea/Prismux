import { BRAND } from "@prismux/protocol";

export const MAX_INBOUND_EMAIL_BODY_CHARS = 12_000;

export interface StripQuotedEmailReplyInput {
  readonly textBody?: string | undefined;
  readonly htmlBody?: string | undefined;
  readonly subject?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: ReadonlyArray<string> | undefined;
}

export interface StripQuotedEmailReplyResult {
  readonly cleanBody: string;
  readonly isReply: boolean;
  readonly strippedQuoted: boolean;
  readonly normalizedBaseSubject: string;
  readonly truncated: boolean;
}

const REPLY_SUBJECT_PREFIX_RE = /^(?:(?:re|fw|fwd|回复|答复|转发)\s*[:：]\s*)+/i;
const STRICT_REPLY_SUBJECT_RE = /^(?:re|回复|答复)\s*[:：]/i;

export function normalizeBaseEmailSubject(subject?: string | null): string {
  if (typeof subject !== "string") return "";
  return subject.trim().replace(REPLY_SUBJECT_PREFIX_RE, "").trim();
}

/**
 * Formats an outbound email subject cleanly:
 * - Only prefixes `Re: ` when `inReplyTo` is non-empty AND the subject does not already start with `Re:` / `回复：`.
 * - Proactive brand-new emails (no `inReplyTo`) ALWAYS keep their clean original subject.
 */
export function resolveOutboundEmailSubject(input: {
  readonly subject?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly fallbackSubject?: string | undefined;
}): string {
  const raw = input.subject?.trim() ?? "";
  if (raw.length === 0) {
    return input.fallbackSubject?.trim() || `[${BRAND.appName} 主秘书回复]`;
  }
  const hasInReplyTo = typeof input.inReplyTo === "string" && input.inReplyTo.trim().length > 0;
  if (!hasInReplyTo) {
    return raw;
  }
  if (STRICT_REPLY_SUBJECT_RE.test(raw)) {
    return raw;
  }
  return `Re: ${raw}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function escapeHtmlBasic(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Strips known HTML quote containers (Gmail `.gmail_quote`, Outlook `#divRplyFwdMsg`,
 * Apple/standard `<blockquote>`, QQ Mail `<includetail>` / `原始邮件` blocks) before converting to text.
 */
function stripHtmlQuotedContainers(rawHtml: string): {
  readonly html: string;
  readonly stripped: boolean;
} {
  let html = rawHtml;
  let stripped = false;

  const mark = (next: string): void => {
    if (next !== html) {
      stripped = true;
      html = next;
    }
  };

  // Strip `<script>` / `<style>` first
  html = html.replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi, "");

  // QQ Mail `<includetail>...</includetail>` wrapper (always holds the quoted original mail)
  mark(html.replace(/<includetail[\s\S]*?<\/includetail>/gi, ""));

  // Gmail `.gmail_quote` / `.gmail_attr`, Yahoo `.yahoo_quoted`, QQ Mail `.xm_mail_oringinal_describe`,
  // Agent Mail footer `data-xmail_bot_mail_report` — usually trailing quote/footer block
  const gmailQuoteIdx = html.search(
    /<div\b[^>]*(?:class\s*=\s*["'][^"']*(?:gmail_quote|yahoo_quoted|fox_quote|xm_mail_oringinal_describe)[^"']*["']|id\s*=\s*["'](?:divRplyFwdMsg|appendonsend|isForwardContent|isReplyContent)["']|data-xmail_bot_mail_report\s*=\s*["']true["'])[^>]*>/i,
  );
  if (gmailQuoteIdx >= 0) {
    html = html.slice(0, gmailQuoteIdx);
    stripped = true;
  }

  // Fallback divider in HTML text (`---原始邮件---` / `-----Original Message-----`)
  const dividerIdx = html.search(
    /[-_—–]{2,}\s*(?:原始邮件|Original Message|Forwarded message)\s*[-_—–]{2,}/i,
  );
  if (dividerIdx >= 0) {
    html = html.slice(0, dividerIdx);
    stripped = true;
  }

  // Strip `<blockquote ...>...</blockquote>` (handle nested tags iteratively)
  let prev = "";
  let guard = 0;
  while (prev !== html && guard < 8) {
    prev = html;
    guard += 1;
    const next = html.replace(
      /<blockquote\b[^>]*>(?:(?!<blockquote\b)[\s\S])*?<\/blockquote>/gi,
      "",
    );
    mark(next);
  }

  return { html, stripped };
}

function htmlFragmentToCleanText(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|pre|table)>/gi, "\n")
    .replace(/<hr\b[^>]*>/gi, "\n---\n")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(withBreaks)
    .replace(/\r\n/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const INLINE_QUOTE_DIVIDER_RE =
  /[-_—–]{2,}\s*(?:原始邮件|Original Message|Forwarded message)\s*[-_—–]{2,}/i;
const LINE_QUOTE_START_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*[-_—–]{2,}\s*(?:原始邮件|Original Message|Forwarded message|原邮件)\s*[-_—–]{2,}\s*$/i,
  /^\s*On\s+.+?\bwrote\s*:\s*$/i,
  /^\s*在\s+.+?写道\s*[:：]\s*$/,
  /^\s*.+?\s+在\s+.+?写道\s*[:：]\s*$/,
  /^\s*_{5,}\s*$/,
];

const HEADER_QUOTE_FIRST_LINE_RE = /^\s*(?:发件人|寄件人|From)\s*[:：]\s*\S+/i;
const HEADER_QUOTE_SECOND_LINE_RE = /^\s*(?:发送时间|日期|时间|Sent|Date)\s*[:：]\s*\S+/i;

function stripPlainTextQuotes(rawText: string): {
  readonly text: string;
  readonly stripped: boolean;
} {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let cutIndex = lines.length;
  let inlineCut = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    // 1. Explicit single-line dividers (`--- 原始邮件 ---`, `-----Original Message-----`, `On ... wrote:`)
    if (LINE_QUOTE_START_PATTERNS.some((re) => re.test(line))) {
      cutIndex = i;
      break;
    }

    // 2. Inline `---原始邮件---` glued onto the end of a line
    const inlineMatch = INLINE_QUOTE_DIVIDER_RE.exec(line);
    if (inlineMatch) {
      lines[i] = line.slice(0, inlineMatch.index).trimEnd();
      cutIndex = i + 1;
      inlineCut = true;
      break;
    }

    // 3. Multi-line `On <date>,\n<sender> wrote:` (Gmail / Apple Mail wrapped header)
    if (
      /^\s*On\s+.+,\s*$/i.test(line) &&
      i + 1 < lines.length &&
      /\bwrote\s*:\s*$/i.test(lines[i + 1]!)
    ) {
      cutIndex = i;
      break;
    }

    // 4. Outlook / QQ Mail header block (`发件人: ...\n发送时间: ...` or `From: ...\nSent: ...`)
    if (HEADER_QUOTE_FIRST_LINE_RE.test(line)) {
      const lookahead1 = lines[i + 1] ?? "";
      const lookahead2 = lines[i + 2] ?? "";
      if (
        HEADER_QUOTE_SECOND_LINE_RE.test(lookahead1) ||
        HEADER_QUOTE_SECOND_LINE_RE.test(lookahead2)
      ) {
        cutIndex = i;
        break;
      }
    }
  }

  let kept = lines.slice(0, cutIndex);
  let stripped = cutIndex < lines.length || inlineCut;

  // 5. Strip trailing `>` quoted blocks when preceded by non-quoted user content.
  const hasNonQuotedBody = kept.some((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith(">");
  });
  if (hasNonQuotedBody) {
    // Drop trailing blank lines + `>` lines
    let end = kept.length;
    while (end > 0) {
      const t = kept[end - 1]!.trim();
      if (t.length === 0) {
        end -= 1;
        continue;
      }
      if (t.startsWith(">")) {
        stripped = true;
        end -= 1;
        continue;
      }
      break;
    }
    // Also strip any mid-message `>` quoted lines when clearly a reply quote block
    if (end < kept.length) {
      kept = kept.slice(0, end);
    }
  }

  const cleaned = kept
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { text: cleaned, stripped };
}

/**
 * Strips quoted original email bodies (QQ Mail / Gmail / Outlook / Apple Mail / `>` blocks)
 * from an inbound email so only the sender's fresh message reaches the Chief Secretary.
 */
export function stripQuotedEmailReply(
  input: StripQuotedEmailReplyInput,
): StripQuotedEmailReplyResult {
  const normalizedBaseSubject = normalizeBaseEmailSubject(input.subject);
  const hasReplyHeader =
    Boolean(input.inReplyTo?.trim()) ||
    Boolean(input.references && input.references.length > 0) ||
    STRICT_REPLY_SUBJECT_RE.test(input.subject?.trim() ?? "");

  let strippedQuoted = false;
  let candidateText = "";

  if (typeof input.textBody === "string" && input.textBody.trim().length > 0) {
    const res = stripPlainTextQuotes(input.textBody);
    candidateText = res.text;
    strippedQuoted = res.stripped;
  }

  if (
    candidateText.length === 0 &&
    typeof input.htmlBody === "string" &&
    input.htmlBody.trim().length > 0
  ) {
    const htmlStripped = stripHtmlQuotedContainers(input.htmlBody);
    const plainFromHtml = htmlFragmentToCleanText(htmlStripped.html);
    const textStripped = stripPlainTextQuotes(plainFromHtml);
    candidateText = textStripped.text;
    strippedQuoted = htmlStripped.stripped || textStripped.stripped;
  }

  // Guard against stripping everything if a weird email was 100% inside a quote wrapper.
  if (candidateText.length === 0) {
    const fallbackRaw =
      (typeof input.textBody === "string" && input.textBody.trim()) ||
      (typeof input.htmlBody === "string" ? htmlFragmentToCleanText(input.htmlBody) : "");
    candidateText = fallbackRaw.trim();
  }

  let truncated = false;
  if (candidateText.length > MAX_INBOUND_EMAIL_BODY_CHARS) {
    candidateText = `${candidateText.slice(0, MAX_INBOUND_EMAIL_BODY_CHARS)}\n\n[正文较长，已温和保留前 ${MAX_INBOUND_EMAIL_BODY_CHARS} 字；如需查看完整原文可按邮件编号检索。]`;
    truncated = true;
  }

  return {
    cleanBody: candidateText,
    isReply: hasReplyHeader || strippedQuoted,
    strippedQuoted,
    normalizedBaseSubject,
    truncated,
  };
}

export interface DetectedRasterImageType {
  readonly mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  readonly ext: ".png" | ".jpg" | ".gif" | ".webp";
}

/**
 * Sniffs raster image format from binary magic bytes (PNG / JPEG / GIF / WebP).
 * Necessary because QQ Mail inline download endpoints return `application/octet-stream`
 * with extensionless filenames such as `inline_image_-998390677`.
 */
export function detectRasterImageFromMagicBytes(bytes: Uint8Array): DetectedRasterImageType | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", ext: ".png" };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mimeType: "image/gif", ext: ".gif" };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  return null;
}

export interface ExtractedHtmlInlineImage {
  readonly kind: "url" | "data_uri";
  readonly src: string;
  readonly suggestedName: string;
  readonly mimeType?: string | undefined;
  readonly base64?: string | undefined;
}

const IGNORED_INLINE_IMAGE_URL_PATTERNS: ReadonlyArray<RegExp> = [
  /rescdn\.qqmail\.com\/qqmail\/images\//i,
  /unrealname\.svg/i,
  /\.svg(?:\?|$)/i,
  /\/spacer\.(?:gif|png)(?:\?|$)/i,
];

function extractHtmlAttribute(tag: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = re.exec(tag);
  if (!match) return undefined;
  const raw = match[1] ?? match[2] ?? match[3] ?? "";
  return decodeHtmlEntities(raw).trim();
}

function deriveInlineImageFilename(url: string, alt: string | undefined, index: number): string {
  try {
    const parsed = new URL(url);
    const fname =
      parsed.searchParams.get("fname") ??
      parsed.searchParams.get("filename") ??
      parsed.searchParams.get("name");
    if (fname && fname.trim().length > 0) {
      return fname.trim().slice(0, 120);
    }
    const base = parsed.pathname.split("/").filter(Boolean).pop();
    if (base && /\.(?:png|jpe?g|gif|webp)$/i.test(base)) {
      return decodeURIComponent(base).slice(0, 120);
    }
  } catch {
    // Ignore malformed URL when deriving filename
  }
  if (alt && alt.trim().length > 0 && alt.trim().length <= 80) {
    return alt.trim();
  }
  return `inline-image-${index + 1}`;
}

/**
 * Extracts inline images from ONLY the fresh (non-quoted) part of an inbound HTML email body.
 * Supports both HTTP(S) inline URLs (e.g. QQ Mail `wx.mail.qq.com/download/download?...`)
 * and `data:image/...;base64,...` URIs while filtering quoted original mail & tracking pixels.
 */
export function extractFreshHtmlInlineImages(
  rawHtml: string | undefined | null,
  maxCount = 8,
): ExtractedHtmlInlineImage[] {
  if (typeof rawHtml !== "string" || rawHtml.trim().length === 0) {
    return [];
  }
  const { html } = stripHtmlQuotedContainers(rawHtml);
  const out: ExtractedHtmlInlineImage[] = [];
  const seenSrc = new Set<string>();
  const imgTagRe = /<img\b[^>]*>/gi;
  let match: RegExpExecArray | null;

  while ((match = imgTagRe.exec(html)) !== null && out.length < maxCount) {
    const tag = match[0];
    const src = extractHtmlAttribute(tag, "src");
    if (!src || seenSrc.has(src)) continue;

    // Skip 1x1 tracking pixels
    const w = Number.parseInt(extractHtmlAttribute(tag, "width") ?? "", 10);
    const h = Number.parseInt(extractHtmlAttribute(tag, "height") ?? "", 10);
    if ((Number.isFinite(w) && w > 0 && w <= 2) || (Number.isFinite(h) && h > 0 && h <= 2)) {
      continue;
    }

    const alt = extractHtmlAttribute(tag, "alt");

    // 1. Inline data URI (`data:image/png;base64,...`)
    const dataMatch = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(
      src,
    );
    if (dataMatch) {
      const rawMime = dataMatch[1]!.toLowerCase();
      const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      const ext =
        mimeType === "image/png"
          ? ".png"
          : mimeType === "image/gif"
            ? ".gif"
            : mimeType === "image/webp"
              ? ".webp"
              : ".jpg";
      seenSrc.add(src);
      out.push({
        kind: "data_uri",
        src,
        suggestedName: `inline-image-${out.length + 1}${ext}`,
        mimeType,
        base64: dataMatch[2]!.replace(/\s+/g, ""),
      });
      continue;
    }

    // 2. HTTP(S) inline image URL
    if (/^https?:\/\//i.test(src)) {
      if (IGNORED_INLINE_IMAGE_URL_PATTERNS.some((re) => re.test(src))) {
        continue;
      }
      seenSrc.add(src);
      out.push({
        kind: "url",
        src,
        suggestedName: deriveInlineImageFilename(src, alt, out.length),
      });
    }
  }

  return out;
}

function cleanQqExclusiveTokensForEmail(raw: string): string {
  let text = raw
    .replace(/<(?:thinking|thought)>[\s\S]*?<\/(?:thinking|thought)>/gi, "")
    .replace(/\[(?:SILENT|REPLY|REACT:[^\]]*|STICKER:[^\]]*)\]/gi, "")
    .replace(/<<<ATTACH:[^>\r\n]+>>>/gi, "")
    .replace(/\[([^\]]+)\]\(prismux-thread:\/\/[^)]+\)/gi, "$1")
    .replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/gi, "$1")
    .replace(/\s*[（(]\s*prismux-thread:\s*\/\/[^）)]+[）)]/gi, "")
    .replace(/prismux-thread:\s*\/\/[^\s）)]+/gi, "")
    .replace(/\r\n/g, "\n");

  // Unwrap <<<CARD>>>...<<<END_CARD>>> as clean Markdown sections
  text = text.replace(/<<<CARD>>>([\s\S]*?)<<<END_CARD>>>/gi, (_m, inner: string) => {
    const trimmed = inner.trim();
    return trimmed ? `\n\n---\n\n${trimmed}\n\n---\n\n` : "";
  });

  // Unwrap <<<HTML_CARD>>>...<<<END_HTML_CARD>>> into clean text lines
  text = text.replace(/<<<HTML_CARD>>>([\s\S]*?)<<<END_HTML_CARD>>>/gi, (_m, inner: string) => {
    const plain = htmlFragmentToCleanText(
      inner.replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi, ""),
    );
    return plain ? `\n\n---\n\n${plain}\n\n---\n\n` : "";
  });

  // Convert QQ <<<MSG>>> bubble separators into comfortable paragraph breaks
  text = text.replace(/(?:^|\n)\s*<<<MSG>>>\s*(?:\n|$)/gi, "\n\n");

  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function renderInlineMarkdownToEmailHtml(rawLine: string): string {
  const escaped = escapeHtmlBasic(rawLine);
  // Protect inline code spans first
  const codeSpans: string[] = [];
  let out = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(
      `<code style="font-family:ui-monospace,'Cascadia Code','SFMono-Regular',Consolas,monospace;font-size:13px;background:#F3F2EC;color:#1E4D3B;border:1px solid #E5E2D9;border-radius:4px;padding:1px 5px;">${code}</code>`,
    );
    return `__PMX_CODE_${idx}__`;
  });

  // Markdown links `[label](https://...)`
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a href="$2" style="color:#1E4D3B;text-decoration:underline;text-underline-offset:2px;">$1</a>',
  );
  // Bold `**text**`
  out = out.replace(
    /\*\*([^*\n]+)\*\*/g,
    '<strong style="color:#18181B;font-weight:600;">$1</strong>',
  );
  // Italic `*text*`
  out = out.replace(
    /(?<!\*)\*([^*\n]+)\*(?!\*)/g,
    '<em style="color:#3F3F46;font-style:italic;">$1</em>',
  );
  // Strikethrough `~~text~~`
  out = out.replace(
    /~~([^~\n]+)~~/g,
    '<span style="text-decoration:line-through;color:#71717A;">$1</span>',
  );

  out = out.replace(/__PMX_CODE_(\d+)__/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? "");
  return out;
}

function renderCleanPlainTextFromMarkdown(cleanedMd: string): string {
  return cleanedMd
    .replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, body: string) => body.trim())
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "▎ ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/gm, "")
    .replace(/^\s*\|(.+)\|\s*$/gm, (_m, row: string) =>
      row
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean)
        .join("  |  "),
    )
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface RenderedOutboundEmailBody {
  readonly html: string;
  readonly text: string;
}

/**
 * Strips QQ-only markers (`<<<MSG>>>`, `<<<CARD>>>`, etc.) and renders Markdown into
 * a restrained, high-readability Editorial warm-white Inline-CSS HTML stationery email
 * compatible with QQ Mail, Gmail, Outlook, and Apple Mail, plus a clean `text/plain` part.
 */
export function renderOutboundEmailBody(
  rawText: string,
  meta?: {
    readonly secretaryName?: string | undefined;
    readonly subject?: string | undefined;
  },
): RenderedOutboundEmailBody {
  const cleanedMd = cleanQqExclusiveTokensForEmail(rawText);
  const plainText = renderCleanPlainTextFromMarkdown(cleanedMd);
  const secretaryName = meta?.secretaryName?.trim() || "主秘书";
  const subjectTitle = meta?.subject?.trim() || "";

  const lines = cleanedMd.split("\n");
  const bodyBlocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeBody = escapeHtmlBasic(codeLines.join("\n").trimEnd());
      bodyBlocks.push(
        `<pre style="margin:14px 0;padding:14px 16px;background:#F7F6F2;border:1px solid #E7E5DF;border-radius:8px;font-family:ui-monospace,'Cascadia Code',Consolas,monospace;font-size:12.5px;line-height:1.6;color:#27272A;white-space:pre-wrap;word-break:break-word;overflow-x:auto;">${codeBody}</pre>`,
      );
      continue;
    }

    // Horizontal divider
    if (/^[-*_]{3,}$/.test(trimmed)) {
      bodyBlocks.push('<hr style="border:0;border-top:1px solid #ECEAE4;margin:20px 0;" />');
      i += 1;
      continue;
    }

    // Markdown pipe table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test((lines[i + 1] ?? "").trim())
    ) {
      const splitRow = (row: string): string[] =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const candidate = (lines[i] ?? "").trim();
        if (!candidate.includes("|") || candidate.length === 0) break;
        rows.push(splitRow(candidate));
        i += 1;
      }
      const theadCells = headers
        .map(
          (h) =>
            `<th style="text-align:left;padding:9px 12px;background:#F7F6F2;border-bottom:1px solid #E4E1D8;font-size:12.5px;font-weight:600;color:#52525B;">${renderInlineMarkdownToEmailHtml(h)}</th>`,
        )
        .join("");
      const tbodyRows = rows
        .map(
          (r) =>
            `<tr>${r
              .map(
                (c) =>
                  `<td style="padding:9px 12px;border-bottom:1px solid #F0EEE8;font-size:13.5px;color:#27272A;line-height:1.6;">${renderInlineMarkdownToEmailHtml(c)}</td>`,
              )
              .join("")}</tr>`,
        )
        .join("");
      bodyBlocks.push(
        `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0;border:1px solid #E7E5DF;border-radius:8px;overflow:hidden;"><thead><tr>${theadCells}</tr></thead><tbody>${tbodyRows}</tbody></table>`,
      );
      continue;
    }

    // Headings (`#`, `##`, `###`)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = renderInlineMarkdownToEmailHtml(headingMatch[2]!.trim());
      if (level <= 2) {
        bodyBlocks.push(
          `<h2 style="margin:22px 0 10px 0;padding-bottom:6px;border-bottom:1px solid #ECEAE4;font-size:17px;font-weight:700;letter-spacing:-0.01em;color:#18181B;line-height:1.4;">${content}</h2>`,
        );
      } else {
        bodyBlocks.push(
          `<h3 style="margin:18px 0 8px 0;font-size:15px;font-weight:600;color:#1E4D3B;line-height:1.45;">${content}</h3>`,
        );
      }
      i += 1;
      continue;
    }

    // Blockquote (`> ...`)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const quoteHtml = quoteLines.map((l) => renderInlineMarkdownToEmailHtml(l)).join("<br />");
      bodyBlocks.push(
        `<blockquote style="margin:14px 0;padding:10px 16px;background:#FAF9F6;border-left:3px solid #1E4D3B;border-radius:0 6px 6px 0;font-size:14px;line-height:1.7;color:#3F3F46;">${quoteHtml}</blockquote>`,
      );
      continue;
    }

    // Unordered list (`- `, `* `, `• `, `· `)
    if (/^[-*•·]\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^\s*[-*•·]\s+/.test(lines[i] ?? "")) {
        const itemText = (lines[i] ?? "").trim().replace(/^[-*•·]\s+/, "");
        listItems.push(
          `<li style="margin:5px 0;line-height:1.75;color:#27272A;">${renderInlineMarkdownToEmailHtml(itemText)}</li>`,
        );
        i += 1;
      }
      bodyBlocks.push(
        `<ul style="margin:10px 0 14px 0;padding-left:20px;font-size:14.5px;">${listItems.join("")}</ul>`,
      );
      continue;
    }

    // Ordered list (`1. `)
    if (/^\d+\.\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        const itemText = (lines[i] ?? "").trim().replace(/^\d+\.\s+/, "");
        listItems.push(
          `<li style="margin:5px 0;line-height:1.75;color:#27272A;">${renderInlineMarkdownToEmailHtml(itemText)}</li>`,
        );
        i += 1;
      }
      bodyBlocks.push(
        `<ol style="margin:10px 0 14px 0;padding-left:22px;font-size:14.5px;">${listItems.join("")}</ol>`,
      );
      continue;
    }

    // Regular paragraph (merge consecutive plain lines until blank or structural line)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        cur.length === 0 ||
        cur.startsWith("```") ||
        /^[-*_]{3,}$/.test(cur) ||
        /^#{1,6}\s+/.test(cur) ||
        /^>\s?/.test(cur) ||
        /^[-*•·]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(renderInlineMarkdownToEmailHtml(cur));
      i += 1;
    }
    bodyBlocks.push(
      `<p style="margin:0 0 14px 0;font-size:14.5px;line-height:1.75;color:#18181B;">${paraLines.join("<br />")}</p>`,
    );
  }

  const now = new Date();
  const dateLabel = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  const html = [
    "<!doctype html>",
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /></head>',
    "<body style=\"margin:0;padding:0;background-color:#F5F4F0;color:#18181B;font-family:'PingFang SC','Microsoft YaHei UI','Hiragino Sans GB',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased;\">",
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F5F4F0;padding:28px 16px;">',
    '<tr><td align="center">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background-color:#FFFFFF;border:1px solid #E7E5DF;border-radius:12px;overflow:hidden;">',
    '<tr><td style="padding:22px 32px 16px 32px;border-bottom:1px solid #ECEAE4;">',
    `<div style="font-size:11.5px;letter-spacing:0.06em;color:#71717A;margin-bottom:${subjectTitle ? "6px" : "0"};">${escapeHtmlBasic(secretaryName)} · ${escapeHtmlBasic(BRAND.appName)} · ${escapeHtmlBasic(dateLabel)}</div>`,
    subjectTitle
      ? `<div style="font-size:19px;font-weight:700;letter-spacing:-0.015em;color:#18181B;line-height:1.35;">${escapeHtmlBasic(subjectTitle)}</div>`
      : "",
    "</td></tr>",
    `<tr><td style="padding:26px 32px 18px 32px;">${bodyBlocks.join("\n")}</td></tr>`,
    '<tr><td style="padding:14px 32px 18px 32px;border-top:1px solid #ECEAE4;background-color:#FAF9F6;">',
    `<div style="font-size:12px;color:#71717A;line-height:1.5;">此邮件由 ${escapeHtmlBasic(secretaryName)} 通过 ${escapeHtmlBasic(BRAND.appName)} 本地工作台整理发送 · 直接回复即可继续对话</div>`,
    "</td></tr>",
    "</table>",
    "</td></tr>",
    "</table>",
    "</body>",
    "</html>",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    html,
    text: plainText || cleanedMd,
  };
}
