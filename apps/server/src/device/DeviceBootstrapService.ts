// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalFetchInEffect:off globalTimers:off effectFnOpportunity:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_ANDROID_AVD_NAME,
  type DeviceBootstrapInput,
  type DeviceBootstrapState,
  type DeviceBootstrapStep,
  type DeviceImageVariant,
  type DeviceLogEntry,
  type DeviceLogsResult,
  type DevicePlatform,
  LOCAL_DEVICE_HOST_ID,
} from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import {
  buildEnvWithFreshWindowsPath,
  discoverFfmpegBinaryCandidates,
  discoverJavaHomeCandidates,
} from "@prismux/core-shared/windowsToolDiscovery";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  configureAvdHardwareDefaults,
  DEFAULT_ANDROID_API_LEVEL,
  preferredAndroidSystemImage,
  resolveAndroidAvdHome,
} from "./AndroidAvdManager.ts";
import {
  ensureAgentDevice,
  ensureDeviceHub,
  isAgentDeviceInstalled,
  isDeviceHubInstalled,
} from "./DeviceToolchain.ts";

const CMDLINE_TOOLS_VERSION = "11076708";
const DEFAULT_AVD_NAME = DEFAULT_ANDROID_AVD_NAME;
const BOOTSTRAP_CONFIG_FILE = "bootstrap-config.json";

export interface PersistedDeviceBootstrapConfig {
  readonly sdkRoot?: string | undefined;
  readonly ffmpegBinary?: string | undefined;
  readonly javaHome?: string | undefined;
}

export function deviceBootstrapConfigPath(baseDir: string): string {
  return NodePath.join(baseDir, "device", BOOTSTRAP_CONFIG_FILE);
}

export function readPersistedBootstrapConfig(baseDir: string): PersistedDeviceBootstrapConfig {
  try {
    const raw = NodeFS.readFileSync(deviceBootstrapConfigPath(baseDir), "utf8");
    const parsed = JSON.parse(raw) as PersistedDeviceBootstrapConfig;
    return {
      ...(typeof parsed.sdkRoot === "string" && parsed.sdkRoot.trim().length > 0
        ? { sdkRoot: parsed.sdkRoot.trim() }
        : {}),
      ...(typeof parsed.ffmpegBinary === "string" && parsed.ffmpegBinary.trim().length > 0
        ? { ffmpegBinary: parsed.ffmpegBinary.trim() }
        : {}),
      ...(typeof parsed.javaHome === "string" && parsed.javaHome.trim().length > 0
        ? { javaHome: parsed.javaHome.trim() }
        : {}),
    };
  } catch {
    return {};
  }
}

export function readPersistedBootstrapSdkRoot(baseDir: string): string | null {
  return readPersistedBootstrapConfig(baseDir).sdkRoot ?? null;
}

export async function writePersistedBootstrapConfig(
  baseDir: string,
  patch: PersistedDeviceBootstrapConfig,
): Promise<void> {
  const existing = readPersistedBootstrapConfig(baseDir);
  const merged: PersistedDeviceBootstrapConfig = {
    ...existing,
    ...(patch.sdkRoot?.trim() ? { sdkRoot: patch.sdkRoot.trim() } : {}),
    ...(patch.ffmpegBinary?.trim() ? { ffmpegBinary: patch.ffmpegBinary.trim() } : {}),
    ...(patch.javaHome?.trim() ? { javaHome: patch.javaHome.trim() } : {}),
  };
  const filePath = deviceBootstrapConfigPath(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, JSON.stringify(merged, null, 2) + "\n", "utf8");
}

export async function writePersistedBootstrapSdkRoot(
  baseDir: string,
  sdkRoot: string,
): Promise<void> {
  await writePersistedBootstrapConfig(baseDir, { sdkRoot });
}

const defaultRuntimePlatform = (): NodeJS.Platform => (NodePath.sep === "\\" ? "win32" : "linux");

export function resolveDefaultAndroidSdkRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultRuntimePlatform(),
  baseDir?: string,
): string {
  if (baseDir) {
    const persisted = readPersistedBootstrapSdkRoot(baseDir);
    if (persisted) return persisted;
  }
  const explicit = env.ANDROID_HOME?.trim() || env.ANDROID_SDK_ROOT?.trim();
  if (explicit) return explicit;
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || NodeOS.homedir();
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || NodePath.join(home, "AppData", "Local");
    return NodePath.join(localAppData, "Android", "Sdk");
  }
  if (platform === "darwin") {
    return NodePath.join(home, "Library", "Android", "sdk");
  }
  return NodePath.join(home, "Android", "Sdk");
}

function androidBinaryPaths(sdkRoot: string, platform: NodeJS.Platform = defaultRuntimePlatform()) {
  const windows = platform === "win32";
  return {
    adb: NodePath.join(sdkRoot, "platform-tools", windows ? "adb.exe" : "adb"),
    emulator: NodePath.join(sdkRoot, "emulator", windows ? "emulator.exe" : "emulator"),
    sdkmanager: NodePath.join(
      sdkRoot,
      "cmdline-tools",
      "latest",
      "bin",
      windows ? "sdkmanager.bat" : "sdkmanager",
    ),
    avdmanager: NodePath.join(
      sdkRoot,
      "cmdline-tools",
      "latest",
      "bin",
      windows ? "avdmanager.bat" : "avdmanager",
    ),
  };
}

function fileExists(filePath: string): boolean {
  try {
    return NodeFS.existsSync(filePath);
  } catch {
    return false;
  }
}

function findJavaHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultRuntimePlatform(),
  persistedJavaHome?: string | null,
): string | null {
  return discoverJavaHomeCandidates(env, platform, persistedJavaHome)[0] ?? null;
}

function execAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly stdinText?: string;
    readonly shell?: boolean;
  } = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      env: options.env ?? process.env,
      windowsHide: true,
      shell: options.shell ?? false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {}
            finish(124);
          }, options.timeoutMs)
        : null;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 256_000) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 256_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });
    if (options.stdinText !== undefined) {
      child.stdin?.write(options.stdinText);
      child.stdin?.end();
    } else {
      child.stdin?.end();
    }
  });
}

export async function probeFfmpegLibx264(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultRuntimePlatform(),
  persistedFfmpegBin?: string | null,
): Promise<{ readonly ready: boolean; readonly binary: string | null; readonly detail: string }> {
  const freshEnv = buildEnvWithFreshWindowsPath(env, platform);
  const candidates = discoverFfmpegBinaryCandidates(freshEnv, platform, persistedFfmpegBin);
  let missingCodecBinary: string | null = null;
  for (const bin of candidates) {
    const res = await execAsync(bin, ["-hide_banner", "-encoders"], {
      env: freshEnv,
      timeoutMs: 8_000,
    });
    if (res.code !== 0) continue;
    const combined = `${res.stdout}\n${res.stderr}`;
    if (/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(combined)) {
      return { ready: true, binary: bin, detail: `已就绪（${bin}，支持 libx264）` };
    }
    if (missingCodecBinary === null) {
      missingCodecBinary = bin;
    }
  }
  if (missingCodecBinary !== null) {
    return {
      ready: false,
      binary: missingCodecBinary,
      detail: `已检测到 ${missingCodecBinary}，但缺少 libx264 编码器`,
    };
  }
  return {
    ready: false,
    binary: null,
    detail: "未检测到 ffmpeg（Android 模拟器投屏流编码需要带 libx264 的 ffmpeg）",
  };
}

export function applyProcessAndroidEnvironment(
  sdkRoot: string,
  javaHome?: string | null,
  ffmpegBinary?: string | null,
  platform: NodeJS.Platform = defaultRuntimePlatform(),
): void {
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  process.env.ANDROID_HOME = sdkRoot;
  process.env.ANDROID_SDK_ROOT = sdkRoot;
  const extraDirs = [
    NodePath.join(sdkRoot, "platform-tools"),
    NodePath.join(sdkRoot, "emulator"),
    NodePath.join(sdkRoot, "cmdline-tools", "latest", "bin"),
  ];
  if (javaHome) {
    process.env.JAVA_HOME = javaHome;
    extraDirs.push(NodePath.join(javaHome, "bin"));
  }
  if (ffmpegBinary && NodePath.isAbsolute(ffmpegBinary)) {
    process.env.SERVE_EMU_FFMPEG = ffmpegBinary;
    extraDirs.push(NodePath.dirname(ffmpegBinary));
  }
  const currentPath = process.env.PATH ?? process.env.Path ?? "";
  const existingParts = currentPath.split(sep).filter(Boolean);
  const existingSet = new Set(existingParts.map((part) => (isWin ? part.toLowerCase() : part)));
  const prepend = extraDirs.filter((dir) => !existingSet.has(isWin ? dir.toLowerCase() : dir));
  if (prepend.length > 0) {
    const nextPath = [...prepend, ...existingParts].join(sep);
    process.env.PATH = nextPath;
    if (isWin) process.env.Path = nextPath;
  }
}

function buildRuntimeEnv(
  sdkRoot: string,
  javaHome?: string | null,
  platform: NodeJS.Platform = defaultRuntimePlatform(),
): NodeJS.ProcessEnv {
  const sep = platform === "win32" ? ";" : ":";
  const currentPath = process.env.PATH ?? process.env.Path ?? "";
  const extra = [
    NodePath.join(sdkRoot, "platform-tools"),
    NodePath.join(sdkRoot, "emulator"),
    NodePath.join(sdkRoot, "cmdline-tools", "latest", "bin"),
    ...(javaHome ? [NodePath.join(javaHome, "bin")] : []),
  ];
  return {
    ...process.env,
    ANDROID_HOME: sdkRoot,
    ANDROID_SDK_ROOT: sdkRoot,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    PATH: [...extra, currentPath].filter(Boolean).join(sep),
  };
}

function calcProgress(steps: ReadonlyArray<DeviceBootstrapStep>): number {
  if (steps.length === 0) return 0;
  const completed = steps.filter(
    (step) => step.status === "done" || step.status === "skipped",
  ).length;
  const running = steps.some((step) => step.status === "running") ? 0.4 : 0;
  return Math.min(100, Math.round(((completed + running) / steps.length) * 100));
}

function preferredSystemImage(
  apiLevel: number,
  arch: NodeJS.Architecture,
  variant: DeviceImageVariant = "root",
): string {
  return preferredAndroidSystemImage(apiLevel, arch, variant);
}

function cmdlineToolsDownloadUrl(platform: NodeJS.Platform): string | null {
  if (platform === "win32") {
    return `https://dl.google.com/android/repository/commandlinetools-win-${CMDLINE_TOOLS_VERSION}_latest.zip`;
  }
  if (platform === "darwin") {
    return `https://dl.google.com/android/repository/commandlinetools-mac-${CMDLINE_TOOLS_VERSION}_latest.zip`;
  }
  if (platform === "linux") {
    return `https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip`;
  }
  return null;
}

