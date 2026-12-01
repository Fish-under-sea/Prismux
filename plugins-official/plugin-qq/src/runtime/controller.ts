import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { backupCorruptConfigFileSync, writeFileAtomicSync } from "../version.js";
import {
  buildQqEnvironmentReport,
  detectWindowsQqExecutable,
  detectWindowsQqExecutableFromRegistry,
  inspectWslDistroDependencies,
  listRunningWindowsQqProcesses,
  probeNeroNetStatusEndpoint
} from "./environment.js";
import { QqLogRingBuffer } from "./logRingBuffer.js";
import { NeroNetRuntimeManager } from "./neronetManager.js";
import {
  downloadAndLaunchWindowsQqInstaller,
  provisionWslDependencies
} from "./provisioner.js";
import {
  captureWindowsQqWindowQr,
  captureWslXvfbQr,
  hideWindowsQqWindow,
  interactWslXvfbScreen
} from "./qrCapture.js";
import {
  buildWslWorkdirGuardLines,
  execWslBashScript,
  spawnWslBashScript
} from "./wslExec.js";

const execFileAsync = promisify(execFile);
const NERONET_FIXED_STATUS_PORT = 5100;
import {
  DEFAULT_QQ_MODE_SETTINGS,
  NERONET_ATTRIBUTION,
  NERONET_VERSION,
  type NeroNetStatusProbe,
  type QqControllerSnapshot,
  type QqEnvironmentReport,
  type QqLifecyclePhase,
  type QqModeRuntimeSettings,
  type QqQrSessionSnapshot,
  type QqRuntimeMode,
  type WslDependencyReport
} from "./types.js";

export interface WinLocalLaunchSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly statusPort: number;
  readonly wsPort: number;
}

export interface WinIsolatedSandboxSpec {
  readonly instanceRoot: string;
  readonly userProfileDir: string;
  readonly appDataDir: string;
  readonly localAppDataDir: string;
  readonly tempDir: string;
  readonly neronetHomeDir: string;
  readonly qqExecutable: string;
  readonly excludedPersonalPids: readonly number[];
  readonly env: Record<string, string>;
  readonly statusPort: number;
  readonly wsPort: number;
  readonly httpPort: number;
  readonly webUiPort: number;
}

export interface WslLaunchSpec {
  readonly distro: string;
  readonly display: string;
  readonly script: string;
  readonly statusPort: number;
  readonly wsPort: number;
  readonly httpPort: number;
}

/** Returns `undefined` when NeroNet bundles `node.exe` or `execPath` is an Electron host binary. */
export function resolveWinNodePathForNeroNet(
  neronetWinDir: string,
  execPath: string = process.execPath
): string | undefined {
  if (existsSync(join(neronetWinDir, "node.exe"))) {
    return undefined;
  }
  const base = basename(execPath).toLowerCase();
  if (base === "node.exe" || base === "node") {
    return execPath;
  }
  return undefined;
}

export function buildWinIsolatedDeploymentProfile(options: {
  qqExecutable: string;
  neronetWinDir: string;
  neronetHomeDir: string;
}): Record<string, unknown> {
  return {
    schema: 1,
    mode: "portable",
    allowedComputerName: null,
    qqExecutable: resolve(options.qqExecutable),
    installRoot: dirname(resolve(options.neronetWinDir)),
    homeRoot: dirname(resolve(options.neronetHomeDir)),
    managementHosts: ["127.0.0.1", "::1", "localhost"]
  };
}

export function buildWinStopNeroNetArgs(options: {
  neronetWinDir: string;
  homeDirectory?: string | null;
}): string[] {
  const scriptPath = join(options.neronetWinDir, "scripts", "Stop-NeroNet.ps1");
  const args: string[] = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath
  ];
  if (options.homeDirectory && options.homeDirectory.trim().length > 0) {
    args.push("-HomeDirectory", options.homeDirectory.trim());
  }
  return args;
}

export function buildWslStopNeroNetScript(): string {
  return [
    ...buildWslWorkdirGuardLines(),
    "if [ -x \"${WORKDIR:?}/neronet/stop.sh\" ]; then",
    "  cd \"${WORKDIR:?}/neronet\"",
    "  bash ./stop.sh",
    "fi"
  ].join("\n");
}

export function buildWinLocalLaunchSpec(options: {
  neronetWinDir: string;
  nodeExecutable?: string;
  botPid?: number | null;
  adminPid?: number | null;
  deploymentProfile?: string | null;
  homeDirectory?: string | null;
  statusPort?: number;
  wsPort?: number;
}): WinLocalLaunchSpec {
  const scriptPath = join(options.neronetWinDir, "scripts", "Start-NeroNet.ps1");
  const args: string[] = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-WaitSeconds",
    "5"
  ];
  if (options.nodeExecutable && options.nodeExecutable.trim().length > 0) {
    args.push("-NodePath", options.nodeExecutable.trim());
  }
  if (
    options.deploymentProfile &&
    options.deploymentProfile.trim().length > 0 &&
    options.homeDirectory &&
    options.homeDirectory.trim().length > 0
  ) {
    args.push(
      "-DeploymentProfile",
      options.deploymentProfile.trim(),
      "-HomeDirectory",
      options.homeDirectory.trim()
    );
  }
  if (typeof options.botPid === "number" && Number.isInteger(options.botPid) && options.botPid > 0) {
    args.push("-BotPid", String(options.botPid));
  }
  if (
    typeof options.adminPid === "number" &&
    Number.isInteger(options.adminPid) &&
    options.adminPid > 0 &&
    options.adminPid !== options.botPid
  ) {
    args.push("-AdminPid", String(options.adminPid));
  }
  return {
    executable: "powershell.exe",
    args,
    cwd: options.neronetWinDir,
    statusPort: options.statusPort ?? NERONET_FIXED_STATUS_PORT,
    wsPort: options.wsPort ?? 3001
  };
}

export function buildWinIsolatedSandboxSpec(options: {
  pluginRuntimeDataDir: string;
  qqExecutable: string;
  excludedPersonalPids: readonly number[];
  baseEnv?: NodeJS.ProcessEnv;
  statusPort?: number;
  wsPort?: number;
  httpPort?: number;
  webUiPort?: number;
}): WinIsolatedSandboxSpec {
  const instanceRoot = resolve(options.pluginRuntimeDataDir, "instances", "win-isolated");
  const userProfileDir = resolve(instanceRoot, "profile");
  const appDataDir = resolve(instanceRoot, "appdata");
  const localAppDataDir = resolve(instanceRoot, "localappdata");
  const tempDir = resolve(instanceRoot, "temp");
  const neronetHomeDir = resolve(instanceRoot, "neronet-data");
  const baseEnv = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  // Redirect Windows user-profile & AppData roots so the isolated NTQQ instance never collides with personal QQ.
  env["USERPROFILE"] = userProfileDir;
  env["HOME"] = userProfileDir;
  env["APPDATA"] = appDataDir;
  env["LOCALAPPDATA"] = localAppDataDir;
  env["TEMP"] = tempDir;
  env["TMP"] = tempDir;
  env["PRISMUX_QQ_ISOLATED"] = "1";

  return {
    instanceRoot,
    userProfileDir,
    appDataDir,
    localAppDataDir,
    tempDir,
    neronetHomeDir,
    qqExecutable: options.qqExecutable,
    excludedPersonalPids: [...new Set(options.excludedPersonalPids.filter((p) => p > 0))],
    env,
    statusPort: options.statusPort ?? NERONET_FIXED_STATUS_PORT,
    wsPort: options.wsPort ?? 3011,
    httpPort: options.httpPort ?? 3010,
    webUiPort: options.webUiPort ?? 5109
  };
}

