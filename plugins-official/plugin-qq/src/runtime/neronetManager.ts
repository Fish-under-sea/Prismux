import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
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
import { promisify } from "node:util";
import {
  NERONET_RELEASE_ASSETS,
  NERONET_VERSION,
  type NeroNetAssetPlatform,
  type NeroNetInstallProgress,
  type NeroNetReleaseAssetSpec
} from "./types.js";
import type { QqLogRingBuffer } from "./logRingBuffer.js";
import { PLUGIN_QQ_USER_AGENT } from "../version.js";

const execFileAsync = promisify(execFile);

export function parseSha256Sums(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (match) {
      result.set(match[2]!.trim(), match[1]!.toLowerCase());
    }
  }
  return result;
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", rejectHash);
  });
}

async function downloadFileWithRedirects(
  url: string,
  destPath: string,
  onProgress?: (downloaded: number, total: number) => void,
  maxRedirects = 8
): Promise<void> {
  await new Promise<void>((resolveDownload, rejectDownload) => {
    const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.get(
        parsed,
        {
          headers: {
            "user-agent": PLUGIN_QQ_USER_AGENT
          },
          timeout: 30_000
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              rejectDownload(new Error("Too many HTTP redirects while downloading NeroNet."));
              return;
            }
            const nextUrl = new URL(res.headers.location, currentUrl).toString();
            requestUrl(nextUrl, redirectsLeft - 1);
            return;
          }
          if (status !== 200) {
            res.resume();
            rejectDownload(new Error(`Download failed with HTTP ${status} for ${currentUrl}`));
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
            resolveDownload();
          });
          out.on("error", (err) => {
            res.destroy();
            rejectDownload(err);
          });
          res.on("error", (err) => {
            out.destroy();
            rejectDownload(err);
          });
        }
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Timed out downloading ${currentUrl}`));
      });
      req.on("error", rejectDownload);
    };
    requestUrl(url, maxRedirects);
  });
}

async function fetchTextWithRedirects(url: string, maxRedirects = 8): Promise<string> {
  return new Promise<string>((resolveText, rejectText) => {
    const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.get(
        parsed,
        {
          headers: { "user-agent": PLUGIN_QQ_USER_AGENT },
          timeout: 20_000
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              rejectText(new Error("Too many HTTP redirects."));
              return;
            }
            requestUrl(new URL(res.headers.location, currentUrl).toString(), redirectsLeft - 1);
            return;
          }
          if (status !== 200) {
            res.resume();
            rejectText(new Error(`HTTP ${status} fetching ${currentUrl}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolveText(Buffer.concat(chunks).toString("utf8")));
          res.on("error", rejectText);
        }
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out fetching ${currentUrl}`)));
      req.on("error", rejectText);
    };
    requestUrl(url, maxRedirects);
  });
}

const NERONET_ARCHIVE_NAME_RE = /^NeroNet-[0-9A-Za-z._-]+\.(?:zip|tar\.gz)(?:\.part)?$/i;
const NERONET_STAGING_NAME_RE = /^(?:win-x64|linux-x64|linux-x64-with-node)-[0-9A-Za-z._-]+\.staging-\d+$/;
const NERONET_VERSION_DIR_RE = /^(win-x64|linux-x64|linux-x64-with-node)-[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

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

function removeEmptyDirSafely(dirPath: string, boundaryDir: string): void {
  if (!isPathStrictlyInside(dirPath, boundaryDir) || !isNonSymlinkDirectory(dirPath)) {
    return;
  }
  try {
    // rmdirSync is kernel-atomic: refuses non-empty directories, eliminating TOCTOU recursive deletion risk.
    rmdirSync(dirPath);
  } catch {
    // Non-empty or already removed
  }
}

export class NeroNetRuntimeManager {
  private readonly runtimeRoot: string;
  private readonly logs: QqLogRingBuffer;
  private progress: NeroNetInstallProgress = {
    active: false,
    platform: null,
    phase: "idle",
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    message: "未开始下载"
  };

  constructor(pluginRuntimeDataDir: string, logs: QqLogRingBuffer) {
    this.runtimeRoot = resolve(pluginRuntimeDataDir, "runtimes", "neronet");
    this.logs = logs;
  }

  getRuntimeRoot(): string {
    return this.runtimeRoot;
  }

  getPlatformDir(platform: NeroNetAssetPlatform): string {
    return resolve(this.runtimeRoot, `${platform}-${NERONET_VERSION}`);
  }

  getCachedLinuxTarballPath(): string {
    const withNode = resolve(
      this.runtimeRoot,
      "downloads",
      NERONET_RELEASE_ASSETS["linux-x64-with-node"].fileName
    );
    if (existsSync(withNode) && statSync(withNode).size > 1024) {
      return withNode;
    }
    return resolve(this.runtimeRoot, "downloads", NERONET_RELEASE_ASSETS["linux-x64"].fileName);
  }

  isWinInstalled(): boolean {
    const dir = this.getPlatformDir("win-x64");
    return (
      existsSync(join(dir, "app", "index.mjs")) &&
      existsSync(join(dir, "scripts", "Start-NeroNet.ps1"))
    );
  }

  isLinuxTarballCached(): boolean {
    const tarball = this.getCachedLinuxTarballPath();
    return existsSync(tarball) && statSync(tarball).size > 1024;
  }

  getProgress(): NeroNetInstallProgress {
    return { ...this.progress };
  }

  async installPlatformRuntime(
    platform: NeroNetAssetPlatform,
    options?: {
      assetOverride?: Partial<NeroNetReleaseAssetSpec>;
      skipExtract?: boolean;
    }
  ): Promise<{ installedDir: string; archivePath: string; sha256: string }> {
    if (this.progress.active) {
      throw new Error("已有 NeroNet 运行时安装任务正在进行，请稍候。");
    }

    const spec: NeroNetReleaseAssetSpec = {
      ...NERONET_RELEASE_ASSETS[platform],
      ...options?.assetOverride
    };
    const downloadsDir = resolve(this.runtimeRoot, "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    const archivePath = resolve(downloadsDir, spec.fileName);
    const tmpArchivePath = `${archivePath}.part`;

    this.progress = {
      active: true,
      platform,
      phase: "downloading",
      percent: 5,
      downloadedBytes: 0,
      totalBytes: 0,
      message: `正在获取 ${spec.fileName} 校验清单…`
    };
    this.logs.push("info", "neronet", `开始按需安装 ${spec.fileName}`);

    try {
      const checksumText = await fetchTextWithRedirects(spec.checksumsUrl);
      const sums = parseSha256Sums(checksumText);
      const expectedSha256 = sums.get(spec.fileName);
      if (!expectedSha256) {
        throw new Error(`SHA256SUMS.txt 中未找到 ${spec.fileName} 的校验摘要，已终止安装。`);
      }

      this.logs.push("info", "neronet", `开始下载 ${spec.downloadUrl}`);
      await downloadFileWithRedirects(spec.downloadUrl, tmpArchivePath, (downloaded, total) => {
        const pct = total > 0 ? Math.min(82, Math.max(8, Math.round((downloaded / total) * 80))) : 35;
        this.progress = {
          active: true,
          platform,
          phase: "downloading",
          percent: pct,
          downloadedBytes: downloaded,
          totalBytes: total,
          message: `正在下载 ${spec.fileName}（${(downloaded / 1024 / 1024).toFixed(2)} MB）`
        };
      });

      this.progress = {
        ...this.progress,
        phase: "verifying",
        percent: 86,
        message: "正在校验 SHA-256 完整性…"
      };
      const actualSha256 = await sha256File(tmpArchivePath);
      if (actualSha256 !== expectedSha256) {
        rmSync(tmpArchivePath, { force: true });
        throw new Error(
          `SHA-256 校验失败：期望 ${expectedSha256.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…`
        );
      }

      if (existsSync(archivePath)) {
        rmSync(archivePath, { force: true });
      }
      renameSync(tmpArchivePath, archivePath);
      this.logs.push("info", "neronet", `${spec.fileName} SHA-256 校验通过 (${actualSha256.slice(0, 12)}…)`);

      const targetDir = this.getPlatformDir(platform);
      const archiveBytes = statSync(archivePath).size;
      if (!options?.skipExtract && platform === "win-x64") {
        this.progress = {
          ...this.progress,
          phase: "extracting",
          percent: 92,
          message: "正在解压至插件隔离目录…"
        };
        await this.extractZipArchive(archivePath, targetDir);
        // Remove consumed archive, stale staging dirs, and older versions so runtimeRoot stays tidy.
        this.cleanupConsumedArchive(archivePath);
        this.pruneStaleRuntimeArtifacts(platform);
      }

      this.progress = {
        active: false,
        platform,
        phase: "done",
        percent: 100,
        downloadedBytes: archiveBytes,
        totalBytes: archiveBytes,
        message: `NeroNet ${spec.version} (${platform}) 已就绪`
      };
      this.logs.push("info", "neronet", `NeroNet ${spec.version} (${platform}) 安装完成`);
      return { installedDir: targetDir, archivePath, sha256: actualSha256 };
    } catch (err) {
      rmSync(tmpArchivePath, { force: true });
      const msg = err instanceof Error ? err.message : String(err);
      this.progress = {
        active: false,
        platform,
        phase: "error",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        message: `安装失败：${msg}`,
        error: msg
      };
      this.logs.push("error", "neronet", `安装失败：${msg}`);
      throw err;
    }
  }

  /**
   * Deletes an installer archive after extraction succeeds and prunes any empty
   * `downloads/` directory so no redundant compressed archives remain on disk.
   * Strictly bounded to regular non-symlink NeroNet archive files inside
   * `<runtimeRoot>/downloads/`.
   */
  cleanupConsumedArchive(archivePath: string): void {
    try {
      const downloadsDir = resolve(this.runtimeRoot, "downloads");
      const resolvedArchive = resolve(archivePath);
      const leafName = resolvedArchive.split(/[\\/]/).pop() ?? "";
      if (
        isPathStrictlyInside(resolvedArchive, downloadsDir) &&
        NERONET_ARCHIVE_NAME_RE.test(leafName) &&
        isRegularNonSymlinkFile(resolvedArchive)
      ) {
        rmSync(resolvedArchive, { force: true });
      }
      const partPath = `${resolvedArchive}.part`;
      if (
        isPathStrictlyInside(partPath, downloadsDir) &&
        NERONET_ARCHIVE_NAME_RE.test(`${leafName}.part`) &&
        isRegularNonSymlinkFile(partPath)
      ) {
        rmSync(partPath, { force: true });
      }
      if (isNonSymlinkDirectory(downloadsDir)) {
        for (const entry of readdirSync(downloadsDir)) {
          if (!NERONET_ARCHIVE_NAME_RE.test(entry) || !entry.endsWith(".part")) {
            continue;
          }
          const full = resolve(downloadsDir, entry);
          if (isPathStrictlyInside(full, downloadsDir) && isRegularNonSymlinkFile(full)) {
            rmSync(full, { force: true });
          }
        }
        removeEmptyDirSafely(downloadsDir, this.runtimeRoot);
      }
    } catch {
      // Best-effort post-install cleanup
    }
  }

  /**
   * Prunes stale `.staging-*` directories and superseded platform runtime
   * version directories under `runtimes/neronet/` so only active assets remain.
   * Strictly rejects symlinks and any path outside `this.runtimeRoot`.
   */
  pruneStaleRuntimeArtifacts(activePlatform: NeroNetAssetPlatform): void {
    try {
      if (!isNonSymlinkDirectory(this.runtimeRoot)) return;
      const keepName = `${activePlatform}-${NERONET_VERSION}`;
      for (const name of readdirSync(this.runtimeRoot)) {
        const full = resolve(this.runtimeRoot, name);
        if (!isPathStrictlyInside(full, this.runtimeRoot) || !isNonSymlinkDirectory(full)) {
          continue;
        }
        if (NERONET_STAGING_NAME_RE.test(name)) {
          rmSync(full, { recursive: true, force: true });
          continue;
        }
        const match = NERONET_VERSION_DIR_RE.exec(name);
        if (match && match[1] === activePlatform && name !== keepName) {
          rmSync(full, { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort cleanup
    }
  }

  private async extractZipArchive(zipPath: string, targetDir: string): Promise<void> {
    if (!isPathStrictlyInside(targetDir, this.runtimeRoot)) {
      throw new Error(`Refusing unsafe NeroNet extraction target outside runtimeRoot: ${targetDir}`);
    }
    const stagingDir = `${targetDir}.staging-${Date.now()}`;
    if (!isPathStrictlyInside(stagingDir, this.runtimeRoot)) {
      throw new Error(`Refusing unsafe NeroNet staging dir outside runtimeRoot: ${stagingDir}`);
    }
    mkdirSync(stagingDir, { recursive: true });
    try {
      if (process.platform === "win32") {
        const escapedZip = zipPath.replace(/'/g, "''");
        const escapedStaging = stagingDir.replace(/'/g, "''");
        await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedStaging}' -Force`
          ],
          { windowsHide: true, timeout: 120_000 }
        );
      } else {
        await execFileAsync("unzip", ["-oq", zipPath, "-d", stagingDir], { timeout: 120_000 });
      }

      // Flatten single top-level directory if zip wrapped everything inside NeroNet-x.y.z/
      const entries = readdirSync(stagingDir);
      let sourceRoot = stagingDir;
      if (entries.length === 1) {
        const single = join(stagingDir, entries[0]!);
        if (isNonSymlinkDirectory(single) && existsSync(join(single, "app", "index.mjs"))) {
          sourceRoot = single;
        }
      }

      if (isNonSymlinkDirectory(targetDir) && isPathStrictlyInside(targetDir, this.runtimeRoot)) {
        rmSync(targetDir, { recursive: true, force: true });
      }
      mkdirSync(resolve(targetDir, ".."), { recursive: true });
      renameSync(sourceRoot, targetDir);
    } finally {
      if (isNonSymlinkDirectory(stagingDir) && isPathStrictlyInside(stagingDir, this.runtimeRoot)) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
    }
  }
}
