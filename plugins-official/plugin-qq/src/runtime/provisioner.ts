import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { QqLogRingBuffer } from "./logRingBuffer.js";
import type { NeroNetRuntimeManager } from "./neronetManager.js";

const execFileAsync = promisify(execFile);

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
        { headers: { "user-agent": "Prismux-Plugin-QQ/0.2.7" }, timeout: timeoutMs },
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

async function streamDownloadFile(
  url: string,
  destPath: string,
  onProgress?: (downloaded: number, total: number) => void,
  maxRedirects = 8
): Promise<void> {
  await new Promise<void>((resolveDone, rejectDone) => {
    const go = (current: string, left: number) => {
      const parsed = new URL(current);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.get(
        parsed,
        { headers: { "user-agent": "Prismux-Plugin-QQ/0.2.7" }, timeout: 45_000 },
        (res) => {
          const code = res.statusCode ?? 0;
          if (code >= 300 && code < 400 && res.headers.location) {
            res.resume();
            if (left <= 0) {
              rejectDone(new Error("Too many redirects."));
              return;
            }
            go(new URL(res.headers.location, current).toString(), left - 1);
            return;
          }
          if (code !== 200) {
            res.resume();
            rejectDone(new Error(`HTTP ${code} downloading ${current}`));
            return;
          }
          const total = Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
          let downloaded = 0;
          const out = createWriteStream(destPath);
          res.on("data", (chunk: Buffer) => {
            downloaded += chunk.byteLength;
            onProgress?.(downloaded, total);
          });
          res.pipe(out);
          out.on("finish", () => {
            out.close();
            resolveDone();
          });
          out.on("error", (err) => {
            res.destroy();
            rejectDone(err);
          });
          res.on("error", (err) => {
            out.destroy();
            rejectDone(err);
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out downloading ${current}`)));
      req.on("error", rejectDone);
    };
    go(url, maxRedirects);
  });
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

export async function downloadAndLaunchWindowsQqInstaller(options: {
  runtimeDataDir: string;
  logs: QqLogRingBuffer;
  launchInstaller?: boolean;
  onProgress?: (percent: number, message: string) => void;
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

  const downloadsDir = resolve(options.runtimeDataDir, "downloads");
  mkdirSync(downloadsDir, { recursive: true });
  const fileName = info.version ? `QQNT-Setup-${info.version}-x64.exe` : "QQNT-Setup-x64.exe";
  const destPath = join(downloadsDir, fileName);
  const tmpPath = `${destPath}.part`;

  options.logs.push("info", "provision", `开始下载官方 Windows NTQQ 安装包：${info.downloadUrl}`);
  try {
    await streamDownloadFile(info.downloadUrl, tmpPath, (downloaded, total) => {
      const pct = total > 0 ? Math.min(95, Math.max(5, Math.round((downloaded / total) * 95))) : 40;
      options.onProgress?.(
        pct,
        `正在下载官方 Windows QQ（${(downloaded / 1024 / 1024).toFixed(1)} MB）…`
      );
    });
    if (existsSync(destPath)) rmSync(destPath, { force: true });
    // Rename atomically
    const { renameSync } = await import("node:fs");
    renameSync(tmpPath, destPath);
    const sizeMb = (statSync(destPath).size / 1024 / 1024).toFixed(1);
    options.logs.push("info", "provision", `官方 Windows NTQQ 下载完成 (${sizeMb} MB): ${destPath}`);

    let launched = false;
    if (options.launchInstaller !== false && process.platform === "win32") {
      const child = spawn(destPath, [], { detached: true, stdio: "ignore" });
      child.unref();
      launched = true;
      options.logs.push("info", "provision", "已自动唤起官方 Windows QQ 安装向导，请完成安装后点击「刷新探测」。");
    }

    return {
      ok: true,
      installerPath: destPath,
      downloadUrl: info.downloadUrl,
      version: info.version,
      launched,
      message: launched
        ? `已下载官方 Windows QQ (${sizeMb} MB) 并启动安装程序，安装完成后点击「刷新探测」即可使用。`
        : `已下载官方 Windows QQ 安装包至 ${destPath}`
    };
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function buildWslProvisionScript(options: {
  wslNeroNetTarballPath: string | null;
  linuxQqDebUrl: string | null;
  installXvfb: boolean;
  installLinuxQq: boolean;
  installNeroNet: boolean;
}): string {
  const lines: string[] = [
    "set -e",
    "WORKDIR=\"$HOME/.prismux-qq-wsl\"",
    "mkdir -p \"$WORKDIR/neronet\" \"$WORKDIR/data\" \"$WORKDIR/logs\" \"$WORKDIR/downloads\""
  ];

  if (options.installXvfb) {
    lines.push(
      "echo '[prismux] Checking xvfb & imagemagick...'",
      "if ! command -v Xvfb >/dev/null 2>&1 || ! command -v import >/dev/null 2>&1; then",
      "  if command -v apt-get >/dev/null 2>&1; then",
      "    if [ \"$(id -u)\" -eq 0 ]; then",
      "      apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y xvfb imagemagick curl ca-certificates",
      "    elif sudo -n true 2>/dev/null; then",
      "      sudo apt-get update -y && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y xvfb imagemagick curl ca-certificates",
      "    else",
      "      echo 'NEED_SUDO_FOR_APT: 请在 WSL 终端执行 sudo apt-get update && sudo apt-get install -y xvfb imagemagick' >&2",
      "      exit 21",
      "    fi",
      "  fi",
      "fi"
    );
  }

  if (options.installLinuxQq && options.linuxQqDebUrl && options.linuxQqDebUrl.endsWith(".deb")) {
    const safeUrl = options.linuxQqDebUrl.replace(/'/g, "");
    lines.push(
      "echo '[prismux] Installing official Linux QQ (.deb)...'",
      "if [ ! -x /opt/QQ/qq ] && ! command -v qq >/dev/null 2>&1; then",
      `  curl -fL '${safeUrl}' -o "$WORKDIR/downloads/linuxqq.deb"`,
      "  if [ \"$(id -u)\" -eq 0 ]; then",
      "    dpkg -i \"$WORKDIR/downloads/linuxqq.deb\" || apt-get install -f -y",
      "  elif sudo -n true 2>/dev/null; then",
      "    sudo dpkg -i \"$WORKDIR/downloads/linuxqq.deb\" || sudo apt-get install -f -y",
      "  else",
      "    echo 'NEED_SUDO_FOR_QQ: Linux QQ .deb 已下载至 ~/.prismux-qq-wsl/downloads/linuxqq.deb，请在 WSL 终端执行 sudo apt install -y ~/.prismux-qq-wsl/downloads/linuxqq.deb' >&2",
      "    exit 22",
      "  fi",
      "fi"
    );
  }

  if (options.installNeroNet && options.wslNeroNetTarballPath) {
    const safeTar = options.wslNeroNetTarballPath.replace(/'/g, "");
    lines.push(
      "echo '[prismux] Extracting verified NeroNet Linux runtime...'",
      "rm -rf \"$WORKDIR/neronet.staging\" && mkdir -p \"$WORKDIR/neronet.staging\"",
      `tar -xzf '${safeTar}' -C "$WORKDIR/neronet.staging"`,
      "SUB=$(find \"$WORKDIR/neronet.staging\" -mindepth 1 -maxdepth 2 -name 'index.mjs' -path '*/app/index.mjs' | head -n 1)",
      "if [ -n \"$SUB\" ]; then",
      "  SRC_ROOT=$(dirname \"$(dirname \"$SUB\")\")",
      "  rm -rf \"$WORKDIR/neronet\" && mv \"$SRC_ROOT\" \"$WORKDIR/neronet\"",
      "fi",
      "rm -rf \"$WORKDIR/neronet.staging\"",
      "chmod +x \"$WORKDIR/neronet/start.sh\" \"$WORKDIR/neronet/stop.sh\" 2>/dev/null || true"
    );
  }

  lines.push("echo '[prismux] WSL QQBOT provisioning finished.'");
  return lines.join("\n");
}

export async function provisionWslDependencies(options: {
  distro: string;
  neronet: NeroNetRuntimeManager;
  logs: QqLogRingBuffer;
  hasNode24InWsl: boolean;
  hasXvfb: boolean;
  hasLinuxQq: boolean;
  hasNeroNet: boolean;
  toWslPath: (winPath: string) => string | null;
}): Promise<{ ok: boolean; message: string; manualHint?: string }> {
  if (process.platform !== "win32") {
    throw new Error("WSL2 一键部署仅适用于 Windows 宿主机。");
  }
  const distro = options.distro.trim();
  if (!distro) {
    throw new Error("请先选择要补齐依赖的 WSL2 发行版。");
  }

  // 1. Ensure verified NeroNet Linux tarball is cached on Windows (pick -with-node if WSL lacks Node 24)
  let wslTarballPath: string | null = null;
  if (!options.hasNeroNet) {
    const platformKey = options.hasNode24InWsl ? "linux-x64" : "linux-x64-with-node";
    options.logs.push("info", "wsl-provision", `正在下载并 SHA-256 校验 NeroNet (${platformKey})…`);
    const installed = await options.neronet.installPlatformRuntime(platformKey, {
      skipExtract: true
    });
    wslTarballPath = options.toWslPath(installed.archivePath);
  }

  // 2. Resolve latest official Linux QQ .deb URL if Linux QQ is missing
  let linuxQqDebUrl: string | null = null;
  if (!options.hasLinuxQq) {
    const debInfo = await resolveOfficialLinuxQqDebDownload();
    linuxQqDebUrl = debInfo.downloadUrl.endsWith(".deb") ? debInfo.downloadUrl : null;
    if (linuxQqDebUrl) {
      options.logs.push("info", "wsl-provision", `已解析最新官方 Linux QQ (.deb): ${linuxQqDebUrl}`);
    }
  }

  const script = buildWslProvisionScript({
    wslNeroNetTarballPath: wslTarballPath,
    linuxQqDebUrl,
    installXvfb: !options.hasXvfb,
    installLinuxQq: !options.hasLinuxQq,
    installNeroNet: !options.hasNeroNet
  });

  try {
    const { stdout, stderr } = await execFileAsync(
      "wsl.exe",
      ["-d", distro, "--", "bash", "-lc", script],
      { windowsHide: true, timeout: 240_000, maxBuffer: 10 * 1024 * 1024 }
    );
    for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
      if (line.trim()) options.logs.push("info", "wsl-provision", line);
    }
    return {
      ok: true,
      message: `WSL (${distro}) 依赖补齐完成！请点击「刷新探测」或直接启动 WSL2 实例。`
    };
  } catch (err) {
    const combined =
      err instanceof Error && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
    options.logs.push("warn", "wsl-provision", combined);
    if (combined.includes("NEED_SUDO_FOR_APT") || combined.includes("NEED_SUDO_FOR_QQ")) {
      const cmdHint =
        "wsl -d " +
        distro +
        " -- sudo bash -lc 'apt-get update && apt-get install -y xvfb imagemagick && ([ -f ~/.prismux-qq-wsl/downloads/linuxqq.deb ] && (dpkg -i ~/.prismux-qq-wsl/downloads/linuxqq.deb || apt-get install -f -y) || true)'";
      return {
        ok: false,
        message: "NeroNet 与安装包已下载就绪，安装系统级软件包需要 WSL sudo 密码权限，请复制下方命令在终端执行一次即可。",
        manualHint: cmdHint
      };
    }
    throw new Error(`WSL 依赖部署失败：${combined}`);
  }
}
