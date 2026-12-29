import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import type { DiagnosticCheckItem } from "@prismux/protocol";
import {
  execSafeCli,
  getDefaultCliExtraDirs,
  getTtlCached,
  isExistingFile,
  isExistingFileAsync,
  pathExistsAsync,
  readEnvCaseInsensitive,
  registerCliDiscoveryCacheClearHook,
  setTtlCached,
  type TtlCacheEntry,
} from "./CliBinaryDiscovery.js";
import { findExecutableOnPath, findExecutableOnPathAsync } from "./WindowsEnvRefresh.js";

/**
 * Android SDK, mobile device toolchain, and ffmpeg binary discovery helpers.
 * Imports ONLY `./CliBinaryDiscovery.js` and `./WindowsEnvRefresh.js` to keep
 * `apps/daemon/src/system` strictly acyclic (0 module cycles including `import type`).
 */

const androidSdkCache = new Map<
  string,
  TtlCacheEntry<{ sdkRoot: string | null; adbPath: string | null }>
>();
registerCliDiscoveryCacheClearHook(() => {
  androidSdkCache.clear();
});

export function inferAndroidSdkRootFromAdb(adbPath: string): string | null {
  const parentDir = NodePath.dirname(adbPath);
  if (NodePath.basename(parentDir).toLowerCase() === "platform-tools") {
    return NodePath.dirname(parentDir);
  }
  return null;
}

export function scanWinGetPlatformToolsCandidates(localAppData: string): string[] {
  const packagesDir = NodePath.join(localAppData, "Microsoft", "WinGet", "Packages");
  const candidates: string[] = [];
  try {
    if (!NodeFS.existsSync(packagesDir)) {
      return candidates;
    }
    const entries = NodeFS.readdirSync(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (/^google\.platformtools/i.test(entry.name)) {
        const pkgRoot = NodePath.join(packagesDir, entry.name);
        candidates.push(NodePath.join(pkgRoot, "platform-tools", "adb.exe"));
        candidates.push(NodePath.join(pkgRoot, "adb.exe"));
      }
    }
  } catch {
    // ignore inaccessible WinGet package directories
  }
  return candidates;
}

export async function scanWinGetPlatformToolsCandidatesAsync(
  localAppData: string,
): Promise<string[]> {
  const packagesDir = NodePath.join(localAppData, "Microsoft", "WinGet", "Packages");
  const candidates: string[] = [];
  try {
    const entries = await NodeFSP.readdir(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (/^google\.platformtools/i.test(entry.name)) {
        const pkgRoot = NodePath.join(packagesDir, entry.name);
        candidates.push(NodePath.join(pkgRoot, "platform-tools", "adb.exe"));
        candidates.push(NodePath.join(pkgRoot, "adb.exe"));
      }
    }
  } catch {
    // ignore inaccessible WinGet package directories
  }
  return candidates;
}

function buildAndroidSdkCacheKey(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  homeDir: string,
  scanWellKnownDirs: boolean,
  deepScan: boolean,
): string {
  const readEnv = (k: string) => readEnvCaseInsensitive(env, k, platform) ?? "";
  return [
    platform,
    homeDir,
    scanWellKnownDirs ? "wk1" : "wk0",
    deepScan ? "deep1" : "deep0",
    readEnv("ANDROID_HOME"),
    readEnv("ANDROID_SDK_ROOT"),
    readEnv("PATH"),
    readEnv("USERPROFILE"),
    readEnv("LOCALAPPDATA"),
  ].join("|");
}

