import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  getMimeType as getMimeTypeForFile,
  hasRawTraversal,
  isPathStrictlyInsideDir,
  isPathStrictlyInsideDirAsync,
  orientationFromDimensions as classifyOrientation,
  parseByteRangeHeader,
  parseLibraryFoldersVdf as parseLibraryFoldersVdfBase,
  pathExistsAsync,
  readImageDimensionsAsync,
  readImageDimensionsSync as readImageDimensions,
  readVideoDimensionsAsync,
  readVideoDimensionsSync as readVideoDimensions,
  resolveWebAssetPathAsync,
  safeResolveInsideDir,
  safeResolveLocalPath,
  WALLPAPER_ENGINE_APP_ID
} from "@prismux/wallpaper/node";
import { buildValidatedCorsHeaders } from "../server/CorsOrigin.js";
import {
  inspectSteamScenePackageAsync,
  renderSteamScenePlayerHtml
} from "./SteamScenePackage.js";
import {
  computeBufferSha256,
  computeFileSha256,
  computeFileSha256Async,
  findExistingDuplicateByHash,
  WallpaperCatalogIndex
} from "./WallpaperCatalogIndex.js";
import {
  ALLOWED_IMPORT_EXTENSIONS,
  BUILTIN_WEBWALLGL_WALLPAPERS,
  DEFAULT_CHUNK_BYTES,
  MAX_IMPORT_DECODED_BYTES,
  MAX_IMPORT_SOURCE_FILE_BYTES,
  WallpaperServiceError,
  type BuiltinScenePresetId,
  type IndexedWallpaperEntry,
  type WallpaperCatalogScanStats,
  type WallpaperContentRating,
  type WallpaperImportRequest,
  type WallpaperInventoryItem,
  type WallpaperInventorySnapshot,
  type WallpaperMediaType,
  type WallpaperOrientation,
  type WallpaperRescanRequest,
  type WallpaperServiceOptions,
  type WallpaperSource,
  type WallpaperUserProperty,
  type WallpaperUserPropertyOption
} from "./WallpaperTypes.js";
import { injectWebBridgeIntoHtml, type WebBridgeDefaultProps } from "./WallpaperWebBridge.js";

const { execFile } = NodeChildProcess;
const { randomUUID } = NodeCrypto;
const { createReadStream, mkdirSync } = NodeFS;
type IncomingMessage = NodeHttp.IncomingMessage;
type ServerResponse = NodeHttp.ServerResponse;
const { basename, dirname, extname, join, resolve } = NodePath;
const { promisify } = NodeUtil;
// oxlint-disable-next-line prismux/no-global-process-runtime -- @prismux/daemon is a standalone Node service outside the Effect HostProcess runtime
const HOST_PLATFORM = NodeOS.platform();
const IS_WINDOWS = HOST_PLATFORM === "win32";

const execFileAsync = promisify(execFile);

const REAL_ROOT_CACHE_TTL_MS = 30_000;
const REAL_ROOT_CACHE_MAX = 1_024;

export {
  WALLPAPER_ENGINE_APP_ID,
  MAX_IMPORT_DECODED_BYTES,
  MAX_IMPORT_SOURCE_FILE_BYTES,
  DEFAULT_CHUNK_BYTES,
  BUILTIN_WEBWALLGL_WALLPAPERS,
  WallpaperServiceError,
  getMimeTypeForFile,
  hasRawTraversal,
  isPathStrictlyInsideDir,
  isPathStrictlyInsideDirAsync,
  safeResolveLocalPath,
  safeResolveInsideDir,
  parseByteRangeHeader,
  readImageDimensionsAsync,
  readImageDimensions,
  readVideoDimensionsAsync,
  readVideoDimensions,
  classifyOrientation,
  computeBufferSha256,
  computeFileSha256Async,
  computeFileSha256,
  findExistingDuplicateByHash
};

export type {
  WallpaperMediaType,
  WallpaperSource,
  WallpaperOrientation,
  WallpaperContentRating,
  BuiltinScenePresetId,
  WallpaperUserPropertyOption,
  WallpaperUserProperty,
  WallpaperInventoryItem,
  WallpaperInventorySnapshot,
  WallpaperRescanRequest,
  WallpaperImportRequest,
  WallpaperServiceOptions,
  WallpaperCatalogScanStats
};

export function parseLibraryFoldersVdf(vdfText: string): string[] {
  return parseLibraryFoldersVdfBase(vdfText, {
    filterAppId: WALLPAPER_ENGINE_APP_ID,
    includeAllLibraries: true,
    resolvePaths: true
  });
}

function sameFsPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  const ra = resolve(a);
  const rb = resolve(b);
  return IS_WINDOWS ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function sanitizeImportFileName(rawName: string): string {
  const base = basename(rawName.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  const collapsed = base.replace(/\s+/g, "-").replace(/\.+/g, ".");
  return collapsed.length > 0 ? collapsed : `wallpaper-${Date.now()}`;
}

async function ensureUniqueDestPathAsync(
  targetDir: string,
  preferredName: string
): Promise<string> {
  const ext = extname(preferredName);
  const stem = ext.length > 0 ? preferredName.slice(0, -ext.length) : preferredName;
  const safeStem = stem.length > 0 ? stem : "wallpaper";

  let candidate = join(targetDir, `${safeStem}${ext}`);
  if (!(await pathExistsAsync(candidate))) {
    return candidate;
  }

  for (let i = 1; i <= 9999; i += 1) {
    candidate = join(targetDir, `${safeStem}-${i}${ext}`);
    if (!(await pathExistsAsync(candidate))) {
      return candidate;
    }
  }
  return join(targetDir, `${safeStem}-${randomUUID()}${ext}`);
}

async function queryWindowsRegistryValue(
  keyPath: string,
  valueName: string
): Promise<string | null> {
  if (HOST_PLATFORM !== "win32") {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      "reg.exe",
      ["query", keyPath, "/v", valueName],
      { timeout: 2_000, windowsHide: true }
    );
    const regex = new RegExp(
      `^\\s*${valueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+REG_\\w+\\s+(.+)$`,
      "im"
    );
    const match = regex.exec(stdout);
    if (!match || !match[1]) {
      return null;
    }
    return match[1].trim();
  } catch {
    return null;
  }
}

