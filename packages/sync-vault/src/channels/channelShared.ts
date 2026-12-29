import * as NodeCrypto from "node:crypto";
import type { WatchdogHttpResponse } from "../stallWatchdog.js";
import type { ConditionalWriteResult, SecretResolver } from "../types.js";

export interface ChannelRuntimeOptions {
  resolveSecret?: SecretResolver;
  stallTimeoutMs?: number;
  metadataTimeoutMs?: number;
}

export interface RemoteHeadResult {
  exists: boolean;
  etag: string | null;
  contentLength?: number;
}

export interface GitHubAccessProbeResult extends RemoteHeadResult {
  repoFullName?: string;
  isPrivate?: boolean;
  defaultBranch?: string;
  emptyRepo?: boolean;
  hasToken: boolean;
  canPush?: boolean;
}

export interface RemoteDownloadResult {
  data: Buffer;
  etag: string | null;
}

export interface WebDavEntry {
  href: string;
  etag: string | null;
  contentLength?: number;
  lastModified?: string;
}

export interface GitHubCommitSummary {
  sha: string;
  message: string;
  author?: string;
  date?: string;
}

export interface GitHubDiffFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface GitHubDiffPreview {
  branch: string;
  filePath: string;
  commits: GitHubCommitSummary[];
  compare?: {
    baseRef: string;
    headRef: string;
    status: string;
    aheadBy: number;
    behindBy: number;
    files: GitHubDiffFile[];
  };
  localComparison?: {
    hasRemote: boolean;
    remoteSha: string | null;
    remoteBytes: number;
    localBytes: number;
    remoteSha256: string | null;
    localSha256: string;
    changed: boolean;
  };
}

export interface GitHubRollbackResult {
  rolledBackToCommit: string;
  newCommitSha: string | null;
  etag: string | null;
  conflictDetected: boolean;
  restoredBytes: number;
}

export class SyncHttpError extends Error {
  readonly statusCode: number;
  readonly body: string;

  constructor(statusCode: number, message: string, body = "") {
    super(message);
    this.name = "SyncHttpError";
    this.statusCode = statusCode;
    this.body = body;
  }
}

export function normalizeEtag(raw: string | string[] | undefined | null): string | null {
  if (raw === undefined || raw === null) return null;
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (!first) return null;
  let value = first.trim();
  if (value.startsWith("W/")) {
    value = value.slice(2).trim();
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  }
  return value.length > 0 ? value : null;
}

export function formatIfMatchHeader(etag: string): string {
  const trimmed = etag.trim();
  if (trimmed === "*") return "*";
  const clean = normalizeEtag(trimmed) ?? trimmed;
  return `"${clean}"`;
}

export function sha256Hex(data: Buffer | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

export function hmacSha256(key: Buffer | string, data: string): Buffer {
  return NodeCrypto.createHmac("sha256", key).update(data, "utf8").digest();
}

export function awsUriEncode(value: string, encodeSlash = true): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return encodeSlash ? encoded : encoded.replace(/%2F/g, "/");
}

export function decodeSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function joinUrlPath(baseUrl: string, relativePath: string): URL {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, "");
  const cleanRel = relativePath.replace(/^\/+/, "");
  const segments = cleanRel
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(decodeSafe(s)));
  url.pathname = `${basePath}/${segments.join("/")}`.replace(/\/+/g, "/");
  return url;
}

export async function resolveConfiguredSecret(
  inlineSecret: string | undefined,
  secretRef: string | undefined,
  resolver: SecretResolver | undefined,
): Promise<string> {
  if (inlineSecret !== undefined && inlineSecret.length > 0) {
    return inlineSecret;
  }
  if (secretRef && resolver) {
    const resolved = await resolver(secretRef);
    if (resolved !== undefined) {
      return resolved;
    }
  }
  return "";
}

/** 识别 S3 / 网关的认证或签名错误，避免将其误判为不支持条件头而降级无条件 PUT。 */
function isNonConditionalClientError(statusCode: number, bodyText: string): boolean {
  if (statusCode !== 400) return false;
  return /SignatureDoesNotMatch|InvalidAccessKeyId|ExpiredToken|RequestTimeTooSkewed|MalformedXML|InvalidBucketName|InvalidDigest|BadDigest/i.test(
    bodyText,
  );
}

export async function executeConditionalPutWithHeadFallback(params: {
  channelLabel: string;
  expectedEtag: string | null;
  sendConditionalPut: () => Promise<WatchdogHttpResponse>;
  sendUnconditionalPut: () => Promise<WatchdogHttpResponse>;
  headCheck: () => Promise<RemoteHeadResult>;
}): Promise<ConditionalWriteResult> {
  const res = await params.sendConditionalPut();

  if (res.statusCode >= 200 && res.statusCode < 300) {
    return {
      etag: normalizeEtag(res.headers.etag),
      conflictDetected: false,
    };
  }

  if (res.statusCode === 412 || res.statusCode === 409) {
    const currentEtag =
      normalizeEtag(res.headers.etag) ??
      (await params.headCheck().catch(() => ({ exists: false, etag: null }))).etag;
    return {
      etag: currentEtag,
      conflictDetected: true,
    };
  }

  const bodyText = res.body.toString("utf8");

  // 兼容不支持条件请求头的旧式 NAS / S3 网关（501 或非签名类 400），降级至 HEAD ETag 校验。
  if (
    res.statusCode === 501 ||
    (res.statusCode === 400 && !isNonConditionalClientError(res.statusCode, bodyText))
  ) {
    const headInfo = await params.headCheck();
    const matched =
      params.expectedEtag === null
        ? !headInfo.exists
        : headInfo.exists && normalizeEtag(headInfo.etag) === normalizeEtag(params.expectedEtag);

    if (!matched) {
      return {
        etag: headInfo.etag,
        conflictDetected: true,
        degradedToHead: true,
      };
    }

    const fallbackRes = await params.sendUnconditionalPut();
    if (fallbackRes.statusCode >= 200 && fallbackRes.statusCode < 300) {
      return {
        etag: normalizeEtag(fallbackRes.headers.etag),
        conflictDetected: false,
        degradedToHead: true,
      };
    }

    if (fallbackRes.statusCode === 412 || fallbackRes.statusCode === 409) {
      const currentEtag =
        normalizeEtag(fallbackRes.headers.etag) ??
        (await params.headCheck().catch(() => ({ exists: false, etag: null }))).etag;
      return {
        etag: currentEtag,
        conflictDetected: true,
        degradedToHead: true,
      };
    }

    throw new SyncHttpError(
      fallbackRes.statusCode,
      `${params.channelLabel} degraded PUT failed with HTTP ${fallbackRes.statusCode}`,
      fallbackRes.body.toString("utf8"),
    );
  }

  throw new SyncHttpError(
    res.statusCode,
    `${params.channelLabel} PUT failed with HTTP ${res.statusCode}`,
    bodyText,
  );
}
