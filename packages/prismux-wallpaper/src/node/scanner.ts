import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import type { ContentRating, WallpaperItem, WallpaperType } from "../types.js";

const { execFile } = NodeChildProcess;
const { createHash } = NodeCrypto;
const { createReadStream, statSync } = NodeFS;
const { copyFile, mkdir, readdir, readFile, realpath, stat } = NodeFSP;
type IncomingMessage = NodeHttp.IncomingMessage;
type ServerResponse = NodeHttp.ServerResponse;
const { homedir } = NodeOS;
// oxlint-disable-next-line prismux/no-global-process-runtime -- @prismux/wallpaper/node is a standalone Node utility outside the Effect HostProcess runtime
const HOST_PLATFORM = NodeOS.platform();
const { basename, extname, join, normalize, resolve } = NodePath;
type Readable = NodeStream.Readable;
import { parseUserPropDefs, schemeToCss } from "../userProps.js";
import {
  getMimeType,
  hasLocalTraversal,
  isPathInsideDir,
  orientationFromDimensions,
  parseByteRange,
  parseLibraryFoldersVdf,
  readImageDimensionsAsync,
  readVideoDimensionsAsync,
  resolveSafeMediaPath,
  WALLPAPER_ENGINE_APP_ID,
  type ImageDimensions,
  type ParsedByteRange,
  type SafeMediaPathResult,
} from "./mediaPrimitives.js";

export {
  WALLPAPER_ENGINE_APP_ID,
  isPathInsideDir,
  resolveSafeMediaPath,
  getMimeType,
  parseByteRange,
  orientationFromDimensions,
  parseLibraryFoldersVdf,
  type SafeMediaPathResult,
  type ParsedByteRange,
  type ImageDimensions,
};

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov"]);
const CUSTOM_ALLOWED_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS]);
const WEB_EXTS = new Set([".html", ".htm", ".js"]);
const ALL_WE_VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v"]);

const SLIDE_SWITCH_MS: Record<number, number> = {
  1: 60_000,
  2: 300_000,
  3: 600_000,
  4: 1_800_000,
  5: 3_600_000,
};

const SCAN_CHUNK = 24;
const SLIDE_MAX = 2000;
const SLIDE_MAX_DEPTH = 3;

const DEFAULT_STEAM_PROBE_DIRS = [
  "C:\\Program Files (x86)\\Steam",
  "C:\\Program Files\\Steam",
  "D:\\Steam",
  "D:\\SteamLibrary",
  "E:\\Steam",
  "E:\\SteamLibrary",
  "F:\\SteamLibrary",
];

// ── HTTP 206 Partial Content Range streaming ────────────────────────────────

export interface MediaRangeResponseDescriptor {
  status: 200 | 206 | 403 | 404 | 416;
  headers: Record<string, string>;
  resolvedPath?: string;
  start?: number;
  end?: number;
  totalSize?: number;
  openStream?: () => Readable;
}

/**
 * Pure descriptor helper for Electron `protocol.handle`, Fetch `Response`, or HTTP servers.
 */