export async function discoverDefaultSteamRoots(): Promise<string[]> {
  const rawCandidates: Array<string | null | undefined> = [];

  if (HOST_PLATFORM === "win32") {
    const [hkcuSteam, hklmSteam] = await Promise.all([
      queryWindowsRegistryValue("HKCU\\SOFTWARE\\Valve\\Steam", "SteamPath"),
      queryWindowsRegistryValue(
        "HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam",
        "InstallPath"
      )
    ]);
    rawCandidates.push(
      hkcuSteam,
      hklmSteam,
      "C:\\Program Files (x86)\\Steam",
      "C:\\Program Files\\Steam",
      "D:\\Steam",
      "D:\\SteamLibrary",
      "E:\\Steam",
      "E:\\SteamLibrary"
    );
  } else if (HOST_PLATFORM === "darwin") {
    const home = process.env.HOME;
    if (home) {
      rawCandidates.push(join(home, "Library", "Application Support", "Steam"));
    }
  } else {
    const home = process.env.HOME;
    if (home) {
      rawCandidates.push(
        join(home, ".local", "share", "Steam"),
        join(home, ".steam", "steam")
      );
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const dirPath of rawCandidates) {
    if (!dirPath || dirPath.trim().length === 0) {
      continue;
    }
    const resolved = resolve(dirPath.trim());
    const key = IS_WINDOWS ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(resolved);
    }
  }

  const existence = await Promise.all(deduped.map((dir) => pathExistsAsync(dir)));
  return deduped.filter((_, idx) => existence[idx] === true);
}

/**
 * Discovers, indexes, imports, and streams Steam 431960 and local custom
 * wallpapers with persistent incremental metadata caching, bounded concurrent
 * scanning, O(1) async import, RFC 9110 Range (`206 Partial Content`)
 * streaming, and fail-closed async path-traversal protection.
 */
export class WallpaperMediaService {
  readonly customWallpaperDir: string;
  private customDirs: string[];
  private steamRootOverride: string;
  private advancedEngineEnabled: boolean;
  private readonly steamRootsDiscoverer: () => Promise<string[]>;
  private readonly catalogIndex: WallpaperCatalogIndex;
  private itemsById = new Map<string, IndexedWallpaperEntry>();
  private lastInventory: WallpaperInventorySnapshot | null = null;
  private inFlightRescan: Promise<WallpaperInventorySnapshot> | null = null;
  private queuedRescan: Promise<WallpaperInventorySnapshot> | null = null;
  private queuedRescanRequested = false;
  private pendingImportsDuringScan = new Map<string, IndexedWallpaperEntry>();
  private realRootCache = new Map<string, { realRoot: string; cachedAt: number }>();
  private rescanCount = 0;

  constructor(options: WallpaperServiceOptions) {
    this.customWallpaperDir = resolve(options.dataDir, "wallpapers");
    mkdirSync(this.customWallpaperDir, { recursive: true });
    this.customDirs = (options.customDirs ?? [])
      .map((dir) => dir.trim())
      .filter((dir) => dir.length > 0)
      .map((dir) => resolve(dir));
    this.steamRootOverride = (options.steamRootOverride ?? "").trim();
    this.advancedEngineEnabled = options.advancedEngineEnabled === true;
    this.steamRootsDiscoverer =
      options.steamRootsDiscoverer ?? discoverDefaultSteamRoots;
    this.catalogIndex = new WallpaperCatalogIndex(options.dataDir);
  }

  isAdvancedEngineEnabled(): boolean {
    return this.advancedEngineEnabled;
  }

  setAdvancedEngineEnabled(enabled: boolean): void {
    this.advancedEngineEnabled = Boolean(enabled);
  }

  getRescanCount(): number {
    return this.rescanCount;
  }

  getCacheFilePath(): string {
    return this.catalogIndex.cacheFilePath;
  }

  getLastScanStats(): WallpaperCatalogScanStats {
    return this.catalogIndex.getLastScanStats();
  }

  async getInventory(options?: {
    advancedEngineEnabled?: boolean;
    customDirs?: string[];
    steamRootOverride?: string;
  }): Promise<WallpaperInventorySnapshot> {
    const rescanPatch: WallpaperRescanRequest = {};
    let configDiffers = false;

    if (
      options?.advancedEngineEnabled !== undefined &&
      options.advancedEngineEnabled !== this.advancedEngineEnabled
    ) {
      rescanPatch.advancedEngineEnabled = options.advancedEngineEnabled;
      configDiffers = true;
    }
    if (options?.steamRootOverride !== undefined) {
      const nextOverride = options.steamRootOverride.trim();
      if (nextOverride !== this.steamRootOverride) {
        rescanPatch.steamRootOverride = nextOverride;
        configDiffers = true;
      }
    }
    if (options?.customDirs !== undefined) {
      const nextCustomDirs = this.normalizeCustomDirs(options.customDirs);
      if (!this.sameStringList(nextCustomDirs, this.customDirs)) {
        rescanPatch.customDirs = nextCustomDirs;
        configDiffers = true;
      }
    }

    if (configDiffers) {
      return this.rescan(rescanPatch);
    }
    if (this.lastInventory !== null) {
      return this.lastInventory;
    }
    return this.rescan();
  }