export const inspectDeviceBootstrapEnvironment = Effect.fn(
  "DeviceBootstrapService.inspectEnvironment",
)(function* (options?: {
  readonly sdkRoot?: string | undefined;
}): Effect.fn.Return<
  DeviceBootstrapState,
  never,
  ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
> {
  const config = yield* ServerConfig.ServerConfig;
  const hostPlatform = yield* HostProcess.Platform;
  const defaultSdkRoot = resolveDefaultAndroidSdkRoot(process.env, hostPlatform, config.baseDir);
  const sdkRoot = options?.sdkRoot?.trim() || defaultSdkRoot;
  const [hubInstalled, agentInstalled] = yield* Effect.all([
    isDeviceHubInstalled(config.baseDir),
    isAgentDeviceInstalled(config.baseDir),
  ]);

  const inspected = yield* Effect.promise(async () => {
    const persisted = readPersistedBootstrapConfig(config.baseDir);
    const bins = androidBinaryPaths(sdkRoot, hostPlatform);
    const javaHome = findJavaHome(process.env, hostPlatform, persisted.javaHome);
    const freshEnv = buildEnvWithFreshWindowsPath(process.env, hostPlatform);
    const javaOk =
      javaHome !== null ||
      (await execAsync("java", ["-version"], { env: freshEnv, timeoutMs: 5_000 })).code === 0;
    const ffmpeg = await probeFfmpegLibx264(freshEnv, hostPlatform, persisted.ffmpegBinary);
    if (ffmpeg.ready && ffmpeg.binary) {
      applyProcessAndroidEnvironment(sdkRoot, javaHome, ffmpeg.binary, hostPlatform);
      await writePersistedBootstrapConfig(config.baseDir, {
        ffmpegBinary: ffmpeg.binary,
        ...(javaHome ? { javaHome } : {}),
      }).catch(() => undefined);
    }
    const hasCmdlineTools = fileExists(bins.sdkmanager) && fileExists(bins.avdmanager);
    const hasAdb = fileExists(bins.adb);
    const hasEmulator = fileExists(bins.emulator);
    const env = buildRuntimeEnv(sdkRoot, javaHome, hostPlatform);

    let avds: string[] = [];
    if (hasEmulator) {
      const listRes = await execAsync(bins.emulator, ["-list-avds"], { env, timeoutMs: 6_000 });
      if (listRes.code === 0) {
        avds = listRes.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !/^(?:INFO|WARNING|ERROR)\b/u.test(line));
      }
    }

    let usbDevices: string[] = [];
    if (hasAdb) {
      const adbRes = await execAsync(bins.adb, ["devices"], { env, timeoutMs: 5_000 });
      if (adbRes.code === 0) {
        usbDevices = adbRes.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((line) => /\s+device$/u.test(line) && !line.startsWith("emulator-"))
          .map((line) => line.split(/\s+/u)[0]!)
          .filter(Boolean);
      }
    }

    let iosReady = false;
    let iosDetail = "仅 macOS + Xcode 支持 iOS Simulator";
    if (hostPlatform === "darwin") {
      const simRes = await execAsync("xcrun", ["simctl", "list", "devices", "available"], {
        timeoutMs: 8_000,
      });
      iosReady = simRes.code === 0 && /iPhone|iPad/u.test(simRes.stdout);
      iosDetail = iosReady
        ? "已检测到可用 iOS Simulator 设备"
        : "未检测到可用 iOS Simulator，可点击一键配置自动创建";
    }

    const steps: DeviceBootstrapStep[] = [
      {
        id: "toolchain",
        label: "设备桥接工具链（expo-device-hub / agent-device）",
        status: hubInstalled && agentInstalled ? "done" : "pending",
        detail:
          hubInstalled && agentInstalled
            ? "已就绪"
            : `缺失：${[!hubInstalled ? "expo-device-hub" : "", !agentInstalled ? "agent-device" : ""].filter(Boolean).join("、")}`,
      },
      {
        id: "ffmpeg",
        label: "投屏编码器（ffmpeg + libx264）",
        status: ffmpeg.ready ? "done" : "pending",
        detail: ffmpeg.detail,
      },
      ...(hostPlatform === "darwin"
        ? [
            {
              id: "ios-simulator",
              label: "iOS Simulator 运行环境",
              status: (iosReady ? "done" : "pending") as DeviceBootstrapStep["status"],
              detail: iosDetail,
            },
          ]
        : []),
      {
        id: "java",
        label: "Java 运行时（JDK 17+）",
        status: javaOk ? "done" : "pending",
        detail: javaHome ? `已就绪（${javaHome}）` : javaOk ? "PATH 中已就绪" : "未检测到 Java",
      },
      {
        id: "cmdline-tools",
        label: "Android Command-line Tools (latest)",
        status: hasCmdlineTools ? "done" : "pending",
        detail: hasCmdlineTools ? `${sdkRoot}` : "未安装 sdkmanager / avdmanager",
      },
      {
        id: "android-sdk",
        label: "Android Platform-Tools (adb) 与 Emulator",
        status: hasAdb && hasEmulator ? "done" : "pending",
        detail:
          hasAdb && hasEmulator
            ? usbDevices.length > 0
              ? `adb 与 Emulator 就绪（已连 ${usbDevices.length} 台 USB 真机）`
              : "adb 与 Emulator 已就绪"
            : `缺失：${[!hasAdb ? "platform-tools (adb)" : "", !hasEmulator ? "emulator" : ""].filter(Boolean).join("、")}`,
      },
      {
        id: "avd",
        label: "Android 虚拟设备（AVD）",
        status: avds.length > 0 || usbDevices.length > 0 ? "done" : "pending",
        detail:
          avds.length > 0
            ? `已检测到 ${avds.length} 个 AVD：${avds.join("、")}`
            : usbDevices.length > 0
              ? `已连接 ${usbDevices.length} 台 USB 真机（无 AVD 亦可直接调试）`
              : "尚未创建虚拟设备（一键配置将自动创建默认 Pixel 模拟器）",
      },
    ];

    const allReady = steps.every((step) => step.status === "done" || step.status === "skipped");
    return {
      running: false,
      platform: (hostPlatform === "darwin" ? "auto" : "android") as "ios" | "android" | "auto",
      sdkRoot,
      defaultSdkRoot,
      progressPercent: calcProgress(steps),
      currentStep: null,
      summary: allReady
        ? "手机模拟器运行环境已全部就绪，可直接启动并供 AI 实时调试。"
        : "部分组件尚未安装，点击「一键配置」即可自动下载并完成初始化。",
      error: null,
      steps,
      updatedAt: new Date().toISOString(),
    } satisfies DeviceBootstrapState;
  });

  return inspected;
});

