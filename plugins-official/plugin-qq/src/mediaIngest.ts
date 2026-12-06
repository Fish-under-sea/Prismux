import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import type { InboundMediaAttachment } from "@prismux/protocol";
import type {
  OneBotActionCaller,
  OneBotCapabilityAdapter,
  OneBotForwardNodeRecord,
  OneBotResolvedMessageRecord,
} from "./capabilityAdapter.js";
import {
  extractPlainTextFromSegments,
  parseOneBotMessageSegments,
  type OneBotMessageSegment,
} from "./onebot.js";

const execFileAsync = promisify(execFile);

export const QQ_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const QQ_MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_MEDIA_ITEMS_PER_MESSAGE = 12;

const QQ_SYSTEM_FACE_LABELS: Readonly<Record<string, string>> = {
  "0": "惊讶",
  "1": "撇嘴",
  "2": "色",
  "3": "发呆",
  "4": "得意",
  "5": "流泪",
  "6": "害羞",
  "7": "闭嘴",
  "8": "睡",
  "9": "大哭",
  "10": "尴尬",
  "11": "发怒",
  "12": "调皮",
  "13": "呲牙",
  "14": "微笑",
  "15": "难过",
  "16": "酷",
  "18": "抓狂",
  "19": "吐",
  "20": "偷笑",
  "21": "可爱",
  "22": "白眼",
  "23": "傲慢",
  "25": "困",
  "26": "惊恐",
  "27": "流汗",
  "28": "憨笑",
  "29": "悠闲",
  "30": "奋斗",
  "32": "疑问",
  "33": "嘘",
  "34": "晕",
  "36": "衰",
  "37": "骷髅",
  "38": "敲打",
  "39": "再见",
  "49": "拥抱",
  "53": "蛋糕",
  "63": "玫瑰",
  "66": "爱心",
  "74": "太阳",
  "75": "月亮",
  "76": "赞",
  "77": "踩",
  "78": "握手",
  "79": "胜利",
  "96": "冷汗",
  "97": "擦汗",
  "98": "抠鼻",
  "99": "鼓掌",
  "104": "委屈",
  "106": "亲亲",
  "109": "左亲亲",
  "111": "可怜",
  "175": "静静看",
  "176": "小纠结",
  "177": "喷血",
  "178": "斜眼笑",
  "179": "doge",
  "180": "惊喜",
  "181": "骚扰",
  "182": "笑哭",
  "183": "我最美",
  "212": "托腮",
  "265": "睁眼",
  "277": "汪汪",
  "282": "敬礼",
  "285": "摸鱼",
  "297": "拜谢",
  "307": "喵喵",
  "318": "崇拜",
  "319": "比心",
  "320": "庆祝",
};

export interface ExtractedQuotedMessageInfo {
  readonly messageId: string;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly isFromBot: boolean;
  readonly isFromOwner: boolean;
  readonly text: string;
  readonly attachmentCount: number;
}

export interface ExtractQqInboundMediaOptions {
  readonly segments: readonly OneBotMessageSegment[];
  readonly channel: "qq_private" | "qq_group";
  readonly groupId?: string;
  readonly ownerQqId?: string;
  readonly botQqId?: string;
  readonly bridge?: OneBotActionCaller | null;
  readonly capabilityAdapter?: OneBotCapabilityAdapter;
  readonly resolveCachedMessage?: (messageId: string) => OneBotResolvedMessageRecord | undefined;
  readonly stagingDir?: string;
  readonly fetchFn?: typeof fetch;
  readonly extractKeyframesFn?: (videoPath: string, outDir: string) => Promise<string[]>;
  readonly maxDepth?: number;
  readonly currentDepth?: number;
}

export interface ExtractQqInboundMediaResult {
  readonly attachments: InboundMediaAttachment[];
  readonly mediaNotes: string[];
  readonly quotedMessage?: ExtractedQuotedMessageInfo;
  readonly hasForwardContent?: boolean;
}

export function sniffMimeFromBytes(bytes: Uint8Array, fallbackName?: string): string {
  if (bytes.byteLength >= 4) {
    // PNG: 89 50 4E 47
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return "image/png";
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
    // GIF: 47 49 46 38
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return "image/gif";
    }
    // WEBP: RIFF....WEBP
    if (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
    // PDF: %PDF
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
      return "application/pdf";
    }
    // MP4 / MOV: ....ftyp
    if (
      bytes.byteLength >= 8 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    ) {
      return "video/mp4";
    }
  }
  const ext = extname(fallbackName ?? "").toLowerCase();
  const byExt: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".silk": "audio/silk",
    ".amr": "audio/amr",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".csv": "text/csv",
    ".zip": "application/zip",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return byExt[ext] ?? "application/octet-stream";
}