export function prepareMediaRangeResponse(
  filePath: string,
  allowedRoots: readonly string[],
  rangeHeader?: string | null,
): MediaRangeResponseDescriptor {
  const safe = resolveSafeMediaPath(allowedRoots, filePath);
  if (!safe.ok || !safe.resolvedPath) {
    if (safe.reason === "not found") {
      return {
        status: 404,
        headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
      };
    }
    return {
      status: 403,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    };
  }

  const st = statSync(safe.resolvedPath);
  if (!st.isFile()) {
    return {
      status: 404,
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
    };
  }

  const totalSize = st.size;
  const contentType = getMimeType(safe.resolvedPath);
  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };

  if (rangeHeader && rangeHeader.trim()) {
    const parsed = parseByteRange(rangeHeader, totalSize);
    if (!parsed.ok) {
      return {
        status: 416,
        headers: {
          ...baseHeaders,
          "Content-Range": parsed.contentRange,
        },
        totalSize,
      };
    }
    const resolved = safe.resolvedPath;
    return {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": parsed.contentRange,
        "Content-Length": String(parsed.contentLength),
      },
      resolvedPath: resolved,
      start: parsed.start,
      end: parsed.end,
      totalSize,
      openStream: () => createReadStream(resolved, { start: parsed.start, end: parsed.end }),
    };
  }

  const resolved = safe.resolvedPath;
  return {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(totalSize),
    },
    resolvedPath: resolved,
    start: 0,
    end: Math.max(0, totalSize - 1),
    totalSize,
    openStream: () =>
      totalSize > 0
        ? createReadStream(resolved, { start: 0, end: totalSize - 1 })
        : createReadStream(resolved),
  };
}

/**
 * Stream a validated local media file over Node HTTP with full 206 Partial Content support
 * and automatic file-descriptor cleanup on disconnect/error.
 */