export const runDeviceBootstrap = Effect.fn("DeviceBootstrapService.runBootstrap")(function* (
  input: DeviceBootstrapInput,
  onProgress: (state: DeviceBootstrapState) => Effect.Effect<void>,
): Effect.fn.Return<
  DeviceBootstrapState,
  never,
  ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const config = yield* ServerConfig.ServerConfig;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const defaultSdkRoot = resolveDefaultAndroidSdkRoot(process.env, hostPlatform, config.baseDir);
  const sdkRoot = input.sdkRoot?.trim() || defaultSdkRoot;
  const apiLevel = input.apiLevel ?? DEFAULT_ANDROID_API_LEVEL;
  const imageVariant: DeviceImageVariant = input.imageVariant ?? "root";
  const avdName = input.avdName?.trim() || DEFAULT_AVD_NAME;
  const targetPlatform: "ios" | "android" | "auto" =
    input.platform ?? (hostPlatform === "darwin" ? "auto" : "android");
  const wantAndroid = targetPlatform === "android" || targetPlatform === "auto";
  const wantIos =
    hostPlatform === "darwin" && (targetPlatform === "ios" || targetPlatform === "auto");

  const steps: Array<DeviceBootstrapStep> = [
    {
      id: "toolchain",
      label: "安装设备桥接工具链（expo-device-hub / agent-device）",
      status: "pending",
    },
    ...(wantAndroid
      ? [
          { id: "ffmpeg", label: "配置投屏编码器（ffmpeg + libx264）", status: "pending" as const },
          { id: "java", label: "检查/配置 Java 运行时（JDK 17+）", status: "pending" as const },
          {
            id: "cmdline-tools",
            label: "安装 Android Command-line Tools (latest)",
            status: "pending" as const,
          },
          {
            id: "android-sdk",
            label: `安装 Android SDK（platform-tools / emulator / API ${apiLevel} 镜像）`,
            status: "pending" as const,
          },
          { id: "avd", label: `创建默认虚拟设备（${avdName}）`, status: "pending" as const },
        ]
      : []),
    ...(wantIos
      ? [{ id: "ios-simulator", label: "检查/创建 iOS Simulator 设备", status: "pending" as const }]
      : []),
  ];

  let currentState: DeviceBootstrapState = {
    running: true,
    platform: targetPlatform,
    sdkRoot,
    defaultSdkRoot,
    progressPercent: 2,
    currentStep: steps[0]?.label ?? null,
    summary: "正在初始化手机模拟器运行环境…",
    error: null,
    steps: [...steps],
    updatedAt: new Date().toISOString(),
  };

  const publishStep = (
    stepId: string,
    status: DeviceBootstrapStep["status"],
    detail?: string,
    summary?: string,
  ) => {
    const idx = steps.findIndex((step) => step.id === stepId);
    if (idx >= 0) {
      steps[idx] = {
        ...steps[idx]!,
        status,
        ...(detail !== undefined ? { detail } : {}),
      };
    }
    const runningStep = steps.find((step) => step.status === "running");
    currentState = {
      ...currentState,
      steps: [...steps],
      currentStep: runningStep?.label ?? null,
      progressPercent: calcProgress(steps),
      ...(summary !== undefined ? { summary } : {}),
      updatedAt: new Date().toISOString(),
    };
    return onProgress(currentState);
  };

  const failBootstrap = Effect.fn("DeviceBootstrapService.failBootstrap")(function* (
    stepId: string,
    errorMessage: string,
  ) {
    const idx = steps.findIndex((step) => step.id === stepId);
    if (idx >= 0) {
      steps[idx] = { ...steps[idx]!, status: "failed", detail: errorMessage };
    }
    currentState = {
      ...currentState,
      running: false,
      currentStep: null,
      error: errorMessage,
      summary: `配置中断：${errorMessage}`,
      steps: [...steps],
      updatedAt: new Date().toISOString(),
    };
    yield* onProgress(currentState);
    return currentState;
  });

  yield* onProgress(currentState);

  // Step 1: Device toolchain (expo-device-hub + agent-device, npmmirror-first)
  yield* publishStep("toolchain", "running", "正在检查并安装 expo-device-hub 与 agent-device…");
  const toolchainOutcome = yield* Effect.gen(function* () {
    yield* ensureDeviceHub(config.baseDir);
    yield* ensureAgentDevice(config.baseDir);
    return { ok: true as const };
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    ),
  );
  if (!toolchainOutcome.ok) {
    return yield* failBootstrap("toolchain", toolchainOutcome.message);
  }
  yield* publishStep("toolchain", "done", "expo-device-hub 与 agent-device 已就绪");

  const persistedBootstrap = readPersistedBootstrapConfig(config.baseDir);
  let resolvedJavaHome: string | null = findJavaHome(
    process.env,
    hostPlatform,
    persistedBootstrap.javaHome,
  );
  let resolvedFfmpegBin: string | null = persistedBootstrap.ffmpegBinary ?? null;

  if (wantAndroid) {
    yield* Effect.promise(() => NodeFSP.mkdir(sdkRoot, { recursive: true })).pipe(Effect.ignore);
    yield* Effect.promise(() => writePersistedBootstrapSdkRoot(config.baseDir, sdkRoot)).pipe(
      Effect.ignore,
    );

    // Step 2: ffmpeg (libx264)
    yield* publishStep("ffmpeg", "running", "正在检测 ffmpeg 与 libx264 编码器…");
    let ffmpegCheck = yield* Effect.promise(() =>
      probeFfmpegLibx264(process.env, hostPlatform, resolvedFfmpegBin),
    );
    if (!ffmpegCheck.ready) {
      if (hostPlatform === "win32") {
        yield* publishStep("ffmpeg", "running", "正在通过 winget 安装 Gyan.FFmpeg…");
        awaitExecOrIgnore: {
          const winget = yield* Effect.promise(() =>
            execAsync(
              "winget",
              [
                "install",
                "--id",
                "Gyan.FFmpeg",
                "-e",
                "--accept-source-agreements",
                "--accept-package-agreements",
              ],
              { timeoutMs: 180_000 },
            ),
          );
          void winget;
          break awaitExecOrIgnore;
        }
        ffmpegCheck = yield* Effect.promise(() =>
          probeFfmpegLibx264(process.env, hostPlatform, resolvedFfmpegBin),
        );
      } else if (hostPlatform === "darwin") {
        yield* publishStep("ffmpeg", "running", "正在通过 Homebrew 安装 ffmpeg…");
        yield* Effect.promise(() =>
          execAsync("brew", ["install", "ffmpeg"], { timeoutMs: 180_000 }),
        );
        ffmpegCheck = yield* Effect.promise(() =>
          probeFfmpegLibx264(process.env, hostPlatform, resolvedFfmpegBin),
        );
      }
    }
    if (ffmpegCheck.ready) {
      resolvedFfmpegBin = ffmpegCheck.binary;
      yield* Effect.promise(() =>
        writePersistedBootstrapConfig(
          config.baseDir,
          resolvedFfmpegBin ? { ffmpegBinary: resolvedFfmpegBin } : {},
        ),
      ).pipe(Effect.ignore);
      yield* publishStep("ffmpeg", "done", ffmpegCheck.detail);
    } else {
      yield* publishStep(
        "ffmpeg",
        "skipped",
        "未自动安装 ffmpeg（若仅使用 USB 真机或稍后手动安装 `winget install Gyan.FFmpeg` 均可）",
      );
    }

    // Step 3: Java (JDK 17+)
    yield* publishStep("java", "running", "正在检测 Java (JDK 17+)…");
    const javaProbe = yield* Effect.promise(async () => {
      if (resolvedJavaHome) return { ok: true, javaHome: resolvedJavaHome };
      const freshEnv = buildEnvWithFreshWindowsPath(process.env, hostPlatform);
      const res = await execAsync("java", ["-version"], { env: freshEnv, timeoutMs: 5_000 });
      return { ok: res.code === 0, javaHome: null as string | null };
    });
    if (!javaProbe.ok) {
      if (hostPlatform === "win32") {
        yield* publishStep("java", "running", "正在通过 winget 安装 Eclipse Temurin 17 JDK…");
        yield* Effect.promise(() =>
          execAsync(
            "winget",
            [
              "install",
              "--id",
              "EclipseAdoptium.Temurin.17.JDK",
              "-e",
              "--accept-source-agreements",
              "--accept-package-agreements",
            ],
            { timeoutMs: 240_000 },
          ),
        );
        resolvedJavaHome = findJavaHome(process.env, hostPlatform, resolvedJavaHome);
      }
      const afterJava = yield* Effect.promise(async () => {
        if (resolvedJavaHome) return true;
        const freshEnv = buildEnvWithFreshWindowsPath(process.env, hostPlatform);
        return (
          (await execAsync("java", ["-version"], { env: freshEnv, timeoutMs: 5_000 })).code === 0
        );
      });
      if (!afterJava) {
        return yield* failBootstrap(
          "java",
          "未检测到 Java 17+，且自动安装未完成。请先安装 JDK 17（例如 `winget install EclipseAdoptium.Temurin.17.JDK` 或安装 Android Studio）后重试。",
        );
      }
    }
    yield* publishStep(
      "java",
      "done",
      resolvedJavaHome ? `已就绪（${resolvedJavaHome}）` : "PATH 中 Java 已就绪",
    );

    // Step 4: Android Command-line Tools (latest)
    const bins = androidBinaryPaths(sdkRoot, hostPlatform);
    if (fileExists(bins.sdkmanager) && fileExists(bins.avdmanager)) {
      yield* publishStep("cmdline-tools", "done", `已存在：${sdkRoot}`);
    } else {
      const downloadUrl = cmdlineToolsDownloadUrl(hostPlatform);
      if (!downloadUrl) {
        return yield* failBootstrap(
          "cmdline-tools",
          "当前操作系统不支持自动下载 Android cmdline-tools。",
        );
      }
      yield* publishStep(
        "cmdline-tools",
        "running",
        `正在下载并解压 Android Command-line Tools 至 ${sdkRoot}…`,
      );
      const installCmdlineResult = yield* Effect.promise(async () => {
        const tmpDir = await NodeFSP.mkdtemp(
          NodePath.join(NodeOS.tmpdir(), "prismux-android-cli-"),
        );
        const zipPath = NodePath.join(tmpDir, "cmdline-tools.zip");
        const extractDir = NodePath.join(tmpDir, "extracted");
        try {
          const response = await fetch(downloadUrl, { signal: AbortSignal.timeout(180_000) });
          if (!response.ok) {
            return {
              ok: false as const,
              error: `下载失败（HTTP ${response.status}）：${downloadUrl}`,
            };
          }
          const arrayBuf = await response.arrayBuffer();
          await NodeFSP.writeFile(zipPath, Buffer.from(arrayBuf));
          await NodeFSP.mkdir(extractDir, { recursive: true });
          const unzip =
            hostPlatform === "win32"
              ? await execAsync(
                  "powershell",
                  [
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    `Expand-Archive -LiteralPath '${zipPath.replaceAll("'", "''")}' -DestinationPath '${extractDir.replaceAll("'", "''")}' -Force`,
                  ],
                  { timeoutMs: 120_000 },
                )
              : await execAsync("unzip", ["-oq", zipPath, "-d", extractDir], {
                  timeoutMs: 120_000,
                });
          if (unzip.code !== 0) {
            return {
              ok: false as const,
              error: `解压 cmdline-tools 失败：${unzip.stderr || unzip.stdout}`,
            };
          }
          const extractedRoot = NodePath.join(extractDir, "cmdline-tools");
          const targetLatest = NodePath.join(sdkRoot, "cmdline-tools", "latest");
          await NodeFSP.mkdir(NodePath.join(sdkRoot, "cmdline-tools"), { recursive: true });
          await NodeFSP.rm(targetLatest, { recursive: true, force: true });
          await NodeFSP.cp(extractedRoot, targetLatest, { recursive: true });
          return { ok: true as const };
        } catch (err) {
          return {
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          await NodeFSP.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
      });
      if (!installCmdlineResult.ok) {
        return yield* failBootstrap("cmdline-tools", installCmdlineResult.error);
      }
      yield* publishStep(
        "cmdline-tools",
        "done",
        `已安装至 ${NodePath.join(sdkRoot, "cmdline-tools", "latest")}`,
      );
    }

    // Step 5: Install platform-tools, emulator, platform & system-image via sdkmanager
    const runtimeEnv = buildRuntimeEnv(sdkRoot, resolvedJavaHome, hostPlatform);
    const systemImage = preferredSystemImage(apiLevel, hostArch, imageVariant);
    const needSdkInstall =
      !fileExists(bins.adb) || !fileExists(bins.emulator) || input.autoCreateAvd !== false;
    if (needSdkInstall) {
      yield* publishStep(
        "android-sdk",
        "running",
        `正在接受许可并安装 platform-tools、emulator 与 ${systemImage}（首次下载镜像可能需要数分钟）…`,
      );
      const sdkInstallResult = yield* Effect.promise(async () => {
        const useShell = hostPlatform === "win32";
        const yesFeed = "y\n".repeat(40);
        await execAsync(bins.sdkmanager, [`--sdk_root=${sdkRoot}`, "--licenses"], {
          env: runtimeEnv,
          stdinText: yesFeed,
          timeoutMs: 60_000,
          shell: useShell,
        });
        const packages = [
          "platform-tools",
          "emulator",
          `platforms;android-${apiLevel}`,
          systemImage,
        ];
        const installRes = await execAsync(
          bins.sdkmanager,
          [`--sdk_root=${sdkRoot}`, ...packages],
          {
            env: runtimeEnv,
            stdinText: yesFeed,
            timeoutMs: 12 * 60_000,
            shell: useShell,
          },
        );
        if (installRes.code !== 0) {
          return {
            ok: false as const,
            error: (
              installRes.stderr ||
              installRes.stdout ||
              `sdkmanager exit ${installRes.code}`
            ).slice(-500),
          };
        }
        return { ok: true as const };
      });
      if (!sdkInstallResult.ok) {
        return yield* failBootstrap("android-sdk", sdkInstallResult.error);
      }
      yield* publishStep("android-sdk", "done", `已就绪（${sdkRoot}）`);
    } else {
      yield* publishStep("android-sdk", "done", `已就绪（${sdkRoot}）`);
    }

    // Step 6: Create default AVD if none exists
    yield* publishStep("avd", "running", "正在检查并准备默认 Android 虚拟设备（AVD）…");
    const avdResult = yield* Effect.promise(async () => {
      const listRes = await execAsync(bins.emulator, ["-list-avds"], {
        env: runtimeEnv,
        timeoutMs: 10_000,
      });
      const existingAvds =
        listRes.code === 0
          ? listRes.stdout
              .split(/\r?\n/u)
              .map((line) => line.trim())
              .filter((line) => line.length > 0 && !/^(?:INFO|WARNING|ERROR)\b/u.test(line))
          : [];
      if (existingAvds.includes(avdName)) {
        return { ok: true as const, detail: `沿用已有默认 AVD：${avdName}` };
      }
      if (input.autoCreateAvd === false) {
        return { ok: true as const, detail: "已跳过自动创建 AVD" };
      }
      const createRes = await execAsync(
        bins.avdmanager,
        ["create", "avd", "--force", "-n", avdName, "-k", systemImage, "-d", "pixel_7"],
        {
          env: runtimeEnv,
          stdinText: "no\n",
          timeoutMs: 60_000,
          shell: hostPlatform === "win32",
        },
      );
      if (createRes.code !== 0) {
        return {
          ok: false as const,
          error: (
            createRes.stderr ||
            createRes.stdout ||
            `avdmanager exit ${createRes.code}`
          ).slice(-500),
        };
      }
      const avdDir = NodePath.join(
        resolveAndroidAvdHome(runtimeEnv, hostPlatform),
        `${avdName}.avd`,
      );
      await configureAvdHardwareDefaults(avdDir, avdName, imageVariant).catch(() => undefined);
      return {
        ok: true as const,
        detail: `已自动创建默认 Pixel 7 AVD：${avdName}（${imageVariant === "playstore" ? "Google Play 版" : "Root 开发版"}）`,
      };
    });
    if (!avdResult.ok) {
      return yield* failBootstrap("avd", avdResult.error);
    }
    yield* publishStep("avd", "done", avdResult.detail);

    // Hot-apply environment variables in-process and persist on Windows so no restart is required
    applyProcessAndroidEnvironment(sdkRoot, resolvedJavaHome, resolvedFfmpegBin, hostPlatform);
    yield* Effect.promise(() =>
      writePersistedBootstrapConfig(config.baseDir, {
        sdkRoot,
        ...(resolvedFfmpegBin ? { ffmpegBinary: resolvedFfmpegBin } : {}),
        ...(resolvedJavaHome ? { javaHome: resolvedJavaHome } : {}),
      }),
    ).pipe(Effect.ignore);
    if (hostPlatform === "win32") {
      yield* Effect.promise(async () => {
        await execAsync("setx", ["ANDROID_HOME", sdkRoot], { timeoutMs: 10_000 });
        await execAsync("setx", ["ANDROID_SDK_ROOT", sdkRoot], { timeoutMs: 10_000 });
        if (resolvedFfmpegBin && NodePath.isAbsolute(resolvedFfmpegBin)) {
          await execAsync("setx", ["SERVE_EMU_FFMPEG", resolvedFfmpegBin], { timeoutMs: 10_000 });
        }
      }).pipe(Effect.ignore);
    }
  }

  if (wantIos) {
    yield* publishStep("ios-simulator", "running", "正在检查 macOS iOS Simulator 设备…");
    const iosRes = yield* Effect.promise(async () => {
      const list = await execAsync("xcrun", ["simctl", "list", "devices", "available", "--json"], {
        timeoutMs: 10_000,
      });
      if (list.code !== 0) {
        return { ok: false as const, error: "未检测到 Xcode Command Line Tools（xcrun simctl）" };
      }
      if (/iPhone/u.test(list.stdout)) {
        return { ok: true as const, detail: "已存在可用的 iOS Simulator 设备" };
      }
      const runtimes = await execAsync("xcrun", ["simctl", "list", "runtimes", "--json"], {
        timeoutMs: 10_000,
      });
      const runtimeMatch = /"(com\.apple\.CoreSimulator\.SimRuntime\.iOS-[^"]+)"/u.exec(
        runtimes.stdout,
      );
      if (!runtimeMatch?.[1]) {
        return {
          ok: false as const,
          error:
            "Xcode 已安装但未下载 iOS Simulator Runtime，请在 Xcode -> Settings -> Components 安装。",
        };
      }
      const created = await execAsync(
        "xcrun",
        [
          "simctl",
          "create",
          "Prismux iPhone",
          "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
          runtimeMatch[1],
        ],
        { timeoutMs: 20_000 },
      );
      if (created.code !== 0) {
        return { ok: false as const, error: created.stderr || "自动创建 iOS Simulator 失败" };
      }
      return { ok: true as const, detail: "已自动创建 Prismux iPhone 模拟器" };
    });
    if (!iosRes.ok) {
      return yield* failBootstrap("ios-simulator", iosRes.error);
    }
    yield* publishStep("ios-simulator", "done", iosRes.detail);
  }

  currentState = {
    ...currentState,
    running: false,
    progressPercent: 100,
    currentStep: null,
    summary: "手机模拟器环境配置完成！已自动开启设备支持与 AI 联调权限，无需重启软件。",
    error: null,
    steps: [...steps],
    updatedAt: new Date().toISOString(),
  };
  yield* onProgress(currentState);
  return currentState;
});