export function buildWslLaunchSpec(options: {
  distro: string;
  display?: string;
  statusPort?: number;
  wsPort?: number;
  httpPort?: number;
  cachedWindowsTarballPath?: string | null;
}): WslLaunchSpec {
  const display =
    options.display && /^:\d{1,3}$/.test(options.display.trim()) ? options.display.trim() : ":99";
  const displayNum = display.slice(1);
  const statusPort = options.statusPort ?? NERONET_FIXED_STATUS_PORT;
  const wsPort = options.wsPort ?? 3021;
  const httpPort = options.httpPort ?? 3020;

  const lines: string[] = [
    ...buildWslWorkdirGuardLines(),
    "mkdir -p \"${WORKDIR:?}/neronet\" \"${WORKDIR:?}/data\" \"${WORKDIR:?}/logs\"",
    // Isolate Linux QQ strictly inside Xvfb X11 so WSLg Wayland never hijacks the login window.
    "unset WAYLAND_DISPLAY",
    `export DISPLAY=${display}`,
    "export XDG_SESSION_TYPE=x11",
    "export GDK_BACKEND=x11",
    "export ELECTRON_OZONE_PLATFORM_HINT=x11",
    "if [ -x /opt/QQ/qq ] && command -v ldd >/dev/null 2>&1; then",
    "  PMX_MISSING_LIBS=$(ldd /opt/QQ/qq 2>/dev/null | awk '/not found/{print $1}' | sort -u | paste -sd, - || true)",
    "  if [ -n \"$PMX_MISSING_LIBS\" ]; then",
    "    echo \"LINUX_QQ_MISSING_LIBS: Linux QQ 缺少系统运行库 ($PMX_MISSING_LIBS)，请点击顶部「补齐当前模式依赖」一键补齐后重启。\" >&2",
    "    exit 13",
    "  fi",
    "fi",
    `if [ ! -e "/tmp/.X${displayNum}-lock" ] && [ ! -e "/tmp/.X11-unix/X${displayNum}" ] && ! pgrep -f "Xvfb ${display}" >/dev/null 2>&1; then`,
    `  setsid Xvfb ${display} -screen 0 1280x800x24 -nolisten tcp >"\${WORKDIR:?}/logs/xvfb.log" 2>&1 </dev/null &`,
    `  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -e "/tmp/.X${displayNum}-lock" ] || [ -e "/tmp/.X11-unix/X${displayNum}" ] && break; sleep 0.3; done`,
    "fi",
    "if [ -x \"${WORKDIR:?}/neronet/start.sh\" ]; then",
    `  export NERONET_STATUS_PORT=${statusPort}`,
    `  export NERONET_ONEBOT_WS_PORT=${wsPort}`,
    `  export NERONET_ONEBOT_HTTP_PORT=${httpPort}`,
    "  cd \"${WORKDIR:?}/neronet\"",
    "  exec bash ./start.sh --wait 5",
    "else",
    "  echo 'NERONET_WSL_NOT_INSTALLED' >&2",
    "  exit 12",
    "fi"
  ];

  return {
    distro: options.distro.trim(),
    display,
    script: lines.join("\n"),
    statusPort,
    wsPort,
    httpPort
  };
}

export function toWslMountPath(windowsPath: string): string | null {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath.trim());
  if (!match) return null;
  const drive = match[1]!.toLowerCase();
  const rest = match[2]!.replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}

export interface QqRuntimeControllerOptions {
  readonly pluginDataDir?: string;
  readonly onReadyForOneBot?: (
    wsUrl: string,
    selfId: string | null,
    accessToken?: string | null
  ) => Promise<void> | void;
}

export class QqRuntimeController {
  private readonly runtimeDataDir: string;
  private readonly settingsFilePath: string;
  private readonly logs: QqLogRingBuffer;
  private readonly neronet: NeroNetRuntimeManager;
  private readonly onReadyForOneBot?: (
    wsUrl: string,
    selfId: string | null,
    accessToken?: string | null
  ) => Promise<void> | void;

  private settings: QqModeRuntimeSettings;
  private phase: QqLifecyclePhase = "stopped";
  private runningMode: QqRuntimeMode | null = null;
  private runningIsolatedHomeDir: string | null = null;
  private runningWslDistro: string | null = null;
  private statusMessage = "未启动（请选择运行模式并点击启动）";
  private lastError: string | null = null;
  private botUin: string | null = null;
  private neronetProbe: NeroNetStatusProbe | null = null;
  private managedChild: ChildProcess | null = null;
  private isolatedQqChild: ChildProcess | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private oneBotConnectedForRun = false;
  private isolatedWindowHidden = false;
  private qr: QqQrSessionSnapshot;
  private activeWslProvisionPromise: Promise<{
    ok: boolean;
    message: string;
    manualHint?: string;
    wslReport?: WslDependencyReport;
    envReport: QqEnvironmentReport;
  }> | null = null;
  private wslProvisionRunSeq = 0;
  private lastProvisionManualHint: string | null = null;
  private lastAutoQrCaptureAt = 0;
  private autoQrCaptureInFlight = false;

  constructor(options?: QqRuntimeControllerOptions) {
    const baseDir =
      options?.pluginDataDir && options.pluginDataDir.trim().length > 0
        ? resolve(options.pluginDataDir, "runtime-data")
        : resolve(homedir(), ".prismux", "plugins", "qq", "runtime-data");
    this.runtimeDataDir = baseDir;
    this.settingsFilePath = resolve(this.runtimeDataDir, "mode-settings.json");
    this.logs = new QqLogRingBuffer(400);
    this.neronet = new NeroNetRuntimeManager(this.runtimeDataDir, this.logs);
    this.onReadyForOneBot = options?.onReadyForOneBot;
    this.settings = this.loadPersistedSettings();
    this.qr = {
      phase: "idle",
      mode: this.settings.activeMode,
      imageDataUrl: null,
      message: "点击「启动实例」后即可在此同步扫码登录界面。",
      updatedAt: Date.now(),
      expiresAt: null,
      targetPid: null,
      hintAutoLogin: this.settings.activeMode === "wsl-linux"
    };
  }