export function serveMediaFileWithRange(
  req: Pick<IncomingMessage, "method" | "headers">,
  res: ServerResponse,
  filePath: string,
  allowedRoots: readonly string[],
): void {
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
  const desc = prepareMediaRangeResponse(filePath, allowedRoots, rangeHeader);

  res.statusCode = desc.status;
  for (const [k, v] of Object.entries(desc.headers)) {
    res.setHeader(k, v);
  }

  if (desc.status === 403) {
    res.end("forbidden");
    return;
  }
  if (desc.status === 404) {
    res.end("not found");
    return;
  }
  if (desc.status === 416 || req.method === "HEAD" || !desc.openStream) {
    res.end();
    return;
  }

  const stream = desc.openStream();
  const cleanup = () => {
    if (!stream.destroyed) {
      try {
        stream.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
  stream.once("end", cleanup);
  stream.once("error", () => {
    cleanup();
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end("stream error");
    } else {
      try {
        res.destroy();
      } catch {
        // Ignore
      }
    }
  });
  res.once("close", cleanup);
  stream.pipe(res);
}

// ── Extension-gated dimension reader wrappers (delegated to SSOT) ───────────

export async function readImageDimensions(filePath: string): Promise<ImageDimensions | null> {
  const ext = extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return null;
  return readImageDimensionsAsync(filePath);
}

export async function readVideoDimensions(filePath: string): Promise<ImageDimensions | null> {
  const ext = extname(filePath).toLowerCase();
  if (!ALL_WE_VIDEO_EXTS.has(ext)) return null;
  return readVideoDimensionsAsync(filePath);
}

// ── Steam Discovery ─────────────────────────────────────────────────────────

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function querySteamPathFromWindowsRegistry(): Promise<string | null> {
  if (HOST_PLATFORM !== "win32") return Promise.resolve(null);
  const regExe = join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  return new Promise((resolvePromise) => {
    try {
      execFile(
        regExe,
        ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"],
        { encoding: "utf8", windowsHide: true, timeout: 4000 },
        (err, stdout) => {
          if (err || !stdout) {
            resolvePromise(null);
            return;
          }
          const match = /SteamPath\s+REG_SZ\s+(.+)/i.exec(stdout);
          resolvePromise(match ? normalize(match[1]!.trim()) : null);
        },
      );
    } catch {
      resolvePromise(null);
    }
  });
}

export interface SteamDiscoveryOptions {
  steamRootOverride?: string;
  probeDirs?: readonly string[];
  queryRegistry?: boolean;
}

export async function discoverSteamLibraryDirs(
  opts: SteamDiscoveryOptions = {},
): Promise<string[]> {
  const candidates: string[] = [];

  if (opts.steamRootOverride && opts.steamRootOverride.trim()) {
    for (const part of opts.steamRootOverride.split(/[,;]/)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(normalize(trimmed));
    }
  }

  const envRaw = process.env.PRISMUX_STEAM_ROOT || process.env.DSH_WE_STEAM_ROOT || "";
  if (envRaw.trim()) {
    for (const part of envRaw.split(/[,;]/)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(normalize(trimmed));
    }
  }

  if (opts.queryRegistry !== false) {
    const regRoot = await querySteamPathFromWindowsRegistry();
    if (regRoot) candidates.push(regRoot);
  }

  const probes = opts.probeDirs ?? DEFAULT_STEAM_PROBE_DIRS;
  for (const p of probes) {
    candidates.push(normalize(p));
  }

  const discovered: string[] = [];
  const seen = new Set<string>();
  const addLib = (dir: string) => {
    const norm = normalize(dir);
    const key = HOST_PLATFORM === "win32" ? norm.toLowerCase() : norm;
    if (!seen.has(key)) {
      seen.add(key);
      discovered.push(norm);
    }
  };

  for (const root of candidates) {
    const vdfPath = join(root, "steamapps", "libraryfolders.vdf");
    if (await isFile(vdfPath)) {
      addLib(root);
      try {
        const text = await readFile(vdfPath, "utf8");
        const vdfLibs = parseLibraryFoldersVdf(text, {
          filterAppId: WALLPAPER_ENGINE_APP_ID,
          includeAllLibraries: true,
        });
        for (const lib of vdfLibs) {
          if (await pathExists(lib)) addLib(lib);
        }
      } catch {
        // Ignore malformed VDF
      }
    } else if (await isDirectory(join(root, "steamapps", "workshop", "content", WALLPAPER_ENGINE_APP_ID))) {
      addLib(root);
    } else if (await isDirectory(root) && opts.steamRootOverride) {
      // Allow pointing directly at a workshop/content/431960 directory or library root
      addLib(root);
    }
  }

  return discovered;
}

// ── Steam Workshop 431960 Scanner ───────────────────────────────────────────

function inferWallpaperType(file: string): WallpaperType {
  const ext = extname(file).toLowerCase();
  if (ALL_WE_VIDEO_EXTS.has(ext)) return "video";
  if (WEB_EXTS.has(ext)) return "web";
  if (IMAGE_EXTS.has(ext)) return "image";
  return "scene";
}

function normalizeContentRating(raw: unknown): ContentRating {
  if (typeof raw !== "string" || !raw.trim()) return "unrated";
  const lower = raw.trim().toLowerCase();
  if (lower === "everyone" || lower === "g" || lower === "general") return "everyone";
  if (lower === "questionable" || lower === "pg13" || lower === "pg-13" || lower === "teen") {
    return "pg13";
  }
  if (lower === "mature" || lower === "r" || lower === "adult" || lower === "nsfw") {
    return "mature";
  }
  return "unrated";
}

async function listImagesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= SLIDE_MAX) return;
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= SLIDE_MAX_DEPTH) continue;
        await walk(join(current, entry.name), rel, depth + 1);
      } else if (IMAGE_EXTS.has(extname(entry.name).toLowerCase())) {
        out.push(rel);
      }
    }
  }
  await walk(dir, "", 0);
  out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return out;
}

async function resolveSceneMainFile(dir: string, declared: string | null): Promise<string | null> {
  for (const candidate of [declared, "scene.pkg", "scene.json"]) {
    if (!candidate) continue;
    const abs = resolve(dir, candidate);
    if (!isPathInsideDir(dir, abs, false)) continue;
    if (await isFile(abs)) return candidate;
  }
  try {
    const pkgs = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith(".pkg"));
    return pkgs.length === 1 ? pkgs[0]! : null;
  } catch {
    return null;
  }
}

