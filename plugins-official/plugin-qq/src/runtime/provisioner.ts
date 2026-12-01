import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync
} from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { isAbsolute, join, relative, resolve } from "node:path";
import { inspectWslDistroDependencies } from "./environment.js";
import type { QqLogRingBuffer } from "./logRingBuffer.js";
import {
  downloadFileAccelerated,
  formatMegabytes,
  formatTransferSpeed,
  type NeroNetRuntimeManager
} from "./neronetManager.js";
import type { NeroNetInstallProgress, WslDependencyReport } from "./types.js";
import {
  buildWslWorkdirGuardLines,
  execWslBashScript,
  shellQuotePosix,
  validateWslDistroName
} from "./wslExec.js";
import { PLUGIN_QQ_USER_AGENT } from "../version.js";

/**
 * Lightweight, durable upstream metadata endpoints bundled inside @prismux/plugin-qq.
 * Large binaries (Windows NTQQ, Linux QQ .deb, NeroNet archives) are always fetched on-demand
 * from official upstream sources rather than bloated into the plugin package.
 */
export const QQ_UPSTREAM_SOURCES = {
  windowsRainbowConfigUrl:
    "https://cdn-go.cn/qq-web/im.qq.com_new/latest/rainbow/windowsDownloadUrl.js",
  linuxRainbowConfigUrl:
    "https://cdn-go.cn/qq-web/im.qq.com_new/latest/rainbow/linuxQQDownload.js",
  officialDownloadPageUrl: "https://im.qq.com/pcqq/index.shtml",
  officialLinuxDownloadPageUrl: "https://im.qq.com/linuxqq/index.shtml"
} as const;

export interface OfficialQqDownloadInfo {
  readonly platform: "windows-x64" | "linux-x64-deb";
  readonly version: string | null;
  readonly downloadUrl: string;
  readonly fallbackPageUrl: string;
}