function sanitizeSafeFileName(raw: string | undefined, fallback: string): string {
  const base = raw ? basename(raw.replaceAll("\\", "/")) : "";
  const cleaned = base.replace(/[\r\n\t\u0000-\u001f<>:"/\\|?*]+/g, "_").trim();
  return (cleaned.length > 0 ? cleaned : fallback).slice(0, 140);
}

function ensureExtension(name: string, mimeType: string): string {
  if (extname(name).length > 0) return name;
  const map: Readonly<Record<string, string>> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "application/pdf": ".pdf",
  };
  return `${name}${map[mimeType] ?? ".bin"}`;
}

async function resolveBinaryPayload(input: {
  readonly localFile?: string;
  readonly url?: string;
  readonly base64?: string;
  readonly maxBytes: number;
  readonly fetchFn: typeof fetch;
}): Promise<Buffer | null> {
  if (input.base64 && input.base64.trim().length > 0) {
    try {
      const cleaned = input.base64.includes(";base64,")
        ? input.base64.slice(input.base64.indexOf(";base64,") + ";base64,".length)
        : input.base64;
      const buf = Buffer.from(cleaned.replace(/\s+/g, ""), "base64");
      if (buf.byteLength > 0 && buf.byteLength <= input.maxBytes) {
        return buf;
      }
    } catch {
      // fall through
    }
  }
  if (
    input.localFile &&
    !/^https?:\/\//i.test(input.localFile) &&
    !input.localFile.startsWith("base64://")
  ) {
    const cleanPath = input.localFile.startsWith("file:///")
      ? decodeURIComponent(input.localFile.slice(process.platform === "win32" ? 8 : 7))
      : input.localFile;
    try {
      if (existsSync(cleanPath)) {
        const st = statSync(cleanPath);
        if (st.isFile() && st.size > 0 && st.size <= input.maxBytes) {
          return readFileSync(cleanPath);
        }
      }
    } catch {
      // fall through
    }
  }
  if (input.localFile && input.localFile.startsWith("base64://")) {
    try {
      const buf = Buffer.from(input.localFile.slice("base64://".length), "base64");
      if (buf.byteLength > 0 && buf.byteLength <= input.maxBytes) {
        return buf;
      }
    } catch {
      // fall through
    }
  }
  const targetUrl =
    input.url ||
    (input.localFile && /^https?:\/\//i.test(input.localFile) ? input.localFile : undefined);
  if (targetUrl) {
    try {
      const res = await input.fetchFn(targetUrl, {
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        const lenHeader = Number(res.headers.get("content-length") ?? "NaN");
        if (!Number.isFinite(lenHeader) || lenHeader <= input.maxBytes) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength > 0 && buf.byteLength <= input.maxBytes) {
            return buf;
          }
        }
      }
    } catch {
      // Non-fatal download error
    }
  }
  return null;
}

/**
 * Best-effort extracts 1-3 JPEG keyframes from a downloaded video using host `ffmpeg` when available.
 * Never throws when `ffmpeg` is absent; simply returns an empty array.
 */
export async function extractVideoKeyframesWithFfmpeg(
  videoPath: string,
  outDir: string,
): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const prefix = `kf-${randomUUID().slice(0, 8)}`;
  const pattern = join(outDir, `${prefix}-%02d.jpg`);

  const runFfmpeg = async (args: string[]): Promise<string[]> => {
    try {
      await execFileAsync("ffmpeg", args, { timeout: 12_000, windowsHide: true });
      return readdirSync(outDir)
        .filter((f) => f.startsWith(prefix) && f.endsWith(".jpg"))
        .sort()
        .slice(0, 3)
        .map((f) => join(outDir, f));
    } catch {
      return [];
    }
  };

  // Prefer scene/interval sampling up to 3 frames scaled to <= 960px wide
  const multi = await runFfmpeg([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    videoPath,
    "-vf",
    "select=not(mod(n\\,25)),scale='min(960,iw)':-2",
    "-vsync",
    "vfr",
    "-frames:v",
    "3",
    "-q:v",
    "4",
    pattern,
  ]);
  if (multi.length > 0) return multi;

  // Fallback for very short clips (< 25 frames): grab first frame at 0.2s
  return runFfmpeg([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    "0.2",
    "-i",
    videoPath,
    "-vf",
    "scale='min(960,iw)':-2",
    "-frames:v",
    "1",
    "-q:v",
    "4",
    join(outDir, `${prefix}-01.jpg`),
  ]);
}

