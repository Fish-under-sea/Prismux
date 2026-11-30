// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@prismux/core-shared/HostProcess";
import {
  discoverWindowsUninstallInstallDirs,
  npmNodeShimCommand,
  npmShimExecutable,
  resolveKnownAgentCliDirs,
  type SpawnExecutableResolver,
  type WindowsRegistryQueryRunner,
} from "@prismux/core-shared/shell";

const BARE_DSH_COMMAND_PATTERN = /^dsh(?:\.cmd|\.bat|\.exe)?$/iu;
const DSH_DESKTOP_EXE_PATTERN =
  /^(?:dsh(?:\s+(?:next|desktop(?:\s+beta)?)|-desktop(?:-(?:next|beta))?)?|deepseek[\s-]+harness)(?:\.exe)?$/iu;
const DSH_UNINSTALL_ENTRY_PATTERN =
  /\b(?:dsh(?:\s+(?:next|desktop(?:\s+beta)?))?|deepseek\s+harness)\b/iu;
const WINDOWS_UNINSTALLER_EXE_PATTERN = /(?:uninstall|uninst|setup|update|squirrel)/iu;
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
const DSH_NEXT_HOME_APP_FOLDERS = [
  "DSH NEXT",
  "DSH Desktop Beta",
  "DSH",
  "DeepSeek Harness",
] as const;
const DSH_STABLE_DATA_DIR_APP_FOLDERS = ["DSH Desktop", "dsh-desktop"] as const;
const DSH_ENTRY_SCRIPT_PATTERN =
  /(?:^|[\\/])(?:resources[\\/]app(?:\.asar)?[\\/]lib[\\/]desktop-cli\.js|@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]cli\.js|@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js|dsh[\\/](?:current[\\/])?lib[\\/]bin\.js)$/iu;
const DSH_DESKTOP_BOOTSTRAP_ENTRIES = [
  "lib/desktop-cli.js",
  "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js",
  "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "node_modules/@deepseek-ai/dsh/lib/bin.js",
] as const;
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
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

