import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";
import {
  BRAND,
  OFFICIAL_PLUGIN_IDS,
  PLUGIN_INSTALL_METADATA_FILENAME,
  formatOfficialPluginPackageName,
  isPluginStatusRoute,
  UPDATE_ENDPOINTS,
  type InstalledPluginRecord,
  type NetworkRoutePreference,
  type OfficialPluginCatalog,
  type OfficialPluginCatalogEntry,
  type PluginDistribution,
  type PluginManifest,
  type PluginPermission,
  type PluginRealm,
  type PluginRegistryId,
} from "@prismux/protocol";
import {
  checkPackageEngineCompatibility,
  checkTopLevelEngineCompatibility,
  compareSemver,
  parseSemver,
  satisfiesSemverRange,
  type EngineCompatibilityResult,
} from "./semver.js";
import {
  derivePluginDataRootFromPluginsDir,
  migrateLegacyPluginDataDir,
  resolvePluginDataDir,
} from "./pluginDataStorage.js";
import { isForbiddenProtoKey, isSafePluginId } from "./runtime/hookIsolation.js";

const TAR_BLOCK_SIZE = 512;
const DEFAULT_REGISTRY_URL = UPDATE_ENDPOINTS.npmRegistry;
const DEFAULT_FALLBACK_REGISTRY_URL = UPDATE_ENDPOINTS.npmMirrorRegistry;
const DEFAULT_GITHUB_API_URL = UPDATE_ENDPOINTS.githubApiBase;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TAR_ENTRIES = 10_000;
const DEFAULT_MAX_TAR_METADATA_BYTES = 64 * 1024;
// 同一目录可能由手动安装和后台更新的不同实例共享。
const pluginWrites = new Map<string, Promise<void>>();
async function serializePluginWrite<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = NodePath.sep === "\\" ? path.toLowerCase() : path;
  const previous = pluginWrites.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  pluginWrites.set(key, settled);
  try {
    return await run;
  } finally {
    if (pluginWrites.get(key) === settled) pluginWrites.delete(key);
  }
}
const INSTALL_METADATA_FILENAME = PLUGIN_INSTALL_METADATA_FILENAME;
const SNAPSHOTS_DIR_NAME = ".snapshots";
const MAX_PLUGIN_SNAPSHOTS = 3;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const BASE64_DIGEST_RE = /^[A-Za-z0-9+/]+=*$/;
const WINDOWS_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const FORBIDDEN_SEGMENT_CHARS_RE = /[:*?"<>|]/;
const TRAILING_DOT_OR_SPACE_RE = /[. ]$/;
const SENSITIVE_REDIRECT_HEADERS = new Set<string>([
  "authorization",
  "cookie",
  "proxy-authorization",
]);

export const DEFAULT_ALLOWED_REGISTRY_HOSTS: ReadonlySet<string> = new Set([
  "registry.npmjs.org",
  "registry.npmmirror.com",
  "cdn.npmmirror.com",
]);

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

const INSTALL_LIFECYCLE_SCRIPT_NAMES = ["preinstall", "install", "postinstall", "prepare"] as const;

const PERMISSION_LABELS_ZH: Record<string, { labelZh: string; elevated: boolean }> = {
  "network:outbound": { labelZh: "发起出站网络请求", elevated: false },
  "network:inbound": { labelZh: "监听入站网络请求与本地端口", elevated: true },
  "memory:private-chief": {
    labelZh: "读写主人私密主秘书记忆 (private/chief)",
    elevated: true,
  },
  "memory:workspace": {
    labelZh: "读写工作区项目记忆 (workspace/*)",
    elevated: false,
  },
  "memory:social-qq": {
    labelZh: "读写隔离 QQ 群聊记忆 (social/qq-group-*)",
    elevated: false,
  },
  "hooks:subscribe": { labelZh: "只读订阅生命周期钩子事件", elevated: false },
  "approvals:respond": { labelZh: "接收工具审批内容并回传单次审批决定", elevated: true },
  "hooks:intercept": {
    labelZh: "拦截并改写工具调用与模型生命周期钩子 (高风险)",
    elevated: true,
  },
  "pty:spawn": { labelZh: "创建本地或远程交互式终端 (PTY)", elevated: true },
  "fs:read": { labelZh: "读取本地文件系统", elevated: false },
  "fs:write": { labelZh: "写入或修改本地文件系统", elevated: true },
  "ui:panel": { labelZh: "注册工作台分屏面板", elevated: false },
  "ui:status-bar": { labelZh: "注册状态栏与顶部胶囊组件", elevated: false },
  "notifications:push": { labelZh: "推送系统通知卡片", elevated: false },
};

export type AuditSeverity = "info" | "warning";

export interface PermissionAuditItem {
  permission: PluginPermission;
  labelZh: string;
  elevated: boolean;
}

export interface PermissionAuditCard {
  pluginId: string;
  version: string;
  severity: AuditSeverity;
  requiresExplicitConfirmation: boolean;
  modelVisible: boolean;
  permissions: PermissionAuditItem[];
  warnings: string[];
  ignoredInstallScripts: string[];
}

export interface PluginPackageJsonLike {
  name?: string;
  version?: string;
  engines?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  scripts?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface StreamingInstallOptions {
  packageNameOrTarball: string;
  registryUrl?: string;
  fallbackRegistryUrl?: string;
  networkPreference?: NetworkRoutePreference;
  expectedSha256?: string;
  expectedInnerSha256?: string;
  expectedPluginId?: string;
  expectedPackageName?: string;
  expectedVersion?: string;
  forbiddenPluginIds?: readonly string[];
  forbiddenPackageNames?: readonly string[];
  ignoreScripts: true;
  distribution?: PluginDistribution;
  confirmedAudit?: boolean;
  preserveDisabled?: boolean;
  hostVersion?: string;
  headers?: Record<string, string>;
}

export interface OfficialInstallOptions {
  confirmedAudit?: boolean;
  preserveDisabled?: boolean;
  hostVersion?: string;
  sourceUsed?: string;
}

export interface LocalArchiveInstallOptions {
  fileName?: string;
  expectedSha256?: string;
  expectedPluginId?: string;
  confirmedAudit?: boolean;
  preserveDisabled?: boolean;
  hostVersion?: string;
  distribution?: PluginDistribution;
}

export interface InstalledPluginDetails extends InstalledPluginRecord {
  /** 仅在安装器校验了目录指定的身份、版本及归档摘要之后记录。 */
  verifiedOfficial?: true;
  audit: PermissionAuditCard;
  registryUsed?: string;
  usedFallbackRegistry?: boolean;
  sourceUsed?: string;
  previousVersion?: string;
  ignoredInstallScripts: string[];
}

export interface UninstallPluginOptions {
  /**
   * When `true`, also removes the plugin's persistent user data directory
   * (`~/.prismux/plugin-data/<pluginId>`). Defaults to `false` so reinstalls
   * and troubleshooting uninstall/reinstall flows preserve user configuration.
   */
  purgeData?: boolean;
}

export interface StreamingNpmInstaller {
  installFromNpm(options: StreamingInstallOptions): Promise<InstalledPluginRecord>;
  installOfficialEntry(
    entry: OfficialPluginCatalogEntry,
    archiveBytes: Uint8Array,
    options?: OfficialInstallOptions,
  ): Promise<InstalledPluginRecord>;
  uninstall(pluginId: string, options?: UninstallPluginOptions): Promise<void>;
}

export interface CordisStreamingInstallerOptions {
  pluginsDir: string;
  /**
   * Optional persistent user data root (e.g. `~/.prismux/plugin-data`).
   * Defaults to sibling `plugin-data` when `pluginsDir` ends with `plugins`,
   * or `<pluginsDir>/.plugin-data` otherwise.
   */
  pluginDataRoot?: string;
  hostVersion: string;
  defaultRegistryUrl?: string;
  defaultFallbackRegistryUrl?: string;
  networkPreference?: NetworkRoutePreference;
  githubApiBaseUrl?: string;
  requestTimeoutMs?: number;
  maxArchiveBytes?: number;
  maxUncompressedBytes?: number;
  /**
   * Test-only opt-in allowing `http://127.0.0.1` / `http://localhost` registry and tarball URLs.
   * Must NEVER be enabled in production.
   */
  allowInsecureLoopbackForTesting?: boolean;
}

export interface RegistryOrderResolution {
  preference: NetworkRoutePreference;
  primary: string;
  fallback: string;
  order: string[];
}

export interface ProbePluginRegistriesOptions {
  npmRegistryUrl?: string;
  npmMirrorRegistryUrl?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  probePath?: string;
  /**
   * Test-only opt-in allowing `http://127.0.0.1` / `http://localhost` probe targets.
   * Must NEVER be enabled in production.
   */
  allowInsecureLoopbackForTesting?: boolean;
}

export interface PluginRegistryProbeEntry {
  id: PluginRegistryId;
  url: string;
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error?: string;
}

export interface PluginRegistryProbeReport {
  probedAt: number;
  recommendedRegistryId: PluginRegistryId;
  recommendedUrl: string;
  fallbackUrl: string;
  order: [string, string];
  registries: [PluginRegistryProbeEntry, PluginRegistryProbeEntry];
}

export interface CommunityPluginSummary {
  fullName: string;
  name: string;
  description: string | null;
  htmlUrl: string;
  stars: number;
  topics: string[];
  defaultBranch: string;
  updatedAt: string;
}

export type CommunitySearchFetcher = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export class TarSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarSecurityError";
  }
}

export class TarFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarFormatError";
  }
}

export class ChecksumMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string, algorithm = "sha256") {
    super(`${algorithm.toUpperCase()} checksum mismatch: expected ${expected}, got ${actual}.`);
    this.name = "ChecksumMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

export class EngineIncompatibleError extends Error {
  readonly result: EngineCompatibilityResult;

  constructor(result: EngineCompatibilityResult) {
    super(result.reason ?? "Plugin engines.prismux is incompatible with host.");
    this.name = "EngineIncompatibleError";
    this.result = result;
  }
}

export class PermissionAuditRequiredError extends Error {
  readonly audit: PermissionAuditCard;

  constructor(audit: PermissionAuditCard) {
    const reasons: string[] = [];
    if (audit.modelVisible) {
      reasons.push("modelVisible=true");
    }
    if (audit.permissions.some((item) => item.permission === "hooks:intercept")) {
      reasons.push("hooks:intercept");
    }
    if (audit.permissions.some((item) => item.permission === "approvals:respond")) {
      reasons.push("approvals:respond");
    }
    if (audit.ignoredInstallScripts.length > 0) {
      reasons.push(`install scripts (${audit.ignoredInstallScripts.join(", ")})`);
    }
    super(
      `Plugin "${audit.pluginId}" requires explicit audit confirmation (confirmedAudit: true) due to: ${reasons.join(", ") || "elevated permissions"}.`,
    );
    this.name = "PermissionAuditRequiredError";
    this.audit = audit;
  }
}

export class PluginDeprecatedError extends Error {
  readonly pluginId: string;

  constructor(pluginId: string, noticeZh?: string) {
    super(noticeZh ?? `官方插件 "${pluginId}" 已停用（已被 Prismux 内置功能取代），无法继续安装。`);
    this.name = "PluginDeprecatedError";
    this.pluginId = pluginId;
  }
}

export class RegistryNetworkError extends Error {
  readonly url: string;

  constructor(url: string, message: string) {
    super(`Network error contacting registry (${url}): ${message}`);
    this.name = "RegistryNetworkError";
    this.url = url;
  }
}

export class RegistryHttpError extends Error {
  readonly url: string;
  readonly statusCode: number;

