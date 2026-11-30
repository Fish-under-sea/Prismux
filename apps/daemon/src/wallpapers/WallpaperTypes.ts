import type { SteamScenePackageManifest } from "./SteamScenePackage.js";

export const MAX_IMPORT_DECODED_BYTES = 24 * 1024 * 1024;
export const MAX_IMPORT_SOURCE_FILE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 1024 * 1024;

export type WallpaperMediaType = "scene" | "web" | "video" | "image";
export type WallpaperSource = "steam" | "custom" | "builtin";
export type WallpaperOrientation = "landscape" | "portrait" | "square" | "unknown";
export type WallpaperContentRating = "everyone" | "pg13" | "mature" | "unrated";
export type BuiltinScenePresetId =
  | "aurora-prism"
  | "midnight-abyss"
  | "liquid-silk"
  | "cyber-twilight";

export interface WallpaperUserPropertyOption {
  label: string;
  value: string | number | boolean;
  condition?: string;
}

export interface WallpaperUserProperty {
  name: string;
  ptype: string;
  text: string;
  order: number;
  value: string | number | boolean | null;
  defaultValue: string | number | boolean | null;
  overridden: boolean;
  condition?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: WallpaperUserPropertyOption[];
  fileType?: string;
}

export interface WallpaperInventoryItem {
  id: string;
  title: string;
  type: WallpaperMediaType;
  source: WallpaperSource;
  previewUrl: string | null;
  mediaUrl: string | null;
  webEntryUrl?: string | null;
  filePath: string | null;
  dirPath: string | null;
  width: number | null;
  height: number | null;
  orientation: WallpaperOrientation;
  contentRating: WallpaperContentRating;
  userProperties?: WallpaperUserProperty[];
  tags?: string[];
  schemeColor?: string | null;
  builtinSceneId?: BuiltinScenePresetId;
  slides?: string[];
  sceneLiveSupported: boolean;
  webLiveSupported: boolean;
  fileSize?: number;
  mtimeMs?: number;
}

export interface WallpaperInventorySnapshot {
  schemaVersion: 1;
  scannedAt: number;
  customWallpaperDir: string;
  customDirs: string[];
  steamRootOverride: string;
  steamRoots: string[];
  workshopDirs: string[];
  items: WallpaperInventoryItem[];
  totalCount: number;
}

export interface WallpaperRescanRequest {
  customDirs?: string[];
  steamRootOverride?: string;
  advancedEngineEnabled?: boolean;
}

export interface WallpaperImportRequest {
  sourcePath?: string;
  fileName?: string;
  base64?: string;
  title?: string;
}

export interface WallpaperServiceOptions {
  dataDir: string;
  customDirs?: string[];
  steamRootOverride?: string;
  advancedEngineEnabled?: boolean;
  steamRootsDiscoverer?: () => Promise<string[]>;
}

export interface IndexedWallpaperEntry {
  item: WallpaperInventoryItem;
  allowedRoot: string;
  mediaFile: string | null;
  previewFile: string | null;
  webRootDir: string | null;
  webEntryRelPath: string | null;
  scenePkgPath: string | null;
  sceneManifest: SteamScenePackageManifest | null;
}

export interface WallpaperCatalogScanStats {
  cacheHits: number;
  cacheMisses: number;
  steamScanned: number;
  customScanned: number;
  durationMs: number;
}

export const ALLOWED_IMAGE_EXTENSIONS = new Set<string>([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
  ".avif"
]);

export const ALLOWED_VIDEO_EXTENSIONS = new Set<string>([
  ".mp4",
  ".webm",
  ".mov",
  ".m4v"
]);

export const ALL_RECOGNIZED_VIDEO_EXTENSIONS = new Set<string>([
  ...ALLOWED_VIDEO_EXTENSIONS,
  ".mkv",
  ".avi"
]);

export const ALLOWED_IMPORT_EXTENSIONS = new Set<string>([
  ...ALLOWED_IMAGE_EXTENSIONS,
  ...ALLOWED_VIDEO_EXTENSIONS
]);

export const BUILTIN_WEBWALLGL_WALLPAPERS: readonly WallpaperInventoryItem[] = [];

export class WallpaperServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "WallpaperServiceError";
    this.statusCode = statusCode;
    this.code = code;
  }
}
