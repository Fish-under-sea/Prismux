import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { WallpaperOrientation } from "../types.js";

const { closeSync, existsSync, openSync, readSync, realpathSync, statSync } = NodeFS;
const { access, open, realpath, stat } = NodeFSP;
const { dirname, extname, isAbsolute, normalize, relative, resolve } = NodePath;

// oxlint-disable-next-line prismux/no-global-process-runtime -- @prismux/wallpaper/node is a standalone Node utility outside the Effect HostProcess runtime
const HOST_PLATFORM = NodeOS.platform();
const IS_WINDOWS = HOST_PLATFORM === "win32";

export const WALLPAPER_ENGINE_APP_ID = "431960" as const;

// ── Unified MIME Map (SSOT for @prismux/wallpaper & @prismux/daemon) ────────

export const WALLPAPER_MIME_MAP: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/mp4",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".apng": "image/apng",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".glsl": "text/plain; charset=utf-8",
  ".frag": "text/plain; charset=utf-8",
  ".vert": "text/plain; charset=utf-8",
  ".skel": "application/octet-stream",
  ".atlas": "text/plain; charset=utf-8",
  ".moc3": "application/octet-stream",
  ".bin": "application/octet-stream",
};

export function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return WALLPAPER_MIME_MAP[ext] ?? "application/octet-stream";
}

// ── Path Security Fences (Fail-Closed SSOT) ─────────────────────────────────

function sameResolvedPath(a: string, b: string): boolean {
  if (a === b) return true;
  return IS_WINDOWS && a.toLowerCase() === b.toLowerCase();
}

/**
 * Checks raw local filesystem paths (such as `project.json` `file` / `preview`)
 * for null bytes or `..` traversal segments without rejecting literal `%` characters.
 */
export function hasLocalTraversal(rawPath: string): boolean {
  if (rawPath.includes("\0")) {
    return true;
  }
  const segments = rawPath.replace(/\\/g, "/").split("/");
  return segments.some((seg) => seg === "..");
}

/**
 * Checks URL / wire paths for null bytes, raw `..` segments, and URL-encoded
 * traversal sequences (`%2e%2e`, `%2f..`, `..%2f`, `%5c`).
 * Empty strings return `false` so route handlers can map empty paths to `index.html`.
 */
export function hasRawTraversal(rawPath: string): boolean {
  if (rawPath.includes("\0")) {
    return true;
  }
  const normalizedSlashes = rawPath.replace(/\\/g, "/");
  if (
    normalizedSlashes === ".." ||
    normalizedSlashes.startsWith("../") ||
    normalizedSlashes.endsWith("/..") ||
    normalizedSlashes.includes("/../")
  ) {
    return true;
  }
  const lower = rawPath.toLowerCase();
  if (
    lower.includes("%2e%2e") ||
    lower.includes("%2f..") ||
    lower.includes("..%2f") ||
    lower.includes("%5c")
  ) {
    return true;
  }
  return false;
}

/**
 * Pure lexical containment check: returns true strictly when `targetPath` is
 * inside `baseDir` (and equal to `baseDir` only when `allowSelf` is true).
 */
export function isPathInsideDir(
  baseDir: string,
  targetPath: string,
  allowSelf = false,
): boolean {
  if (!baseDir || !targetPath || baseDir.includes("\0") || targetPath.includes("\0")) {
    return false;
  }
  const absBase = resolve(baseDir);
  const absTarget = resolve(targetPath);
  if (sameResolvedPath(absTarget, absBase)) {
    return allowSelf;
  }
  const rel = relative(absBase, absTarget);
  if (rel === "") return allowSelf;
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  // Windows case-insensitive cross-drive protection
  if (/^[a-zA-Z]:/.test(rel)) return false;
  return true;
}

/**
 * Synchronous lexical + `realpathSync` containment check (`allowSelf = true`).
 * Rejects symlink escapes outside `rootDir`.
 */
