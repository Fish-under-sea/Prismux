import * as NodeCrypto from "node:crypto";
import type { InboundMediaAttachment } from "@prismux/protocol";
import type { InboundEmailMessage } from "./types.js";

export const MAX_EMAIL_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_EMAIL_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_EMAIL_ATTACHMENTS = 16;

export function normalizeEmailAddressList(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return raw.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function decodeBase64UrlToBuffer(input: string): Buffer {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/").replace(/\s+/g, "");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(`${normalized}${"=".repeat(padLen)}`, "base64");
}

export function decodeBase64Url(input: string): string {
  return decodeBase64UrlToBuffer(input).toString("utf8");
}

function decodeBytesWithCharset(bytes: Uint8Array, rawCharset?: string): string {
  const charset = (rawCharset ?? "utf-8")
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  const normalized =
    charset === "gb2312" || charset === "gbk" || charset === "cp936"
      ? "gb18030"
      : charset === "utf8"
        ? "utf-8"
        : charset || "utf-8";
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("utf8");
  }
}

function decodeQuotedPrintableBytes(raw: string): Buffer {
  const unfolded = raw.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    const ch = unfolded[i]!;
    if (
      ch === "=" &&
      i + 2 < unfolded.length &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      out.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(out);
}

/**
 * Decodes RFC 2047 encoded-word header values (e.g. `=?UTF-8?B?...?=` / `=?GB18030?Q?...?=`).
 */
export function decodeRfc2047EncodedWords(raw: string): string {
  if (!raw || !raw.includes("=?")) return raw;
  // Adjacent encoded words separated only by linear whitespace collapse their intervening space per RFC 2047 §6.2.
  const collapsed = raw.replace(/\?=\s+=\?/g, "?==?");
  return collapsed.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (full, charset: string, encoding: string, payload: string) => {
      try {
        if (encoding.toUpperCase() === "B") {
          const buf = Buffer.from(payload, "base64");
          return decodeBytesWithCharset(buf, charset);
        }
        const qBuf = decodeQuotedPrintableBytes(payload.replaceAll("_", " "));
        return decodeBytesWithCharset(qBuf, charset);
      } catch {
        return full;
      }
    },
  );
}

function extractHeaderParam(headerValue: string, paramName: string): string | undefined {
  // Check RFC 2231 extended syntax first: `filename*=UTF-8''%E4%B8%AD%E6%96%87.pdf`
  const extRe = new RegExp(`(?:^|;)\\s*${paramName}\\*\\s*=\\s*([^;\\r\\n]+)`, "i");
  const extMatch = extRe.exec(headerValue);
  if (extMatch?.[1]) {
    const rawVal = extMatch[1].trim().replace(/^["']|["']$/g, "");
    const parts = rawVal.split("'");
    if (parts.length >= 3) {
      const charset = parts[0] || "utf-8";
      const encoded = parts.slice(2).join("'");
      try {
        const pctBytes: number[] = [];
        for (let i = 0; i < encoded.length; i += 1) {
          if (
            encoded[i] === "%" &&
            i + 2 < encoded.length &&
            /^[0-9A-Fa-f]{2}$/.test(encoded.slice(i + 1, i + 3))
          ) {
            pctBytes.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            pctBytes.push(encoded.charCodeAt(i) & 0xff);
          }
        }
        return decodeBytesWithCharset(Uint8Array.from(pctBytes), charset);
      } catch {
        return encoded;
      }
    }
  }
  const plainRe = new RegExp(
    `(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^;\\s]+))`,
    "i",
  );
  const match = plainRe.exec(headerValue);
  const val = match?.[1] ?? match?.[2] ?? match?.[3];
  return val !== undefined ? decodeRfc2047EncodedWords(val.trim()) : undefined;
}

function decodeMimeTransferBytes(body: string, transferEncoding: string | undefined): Buffer {
  const enc = (transferEncoding ?? "").trim().toLowerCase();
  if (enc === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64");
    } catch {
      return Buffer.from(body, "utf8");
    }
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintableBytes(body);
  }
  return Buffer.from(body, "binary");
}

function stripQuotedPrintableOrBase64(
  body: string,
  transferEncoding: string | undefined,
  charset?: string,
): string {
  const enc = (transferEncoding ?? "").trim().toLowerCase();
  if (enc === "base64" || enc === "quoted-printable") {
    return decodeBytesWithCharset(decodeMimeTransferBytes(body, enc), charset);
  }
  return body;
}

function parseMimeHeaders(headerBlock: string): Map<string, string> {
  const unfoldedLines: string[] = [];
  for (const line of headerBlock.split("\n")) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfoldedLines.length > 0) {
      const idx = unfoldedLines.length - 1;
      unfoldedLines[idx] = `${unfoldedLines[idx]} ${line.trim()}`;
    } else {
      unfoldedLines.push(line);
    }
  }

  const headers = new Map<string, string>();
  for (const line of unfoldedLines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (!headers.has(key)) {
      headers.set(key, val);
    } else {
      headers.set(key, `${headers.get(key)}, ${val}`);
    }
  }
  return headers;
}

export function inferEmailAttachmentKind(mimeType: string): InboundMediaAttachment["kind"] {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("video/")) return "video";
  if (lower.startsWith("audio/")) return "audio";
  return "file";
}