async function readHiddenEntryNames(root: string): Promise<Set<string>> {
  const out = new Set<string>();
  let text: string;
  try {
    text = await readFile(join(root, "visibility.json"), "utf8");
  } catch {
    return out;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return out;
  }
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (value === false) {
        const strKey = String(key);
        out.add(strKey);
        out.add(strKey.replace(/\\/g, "/"));
        const tail = strKey.split(/[\\/]/).pop();
        if (tail) out.add(tail);
      } else if (value && typeof value === "object") {
        walk(value);
      }
    }
  };
  walk(parsed);
  return out;
}

export interface ScanSteamOptions extends SteamDiscoveryOptions {
  /** Optional explicit URL builder for media/preview paths (e.g. `(abs) => '/api/media?p=' + encodeURIComponent(abs)`). */
  toMediaUrl?: (absPath: string) => string;
}

export interface ScanSteamResult {
  wallpapers: WallpaperItem[];
  libraryDirs: string[];
  workshopRoots: string[];
}

async function parseWorkshopProjectDir(
  dir: string,
  toMediaUrl?: (absPath: string) => string,
): Promise<WallpaperItem | null> {
  const pjPath = join(dir, "project.json");
  if (!(await isFile(pjPath))) return null;

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await readFile(pjPath, "utf8"));
  } catch {
    return null;
  }
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) return null;
  const o = rawJson as Record<string, unknown>;

  const declared = typeof o.type === "string" ? o.type.trim().toLowerCase() : "";
  let fileRel = typeof o.file === "string" && o.file.trim() !== "" ? o.file.trim() : null;
  let type: WallpaperType;
  let slides: string[] = [];
  let slideIntervalMs: number | null = null;

  if (fileRel) {
    const validKinds: WallpaperType[] = ["scene", "web", "video", "image"];
    type = validKinds.includes(declared as WallpaperType)
      ? (declared as WallpaperType)
      : inferWallpaperType(fileRel);
    if (type === "image") slides = [fileRel];
  } else {
    // Picture / slideshow preset project
    const preset = o.preset && typeof o.preset === "object" ? (o.preset as Record<string, unknown>) : null;
    if (!preset) return null;
    const mode = Number(preset.wallpapermode);
    const customDir = typeof preset.customdirectory === "string" ? preset.customdirectory.trim() : "";
    const singleImg = typeof preset.image === "string" ? preset.image.trim() : "";
    if (customDir && (mode === 1 || mode === 2)) {
      const targetDir = resolve(dir, customDir);
      if (!isPathInsideDir(dir, targetDir, true)) return null;
      const prefix = customDir.replace(/\\/g, "/").replace(/\/+$/, "");
      for (const name of await listImagesRecursive(targetDir)) {
        slides.push(prefix ? `${prefix}/${name}` : name);
      }
    } else if (singleImg && IMAGE_EXTS.has(extname(singleImg).toLowerCase())) {
      const singleAbs = resolve(dir, singleImg);
      if (!isPathInsideDir(dir, singleAbs, false)) return null;
      if (await isFile(singleAbs)) slides.push(singleImg);
    }
    if (!slides.length) return null;
    fileRel = slides[0]!;
    type = "image";
    const interval = Number(preset.imageswitchtimes);
    slideIntervalMs = SLIDE_SWITCH_MS[interval] ?? null;
  }

  // Strict security containment check on `file` (reject traversal & out-of-project escapes)
  const declaredSafe =
    typeof fileRel === "string" &&
    fileRel.length > 0 &&
    !hasLocalTraversal(fileRel) &&
    isPathInsideDir(dir, resolve(dir, fileRel), false);

  const resolvedRel =
    type === "scene"
      ? await resolveSceneMainFile(dir, declaredSafe ? fileRel : null)
      : declaredSafe
        ? fileRel
        : null;

  if (!resolvedRel) return null;
  const fileAbs = resolve(dir, resolvedRel);
  if (!isPathInsideDir(dir, fileAbs, false)) return null;

  // Verify realpath containment when file exists on disk
  try {
    const [realDir, realFile] = await Promise.all([realpath(dir), realpath(fileAbs)]);
    if (!isPathInsideDir(realDir, realFile, false)) return null;
  } catch {
    if (type !== "scene") return null;
  }

  // Filter slides against containment
  if (slides.length) {
    slides = slides.filter(
      (s) => s.length > 0 && !hasLocalTraversal(s) && isPathInsideDir(dir, resolve(dir, s), false),
    );
  }

  // Validate preview path separately: out-of-bounds preview -> null (keep wallpaper)
  const previewDecl =
    typeof o.preview === "string" && o.preview.trim() !== ""
      ? o.preview.trim()
      : type === "image"
        ? resolvedRel
        : null;

  let previewAbs: string | null = null;
  if (previewDecl && !hasLocalTraversal(previewDecl)) {
    const candidate = resolve(dir, previewDecl);
    if (isPathInsideDir(dir, candidate, false) && (await isFile(candidate))) {
      try {
        const [realDir, realPrev] = await Promise.all([realpath(dir), realpath(candidate)]);
        if (isPathInsideDir(realDir, realPrev, false)) {
          previewAbs = realPrev;
        }
      } catch {
        previewAbs = null;
      }
    }
  }

  // Extract dimensions from true video/image header before falling back to preview image
  let dims: ImageDimensions | null = null;
  if (type === "video") {
    dims = await readVideoDimensions(fileAbs);
  } else if (type === "image") {
    dims = await readImageDimensions(fileAbs);
  }
  if (!dims && previewAbs) {
    dims = await readImageDimensions(previewAbs);
  }

  let fileSize: number | undefined;
  let mtimeMs: number | undefined;
  try {
    const st = await stat(fileAbs);
    fileSize = st.size;
    mtimeMs = st.mtimeMs;
  } catch {
    // Ignore stat errors
  }

  const general = o.general && typeof o.general === "object" ? (o.general as Record<string, unknown>) : null;
  const propsObj =
    general?.properties && typeof general.properties === "object"
      ? (general.properties as Record<string, unknown>)
      : null;
  const schemeRaw =
    propsObj?.schemecolor && typeof propsObj.schemecolor === "object"
      ? (propsObj.schemecolor as Record<string, unknown>).value
      : null;

  const userProperties = parseUserPropDefs(o);
  const tags = Array.isArray(o.tags)
    ? o.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : undefined;

  const id = `steam:${basename(dir)}`;
  const title = typeof o.title === "string" && o.title.trim() ? o.title.trim() : basename(dir);

  return {
    id,
    title,
    type,
    source: "steam",
    previewUrl: previewAbs ? (toMediaUrl ? toMediaUrl(previewAbs) : previewAbs) : null,
    mediaUrl: toMediaUrl ? toMediaUrl(fileAbs) : fileAbs,
    filePath: fileAbs,
    dirPath: dir,
    width: dims ? dims.width : null,
    height: dims ? dims.height : null,
    orientation: orientationFromDimensions(dims ? dims.width : null, dims ? dims.height : null),
    contentRating: normalizeContentRating(o.contentrating),
    userProperties: userProperties.length > 0 ? userProperties : undefined,
    tags,
    schemeColor: schemeToCss(schemeRaw),
    slides: slides.length > 1 ? slides : undefined,
    slideIntervalMs,
    sceneLiveSupported: type === "scene",
    webLiveSupported: type === "web",
    fileSize,
    mtimeMs,
  };
}

