import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import {
  isPathStrictlyInsideDir,
  isPathStrictlyInsideDirAsync,
  orientationFromDimensions,
  pathExistsAsync,
  readImageDimensionsAsync,
  readVideoDimensionsAsync,
  safeResolveLocalPathAsync
} from "@prismux/wallpaper/node";
import {
  inspectSteamScenePackageAsync,
  type SteamScenePackageManifest
} from "./SteamScenePackage.js";
import {
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_IMPORT_EXTENSIONS,
  ALLOWED_VIDEO_EXTENSIONS,
  ALL_RECOGNIZED_VIDEO_EXTENSIONS,
  type IndexedWallpaperEntry,
  type WallpaperCatalogScanStats,
  type WallpaperContentRating,
  type WallpaperInventoryItem,
  type WallpaperMediaType,
  type WallpaperUserProperty,
  type WallpaperUserPropertyOption
} from "./WallpaperTypes.js";

const { createHash, randomUUID } = NodeCrypto;
const { closeSync, existsSync, openSync, readdirSync, readSync, statSync } = NodeFS;
const { basename, dirname, extname, join, relative, resolve } = NodePath;
const { performance } = NodePerfHooks;
// oxlint-disable-next-line prismux/no-global-process-runtime -- @prismux/daemon is a standalone Node service outside the Effect HostProcess runtime
const HOST_PLATFORM = NodeOS.platform();
const IS_WINDOWS = HOST_PLATFORM === "win32";

export const WALLPAPER_INDEX_CACHE_SCHEMA_VERSION = 1 as const;
export const WALLPAPER_SCAN_CONCURRENCY = 8;
const MAX_PERSISTED_CACHE_ENTRIES = 50_000;

interface FileStatSignature {
  mtimeMs: number;
  size: number;
}

export interface SteamCacheKey {
  dirPath: string;
  projectJsonMtimeMs: number;
  projectJsonSize: number;
  visibilityJsonMtimeMs: number | null;
  visibilityJsonSize: number | null;
  mediaMtimeMs: number | null;
  mediaSize: number | null;
  previewMtimeMs: number | null;
  previewSize: number | null;
  pkgMtimeMs: number | null;
  pkgSize: number | null;
  advancedEngineEnabled: boolean;
  schemaVersion: typeof WALLPAPER_INDEX_CACHE_SCHEMA_VERSION;
}

interface PersistedSteamCacheRecord {
  key: SteamCacheKey;
  hidden: boolean;
  entry: IndexedWallpaperEntry | null;
}

export interface CustomCacheKey {
  dirPath: string;
  mediaMtimeMs: number;
  mediaSize: number;
  schemaVersion: typeof WALLPAPER_INDEX_CACHE_SCHEMA_VERSION;
}

interface PersistedCustomCacheRecord {
  key: CustomCacheKey;
  width: number | null;
  height: number | null;
  sha256: string | null;
}