function parseMimeEntityRecursive(
  headers: Map<string, string>,
  rawBody: string,
  collector: {
    text?: string;
    html?: string;
    attachments: InboundMediaAttachment[];
  },
  depth = 0,
): void {
  if (depth > 8) return;
  const contentType = headers.get("content-type") ?? "text/plain; charset=utf-8";
  const mimeType = contentType.split(";")[0]?.trim().toLowerCase() || "text/plain";
  const transferEncoding = headers.get("content-transfer-encoding");
  const disposition = headers.get("content-disposition") ?? "";
  const contentId = headers.get("content-id")?.replace(/^<|>$/g, "").trim();

  if (mimeType.startsWith("multipart/")) {
    const boundary = extractHeaderParam(contentType, "boundary");
    if (!boundary) return;
    const delimiter = `--${boundary}`;
    const segments = rawBody.split(delimiter);
    for (let i = 1; i < segments.length; i += 1) {
      let part = segments[i]!;
      if (part.startsWith("--")) break; // closing boundary
      if (part.startsWith("\n")) part = part.slice(1);
      const trimmedEnd = part.replace(/\n$/, "");
      const sepIdx = trimmedEnd.indexOf("\n\n");
      if (sepIdx < 0) continue;
      const partHeaders = parseMimeHeaders(trimmedEnd.slice(0, sepIdx));
      const partBody = trimmedEnd.slice(sepIdx + 2);
      parseMimeEntityRecursive(partHeaders, partBody, collector, depth + 1);
    }
    return;
  }

  const filename =
    extractHeaderParam(disposition, "filename") ?? extractHeaderParam(contentType, "name");
  const isAttachmentDisposition = /^attachment\b/i.test(disposition.trim());
  const isInlineCidMedia =
    Boolean(contentId) &&
    (mimeType.startsWith("image/") ||
      mimeType.startsWith("video/") ||
      mimeType.startsWith("audio/"));
  const isBinaryPart = !mimeType.startsWith("text/") && mimeType !== "application/pgp-signature";

  if (isAttachmentDisposition || isInlineCidMedia || filename || isBinaryPart) {
    if (collector.attachments.length >= MAX_EMAIL_ATTACHMENTS) return;
    const bytes = decodeMimeTransferBytes(rawBody, transferEncoding);
    const kind = inferEmailAttachmentKind(mimeType);
    const maxBytes = kind === "image" ? MAX_EMAIL_IMAGE_BYTES : MAX_EMAIL_FILE_BYTES;
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return;
    const ext =
      mimeType
        .split("/")[1]
        ?.replace(/[^a-z0-9]/gi, "")
        .slice(0, 8) || "bin";
    const resolvedName =
      filename?.trim() ||
      (contentId
        ? `cid-${contentId.replace(/[^a-zA-Z0-9._-]/g, "_")}.${ext}`
        : `email-part-${collector.attachments.length + 1}.${ext}`);
    collector.attachments.push({
      kind,
      name: resolvedName,
      mimeType,
      sizeBytes: bytes.byteLength,
      base64: bytes.toString("base64"),
      ...(contentId ? { caption: `内嵌资源 cid:${contentId}` } : {}),
    });
    return;
  }

  const charset = extractHeaderParam(contentType, "charset");
  const decodedText = stripQuotedPrintableOrBase64(rawBody, transferEncoding, charset);
  if (mimeType === "text/plain" && collector.text === undefined) {
    collector.text = decodedText;
  } else if (mimeType === "text/html" && collector.html === undefined) {
    collector.html = decodedText;
  } else if (collector.text === undefined) {
    collector.text = decodedText;
  }
}

/**
 * Parses a raw RFC 822 / MIME email string (including nested `multipart/*`, RFC 2047 Chinese
 * headers/filenames, inline `cid:` images, and file attachments) into an `InboundEmailMessage`.
 */
export function parseRawRfc822Email(
  raw: string,
  metadata?: {
    uid?: number;
    labels?: string[];
    historyId?: string;
  },
): InboundEmailMessage {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const separatorIdx = normalized.indexOf("\n\n");
  const headerBlock = separatorIdx >= 0 ? normalized.slice(0, separatorIdx) : normalized;
  const rawBody = separatorIdx >= 0 ? normalized.slice(separatorIdx + 2) : "";

  const headers = parseMimeHeaders(headerBlock);
  const collector: {
    text?: string;
    html?: string;
    attachments: InboundMediaAttachment[];
  } = { attachments: [] };
  parseMimeEntityRecursive(headers, rawBody, collector, 0);

  const dateHeader = headers.get("date");
  const parsedDate = dateHeader !== undefined ? Date.parse(dateHeader) : Number.NaN;

  const messageId =
    headers.get("message-id") ??
    `raw-${NodeCrypto.createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;

  return {
    messageId,
    from: decodeRfc2047EncodedWords(headers.get("from") ?? ""),
    to: normalizeEmailAddressList(headers.get("to")).map((addr) => decodeRfc2047EncodedWords(addr)),
    cc: normalizeEmailAddressList(headers.get("cc")).map((addr) => decodeRfc2047EncodedWords(addr)),
    subject: decodeRfc2047EncodedWords(headers.get("subject") ?? ""),
    ...(collector.text !== undefined ? { textBody: collector.text } : {}),
    ...(collector.html !== undefined ? { htmlBody: collector.html } : {}),
    ...(collector.attachments.length > 0 ? { attachments: collector.attachments } : {}),
    rawRfc822: raw,
    ...(metadata?.labels !== undefined ? { labels: [...metadata.labels] } : {}),
    receivedAt: Number.isFinite(parsedDate) ? parsedDate : Date.now(),
    ...(metadata?.historyId !== undefined ? { historyId: metadata.historyId } : {}),
    ...(metadata?.uid !== undefined ? { uid: metadata.uid } : {}),
  };
}