export function isPathStrictlyInsideDir(candidatePath: string, rootDir: string): boolean {
  if (!candidatePath || !rootDir || candidatePath.includes("\0") || rootDir.includes("\0")) {
    return false;
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  if (sameResolvedPath(resolvedCandidate, resolvedRoot)) {
    return true;
  }
  if (!isPathInsideDir(resolvedRoot, resolvedCandidate, false)) {
    return false;
  }
  try {
    const realRoot = realpathSync(resolvedRoot);
    const realCandidate = realpathSync(resolvedCandidate);
    return isPathInsideDir(realRoot, realCandidate, true);
  } catch {
    return false;
  }
}

/**
 * Async lexical + `realpath` containment check (`allowSelf = true`).
 * Accepts an optional pre-resolved `cachedRealRoot` to avoid redundant root `realpath` syscalls.
 */
export async function isPathStrictlyInsideDirAsync(
  candidatePath: string,
  rootDir: string,
  cachedRealRoot?: string,
): Promise<boolean> {
  if (!candidatePath || !rootDir || candidatePath.includes("\0") || rootDir.includes("\0")) {
    return false;
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  if (sameResolvedPath(resolvedCandidate, resolvedRoot)) {
    return true;
  }
  if (!isPathInsideDir(resolvedRoot, resolvedCandidate, false)) {
    return false;
  }
  try {
    const realRoot = cachedRealRoot ?? (await realpath(resolvedRoot));
    const realCandidate = await realpath(resolvedCandidate);
    return isPathInsideDir(realRoot, realCandidate, true);
  } catch {
    return false;
  }
}

/**
 * Resolves a raw local filesystem relative path (e.g. from Steam `project.json`)
 * strictly inside `rootDir` WITHOUT calling `decodeURIComponent()` so filenames
 * containing literal `%` characters are preserved intact.
 */
export function safeResolveLocalPath(rootDir: string, rawRelativePath: string): string | null {
  if (hasLocalTraversal(rawRelativePath)) {
    return null;
  }
  const cleanRel = rawRelativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel.length === 0) {
    return null;
  }
  const candidate = resolve(rootDir, cleanRel);
  if (!isPathStrictlyInsideDir(candidate, rootDir)) {
    return null;
  }
  return candidate;
}

export async function safeResolveLocalPathAsync(
  rootDir: string,
  rawRelativePath: string,
  cachedRealRoot?: string,
): Promise<string | null> {
  if (hasLocalTraversal(rawRelativePath)) {
    return null;
  }
  const cleanRel = rawRelativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel.length === 0) {
    return null;
  }
  const candidate = resolve(rootDir, cleanRel);
  if (!(await isPathStrictlyInsideDirAsync(candidate, rootDir, cachedRealRoot))) {
    return null;
  }
  return candidate;
}

export function safeResolveInsideDir(rootDir: string, rawRelativePath: string): string | null {
  if (hasRawTraversal(rawRelativePath)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRelativePath);
  } catch {
    return null;
  }
  if (hasRawTraversal(decoded)) {
    return null;
  }
  const cleanRel = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel.length === 0) {
    return null;
  }
  const candidate = resolve(rootDir, cleanRel);
  if (!isPathStrictlyInsideDir(candidate, rootDir)) {
    return null;
  }
  return candidate;
}

export async function safeResolveInsideDirAsync(
  rootDir: string,
  rawRelativePath: string,
  cachedRealRoot?: string,
): Promise<string | null> {
  if (hasRawTraversal(rawRelativePath)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRelativePath);
  } catch {
    return null;
  }
  if (hasRawTraversal(decoded)) {
    return null;
  }
  const cleanRel = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel.length === 0) {
    return null;
  }
  const candidate = resolve(rootDir, cleanRel);
  if (!(await isPathStrictlyInsideDirAsync(candidate, rootDir, cachedRealRoot))) {
    return null;
  }
  return candidate;
}

export type WebAssetResolveOutcome =
  | { ok: true; path: string }
  | { ok: false; kind: "traversal" | "not_found" };