interface PersistedWallpaperIndexFile {
  schemaVersion: typeof WALLPAPER_INDEX_CACHE_SCHEMA_VERSION;
  updatedAt: number;
  steam: Record<string, PersistedSteamCacheRecord>;
  custom: Record<string, PersistedCustomCacheRecord>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeJsonText(raw: string): string {
  return raw.replace(/^\uFEFF/, "").trim();
}

function encodeWebPathSegments(relPath: string): string {
  return relPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function normalizeCachePathKey(p: string): string {
  const resolved = resolve(p);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

function buildSteamCacheMapKey(dirPath: string, advancedEngineEnabled: boolean): string {
  return `${normalizeCachePathKey(dirPath)}::${advancedEngineEnabled ? "adv1" : "adv0"}`;
}

function normalizeContentRating(raw: unknown): WallpaperContentRating {
  if (typeof raw !== "string") {
    return "unrated";
  }
  const lower = raw.trim().toLowerCase();
  if (lower === "everyone" || lower === "0") {
    return "everyone";
  }
  if (lower === "questionable" || lower === "pg13" || lower === "1") {
    return "pg13";
  }
  if (lower === "mature" || lower === "2") {
    return "mature";
  }
  return "unrated";
}

function normalizeWallpaperType(
  rawType: unknown,
  fileName: string | null
): WallpaperMediaType {
  const lowerType = typeof rawType === "string" ? rawType.trim().toLowerCase() : "";
  if (lowerType === "web") return "web";
  if (lowerType === "video") return "video";
  if (lowerType === "image") return "image";
  if (lowerType === "scene") return "scene";
  if (fileName) {
    const ext = extname(fileName).toLowerCase();
    if (ALL_RECOGNIZED_VIDEO_EXTENSIONS.has(ext)) return "video";
    if (ALLOWED_IMAGE_EXTENSIONS.has(ext)) return "image";
    if (ext === ".html" || ext === ".htm") return "web";
  }
  return "scene";
}

function parseSteamColorValue(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 3) {
    return null;
  }
  const nums = parts.map((p) => Number.parseFloat(p));
  if (nums.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const maxVal = Math.max(...nums);
  const scale = maxVal <= 1.001 ? 255 : 1;
  const hex = nums
    .map((n) => Math.max(0, Math.min(255, Math.round(n * scale))))
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
  return `#${hex}`;
}

function parseSteamUserProperties(
  general: unknown
): { props: WallpaperUserProperty[]; schemeColor: string | null } {
  if (!isPlainRecord(general) || !isPlainRecord(general["properties"])) {
    return { props: [], schemeColor: null };
  }

  const rawProps = general["properties"];
  const result: WallpaperUserProperty[] = [];
  let schemeColor: string | null = null;

  for (const [name, rawDef] of Object.entries(rawProps)) {
    if (!isPlainRecord(rawDef)) {
      continue;
    }
    if (name.toLowerCase() === "schemecolor") {
      schemeColor = parseSteamColorValue(rawDef["value"]);
    }
    const ptype =
      typeof rawDef["type"] === "string"
        ? rawDef["type"].trim().toLowerCase()
        : "other";
    const text =
      typeof rawDef["text"] === "string" && rawDef["text"].trim().length > 0
        ? rawDef["text"].trim()
        : name;
    const order =
      typeof rawDef["order"] === "number" && Number.isFinite(rawDef["order"])
        ? rawDef["order"]
        : result.length;

    const rawVal = rawDef["value"];
    const normalizedVal: string | number | boolean | null =
      typeof rawVal === "string" ||
      typeof rawVal === "number" ||
      typeof rawVal === "boolean"
        ? rawVal
        : null;

    let options: WallpaperUserPropertyOption[] | undefined;
    if (Array.isArray(rawDef["options"])) {
      options = rawDef["options"]
        .filter((opt): opt is Record<string, unknown> => isPlainRecord(opt))
        .map((opt) => ({
          label: String(opt["label"] ?? opt["value"] ?? ""),
          value:
            typeof opt["value"] === "string" ||
            typeof opt["value"] === "number" ||
            typeof opt["value"] === "boolean"
              ? opt["value"]
              : String(opt["value"] ?? ""),
          ...(typeof opt["condition"] === "string"
            ? { condition: opt["condition"] }
            : {})
        }));
    }

    result.push({
      name,
      ptype,
      text,
      order,
      value: normalizedVal,
      defaultValue: normalizedVal,
      overridden: false,
      ...(typeof rawDef["condition"] === "string"
        ? { condition: rawDef["condition"] }
        : {}),
      ...(typeof rawDef["min"] === "number" ? { min: rawDef["min"] } : {}),
      ...(typeof rawDef["max"] === "number" ? { max: rawDef["max"] } : {}),
      ...(typeof rawDef["step"] === "number" ? { step: rawDef["step"] } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(typeof rawDef["fileType"] === "string"
        ? { fileType: rawDef["fileType"] }
        : {})
    });
  }

  result.sort((a, b) => a.order - b.order);
  return { props: result, schemeColor };
}

// ── Bounded Concurrency Pool (Deterministic Order) ──────────────────────────

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      if (idx >= items.length) {
        return;
      }
      nextIndex = idx + 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  const runners: Array<Promise<void>> = [];
  for (let i = 0; i < limit; i += 1) {
    runners.push(runWorker());
  }
  await Promise.all(runners);
  return results;
}

// ── File Hashing & Canonical Deduplication Helpers ──────────────────────────

export function computeBufferSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function computeFileSha256Async(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const fh = await NodeFSP.open(filePath, "r");
  try {
    let offset = 0;
    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) {
        break;
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return hash.digest("hex");
}

export function computeFileSha256(filePath: string): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(filePath, "r");
  try {
    let offset = 0;
    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) {
        break;
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function hasNumericDuplicateSuffix(fileName: string): boolean {
  const ext = extname(fileName);
  const stem = ext.length > 0 ? fileName.slice(0, -ext.length) : fileName;
  return /-\d+$/.test(stem);
}

/**
 * Deterministic preference ordering for byte-identical wallpaper files:
 * prefers canonical filenames without `-1` / `-2` duplicate suffixes, then shorter filenames.
 */
export function compareCanonicalFilePath(aPath: string, bPath: string): number {
  const aBase = basename(aPath);
  const bBase = basename(bPath);
  const aSuffixed = hasNumericDuplicateSuffix(aBase) ? 1 : 0;
  const bSuffixed = hasNumericDuplicateSuffix(bBase) ? 1 : 0;
  if (aSuffixed !== bSuffixed) {
    return aSuffixed - bSuffixed;
  }
  if (aBase.length !== bBase.length) {
    return aBase.length - bBase.length;
  }
  if (aPath.length !== bPath.length) {
    return aPath.length - bPath.length;
  }
  const baseCmp = aBase.localeCompare(bBase);
  if (baseCmp !== 0) {
    return baseCmp;
  }
  return aPath.localeCompare(bPath);
}

export function findExistingDuplicateByHash(
  dir: string,
  sizeBytes: number,
  sha256: string
): string | null {
  if (!existsSync(dir)) {
    return null;
  }
  const sizeMatches: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of entries) {
      if (dirent.name.startsWith(".")) {
        continue;
      }
      const fullPath = join(current, dirent.name);
      if (dirent.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!dirent.isFile()) {
        continue;
      }
      const ext = extname(dirent.name).toLowerCase();
      if (!ALLOWED_IMPORT_EXTENSIONS.has(ext)) {
        continue;
      }
      if (!isPathStrictlyInsideDir(fullPath, dir)) {
        continue;
      }
      try {
        const st = statSync(fullPath);
        if (st.isFile() && st.size === sizeBytes) {
          sizeMatches.push(fullPath);
        }
      } catch {
        // ignore unreadable candidate
      }
    }
  }

  sizeMatches.sort(compareCanonicalFilePath);
  for (const candidate of sizeMatches) {
    try {
      if (computeFileSha256(candidate) === sha256) {
        return candidate;
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

export function buildCustomWallpaperId(fullPath: string, fileName: string, ext: string): string {
  const idHash = createHash("sha256")
    .update(resolve(fullPath).toLowerCase())
    .digest("hex")
    .slice(0, 10);
  const rawSlug = basename(fileName, ext)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `custom-${rawSlug || "media"}-${idHash}`;
}

async function statFileSignature(filePath: string | null): Promise<FileStatSignature | null> {
  if (!filePath) {
    return null;
  }
  try {
    const st = await NodeFSP.stat(filePath);
    if (!st.isFile()) {
      return null;
    }
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function cloneIndexedEntry(entry: IndexedWallpaperEntry): IndexedWallpaperEntry {
  return {
    ...entry,
    item: {
      ...entry.item,
      ...(entry.item.tags ? { tags: [...entry.item.tags] } : {}),
      ...(entry.item.userProperties
        ? { userProperties: entry.item.userProperties.map((p) => ({ ...p })) }
        : {})
    }
  };
}

/**
 * High-cohesion incremental catalog indexer & persistent disk metadata cache
 * (`<dataDir>/cache/wallpaper-index-v1.json`) for Steam Workshop 431960 and
 * custom wallpaper directories.
 */
export class WallpaperCatalogIndex {
  readonly cacheFilePath: string;
  private readonly concurrency: number;
  private loadedFromDisk = false;
  private dirty = false;
  private steamCache = new Map<string, PersistedSteamCacheRecord>();
  private customCache = new Map<string, PersistedCustomCacheRecord>();
  private lastScanStats: WallpaperCatalogScanStats = {
    cacheHits: 0,
    cacheMisses: 0,
    steamScanned: 0,
    customScanned: 0,
    durationMs: 0
  };

  constructor(dataDir: string, concurrency = WALLPAPER_SCAN_CONCURRENCY) {
    this.cacheFilePath = resolve(dataDir, "cache", "wallpaper-index-v1.json");
    this.concurrency = Math.max(1, Math.floor(concurrency));
  }

  getLastScanStats(): WallpaperCatalogScanStats {
    return { ...this.lastScanStats };
  }

  async ensureLoaded(): Promise<void> {
    if (this.loadedFromDisk) {
      return;
    }
    this.loadedFromDisk = true;
    try {
      const raw = await NodeFSP.readFile(this.cacheFilePath, "utf8");
      const parsed = JSON.parse(sanitizeJsonText(raw)) as unknown;
      if (
        !isPlainRecord(parsed) ||
        parsed["schemaVersion"] !== WALLPAPER_INDEX_CACHE_SCHEMA_VERSION
      ) {
        this.resetInMemoryCache();
        return;
      }

      const rawSteam = parsed["steam"];
      if (isPlainRecord(rawSteam)) {
        for (const [key, val] of Object.entries(rawSteam)) {
          if (this.isValidSteamRecord(val)) {
            this.steamCache.set(key, val);
          }
        }
      }

      const rawCustom = parsed["custom"];
      if (isPlainRecord(rawCustom)) {
        for (const [key, val] of Object.entries(rawCustom)) {
          if (this.isValidCustomRecord(val)) {
            this.customCache.set(key, val);
          }
        }
      }
    } catch {
      // Missing, truncated, or corrupt cache file safely falls back to clean full scan
      this.resetInMemoryCache();
    }
  }

  private resetInMemoryCache(): void {
    this.steamCache.clear();
    this.customCache.clear();
  }

  private isValidSteamRecord(val: unknown): val is PersistedSteamCacheRecord {
    if (!isPlainRecord(val) || !isPlainRecord(val["key"])) {
      return false;
    }
    const key = val["key"];
    if (
      key["schemaVersion"] !== WALLPAPER_INDEX_CACHE_SCHEMA_VERSION ||
      typeof key["dirPath"] !== "string" ||
      typeof key["projectJsonMtimeMs"] !== "number" ||
      typeof key["projectJsonSize"] !== "number" ||
      typeof key["advancedEngineEnabled"] !== "boolean" ||
      typeof val["hidden"] !== "boolean"
    ) {
      return false;
    }
    if (val["entry"] !== null) {
      if (!isPlainRecord(val["entry"]) || !isPlainRecord(val["entry"]["item"])) {
        return false;
      }
      const item = val["entry"]["item"];
      if (typeof item["id"] !== "string" || typeof item["title"] !== "string") {
        return false;
      }
    }
    return true;
  }

  private isValidCustomRecord(val: unknown): val is PersistedCustomCacheRecord {
    if (!isPlainRecord(val) || !isPlainRecord(val["key"])) {
      return false;
    }
    const key = val["key"];
    return (
      key["schemaVersion"] === WALLPAPER_INDEX_CACHE_SCHEMA_VERSION &&
      typeof key["dirPath"] === "string" &&
      typeof key["mediaMtimeMs"] === "number" &&
      typeof key["mediaSize"] === "number" &&
      (val["width"] === null || typeof val["width"] === "number") &&
      (val["height"] === null || typeof val["height"] === "number") &&
      (val["sha256"] === null || typeof val["sha256"] === "string")
    );
  }

  async flushToDisk(): Promise<void> {
    if (!this.dirty) {
      return;
    }
    this.enforceCacheEntryCap();
    const payload: PersistedWallpaperIndexFile = {
      schemaVersion: WALLPAPER_INDEX_CACHE_SCHEMA_VERSION,
      updatedAt: Date.now(),
      steam: Object.fromEntries(this.steamCache.entries()),
      custom: Object.fromEntries(this.customCache.entries())
    };
    const cacheDir = dirname(this.cacheFilePath);
    const tmpPath = join(
      cacheDir,
      `.tmp-wallpaper-index-${process.pid}-${randomUUID()}.json`
    );
    try {
      await NodeFSP.mkdir(cacheDir, { recursive: true });
      await NodeFSP.writeFile(tmpPath, JSON.stringify(payload), "utf8");
      await NodeFSP.rename(tmpPath, this.cacheFilePath);
      this.dirty = false;
    } catch {
      try {
        await NodeFSP.rm(tmpPath, { force: true });
      } catch {
        // ignore tmp cleanup failure
      }
    }
  }

  private enforceCacheEntryCap(): void {
    const total = this.steamCache.size + this.customCache.size;
    if (total <= MAX_PERSISTED_CACHE_ENTRIES) {
      return;
    }
    let excess = total - MAX_PERSISTED_CACHE_ENTRIES;
    for (const key of this.steamCache.keys()) {
      if (excess <= 0) break;
      this.steamCache.delete(key);
      excess -= 1;
    }
    for (const key of this.customCache.keys()) {
      if (excess <= 0) break;
      this.customCache.delete(key);
      excess -= 1;
    }
  }

  beginScanCycle(): { startedAt: number; counters: { cacheHits: number; cacheMisses: number; steamScanned: number; customScanned: number } } {
    return {
      startedAt: performance.now(),
      counters: {
        cacheHits: 0,
        cacheMisses: 0,
        steamScanned: 0,
        customScanned: 0
      }
    };
  }

  finishScanCycle(cycle: {
    startedAt: number;
    counters: { cacheHits: number; cacheMisses: number; steamScanned: number; customScanned: number };
  }): void {
    this.lastScanStats = {
      ...cycle.counters,
      durationMs: Math.max(0, performance.now() - cycle.startedAt)
    };
  }

  private async verifySteamCacheHit(
    itemDir: string,
    projectStat: FileStatSignature,
    advancedEngineEnabled: boolean
  ): Promise<PersistedSteamCacheRecord | null> {
    const mapKey = buildSteamCacheMapKey(itemDir, advancedEngineEnabled);
    const cached = this.steamCache.get(mapKey);
    if (!cached) {
      return null;
    }
    const { key } = cached;
    if (
      key.schemaVersion !== WALLPAPER_INDEX_CACHE_SCHEMA_VERSION ||
      key.advancedEngineEnabled !== advancedEngineEnabled ||
      key.projectJsonMtimeMs !== projectStat.mtimeMs ||
      key.projectJsonSize !== projectStat.size
    ) {
      return null;
    }

    const visibilityPath = join(itemDir, "visibility.json");
    const mediaPath = cached.entry?.mediaFile ?? null;
    const previewPath = cached.entry?.previewFile ?? null;
    const checkScenePkgPath =
      cached.entry?.scenePkgPath ??
      (advancedEngineEnabled && cached.entry?.item.type === "scene"
        ? join(itemDir, "scene.pkg")
        : null);

    const [visSig, mediaSig, previewSig, pkgSig] = await Promise.all([
      statFileSignature(visibilityPath),
      statFileSignature(mediaPath),
      statFileSignature(previewPath),
      statFileSignature(checkScenePkgPath)
    ]);

    if (
      (visSig?.mtimeMs ?? null) !== key.visibilityJsonMtimeMs ||
      (visSig?.size ?? null) !== key.visibilityJsonSize ||
      (mediaSig?.mtimeMs ?? null) !== key.mediaMtimeMs ||
      (mediaSig?.size ?? null) !== key.mediaSize ||
      (previewSig?.mtimeMs ?? null) !== key.previewMtimeMs ||
      (previewSig?.size ?? null) !== key.previewSize ||
      (pkgSig?.mtimeMs ?? null) !== key.pkgMtimeMs ||
      (pkgSig?.size ?? null) !== key.pkgSize
    ) {
      return null;
    }

    return cached;
  }

  private async scanSingleWorkshopItem(
    workshopDir: string,
    realWorkshopDir: string | undefined,
    dirName: string,
    isSymbolicLink: boolean,
    advancedEngineEnabled: boolean,
    counters: { cacheHits: number; cacheMisses: number; steamScanned: number }
  ): Promise<IndexedWallpaperEntry | null> {
    const itemDir = join(workshopDir, dirName);
    const projectJsonPath = join(itemDir, "project.json");
    const projectStat = await statFileSignature(projectJsonPath);
    if (!projectStat) {
      return null;
    }
    counters.steamScanned += 1;

    // 1. Try incremental disk cache hit (0 project.json / header / scene.pkg reads!)
    const cachedHit = await this.verifySteamCacheHit(
      itemDir,
      projectStat,
      advancedEngineEnabled
    );
    if (cachedHit) {
      counters.cacheHits += 1;
      return cachedHit.hidden || !cachedHit.entry
        ? null
        : cloneIndexedEntry(cachedHit.entry);
    }

    counters.cacheMisses += 1;
    const mapKey = buildSteamCacheMapKey(itemDir, advancedEngineEnabled);

    let rawProjectText: string;
    try {
      rawProjectText = await NodeFSP.readFile(projectJsonPath, "utf8");
    } catch {
      return null;
    }

    const visibilityPath = join(itemDir, "visibility.json");
    const visSig = await statFileSignature(visibilityPath);
    if (visSig) {
      try {
        const visText = await NodeFSP.readFile(visibilityPath, "utf8");
        const vis = JSON.parse(sanitizeJsonText(visText)) as unknown;
        if (isPlainRecord(vis) && vis["hidden"] === true) {
          this.steamCache.set(mapKey, {
            key: {
              dirPath: resolve(itemDir),
              projectJsonMtimeMs: projectStat.mtimeMs,
              projectJsonSize: projectStat.size,
              visibilityJsonMtimeMs: visSig.mtimeMs,
              visibilityJsonSize: visSig.size,
              mediaMtimeMs: null,
              mediaSize: null,
              previewMtimeMs: null,
              previewSize: null,
              pkgMtimeMs: null,
              pkgSize: null,
              advancedEngineEnabled,
              schemaVersion: WALLPAPER_INDEX_CACHE_SCHEMA_VERSION
            },
            hidden: true,
            entry: null
          });
          this.dirty = true;
          return null;
        }
      } catch {
        // ignore missing or malformed visibility.json
      }
    }

    let project: unknown;
    try {
      project = JSON.parse(sanitizeJsonText(rawProjectText));
    } catch {
      return null;
    }
    if (!isPlainRecord(project)) {
      return null;
    }

    const rawId =
      typeof project["id"] === "string" || typeof project["id"] === "number"
        ? String(project["id"]).trim()
        : dirName;
    const id = rawId.length > 0 ? rawId : dirName;

    let realItemDir: string | undefined;
    if (!isSymbolicLink && realWorkshopDir !== undefined) {
      realItemDir = join(realWorkshopDir, dirName);
    } else {
      try {
        realItemDir = await NodeFSP.realpath(itemDir);
      } catch {
        realItemDir = undefined;
      }
    }

    const title =
      typeof project["title"] === "string" && project["title"].trim().length > 0
        ? project["title"].trim()
        : id;
    const rawFile =
      typeof project["file"] === "string" && project["file"].trim().length > 0
        ? project["file"].trim()
        : null;
    const rawPreview =
      typeof project["preview"] === "string" && project["preview"].trim().length > 0
        ? project["preview"].trim()
        : null;

    const [mediaFile, previewFile] = await Promise.all([
      rawFile ? safeResolveLocalPathAsync(itemDir, rawFile, realItemDir) : Promise.resolve(null),
      rawPreview
        ? safeResolveLocalPathAsync(itemDir, rawPreview, realItemDir)
        : Promise.resolve(null)
    ]);

    const [mediaSig, previewSig] = await Promise.all([
      statFileSignature(mediaFile),
      statFileSignature(previewFile)
    ]);

    const resolvedMedia = mediaFile && mediaSig ? mediaFile : null;
    const resolvedPreview = previewFile && previewSig ? previewFile : null;

    const type = normalizeWallpaperType(project["type"], rawFile);
    const contentRating = normalizeContentRating(project["contentrating"]);
    const { props, schemeColor } = parseSteamUserProperties(project["general"]);
    const tags = Array.isArray(project["tags"])
      ? project["tags"].filter((t): t is string => typeof t === "string")
      : [];

    let dimensions: { width: number; height: number } | null = null;
    let scenePkgPath: string | null = null;
    let pkgSig: FileStatSignature | null = null;
    let sceneManifest: SteamScenePackageManifest | null = null;

    if (type === "video" && resolvedMedia) {
      dimensions = await readVideoDimensionsAsync(resolvedMedia);
    } else if (type === "image" && resolvedMedia) {
      dimensions = await readImageDimensionsAsync(resolvedMedia);
    } else if (type === "scene") {
      // When advancedEngineEnabled is false, SKIP inspectSteamScenePackageAsync completely
      // so catalog scans incur ~0 I/O while keeping Scene items visible.
      if (advancedEngineEnabled) {
        const candidatePkg = await safeResolveLocalPathAsync(
          itemDir,
          "scene.pkg",
          realItemDir
        );
        const candidatePkgSig = await statFileSignature(candidatePkg);
        if (candidatePkg && candidatePkgSig) {
          scenePkgPath = candidatePkg;
          pkgSig = candidatePkgSig;
          sceneManifest = await inspectSteamScenePackageAsync(candidatePkg);
          if (sceneManifest && sceneManifest.layers.length > 0) {
            dimensions = {
              width: sceneManifest.width,
              height: sceneManifest.height
            };
          }
        }
      }
    }
    if (!dimensions && resolvedPreview) {
      dimensions = await readImageDimensionsAsync(resolvedPreview);
    }

    const statSig =
      (resolvedMedia ? mediaSig : null) ??
      (scenePkgPath ? pkgSig : null) ??
      (resolvedPreview ? previewSig : null);
    const fileSize = statSig?.size;
    const mtimeMs = statSig?.mtimeMs;

    const encodedId = encodeURIComponent(id);
    const previewUrl = resolvedPreview ? `/v1/wallpapers/preview/${encodedId}` : null;

    let mediaUrl: string | null = null;
    let webEntryUrl: string | null = null;
    let webEntryRelPath: string | null = null;
    const sceneLiveSupported =
      advancedEngineEnabled &&
      type === "scene" &&
      sceneManifest !== null &&
      sceneManifest.layers.length > 0;

    if (type === "web" && rawFile && resolvedMedia) {
      const rel = relative(itemDir, resolvedMedia).replace(/\\/g, "/");
      webEntryRelPath = rel;
      webEntryUrl = `/v1/wallpapers/web/${encodedId}/${encodeWebPathSegments(rel)}`;
      mediaUrl = webEntryUrl;
    } else if (sceneLiveSupported) {
      const sceneUrl = `/v1/wallpapers/scene/${encodedId}/index.html`;
      webEntryUrl = sceneUrl;
      mediaUrl = sceneUrl;
    } else if ((type === "video" || type === "image") && resolvedMedia) {
      mediaUrl = `/v1/wallpapers/media/${encodedId}`;
    } else if (resolvedPreview) {
      mediaUrl = previewUrl;
    }

    const item: WallpaperInventoryItem = {
      id,
      title,
      type,
      source: "steam",
      previewUrl,
      mediaUrl,
      ...(webEntryUrl !== null ? { webEntryUrl } : {}),
      filePath: resolvedMedia ?? scenePkgPath ?? resolvedPreview,
      dirPath: itemDir,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      orientation: orientationFromDimensions(
        dimensions?.width ?? null,
        dimensions?.height ?? null
      ),
      contentRating,
      ...(props.length > 0 ? { userProperties: props } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(schemeColor !== null ? { schemeColor } : {}),
      sceneLiveSupported,
      webLiveSupported: type === "web" && resolvedMedia !== null,
      ...(fileSize !== undefined ? { fileSize } : {}),
      ...(mtimeMs !== undefined ? { mtimeMs } : {})
    };

    const indexed: IndexedWallpaperEntry = {
      item,
      allowedRoot: itemDir,
      mediaFile: resolvedMedia,
      previewFile: resolvedPreview,
      webRootDir: type === "web" ? itemDir : null,
      webEntryRelPath,
      scenePkgPath,
      sceneManifest
    };

    this.steamCache.set(mapKey, {
      key: {
        dirPath: resolve(itemDir),
        projectJsonMtimeMs: projectStat.mtimeMs,
        projectJsonSize: projectStat.size,
        visibilityJsonMtimeMs: visSig?.mtimeMs ?? null,
        visibilityJsonSize: visSig?.size ?? null,
        mediaMtimeMs: mediaSig?.mtimeMs ?? null,
        mediaSize: mediaSig?.size ?? null,
        previewMtimeMs: previewSig?.mtimeMs ?? null,
        previewSize: previewSig?.size ?? null,
        pkgMtimeMs: pkgSig?.mtimeMs ?? null,
        pkgSize: pkgSig?.size ?? null,
        advancedEngineEnabled,
        schemaVersion: WALLPAPER_INDEX_CACHE_SCHEMA_VERSION
      },
      hidden: false,
      entry: cloneIndexedEntry(indexed)
    });
    this.dirty = true;

    return indexed;
  }

  async scanWorkshopDirectory(
    workshopDir: string,
    out: WallpaperInventoryItem[],
    itemsById: Map<string, IndexedWallpaperEntry>,
    advancedEngineEnabled: boolean,
    counters: { cacheHits: number; cacheMisses: number; steamScanned: number }
  ): Promise<void> {
    let entries;
    try {
      entries = await NodeFSP.readdir(workshopDir, { withFileTypes: true });
    } catch {
      return;
    }

    const dirEntries = entries
      .filter((dirent) => dirent.isDirectory())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    if (dirEntries.length === 0) {
      return;
    }

    let realWorkshopDir: string | undefined;
    try {
      realWorkshopDir = await NodeFSP.realpath(workshopDir);
    } catch {
      realWorkshopDir = undefined;
    }

    const scanned = await mapWithConcurrency(
      dirEntries,
      this.concurrency,
      (dirent) =>
        this.scanSingleWorkshopItem(
          workshopDir,
          realWorkshopDir,
          dirent.name,
          dirent.isSymbolicLink(),
          advancedEngineEnabled,
          counters
        )
    );

    // Deterministic insertion order guaranteed by sorted `dirEntries` + index-preserving pool
    for (const indexed of scanned) {
      if (!indexed || itemsById.has(indexed.item.id)) {
        continue;
      }
      out.push(indexed.item);
      itemsById.set(indexed.item.id, indexed);
    }
  }

  private getCustomCacheHit(
    fullPath: string,
    mtimeMs: number | undefined,
    fileSize: number | undefined
  ): PersistedCustomCacheRecord | null {
    if (mtimeMs === undefined || fileSize === undefined) {
      return null;
    }
    const key = normalizeCachePathKey(fullPath);
    const cached = this.customCache.get(key);
    if (
      cached &&
      cached.key.schemaVersion === WALLPAPER_INDEX_CACHE_SCHEMA_VERSION &&
      cached.key.mediaMtimeMs === mtimeMs &&
      cached.key.mediaSize === fileSize
    ) {
      return cached;
    }
    return null;
  }

  private upsertCustomCacheRecord(
    fullPath: string,
    mtimeMs: number | undefined,
    fileSize: number | undefined,
    width: number | null,
    height: number | null,
    sha256: string | null
  ): void {
    if (mtimeMs === undefined || fileSize === undefined) {
      return;
    }
    const mapKey = normalizeCachePathKey(fullPath);
    const prev = this.customCache.get(mapKey);
    const mergedSha =
      sha256 ??
      (prev &&
      prev.key.mediaMtimeMs === mtimeMs &&
      prev.key.mediaSize === fileSize
        ? prev.sha256
        : null);
    this.customCache.set(mapKey, {
      key: {
        dirPath: resolve(fullPath),
        mediaMtimeMs: mtimeMs,
        mediaSize: fileSize,
        schemaVersion: WALLPAPER_INDEX_CACHE_SCHEMA_VERSION
      },
      width,
      height,
      sha256: mergedSha
    });
    this.dirty = true;
  }

  async getOrComputeFileSha256Async(
    fullPath: string,
    mtimeMs?: number,
    fileSize?: number
  ): Promise<string> {
    let resolvedMtime = mtimeMs;
    let resolvedSize = fileSize;
    if (resolvedMtime === undefined || resolvedSize === undefined) {
      const sig = await statFileSignature(fullPath);
      resolvedMtime = sig?.mtimeMs;
      resolvedSize = sig?.size;
    }
    const cached = this.getCustomCacheHit(fullPath, resolvedMtime, resolvedSize);
    if (cached && cached.sha256) {
      return cached.sha256;
    }
    const sha256 = await computeFileSha256Async(fullPath);
    if (cached) {
      cached.sha256 = sha256;
      this.dirty = true;
    } else if (resolvedMtime !== undefined && resolvedSize !== undefined) {
      // Preserve dims if unknown until indexed
      const existing = this.customCache.get(normalizeCachePathKey(fullPath));
      if (
        existing &&
        existing.key.mediaMtimeMs === resolvedMtime &&
        existing.key.mediaSize === resolvedSize
      ) {
        existing.sha256 = sha256;
        this.dirty = true;
      }
    }
    return sha256;
  }

  async findExistingDuplicateByHashAsync(
    dir: string,
    sizeBytes: number,
    sha256: string
  ): Promise<string | null> {
    await this.ensureLoaded();
    if (!(await pathExistsAsync(dir))) {
      return null;
    }

    let realRootDir: string | undefined;
    try {
      realRootDir = await NodeFSP.realpath(dir);
    } catch {
      realRootDir = undefined;
    }

    const rawCandidates: string[] = [];
    const stack: string[] = [dir];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = await NodeFSP.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dirent of entries) {
        if (dirent.name.startsWith(".")) {
          continue;
        }
        const fullPath = join(current, dirent.name);
        if (dirent.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (!dirent.isFile()) {
          continue;
        }
        const ext = extname(dirent.name).toLowerCase();
        if (!ALLOWED_IMPORT_EXTENSIONS.has(ext)) {
          continue;
        }
        rawCandidates.push(fullPath);
      }
    }

    const checked = await mapWithConcurrency(
      rawCandidates,
      this.concurrency,
      async (fullPath): Promise<{ fullPath: string; mtimeMs: number; size: number } | null> => {
        if (!(await isPathStrictlyInsideDirAsync(fullPath, dir, realRootDir))) {
          return null;
        }
        const sig = await statFileSignature(fullPath);
        if (!sig || sig.size !== sizeBytes) {
          return null;
        }
        return { fullPath, mtimeMs: sig.mtimeMs, size: sig.size };
      }
    );

    const sizeMatches = checked
      .filter((x): x is { fullPath: string; mtimeMs: number; size: number } => x !== null)
      .sort((a, b) => compareCanonicalFilePath(a.fullPath, b.fullPath));

    for (const candidate of sizeMatches) {
      try {
        const candidateSha = await this.getOrComputeFileSha256Async(
          candidate.fullPath,
          candidate.mtimeMs,
          candidate.size
        );
        if (candidateSha === sha256) {
          return candidate.fullPath;
        }
      } catch {
        // ignore unreadable candidate
      }
    }
    return null;
  }

  async scanCustomDirectory(
    rootDir: string,
    out: WallpaperInventoryItem[],
    itemsById: Map<string, IndexedWallpaperEntry>,
    seenBySize: Map<number, Array<{ filePath: string; mtimeMs: number | undefined; sha256: string | null }>>,
    counters: { cacheHits: number; cacheMisses: number; customScanned: number }
  ): Promise<void> {
    interface RawFileEntry {
      fullPath: string;
      fileName: string;
      ext: string;
    }

    interface CustomCandidate extends RawFileEntry {
      fileSize: number | undefined;
      mtimeMs: number | undefined;
    }

    let realRootDir: string | undefined;
    try {
      realRootDir = await NodeFSP.realpath(rootDir);
    } catch {
      realRootDir = undefined;
    }

    const discoveredFiles: RawFileEntry[] = [];
    const stack: string[] = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = await NodeFSP.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const dirent of entries) {
        if (dirent.name.startsWith(".")) {
          continue;
        }
        const fullPath = join(current, dirent.name);
        if (dirent.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (!dirent.isFile()) {
          continue;
        }
        const ext = extname(dirent.name).toLowerCase();
        if (!ALLOWED_IMPORT_EXTENSIONS.has(ext)) {
          continue;
        }
        discoveredFiles.push({ fullPath, fileName: dirent.name, ext });
      }
    }

    const statChecked = await mapWithConcurrency(
      discoveredFiles,
      this.concurrency,
      async (entry): Promise<CustomCandidate | null> => {
        if (!(await isPathStrictlyInsideDirAsync(entry.fullPath, rootDir, realRootDir))) {
          return null;
        }
        const sig = await statFileSignature(entry.fullPath);
        return {
          ...entry,
          fileSize: sig?.size,
          mtimeMs: sig?.mtimeMs
        };
      }
    );

    const candidates = statChecked
      .filter((c): c is CustomCandidate => c !== null)
      .sort((a, b) => compareCanonicalFilePath(a.fullPath, b.fullPath));

    // Step 1: Deterministic byte-identical dedup (sequential over size collisions only)
    const uniqueCandidates: Array<{ candidate: CustomCandidate; sha256: string | null }> = [];
    for (const candidate of candidates) {
      const { fullPath, fileSize, mtimeMs } = candidate;
      let knownSha: string | null = null;

      if (fileSize !== undefined) {
        const bucket = seenBySize.get(fileSize);
        if (!bucket) {
          seenBySize.set(fileSize, [{ filePath: fullPath, mtimeMs, sha256: null }]);
        } else {
          let candidateSha: string | null = null;
          try {
            candidateSha = await this.getOrComputeFileSha256Async(fullPath, mtimeMs, fileSize);
          } catch {
            candidateSha = null;
          }
          if (candidateSha !== null) {
            let isDuplicate = false;
            for (const existing of bucket) {
              if (existing.sha256 === null) {
                try {
                  existing.sha256 = await this.getOrComputeFileSha256Async(
                    existing.filePath,
                    existing.mtimeMs,
                    fileSize
                  );
                } catch {
                  existing.sha256 = "";
                }
              }
              if (existing.sha256 === candidateSha) {
                isDuplicate = true;
                break;
              }
            }
            if (isDuplicate) {
              continue;
            }
            knownSha = candidateSha;
            bucket.push({ filePath: fullPath, mtimeMs, sha256: candidateSha });
          }
        }
      }

      uniqueCandidates.push({ candidate, sha256: knownSha });
    }

    // Step 2: Resolve dimensions concurrently with bounded pool while preserving sorted order
    const indexedEntries = await mapWithConcurrency(
      uniqueCandidates,
      this.concurrency,
      async ({ candidate, sha256 }): Promise<IndexedWallpaperEntry> => {
        counters.customScanned += 1;
        return this.buildCustomIndexedEntry(
          candidate.fullPath,
          rootDir,
          candidate.fileName,
          candidate.ext,
          candidate.fileSize,
          candidate.mtimeMs,
          sha256,
          counters
        );
      }
    );

    for (const indexed of indexedEntries) {
      if (itemsById.has(indexed.item.id)) {
        continue;
      }
      out.push(indexed.item);
      itemsById.set(indexed.item.id, indexed);
    }
  }

  /**
   * O(1) incremental indexer for a single imported custom wallpaper file.
   * Writes metadata into the persistent cache without rescanning Steam 431960 or other dirs.
   */
  async indexSingleCustomFile(
    filePath: string,
    allowedRoot: string,
    hints?: { sha256?: string | null; fileSize?: number; mtimeMs?: number; title?: string }
  ): Promise<IndexedWallpaperEntry> {
    await this.ensureLoaded();
    const resolvedPath = resolve(filePath);
    const fileName = basename(resolvedPath);
    const ext = extname(fileName).toLowerCase();
    let fileSize = hints?.fileSize;
    let mtimeMs = hints?.mtimeMs;
    if (fileSize === undefined || mtimeMs === undefined) {
      const sig = await statFileSignature(resolvedPath);
      fileSize = sig?.size;
      mtimeMs = sig?.mtimeMs;
    }

    const counters = { cacheHits: 0, cacheMisses: 0 };
    const indexed = await this.buildCustomIndexedEntry(
      resolvedPath,
      resolve(allowedRoot),
      fileName,
      ext,
      fileSize,
      mtimeMs,
      hints?.sha256 ?? null,
      counters
    );
    if (typeof hints?.title === "string" && hints.title.trim().length > 0) {
      indexed.item.title = hints.title.trim();
    }
    await this.flushToDisk();
    return indexed;
  }

  private async buildCustomIndexedEntry(
    fullPath: string,
    allowedRoot: string,
    fileName: string,
    ext: string,
    fileSize: number | undefined,
    mtimeMs: number | undefined,
    sha256: string | null,
    counters: { cacheHits: number; cacheMisses: number }
  ): Promise<IndexedWallpaperEntry> {
    const isVideo = ALLOWED_VIDEO_EXTENSIONS.has(ext);
    const type: WallpaperMediaType = isVideo ? "video" : "image";
    const id = buildCustomWallpaperId(fullPath, fileName, ext);

    let width: number | null = null;
    let height: number | null = null;

    const cached = this.getCustomCacheHit(fullPath, mtimeMs, fileSize);
    if (cached) {
      counters.cacheHits += 1;
      width = cached.width;
      height = cached.height;
      if (sha256 && cached.sha256 !== sha256) {
        cached.sha256 = sha256;
        this.dirty = true;
      }
    } else {
      counters.cacheMisses += 1;
      const dims = isVideo
        ? await readVideoDimensionsAsync(fullPath)
        : await readImageDimensionsAsync(fullPath);
      width = dims?.width ?? null;
      height = dims?.height ?? null;
      this.upsertCustomCacheRecord(fullPath, mtimeMs, fileSize, width, height, sha256);
    }

    const encodedId = encodeURIComponent(id);
    const mediaUrl = `/v1/wallpapers/media/${encodedId}`;
    const previewUrl = isVideo ? null : `/v1/wallpapers/preview/${encodedId}`;

    const item: WallpaperInventoryItem = {
      id,
      title: basename(fileName, ext),
      type,
      source: "custom",
      previewUrl,
      mediaUrl,
      filePath: fullPath,
      dirPath: dirname(fullPath),
      width,
      height,
      orientation: orientationFromDimensions(width, height),
      contentRating: "everyone",
      sceneLiveSupported: false,
      webLiveSupported: false,
      ...(fileSize !== undefined ? { fileSize } : {}),
      ...(mtimeMs !== undefined ? { mtimeMs } : {})
    };

    return {
      item,
      allowedRoot,
      mediaFile: fullPath,
      previewFile: isVideo ? null : fullPath,
      webRootDir: null,
      webEntryRelPath: null,
      scenePkgPath: null,
      sceneManifest: null
    };
  }
}