  constructor(url: string, statusCode: number, message?: string) {
    super(`Registry HTTP ${statusCode} for ${url}${message ? `: ${message}` : ""}`);
    this.name = "RegistryHttpError";
    this.url = url;
    this.statusCode = statusCode;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSafePluginId(pluginId: unknown): string {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new Error('plugin.manifest.json field "id" must be a non-empty string.');
  }
  if (!isSafePluginId(pluginId)) {
    throw new Error(`Unsafe or invalid plugin ID: "${pluginId}".`);
  }
  return pluginId;
}

/**
 * Builds a Chinese permission audit card for a plugin manifest and optional `package.json`.
 * Marks `severity: "warning"` and `requiresExplicitConfirmation: true` when `modelVisible === true`,
 * `permissions` includes `hooks:intercept`, or `packageJson.scripts` contains install lifecycle hooks.
 */
export function buildPermissionAuditCard(
  manifest: PluginManifest,
  packageJson?: PluginPackageJsonLike,
): PermissionAuditCard {
  const permissions: PermissionAuditItem[] = manifest.permissions.map((perm) => {
    const known = PERMISSION_LABELS_ZH[perm];
    if (known !== undefined) {
      return {
        permission: perm,
        labelZh: known.labelZh,
        elevated: known.elevated,
      };
    }
    return {
      permission: perm,
      labelZh: `自定义权限 (${perm})`,
      elevated: false,
    };
  });

  const warnings: string[] = [];
  const ignoredInstallScripts: string[] = [];

  if (manifest.modelVisible === true) {
    warnings.push(
      "该插件声明 modelVisible: true，可向大模型暴露工具或影响系统提示词，请二次确认后安装。",
    );
  }

  if (manifest.permissions.includes("hooks:intercept")) {
    warnings.push("该插件请求 hooks:intercept 高危权限，可拦截并改写代理工具调用执行链路。");
  }
  if (manifest.permissions.includes("approvals:respond")) {
    warnings.push(
      "该插件可读取工具审批内容，并代表你回传单次审批决定。仅安装你信任且已核验来源的插件。",
    );
  }

  if (isPlainRecord(packageJson?.scripts)) {
    for (const scriptName of INSTALL_LIFECYCLE_SCRIPT_NAMES) {
      const scriptValue = packageJson.scripts[scriptName];
      if (typeof scriptValue === "string" && scriptValue.trim().length > 0) {
        ignoredInstallScripts.push(scriptName);
      }
    }
    if (ignoredInstallScripts.length > 0) {
      warnings.push(
        `检测到包内含安装脚本 (${ignoredInstallScripts.join(", ")})，已由安全策略强制禁用且绝不会执行。`,
      );
    }
  }

  const requiresExplicitConfirmation =
    manifest.modelVisible === true ||
    manifest.permissions.includes("hooks:intercept") ||
    manifest.permissions.includes("approvals:respond") ||
    ignoredInstallScripts.length > 0;

  return {
    pluginId: manifest.id,
    version: manifest.version,
    severity: requiresExplicitConfirmation ? "warning" : "info",
    requiresExplicitConfirmation,
    modelVisible: manifest.modelVisible,
    permissions,
    warnings,
    ignoredInstallScripts,
  };
}

function readNullTerminatedUtf8(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nulIdx = slice.indexOf(0);
  const end = nulIdx === -1 ? slice.length : nulIdx;
  return slice.subarray(0, end).toString("utf8");
}

function verifyTarHeaderChecksum(header: Buffer): void {
  const expectedOctal = readNullTerminatedUtf8(header, 148, 8).trim();
  const expected = Number.parseInt(expectedOctal, 8);
  if (Number.isNaN(expected)) {
    throw new TarFormatError(`Invalid tar header checksum string: "${expectedOctal}".`);
  }

  let unsignedSum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  if (unsignedSum !== expected) {
    throw new TarFormatError(
      `Tar header checksum mismatch: expected ${expected}, computed ${unsignedSum}.`,
    );
  }
}

function parseOctalNumber(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const value = Number.parseInt(trimmed, 8);
  if (!Number.isFinite(value) || value < 0) {
    throw new TarFormatError(`Invalid octal number in tar header: "${raw}".`);
  }
  return value;
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  let pos = 0;
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos);
    if (spaceIdx === -1) {
      break;
    }
    const lenStr = buf.subarray(pos, spaceIdx).toString("ascii");
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > buf.length) {
      break;
    }
    const lineEnd = buf[pos + recLen - 1] === 0x0a ? pos + recLen - 1 : pos + recLen;
    const record = buf.subarray(spaceIdx + 1, lineEnd).toString("utf8");
    const eqIdx = record.indexOf("=");
    if (eqIdx !== -1) {
      const key = record.slice(0, eqIdx);
      const value = record.slice(eqIdx + 1);
      if (!isForbiddenProtoKey(key)) {
        attrs[key] = value;
      }
    }
    pos += recLen;
  }
  return attrs;
}

/**
 * Validates and normalizes a tar entry path strictly against Tar-Slip path traversal,
 * absolute paths, Windows drive paths, backslashes, and NUL bytes.
 */
export function normalizeAndValidateTarPath(rawPath: string, isDirectory: boolean): string | null {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new TarSecurityError("Tar entry path cannot be empty.");
  }
  if (rawPath.includes("\0")) {
    throw new TarSecurityError(`Tar entry path contains NUL byte: "${rawPath}".`);
  }
  if (rawPath.includes("\\")) {
    throw new TarSecurityError(`Tar entry path contains forbidden backslash: "${rawPath}".`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new TarSecurityError(`Absolute tar entry path is forbidden: "${rawPath}".`);
  }

  let candidate = rawPath;
  if (isDirectory && candidate.endsWith("/")) {
    candidate = candidate.slice(0, -1);
    if (candidate === "." || candidate === "") {
      return null;
    }
  }

  const segments = candidate.split("/");
  if (segments[0] === "." && segments.length > 1) {
    segments.shift();
  }
  if (segments.length === 1 && segments[0] === "." && isDirectory) {
    return null;
  }

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new TarSecurityError(
        `Tar-Slip path traversal or unsafe segment detected: "${rawPath}".`,
      );
    }
    if (FORBIDDEN_SEGMENT_CHARS_RE.test(segment)) {
      throw new TarSecurityError(
        `Tar entry path contains forbidden character or NTFS ADS colon: "${rawPath}".`,
      );
    }
    if (TRAILING_DOT_OR_SPACE_RE.test(segment)) {
      throw new TarSecurityError(
        `Tar entry path segment ends with forbidden trailing dot or space: "${rawPath}".`,
      );
    }
    if (WINDOWS_RESERVED_SEGMENT_RE.test(segment)) {
      throw new TarSecurityError(
        `Tar entry path contains forbidden Windows reserved device name: "${rawPath}".`,
      );
    }
  }

  return segments.join("/");
}

interface ExtractedArchiveStats {
  files: string[];
  dirs: string[];
}

/**
 * Streaming POSIX ustar / PAX / GNU-longname tar extractor that writes validated
 * regular files directly to `destDir` while rejecting symlinks, hardlinks, and Tar-Slip.
 */
async function extractSafeTarFromStream(
  tarInput: NodeStream.Readable,
  destDir: string,
  options?: {
    maxEntryBytes?: number;
    maxUncompressedBytes?: number;
    maxEntries?: number;
    gunzipMaxOutputBytes?: number;
  },
): Promise<ExtractedArchiveStats> {
  const maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxUncompressedBytes = options?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_TAR_ENTRIES;
  const resolvedDest = NodePath.resolve(destDir);
  await NodeFSP.mkdir(resolvedDest, { recursive: true });

  const extractedFiles: string[] = [];
  const extractedDirs: string[] = [];
  const createdDirs = new Set<string>([resolvedDest]);
  let totalTarBytes = 0;
  let totalEntries = 0;

  const ensureDir = async (dirPath: string): Promise<void> => {
    if (createdDirs.has(dirPath)) {
      return;
    }
    const stat = NodeFS.lstatSync(dirPath, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new TarSecurityError(`Staging directory path is a symlink: "${dirPath}".`);
    }
    await NodeFSP.mkdir(dirPath, { recursive: true });
    createdDirs.add(dirPath);
  };

  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let finishedZero = false;
  let state: "header" | "body" = "header";

  let currentType = "0";
  let currentPath: string | null = null;
  let currentRemainingSize = 0;
  let currentPaddingBytes = 0;
  let metaChunks: Buffer[] = [];
  let currentFileChunks: Buffer[] = [];

  let nextPaxAttrs: Record<string, string> = Object.create(null);
  const globalPaxAttrs: Record<string, string> = Object.create(null);
  let nextGnuLongName: string | null = null;

  const processBuffer = async (): Promise<void> => {
    while (true) {
      if (finishedZero) {
        pending = Buffer.alloc(0);
        return;
      }

      if (state === "header") {
        if (pending.length < TAR_BLOCK_SIZE) {
          return;
        }
        const header = pending.subarray(0, TAR_BLOCK_SIZE);
        pending = pending.subarray(TAR_BLOCK_SIZE);

        let isAllZero = true;
        for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
          if (header[i] !== 0) {
            isAllZero = false;
            break;
          }
        }
        if (isAllZero) {
          finishedZero = true;
          pending = Buffer.alloc(0);
          return;
        }

        verifyTarHeaderChecksum(header);

        const typeByte = header[156] ?? 0;
        const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);

        // Hardlinks ('1'), symlinks ('2'), devices/FIFOs ('3','4','6'), GNU longlink ('K') are strictly forbidden.
        if (
          typeflag === "1" ||
          typeflag === "2" ||
          typeflag === "3" ||
          typeflag === "4" ||
          typeflag === "6" ||
          typeflag === "K"
        ) {
          throw new TarSecurityError(
            `Forbidden tar entry type "${typeflag}" (symlinks, hardlinks, and special devices are blocked).`,
          );
        }

        if (
          typeflag !== "0" &&
          typeflag !== "5" &&
          typeflag !== "x" &&
          typeflag !== "g" &&
          typeflag !== "L"
        ) {
          throw new TarFormatError(`Unsupported tar entry type "${typeflag}".`);
        }

        const headerName = readNullTerminatedUtf8(header, 0, 100);
        const headerPrefix = readNullTerminatedUtf8(header, 345, 155);
        const headerSize = parseOctalNumber(readNullTerminatedUtf8(header, 124, 12));

        const combinedPax = { ...globalPaxAttrs, ...nextPaxAttrs };
        const paxSizeRaw = combinedPax["size"];
        const effectiveSize =
          paxSizeRaw !== undefined
            ? /^\d+$/.test(paxSizeRaw)
              ? Number.parseInt(paxSizeRaw, 10)
              : Number.NaN
            : headerSize;

        if (!Number.isInteger(effectiveSize) || effectiveSize < 0) {
          throw new TarFormatError(`Invalid tar entry size (${effectiveSize}).`);
        }
        if (effectiveSize > maxEntryBytes) {
          throw new TarFormatError(
            `Tar entry exceeds maximum allowed size (${effectiveSize} > ${maxEntryBytes}).`,
          );
        }
        if (
          (typeflag === "x" || typeflag === "g" || typeflag === "L") &&
          effectiveSize > DEFAULT_MAX_TAR_METADATA_BYTES
        ) {
          throw new TarFormatError(
            `Tar metadata entry exceeds maximum allowed size (${effectiveSize} > ${DEFAULT_MAX_TAR_METADATA_BYTES}).`,
          );
        }
        totalEntries += 1;
        if (totalEntries > maxEntries) {
          throw new TarFormatError(
            `Tar archive exceeds maximum allowed entry count (${maxEntries}).`,
          );
        }
        totalTarBytes += TAR_BLOCK_SIZE + effectiveSize;
        if (totalTarBytes > maxUncompressedBytes) {
          throw new TarFormatError(
            `Tar archive exceeds maximum allowed uncompressed size (${maxUncompressedBytes} bytes).`,
          );
        }

        const rawPath =
          nextGnuLongName ??
          combinedPax["path"] ??
          (headerPrefix.length > 0 ? `${headerPrefix}/${headerName}` : headerName);

        if (typeflag === "0" || typeflag === "5") {
          const normalized = normalizeAndValidateTarPath(rawPath, typeflag === "5");
          // Consume per-entry overrides only for real filesystem entries.
          nextPaxAttrs = Object.create(null);
          nextGnuLongName = null;
          currentPath = normalized;

          if (typeflag === "5") {
            if (normalized !== null) {
              const targetDir = NodePath.resolve(resolvedDest, normalized);
              const rel = NodePath.relative(resolvedDest, targetDir);
              if (rel.startsWith("..") || NodePath.isAbsolute(rel)) {
                throw new TarSecurityError(
                  `Directory path escaped staging directory: "${rawPath}".`,
                );
              }
              await ensureDir(targetDir);
              extractedDirs.push(normalized);
            }
          }
        } else {
          // 'x', 'g', 'L' metadata entries
          currentPath = null;
        }

        currentType = typeflag;
        currentRemainingSize = effectiveSize;
        const remainder = effectiveSize % TAR_BLOCK_SIZE;
        currentPaddingBytes = remainder === 0 ? 0 : TAR_BLOCK_SIZE - remainder;
        metaChunks = [];
        currentFileChunks = [];

        if (effectiveSize === 0 && currentPaddingBytes === 0) {
          if (currentType === "0" && currentPath !== null) {
            const targetFile = NodePath.resolve(resolvedDest, currentPath);
            const rel = NodePath.relative(resolvedDest, targetFile);
            if (rel.startsWith("..") || NodePath.isAbsolute(rel) || rel === "") {
              throw new TarSecurityError(`File path escaped staging directory: "${currentPath}".`);
            }
            await ensureDir(NodePath.dirname(targetFile));
            const existingTarget = NodeFS.lstatSync(targetFile, { throwIfNoEntry: false });
            if (existingTarget?.isSymbolicLink()) {
              throw new TarSecurityError(`Refusing to overwrite symlink target: "${currentPath}".`);
            }
            await NodeFSP.writeFile(targetFile, Buffer.alloc(0));
            extractedFiles.push(currentPath);
          }
          state = "header";
        } else {
          state = "body";
        }
        continue;
      }

      // state === "body"
      if (currentRemainingSize > 0) {
        if (pending.length === 0) {
          return;
        }
        const take = Math.min(currentRemainingSize, pending.length);
        const slice = pending.subarray(0, take);
        pending = pending.subarray(take);
        currentRemainingSize -= take;

        if (currentType === "x" || currentType === "g" || currentType === "L") {
          metaChunks.push(Buffer.from(slice));
        } else if (currentType === "0") {
          currentFileChunks.push(Buffer.from(slice));
        }

        if (currentRemainingSize === 0) {
          if (currentType === "x") {
            nextPaxAttrs = {
              ...nextPaxAttrs,
              ...parsePaxRecords(Buffer.concat(metaChunks)),
            };
          } else if (currentType === "g") {
            Object.assign(globalPaxAttrs, parsePaxRecords(Buffer.concat(metaChunks)));
          } else if (currentType === "L") {
            const longStr = Buffer.concat(metaChunks).toString("utf8");
            const nul = longStr.indexOf("\0");
            nextGnuLongName = nul === -1 ? longStr : longStr.slice(0, nul);
          } else if (currentType === "0" && currentPath !== null) {
            const targetFile = NodePath.resolve(resolvedDest, currentPath);
            const rel = NodePath.relative(resolvedDest, targetFile);
            if (rel.startsWith("..") || NodePath.isAbsolute(rel) || rel === "") {
              throw new TarSecurityError(`File path escaped staging directory: "${currentPath}".`);
            }
            await ensureDir(NodePath.dirname(targetFile));
            const existingTarget = NodeFS.lstatSync(targetFile, { throwIfNoEntry: false });
            if (existingTarget?.isSymbolicLink()) {
              throw new TarSecurityError(`Refusing to overwrite symlink target: "${currentPath}".`);
            }
            await NodeFSP.writeFile(targetFile, Buffer.concat(currentFileChunks));
            extractedFiles.push(currentPath);
          }
          metaChunks = [];
          currentFileChunks = [];
        }
        continue;
      }

      if (currentPaddingBytes > 0) {
        if (pending.length === 0) {
          return;
        }
        const skip = Math.min(currentPaddingBytes, pending.length);
        pending = pending.subarray(skip);
        currentPaddingBytes -= skip;
      }

      if (currentRemainingSize === 0 && currentPaddingBytes === 0) {
        state = "header";
      }
    }
  };

  const sink = new NodeStream.Writable({
    write(chunk: Buffer, _encoding, callback): void {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      void processBuffer().then(
        () => callback(),
        (err) => callback(err instanceof Error ? err : new Error(String(err))),
      );
    },
    final(callback): void {
      if (state === "body" || (!finishedZero && pending.length > 0)) {
        callback(new TarFormatError("Unexpected end of tar archive."));
        return;
      }
      callback();
    },
  });

  if (options?.gunzipMaxOutputBytes !== undefined) {
    const gunzip = NodeZlib.createGunzip({
      maxOutputLength: options.gunzipMaxOutputBytes,
    });
    await NodeStreamPromises.pipeline(tarInput, gunzip, sink);
  } else {
    await NodeStreamPromises.pipeline(tarInput, sink);
  }
  return { files: extractedFiles, dirs: extractedDirs };
}

