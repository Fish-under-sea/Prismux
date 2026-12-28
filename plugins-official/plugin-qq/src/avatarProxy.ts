import { writeFileAtomicSync } from "./version.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type QqAvatarEntityType = "group" | "user";

export interface QqAvatarFetchSuccess {
  readonly ok: true;
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly fromCache: boolean;
}

export interface QqAvatarFetchFailure {
  readonly ok: false;
  readonly statusCode: 400 | 404 | 502;
  readonly error: string;
}

export type QqAvatarFetchResult = QqAvatarFetchSuccess | QqAvatarFetchFailure;

interface AvatarCacheEntry {
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly fetchedAt: number;
}

interface DiskAvatarMeta {
  readonly contentType: string;
  readonly fetchedAt: number;
}

const VALID_QQ_ID_RE = /^\d{5,15}$/;
const MAX_AVATAR_BYTES = 512 * 1024;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const MAX_MEMORY_ENTRIES = 128;

export function isValidQqAvatarType(raw: unknown): raw is QqAvatarEntityType {
  return raw === "group" || raw === "user";
}

export function isValidQqAvatarId(raw: unknown): raw is string {
  return typeof raw === "string" && VALID_QQ_ID_RE.test(raw.trim());
}

/**
 * Strictly constructs an official Tencent QQ public avatar CDN URL from validated numeric IDs.
 * Never accepts arbitrary hosts or user-controlled URLs (zero SSRF surface).
 */
export function buildOfficialQqAvatarUrl(type: QqAvatarEntityType, id: string): string {
  const cleanId = id.trim();
  if (!VALID_QQ_ID_RE.test(cleanId)) {
    throw new Error(`Invalid QQ ${type} ID: ${id}`);
  }
  if (type === "group") {
    return `https://p.qlogo.cn/gh/${cleanId}/${cleanId}/100`;
  }
  return `https://q1.qlogo.cn/g?b=qq&nk=${cleanId}&s=100`;
}

/**
 * Sniffs image magic bytes to ensure only genuine raster images are cached and served.
 */
export function detectImageContentType(bytes: Buffer): string | null {
  if (bytes.length < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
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
    return "image/png";
  }
  // GIF: GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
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
    return "image/webp";
  }
  return null;
}

export interface QqAvatarCacheProxyOptions {
  readonly dataDir: string;
  readonly fetchImpl?: typeof fetch;
  readonly ttlMs?: number;
  readonly failureBackoffMs?: number;
  readonly now?: () => number;
}

export class QqAvatarCacheProxy {
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;
  private readonly failureBackoffMs: number;
  private readonly now: () => number;
  private readonly memoryCache = new Map<string, AvatarCacheEntry>();
  private readonly failedAtByKey = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<QqAvatarFetchResult>>();

  constructor(options: QqAvatarCacheProxyOptions) {
    this.cacheDir = join(options.dataDir, "avatar-cache");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.ttlMs = Math.max(60_000, options.ttlMs ?? DEFAULT_TTL_MS);
    this.failureBackoffMs = Math.max(5_000, options.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS);
    this.now = options.now ?? (() => Date.now());
  }

