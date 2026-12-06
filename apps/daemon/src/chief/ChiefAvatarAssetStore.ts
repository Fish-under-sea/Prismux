import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import type { CallerScope } from "@prismux/protocol";
import { CHIEF_AGENTS_MD_DIR } from "@prismux/protocol";
import type { ChiefThreadManager } from "./ChiefThreadManager.js";

const CHIEF_AVATAR_PATH = "/v1/chief/avatar";
export const MAX_CHIEF_AVATAR_STORED_BYTES = 2 * 1024 * 1024;
const MAX_CHIEF_AVATAR_REQUEST_BYTES = Math.ceil(MAX_CHIEF_AVATAR_STORED_BYTES * 1.45) + 32 * 1024;

export type ChiefAvatarContentType = "image/png" | "image/jpeg" | "image/webp";

export interface ChiefAvatarAssetMeta {
  readonly revision: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly contentType: ChiefAvatarContentType;
  readonly width?: number;
  readonly height?: number;
  readonly updatedAt: number;
}

export interface StoredChiefAvatarAsset {
  readonly bytes: Buffer;
  readonly contentType: ChiefAvatarContentType;
  readonly etag: string;
  readonly revision: string;
}

export class ChiefAvatarAssetError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ChiefAvatarAssetError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJsonResponse(
  res: NodeHttp.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    "cache-control": "no-store",
  });
  res.end(body);
}