async function pathAccessibleAsync(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Async fail-closed resolver for Web wallpaper static subresources.
 * Distinguishes traversal / symlink escapes (`"traversal"` -> 403) from missing
 * in-root files (`"not_found"` -> 404) without any synchronous FS syscalls.
 */
export async function resolveWebAssetPathAsync(
  rootDir: string,
  rawRelativePath: string,
  cachedRealRoot?: string,
): Promise<WebAssetResolveOutcome> {
  if (hasRawTraversal(rawRelativePath)) {
    return { ok: false, kind: "traversal" };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRelativePath);
  } catch {
    return { ok: false, kind: "traversal" };
  }
  if (hasRawTraversal(decoded)) {
    return { ok: false, kind: "traversal" };
  }
  const cleanRel = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel.length === 0) {
    return { ok: false, kind: "traversal" };
  }

  const resolvedRoot = resolve(rootDir);
  const candidate = resolve(resolvedRoot, cleanRel);
  if (!isPathInsideDir(resolvedRoot, candidate, false)) {
    return { ok: false, kind: "traversal" };
  }

  let realRoot = cachedRealRoot;
  if (!realRoot) {
    try {
      realRoot = await realpath(resolvedRoot);
    } catch {
      return { ok: false, kind: "traversal" };
    }
  }

  if (await pathAccessibleAsync(candidate)) {
    if (!(await isPathStrictlyInsideDirAsync(candidate, resolvedRoot, realRoot))) {
      return { ok: false, kind: "traversal" };
    }
    return { ok: true, path: candidate };
  }

  // Verify the deepest existing parent directory does not escape via symlink before returning 404.
  let ancestor = dirname(candidate);
  while (!sameResolvedPath(ancestor, resolvedRoot)) {
    if (!isPathInsideDir(resolvedRoot, ancestor, false)) {
      return { ok: false, kind: "traversal" };
    }
    if (await pathAccessibleAsync(ancestor)) {
      if (!(await isPathStrictlyInsideDirAsync(ancestor, resolvedRoot, realRoot))) {
        return { ok: false, kind: "traversal" };
      }
      break;
    }
    const nextParent = dirname(ancestor);
    if (nextParent === ancestor) {
      break;
    }
    ancestor = nextParent;
  }
  return { ok: false, kind: "not_found" };
}

export interface SafeMediaPathResult {
  ok: boolean;
  resolvedPath?: string;
  root?: string;
  reason?: string;
}

/**
 * Fail-closed path validator for local media serving (Daemon / Electron custom protocol).
 * Rejects null bytes, raw `..` traversal, out-of-root absolute paths, and symlink escapes.
 */
export function resolveSafeMediaPath(
  allowedRoots: readonly string[],
  requestedPath: string,
): SafeMediaPathResult {
  if (typeof requestedPath !== "string" || !requestedPath.trim()) {
    return { ok: false, reason: "empty path" };
  }
  if (requestedPath.includes("\0")) {
    return { ok: false, reason: "null byte rejected" };
  }
  if (hasRawTraversal(requestedPath)) {
    return { ok: false, reason: "path traversal rejected" };
  }
  const normalizedRoots = allowedRoots
    .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    .map((r) => resolve(r));

  if (normalizedRoots.length === 0) {
    return { ok: false, reason: "no allowed roots configured" };
  }

  const candidates: Array<{ root: string; candidate: string }> = [];
  if (isAbsolute(requestedPath)) {
    const abs = resolve(requestedPath);
    for (const root of normalizedRoots) {
      if (isPathInsideDir(root, abs, false)) {
        candidates.push({ root, candidate: abs });
      }
    }
  } else {
    for (const root of normalizedRoots) {
      const abs = resolve(root, requestedPath);
      if (isPathInsideDir(root, abs, false)) {
        candidates.push({ root, candidate: abs });
      }
    }
  }

  for (const { root, candidate } of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const realRoot = realpathSync(root);
      const realCandidate = realpathSync(candidate);
      if (isPathInsideDir(realRoot, realCandidate, false)) {
        return { ok: true, resolvedPath: realCandidate, root: realRoot };
      }
      return { ok: false, reason: "symlink escape rejected" };
    } catch {
      return { ok: false, reason: "failed to resolve realpath" };
    }
  }

  if (candidates.length > 0) {
    return { ok: false, reason: "not found" };
  }
  return { ok: false, reason: "path outside allowed roots" };
}