export function defaultDetectAndroidSdk(
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
    scanWellKnownDirs?: boolean;
    deepScan?: boolean;
    bypassCache?: boolean;
  } = {},
): {
  sdkRoot: string | null;
  adbPath: string | null;
} {
  const env = options.env ?? NodeProcess.env;
  const platform = options.platform ?? NodeProcess.platform;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const scanWellKnownDirs = options.scanWellKnownDirs !== false;
  const deepScan = options.deepScan === true;
  const useCache = options.bypassCache !== true;
  const cacheKey = useCache
    ? buildAndroidSdkCacheKey(env, platform, homeDir, scanWellKnownDirs, deepScan)
    : "";
  if (useCache) {
    const cached = getTtlCached(androidSdkCache, cacheKey);
    if (cached.hit) return { ...cached.value };
  }
  const finish = (result: { sdkRoot: string | null; adbPath: string | null }) => {
    if (useCache) {
      setTtlCached(
        androidSdkCache,
        cacheKey,
        result,
        result.adbPath !== null || result.sdkRoot !== null,
      );
    }
    return result;
  };

  const adbBin = platform === "win32" ? "adb.exe" : "adb";

  const envCandidates: string[] = [];
  const bootstrapCfgCandidates = [
    NodePath.join(homeDir, ".prismux", "device", "bootstrap-config.json"),
  ];
  for (const cfgPath of bootstrapCfgCandidates) {
    try {
      if (NodeFS.existsSync(cfgPath)) {
        const parsed = JSON.parse(NodeFS.readFileSync(cfgPath, "utf8")) as { sdkRoot?: unknown };
        if (typeof parsed.sdkRoot === "string" && parsed.sdkRoot.trim().length > 0) {
          envCandidates.push(NodePath.resolve(parsed.sdkRoot.trim()));
        }
      }
    } catch {
      // Ignore invalid or unreadable bootstrap-config.json
    }
  }
  const envHome = env["ANDROID_HOME"]?.trim();
  const envSdkRoot = env["ANDROID_SDK_ROOT"]?.trim();
  if (envHome) envCandidates.push(NodePath.resolve(envHome));
  if (envSdkRoot) envCandidates.push(NodePath.resolve(envSdkRoot));

  let sdkRoot: string | null = null;

  // 1. Explicit ANDROID_HOME / ANDROID_SDK_ROOT (supports both SDK root and direct platform-tools dir)
  for (const dir of envCandidates) {
    if (!NodeFS.existsSync(dir)) {
      continue;
    }
    if (sdkRoot === null) {
      sdkRoot =
        NodePath.basename(dir).toLowerCase() === "platform-tools" ? NodePath.dirname(dir) : dir;
    }
    const nestedAdb = NodePath.join(dir, "platform-tools", adbBin);
    if (isExistingFile(nestedAdb)) {
      return finish({ sdkRoot: dir, adbPath: nestedAdb });
    }
    const directAdb = NodePath.join(dir, adbBin);
    if (isExistingFile(directAdb)) {
      return finish({
        sdkRoot: inferAndroidSdkRootFromAdb(directAdb) ?? sdkRoot,
        adbPath: directAdb,
      });
    }
  }

  // 2. Refreshed PATH lookup (covers WinGet, Scoop, Chocolatey, Android Studio, custom PATH)
  const pathAdb = findExecutableOnPath([adbBin], { env, platform });
  if (pathAdb) {
    return finish({
      sdkRoot: sdkRoot ?? inferAndroidSdkRootFromAdb(pathAdb),
      adbPath: pathAdb,
    });
  }

  if (!scanWellKnownDirs) {
    return finish({ sdkRoot, adbPath: null });
  }

  // 3. Env-derived SDK roots & Windows user package manager locations (drive-root scans require deepScan: true)
  const wellKnownRoots: string[] = [];
  const directAdbCandidates: string[] = [];

  if (platform === "win32") {
    const userProfile = env["USERPROFILE"]?.trim() || homeDir;
    const localAppData =
      env["LOCALAPPDATA"]?.trim() || NodePath.join(userProfile, "AppData", "Local");
    wellKnownRoots.push(
      NodePath.join(localAppData, "Android", "Sdk"),
      NodePath.join(userProfile, "AppData", "Local", "Android", "Sdk"),
    );
    directAdbCandidates.push(
      NodePath.join(localAppData, "Microsoft", "WinGet", "Links", "adb.exe"),
      ...scanWinGetPlatformToolsCandidates(localAppData),
      NodePath.join(userProfile, "scoop", "shims", "adb.exe"),
      NodePath.join(userProfile, "scoop", "apps", "adb", "current", "platform-tools", "adb.exe"),
    );
    if (deepScan) {
      wellKnownRoots.push("C:\\Android\\Sdk", "D:\\Android\\Sdk");
      directAdbCandidates.push(
        "C:\\ProgramData\\chocolatey\\bin\\adb.exe",
        "C:\\platform-tools\\adb.exe",
      );
    }
  } else if (platform === "darwin") {
    wellKnownRoots.push(
      NodePath.join(homeDir, "Library", "Android", "sdk"),
      "/opt/homebrew/share/android-commandlinetools",
      "/usr/local/share/android-commandlinetools",
    );
  } else {
    wellKnownRoots.push(
      NodePath.join(homeDir, "Android", "Sdk"),
      "/opt/android-sdk",
      "/usr/lib/android-sdk",
    );
  }

  for (const dir of wellKnownRoots) {
    if (!NodeFS.existsSync(dir)) {
      continue;
    }
    if (sdkRoot === null) {
      sdkRoot = dir;
    }
    const adbCandidate = NodePath.join(dir, "platform-tools", adbBin);
    if (isExistingFile(adbCandidate)) {
      return finish({ sdkRoot: dir, adbPath: adbCandidate });
    }
  }

  for (const directAdb of directAdbCandidates) {
    if (isExistingFile(directAdb)) {
      return finish({
        sdkRoot: sdkRoot ?? inferAndroidSdkRootFromAdb(directAdb),
        adbPath: directAdb,
      });
    }
  }

  return finish({ sdkRoot, adbPath: null });
}