function detectImageMagic(bytes: Buffer): ChiefAvatarContentType | null {
  if (bytes.length < 12) return null;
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
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function readPngDimensions(
  bytes: Buffer,
): { readonly width: number; readonly height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;
  return { width, height };
}

function decodeBase64Payload(raw: string): Buffer {
  const trimmed = raw.trim();
  const base64 = trimmed.includes(",")
    ? trimmed.slice(trimmed.indexOf(",") + 1).replace(/\s+/g, "")
    : trimmed.replace(/\s+/g, "");
  if (base64.length === 0 || base64.length % 4 === 1 || !/^[A-Za-z0-9+/=_-]+$/.test(base64)) {
    throw new ChiefAvatarAssetError(400, "INVALID_BASE64", "Invalid base64 image payload.");
  }
  const decoded = Buffer.from(base64, "base64");
  if (decoded.length === 0) {
    throw new ChiefAvatarAssetError(400, "INVALID_BASE64", "Decoded avatar image is empty.");
  }
  return decoded;
}

function writeFileAtomic(filePath: string, content: Buffer | string): void {
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tempPath = NodePath.join(
    dir,
    `.${NodePath.basename(filePath)}.${NodeProcess.pid}.${NodeCrypto.randomUUID()}.tmp`,
  );
  try {
    NodeFS.writeFileSync(tempPath, content);
    NodeFS.renameSync(tempPath, filePath);
  } catch (error: unknown) {
    try {
      NodeFS.rmSync(tempPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw error;
  }
}

async function readBoundedJsonBody(
  req: NodeHttp.IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new ChiefAvatarAssetError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request payload exceeds limit (${maxBytes} bytes).`,
      );
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return {};
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ChiefAvatarAssetError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
}

function extensionForContentType(contentType: ChiefAvatarContentType): string {
  switch (contentType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
  }
}

/**
 * Atomic disk store for the custom Chief Secretary avatar located at
 * `<dataDir>/chief/avatar.{png,jpg,webp}` and `<dataDir>/chief/avatar.meta.json`.
 */
export class ChiefAvatarAssetStore {
  readonly assetDir: string;
  readonly metaPath: string;

  constructor(options: { readonly dataDir: string }) {
    this.assetDir = NodePath.join(NodePath.resolve(options.dataDir), CHIEF_AGENTS_MD_DIR);
    this.metaPath = NodePath.join(this.assetDir, "avatar.meta.json");
  }

  private imagePathForExt(ext: string): string {
    return NodePath.join(this.assetDir, `avatar.${ext}`);
  }

  private allCandidateImagePaths(): readonly string[] {
    return [this.imagePathForExt("png"), this.imagePathForExt("jpg"), this.imagePathForExt("webp")];
  }

  save(input: { readonly imageBytes: Buffer }): ChiefAvatarAssetMeta {
    const { imageBytes } = input;
    if (imageBytes.length > MAX_CHIEF_AVATAR_STORED_BYTES) {
      throw new ChiefAvatarAssetError(
        413,
        "CHIEF_AVATAR_TOO_LARGE",
        `Avatar image (${imageBytes.length} bytes) exceeds maximum limit (${MAX_CHIEF_AVATAR_STORED_BYTES} bytes).`,
      );
    }
    const contentType = detectImageMagic(imageBytes);
    if (!contentType) {
      throw new ChiefAvatarAssetError(
        400,
        "INVALID_AVATAR_IMAGE",
        "Uploaded Chief avatar must be a valid PNG, JPEG, or WebP image.",
      );
    }

    const pngDims = contentType === "image/png" ? readPngDimensions(imageBytes) : null;
    const ext = extensionForContentType(contentType);
    const targetPath = this.imagePathForExt(ext);
    writeFileAtomic(targetPath, imageBytes);

    // Clean up any stale image files from a previous format
    for (const candidate of this.allCandidateImagePaths()) {
      if (candidate !== targetPath && NodeFS.existsSync(candidate)) {
        try {
          NodeFS.rmSync(candidate, { force: true });
        } catch {
          // Ignore stale cleanup failure
        }
      }
    }

    const sha256 = NodeCrypto.createHash("sha256").update(imageBytes).digest("hex");
    const revision = sha256.slice(0, 16);
    const meta: ChiefAvatarAssetMeta = {
      revision,
      sha256,
      bytes: imageBytes.length,
      contentType,
      ...(pngDims ? { width: pngDims.width, height: pngDims.height } : {}),
      updatedAt: Date.now(),
    };
    writeFileAtomic(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  }

  readMeta(): ChiefAvatarAssetMeta | null {
    if (!NodeFS.existsSync(this.metaPath)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(NodeFS.readFileSync(this.metaPath, "utf8"));
      if (!isPlainRecord(parsed) || typeof parsed["revision"] !== "string") {
        return null;
      }
      const ct = parsed["contentType"];
      const contentType: ChiefAvatarContentType =
        ct === "image/jpeg" || ct === "image/webp" ? ct : "image/png";
      return {
        revision: parsed["revision"],
        sha256: typeof parsed["sha256"] === "string" ? parsed["sha256"] : "",
        bytes: typeof parsed["bytes"] === "number" ? parsed["bytes"] : 0,
        contentType,
        ...(typeof parsed["width"] === "number" ? { width: parsed["width"] } : {}),
        ...(typeof parsed["height"] === "number" ? { height: parsed["height"] } : {}),
        updatedAt: typeof parsed["updatedAt"] === "number" ? parsed["updatedAt"] : 0,
      };
    } catch {
      return null;
    }
  }

  readAvatar(): StoredChiefAvatarAsset | null {
    const meta = this.readMeta();
    const orderedPaths = meta
      ? [
          this.imagePathForExt(extensionForContentType(meta.contentType)),
          ...this.allCandidateImagePaths(),
        ]
      : [...this.allCandidateImagePaths()];

    const visited = new Set<string>();
    for (const filePath of orderedPaths) {
      if (visited.has(filePath)) continue;
      visited.add(filePath);
      if (!NodeFS.existsSync(filePath)) continue;
      const bytes = NodeFS.readFileSync(filePath);
      const detected = detectImageMagic(bytes);
      if (!detected) continue;
      const revision =
        meta?.revision || NodeCrypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      return {
        bytes,
        contentType: detected,
        etag: `"${revision}"`,
        revision,
      };
    }
    return null;
  }

  delete(): boolean {
    let removedAny = false;
    for (const target of [...this.allCandidateImagePaths(), this.metaPath]) {
      if (NodeFS.existsSync(target)) {
        NodeFS.rmSync(target, { force: true });
        removedAny = true;
      }
    }
    return removedAny;
  }
}

const storeCache = new WeakMap<ChiefThreadManager, ChiefAvatarAssetStore>();

export function getChiefAvatarAssetStore(chiefManager: ChiefThreadManager): ChiefAvatarAssetStore {
  let cached = storeCache.get(chiefManager);
  if (!cached) {
    cached = new ChiefAvatarAssetStore({ dataDir: chiefManager.dataDir });
    storeCache.set(chiefManager, cached);
  }
  return cached;
}

export function isChiefAvatarRoute(pathname: string): boolean {
  return pathname === CHIEF_AVATAR_PATH;
}

export interface HandleChiefAvatarRouteContext {
  readonly req: NodeHttp.IncomingMessage;
  readonly res: NodeHttp.ServerResponse;
  readonly method: string;
  readonly pathname: string;
  readonly chiefManager: ChiefThreadManager | undefined;
  readonly authenticate: (allowQueryToken: boolean) => CallerScope | null;
}

function sendBinaryAssetResponse(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  method: string,
  asset: StoredChiefAvatarAsset,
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
 * Self-contained HTTP router for `/v1/chief/avatar` (GET/HEAD/PUT/DELETE).
 */
export async function handleChiefAvatarHttpRoute(
  ctx: HandleChiefAvatarRouteContext,
): Promise<boolean> {
  const { req, res, method, pathname, chiefManager, authenticate } = ctx;
  if (!isChiefAvatarRoute(pathname)) {
    return false;
  }

  if (!chiefManager) {
    writeJsonResponse(res, 503, {
      ok: false,
      error: {
        code: "CHIEF_UNAVAILABLE",
        message: "ChiefThreadManager is not initialized.",
      },
    });
    return true;
  }

  const assetStore = getChiefAvatarAssetStore(chiefManager);

  try {
    if (method === "GET" || method === "HEAD") {
      if (authenticate(true) === null) return true;
      const asset = assetStore.readAvatar();
      if (!asset) {
        writeJsonResponse(res, 404, {
          ok: false,
          error: {
            code: "CHIEF_AVATAR_NOT_FOUND",
            message: "No custom Chief avatar is currently stored.",
          },
        });
        return true;
      }
      sendBinaryAssetResponse(req, res, method, asset);
      return true;
    }

    if (method === "PUT") {
      const scope = authenticate(false);
      if (scope === null) return true;
      if (scope !== "owner_chief") {
        writeJsonResponse(res, 403, {
          ok: false,
          error: {
            code: "FORBIDDEN_SCOPE",
            message: `Scope "${scope}" cannot modify Chief avatar.`,
          },
        });
        return true;
      }

      const rawBody = await readBoundedJsonBody(req, MAX_CHIEF_AVATAR_REQUEST_BYTES);
      if (!isPlainRecord(rawBody)) {
        throw new ChiefAvatarAssetError(
          400,
          "INVALID_PARAMS",
          "Chief avatar payload must be a JSON object.",
        );
      }

      const rawBase64 =
        typeof rawBody["imageBase64"] === "string"
          ? rawBody["imageBase64"]
          : typeof rawBody["base64"] === "string"
            ? rawBody["base64"]
            : typeof rawBody["dataUrl"] === "string"
              ? rawBody["dataUrl"]
              : "";
      if (!rawBase64.trim()) {
        throw new ChiefAvatarAssetError(
          400,
          "MISSING_AVATAR_PAYLOAD",
          "Request body must include non-empty 'imageBase64' or 'dataUrl'.",
        );
      }

      const imageBytes = decodeBase64Payload(rawBase64);
      const meta = assetStore.save({ imageBytes });
      const slot = chiefManager.setAvatarRevision(meta.revision);
      writeJsonResponse(res, 200, {
        ok: true,
        avatarRevision: meta.revision,
        meta,
        slot,
      });
      return true;
    }

    if (method === "DELETE") {
      const scope = authenticate(false);
      if (scope === null) return true;
      if (scope !== "owner_chief") {
        writeJsonResponse(res, 403, {
          ok: false,
          error: {
            code: "FORBIDDEN_SCOPE",
            message: `Scope "${scope}" cannot delete Chief avatar.`,
          },
        });
        return true;
      }

      const removed = assetStore.delete();
      const slot = chiefManager.setAvatarRevision(undefined);
      writeJsonResponse(res, 200, {
        ok: true,
        removed,
        avatarRevision: null,
        slot,
      });
      return true;
    }

    writeJsonResponse(res, 405, {
      ok: false,
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: `Method ${method} is not supported on ${pathname}.`,
      },
    });
    return true;
  } catch (error: unknown) {
    if (error instanceof ChiefAvatarAssetError) {
      writeJsonResponse(res, error.statusCode, {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
        },
      });
      return true;
    }
    throw error;
  }
}
