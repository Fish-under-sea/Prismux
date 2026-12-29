import * as NodeFSP from "node:fs/promises";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import { parseSemver } from "@prismux/cordis-kernel";
import type {
  UpdateAssetInfo,
  UpdateChannel,
  UpdateCheckResult,
  UpdateDownloadProgress,
  UpdatePackageKind,
  UpdatePolicyPatch,
  UpdaterSseEventPayload,
  UpdaterStatusSnapshot,
  UpdateSourceId,
} from "@prismux/protocol";

export const POLICY_FILENAME = "updater-policy.json";
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const SOFTWARE_SHA256SUMS_RE = /^prismux-(?!plugins?-)(?:.+?-)?sha256sums(?:\.txt)?$/i;
export const GITEE_SUBDOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.gitee\.com$/i;
export const WINDOWS_RESERVED_FILENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
export const FORBIDDEN_FILENAME_CHARS_RE = /[:*?"<>|]/;
export const TRAILING_DOT_OR_SPACE_RE = /[. ]$/;
export const SPLIT_7Z_EXE_RE = /^(.+\.exe)\.7z\.(\d{3})$/i;
export const INSTALLER_ARTIFACT_EXT_RE =
  /\.(?:exe|zip|msi|dmg|appimage|deb|rpm|7z|7z\.\d{3}|sha256)$/i;

export const DEFAULT_MAX_REDIRECTS = 6;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
export const DEFAULT_STREAM_STALL_TIMEOUT_MS = 30_000;
export const SPLIT_PART_CONCURRENCY = 3;
export const SINGLE_ASSET_RANGE_CONCURRENCY = 8;
export const DYNAMIC_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
export const SINGLE_ASSET_RANGE_MIN_BYTES = 16 * 1024 * 1024;
export const FILE_WRITE_HIGH_WATER_MARK = 256 * 1024;
export const THROUGHPUT_PROBE_MAX_BYTES = 512 * 1024;
export const THROUGHPUT_PROBE_MIN_BYTES = 32 * 1024;
export const THROUGHPUT_PROBE_TIMEOUT_MS = 2_500;
export const DEFAULT_EXTRACT_TIMEOUT_MS = 180_000;

export const DOWNLOAD_PROGRESS_MAX_PERCENT = 90;
export const SPLIT_EXTRACT_END_PERCENT = 95;
export const VERIFY_MAX_PERCENT = 99.9;
export const HEAD_SIZE_PROBE_TIMEOUT_MS = 5_000;
export const PROGRESS_SSE_THROTTLE_MS = 100;
export const PROGRESS_SSE_MIN_PERCENT_DELTA = 1;

export const DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS = 15_000;
export const DEFAULT_AUTO_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const MAX_RELEASE_NOTES_CHARS = 24 * 1024;
export const DEFAULT_UPDATE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_UPDATE_CACHE_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_RETAINED_NEWER_INSTALLERS = 1;
export const MAX_UPDATER_PROGRESS_LOGS = 200;

export interface UpdaterHttpSecurityOptions {
  extraAllowedHosts?: ReadonlySet<string>;
  allowInsecureLoopbackForTesting?: boolean;
}

export type UpdaterProgressLogLevel = "info" | "warn" | "error" | "success";

export interface UpdaterProgressLogEntry {
  seq: number;
  ts: number;
  level: UpdaterProgressLogLevel;
  stage: string;
  message: string;
}

export type AppUpdaterStatusSnapshot = UpdaterStatusSnapshot & {
  logs: UpdaterProgressLogEntry[];
};

export type AppUpdaterSseEventPayload = UpdaterSseEventPayload & {
  status: AppUpdaterStatusSnapshot;
  log?: UpdaterProgressLogEntry;
};

export type UpdaterLogCallback = (
  level: UpdaterProgressLogLevel,
  stage: string,
  rawMessage: string,
  options?: { emit?: boolean },
) => UpdaterProgressLogEntry | null;

export interface UpdateCacheCleanupOptions {
  nowMs?: number;
  maxStaleTempAgeMs?: number;
  maxTotalBytes?: number;
  maxNewerInstallers?: number;
}

export interface UpdateCacheCleanupResult {
  scannedDir: string;
  removedFiles: string[];
  freedBytes: number;
  keptFiles: string[];
  errors: string[];
}

export type { UpdateDownloadProgress };

export interface AppUpdaterTimerApi {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
}

export interface AppUpdaterEndpoints {
  githubOwner: string;
  githubRepo: string;
  githubApiBase: string;
  githubWebBase: string;
  giteeOwner: string;
  giteeRepo: string;
  giteeApiBase: string;
  giteeWebBase: string;
}

export interface AppUpdaterOptions {
  currentVersion?: string;
  dataDir: string;
  portableMode?: boolean;
  downloadsDir?: string;
  initialPolicy?: UpdatePolicyPatch;
  endpoints?: Partial<AppUpdaterEndpoints>;
  githubApiBase?: string;
  giteeApiBase?: string;
  githubWebBase?: string;
  giteeWebBase?: string;
  maxRedirects?: number;
  maxRetries?: number;
  retryDelaysMs?: number[];
  /** Optional explicit 7za/7z executable path (also reads `PRISMUX_7ZA_PATH`). */
  sevenZipPath?: string;
  /** Initial delay before first background auto-check (default 15s). */
  autoCheckInitialDelayMs?: number;
  /** Interval between background auto-checks (default 4h). */
  autoCheckIntervalMs?: number;
  /** Injectable timers for deterministic tests. */
  timers?: AppUpdaterTimerApi;
  /** Optional target OS override for cross-platform tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Optional target CPU arch override for cross-platform tests (defaults to `process.arch`). */
  arch?: string;
  /**
   * Test-only opt-in allowing `http://127.0.0.1` / `http://localhost` updater endpoints
   * and loopback `customGhProxyPrefix`. Must NEVER be enabled in production.
   */
  allowInsecureLoopbackForTesting?: boolean;
}

export interface CheckForUpdatesOptions {
  channel?: UpdateChannel;
  sourceOverride?: UpdateSourceId;
}

export interface DownloadUpdateOptions {
  checkResult?: UpdateCheckResult;
  asset?: UpdateAssetInfo;
  kind?: UpdatePackageKind;
  assetName?: string;
  sourceOverride?: UpdateSourceId;
  destDir?: string;
  onProgress?: (progress: UpdateDownloadProgress) => void;
  maxRetries?: number;
  retryDelaysMs?: number[];
}

export class UpdateHttpError extends Error {
  readonly statusCode: number;
  readonly url: string;

  constructor(statusCode: number, url: string, message?: string) {
    super(`Updater HTTP ${statusCode} for ${url}${message ? `: ${message}` : ""}`);
    this.name = "UpdateHttpError";
    this.statusCode = statusCode;
    this.url = url;
  }
}

export class UpdateIntegrityError extends Error {
  readonly assetName: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(assetName: string, expectedSha256: string, actualSha256: string) {
    super(
      `SHA-256 checksum mismatch for "${assetName}": expected ${expectedSha256}, got ${actualSha256}.`,
    );
    this.name = "UpdateIntegrityError";
    this.assetName = assetName;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export class RetryableTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableTransferError";
  }
}

export interface RawReleaseAsset {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
}

export interface RawReleaseRecord {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  created_at?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

export interface ParsedReleaseCandidate {
  version: string;
  tagName: string;
  prerelease: boolean;
  releaseName: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  htmlUrl: string | null;
  rawAssets: Array<{
    name: string;
    downloadUrl: string;
    sizeBytes: number | null;
  }>;
}

export interface HttpOpenedResponse {
  statusCode: number;
  headers: NodeHttp.IncomingHttpHeaders;
  stream: NodeHttp.IncomingMessage;
  finalUrl: string;
}

const PROCESS_ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const PROCESS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function normalizeTagToVersion(tagName: string): string {
  return tagName.trim().replace(/^v/i, "");
}

export function isValidSha256Hex(value: string | null | undefined): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value.trim().toLowerCase());
}