// pnpm/npm global `.cmd` shims commonly invoke `"%_prog%" ... "%~dp0\..." %*`, `"%_prog%" "%dp0%\..." %*`, or `node "%~dp0\..." %*`.
const PNPM_NODE_SHIM_RUN =
  /"(?:%_prog%|node(?:\.exe)?)"\s+((?:--[^"% ]+\s+)*)"%(?:~dp0|dp0%)[\\/]+([^"%]+?\.(?:c|m)?js)"\s+%\*/iu;

export interface LocalAcpSpawnResolution {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}

export interface LocalAcpResolutionFs {
  readonly isFile: (filePath: string) => boolean;
  readonly isDirectory: (filePath: string) => boolean;
  readonly readTextFile: (filePath: string) => string | undefined;
  readonly hasAsarEntry: (asarPath: string, relativeEntry: string) => boolean;
  readonly listDirectory?: (dirPath: string) => ReadonlyArray<string>;
}

function defaultListDirectory(dirPath: string): ReadonlyArray<string> {
  try {
    return NodeFS.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function defaultIsFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultIsDirectory(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadTextFile(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

const DSH_ASAR_PACKAGE_JSON_CANDIDATES = [
  "dsh/node_modules/@deepseek-ai/dsh/package.json",
  "dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json",
  "dsh/node_modules/@deepseek-ai/dsh-acp/package.json",
  "dsh/package.json",
  "node_modules/@deepseek-ai/dsh/package.json",
  "node_modules/@deepseek-ai/dsh-acp/package.json",
  "package.json",
] as const;
const MAX_ASAR_TEXT_ENTRY_BYTES = 4 * 1024 * 1024;
const DSH_SEMVER_PATTERN = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/u;
const DSH_PACKAGE_NAME_PATTERN =
  /^(?:@deepseek-ai\/dsh(?:-[a-z0-9-]+)?|dsh|dsh-desktop(?:-next|-beta)?|dsh-plugin-desktop(?:-beta)?|deepseek-harness)$/iu;

interface AsarFileLeaf {
  readonly size: number;
  readonly offset?: string | number;
  readonly unpacked?: boolean;
}

interface CachedAsarHeader {
  readonly mtimeMs: number;
  readonly size: number;
  readonly headerSize: number;
  readonly header: { readonly files?: Record<string, unknown> };
}

const MAX_ASAR_HEADER_CACHE_ENTRIES = 32;
const asarHeaderCache = new Map<string, CachedAsarHeader>();
let asarHeaderCacheParses = 0;
let asarHeaderCacheHits = 0;

/** Clears the in-process `(asarPath, mtimeMs, size)` parsed ASAR header cache. */
export function clearAsarHeaderCache(): void {
  asarHeaderCache.clear();
  asarHeaderCacheParses = 0;
  asarHeaderCacheHits = 0;
}

/** Returns diagnostic counters for the in-process ASAR header cache. */
export function getAsarHeaderCacheStats(): {
  readonly parses: number;
  readonly hits: number;
  readonly size: number;
} {
  return {
    parses: asarHeaderCacheParses,
    hits: asarHeaderCacheHits,
    size: asarHeaderCache.size,
  };
}

function readAsarHeaderCachedSync(asarPath: string): CachedAsarHeader | undefined {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(asarPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) {
    return undefined;
  }
  const cacheKey = NodePath.resolve(asarPath);
  const cached = asarHeaderCache.get(cacheKey);
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    asarHeaderCacheHits += 1;
    asarHeaderCache.delete(cacheKey);
    asarHeaderCache.set(cacheKey, cached);
    return cached;
  }

  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(asarPath, "r");
    const prefix = Buffer.alloc(16);
    if (NodeFS.readSync(fd, prefix, 0, 16, 0) < 16) return undefined;
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    if (
      headerSize === 0 ||
      jsonSize === 0 ||
      jsonSize > MAX_ASAR_HEADER_BYTES ||
      headerSize < jsonSize
    ) {
      return undefined;
    }
    const jsonBuffer = Buffer.alloc(jsonSize);
    if (NodeFS.readSync(fd, jsonBuffer, 0, jsonSize, 16) < jsonSize) return undefined;
    const header = JSON.parse(jsonBuffer.toString("utf8")) as {
      readonly files?: Record<string, unknown>;
    };
    asarHeaderCacheParses += 1;
    const entry: CachedAsarHeader = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      headerSize,
      header,
    };
    if (asarHeaderCache.has(cacheKey)) {
      asarHeaderCache.delete(cacheKey);
    } else if (asarHeaderCache.size >= MAX_ASAR_HEADER_CACHE_ENTRIES) {
      const oldestKey = asarHeaderCache.keys().next().value;
      if (oldestKey !== undefined) {
        asarHeaderCache.delete(oldestKey);
      }
    }
    asarHeaderCache.set(cacheKey, entry);
    return entry;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
  }
}

function lookupAsarLeafInHeader(
  parsed: { readonly files?: Record<string, unknown> },
  relativeEntry: string,
): AsarFileLeaf | undefined {
  let cursor: unknown = parsed;
  for (const segment of relativeEntry.split("/")) {
    if (cursor === null || typeof cursor !== "object" || !("files" in cursor)) {
      return undefined;
    }
    const files = (cursor as { readonly files?: Record<string, unknown> }).files;
    if (!files || !Object.hasOwn(files, segment)) {
      return undefined;
    }
    cursor = files[segment];
  }
  if (cursor === null || typeof cursor !== "object" || "files" in cursor) {
    return undefined;
  }
  const leaf = cursor as { size?: unknown; offset?: unknown; unpacked?: unknown };
  if (typeof leaf.size !== "number" || !Number.isFinite(leaf.size) || leaf.size < 0) {
    return undefined;
  }
  return {
    size: leaf.size,
    ...(typeof leaf.offset === "string" || typeof leaf.offset === "number"
      ? { offset: leaf.offset }
      : {}),
    ...(leaf.unpacked === true ? { unpacked: true } : {}),
  };
}

/**
 * Reads a UTF-8 text entry (such as `package.json`) directly from an Electron `app.asar`
 * archive — or from an unpacked/mock directory at `asarPath` — with zero subprocesses.
 * Caches parsed ASAR headers by `(asarPath, mtimeMs, size)` so multi-candidate probes
 * never re-parse the archive header JSON.
 */
export function readAsarTextEntrySync(asarPath: string, relativeEntry: string): string | undefined {
  const directPath = NodePath.join(asarPath, ...relativeEntry.split("/"));
  if (defaultIsFile(directPath)) {
    return defaultReadTextFile(directPath);
  }
  const cachedHeader = readAsarHeaderCachedSync(asarPath);
  if (cachedHeader === undefined) {
    return undefined;
  }
  const leaf = lookupAsarLeafInHeader(cachedHeader.header, relativeEntry);
  if (leaf === undefined) return undefined;
  if (leaf.unpacked === true) {
    const unpackedPath = NodePath.join(`${asarPath}.unpacked`, ...relativeEntry.split("/"));
    return defaultIsFile(unpackedPath) ? defaultReadTextFile(unpackedPath) : undefined;
  }
  if (leaf.size > MAX_ASAR_TEXT_ENTRY_BYTES || leaf.offset === undefined) {
    return undefined;
  }
  const relOffset = Number(leaf.offset);
  if (!Number.isSafeInteger(relOffset) || relOffset < 0) return undefined;
  const dataOffset = 8 + cachedHeader.headerSize + relOffset;
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(asarPath, "r");
    const payload = Buffer.alloc(leaf.size);
    if (NodeFS.readSync(fd, payload, 0, leaf.size, dataOffset) < leaf.size) return undefined;
    return payload.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Checks whether `relativeEntry` (POSIX slash path) exists inside an Electron `app.asar`
 * archive — or inside an unpacked/mock directory at `asarPath` — in both Electron and plain
 * Node.js (where `fs.statSync(".../app.asar/lib/desktop-cli.js")` fails with `ENOTDIR`).
 * Caches parsed ASAR headers by `(asarPath, mtimeMs, size)`.
 */
export function hasAsarEntrySync(asarPath: string, relativeEntry: string): boolean {
  const directPath = NodePath.join(asarPath, ...relativeEntry.split("/"));
  if (defaultIsFile(directPath)) {
    return true;
  }
  const cachedHeader = readAsarHeaderCachedSync(asarPath);
  if (cachedHeader === undefined) {
    return false;
  }
  return lookupAsarLeafInHeader(cachedHeader.header, relativeEntry) !== undefined;
}

/**
 * Returns true when a reported DSH version is missing or `@deepseek-ai/dsh-acp`'s hardcoded
 * `"0.0.1"` placeholder.
 */
export function isPlaceholderDshVersion(version: string | null | undefined): boolean {
  if (typeof version !== "string") return true;
  const normalized = version.trim().replace(/^v/iu, "");
  return normalized.length === 0 || normalized === "0.0.0" || normalized === "0.0.1";
}

export function parseDshVersion(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = DSH_SEMVER_PATTERN.exec(raw.trim());
  const version = match?.[1]?.trim();
  if (!version || isPlaceholderDshVersion(version)) {
    return undefined;
  }
  return version;
}

/**
 * Prefers the real installed DSH version over `@deepseek-ai/dsh-acp`'s hardcoded `"0.0.1"`
 * `agentInfo.version`, falling back to `agentInfo.version` only if no real version was found.
 */
export function selectPreferredDshVersion(
  installedVersion: string | null | undefined,
  agentInfoVersion: string | null | undefined,
): string | undefined {
  const realInstalled = parseDshVersion(installedVersion);
  if (realInstalled !== undefined) {
    return realInstalled;
  }
  const fallback = agentInfoVersion?.trim();
  return fallback && fallback.length > 0 ? fallback : undefined;
}

export interface DshVersionResolutionFs {
  readonly isFile: (filePath: string) => boolean;
  readonly readTextFile: (filePath: string) => string | undefined;
  readonly readAsarTextEntry: (asarPath: string, relativeEntry: string) => string | undefined;
}

export interface ResolveDshInstalledVersionInput {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fs?: Partial<DshVersionResolutionFs> | undefined;
  readonly runVersionCommand?:
    | ((command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => string | undefined)
    | undefined;
}

function readPackageVersionJson(
  rawJson: string | undefined,
  options: { readonly requireDshName?: boolean } = {},
): string | undefined {
  if (!rawJson) return undefined;
  try {
    const parsed = JSON.parse(rawJson) as { readonly name?: unknown; readonly version?: unknown };
    if (
      options.requireDshName &&
      (typeof parsed.name !== "string" || !DSH_PACKAGE_NAME_PATTERN.test(parsed.name.trim()))
    ) {
      return undefined;
    }
    return parseDshVersion(typeof parsed.version === "string" ? parsed.version : undefined);
  } catch {
    return undefined;
  }
}

function extractAsarPathFromArg(arg: string): string | undefined {
  const match = /^(.*?[\\/]app\.asar)(?:[\\/]|$)/iu.exec(arg.trim());
  return match?.[1];
}

function resolveDshVersionFromAsarOrAppDir(
  asarPath: string,
  pathApi: typeof NodePath.win32 | typeof NodePath.posix,
  fs: DshVersionResolutionFs,
): string | undefined {
  for (const relativeEntry of DSH_ASAR_PACKAGE_JSON_CANDIDATES) {
    const version = readPackageVersionJson(fs.readAsarTextEntry(asarPath, relativeEntry));
    if (version !== undefined) return version;
  }
  const siblingAppDir = pathApi.join(pathApi.dirname(asarPath), "app");
  for (const relativeEntry of DSH_ASAR_PACKAGE_JSON_CANDIDATES) {
    const filePath = pathApi.join(siblingAppDir, ...relativeEntry.split("/"));
    if (fs.isFile(filePath)) {
      const version = readPackageVersionJson(fs.readTextFile(filePath));
      if (version !== undefined) return version;
    }
  }
  return undefined;
}

function resolveDshVersionWalkingParents(
  startDir: string,
  pathApi: typeof NodePath.win32 | typeof NodePath.posix,
  fs: DshVersionResolutionFs,
): string | undefined {
  let cursor = startDir;
  for (let depth = 0; depth <= 3; depth += 1) {
    const candidates: ReadonlyArray<{
      readonly filePath: string;
      readonly requireDshName: boolean;
    }> = [
      { filePath: pathApi.join(cursor, "package.json"), requireDshName: true },
      {
        filePath: pathApi.join(
          cursor,
          "dsh",
          "node_modules",
          "@deepseek-ai",
          "dsh",
          "package.json",
        ),
        requireDshName: false,
      },
      {
        filePath: pathApi.join(
          cursor,
          "dsh",
          "node_modules",
          "@deepseek-ai",
          "dsh-desktop-host",
          "package.json",
        ),
        requireDshName: false,
      },
      {
        filePath: pathApi.join(cursor, "node_modules", "@deepseek-ai", "dsh", "package.json"),
        requireDshName: false,
      },
      {
        filePath: pathApi.join(cursor, "node_modules", "@deepseek-ai", "dsh-acp", "package.json"),
        requireDshName: false,
      },
    ];
    for (const candidate of candidates) {
      if (fs.isFile(candidate.filePath)) {
        const version = readPackageVersionJson(fs.readTextFile(candidate.filePath), {
          requireDshName: candidate.requireDshName,
        });
        if (version !== undefined) return version;
      }
    }
    const parent = pathApi.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

function defaultRunDshVersionCommand(
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  try {
    const output = NodeChildProcess.execFileSync(command, args, {
      env,
      encoding: "utf8",
      timeout: 1_500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return typeof output === "string" ? output : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the real installed DeepSeek Harness (`dsh` / `DSH NEXT`) version directly from
 * packaged Electron `app.asar` metadata, sibling unpacked `resources/app/package.json`,
 * npm package `package.json`, or (for standalone `dsh` binaries) `dsh --version`.
 */
export function resolveDshInstalledVersion(
  launch: ResolveDshInstalledVersionInput,
): string | undefined {
  const platform = launch.platform ?? HostProcess.Platform.defaultValue();
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const fs: DshVersionResolutionFs = {
    isFile: launch.fs?.isFile ?? defaultIsFile,
    readTextFile: launch.fs?.readTextFile ?? defaultReadTextFile,
    readAsarTextEntry: launch.fs?.readAsarTextEntry ?? readAsarTextEntrySync,
  };
  const command = launch.command.trim();
  const args = launch.args ?? [];
  const env = launch.env ?? HostProcess.Environment.defaultValue();

  // 1. Packaged Electron `.asar` path inside args (e.g. `.../resources/app.asar/lib/desktop-cli.js`)
  for (const arg of args) {
    const asarPath = extractAsarPathFromArg(arg);
    if (asarPath !== undefined) {
      const version = resolveDshVersionFromAsarOrAppDir(asarPath, pathApi, fs);
      if (version !== undefined) return version;
    }
  }

  // 2. Electron desktop executable next to `resources/app.asar` / `../Resources/app.asar`
  const commandBasename = command.split(/[\\/]/u).at(-1) ?? "";
  if (command.length > 0 && DSH_DESKTOP_EXE_PATTERN.test(commandBasename)) {
    const appDir = pathApi.dirname(command);
    const asarCandidates =
      platform === "darwin"
        ? [
            pathApi.resolve(appDir, "..", "Resources", "app.asar"),
            pathApi.join(appDir, "resources", "app.asar"),
          ]
        : [pathApi.join(appDir, "resources", "app.asar")];
    for (const asarPath of asarCandidates) {
      const version = resolveDshVersionFromAsarOrAppDir(asarPath, pathApi, fs);
      if (version !== undefined) return version;
    }
  }

  // 3. Standalone JS script path in args (e.g. `node .../node_modules/@deepseek-ai/dsh/lib/bin.js acp`)
  for (const arg of args) {
    const trimmed = arg.trim();
    if (
      /\.(?:c|m)?js$/iu.test(trimmed) &&
      extractAsarPathFromArg(trimmed) === undefined &&
      (trimmed.includes("/") || trimmed.includes("\\"))
    ) {
      const version = resolveDshVersionWalkingParents(pathApi.dirname(trimmed), pathApi, fs);
      if (version !== undefined) return version;
    }
  }

  // 4. Standalone binary path on disk (walking up 1-3 parent directories for package.json)
  if (command.includes("/") || command.includes("\\")) {
    const version = resolveDshVersionWalkingParents(pathApi.dirname(command), pathApi, fs);
    if (version !== undefined) return version;
  }

  // 5. Fallback `dsh --version` ONLY for standalone `dsh` binaries (never arbitrary node scripts)
  if (command.length > 0 && BARE_DSH_COMMAND_PATTERN.test(commandBasename)) {
    const runner = launch.runVersionCommand ?? defaultRunDshVersionCommand;
    const output = runner(command, ["--version"], env);
    const parsed = parseDshVersion(output);
    if (parsed !== undefined) return parsed;
  }

  return undefined;
}

const DEFAULT_FS: LocalAcpResolutionFs = {
  isFile: defaultIsFile,
  isDirectory: defaultIsDirectory,
  readTextFile: defaultReadTextFile,
  hasAsarEntry: hasAsarEntrySync,
  listDirectory: defaultListDirectory,
};

function readEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") {
    const raw = env[name]?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  }
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target) {
      const trimmed = value?.trim();
      if (trimmed && trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function withEnvOverrides(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  overrides: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const overrideUpperKeys = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const compareKey = platform === "win32" ? key.toUpperCase() : key;
    if (
      (platform === "win32" && overrideUpperKeys.has(compareKey)) ||
      (platform !== "win32" && Object.hasOwn(overrides, key))
    ) {
      continue;
    }
    next[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      next[key] = value;
    }
  }
  return next;
}

function isBareDshCommand(commandPath: string): boolean {
  const trimmed = commandPath.trim();
  return (
    !trimmed.includes("/") && !trimmed.includes("\\") && BARE_DSH_COMMAND_PATTERN.test(trimmed)
  );
}

export function isDshEntryScriptArg(arg: string): boolean {
  return DSH_ENTRY_SCRIPT_PATTERN.test(arg.trim());
}

/**
 * Returns true when a local ACP spawn launches DeepSeek Harness (`dsh`), either directly,
 * through an unwrapped npm/pnpm Node script (`@deepseek-ai/dsh/lib/bin.js`), through official
 * DeepSeek Harness Desktop (`.../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`),
 * or through packaged DSH NEXT / DSH Desktop Beta / DSH Desktop (`resources/app[.asar]/lib/desktop-cli.js`).
 */
export function isDeepSeekHarnessSpawn(commandPath: string, args: ReadonlyArray<string>): boolean {
  const basename = commandPath.trim().split(/[\\/]/u).at(-1) ?? "";
  return (
    BARE_DSH_COMMAND_PATTERN.test(basename) ||
    DSH_DESKTOP_EXE_PATTERN.test(basename) ||
    args.some(isDshEntryScriptArg)
  );
}

/**
 * Returns the index in `args` where `dsh`'s own CLI arguments begin (e.g. `"acp"` or
 * `"--profile"`), skipping leading runtime flags (`--expose-internals`) and JS entry paths.
 */
export function findDeepSeekCliArgStart(args: ReadonlyArray<string>): number {
  const entryIndex = args.findIndex(isDshEntryScriptArg);
  if (entryIndex !== -1) {
    return entryIndex + 1;
  }
  let index = 0;
  while (index < args.length && args[index] === "--expose-internals") {
    index += 1;
  }
  const candidateScript = args[index];
  if (candidateScript !== undefined && /\.(?:c|m)?js$/iu.test(candidateScript)) {
    return index + 1;
  }
  return 0;
}

/**
 * Normalizes bare `dsh acp [...]` shorthand into canonical `dsh --profile acp [...]` so every
 * DeepSeek Harness CLI & Desktop version (including pre-shorthand `<0.2.1` builds and shims with
 * `DSH_DESKTOP_DEFAULT_PROFILE=desktop`) boots the ACP profile deterministically.
 */
export function normalizeDeepSeekCliArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const cliStart = findDeepSeekCliArgStart(args);
  const cliArgs = args.slice(cliStart);
  if (cliArgs[0] !== "acp") {
    return args;
  }
  const alreadyHasProfile = cliArgs.some(
    (arg) => arg === "--profile" || arg.startsWith("--profile="),
  );
  if (alreadyHasProfile) {
    return args;
  }
  return [...args.slice(0, cliStart), "--profile", "acp", ...cliArgs.slice(1)];
}

type DshDesktopFlavor = "official" | "next" | "beta" | "stable" | "unknown";

function classifyDshDesktopFlavor(hint: string | undefined): DshDesktopFlavor {
  if (!hint) return "unknown";
  const normalized = hint.trim().toLowerCase();
  if (normalized.includes("dsh next") || normalized.includes("dsh-desktop-next")) return "next";
  if (normalized.includes("dsh desktop beta") || normalized.includes("dsh-desktop-beta")) {
    return "beta";
  }
  if (normalized.includes("dsh desktop") || /(?:^|[\\/])dsh-desktop(?:\.exe)?$/u.test(normalized)) {
    return "stable";
  }
  if (
    normalized.includes("deepseek harness") ||
    normalized.includes("deepseek-harness") ||
    normalized.includes("dsh-desktop-host")
  ) {
    return "official";
  }
  return "unknown";
}

function readJsonDirectoryField(
  filePath: string,
  field: "home" | "activeHome",
  fs: Pick<LocalAcpResolutionFs, "isDirectory" | "readTextFile">,
): string | undefined {
  const raw = fs.readTextFile(filePath);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Readonly<Record<string, unknown>>;
    const value = parsed[field];
    if (typeof value === "string" && value.trim().length > 0) {
      const candidate = value.trim();
      if (fs.isDirectory(candidate)) return candidate;
    }
  } catch {}
  return undefined;
}

export function resolveDshDesktopHome(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fs: Pick<LocalAcpResolutionFs, "isDirectory" | "readTextFile"> = DEFAULT_FS,
  preferredAppHint?: string,
): string | undefined {
  if (readEnvValue(env, "DSH_HOME", platform) !== undefined) {
    return undefined;
  }
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  let configBaseDir: string | undefined;
  let fallbackDotDshDir: string | undefined;
  if (platform === "win32") {
    const userProfile = readEnvValue(env, "USERPROFILE", platform);
    configBaseDir =
      readEnvValue(env, "APPDATA", platform) ??
      (userProfile ? path.join(userProfile, "AppData", "Roaming") : undefined);
    if (userProfile) {
      fallbackDotDshDir = path.join(userProfile, ".dsh");
    }
  } else if (platform === "darwin") {
    const home = readEnvValue(env, "HOME", platform);
    if (home) {
      configBaseDir = path.join(home, "Library", "Application Support");
      fallbackDotDshDir = path.join(home, ".dsh");
    }
  } else {
    const home = readEnvValue(env, "HOME", platform);
    configBaseDir =
      readEnvValue(env, "XDG_CONFIG_HOME", platform) ??
      (home ? path.join(home, ".config") : undefined);
    if (home) {
      fallbackDotDshDir = path.join(home, ".dsh");
    }
  }

  const nextLocatorsFor = (
    folder: string,
  ): ReadonlyArray<{ readonly filePath: string; readonly field: "home" }> =>
    configBaseDir
      ? [
          {
            filePath: path.join(configBaseDir, folder, "home", "desktop-next-location.json"),
            field: "home",
          },
          {
            filePath: path.join(configBaseDir, folder, "home", "desktop-next-last-home.json"),
            field: "home",
          },
        ]
      : [];

  const stableLocators: ReadonlyArray<{ readonly filePath: string; readonly field: "activeHome" }> =
    configBaseDir
      ? DSH_STABLE_DATA_DIR_APP_FOLDERS.map((folder) => ({
          filePath: path.join(configBaseDir, folder, "data-directory", "state.json"),
          field: "activeHome" as const,
        }))
      : [];

  const nextEnvHome = readEnvValue(env, "DSH_DESKTOP_NEXT_HOME", platform);
  const resolvedNextEnvHome = nextEnvHome && fs.isDirectory(nextEnvHome) ? nextEnvHome : undefined;
  const resolvedDotDsh =
    fallbackDotDshDir && fs.isDirectory(fallbackDotDshDir) ? fallbackDotDshDir : undefined;

  const checkLocators = (
    locators: ReadonlyArray<{ readonly filePath: string; readonly field: "home" | "activeHome" }>,
  ): string | undefined => {
    for (const locator of locators) {
      const hit = readJsonDirectoryField(locator.filePath, locator.field, fs);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const flavor = classifyDshDesktopFlavor(preferredAppHint);
  if (flavor === "official") {
    // Official DeepSeek Harness Desktop strictly uses `DSH_HOME` -> `~/.dsh` (never hijacked by stale DSH NEXT markers).
    return (
      checkLocators(nextLocatorsFor("DeepSeek Harness")) ??
      resolvedDotDsh ??
      checkLocators([
        ...nextLocatorsFor("DSH NEXT"),
        ...nextLocatorsFor("DSH Desktop Beta"),
        ...stableLocators,
        ...nextLocatorsFor("DSH"),
      ]) ??
      resolvedNextEnvHome
    );
  }
  if (flavor === "next") {
    return checkLocators(nextLocatorsFor("DSH NEXT")) ?? resolvedNextEnvHome ?? resolvedDotDsh;
  }
  if (flavor === "beta") {
    return (
      checkLocators(nextLocatorsFor("DSH Desktop Beta")) ?? resolvedNextEnvHome ?? resolvedDotDsh
    );
  }
  if (flavor === "stable") {
    return checkLocators(stableLocators) ?? resolvedDotDsh;
  }

  // Generic / shared discovery (usage scanner, skills scanner, unknown desktop name):
  const allLocators: Array<{ readonly filePath: string; readonly field: "home" | "activeHome" }> =
    [];
  for (const folder of DSH_NEXT_HOME_APP_FOLDERS) {
    allLocators.push(...nextLocatorsFor(folder));
  }
  allLocators.push(...stableLocators);
  return checkLocators(allLocators) ?? resolvedNextEnvHome ?? resolvedDotDsh;
}

/**
 * Validates that a DSH Desktop bootstrap script actually exists — either inside an Electron
 * `app.asar` archive (checked via `hasAsarEntry`) or as a regular unpacked file on disk.
 */
export function isValidDshBootstrapPath(
  bootstrapPath: string,
  fs: Pick<LocalAcpResolutionFs, "isFile" | "hasAsarEntry"> = DEFAULT_FS,
): boolean {
  const trimmed = bootstrapPath.trim();
  if (trimmed.length === 0) return false;
  const asarMatch = /^(.*?[\\/]app\.asar)[\\/](.+)$/iu.exec(trimmed);
  if (asarMatch?.[1] && asarMatch[2]) {
    const relativeEntry = asarMatch[2].replaceAll("\\", "/").replace(/^\/+/u, "");
    if (relativeEntry.length === 0) return false;
    return fs.hasAsarEntry(asarMatch[1], relativeEntry) || fs.isFile(trimmed);
  }
  return fs.isFile(trimmed);
}

function resolveDshBootstrapForExecutable(
  executablePath: string,
  platform: NodeJS.Platform,
  fs: LocalAcpResolutionFs,
): string | undefined {
  if (!fs.isFile(executablePath)) return undefined;
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const appDir = path.dirname(executablePath);
  const resourcesDir =
    platform === "darwin"
      ? path.join(path.dirname(appDir), "Resources")
      : path.join(appDir, "resources");
  const asarPath = path.join(resourcesDir, "app.asar");
  for (const relativeEntry of DSH_DESKTOP_BOOTSTRAP_ENTRIES) {
    if (fs.hasAsarEntry(asarPath, relativeEntry)) {
      return path.join(asarPath, ...relativeEntry.split("/"));
    }
  }
  // Support `asar: false` unpacked Desktop builds (e.g. DSH Desktop Stable `dsh-plugin-desktop`).
  const unpackedAppDir = path.join(resourcesDir, "app");
  for (const relativeEntry of DSH_DESKTOP_BOOTSTRAP_ENTRIES) {
    const unpackedCandidate = path.join(unpackedAppDir, ...relativeEntry.split("/"));
    if (fs.isFile(unpackedCandidate)) {
      return unpackedCandidate;
    }
  }
  return undefined;
}

function buildDshDesktopSpawn(input: {
  readonly executablePath: string;
  readonly bootstrapPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly fs: LocalAcpResolutionFs;
}): LocalAcpSpawnResolution {
  const alreadyBootstrapped = input.commandArgs.some(isDshEntryScriptArg);
  const rawArgs = alreadyBootstrapped
    ? [...input.commandArgs]
    : ["--expose-internals", input.bootstrapPath, ...input.commandArgs];
  const args = normalizeDeepSeekCliArgs(rawArgs);
  const dshHome = resolveDshDesktopHome(
    input.env,
    input.platform,
    input.fs,
    `${input.executablePath}\n${input.bootstrapPath}`,
  );
  // Clear DSH_DESKTOP_DEFAULT_PROFILE so packaged desktop-cli.js never rewrites `acp` into `--profile desktop acp`.
  const env = withEnvOverrides(input.env, input.platform, {
    ELECTRON_RUN_AS_NODE: "1",
    DSH_DESKTOP_DEFAULT_PROFILE: undefined,
    ...(dshHome ? { DSH_HOME: dshHome } : {}),
  });
  return {
    command: input.executablePath,
    args,
    env,
  };
}

function collectWindowsDshDirExecutableCandidates(
  installDir: string,
  fs: LocalAcpResolutionFs,
): ReadonlyArray<string> {
  const path = NodePath.win32;
  const candidates: Array<string> = [];
  for (const known of WINDOWS_DSH_DESKTOP_CANDIDATES) {
    candidates.push(path.join(installDir, known.executable));
  }
  if (fs.listDirectory) {
    for (const entryName of fs.listDirectory(installDir)) {
      if (!/\.exe$/iu.test(entryName) || WINDOWS_UNINSTALLER_EXE_PATTERN.test(entryName)) {
        continue;
      }
      candidates.push(path.join(installDir, entryName));
    }
  }
  return candidates;
}

const DSH_DESKTOP_SPAWN_CACHE_TTL_MS = 5 * 60 * 1_000;
const DSH_DESKTOP_SPAWN_CACHE_MAX_ENTRIES = 64;
const DSH_DESKTOP_SPAWN_CACHE_KEY_SEPARATOR = "\0";

interface CachedPackagedDshDesktopEntry {
  readonly match: { readonly executablePath: string; readonly bootstrapPath: string } | null;
  readonly expiresAtMs: number;
}

const packagedDshDesktopCache = new Map<string, CachedPackagedDshDesktopEntry>();

export function clearPackagedDshDesktopCacheForTests(): void {
  packagedDshDesktopCache.clear();
}

function setPackagedDshDesktopCacheEntry(
  cacheKey: string,
  entry: CachedPackagedDshDesktopEntry,
): void {
  if (packagedDshDesktopCache.has(cacheKey)) {
    packagedDshDesktopCache.delete(cacheKey);
  } else if (packagedDshDesktopCache.size >= DSH_DESKTOP_SPAWN_CACHE_MAX_ENTRIES) {
    const oldestKey = packagedDshDesktopCache.keys().next().value;
    if (oldestKey !== undefined) {
      packagedDshDesktopCache.delete(oldestKey);
    }
  }
  packagedDshDesktopCache.set(cacheKey, entry);
}

/**
 * Discovers a packaged DSH Desktop (`DSH NEXT` / `DSH` / `DeepSeek Harness`) installation from
 * environment-derived standard install directories and Windows Uninstall Registry entries so
 * `dsh acp` works seamlessly even when `dsh` is not on `PATH`. Cross-drive root probing
 * (`C:`..`F:`) is opt-in via `probeDriveRoots: true`.
 */
export function resolvePackagedDshDesktopSpawn(input: {
  readonly commandArgs: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly fs?: LocalAcpResolutionFs;
  readonly queryRegistry?: WindowsRegistryQueryRunner;
  readonly probeDriveRoots?: boolean;
}): LocalAcpSpawnResolution | undefined {
  const usingDefaultHostFs = input.fs === undefined;
  const fs = input.fs ?? DEFAULT_FS;
  const { platform, env } = input;
  const probeDriveRoots = input.probeDriveRoots === true;
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;

  // 1. Honor explicit DSH Desktop launcher env vars ONLY after verifying both executable & bootstrap exist.
  const explicitApp = readEnvValue(env, "DSH_DESKTOP_APP_EXECUTABLE", platform);
  const explicitBootstrap = readEnvValue(env, "DSH_DESKTOP_DSH_BOOTSTRAP", platform);
  if (explicitApp) {
    if (!fs.isFile(explicitApp)) {
      return undefined;
    }
    if (explicitBootstrap) {
      if (!isValidDshBootstrapPath(explicitBootstrap, fs)) {
        return undefined;
      }
      return buildDshDesktopSpawn({
        executablePath: explicitApp,
        bootstrapPath: explicitBootstrap,
        commandArgs: input.commandArgs,
        env,
        platform,
        fs,
      });
    }
    const inferredBootstrap = resolveDshBootstrapForExecutable(explicitApp, platform, fs);
    if (inferredBootstrap !== undefined) {
      return buildDshDesktopSpawn({
        executablePath: explicitApp,
        bootstrapPath: inferredBootstrap,
        commandArgs: input.commandArgs,
        env,
        platform,
        fs,
      });
    }
    return undefined;
  }

  const useCache = usingDefaultHostFs && input.queryRegistry === undefined;
  const userProfile = readEnvValue(env, "USERPROFILE", platform);
  const localAppData =
    readEnvValue(env, "LOCALAPPDATA", platform) ??
    (platform === "win32" && userProfile ? path.join(userProfile, "AppData", "Local") : undefined);
  const programFiles = readEnvValue(env, "ProgramFiles", platform);
  const programFilesX86 = readEnvValue(env, "ProgramFiles(x86)", platform);
  const home = readEnvValue(env, "HOME", platform);
  const cacheKey = useCache
    ? [
        platform,
        explicitApp ?? "",
        explicitBootstrap ?? "",
        userProfile ?? "",
        localAppData ?? "",
        programFiles ?? "",
        programFilesX86 ?? "",
        home ?? "",
        probeDriveRoots ? "1" : "0",
      ].join(DSH_DESKTOP_SPAWN_CACHE_KEY_SEPARATOR)
    : undefined;
  // @effect-diagnostics-next-line globalDate:off
  const nowMs = useCache ? Date.now() : 0;
  if (cacheKey !== undefined) {
    const cached = packagedDshDesktopCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs > nowMs) {
      return cached.match === null
        ? undefined
        : buildDshDesktopSpawn({
            executablePath: cached.match.executablePath,
            bootstrapPath: cached.match.bootstrapPath,
            commandArgs: input.commandArgs,
            env,
            platform,
            fs,
          });
    }
  }

  // 2. Probe standard OS install directories, Windows Uninstall Registry, and optional drive roots.
  const candidateExecutables: Array<string> = [];
  if (platform === "win32") {
    const envRoots = [
      ...(localAppData ? [path.join(localAppData, "Programs"), localAppData] : []),
      ...(programFiles ? [programFiles] : []),
      ...(programFilesX86 ? [programFilesX86] : []),
    ];
    for (const root of envRoots) {
      for (const candidate of WINDOWS_DSH_DESKTOP_CANDIDATES) {
        candidateExecutables.push(path.join(root, candidate.folder, candidate.executable));
      }
    }

    // Never spawn live `reg.exe` when a custom mock `fs` is injected unless `queryRegistry` is provided.
    if (usingDefaultHostFs || input.queryRegistry !== undefined) {
      const registryInstallDirs = discoverWindowsUninstallInstallDirs({
        cacheKey: "dsh",
        searchTerms: ["DSH", "DeepSeek"],
        matchEntry: (entry) =>
          DSH_UNINSTALL_ENTRY_PATTERN.test(entry.displayName ?? "") ||
          DSH_UNINSTALL_ENTRY_PATTERN.test(entry.comments ?? "") ||
          DSH_UNINSTALL_ENTRY_PATTERN.test(entry.uninstallString ?? "") ||
          DSH_UNINSTALL_ENTRY_PATTERN.test(entry.displayIcon ?? ""),
        ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
      });
      for (const installDir of registryInstallDirs) {
        candidateExecutables.push(...collectWindowsDshDirExecutableCandidates(installDir, fs));
      }
    }

    // Probe common drive roots only when explicitly opted-in (never by default on hot startup/probes).
    if (probeDriveRoots) {
      for (const drive of WINDOWS_COMMON_DRIVES) {
        for (const subdir of WINDOWS_DSH_DRIVE_SUBDIRS) {
          const installDir = `${drive}\\${subdir}`;
          if (!fs.isDirectory(installDir)) continue;
          candidateExecutables.push(...collectWindowsDshDirExecutableCandidates(installDir, fs));
        }
      }
    }
  } else if (platform === "darwin") {
    if (home) {
      for (const root of ["/Applications", path.join(home, "Applications")]) {
        for (const candidate of MACOS_DSH_DESKTOP_CANDIDATES) {
          candidateExecutables.push(
            path.join(root, candidate.bundle, "Contents", "MacOS", candidate.executable),
          );
        }
      }
    }
  } else {
    const linuxRoots = [
      "/opt",
      ...(home ? [path.join(home, ".local", "opt"), path.join(home, "Applications")] : []),
    ];
    for (const root of linuxRoots) {
      for (const candidate of LINUX_DSH_DESKTOP_CANDIDATES) {
        candidateExecutables.push(path.join(root, candidate.folder, candidate.executable));
      }
    }
  }

  const seenExecutables = new Set<string>();
  for (const executablePath of candidateExecutables) {
    const dedupeKey = platform === "win32" ? executablePath.toLowerCase() : executablePath;
    if (seenExecutables.has(dedupeKey)) continue;
    seenExecutables.add(dedupeKey);
    const bootstrapPath = resolveDshBootstrapForExecutable(executablePath, platform, fs);
    if (bootstrapPath !== undefined) {
      if (cacheKey !== undefined) {
        setPackagedDshDesktopCacheEntry(cacheKey, {
          match: { executablePath, bootstrapPath },
          expiresAtMs: nowMs + DSH_DESKTOP_SPAWN_CACHE_TTL_MS,
        });
      }
      return buildDshDesktopSpawn({
        executablePath,
        bootstrapPath,
        commandArgs: input.commandArgs,
        env,
        platform,
        fs,
      });
    }
  }

  if (cacheKey !== undefined) {
    setPackagedDshDesktopCacheEntry(cacheKey, {
      match: null,
      expiresAtMs: nowMs + DSH_DESKTOP_SPAWN_CACHE_TTL_MS,
    });
  }
  return undefined;
}

function isDshDesktopInternalCmdShim(contents: string): boolean {
  return (
    contents.includes("%DSH_DESKTOP_APP_EXECUTABLE%") &&
    contents.includes("%DSH_DESKTOP_DSH_BOOTSTRAP%")
  );
}

// Official DeepSeek Harness Desktop (`resources/runtime/cli/bin/dsh.cmd`) launches its Electron binary
// with `ELECTRON_RUN_AS_NODE=1` and `--expose-internals "%~dp0...\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*`.
const DSH_DESKTOP_OFFICIAL_CMD_SHIM =
  /"%(?:~dp0|dp0%)[\\/]?([^"\r\n]+\.exe)"\s+((?:--[^"\r\n\s]+\s+)*)"%(?:~dp0|dp0%)[\\/]?([^"\r\n]+\.(?:c|m)?js)"\s+%\*/iu;

function unwrapDshDesktopOfficialCmdShim(input: {
  readonly shimPath: string;
  readonly contents: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly fs: LocalAcpResolutionFs;
}): LocalAcpSpawnResolution | undefined {
  if (!/ELECTRON_RUN_AS_NODE\s*=\s*1/iu.test(input.contents)) {
    return undefined;
  }
  const match = DSH_DESKTOP_OFFICIAL_CMD_SHIM.exec(input.contents);
  if (!match?.[1] || !match[3]) return undefined;
  const path = NodePath.win32;
  const shimDir = path.dirname(input.shimPath);
  const executablePath = path.resolve(shimDir, match[1]);
  const bootstrapPath = path.resolve(shimDir, match[3]);
  if (!input.fs.isFile(executablePath) || !isValidDshBootstrapPath(bootstrapPath, input.fs)) {
    return undefined;
  }
  const exeBasename = path.basename(executablePath);
  if (!isDshEntryScriptArg(bootstrapPath) && !DSH_DESKTOP_EXE_PATTERN.test(exeBasename)) {
    return undefined;
  }
  return buildDshDesktopSpawn({
    executablePath,
    bootstrapPath,
    commandArgs: input.commandArgs,
    env: input.env,
    platform: "win32",
    fs: input.fs,
  });
}

function unwrapPnpmNodeCmdShim(input: {
  readonly shimPath: string;
  readonly contents: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveExecutable: SpawnExecutableResolver;
  readonly fs: LocalAcpResolutionFs;
}): LocalAcpSpawnResolution | undefined {
  const path = NodePath.win32;
  const match = PNPM_NODE_SHIM_RUN.exec(input.contents);
  if (!match) return undefined;
  const rawFlags = match[1]?.trim() ?? "";
  const relativeTarget = match[2];
  if (!relativeTarget) return undefined;
  const shimDir = path.dirname(input.shimPath);
  const scriptPath = path.join(shimDir, relativeTarget);
  if (!input.fs.isFile(scriptPath)) return undefined;
  const bundledNode = path.join(shimDir, "node.exe");
  const nodeExecutable = input.fs.isFile(bundledNode)
    ? bundledNode
    : input.resolveExecutable("node", "win32", input.env);
  if (!nodeExecutable || path.extname(nodeExecutable).toLowerCase() !== ".exe") {
    return undefined;
  }
  const nodeFlags = rawFlags.length > 0 ? rawFlags.split(/\s+/u) : [];
  return {
    command: nodeExecutable,
    args: [...nodeFlags, scriptPath, ...input.commandArgs],
    env: input.env,
  };
}

const GENERIC_BAT_EXE_SHIM =
  /^\s*@?(?:call\s+)?"%(?:~dp0|dp0%)\\?([^"\r\n]+\.exe)"(?:\s+%\*)?\s*$/imu;
const GENERIC_BAT_NODE_SHIM =
  /^\s*@?"?(?:node(?:\.exe)?)"?\s+"%(?:~dp0|dp0%)\\?([^"\r\n]+\.(?:js|mjs|cjs))"(?:\s+%\*)?\s*$/imu;

function unwrapSimpleBatShim(input: {
  readonly shimPath: string;
  readonly contents: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveExecutable: SpawnExecutableResolver;
  readonly fs: LocalAcpResolutionFs;
}): LocalAcpSpawnResolution | undefined {
  const path = NodePath.win32;
  const shimDir = path.dirname(input.shimPath);
  const exeMatch = GENERIC_BAT_EXE_SHIM.exec(input.contents);
  if (exeMatch?.[1]) {
    const targetExe = path.join(shimDir, exeMatch[1]);
    if (input.fs.isFile(targetExe)) {
      return {
        command: targetExe,
        args: [...input.commandArgs],
        env: input.env,
      };
    }
  }
  const nodeMatch = GENERIC_BAT_NODE_SHIM.exec(input.contents);
  if (nodeMatch?.[1]) {
    const scriptPath = path.join(shimDir, nodeMatch[1]);
    if (!input.fs.isFile(scriptPath)) return undefined;
    const bundledNode = path.join(shimDir, "node.exe");
    const nodeExecutable = input.fs.isFile(bundledNode)
      ? bundledNode
      : input.resolveExecutable("node", "win32", input.env);
    if (!nodeExecutable || path.extname(nodeExecutable).toLowerCase() !== ".exe") {
      return undefined;
    }
    return {
      command: nodeExecutable,
      args: [scriptPath, ...input.commandArgs],
      env: input.env,
    };
  }
  return undefined;
}

/**
 * Unwraps verified Windows `.cmd` / `.bat` shims (npm native `.exe` shim, npm Node `.cmd` shim,
 * pnpm Node `.cmd` shim, Scoop/simple `.bat` shim, or DSH Desktop's internal `dsh.cmd` shim)
 * into a direct `shell: false` executable launch. Unknown/arbitrary batch scripts return
 * `undefined` so `validateLocalExecutable` continues rejecting them cleanly.
 */
export function unwrapWindowsLocalCmdShim(input: {
  readonly shimPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveExecutable: SpawnExecutableResolver;
  readonly fs?: LocalAcpResolutionFs;
  readonly queryRegistry?: WindowsRegistryQueryRunner;
  readonly probeDriveRoots?: boolean;
}): LocalAcpSpawnResolution | undefined {
  if (!/\.(?:cmd|bat)$/iu.test(input.shimPath)) {
    return undefined;
  }
  const fs = input.fs ?? DEFAULT_FS;
  const nativeExe = npmShimExecutable(input.shimPath, fs.readTextFile, fs.isFile);
  if (nativeExe !== undefined) {
    return {
      command: nativeExe,
      args: [...input.commandArgs],
      env: input.env,
    };
  }
  const npmNode = npmNodeShimCommand(
    input.shimPath,
    input.commandArgs,
    input.env,
    input.resolveExecutable,
    fs.readTextFile,
    fs.isFile,
  );
  if (npmNode !== undefined) {
    return {
      command: npmNode.command,
      args: npmNode.args,
      env: input.env,
    };
  }
  const contents = fs.readTextFile(input.shimPath);
  if (!contents) return undefined;
  if (isDshDesktopInternalCmdShim(contents)) {
    return resolvePackagedDshDesktopSpawn({
      commandArgs: input.commandArgs,
      platform: "win32",
      env: input.env,
      ...(input.fs ? { fs: input.fs } : {}),
      ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
      ...(input.probeDriveRoots !== undefined ? { probeDriveRoots: input.probeDriveRoots } : {}),
    });
  }
  const officialDesktopShim = unwrapDshDesktopOfficialCmdShim({
    shimPath: input.shimPath,
    contents,
    commandArgs: input.commandArgs,
    env: input.env,
    fs,
  });
  if (officialDesktopShim !== undefined) {
    return officialDesktopShim;
  }
  return (
    unwrapPnpmNodeCmdShim({
      shimPath: input.shimPath,
      contents,
      commandArgs: input.commandArgs,
      env: input.env,
      resolveExecutable: input.resolveExecutable,
      fs,
    }) ??
    unwrapSimpleBatShim({
      shimPath: input.shimPath,
      contents,
      commandArgs: input.commandArgs,
      env: input.env,
      resolveExecutable: input.resolveExecutable,
      fs,
    })
  );
}

function resolveBareCommandInFallbackDirs(input: {
  readonly baseName: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveExecutable: SpawnExecutableResolver;
  readonly fs?: LocalAcpResolutionFs;
  readonly queryRegistry?: WindowsRegistryQueryRunner;
  readonly probeDriveRoots?: boolean;
}): LocalAcpSpawnResolution | undefined {
  const fs = input.fs ?? DEFAULT_FS;
  const fallbackBinDirs = resolveKnownAgentCliDirs(input.env, input.platform);
  if (fallbackBinDirs.length === 0) return undefined;
  const path = input.platform === "win32" ? NodePath.win32 : NodePath.posix;
  const strippedName =
    input.platform === "win32"
      ? input.baseName.replace(/\.(?:exe|cmd|bat)$/iu, "")
      : input.baseName;

  for (const dir of fallbackBinDirs) {
    if (input.platform === "win32") {
      const exeCandidate = path.join(dir, `${strippedName}.exe`);
      if (fs.isFile(exeCandidate)) {
        return {
          command: exeCandidate,
          args: input.commandArgs,
          env: input.env,
        };
      }
      for (const ext of [".cmd", ".bat"] as const) {
        const shimCandidate = path.join(dir, `${strippedName}${ext}`);
        if (!fs.isFile(shimCandidate)) continue;
        const unwrapped = unwrapWindowsLocalCmdShim({
          shimPath: shimCandidate,
          commandArgs: input.commandArgs,
          env: input.env,
          resolveExecutable: input.resolveExecutable,
          ...(input.fs ? { fs: input.fs } : {}),
          ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
          ...(input.probeDriveRoots !== undefined
            ? { probeDriveRoots: input.probeDriveRoots }
            : {}),
        });
        if (unwrapped !== undefined) {
          return unwrapped;
        }
      }
    } else {
      const candidate = path.join(dir, strippedName);
      if (fs.isFile(candidate)) {
        return {
          command: candidate,
          args: input.commandArgs,
          env: input.env,
        };
      }
    }
  }
  return undefined;
}

function finalizeLocalAcpSpawn(
  resolution: LocalAcpSpawnResolution,
  knownDsh = false,
): LocalAcpSpawnResolution {
  if (!knownDsh && !isDeepSeekHarnessSpawn(resolution.command, resolution.args)) {
    return resolution;
  }
  const normalizedArgs = normalizeDeepSeekCliArgs(resolution.args);
  if (normalizedArgs === resolution.args) {
    return resolution;
  }
  return {
    ...resolution,
    args: normalizedArgs,
  };
}

/**
 * Resolves a local ACP spawn (`PATH`, Windows `.cmd`/`.bat` unwrap, standard CLI bin dir
 * fallback, and packaged DSH Desktop auto-discovery across Official DeepSeek Harness Desktop,
 * DSH NEXT, DSH Desktop Beta, DSH Desktop Stable, Uninstall Registry, & drive roots).
 */
export function resolveLocalAcpSpawn(input: {
  readonly commandPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveExecutable: SpawnExecutableResolver;
  readonly fs?: LocalAcpResolutionFs;
  readonly queryRegistry?: WindowsRegistryQueryRunner;
  readonly probeDriveRoots?: boolean;
}): LocalAcpSpawnResolution | undefined {
  const fs = input.fs ?? DEFAULT_FS;
  const executable = input.commandPath.trim();
  if (executable.length === 0) return undefined;

  const resolved = input.resolveExecutable(executable, input.platform, input.env);
  if (resolved !== undefined) {
    if (input.platform === "win32" && /\.(?:cmd|bat)$/iu.test(resolved)) {
      const unwrapped = unwrapWindowsLocalCmdShim({
        shimPath: resolved,
        commandArgs: input.commandArgs,
        env: input.env,
        resolveExecutable: input.resolveExecutable,
        ...(input.fs ? { fs: input.fs } : {}),
        ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
        ...(input.probeDriveRoots !== undefined ? { probeDriveRoots: input.probeDriveRoots } : {}),
      });
      if (unwrapped !== undefined) {
        return finalizeLocalAcpSpawn(unwrapped, isBareDshCommand(executable));
      }
      if (isBareDshCommand(executable)) {
        const fallbackAfterBrokenShim =
          resolveBareCommandInFallbackDirs({
            baseName: "dsh",
            commandArgs: input.commandArgs,
            platform: input.platform,
            env: input.env,
            resolveExecutable: input.resolveExecutable,
            ...(input.fs ? { fs: input.fs } : {}),
            ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
            ...(input.probeDriveRoots !== undefined
              ? { probeDriveRoots: input.probeDriveRoots }
              : {}),
          }) ??
          resolvePackagedDshDesktopSpawn({
            commandArgs: input.commandArgs,
            platform: input.platform,
            env: input.env,
            ...(input.fs ? { fs: input.fs } : {}),
            ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
            ...(input.probeDriveRoots !== undefined
              ? { probeDriveRoots: input.probeDriveRoots }
              : {}),
          });
        if (fallbackAfterBrokenShim !== undefined) {
          return finalizeLocalAcpSpawn(fallbackAfterBrokenShim, true);
        }
      }
    }
    const basename = resolved.split(/[\\/]/u).at(-1) ?? "";
    if (DSH_DESKTOP_EXE_PATTERN.test(basename)) {
      const bootstrapPath = resolveDshBootstrapForExecutable(resolved, input.platform, fs);
      if (bootstrapPath !== undefined) {
        return finalizeLocalAcpSpawn(
          buildDshDesktopSpawn({
            executablePath: resolved,
            bootstrapPath,
            commandArgs: input.commandArgs,
            env: input.env,
            platform: input.platform,
            fs,
          }),
        );
      }
    }
    return finalizeLocalAcpSpawn({
      command: resolved,
      args: input.commandArgs,
      env: input.env,
    });
  }

  if (isBareDshCommand(executable)) {
    const cliFallback = resolveBareCommandInFallbackDirs({
      baseName: "dsh",
      commandArgs: input.commandArgs,
      platform: input.platform,
      env: input.env,
      resolveExecutable: input.resolveExecutable,
      ...(input.fs ? { fs: input.fs } : {}),
      ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
      ...(input.probeDriveRoots !== undefined ? { probeDriveRoots: input.probeDriveRoots } : {}),
    });
    if (cliFallback !== undefined) {
      return finalizeLocalAcpSpawn(cliFallback, true);
    }
    const desktopSpawn = resolvePackagedDshDesktopSpawn({
      commandArgs: input.commandArgs,
      platform: input.platform,
      env: input.env,
      ...(input.fs ? { fs: input.fs } : {}),
      ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
      ...(input.probeDriveRoots !== undefined ? { probeDriveRoots: input.probeDriveRoots } : {}),
    });
    return desktopSpawn ? finalizeLocalAcpSpawn(desktopSpawn, true) : undefined;
  }

  if (!executable.includes("/") && !executable.includes("\\")) {
    const fallback = resolveBareCommandInFallbackDirs({
      baseName: executable,
      commandArgs: input.commandArgs,
      platform: input.platform,
      env: input.env,
      resolveExecutable: input.resolveExecutable,
      ...(input.fs ? { fs: input.fs } : {}),
      ...(input.queryRegistry ? { queryRegistry: input.queryRegistry } : {}),
      ...(input.probeDriveRoots !== undefined ? { probeDriveRoots: input.probeDriveRoots } : {}),
    });
    return fallback ? finalizeLocalAcpSpawn(fallback) : undefined;
  }

  return undefined;
}