const ANDROID_LOGCAT_RE =
  /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+([VDIWEFA])\/([^(:]+?)(?:\(\s*\d+\))?:\s*(.*)$/u;

export function parseAndroidLogcat(raw: string, filter?: string): ReadonlyArray<DeviceLogEntry> {
  const needle = filter?.trim().toLowerCase() ?? "";
  const entries: DeviceLogEntry[] = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("---------")) continue;
    if (needle && !line.toLowerCase().includes(needle)) continue;
    const match = ANDROID_LOGCAT_RE.exec(line);
    if (match) {
      entries.push({
        timestamp: match[1]!,
        level: match[2]!,
        tag: match[3]!.trim(),
        message: match[4] ?? "",
      });
    } else {
      entries.push({
        timestamp: "",
        level: "I",
        tag: "logcat",
        message: line,
      });
    }
  }
  return entries;
}

export const readLocalDeviceLogs = Effect.fn("DeviceBootstrapService.readLocalDeviceLogs")(
  function* (input: {
    readonly deviceId: string;
    readonly platform: DevicePlatform;
    readonly limit?: number | undefined;
    readonly filter?: string | undefined;
  }): Effect.fn.Return<DeviceLogsResult, never, ServerConfig.ServerConfig> {
    const config = yield* ServerConfig.ServerConfig;
    const hostPlatform = yield* HostProcess.Platform;
    const limit = input.limit ?? 120;
    const sdkRoot = resolveDefaultAndroidSdkRoot(process.env, hostPlatform, config.baseDir);
    const result = yield* Effect.promise(async () => {
      if (input.platform === "android") {
        const bins = androidBinaryPaths(sdkRoot, hostPlatform);
        const adbCmd = fileExists(bins.adb) ? bins.adb : "adb";
        const res = await execAsync(
          adbCmd,
          ["-s", input.deviceId, "logcat", "-d", "-v", "time", "-t", String(limit)],
          { timeoutMs: 8_000 },
        );
        const raw = res.stdout || res.stderr || "";
        return {
          raw,
          entries: parseAndroidLogcat(raw, input.filter),
        };
      }
      if (hostPlatform === "darwin") {
        const res = await execAsync(
          "xcrun",
          ["simctl", "spawn", input.deviceId, "log", "show", "--last", "2m", "--style", "compact"],
          { timeoutMs: 10_000 },
        );
        const needle = input.filter?.trim().toLowerCase() ?? "";
        const lines = (res.stdout || "")
          .split(/\r?\n/u)
          .filter(
            (line) => line.trim().length > 0 && (!needle || line.toLowerCase().includes(needle)),
          )
          .slice(-limit);
        return {
          raw: lines.join("\n"),
          entries: lines.map((line) => ({
            timestamp: line.slice(0, 19).trim(),
            level: "I",
            tag: "simctl",
            message: line,
          })),
        };
      }
      return { raw: "", entries: [] as ReadonlyArray<DeviceLogEntry> };
    });

    return {
      hostId: LOCAL_DEVICE_HOST_ID,
      deviceId: input.deviceId,
      platform: input.platform,
      entries: [...result.entries],
      raw: result.raw,
      readAt: new Date().toISOString(),
    };
  },
);