export function requireValidSha256(sha256: string | null | undefined, assetName: string): string {
  const normalized = typeof sha256 === "string" ? sha256.trim().toLowerCase() : "";
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new Error(
      `Refusing to download or install update "${assetName}": missing valid 64-char SHA-256 checksum.`,
    );
  }
  return normalized;
}

export function sanitizeAssetFileName(name: string): string {
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`Unsafe update asset file name: "${name}".`);
  }
  return trimmed;
}

export function roundPercent1(value: number, min = 0, max = 100): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.round(value * 10) / 10));
}

export function computeWeightedDownloadPercent(
  bytesDownloaded: number,
  totalBytes: number | null,
  maxWeight = DOWNLOAD_PROGRESS_MAX_PERCENT,
): number | null {
  if (totalBytes === null || totalBytes <= 0) {
    return null;
  }
  const pct = (bytesDownloaded / totalBytes) * maxWeight;
  return roundPercent1(pct, 0, maxWeight);
}

export function parsePositiveIntegerHeader(
  rawHeader: string | string[] | undefined,
): number | null {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function applyGhProxyPrefix(rawUrl: string, prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed.length === 0) {
    return rawUrl;
  }
  if (rawUrl.startsWith(trimmed)) {
    return rawUrl;
  }
  if (trimmed.endsWith("/") || trimmed.endsWith("=") || trimmed.endsWith("?")) {
    return `${trimmed}${rawUrl}`;
  }
  return `${trimmed}/${rawUrl}`;
}

