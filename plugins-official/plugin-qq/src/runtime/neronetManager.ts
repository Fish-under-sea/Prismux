import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { open as openFileHandle } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  NERONET_RELEASE_ASSETS,
  NERONET_VERSION,
  type NeroNetAssetPlatform,
  type NeroNetInstallProgress,
  type NeroNetReleaseAssetSpec,
} from "./types.js";
import type { QqLogRingBuffer } from "./logRingBuffer.js";
import { PLUGIN_QQ_USER_AGENT } from "../version.js";

const execFileAsync = promisify(execFile);

const GITHUB_PROXY_PREFIXES = [
  "https://ghfast.top/",
  "https://wget.la/",
  "https://gh.dpik.top/",
] as const;

const MULTI_SEGMENT_MIN_BYTES = 2 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 6;
const SWARM_CHUNK_BYTES = 2 * 1024 * 1024;

function socketFamilyOption(hostname: string): { family?: 4 } {
  return hostname.includes(":") ? {} : { family: 4 };
}

function createKeepAliveAgent(protocol: string, maxSockets: number): http.Agent {
  const opts = { keepAlive: true, maxSockets: Math.max(2, maxSockets) };
  return protocol === "https:" ? new https.Agent(opts) : new http.Agent(opts);
}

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

function parseTotalBytesFromContentRange(header: unknown): number {
  if (typeof header !== "string") return 0;
  const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(header.trim());
  if (!match) return 0;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isLikelyHtmlResponse(headers: http.IncomingHttpHeaders): boolean {
  const ct = String(headers["content-type"] ?? "").toLowerCase();
  return ct.startsWith("text/html");
}

async function probeRangeWithGet(
  url: string,
  timeoutMs = 10_000,
  maxRedirects = 8,
  agent?: http.Agent,
): Promise<HttpProbeResult> {
  return new Promise<HttpProbeResult>((resolveProbe, rejectProbe) => {
    const go = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.request(
        parsed,
        {
          method: "GET",
          ...socketFamilyOption(parsed.hostname),
          ...(agent && (parsed.protocol === "https:") === agent instanceof https.Agent
            ? { agent }
            : {}),
          headers: {
            "user-agent": PLUGIN_QQ_USER_AGENT,
            range: "bytes=0-0",
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              rejectProbe(new Error("Too many HTTP redirects while probing download."));
              return;
            }
            go(new URL(res.headers.location, currentUrl).toString(), redirectsLeft - 1);
            return;
          }
          if (isLikelyHtmlResponse(res.headers)) {
            res.destroy();
            rejectProbe(new Error(`Unexpected HTML response probing ${currentUrl}`));
            return;
          }
          if (status === 206) {
            res.resume();
            const totalBytes = parseTotalBytesFromContentRange(res.headers["content-range"]);
            resolveProbe({
              finalUrl: currentUrl,
              totalBytes,
              acceptRanges: totalBytes > 0,
            });
            return;
          }
          if (status === 200) {
            const totalBytes =
              Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
            const acceptRanges = String(res.headers["accept-ranges"] ?? "")
              .toLowerCase()
              .includes("bytes");
            res.destroy();
            resolveProbe({
              finalUrl: currentUrl,
              totalBytes,
              acceptRanges,
            });
            return;
          }
          res.resume();
          rejectProbe(new Error(`HTTP ${status} probing ${currentUrl}`));
        },
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out probing ${currentUrl}`)));
      req.on("error", rejectProbe);
      req.end();
    };
    go(url, maxRedirects);
  });
}

async function probeDownloadEndpoint(
  url: string,
  timeoutMs = 10_000,
  maxRedirects = 8,
  agent?: http.Agent,
): Promise<HttpProbeResult> {
  try {
    return await probeRangeWithGet(url, timeoutMs, maxRedirects, agent);
  } catch {
    // Fall back to HEAD probe for endpoints or mock servers that only advertise metadata on HEAD.
  }
  return new Promise<HttpProbeResult>((resolveProbe, rejectProbe) => {
    const go = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.request(
        parsed,
        {
          method: "HEAD",
          ...socketFamilyOption(parsed.hostname),
          ...(agent && (parsed.protocol === "https:") === agent instanceof https.Agent
            ? { agent }
            : {}),
          headers: {
            "user-agent": PLUGIN_QQ_USER_AGENT,
          },
          timeout: timeoutMs,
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
          if (status < 200 || status >= 300 || isLikelyHtmlResponse(res.headers)) {
            rejectProbe(new Error(`HTTP ${status} probing ${currentUrl}`));
            return;
          }
          const totalBytes = Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
          const acceptRanges = String(res.headers["accept-ranges"] ?? "")
            .toLowerCase()
            .includes("bytes");
          resolveProbe({
            finalUrl: currentUrl,
            totalBytes,
            acceptRanges,
          });
        },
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
  },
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
            "user-agent": PLUGIN_QQ_USER_AGENT,
          };
          if (downloadedSoFar > 0) {
            headers["range"] = `bytes=${downloadedSoFar}-`;
          }
          const req = transport.get(
            parsed,
            {
              ...socketFamilyOption(parsed.hostname),
              headers,
              timeout: timeoutMs,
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
              if (isLikelyHtmlResponse(res.headers)) {
                res.resume();
                rejectDownload(new Error(`Mirror returned HTML error page for ${currentUrl}`));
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
                knownTotal = Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
              } else {
                const contentLen =
                  Number.parseInt(String(res.headers["content-length"] ?? "0"), 10) || 0;
                if (knownTotal <= 0 && contentLen > 0) {
                  knownTotal = downloadedSoFar + contentLen;
                }
              }
              const out = createWriteStream(destPath, {
                flags: isPartial ? "a" : "w",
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
                    speedBytesPerSec: downloadedSoFar / elapsedSec,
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
                  speedBytesPerSec: downloadedSoFar / elapsedSec,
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
            },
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
  readonly agent?: http.Agent;
  readonly maxRetries?: number;
  readonly onBytes: (delta: number) => void;
}): Promise<void> {
  let cursor = options.start;
  let lastError: unknown = null;
  const maxRetries = options.maxRetries ?? 2;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await new Promise<void>((resolveSeg, rejectSeg) => {
        const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
          const parsed = new URL(currentUrl);
          const transport = parsed.protocol === "http:" ? http : https;
          const useAgent =
            options.agent && (parsed.protocol === "https:") === options.agent instanceof https.Agent
              ? options.agent
              : undefined;
          const req = transport.get(
            parsed,
            {
              ...socketFamilyOption(parsed.hostname),
              ...(useAgent ? { agent: useAgent } : {}),
              headers: {
                "user-agent": PLUGIN_QQ_USER_AGENT,
                range: `bytes=${cursor}-${options.end}`,
              },
              timeout: options.timeoutMs,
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
              if (status !== 206 || isLikelyHtmlResponse(res.headers)) {
                res.resume();
                rejectSeg(new Error(`Expected HTTP 206 for range segment, got HTTP ${status}`));
                return;
              }

              let writeQueue = Promise.resolve();
              let failed = false;

              res.on("data", (chunk: Buffer) => {
                if (failed) return;
                const remaining = options.end + 1 - cursor;
                if (remaining <= 0) return;
                const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
                const writeOffset = cursor;
                cursor += slice.byteLength;
                const delta = slice.byteLength;
                writeQueue = writeQueue
                  .then(async () => {
                    if (failed) return;
                    await options.fileHandle.write(slice, 0, slice.byteLength, writeOffset);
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
                          `Incomplete range segment (${cursor - options.start}/${options.end - options.start + 1} bytes)`,
                        ),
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
            },
          );
          req.on("timeout", () =>
            req.destroy(new Error(`Timed out downloading segment ${currentUrl}`)),
          );
          req.on("error", rejectSeg);
        };
        requestUrl(options.url, 6);
      });
      return;
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries) break;
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

interface SwarmSourceSpec {
  readonly label: string;
  readonly finalUrl: string;
  readonly totalBytes: number;
  readonly slots: number;
  readonly agent: http.Agent;
}

/**
 * Multi-source parallel HTTP Range swarm downloader.
 * Stripes 2 MB byte ranges across all reachable sources simultaneously (e.g., direct GitHub
 * + verified live mirrors) with IPv4 keep-alive sockets and per-source circuit breakers,
 * lifting downloads from single-stream <1 MB/s to multi-MB/s aggregate throughput.
 */
export async function downloadFileSwarm(
  candidateUrls: readonly string[],
  destPath: string,
  options?: {
    readonly officialUrl?: string;
    readonly onProgress?: (
      progress: AcceleratedDownloadProgress & { readonly activeSources: number },
    ) => void;
    readonly chunkBytes?: number;
    readonly timeoutMs?: number;
    readonly minBytesForSwarm?: number;
    readonly directSlots?: number;
    readonly mirrorSlots?: number;
  },
): Promise<{ readonly usedSwarm: boolean; readonly activeSources: readonly string[] }> {
  const uniqueUrls = [...new Set(candidateUrls.filter((u) => u.trim().length > 0))];
  const minSwarm = options?.minBytesForSwarm ?? MULTI_SEGMENT_MIN_BYTES;
  const chunkBytes = Math.max(64 * 1024, options?.chunkBytes ?? SWARM_CHUNK_BYTES);
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const directSlots = Math.max(1, Math.min(8, options?.directSlots ?? 6));
  const mirrorSlots = Math.max(1, Math.min(4, options?.mirrorSlots ?? 2));

  if (uniqueUrls.length === 0) {
    throw new Error("No download candidate URLs provided.");
  }

  // Probe all candidates in parallel with GET Range: bytes=0-0 + IPv4 keep-alive sockets.
  const probed = await Promise.all(
    uniqueUrls.map(async (candidateUrl) => {
      const isDirect =
        options?.officialUrl !== undefined
          ? candidateUrl === options.officialUrl
          : uniqueUrls.length === 1;
      const slots = isDirect ? directSlots : mirrorSlots;
      let protocol = "https:";
      try {
        protocol = new URL(candidateUrl).protocol;
      } catch {
        return null;
      }
      const agent = createKeepAliveAgent(protocol, slots + 1);
      try {
        const result = await probeDownloadEndpoint(candidateUrl, 6_000, 6, agent);
        if (!result.acceptRanges || result.totalBytes < minSwarm) {
          agent.destroy();
          return null;
        }
        const finalHost = new URL(result.finalUrl).host;
        return {
          label: isDirect ? `直连(${finalHost})` : finalHost,
          finalUrl: result.finalUrl,
          totalBytes: result.totalBytes,
          slots,
          agent,
          isDirect,
        };
      } catch {
        agent.destroy();
        return null;
      }
    }),
  );

  const valid = probed.filter((item): item is NonNullable<typeof item> => item !== null);
  if (valid.length === 0) {
    return { usedSwarm: false, activeSources: [] };
  }

  // Anchor canonical totalBytes to the official direct source if reachable, otherwise majority size.
  const directEntry = valid.find((item) => item.isDirect);
  let canonicalTotal = directEntry?.totalBytes ?? valid[0]!.totalBytes;
  if (!directEntry && valid.length > 1) {
    const counts = new Map<number, number>();
    for (const item of valid) {
      counts.set(item.totalBytes, (counts.get(item.totalBytes) ?? 0) + 1);
    }
    let bestCount = 0;
    for (const [size, count] of counts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        canonicalTotal = size;
      }
    }
  }

  const sources: SwarmSourceSpec[] = [];
  for (const item of valid) {
    if (item.totalBytes === canonicalTotal) {
      sources.push(item);
    } else {
      item.agent.destroy();
    }
  }

  if (sources.length === 0) {
    return { usedSwarm: false, activeSources: [] };
  }

  const effectiveChunk =
    canonicalTotal < chunkBytes * 4
      ? Math.max(
          32 * 1024,
          Math.ceil(
            canonicalTotal /
              Math.max(
                4,
                sources.reduce((a, s) => a + s.slots, 0),
              ),
          ),
        )
      : chunkBytes;
  const queue: Array<{ start: number; end: number; attempts: number }> = [];
  for (let start = 0; start < canonicalTotal; start += effectiveChunk) {
    queue.push({
      start,
      end: Math.min(canonicalTotal - 1, start + effectiveChunk - 1),
      attempts: 0,
    });
  }

  let downloadedBytes = 0;
  let completedBytes = 0;
  const startedAt = Date.now();
  let lastEmitAt = 0;
  let fatalError: Error | null = null;
  const fileHandle = await openFileHandle(destPath, "w");

  try {
    await fileHandle.truncate(canonicalTotal);
    const workers: Promise<void>[] = [];

    for (const source of sources) {
      let sourceFailures = 0;
      for (let slot = 0; slot < source.slots; slot += 1) {
        workers.push(
          (async () => {
            while (!fatalError && sourceFailures < 2) {
              const job = queue.shift();
              if (!job) break;
              let jobBytes = 0;
              try {
                await downloadRangeSegment({
                  url: source.finalUrl,
                  start: job.start,
                  end: job.end,
                  fileHandle,
                  timeoutMs,
                  agent: source.agent,
                  maxRetries: 0,
                  onBytes: (delta) => {
                    jobBytes += delta;
                    downloadedBytes += delta;
                    const now = Date.now();
                    if (now - lastEmitAt >= 120 || downloadedBytes >= canonicalTotal) {
                      lastEmitAt = now;
                      const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
                      const capped = Math.min(canonicalTotal, downloadedBytes);
                      options?.onProgress?.({
                        downloadedBytes: capped,
                        totalBytes: canonicalTotal,
                        speedBytesPerSec: capped / elapsedSec,
                        activeSources: sources.length,
                      });
                    }
                  },
                });
                completedBytes += job.end - job.start + 1;
              } catch (err) {
                downloadedBytes = Math.max(completedBytes, downloadedBytes - jobBytes);
                sourceFailures += 1;
                job.attempts += 1;
                if (job.attempts <= Math.max(4, sources.length * 2)) {
                  queue.push(job);
                } else {
                  fatalError = err instanceof Error ? err : new Error(String(err));
                }
              }
            }
          })(),
        );
      }
    }

    await Promise.all(workers);
    if (fatalError || queue.length > 0 || completedBytes < canonicalTotal) {
      throw fatalError ?? new Error("Incomplete multi-source swarm transfer.");
    }
    await fileHandle.close();
    const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
    options?.onProgress?.({
      downloadedBytes: canonicalTotal,
      totalBytes: canonicalTotal,
      speedBytesPerSec: canonicalTotal / elapsedSec,
      activeSources: sources.length,
    });
    return {
      usedSwarm: true,
      activeSources: sources.map((s) => s.label),
    };
  } catch (err) {
    await fileHandle.close().catch(() => undefined);
    rmSync(destPath, { force: true });
    throw err;
  } finally {
    for (const source of sources) {
      source.agent.destroy();
    }
  }
}

/**
 * Multi-connection HTTP Range downloader with automatic single-stream fallback and retry.
 * Uses IPv4 keep-alive sockets and work-stealing Range chunks when the server supports Range
 * (`206 Partial Content` or `Accept-Ranges: bytes`), dramatically accelerating large NeroNet and QQ downloads.
 */
export async function downloadFileAccelerated(
  url: string,
  destPath: string,
  options?: {
    readonly onProgress?: (progress: AcceleratedDownloadProgress) => void;
    readonly concurrency?: number;
    readonly timeoutMs?: number;
    readonly minBytesForParallel?: number;
  },
): Promise<void> {
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? DEFAULT_CONCURRENCY));
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const minParallel = options?.minBytesForParallel ?? MULTI_SEGMENT_MIN_BYTES;

  if (concurrency > 1) {
    try {
      const swarmRes = await downloadFileSwarm([url], destPath, {
        officialUrl: url,
        directSlots: concurrency,
        minBytesForSwarm: minParallel,
        timeoutMs: Math.min(timeoutMs, 30_000),
        onProgress: options?.onProgress,
      });
      if (swarmRes.usedSwarm) {
        return;
      }
    } catch {
      // Fall back cleanly to single-stream download with resume if Range fails mid-transfer
    }
  }

  await downloadSingleStreamWithRetry(url, destPath, options?.onProgress, { timeoutMs });
}

async function fetchTextWithRedirects(
  url: string,
  timeoutMs = 15_000,
  maxRedirects = 8,
): Promise<string> {
  return new Promise<string>((resolveText, rejectText) => {
    const requestUrl = (currentUrl: string, redirectsLeft: number): void => {
      const parsed = new URL(currentUrl);
      const transport = parsed.protocol === "http:" ? http : https;
      const req = transport.get(
        parsed,
        {
          ...socketFamilyOption(parsed.hostname),
          headers: { "user-agent": PLUGIN_QQ_USER_AGENT },
          timeout: timeoutMs,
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
        },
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
      (candidate) => candidate !== checksumsUrl,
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
    }),
  );
  const reachable = probed
    .filter((item) => item.ok)
    .sort((a, b) => a.latencyMs - b.latencyMs)
    .map((item) => item.url);
  const remaining = urls.filter((u) => !reachable.includes(u));
  return [...reachable, ...remaining];
}

const NERONET_ARCHIVE_NAME_RE = /^NeroNet-[0-9A-Za-z._-]+\.(?:zip|tar\.gz)(?:\.part)?$/i;
const NERONET_STAGING_NAME_RE =
  /^(?:win-x64|linux-x64|linux-x64-with-node)-[0-9A-Za-z._-]+\.staging-\d+$/;
const NERONET_VERSION_DIR_RE =
  /^(win-x64|linux-x64|linux-x64-with-node)-[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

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
    message: "未开始下载",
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
      NERONET_RELEASE_ASSETS["linux-x64-with-node"].fileName,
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
      ...patch,
    };
  }

  async installPlatformRuntime(
    platform: NeroNetAssetPlatform,
    options?: {
      assetOverride?: Partial<NeroNetReleaseAssetSpec>;
      localBundleDirs?: readonly string[];
      customReleaseBaseUrl?: string;
      skipExtract?: boolean;
      keepActiveOnFinish?: boolean;
      progressScale?: { readonly minPercent: number; readonly maxPercent: number };
    },
  ): Promise<{
    installedDir: string;
    archivePath: string;
    sha256: string;
    source?: "local-bundle" | "custom-release" | "cached" | "upstream";
  }> {
    if (this.progress.active && !options?.progressScale) {
      throw new Error("已有 NeroNet 运行时安装任务正在进行，请稍候。");
    }

    const scaleMin = options?.progressScale?.minPercent ?? 0;
    const scaleMax = options?.progressScale?.maxPercent ?? 100;
    const mapPct = (rawPct: number): number =>
      Math.round(scaleMin + ((scaleMax - scaleMin) * Math.max(0, Math.min(100, rawPct))) / 100);

    const spec: NeroNetReleaseAssetSpec = {
      ...NERONET_RELEASE_ASSETS[platform],
      ...options?.assetOverride,
    };
    const downloadsDir = resolve(this.runtimeRoot, "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    const archivePath = resolve(downloadsDir, spec.fileName);
    const tmpArchivePath = `${archivePath}.part`;

    // Tier 1: Local offline pre-assembled bundle lookup (PRISMUX_NERONET_BUNDLE_DIR / plugin assets/neronet-runtimes)
    const localMatch = this.findLocalBundledArchive(spec.fileName, options?.localBundleDirs);
    if (localMatch) {
      this.progress = {
        active: true,
        platform,
        phase: "verifying",
        percent: mapPct(40),
        downloadedBytes: 0,
        totalBytes: 0,
        message: `命中本地离线 NeroNet 预装包 (${spec.fileName})，正在校验完整性…`,
      };
      this.logs.push("info", "neronet", `命中本地离线预装包：${localMatch.archivePath}`);
      try {
        const actualSha256 = await sha256File(localMatch.archivePath);
        if (localMatch.expectedSha256 && actualSha256 !== localMatch.expectedSha256) {
          throw new Error(
            `本地离线包 SHA-256 校验失败：期望 ${localMatch.expectedSha256.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…`,
          );
        }
        if (resolve(localMatch.archivePath) !== archivePath) {
          copyFileSync(localMatch.archivePath, archivePath);
        }
        const targetDir = this.getPlatformDir(platform);
        const archiveBytes = statSync(archivePath).size;
        if (!options?.skipExtract && platform === "win-x64") {
          this.progress = {
            ...this.progress,
            phase: "extracting",
            percent: mapPct(85),
            message: "正在从本地离线包解压至插件隔离目录…",
          };
          await this.extractZipArchive(archivePath, targetDir);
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
          message: `NeroNet ${spec.version} (${platform}) 已通过本地离线包就绪`,
        };
        this.logs.push("info", "neronet", `NeroNet ${spec.version} (${platform}) 本地离线安装完成`);
        return {
          installedDir: targetDir,
          archivePath,
          sha256: actualSha256,
          source: "local-bundle",
        };
      } catch (localErr) {
        const msg = localErr instanceof Error ? localErr.message : String(localErr);
        this.progress = {
          active: false,
          platform,
          phase: "error",
          percent: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          message: `本地离线包校验/解压失败：${msg}`,
          error: msg,
        };
        throw localErr;
      }
    }

    // Tier 2: Optional Prismux customized pre-assembled release source (falls back cleanly to Tier 3 upstream)
    const customBase =
      options?.customReleaseBaseUrl?.trim() ||
      process.env["PRISMUX_NERONET_CUSTOM_RELEASE_BASE_URL"]?.trim() ||
      "";
    let effectiveSpec: NeroNetReleaseAssetSpec = spec;
    let resolvedSource: "custom-release" | "cached" | "upstream" = "upstream";
    if (customBase && !options?.assetOverride?.downloadUrl) {
      const normalizedBase = customBase.replace(/\/+$/, "");
      try {
        await fetchChecksumsPreferringOfficial(`${normalizedBase}/SHA256SUMS.txt`);
        effectiveSpec = {
          ...spec,
          downloadUrl: `${normalizedBase}/${spec.fileName}`,
          checksumsUrl: `${normalizedBase}/SHA256SUMS.txt`,
        };
        resolvedSource = "custom-release";
        this.logs.push("info", "neronet", `优先使用 Prismux 定制预装归档源：${normalizedBase}`);
      } catch {
        this.logs.push(
          "info",
          "neronet",
          "定制预装源暂不可达，自动回退至上游官方校验通道并叠加本地离线插件包。",
        );
      }
    }

    this.progress = {
      active: true,
      platform,
      phase: "downloading",
      percent: mapPct(5),
      downloadedBytes: 0,
      totalBytes: 0,
      message: `正在获取 ${effectiveSpec.fileName} 官方校验清单…`,
    };
    this.logs.push("info", "neronet", `开始按需安装 ${effectiveSpec.fileName}`);

    try {
      const checksumText = await fetchChecksumsPreferringOfficial(effectiveSpec.checksumsUrl);
      const sums = parseSha256Sums(checksumText);
      const expectedSha256 = sums.get(effectiveSpec.fileName);
      if (!expectedSha256) {
        throw new Error(
          `SHA256SUMS.txt 中未找到 ${effectiveSpec.fileName} 的校验摘要，已终止安装。`,
        );
      }

      let actualSha256 = "";
      let reusedCachedArchive = false;
      if (isRegularNonSymlinkFile(archivePath)) {
        try {
          const cachedSha = await sha256File(archivePath);
          if (cachedSha === expectedSha256) {
            actualSha256 = cachedSha;
            reusedCachedArchive = true;
            resolvedSource = "cached";
            this.logs.push(
              "info",
              "neronet",
              `命中本地已校验缓存 ${effectiveSpec.fileName} (${cachedSha.slice(0, 12)}…)，跳过重复下载。`,
            );
            this.progress = {
              ...this.progress,
              phase: "verifying",
              percent: mapPct(86),
              message: `已命中本地缓存并完成 SHA-256 校验 (${effectiveSpec.fileName})`,
            };
          }
        } catch {
          // Ignore unreadable cache and re-download cleanly
        }
      }

      let lastCandidateError: unknown = null;
      if (!reusedCachedArchive) {
        const rawCandidates = buildGitHubDownloadCandidates(effectiveSpec.downloadUrl);

        // 1. Prefer multi-source parallel Range swarm (direct + verified mirrors concurrently)
        if (rawCandidates.length > 1) {
          this.logs.push(
            "info",
            "neronet",
            `启动多源并发分片加速下载（直连 + ${rawCandidates.length - 1} 个镜像节点联合拉取）: ${effectiveSpec.fileName}`,
          );
          try {
            rmSync(tmpArchivePath, { force: true });
            const swarmRes = await downloadFileSwarm(rawCandidates, tmpArchivePath, {
              officialUrl: effectiveSpec.downloadUrl,
              onProgress: ({ downloadedBytes, totalBytes, speedBytesPerSec, activeSources }) => {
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
                  message: `正在下载 ${effectiveSpec.fileName}（${sizeStr}${speedStr ? ` · ${speedStr}` : ""} · ${activeSources} 源并发）`,
                };
              },
            });
            if (swarmRes.usedSwarm) {
              this.progress = {
                ...this.progress,
                phase: "verifying",
                percent: mapPct(86),
                message: "正在校验 SHA-256 完整性…",
              };
              actualSha256 = await sha256File(tmpArchivePath);
              if (actualSha256 === expectedSha256) {
                this.logs.push(
                  "info",
                  "neronet",
                  `多源并发下载完成并校验通过（参与节点：${swarmRes.activeSources.join(", ")}）`,
                );
                lastCandidateError = null;
              } else {
                rmSync(tmpArchivePath, { force: true });
                const mismatchErr = new Error(
                  `SHA-256 校验失败：期望 ${expectedSha256.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…`,
                );
                this.logs.push(
                  "warn",
                  "neronet",
                  `多源合并产物校验未通过，回退至单源通道重试：${mismatchErr.message}`,
                );
                actualSha256 = "";
                lastCandidateError = mismatchErr;
              }
            }
          } catch (swarmErr) {
            rmSync(tmpArchivePath, { force: true });
            const errMsg = swarmErr instanceof Error ? swarmErr.message : String(swarmErr);
            this.logs.push("warn", "neronet", `多源并发下载回退至单源通道：${errMsg}`);
            lastCandidateError = swarmErr;
          }
        }

        // 2. Fallback: race & download from individual candidates sequentially
        if (actualSha256 !== expectedSha256) {
          const orderedCandidates = await orderFastestDownloadCandidates(rawCandidates);
          for (let i = 0; i < orderedCandidates.length; i += 1) {
            const candidateUrl = orderedCandidates[i]!;
            const isMirror = candidateUrl !== effectiveSpec.downloadUrl;
            const sourceTag = isMirror ? "加速节点" : "官方直连";
            this.logs.push(
              "info",
              "neronet",
              `开始多线程下载 (${sourceTag} ${i + 1}/${orderedCandidates.length}): ${candidateUrl}`,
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
                    message: `正在下载 ${effectiveSpec.fileName}（${sizeStr}${speedStr ? ` · ${speedStr}` : ""} · ${sourceTag}）`,
                  };
                },
              });

              this.progress = {
                ...this.progress,
                phase: "verifying",
                percent: mapPct(86),
                message: "正在校验 SHA-256 完整性…",
              };
              actualSha256 = await sha256File(tmpArchivePath);
              if (actualSha256 !== expectedSha256) {
                rmSync(tmpArchivePath, { force: true });
                const mismatchErr = new Error(
                  `SHA-256 校验失败：期望 ${expectedSha256.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…`,
                );
                this.logs.push(
                  "warn",
                  "neronet",
                  `${sourceTag}校验未通过，准备切换回退源：${mismatchErr.message}`,
                );
                lastCandidateError = mismatchErr;
                continue;
              }
              lastCandidateError = null;
              break;
            } catch (downloadErr) {
              rmSync(tmpArchivePath, { force: true });
              lastCandidateError = downloadErr;
              const errMsg =
                downloadErr instanceof Error ? downloadErr.message : String(downloadErr);
              this.logs.push("warn", "neronet", `${sourceTag}下载失败，尝试下一通道：${errMsg}`);
            }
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
          `${effectiveSpec.fileName} SHA-256 校验通过 (${actualSha256.slice(0, 12)}…)`,
        );
      }

      const targetDir = this.getPlatformDir(platform);
      const archiveBytes = statSync(archivePath).size;
      if (!options?.skipExtract && platform === "win-x64") {
        this.progress = {
          ...this.progress,
          phase: "extracting",
          percent: mapPct(92),
          message: "正在解压至插件隔离目录…",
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
        message: `NeroNet ${effectiveSpec.version} (${platform}) 已就绪`,
      };
      this.logs.push("info", "neronet", `NeroNet ${effectiveSpec.version} (${platform}) 安装完成`);
      return { installedDir: targetDir, archivePath, sha256: actualSha256, source: resolvedSource };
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
        error: msg,
      };
      this.logs.push("error", "neronet", `安装失败：${msg}`);
      throw err;
    }
  }

  /**
   * Searches local offline bundle directories (`PRISMUX_NERONET_BUNDLE_DIR`,
   * plugin-bundled `assets/neronet-runtimes/`, or caller-supplied dirs) for a
   * pre-assembled NeroNet archive and optional `SHA256SUMS.txt`.
   */
  findLocalBundledArchive(
    fileName: string,
    extraDirs?: readonly string[],
  ): { archivePath: string; expectedSha256: string | null } | null {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const candidateDirs = [
      ...(extraDirs ?? []),
      ...(process.env["PRISMUX_NERONET_BUNDLE_DIR"]?.trim()
        ? [process.env["PRISMUX_NERONET_BUNDLE_DIR"].trim()]
        : []),
      resolve(moduleDir, "..", "..", "assets", "neronet-runtimes"),
      resolve(moduleDir, "..", "..", "..", "assets", "neronet-runtimes"),
    ];

    for (const dir of candidateDirs) {
      if (!dir || !isNonSymlinkDirectory(dir)) continue;
      const candidate = resolve(dir, fileName);
      if (!isPathStrictlyInside(candidate, dir) || !isRegularNonSymlinkFile(candidate)) {
        continue;
      }
      let expectedSha256: string | null = null;
      const sumsFile = resolve(dir, "SHA256SUMS.txt");
      if (isPathStrictlyInside(sumsFile, dir) && isRegularNonSymlinkFile(sumsFile)) {
        try {
          const sums = parseSha256Sums(readFileSync(sumsFile, "utf8"));
          expectedSha256 = sums.get(fileName) ?? null;
        } catch {
          // Ignore malformed local SHA256SUMS.txt
        }
      }
      return { archivePath: candidate, expectedSha256 };
    }
    return null;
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
      this.pruneObsoleteDownloadedArchives();
    } catch {
      // Best-effort cleanup
    }
  }

  /**
   * Prunes superseded NeroNet version directories, `.staging-*` directories, and obsolete
   * or `.part` installer archives across all platforms, returning a detailed cleanup report.
   */
  pruneAllStaleArtifacts(): { removedItems: string[]; freedBytes: number } {
    const removedItems: string[] = [];
    let freedBytes = 0;
    try {
      if (!isNonSymlinkDirectory(this.runtimeRoot)) {
        return { removedItems, freedBytes };
      }
      const keepNames = new Set<string>([
        `win-x64-${NERONET_VERSION}`,
        `linux-x64-${NERONET_VERSION}`,
        `linux-x64-with-node-${NERONET_VERSION}`,
      ]);
      for (const name of readdirSync(this.runtimeRoot)) {
        const full = resolve(this.runtimeRoot, name);
        if (!isPathStrictlyInside(full, this.runtimeRoot) || !isNonSymlinkDirectory(full)) {
          continue;
        }
        if (NERONET_STAGING_NAME_RE.test(name)) {
          rmSync(full, { recursive: true, force: true });
          removedItems.push(`runtimes/neronet/${name}/`);
          continue;
        }
        const match = NERONET_VERSION_DIR_RE.exec(name);
        if (match && !keepNames.has(name)) {
          rmSync(full, { recursive: true, force: true });
          removedItems.push(`runtimes/neronet/${name}/`);
        }
      }
      const archiveCleanup = this.pruneObsoleteDownloadedArchives();
      removedItems.push(...archiveCleanup.removedItems);
      freedBytes += archiveCleanup.freedBytes;
    } catch {
      // Best-effort cleanup
    }
    return { removedItems, freedBytes };
  }

  private pruneObsoleteDownloadedArchives(): { removedItems: string[]; freedBytes: number } {
    const removedItems: string[] = [];
    let freedBytes = 0;
    const downloadsDir = resolve(this.runtimeRoot, "downloads");
    if (!isNonSymlinkDirectory(downloadsDir)) {
      return { removedItems, freedBytes };
    }
    const currentArchiveNames = new Set(
      Object.values(NERONET_RELEASE_ASSETS).map((a) => a.fileName),
    );
    for (const entry of readdirSync(downloadsDir)) {
      if (!NERONET_ARCHIVE_NAME_RE.test(entry)) continue;
      // Keep active version Linux tarballs unless `.part`; remove older versions and already-installed win zip
      const isPart = entry.endsWith(".part");
      const isObsoleteVersion = !currentArchiveNames.has(entry);
      const isConsumedWinZip =
        entry === NERONET_RELEASE_ASSETS["win-x64"].fileName && this.isWinInstalled();
      if (!isPart && !isObsoleteVersion && !isConsumedWinZip) {
        continue;
      }
      const full = resolve(downloadsDir, entry);
      if (isPathStrictlyInside(full, downloadsDir) && isRegularNonSymlinkFile(full)) {
        try {
          freedBytes += statSync(full).size;
          rmSync(full, { force: true });
          removedItems.push(`downloads/${entry}`);
        } catch {
          // Ignore locked archive
        }
      }
    }
    removeEmptyDirSafely(downloadsDir, this.runtimeRoot);
    return { removedItems, freedBytes };
  }

  private async extractZipArchive(zipPath: string, targetDir: string): Promise<void> {
    if (!isPathStrictlyInside(targetDir, this.runtimeRoot)) {
      throw new Error(
        `Refusing unsafe NeroNet extraction target outside runtimeRoot: ${targetDir}`,
      );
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
            `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedStaging}' -Force`,
          ],
          { windowsHide: true, timeout: 120_000 },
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
