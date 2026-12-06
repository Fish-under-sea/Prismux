import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import type { CallerScope } from "@prismux/protocol";
import type {
  AppearanceConfigStore,
  PersistedThinkingIndicatorConfig,
} from "./AppearanceConfigStore.js";

const { Buffer } = NodeBuffer;
type IncomingMessage = NodeHttp.IncomingMessage;
type ServerResponse = NodeHttp.ServerResponse;

export const MAX_THINKING_GIF_STORED_BYTES = 512 * 1024; // 512 KB
export const MAX_THINKING_GIF_REQUEST_BYTES = 2 * 1024 * 1024; // 2 MB JSON envelope

const THINKING_GIF_PATH = "/v1/appearance/thinking-gif";
const THINKING_GIF_STATIC_PATH = "/v1/appearance/thinking-gif/static";

export interface ThinkingGifAssetMeta {
  readonly revision: string;
  readonly sha256: string;
  readonly gifBytes: number;
  readonly staticBytes: number;
  readonly staticContentType: "image/png" | "image/gif";
  readonly width: number;
  readonly height: number;
  readonly updatedAt: number;
}

export interface StoredThinkingGifAsset {
  readonly bytes: Buffer;
  readonly contentType: "image/gif" | "image/png";
  readonly etag: string;
  readonly revision: string;
}

export class ThinkingGifAssetError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ThinkingGifAssetError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidGifMagic(buf: Buffer): boolean {
  if (buf.length < 14) return false;
  const header = buf.subarray(0, 6).toString("ascii");
  return header === "GIF87a" || header === "GIF89a";
}

function isValidPngMagic(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  return (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function decodeBase64Payload(raw: string, fieldName: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ThinkingGifAssetError(400, "EMPTY_PAYLOAD", `${fieldName} must not be empty.`);
  }
  const commaIdx = trimmed.indexOf(",");
  const b64 = (commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : trimmed).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
    throw new ThinkingGifAssetError(400, "INVALID_BASE64", `${fieldName} is not valid base64.`);
  }
  return Buffer.from(b64, "base64");
}

function writeFileAtomic(filePath: string, data: Buffer | string): void {
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmpPath = NodePath.join(
    dir,
    `.tmp-${NodePath.basename(filePath)}-${process.pid}-${NodeCrypto.randomUUID()}`,
  );
  try {
    if (typeof data === "string") {
      NodeFS.writeFileSync(tmpPath, data, "utf8");
    } else {
      NodeFS.writeFileSync(tmpPath, data);
    }
    NodeFS.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      NodeFS.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temporary cleanup failure
    }
    throw err;
  }
}

function writeJsonResponse(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body, "utf8")),
  });
  res.end(body);
}