async function fetchSmallText(url: string, timeoutMs = 15_000, maxRedirects = 6): Promise<string> {
  return new Promise<string>((resolveText, rejectText) => {
    const go = (current: string, left: number) => {
      const parsed = new URL(current);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.get(
        parsed,
        { headers: { "user-agent": PLUGIN_QQ_USER_AGENT }, timeout: timeoutMs },
        (res) => {
          const code = res.statusCode ?? 0;
          if (code >= 300 && code < 400 && res.headers.location) {
            res.resume();
            if (left <= 0) {
              rejectText(new Error("Too many redirects."));
              return;
            }
            go(new URL(res.headers.location, current).toString(), left - 1);
            return;
          }
          if (code !== 200) {
            res.resume();
            rejectText(new Error(`HTTP ${code} fetching ${current}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolveText(Buffer.concat(chunks).toString("utf8")));
          res.on("error", rejectText);
        }
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out fetching ${current}`)));
      req.on("error", rejectText);
    };
    go(url, maxRedirects);
  });
}

export function extractExecErrorDetail(err: unknown): string {
  if (err && typeof err === "object") {
    const record = err as { stderr?: unknown; stdout?: unknown; message?: unknown; code?: unknown };
    const stderrText = typeof record.stderr === "string" ? record.stderr.trim() : "";
    if (stderrText.length > 0) {
      return stderrText.replace(/^(?:WSL 依赖部署失败[：:]\s*)+/u, "").trim() || stderrText;
    }
    const stdoutText = typeof record.stdout === "string" ? record.stdout.trim() : "";
    if (stdoutText.length > 0) {
      return stdoutText.replace(/^(?:WSL 依赖部署失败[：:]\s*)+/u, "").trim() || stdoutText;
    }
    const msgText = typeof record.message === "string" ? record.message.trim() : "";
    if (msgText.length > 0) {
      return msgText.replace(/^(?:WSL 依赖部署失败[：:]\s*)+/u, "").trim() || msgText;
    }
    if (record.code !== undefined && record.code !== null) {
      return `退出码 ${String(record.code)}`;
    }
  }
  const fallback = String(err ?? "").trim();
  return fallback.replace(/^(?:WSL 依赖部署失败[：:]\s*)+/u, "").trim() || "未知错误";
}

export function parseRainbowConfigJson(jsText: string): Record<string, unknown> | null {
  const start = jsText.indexOf("{");
  const end = jsText.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(jsText.slice(start, end + 1)) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function resolveOfficialWindowsQqDownload(): Promise<OfficialQqDownloadInfo> {
  try {
    const text = await fetchSmallText(QQ_UPSTREAM_SOURCES.windowsRainbowConfigUrl);
    const json = parseRainbowConfigJson(text);
    const urlCandidate =
      (typeof json?.["ntDownloadX64Url"] === "string" && json["ntDownloadX64Url"]) ||
      (typeof json?.["ntDownloadUrl"] === "string" && json["ntDownloadUrl"]) ||
      (typeof json?.["downloadUrl"] === "string" && json["downloadUrl"]);
    const version =
      typeof json?.["ntVersion"] === "string"
        ? json["ntVersion"]
        : typeof json?.["version"] === "string"
          ? json["version"]
          : null;
    if (urlCandidate && /^https:\/\//i.test(urlCandidate)) {
      return {
        platform: "windows-x64",
        version,
        downloadUrl: urlCandidate,
        fallbackPageUrl: QQ_UPSTREAM_SOURCES.officialDownloadPageUrl
      };
    }
  } catch {
    // Fall back to official download page if rainbow metadata cannot be parsed
  }
  return {
    platform: "windows-x64",
    version: null,
    downloadUrl: QQ_UPSTREAM_SOURCES.officialDownloadPageUrl,
    fallbackPageUrl: QQ_UPSTREAM_SOURCES.officialDownloadPageUrl
  };
}

export async function resolveOfficialLinuxQqDebDownload(): Promise<OfficialQqDownloadInfo> {
  try {
    const text = await fetchSmallText(QQ_UPSTREAM_SOURCES.linuxRainbowConfigUrl);
    const json = parseRainbowConfigJson(text);
    const x64 = json?.["x64DownloadUrl"];
    const debUrl =
      typeof x64 === "object" && x64 !== null && typeof (x64 as Record<string, unknown>)["deb"] === "string"
        ? String((x64 as Record<string, unknown>)["deb"])
        : null;
    const version = typeof json?.["version"] === "string" ? json["version"] : null;
    if (debUrl && /^https:\/\//i.test(debUrl)) {
      return {
        platform: "linux-x64-deb",
        version,
        downloadUrl: debUrl,
        fallbackPageUrl: QQ_UPSTREAM_SOURCES.officialLinuxDownloadPageUrl
      };
    }
  } catch {
    // Fallback below
  }
  return {
    platform: "linux-x64-deb",
    version: null,
    downloadUrl: QQ_UPSTREAM_SOURCES.officialLinuxDownloadPageUrl,
    fallbackPageUrl: QQ_UPSTREAM_SOURCES.officialLinuxDownloadPageUrl
  };
}

const WIN_QQ_INSTALLER_NAME_RE = /^QQNT-Setup-[0-9A-Za-z._-]*\.exe(?:\.part)?$/i;

function isPathStrictlyInside(targetPath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isNonSymlinkDirectory(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function removeDirIfEmpty(dirPath: string, boundaryDir: string): void {
  if (!isPathStrictlyInside(dirPath, boundaryDir) || !isNonSymlinkDirectory(dirPath)) {
    return;
  }
  try {
    // rmdirSync is kernel-atomic and refuses non-empty directories, eliminating TOCTOU deletion risk.
    rmdirSync(dirPath);
  } catch {
    // Non-empty or already removed
  }
}

export function pruneStaleWindowsInstallers(runtimeDataDir: string): void {
  const safeRoot = resolve(runtimeDataDir);
  if (!isNonSymlinkDirectory(safeRoot)) return;
  const candidateDirs = [resolve(safeRoot, "tmp", "installers"), resolve(safeRoot, "downloads")];
  for (const dir of candidateDirs) {
    if (!isPathStrictlyInside(dir, safeRoot) || !isNonSymlinkDirectory(dir)) continue;
    try {
      for (const name of readdirSync(dir)) {
        if (!WIN_QQ_INSTALLER_NAME_RE.test(name)) {
          continue;
        }
        const full = resolve(dir, name);
        if (isPathStrictlyInside(full, dir) && isRegularNonSymlinkFile(full)) {
          rmSync(full, { force: true });
        }
      }
      removeDirIfEmpty(dir, safeRoot);
    } catch {
      // Best-effort cleanup
    }
  }
  removeDirIfEmpty(resolve(safeRoot, "tmp"), safeRoot);
}

export async function downloadAndLaunchWindowsQqInstaller(options: {
  runtimeDataDir: string;
  logs: QqLogRingBuffer;
  launchInstaller?: boolean;
  onProgress?: (percent: number, message: string) => void;
  onInstallerExited?: () => void;
}): Promise<{
  ok: boolean;
  installerPath: string | null;
  downloadUrl: string;
  version: string | null;
  launched: boolean;
  message: string;
}> {
  const info = await resolveOfficialWindowsQqDownload();
  if (!info.downloadUrl.toLowerCase().endsWith(".exe")) {
    return {
      ok: true,
      installerPath: null,
      downloadUrl: info.fallbackPageUrl,
      version: info.version,
      launched: false,
      message: `请从官方页面下载安装 Windows NTQQ：${info.fallbackPageUrl}`
    };
  }

  // Sweep any leftover installers or partial files before downloading a fresh copy.
  pruneStaleWindowsInstallers(options.runtimeDataDir);

  const tmpRoot = resolve(options.runtimeDataDir, "tmp");
  const installersDir = resolve(tmpRoot, "installers");
  mkdirSync(installersDir, { recursive: true });
  const fileName = info.version ? `QQNT-Setup-${info.version}-x64.exe` : "QQNT-Setup-x64.exe";
  const destPath = join(installersDir, fileName);
  const tmpPath = `${destPath}.part`;

  options.logs.push("info", "provision", `开始多线程下载官方 Windows NTQQ 安装包：${info.downloadUrl}`);
  try {
    await downloadFileAccelerated(info.downloadUrl, tmpPath, {
      onProgress: ({ downloadedBytes, totalBytes, speedBytesPerSec }) => {
        const pct =
          totalBytes > 0
            ? Math.min(95, Math.max(5, Math.round((downloadedBytes / totalBytes) * 95)))
            : 40;
        const speedStr = formatTransferSpeed(speedBytesPerSec);
        const sizeStr =
          totalBytes > 0
            ? `${formatMegabytes(downloadedBytes)} / ${formatMegabytes(totalBytes)}`
            : formatMegabytes(downloadedBytes);
        options.onProgress?.(
          pct,
          `正在下载官方 Windows QQ（${sizeStr}${speedStr ? ` · ${speedStr}` : ""}）…`
        );
      }
    });
    if (existsSync(destPath)) rmSync(destPath, { force: true });
    renameSync(tmpPath, destPath);
    const sizeMb = (statSync(destPath).size / 1024 / 1024).toFixed(1);
    options.logs.push("info", "provision", `官方 Windows NTQQ 下载完成 (${sizeMb} MB): ${destPath}`);

    let launched = false;
    if (options.launchInstaller !== false && process.platform === "win32") {
      const child = spawn(destPath, [], { detached: true, stdio: "ignore" });
      const cleanupInstallerArtifact = () => {
        try {
          if (
            isPathStrictlyInside(destPath, installersDir) &&
            isRegularNonSymlinkFile(destPath)
          ) {
            rmSync(destPath, { force: true });
          }
          removeDirIfEmpty(installersDir, options.runtimeDataDir);
          removeDirIfEmpty(tmpRoot, options.runtimeDataDir);
          options.logs.push("info", "provision", "已自动清理临时 Windows QQ 安装程序文件。");
        } catch {
          // Installer may still hold a brief handle; next run will sweep it.
        }
        options.onInstallerExited?.();
      };
      child.once("exit", () => {
        // Delay briefly so Windows releases the installer executable lock before unlinking.
        const timer = setTimeout(cleanupInstallerArtifact, 1_500);
        timer.unref();
      });
      child.unref();
      launched = true;
      options.logs.push(
        "info",
        "provision",
        "已自动唤起官方 Windows QQ 安装向导，安装完成后将自动清理临时安装包。"
      );
    }

    return {
      ok: true,
      installerPath: destPath,
      downloadUrl: info.downloadUrl,
      version: info.version,
      launched,
      message: launched
        ? `已下载官方 Windows QQ (${sizeMb} MB) 并启动安装程序，完成后会自动清理临时安装包。`
        : `已下载官方 Windows QQ 安装包至 ${destPath}`
    };
  } catch (err) {
    if (isPathStrictlyInside(tmpPath, installersDir) && isRegularNonSymlinkFile(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
    removeDirIfEmpty(installersDir, options.runtimeDataDir);
    removeDirIfEmpty(tmpRoot, options.runtimeDataDir);
    throw err;
  }
}

export function buildWslProvisionScript(options: {
  wslNeroNetTarballPath: string | null;
  linuxQqDebUrl: string | null;
  wslLinuxQqDebPath?: string | null;
  installXvfb: boolean;
  installLinuxQq: boolean;
  installNeroNet: boolean;
}): string {
  const lines: string[] = [
    ...buildWslWorkdirGuardLines(),
    "mkdir -p \"${WORKDIR:?}/neronet\" \"${WORKDIR:?}/data\" \"${WORKDIR:?}/logs\" \"${WORKDIR:?}/downloads\""
  ];

  // Always stage user-space NeroNet runtime FIRST so even if system apt/dpkg
  // requires manual sudo later, NeroNet is already extracted and ready.
  if (options.installNeroNet && options.wslNeroNetTarballPath) {
    const quotedTar = shellQuotePosix(options.wslNeroNetTarballPath);
    lines.push(
      "echo '[prismux] Extracting verified NeroNet Linux runtime...'",
      "if [ -L \"${WORKDIR:?}/neronet.staging\" ] || [ -L \"${WORKDIR:?}/neronet\" ]; then",
      "  echo '[prismux] Refusing symlink inside WORKDIR.' >&2",
      "  exit 34",
      "fi",
      "rm -rf \"${WORKDIR:?}/neronet.staging\" && mkdir -p \"${WORKDIR:?}/neronet.staging\"",
      `tar -xzf ${quotedTar} -C "\${WORKDIR:?}/neronet.staging"`,
      "SUB=$(find \"${WORKDIR:?}/neronet.staging\" -mindepth 1 -maxdepth 4 -name 'index.mjs' -path '*/app/index.mjs' | head -n 1)",
      "if [ -z \"$SUB\" ]; then",
      "  echo '[prismux] NeroNet tarball did not contain expected app/index.mjs entry.' >&2",
      "  rm -rf \"${WORKDIR:?}/neronet.staging\"",
      "  exit 35",
      "fi",
      "SRC_ROOT=$(dirname \"$(dirname \"$SUB\")\")",
      "rm -rf \"${WORKDIR:?}/neronet\" && mv \"$SRC_ROOT\" \"${WORKDIR:?}/neronet\"",
      "rm -rf \"${WORKDIR:?}/neronet.staging\"",
      "if [ ! -f \"${WORKDIR:?}/neronet/app/index.mjs\" ]; then",
      "  echo '[prismux] NeroNet app/index.mjs missing after extraction.' >&2",
      "  exit 35",
      "fi",
      "chmod +x \"${WORKDIR:?}/neronet/start.sh\" \"${WORKDIR:?}/neronet/stop.sh\" 2>/dev/null || true",
      "echo '[prismux] NeroNet Linux runtime verified at ~/.prismux-qq-wsl/neronet.'"
    );
  }

  if (options.installXvfb) {
    lines.push(
      "echo '[prismux] Checking xvfb & capture tool (imagemagick/scrot)...'",
      "HAS_CAP_CMD=0",
      "if command -v import >/dev/null 2>&1 || command -v xwd >/dev/null 2>&1 || command -v scrot >/dev/null 2>&1; then HAS_CAP_CMD=1; fi",
      "if ! command -v Xvfb >/dev/null 2>&1 || [ \"$HAS_CAP_CMD\" -eq 0 ]; then",
      "  if command -v apt-get >/dev/null 2>&1; then",
      "    APT_OPTS='-o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20'",
      "    if [ \"$(id -u)\" -eq 0 ]; then",
      "      apt-get update -y $APT_OPTS && (DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $APT_OPTS xvfb imagemagick curl ca-certificates || DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $APT_OPTS xvfb scrot curl ca-certificates) && apt-get clean",
      "    elif sudo -n true 2>/dev/null; then",
      "      sudo apt-get update -y $APT_OPTS && (sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $APT_OPTS xvfb imagemagick curl ca-certificates || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $APT_OPTS xvfb scrot curl ca-certificates) && sudo apt-get clean",
      "    else",
      "      echo 'NEED_SUDO_FOR_APT: 请在 WSL 终端执行 sudo apt-get update && sudo apt-get install -y --no-install-recommends xvfb imagemagick' >&2",
      "      exit 21",
      "    fi",
      "  fi",
      "fi"
    );
  }

  const hasLocalDeb = Boolean(options.wslLinuxQqDebPath && options.wslLinuxQqDebPath.trim().length > 0);
  const hasRemoteDeb = Boolean(options.linuxQqDebUrl && options.linuxQqDebUrl.endsWith(".deb"));
  if (options.installLinuxQq && (hasLocalDeb || hasRemoteDeb)) {
    lines.push(
      "echo '[prismux] Installing official Linux QQ (.deb)...'",
      "if [ ! -x /opt/QQ/qq ] && ! command -v qq >/dev/null 2>&1; then",
      "  APT_OPTS='-o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20'"
    );
    if (hasLocalDeb) {
      const quotedLocalDeb = shellQuotePosix(options.wslLinuxQqDebPath!.trim());
      lines.push(
        `  DEB_TARGET=${quotedLocalDeb}`,
        "  if [ ! -f \"$DEB_TARGET\" ]; then",
        "    echo '[prismux] Pre-downloaded Linux QQ .deb not found inside WSL mount.' >&2",
        "    exit 36",
        "  fi"
      );
    } else {
      const quotedUrl = shellQuotePosix(options.linuxQqDebUrl!);
      lines.push(
        "  DEB_TARGET=\"${WORKDIR:?}/downloads/linuxqq.deb\"",
        "  if [ \"$(id -u)\" -eq 0 ]; then DEB_TARGET=\"/tmp/prismux-linuxqq.deb\"; fi",
        `  curl -fL --retry 2 --connect-timeout 20 ${quotedUrl} -o "$DEB_TARGET"`
      );
    }
    const cleanupDebLine = hasLocalDeb ? "apt-get clean" : "rm -f \"$DEB_TARGET\" && apt-get clean";
    const sudoCleanupDebLine = hasLocalDeb
      ? "sudo apt-get clean"
      : "rm -f \"$DEB_TARGET\" && sudo apt-get clean";
    lines.push(
      "  if [ \"$(id -u)\" -eq 0 ]; then",
      "    dpkg -i \"$DEB_TARGET\" || (apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -f -y --no-install-recommends $APT_OPTS)",
      `    ${cleanupDebLine}`,
      "  elif sudo -n true 2>/dev/null; then",
      "    sudo dpkg -i \"$DEB_TARGET\" || (sudo apt-get update -y && sudo DEBIAN_FRONTEND=noninteractive apt-get install -f -y --no-install-recommends $APT_OPTS)",
      `    ${sudoCleanupDebLine}`,
      "  else",
      "    echo 'NEED_SUDO_FOR_QQ: Linux QQ .deb 已就绪，请在 WSL 终端执行 sudo apt install -y \"'\"$DEB_TARGET\"'\"' >&2",
      "    exit 22",
      "  fi",
      "fi"
    );
  }

  lines.push("rmdir \"${WORKDIR:?}/downloads\" 2>/dev/null || true");
  lines.push("echo '[prismux] WSL QQBOT provisioning finished.'");
  return lines.join("\n");
}

export async function provisionWslDependencies(options: {
  distro: string;
  runtimeDataDir?: string;
  neronet: NeroNetRuntimeManager;
  logs: QqLogRingBuffer;
  hasNode24InWsl: boolean;
  hasXvfb: boolean;
  hasCaptureTool?: boolean;
  hasLinuxQq: boolean;
  hasNeroNet: boolean;
  toWslPath: (winPath: string) => string | null;
  onProgress?: (
    percent: number,
    message: string,
    phase?: NeroNetInstallProgress["phase"]
  ) => void;
}): Promise<{
  ok: boolean;
  message: string;
  manualHint?: string;
  wslReport?: WslDependencyReport;
}> {
  if (process.platform !== "win32") {
    throw new Error("WSL2 一键部署仅适用于 Windows 宿主机。");
  }
  const distro = validateWslDistroName(options.distro);

  // 1. Ensure verified NeroNet Linux tarball is cached on Windows (pick -with-node if WSL lacks Node 24)
  let wslTarballPath: string | null = null;
  let windowsTarballArchivePath: string | null = null;
  if (!options.hasNeroNet) {
    const platformKey = options.hasNode24InWsl ? "linux-x64" : "linux-x64-with-node";
    options.logs.push("info", "wsl-provision", `正在加速下载并 SHA-256 校验 NeroNet (${platformKey})…`);
    const installed = await options.neronet.installPlatformRuntime(platformKey, {
      skipExtract: true,
      keepActiveOnFinish: true,
      progressScale: { minPercent: 5, maxPercent: 42 }
    });
    windowsTarballArchivePath = installed.archivePath;
    wslTarballPath = options.toWslPath(installed.archivePath);
  }

  const runWslBash = async (script: string, user?: string, timeoutMs = 480_000) => {
    const { stdout, stderr } = await execWslBashScript({
      distro,
      ...(user ? { user } : {}),
      script,
      timeoutMs,
      maxBufferBytes: 10 * 1024 * 1024,
      onOutputLine: (line, stream) => {
        options.logs.push(stream === "stderr" ? "warn" : "info", "wsl-provision", line);
        if (line.includes("[prismux]")) {
          options.onProgress?.(
            line.includes("Installing official Linux QQ")
              ? 82
              : line.includes("Checking xvfb")
                ? 76
                : 88,
            line.replace(/^\[prismux\]\s*/, ""),
            "extracting"
          );
        }
      }
    });
    return { stdout, stderr };
  };

  // Phase A: Extract user-space NeroNet as the default WSL user so $HOME/.prismux-qq-wsl stays user-owned.
  if (!options.hasNeroNet && wslTarballPath) {
    options.onProgress?.(46, `正在解压并校验 NeroNet 至 WSL (${distro})…`, "extracting");
    const userScript = buildWslProvisionScript({
      wslNeroNetTarballPath: wslTarballPath,
      linuxQqDebUrl: null,
      installXvfb: false,
      installLinuxQq: false,
      installNeroNet: true
    });
    await runWslBash(userScript, undefined, 180_000);
    if (windowsTarballArchivePath) {
      options.neronet.cleanupConsumedArchive(windowsTarballArchivePath);
      options.logs.push("info", "wsl-provision", "已验证 NeroNet 解压成功并自动清理临时压缩包。");
    }
  }

  // 2. Resolve & pre-download official Linux QQ .deb on Windows host with multi-connection Range acceleration
  let linuxQqDebUrl: string | null = null;
  let localDebPath: string | null = null;
  let wslLinuxQqDebPath: string | null = null;
  const wslDepsTmpDir = options.runtimeDataDir
    ? resolve(options.runtimeDataDir, "tmp", "wsl-deps")
    : resolve(options.neronet.getRuntimeRoot(), "downloads");

  try {
    if (!options.hasLinuxQq) {
      options.onProgress?.(50, "正在解析官方 Linux QQ (.deb) 下载地址…", "downloading");
      const debInfo = await resolveOfficialLinuxQqDebDownload();
      linuxQqDebUrl = debInfo.downloadUrl.endsWith(".deb") ? debInfo.downloadUrl : null;
      if (linuxQqDebUrl) {
        options.logs.push("info", "wsl-provision", `已解析最新官方 Linux QQ (.deb): ${linuxQqDebUrl}`);
        try {
          mkdirSync(wslDepsTmpDir, { recursive: true });
          const targetDeb = resolve(wslDepsTmpDir, "linuxqq-x64.deb");
          const partDeb = `${targetDeb}.part`;
          rmSync(partDeb, { force: true });
          options.logs.push("info", "wsl-provision", "开始在 Windows 侧多线程预下载官方 Linux QQ (.deb)…");
          await downloadFileAccelerated(linuxQqDebUrl, partDeb, {
            onProgress: ({ downloadedBytes, totalBytes, speedBytesPerSec }) => {
              const frac = totalBytes > 0 ? Math.min(1, downloadedBytes / totalBytes) : 0.4;
              const pct = Math.round(52 + frac * 22);
              const speedStr = formatTransferSpeed(speedBytesPerSec);
              const sizeStr =
                totalBytes > 0
                  ? `${formatMegabytes(downloadedBytes)} / ${formatMegabytes(totalBytes)}`
                  : formatMegabytes(downloadedBytes);
              options.onProgress?.(
                pct,
                `正在加速下载官方 Linux QQ（${sizeStr}${speedStr ? ` · ${speedStr}` : ""}）…`,
                "downloading"
              );
            }
          });
          if (existsSync(targetDeb)) rmSync(targetDeb, { force: true });
          renameSync(partDeb, targetDeb);
          localDebPath = targetDeb;
          wslLinuxQqDebPath = options.toWslPath(targetDeb);
          options.logs.push(
            "info",
            "wsl-provision",
            `Linux QQ (.deb) 预下载完成 (${formatMegabytes(statSync(targetDeb).size)})，将直接挂入 WSL 安装。`
          );
        } catch (dlErr) {
          options.logs.push(
            "warn",
            "wsl-provision",
            `Windows 侧预下载 Linux QQ 失败，回退至 WSL 内 curl 下载：${extractExecErrorDetail(dlErr)}`
          );
          localDebPath = null;
          wslLinuxQqDebPath = null;
        }
      }
    }

    // Phase B: Install system packages (xvfb, imagemagick/scrot, Linux QQ .deb).
    // Prefer `wsl.exe -d <distro> -u root` so standard Ubuntu WSL2 installs finish
    // cleanly in one click without blocking on interactive sudo password prompts.
    const needXvfbOrCapture = !options.hasXvfb || options.hasCaptureTool === false;
    if (needXvfbOrCapture || !options.hasLinuxQq) {
      options.onProgress?.(
        76,
        `正在 WSL (${distro}) 内安装 Xvfb / 截图组件${!options.hasLinuxQq ? "与官方 Linux QQ" : ""}…`,
        "extracting"
      );
      const sysScript = buildWslProvisionScript({
        wslNeroNetTarballPath: null,
        linuxQqDebUrl,
        wslLinuxQqDebPath,
        installXvfb: needXvfbOrCapture,
        installLinuxQq: !options.hasLinuxQq,
        installNeroNet: false
      });
      try {
        await runWslBash(sysScript, "root", 480_000);
      } catch (rootErr) {
        const rootMsg = extractExecErrorDetail(rootErr);
        options.logs.push(
          "warn",
          "wsl-provision",
          `WSL root 直装失败，尝试普通用户 sudo 回退：${rootMsg}`
        );
        try {
          await runWslBash(sysScript, undefined, 480_000);
        } catch (err) {
          const combined = extractExecErrorDetail(err);
          options.logs.push("warn", "wsl-provision", combined);
          if (combined.includes("NEED_SUDO_FOR_APT") || combined.includes("NEED_SUDO_FOR_QQ")) {
            const debCmd = linuxQqDebUrl
              ? ` && curl -fL ${shellQuotePosix(linuxQqDebUrl)} -o /tmp/prismux-linuxqq.deb && (dpkg -i /tmp/prismux-linuxqq.deb || apt-get install -f -y --no-install-recommends) && rm -f /tmp/prismux-linuxqq.deb`
              : "";
            const cmdHint = `wsl -d ${distro} -u root --exec bash -lc "apt-get update && apt-get install -y --no-install-recommends xvfb imagemagick curl ca-certificates${debCmd}"`;
            const postReport = await inspectWslDistroDependencies(distro);
            return {
              ok: false,
              message:
                "NeroNet 已部署完成；安装系统级软件包需要 WSL root/sudo 权限，请复制下方命令在终端执行一次即可。",
              manualHint: cmdHint,
              wslReport: postReport
            };
          }
          throw new Error(combined);
        }
      }
    }
  } finally {
    if (localDebPath && existsSync(localDebPath)) {
      rmSync(localDebPath, { force: true });
      rmSync(`${localDebPath}.part`, { force: true });
      if (options.runtimeDataDir) {
        removeDirIfEmpty(wslDepsTmpDir, options.runtimeDataDir);
        removeDirIfEmpty(resolve(options.runtimeDataDir, "tmp"), options.runtimeDataDir);
      }
    }
  }

  // Phase C: Re-inspect WSL right away to guarantee all components truly exist on disk.
  options.onProgress?.(96, `正在复核 WSL (${distro}) 依赖就绪状态…`, "verifying");
  const verified = await inspectWslDistroDependencies(distro);
  const missing: string[] = [];
  if (!verified.hasNeroNet) missing.push("NeroNet Linux 运行时");
  if (!verified.hasXvfb || !verified.hasCaptureTool) missing.push("Xvfb 虚拟屏幕 / 截图组件");
  if (!verified.hasLinuxQq) missing.push("官方 Linux QQ");

  if (missing.length > 0) {
    return {
      ok: false,
      message: `WSL (${distro}) 部署流程已结束，但复核仍缺少：${missing.join("、")}。请查看下方运行日志并重试。`,
      wslReport: verified
    };
  }

  return {
    ok: true,
    message: `WSL (${distro}) 全部依赖已补齐并复核通过，可直接启动 WSL2 实例！`,
    wslReport: verified
  };
}