function stageBytesToDisk(stagingDir: string, name: string, bytes: Buffer): string {
  mkdirSync(stagingDir, { recursive: true });
  const safeName = sanitizeSafeFileName(name, "media.bin");
  const target = join(stagingDir, `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`);
  writeFileSync(target, bytes);
  return target;
}

const MAX_FORWARD_NODES = 20;
const MAX_FORWARD_ATTACHMENTS = 6;

function formatSenderIdentityTag(
  senderName: string | undefined,
  senderId: string | undefined,
  ownerQqId: string | undefined,
  botQqId: string | undefined,
): { label: string; isFromOwner: boolean; isFromBot: boolean } {
  const cleanId = senderId?.trim() || "";
  const cleanName = senderName?.trim() || "";
  const isFromOwner = Boolean(
    ownerQqId && ownerQqId.trim().length > 0 && cleanId === ownerQqId.trim(),
  );
  const isFromBot = Boolean(botQqId && botQqId.trim().length > 0 && cleanId === botQqId.trim());
  const base =
    cleanName && cleanId
      ? `${cleanName} (QQ:${cleanId})`
      : cleanName || (cleanId ? `QQ:${cleanId}` : "未知用户");
  const roleSuffix = isFromBot ? " [机器人自己]" : isFromOwner ? " [主人]" : "";
  return { label: `${base}${roleSuffix}`, isFromOwner, isFromBot };
}

function parseInlineForwardNodes(raw: unknown): OneBotForwardNodeRecord[] {
  if (!Array.isArray(raw)) return [];
  const nodes: OneBotForwardNodeRecord[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const inner =
      rec["type"] === "node" && typeof rec["data"] === "object" && rec["data"] !== null
        ? (rec["data"] as Record<string, unknown>)
        : rec;
    const senderObj =
      typeof inner["sender"] === "object" && inner["sender"] !== null
        ? (inner["sender"] as Record<string, unknown>)
        : null;
    const userId = inner["user_id"] ?? inner["uin"] ?? senderObj?.["user_id"];
    const nickRaw =
      senderObj?.["card"] ?? senderObj?.["nickname"] ?? inner["nickname"] ?? inner["name"];
    const nickname =
      typeof nickRaw === "string" && nickRaw.trim().length > 0 ? nickRaw.trim() : undefined;
    const content = inner["content"] ?? inner["message"] ?? inner["raw_message"];
    const segments = Array.isArray(content)
      ? parseOneBotMessageSegments(content as OneBotMessageSegment[])
      : typeof content === "string"
        ? parseOneBotMessageSegments(content)
        : [];
    nodes.push({
      ...(userId !== undefined && userId !== null ? { userId: String(userId) } : {}),
      ...(nickname ? { nickname } : {}),
      ...(typeof inner["time"] === "number" ? { time: inner["time"] } : {}),
      ...(typeof inner["raw_message"] === "string" ? { rawMessage: inner["raw_message"] } : {}),
      segments,
    });
  }
  return nodes;
}

function summarizeJsonCardFallback(parsed: Record<string, unknown>): string | null {
  const prompt = typeof parsed["prompt"] === "string" ? parsed["prompt"].trim() : "";
  const meta =
    typeof parsed["meta"] === "object" && parsed["meta"] !== null
      ? (parsed["meta"] as Record<string, unknown>)
      : null;
  const news =
    meta && typeof meta["news"] === "object" && meta["news"] !== null
      ? (meta["news"] as Record<string, unknown>)
      : null;
  const detail1 =
    meta && typeof meta["detail_1"] === "object" && meta["detail_1"] !== null
      ? (meta["detail_1"] as Record<string, unknown>)
      : null;
  const title =
    (typeof news?.["title"] === "string" && news["title"].trim()) ||
    (typeof detail1?.["title"] === "string" && detail1["title"].trim()) ||
    "";
  const desc =
    (typeof news?.["desc"] === "string" && news["desc"].trim()) ||
    (typeof detail1?.["desc"] === "string" && detail1["desc"].trim()) ||
    "";
  const url =
    (typeof news?.["jumpUrl"] === "string" && news["jumpUrl"].trim()) ||
    (typeof detail1?.["qqdocurl"] === "string" && detail1["qqdocurl"].trim()) ||
    "";
  const parts = [title || prompt, desc && desc !== title ? desc : "", url].filter(Boolean);
  return parts.length > 0 ? `[QQ分享卡片：${parts.join(" | ").slice(0, 300)}]` : null;
}

