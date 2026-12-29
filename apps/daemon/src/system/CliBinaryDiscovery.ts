import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import {
  open as openFileAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";
import {
  buildSafeCliSpawnSpec,
  decodeWindowsProcessOutput,
  findExecutableOnPath,
  findExecutableOnPathAsync,
} from "./WindowsEnvRefresh.js";

/**
 * Pure leaf module for CLI binary discovery, cached Electron `app.asar` inspection,
 * asynchronous Windows Uninstall registry queries, and bounded CLI version probing.
 *
 * Extracted from `ServiceDiagnosticsService` so `PrismuxProviderProbeService`,
 * `CliUpdateService`, and `ServiceDiagnosticsService` form a strictly acyclic DAG.
 */

const execFileAsync = promisify(execFile);

const isWindowsHost = process.platform === "win32";
export const DEFAULT_DIAGNOSTICS_CLI_TIMEOUT_MS = isWindowsHost ? 3_500 : 2_500;
const CLI_SPAWN_CONCURRENCY_LIMIT = 3;
const WINDOWS_UNINSTALL_REG_TIMEOUT_MS = 600;
export const CLI_DISCOVERY_POSITIVE_TTL_MS = 10 * 60 * 1000;
export const CLI_DISCOVERY_NEGATIVE_TTL_MS = 5 * 60 * 1000;

export interface TtlCacheEntry<T> {
  value: T;
  expiresAt: number;
}

const MAX_DISCOVERY_CACHE_ENTRIES = 128;

export function getTtlCached<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  nowMs = Date.now(),
): { hit: true; value: T } | { hit: false } {
  const entry = cache.get(key);
  if (!entry) return { hit: false };
  if (nowMs >= entry.expiresAt) {
    cache.delete(key);
    return { hit: false };
  }
  return { hit: true, value: entry.value };
}