  async rescan(request?: WallpaperRescanRequest): Promise<WallpaperInventorySnapshot> {
    let configChanged = false;
    if (request?.customDirs !== undefined) {
      const nextCustomDirs = this.normalizeCustomDirs(request.customDirs);
      if (!this.sameStringList(nextCustomDirs, this.customDirs)) {
        this.customDirs = nextCustomDirs;
        configChanged = true;
      }
    }
    if (request?.steamRootOverride !== undefined) {
      const nextOverride = request.steamRootOverride.trim();
      if (nextOverride !== this.steamRootOverride) {
        this.steamRootOverride = nextOverride;
        configChanged = true;
      }
    }
    if (request?.advancedEngineEnabled !== undefined) {
      const nextEnabled = Boolean(request.advancedEngineEnabled);
      if (nextEnabled !== this.advancedEngineEnabled) {
        this.advancedEngineEnabled = nextEnabled;
        configChanged = true;
      }
    }

    // Single-flight + coalescing lock: concurrent identical rescans share one in-flight promise,
    // while config changes during an active scan coalesce into at most one follow-up scan.
    if (this.inFlightRescan !== null) {
      if (!configChanged && !this.queuedRescanRequested) {
        return this.inFlightRescan;
      }
      this.queuedRescanRequested = true;
      if (this.queuedRescan === null) {
        const waitForCurrent = this.inFlightRescan;
        this.queuedRescan = waitForCurrent
          .catch(() => undefined)
          .then(() => {
            this.queuedRescan = null;
            this.queuedRescanRequested = false;
            return this.startSingleFlightRescan();
          });
      }
      return this.queuedRescan;
    }

    return this.startSingleFlightRescan();
  }

  private normalizeCustomDirs(dirs: readonly string[]): string[] {
    return [
      ...new Set(
        dirs
          .map((d) => d.trim())
          .filter((d) => d.length > 0)
          .map((d) => resolve(d))
      )
    ];
  }

  private sameStringList(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  }

  private startSingleFlightRescan(): Promise<WallpaperInventorySnapshot> {
    const run = this.performRescan().finally(() => {
      if (this.inFlightRescan === run) {
        this.inFlightRescan = null;
      }
    });
    this.inFlightRescan = run;
    return run;
  }

  private async performRescan(): Promise<WallpaperInventorySnapshot> {
    this.rescanCount += 1;
    this.realRootCache.clear();
    const scanCustomDirs = [...this.customDirs];
    const scanSteamRootOverride = this.steamRootOverride;
    const scanAdvancedEngineEnabled = this.advancedEngineEnabled;

    await Promise.all([
      NodeFSP.mkdir(this.customWallpaperDir, { recursive: true }),
      this.catalogIndex.ensureLoaded()
    ]);

    const cycle = this.catalogIndex.beginScanCycle();
    const steamRoots = await this.resolveAllSteamLibraryRoots(scanSteamRootOverride);
    const workshopDirs = await this.resolveWorkshopDirs(steamRoots);

    const nextItemsById = new Map<string, IndexedWallpaperEntry>();
    const collected: WallpaperInventoryItem[] = [];

    // 1. Steam Workshop 431960 items (concurrent pool + incremental mtime/size disk cache + async scene.pkg)
    for (const workshopDir of workshopDirs) {
      await this.catalogIndex.scanWorkshopDirectory(
        workshopDir,
        collected,
        nextItemsById,
        scanAdvancedEngineEnabled,
        cycle.counters
      );
    }

    // 2. Local managed custom wallpaper dir + extra user-configured customDirs (deduplicated by size + SHA-256)
    const seenCustomBySize = new Map<
      number,
      Array<{ filePath: string; mtimeMs: number | undefined; sha256: string | null }>
    >();
    const localScanDirs = [
      this.customWallpaperDir,
      ...scanCustomDirs.filter((d) => d !== this.customWallpaperDir)
    ];
    for (const dir of localScanDirs) {
      if (await pathExistsAsync(dir)) {
        await this.catalogIndex.scanCustomDirectory(
          dir,
          collected,
          nextItemsById,
          seenCustomBySize,
          cycle.counters
        );
      }
    }

    // Preserve any files incrementally imported while this rescan was in flight
    if (this.pendingImportsDuringScan.size > 0) {
      for (const [id, entry] of this.pendingImportsDuringScan.entries()) {
        if (!nextItemsById.has(id)) {
          nextItemsById.set(id, entry);
          collected.push(entry.item);
        }
      }
      this.pendingImportsDuringScan.clear();
    }

    // Atomic index swap so concurrent preview/media requests never observe an emptied map mid-scan
    this.itemsById = nextItemsById;

    this.catalogIndex.finishScanCycle(cycle);
    await this.catalogIndex.flushToDisk();

    const snapshot: WallpaperInventorySnapshot = {
      schemaVersion: 1,
      scannedAt: Date.now(),
      customWallpaperDir: this.customWallpaperDir,
      customDirs: scanCustomDirs,
      steamRootOverride: scanSteamRootOverride,
      steamRoots,
      workshopDirs,
      items: collected,
      totalCount: collected.length
    };
    this.lastInventory = snapshot;
    return snapshot;
  }

