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
      readonly icon: "image" | "face" | "audio" | "reply" | "file" | "video" | "forward";
    };

export interface FormatQqMessageOptions {
  readonly botQqId?: string | null | undefined;
  readonly botName?: string | null | undefined;
}

const CQ_OR_PLACEHOLDER_RE =
  /\[CQ:([a-z0-9_-]+)((?:,[^\]]*)?)\]|\[(图片|表情|动画表情|语音|视频|文件|引用|合并转发)\]/gi;

const PLACEHOLDER_META: Record<
  string,
  { readonly label: string; readonly icon: Extract<QqDisplaySegment, { kind: "tag" }>["icon"] }
> = {
  图片: { label: "图片", icon: "image" },
  表情: { label: "表情", icon: "face" },
  动画表情: { label: "动画表情", icon: "face" },
  语音: { label: "语音", icon: "audio" },
  视频: { label: "视频", icon: "video" },
  文件: { label: "文件", icon: "file" },
  引用: { label: "引用回复", icon: "reply" },
  合并转发: { label: "合并转发", icon: "forward" },
};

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
 * and normalized Chinese media placeholders (`[图片]`, `[表情]`, `[语音]`, `[视频]`, `[引用]`)
 * into clean rich display segments so raw CQ markup or bare bracket tokens never degrade chat bubbles.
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

  for (const match of input.matchAll(CQ_OR_PLACEHOLDER_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      const textChunk = unescapeCqText(input.slice(cursor, idx));
      if (textChunk) {
        segments.push({ kind: "text", text: textChunk });
      }
    }

    const cqType = match[1]?.toLowerCase();
    const placeholderToken = match[3];

    if (placeholderToken) {
      const meta = PLACEHOLDER_META[placeholderToken];
      if (meta) {
        segments.push({ kind: "tag", label: meta.label, icon: meta.icon });
      } else {
        segments.push({ kind: "text", text: match[0] });
      }
    } else if (cqType === "at") {
      const params = parseCqParams(match[2] ?? "");
      const qq = params["qq"] ?? "";
      const customName = params["name"] ? unescapeCqText(params["name"]) : "";
      const isBot = Boolean(cleanBotId && qq === cleanBotId);
      const label =
        qq === "all"
          ? "@全体成员"
          : isBot
            ? `@${cleanBotName}`
            : customName
              ? `@${customName}`
              : qq
                ? `@${qq}`
                : "@某人";
      segments.push({ kind: "mention", qqId: qq, label, isBot });
    } else if (cqType === "image" || cqType === "mface") {
      segments.push({
        kind: "tag",
        label: cqType === "mface" ? "动画表情" : "图片",
        icon: "image",
      });
    } else if (cqType === "face" || cqType === "bface" || cqType === "sface") {
      segments.push({ kind: "tag", label: "表情", icon: "face" });
    } else if (cqType === "record") {
      segments.push({ kind: "tag", label: "语音", icon: "audio" });
    } else if (cqType === "video") {
      segments.push({ kind: "tag", label: "视频", icon: "video" });
    } else if (cqType === "reply") {
      segments.push({ kind: "tag", label: "引用回复", icon: "reply" });
    } else if (cqType === "forward") {
      segments.push({ kind: "tag", label: "合并转发", icon: "forward" });
    } else if (cqType === "file") {
      segments.push({ kind: "tag", label: "文件", icon: "file" });
    } else if (cqType) {
      segments.push({ kind: "tag", label: cqType.toUpperCase(), icon: "file" });
    }

    cursor = idx + match[0].length;
  }

  if (cursor < input.length) {
    const tail = unescapeCqText(input.slice(cursor));
    if (tail) {
      segments.push({ kind: "text", text: tail });
    }
  }

  return segments;
}

/**
 * Formats a compact single-line plain preview string for group sidebar items without raw CQ codes.
 */
export function formatQqPlainPreview(rawText: string, options?: FormatQqMessageOptions): string {
  const segments = parseQqDisplaySegments(rawText, options);
  return segments
    .map((seg) => {
      if (seg.kind === "text") return seg.text;
      if (seg.kind === "mention") return seg.label;
      return `[${seg.label}]`;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Formats provider slugs nicely for compact status badges in QQ group headers.
 */
export function formatQqProviderBadgeName(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  switch (normalized) {
    case "pi":
      return "Pi";
    case "antigravity":
    case "agy":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
    case "codex":
      return "Codex";
    case "claude":
    case "claudeagent":
    case "claude-code":
      return "Claude";
    case "gemini":
      return "Gemini";
    case "dsh":
      return "DSH";
    default:
      return provider.trim() || "引擎";
  }
}

/**
 * Filters out redundant media tags already represented inside the rendered message bubble.
 */
export function filterRedundantMediaTags(
  text: string,
  mediaTags?: readonly string[] | null,
): readonly string[] {
  if (!mediaTags || mediaTags.length === 0) return [];
  const segments = parseQqDisplaySegments(text);
  const renderedTagLabels = new Set(segments.filter((s) => s.kind === "tag").map((s) => s.label));
  return mediaTags.filter((tag) => {
    const clean = tag.trim();
    if (!clean) return false;
    if (renderedTagLabels.has(clean)) return false;
    if (clean === "引用" && renderedTagLabels.has("引用回复")) return false;
    if (text.includes(`[${clean}]`)) return false;
    return true;
  });
}