// ── RFC 9110 Byte Range Parser (SSOT) ───────────────────────────────────────

export type ParsedByteRange =
  | { ok: true; start: number; end: number; contentLength: number; contentRange: string }
  | { ok: false; status: 416; contentRange: string };

/**
 * RFC 9110 single byte-range parser supporting `bytes=A-B`, `bytes=A-`, and suffix `bytes=-S`.
 */
export function parseByteRange(rangeHeader: string, totalSize: number): ParsedByteRange {
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { ok: false, status: 416, contentRange: "bytes */0" };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) {
    return { ok: false, status: 416, contentRange: `bytes */${totalSize}` };
  }

  let start: number;
  let end: number;

  if (match[1] && match[2]) {
    start = Number.parseInt(match[1], 10);
    end = Math.min(Number.parseInt(match[2], 10), totalSize - 1);
  } else if (match[1]) {
    start = Number.parseInt(match[1], 10);
    end = totalSize - 1;
  } else {
    const suffix = Number.parseInt(match[2]!, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { ok: false, status: 416, contentRange: `bytes */${totalSize}` };
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    start > end
  ) {
    return { ok: false, status: 416, contentRange: `bytes */${totalSize}` };
  }

  return {
    ok: true,
    start,
    end,
    contentLength: end - start + 1,
    contentRange: `bytes ${start}-${end}/${totalSize}`,
  };
}

export interface ByteRangeSuccess {
  ok: true;
  start: number;
  end: number;
  totalSize: number;
  isPartial: boolean;
}

export interface ByteRangeUnsatisfiable {
  ok: false;
  totalSize: number;
}

export type ByteRangeOutcome = ByteRangeSuccess | ByteRangeUnsatisfiable;

/**
 * Convenience wrapper over `parseByteRange` that handles missing/empty `Range` headers
 * (returning `isPartial: false` covering the full payload).
 */
export function parseByteRangeHeader(
  rangeHeader: string | undefined,
  totalSize: number,
): ByteRangeOutcome {
  if (rangeHeader === undefined || rangeHeader.trim().length === 0) {
    return {
      ok: true,
      start: 0,
      end: Math.max(0, totalSize - 1),
      totalSize,
      isPartial: false,
    };
  }
  const parsed = parseByteRange(rangeHeader, totalSize);
  if (!parsed.ok) {
    return { ok: false, totalSize };
  }
  return {
    ok: true,
    start: parsed.start,
    end: parsed.end,
    totalSize,
    isPartial: true,
  };
}

// ── Zero-Dependency Binary Image Dimension Parser (SSOT) ────────────────────

export interface ImageDimensions {
  width: number;
  height: number;
}

export function orientationFromDimensions(
  width: number | null,
  height: number | null,
): WallpaperOrientation {
  if (width === null || height === null || width <= 0 || height <= 0) {
    return "unknown";
  }
  if (width > height) return "landscape";
  if (height > width) return "portrait";
  return "square";
}

export function parseImageDimensionsFromBuffer(buf: Buffer): ImageDimensions | null {
  if (buf.length < 10) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..24
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }

  // GIF: GIF87a / GIF89a, width/height LE at 6..10
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
  }

  // BMP: 'BM', DIB header width/height at 18..26
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const width = Math.abs(buf.readInt32LE(18));
    const height = Math.abs(buf.readInt32LE(22));
    if (width > 0 && height > 0) return { width, height };
  }

  // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }

  // JPEG: SOI (FF D8) + SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) {
        break;
      }
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) {
        break;
      }
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) {
        break;
      }
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { width, height };
        }
        break;
      }
      offset += segLen;
    }
  }

  return null;
}