  getRuntimeDataDir(): string {
    return this.runtimeDataDir;
  }

  getNeroNetManager(): NeroNetRuntimeManager {
    return this.neronet;
  }

  getLogBuffer(): QqLogRingBuffer {
    return this.logs;
  }

  getSettings(): QqModeRuntimeSettings {
    return { ...this.settings };
  }

  getSnapshot(): QqControllerSnapshot {
    return {
      phase: this.phase,
      activeMode: this.settings.activeMode,
      statusMessage: this.statusMessage,
      lastError: this.lastError,
      managedPid: this.managedChild?.pid ?? null,
      isolatedQqPid: this.isolatedQqChild?.pid ?? null,
      botUin: this.botUin,
      neronetProbe: this.neronetProbe ? { ...this.neronetProbe } : null,
      installProgress: this.neronet.getProgress(),
      qr: { ...this.qr },
      settings: { ...this.settings },
      attribution: NERONET_ATTRIBUTION,
      runtimeInstalled: {
        winX64: this.neronet.isWinInstalled(),
        linuxX64Cached: this.neronet.isLinuxTarballCached()
      },
      lastProvisionManualHint: this.lastProvisionManualHint
    };
  }

  updateSettings(patch: Partial<QqModeRuntimeSettings>): QqModeRuntimeSettings {
    const nextMode: QqRuntimeMode =
      patch.activeMode === "win-local" ||
      patch.activeMode === "win-isolated" ||
      patch.activeMode === "wsl-linux"
        ? patch.activeMode
        : this.settings.activeMode;

    this.settings = {
      ...this.settings,
      ...patch,
      activeMode: nextMode
    };
    if (this.phase === "stopped") {
      this.qr = {
        ...this.qr,
        mode: nextMode,
        hintAutoLogin: nextMode === "wsl-linux"
      };
    }
    this.persistSettings();
    return this.getSettings();
  }

  acceptLicense(accepted = true): QqModeRuntimeSettings {
    this.settings = {
      ...this.settings,
      licenseAccepted: accepted,
      licenseAcceptedAt: accepted ? Date.now() : null,
      licenseAcceptedVersion: accepted ? NERONET_VERSION : null
    };
    this.persistSettings();
    if (accepted) {
      this.logs.push(
        "info",
        "compliance",
        `已确认 ${NERONET_ATTRIBUTION.projectName} (${NERONET_ATTRIBUTION.licenseName}) 非商业许可与账号风险须知。`
      );
    }
    return this.getSettings();
  }

  async detectEnvironment(): Promise<QqEnvironmentReport> {
    return buildQqEnvironmentReport({
      neronetWinInstalled: this.neronet.isWinInstalled(),
      neronetWinDir: this.neronet.getPlatformDir("win-x64"),
      customQqPath: this.settings.winIsolatedQqPath,
      preferredWslDistro: this.settings.wslDistro
    });
  }

  async listProcesses() {
    return listRunningWindowsQqProcesses();
  }

  async installRuntime(platform: "win-x64" | "linux-x64" | "linux-x64-with-node"): Promise<{
    ok: boolean;
    installedDir: string;
    archivePath: string;
    sha256: string;
  }> {
    if (!this.settings.licenseAccepted) {
      throw new Error(
        `请先阅读并确认 ${NERONET_ATTRIBUTION.projectName} 的 ${NERONET_ATTRIBUTION.licenseName} 非商业许可与风控须知后再下载运行时。`
      );
    }
    this.phase = "installing";
    this.statusMessage = `正在按需下载并校验 NeroNet ${NERONET_VERSION} (${platform})…`;
    this.lastError = null;
    try {
      const result = await this.neronet.installPlatformRuntime(platform, {
        skipExtract: platform !== "win-x64"
      });
      this.phase = "stopped";
      this.statusMessage = `NeroNet ${NERONET_VERSION} (${platform}) 已安装就绪`;
      return { ok: true, ...result };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.phase = "error";
      this.lastError = msg;
      this.statusMessage = `运行时安装失败：${msg}`;
      throw err;
    }
  }

  async installWindowsQq(options?: { launchInstaller?: boolean }) {
    this.assertActive();
    this.phase = "installing";
    this.statusMessage = "正在联网获取官方 Windows NTQQ 安装包…";
    this.lastError = null;
    try {
      const result = await downloadAndLaunchWindowsQqInstaller({
        runtimeDataDir: this.runtimeDataDir,
        logs: this.logs,
        launchInstaller: options?.launchInstaller,
        onProgress: (_pct, message) => {
          this.statusMessage = message;
        }
      });
      this.phase = "stopped";
      this.statusMessage = result.message;
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.phase = "error";
      this.lastError = msg;
      this.statusMessage = `下载 Windows QQ 失败：${msg}`;
      throw err;
    }
  }

  isWslProvisioning(): boolean {
    return this.activeWslProvisionPromise !== null;
  }

  startProvisionWslBackground(distroOverride?: string): {
    ok: boolean;
    accepted: boolean;
    running: boolean;
    alreadyRunning: boolean;
    message: string;
  } {
    this.assertActive();
    if (!this.settings.licenseAccepted) {
      throw new Error(
        `请先确认 ${NERONET_ATTRIBUTION.projectName} 的 ${NERONET_ATTRIBUTION.licenseName} 非商业许可与风控须知。`
      );
    }
    if (this.activeWslProvisionPromise !== null) {
      return {
        ok: true,
        accepted: true,
        running: true,
        alreadyRunning: true,
        message: this.statusMessage || "WSL 依赖部署正在后台执行中，请勿重复触发。"
      };
    }

    const hintDistro = distroOverride?.trim() || this.settings.wslDistro.trim() || "WSL2";
    this.phase = "installing";
    this.lastError = null;
    this.lastProvisionManualHint = null;
    this.statusMessage = `正在后台启动 WSL (${hintDistro}) 依赖检测与补齐…`;
    this.neronet.setExternalProgress({
      active: true,
      platform: "linux-x64-with-node",
      phase: "downloading",
      percent: 2,
      downloadedBytes: 0,
      totalBytes: 0,
      message: this.statusMessage,
      error: undefined
    });

    void this.provisionWsl(distroOverride).catch(() => {
      // Failure state & diagnostic logs are already persisted on controller snapshot for UI polling.
    });

    return {
      ok: true,
      accepted: true,
      running: true,
      alreadyRunning: false,
      message: this.statusMessage
    };
  }

