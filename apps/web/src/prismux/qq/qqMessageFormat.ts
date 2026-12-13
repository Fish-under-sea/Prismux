export type QqDisplaySegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "mention";
      readonly qqId: string;
      readonly label: string;
      readonly isBot: boolean;
    }
  | {
      readonly kind: "tag";
      readonly label: string;
      readonly icon: "image" | "face" | "audio" | "reply" | "file";
    };

export interface FormatQqMessageOptions {
  readonly botQqId?: string | null | undefined;
  readonly botName?: string | null | undefined;
}

const CQ_CODE_RE = /\[CQ:([a-z0-9_-]+)((?:,[^\]]*)?)\]/gi;

function parseCqParams(rawParams: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawParams) return out;
  for (const part of rawParams.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function unescapeCqText(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&#91;", "[")
    .replaceAll("&#93;", "]")
    .replaceAll("&#44;", ",");
}

/**
 * Parses OneBot CQ codes (`[CQ:at,qq=...]`, `[CQ:image,...]`, `[CQ:face,...]`, `[CQ:reply,...]`, etc.)
 * into clean rich display segments so raw CQ markup never leaks into QQ group monitor bubbles.
 */
export function parseQqDisplaySegments(
  rawText: string,
  options?: FormatQqMessageOptions,
): readonly QqDisplaySegment[] {
  const input = typeof rawText === "string" ? rawText : "";
  if (!input) return [];

  const cleanBotId = options?.botQqId?.trim() ?? "";
  const cleanBotName = options?.botName?.trim() || "机器人";
  const segments: QqDisplaySegment[] = [];
  let cursor = 0;

  for (const match of input.matchAll(CQ_CODE_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      const textChunk = unescapeCqText(input.slice(cursor, idx));
      if (textChunk.length > 0) {
        segments.push({ kind: "text", text: textChunk });
      }
    }

    const type = (match[1] ?? "").toLowerCase();
    const params = parseCqParams(match[2] ?? "");

    if (type === "at") {
      const qq = params.qq ?? "";
      if (qq.toLowerCase() === "all") {
        segments.push({ kind: "mention", qqId: "all", label: "@全体成员", isBot: false });
      } else {
        const isBot = Boolean(cleanBotId && qq === cleanBotId);
        const displayName = params.name
          ? unescapeCqText(params.name)
          : isBot
            ? cleanBotName
            : qq || "群友";
        segments.push({
          kind: "mention",
          qqId: qq,
          label: `@${displayName}`,
          isBot,
        });
      }
    } else if (type === "image") {
      const summary = params.summary ? unescapeCqText(params.summary) : "";
      segments.push({
        kind: "tag",
        label: summary && summary.length <= 16 ? summary : "图片",
        icon: "image",
      });
    } else if (type === "face" || type === "mface") {
      const summary = params.summary ? unescapeCqText(params.summary) : "";
      segments.push({
        kind: "tag",
        label: summary && summary.length <= 16 ? summary : "表情",
        icon: "face",
      });
    } else if (type === "record") {
      segments.push({ kind: "tag", label: "语音", icon: "audio" });
    } else if (type === "reply") {
      segments.push({ kind: "tag", label: "引用回复", icon: "reply" });
    } else if (type === "video" || type === "file" || type === "forward") {
      segments.push({
        kind: "tag",
        label: type === "video" ? "视频" : type === "forward" ? "聊天记录" : "文件",
        icon: "file",
      });
    } else {
      segments.push({ kind: "text", text: match[0] });
    }

    cursor = idx + match[0].length;
  }

  if (cursor < input.length) {
    const tail = unescapeCqText(input.slice(cursor));
    if (tail.length > 0) {
      segments.push({ kind: "text", text: tail });
    }
  }

  return segments;
}

/** Formats raw QQ message text into a concise plain preview (for sidebar list previews). */
export function formatQqPlainPreview(rawText: string, options?: FormatQqMessageOptions): string {
  const segments = parseQqDisplaySegments(rawText, options);
  if (segments.length === 0) return "";
  return segments
    .map((seg) => {
      if (seg.kind === "text") return seg.text;
      if (seg.kind === "mention") return seg.label;
      return `[${seg.label}]`;
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
