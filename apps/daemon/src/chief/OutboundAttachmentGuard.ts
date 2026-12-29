import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { OutboundFileAttachment, OutboundFileAttachmentKind } from "@prismux/protocol";

export const MAX_OUTBOUND_ATTACHMENTS = 8 as const;
export const MAX_EMAIL_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_QQ_ATTACHMENTS_TOTAL_BYTES = 50 * 1024 * 1024;

export interface ResolvedOutboundAttachment {
  readonly path: string;
  readonly realPath: string;
  readonly name: string;
  readonly mimeType: string;
  readonly kind: Exclude<OutboundFileAttachmentKind, "auto">;
  readonly sizeBytes: number;
}

export class OutboundAttachmentSecurityError extends Error {
  readonly code:
    | "ATTACHMENT_COUNT_EXCEEDED"
    | "ATTACHMENT_PATH_INVALID"
    | "ATTACHMENT_SENSITIVE_BLOCKED"
    | "ATTACHMENT_NOT_FOUND"
    | "ATTACHMENT_NOT_REGULAR_FILE"
    | "ATTACHMENT_SIZE_EXCEEDED"
    | "ATTACHMENT_CHANNEL_FORBIDDEN";
  readonly statusCode: number;

  constructor(code: OutboundAttachmentSecurityError["code"], message: string, statusCode = 400) {
    super(message);
    this.name = "OutboundAttachmentSecurityError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const SENSITIVE_DIR_SEGMENTS = new Set<string>([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  "keyring",
  "keyrings",
  "vault",
  "secrets",
  "prismux-secrets",
]);

const SENSITIVE_EXACT_FILENAMES = new Set<string>([
  "id_rsa",
  "id_rsa.pub",
  "id_ed25519",
  "id_ed25519.pub",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
  ".env",
  ".git-credentials",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "cookies",
  "cookies-journal",
  "login data",
  "login data for account",
  "web data",
  "local state",
  "credentials",
  "credentials.json",
  "credentials.enc",
  "secrets.json",
  "secrets.enc",
  "vault.db",
  "vault.enc",
  "vault.json",
  "token.json",
  "tokens.json",
]);

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /\.prismux\/vault/i,
  /prismux-secrets/i,
  /\/\.env(?:\.[^/]+)?$/i,
  /\/(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.[^/]+)?$/i,
  /\/(?:chrome|edge|chromium|brave|opera|vivaldi)\/user data\/.*\/(?:cookies|login data|web data|local state)$/i,
  /\/firefox\/profiles\/.*\/(?:logins\.json|key4\.db|cookies\.sqlite)$/i,
  /\.vscdb(?:\.backup)?$/i,
  /\.(?:pem|p12|pfx|jks|kdbx|key)$/i,
];

/**
 * Checks whether a local filesystem path points to a credential, private key,
 * browser cookie store, vault, or `.env` secret file that MUST NEVER leave the host.
 */
export function isSensitiveAttachmentPath(rawPath: string): {
  readonly blocked: boolean;
  readonly reason?: string;
} {
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+/g, "/").trim();
  if (normalized.length === 0) {
    return { blocked: true, reason: "附件路径为空。" };
  }
  const lower = normalized.toLowerCase();
  const segments = lower.split("/").filter((s) => s.length > 0);
  const basename = segments[segments.length - 1] ?? "";

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    if (
      SENSITIVE_DIR_SEGMENTS.has(seg) ||
      seg.startsWith("vault-") ||
      seg.startsWith("prismux-secrets")
    ) {
      return {
        blocked: true,
        reason: `路径命中敏感目录保护规则（${seg}），已物理拦截外发。`,
      };
    }
  }

  if (
    SENSITIVE_EXACT_FILENAMES.has(basename) ||
    basename.startsWith(".env.") ||
    basename.startsWith("prismux-secrets") ||
    basename.startsWith("vault.") ||
    basename.includes("id_rsa") ||
    basename.includes("id_ed25519") ||
    basename.endsWith(".vscdb") ||
    basename.endsWith(".vscdb.backup")
  ) {
    return {
      blocked: true,
      reason: `文件名命中凭据/密钥防泄密黑名单（${basename}），已物理拦截外发。`,
    };
  }

  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    if (pattern.test(lower)) {
      return {
        blocked: true,
        reason: "路径命中敏感凭据/密钥/浏览器状态防泄密规则，已物理拦截外发。",
      };
    }
  }

  return { blocked: false };
}

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".amr": "audio/amr",
  ".silk": "audio/silk",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
};