  async provisionWsl(distroOverride?: string) {
    this.assertActive();
    if (!this.settings.licenseAccepted) {
      throw new Error(
        `请先确认 ${NERONET_ATTRIBUTION.projectName} 的 ${NERONET_ATTRIBUTION.licenseName} 非商业许可与风控须知。`
      );
    }
    if (this.activeWslProvisionPromise !== null) {
      this.logs.push("info", "wsl-provision", "已有 WSL 依赖部署任务正在进行，已复用当前任务避免并发冲突。");
      return this.activeWslProvisionPromise;
    }

    const runSeq = ++this.wslProvisionRunSeq;
    const isCurrentRun = () => runSeq === this.wslProvisionRunSeq && !this.disposed;
    const runPromise = this.executeWslProvision(distroOverride, isCurrentRun).finally(() => {
      if (this.activeWslProvisionPromise === runPromise) {
        this.activeWslProvisionPromise = null;
      }
    });
    this.activeWslProvisionPromise = runPromise;
    return runPromise;
  }

  private async executeWslProvision(
    distroOverride: string | undefined,
    isCurrentRun: () => boolean
  ) {
    if (isCurrentRun()) {
      this.phase = "installing";
      this.lastError = null;
      this.lastProvisionManualHint = null;
      this.statusMessage = "正在检测 WSL2 发行版与缺失依赖…";
      this.neronet.setExternalProgress({
        active: true,
        platform: "linux-x64-with-node",
        phase: "downloading",
        percent: 3,
        downloadedBytes: 0,
        totalBytes: 0,
        message: this.statusMessage,
        error: undefined
      });
    }

    try {
      const env = await this.detectEnvironment();
      const distro =
        distroOverride?.trim() ||
        this.settings.wslDistro.trim() ||
        env.selectedWslReport?.distro ||
        env.wslDistros[0]?.name ||
        "";
      if (!distro) {
        throw new Error("未检测到可用的 WSL2 发行版，请先安装 Ubuntu 等 WSL2 Linux 发行版。");
      }
      if (distro !== this.settings.wslDistro) {
        this.updateSettings({ wslDistro: distro });
      }
      const depReport =
        env.selectedWslReport?.distro === distro
          ? env.selectedWslReport
          : await inspectWslDistroDependencies(distro);

      if (isCurrentRun()) {
        this.phase = "installing";
        this.statusMessage = `正在为 WSL (${distro}) 自动补齐 Linux QQ / Xvfb / NeroNet 依赖…`;
        this.lastError = null;
        this.neronet.setExternalProgress({
          active: true,
          platform: depReport.hasNode24 ? "linux-x64" : "linux-x64-with-node",
          phase: "downloading",
          percent: 4,
          downloadedBytes: 0,
          totalBytes: 0,
          message: `正在准备 WSL (${distro}) 依赖部署…`,
          error: undefined
        });
      }

      const res = await provisionWslDependencies({
        distro,
        runtimeDataDir: this.runtimeDataDir,
        neronet: this.neronet,
        logs: this.logs,
        hasNode24InWsl: depReport.hasNode24,
        hasXvfb: depReport.hasXvfb,
        hasCaptureTool: depReport.hasCaptureTool,
        hasLinuxQq: depReport.hasLinuxQq,
        linuxQqMissingLibs: depReport.linuxQqMissingLibs,
        hasNeroNet: depReport.hasNeroNet,
        toWslPath: toWslMountPath,
        onProgress: (percent, message, phase) => {
          if (!isCurrentRun()) return;
          this.statusMessage = message;
          this.neronet.setExternalProgress({
            active: true,
            phase: phase ?? "downloading",
            percent,
            message
          });
        }
      });
      const freshEnvReport = await this.detectEnvironment();
      if (isCurrentRun()) {
        this.phase = res.ok ? "stopped" : "error";
        this.lastError = res.ok ? null : res.message;
        this.lastProvisionManualHint = res.manualHint ?? null;
        this.statusMessage = res.message;
        this.neronet.setExternalProgress({
          active: false,
          phase: res.ok ? "done" : "error",
          percent: res.ok ? 100 : 0,
          message: res.message,
          ...(res.ok ? { error: undefined } : { error: res.message })
        });
      }
      return { ...res, envReport: freshEnvReport };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const cleanMsg = rawMsg.replace(/^(?:WSL 依赖部署失败[：:]\s*)+/u, "").trim() || "未知错误";
      const displayMsg = `WSL 依赖部署失败：${cleanMsg}`;
      if (isCurrentRun()) {
        this.phase = "error";
        this.lastError = displayMsg;
        this.statusMessage = displayMsg;
        this.neronet.setExternalProgress({
          active: false,
          phase: "error",
          percent: 0,
          message: displayMsg,
          error: cleanMsg
        });
      }
      throw new Error(displayMsg);
    }
  }

  async startMode(requestedMode?: QqRuntimeMode): Promise<QqControllerSnapshot> {
    this.assertActive();
    const mode = requestedMode ?? this.settings.activeMode;
    if (mode !== this.settings.activeMode) {
      this.updateSettings({ activeMode: mode });
    }
    if (!this.settings.licenseAccepted) {
      throw new Error(
        `启动前请先确认 ${NERONET_ATTRIBUTION.projectName} (${NERONET_ATTRIBUTION.licenseName}) 许可协议与风险提示。`
      );
    }

    await this.stopMode();
    this.oneBotConnectedForRun = false;
    this.isolatedWindowHidden = false;
    this.lastAutoQrCaptureAt = 0;
    this.autoQrCaptureInFlight = false;
    this.lastError = null;
    this.phase = "starting";
    this.statusMessage = `正在启动 ${mode} 模式…`;
    this.qr = {
      phase: "preparing",
      mode,
      imageDataUrl: null,
      message: "正在初始化运行实例与扫码通道…",
      updatedAt: Date.now(),
      expiresAt: null,
      targetPid: null,
      hintAutoLogin: mode === "wsl-linux"
    };

    try {
      if (mode === "win-local") {
        await this.startWinLocalMode();
      } else if (mode === "win-isolated") {
        await this.startWinIsolatedMode();
      } else {
        await this.startWslLinuxMode();
      }
      this.startStatusPolling(mode);
      return this.getSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.phase = "error";
      this.lastError = msg;
      this.statusMessage = `启动失败：${msg}`;
      this.qr = {
        ...this.qr,
        phase: "error",
        message: msg,
        updatedAt: Date.now()
      };
      this.logs.push("error", mode, `启动失败：${msg}`);
      throw err;
    }
  }

