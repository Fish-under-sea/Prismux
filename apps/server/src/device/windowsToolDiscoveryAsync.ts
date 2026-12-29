// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@prismux/core-shared/HostProcess";

const DEFAULT_HOST_PLATFORM: NodeJS.Platform = HostProcess.Platform.defaultValue();
const HKCU_ENVIRONMENT_KEY = "HKCU\\Environment";
const HKLM_ENVIRONMENT_KEY =
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
const REGISTRY_QUERY_TIMEOUT_MS = 3_000;
const REGISTRY_CACHE_TTL_MS = 5_000;

export interface WindowsRegistryEnvSnapshot {
  readonly userPath: string | null;
  readonly systemPath: string | null;
  readonly userJavaHome: string | null;
  readonly systemJavaHome: string | null;
}

export interface WindowsRegistryQueryDeps {
  readonly queryKey?: (keyPath: string) => Promise<string | null>;
  readonly now?: () => number;
}

let cachedRegistrySnapshot: {
  readonly queryKey: (keyPath: string) => Promise<string | null>;
  readonly expiresAt: number;
  readonly promise: Promise<WindowsRegistryEnvSnapshot>;
} | null = null;

/**
 * Clears the short-TTL Windows Registry PATH/JAVA_HOME discovery cache (e.g. right after
 * `winget install` so newly installed tools are picked up immediately without restarting).
 */
export function clearWindowsToolDiscoveryCache(): void {
  cachedRegistrySnapshot = null;
}

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function expandWindowsEnvVars(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(/%([^%]+)%/g, (match, key: string) => {
    const direct = env[key];
    if (direct !== undefined) return direct;
    const found = Object.entries(env).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
    return found ?? match;
  });
}

export function parseWindowsRegistryStringValue(stdout: string, valueName: string): string | null {
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^\\s*${escaped}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, "im").exec(stdout);
  return match?.[1]?.trim() || null;
}

function buildSanitizedRegEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function queryWindowsRegistryKeyAsync(keyPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      NodeChildProcess.execFile(
        "reg",
        ["query", keyPath],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: REGISTRY_QUERY_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          env: buildSanitizedRegEnv(),
        },
        (error, stdout) => {
          if (error || !stdout) {
            resolve(null);
            return;
          }
          resolve(stdout);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Fetches and short-TTL memoizes the Windows Registry user & system `Path` and `JAVA_HOME` values
 * asynchronously so multiple discovery calls during a single bootstrap inspection hit `reg` at most once.
 */
export function readWindowsRegistryEnvSnapshotAsync(
  deps: WindowsRegistryQueryDeps = {},
): Promise<WindowsRegistryEnvSnapshot> {
  const queryKey = deps.queryKey ?? queryWindowsRegistryKeyAsync;
  const now = (deps.now ?? Date.now)();
  if (
    cachedRegistrySnapshot !== null &&
    cachedRegistrySnapshot.queryKey === queryKey &&
    now < cachedRegistrySnapshot.expiresAt
  ) {
    return cachedRegistrySnapshot.promise;
  }
  const promise = Promise.all([
    queryKey(HKCU_ENVIRONMENT_KEY),
    queryKey(HKLM_ENVIRONMENT_KEY),
  ]).then(([hkcuStdout, hklmStdout]) => ({
    userPath: hkcuStdout ? parseWindowsRegistryStringValue(hkcuStdout, "Path") : null,
    systemPath: hklmStdout ? parseWindowsRegistryStringValue(hklmStdout, "Path") : null,
    userJavaHome: hkcuStdout ? parseWindowsRegistryStringValue(hkcuStdout, "JAVA_HOME") : null,
    systemJavaHome: hklmStdout ? parseWindowsRegistryStringValue(hklmStdout, "JAVA_HOME") : null,
  }));
  const entry = {
    queryKey,
    expiresAt: now + REGISTRY_CACHE_TTL_MS,
    promise,
  };
  cachedRegistrySnapshot = entry;
  void promise.catch(() => {
    if (cachedRegistrySnapshot === entry) {
      cachedRegistrySnapshot = null;
    }
  });
  return promise;
}

/**
 * Asynchronously reads the latest Windows Registry user & system PATH entries so tools newly
 * installed by `winget` in the same process lifetime are discovered without blocking the event loop.
 */
export async function readFreshWindowsRegistryPathsAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = DEFAULT_HOST_PLATFORM,
  deps: WindowsRegistryQueryDeps = {},
): Promise<ReadonlyArray<string>> {
  if (platform !== "win32") return [];
  const snapshot = await readWindowsRegistryEnvSnapshotAsync(deps);
  const rawValues = [snapshot.userPath, snapshot.systemPath].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(";")) {
      const expanded = expandWindowsEnvVars(part.trim(), env);
      if (!expanded) continue;
      const key = expanded.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      dirs.push(expanded);
    }
  }
  return dirs;
}