export async function readImageDimensionsAsync(filePath: string): Promise<ImageDimensions | null> {
  let fh;
  try {
    fh = await open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size < 10) {
      return null;
    }
    const readBytes = Math.min(st.size, 65_536);
    const buf = Buffer.allocUnsafe(readBytes);
    const { bytesRead } = await fh.read(buf, 0, readBytes, 0);
    return parseImageDimensionsFromBuffer(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export function readImageDimensionsSync(filePath: string): ImageDimensions | null {
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 10) {
      return null;
    }
    const readBytes = Math.min(st.size, 65_536);
    const buf = Buffer.allocUnsafe(readBytes);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, readBytes, 0);
    return parseImageDimensionsFromBuffer(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

// ── Zero-Dependency Binary Video Dimension Parser (MP4/MOV + WebM/MKV SSOT) ─

const VIDEO_HEAD_PROBE_BYTES = 128 * 1024;
const VIDEO_TAIL_PROBE_BYTES = 256 * 1024;
const MAX_MOOV_READ_BYTES = 2 * 1024 * 1024;

function parseMp4TkhdAt(
  buf: Buffer,
  payloadStart: number,
  payloadEnd: number,
): ImageDimensions | null {
  if (payloadStart + 84 > payloadEnd) return null;
  const version = buf[payloadStart]!;
  if (version !== 0 && version !== 1) return null;
  const matrixOff = payloadStart + (version === 1 ? 52 : 40);
  const dimOff = payloadStart + (version === 1 ? 88 : 76);
  if (dimOff + 8 > payloadEnd) return null;
  const rawWidth = Math.round(buf.readUInt32BE(dimOff) / 65536);
  const rawHeight = Math.round(buf.readUInt32BE(dimOff + 4) / 65536);
  if (rawWidth < 16 || rawHeight < 16 || rawWidth > 16_384 || rawHeight > 16_384) {
    return null;
  }
  const a = buf.readInt32BE(matrixOff);
  const b = buf.readInt32BE(matrixOff + 4);
  const c = buf.readInt32BE(matrixOff + 12);
  const d = buf.readInt32BE(matrixOff + 16);
  const rotated90 = a === 0 && d === 0 && b !== 0 && c !== 0;
  return rotated90
    ? { width: rawHeight, height: rawWidth }
    : { width: rawWidth, height: rawHeight };
}

export function parseMp4BoxesForDimensions(
  buf: Buffer,
  start: number,
  end: number,
  depth = 0,
): ImageDimensions | null {
  if (depth > 6) return null;
  let best: ImageDimensions | null = null;
  let offset = start;
  while (offset + 8 <= end) {
    let boxSize = buf.readUInt32BE(offset);
    const boxType = buf.subarray(offset + 4, offset + 8).toString("ascii");
    let headerSize = 8;
    if (boxSize === 1) {
      if (offset + 16 > end) break;
      boxSize = buf.readUInt32BE(offset + 8) * 0x100000000 + buf.readUInt32BE(offset + 12);
      headerSize = 16;
    } else if (boxSize === 0) {
      boxSize = end - offset;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const boxEnd = Math.min(end, offset + boxSize);
    const payloadStart = offset + headerSize;
    if (boxType === "tkhd") {
      const dims = parseMp4TkhdAt(buf, payloadStart, boxEnd);
      if (dims && (!best || dims.width * dims.height > best.width * best.height)) {
        best = dims;
      }
    } else if (boxType === "moov" || boxType === "trak") {
      const nested = parseMp4BoxesForDimensions(buf, payloadStart, boxEnd, depth + 1);
      if (nested && (!best || nested.width * nested.height > best.width * best.height)) {
        best = nested;
      }
    }
    if (offset + boxSize <= offset) break;
    offset += boxSize;
  }
  return best;
}

export function scanBufferForTkhd(buf: Buffer): ImageDimensions | null {
  let best: ImageDimensions | null = null;
  let searchFrom = 4;
  while (searchFrom < buf.length - 84) {
    const idx = buf.indexOf("tkhd", searchFrom, "ascii");
    if (idx < 4) break;
    const boxSize = buf.readUInt32BE(idx - 4);
    if (boxSize >= 84 && boxSize <= 512) {
      const boxEnd = Math.min(buf.length, idx - 4 + boxSize);
      const dims = parseMp4TkhdAt(buf, idx + 4, boxEnd);
      if (dims && (!best || dims.width * dims.height > best.width * best.height)) {
        best = dims;
      }
    }
    searchFrom = idx + 4;
  }
  return best;
}

function readEbmlVint(
  buf: Buffer,
  offset: number,
  maskLengthBit: boolean,
): { value: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset]!;
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buf.length) return null;
  let value = maskLengthBit ? first & ~mask : first;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buf[offset + i]!;
  }
  return { value, length };
}