  async stopMode(): Promise<QqControllerSnapshot> {
    this.clearPollTimer();
    const prevMode = this.runningMode;
    const prevIsolatedHome = this.runningIsolatedHomeDir;
    const prevWslDistro = this.runningWslDistro;
    this.runningMode = null;
    this.runningIsolatedHomeDir = null;
    this.runningWslDistro = null;

    this.phase = "stopping";
    this.statusMessage = "正在优雅停止 QQBot 实例…";

    if (this.managedChild) {
      const child = this.managedChild;
      this.managedChild = null;
      this.terminateChild(child, "neronet");
    }

    if (prevMode) {
      await this.stopManagedNeroNetSupervisor(prevMode, prevIsolatedHome, prevWslDistro);
    }

    if (this.isolatedQqChild) {
      const qqChild = this.isolatedQqChild;
      this.isolatedQqChild = null;
      this.terminateChild(qqChild, "isolated-qq");
    }

    this.phase = "stopped";
    this.statusMessage = "实例已停止";
    this.botUin = null;
    this.neronetProbe = null;
    this.oneBotConnectedForRun = false;
    this.lastAutoQrCaptureAt = 0;
    this.autoQrCaptureInFlight = false;
    this.qr = {
      phase: "idle",
      mode: this.settings.activeMode,
      imageDataUrl: null,
      message: "实例已停止，点击「启动实例」重新接入。",
      updatedAt: Date.now(),
      expiresAt: null,
      targetPid: null,
      hintAutoLogin: this.settings.activeMode === "wsl-linux",
      screenBounds: null,
      interactive: false
    };
    this.logs.push("info", "controller", "已停止所有受管子进程并释放状态轮询器。");
    return this.getSnapshot();
  }

  async refreshQrCapture(): Promise<QqQrSessionSnapshot> {
    this.assertActive();
    const mode = this.settings.activeMode;

    if (this.phase === "ready") {
      this.qr = {
        phase: "online",
        mode,
        imageDataUrl: null,
        message: this.botUin ? `QQ 账号 ${this.botUin} 已在线就绪` : "机器人 QQ 已在线就绪",
        updatedAt: Date.now(),
        expiresAt: null,
        targetPid: this.isolatedQqChild?.pid ?? this.settings.winLocalBotPid,
        hintAutoLogin: mode === "wsl-linux"
      };
      return { ...this.qr };
    }

    if (mode === "wsl-linux") {
      if (!this.settings.wslDistro.trim()) {
        this.qr = {
          phase: "unavailable",
          mode,
          imageDataUrl: null,
          message: "请先选择目标 WSL2 发行版并启动 WSL 实例。",
          updatedAt: Date.now(),
          expiresAt: null,
          targetPid: null,
          hintAutoLogin: true,
          screenBounds: null,
          interactive: false
        };
        return { ...this.qr };
      }
      const cap = await captureWslXvfbQr(this.settings.wslDistro, this.settings.wslDisplay);
      // Preserve last valid virtual screen image on transient capture timeouts so clicking Refresh never blanks out the screen.
      const keepPrevImage =
        !cap.ok &&
        Boolean(this.qr.imageDataUrl) &&
        this.qr.mode === "wsl-linux" &&
        /timed out|timeout|失败/i.test(cap.message);
      this.qr = {
        phase: cap.ok || keepPrevImage ? "qr_ready" : "unavailable",
        mode,
        imageDataUrl: cap.ok ? cap.imageDataUrl : keepPrevImage ? this.qr.imageDataUrl : null,
        message: cap.message,
        updatedAt: Date.now(),
        expiresAt: cap.ok ? Date.now() + 90_000 : keepPrevImage ? this.qr.expiresAt : null,
        targetPid: null,
        hintAutoLogin: true,
        screenBounds: cap.ok ? (cap.screenBounds ?? null) : keepPrevImage ? (this.qr.screenBounds ?? null) : null,
        interactive: cap.ok || keepPrevImage
      };
      return { ...this.qr };
    }

    let targetPid =
      mode === "win-isolated"
        ? (this.isolatedQqChild?.pid ?? null)
        : this.settings.winLocalBotPid;

    if (!targetPid && mode === "win-local") {
      const procs = await listRunningWindowsQqProcesses();
      const filtered = procs.filter((p) => p.pid !== this.settings.winLocalAdminPid);
      if (filtered.length === 1) {
        targetPid = filtered[0]!.pid;
      }
    }

    if (!targetPid) {
      this.qr = {
        phase: "unavailable",
        mode,
        imageDataUrl: null,
        message:
          mode === "win-isolated"
            ? "独立隔离 QQ 进程尚未启动，请先点击「启动实例」。"
            : "未定位到单一本机 QQ 窗口；请在本机打开机器人 QQ 并在下方选择进程号后刷新。",
        updatedAt: Date.now(),
        expiresAt: null,
        targetPid: null,
        hintAutoLogin: false
      };
      return { ...this.qr };
    }

    const cap = await captureWindowsQqWindowQr(targetPid);
    this.qr = {
      phase: cap.ok ? "qr_ready" : "unavailable",
      mode,
      imageDataUrl: cap.imageDataUrl,
      message: cap.message,
      updatedAt: Date.now(),
      expiresAt: cap.ok ? Date.now() + 90_000 : null,
      targetPid,
      hintAutoLogin: false,
      screenBounds: null,
      interactive: false
    };
    return { ...this.qr };
  }

  async interactVirtualScreen(input: {
    action: "click" | "double_click" | "key";
    x?: number;
    y?: number;
    key?: string;
  }): Promise<QqQrSessionSnapshot> {
    this.assertActive();
    const mode = this.settings.activeMode;
    if (mode !== "wsl-linux") {
      throw new Error("当前仅 WSL2 Xvfb 虚拟屏支持直接点击交互。");
    }
    const distro = this.runningWslDistro ?? this.settings.wslDistro.trim();
    if (!distro) {
      throw new Error("未配置目标 WSL2 发行版，无法执行虚拟屏交互。");
    }
    const cap = await interactWslXvfbScreen({
      distro,
      display: this.settings.wslDisplay,
      action: input.action,
      x: input.x,
      y: input.y,
      key: input.key
    });
    const keepPrevImage = !cap.ok && Boolean(this.qr.imageDataUrl) && this.qr.mode === "wsl-linux";
    this.qr = {
      phase: cap.ok || keepPrevImage ? "qr_ready" : "unavailable",
      mode,
      imageDataUrl: cap.ok ? cap.imageDataUrl : keepPrevImage ? this.qr.imageDataUrl : null,
      message: cap.message,
      updatedAt: Date.now(),
      expiresAt: cap.ok ? Date.now() + 90_000 : keepPrevImage ? this.qr.expiresAt : null,
      targetPid: null,
      hintAutoLogin: true,
      screenBounds: cap.ok ? (cap.screenBounds ?? null) : keepPrevImage ? (this.qr.screenBounds ?? null) : null,
      interactive: cap.ok || keepPrevImage
    };
    return { ...this.qr };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.stopMode();
  }