  async resolveAvatar(rawType: unknown, rawId: unknown): Promise<QqAvatarFetchResult> {
    if (!isValidQqAvatarType(rawType)) {
      return { ok: false, statusCode: 400, error: "Invalid avatar type; expected group or user." };
    }
    const cleanId = typeof rawId === "string" ? rawId.trim() : "";
    if (!isValidQqAvatarId(cleanId)) {
      return { ok: false, statusCode: 400, error: "Invalid QQ numeric ID." };
    }

    const key = `${rawType}:${cleanId}`;
    const nowTs = this.now();

    const mem = this.memoryCache.get(key);
    if (mem && nowTs - mem.fetchedAt < this.ttlMs) {
      return { ok: true, contentType: mem.contentType, bytes: mem.bytes, fromCache: true };
    }

    const diskEntry = this.readDiskEntry(rawType, cleanId);
    if (diskEntry && nowTs - diskEntry.fetchedAt < this.ttlMs) {
      this.remember(key, diskEntry);
      return {
        ok: true,
        contentType: diskEntry.contentType,
        bytes: diskEntry.bytes,
        fromCache: true,
      };
    }

    const lastFailedAt = this.failedAtByKey.get(key);
    if (lastFailedAt !== undefined && nowTs - lastFailedAt < this.failureBackoffMs) {
      if (diskEntry) {
        return {
          ok: true,
          contentType: diskEntry.contentType,
          bytes: diskEntry.bytes,
          fromCache: true,
        };
      }
      return { ok: false, statusCode: 404, error: "Avatar temporarily unavailable." };
    }

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const promise = this.fetchAndCache(rawType, cleanId, key, diskEntry).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  private async fetchAndCache(
    type: QqAvatarEntityType,
    id: string,
    key: string,
    staleDiskFallback: AvatarCacheEntry | null,
  ): Promise<QqAvatarFetchResult> {
    const url = buildOfficialQqAvatarUrl(type, id);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        headers: {
          Accept: "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8",
          "User-Agent": "Prismux-QQ-Avatar/1.0",
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        this.failedAtByKey.set(key, this.now());
        if (staleDiskFallback) {
          return {
            ok: true,
            contentType: staleDiskFallback.contentType,
            bytes: staleDiskFallback.bytes,
            fromCache: true,
          };
        }
        return { ok: false, statusCode: 404, error: `Upstream HTTP ${response.status}` };
      }

      const rawArrayBuf = await response.arrayBuffer();
      const bytes = Buffer.from(rawArrayBuf);
      if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) {
        this.failedAtByKey.set(key, this.now());
        if (staleDiskFallback) {
          return {
            ok: true,
            contentType: staleDiskFallback.contentType,
            bytes: staleDiskFallback.bytes,
            fromCache: true,
          };
        }
        return { ok: false, statusCode: 404, error: "Invalid avatar payload size." };
      }

      const contentType = detectImageContentType(bytes);
      if (!contentType) {
        this.failedAtByKey.set(key, this.now());
        if (staleDiskFallback) {
          return {
            ok: true,
            contentType: staleDiskFallback.contentType,
            bytes: staleDiskFallback.bytes,
            fromCache: true,
          };
        }
        return { ok: false, statusCode: 404, error: "Response is not a recognized raster image." };
      }

      const entry: AvatarCacheEntry = {
        contentType,
        bytes,
        fetchedAt: this.now(),
      };
      this.failedAtByKey.delete(key);
      this.remember(key, entry);
      this.writeDiskEntry(type, id, entry);
      return { ok: true, contentType, bytes, fromCache: false };
    } catch {
      this.failedAtByKey.set(key, this.now());
      if (staleDiskFallback) {
        return {
          ok: true,
          contentType: staleDiskFallback.contentType,
          bytes: staleDiskFallback.bytes,
          fromCache: true,
        };
      }
      return { ok: false, statusCode: 502, error: "Avatar upstream fetch failed." };
    }
  }

  private remember(key: string, entry: AvatarCacheEntry): void {
    this.memoryCache.delete(key);
    this.memoryCache.set(key, entry);
    if (this.memoryCache.size > MAX_MEMORY_ENTRIES) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.memoryCache.delete(oldestKey);
      }
    }
  }

  private getDiskPaths(
    type: QqAvatarEntityType,
    id: string,
  ): { binPath: string; metaPath: string } {
    const stem = `${type}-${id}`;
    return {
      binPath: join(this.cacheDir, `${stem}.bin`),
      metaPath: join(this.cacheDir, `${stem}.meta.json`),
    };
  }

  private readDiskEntry(type: QqAvatarEntityType, id: string): AvatarCacheEntry | null {
    try {
      const { binPath, metaPath } = this.getDiskPaths(type, id);
      if (!existsSync(binPath) || !existsSync(metaPath)) return null;
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<DiskAvatarMeta>;
      if (typeof meta.contentType !== "string" || typeof meta.fetchedAt !== "number") {
        return null;
      }
      const bytes = readFileSync(binPath);
      if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return null;
      return {
        contentType: meta.contentType,
        bytes,
        fetchedAt: meta.fetchedAt,
      };
    } catch {
      return null;
    }
  }

  private writeDiskEntry(type: QqAvatarEntityType, id: string, entry: AvatarCacheEntry): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      const { binPath, metaPath } = this.getDiskPaths(type, id);
      writeFileAtomicSync(binPath, entry.bytes);
      const meta: DiskAvatarMeta = {
        contentType: entry.contentType,
        fetchedAt: entry.fetchedAt,
      };
      writeFileAtomicSync(metaPath, JSON.stringify(meta));
    } catch {
      // Non-fatal: in-memory cache still serves the request.
    }
  }
}