/**
 * 计算综合测速评分（0..100），结合吞吐量（75%）与握手延迟（25%）；数值越高代表线路越优。
 */
export function computeWeightedSourceScore(
  latencyMs: number | null | undefined,
  throughputBps: number | null | undefined,
): number | null {
  const validLatency =
    typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0
      ? latencyMs
      : null;
  const validBps =
    typeof throughputBps === "number" && Number.isFinite(throughputBps) && throughputBps > 0
      ? throughputBps
      : null;

  if (validLatency === null && validBps === null) {
    return null;
  }

  // 延迟分（0..100）：0ms -> 100，200ms -> 50，800ms -> 20
  const latencyScore = validLatency !== null ? 100 / (1 + validLatency / 200) : 50;
  if (validBps === null) {
    return Math.round(latencyScore * 100) / 100;
  }

  // 吞吐分（0..100）：平滑映射到 10 MiB/s = 100
  const throughputScore = Math.min(100, (validBps / (10 * 1024 * 1024)) * 100);
  return Math.round((throughputScore * 0.75 + latencyScore * 0.25) * 100) / 100;
}

/**
 * 安全解码外部子进程（如 `7za.exe`）输出的原始字节流：
 * 1. 先尝试严格 UTF-8 (`TextDecoder("utf-8", { fatal: true })`)；
 * 2. 若包含 Windows 中文代码页（CP936 / GBK）字节导致 UTF-8 解码失败，自动回退 `TextDecoder("gb18030")`；
 * 3. 清洗 ANSI 转义序列与不可见控制字符，保留换行与制表符，彻底杜绝中文路径/状态乱码。
 */
export function decodeProcessOutputSafely(
  raw: Buffer | Uint8Array | string | null | undefined,
): string {
  if (raw === null || raw === undefined) {
    return "";
  }
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else {
    let bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      bytes = bytes.subarray(3);
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      try {
        text = new TextDecoder("gb18030", { fatal: false }).decode(bytes);
      } catch {
        text = Buffer.from(bytes).toString("utf8");
      }
    }
  }
  return text
    .replace(PROCESS_ANSI_ESCAPE_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(PROCESS_CONTROL_CHAR_RE, "");
}

export function formatLogBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "未知大小";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatLogSpeed(bytesPerSec: number | null | undefined): string | null {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return null;
  }
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function extractInstallerVersionFromFilename(fileName: string): string | null {
  const trimmed = fileName.trim();
  if (!INSTALLER_ARTIFACT_EXT_RE.test(trimmed)) {
    return null;
  }
  let stem = trimmed
    .replace(/\.sha256$/i, "")
    .replace(/\.7z\.\d{3}$/i, "")
    .replace(/\.(?:exe|zip|msi|dmg|appimage|deb|rpm|7z)$/i, "");
  stem = stem.replace(
    /-(?:win|windows|linux|mac|macos|darwin)(?:-(?:x64|arm64|ia32|universal))?$/i,
    "",
  );
  stem = stem.replace(/-(?:x64|arm64|ia32|universal)$/i, "");
  const match = /(?:^|[-_])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/i.exec(stem);
  const candidate = match?.[1]?.trim();
  if (!candidate) {
    return null;
  }
  return parseSemver(candidate) !== null ? candidate : null;
}

export async function computePathSizeSafe(targetPath: string, depth = 0): Promise<number> {
  if (depth > 8) return 0;
  try {
    const st = await NodeFSP.lstat(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    const children = await NodeFSP.readdir(targetPath);
    let total = 0;
    for (const child of children) {
      total += await computePathSizeSafe(NodePath.join(targetPath, child), depth + 1);
    }
    return total;
  } catch {
    return 0;
  }
}

export function unrefTimerHandle(handle: unknown): void {
  if (
    typeof handle === "object" &&
    handle !== null &&
    "unref" in handle &&
    typeof (handle as { unref?: unknown }).unref === "function"
  ) {
    (handle as { unref: () => void }).unref();
  }
}