  private async startWinLocalMode(): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("模式一（本机 Windows QQ）仅支持 Windows 宿主机。");
    }
    if (!this.neronet.isWinInstalled()) {
      throw new Error("尚未安装 NeroNet Windows 运行时，请先点击「一键下载 NeroNet 运行时」。");
    }
    const neronetWinDir = this.neronet.getPlatformDir("win-x64");
    const launch = buildWinLocalLaunchSpec({
      neronetWinDir,
      nodeExecutable: resolveWinNodePathForNeroNet(neronetWinDir),
      botPid: this.settings.winLocalBotPid,
      adminPid: this.settings.winLocalAdminPid,
      statusPort: this.settings.winLocalStatusPort,
      wsPort: this.settings.winLocalWsPort
    });
    this.logs.push("info", "win-local", `正在启动 NeroNet 本机挂载：${launch.executable} ${launch.args.join(" ")}`);
    const child = spawn(launch.executable, [...launch.args], {
      cwd: launch.cwd,
      env: {
        ...process.env,
        NERONET_ONEBOT_WS_PORT: String(launch.wsPort)
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.runningMode = "win-local";
    this.attachChildListeners(child, "win-local");
    this.managedChild = child;
    this.phase = "waiting_login";
    this.statusMessage = "已拉起 NeroNet，正在检测本机 QQ 登录与就绪状态…";
  }

  private async startWinIsolatedMode(): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("模式二（无 WSL 独立隔离实例）仅支持 Windows 宿主机。");
    }
    if (!this.neronet.isWinInstalled()) {
      throw new Error("尚未安装 NeroNet Windows 运行时，请先点击「一键下载 NeroNet 运行时」。");
    }
    const qqExe =
      detectWindowsQqExecutable(this.settings.winIsolatedQqPath) ??
      (await detectWindowsQqExecutableFromRegistry());
    if (!qqExe) {
      throw new Error("未检测到 NTQQ 可执行文件，请点击「联网下载官方 Windows QQ」或在下方指定 QQ.exe 路径。");
    }

    // Record all existing personal QQ PIDs BEFORE launching our isolated sandbox process
    const existingProcs = await listRunningWindowsQqProcesses();
    const excludedPids = existingProcs.map((p) => p.pid);
    const excludedSet = new Set(excludedPids);
    const sandbox = buildWinIsolatedSandboxSpec({
      pluginRuntimeDataDir: this.runtimeDataDir,
      qqExecutable: qqExe,
      excludedPersonalPids: excludedPids,
      statusPort: this.settings.winIsolatedStatusPort,
      wsPort: this.settings.winIsolatedWsPort,
      httpPort: this.settings.winIsolatedHttpPort,
      webUiPort: this.settings.winIsolatedWebUiPort
    });

    mkdirSync(sandbox.userProfileDir, { recursive: true });
    mkdirSync(sandbox.appDataDir, { recursive: true });
    mkdirSync(sandbox.localAppDataDir, { recursive: true });
    mkdirSync(sandbox.tempDir, { recursive: true });
    mkdirSync(sandbox.neronetHomeDir, { recursive: true });

    const neronetWinDir = this.neronet.getPlatformDir("win-x64");
    const deploymentProfilePath = join(sandbox.instanceRoot, "deployment.json");
    writeFileAtomicSync(
      deploymentProfilePath,
      `${JSON.stringify(
        buildWinIsolatedDeploymentProfile({
          qqExecutable: sandbox.qqExecutable,
          neronetWinDir,
          neronetHomeDir: sandbox.neronetHomeDir
        }),
        null,
        2
      )}\n`
    );

    this.logs.push(
      "info",
      "win-isolated",
      `已构建独立沙箱目录 (${sandbox.instanceRoot})，自动排除个人 QQ PID: [${excludedPids.join(", ") || "无"}]`
    );

    const qqChild = spawn(sandbox.qqExecutable, [], {
      cwd: sandbox.instanceRoot,
      env: sandbox.env,
      windowsHide: false,
      stdio: "ignore"
    });
    this.isolatedQqChild = qqChild;
    qqChild.on("exit", (code) => {
      if (this.isolatedQqChild === qqChild) {
        this.isolatedQqChild = null;
      }
      this.logs.push("warn", "win-isolated", `独立隔离 QQ 进程已退出 (code=${code ?? "null"})`);
    });

    // Give NTQQ up to 6s to initialize its main window process so NeroNet does not hit NERONET_NOT_A_QQ_PROCESS.
    let isolatedPid: number | null = qqChild.pid ?? null;
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (this.disposed || this.phase === "stopping" || this.phase === "stopped") {
        return;
      }
      const currentProcs = await listRunningWindowsQqProcesses();
      const fresh = currentProcs.find((p) => !excludedSet.has(p.pid));
      if (fresh) {
        isolatedPid = fresh.pid;
        break;
      }
    }

    const launch = buildWinLocalLaunchSpec({
      neronetWinDir,
      nodeExecutable: resolveWinNodePathForNeroNet(neronetWinDir),
      deploymentProfile: deploymentProfilePath,
      homeDirectory: sandbox.neronetHomeDir,
      botPid: isolatedPid,
      adminPid: excludedPids[0] ?? null,
      statusPort: sandbox.statusPort,
      wsPort: sandbox.wsPort
    });

    const child = spawn(launch.executable, [...launch.args], {
      cwd: launch.cwd,
      env: {
        ...process.env,
        NERONET_STATUS_PORT: String(sandbox.statusPort),
        NERONET_ONEBOT_WS_PORT: String(sandbox.wsPort),
        NERONET_ONEBOT_HTTP_PORT: String(sandbox.httpPort),
        NERONET_WEBUI_PORT: String(sandbox.webUiPort)
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.runningMode = "win-isolated";
    this.runningIsolatedHomeDir = sandbox.neronetHomeDir;
    this.attachChildListeners(child, "win-isolated");
    this.managedChild = child;
    this.phase = "waiting_login";
    this.statusMessage = `已拉起独立隔离 QQ (PID ${isolatedPid ?? "?"})，等待扫码登录…`;
  }

  private async startWslLinuxMode(): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("WSL2 模式仅支持 Windows 宿主机。");
    }
    const distro = this.settings.wslDistro.trim();
    if (!distro) {
      throw new Error("请先在设置中选择要使用的 WSL2 Linux 发行版。");
    }
    const spec = buildWslLaunchSpec({
      distro,
      display: this.settings.wslDisplay,
      statusPort: this.settings.wslStatusPort,
      wsPort: this.settings.wslWsPort,
      httpPort: this.settings.wslHttpPort,
      cachedWindowsTarballPath: this.neronet.isLinuxTarballCached()
        ? this.neronet.getCachedLinuxTarballPath()
        : null
    });
    this.logs.push("info", "wsl-linux", `正在 WSL (${spec.distro}) 中启动 Xvfb ${spec.display} 与 NeroNet Linux…`);
    const child = spawnWslBashScript({
      distro: spec.distro,
      script: spec.script
    });
    this.runningMode = "wsl-linux";
    this.runningWslDistro = spec.distro;
    this.attachChildListeners(child, "wsl-linux");
    this.managedChild = child;
    this.phase = "waiting_login";
    this.statusMessage = `WSL (${spec.distro}) 实例启动中，等待 Xvfb 扫码登录…`;
  }

  private attachChildListeners(child: ChildProcess, source: string): void {
    const recentErrors: string[] = [];
    const recordErrorLine = (line: string) => {
      recentErrors.push(line);
      if (recentErrors.length > 8) recentErrors.shift();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            this.logs.push("info", source, trimmed);
            if (/失败|错误|NERONET_|already|没有找到|请先|拒绝/i.test(trimmed)) {
              recordErrorLine(trimmed);
            }
          }
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            this.logs.push("warn", source, trimmed);
            recordErrorLine(trimmed);
          }
        }
      }
    });
    child.on("error", (err) => {
      this.lastError = err.message;
      this.logs.push("error", source, `子进程异常：${err.message}`);
    });
    child.on("exit", (code) => {
      if (this.managedChild === child) {
        this.managedChild = null;
      }
      this.logs.push("info", source, `启动脚本退出 (code=${code ?? "null"})`);
      if (
        typeof code === "number" &&
        code !== 0 &&
        !this.disposed &&
        this.phase !== "ready" &&
        this.phase !== "stopped" &&
        this.phase !== "stopping"
      ) {
        const detail =
          recentErrors.length > 0
            ? recentErrors.slice(-3).join(" | ")
            : `启动脚本异常退出（退出码 ${code}），请查看下方实时日志。`;
        this.clearPollTimer();
        this.phase = "error";
        this.lastError = detail;
        this.statusMessage = `启动失败：${detail}`;
        this.qr = {
          ...this.qr,
          phase: "error",
          message: detail,
          updatedAt: Date.now()
        };
      }
    });
  }

  private async stopManagedNeroNetSupervisor(
    mode: QqRuntimeMode,
    isolatedHomeDir: string | null,
    wslDistro: string | null
  ): Promise<void> {
    if (process.platform !== "win32") return;
    try {
      if (mode === "wsl-linux") {
        if (!wslDistro) return;
        await execWslBashScript({
          distro: wslDistro,
          script: buildWslStopNeroNetScript(),
          timeoutMs: 15_000
        });
        return;
      }
      if (!this.neronet.isWinInstalled()) return;
      const neronetWinDir = this.neronet.getPlatformDir("win-x64");
      const stopArgs = buildWinStopNeroNetArgs({
        neronetWinDir,
        homeDirectory: mode === "win-isolated" ? isolatedHomeDir : null
      });
      await execFileAsync("powershell.exe", stopArgs, {
        cwd: neronetWinDir,
        windowsHide: true,
        timeout: 15_000
      });
    } catch (err) {
      this.logs.push(
        "warn",
        "controller",
        `优雅停止 NeroNet 后台进程时出现告警：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async readNeroNetLocalToken(mode: QqRuntimeMode): Promise<string | null> {
    try {
      if (mode === "wsl-linux") {
        const distro = this.runningWslDistro ?? this.settings.wslDistro.trim();
        if (!distro) return null;
        const { stdout } = await execWslBashScript({
          distro,
          script: [
            ...buildWslWorkdirGuardLines(),
            "if [ -f \"${WORKDIR:?}/neronet/data/config/local-token\" ]; then",
            "  cat \"${WORKDIR:?}/neronet/data/config/local-token\"",
            "fi"
          ].join("\n"),
          timeoutMs: 8_000
        });
        const tok = stdout.trim();
        return tok.length > 0 ? tok : null;
      }
      const tokenPath =
        mode === "win-isolated" && this.runningIsolatedHomeDir
          ? join(this.runningIsolatedHomeDir, "config", "local-token")
          : join(this.neronet.getPlatformDir("win-x64"), "data", "config", "local-token");
      if (!existsSync(tokenPath)) return null;
      const tok = readFileSync(tokenPath, "utf8").trim();
      return tok.length > 0 ? tok : null;
    } catch {
      return null;
    }
  }

  private startStatusPolling(mode: QqRuntimeMode): void {
    this.clearPollTimer();
    const statusPort =
      mode === "win-isolated"
        ? this.settings.winIsolatedStatusPort
        : mode === "wsl-linux"
          ? this.settings.wslStatusPort
          : this.settings.winLocalStatusPort;
    const wsPort =
      mode === "win-isolated"
        ? this.settings.winIsolatedWsPort
        : mode === "wsl-linux"
          ? this.settings.wslWsPort
          : this.settings.winLocalWsPort;

    const poll = async (): Promise<void> => {
      if (this.disposed || this.phase === "stopped" || this.phase === "stopping") return;
      let probe = await probeNeroNetStatusEndpoint(statusPort);
      // NeroNet 2.1.1 hardcodes its readiness HTTP server to port 5100; fall back automatically
      // if a persisted settings file still specifies legacy 5110/5120 ports.
      if (!probe.reachable && statusPort !== NERONET_FIXED_STATUS_PORT) {
        const fallbackProbe = await probeNeroNetStatusEndpoint(NERONET_FIXED_STATUS_PORT);
        if (fallbackProbe.reachable) {
          probe = fallbackProbe;
        }
      }
      this.neronetProbe = probe;
      if (probe.ready) {
        this.phase = "ready";
        this.botUin = probe.selfId ?? this.botUin;
        this.statusMessage = this.botUin
          ? `已就绪 · 机器人 QQ ${this.botUin} 在线`
          : "已就绪 · OneBot v11 运行中";
        this.qr = {
          phase: "online",
          mode,
          imageDataUrl: null,
          message: this.statusMessage,
          updatedAt: Date.now(),
          expiresAt: null,
          targetPid: this.isolatedQqChild?.pid ?? this.settings.winLocalBotPid,
          hintAutoLogin: mode === "wsl-linux"
        };
        if (
          mode === "win-isolated" &&
          this.settings.winIsolatedAutoHideOnReady &&
          !this.isolatedWindowHidden &&
          this.isolatedQqChild?.pid
        ) {
          this.isolatedWindowHidden = await hideWindowsQqWindow(this.isolatedQqChild.pid);
          if (this.isolatedWindowHidden) {
            this.logs.push("info", "win-isolated", "登录成功，已自动将隔离 QQ 窗口最小化至后台。");
          }
        }
        if (!this.oneBotConnectedForRun) {
          this.oneBotConnectedForRun = true;
          try {
            const localToken = await this.readNeroNetLocalToken(mode);
            await this.onReadyForOneBot?.(`ws://127.0.0.1:${wsPort}`, this.botUin, localToken);
          } catch (err) {
            this.logs.push(
              "warn",
              "onebot",
              `自动衔接 OneBot WS 失败：${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      } else if (probe.waitingForLogin) {
        this.phase = "waiting_login";
        this.statusMessage = "等待扫码登录机器人 QQ…";
      } else if (probe.reachable) {
        this.phase = "starting";
        this.statusMessage = probe.reason ? `初始化中：${probe.reason}` : `状态：${probe.state}`;
      }

      // Automatically sync virtual screen / isolated QR window while waiting for login so the
      // login画面 appears smoothly after startup without requiring manual refresh clicks.
      if (
        !probe.ready &&
        (mode === "wsl-linux" || mode === "win-isolated") &&
        (this.phase === "waiting_login" || this.phase === "starting") &&
        !this.autoQrCaptureInFlight
      ) {
        const now = Date.now();
        const intervalMs = this.qr.imageDataUrl ? 8_000 : 3_500;
        if (now - this.lastAutoQrCaptureAt >= intervalMs) {
          this.lastAutoQrCaptureAt = now;
          this.autoQrCaptureInFlight = true;
          void this.refreshQrCapture()
            .catch(() => undefined)
            .finally(() => {
              this.autoQrCaptureInFlight = false;
            });
        }
      }
    };

    void poll();
    this.pollTimer = setInterval(() => {
      void poll();
    }, 3000);
    if (typeof this.pollTimer.unref === "function") {
      this.pollTimer.unref();
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private terminateChild(child: ChildProcess, label: string): void {
    try {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    } catch (err) {
      this.logs.push(
        "warn",
        label,
        `终止子进程时出现告警：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private loadPersistedSettings(): QqModeRuntimeSettings {
    try {
      if (!existsSync(this.settingsFilePath)) {
        return { ...DEFAULT_QQ_MODE_SETTINGS };
      }
      const parsed: unknown = JSON.parse(readFileSync(this.settingsFilePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        backupCorruptConfigFileSync(this.settingsFilePath);
        return { ...DEFAULT_QQ_MODE_SETTINGS };
      }
      const raw = parsed as Record<string, unknown>;
      const validPort = (v: unknown, fallback: number): number =>
        typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535 ? v : fallback;
      const validNullablePid = (v: unknown, fallback: number | null): number | null =>
        v === null
          ? null
          : typeof v === "number" && Number.isInteger(v) && v > 0
            ? v
            : fallback;
      return {
        activeMode:
          raw["activeMode"] === "win-local" ||
          raw["activeMode"] === "win-isolated" ||
          raw["activeMode"] === "wsl-linux"
            ? raw["activeMode"]
            : DEFAULT_QQ_MODE_SETTINGS.activeMode,
        winLocalBotPid: validNullablePid(
          raw["winLocalBotPid"],
          DEFAULT_QQ_MODE_SETTINGS.winLocalBotPid
        ),
        winLocalAdminPid: validNullablePid(
          raw["winLocalAdminPid"],
          DEFAULT_QQ_MODE_SETTINGS.winLocalAdminPid
        ),
        winLocalStatusPort: validPort(
          raw["winLocalStatusPort"],
          DEFAULT_QQ_MODE_SETTINGS.winLocalStatusPort
        ),
        winLocalWsPort: validPort(
          raw["winLocalWsPort"],
          DEFAULT_QQ_MODE_SETTINGS.winLocalWsPort
        ),
        winIsolatedQqPath:
          typeof raw["winIsolatedQqPath"] === "string"
            ? raw["winIsolatedQqPath"]
            : DEFAULT_QQ_MODE_SETTINGS.winIsolatedQqPath,
        winIsolatedStatusPort: validPort(
          raw["winIsolatedStatusPort"],
          DEFAULT_QQ_MODE_SETTINGS.winIsolatedStatusPort
        ),
        winIsolatedWsPort: validPort(
          raw["winIsolatedWsPort"],
          DEFAULT_QQ_MODE_SETTINGS.winIsolatedWsPort
        ),
        winIsolatedHttpPort: validPort(
          raw["winIsolatedHttpPort"],
          DEFAULT_QQ_MODE_SETTINGS.winIsolatedHttpPort
        ),
        winIsolatedWebUiPort: validPort(
          raw["winIsolatedWebUiPort"],
          DEFAULT_QQ_MODE_SETTINGS.winIsolatedWebUiPort
        ),
        winIsolatedAutoHideOnReady:
          typeof raw["winIsolatedAutoHideOnReady"] === "boolean"
            ? raw["winIsolatedAutoHideOnReady"]
            : DEFAULT_QQ_MODE_SETTINGS.winIsolatedAutoHideOnReady,
        wslDistro:
          typeof raw["wslDistro"] === "string"
            ? raw["wslDistro"]
            : DEFAULT_QQ_MODE_SETTINGS.wslDistro,
        wslDisplay:
          typeof raw["wslDisplay"] === "string"
            ? raw["wslDisplay"]
            : DEFAULT_QQ_MODE_SETTINGS.wslDisplay,
        wslStatusPort: validPort(
          raw["wslStatusPort"],
          DEFAULT_QQ_MODE_SETTINGS.wslStatusPort
        ),
        wslWsPort: validPort(
          raw["wslWsPort"],
          DEFAULT_QQ_MODE_SETTINGS.wslWsPort
        ),
        wslHttpPort: validPort(
          raw["wslHttpPort"],
          DEFAULT_QQ_MODE_SETTINGS.wslHttpPort
        ),
        licenseAccepted:
          typeof raw["licenseAccepted"] === "boolean"
            ? raw["licenseAccepted"]
            : DEFAULT_QQ_MODE_SETTINGS.licenseAccepted,
        licenseAcceptedAt:
          raw["licenseAcceptedAt"] === null ||
          (typeof raw["licenseAcceptedAt"] === "number" &&
            Number.isFinite(raw["licenseAcceptedAt"]))
            ? raw["licenseAcceptedAt"]
            : DEFAULT_QQ_MODE_SETTINGS.licenseAcceptedAt,
        licenseAcceptedVersion:
          raw["licenseAcceptedVersion"] === null ||
          typeof raw["licenseAcceptedVersion"] === "string"
            ? raw["licenseAcceptedVersion"]
            : DEFAULT_QQ_MODE_SETTINGS.licenseAcceptedVersion
      };
    } catch {
      backupCorruptConfigFileSync(this.settingsFilePath);
      return { ...DEFAULT_QQ_MODE_SETTINGS };
    }
  }

  private persistSettings(): void {
    try {
      writeFileAtomicSync(
        this.settingsFilePath,
        `${JSON.stringify(this.settings, null, 2)}\n`
      );
    } catch (err) {
      this.logs.push(
        "warn",
        "settings",
        `写入模式配置失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error("QqRuntimeController has been disposed.");
    }
  }
}