export async function defaultDetectAndroidSdkAsync(
  options: {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
    scanWellKnownDirs?: boolean;
    deepScan?: boolean;
    bypassCache?: boolean;
  } = {},
): Promise<{
  sdkRoot: string | null;
  adbPath: string | null;
}> {
  const env = options.env ?? NodeProcess.env;
  const platform = options.platform ?? NodeProcess.platform;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const scanWellKnownDirs = options.scanWellKnownDirs !== false;
  const deepScan = options.deepScan === true;
  const useCache = options.bypassCache !== true;
  const cacheKey = useCache
    ? buildAndroidSdkCacheKey(env, platform, homeDir, scanWellKnownDirs, deepScan)
    : "";
  if (useCache) {
    const cached = getTtlCached(androidSdkCache, cacheKey);
    if (cached.hit) return { ...cached.value };
  }
  const finish = (result: { sdkRoot: string | null; adbPath: string | null }) => {
    if (useCache) {
      setTtlCached(
        androidSdkCache,
        cacheKey,
        result,
        result.adbPath !== null || result.sdkRoot !== null,
      );
    }
    return result;
  };

  const adbBin = platform === "win32" ? "adb.exe" : "adb";

  const envCandidates: string[] = [];
  const bootstrapCfgCandidates = [
    NodePath.join(homeDir, ".prismux", "device", "bootstrap-config.json"),
  ];
  for (const cfgPath of bootstrapCfgCandidates) {
    try {
      const raw = await NodeFSP.readFile(cfgPath, "utf8");
      const parsed = JSON.parse(raw) as { sdkRoot?: unknown };
      if (typeof parsed.sdkRoot === "string" && parsed.sdkRoot.trim().length > 0) {
        envCandidates.push(NodePath.resolve(parsed.sdkRoot.trim()));
      }
    } catch {
      // Ignore missing, invalid, or unreadable bootstrap-config.json
    }
  }
  const envHome = env["ANDROID_HOME"]?.trim();
  const envSdkRoot = env["ANDROID_SDK_ROOT"]?.trim();
  if (envHome) envCandidates.push(NodePath.resolve(envHome));
  if (envSdkRoot) envCandidates.push(NodePath.resolve(envSdkRoot));

  let sdkRoot: string | null = null;

  for (const dir of envCandidates) {
    if (!(await pathExistsAsync(dir))) {
      continue;
    }
    if (sdkRoot === null) {
      sdkRoot =
        NodePath.basename(dir).toLowerCase() === "platform-tools" ? NodePath.dirname(dir) : dir;
    }
    const nestedAdb = NodePath.join(dir, "platform-tools", adbBin);
    if (await isExistingFileAsync(nestedAdb)) {
      return finish({ sdkRoot: dir, adbPath: nestedAdb });
    }
    const directAdb = NodePath.join(dir, adbBin);
    if (await isExistingFileAsync(directAdb)) {
      return finish({
        sdkRoot: inferAndroidSdkRootFromAdb(directAdb) ?? sdkRoot,
        adbPath: directAdb,
      });
    }
  }

  const pathAdb = await findExecutableOnPathAsync([adbBin], { env, platform });
  if (pathAdb) {
    return finish({
      sdkRoot: sdkRoot ?? inferAndroidSdkRootFromAdb(pathAdb),
      adbPath: pathAdb,
    });
  }

  if (!scanWellKnownDirs) {
    return finish({ sdkRoot, adbPath: null });
  }

  const wellKnownRoots: string[] = [];
  const directAdbCandidates: string[] = [];

  if (platform === "win32") {
    const userProfile = env["USERPROFILE"]?.trim() || homeDir;
    const localAppData =
      env["LOCALAPPDATA"]?.trim() || NodePath.join(userProfile, "AppData", "Local");
    wellKnownRoots.push(
      NodePath.join(localAppData, "Android", "Sdk"),
      NodePath.join(userProfile, "AppData", "Local", "Android", "Sdk"),
    );
    directAdbCandidates.push(
      NodePath.join(localAppData, "Microsoft", "WinGet", "Links", "adb.exe"),
      ...(await scanWinGetPlatformToolsCandidatesAsync(localAppData)),
      NodePath.join(userProfile, "scoop", "shims", "adb.exe"),
      NodePath.join(userProfile, "scoop", "apps", "adb", "current", "platform-tools", "adb.exe"),
    );
    if (deepScan) {
      wellKnownRoots.push("C:\\Android\\Sdk", "D:\\Android\\Sdk");
      directAdbCandidates.push(
        "C:\\ProgramData\\chocolatey\\bin\\adb.exe",
        "C:\\platform-tools\\adb.exe",
      );
    }
  } else if (platform === "darwin") {
    wellKnownRoots.push(
      NodePath.join(homeDir, "Library", "Android", "sdk"),
      "/opt/homebrew/share/android-commandlinetools",
      "/usr/local/share/android-commandlinetools",
    );
  } else {
    wellKnownRoots.push(
      NodePath.join(homeDir, "Android", "Sdk"),
      "/opt/android-sdk",
      "/usr/lib/android-sdk",
    );
  }

  for (const dir of wellKnownRoots) {
    if (!(await pathExistsAsync(dir))) {
      continue;
    }
    if (sdkRoot === null) {
      sdkRoot = dir;
    }
    const adbCandidate = NodePath.join(dir, "platform-tools", adbBin);
    if (await isExistingFileAsync(adbCandidate)) {
      return finish({ sdkRoot: dir, adbPath: adbCandidate });
    }
  }

  for (const directAdb of directAdbCandidates) {
    if (await isExistingFileAsync(directAdb)) {
      return finish({
        sdkRoot: sdkRoot ?? inferAndroidSdkRootFromAdb(directAdb),
        adbPath: directAdb,
      });
    }
  }

  return finish({ sdkRoot, adbPath: null });
}