/**
 * Extracts and normalizes QQ OneBot v11 media & rich segments (`reply`, `forward`, `json`,
 * `image`, `mface`/stickers, `face`, `video` with optional `ffmpeg` keyframes, `file`, `record`,
 * `at`, `share`, `location`, `music`, `dice`, `rps`) into Prismux `InboundMediaAttachment[]` and notes.
 */
export async function extractQqInboundMedia(
  options: ExtractQqInboundMediaOptions,
): Promise<ExtractQqInboundMediaResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const extractKeyframes = options.extractKeyframesFn ?? extractVideoKeyframesWithFfmpeg;
  const stagingRoot = options.stagingDir ?? join(tmpdir(), "prismux-qq-media-staging");
  const maxDepth = options.maxDepth ?? 2;
  const currentDepth = options.currentDepth ?? 0;
  const attachments: InboundMediaAttachment[] = [];
  const mediaNotes: string[] = [];
  let quotedMessage: ExtractedQuotedMessageInfo | undefined;
  let hasForwardContent = false;

  const expandForwardNodes = async (
    nodes: readonly OneBotForwardNodeRecord[],
    headerTitle?: string,
  ): Promise<void> => {
    hasForwardContent = true;
    const limitedNodes = nodes.slice(0, MAX_FORWARD_NODES);
    const lines: string[] = [];
    let addedForwardAttachments = 0;

    for (let idx = 0; idx < limitedNodes.length; idx += 1) {
      const node = limitedNodes[idx]!;
      const sender = formatSenderIdentityTag(
        node.nickname,
        node.userId,
        options.ownerQqId,
        options.botQqId,
      );
      const nodePlainText = (
        extractPlainTextFromSegments(node.segments) ||
        (node.rawMessage
          ? extractPlainTextFromSegments(parseOneBotMessageSegments(node.rawMessage))
          : "")
      ).trim();

      let nodeMediaSummary = "";
      if (currentDepth < maxDepth && node.segments.length > 0) {
        const sub = await extractQqInboundMedia({
          ...options,
          segments: node.segments,
          currentDepth: currentDepth + 1,
        });
        for (const att of sub.attachments) {
          if (
            attachments.length >= MAX_MEDIA_ITEMS_PER_MESSAGE ||
            addedForwardAttachments >= MAX_FORWARD_ATTACHMENTS
          ) {
            break;
          }
          const prefix = `[合并转发第${idx + 1}条 · 来自 ${sender.label}]`;
          attachments.push({
            ...att,
            caption: att.caption ? `${prefix} ${att.caption}` : prefix,
          });
          addedForwardAttachments += 1;
        }
        const subBits: string[] = [];
        if (sub.attachments.length > 0) {
          subBits.push(
            sub.attachments
              .map((a) =>
                a.kind === "sticker"
                  ? "[表情包]"
                  : a.kind === "image"
                    ? "[图片]"
                    : `[${a.kind}:${a.name}]`,
              )
              .join(" "),
          );
        }
        if (sub.mediaNotes.length > 0) {
          subBits.push(sub.mediaNotes.join(" "));
        }
        nodeMediaSummary = subBits.join(" ").trim();
      }

      const contentText =
        [nodePlainText, nodeMediaSummary].filter(Boolean).join(" ").trim() || "(空消息)";
      lines.push(`${idx + 1}. ${sender.label}: ${contentText.slice(0, 400)}`);
    }

    const title = headerTitle?.trim() || "聊天记录";
    const truncatedNotice =
      nodes.length > limitedNodes.length
        ? `\n（共 ${nodes.length} 条，已展开前 ${limitedNodes.length} 条）`
        : "";
    mediaNotes.push(
      `[合并转发·${title}（共 ${nodes.length} 条）]\n${lines.join("\n")}${truncatedNotice}`,
    );
  };

  for (const seg of options.segments) {
    const type = seg.type.toLowerCase();
    const data = seg.data ?? {};
    const rawData = seg.data as unknown as Record<string, unknown> | undefined;

    if (type === "reply") {
      const replyId = (data["id"] ?? data["seq"] ?? "").trim();
      if (!replyId) continue;

      let resolved: OneBotResolvedMessageRecord | undefined;
      if (options.capabilityAdapter && options.bridge?.isConnected()) {
        const fetched = await options.capabilityAdapter
          .getMsg(options.bridge, replyId)
          .catch(() => null);
        if (fetched?.ok && fetched.message) {
          resolved = fetched.message;
        }
      }
      if (!resolved && options.resolveCachedMessage) {
        resolved = options.resolveCachedMessage(replyId);
      }

      const inlineText = (data["text"] ?? "").trim();
      const inlineQq = (data["qq"] ?? "").trim() || undefined;
      const quotedSegments =
        resolved?.segments && resolved.segments.length > 0
          ? resolved.segments
          : inlineText
            ? parseOneBotMessageSegments(inlineText)
            : [];
      const senderId = resolved?.userId ?? inlineQq;
      const senderName = resolved?.senderName;
      const sender = formatSenderIdentityTag(
        senderName,
        senderId,
        options.ownerQqId,
        options.botQqId,
      );
      const quotedPlainText = (
        extractPlainTextFromSegments(quotedSegments) ||
        (resolved?.rawMessage
          ? extractPlainTextFromSegments(parseOneBotMessageSegments(resolved.rawMessage))
          : "") ||
        inlineText
      ).trim();

      let quotedAttachmentCount = 0;
      const quotedNotes: string[] = [];
      if (currentDepth < Math.min(maxDepth, 1) && quotedSegments.length > 0) {
        const sub = await extractQqInboundMedia({
          ...options,
          segments: quotedSegments,
          currentDepth: currentDepth + 1,
        });
        for (const att of sub.attachments) {
          if (attachments.length >= MAX_MEDIA_ITEMS_PER_MESSAGE) break;
          const prefix = `[引用消息${att.kind === "image" || att.kind === "sticker" ? "图片" : "附件"} · 来自 ${sender.label}]`;
          attachments.push({
            ...att,
            caption: att.caption ? `${prefix} ${att.caption}` : prefix,
          });
          quotedAttachmentCount += 1;
        }
        quotedNotes.push(...sub.mediaNotes);
        if (sub.hasForwardContent) {
          hasForwardContent = true;
        }
      }

      if (!quotedMessage) {
        quotedMessage = {
          messageId: replyId,
          ...(senderId ? { senderId } : {}),
          ...(senderName ? { senderName } : {}),
          isFromBot: sender.isFromBot,
          isFromOwner: sender.isFromOwner,
          text: quotedPlainText,
          attachmentCount: quotedAttachmentCount,
        };
      }

      if (resolved || inlineText || quotedAttachmentCount > 0) {
        const bodyParts = [
          quotedPlainText ? `正文：「${quotedPlainText.slice(0, 500)}」` : "",
          quotedAttachmentCount > 0
            ? `含 ${quotedAttachmentCount} 个引用媒体附件（已作为图片/附件附带）`
            : "",
          quotedNotes.length > 0 ? quotedNotes.join(" ") : "",
        ].filter(Boolean);
        mediaNotes.push(
          `[引用回复 · 原消息 #${replyId} 来自 ${sender.label}] ${bodyParts.join("；") || "(原消息无可读文本)"}`,
        );
      } else {
        mediaNotes.push(`[引用回复 · 原消息 #${replyId}（OneBot 未返回原消息详情）]`);
      }
      continue;
    }

    if (type === "forward") {
      const forwardId = (data["id"] ?? data["resid"] ?? data["res_id"] ?? "").trim();
      let nodes = parseInlineForwardNodes(rawData?.["content"] ?? rawData?.["messages"]);
      if (
        nodes.length === 0 &&
        forwardId &&
        options.capabilityAdapter &&
        options.bridge?.isConnected()
      ) {
        const fetched = await options.capabilityAdapter
          .getForwardMsg(options.bridge, forwardId)
          .catch(() => null);
        if (fetched?.ok && fetched.nodes.length > 0) {
          nodes = fetched.nodes;
        }
      }
      if (nodes.length > 0) {
        await expandForwardNodes(nodes, data["source"] || data["title"]);
      } else {
        hasForwardContent = true;
        mediaNotes.push(
          `[合并转发聊天记录${forwardId ? ` #${forwardId}` : ""}（未能拉取转发节点详情）]`,
        );
      }
      continue;
    }

    if (type === "json") {
      const jsonRaw = (data["data"] ?? "").trim();
      if (!jsonRaw) continue;
      try {
        const parsed = JSON.parse(jsonRaw) as Record<string, unknown>;
        const app = typeof parsed["app"] === "string" ? parsed["app"] : "";
        const meta =
          typeof parsed["meta"] === "object" && parsed["meta"] !== null
            ? (parsed["meta"] as Record<string, unknown>)
            : null;
        const detail =
          meta && typeof meta["detail"] === "object" && meta["detail"] !== null
            ? (meta["detail"] as Record<string, unknown>)
            : null;
        const resid =
          typeof detail?.["resid"] === "string"
            ? detail["resid"].trim()
            : typeof detail?.["uniseq"] === "string"
              ? detail["uniseq"].trim()
              : "";

        if (app === "com.tencent.multimsg" || (resid && Array.isArray(detail?.["news"]))) {
          const title =
            (typeof detail?.["source"] === "string" && detail["source"].trim()) ||
            (typeof parsed["prompt"] === "string" && parsed["prompt"].trim()) ||
            "聊天记录";
          let expanded = false;
          if (resid && options.capabilityAdapter && options.bridge?.isConnected()) {
            const fetched = await options.capabilityAdapter
              .getForwardMsg(options.bridge, resid)
              .catch(() => null);
            if (fetched?.ok && fetched.nodes.length > 0) {
              await expandForwardNodes(fetched.nodes, title);
              expanded = true;
            }
          }
          if (!expanded) {
            hasForwardContent = true;
            const newsItems = Array.isArray(detail?.["news"])
              ? (detail!["news"] as Array<Record<string, unknown>>)
                  .map((n) => (typeof n?.["text"] === "string" ? n["text"].trim() : ""))
                  .filter(Boolean)
              : [];
            const summaryLine =
              typeof detail?.["summary"] === "string" ? detail["summary"].trim() : "";
            mediaNotes.push(
              newsItems.length > 0
                ? `[合并转发·${title}${summaryLine ? ` · ${summaryLine}` : ""}]\n${newsItems.join("\n")}`
                : `[合并转发·${title}${summaryLine ? ` · ${summaryLine}` : ""}]`,
            );
          }
          continue;
        }

        const cardNote = summarizeJsonCardFallback(parsed);
        if (cardNote) {
          mediaNotes.push(cardNote);
        }
      } catch {
        mediaNotes.push(`[QQ JSON 卡片消息]`);
      }
      continue;
    }

    if (type === "at") {
      const targetQq = (data["qq"] ?? "").trim();
      if (targetQq === "all") {
        mediaNotes.push("[@全体成员]");
      } else if (targetQq && targetQq !== options.botQqId?.trim()) {
        const targetName = (data["name"] ?? "").trim();
        mediaNotes.push(targetName ? `[@${targetName} (QQ:${targetQq})]` : `[@QQ:${targetQq}]`);
      }
      continue;
    }

    if (type === "share") {
      const title = (data["title"] ?? "").trim();
      const url = (data["url"] ?? "").trim();
      const content = (data["content"] ?? "").trim();
      const parts = [title, content, url].filter(Boolean);
      if (parts.length > 0) {
        mediaNotes.push(`[QQ链接分享：${parts.join(" | ").slice(0, 260)}]`);
      }
      continue;
    }

    if (type === "location") {
      const title = (data["title"] ?? data["content"] ?? "").trim();
      const lat = (data["lat"] ?? "").trim();
      const lon = (data["lon"] ?? "").trim();
      mediaNotes.push(`[QQ位置分享：${title || `${lat},${lon}`}]`);
      continue;
    }

    if (type === "music") {
      const title = (data["title"] ?? data["id"] ?? "").trim();
      const musicType = (data["type"] ?? "").trim();
      mediaNotes.push(`[QQ音乐分享：${musicType ? `${musicType} ` : ""}${title || "歌曲"}]`);
      continue;
    }

    if (type === "xml") {
      const xmlSnippet = (data["data"] ?? "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (xmlSnippet) {
        mediaNotes.push(`[QQ XML 卡片：${xmlSnippet.slice(0, 200)}]`);
      }
      continue;
    }

    if (type === "dice") {
      mediaNotes.push(`[QQ掷骰子：${data["result"] || "随机"}]`);
      continue;
    }

    if (type === "rps") {
      mediaNotes.push(`[QQ猜拳：${data["result"] || "随机"}]`);
      continue;
    }

    if (type === "face") {
      const faceId = (data["id"] ?? "").trim();
      if (faceId) {
        const label = QQ_SYSTEM_FACE_LABELS[faceId];
        mediaNotes.push(label ? `[QQ表情 #${faceId}:${label}]` : `[QQ表情 #${faceId}]`);
      }
      continue;
    }

    if (attachments.length >= MAX_MEDIA_ITEMS_PER_MESSAGE) {
      continue;
    }

    if (type === "mface" || type === "image") {
      const subType = (data["subType"] ?? data["sub_type"] ?? "").trim();
      const summary = (data["summary"] ?? "").trim();
      const isSticker =
        type === "mface" ||
        subType === "1" ||
        summary.includes("动画表情") ||
        summary.includes("表情");
      let url = (data["url"] ?? "").trim() || undefined;
      let fileRef = (data["file"] ?? "").trim() || undefined;
      let base64: string | undefined;
      let resolvedName = (data["filename"] ?? data["file"] ?? "").trim() || undefined;

      if (!url && fileRef && options.capabilityAdapter && options.bridge?.isConnected()) {
        const imgInfo = await options.capabilityAdapter
          .getImage(options.bridge, fileRef)
          .catch(() => null);
        if (imgInfo?.ok) {
          url = imgInfo.url ?? url;
          fileRef = imgInfo.file ?? fileRef;
          base64 = imgInfo.base64;
          resolvedName = resolvedName ?? imgInfo.fileName;
        }
      }

      const bytes = await resolveBinaryPayload({
        localFile: fileRef,
        url,
        base64,
        maxBytes: QQ_MAX_IMAGE_BYTES,
        fetchFn,
      });

      if (bytes !== null) {
        const mimeType = sniffMimeFromBytes(bytes, resolvedName);
        const safeName = ensureExtension(
          sanitizeSafeFileName(resolvedName, isSticker ? "qq-sticker" : "qq-image"),
          mimeType,
        );
        const localPath = stageBytesToDisk(stagingRoot, safeName, bytes);
        attachments.push({
          kind: isSticker ? "sticker" : "image",
          name: safeName,
          mimeType: mimeType.startsWith("image/") ? mimeType : "image/png",
          sizeBytes: bytes.byteLength,
          localPath,
          ...(summary ? { caption: summary } : {}),
          ...(data["emoji_id"] ? { emojiId: data["emoji_id"] } : {}),
        });
      } else {
        const caption = summary || data["emoji_id"] || resolvedName || "图片";
        mediaNotes.push(isSticker ? `[QQ表情包：${caption}]` : `[QQ图片：${caption}]`);
      }
      continue;
    }

    if (type === "video") {
      let url = (data["url"] ?? "").trim() || undefined;
      let fileRef = (data["file"] ?? "").trim() || undefined;
      let base64: string | undefined;
      let resolvedName = (data["filename"] ?? data["file"] ?? "").trim() || undefined;

      if (!url && fileRef && options.capabilityAdapter && options.bridge?.isConnected()) {
        const fileInfo = await options.capabilityAdapter
          .getFile(options.bridge, fileRef)
          .catch(() => null);
        if (fileInfo?.ok) {
          url = fileInfo.url ?? url;
          fileRef = fileInfo.file ?? fileRef;
          base64 = fileInfo.base64;
          resolvedName = resolvedName ?? fileInfo.fileName;
        }
      }

      const bytes = await resolveBinaryPayload({
        localFile: fileRef,
        url,
        base64,
        maxBytes: QQ_MAX_FILE_BYTES,
        fetchFn,
      });

      if (bytes !== null) {
        const mimeType = sniffMimeFromBytes(bytes, resolvedName);
        const safeName = ensureExtension(
          sanitizeSafeFileName(resolvedName, "qq-video"),
          mimeType.startsWith("video/") ? mimeType : "video/mp4",
        );
        const localPath = stageBytesToDisk(stagingRoot, safeName, bytes);
        const keyframes = await extractKeyframes(localPath, join(stagingRoot, "keyframes")).catch(
          () => [],
        );
        attachments.push({
          kind: "video",
          name: safeName,
          mimeType: mimeType.startsWith("video/") ? mimeType : "video/mp4",
          sizeBytes: bytes.byteLength,
          localPath,
          ...(keyframes.length > 0 ? { keyframePaths: keyframes } : {}),
        });
      } else {
        mediaNotes.push(`[QQ视频：${sanitizeSafeFileName(resolvedName, "video.mp4")}（未能下载）]`);
      }
      continue;
    }

    if (type === "file") {
      let url = (data["url"] ?? "").trim() || undefined;
      let fileRef = (data["file"] ?? data["path"] ?? "").trim() || undefined;
      const fileId = (data["file_id"] ?? data["id"] ?? "").trim() || undefined;
      const busid = (data["busid"] ?? "").trim() || undefined;
      let base64: string | undefined;
      let resolvedName =
        (data["name"] ?? data["filename"] ?? data["file"] ?? "").trim() || undefined;

      if (!url && options.capabilityAdapter && options.bridge?.isConnected()) {
        if (fileId || fileRef) {
          const fileInfo = await options.capabilityAdapter
            .getFile(options.bridge, fileId ?? fileRef!)
            .catch(() => null);
          if (fileInfo?.ok) {
            url = fileInfo.url ?? url;
            fileRef = fileInfo.file ?? fileRef;
            base64 = fileInfo.base64;
            resolvedName = resolvedName ?? fileInfo.fileName;
          }
        }
        if (!url && fileId) {
          const urlRes =
            options.channel === "qq_group" && options.groupId
              ? await options.capabilityAdapter
                  .getGroupFileUrl(options.bridge, options.groupId, fileId, busid)
                  .catch(() => null)
              : await options.capabilityAdapter
                  .getPrivateFileUrl(options.bridge, fileId)
                  .catch(() => null);
          if (urlRes?.ok && urlRes.url) {
            url = urlRes.url;
          }
        }
      }

      const bytes = await resolveBinaryPayload({
        localFile: fileRef,
        url,
        base64,
        maxBytes: QQ_MAX_FILE_BYTES,
        fetchFn,
      });

      if (bytes !== null) {
        const mimeType = sniffMimeFromBytes(bytes, resolvedName);
        const safeName = ensureExtension(sanitizeSafeFileName(resolvedName, "qq-file"), mimeType);
        const localPath = stageBytesToDisk(stagingRoot, safeName, bytes);
        attachments.push({
          kind: mimeType.startsWith("image/")
            ? "image"
            : mimeType.startsWith("video/")
              ? "video"
              : mimeType.startsWith("audio/")
                ? "audio"
                : "file",
          name: safeName,
          mimeType,
          sizeBytes: bytes.byteLength,
          localPath,
        });
      } else {
        mediaNotes.push(`[QQ文件：${sanitizeSafeFileName(resolvedName, "file")}（未能下载）]`);
      }
      continue;
    }

    if (type === "record") {
      let url = (data["url"] ?? "").trim() || undefined;
      let fileRef = (data["file"] ?? "").trim() || undefined;
      let base64: string | undefined;
      if (!url && fileRef && options.capabilityAdapter && options.bridge?.isConnected()) {
        const recInfo = await options.capabilityAdapter
          .getRecord(options.bridge, fileRef)
          .catch(() => null);
        if (recInfo?.ok) {
          url = recInfo.url ?? url;
          fileRef = recInfo.file ?? fileRef;
          base64 = recInfo.base64;
        }
      }
      const bytes = await resolveBinaryPayload({
        localFile: fileRef,
        url,
        base64,
        maxBytes: QQ_MAX_FILE_BYTES,
        fetchFn,
      });
      if (bytes !== null) {
        const mimeType = sniffMimeFromBytes(bytes, fileRef ?? "qq-voice.mp3");
        const safeName = ensureExtension(sanitizeSafeFileName(fileRef, "qq-voice"), mimeType);
        const localPath = stageBytesToDisk(stagingRoot, safeName, bytes);
        attachments.push({
          kind: "audio",
          name: safeName,
          mimeType: mimeType.startsWith("audio/") ? mimeType : "audio/mpeg",
          sizeBytes: bytes.byteLength,
          localPath,
        });
      } else {
        mediaNotes.push("[QQ语音消息]");
      }
    }
  }

  return {
    attachments,
    mediaNotes,
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(hasForwardContent ? { hasForwardContent: true } : {}),
  };
}