export interface HiddenEmulatorSpawnHandle {
  readonly serial: string;
  readonly port: number;
  readonly avdName: string;
  readonly pid: number | undefined;
  readonly getExitState: () => {
    readonly exited: boolean;
    readonly code: number | null;
    readonly error: string | null;
  };
  readonly terminate: () => Promise<void>;
}

/** Splits an `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS` string honoring single/double quotes. */
export function parseEmulatorExtraArgs(raw: string | undefined): ReadonlyArray<string> {
  if (!raw || !raw.trim()) return [];
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) args.push(current);
  return args;
}

/**
 * Spawns `emulator.exe` on Windows with `detached: false, windowsHide: true` so Win32
 * creates an invisible windowless console (`CREATE_NO_WINDOW`) inherited by both
 * `qemu-system-*` and `netsimd.exe` — preventing the black Windows Terminal `netsimd` popup.
 */
export function spawnHiddenAndroidEmulator(input: {
  readonly emulatorPath: string;
  readonly avdName: string;
  readonly port: number;
  readonly env: NodeJS.ProcessEnv;
  readonly extraArgsRaw?: string | undefined;
  readonly httpProxy?: string | null | undefined;
  readonly writableSystem?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): Promise<HiddenEmulatorSpawnHandle> {
  const extraArgs = parseEmulatorExtraArgs(input.extraArgsRaw);
  const hasProxyArg = extraArgs.some((arg) => arg === "-http-proxy");
  const hasWritableArg = extraArgs.some((arg) => arg === "-writable-system");
  const args = [
    "-avd",
    input.avdName,
    "-no-audio",
    "-no-window",
    "-no-metrics",
    "-gpu",
    "auto",
    "-no-boot-anim",
    "-port",
    String(input.port),
    ...(input.writableSystem && !hasWritableArg ? ["-writable-system"] : []),
    ...(input.httpProxy && !hasProxyArg ? ["-http-proxy", input.httpProxy] : []),
    ...extraArgs,
  ];
  const serial = `emulator-${input.port}`;
  return new Promise((resolve, reject) => {
    let exited = false;
    let exitCode: number | null = null;
    let spawnErrorMessage: string | null = null;
    const child = NodeChildProcess.spawn(input.emulatorPath, args, {
      env: input.env,
      detached: false,
      windowsHide: true,
      shell: false,
      stdio: "ignore",
    });
    const onInitialError = (error: Error) => {
      exited = true;
      spawnErrorMessage = error.message;
      reject(error);
    };
    child.once("error", onInitialError);
    child.once("spawn", () => {
      child.removeListener("error", onInitialError);
      child.on("error", (error) => {
        exited = true;
        spawnErrorMessage = error.message;
      });
      child.on("exit", (code) => {
        exited = true;
        exitCode = code;
      });
      child.unref();
      resolve({
        serial,
        port: input.port,
        avdName: input.avdName,
        pid: child.pid,
        getExitState: () => ({ exited, code: exitCode, error: spawnErrorMessage }),
        terminate: async () => {
          if (exited || !child.pid) return;
          if ((input.platform ?? "win32") === "win32") {
            await execAsync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              timeoutMs: 5_000,
            });
          } else {
            try {
              process.kill(child.pid, "SIGTERM");
            } catch {}
          }
        },
      });
    });
  });
}