/**
 * Builds an environment copy with freshly queried Windows Registry PATH entries appended so
 * child probes (`ffmpeg`, `java`) see newly winget-installed binaries immediately.
 */
export async function buildEnvWithFreshWindowsPathAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = DEFAULT_HOST_PLATFORM,
  deps: WindowsRegistryQueryDeps = {},
): Promise<NodeJS.ProcessEnv> {
  if (platform !== "win32") return env;
  const fresh = await readFreshWindowsRegistryPathsAsync(env, platform, deps);
  if (fresh.length === 0) return env;
  const current = env.PATH ?? env.Path ?? "";
  const existingParts = current.split(";").filter(Boolean);
  const existingSet = new Set(existingParts.map((entry) => entry.toLowerCase()));
  const additions = fresh.filter((entry) => !existingSet.has(entry.toLowerCase()));
  if (additions.length === 0) return env;
  const merged = [...existingParts, ...additions].join(";");
  return { ...env, PATH: merged, Path: merged };
}

async function scanWingetPackageBinariesAsync(
  localAppData: string,
  packagePrefixPattern: RegExp,
  targetBinaryName: string,
): Promise<ReadonlyArray<string>> {
  const packagesRoot = NodePath.join(localAppData, "Microsoft", "WinGet", "Packages");
  let pkgDirs: string[];
  try {
    pkgDirs = await NodeFSP.readdir(packagesRoot);
  } catch {
    return [];
  }
  const matchingPkgs = pkgDirs.filter((pkgName) => packagePrefixPattern.test(pkgName));
  const perPackage = await Promise.all(
    matchingPkgs.map(async (pkgName) => {
      const pkgPath = NodePath.join(packagesRoot, pkgName);
      const found: string[] = [];
      const directBin = NodePath.join(pkgPath, "bin", targetBinaryName);
      if (await fileExistsAsync(directBin)) {
        found.push(directBin);
      }
      let subEntries: string[];
      try {
        subEntries = await NodeFSP.readdir(pkgPath);
      } catch {
        return found;
      }
      const subResults = await Promise.all(
        subEntries.map(async (sub) => {
          const subFound: string[] = [];
          const subBin = NodePath.join(pkgPath, sub, "bin", targetBinaryName);
          if (await fileExistsAsync(subBin)) {
            subFound.push(subBin);
          }
          const subDirect = NodePath.join(pkgPath, sub, targetBinaryName);
          if (await fileExistsAsync(subDirect)) {
            subFound.push(subDirect);
          }
          return subFound;
        }),
      );
      for (const entries of subResults) {
        found.push(...entries);
      }
      return found;
    }),
  );
  return perPackage.flat();
}

/**
 * Asynchronously discovers candidate `ffmpeg` binaries across env overrides, persisted bootstrap
 * config, live PATH, refreshed Windows Registry PATH, WinGet Links & Packages (`Gyan.FFmpeg*`),
 * Scoop, Chocolatey, and Homebrew.
 */
export async function discoverFfmpegBinaryCandidatesAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = DEFAULT_HOST_PLATFORM,
  persistedFfmpegBin?: string | null,
  deps: WindowsRegistryQueryDeps = {},
): Promise<ReadonlyArray<string>> {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  if (persistedFfmpegBin && (await fileExistsAsync(persistedFfmpegBin))) {
    push(persistedFfmpegBin);
  }
  push(env.SERVE_EMU_FFMPEG);

  if (platform === "win32") {
    const home = env.USERPROFILE?.trim() || env.HOME?.trim() || NodeOS.homedir();
    const localAppData = env.LOCALAPPDATA?.trim() || NodePath.join(home, "AppData", "Local");
    const wingetLink = NodePath.join(localAppData, "Microsoft", "WinGet", "Links", "ffmpeg.exe");
    const commonPaths = [
      NodePath.join(home, "scoop", "shims", "ffmpeg.exe"),
      "C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe",
      "C:\\ffmpeg\\bin\\ffmpeg.exe",
    ];
    const [hasWingetLink, wingetPkgBins, regDirs, commonExists] = await Promise.all([
      fileExistsAsync(wingetLink),
      scanWingetPackageBinariesAsync(localAppData, /ffmpeg/i, "ffmpeg.exe"),
      readFreshWindowsRegistryPathsAsync(env, platform, deps),
      Promise.all(commonPaths.map((p) => fileExistsAsync(p))),
    ]);
    if (hasWingetLink) push(wingetLink);
    for (const pkgBin of wingetPkgBins) {
      push(pkgBin);
    }
    const regChecks = await Promise.all(
      regDirs.map(async (dir) => {
        const candidate = NodePath.join(dir, "ffmpeg.exe");
        return (await fileExistsAsync(candidate)) ? candidate : null;
      }),
    );
    for (const candidate of regChecks) {
      if (candidate) push(candidate);
    }
    for (let i = 0; i < commonPaths.length; i++) {
      if (commonExists[i]) push(commonPaths[i]);
    }
  } else if (platform === "darwin") {
    const darwinPaths = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
    const exists = await Promise.all(darwinPaths.map((p) => fileExistsAsync(p)));
    for (let i = 0; i < darwinPaths.length; i++) {
      if (exists[i]) push(darwinPaths[i]);
    }
  }

  push("ffmpeg");
  return candidates;
}

/**
 * Asynchronously discovers candidate `JAVA_HOME` directories on Windows/macOS including fresh
 * Registry `JAVA_HOME` and WinGet `EclipseAdoptium.Temurin*` package installations.
 */
export async function discoverJavaHomeCandidatesAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = DEFAULT_HOST_PLATFORM,
  persistedJavaHome?: string | null,
  deps: WindowsRegistryQueryDeps = {},
): Promise<ReadonlyArray<string>> {
  const javaBin = platform === "win32" ? "java.exe" : "java";
  const rawCandidates: Array<string> = [];
  const collect = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (trimmed) rawCandidates.push(trimmed);
  };

  collect(persistedJavaHome);
  collect(env.JAVA_HOME);

  if (platform === "win32") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const vendors = ["Eclipse Adoptium", "Microsoft", "Java", "Temurin", "Zulu"] as const;
    const home = env.USERPROFILE?.trim() || env.HOME?.trim() || NodeOS.homedir();
    const localAppData = env.LOCALAPPDATA?.trim() || NodePath.join(home, "AppData", "Local");

    const [snapshot, vendorEntriesList, wingetJavaBins] = await Promise.all([
      readWindowsRegistryEnvSnapshotAsync(deps),
      Promise.all(
        vendors.map(async (vendor) => {
          const vendorDir = NodePath.join(programFiles, vendor);
          try {
            const entries = await NodeFSP.readdir(vendorDir);
            return entries.map((entry) => NodePath.join(vendorDir, entry));
          } catch {
            return [] as Array<string>;
          }
        }),
      ),
      scanWingetPackageBinariesAsync(localAppData, /temurin|jdk|java/i, "java.exe"),
    ]);

    if (snapshot.userJavaHome) collect(expandWindowsEnvVars(snapshot.userJavaHome, env));
    if (snapshot.systemJavaHome) collect(expandWindowsEnvVars(snapshot.systemJavaHome, env));

    collect(NodePath.join(programFiles, "Android", "Android Studio", "jbr"));
    collect(NodePath.join(programFiles, "Android", "Android Studio", "jre"));
    for (const vendorPaths of vendorEntriesList) {
      for (const candidate of vendorPaths) collect(candidate);
    }
    for (const javaExe of wingetJavaBins) {
      collect(NodePath.dirname(NodePath.dirname(javaExe)));
    }
  } else if (platform === "darwin") {
    collect("/Applications/Android Studio.app/Contents/jbr/Contents/Home");
    collect("/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home");
  }

  const seen = new Set<string>();
  const uniqueCandidates: Array<string> = [];
  for (const candidate of rawCandidates) {
    const key = platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCandidates.push(candidate);
  }

  const existence = await Promise.all(
    uniqueCandidates.map((candidate) => fileExistsAsync(NodePath.join(candidate, "bin", javaBin))),
  );
  return uniqueCandidates.filter((_, index) => existence[index]);
}