export function setTtlCached<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  value: T,
  isPositive: boolean,
  nowMs = Date.now(),
): void {
  if (cache.size >= MAX_DISCOVERY_CACHE_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  const ttlMs = isPositive ? CLI_DISCOVERY_POSITIVE_TTL_MS : CLI_DISCOVERY_NEGATIVE_TTL_MS;
  cache.set(key, { value, expiresAt: nowMs + ttlMs });
}

export interface CliProbeResult {
  found: boolean;
  path?: string | null;
  version?: string | null;
  latencyMs: number;
  /** True when the binary exists on disk, was invoked, and timed out during version probing. */
  timedOut?: boolean;
  error?: string;
}

interface CachedAsarHeader {
  readonly mtimeMs: number;
  readonly size: number;
  readonly headerSize: number;
  readonly header: { readonly files?: Record<string, unknown> };
}

const MAX_ASAR_HEADER_CACHE_ENTRIES = 32;
const asarHeaderCache = new Map<string, CachedAsarHeader>();

const packagedDshCache = new Map<
  string,
  TtlCacheEntry<{ executablePath: string; bootstrapPath: string } | null>
>();
const packagedAgyCache = new Map<string, TtlCacheEntry<string | null>>();
interface CliProbeCache {
  readonly results: Map<string, TtlCacheEntry<CliProbeResult>>;
  readonly pending: Map<string, Promise<CliProbeResult>>;
}

// 每个调用环境独立缓存，避免把环境变量中的凭据拼入键。
let cliProbeCaches = new WeakMap<Record<string, string | undefined>, CliProbeCache>();
const daemonUninstallDirsCache = new Map<string, TtlCacheEntry<readonly string[]>>();
const inFlightUninstallWarmups = new Set<string>();
const externalCacheClearHooks = new Set<() => void>();

/**
 * Registers a secondary discovery cache (such as Android SDK cache in `ServiceDiagnosticsService`)
 * so `clearCliDiscoveryCaches()` clears it without introducing an upward module import.
 */
export function registerCliDiscoveryCacheClearHook(hook: () => void): void {
  externalCacheClearHooks.add(hook);
}

/**
 * Clears all in-process CLI discovery, ASAR header, Android SDK, Uninstall registry, and CLI
 * version probe caches (positive & negative). Invoked automatically on explicit
 * `refresh=1` / `force=1` diagnostics and provider probe refreshes.
 */
export function clearCliDiscoveryCaches(): void {
  packagedDshCache.clear();
  packagedAgyCache.clear();
  // 清理前已发出的探测只能写回旧缓存，不能覆盖刷新后的结果。
  cliProbeCaches = new WeakMap();
  daemonUninstallDirsCache.clear();
  asarHeaderCache.clear();
  inFlightUninstallWarmups.clear();
  for (const hook of externalCacheClearHooks) {
    hook();
  }
}

export function readEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  // Windows 主线程的原生环境已忽略键名大小写，逐项枚举会让每次命中缓存都读取全部变量。
  if (
    platform !== "win32" ||
    (env === process.env && isWindowsHost && NodeWorkerThreads.isMainThread)
  ) {
    const val = env[key]?.trim();
    return val && val.length > 0 ? val : undefined;
  }
  const upper = key.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() !== upper) continue;
    const value = env[k]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export async function isExistingFileAsync(filePath: string): Promise<boolean> {
  try {
    const st = await statAsync(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

export async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await statAsync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function getDefaultCliExtraDirs(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string[] {
  const dirs: string[] = [];
  if (platform === "win32") {
    const userProfile = readEnvCaseInsensitive(env, "USERPROFILE", platform) || homeDir;
    const appData =
      readEnvCaseInsensitive(env, "APPDATA", platform) || join(userProfile, "AppData", "Roaming");
    const localAppData =
      readEnvCaseInsensitive(env, "LOCALAPPDATA", platform) ||
      join(userProfile, "AppData", "Local");
    const pnpmHome = readEnvCaseInsensitive(env, "PNPM_HOME", platform);
    const voltaHome = readEnvCaseInsensitive(env, "VOLTA_HOME", platform);
    const nvmSymlink = readEnvCaseInsensitive(env, "NVM_SYMLINK", platform);
    const bunInstall = readEnvCaseInsensitive(env, "BUN_INSTALL", platform);
    const programFiles = readEnvCaseInsensitive(env, "ProgramFiles", platform);
    if (pnpmHome) dirs.push(pnpmHome);
    dirs.push(
      join(appData, "npm"),
      join(localAppData, "pnpm"),
      join(localAppData, "agy", "bin"),
      join(localAppData, "Microsoft", "WinGet", "Links"),
      join(localAppData, "Volta", "bin"),
      join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
      join(localAppData, "DSH NEXT", "bin"),
      join(localAppData, "Programs", "nodejs"),
    );
    if (programFiles) dirs.push(join(programFiles, "nodejs"));
    if (voltaHome) dirs.push(join(voltaHome, "bin"));
    if (nvmSymlink) dirs.push(nvmSymlink);
    if (bunInstall) dirs.push(join(bunInstall, "bin"));
    dirs.push(
      join(userProfile, ".npm-global"),
      join(userProfile, ".local", "bin"),
      join(userProfile, ".bun", "bin"),
      join(userProfile, "scoop", "shims"),
      join(userProfile, ".opencode", "bin"),
      join(userProfile, ".dsh", "bin"),
    );
  } else {
    const home = readEnvCaseInsensitive(env, "HOME", platform) || homeDir;
    const pnpmHome = readEnvCaseInsensitive(env, "PNPM_HOME", platform);
    const bunInstall = readEnvCaseInsensitive(env, "BUN_INSTALL", platform);
    const voltaHome = readEnvCaseInsensitive(env, "VOLTA_HOME", platform);
    if (pnpmHome) dirs.push(pnpmHome);
    if (bunInstall) dirs.push(join(bunInstall, "bin"));
    if (voltaHome) dirs.push(join(voltaHome, "bin"));
    dirs.push(
      join(home, ".local", "bin"),
      join(home, ".bun", "bin"),
      join(home, ".opencode", "bin"),
      join(home, ".dsh", "bin"),
      join(home, ".volta", "bin"),
      join(home, ".npm-global", "bin"),
      join(home, ".pnpm-global", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    );
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
  }
  return deduped;
}

export function extractFirstVersionLine(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    return null;
  }
  const first = lines[0]!;
  return first.length > 100 ? `${first.slice(0, 97)}...` : first;
}

function createConcurrencyLimiter(maxConcurrent: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolveSlot) => {
        queue.push(resolveSlot);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}

const runWithCliSpawnLimit = createConcurrencyLimiter(CLI_SPAWN_CONCURRENCY_LIMIT);

function isProcessTimeoutError(err: unknown, elapsedMs: number, timeoutMs: number): boolean {
  if (err && typeof err === "object") {
    const rec = err as {
      prismuxTimedOut?: unknown;
      killed?: unknown;
      code?: unknown;
      signal?: unknown;
      message?: unknown;
    };
    if (rec.prismuxTimedOut === true) return true;
    if (rec.code === "ETIMEDOUT") return true;
    if (rec.killed === true && elapsedMs >= Math.max(0, timeoutMs - 100)) return true;
    if (
      typeof rec.signal === "string" &&
      (rec.signal === "SIGTERM" || rec.signal === "SIGKILL") &&
      elapsedMs >= Math.max(0, timeoutMs - 100)
    ) {
      return true;
    }
    if (typeof rec.message === "string" && /\b(?:ETIMEDOUT|timed?\s*out)\b/i.test(rec.message)) {
      return true;
    }
  }
  return false;
}

export async function execSafeCli(
  executablePath: string,
  args: readonly string[],
  timeoutMs: number,
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    maxBuffer?: number;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const spec = buildSafeCliSpawnSpec(executablePath, args, {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
  });
  return runWithCliSpawnLimit(
    () =>
      new Promise<{ stdout: string; stderr: string }>((resolveExec, rejectExec) => {
        const spawnStarted = performance.now();
        const child = execFile(
          spec.file,
          spec.args,
          {
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: options.maxBuffer ?? 512 * 1024,
            env: spec.env,
            windowsVerbatimArguments: spec.windowsVerbatimArguments,
          },
          (err, stdout, stderr) => {
            if (err) {
              const spawnElapsed = Math.max(0, performance.now() - spawnStarted);
              if (isProcessTimeoutError(err, spawnElapsed, timeoutMs)) {
                (err as Error & { prismuxTimedOut?: boolean }).prismuxTimedOut = true;
              }
              rejectExec(err);
              return;
            }
            resolveExec({
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
            });
          },
        );
        // Immediately close stdin so Windows .cmd shims / interactive CLIs never block waiting for EOF.
        child.stdin?.on("error", () => {
          // Ignore EPIPE when child exits before stdin closes.
        });
        try {
          child.stdin?.end();
        } catch {
          // ignore stdin close failure
        }
      }),
  );
}

const DSH_ASAR_BOOTSTRAP_ENTRIES = [
  "lib/desktop-cli.js",
  "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js",
  "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "node_modules/@deepseek-ai/dsh/lib/bin.js",
] as const;

const WINDOWS_DSH_DESKTOP_CANDIDATES = [
  { folder: "DeepSeek Harness", executable: "DeepSeek Harness.exe" },
  { folder: "DSH NEXT", executable: "DSH NEXT.exe" },
  { folder: "DSH Desktop Beta", executable: "DSH Desktop Beta.exe" },
  { folder: "DSH Desktop", executable: "DSH Desktop.exe" },
  { folder: "DSH", executable: "DSH.exe" },
] as const;

const MACOS_DSH_DESKTOP_CANDIDATES = [
  { bundle: "DeepSeek Harness.app", executable: "DeepSeek Harness" },
  { bundle: "DSH NEXT.app", executable: "DSH NEXT" },
  { bundle: "DSH Desktop Beta.app", executable: "DSH Desktop Beta" },
  { bundle: "DSH Desktop.app", executable: "DSH Desktop" },
  { bundle: "DSH.app", executable: "DSH" },
] as const;

const LINUX_DSH_DESKTOP_CANDIDATES = [
  { folder: "DeepSeek Harness", executable: "deepseek-harness" },
  { folder: "DeepSeek Harness", executable: "DeepSeek Harness" },
  { folder: "DSH NEXT", executable: "dsh-desktop-next" },
  { folder: "DSH Desktop Beta", executable: "dsh-desktop-beta" },
  { folder: "DSH Desktop", executable: "dsh-desktop" },
  { folder: "DSH", executable: "dsh-desktop" },
] as const;

const DSH_ASAR_PACKAGE_JSON_CANDIDATES = [
  "dsh/node_modules/@deepseek-ai/dsh/package.json",
  "dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json",
  "dsh/node_modules/@deepseek-ai/dsh-acp/package.json",
  "dsh/package.json",
  "node_modules/@deepseek-ai/dsh/package.json",
  "node_modules/@deepseek-ai/dsh-acp/package.json",
  "package.json",
] as const;

const MAX_ASAR_PACKAGE_JSON_BYTES = 4 * 1024 * 1024;
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const DSH_SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;
const DSH_PACKAGE_NAME_RE =
  /^(?:@deepseek-ai\/dsh(?:-[a-z0-9-]+)?|dsh|dsh-desktop(?:-next|-beta)?|dsh-plugin-desktop(?:-beta)?|deepseek-harness)$/i;

export function isPlaceholderDshVersion(version: string | null | undefined): boolean {
  if (typeof version !== "string") return true;
  const normalized = version.trim().replace(/^v/i, "");
  return normalized.length === 0 || normalized === "0.0.0" || normalized === "0.0.1";
}

function parseDshSemver(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const match = DSH_SEMVER_RE.exec(raw.trim());
  const version = match?.[1]?.trim();
  if (!version || isPlaceholderDshVersion(version)) {
    return null;
  }
  return version;
}

interface AsarFileLeaf {
  readonly size: number;
  readonly offset?: string | number;
  readonly unpacked?: boolean;
}

function lookupAsarEntryInHeader(
  header: { readonly files?: Record<string, unknown> },
  relativeEntry: string,
): AsarFileLeaf | null {
  let cursor: unknown = header;
  for (const segment of relativeEntry.split("/")) {
    if (cursor === null || typeof cursor !== "object" || !("files" in cursor)) {
      return null;
    }
    const files = (cursor as { readonly files?: Record<string, unknown> }).files;
    if (!files || !Object.hasOwn(files, segment)) {
      return null;
    }
    cursor = files[segment];
  }
  if (cursor === null || typeof cursor !== "object" || "files" in cursor) {
    return null;
  }
  const leaf = cursor as { size?: unknown; offset?: unknown; unpacked?: unknown };
  if (typeof leaf.size !== "number" || !Number.isFinite(leaf.size) || leaf.size < 0) {
    return null;
  }
  return {
    size: leaf.size,
    ...(typeof leaf.offset === "string" || typeof leaf.offset === "number"
      ? { offset: leaf.offset }
      : {}),
    ...(leaf.unpacked === true ? { unpacked: true } : {}),
  };
}

function storeCachedAsarHeader(cacheKey: string, entry: CachedAsarHeader): void {
  if (asarHeaderCache.has(cacheKey)) {
    asarHeaderCache.delete(cacheKey);
  } else if (asarHeaderCache.size >= MAX_ASAR_HEADER_CACHE_ENTRIES) {
    const oldestKey = asarHeaderCache.keys().next().value;
    if (oldestKey !== undefined) {
      asarHeaderCache.delete(oldestKey);
    }
  }
  asarHeaderCache.set(cacheKey, entry);
}

function readAsarHeaderCachedSync(asarPath: string): CachedAsarHeader | null {
  let st;
  try {
    st = statSync(asarPath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const cacheKey = resolve(asarPath);
  const cached = asarHeaderCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    asarHeaderCache.delete(cacheKey);
    asarHeaderCache.set(cacheKey, cached);
    return cached;
  }

  let fd: number | undefined;
  try {
    fd = openSync(asarPath, "r");
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, 16, 0) < 16) return null;
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    if (
      headerSize === 0 ||
      jsonSize === 0 ||
      jsonSize > MAX_ASAR_HEADER_BYTES ||
      headerSize < jsonSize
    ) {
      return null;
    }
    const jsonBuffer = Buffer.alloc(jsonSize);
    if (readSync(fd, jsonBuffer, 0, jsonSize, 16) < jsonSize) return null;
    const header = JSON.parse(jsonBuffer.toString("utf8")) as {
      files?: Record<string, unknown>;
    };
    const entry: CachedAsarHeader = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      headerSize,
      header,
    };
    storeCachedAsarHeader(cacheKey, entry);
    return entry;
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

async function readAsarHeaderCachedAsync(asarPath: string): Promise<CachedAsarHeader | null> {
  let st;
  try {
    st = await statAsync(asarPath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const cacheKey = resolve(asarPath);
  const cached = asarHeaderCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    asarHeaderCache.delete(cacheKey);
    asarHeaderCache.set(cacheKey, cached);
    return cached;
  }

  let handle: Awaited<ReturnType<typeof openFileAsync>> | undefined;
  try {
    handle = await openFileAsync(asarPath, "r");
    const prefix = Buffer.alloc(16);
    const prefixRead = await handle.read(prefix, 0, 16, 0);
    if (prefixRead.bytesRead < 16) return null;
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    if (
      headerSize === 0 ||
      jsonSize === 0 ||
      jsonSize > MAX_ASAR_HEADER_BYTES ||
      headerSize < jsonSize
    ) {
      return null;
    }
    const jsonBuffer = Buffer.alloc(jsonSize);
    const jsonRead = await handle.read(jsonBuffer, 0, jsonSize, 16);
    if (jsonRead.bytesRead < jsonSize) return null;
    const header = JSON.parse(jsonBuffer.toString("utf8")) as {
      files?: Record<string, unknown>;
    };
    const entry: CachedAsarHeader = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      headerSize,
      header,
    };
    storeCachedAsarHeader(cacheKey, entry);
    return entry;
  } catch {
    return null;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

export function readAsarTextEntrySync(asarPath: string, relativeEntry: string): string | null {
  const directPath = join(asarPath, ...relativeEntry.split("/"));
  if (isExistingFile(directPath)) {
    try {
      return readFileSync(directPath, "utf8");
    } catch {
      return null;
    }
  }
  const cachedHeader = readAsarHeaderCachedSync(asarPath);
  if (!cachedHeader) {
    return null;
  }
  const entry = lookupAsarEntryInHeader(cachedHeader.header, relativeEntry);
  if (!entry) return null;
  if (entry.unpacked === true) {
    const unpackedPath = join(`${asarPath}.unpacked`, ...relativeEntry.split("/"));
    return isExistingFile(unpackedPath) ? readFileSync(unpackedPath, "utf8") : null;
  }
  if (entry.size > MAX_ASAR_PACKAGE_JSON_BYTES || entry.offset === undefined) {
    return null;
  }
  const relOffset = Number(entry.offset);
  if (!Number.isSafeInteger(relOffset) || relOffset < 0) return null;
  const dataOffset = 8 + cachedHeader.headerSize + relOffset;
  let fd: number | undefined;
  try {
    fd = openSync(asarPath, "r");
    const payload = Buffer.alloc(entry.size);
    if (readSync(fd, payload, 0, entry.size, dataOffset) < entry.size) return null;
    return payload.toString("utf8");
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

export async function readAsarTextEntryAsync(
  asarPath: string,
  relativeEntry: string,
): Promise<string | null> {
  const directPath = join(asarPath, ...relativeEntry.split("/"));
  if (await isExistingFileAsync(directPath)) {
    try {
      return await readFileAsync(directPath, "utf8");
    } catch {
      return null;
    }
  }
  const cachedHeader = await readAsarHeaderCachedAsync(asarPath);
  if (!cachedHeader) {
    return null;
  }
  const entry = lookupAsarEntryInHeader(cachedHeader.header, relativeEntry);
  if (!entry) return null;
  if (entry.unpacked === true) {
    const unpackedPath = join(`${asarPath}.unpacked`, ...relativeEntry.split("/"));
    if (!(await isExistingFileAsync(unpackedPath))) {
      return null;
    }
    try {
      return await readFileAsync(unpackedPath, "utf8");
    } catch {
      return null;
    }
  }
  if (entry.size > MAX_ASAR_PACKAGE_JSON_BYTES || entry.offset === undefined) {
    return null;
  }
  const relOffset = Number(entry.offset);
  if (!Number.isSafeInteger(relOffset) || relOffset < 0) return null;
  const dataOffset = 8 + cachedHeader.headerSize + relOffset;
  let handle: Awaited<ReturnType<typeof openFileAsync>> | undefined;
  try {
    handle = await openFileAsync(asarPath, "r");
    const payload = Buffer.alloc(entry.size);
    const readRes = await handle.read(payload, 0, entry.size, dataOffset);
    if (readRes.bytesRead < entry.size) return null;
    return payload.toString("utf8");
  } catch {
    return null;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

function readPackageVersionFromText(
  rawJson: string | null | undefined,
  options: { requireDshName?: boolean } = {},
): string | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as { name?: unknown; version?: unknown };
    if (
      options.requireDshName &&
      (typeof parsed.name !== "string" || !DSH_PACKAGE_NAME_RE.test(parsed.name.trim()))
    ) {
      return null;
    }
    return parseDshSemver(typeof parsed.version === "string" ? parsed.version : null);
  } catch {
    return null;
  }
}

function readDshVersionFromAsarOrAppDirSync(asarPath: string): string | null {
  for (const candidate of DSH_ASAR_PACKAGE_JSON_CANDIDATES) {
    const version = readPackageVersionFromText(readAsarTextEntrySync(asarPath, candidate));
    if (version) return version;
  }
  const siblingAppDir = join(dirname(asarPath), "app");
  for (const candidate of DSH_ASAR_PACKAGE_JSON_CANDIDATES) {
    const filePath = join(siblingAppDir, ...candidate.split("/"));
    if (isExistingFile(filePath)) {
      try {
        const version = readPackageVersionFromText(readFileSync(filePath, "utf8"));
        if (version) return version;
      } catch {
        // ignore unreadable package.json
      }
    }
  }
  return null;
}

async function readDshVersionFromAsarOrAppDirAsync(asarPath: string): Promise<string | null> {
  for (const candidate of DSH_ASAR_PACKAGE_JSON_CANDIDATES) {
    const version = readPackageVersionFromText(await readAsarTextEntryAsync(asarPath, candidate));
    if (version) return version;
  }
  const siblingAppDir = join(dirname(asarPath), "app");
  for (const candidate of DSH_ASAR_PACKAGE_JSON_CANDIDATES) {
    const filePath = join(siblingAppDir, ...candidate.split("/"));
    if (await isExistingFileAsync(filePath)) {
      try {
        const version = readPackageVersionFromText(await readFileAsync(filePath, "utf8"));
        if (version) return version;
      } catch {
        // ignore unreadable package.json
      }
    }
  }
  return null;
}

export function resolveDshInstalledVersionFastSync(
  options: {
    binaryPath?: string | null;
    bootstrapPath?: string | null;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
  } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();

  // 1. Direct ASAR or unpacked resources/app path from bootstrapPath
  if (options.bootstrapPath) {
    const trimmedBootstrap = options.bootstrapPath.trim();
    const asarMatch = /^(.*?[\\/]app\.asar)(?:[\\/]|$)/i.exec(trimmedBootstrap);
    if (asarMatch?.[1]) {
      const version = readDshVersionFromAsarOrAppDirSync(asarMatch[1]);
      if (version) return version;
    }
    const unpackedAppMatch = /^(.*?[\\/]resources[\\/]app)(?:[\\/]|$)/i.exec(trimmedBootstrap);
    if (unpackedAppMatch?.[1]) {
      const version = readDshVersionFromAsarOrAppDirSync(
        join(dirname(unpackedAppMatch[1]), "app.asar"),
      );
      if (version) return version;
    }
  }

  // 2. Binary path -> Electron resources/app.asar or adjacent package.json
  if (options.binaryPath) {
    const binPath = options.binaryPath.trim();
    const binDir = dirname(binPath);
    const candidateAsars =
      platform === "darwin"
        ? [resolve(binDir, "..", "Resources", "app.asar"), join(binDir, "resources", "app.asar")]
        : [join(binDir, "resources", "app.asar")];
    for (const asarPath of candidateAsars) {
      const version = readDshVersionFromAsarOrAppDirSync(asarPath);
      if (version) return version;
    }

    // Walk up 0..3 parent dirs for standalone npm / node package layouts
    let cursor = binDir;
    for (let depth = 0; depth <= 3; depth += 1) {
      for (const relPkg of [
        "package.json",
        join("node_modules", "@deepseek-ai", "dsh", "package.json"),
        join("node_modules", "@deepseek-ai", "dsh-acp", "package.json"),
      ]) {
        const pkgPath = join(cursor, relPkg);
        if (isExistingFile(pkgPath)) {
          try {
            const version = readPackageVersionFromText(readFileSync(pkgPath, "utf8"), {
              requireDshName: relPkg === "package.json",
            });
            if (version) return version;
          } catch {
            // continue walking
          }
        }
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  // 3. Packaged DSH Desktop auto-discovery fallback (cache + pure FS, never spawns reg.exe synchronously)
  const packaged = findPackagedDshDesktopCli(env, platform, homeDir);
  if (packaged) {
    const asarMatch = /^(.*?[\\/]app\.asar)(?:[\\/]|$)/i.exec(packaged.bootstrapPath);
    if (asarMatch?.[1]) {
      const version = readDshVersionFromAsarOrAppDirSync(asarMatch[1]);
      if (version) return version;
    }
    const unpackedAppMatch = /^(.*?[\\/]resources[\\/]app)(?:[\\/]|$)/i.exec(
      packaged.bootstrapPath,
    );
    if (unpackedAppMatch?.[1]) {
      const version = readDshVersionFromAsarOrAppDirSync(
        join(dirname(unpackedAppMatch[1]), "app.asar"),
      );
      if (version) return version;
    }
  }

  return null;
}

export async function resolveDshInstalledVersionFastAsync(
  options: {
    binaryPath?: string | null;
    bootstrapPath?: string | null;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
  } = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();

  // 1. Direct ASAR or unpacked resources/app path from bootstrapPath
  if (options.bootstrapPath) {
    const trimmedBootstrap = options.bootstrapPath.trim();
    const asarMatch = /^(.*?[\\/]app\.asar)(?:[\\/]|$)/i.exec(trimmedBootstrap);
    if (asarMatch?.[1]) {
      const version = await readDshVersionFromAsarOrAppDirAsync(asarMatch[1]);
      if (version) return version;
    }
    const unpackedAppMatch = /^(.*?[\\/]resources[\\/]app)(?:[\\/]|$)/i.exec(trimmedBootstrap);
    if (unpackedAppMatch?.[1]) {
      const version = await readDshVersionFromAsarOrAppDirAsync(
        join(dirname(unpackedAppMatch[1]), "app.asar"),
      );
      if (version) return version;
    }
  }

  // 2. Binary path -> Electron resources/app.asar or adjacent package.json
  if (options.binaryPath) {
    const binPath = options.binaryPath.trim();
    const binDir = dirname(binPath);
    const candidateAsars =
      platform === "darwin"
        ? [resolve(binDir, "..", "Resources", "app.asar"), join(binDir, "resources", "app.asar")]
        : [join(binDir, "resources", "app.asar")];
    for (const asarPath of candidateAsars) {
      const version = await readDshVersionFromAsarOrAppDirAsync(asarPath);
      if (version) return version;
    }

    // Walk up 0..3 parent dirs for standalone npm / node package layouts
    let cursor = binDir;
    for (let depth = 0; depth <= 3; depth += 1) {
      for (const relPkg of [
        "package.json",
        join("node_modules", "@deepseek-ai", "dsh", "package.json"),
        join("node_modules", "@deepseek-ai", "dsh-acp", "package.json"),
      ]) {
        const pkgPath = join(cursor, relPkg);
        if (await isExistingFileAsync(pkgPath)) {
          try {
            const version = readPackageVersionFromText(await readFileAsync(pkgPath, "utf8"), {
              requireDshName: relPkg === "package.json",
            });
            if (version) return version;
          } catch {
            // continue walking
          }
        }
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  // 3. Packaged DSH Desktop auto-discovery fallback (cache + async FS)
  const packaged = await findPackagedDshDesktopCliAsync(env, platform, homeDir);
  if (packaged) {
    const asarMatch = /^(.*?[\\/]app\.asar)(?:[\\/]|$)/i.exec(packaged.bootstrapPath);
    if (asarMatch?.[1]) {
      const version = await readDshVersionFromAsarOrAppDirAsync(asarMatch[1]);
      if (version) return version;
    }
    const unpackedAppMatch = /^(.*?[\\/]resources[\\/]app)(?:[\\/]|$)/i.exec(
      packaged.bootstrapPath,
    );
    if (unpackedAppMatch?.[1]) {
      const version = await readDshVersionFromAsarOrAppDirAsync(
        join(dirname(unpackedAppMatch[1]), "app.asar"),
      );
      if (version) return version;
    }
  }

  return null;
}

function hasAsarEntrySync(asarPath: string, relativeEntry: string): boolean {
  const directPath = join(asarPath, ...relativeEntry.split("/"));
  if (isExistingFile(directPath)) {
    return true;
  }
  const cachedHeader = readAsarHeaderCachedSync(asarPath);
  if (!cachedHeader) {
    return false;
  }
  return lookupAsarEntryInHeader(cachedHeader.header, relativeEntry) !== null;
}

async function hasAsarEntryAsync(asarPath: string, relativeEntry: string): Promise<boolean> {
  const directPath = join(asarPath, ...relativeEntry.split("/"));
  if (await isExistingFileAsync(directPath)) {
    return true;
  }
  const cachedHeader = await readAsarHeaderCachedAsync(asarPath);
  if (!cachedHeader) {
    return false;
  }
  return lookupAsarEntryInHeader(cachedHeader.header, relativeEntry) !== null;
}

const WINDOWS_UNINSTALL_REGISTRY_KEYS = [
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
] as const;

const WINDOWS_COMMON_DRIVES = ["C:", "D:", "E:", "F:"] as const;
const WINDOWS_DSH_DRIVE_SUBDIRS = [
  "DeepSeek Harness",
  "Program Files\\DeepSeek Harness",
  "Programs\\DeepSeek Harness",
  "DSH NEXT",
  "Program Files\\DSH NEXT",
  "Programs\\DSH NEXT",
  "DSH Desktop Beta",
  "Program Files\\DSH Desktop Beta",
  "Programs\\DSH Desktop Beta",
  "DSH Desktop",
  "Program Files\\DSH Desktop",
  "Programs\\DSH Desktop",
  "DSH",
] as const;
const WINDOWS_UNINSTALLER_EXE_RE = /(?:uninstall|uninst|setup|update|squirrel)/i;
const DSH_UNINSTALL_MATCH_RE =
  /\b(?:dsh(?:\s+(?:next|desktop(?:\s+beta)?))?|deepseek\s+harness)\b/i;
const ANTIGRAVITY_UNINSTALL_MATCH_RE = /^(?:google\s+)?antigravity(?:\s|$)/i;

interface DaemonWindowsUninstallEntry {
  readonly subkey: string;
  readonly displayName?: string;
  readonly installLocation?: string;
  readonly uninstallString?: string;
  readonly quietUninstallString?: string;
  readonly displayIcon?: string;
  readonly comments?: string;
}

export type DaemonWindowsRegistryQueryRunner = (args: readonly string[]) => string | undefined;

async function runWindowsUninstallRegQueryAsync(
  args: readonly string[],
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("reg.exe", [...args], {
      timeout: WINDOWS_UNINSTALL_REG_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "buffer",
    });
    return decodeWindowsProcessOutput(stdout);
  } catch {
    return undefined;
  }
}

export function normalizeWinInstallDir(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^"+|"+$/g, "")
    .replace(/\//g, "\\");
  if (!/^[A-Za-z]:\\/.test(cleaned)) return null;
  const trimmed = cleaned.length > 3 ? cleaned.replace(/\\+$/, "") : cleaned;
  if (/^[A-Za-z]:\\Windows\\(?:System32|SysWOW64)$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function extractDirFromWinCommandOrIcon(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let candidatePath: string | null = null;
  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1);
    if (endQuote > 1) {
      candidatePath = trimmed.slice(1, endQuote).trim();
    }
  }
  if (!candidatePath) {
    const exeMatch = /^([A-Za-z]:[\\/][^"<>|*?\r\n]+?\.(?:exe|cmd|bat|ico))(?:,|\s|$)/i.exec(
      trimmed,
    );
    candidatePath = exeMatch?.[1]?.trim() ?? null;
  }
  if (!candidatePath) {
    const cleaned = trimmed
      .replace(/,-?\d+$/, "")
      .replace(/^"+|"+$/g, "")
      .trim();
    if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
      candidatePath = cleaned;
    }
  }
  if (!candidatePath || /\bmsiexec(?:\.exe)?$/i.test(candidatePath)) return null;
  const normalized = candidatePath.replace(/,-?\d+$/, "").replace(/\//g, "\\");
  if (/\.(?:exe|cmd|bat|ico|dll|lnk)$/i.test(normalized)) {
    // Registry values are always Windows paths, so parse them with win32 semantics
    // instead of the host `dirname` (which collapses `C:\a\b.exe` to `.` on POSIX).
    return normalizeWinInstallDir(win32.dirname(normalized));
  }
  return normalizeWinInstallDir(normalized);
}

function parseDaemonUninstallRegOutput(stdout: string): DaemonWindowsUninstallEntry[] {
  const entries = new Map<string, { subkey: string; values: Record<string, string> }>();
  let currentSubkey: string | null = null;
  const valueLineRe = /^\s{2,}(.+?)\s{4,}(REG_[A-Z0-9_]+)(?:\s{4,}(.*))?$/;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^End of search:/i.test(trimmed)) continue;
    if (/^HKEY_[A-Z_]+\\/.test(trimmed)) {
      currentSubkey = trimmed;
      const key = trimmed.toLowerCase();
      if (!entries.has(key)) {
        entries.set(key, { subkey: trimmed, values: {} });
      }
      continue;
    }
    if (!currentSubkey) continue;
    const match = valueLineRe.exec(rawLine);
    if (!match) continue;
    const name = match[1]?.trim().toLowerCase() ?? "";
    const type = match[2]?.trim() ?? "";
    const value = (match[3] ?? "").trim();
    if (!name || (type !== "REG_SZ" && type !== "REG_EXPAND_SZ") || !value) continue;
    const bucket = entries.get(currentSubkey.toLowerCase());
    if (bucket) bucket.values[name] = value;
  }
  return Array.from(entries.values()).map(({ subkey, values }) => ({
    subkey,
    ...(values["displayname"] ? { displayName: values["displayname"] } : {}),
    ...(values["installlocation"] ? { installLocation: values["installlocation"] } : {}),
    ...(values["uninstallstring"] ? { uninstallString: values["uninstallstring"] } : {}),
    ...(values["quietuninstallstring"]
      ? { quietUninstallString: values["quietuninstallstring"] }
      : {}),
    ...(values["displayicon"] ? { displayIcon: values["displayicon"] } : {}),
    ...(values["comments"] ? { comments: values["comments"] } : {}),
  }));
}

function mergeDaemonUninstallEntry(
  base: DaemonWindowsUninstallEntry,
  incoming: DaemonWindowsUninstallEntry,
): DaemonWindowsUninstallEntry {
  return {
    subkey: base.subkey,
    ...((incoming.displayName ?? base.displayName)
      ? { displayName: incoming.displayName ?? base.displayName }
      : {}),
    ...((incoming.installLocation ?? base.installLocation)
      ? { installLocation: incoming.installLocation ?? base.installLocation }
      : {}),
    ...((incoming.uninstallString ?? base.uninstallString)
      ? { uninstallString: incoming.uninstallString ?? base.uninstallString }
      : {}),
    ...((incoming.quietUninstallString ?? base.quietUninstallString)
      ? { quietUninstallString: incoming.quietUninstallString ?? base.quietUninstallString }
      : {}),
    ...((incoming.displayIcon ?? base.displayIcon)
      ? { displayIcon: incoming.displayIcon ?? base.displayIcon }
      : {}),
    ...((incoming.comments ?? base.comments)
      ? { comments: incoming.comments ?? base.comments }
      : {}),
  };
}

/**
 * Synchronous Uninstall registry lookup: executes an injected deterministic `queryRegistry`
 * runner directly, or consults the in-process TTL cache and schedules a non-blocking async
 * `reg.exe` warmup without ever blocking the Daemon event loop via `execFileSync("reg.exe")`.
 */
function discoverWindowsUninstallInstallDirsSync(options: {
  cacheKey: string;
  searchTerms: readonly string[];
  matchEntry: (entry: DaemonWindowsUninstallEntry) => boolean;
  queryRegistry?: DaemonWindowsRegistryQueryRunner;
  bypassCache?: boolean;
}): readonly string[] {
  const useCache = options.queryRegistry === undefined && options.bypassCache !== true;
  if (useCache) {
    const cached = getTtlCached(daemonUninstallDirsCache, options.cacheKey);
    if (cached.hit) return cached.value;
  }

  if (options.queryRegistry === undefined) {
    // Never block the Daemon event loop with synchronous `reg.exe`: warm cache asynchronously.
    if (!inFlightUninstallWarmups.has(options.cacheKey)) {
      inFlightUninstallWarmups.add(options.cacheKey);
      void discoverWindowsUninstallInstallDirsAsync({
        cacheKey: options.cacheKey,
        searchTerms: options.searchTerms,
        matchEntry: options.matchEntry,
        ...(options.bypassCache ? { bypassCache: true } : {}),
      })
        .catch(() => {})
        .finally(() => {
          inFlightUninstallWarmups.delete(options.cacheKey);
        });
    }
    return [];
  }

  const runQuery = options.queryRegistry;
  const bySubkey = new Map<string, DaemonWindowsUninstallEntry>();

  for (const rootKey of WINDOWS_UNINSTALL_REGISTRY_KEYS) {
    for (const term of options.searchTerms) {
      const stdout = runQuery(["query", rootKey, "/s", "/d", "/f", term]);
      if (!stdout) continue;
      for (const parsed of parseDaemonUninstallRegOutput(stdout)) {
        const key = parsed.subkey.toLowerCase();
        const existing = bySubkey.get(key);
        bySubkey.set(key, existing ? mergeDaemonUninstallEntry(existing, parsed) : parsed);
      }
    }
  }

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const [key, partial] of bySubkey.entries()) {
    let complete = partial;
    const hasPathSignal =
      complete.installLocation !== undefined ||
      complete.uninstallString !== undefined ||
      complete.quietUninstallString !== undefined ||
      complete.displayIcon !== undefined;
    if (!hasPathSignal || complete.displayName === undefined) {
      const fullOut = runQuery(["query", complete.subkey]);
      if (fullOut) {
        const exact = parseDaemonUninstallRegOutput(fullOut).find(
          (entry) => entry.subkey.toLowerCase() === key,
        );
        if (exact) complete = mergeDaemonUninstallEntry(complete, exact);
      }
    }
    if (!options.matchEntry(complete)) continue;
    for (const candidate of [
      normalizeWinInstallDir(complete.installLocation),
      extractDirFromWinCommandOrIcon(complete.uninstallString),
      extractDirFromWinCommandOrIcon(complete.quietUninstallString),
      extractDirFromWinCommandOrIcon(complete.displayIcon),
    ]) {
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      dirs.push(candidate);
    }
  }

  return dirs;
}

async function discoverWindowsUninstallInstallDirsAsync(options: {
  cacheKey: string;
  searchTerms: readonly string[];
  matchEntry: (entry: DaemonWindowsUninstallEntry) => boolean;
  queryRegistry?: DaemonWindowsRegistryQueryRunner;
  bypassCache?: boolean;
}): Promise<readonly string[]> {
  const useCache = options.queryRegistry === undefined && options.bypassCache !== true;
  if (useCache) {
    const cached = getTtlCached(daemonUninstallDirsCache, options.cacheKey);
    if (cached.hit) return cached.value;
  }

  const runQuery = options.queryRegistry
    ? async (args: readonly string[]) => options.queryRegistry!(args)
    : runWindowsUninstallRegQueryAsync;
  const bySubkey = new Map<string, DaemonWindowsUninstallEntry>();

  const queries: Array<Promise<string | undefined>> = [];
  for (const rootKey of WINDOWS_UNINSTALL_REGISTRY_KEYS) {
    for (const term of options.searchTerms) {
      queries.push(runQuery(["query", rootKey, "/s", "/d", "/f", term]));
    }
  }
  const outputs = await Promise.all(queries);
  for (const stdout of outputs) {
    if (!stdout) continue;
    for (const parsed of parseDaemonUninstallRegOutput(stdout)) {
      const key = parsed.subkey.toLowerCase();
      const existing = bySubkey.get(key);
      bySubkey.set(key, existing ? mergeDaemonUninstallEntry(existing, parsed) : parsed);
    }
  }

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const [key, partial] of bySubkey.entries()) {
    let complete = partial;
    const hasPathSignal =
      complete.installLocation !== undefined ||
      complete.uninstallString !== undefined ||
      complete.quietUninstallString !== undefined ||
      complete.displayIcon !== undefined;
    if (!hasPathSignal || complete.displayName === undefined) {
      const fullOut = await runQuery(["query", complete.subkey]);
      if (fullOut) {
        const exact = parseDaemonUninstallRegOutput(fullOut).find(
          (entry) => entry.subkey.toLowerCase() === key,
        );
        if (exact) complete = mergeDaemonUninstallEntry(complete, exact);
      }
    }
    if (!options.matchEntry(complete)) continue;
    for (const candidate of [
      normalizeWinInstallDir(complete.installLocation),
      extractDirFromWinCommandOrIcon(complete.uninstallString),
      extractDirFromWinCommandOrIcon(complete.quietUninstallString),
      extractDirFromWinCommandOrIcon(complete.displayIcon),
    ]) {
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      dirs.push(candidate);
    }
  }

  if (useCache) {
    setTtlCached(daemonUninstallDirsCache, options.cacheKey, dirs, dirs.length > 0);
  }
  return dirs;
}

function collectDshDirExecutableCandidatesSync(installDir: string): string[] {
  const candidates: string[] = [];
  for (const candidate of WINDOWS_DSH_DESKTOP_CANDIDATES) {
    candidates.push(join(installDir, candidate.executable));
  }
  try {
    if (existsSync(installDir)) {
      for (const name of readdirSync(installDir)) {
        if (!/\.exe$/i.test(name) || WINDOWS_UNINSTALLER_EXE_RE.test(name)) continue;
        candidates.push(join(installDir, name));
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return candidates;
}

async function collectDshDirExecutableCandidatesAsync(installDir: string): Promise<string[]> {
  const candidates: string[] = [];
  for (const candidate of WINDOWS_DSH_DESKTOP_CANDIDATES) {
    candidates.push(join(installDir, candidate.executable));
  }
  try {
    const names = await readdirAsync(installDir);
    for (const name of names) {
      if (!/\.exe$/i.test(name) || WINDOWS_UNINSTALLER_EXE_RE.test(name)) continue;
      candidates.push(join(installDir, name));
    }
  } catch {
    // ignore unreadable directory
  }
  return candidates;
}

function buildDshDiscoveryCacheKey(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  scanRegistry: boolean,
  shouldScanDriveRoots: boolean,
): string {
  const readEnv = (k: string) => readEnvCaseInsensitive(env, k, platform) ?? "";
  return [
    platform,
    homeDir,
    scanRegistry ? "reg1" : "reg0",
    shouldScanDriveRoots ? "deep1" : "deep0",
    readEnv("DSH_DESKTOP_APP_EXECUTABLE"),
    readEnv("DSH_DESKTOP_DSH_BOOTSTRAP"),
    readEnv("USERPROFILE"),
    readEnv("LOCALAPPDATA"),
    readEnv("ProgramFiles"),
    readEnv("ProgramFiles(x86)"),
    readEnv("HOME"),
  ].join("|");
}

function buildAgyDiscoveryCacheKey(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  scanRegistry: boolean,
  shouldScanDriveRoots: boolean,
): string {
  const readEnv = (k: string) => readEnvCaseInsensitive(env, k, platform) ?? "";
  return [
    platform,
    homeDir,
    scanRegistry ? "reg1" : "reg0",
    shouldScanDriveRoots ? "deep1" : "deep0",
    readEnv("USERPROFILE"),
    readEnv("LOCALAPPDATA"),
    readEnv("ProgramFiles"),
    readEnv("ProgramFiles(x86)"),
    readEnv("HOME"),
  ].join("|");
}

function isValidDshBootstrapPathSync(bootstrapPath: string): boolean {
  const trimmed = bootstrapPath.trim();
  if (trimmed.length === 0) return false;
  const asarMatch = /^(.*?[\\/]app\.asar)[\\/](.+)$/i.exec(trimmed);
  if (asarMatch?.[1] && asarMatch[2]) {
    const rel = asarMatch[2].replace(/\\/g, "/").replace(/^\/+/, "");
    return rel.length > 0 && (hasAsarEntrySync(asarMatch[1], rel) || isExistingFile(trimmed));
  }
  return isExistingFile(trimmed);
}

async function isValidDshBootstrapPathAsync(bootstrapPath: string): Promise<boolean> {
  const trimmed = bootstrapPath.trim();
  if (trimmed.length === 0) return false;
  const asarMatch = /^(.*?[\\/]app\.asar)[\\/](.+)$/i.exec(trimmed);
  if (asarMatch?.[1] && asarMatch[2]) {
    const rel = asarMatch[2].replace(/\\/g, "/").replace(/^\/+/, "");
    return (
      rel.length > 0 &&
      ((await hasAsarEntryAsync(asarMatch[1], rel)) || (await isExistingFileAsync(trimmed)))
    );
  }
  return isExistingFileAsync(trimmed);
}

function resolveDshDesktopBootstrapSync(
  executablePath: string,
  platform: NodeJS.Platform,
): string | null {
  const appDir = dirname(executablePath);
  const resourcesDir =
    platform === "darwin" ? resolve(appDir, "..", "Resources") : join(appDir, "resources");
  const asarPath = join(resourcesDir, "app.asar");
  for (const entry of DSH_ASAR_BOOTSTRAP_ENTRIES) {
    if (hasAsarEntrySync(asarPath, entry)) {
      return join(asarPath, ...entry.split("/"));
    }
  }
  const unpackedAppDir = join(resourcesDir, "app");
  for (const entry of DSH_ASAR_BOOTSTRAP_ENTRIES) {
    const candidate = join(unpackedAppDir, ...entry.split("/"));
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function resolveDshDesktopBootstrapAsync(
  executablePath: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const appDir = dirname(executablePath);
  const resourcesDir =
    platform === "darwin" ? resolve(appDir, "..", "Resources") : join(appDir, "resources");
  const asarPath = join(resourcesDir, "app.asar");
  for (const entry of DSH_ASAR_BOOTSTRAP_ENTRIES) {
    if (await hasAsarEntryAsync(asarPath, entry)) {
      return join(asarPath, ...entry.split("/"));
    }
  }
  const unpackedAppDir = join(resourcesDir, "app");
  for (const entry of DSH_ASAR_BOOTSTRAP_ENTRIES) {
    const candidate = join(unpackedAppDir, ...entry.split("/"));
    if (await isExistingFileAsync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function findPackagedDshDesktopCli(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  options: {
    queryRegistry?: DaemonWindowsRegistryQueryRunner;
    scanRegistry?: boolean;
    scanDriveRoots?: boolean;
    deepScan?: boolean;
    bypassCache?: boolean;
  } = {},
): { executablePath: string; bootstrapPath: string } | null {
  const scanRegistry = options.scanRegistry !== false;
  const shouldScanDriveRoots = options.deepScan === true || options.scanDriveRoots === true;
  const useCache = options.queryRegistry === undefined && options.bypassCache !== true;
  const cacheKey = useCache
    ? buildDshDiscoveryCacheKey(env, platform, homeDir, scanRegistry, shouldScanDriveRoots)
    : "";
  if (useCache) {
    const cached = getTtlCached(packagedDshCache, cacheKey);
    if (cached.hit) return cached.value;
  }

  const readEnv = (key: string): string | undefined => readEnvCaseInsensitive(env, key, platform);

  const explicitApp = readEnv("DSH_DESKTOP_APP_EXECUTABLE");
  const explicitBootstrap = readEnv("DSH_DESKTOP_DSH_BOOTSTRAP");
  if (explicitApp) {
    if (!isExistingFile(explicitApp)) {
      if (useCache) setTtlCached(packagedDshCache, cacheKey, null, false);
      return null;
    }
    if (explicitBootstrap) {
      if (!isValidDshBootstrapPathSync(explicitBootstrap)) {
        if (useCache) setTtlCached(packagedDshCache, cacheKey, null, false);
        return null;
      }
      const found = { executablePath: explicitApp, bootstrapPath: explicitBootstrap };
      if (useCache) setTtlCached(packagedDshCache, cacheKey, found, true);
      return found;
    }
    const inferredBootstrap = resolveDshDesktopBootstrapSync(explicitApp, platform);
    const found = inferredBootstrap
      ? { executablePath: explicitApp, bootstrapPath: inferredBootstrap }
      : null;
    if (useCache) setTtlCached(packagedDshCache, cacheKey, found, found !== null);
    return found;
  }

  const probeCandidatesSync = (
    candidates: readonly string[],
    seen: Set<string>,
  ): { executablePath: string; bootstrapPath: string } | null => {
    for (const executablePath of candidates) {
      const dedupeKey = platform === "win32" ? executablePath.toLowerCase() : executablePath;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (!isExistingFile(executablePath)) continue;
      const bootstrapPath = resolveDshDesktopBootstrapSync(executablePath, platform);
      if (bootstrapPath) {
        return { executablePath, bootstrapPath };
      }
    }
    return null;
  };

  const seen = new Set<string>();
  const fastCandidates: string[] = [];
  if (platform === "win32") {
    const userProfile = readEnv("USERPROFILE") || homeDir;
    const localAppData = readEnv("LOCALAPPDATA") || join(userProfile, "AppData", "Local");
    const programFiles = readEnv("ProgramFiles");
    const programFilesX86 = readEnv("ProgramFiles(x86)");
    const roots = [
      join(localAppData, "Programs"),
      localAppData,
      ...(programFiles ? [programFiles] : []),
      ...(programFilesX86 ? [programFilesX86] : []),
    ];
    for (const root of roots) {
      for (const candidate of WINDOWS_DSH_DESKTOP_CANDIDATES) {
        fastCandidates.push(join(root, candidate.folder, candidate.executable));
      }
    }
  } else if (platform === "darwin") {
    const home = readEnv("HOME") || homeDir;
    for (const root of ["/Applications", join(home, "Applications")]) {
      for (const candidate of MACOS_DSH_DESKTOP_CANDIDATES) {
        fastCandidates.push(
          join(root, candidate.bundle, "Contents", "MacOS", candidate.executable),
        );
      }
    }
  } else {
    const home = readEnv("HOME") || homeDir;
    for (const root of ["/opt", join(home, ".local", "opt"), join(home, "Applications")]) {
      for (const candidate of LINUX_DSH_DESKTOP_CANDIDATES) {
        fastCandidates.push(join(root, candidate.folder, candidate.executable));
      }
    }
  }

  // Fast pure-FS check FIRST (ZERO reg.exe spawns when installed in standard paths).
  const fastHit = probeCandidatesSync(fastCandidates, seen);
  if (fastHit) {
    if (useCache) setTtlCached(packagedDshCache, cacheKey, fastHit, true);
    return fastHit;
  }

  if (platform === "win32") {
    const fallbackCandidates: string[] = [];
    if (scanRegistry) {
      const registryDirs = discoverWindowsUninstallInstallDirsSync({
        cacheKey: "dsh",
        searchTerms: ["DSH", "DeepSeek"],
        matchEntry: (entry) =>
          DSH_UNINSTALL_MATCH_RE.test(entry.displayName ?? "") ||
          DSH_UNINSTALL_MATCH_RE.test(entry.comments ?? "") ||
          DSH_UNINSTALL_MATCH_RE.test(entry.uninstallString ?? "") ||
          DSH_UNINSTALL_MATCH_RE.test(entry.displayIcon ?? ""),
        ...(options.queryRegistry ? { queryRegistry: options.queryRegistry } : {}),
        ...(options.bypassCache ? { bypassCache: true } : {}),
      });
      for (const dir of registryDirs) {
        fallbackCandidates.push(...collectDshDirExecutableCandidatesSync(dir));
      }
    }

    if (shouldScanDriveRoots) {
      for (const drive of WINDOWS_COMMON_DRIVES) {
        for (const subdir of WINDOWS_DSH_DRIVE_SUBDIRS) {
          const dir = `${drive}\\${subdir}`;
          if (existsSync(dir)) {
            fallbackCandidates.push(...collectDshDirExecutableCandidatesSync(dir));
          }
        }
      }
    }

    const fallbackHit = probeCandidatesSync(fallbackCandidates, seen);
    if (fallbackHit) {
      if (useCache) setTtlCached(packagedDshCache, cacheKey, fallbackHit, true);
      return fallbackHit;
    }
  }

  if (useCache) setTtlCached(packagedDshCache, cacheKey, null, false);
  return null;
}

export async function findPackagedDshDesktopCliAsync(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  options: {
    queryRegistry?: DaemonWindowsRegistryQueryRunner;
    scanRegistry?: boolean;
    scanDriveRoots?: boolean;
    deepScan?: boolean;
    bypassCache?: boolean;
  } = {},
): Promise<{ executablePath: string; bootstrapPath: string } | null> {
  const scanRegistry = options.scanRegistry !== false;
  const shouldScanDriveRoots = options.deepScan === true || options.scanDriveRoots === true;
  const useCache = options.queryRegistry === undefined && options.bypassCache !== true;
  const cacheKey = useCache
    ? buildDshDiscoveryCacheKey(env, platform, homeDir, scanRegistry, shouldScanDriveRoots)
    : "";
  if (useCache) {
    const cached = getTtlCached(packagedDshCache, cacheKey);
    if (cached.hit) return cached.value;
  }

  const readEnv = (key: string): string | undefined => readEnvCaseInsensitive(env, key, platform);

  const explicitApp = readEnv("DSH_DESKTOP_APP_EXECUTABLE");
  const explicitBootstrap = readEnv("DSH_DESKTOP_DSH_BOOTSTRAP");
  if (explicitApp) {
    if (!(await isExistingFileAsync(explicitApp))) {
      if (useCache) setTtlCached(packagedDshCache, cacheKey, null, false);
      return null;
    }
    if (explicitBootstrap) {
      if (!(await isValidDshBootstrapPathAsync(explicitBootstrap))) {
        if (useCache) setTtlCached(packagedDshCache, cacheKey, null, false);
        return null;
      }
      const found = { executablePath: explicitApp, bootstrapPath: explicitBootstrap };
      if (useCache) setTtlCached(packagedDshCache, cacheKey, found, true);
      return found;
    }
    const inferredBootstrap = await resolveDshDesktopBootstrapAsync(explicitApp, platform);
    const found = inferredBootstrap
      ? { executablePath: explicitApp, bootstrapPath: inferredBootstrap }
      : null;
    if (useCache) setTtlCached(packagedDshCache, cacheKey, found, found !== null);
    return found;
  }

  const probeCandidatesAsync = async (
    candidates: readonly string[],
    seen: Set<string>,
  ): Promise<{ executablePath: string; bootstrapPath: string } | null> => {
    for (const executablePath of candidates) {
      const dedupeKey = platform === "win32" ? executablePath.toLowerCase() : executablePath;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (!(await isExistingFileAsync(executablePath))) continue;
      const bootstrapPath = await resolveDshDesktopBootstrapAsync(executablePath, platform);
      if (bootstrapPath) {
        return { executablePath, bootstrapPath };
      }
    }
    return null;
  };

  const seen = new Set<string>();
  const fastCandidates: string[] = [];
  if (platform === "win32") {
    const userProfile = readEnv("USERPROFILE") || homeDir;
    const localAppData = readEnv("LOCALAPPDATA") || join(userProfile, "AppData", "Local");
    const programFiles = readEnv("ProgramFiles");
    const programFilesX86 = readEnv("ProgramFiles(x86)");
    const roots = [
      join(localAppData, "Programs"),
      localAppData,
      ...(programFiles ? [programFiles] : []),
      ...(programFilesX86 ? [programFilesX86] : []),
    ];
    for (const root of roots) {
      for (const candidate of WINDOWS_DSH_DESKTOP_CANDIDATES) {
        fastCandidates.push(join(root, candidate.folder, candidate.executable));
      }
    }
  } else if (platform === "darwin") {
    const home = readEnv("HOME") || homeDir;
    for (const root of ["/Applications", join(home, "Applications")]) {
      for (const candidate of MACOS_DSH_DESKTOP_CANDIDATES) {
        fastCandidates.push(
          join(root, candidate.bundle, "Contents", "MacOS", candidate.executable),
        );
      }
    }
  } else {
    const home = readEnv("HOME") || homeDir;
    for (const root of ["/opt", join(home, ".local", "opt"), join(home, "Applications")]) {
      for (const candidate of LINUX_DSH_DESKTOP_CANDIDATES) {
        fastCandidates.push(join(root, candidate.folder, candidate.executable));
      }
    }
  }

  // Fast pure-FS check FIRST (ZERO reg.exe spawns when installed in standard paths).
  const fastHit = await probeCandidatesAsync(fastCandidates, seen);
  if (fastHit) {
    if (useCache) setTtlCached(packagedDshCache, cacheKey, fastHit, true);
    return fastHit;
  }

  if (platform === "win32") {
    const fallbackCandidates: string[] = [];
    if (scanRegistry) {
      const registryDirs = await discoverWindowsUninstallInstallDirsAsync({
        cacheKey: "dsh",
        searchTerms: ["DSH", "DeepSeek"],
        matchEntry: (entry) =>
          DSH_UNINSTALL_MATCH_RE.test(entry.displayName ?? "") ||
          DSH_UNINSTALL_MATCH_RE.test(entry.comments ?? "") ||
          DSH_UNINSTALL_MATCH_RE.test(entry.uninstallString ?? "") ||
          DSH_UNINSTALL_MATCH_RE.test(entry.displayIcon ?? ""),
        ...(options.queryRegistry ? { queryRegistry: options.queryRegistry } : {}),
        ...(options.bypassCache ? { bypassCache: true } : {}),
      });
      for (const dir of registryDirs) {
        fallbackCandidates.push(...(await collectDshDirExecutableCandidatesAsync(dir)));
      }
    }

    if (shouldScanDriveRoots) {
      for (const drive of WINDOWS_COMMON_DRIVES) {
        for (const subdir of WINDOWS_DSH_DRIVE_SUBDIRS) {
          const dir = `${drive}\\${subdir}`;
          if (await pathExistsAsync(dir)) {
            fallbackCandidates.push(...(await collectDshDirExecutableCandidatesAsync(dir)));
          }
        }
      }
    }

    const fallbackHit = await probeCandidatesAsync(fallbackCandidates, seen);
    if (fallbackHit) {
      if (useCache) setTtlCached(packagedDshCache, cacheKey, fallbackHit, true);
      return fallbackHit;
    }
  }

  if (useCache) setTtlCached(packagedDshCache, cacheKey, null, false);
  return null;
}

export function findPackagedAntigravityCli(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  options: {
    queryRegistry?: DaemonWindowsRegistryQueryRunner;
    scanRegistry?: boolean;
    scanDriveRoots?: boolean;
    deepScan?: boolean;
    bypassCache?: boolean;
  } = {},
): string | null {
  const scanRegistry = options.scanRegistry !== false;
  const shouldScanDriveRoots = options.deepScan === true || options.scanDriveRoots === true;
  const useCache = options.queryRegistry === undefined && options.bypassCache !== true;
  const cacheKey = useCache
    ? buildAgyDiscoveryCacheKey(env, platform, homeDir, scanRegistry, shouldScanDriveRoots)
    : "";
  if (useCache) {
    const cached = getTtlCached(packagedAgyCache, cacheKey);
    if (cached.hit) return cached.value;
  }

  if (platform !== "win32") {
    const home = readEnvCaseInsensitive(env, "HOME", platform) || homeDir;
    for (const candidate of [
      join(home, ".antigravity", "bin", "agy"),
      join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]) {
      if (isExistingFile(candidate)) {
        if (useCache) setTtlCached(packagedAgyCache, cacheKey, candidate, true);
        return candidate;
      }
    }
    if (useCache) setTtlCached(packagedAgyCache, cacheKey, null, false);
    return null;
  }

  const probeDirsSync = (dirs: readonly string[], seen: Set<string>): string | null => {
    for (const dir of dirs) {
      const key = dir.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      for (const exe of ["agy.exe", "agy.cmd", "agy.bat"]) {
        const candidate = join(dir, exe);
        if (isExistingFile(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  };

  const userProfile = readEnvCaseInsensitive(env, "USERPROFILE", platform) || homeDir;
  const localAppData =
    readEnvCaseInsensitive(env, "LOCALAPPDATA", platform) || join(userProfile, "AppData", "Local");
  const programFiles = readEnvCaseInsensitive(env, "ProgramFiles", platform);
  const programFilesX86 = readEnvCaseInsensitive(env, "ProgramFiles(x86)", platform);

  const seen = new Set<string>();
  const fastDirs: string[] = [
    join(localAppData, "agy", "bin"),
    join(userProfile, ".antigravity", "bin"),
    join(localAppData, "Programs", "antigravity", "bin"),
    join(localAppData, "Programs", "Antigravity"),
    ...(programFiles
      ? [join(programFiles, "Antigravity", "bin"), join(programFiles, "Antigravity")]
      : []),
    ...(programFilesX86
      ? [join(programFilesX86, "Antigravity", "bin"), join(programFilesX86, "Antigravity")]
      : []),
  ];

  // Fast pure-FS check FIRST (ZERO reg.exe spawns when installed in standard paths).
  const fastHit = probeDirsSync(fastDirs, seen);
  if (fastHit) {
    if (useCache) setTtlCached(packagedAgyCache, cacheKey, fastHit, true);
    return fastHit;
  }

  const fallbackDirs: string[] = [];
  if (scanRegistry) {
    const registryDirs = discoverWindowsUninstallInstallDirsSync({
      cacheKey: "antigravity",
      searchTerms: ["Antigravity"],
      matchEntry: (entry) =>
        entry.displayName !== undefined &&
        ANTIGRAVITY_UNINSTALL_MATCH_RE.test(entry.displayName.trim()),
      ...(options.queryRegistry ? { queryRegistry: options.queryRegistry } : {}),
      ...(options.bypassCache ? { bypassCache: true } : {}),
    });
    for (const dir of registryDirs) {
      fallbackDirs.push(join(dir, "bin"), dir, join(dir, "resources", "app", "bin"));
    }
  }

  if (shouldScanDriveRoots) {
    for (const drive of WINDOWS_COMMON_DRIVES) {
      fallbackDirs.push(
        `${drive}\\Antigravity\\bin`,
        `${drive}\\Program Files\\Antigravity\\bin`,
        `${drive}\\Programs\\Antigravity\\bin`,
      );
    }
  }

  const fallbackHit = probeDirsSync(fallbackDirs, seen);
  if (fallbackHit) {
    if (useCache) setTtlCached(packagedAgyCache, cacheKey, fallbackHit, true);
    return fallbackHit;
  }
  if (useCache) setTtlCached(packagedAgyCache, cacheKey, null, false);
  return null;
}

export async function findPackagedAntigravityCliAsync(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  options: {
    queryRegistry?: DaemonWindowsRegistryQueryRunner;
    scanRegistry?: boolean;
    scanDriveRoots?: boolean;
    deepScan?: boolean;
    bypassCache?: boolean;
  } = {},
): Promise<string | null> {
  const scanRegistry = options.scanRegistry !== false;
  const shouldScanDriveRoots = options.deepScan === true || options.scanDriveRoots === true;
  const useCache = options.queryRegistry === undefined && options.bypassCache !== true;
  const cacheKey = useCache
    ? buildAgyDiscoveryCacheKey(env, platform, homeDir, scanRegistry, shouldScanDriveRoots)
    : "";
  if (useCache) {
    const cached = getTtlCached(packagedAgyCache, cacheKey);
    if (cached.hit) return cached.value;
  }

  if (platform !== "win32") {
    const home = readEnvCaseInsensitive(env, "HOME", platform) || homeDir;
    for (const candidate of [
      join(home, ".antigravity", "bin", "agy"),
      join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]) {
      if (await isExistingFileAsync(candidate)) {
        if (useCache) setTtlCached(packagedAgyCache, cacheKey, candidate, true);
        return candidate;
      }
    }
    if (useCache) setTtlCached(packagedAgyCache, cacheKey, null, false);
    return null;
  }

  const probeDirsAsync = async (
    dirs: readonly string[],
    seen: Set<string>,
  ): Promise<string | null> => {
    for (const dir of dirs) {
      const key = dir.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      for (const exe of ["agy.exe", "agy.cmd", "agy.bat"]) {
        const candidate = join(dir, exe);
        if (await isExistingFileAsync(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  };

  const userProfile = readEnvCaseInsensitive(env, "USERPROFILE", platform) || homeDir;
  const localAppData =
    readEnvCaseInsensitive(env, "LOCALAPPDATA", platform) || join(userProfile, "AppData", "Local");
  const programFiles = readEnvCaseInsensitive(env, "ProgramFiles", platform);
  const programFilesX86 = readEnvCaseInsensitive(env, "ProgramFiles(x86)", platform);

  const seen = new Set<string>();
  const fastDirs: string[] = [
    join(localAppData, "agy", "bin"),
    join(userProfile, ".antigravity", "bin"),
    join(localAppData, "Programs", "antigravity", "bin"),
    join(localAppData, "Programs", "Antigravity"),
    ...(programFiles
      ? [join(programFiles, "Antigravity", "bin"), join(programFiles, "Antigravity")]
      : []),
    ...(programFilesX86
      ? [join(programFilesX86, "Antigravity", "bin"), join(programFilesX86, "Antigravity")]
      : []),
  ];

  // Fast pure-FS check FIRST (ZERO reg.exe spawns when installed in standard paths).
  const fastHit = await probeDirsAsync(fastDirs, seen);
  if (fastHit) {
    if (useCache) setTtlCached(packagedAgyCache, cacheKey, fastHit, true);
    return fastHit;
  }

  const fallbackDirs: string[] = [];
  if (scanRegistry) {
    const registryDirs = await discoverWindowsUninstallInstallDirsAsync({
      cacheKey: "antigravity",
      searchTerms: ["Antigravity"],
      matchEntry: (entry) =>
        entry.displayName !== undefined &&
        ANTIGRAVITY_UNINSTALL_MATCH_RE.test(entry.displayName.trim()),
      ...(options.queryRegistry ? { queryRegistry: options.queryRegistry } : {}),
      ...(options.bypassCache ? { bypassCache: true } : {}),
    });
    for (const dir of registryDirs) {
      fallbackDirs.push(join(dir, "bin"), dir, join(dir, "resources", "app", "bin"));
    }
  }

  if (shouldScanDriveRoots) {
    for (const drive of WINDOWS_COMMON_DRIVES) {
      fallbackDirs.push(
        `${drive}\\Antigravity\\bin`,
        `${drive}\\Program Files\\Antigravity\\bin`,
        `${drive}\\Programs\\Antigravity\\bin`,
      );
    }
  }

  const fallbackHit = await probeDirsAsync(fallbackDirs, seen);
  if (fallbackHit) {
    if (useCache) setTtlCached(packagedAgyCache, cacheKey, fallbackHit, true);
    return fallbackHit;
  }
  if (useCache) setTtlCached(packagedAgyCache, cacheKey, null, false);
  return null;
}

/**
 * Ultra-fast, pure-filesystem binary presence check (<10ms, ZERO subprocess spawns).
 * Checks `PATH` + standard CLI extra dirs, plus standard packaged install directories
 * for `agy` and `dsh` (never invokes `reg.exe` or any CLI subprocess).
 */
export function locateCliBinaryFastSync(
  command: string,
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
    includeFallbackDirs?: boolean;
  } = {},
): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const includeFallback = options.includeFallbackDirs !== false;
  const extraDirs = includeFallback ? getDefaultCliExtraDirs(env, platform, homeDir) : [];

  const direct = findExecutableOnPath([command], { env, platform, extraDirs });
  if (direct) {
    return direct;
  }
  if (!includeFallback) {
    return null;
  }
  const normalized = command.trim().toLowerCase();
  if (normalized === "agy") {
    return findPackagedAntigravityCli(env, platform, homeDir, {
      scanRegistry: false,
      scanDriveRoots: false,
      bypassCache: true,
    });
  }
  if (normalized === "dsh") {
    return (
      findPackagedDshDesktopCli(env, platform, homeDir, {
        scanRegistry: false,
        scanDriveRoots: false,
        bypassCache: true,
      })?.executablePath ?? null
    );
  }
  return null;
}

/**
 * Asynchronous pure-filesystem binary presence check (ZERO subprocess spawns, ZERO sync FS).
 */
export async function locateCliBinaryFastAsync(
  command: string,
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
    includeFallbackDirs?: boolean;
  } = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const includeFallback = options.includeFallbackDirs !== false;
  const extraDirs = includeFallback ? getDefaultCliExtraDirs(env, platform, homeDir) : [];

  const direct = await findExecutableOnPathAsync([command], { env, platform, extraDirs });
  if (direct) {
    return direct;
  }
  if (!includeFallback) {
    return null;
  }
  const normalized = command.trim().toLowerCase();
  if (normalized === "agy") {
    return findPackagedAntigravityCliAsync(env, platform, homeDir, {
      scanRegistry: false,
      scanDriveRoots: false,
      bypassCache: true,
    });
  }
  if (normalized === "dsh") {
    return (
      (
        await findPackagedDshDesktopCliAsync(env, platform, homeDir, {
          scanRegistry: false,
          scanDriveRoots: false,
          bypassCache: true,
        })
      )?.executablePath ?? null
    );
  }
  return null;
}

export async function defaultCliProbe(
  command: string,
  args: string[],
  timeoutMs: number,
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    includeFallbackDirs?: boolean;
    deepScan?: boolean;
    refresh?: boolean;
    bypassCache?: boolean;
  } = {},
): Promise<CliProbeResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const includeFallback = options.includeFallbackDirs !== false;
  const deepScan = options.deepScan === true;
  const bypassCache = options.refresh === true || options.bypassCache === true;
  const extraDirs = includeFallback ? getDefaultCliExtraDirs(env, platform) : [];
  const run = () =>
    probeCliVersion(command, args, timeoutMs, {
      env,
      platform,
      includeFallback,
      extraDirs,
      deepScan,
      bypassCache,
    });
  if (bypassCache) return run();

  let cache = cliProbeCaches.get(env);
  if (!cache) {
    cache = { results: new Map(), pending: new Map() };
    cliProbeCaches.set(env, cache);
  }
  const key = JSON.stringify([
    platform,
    command,
    args,
    includeFallback,
    deepScan,
    extraDirs,
    readEnvCaseInsensitive(env, "PATH", platform),
    readEnvCaseInsensitive(env, "PATHEXT", platform),
    includeFallback && command.trim().toLowerCase() === "dsh"
      ? buildDshDiscoveryCacheKey(env, platform, homedir(), true, deepScan)
      : includeFallback && command.trim().toLowerCase() === "agy"
        ? buildAgyDiscoveryCacheKey(env, platform, homedir(), true, deepScan)
        : undefined,
  ]);
  const cached = getTtlCached(cache.results, key);
  if (cached.hit) return { ...cached.value };

  // 仅共享同一超时预算下的版本探测，派发鉴权和策略校验仍由每次调用单独执行。
  const pendingKey = `${timeoutMs}:${key}`;
  const pending = cache.pending.get(pendingKey);
  if (pending) return { ...(await pending) };
  const task = run();
  cache.pending.set(pendingKey, task);
  try {
    const result = await task;
    if (result.timedOut !== true) {
      setTtlCached(cache.results, key, result, result.found && !result.error);
    }
    return { ...result };
  } finally {
    cache.pending.delete(pendingKey);
  }
}

async function probeCliVersion(
  command: string,
  args: string[],
  timeoutMs: number,
  options: {
    env: Record<string, string | undefined>;
    platform: NodeJS.Platform;
    includeFallback: boolean;
    extraDirs: string[];
    deepScan: boolean;
    bypassCache: boolean;
  },
): Promise<CliProbeResult> {
  const started = performance.now();
  const { env, platform, includeFallback, extraDirs, deepScan, bypassCache } = options;
  let located = await findExecutableOnPathAsync([command], {
    env,
    platform,
    extraDirs,
  });
  if (!located && command.trim().toLowerCase() === "agy" && includeFallback) {
    located = await findPackagedAntigravityCliAsync(env, platform, homedir(), {
      deepScan,
      bypassCache,
    });
  }
  if (!located) {
    if (command.trim().toLowerCase() === "dsh" && includeFallback) {
      const packagedDsh = await findPackagedDshDesktopCliAsync(env, platform, homedir(), {
        deepScan,
        bypassCache,
      });
      if (packagedDsh) {
        const fastVersion = await resolveDshInstalledVersionFastAsync({
          binaryPath: packagedDsh.executablePath,
          bootstrapPath: packagedDsh.bootstrapPath,
          env,
          platform,
        });
        if (fastVersion) {
          return {
            found: true,
            path: packagedDsh.executablePath,
            version: fastVersion,
            latencyMs: Math.max(0, Math.round(performance.now() - started)),
          };
        }
        const dshEnv: Record<string, string | undefined> = {};
        for (const [key, value] of Object.entries(env)) {
          const upper = key.toUpperCase();
          if (upper === "ELECTRON_RUN_AS_NODE" || upper === "DSH_DESKTOP_DEFAULT_PROFILE") {
            continue;
          }
          dshEnv[key] = value;
        }
        dshEnv["ELECTRON_RUN_AS_NODE"] = "1";
        try {
          const dshExecStarted = performance.now();
          const result = await runWithCliSpawnLimit(
            () =>
              new Promise<{ stdout: string; stderr: string }>((resolveExec, rejectExec) => {
                const spawnStarted = performance.now();
                const child = execFile(
                  packagedDsh.executablePath,
                  ["--expose-internals", packagedDsh.bootstrapPath, ...args],
                  {
                    timeout: timeoutMs,
                    windowsHide: true,
                    maxBuffer: 512 * 1024,
                    env: dshEnv,
                  },
                  (err, stdout, stderr) => {
                    if (err) {
                      const spawnElapsed = Math.max(0, performance.now() - spawnStarted);
                      if (isProcessTimeoutError(err, spawnElapsed, timeoutMs)) {
                        (err as Error & { prismuxTimedOut?: boolean }).prismuxTimedOut = true;
                      }
                      rejectExec(err);
                      return;
                    }
                    resolveExec({
                      stdout: String(stdout ?? ""),
                      stderr: String(stderr ?? ""),
                    });
                  },
                );
                child.stdin?.on("error", () => {
                  // Ignore EPIPE when child exits before stdin closes.
                });
                try {
                  child.stdin?.end();
                } catch {
                  // ignore stdin close failure
                }
              }),
          );
          const combined = `${result.stdout}\n${result.stderr}`;
          return {
            found: true,
            path: packagedDsh.executablePath,
            version: extractFirstVersionLine(combined),
            latencyMs: Math.max(0, Math.round(performance.now() - dshExecStarted)),
          };
        } catch (err) {
          const timedOut = isProcessTimeoutError(err, performance.now() - started, timeoutMs);
          return {
            found: true,
            path: packagedDsh.executablePath,
            version: null,
            latencyMs: Math.max(0, Math.round(performance.now() - started)),
            ...(timedOut ? { timedOut: true } : {}),
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }
    return {
      found: false,
      path: null,
      version: null,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
      error: `PATH 中未找到 ${command}`,
    };
  }

  try {
    const { stdout, stderr } = await execSafeCli(located, args, timeoutMs, {
      env,
      platform,
    });
    const combined = `${stdout}\n${stderr}`;
    let version = extractFirstVersionLine(combined);
    if (command.trim().toLowerCase() === "dsh" && isPlaceholderDshVersion(version)) {
      const fastVersion = await resolveDshInstalledVersionFastAsync({
        binaryPath: located,
        env,
        platform,
      });
      if (fastVersion) {
        version = fastVersion;
      }
    }
    return {
      found: true,
      path: located,
      version,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  } catch (err) {
    if (command.trim().toLowerCase() === "dsh") {
      const fastVersion = await resolveDshInstalledVersionFastAsync({
        binaryPath: located,
        env,
        platform,
      });
      if (fastVersion) {
        return {
          found: true,
          path: located,
          version: fastVersion,
          latencyMs: Math.max(0, Math.round(performance.now() - started)),
        };
      }
    }
    const timedOut = isProcessTimeoutError(err, performance.now() - started, timeoutMs);
    return {
      found: true,
      path: located,
      version: null,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
      ...(timedOut ? { timedOut: true } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