/**
 * Scan Steam Workshop app 431960 (Wallpaper Engine) across all discovered Steam library drives.
 */
export async function scanSteamWorkshop431960(
  opts: ScanSteamOptions = {},
): Promise<ScanSteamResult> {
  const libraryDirs = await discoverSteamLibraryDirs(opts);
  const workshopRoots: string[] = [];

  for (const lib of libraryDirs) {
    const wsDir = join(lib, "steamapps", "workshop", "content", WALLPAPER_ENGINE_APP_ID);
    if (await isDirectory(wsDir)) {
      workshopRoots.push(wsDir);
    } else if (basename(lib) === WALLPAPER_ENGINE_APP_ID && (await isDirectory(lib))) {
      workshopRoots.push(lib);
    }
    // Also check WE defaultprojects / myprojects if installed under this library
    for (const sub of ["defaultprojects", "myprojects"]) {
      const projRoot = join(lib, "steamapps", "common", "wallpaper_engine", "projects", sub);
      if (await isDirectory(projRoot)) {
        workshopRoots.push(projRoot);
      }
    }
  }

  const projectDirs: string[] = [];
  for (const root of workshopRoots) {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    const hidden = await readHiddenEntryNames(root);
    for (const entry of entries) {
      if (hidden.has(entry) || hidden.has(entry.replace(/\\/g, "/"))) continue;
      const dir = join(root, entry);
      if (await isDirectory(dir)) {
        projectDirs.push(dir);
      }
    }
  }

  const found = new Map<string, WallpaperItem>();
  for (let i = 0; i < projectDirs.length; i += SCAN_CHUNK) {
    const chunk = projectDirs.slice(i, i + SCAN_CHUNK);
    const items = await Promise.all(
      chunk.map((dir) => parseWorkshopProjectDir(dir, opts.toMediaUrl)),
    );
    for (const item of items) {
      if (item && !found.has(item.id)) {
        found.set(item.id, item);
      }
    }
  }

  const wallpapers = [...found.values()].sort((a, b) => a.title.localeCompare(b.title));
  return { wallpapers, libraryDirs, workshopRoots };
}