export function inferAttachmentMimeType(filePath: string, headBytes?: Buffer): string {
  if (headBytes && headBytes.length >= 4) {
    if (
      headBytes[0] === 0x89 &&
      headBytes[1] === 0x50 &&
      headBytes[2] === 0x4e &&
      headBytes[3] === 0x47
    ) {
      return "image/png";
    }
    if (headBytes[0] === 0xff && headBytes[1] === 0xd8 && headBytes[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      headBytes[0] === 0x47 &&
      headBytes[1] === 0x49 &&
      headBytes[2] === 0x46 &&
      headBytes[3] === 0x38
    ) {
      return "image/gif";
    }
    if (
      headBytes.length >= 12 &&
      headBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      headBytes.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    if (headBytes.subarray(0, 4).toString("ascii") === "%PDF") {
      return "application/pdf";
    }
  }
  const ext = NodePath.extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

export function inferAttachmentKind(
  mimeType: string,
  filePath: string,
  explicitKind?: OutboundFileAttachmentKind,
): Exclude<OutboundFileAttachmentKind, "auto"> {
  if (
    explicitKind === "image" ||
    explicitKind === "video" ||
    explicitKind === "audio" ||
    explicitKind === "file"
  ) {
    return explicitKind;
  }
  const lowerMime = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (lowerMime.startsWith("image/") && lowerMime !== "image/svg+xml") {
    return "image";
  }
  if (lowerMime.startsWith("video/")) {
    return "video";
  }
  if (lowerMime.startsWith("audio/")) {
    return "audio";
  }
  const ext = NodePath.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) {
    return "image";
  }
  if ([".mp4", ".mov", ".webm", ".mkv", ".avi"].includes(ext)) {
    return "video";
  }
  if ([".mp3", ".wav", ".ogg", ".amr", ".silk", ".m4a", ".flac"].includes(ext)) {
    return "audio";
  }
  return "file";
}

function sanitizeOutboundAttachmentFilename(rawName: string, fallback: string): string {
  const cleaned = rawName.replace(/[\r\n\t\u0000-\u001f/\\<>:"|?*]+/g, "_").trim();
  return (cleaned.length > 0 ? cleaned : fallback).slice(0, 180);
}

export function parseRawOutboundAttachments(raw: unknown): OutboundFileAttachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const parsed: OutboundFileAttachment[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      parsed.push({ path: item.trim() });
      continue;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const filePath = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    if (!filePath) continue;
    const name =
      typeof rec["name"] === "string" && rec["name"].trim().length > 0
        ? rec["name"].trim()
        : undefined;
    const mimeType =
      typeof rec["mimeType"] === "string" && rec["mimeType"].trim().length > 0
        ? rec["mimeType"].trim()
        : undefined;
    const rawKind = rec["kind"];
    const kind: OutboundFileAttachmentKind | undefined =
      rawKind === "auto" ||
      rawKind === "image" ||
      rawKind === "file" ||
      rawKind === "video" ||
      rawKind === "audio"
        ? rawKind
        : undefined;
    parsed.push({
      path: filePath,
      ...(name !== undefined ? { name } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(kind !== undefined ? { kind } : {}),
    });
  }
  return parsed;
}

/**
 * Validates outbound file attachments before any Email, QQ DM, or host-verified owner QQ group transfer:
 * - Forbids unverified/non-owner QQ group channels by default (`ATTACHMENT_CHANNEL_FORBIDDEN`)
 * - Allows non-sensitive files in QQ group ONLY when `ownerVerified === true`
 * - Enforces max count (<= 8) & total byte budget (Email <= 20MB, QQ <= 50MB)
 * - Checks both original and `realpathSync` target against hardcoded sensitive credential/key blacklists
 * - Ensures each entry exists and is a regular file
 */
export function validateOutboundAttachments(
  rawAttachments: unknown,
  options: {
    readonly channel: "email" | "qq_private" | "qq_group";
    readonly ownerVerified?: boolean;
    readonly maxTotalBytes?: number;
    readonly maxCount?: number;
  },
): ResolvedOutboundAttachment[] {
  const list = parseRawOutboundAttachments(rawAttachments);
  if (list.length === 0) {
    return [];
  }

  if (options.channel === "qq_group" && options.ownerVerified !== true) {
    throw new OutboundAttachmentSecurityError(
      "ATTACHMENT_CHANNEL_FORBIDDEN",
      "安全红线：未通过宿主主人身份核验的 QQ 群聊禁止外发本机文件附件。",
      403,
    );
  }

  const maxCount = Math.max(1, options.maxCount ?? MAX_OUTBOUND_ATTACHMENTS);
  if (list.length > maxCount) {
    throw new OutboundAttachmentSecurityError(
      "ATTACHMENT_COUNT_EXCEEDED",
      `单次最多允许发送 ${maxCount} 个附件（当前传入 ${list.length} 个）。`,
      400,
    );
  }

  const maxTotalBytes =
    options.maxTotalBytes ??
    (options.channel === "email"
      ? MAX_EMAIL_ATTACHMENTS_TOTAL_BYTES
      : MAX_QQ_ATTACHMENTS_TOTAL_BYTES);

  let totalBytes = 0;
  const resolvedList: ResolvedOutboundAttachment[] = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx]!;
    const rawPath = item.path.trim();
    if (!rawPath || rawPath.includes("\0")) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_PATH_INVALID",
        `第 ${idx + 1} 个附件路径非法。`,
        400,
      );
    }

    const absPath = NodePath.resolve(rawPath);
    const preCheck = isSensitiveAttachmentPath(absPath);
    if (preCheck.blocked) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_SENSITIVE_BLOCKED",
        `已拒绝发送敏感文件「${NodePath.basename(absPath) || rawPath}」：${preCheck.reason}`,
        403,
      );
    }

    if (!NodeFS.existsSync(absPath)) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_NOT_FOUND",
        `附件文件不存在：${absPath}`,
        400,
      );
    }

    let realPath: string;
    let stat: NodeFS.Stats;
    try {
      realPath = NodeFS.realpathSync(absPath);
      stat = NodeFS.statSync(realPath);
    } catch (err: unknown) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_NOT_FOUND",
        `无法读取附件文件「${absPath}」：${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    }

    // Re-check resolved symlink target against sensitive path blacklist to block symlink escapes!
    const realCheck = isSensitiveAttachmentPath(realPath);
    if (realCheck.blocked) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_SENSITIVE_BLOCKED",
        `已拒绝发送指向敏感路径的文件「${NodePath.basename(absPath)}」：${realCheck.reason}`,
        403,
      );
    }

    if (!stat.isFile()) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_NOT_REGULAR_FILE",
        `附件路径必须是常规文件（不能是目录或设备文件）：${absPath}`,
        400,
      );
    }

    totalBytes += stat.size;
    if (totalBytes > maxTotalBytes) {
      const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
      const actualMb = (totalBytes / (1024 * 1024)).toFixed(2);
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_SIZE_EXCEEDED",
        `附件总大小（${actualMb} MB）超出 ${options.channel === "email" ? "邮件" : options.channel === "qq_group" ? "QQ 群聊" : "QQ 私聊"} 通道上限（${limitMb} MB）。`,
        413,
      );
    }

    // Read small header bytes for MIME sniffing without loading large files unnecessarily.
    let headBytes: Buffer | undefined;
    if (stat.size > 0) {
      try {
        const fd = NodeFS.openSync(realPath, "r");
        try {
          const buf = Buffer.alloc(Math.min(32, stat.size));
          NodeFS.readSync(fd, buf, 0, buf.length, 0);
          headBytes = buf;
        } finally {
          NodeFS.closeSync(fd);
        }
      } catch {
        headBytes = undefined;
      }
    }

    const mimeType = item.mimeType?.trim() || inferAttachmentMimeType(realPath, headBytes);
    const kind = inferAttachmentKind(mimeType, realPath, item.kind);
    const name = sanitizeOutboundAttachmentFilename(
      item.name ?? NodePath.basename(absPath),
      `attachment-${idx + 1}`,
    );

    resolvedList.push({
      path: absPath,
      realPath,
      name,
      mimeType,
      kind,
      sizeBytes: stat.size,
    });
  }

  return resolvedList;
}

/**
 * 异步版外发附件安全守卫，与 `validateOutboundAttachments` 执行完全一致的
 * 通道权限、数量上限、敏感路径（含软链接 realpath 逃逸）、常规文件、总大小与魔数探测校验，
 * 且全程零同步 FS 阻塞，供 Daemon 邮件与消息热路径调用。
 */
export async function validateOutboundAttachmentsAsync(
  rawAttachments: unknown,
  options: {
    readonly channel: "email" | "qq_private" | "qq_group";
    readonly ownerVerified?: boolean;
    readonly maxTotalBytes?: number;
    readonly maxCount?: number;
  },
): Promise<ResolvedOutboundAttachment[]> {
  const list = parseRawOutboundAttachments(rawAttachments);
  if (list.length === 0) {
    return [];
  }

  if (options.channel === "qq_group" && options.ownerVerified !== true) {
    throw new OutboundAttachmentSecurityError(
      "ATTACHMENT_CHANNEL_FORBIDDEN",
      "安全红线：未通过宿主主人身份核验的 QQ 群聊禁止外发本机文件附件。",
      403,
    );
  }

  const maxCount = Math.max(1, options.maxCount ?? MAX_OUTBOUND_ATTACHMENTS);
  if (list.length > maxCount) {
    throw new OutboundAttachmentSecurityError(
      "ATTACHMENT_COUNT_EXCEEDED",
      `单次最多允许发送 ${maxCount} 个附件（当前传入 ${list.length} 个）。`,
      400,
    );
  }

  const maxTotalBytes =
    options.maxTotalBytes ??
    (options.channel === "email"
      ? MAX_EMAIL_ATTACHMENTS_TOTAL_BYTES
      : MAX_QQ_ATTACHMENTS_TOTAL_BYTES);

  let totalBytes = 0;
  const resolvedList: ResolvedOutboundAttachment[] = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx]!;
    const rawPath = item.path.trim();
    if (!rawPath || rawPath.includes("\0")) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_PATH_INVALID",
        `第 ${idx + 1} 个附件路径非法。`,
        400,
      );
    }

    const absPath = NodePath.resolve(rawPath);
    const preCheck = isSensitiveAttachmentPath(absPath);
    if (preCheck.blocked) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_SENSITIVE_BLOCKED",
        `已拒绝发送敏感文件「${NodePath.basename(absPath) || rawPath}」：${preCheck.reason}`,
        403,
      );
    }

    let realPath: string;
    let stat: NodeFS.Stats;
    try {
      realPath = await NodeFSP.realpath(absPath);
      stat = await NodeFSP.stat(realPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_NOT_FOUND",
        code === "ENOENT"
          ? `附件文件不存在：${absPath}`
          : `无法读取附件文件「${absPath}」：${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    }

    const realCheck = isSensitiveAttachmentPath(realPath);
    if (realCheck.blocked) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_SENSITIVE_BLOCKED",
        `已拒绝发送指向敏感路径的文件「${NodePath.basename(absPath)}」：${realCheck.reason}`,
        403,
      );
    }

    if (!stat.isFile()) {
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_NOT_REGULAR_FILE",
        `附件路径必须是常规文件（不能是目录或设备文件）：${absPath}`,
        400,
      );
    }

    totalBytes += stat.size;
    if (totalBytes > maxTotalBytes) {
      const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
      const actualMb = (totalBytes / (1024 * 1024)).toFixed(2);
      throw new OutboundAttachmentSecurityError(
        "ATTACHMENT_SIZE_EXCEEDED",
        `附件总大小（${actualMb} MB）超出 ${options.channel === "email" ? "邮件" : options.channel === "qq_group" ? "QQ 群聊" : "QQ 私聊"} 通道上限（${limitMb} MB）。`,
        413,
      );
    }

    let headBytes: Buffer | undefined;
    if (stat.size > 0) {
      let handle: NodeFSP.FileHandle | null = null;
      try {
        handle = await NodeFSP.open(realPath, "r");
        const buf = Buffer.alloc(Math.min(32, stat.size));
        await handle.read(buf, 0, buf.length, 0);
        headBytes = buf;
      } catch {
        headBytes = undefined;
      } finally {
        await handle?.close().catch(() => undefined);
      }
    }

    const mimeType = item.mimeType?.trim() || inferAttachmentMimeType(realPath, headBytes);
    const kind = inferAttachmentKind(mimeType, realPath, item.kind);
    const name = sanitizeOutboundAttachmentFilename(
      item.name ?? NodePath.basename(absPath),
      `attachment-${idx + 1}`,
    );

    resolvedList.push({
      path: absPath,
      realPath,
      name,
      mimeType,
      kind,
      sizeBytes: stat.size,
    });
  }

  return resolvedList;
}