interface StreamExtractResult {
  sha256: string;
  sha512: string;
  sha1: string;
  bytes: number;
  files: string[];
  dirs: string[];
}

/**
 * Streams a `.tar`, `.tgz`, or `.wb-plugin` archive directly from a `Readable` source
 * into `stagingDir` while computing SHA-256 / SHA-512 / SHA-1 hashes and enforcing
 * archive size caps + Tar-Slip / symlink defenses.
 */
async function streamArchiveToStaging(
  source: NodeStream.Readable,
  stagingDir: string,
  options: {
    maxArchiveBytes: number;
    maxUncompressedBytes: number;
  },
): Promise<StreamExtractResult> {
  const hash256 = NodeCrypto.createHash("sha256");
  const hash512 = NodeCrypto.createHash("sha512");
  const hash1 = NodeCrypto.createHash("sha1");
  let totalBytes = 0;

  const iterator = source[Symbol.asyncIterator]();
  const initialParts: Buffer[] = [];
  let initialLen = 0;

  try {
    while (initialLen < 2) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
      if (buf.length === 0) {
        continue;
      }
      totalBytes += buf.length;
      if (totalBytes > options.maxArchiveBytes) {
        throw new TarFormatError(
          `Archive exceeds maximum allowed compressed size (${options.maxArchiveBytes} bytes).`,
        );
      }
      hash256.update(buf);
      hash512.update(buf);
      hash1.update(buf);
      initialParts.push(buf);
      initialLen += buf.length;
    }

    if (initialLen === 0) {
      throw new TarFormatError("Plugin archive stream is empty.");
    }

    const headBuf = Buffer.concat(initialParts);
    const isGzip = headBuf.length >= 2 && headBuf[0] === 0x1f && headBuf[1] === 0x8b;

    async function* generateRawChunks(): AsyncGenerator<Buffer> {
      yield headBuf;
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          break;
        }
        const buf = Buffer.isBuffer(next.value)
          ? next.value
          : Buffer.from(next.value as Uint8Array);
        if (buf.length === 0) {
          continue;
        }
        totalBytes += buf.length;
        if (totalBytes > options.maxArchiveBytes) {
          throw new TarFormatError(
            `Archive exceeds maximum allowed compressed size (${options.maxArchiveBytes} bytes).`,
          );
        }
        hash256.update(buf);
        hash512.update(buf);
        hash1.update(buf);
        yield buf;
      }
    }

    const rawReadable = NodeStream.Readable.from(generateRawChunks());
    const stats = await extractSafeTarFromStream(rawReadable, stagingDir, {
      maxUncompressedBytes: options.maxUncompressedBytes,
      gunzipMaxOutputBytes: isGzip ? options.maxUncompressedBytes : undefined,
    });

    return {
      sha256: hash256.digest("hex"),
      sha512: hash512.digest("hex"),
      sha1: hash1.digest("hex"),
      bytes: totalBytes,
      files: stats.files,
      dirs: stats.dirs,
    };
  } finally {
    source.destroy();
  }
}

interface HttpResponseStream {
  statusCode: number;
  headers: NodeHttp.IncomingHttpHeaders;
  stream: NodeHttp.IncomingMessage;
  finalUrl: string;
}

export interface HttpStreamSecurityOptions {
  allowedHosts?: ReadonlySet<string>;
  allowInsecureLoopbackForTesting?: boolean;
}

function validateRemotePluginHttpUrl(
  rawUrl: string,
  security: HttpStreamSecurityOptions,
  previousProtocol?: string,
): URL {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new RegistryNetworkError(rawUrl, "Invalid URL.");
  }

  if (previousProtocol === "https:" && parsedUrl.protocol !== "https:") {
    throw new RegistryNetworkError(
      rawUrl,
      `HTTPS-to-${parsedUrl.protocol} redirect downgrade is forbidden.`,
    );
  }

  const allowLoopback = security.allowInsecureLoopbackForTesting === true;
  const host = parsedUrl.hostname.toLowerCase();
  const isLoopback = isLoopbackHostname(host);

  if (parsedUrl.protocol !== "https:") {
    if (!(parsedUrl.protocol === "http:" && allowLoopback && isLoopback)) {
      throw new RegistryNetworkError(
        rawUrl,
        `Insecure or unsupported protocol "${parsedUrl.protocol}" is forbidden (HTTPS required).`,
      );
    }
  }

  const allowedHosts = security.allowedHosts ?? DEFAULT_ALLOWED_REGISTRY_HOSTS;
  const hostAllowed = allowedHosts.has(host) || (allowLoopback && isLoopback);
  if (!hostAllowed) {
    throw new RegistryNetworkError(
      rawUrl,
      `Host "${host}" is not in the trusted registry/redirect allowlist.`,
    );
  }

  return parsedUrl;
}

function openHttpStream(
  rawUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  redirectsRemaining = 5,
  security: HttpStreamSecurityOptions = {},
  previousProtocol?: string,
): Promise<HttpResponseStream> {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsedUrl: URL;
    try {
      parsedUrl = validateRemotePluginHttpUrl(rawUrl, security, previousProtocol);
    } catch (err) {
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const transport = parsedUrl.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = transport.request(
      parsedUrl,
      {
        method: "GET",
        agent: false,
        headers: {
          "user-agent": "Prismux-Cordis-Kernel/0.1",
          connection: "close",
          ...headers,
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          statusCode === 301 ||
          statusCode === 302 ||
          statusCode === 303 ||
          statusCode === 307 ||
          statusCode === 308
        ) {
          res.resume();
          if (typeof location !== "string" || location.trim().length === 0) {
            rejectPromise(
              new RegistryHttpError(
                parsedUrl.toString(),
                statusCode,
                "Redirect response missing Location header.",
              ),
            );
            return;
          }
          if (redirectsRemaining <= 0) {
            rejectPromise(new RegistryNetworkError(rawUrl, "Too many redirects."));
            return;
          }
          let nextParsed: URL;
          try {
            nextParsed = new URL(location, parsedUrl);
          } catch {
            rejectPromise(
              new RegistryNetworkError(rawUrl, `Invalid redirect Location "${location}".`),
            );
            return;
          }
          const nextHeaders =
            nextParsed.origin === parsedUrl.origin
              ? headers
              : stripSensitiveRedirectHeaders(headers);
          openHttpStream(
            nextParsed.toString(),
            nextHeaders,
            timeoutMs,
            redirectsRemaining - 1,
            security,
            parsedUrl.protocol,
          ).then(resolvePromise, rejectPromise);
          return;
        }

        resolvePromise({
          statusCode,
          headers: res.headers,
          stream: res,
          finalUrl: parsedUrl.toString(),
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new RegistryNetworkError(rawUrl, `Request timed out after ${timeoutMs}ms.`));
    });

    req.on("error", (err) => {
      if (err instanceof RegistryNetworkError) {
        rejectPromise(err);
      } else {
        rejectPromise(new RegistryNetworkError(rawUrl, err.message));
      }
    });

    req.end();
  });
}