// ── Local Custom Wallpaper Directory Scanner & Safe Importer ────────────────

export function getDefaultCustomWallpaperDir(): string {
  return join(homedir(), ".prismux", "wallpapers");
}

function stableCustomId(filePath: string): string {
  const hash = createHash("sha1").update(filePath.toLowerCase()).digest("hex").slice(0, 12);
  return `custom:${hash}`;
}

export interface ScanCustomOptions {
  toMediaUrl?: (absPath: string) => string;
}

export async function scanCustomWallpaperDir(
  dir: string = getDefaultCustomWallpaperDir(),
  opts: ScanCustomOptions = {},
): Promise<WallpaperItem[]> {
  if (!dir || !(await isDirectory(dir))) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: WallpaperItem[] = [];
  const absDir = resolve(dir);

  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!CUSTOM_ALLOWED_EXTS.has(ext)) continue;

    const absFile = resolve(absDir, entry.name);
    if (!isPathInsideDir(absDir, absFile, false)) continue;

    const type: WallpaperType = VIDEO_EXTS.has(ext) ? "video" : "image";
    const dims =
      type === "video"
        ? await readVideoDimensions(absFile)
        : await readImageDimensions(absFile);
    let fileSize: number | undefined;
    let mtimeMs: number | undefined;
    try {
      const st = await stat(absFile);
      fileSize = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }

    const mediaUrl = opts.toMediaUrl ? opts.toMediaUrl(absFile) : absFile;
    items.push({
      id: stableCustomId(absFile),
      title: basename(entry.name, ext),
      type,
      source: "custom",
      previewUrl: type === "image" ? mediaUrl : null,
      mediaUrl,
      filePath: absFile,
      dirPath: absDir,
      width: dims ? dims.width : null,
      height: dims ? dims.height : null,
      orientation: orientationFromDimensions(dims ? dims.width : null, dims ? dims.height : null),
      contentRating: "everyone",
      fileSize,
      mtimeMs,
    });
  }

  items.sort((a, b) => a.title.localeCompare(b.title));
  return items;
}