  /**
   * Imports a single local image/video wallpaper asynchronously (non-blocking SHA-256,
   * async dedup, atomic write/copy) and indexes it incrementally in O(1) without
   * triggering a full Steam 431960 rescan.
   */
  async importWallpaper(request: WallpaperImportRequest): Promise<{
    item: WallpaperInventoryItem;
    inventory: WallpaperInventorySnapshot;
  }> {
    await NodeFSP.mkdir(this.customWallpaperDir, { recursive: true });

    let destPath: string;
    let contentSha256: string;
    let contentSize: number;

    if (typeof request.sourcePath === "string" && request.sourcePath.trim().length > 0) {
      const resolvedSrc = resolve(request.sourcePath.trim());
      let st;
      try {
        st = await NodeFSP.stat(resolvedSrc);
      } catch {
        throw new WallpaperServiceError(
          404,
          "SOURCE_NOT_FOUND",
          `Source wallpaper file not found: "${resolvedSrc}".`
        );
      }
      if (!st.isFile()) {
        throw new WallpaperServiceError(
          400,
          "INVALID_SOURCE",
          "sourcePath must refer to a regular file."
        );
      }
      if (st.size <= 0 || st.size > MAX_IMPORT_SOURCE_FILE_BYTES) {
        throw new WallpaperServiceError(
          400,
          "INVALID_FILE_SIZE",
          `Imported wallpaper size must be between 1 byte and ${MAX_IMPORT_SOURCE_FILE_BYTES} bytes.`
        );
      }
      const ext = extname(resolvedSrc).toLowerCase();
      if (!ALLOWED_IMPORT_EXTENSIONS.has(ext)) {
        throw new WallpaperServiceError(
          400,
          "UNSUPPORTED_EXTENSION",
          `Unsupported wallpaper file extension "${ext}".`
        );
      }

      contentSize = st.size;
      contentSha256 = await computeFileSha256Async(resolvedSrc);
      const existingDup = await this.catalogIndex.findExistingDuplicateByHashAsync(
        this.customWallpaperDir,
        st.size,
        contentSha256
      );
      if (existingDup !== null) {
        destPath = existingDup;
      } else {
        const preferredName =
          typeof request.fileName === "string" && request.fileName.trim().length > 0
            ? sanitizeImportFileName(request.fileName)
            : sanitizeImportFileName(basename(resolvedSrc));
        const finalName =
          extname(preferredName).toLowerCase() === ext
            ? preferredName
            : `${preferredName}${ext}`;
        destPath = await ensureUniqueDestPathAsync(this.customWallpaperDir, finalName);
        await this.atomicCopyFileAsync(resolvedSrc, destPath);
      }
    } else if (
      typeof request.fileName === "string" &&
      request.fileName.trim().length > 0 &&
      typeof request.base64 === "string" &&
      request.base64.trim().length > 0
    ) {
      const safeName = sanitizeImportFileName(request.fileName);
      const ext = extname(safeName).toLowerCase();
      if (!ALLOWED_IMPORT_EXTENSIONS.has(ext)) {
        throw new WallpaperServiceError(
          400,
          "UNSUPPORTED_EXTENSION",
          `Unsupported wallpaper file extension "${ext}".`
        );
      }
      const cleanBase64 = request.base64
        .trim()
        .replace(/^data:[^;]+;base64,/i, "");
      const bytes = Buffer.from(cleanBase64, "base64");
      if (bytes.byteLength <= 0 || bytes.byteLength > MAX_IMPORT_DECODED_BYTES) {
        throw new WallpaperServiceError(
          400,
          "INVALID_FILE_SIZE",
          `Decoded wallpaper size must be between 1 byte and ${MAX_IMPORT_DECODED_BYTES} bytes.`
        );
      }

      contentSize = bytes.byteLength;
      contentSha256 = computeBufferSha256(bytes);
      const existingDup = await this.catalogIndex.findExistingDuplicateByHashAsync(
        this.customWallpaperDir,
        bytes.byteLength,
        contentSha256
      );
      if (existingDup !== null) {
        destPath = existingDup;
      } else {
        destPath = await ensureUniqueDestPathAsync(this.customWallpaperDir, safeName);
        await this.atomicWriteBytesAsync(destPath, bytes);
      }
    } else {
      throw new WallpaperServiceError(
        400,
        "INVALID_IMPORT_PAYLOAD",
        "Provide either { sourcePath } or { fileName, base64 }."
      );
    }

    // O(1) incremental indexing: reuse existing indexed entry on duplicate or index just this single file
    let existingEntry: IndexedWallpaperEntry | undefined;
    for (const entry of this.itemsById.values()) {
      if (sameFsPath(entry.mediaFile, destPath) || sameFsPath(entry.item.filePath, destPath)) {
        existingEntry = entry;
        break;
      }
    }

    let indexed: IndexedWallpaperEntry;
    if (existingEntry) {
      indexed = existingEntry;
      if (typeof request.title === "string" && request.title.trim().length > 0) {
        indexed.item.title = request.title.trim();
      }
    } else {
      indexed = await this.catalogIndex.indexSingleCustomFile(
        destPath,
        this.customWallpaperDir,
        {
          sha256: contentSha256,
          fileSize: contentSize,
          ...(typeof request.title === "string" && request.title.trim().length > 0
            ? { title: request.title.trim() }
            : {})
        }
      );
      this.itemsById.set(indexed.item.id, indexed);
      if (this.inFlightRescan !== null) {
        this.pendingImportsDuringScan.set(indexed.item.id, indexed);
      }
    }

    let inventory: WallpaperInventorySnapshot;
    if (this.lastInventory !== null) {
      const existingIdx = this.lastInventory.items.findIndex(
        (item) => item.id === indexed.item.id
      );
      const nextItems =
        existingIdx >= 0
          ? this.lastInventory.items.map((item, idx) =>
              idx === existingIdx ? indexed.item : item
            )
          : [...this.lastInventory.items, indexed.item];
      inventory = {
        ...this.lastInventory,
        scannedAt: Date.now(),
        items: nextItems,
        totalCount: nextItems.length
      };
      this.lastInventory = inventory;
    } else {
      // Do NOT set `this.lastInventory` on a cold service so a subsequent `getInventory()`
      // still performs the initial Steam 431960 scan cleanly.
      const items = Array.from(this.itemsById.values(), (entry) => entry.item);
      inventory = {
        schemaVersion: 1,
        scannedAt: Date.now(),
        customWallpaperDir: this.customWallpaperDir,
        customDirs: [...this.customDirs],
        steamRootOverride: this.steamRootOverride,
        steamRoots: [],
        workshopDirs: [],
        items,
        totalCount: items.length
      };
    }

    return { item: indexed.item, inventory };
  }