export function parseEbmlVideoDimensions(buf: Buffer): ImageDimensions | null {
  if (
    buf.length < 32 ||
    buf[0] !== 0x1a ||
    buf[1] !== 0x45 ||
    buf[2] !== 0xdf ||
    buf[3] !== 0xa3
  ) {
    return null;
  }

  const CONTAINER_IDS = new Set([0x18538067, 0x1654ae6b, 0xae, 0xe0]);
  let width: number | null = null;
  let height: number | null = null;

  const walk = (start: number, end: number, inVideo: boolean, depth: number): boolean => {
    if (depth > 6) return false;
    let offset = start;
    while (offset < end) {
      const id = readEbmlVint(buf, offset, false);
      if (!id) break;
      offset += id.length;
      const size = readEbmlVint(buf, offset, true);
      if (!size) break;
      offset += size.length;
      const isUnknownSize = size.length <= 4 && size.value === (1 << (7 * size.length)) - 1;
      const dataEnd = isUnknownSize ? end : Math.min(end, offset + size.value);
      if (dataEnd < offset) break;

      if (CONTAINER_IDS.has(id.value)) {
        if (walk(offset, dataEnd, inVideo || id.value === 0xe0, depth + 1)) {
          return true;
        }
      } else if (inVideo && (id.value === 0xb0 || id.value === 0xba)) {
        const byteLen = dataEnd - offset;
        if (byteLen >= 1 && byteLen <= 4) {
          let val = 0;
          for (let i = 0; i < byteLen; i += 1) {
            val = val * 256 + buf[offset + i]!;
          }
          if (val >= 16 && val <= 16_384) {
            if (id.value === 0xb0) width = val;
            if (id.value === 0xba) height = val;
            if (width !== null && height !== null) return true;
          }
        }
      }

      if (dataEnd <= offset) break;
      offset = dataEnd;
    }
    return false;
  };

  walk(0, buf.length, false, 0);
  return width !== null && height !== null ? { width, height } : null;
}

function isEbmlMagic(head: Buffer): boolean {
  return (
    head.length >= 4 &&
    head[0] === 0x1a &&
    head[1] === 0x45 &&
    head[2] === 0xdf &&
    head[3] === 0xa3
  );
}

function parseTopLevelMp4BoxHeader(
  hdr: Buffer,
  got: number,
  pos: number,
  fileSize: number,
): { boxType: string; boxSize: number; headerSize: number } | null {
  if (got < 8) return null;
  let boxSize = hdr.readUInt32BE(0);
  const boxType = hdr.subarray(4, 8).toString("ascii");
  let headerSize = 8;
  if (boxSize === 1) {
    if (got < 16) return null;
    boxSize = hdr.readUInt32BE(8) * 0x100000000 + hdr.readUInt32BE(12);
    headerSize = 16;
  } else if (boxSize === 0) {
    boxSize = fileSize - pos;
  }
  if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;
  return { boxType, boxSize, headerSize };
}

/**
 * Pure-Node async binary video dimension parser supporting MP4/MOV/M4V (`moov`/`tkhd`
 * in head, top-level box seek over large `mdat`, or EOF tail) and WebM/MKV (EBML).
 */