function sanitizeImportFilename(rawName: string): string {
  // Strip any directory components, null bytes, traversal tokens, and unsafe characters
  const leaf = basename(rawName.replace(/\\/g, "/"));
  const ext = extname(leaf).toLowerCase();
  const stem = basename(leaf, ext)
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
    .replace(/\.+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
  const safeStem = stem || "wallpaper";
  return `${safeStem}${ext}`;
}

export interface ImportLocalWallpaperOptions {
  targetName?: string;
  toMediaUrl?: (absPath: string) => string;
}

/**
 * Safely copy a user-selected image/video file into the Prismux custom wallpaper directory.
 * Enforces extension allowlist, strips path traversal characters, and verifies containment.
 */
export async function importLocalWallpaperFile(
  sourceFilePath: string,
  destDir: string = getDefaultCustomWallpaperDir(),
  opts: ImportLocalWallpaperOptions = {},
): Promise<WallpaperItem> {
  if (!sourceFilePath || sourceFilePath.includes("\0")) {
    throw new Error("Invalid source wallpaper path");
  }
  const absSrc = resolve(sourceFilePath);
  if (!(await isFile(absSrc))) {
    throw new Error(`Source file does not exist: ${absSrc}`);
  }

  const preferredName = opts.targetName || basename(absSrc);
  const safeName = sanitizeImportFilename(preferredName);
  const ext = extname(safeName).toLowerCase();
  if (!CUSTOM_ALLOWED_EXTS.has(ext)) {
    throw new Error(`Unsupported wallpaper file type: ${ext || "(none)"}`);
  }

  const absDestDir = resolve(destDir);
  await mkdir(absDestDir, { recursive: true });

  let destFile = resolve(absDestDir, safeName);
  if (await pathExists(destFile)) {
    const stem = basename(safeName, ext);
    const stamp = Date.now().toString(36);
    destFile = resolve(absDestDir, `${stem}-${stamp}${ext}`);
  }

  if (!isPathInsideDir(absDestDir, destFile, false)) {
    throw new Error("Destination path escaped target wallpaper directory");
  }

  await copyFile(absSrc, destFile);
  const type: WallpaperType = VIDEO_EXTS.has(ext) ? "video" : "image";
  const dims =
    type === "video"
      ? await readVideoDimensions(destFile)
      : await readImageDimensions(destFile);
  const st = await stat(destFile);
  const mediaUrl = opts.toMediaUrl ? opts.toMediaUrl(destFile) : destFile;

  return {
    id: stableCustomId(destFile),
    title: basename(destFile, ext),
    type,
    source: "custom",
    previewUrl: type === "image" ? mediaUrl : null,
    mediaUrl,
    filePath: destFile,
    dirPath: absDestDir,
    width: dims ? dims.width : null,
    height: dims ? dims.height : null,
    orientation: orientationFromDimensions(dims ? dims.width : null, dims ? dims.height : null),
    contentRating: "everyone",
    fileSize: st.size,
    mtimeMs: st.mtimeMs,
  };
}

export interface CombinedScanOptions extends ScanSteamOptions {
  customDir?: string;
}

export interface CombinedScanResult {
  wallpapers: WallpaperItem[];
  steamLibraryDirs: string[];
  workshopRoots: string[];
  customDir: string;
}

/**
 * Convenience aggregator combining Steam Workshop 431960 and Prismux custom local wallpapers.
 */
export async function scanAllLocalWallpapers(
  opts: CombinedScanOptions = {},
): Promise<CombinedScanResult> {
  const customDir = opts.customDir || getDefaultCustomWallpaperDir();
  const [steamRes, customItems] = await Promise.all([
    scanSteamWorkshop431960(opts),
    scanCustomWallpaperDir(customDir, { toMediaUrl: opts.toMediaUrl }),
  ]);
  return {
    wallpapers: [...customItems, ...steamRes.wallpapers],
    steamLibraryDirs: steamRes.libraryDirs,
    workshopRoots: steamRes.workshopRoots,
    customDir,
  };
}