  async servePreview(
    rawId: string,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const entry = await this.resolveIndexedEntry(rawId);
    if (!entry) {
      this.writeError(res, 404, "WALLPAPER_NOT_FOUND", "Wallpaper not found.");
      return;
    }
    const target = entry.previewFile ?? (entry.item.type === "image" ? entry.mediaFile : null);
    if (!target) {
      this.writeError(res, 404, "PREVIEW_NOT_FOUND", "Wallpaper preview image not available.");
      return;
    }
    await this.streamValidatedFile(target, entry.allowedRoot, req, res, "private, max-age=300");
  }

  async serveMedia(
    rawId: string,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const entry = await this.resolveIndexedEntry(rawId);
    if (!entry) {
      this.writeError(res, 404, "WALLPAPER_NOT_FOUND", "Wallpaper not found.");
      return;
    }
    const target = entry.mediaFile ?? entry.previewFile;
    if (!target) {
      this.writeError(res, 404, "MEDIA_NOT_FOUND", "Wallpaper media file not available.");
      return;
    }
    await this.streamValidatedFile(target, entry.allowedRoot, req, res, "private, max-age=300");
  }

  async isWebWallpaperId(rawId: string): Promise<boolean> {
    try {
      const entry = await this.resolveIndexedEntry(rawId);
      return Boolean(entry && entry.webRootDir);
    } catch {
      return false;
    }
  }