async function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new ThinkingGifAssetError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Thinking GIF request exceeded ${maxBytes} bytes.`,
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString("utf8").trim();
  if (rawText.length === 0) {
    return {};
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new ThinkingGifAssetError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
}

/**
 * Atomic disk store for custom thinking indicator GIF & static first-frame PNG
 * located at `<dataDir>/appearance/thinking-gif.{gif,png,meta.json}`.
 */
export class ThinkingGifAssetStore {
  readonly assetDir: string;
  readonly gifPath: string;
  readonly staticPngPath: string;
  readonly metaPath: string;

  constructor(options: { readonly dataDir: string }) {
    this.assetDir = NodePath.join(NodePath.resolve(options.dataDir), "appearance");
    this.gifPath = NodePath.join(this.assetDir, "thinking-gif.gif");
    this.staticPngPath = NodePath.join(this.assetDir, "thinking-gif-static.png");
    this.metaPath = NodePath.join(this.assetDir, "thinking-gif.meta.json");
  }

  save(input: {
    readonly gifBytes: Buffer;
    readonly staticPngBytes?: Buffer | null;
  }): ThinkingGifAssetMeta {
    const { gifBytes, staticPngBytes } = input;
    if (!isValidGifMagic(gifBytes)) {
      throw new ThinkingGifAssetError(
        400,
        "INVALID_GIF_HEADER",
        "Uploaded thinking indicator must be a valid GIF87a or GIF89a file.",
      );
    }
    if (gifBytes.length > MAX_THINKING_GIF_STORED_BYTES) {
      throw new ThinkingGifAssetError(
        413,
        "THINKING_GIF_TOO_LARGE",
        `Compressed thinking GIF (${gifBytes.length} bytes) exceeds maximum stored limit (${MAX_THINKING_GIF_STORED_BYTES} bytes).`,
      );
    }

    const width = gifBytes.readUInt16LE(6);
    const height = gifBytes.readUInt16LE(8);
    if (width <= 0 || height <= 0 || width > 4096 || height > 4096) {
      throw new ThinkingGifAssetError(
        400,
        "INVALID_GIF_DIMENSIONS",
        `Invalid GIF dimensions (${width}x${height}).`,
      );
    }

    let staticContentType: "image/png" | "image/gif" = "image/gif";
    let storedStaticBytes = 0;

    if (staticPngBytes && staticPngBytes.length > 0) {
      if (staticPngBytes.length > MAX_THINKING_GIF_STORED_BYTES) {
        throw new ThinkingGifAssetError(
          413,
          "THINKING_STATIC_TOO_LARGE",
          `Static preview asset exceeds maximum stored limit (${MAX_THINKING_GIF_STORED_BYTES} bytes).`,
        );
      }
      if (isValidPngMagic(staticPngBytes)) {
        staticContentType = "image/png";
      } else if (isValidGifMagic(staticPngBytes)) {
        staticContentType = "image/gif";
      } else {
        throw new ThinkingGifAssetError(
          400,
          "INVALID_STATIC_ASSET",
          "Static preview asset must be a valid PNG or GIF image.",
        );
      }
      writeFileAtomic(this.staticPngPath, staticPngBytes);
      storedStaticBytes = staticPngBytes.length;
    } else {
      // Remove stale static PNG when raw GIF is uploaded without a separate static frame
      try {
        NodeFS.rmSync(this.staticPngPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }

    writeFileAtomic(this.gifPath, gifBytes);

    const sha256 = NodeCrypto.createHash("sha256").update(gifBytes).digest("hex");
    const revision = sha256.slice(0, 16);
    const meta: ThinkingGifAssetMeta = {
      revision,
      sha256,
      gifBytes: gifBytes.length,
      staticBytes: storedStaticBytes,
      staticContentType,
      width,
      height,
      updatedAt: Date.now(),
    };
    writeFileAtomic(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  }

  readMeta(): ThinkingGifAssetMeta | null {
    if (!NodeFS.existsSync(this.metaPath)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(NodeFS.readFileSync(this.metaPath, "utf8"));
      if (!isPlainRecord(parsed) || typeof parsed["revision"] !== "string") {
        return null;
      }
      return {
        revision: parsed["revision"],
        sha256: typeof parsed["sha256"] === "string" ? parsed["sha256"] : "",
        gifBytes: typeof parsed["gifBytes"] === "number" ? parsed["gifBytes"] : 0,
        staticBytes: typeof parsed["staticBytes"] === "number" ? parsed["staticBytes"] : 0,
        staticContentType: parsed["staticContentType"] === "image/png" ? "image/png" : "image/gif",
        width: typeof parsed["width"] === "number" ? parsed["width"] : 0,
        height: typeof parsed["height"] === "number" ? parsed["height"] : 0,
        updatedAt: typeof parsed["updatedAt"] === "number" ? parsed["updatedAt"] : 0,
      };
    } catch {
      return null;
    }
  }

  readAnimated(): StoredThinkingGifAsset | null {
    if (!NodeFS.existsSync(this.gifPath)) {
      return null;
    }
    const bytes = NodeFS.readFileSync(this.gifPath);
    if (!isValidGifMagic(bytes)) {
      return null;
    }
    const meta = this.readMeta();
    const revision =
      meta?.revision || NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    return {
      bytes,
      contentType: "image/gif",
      etag: `"${revision}"`,
      revision,
    };
  }

  readStatic(): StoredThinkingGifAsset | null {
    if (NodeFS.existsSync(this.staticPngPath)) {
      const bytes = NodeFS.readFileSync(this.staticPngPath);
      const isPng = isValidPngMagic(bytes);
      const isGif = !isPng && isValidGifMagic(bytes);
      if (isPng || isGif) {
        const meta = this.readMeta();
        const revision =
          meta?.revision ||
          NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        return {
          bytes,
          contentType: isPng ? "image/png" : "image/gif",
          etag: `"${revision}-static"`,
          revision,
        };
      }
    }
    const animated = this.readAnimated();
    if (!animated) {
      return null;
    }
    return {
      bytes: animated.bytes,
      contentType: "image/gif",
      etag: `"${animated.revision}-static"`,
      revision: animated.revision,
    };
  }

  delete(): boolean {
    let removedAny = false;
    for (const target of [this.gifPath, this.staticPngPath, this.metaPath]) {
      if (NodeFS.existsSync(target)) {
        NodeFS.rmSync(target, { force: true });
        removedAny = true;
      }
    }
    return removedAny;
  }
}

const storeCache = new WeakMap<AppearanceConfigStore, ThinkingGifAssetStore>();

export function getThinkingGifAssetStore(
  appearanceStore: AppearanceConfigStore,
): ThinkingGifAssetStore {
  let cached = storeCache.get(appearanceStore);
  if (!cached) {
    cached = new ThinkingGifAssetStore({ dataDir: appearanceStore.dataDir });
    storeCache.set(appearanceStore, cached);
  }
  return cached;
}

export function isThinkingGifRoute(pathname: string): boolean {
  return pathname === THINKING_GIF_PATH || pathname === THINKING_GIF_STATIC_PATH;
}

export interface HandleThinkingGifRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly appearanceStore: AppearanceConfigStore | undefined;
  readonly authenticate: (allowQueryToken: boolean) => CallerScope | null;
}

function sendBinaryAssetResponse(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  asset: StoredThinkingGifAsset,
): void {
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() === asset.etag) {
    res.writeHead(304, {
      etag: asset.etag,
      "cache-control": "public, max-age=31536000, immutable",
      "cross-origin-resource-policy": "cross-origin",
    });
    res.end();
    return;
  }

  res.writeHead(200, {
    "content-type": asset.contentType,
    "content-length": String(asset.bytes.length),
    "cache-control": "public, max-age=31536000, immutable",
    etag: asset.etag,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "cross-origin",
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(asset.bytes);
}

/**
 * Self-contained HTTP router for `/v1/appearance/thinking-gif` and `/v1/appearance/thinking-gif/static`.
 * Kept decoupled from DaemonRpcServer to preserve modularity and avoid God-File growth.
 */
export async function handleThinkingGifHttpRoute(
  ctx: HandleThinkingGifRouteContext,
): Promise<boolean> {
  const { req, res, method, pathname, appearanceStore, authenticate } = ctx;
  if (!isThinkingGifRoute(pathname)) {
    return false;
  }

  if (!appearanceStore) {
    writeJsonResponse(res, 503, {
      ok: false,
      error: {
        code: "APPEARANCE_UNAVAILABLE",
        message: "AppearanceConfigStore is not configured.",
      },
    });
    return true;
  }

  const assetStore = getThinkingGifAssetStore(appearanceStore);

  try {
    if ((method === "GET" || method === "HEAD") && pathname === THINKING_GIF_PATH) {
      if (authenticate(true) === null) return true;
      const asset = assetStore.readAnimated();
      if (!asset) {
        writeJsonResponse(res, 404, {
          ok: false,
          error: {
            code: "THINKING_GIF_NOT_FOUND",
            message: "No custom thinking GIF is currently stored.",
          },
        });
        return true;
      }
      sendBinaryAssetResponse(req, res, method, asset);
      return true;
    }

    if ((method === "GET" || method === "HEAD") && pathname === THINKING_GIF_STATIC_PATH) {
      if (authenticate(true) === null) return true;
      const asset = assetStore.readStatic();
      if (!asset) {
        writeJsonResponse(res, 404, {
          ok: false,
          error: {
            code: "THINKING_GIF_NOT_FOUND",
            message: "No custom thinking GIF static frame is currently stored.",
          },
        });
        return true;
      }
      sendBinaryAssetResponse(req, res, method, asset);
      return true;
    }

    if (method === "PUT" && pathname === THINKING_GIF_PATH) {
      const scope = authenticate(false);
      if (scope === null) return true;
      if (scope !== "owner_chief") {
        writeJsonResponse(res, 403, {
          ok: false,
          error: {
            code: "FORBIDDEN_SCOPE",
            message: `Scope "${scope}" cannot modify thinking indicator assets.`,
          },
        });
        return true;
      }

      const rawBody = await readBoundedJsonBody(req, MAX_THINKING_GIF_REQUEST_BYTES);
      if (!isPlainRecord(rawBody)) {
        throw new ThinkingGifAssetError(
          400,
          "INVALID_PARAMS",
          "Thinking GIF payload must be a JSON object.",
        );
      }

      const rawGifBase64 =
        typeof rawBody["gifBase64"] === "string"
          ? rawBody["gifBase64"]
          : typeof rawBody["base64"] === "string"
            ? rawBody["base64"]
            : typeof rawBody["gif"] === "string"
              ? rawBody["gif"]
              : "";
      if (rawGifBase64.trim().length === 0) {
        throw new ThinkingGifAssetError(
          400,
          "MISSING_GIF_PAYLOAD",
          'Parameter "gifBase64" is required.',
        );
      }

      const gifBytes = decodeBase64Payload(rawGifBase64, "gifBase64");
      const rawStaticBase64 =
        typeof rawBody["staticPngBase64"] === "string"
          ? rawBody["staticPngBase64"]
          : typeof rawBody["staticBase64"] === "string"
            ? rawBody["staticBase64"]
            : "";
      const staticPngBytes =
        rawStaticBase64.trim().length > 0
          ? decodeBase64Payload(rawStaticBase64, "staticPngBase64")
          : null;

      const meta = assetStore.save({ gifBytes, staticPngBytes });
      const prevIndicator = appearanceStore.get().config.thinkingIndicator;

      const nextIndicatorPatch: Partial<PersistedThinkingIndicatorConfig> = {
        mode: "custom",
        revision: meta.revision,
        width: meta.width,
        height: meta.height,
        originalWidth:
          typeof rawBody["originalWidth"] === "number" && rawBody["originalWidth"] > 0
            ? rawBody["originalWidth"]
            : meta.width,
        originalHeight:
          typeof rawBody["originalHeight"] === "number" && rawBody["originalHeight"] > 0
            ? rawBody["originalHeight"]
            : meta.height,
        originalBytes:
          typeof rawBody["originalBytes"] === "number" && rawBody["originalBytes"] > 0
            ? rawBody["originalBytes"]
            : meta.gifBytes,
        optimizedBytes: meta.gifBytes,
        frameCount:
          typeof rawBody["frameCount"] === "number" && rawBody["frameCount"] > 0
            ? rawBody["frameCount"]
            : 1,
        ...(typeof rawBody["originalFrameCount"] === "number" && rawBody["originalFrameCount"] > 0
          ? { originalFrameCount: rawBody["originalFrameCount"] }
          : {}),
        ...(typeof rawBody["durationMs"] === "number" && rawBody["durationMs"] > 0
          ? { durationMs: rawBody["durationMs"] }
          : {}),
        displaySizePx:
          typeof rawBody["displaySizePx"] === "number"
            ? rawBody["displaySizePx"]
            : prevIndicator.displaySizePx,
        pixelCrisp:
          typeof rawBody["pixelCrisp"] === "boolean"
            ? rawBody["pixelCrisp"]
            : meta.width <= 64 && meta.height <= 64,
      };

      const updated = appearanceStore.update({
        thinkingIndicator: nextIndicatorPatch,
      });

      const animatedUrl = `${THINKING_GIF_PATH}?v=${encodeURIComponent(meta.revision)}`;
      const staticUrl = `${THINKING_GIF_STATIC_PATH}?v=${encodeURIComponent(meta.revision)}`;
      writeJsonResponse(res, 200, {
        ok: true,
        revision: meta.revision,
        animatedUrl,
        gifUrl: animatedUrl,
        staticUrl,
        thinkingIndicator: updated.thinkingIndicator,
        meta,
      });
      return true;
    }

    if (method === "DELETE" && pathname === THINKING_GIF_PATH) {
      const scope = authenticate(false);
      if (scope === null) return true;
      if (scope !== "owner_chief") {
        writeJsonResponse(res, 403, {
          ok: false,
          error: {
            code: "FORBIDDEN_SCOPE",
            message: `Scope "${scope}" cannot delete thinking indicator assets.`,
          },
        });
        return true;
      }

      const removed = assetStore.delete();
      const prevIndicator = appearanceStore.get().config.thinkingIndicator;
      const updated = appearanceStore.update({
        thinkingIndicator: {
          mode: "default",
          displaySizePx: prevIndicator.displaySizePx,
          pixelCrisp: false,
          revision: "",
          width: 0,
          height: 0,
          originalWidth: 0,
          originalHeight: 0,
          originalBytes: 0,
          optimizedBytes: 0,
          frameCount: 0,
          originalFrameCount: 0,
          durationMs: 0,
        },
      });

      writeJsonResponse(res, 200, {
        ok: true,
        deleted: removed,
        removed,
        thinkingIndicator: updated.thinkingIndicator,
      });
      return true;
    }

    writeJsonResponse(res, 405, {
      ok: false,
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: `Method ${method} is not allowed for ${pathname}.`,
      },
    });
    return true;
  } catch (err) {
    if (err instanceof ThinkingGifAssetError) {
      writeJsonResponse(res, err.statusCode, {
        ok: false,
        error: {
          code: err.code,
          message: err.message,
        },
      });
      return true;
    }
    throw err;
  }
}