async function fetchJsonViaHttp(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  security: HttpStreamSecurityOptions = {},
): Promise<unknown> {
  const response = await openHttpStream(url, headers, timeoutMs, 5, security);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.stream.resume();
    throw new RegistryHttpError(url, response.statusCode);
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  const maxJsonBytes = 16 * 1024 * 1024;
  for await (const chunk of response.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += buf.length;
    if (bytes > maxJsonBytes) {
      response.stream.destroy();
      throw new RegistryHttpError(url, response.statusCode, "JSON payload too large.");
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON response from ${url}: ${message}`, { cause: error });
  }
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function parseNpmPackageSpec(spec: string): {
  name: string;
  rangeOrTag: string;
} {
  const trimmed = spec.trim();
  if (trimmed.length === 0) {
    throw new Error("Package specifier must be a non-empty string.");
  }

  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx <= 1) {
      throw new Error(`Invalid scoped npm package specifier: "${spec}".`);
    }
    const versionAtIdx = trimmed.indexOf("@", slashIdx + 1);
    if (versionAtIdx === -1) {
      return { name: trimmed, rangeOrTag: "latest" };
    }
    const name = trimmed.slice(0, versionAtIdx);
    const rangeOrTag = trimmed.slice(versionAtIdx + 1).trim() || "latest";
    return { name, rangeOrTag };
  }

  const atIdx = trimmed.indexOf("@");
  if (atIdx === -1) {
    return { name: trimmed, rangeOrTag: "latest" };
  }
  const name = trimmed.slice(0, atIdx);
  const rangeOrTag = trimmed.slice(atIdx + 1).trim() || "latest";
  return { name, rangeOrTag };
}

function encodeNpmPackageUrlSegment(name: string): string {
  if (name.startsWith("@")) {
    const slashIdx = name.indexOf("/");
    const scope = name.slice(1, slashIdx);
    const pkg = name.slice(slashIdx + 1);
    return `@${encodeURIComponent(scope)}%2F${encodeURIComponent(pkg)}`;
  }
  return encodeURIComponent(name);
}

interface NpmPackumentVersion {
  version?: string;
  engines?: Record<string, unknown>;
  dist?: {
    tarball?: string;
    shasum?: string;
    integrity?: string;
  };
}

function resolvePackumentVersion(
  packument: Record<string, unknown>,
  rangeOrTag: string,
): { version: string; versionDoc: NpmPackumentVersion } {
  const distTags = isPlainRecord(packument["dist-tags"]) ? packument["dist-tags"] : {};
  const versionsObj = isPlainRecord(packument["versions"]) ? packument["versions"] : null;

  if (versionsObj === null) {
    throw new Error('Invalid npm packument: missing "versions" map.');
  }

  const tagVersion = distTags[rangeOrTag];
  if (typeof tagVersion === "string" && isPlainRecord(versionsObj[tagVersion])) {
    return {
      version: tagVersion,
      versionDoc: versionsObj[tagVersion] as NpmPackumentVersion,
    };
  }

  if (isPlainRecord(versionsObj[rangeOrTag])) {
    return {
      version: rangeOrTag,
      versionDoc: versionsObj[rangeOrTag] as NpmPackumentVersion,
    };
  }

  const matchingVersions = Object.keys(versionsObj)
    .filter((ver) => parseSemver(ver) !== null && satisfiesSemverRange(ver, rangeOrTag))
    .sort((a, b) => compareSemver(b, a));

  const best = matchingVersions[0];
  if (best !== undefined && isPlainRecord(versionsObj[best])) {
    return {
      version: best,
      versionDoc: versionsObj[best] as NpmPackumentVersion,
    };
  }

  throw new Error(`No version matching "${rangeOrTag}" found in npm packument.`);
}

interface ParsedSriCheck {
  algorithm: "sha512" | "sha256";
  expectedHex: string;
}

function parseAndValidateIntegrityExpectations(expected: {
  expectedSha256?: string;
  integrity?: string;
  shasum?: string;
  requireStrongIntegrity?: boolean;
}): {
  expectedSha256?: string;
  sriChecks: ParsedSriCheck[];
  expectedSha1?: string;
} {
  let normalizedSha256: string | undefined;
  const sriChecks: ParsedSriCheck[] = [];
  let normalizedSha1: string | undefined;

  if (expected.expectedSha256 !== undefined) {
    const trimmed = expected.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(trimmed)) {
      throw new Error(`Invalid expectedSha256 checksum: must be a 64-char hex SHA-256 string.`);
    }
    normalizedSha256 = trimmed;
  }

  if (typeof expected.integrity === "string" && expected.integrity.trim().length > 0) {
    const tokens = expected.integrity.trim().split(/\s+/);
    for (const token of tokens) {
      const dashIdx = token.indexOf("-");
      if (dashIdx <= 0) {
        throw new Error(`Invalid SRI integrity format: "${token}".`);
      }
      const algorithm = token.slice(0, dashIdx).toLowerCase();
      const rawDigest = token.slice(dashIdx + 1);
      if (algorithm !== "sha512" && algorithm !== "sha256") {
        throw new Error(
          `Unsupported SRI hash algorithm "${algorithm}" in integrity "${token}". Only sha512 and sha256 are allowed.`,
        );
      }
      if (rawDigest.length === 0 || !BASE64_DIGEST_RE.test(rawDigest)) {
        throw new Error(`Malformed ${algorithm} SRI digest in "${token}".`);
      }
      const decoded = Buffer.from(rawDigest, "base64");
      const expectedBytes = algorithm === "sha512" ? 64 : 32;
      if (decoded.byteLength !== expectedBytes) {
        throw new Error(
          `Invalid ${algorithm} SRI digest byte length (${decoded.byteLength}, expected ${expectedBytes}) in "${token}".`,
        );
      }
      sriChecks.push({
        algorithm,
        expectedHex: decoded.toString("hex"),
      });
    }
  } else if (expected.integrity !== undefined && expected.integrity.trim().length === 0) {
    if (expected.requireStrongIntegrity && normalizedSha256 === undefined) {
      throw new Error(
        "Remote plugin tarball is missing valid SRI integrity (sha512/sha256) or explicit expectedSha256.",
      );
    }
  }

  if (typeof expected.shasum === "string" && expected.shasum.trim().length > 0) {
    const trimmedSha1 = expected.shasum.trim().toLowerCase();
    if (!SHA1_HEX_RE.test(trimmedSha1)) {
      throw new Error(`Invalid shasum value: expected 40-char hex SHA-1.`);
    }
    normalizedSha1 = trimmedSha1;
  }

  if (
    expected.requireStrongIntegrity === true &&
    normalizedSha256 === undefined &&
    sriChecks.length === 0
  ) {
    throw new Error(
      "Refusing to install remote plugin tarball without valid SRI integrity (sha512/sha256) or explicit expectedSha256.",
    );
  }

  return {
    ...(normalizedSha256 !== undefined ? { expectedSha256: normalizedSha256 } : {}),
    sriChecks,
    ...(normalizedSha1 !== undefined ? { expectedSha1: normalizedSha1 } : {}),
  };
}

function verifyExtractedIntegrity(
  actual: StreamExtractResult,
  expected: {
    expectedSha256?: string;
    integrity?: string;
    shasum?: string;
    requireStrongIntegrity?: boolean;
  },
): void {
  const parsed = parseAndValidateIntegrityExpectations(expected);

  if (parsed.expectedSha256 !== undefined) {
    if (actual.sha256.toLowerCase() !== parsed.expectedSha256) {
      throw new ChecksumMismatchError(parsed.expectedSha256, actual.sha256, "sha256");
    }
  }

  for (const check of parsed.sriChecks) {
    const actualHex = check.algorithm === "sha512" ? actual.sha512 : actual.sha256;
    if (actualHex !== check.expectedHex) {
      throw new ChecksumMismatchError(check.expectedHex, actualHex, check.algorithm);
    }
  }

  if (parsed.expectedSha1 !== undefined) {
    if (actual.sha1.toLowerCase() !== parsed.expectedSha1) {
      throw new ChecksumMismatchError(parsed.expectedSha1, actual.sha1, "sha1");
    }
  }
}

function readJsonFileRecord(filePath: string, label: string): Record<string, unknown> {
  if (!NodeFS.existsSync(filePath)) {
    throw new Error(`Plugin archive is missing required ${label}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${label}: ${message}`, { cause: error });
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed;
}

function validateExtractedManifest(raw: Record<string, unknown>): PluginManifest {
  const id = validateSafePluginId(raw["id"]);
  const versionRaw = raw["version"];
  if (typeof versionRaw !== "string" || parseSemver(versionRaw) === null) {
    throw new Error(
      `plugin.manifest.json field "version" must be a valid SemVer 2.0 string, got "${String(versionRaw)}".`,
    );
  }
  const realmsRaw = raw["realms"];
  if (
    !Array.isArray(realmsRaw) ||
    realmsRaw.length === 0 ||
    !realmsRaw.every((item): item is PluginRealm => item === "daemon" || item === "ui")
  ) {
    throw new Error(
      'plugin.manifest.json field "realms" must be a non-empty array of "daemon" | "ui".',
    );
  }
  const permissionsRaw = raw["permissions"];
  if (
    !Array.isArray(permissionsRaw) ||
    !permissionsRaw.every((item): item is string => typeof item === "string")
  ) {
    throw new Error('plugin.manifest.json field "permissions" must be a string array.');
  }
  const modelVisibleRaw = raw["modelVisible"];
  if (typeof modelVisibleRaw !== "boolean") {
    throw new Error('plugin.manifest.json field "modelVisible" must be a boolean.');
  }
  const uiRaw = raw["ui"];
  if (uiRaw !== undefined && uiRaw !== "components") {
    throw new Error(
      `plugin.manifest.json field "ui" only supports "components" when specified, got "${String(uiRaw)}".`,
    );
  }

  let iconPath: string | undefined;
  const iconRaw = raw["icon"];
  if (iconRaw !== undefined) {
    if (typeof iconRaw !== "string") {
      throw new Error('plugin.manifest.json field "icon" must be a relative image path string.');
    }
    const trimmedIcon = iconRaw.trim();
    if (
      trimmedIcon.length === 0 ||
      trimmedIcon.length > 128 ||
      trimmedIcon.startsWith("/") ||
      trimmedIcon.includes("\\") ||
      trimmedIcon.includes("\0") ||
      trimmedIcon.split("/").some((seg) => seg === "" || seg === "." || seg === "..") ||
      !/\.(png|webp|svg|jpe?g)$/i.test(trimmedIcon)
    ) {
      throw new Error(
        `plugin.manifest.json field "icon" must be a safe relative image path (.png/.webp/.svg/.jpg), got "${trimmedIcon}".`,
      );
    }
    iconPath = trimmedIcon;
  }

  let settingsEntry: PluginManifest["settingsEntry"];
  const rawSettingsEntry = raw["settingsEntry"];
  if (rawSettingsEntry !== undefined) {
    if (!isPlainRecord(rawSettingsEntry)) {
      throw new Error('plugin.manifest.json field "settingsEntry" must be an object.');
    }
    const slot = rawSettingsEntry["slot"];
    const title = rawSettingsEntry["title"];
    const routeSlug = rawSettingsEntry["routeSlug"];
    if (slot !== "settings-sidebar-footer") {
      throw new Error(
        `plugin.manifest.json settingsEntry.slot only supports "settings-sidebar-footer", got "${String(slot)}".`,
      );
    }
    if (typeof title !== "string" || title.trim().length === 0 || title.length > 64) {
      throw new Error(
        "plugin.manifest.json settingsEntry.title must be a non-empty string (<= 64 chars).",
      );
    }
    if (typeof routeSlug !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(routeSlug.trim())) {
      throw new Error(
        `plugin.manifest.json settingsEntry.routeSlug must match /^[a-z0-9][a-z0-9-]{0,63}$/, got "${String(routeSlug)}".`,
      );
    }
    const subtitle =
      typeof rawSettingsEntry["subtitle"] === "string" &&
      rawSettingsEntry["subtitle"].trim().length > 0
        ? rawSettingsEntry["subtitle"].trim().slice(0, 120)
        : undefined;
    const icon =
      rawSettingsEntry["icon"] === "plugin-icon" ||
      rawSettingsEntry["icon"] === "prismux-app" ||
      rawSettingsEntry["icon"] === "puzzle"
        ? rawSettingsEntry["icon"]
        : undefined;
    const statusRoute = rawSettingsEntry["statusRoute"];
    if (statusRoute !== undefined && !isPluginStatusRoute(id, statusRoute)) {
      throw new Error("插件的状态地址必须属于自身的运行时路由。");
    }
    settingsEntry = {
      slot: "settings-sidebar-footer",
      title: title.trim(),
      routeSlug: routeSlug.trim(),
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(statusRoute !== undefined ? { statusRoute } : {}),
    };
  }

  return {
    id,
    version: versionRaw.trim(),
    ...(iconPath !== undefined ? { icon: iconPath } : {}),
    realms: [...realmsRaw],
    permissions: [...permissionsRaw],
    modelVisible: modelVisibleRaw,
    ...(isPlainRecord(raw["behaviors"])
      ? { behaviors: raw["behaviors"] as PluginManifest["behaviors"] }
      : {}),
    ...(settingsEntry !== undefined ? { settingsEntry } : {}),
    ...(uiRaw === "components" ? { ui: "components" as const } : {}),
  } as PluginManifest;
}

function resolvePluginRootInStaging(stagingDir: string, extractedFiles: readonly string[]): string {
  if (extractedFiles.length === 0) {
    throw new TarFormatError("Plugin archive contains no regular files.");
  }

  const allInsidePackageDir = extractedFiles.every((filePath) => filePath.startsWith("package/"));
  const packagedDir = NodePath.join(stagingDir, "package");
  if (
    allInsidePackageDir &&
    NodeFS.existsSync(NodePath.join(packagedDir, "package.json")) &&
    !NodeFS.existsSync(NodePath.join(stagingDir, "package.json"))
  ) {
    return packagedDir;
  }
  return stagingDir;
}

function isFallbackEligibleError(error: unknown): boolean {
  if (error instanceof RegistryNetworkError) {
    return true;
  }
  if (
    error instanceof RegistryHttpError &&
    (error.statusCode >= 500 ||
      error.statusCode === 404 ||
      error.statusCode === 408 ||
      error.statusCode === 429)
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves the primary/fallback npm registry order for a given network route preference.
 * - `domestic`: `npmmirror` first, `npmjs` fallback
 * - `global` / `auto` (static default): `npmjs` first, `npmmirror` fallback
 */
export function resolveRegistryOrder(
  preference: NetworkRoutePreference = "auto",
  primaryOverride?: string,
  fallbackOverride?: string,
): RegistryOrderResolution {
  const globalUrl = normalizeBaseUrl(primaryOverride ?? DEFAULT_REGISTRY_URL);
  const domesticUrl = normalizeBaseUrl(fallbackOverride ?? DEFAULT_FALLBACK_REGISTRY_URL);

  const primary = preference === "domestic" ? domesticUrl : globalUrl;
  const fallback = preference === "domestic" ? globalUrl : domesticUrl;
  const order = fallback.length === 0 || fallback === primary ? [primary] : [primary, fallback];

  return {
    preference,
    primary,
    fallback,
    order,
  };
}

function buildRegistryAllowedHosts(
  urls: readonly (string | undefined)[],
  allowInsecureLoopbackForTesting: boolean,
): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_REGISTRY_HOSTS);
  for (const raw of urls) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      continue;
    }
    try {
      const parsed = new URL(raw.trim());
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === "https:" ||
        (allowInsecureLoopbackForTesting && parsed.protocol === "http:" && isLoopbackHostname(host))
      ) {
        allowed.add(host);
      }
    } catch {
      // Invalid URL will be rejected by validateRemotePluginHttpUrl
    }
  }
  return allowed;
}

async function probeSingleRegistry(
  id: PluginRegistryId,
  baseUrl: string,
  probePath: string,
  timeoutMs: number,
  headers: Record<string, string>,
  security: HttpStreamSecurityOptions = {},
): Promise<PluginRegistryProbeEntry> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const normalizedPath = probePath.startsWith("/") ? probePath : `/${probePath}`;
  const targetUrl = `${normalizedBase}${normalizedPath}`;
  const startedAt = performance.now();

  try {
    const response = await openHttpStream(
      targetUrl,
      {
        accept: "application/json",
        ...headers,
      },
      timeoutMs,
      3,
      security,
    );
    response.stream.resume();
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const reachable = response.statusCode >= 200 && response.statusCode < 400;
    return {
      id,
      url: normalizedBase,
      reachable,
      statusCode: response.statusCode,
      latencyMs,
      ...(reachable ? {} : { error: `HTTP ${response.statusCode}` }),
    };
  } catch (error) {
    return {
      id,
      url: normalizedBase,
      reachable: false,
      statusCode: null,
      latencyMs: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Concurrently probes `registry.npmjs.org` and `registry.npmmirror.com` (or custom URLs)
 * and ranks the fastest reachable registry first, keeping the other as automatic fallback.
 */
export async function probePluginRegistries(
  options?: ProbePluginRegistriesOptions,
): Promise<PluginRegistryProbeReport> {
  const npmRegistryUrl = normalizeBaseUrl(options?.npmRegistryUrl ?? DEFAULT_REGISTRY_URL);
  const npmMirrorRegistryUrl = normalizeBaseUrl(
    options?.npmMirrorRegistryUrl ?? DEFAULT_FALLBACK_REGISTRY_URL,
  );
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const probePath = options?.probePath ?? "/";
  const headers = options?.headers ?? {};
  const allowLoopback = options?.allowInsecureLoopbackForTesting === true;
  const security: HttpStreamSecurityOptions = {
    allowedHosts: buildRegistryAllowedHosts([npmRegistryUrl, npmMirrorRegistryUrl], allowLoopback),
    allowInsecureLoopbackForTesting: allowLoopback,
  };

  const [npmjsProbe, mirrorProbe] = await Promise.all([
    probeSingleRegistry("npmjs", npmRegistryUrl, probePath, timeoutMs, headers, security),
    probeSingleRegistry("npmmirror", npmMirrorRegistryUrl, probePath, timeoutMs, headers, security),
  ]);

  let recommended: PluginRegistryProbeEntry = npmjsProbe;
  let fallback: PluginRegistryProbeEntry = mirrorProbe;

  if (npmjsProbe.reachable && mirrorProbe.reachable) {
    const npmLatency = npmjsProbe.latencyMs ?? Number.POSITIVE_INFINITY;
    const mirrorLatency = mirrorProbe.latencyMs ?? Number.POSITIVE_INFINITY;
    if (mirrorLatency < npmLatency) {
      recommended = mirrorProbe;
      fallback = npmjsProbe;
    }
  } else if (mirrorProbe.reachable && !npmjsProbe.reachable) {
    recommended = mirrorProbe;
    fallback = npmjsProbe;
  }

  return {
    probedAt: Date.now(),
    recommendedRegistryId: recommended.id,
    recommendedUrl: recommended.url,
    fallbackUrl: fallback.url,
    order: [recommended.url, fallback.url],
    registries: [npmjsProbe, mirrorProbe],
  };
}

/**
 * Queries GitHub repositories by topic (default `"prismux-plugin"`) for community plugin discovery.
 */
export async function searchCommunityPlugins(
  topic: string = BRAND.githubTopic,
  fetcher?: CommunitySearchFetcher,
  options?: {
    githubApiBaseUrl?: string;
    perPage?: number;
    timeoutMs?: number;
    allowInsecureLoopbackForTesting?: boolean;
  },
): Promise<CommunityPluginSummary[]> {
  const cleanTopic = topic.trim() || BRAND.githubTopic;
  const baseUrl = normalizeBaseUrl(options?.githubApiBaseUrl ?? DEFAULT_GITHUB_API_URL);
  const perPage = options?.perPage ?? 20;
  const url = `${baseUrl}/search/repositories?q=${encodeURIComponent(`topic:${cleanTopic}`)}&sort=stars&order=desc&per_page=${perPage}`;
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "Prismux-Cordis-Kernel/0.1",
  };

  let payload: unknown;
  if (fetcher !== undefined) {
    const res = await fetcher(url, { headers });
    if (!res.ok) {
      throw new RegistryHttpError(url, res.status);
    }
    payload = await res.json();
  } else {
    const allowLoopback = options?.allowInsecureLoopbackForTesting === true;
    const allowedHosts = new Set<string>(["api.github.com"]);
    try {
      const parsedBase = new URL(baseUrl);
      const host = parsedBase.hostname.toLowerCase();
      if (
        parsedBase.protocol === "https:" ||
        (allowLoopback && parsedBase.protocol === "http:" && isLoopbackHostname(host))
      ) {
        allowedHosts.add(host);
      }
    } catch {
      // Invalid URL rejected by fetchJsonViaHttp
    }
    payload = await fetchJsonViaHttp(
      url,
      headers,
      options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      {
        allowedHosts,
        allowInsecureLoopbackForTesting: allowLoopback,
      },
    );
  }

  if (!isPlainRecord(payload) || !Array.isArray(payload["items"])) {
    throw new Error("Invalid GitHub topic search response format.");
  }

  const results: CommunityPluginSummary[] = [];
  for (const item of payload["items"]) {
    if (!isPlainRecord(item)) {
      continue;
    }
    results.push({
      fullName: String(item["full_name"] ?? ""),
      name: String(item["name"] ?? ""),
      description: typeof item["description"] === "string" ? item["description"] : null,
      htmlUrl: String(item["html_url"] ?? ""),
      stars: typeof item["stargazers_count"] === "number" ? item["stargazers_count"] : 0,
      topics: Array.isArray(item["topics"])
        ? item["topics"].filter((t): t is string => typeof t === "string")
        : [],
      defaultBranch: String(item["default_branch"] ?? "main"),
      updatedAt: String(item["updated_at"] ?? ""),
    });
  }
  return results;
}

/**
 * Dual-track, scriptless, git-free streaming plugin installer implementing `StreamingNpmInstaller`.
 * - Track 1: Official catalog (`catalog/official.json`) with mandatory SHA-256 verification.
 * - Track 2: Streaming npm tarball install with automatic fallback mirror (`npmmirror`) and zero script execution.
 * Enforces top-level `engines.prismux` SemVer compatibility, `modelVisible` audit confirmation, and `distribution: "managed"`.
 */
export class CordisStreamingInstaller implements StreamingNpmInstaller {
  private readonly pluginsDir: string;
  private readonly pluginDataRoot: string;
  private readonly hostVersion: string;
  private readonly defaultRegistryUrl: string;
  private readonly defaultFallbackRegistryUrl: string;
  private readonly networkPreference: NetworkRoutePreference | undefined;
  private readonly hasCustomRegistries: boolean;
  private readonly githubApiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly maxArchiveBytes: number;
  private readonly maxUncompressedBytes: number;
  private readonly allowInsecureLoopbackForTesting: boolean;

  constructor(options: CordisStreamingInstallerOptions) {
    if (typeof options.pluginsDir !== "string" || options.pluginsDir.trim().length === 0) {
      throw new Error("pluginsDir must be a non-empty string.");
    }
    if (parseSemver(options.hostVersion) === null) {
      throw new Error(`Invalid hostVersion SemVer 2.0 string: "${options.hostVersion}".`);
    }

    this.pluginsDir = NodePath.resolve(options.pluginsDir);
    this.pluginDataRoot =
      options.pluginDataRoot && options.pluginDataRoot.trim().length > 0
        ? NodePath.resolve(options.pluginDataRoot)
        : derivePluginDataRootFromPluginsDir(this.pluginsDir);
    this.hostVersion = options.hostVersion;
    this.defaultRegistryUrl = normalizeBaseUrl(options.defaultRegistryUrl ?? DEFAULT_REGISTRY_URL);
    this.defaultFallbackRegistryUrl = normalizeBaseUrl(
      options.defaultFallbackRegistryUrl ?? DEFAULT_FALLBACK_REGISTRY_URL,
    );
    this.networkPreference = options.networkPreference;
    this.hasCustomRegistries =
      options.defaultRegistryUrl !== undefined || options.defaultFallbackRegistryUrl !== undefined;
    this.githubApiBaseUrl = normalizeBaseUrl(options.githubApiBaseUrl ?? DEFAULT_GITHUB_API_URL);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
    this.maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
    this.allowInsecureLoopbackForTesting = options.allowInsecureLoopbackForTesting === true;
  }

  async probeRegistries(
    options?: ProbePluginRegistriesOptions,
  ): Promise<PluginRegistryProbeReport> {
    return probePluginRegistries({
      npmRegistryUrl: options?.npmRegistryUrl ?? this.defaultRegistryUrl,
      npmMirrorRegistryUrl: options?.npmMirrorRegistryUrl ?? this.defaultFallbackRegistryUrl,
      timeoutMs: options?.timeoutMs ?? Math.min(this.requestTimeoutMs, 5_000),
      headers: options?.headers,
      probePath: options?.probePath,
      allowInsecureLoopbackForTesting:
        options?.allowInsecureLoopbackForTesting ?? this.allowInsecureLoopbackForTesting,
    });
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  getPluginDataRoot(): string {
    return this.pluginDataRoot;
  }

  getPluginDataDir(pluginId: string): string {
    const safeId = validateSafePluginId(pluginId);
    const resolved = resolvePluginDataDir(safeId, {
      pluginDataRoot: this.pluginDataRoot,
    });
    if (!resolved) {
      throw new Error(`Unable to resolve plugin data dir for "${safeId}".`);
    }
    return resolved;
  }

  async loadOfficialCatalog(catalogPath: string): Promise<OfficialPluginCatalog> {
    const resolved = NodePath.resolve(catalogPath);
    if (!NodeFS.existsSync(resolved)) {
      throw new Error(`Official plugin catalog not found: ${resolved}`);
    }
    const raw = JSON.parse(NodeFS.readFileSync(resolved, "utf8")) as unknown;
    if (!isPlainRecord(raw) || raw["schemaVersion"] !== 1 || !Array.isArray(raw["plugins"])) {
      throw new Error(`Invalid official plugin catalog schema: ${resolved}`);
    }
    return raw as unknown as OfficialPluginCatalog;
  }

  async installOfficialEntry(
    entry: OfficialPluginCatalogEntry,
    archiveBytes: Uint8Array,
    options?: OfficialInstallOptions,
  ): Promise<InstalledPluginDetails> {
    if (entry.status === "deprecated") {
      throw new PluginDeprecatedError(entry.id);
    }

    const hostVersion = options?.hostVersion ?? this.hostVersion;
    const expectedSha = entry.sha256?.trim().toLowerCase() ?? "";
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new Error(`Official plugin "${entry.id}" is missing a valid 64-char SHA-256 checksum.`);
    }

    const buf = Buffer.isBuffer(archiveBytes) ? archiveBytes : Buffer.from(archiveBytes);
    const actualSha = NodeCrypto.createHash("sha256").update(buf).digest("hex");
    if (actualSha !== expectedSha) {
      throw new ChecksumMismatchError(expectedSha, actualSha, "sha256");
    }

    if (entry.bytes !== undefined && entry.bytes !== null && buf.byteLength !== entry.bytes) {
      throw new Error(
        `Official plugin "${entry.id}" archive byte length mismatch: expected ${entry.bytes}, got ${buf.byteLength}.`,
      );
    }

    const entryEngineResult = checkTopLevelEngineCompatibility(entry.engines, hostVersion);
    if (!entryEngineResult.compatible) {
      throw new EngineIncompatibleError(entryEngineResult);
    }

    const details = await this.installFromReadable(NodeStream.Readable.from([buf]), {
      packageNameHint: entry.packageName,
      expectedSha256: expectedSha,
      expectedPluginId: entry.id,
      expectedPackageName: entry.packageName,
      expectedVersion: entry.version,
      confirmedAudit: options?.confirmedAudit,
      preserveDisabled: options?.preserveDisabled,
      hostVersion,
    });
    return options?.sourceUsed !== undefined
      ? { ...details, sourceUsed: options.sourceUsed }
      : details;
  }

  /**
   * Installs a local `.wb-plugin` or `.tgz` archive buffer directly without requiring
   * an official catalog entry, while still enforcing Tar-Slip protection, zero install
   * scripts, top-level `engines.prismux` compatibility, `modelVisible` audit, and
   * `distribution: "managed"`.
   */
  async installLocalArchive(
    archiveBytes: Uint8Array,
    options?: LocalArchiveInstallOptions,
  ): Promise<InstalledPluginDetails> {
    const buf = Buffer.isBuffer(archiveBytes) ? archiveBytes : Buffer.from(archiveBytes);
    if (buf.byteLength === 0) {
      throw new TarFormatError("Local plugin archive is empty.");
    }
    const hostVersion = options?.hostVersion ?? this.hostVersion;
    const details = await this.installFromReadable(NodeStream.Readable.from([buf]), {
      packageNameHint: options?.fileName?.trim() || "local-plugin.wb-plugin",
      expectedSha256: options?.expectedSha256,
      expectedPluginId: options?.expectedPluginId,
      confirmedAudit: options?.confirmedAudit,
      preserveDisabled: options?.preserveDisabled,
      hostVersion,
    });
    return {
      ...details,
      sourceUsed: "local-archive",
    };
  }

  async installFromNpm(options: StreamingInstallOptions): Promise<InstalledPluginDetails> {
    const hostVersion = options.hostVersion ?? this.hostVersion;
    const specInput = options.packageNameOrTarball.trim();

    if (
      /^file:/i.test(specInput) ||
      NodePath.isAbsolute(specInput) ||
      /^[A-Za-z]:[\\/]/.test(specInput) ||
      specInput.includes("\\") ||
      specInput === "." ||
      specInput === ".." ||
      specInput.startsWith("./") ||
      specInput.startsWith("../") ||
      NodeFS.existsSync(specInput)
    ) {
      throw new Error(
        "Local filesystem paths and file:// URLs are forbidden in installFromNpm; use installLocalArchive with archive bytes instead.",
      );
    }

    if (/^https?:\/\//i.test(specInput)) {
      const allowedHosts = buildRegistryAllowedHosts(
        [
          options.registryUrl,
          options.fallbackRegistryUrl,
          this.defaultRegistryUrl,
          this.defaultFallbackRegistryUrl,
        ],
        this.allowInsecureLoopbackForTesting,
      );
      return this.installFromHttpTarballUrl(specInput, {
        expectedSha256: options.expectedSha256,
        expectedInnerSha256: options.expectedInnerSha256,
        expectedPluginId: options.expectedPluginId,
        expectedPackageName: options.expectedPackageName,
        expectedVersion: options.expectedVersion,
        forbiddenPluginIds: options.forbiddenPluginIds,
        forbiddenPackageNames: options.forbiddenPackageNames,
        confirmedAudit: options.confirmedAudit,
        preserveDisabled: options.preserveDisabled,
        hostVersion,
        headers: options.headers,
        packageNameHint: specInput,
        security: {
          allowedHosts,
          allowInsecureLoopbackForTesting: this.allowInsecureLoopbackForTesting,
        },
      });
    }

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specInput)) {
      throw new RegistryNetworkError(
        specInput,
        `Unsupported or forbidden URI scheme in "${specInput}".`,
      );
    }

    const parsedSpec = parseNpmPackageSpec(specInput);
    const baseGlobal = normalizeBaseUrl(options.registryUrl ?? this.defaultRegistryUrl);
    const baseDomestic = normalizeBaseUrl(
      options.fallbackRegistryUrl ?? this.defaultFallbackRegistryUrl,
    );
    const hasExplicitDifferentRegistry =
      options.registryUrl !== undefined &&
      normalizeBaseUrl(options.registryUrl) !== this.defaultRegistryUrl;
    const effectivePreference = options.networkPreference ?? this.networkPreference;

    let primaryRegistry = baseGlobal;
    let fallbackRegistry = baseDomestic;

    if (hasExplicitDifferentRegistry && options.networkPreference === undefined) {
      primaryRegistry = baseGlobal;
      fallbackRegistry = baseDomestic;
    } else if (effectivePreference === "domestic" || effectivePreference === "global") {
      const resolved = resolveRegistryOrder(effectivePreference, baseGlobal, baseDomestic);
      primaryRegistry = resolved.primary;
      fallbackRegistry = resolved.fallback;
    } else if (effectivePreference === "auto" || !this.hasCustomRegistries) {
      const probe = await probePluginRegistries({
        npmRegistryUrl: baseGlobal,
        npmMirrorRegistryUrl: baseDomestic,
        timeoutMs: Math.min(this.requestTimeoutMs, 5_000),
        headers: options.headers,
        allowInsecureLoopbackForTesting: this.allowInsecureLoopbackForTesting,
      });
      primaryRegistry = probe.recommendedUrl;
      fallbackRegistry = probe.fallbackUrl;
    }

    try {
      const details = await this.installFromRegistryBase(primaryRegistry, parsedSpec, {
        expectedSha256: options.expectedSha256,
        expectedInnerSha256: options.expectedInnerSha256,
        expectedPluginId: options.expectedPluginId,
        expectedPackageName: options.expectedPackageName,
        expectedVersion: options.expectedVersion,
        forbiddenPluginIds: options.forbiddenPluginIds,
        forbiddenPackageNames: options.forbiddenPackageNames,
        confirmedAudit: options.confirmedAudit,
        preserveDisabled: options.preserveDisabled,
        hostVersion,
        headers: options.headers,
      });
      return {
        ...details,
        registryUsed: primaryRegistry,
        usedFallbackRegistry: false,
      };
    } catch (primaryError) {
      if (
        !isFallbackEligibleError(primaryError) ||
        fallbackRegistry.length === 0 ||
        fallbackRegistry === primaryRegistry
      ) {
        throw primaryError;
      }

      const details = await this.installFromRegistryBase(fallbackRegistry, parsedSpec, {
        expectedSha256: options.expectedSha256,
        expectedInnerSha256: options.expectedInnerSha256,
        expectedPluginId: options.expectedPluginId,
        expectedPackageName: options.expectedPackageName,
        expectedVersion: options.expectedVersion,
        forbiddenPluginIds: options.forbiddenPluginIds,
        forbiddenPackageNames: options.forbiddenPackageNames,
        confirmedAudit: options.confirmedAudit,
        preserveDisabled: options.preserveDisabled,
        hostVersion,
        headers: options.headers,
      });
      return {
        ...details,
        registryUsed: fallbackRegistry,
        usedFallbackRegistry: true,
      };
    }
  }

  async searchCommunityPlugins(
    topic: string = BRAND.githubTopic,
    fetcher?: CommunitySearchFetcher,
  ): Promise<CommunityPluginSummary[]> {
    return searchCommunityPlugins(topic, fetcher, {
      githubApiBaseUrl: this.githubApiBaseUrl,
      timeoutMs: this.requestTimeoutMs,
      allowInsecureLoopbackForTesting: this.allowInsecureLoopbackForTesting,
    });
  }

  async getInstalledRecord(pluginId: string): Promise<InstalledPluginDetails | null> {
    const safeId = validateSafePluginId(pluginId);
    const metaPath = NodePath.resolve(this.pluginsDir, safeId, INSTALL_METADATA_FILENAME);
    if (!NodeFS.existsSync(metaPath)) {
      return null;
    }
    return this.readInstalledMetadata(metaPath, safeId);
  }
  private readInstalledMetadata(metaPath: string, id: string): InstalledPluginDetails | null {
    try {
      const record = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as InstalledPluginDetails;
      if (
        record?.manifest?.id !== id ||
        typeof record.manifest.version !== "string" ||
        !record.manifest.version.trim()
      )
        throw new Error("插件标识或版本无效");
      return { ...record, installPath: NodePath.dirname(metaPath) };
    } catch {
      console.warn(`跳过损坏或无法读取的插件安装记录：${metaPath}`);
      return null;
    }
  }

  async listInstalled(): Promise<InstalledPluginDetails[]> {
    if (!NodeFS.existsSync(this.pluginsDir)) {
      return [];
    }
    const entries = NodeFS.readdirSync(this.pluginsDir, { withFileTypes: true });
    const records: InstalledPluginDetails[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const metaPath = NodePath.join(this.pluginsDir, entry.name, INSTALL_METADATA_FILENAME);
      if (NodeFS.existsSync(metaPath)) {
        const record = this.readInstalledMetadata(metaPath, entry.name);
        if (record) records.push(record);
      }
    }
    return records;
  }

  listSnapshots(pluginId: string): string[] {
    const safeId = validateSafePluginId(pluginId);
    const pluginSnapRoot = NodePath.resolve(this.pluginsDir, SNAPSHOTS_DIR_NAME, safeId);
    if (!NodeFS.existsSync(pluginSnapRoot)) {
      return [];
    }
    const entries = NodeFS.readdirSync(pluginSnapRoot, { withFileTypes: true });
    const versions: Array<{ version: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const metaPath = NodePath.join(pluginSnapRoot, entry.name, INSTALL_METADATA_FILENAME);
      if (!NodeFS.existsSync(metaPath)) {
        continue;
      }
      try {
        const parsed = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as InstalledPluginDetails;
        const ver = parsed.manifest?.version ?? entry.name;
        const mtimeMs = NodeFS.statSync(metaPath).mtimeMs;
        versions.push({ version: ver, mtimeMs });
      } catch {
        // Ignore corrupted snapshot entries.
      }
    }
    return versions.sort((a, b) => b.mtimeMs - a.mtimeMs).map((item) => item.version);
  }

  async rollback(pluginId: string, targetVersion?: string): Promise<InstalledPluginDetails> {
    const safeId = validateSafePluginId(pluginId);
    return serializePluginWrite(NodePath.resolve(this.pluginsDir, safeId), async () => {
      const current = await this.getInstalledRecord(safeId);
      const pluginSnapRoot = NodePath.resolve(this.pluginsDir, SNAPSHOTS_DIR_NAME, safeId);
      if (!NodeFS.existsSync(pluginSnapRoot)) {
        throw new Error(`插件 "${safeId}" 没有可回滚的历史版本快照。`);
      }

      const desiredVersion =
        targetVersion?.trim() || current?.previousVersion?.trim() || this.listSnapshots(safeId)[0];
      if (!desiredVersion) {
        throw new Error(`插件 "${safeId}" 没有找到可回滚的目标版本快照。`);
      }

      const snapDir = NodePath.resolve(pluginSnapRoot, sanitizeSnapshotSegment(desiredVersion));
      const snapMetaPath = NodePath.join(snapDir, INSTALL_METADATA_FILENAME);
      if (!NodeFS.existsSync(snapMetaPath)) {
        throw new Error(`插件 "${safeId}" 的目标版本快照 v${desiredVersion} 不存在或已损坏。`);
      }

      const snapshotRecord = JSON.parse(
        NodeFS.readFileSync(snapMetaPath, "utf8"),
      ) as InstalledPluginDetails;
      const stagingDir = NodePath.resolve(this.pluginsDir, `.rollback-${NodeCrypto.randomUUID()}`);
      const targetDir = NodePath.resolve(this.pluginsDir, safeId);

      try {
        await NodeFSP.cp(snapDir, stagingDir, { recursive: true, force: true });
        const restored: InstalledPluginDetails = {
          ...snapshotRecord,
          distribution: "managed",
          enabled: current?.enabled ?? true,
          installPath: targetDir,
          installedAt: Date.now(),
          ...(current && current.manifest.version !== snapshotRecord.manifest.version
            ? { previousVersion: current.manifest.version }
            : {}),
        };
        await NodeFSP.writeFile(
          NodePath.join(stagingDir, INSTALL_METADATA_FILENAME),
          `${JSON.stringify(restored, null, 2)}\n`,
          "utf8",
        );

        await this.atomicReplacePluginDirectory(
          stagingDir,
          targetDir,
          safeId,
          snapshotRecord.manifest.version,
        );
        return restored;
      } finally {
        await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  /** 在托管单写锁内原子更新已安装插件的启停标记，防止与并发升级或卸载竞态覆盖。 */
  async setPluginEnabled(
    pluginId: string,
    enabled: boolean,
  ): Promise<InstalledPluginDetails | null> {
    const safeId = validateSafePluginId(pluginId);
    const targetDir = NodePath.resolve(this.pluginsDir, safeId);
    const rel = NodePath.relative(this.pluginsDir, targetDir);
    if (
      rel.startsWith("..") ||
      NodePath.isAbsolute(rel) ||
      rel === "" ||
      rel.includes(NodePath.sep)
    ) {
      throw new Error(`Unsafe plugin path: "${targetDir}".`);
    }
    return serializePluginWrite(targetDir, async () => {
      const metaPath = NodePath.join(targetDir, INSTALL_METADATA_FILENAME);
      let rawText: string;
      try {
        rawText = await NodeFSP.readFile(metaPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return null;
        }
        throw err;
      }
      const parsed = JSON.parse(rawText) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      const updated = {
        ...(parsed as InstalledPluginDetails),
        enabled,
      };
      const tmpPath = `${metaPath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
      try {
        await NodeFSP.writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
        await NodeFSP.rename(tmpPath, metaPath);
      } catch (err) {
        await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
        throw err;
      }
      return updated;
    });
  }

  async uninstall(pluginId: string, options?: UninstallPluginOptions): Promise<void> {
    const safeId = validateSafePluginId(pluginId);
    return serializePluginWrite(NodePath.resolve(this.pluginsDir, safeId), async () => {
      const targetDir = NodePath.resolve(this.pluginsDir, safeId);
      const rel = NodePath.relative(this.pluginsDir, targetDir);
      if (
        rel.startsWith("..") ||
        NodePath.isAbsolute(rel) ||
        rel === "" ||
        rel.includes(NodePath.sep)
      ) {
        throw new Error(`Unsafe plugin uninstall path: "${targetDir}".`);
      }
      await NodeFSP.rm(targetDir, { recursive: true, force: true });
      const snapDir = NodePath.resolve(this.pluginsDir, SNAPSHOTS_DIR_NAME, safeId);
      await NodeFSP.rm(snapDir, { recursive: true, force: true });

      if (options?.purgeData === true) {
        const dataDir = this.getPluginDataDir(safeId);
        const dataRel = NodePath.relative(this.pluginDataRoot, dataDir);
        if (
          dataRel.startsWith("..") ||
          NodePath.isAbsolute(dataRel) ||
          dataRel === "" ||
          dataRel.includes(NodePath.sep)
        ) {
          throw new Error(`Unsafe plugin data purge path: "${dataDir}".`);
        }
        await NodeFSP.rm(dataDir, { recursive: true, force: true });
      }
    });
  }

  private async installFromRegistryBase(
    registryBaseUrl: string,
    spec: { name: string; rangeOrTag: string },
    options: {
      expectedSha256?: string;
      expectedInnerSha256?: string;
      expectedPluginId?: string;
      expectedPackageName?: string;
      expectedVersion?: string;
      forbiddenPluginIds?: readonly string[];
      forbiddenPackageNames?: readonly string[];
      confirmedAudit?: boolean;
      preserveDisabled?: boolean;
      hostVersion: string;
      headers?: Record<string, string>;
    },
  ): Promise<InstalledPluginDetails> {
    const security: HttpStreamSecurityOptions = {
      allowedHosts: buildRegistryAllowedHosts(
        [registryBaseUrl, this.defaultRegistryUrl, this.defaultFallbackRegistryUrl],
        this.allowInsecureLoopbackForTesting,
      ),
      allowInsecureLoopbackForTesting: this.allowInsecureLoopbackForTesting,
    };
    const packumentUrl = `${registryBaseUrl}/${encodeNpmPackageUrlSegment(spec.name)}`;
    const packumentRaw = await fetchJsonViaHttp(
      packumentUrl,
      {
        accept: "application/json",
        ...options.headers,
      },
      this.requestTimeoutMs,
      security,
    );

    if (!isPlainRecord(packumentRaw)) {
      throw new Error(`Invalid npm packument JSON from ${packumentUrl}.`);
    }

    const { versionDoc } = resolvePackumentVersion(packumentRaw, spec.rangeOrTag);
    if (versionDoc.engines !== undefined) {
      const packumentEngineResult = checkPackageEngineCompatibility(
        { engines: versionDoc.engines },
        options.hostVersion,
      );
      if (!packumentEngineResult.compatible) {
        throw new EngineIncompatibleError(packumentEngineResult);
      }
    }

    const rawTarballUrl = versionDoc.dist?.tarball;
    if (typeof rawTarballUrl !== "string" || rawTarballUrl.trim().length === 0) {
      throw new Error(`Missing dist.tarball URL in packument for ${spec.name}.`);
    }
    const tarballUrl = new URL(rawTarballUrl, `${registryBaseUrl}/`).toString();

    return this.installFromHttpTarballUrl(tarballUrl, {
      expectedSha256: options.expectedSha256,
      expectedInnerSha256: options.expectedInnerSha256,
      expectedPluginId: options.expectedPluginId,
      expectedPackageName: options.expectedPackageName,
      expectedVersion: options.expectedVersion,
      forbiddenPluginIds: options.forbiddenPluginIds,
      forbiddenPackageNames: options.forbiddenPackageNames,
      integrity: versionDoc.dist?.integrity,
      shasum: versionDoc.dist?.shasum,
      confirmedAudit: options.confirmedAudit,
      preserveDisabled: options.preserveDisabled,
      hostVersion: options.hostVersion,
      headers: options.headers,
      packageNameHint: spec.name,
      security,
    });
  }

  private async installFromHttpTarballUrl(
    tarballUrl: string,
    options: {
      expectedSha256?: string;
      expectedInnerSha256?: string;
      expectedPluginId?: string;
      expectedPackageName?: string;
      expectedVersion?: string;
      forbiddenPluginIds?: readonly string[];
      forbiddenPackageNames?: readonly string[];
      integrity?: string;
      shasum?: string;
      confirmedAudit?: boolean;
      preserveDisabled?: boolean;
      hostVersion: string;
      headers?: Record<string, string>;
      packageNameHint: string;
      security?: HttpStreamSecurityOptions;
    },
  ): Promise<InstalledPluginDetails> {
    // Fail-closed BEFORE opening the network stream if strong integrity (SRI sha512/sha256 or expectedSha256) is missing or invalid.
    parseAndValidateIntegrityExpectations({
      expectedSha256: options.expectedSha256,
      integrity: options.integrity,
      shasum: options.shasum,
      requireStrongIntegrity: true,
    });

    const security: HttpStreamSecurityOptions = options.security ?? {
      allowedHosts: buildRegistryAllowedHosts(
        [this.defaultRegistryUrl, this.defaultFallbackRegistryUrl],
        this.allowInsecureLoopbackForTesting,
      ),
      allowInsecureLoopbackForTesting: this.allowInsecureLoopbackForTesting,
    };

    const response = await openHttpStream(
      tarballUrl,
      options.headers ?? {},
      this.requestTimeoutMs,
      5,
      security,
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.stream.resume();
      throw new RegistryHttpError(tarballUrl, response.statusCode);
    }

    return this.installFromReadable(response.stream, {
      packageNameHint: options.packageNameHint,
      expectedSha256: options.expectedSha256,
      expectedInnerSha256: options.expectedInnerSha256,
      expectedPluginId: options.expectedPluginId,
      expectedPackageName: options.expectedPackageName,
      expectedVersion: options.expectedVersion,
      forbiddenPluginIds: options.forbiddenPluginIds,
      forbiddenPackageNames: options.forbiddenPackageNames,
      integrity: options.integrity,
      shasum: options.shasum,
      requireStrongIntegrity: true,
      confirmedAudit: options.confirmedAudit,
      preserveDisabled: options.preserveDisabled,
      hostVersion: options.hostVersion,
    });
  }

  private async installFromReadable(
    source: NodeStream.Readable,
    options: {
      packageNameHint: string;
      expectedSha256?: string;
      expectedInnerSha256?: string;
      integrity?: string;
      shasum?: string;
      requireStrongIntegrity?: boolean;
      expectedPluginId?: string;
      expectedPackageName?: string;
      expectedVersion?: string;
      forbiddenPluginIds?: readonly string[];
      forbiddenPackageNames?: readonly string[];
      confirmedAudit?: boolean;
      preserveDisabled?: boolean;
      hostVersion: string;
    },
  ): Promise<InstalledPluginDetails> {
    NodeFS.mkdirSync(this.pluginsDir, { recursive: true });
    const stagingDir = NodePath.resolve(this.pluginsDir, `.staging-${NodeCrypto.randomUUID()}`);
    NodeFS.mkdirSync(stagingDir, { recursive: true });

    try {
      const extracted = await streamArchiveToStaging(source, stagingDir, {
        maxArchiveBytes: this.maxArchiveBytes,
        maxUncompressedBytes: this.maxUncompressedBytes,
      });

      verifyExtractedIntegrity(extracted, {
        expectedSha256: options.expectedSha256,
        integrity: options.integrity,
        shasum: options.shasum,
        requireStrongIntegrity: options.requireStrongIntegrity,
      });

      let pluginRoot = resolvePluginRootInStaging(stagingDir, extracted.files);
      let packageJson = readJsonFileRecord(
        NodePath.join(pluginRoot, "package.json"),
        "package.json",
      ) as PluginPackageJsonLike;

      const outerEngineResult = checkPackageEngineCompatibility(packageJson, options.hostVersion);
      if (!outerEngineResult.compatible) {
        throw new EngineIncompatibleError(outerEngineResult);
      }

      const outerIgnoredScripts: string[] = [];
      if (isPlainRecord(packageJson.scripts)) {
        for (const scriptName of INSTALL_LIFECYCLE_SCRIPT_NAMES) {
          const val = packageJson.scripts[scriptName];
          if (typeof val === "string" && val.trim().length > 0) {
            outerIgnoredScripts.push(scriptName);
          }
        }
      }

      let effectiveSha256 = extracted.sha256;

      // Official npm wrapper packages (e.g. `prismux-plugin-qq`) embed a single
      // `.wb-plugin` payload alongside `bin/install.mjs` without a `main`/`exports` entry.
      // Transparently unwrap the nested `.wb-plugin` under the same security guarantees.
      const nestedWbArchive = findNestedWbPluginArchive(pluginRoot, packageJson);
      if (nestedWbArchive !== null) {
        const unwrappedDir = NodePath.resolve(stagingDir, ".unwrapped");
        NodeFS.mkdirSync(unwrappedDir, { recursive: true });
        const innerExtracted = await streamArchiveToStaging(
          NodeFS.createReadStream(nestedWbArchive),
          unwrappedDir,
          {
            maxArchiveBytes: this.maxArchiveBytes,
            maxUncompressedBytes: this.maxUncompressedBytes,
          },
        );
        if (options.expectedInnerSha256 !== undefined) {
          const normalizedExpectedInner = options.expectedInnerSha256.trim().toLowerCase();
          if (innerExtracted.sha256 !== normalizedExpectedInner) {
            throw new ChecksumMismatchError(
              normalizedExpectedInner,
              innerExtracted.sha256,
              "sha256",
            );
          }
        }
        pluginRoot = resolvePluginRootInStaging(unwrappedDir, innerExtracted.files);
        packageJson = readJsonFileRecord(
          NodePath.join(pluginRoot, "package.json"),
          "package.json",
        ) as PluginPackageJsonLike;
        const innerEngineResult = checkPackageEngineCompatibility(packageJson, options.hostVersion);
        if (!innerEngineResult.compatible) {
          throw new EngineIncompatibleError(innerEngineResult);
        }
        effectiveSha256 = innerExtracted.sha256;
      } else if (options.expectedInnerSha256 !== undefined) {
        throw new ChecksumMismatchError(
          options.expectedInnerSha256.trim().toLowerCase(),
          extracted.sha256,
          "sha256",
        );
      }

      const manifestRaw = readJsonFileRecord(
        NodePath.join(pluginRoot, "plugin.manifest.json"),
        "plugin.manifest.json",
      );
      const manifest = validateExtractedManifest(manifestRaw);

      if (options.expectedPluginId !== undefined && manifest.id !== options.expectedPluginId) {
        throw new Error(
          `Catalog plugin ID mismatch: expected "${options.expectedPluginId}", got "${manifest.id}".`,
        );
      }
      if (options.expectedVersion !== undefined && manifest.version !== options.expectedVersion) {
        throw new Error(
          `Catalog plugin version mismatch: expected "${options.expectedVersion}", got "${manifest.version}".`,
        );
      }

      const packageName =
        typeof packageJson.name === "string" && packageJson.name.trim().length > 0
          ? packageJson.name.trim()
          : options.packageNameHint;

      if (
        options.expectedPackageName !== undefined &&
        packageName !== options.expectedPackageName
      ) {
        throw new Error(
          `Catalog plugin packageName mismatch: expected "${options.expectedPackageName}", got "${packageName}".`,
        );
      }
      if (options.forbiddenPluginIds?.includes(manifest.id)) {
        throw new Error(
          `Refusing community install of reserved official plugin ID "${manifest.id}"; install from the official catalog instead.`,
        );
      }
      if (options.forbiddenPackageNames?.includes(packageName)) {
        throw new Error(
          `Refusing community install of reserved official plugin package "${packageName}"; install from the official catalog instead.`,
        );
      }

      const audit = buildPermissionAuditCard(manifest, packageJson);
      if (outerIgnoredScripts.length > 0) {
        const addedOuter: string[] = [];
        for (const scriptName of outerIgnoredScripts) {
          if (!audit.ignoredInstallScripts.includes(scriptName)) {
            audit.ignoredInstallScripts.push(scriptName);
            addedOuter.push(scriptName);
          }
        }
        if (addedOuter.length > 0) {
          audit.requiresExplicitConfirmation = true;
          audit.severity = "warning";
          audit.warnings.push(
            `检测到外层包内含安装脚本 (${addedOuter.join(", ")})，已由安全策略强制禁用且绝不会执行。`,
          );
        }
      }
      if (audit.requiresExplicitConfirmation && options.confirmedAudit !== true) {
        throw new PermissionAuditRequiredError(audit);
      }

      const targetDir = NodePath.resolve(this.pluginsDir, manifest.id);
      const relTarget = NodePath.relative(this.pluginsDir, targetDir);
      if (relTarget.startsWith("..") || NodePath.isAbsolute(relTarget) || relTarget === "") {
        throw new Error(`Unsafe plugin installation target: "${targetDir}".`);
      }

      return await serializePluginWrite(targetDir, async () => {
        const current = await this.getInstalledRecord(manifest.id);
        const previousVersion =
          current?.manifest.version !== manifest.version ? current?.manifest.version : undefined;
        const nextEnabled = !(options.preserveDisabled === true && current?.enabled === false);
        // Managed single-write lock: market/registry installs ALWAYS write distribution="managed".
        const details: InstalledPluginDetails = {
          manifest,
          packageName,
          distribution: "managed",
          enabled: nextEnabled,
          installPath: targetDir,
          installedAt: Date.now(),
          sha256: effectiveSha256,
          ...(options.expectedPluginId === manifest.id &&
          options.expectedPackageName === packageName &&
          options.expectedVersion === manifest.version &&
          OFFICIAL_PLUGIN_IDS.some((id) => id === manifest.id) &&
          packageName === formatOfficialPluginPackageName(manifest.id) &&
          (options.expectedInnerSha256 ?? options.expectedSha256)?.trim().toLowerCase() ===
            effectiveSha256
            ? { verifiedOfficial: true }
            : {}),
          audit,
          ...(previousVersion !== undefined ? { previousVersion } : {}),
          ignoredInstallScripts: [...audit.ignoredInstallScripts],
        };

        NodeFS.writeFileSync(
          NodePath.join(pluginRoot, INSTALL_METADATA_FILENAME),
          `${JSON.stringify(details, null, 2)}\n`,
          "utf8",
        );

        await this.atomicReplacePluginDirectory(
          pluginRoot,
          targetDir,
          manifest.id,
          manifest.version,
        );
        return details;
      });
    } finally {
      NodeFS.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  private async saveVersionSnapshot(
    existingDir: string,
    pluginId: string,
    nextVersion: string,
  ): Promise<void> {
    const existingMetaPath = NodePath.join(existingDir, INSTALL_METADATA_FILENAME);
    if (!NodeFS.existsSync(existingMetaPath)) {
      return;
    }
    try {
      const existingRecord = JSON.parse(
        NodeFS.readFileSync(existingMetaPath, "utf8"),
      ) as InstalledPluginDetails;
      const prevVer = existingRecord.manifest?.version;
      if (typeof prevVer !== "string" || prevVer.length === 0 || prevVer === nextVersion) {
        return;
      }

      const snapRoot = NodePath.resolve(this.pluginsDir, SNAPSHOTS_DIR_NAME, pluginId);
      await NodeFSP.mkdir(snapRoot, { recursive: true });
      const snapTarget = NodePath.join(snapRoot, sanitizeSnapshotSegment(prevVer));
      await NodeFSP.rm(snapTarget, { recursive: true, force: true });
      await NodeFSP.cp(existingDir, snapTarget, { recursive: true, force: true });

      // Keep at most MAX_PLUGIN_SNAPSHOTS snapshots per plugin (most recent first).
      const allSnaps = NodeFS.readdirSync(snapRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => {
          const dir = NodePath.join(snapRoot, e.name);
          return { dir, mtimeMs: NodeFS.statSync(dir).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of allSnaps.slice(MAX_PLUGIN_SNAPSHOTS)) {
        await NodeFSP.rm(stale.dir, { recursive: true, force: true });
      }
    } catch {
      // Snapshot failure should never block an install/upgrade.
    }
  }

  private async atomicReplacePluginDirectory(
    stagedPluginRoot: string,
    targetDir: string,
    pluginId: string,
    nextVersion: string,
  ): Promise<void> {
    const hasExisting = NodeFS.existsSync(targetDir);
    if (!hasExisting) {
      await moveDirectoryResilient(stagedPluginRoot, targetDir);
      return;
    }

    // Preserve any legacy user config/runtime data still residing inside the old installPath
    // (or earlier snapshots) into `~/.prismux/plugin-data/<pluginId>` BEFORE atomic replacement,
    // without ever overwriting newer files already present in plugin-data.
    try {
      const persistentDataDir = this.getPluginDataDir(pluginId);
      migrateLegacyPluginDataDir({
        pluginId,
        targetDataDir: persistentDataDir,
        installPath: targetDir,
        snapshotsRoot: NodePath.resolve(this.pluginsDir, SNAPSHOTS_DIR_NAME, pluginId),
      });
    } catch {
      // Best-effort legacy migration should never block an install/upgrade.
    }

    await this.saveVersionSnapshot(targetDir, pluginId, nextVersion);

    const backupDir = NodePath.resolve(
      this.pluginsDir,
      `.backup-${pluginId}-${NodeCrypto.randomUUID()}`,
    );
    await moveDirectoryResilient(targetDir, backupDir);
    try {
      await moveDirectoryResilient(stagedPluginRoot, targetDir);
    } catch (error) {
      if (!NodeFS.existsSync(targetDir) && NodeFS.existsSync(backupDir)) {
        try {
          await moveDirectoryResilient(backupDir, targetDir);
        } catch {
          // Best-effort restore
        }
      }
      throw error;
    }
    await NodeFSP.rm(backupDir, { recursive: true, force: true });
  }
}

function findNestedWbPluginArchive(
  pluginRoot: string,
  packageJson: PluginPackageJsonLike,
): string | null {
  const hasMain = typeof packageJson["main"] === "string" && packageJson["main"].trim().length > 0;
  const hasExports = packageJson["exports"] !== undefined;
  if (
    hasMain ||
    hasExports ||
    NodeFS.existsSync(NodePath.join(pluginRoot, "dist", "index.js")) ||
    NodeFS.existsSync(NodePath.join(pluginRoot, "index.js"))
  ) {
    return null;
  }

  let wbCandidates: string[];
  try {
    wbCandidates = NodeFS.readdirSync(pluginRoot, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".wb-plugin"))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return null;
  }

  if (wbCandidates.length !== 1) {
    return null;
  }
  return NodePath.join(pluginRoot, wbCandidates[0]!);
}

function sanitizeSnapshotSegment(version: string): string {
  return version.trim().replace(/[^a-zA-Z0-9._-]/g, "_") || "previous";
}

function isRetryableFsRenameError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = String((error as { code?: unknown }).code ?? "");
  return (
    code === "EPERM" ||
    code === "EBUSY" ||
    code === "EACCES" ||
    code === "ENOTEMPTY" ||
    code === "EXDEV"
  );
}

async function moveDirectoryResilient(src: string, dest: string): Promise<void> {
  const maxAttempts = 5;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      NodeFS.renameSync(src, dest);
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableFsRenameError(error)) {
        throw error;
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 35));
      }
    }
  }

  // Fallback for Windows AV/indexer locks or cross-device EXDEV moves:
  // copy cleanly into destination and remove source.
  try {
    NodeFS.cpSync(src, dest, { recursive: true, force: true });
    NodeFS.rmSync(src, { recursive: true, force: true });
  } catch {
    throw lastError;
  }
}

export function isOfficialPluginDirStat(pluginDir: string): boolean {
  try {
    return NodeFS.statSync(pluginDir).isDirectory();
  } catch {
    return false;
  }
}