export async function detectLocalToolchainPackageAsync(
  packageBinary: string,
  dataDir: string,
): Promise<string | null> {
  const onPath = await findExecutableOnPathAsync([packageBinary], {
    extraDirs: getDefaultCliExtraDirs(),
  });
  if (onPath) {
    return onPath;
  }

  const binExt = NodeProcess.platform === "win32" ? ".cmd" : "";
  const home = NodeOS.homedir();

  // Check real DeviceToolchain installation layout: <baseDir>/tools/<pkg>/<version>/node_modules/<pkg>
  const toolBaseDirs = Array.from(
    new Set([
      NodePath.join(dataDir, "tools", packageBinary),
      NodePath.join(home, ".prismux", "tools", packageBinary),
    ]),
  );
  for (const pkgRoot of toolBaseDirs) {
    try {
      const entries = await NodeFSP.readdir(pkgRoot);
      for (const versionDir of entries) {
        const versionPath = NodePath.join(pkgRoot, versionDir);
        const candidates = [
          NodePath.join(versionPath, "node_modules", ".bin", `${packageBinary}${binExt}`),
          NodePath.join(versionPath, "node_modules", packageBinary, "package.json"),
        ];
        for (const candidate of candidates) {
          if (await pathExistsAsync(candidate)) {
            return candidate;
          }
        }
      }
    } catch {
      // Directory does not exist yet
    }
  }

  const legacyRoots = Array.from(
    new Set([
      NodePath.join(dataDir, "device-toolchain"),
      NodePath.join(home, ".prismux", "device-toolchain"),
    ]),
  );

  for (const root of legacyRoots) {
    const candidates = [
      NodePath.join(root, "node_modules", ".bin", `${packageBinary}${binExt}`),
      NodePath.join(root, "node_modules", packageBinary, "package.json"),
    ];
    for (const candidate of candidates) {
      if (await pathExistsAsync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export async function discoverFfmpegCandidatesAsync(dataDir: string): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const key = NodeProcess.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  try {
    const cfgPath = NodePath.join(dataDir, "device", "bootstrap-config.json");
    const raw = await NodeFSP.readFile(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as { ffmpegBinary?: unknown };
    if (
      typeof parsed.ffmpegBinary === "string" &&
      parsed.ffmpegBinary.trim().length > 0 &&
      (await pathExistsAsync(parsed.ffmpegBinary.trim()))
    ) {
      push(parsed.ffmpegBinary);
    }
  } catch {
    // Ignore missing or invalid config
  }

  push(NodeProcess.env["SERVE_EMU_FFMPEG"]);

  if (NodeProcess.platform === "win32") {
    const home = NodeProcess.env["USERPROFILE"]?.trim() || NodeOS.homedir();
    const localAppData =
      NodeProcess.env["LOCALAPPDATA"]?.trim() || NodePath.join(home, "AppData", "Local");
    const wingetLink = NodePath.join(localAppData, "Microsoft", "WinGet", "Links", "ffmpeg.exe");
    if (await pathExistsAsync(wingetLink)) {
      push(wingetLink);
    }
    const wingetPackagesDir = NodePath.join(localAppData, "Microsoft", "WinGet", "Packages");
    try {
      const pkgs = await NodeFSP.readdir(wingetPackagesDir);
      for (const pkg of pkgs) {
        if (!/ffmpeg/i.test(pkg)) continue;
        const pkgRoot = NodePath.join(wingetPackagesDir, pkg);
        const direct = NodePath.join(pkgRoot, "bin", "ffmpeg.exe");
        if (await pathExistsAsync(direct)) {
          push(direct);
        }
        try {
          const subs = await NodeFSP.readdir(pkgRoot);
          for (const sub of subs) {
            const nested = NodePath.join(pkgRoot, sub, "bin", "ffmpeg.exe");
            if (await pathExistsAsync(nested)) {
              push(nested);
            }
          }
        } catch {
          // Skip unreadable subdir
        }
      }
    } catch {
      // No WinGet packages dir
    }
    for (const fallback of [
      NodePath.join(home, "scoop", "shims", "ffmpeg.exe"),
      "C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe",
      "C:\\ffmpeg\\bin\\ffmpeg.exe",
    ]) {
      if (await pathExistsAsync(fallback)) {
        push(fallback);
      }
    }
  } else if (NodeProcess.platform === "darwin") {
    for (const fallback of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
      if (await pathExistsAsync(fallback)) {
        push(fallback);
      }
    }
  }

  push("ffmpeg");
  return out;
}

export async function probeFfmpegLibx264Check(
  dataDir: string,
  timeoutMs: number,
): Promise<DiagnosticCheckItem> {
  const started = performance.now();
  const candidates = await discoverFfmpegCandidatesAsync(dataDir);
  let missingX264Bin: string | null = null;
  for (const bin of candidates) {
    try {
      const { stdout, stderr } = await execSafeCli(bin, ["-hide_banner", "-encoders"], timeoutMs, {
        maxBuffer: 2 * 1024 * 1024,
      });
      const combined = `${stdout}\n${stderr}`;
      const hasX264 = /^\s*V\S*[ \t]+libx264(?:[ \t]|$)/mu.test(combined);
      if (hasX264) {
        return {
          id: "tool.ffmpeg",
          category: "simulators_media",
          name: "ffmpeg (libx264)",
          status: "ok",
          latencyMs: Math.max(0, Math.round(performance.now() - started)),
          summary: "ffmpeg 已就绪且支持 libx264（Android 模拟器画面串流可用）",
          detail: bin,
          settingsRoute: "/settings/devices",
        };
      }
      if (missingX264Bin === null) {
        missingX264Bin = bin;
      }
    } catch {
      // Try next candidate
    }
  }
  if (missingX264Bin !== null) {
    return {
      id: "tool.ffmpeg",
      category: "simulators_media",
      name: "ffmpeg (libx264)",
      status: "degraded",
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
      summary: "已检测到 ffmpeg 但缺少 libx264 编码器，模拟器串流将失败",
      detail: missingX264Bin,
      fixAction: "使用「一键配置手机模拟器」自动安装含 libx264 的完整版 ffmpeg",
      settingsRoute: "/settings/devices",
    };
  }
  return {
    id: "tool.ffmpeg",
    category: "simulators_media",
    name: "ffmpeg (libx264)",
    status: "degraded",
    latencyMs: Math.max(0, Math.round(performance.now() - started)),
    summary: "未检测到 ffmpeg（Android 模拟器视频串流必需）",
    fixAction: "前往「设置 -> 浏览器与设备」或侧边栏手机模拟器点击一键配置自动安装",
    settingsRoute: "/settings/devices",
  };
}