  async serveSceneAsset(
    rawId: string,
    rawRelPath: string,
    req: IncomingMessage,
    res: ServerResponse,
    options?: { advancedEngineEnabled?: boolean }
  ): Promise<void> {
    if (hasRawTraversal(rawRelPath)) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "Path traversal is forbidden.");
      return;
    }

    const engineEnabled =
      options?.advancedEngineEnabled ?? this.advancedEngineEnabled;
    if (!engineEnabled) {
      this.writeError(
        res,
        403,
        "ENGINE_DISABLED",
        "Advanced wallpaper rendering engine (Web / Steam Scene) is disabled."
      );
      return;
    }

    const entry = await this.resolveIndexedEntry(rawId);
    if (!entry || !entry.scenePkgPath) {
      this.writeError(res, 404, "SCENE_WALLPAPER_NOT_FOUND", "Steam scene wallpaper not found.");
      return;
    }

    const cachedRealRoot = await this.getCachedRealRoot(entry.allowedRoot);
    if (!(await isPathStrictlyInsideDirAsync(entry.scenePkgPath, entry.allowedRoot, cachedRealRoot))) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "Scene package escapes allowed directory.");
      return;
    }

    let manifest = entry.sceneManifest;
    try {
      const pkgStats = await NodeFSP.stat(entry.scenePkgPath);
      if (
        !manifest ||
        manifest.pkgFileSize !== pkgStats.size ||
        manifest.pkgMtimeMs !== pkgStats.mtimeMs
      ) {
        manifest = await inspectSteamScenePackageAsync(entry.scenePkgPath);
        entry.sceneManifest = manifest;
      }
    } catch {
      this.writeError(res, 404, "SCENE_PACKAGE_MISSING", "Scene package file missing.");
      return;
    }

    if (!manifest || manifest.layers.length === 0) {
      this.writeError(res, 404, "SCENE_UNSUPPORTED", "Scene package has no renderable assets.");
      return;
    }

    let decodedRel: string;
    try {
      decodedRel = decodeURIComponent(rawRelPath);
    } catch {
      this.writeError(res, 400, "INVALID_ASSET_PATH", "Malformed scene asset path.");
      return;
    }
    if (hasRawTraversal(decodedRel)) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "Path traversal is forbidden.");
      return;
    }
    const cleanRel = decodedRel.replace(/\\/g, "/").replace(/^\/+/, "");

    if (cleanRel.length === 0 || cleanRel === "index.html") {
      if (res.destroyed || res.writableEnded) {
        return;
      }
      const html = renderSteamScenePlayerHtml(manifest, entry.item.title);
      const body = Buffer.from(html, "utf8");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(body.byteLength),
        "cache-control": "no-cache",
        ...buildValidatedCorsHeaders(req),
        "cross-origin-resource-policy": "cross-origin"
      });
      if (req.method?.toUpperCase() === "HEAD") {
        res.end();
        return;
      }
      res.end(body);
      return;
    }

    const assetMatch = /^asset\/(\d+)$/.exec(cleanRel);
    if (!assetMatch) {
      this.writeError(res, 404, "ASSET_NOT_FOUND", "Scene asset not found.");
      return;
    }
    const assetIdx = Number.parseInt(assetMatch[1]!, 10);
    const slice = Number.isInteger(assetIdx) ? manifest.assets[assetIdx] : undefined;
    if (!slice) {
      this.writeError(res, 404, "ASSET_NOT_FOUND", "Scene asset index not found.");
      return;
    }

    await this.streamValidatedFileSlice(
      entry.scenePkgPath,
      entry.allowedRoot,
      slice.byteStart,
      slice.byteLength,
      slice.mimeType,
      req,
      res,
      "private, max-age=300",
      cachedRealRoot
    );
  }

  async serveWebAsset(
    rawId: string,
    rawRelPath: string,
    req: IncomingMessage,
    res: ServerResponse,
    options?: { refererWallpaperId?: string | null; advancedEngineEnabled?: boolean }
  ): Promise<void> {
    if (hasRawTraversal(rawRelPath)) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "Path traversal is forbidden.");
      return;
    }

    const engineEnabled =
      options?.advancedEngineEnabled ?? this.advancedEngineEnabled;
    if (!engineEnabled) {
      this.writeError(
        res,
        403,
        "ENGINE_DISABLED",
        "Advanced wallpaper rendering engine (Web / Steam Scene) is disabled."
      );
      return;
    }

    let entry = await this.resolveIndexedEntry(rawId);
    let effectiveRelPath = rawRelPath;

    // Steam Web wallpapers (e.g. Spine) may fetch `../assets/...` which normalizes to
    // `/web-t/<token>/assets/...`; re-bind inside the verified same-token Referer's webRootDir.
    if ((!entry || !entry.webRootDir) && options?.refererWallpaperId) {
      const refererEntry = await this.resolveIndexedEntry(options.refererWallpaperId);
      if (refererEntry && refererEntry.webRootDir) {
        entry = refererEntry;
        effectiveRelPath =
          rawRelPath.trim().length > 0 ? `${rawId}/${rawRelPath}` : rawId;
        if (hasRawTraversal(effectiveRelPath)) {
          this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "Path traversal is forbidden.");
          return;
        }
      }
    }

    if (!entry || !entry.webRootDir) {
      this.writeError(res, 404, "WEB_WALLPAPER_NOT_FOUND", "Web wallpaper not found.");
      return;
    }

    const requestedRel =
      effectiveRelPath.trim().length === 0
        ? (entry.webEntryRelPath ?? "index.html")
        : effectiveRelPath;

    const cachedRealRoot = await this.getCachedRealRoot(entry.webRootDir);
    const resolvedOutcome = await resolveWebAssetPathAsync(
      entry.webRootDir,
      requestedRel,
      cachedRealRoot
    );
    if (!resolvedOutcome.ok) {
      if (resolvedOutcome.kind === "not_found") {
        this.writeError(res, 404, "ASSET_NOT_FOUND", "Web wallpaper asset not found.");
        return;
      }
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "Asset path escapes wallpaper directory.");
      return;
    }

    const resolvedAsset = resolvedOutcome.path;
    const ext = extname(resolvedAsset).toLowerCase();
    if ((ext === ".html" || ext === ".htm") && !req.headers.range) {
      await this.serveWebHtmlWithBridge(resolvedAsset, entry, req, res, cachedRealRoot);
      return;
    }

    await this.streamValidatedFile(
      resolvedAsset,
      entry.webRootDir,
      req,
      res,
      "no-cache",
      cachedRealRoot
    );
  }

  /**
   * Serves Steam Web wallpaper HTML entry points asynchronously with the
   * Wallpaper Engine property/audio/rAF bridge injected into `<head>`.
   */
  private async serveWebHtmlWithBridge(
    filePath: string,
    entry: IndexedWallpaperEntry,
    req: IncomingMessage,
    res: ServerResponse,
    cachedRealRoot?: string
  ): Promise<void> {
    if (
      !entry.webRootDir ||
      !(await isPathStrictlyInsideDirAsync(filePath, entry.webRootDir, cachedRealRoot))
    ) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "File is outside allowed directory.");
      return;
    }

    let htmlText: string;
    try {
      htmlText = await NodeFSP.readFile(filePath, "utf8");
    } catch {
      this.writeError(res, 404, "FILE_NOT_FOUND", "Web wallpaper HTML missing.");
      return;
    }

    if (res.destroyed || res.writableEnded) {
      return;
    }

    const defaultProps: WebBridgeDefaultProps = {};
    for (const prop of entry.item.userProperties ?? []) {
      defaultProps[prop.name] = { value: prop.defaultValue };
    }
    const injectedHtml = injectWebBridgeIntoHtml(htmlText, defaultProps);
    const body = Buffer.from(injectedHtml, "utf8");

    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": String(body.byteLength),
      "cache-control": "no-cache",
      ...buildValidatedCorsHeaders(req),
      "cross-origin-resource-policy": "cross-origin"
    });
    if (req.method?.toUpperCase() === "HEAD") {
      res.end();
      return;
    }
    res.end(body);
  }

  private async getCachedRealRoot(rootDir: string): Promise<string | undefined> {
    const resolved = resolve(rootDir);
    const key = IS_WINDOWS ? resolved.toLowerCase() : resolved;
    const now = Date.now();
    const hit = this.realRootCache.get(key);
    if (hit && now - hit.cachedAt < REAL_ROOT_CACHE_TTL_MS) {
      return hit.realRoot;
    }
    try {
      const realRoot = await NodeFSP.realpath(resolved);
      if (this.realRootCache.size >= REAL_ROOT_CACHE_MAX) {
        const oldestKey = this.realRootCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.realRootCache.delete(oldestKey);
        }
      }
      this.realRootCache.set(key, { realRoot, cachedAt: now });
      return realRoot;
    } catch {
      this.realRootCache.delete(key);
      return undefined;
    }
  }

  private async resolveIndexedEntry(
    rawId: string
  ): Promise<IndexedWallpaperEntry | null> {
    if (hasRawTraversal(rawId)) {
      throw new WallpaperServiceError(
        403,
        "PATH_TRAVERSAL_BLOCKED",
        "Invalid wallpaper identifier."
      );
    }
    let decodedId: string;
    try {
      decodedId = decodeURIComponent(rawId);
    } catch {
      throw new WallpaperServiceError(400, "INVALID_ID", "Malformed wallpaper ID.");
    }
    if (hasRawTraversal(decodedId)) {
      throw new WallpaperServiceError(
        403,
        "PATH_TRAVERSAL_BLOCKED",
        "Invalid wallpaper identifier."
      );
    }

    const existing = this.itemsById.get(decodedId);
    if (existing) {
      return existing;
    }
    if (this.lastInventory === null) {
      await this.getInventory();
    }
    return this.itemsById.get(decodedId) ?? null;
  }

  private async resolveAllSteamLibraryRoots(
    steamRootOverride: string
  ): Promise<string[]> {
    const roots: string[] = [];
    const seen = new Set<string>();

    const addRoot = async (candidate: string) => {
      const normalized = resolve(candidate);
      const key = IS_WINDOWS ? normalized.toLowerCase() : normalized;
      if (!seen.has(key) && (await pathExistsAsync(normalized))) {
        seen.add(key);
        roots.push(normalized);
      }
    };

    const seedRoots: string[] = [];
    if (steamRootOverride.length > 0) {
      seedRoots.push(resolve(steamRootOverride));
    } else {
      seedRoots.push(...(await this.steamRootsDiscoverer()));
    }

    for (const seed of seedRoots) {
      await addRoot(seed);
      const vdfCandidates = [
        join(seed, "steamapps", "libraryfolders.vdf"),
        join(seed, "config", "libraryfolders.vdf")
      ];
      for (const vdfPath of vdfCandidates) {
        try {
          const vdfText = await NodeFSP.readFile(vdfPath, "utf8");
          for (const libRoot of parseLibraryFoldersVdf(vdfText)) {
            await addRoot(libRoot);
          }
        } catch {
          // ignore missing or unreadable vdf
        }
      }
    }

    return roots;
  }

  private async resolveWorkshopDirs(steamRoots: readonly string[]): Promise<string[]> {
    const dirs: string[] = [];
    const seen = new Set<string>();
    for (const root of steamRoots) {
      const candidate = join(
        root,
        "steamapps",
        "workshop",
        "content",
        WALLPAPER_ENGINE_APP_ID
      );
      if (!(await pathExistsAsync(candidate))) {
        continue;
      }
      const key = IS_WINDOWS ? candidate.toLowerCase() : candidate;
      if (!seen.has(key)) {
        seen.add(key);
        dirs.push(candidate);
      }
    }
    return dirs;
  }

  private async streamValidatedFileSlice(
    filePath: string,
    allowedRoot: string,
    sliceStart: number,
    sliceLength: number,
    contentType: string,
    req: IncomingMessage,
    res: ServerResponse,
    cacheControl: string,
    cachedRealRoot?: string
  ): Promise<void> {
    const realRoot = cachedRealRoot ?? (await this.getCachedRealRoot(allowedRoot));
    if (!(await isPathStrictlyInsideDirAsync(filePath, allowedRoot, realRoot))) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "File is outside allowed directory.");
      return;
    }

    let stats;
    try {
      stats = await NodeFSP.stat(filePath);
    } catch {
      this.writeError(res, 404, "FILE_NOT_FOUND", "Scene package file missing.");
      return;
    }

    if (res.destroyed || res.writableEnded) {
      return;
    }

    if (
      !stats.isFile() ||
      sliceStart < 0 ||
      sliceLength < 0 ||
      sliceStart + sliceLength > stats.size
    ) {
      this.writeError(res, 404, "ASSET_OUT_OF_RANGE", "Scene asset byte range is invalid.");
      return;
    }

    const totalSize = sliceLength;
    const etag = `"${sliceStart.toString(16)}-${totalSize.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
    const parsedRange = parseByteRangeHeader(req.headers.range, totalSize);
    const corsHeaders = buildValidatedCorsHeaders(req);

    if (!parsedRange.ok) {
      res.writeHead(416, {
        "accept-ranges": "bytes",
        "content-range": `bytes */${totalSize}`,
        "cache-control": cacheControl,
        ...corsHeaders,
        "cross-origin-resource-policy": "cross-origin"
      });
      res.end();
      return;
    }

    const commonHeaders: Record<string, string> = {
      "accept-ranges": "bytes",
      "content-type": contentType,
      "cache-control": cacheControl,
      ...corsHeaders,
      "cross-origin-resource-policy": "cross-origin",
      etag
    };

    if (req.method?.toUpperCase() === "HEAD") {
      if (parsedRange.isPartial) {
        const chunkLength = parsedRange.end - parsedRange.start + 1;
        res.writeHead(206, {
          ...commonHeaders,
          "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
          "content-length": String(chunkLength)
        });
      } else {
        res.writeHead(200, {
          ...commonHeaders,
          "content-length": String(totalSize)
        });
      }
      res.end();
      return;
    }

    if (totalSize === 0) {
      res.writeHead(200, {
        ...commonHeaders,
        "content-length": "0"
      });
      res.end();
      return;
    }

    const chunkLength = parsedRange.end - parsedRange.start + 1;
    if (parsedRange.isPartial) {
      res.writeHead(206, {
        ...commonHeaders,
        "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
        "content-length": String(chunkLength)
      });
    } else {
      res.writeHead(200, {
        ...commonHeaders,
        "content-length": String(totalSize)
      });
    }

    const stream = createReadStream(filePath, {
      start: sliceStart + parsedRange.start,
      end: sliceStart + parsedRange.end,
      highWaterMark: Math.min(256 * 1024, DEFAULT_CHUNK_BYTES)
    });

    const cleanup = () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };

    req.once("close", cleanup);
    res.once("close", cleanup);
    stream.once("error", () => {
      if (!res.headersSent) {
        this.writeError(res, 500, "STREAM_READ_FAILED", "Failed to read scene asset stream.");
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  private async streamValidatedFile(
    filePath: string,
    allowedRoot: string,
    req: IncomingMessage,
    res: ServerResponse,
    cacheControl: string,
    cachedRealRoot?: string
  ): Promise<void> {
    const realRoot = cachedRealRoot ?? (await this.getCachedRealRoot(allowedRoot));
    if (!(await isPathStrictlyInsideDirAsync(filePath, allowedRoot, realRoot))) {
      this.writeError(res, 403, "PATH_TRAVERSAL_BLOCKED", "File is outside allowed directory.");
      return;
    }

    let stats;
    try {
      stats = await NodeFSP.stat(filePath);
    } catch {
      this.writeError(res, 404, "FILE_NOT_FOUND", "Wallpaper media file missing.");
      return;
    }

    if (res.destroyed || res.writableEnded) {
      return;
    }

    if (!stats.isFile()) {
      this.writeError(res, 404, "NOT_A_FILE", "Target media is not a regular file.");
      return;
    }

    const totalSize = stats.size;
    const contentType = getMimeTypeForFile(filePath);
    const etag = `"${totalSize.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
    const rangeHeader = req.headers.range;
    const parsedRange = parseByteRangeHeader(rangeHeader, totalSize);
    const corsHeaders = buildValidatedCorsHeaders(req);

    if (!parsedRange.ok) {
      res.writeHead(416, {
        "accept-ranges": "bytes",
        "content-range": `bytes */${totalSize}`,
        "cache-control": cacheControl,
        ...corsHeaders,
        "cross-origin-resource-policy": "cross-origin"
      });
      res.end();
      return;
    }

    const commonHeaders: Record<string, string> = {
      "accept-ranges": "bytes",
      "content-type": contentType,
      "cache-control": cacheControl,
      ...corsHeaders,
      "cross-origin-resource-policy": "cross-origin",
      etag
    };

    if (req.method?.toUpperCase() === "HEAD") {
      if (parsedRange.isPartial) {
        const chunkLength = parsedRange.end - parsedRange.start + 1;
        res.writeHead(206, {
          ...commonHeaders,
          "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
          "content-length": String(chunkLength)
        });
      } else {
        res.writeHead(200, {
          ...commonHeaders,
          "content-length": String(totalSize)
        });
      }
      res.end();
      return;
    }

    if (totalSize === 0) {
      res.writeHead(200, {
        ...commonHeaders,
        "content-length": "0"
      });
      res.end();
      return;
    }

    const chunkLength = parsedRange.end - parsedRange.start + 1;
    if (parsedRange.isPartial) {
      res.writeHead(206, {
        ...commonHeaders,
        "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
        "content-length": String(chunkLength)
      });
    } else {
      res.writeHead(200, {
        ...commonHeaders,
        "content-length": String(totalSize)
      });
    }

    const stream = createReadStream(filePath, {
      start: parsedRange.start,
      end: parsedRange.end,
      highWaterMark: Math.min(256 * 1024, DEFAULT_CHUNK_BYTES)
    });

    const cleanup = () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };

    req.once("close", cleanup);
    res.once("close", cleanup);
    stream.once("error", () => {
      if (!res.headersSent) {
        this.writeError(res, 500, "STREAM_READ_FAILED", "Failed to read media stream.");
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  private async atomicCopyFileAsync(srcPath: string, destPath: string): Promise<void> {
    const dir = dirname(destPath);
    await NodeFSP.mkdir(dir, { recursive: true });
    const tmpPath = join(
      dir,
      `.tmp-${basename(destPath)}-${process.pid}-${randomUUID()}`
    );
    try {
      await NodeFSP.copyFile(srcPath, tmpPath);
      await NodeFSP.rename(tmpPath, destPath);
    } catch (err) {
      try {
        await NodeFSP.rm(tmpPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  private async atomicWriteBytesAsync(destPath: string, bytes: Uint8Array): Promise<void> {
    const dir = dirname(destPath);
    await NodeFSP.mkdir(dir, { recursive: true });
    const tmpPath = join(
      dir,
      `.tmp-${basename(destPath)}-${process.pid}-${randomUUID()}`
    );
    try {
      await NodeFSP.writeFile(tmpPath, bytes);
      await NodeFSP.rename(tmpPath, destPath);
    } catch (err) {
      try {
        await NodeFSP.rm(tmpPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  private writeError(
    res: ServerResponse,
    statusCode: number,
    code: string,
    message: string
  ): void {
    if (res.destroyed || res.writableEnded) {
      return;
    }
    const body = `${JSON.stringify({ ok: false, error: { code, message } })}\n`;
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body, "utf8"))
    });
    res.end(body);
  }
}
