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
import { open as openFileHandle } from "node:fs/promises";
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

const GITHUB_PROXY_PREFIXES = [
  "https://gh-proxy.com/",
  "https://ghfast.top/",
  "https://ghproxy.net/"
] as const;

const MULTI_SEGMENT_MIN_BYTES = 2 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;

export interface AcceleratedDownloadProgress {
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly speedBytesPerSec: number;
}

export function formatTransferSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "";
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) {
    return `${Math.round(bytesPerSec / 1024)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export function formatMegabytes(bytes: number): string {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Builds mirror + direct candidate URLs for `https://github.com/...` assets.
 * Non-GitHub or local test URLs are returned verbatim as a single candidate so
 * unit tests and custom endpoints stay 100% deterministic.
 */
export function buildGitHubDownloadCandidates(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [url];
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com") {
    return [url];
  }
  const candidates: string[] = [];
  for (const prefix of GITHUB_PROXY_PREFIXES) {
    candidates.push(`${prefix}${url}`);
  }
  candidates.push(url);
  return candidates;
}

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

interface HttpProbeResult {
  readonly finalUrl: string;
  readonly totalBytes: number;
  readonly acceptRanges: boolean;
}

async function probeDownloadEndpoint(
  url: string,
  timeoutMs = 12_000,
  maxRedirects = 8
): Promise<HttpProbeResult> {
  return new Promise<HttpProbeResult>((resolveProbe, rejectProbe) => {
    const go = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.request(
        parsed,
        {
          method: "HEAD",
          headers: {
            "user-agent": PLUGIN_QQ_USER_AGENT
          },
          timeout: timeoutMs
        },
        (res) => {
          res.resume();
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            if (redirectsLeft <= 0) {
              rejectProbe(new Error("Too many HTTP redirects while probing download."));
              return;
            }
            go(new URL(res.headers.location, currentUrl).toString(), redirectsLeft - 1);
            return;
          }
          if (status < 200 || status >= 300) {
            rejectProbe(new Error(`HTTP ${status} probing ${currentUrl}`));
            return;
          }
          const totalBytes =
            Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
          const acceptRanges =
            String(res.headers["accept-ranges"] ?? "")
              .toLowerCase()
              .includes("bytes");
          resolveProbe({
            finalUrl: currentUrl,
            totalBytes,
            acceptRanges
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out probing ${currentUrl}`)));
      req.on("error", rejectProbe);
      req.end();
    };
    go(url, maxRedirects);
  });
}

async function downloadSingleStreamWithRetry(
  url: string,
  destPath: string,
  onProgress?: (progress: AcceleratedDownloadProgress) => void,
  options?: {
    readonly timeoutMs?: number;
    readonly maxRedirects?: number;
    readonly maxRetries?: number;
  }
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const maxRedirects = options?.maxRedirects ?? 8;
  const maxRetries = options?.maxRetries ?? 2;
  let lastError: unknown = null;
  let downloadedSoFar = 0;
  let knownTotal = 0;
  const startedAt = Date.now();
  let lastEmitAt = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await new Promise<void>((resolveDownload, rejectDownload) => {
        const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
          const parsed = new URL(currentUrl);
          const transport = parsed.protocol === "http:" ? http : https;
          const headers: Record<string, string> = {
            "user-agent": PLUGIN_QQ_USER_AGENT
          };
          if (downloadedSoFar > 0) {
            headers["range"] = `bytes=${downloadedSoFar}-`;
          }
          const req = transport.get(
            parsed,
            {
              headers,
              timeout: timeoutMs
            },
            (res) => {
              const status = res.statusCode ?? 0;
              if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) {
                  rejectDownload(new Error("Too many HTTP redirects while downloading."));
                  return;
                }
                requestUrl(new URL(res.headers.location, currentUrl).toString(), redirectsLeft - 1);
                return;
              }
              const isPartial = status === 206 && downloadedSoFar > 0;
              if (status !== 200 && !isPartial) {
                res.resume();
                rejectDownload(new Error(`Download failed with HTTP ${status} for ${currentUrl}`));
                return;
              }
              if (status === 200) {
                downloadedSoFar = 0;
                knownTotal =
                  Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
              } else {
                const contentLen =
                  Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
                if (knownTotal <= 0 && contentLen > 0) {
                  knownTotal = downloadedSoFar + contentLen;
                }
              }
              const out = createWriteStream(destPath, {
                flags: isPartial ? "a" : "w"
              });
              res.on("data", (chunk: Buffer) => {
                downloadedSoFar += chunk.byteLength;
                const now = Date.now();
                if (now - lastEmitAt >= 120 || (knownTotal > 0 && downloadedSoFar >= knownTotal)) {
                  lastEmitAt = now;
                  const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
                  onProgress?.({
                    downloadedBytes: downloadedSoFar,
                    totalBytes: knownTotal,
                    speedBytesPerSec: downloadedSoFar / elapsedSec
                  });
                }
              });
              res.pipe(out);
              out.on("finish", () => {
                out.close();
                const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
                onProgress?.({
                  downloadedBytes: downloadedSoFar,
                  totalBytes: knownTotal || downloadedSoFar,
                  speedBytesPerSec: downloadedSoFar / elapsedSec
                });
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
      return;
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function downloadRangeSegment(options: {
  readonly url: string;
  readonly start: number;
  readonly end: number;
  readonly fileHandle: Awaited<ReturnType<typeof openFileHandle>>;
  readonly timeoutMs: number;
  readonly onBytes: (delta: number) => void;
}): Promise<void> {
  let cursor = options.start;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      await new Promise<void>((resolveSeg, rejectSeg) => {
        const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
          const parsed = new URL(currentUrl);
          const transport = parsed.protocol === "http:" ? http : https;
          const req = transport.get(
            parsed,
            {
              headers: {
                "user-agent": PLUGIN_QQ_USER_AGENT,
                range: `bytes=${cursor}-${options.end}`
              },
              timeout: options.timeoutMs
            },
            (res) => {
              const status = res.statusCode ?? 0;
              if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) {
                  rejectSeg(new Error("Too many redirects on range segment."));
                  return;
                }
                requestUrl(new URL(res.headers.location, currentUrl).toString(), redirectsLeft - 1);
                return;
              }
              if (status !== 206) {
                res.resume();
                rejectSeg(new Error(`Expected HTTP 206 for range segment, got HTTP ${status}`));
                return;
              }

              let writeQueue = Promise.resolve();
              let failed = false;

              res.on("data", (chunk: Buffer) => {
                if (failed) return;
                const writeOffset = cursor;
                cursor += chunk.byteLength;
                const delta = chunk.byteLength;
                writeQueue = writeQueue
                  .then(async () => {
                    if (failed) return;
                    await options.fileHandle.write(chunk, 0, chunk.byteLength, writeOffset);
                    options.onBytes(delta);
                  })
                  .catch((err) => {
                    failed = true;
                    res.destroy();
                    rejectSeg(err);
                  });
              });

              res.on("end", () => {
                writeQueue
                  .then(() => {
                    if (failed) return;
                    if (cursor < options.end + 1) {
                      rejectSeg(
                        new Error(
                          `Incomplete range segment (${cursor - options.start}/${options.end - options.start + 1} bytes)`
                        )
                      );
                      return;
                    }
                    resolveSeg();
                  })
                  .catch(rejectSeg);
              });

              res.on("error", (err) => {
                failed = true;
                rejectSeg(err);
              });
            }
          );
          req.on("timeout", () => req.destroy(new Error(`Timed out downloading segment ${currentUrl}`)));
          req.on("error", rejectSeg);
        };
        requestUrl(options.url, 6);
      });
      return;
    } catch (err) {
      lastError = err;
      if (attempt >= 2) break;
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Multi-connection HTTP Range downloader with automatic single-stream fallback and retry.
 * Uses 4 concurrent Range segments when the server advertises `Accept-Ranges: bytes` and
 * the payload is >= 2 MB, dramatically accelerating large NeroNet and QQ downloads.
 */
export async function downloadFileAccelerated(
  url: string,
  destPath: string,
  options?: {
    readonly onProgress?: (progress: AcceleratedDownloadProgress) => void;
    readonly concurrency?: number;
    readonly timeoutMs?: number;
    readonly minBytesForParallel?: number;
  }
): Promise<void> {
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? DEFAULT_CONCURRENCY));
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const minParallel = options?.minBytesForParallel ?? MULTI_SEGMENT_MIN_BYTES;

  let probe: HttpProbeResult | null = null;
  if (concurrency > 1) {
    try {
      probe = await probeDownloadEndpoint(url, 10_000);
    } catch {
      probe = null;
    }
  }

  if (probe && probe.acceptRanges && probe.totalBytes >= minParallel && concurrency > 1) {
    const totalBytes = probe.totalBytes;
    const segmentSize = Math.ceil(totalBytes / concurrency);
    const segments: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < totalBytes; start += segmentSize) {
      segments.push({
        start,
        end: Math.min(totalBytes - 1, start + segmentSize - 1)
      });
    }

    let downloadedBytes = 0;
    const startedAt = Date.now();
    let lastEmitAt = 0;
    const fileHandle = await openFileHandle(destPath, "w");
    try {
      await fileHandle.truncate(totalBytes);
      await Promise.all(
        segments.map((seg) =>
          downloadRangeSegment({
            url: probe!.finalUrl,
            start: seg.start,
            end: seg.end,
            fileHandle,
            timeoutMs,
            onBytes: (delta) => {
              downloadedBytes += delta;
              const now = Date.now();
              if (now - lastEmitAt >= 120 || downloadedBytes >= totalBytes) {
                lastEmitAt = now;
                const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
                options?.onProgress?.({
                  downloadedBytes,
                  totalBytes,
                  speedBytesPerSec: downloadedBytes / elapsedSec
                });
              }
            }
          })
        )
      );
      await fileHandle.close();
      const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
      options?.onProgress?.({
        downloadedBytes: totalBytes,
        totalBytes,
        speedBytesPerSec: totalBytes / elapsedSec
      });
      return;
    } catch {
      await fileHandle.close().catch(() => undefined);
      rmSync(destPath, { force: true });
      // Fall back cleanly to single-stream download with resume if Range fails mid-transfer
    }
  }

  await downloadSingleStreamWithRetry(url, destPath, options?.onProgress, { timeoutMs });
}

async function fetchTextWithRedirects(
  url: string,
  timeoutMs = 15_000,
  maxRedirects = 8
): Promise<string> {
  return new Promise<string>((resolveText, rejectText) => {
    const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.get(
        parsed,
        {
          headers: { "user-agent": PLUGIN_QQ_USER_AGENT },
          timeout: timeoutMs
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

async function fetchChecksumsPreferringOfficial(checksumsUrl: string): Promise<string> {
  // Prefer official upstream for SHA256SUMS first so archive mirror verification always anchors to upstream.
  try {
    return await fetchTextWithRedirects(checksumsUrl, 12_000);
  } catch (officialErr) {
    const candidates = buildGitHubDownloadCandidates(checksumsUrl).filter(
      (candidate) => candidate !== checksumsUrl
    );
    for (const mirrorUrl of candidates) {
      try {
        return await fetchTextWithRedirects(mirrorUrl, 10_000);
      } catch {
        // Try next mirror
      }
    }
    throw officialErr;
  }
}

async function orderFastestDownloadCandidates(urls: readonly string[]): Promise<string[]> {
  if (urls.length <= 1) {
    return [...urls];
  }
  // Race lightweight HEAD probes so reachable low-latency mirrors go first without blocking on dead proxies.
  const probed = await Promise.all(
    urls.map(async (candidate, index) => {
      const start = Date.now();
      try {
        await probeDownloadEndpoint(candidate, 5_000, 5);
        return { url: candidate, ok: true, latencyMs: Date.now() - start, index };
      } catch {
        return { url: candidate, ok: false, latencyMs: Number.POSITIVE_INFINITY, index };
      }
    })
  );
  const reachable = probed
    .filter((item) => item.ok)
    .sort((a, b) => a.latencyMs - b.latencyMs)
    .map((item) => item.url);
  const remaining = urls.filter((u) => !reachable.includes(u));
  return [...reachable, ...remaining];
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

  /**
   * Allows multi-stage installers (e.g. WSL provisioning) to keep the UI progress bar
   * active and informative across NeroNet download, Linux QQ download, and apt/dpkg setup.
   */
  setExternalProgress(patch: Partial<NeroNetInstallProgress>): void {
    this.progress = {
      ...this.progress,
      ...patch
    };
  }

  async installPlatformRuntime(
    platform: NeroNetAssetPlatform,
    options?: {
      assetOverride?: Partial<NeroNetReleaseAssetSpec>;
      skipExtract?: boolean;
      keepActiveOnFinish?: boolean;
      progressScale?: { readonly minPercent: number; readonly maxPercent: number };
    }
  ): Promise<{ installedDir: string; archivePath: string; sha256: string }> {
    if (this.progress.active && !options?.progressScale) {
      throw new Error("已有 NeroNet 运行时安装任务正在进行，请稍候。");
    }

    const scaleMin = options?.progressScale?.minPercent ?? 0;
    const scaleMax = options?.progressScale?.maxPercent ?? 100;
    const mapPct = (rawPct: number): number =>
      Math.round(scaleMin + ((scaleMax - scaleMin) * Math.max(0, Math.min(100, rawPct))) / 100);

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
      percent: mapPct(5),
      downloadedBytes: 0,
      totalBytes: 0,
      message: `正在获取 ${spec.fileName} 官方校验清单…`
    };
    this.logs.push("info", "neronet", `开始按需安装 ${spec.fileName}`);

    try {
      const checksumText = await fetchChecksumsPreferringOfficial(spec.checksumsUrl);
      const sums = parseSha256Sums(checksumText);
      const expectedSha256 = sums.get(spec.fileName);
      if (!expectedSha256) {
        throw new Error(`SHA256SUMS.txt 中未找到 ${spec.fileName} 的校验摘要，已终止安装。`);
      }

      const rawCandidates = buildGitHubDownloadCandidates(spec.downloadUrl);
      const orderedCandidates = await orderFastestDownloadCandidates(rawCandidates);

      let actualSha256 = "";
      let lastCandidateError: unknown = null;
      for (let i = 0; i < orderedCandidates.length; i += 1) {
        const candidateUrl = orderedCandidates[i]!;
        const isMirror = candidateUrl !== spec.downloadUrl;
        const sourceTag = isMirror ? "加速节点" : "官方直连";
        this.logs.push(
          "info",
          "neronet",
          `开始多线程下载 (${sourceTag} ${i + 1}/${orderedCandidates.length}): ${candidateUrl}`
        );
        try {
          rmSync(tmpArchivePath, { force: true });
          await downloadFileAccelerated(candidateUrl, tmpArchivePath, {
            onProgress: ({ downloadedBytes, totalBytes, speedBytesPerSec }) => {
              const rawPct =
                totalBytes > 0
                  ? Math.min(82, Math.max(8, Math.round((downloadedBytes / totalBytes) * 80)))
                  : 35;
              const speedStr = formatTransferSpeed(speedBytesPerSec);
              const sizeStr =
                totalBytes > 0
                  ? `${formatMegabytes(downloadedBytes)} / ${formatMegabytes(totalBytes)}`
                  : formatMegabytes(downloadedBytes);
              this.progress = {
                active: true,
                platform,
                phase: "downloading",
                percent: mapPct(rawPct),
                downloadedBytes,
                totalBytes,
                message: `正在下载 ${spec.fileName}（${sizeStr}${speedStr ? ` · ${speedStr}` : ""} · ${sourceTag}）`
              };
            }
          });

          this.progress = {
            ...this.progress,
            phase: "verifying",
            percent: mapPct(86),
            message: "正在校验 SHA-256 完整性…"
          };
          actualSha256 = await sha256File(tmpArchivePath);
          if (actualSha256 !== expectedSha256) {
            rmSync(tmpArchivePath, { force: true });
            const mismatchErr = new Error(
              `SHA-256 校验失败：期望 ${expectedSha256.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…`
            );
            this.logs.push("warn", "neronet", `${sourceTag}校验未通过，准备切换回退源：${mismatchErr.message}`);
            lastCandidateError = mismatchErr;
            continue;
          }
          lastCandidateError = null;
          break;
        } catch (downloadErr) {
          rmSync(tmpArchivePath, { force: true });
          lastCandidateError = downloadErr;
          const errMsg = downloadErr instanceof Error ? downloadErr.message : String(downloadErr);
          this.logs.push("warn", "neronet", `${sourceTag}下载失败，尝试下一通道：${errMsg}`);
        }
      }

      if (lastCandidateError !== null || actualSha256 !== expectedSha256) {
        throw lastCandidateError instanceof Error
          ? lastCandidateError
          : new Error("所有下载通道均失败或 SHA-256 校验未通过。");
      }

      if (existsSync(archivePath)) {
        rmSync(archivePath, { force: true });
      }
      renameSync(tmpArchivePath, archivePath);
      this.logs.push(
        "info",
        "neronet",
        `${spec.fileName} SHA-256 校验通过 (${actualSha256.slice(0, 12)}…)`
      );

      const targetDir = this.getPlatformDir(platform);
      const archiveBytes = statSync(archivePath).size;
      if (!options?.skipExtract && platform === "win-x64") {
        this.progress = {
          ...this.progress,
          phase: "extracting",
          percent: mapPct(92),
          message: "正在解压至插件隔离目录…"
        };
        await this.extractZipArchive(archivePath, targetDir);
        // Remove consumed archive, stale staging dirs, and older versions so runtimeRoot stays tidy.
        this.cleanupConsumedArchive(archivePath);
        this.pruneStaleRuntimeArtifacts(platform);
      }

      this.progress = {
        active: options?.keepActiveOnFinish === true,
        platform,
        phase: options?.keepActiveOnFinish === true ? "extracting" : "done",
        percent: mapPct(100),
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