export async function readVideoDimensionsAsync(filePath: string): Promise<ImageDimensions | null> {
  let fh;
  try {
    fh = await open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size < 16) return null;
    const fileSize = st.size;

    const headLen = Math.min(fileSize, VIDEO_HEAD_PROBE_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const { bytesRead: headRead } = await fh.read(headBuf, 0, headLen, 0);
    const head = headBuf.subarray(0, headRead);

    if (isEbmlMagic(head)) {
      return parseEbmlVideoDimensions(head);
    }

    const fromHead = parseMp4BoxesForDimensions(head, 0, head.length) ?? scanBufferForTkhd(head);
    if (fromHead) return fromHead;

    if (fileSize > headLen) {
      const hdr = Buffer.allocUnsafe(16);
      let pos = 0;
      for (let i = 0; i < 64 && pos + 8 <= fileSize; i += 1) {
        const { bytesRead: got } = await fh.read(hdr, 0, Math.min(16, fileSize - pos), pos);
        const box = parseTopLevelMp4BoxHeader(hdr, got, pos, fileSize);
        if (!box) break;
        if (box.boxType === "moov") {
          const readLen = Math.min(box.boxSize, MAX_MOOV_READ_BYTES, fileSize - pos);
          const moovBuf = Buffer.allocUnsafe(readLen);
          const { bytesRead: moovGot } = await fh.read(moovBuf, 0, readLen, pos);
          const moovSlice = moovBuf.subarray(0, moovGot);
          const fromMoov =
            parseMp4BoxesForDimensions(moovSlice, 0, moovSlice.length) ??
            scanBufferForTkhd(moovSlice);
          if (fromMoov) return fromMoov;
          break;
        }
        if (pos + box.boxSize <= pos) break;
        pos += box.boxSize;
      }

      const tailLen = Math.min(fileSize, VIDEO_TAIL_PROBE_BYTES);
      const tailOffset = Math.max(0, fileSize - tailLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const { bytesRead: tailGot } = await fh.read(tailBuf, 0, tailLen, tailOffset);
      return scanBufferForTkhd(tailBuf.subarray(0, tailGot));
    }

    return null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Pure-Node synchronous binary video dimension parser (kept for backward-compatible sync callers).
 */
export function readVideoDimensionsSync(filePath: string): ImageDimensions | null {
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 16) return null;
    const fileSize = st.size;
    fd = openSync(filePath, "r");

    const headLen = Math.min(fileSize, VIDEO_HEAD_PROBE_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = readSync(fd, headBuf, 0, headLen, 0);
    const head = headBuf.subarray(0, headRead);

    if (isEbmlMagic(head)) {
      return parseEbmlVideoDimensions(head);
    }

    const fromHead = parseMp4BoxesForDimensions(head, 0, head.length) ?? scanBufferForTkhd(head);
    if (fromHead) return fromHead;

    if (fileSize > headLen) {
      const hdr = Buffer.allocUnsafe(16);
      let pos = 0;
      for (let i = 0; i < 64 && pos + 8 <= fileSize; i += 1) {
        const got = readSync(fd, hdr, 0, Math.min(16, fileSize - pos), pos);
        const box = parseTopLevelMp4BoxHeader(hdr, got, pos, fileSize);
        if (!box) break;
        if (box.boxType === "moov") {
          const readLen = Math.min(box.boxSize, MAX_MOOV_READ_BYTES, fileSize - pos);
          const moovBuf = Buffer.allocUnsafe(readLen);
          const moovGot = readSync(fd, moovBuf, 0, readLen, pos);
          const moovSlice = moovBuf.subarray(0, moovGot);
          const fromMoov =
            parseMp4BoxesForDimensions(moovSlice, 0, moovSlice.length) ??
            scanBufferForTkhd(moovSlice);
          if (fromMoov) return fromMoov;
          break;
        }
        if (pos + box.boxSize <= pos) break;
        pos += box.boxSize;
      }

      const tailLen = Math.min(fileSize, VIDEO_TAIL_PROBE_BYTES);
      const tailOffset = Math.max(0, fileSize - tailLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailGot = readSync(fd, tailBuf, 0, tailLen, tailOffset);
      return scanBufferForTkhd(tailBuf.subarray(0, tailGot));
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

// ── Steam libraryfolders.vdf Parser (SSOT) ──────────────────────────────────

export interface ParseLibraryFoldersVdfOptions {
  filterAppId?: string;
  includeAllLibraries?: boolean;
  resolvePaths?: boolean;
}

/**
 * Parse Valve KeyValues `steamapps/libraryfolders.vdf` to discover all Steam library paths across drives.
 * When `filterAppId` is provided (default `"431960"`), libraries explicitly listing that appId are returned
 * first, and when `includeAllLibraries` is true (default), all declared library paths are also included.
 */
export function parseLibraryFoldersVdf(
  vdfContent: string,
  options: ParseLibraryFoldersVdfOptions = {},
): string[] {
  const filterAppId = options.filterAppId ?? WALLPAPER_ENGINE_APP_ID;
  const includeAll = options.includeAllLibraries ?? true;
  const resolvePaths = options.resolvePaths === true;

  const normalizeLibPath = (raw: string): string => {
    const unescaped = raw.replace(/\\\\/g, "\\").trim();
    if (!unescaped) return "";
    return resolvePaths ? resolve(unescaped) : normalize(unescaped);
  };
  const dedupKey = (p: string): string => (IS_WINDOWS ? p.toLowerCase() : p);

  const matchingLibs: string[] = [];
  const matchingSeen = new Set<string>();
  const allLibs: string[] = [];
  const allSeen = new Set<string>();

  const pushUnique = (list: string[], seen: Set<string>, libPath: string): void => {
    if (!libPath) return;
    const key = dedupKey(libPath);
    if (!seen.has(key)) {
      seen.add(key);
      list.push(libPath);
    }
  };

  let currentPath: string | null = null;
  let inAppsBlock = false;
  let braceDepth = 0;
  let appsDepth = -1;

  for (const rawLine of vdfContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;

    if (line === "{") {
      braceDepth += 1;
      continue;
    }
    if (line === "}") {
      if (inAppsBlock && braceDepth === appsDepth) {
        inAppsBlock = false;
        appsDepth = -1;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    const pathMatch = /^"path"\s+"([^"]+)"$/i.exec(line);
    if (pathMatch) {
      currentPath = normalizeLibPath(pathMatch[1]!);
      pushUnique(allLibs, allSeen, currentPath);
      continue;
    }

    // Legacy numeric format: "1" "D:\\SteamLibrary"
    const legacyMatch = /^"\d+"\s+"([A-Za-z]:\\[^"]+|\/[^"]+)"$/.exec(line);
    if (legacyMatch) {
      currentPath = normalizeLibPath(legacyMatch[1]!);
      pushUnique(allLibs, allSeen, currentPath);
      continue;
    }

    if (/^"apps"$/i.test(line)) {
      inAppsBlock = true;
      appsDepth = braceDepth + 1;
      continue;
    }

    if (currentPath && filterAppId && (inAppsBlock || line.includes(`"${filterAppId}"`))) {
      const appMatch = new RegExp(`^"${filterAppId}"\\s+"[^"]*"$`).exec(line);
      if (appMatch) {
        pushUnique(matchingLibs, matchingSeen, currentPath);
      }
    }
  }

  if (allLibs.length === 0) {
    const inlinePattern = /"path"\s+"([^"]+)"/gi;
    let inlineMatch: RegExpExecArray | null;
    while ((inlineMatch = inlinePattern.exec(vdfContent)) !== null) {
      pushUnique(allLibs, allSeen, normalizeLibPath(inlineMatch[1]!));
    }
  }

  if (!includeAll) return matchingLibs;
  const merged = [...matchingLibs];
  const mergedSeen = new Set(matchingSeen);
  for (const lib of allLibs) {
    pushUnique(merged, mergedSeen, lib);
  }
  return merged;
}

// Re-export async `stat` helper needed by callers who want uniform access checks
export async function pathExistsAsync(candidatePath: string): Promise<boolean> {
  try {
    await stat(candidatePath);
    return true;
  } catch {
    return false;
  }
}
