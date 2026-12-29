import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import type {
  UpdateAssetInfo,
  UpdateDownloadProgress,
  UpdateDownloadResult,
  UpdatePolicyConfig,
  UpdateSourceId,
} from "@prismux/protocol";
import {
  extract7zArchiveAsync,
  findExtractedExeFileAsync,
  inspect7zArchiveListingAsync,
  isStrictlyInsideDirAsync,
} from "./updaterArchive.js";
import {
  closeWriteStream,
  computeFileSha256,
  endWriteStream,
  getFileSizeIfExistsAsync,
  isRetryableDownloadError,
  openHttpWithRedirects,
  parseContentRangeHeader,
  publishFileAsync,
  sleepMs,
  writeChunkToStream,
} from "./updaterHttp.js";
import {
  DEFAULT_STREAM_STALL_TIMEOUT_MS,
  DOWNLOAD_PROGRESS_MAX_PERCENT,
  DYNAMIC_RANGE_CHUNK_BYTES,
  FILE_WRITE_HIGH_WATER_MARK,
  HEAD_SIZE_PROBE_TIMEOUT_MS,
  RetryableTransferError,
  SINGLE_ASSET_RANGE_CONCURRENCY,
  SINGLE_ASSET_RANGE_MIN_BYTES,
  SPLIT_EXTRACT_END_PERCENT,
  SPLIT_PART_CONCURRENCY,
  UpdateHttpError,
  UpdateIntegrityError,
  VERIFY_MAX_PERCENT,
  computeWeightedDownloadPercent,
  decodeProcessOutputSafely,
  formatLogBytes,
  formatLogSpeed,
  parsePositiveIntegerHeader,
  requireValidSha256,
  roundPercent1,
  sanitizeAssetFileName,
  unrefTimerHandle,
  type AppUpdaterTimerApi,
  type UpdaterHttpSecurityOptions,
  type UpdaterLogCallback,
} from "./updaterTypes.js";

export interface UpdaterDownloadContext {
  readonly maxRedirects: number;
  readonly timers: AppUpdaterTimerApi;
  getPolicy(): UpdatePolicyConfig;
  getHttpSecurityOptions(): UpdaterHttpSecurityOptions;
  resolveSourceUrl(rawUrl: string, source: UpdateSourceId): string;
  resolve7zaPathAsync(): Promise<string | null>;
  appendProgressLog: UpdaterLogCallback;
}

export interface ExecuteAssetDownloadParams {
  asset: UpdateAssetInfo;
  expectedSha256: string;
  version: string;
  destDir: string;
  targetPath: string;
  partPath: string;
  usedFallbackSource: boolean;
  maxRetries: number;
  retryDelaysMs: number[];
  onProgress: (progress: UpdateDownloadProgress) => void;
}

async function probeRemoteAssetCapabilities(
  ctx: UpdaterDownloadContext,
  url: string,
): Promise<{
  sizeBytes: number | null;
  acceptsRanges: boolean;
  finalUrl: string;
}> {
  const headTimeoutMs = Math.min(ctx.getPolicy().timeoutMs, HEAD_SIZE_PROBE_TIMEOUT_MS);
  try {
    const response = await openHttpWithRedirects(
      url,
      {},
      headTimeoutMs,
      ctx.maxRedirects,
      "HEAD",
      true,
      ctx.getHttpSecurityOptions(),
    );
    response.stream.resume();
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return { sizeBytes: null, acceptsRanges: false, finalUrl: url };
    }
    const acceptRangesHeader = response.headers["accept-ranges"];
    const acceptRangesStr = Array.isArray(acceptRangesHeader)
      ? acceptRangesHeader.join(",").toLowerCase()
      : String(acceptRangesHeader ?? "").toLowerCase();
    const acceptsRanges = acceptRangesStr.includes("bytes");
    const fromLength = parsePositiveIntegerHeader(response.headers["content-length"]);
    if (fromLength !== null) {
      return { sizeBytes: fromLength, acceptsRanges, finalUrl: response.finalUrl };
    }
    const contentRange = parseContentRangeHeader(response.headers["content-range"]);
    if (
      contentRange !== null &&
      contentRange.total !== null &&
      Number.isSafeInteger(contentRange.total) &&
      contentRange.total > 0
    ) {
      return { sizeBytes: contentRange.total, acceptsRanges: true, finalUrl: response.finalUrl };
    }
    return { sizeBytes: null, acceptsRanges, finalUrl: response.finalUrl };
  } catch {
    return { sizeBytes: null, acceptsRanges: false, finalUrl: url };
  }
}

async function probeRemoteAssetSize(
  ctx: UpdaterDownloadContext,
  url: string,
): Promise<number | null> {
  const info = await probeRemoteAssetCapabilities(ctx, url);
  return info.sizeBytes;
}

async function streamDownloadFileWithResume(
  ctx: UpdaterDownloadContext,
  params: {
    url: string;
    partPath: string;
    expectedSizeHint: number | null;
    maxRetries: number;
    retryDelaysMs: number[];
    onChunkProgress: (bytesWrittenTotal: number, fileTotalHint: number | null) => void;
    checkCompleteDigest?: string;
  },
): Promise<{ bytes: number; resumedFromBytes: number }> {
  let resumedFromBytes = 0;
  const maxProgressResumes = 24;
  let consecutiveNoProgressFailures = 0;
  let totalProgressResumes = 0;

  while (true) {
    let bytesWrittenThisAttempt = 0;
    try {
      const existingSize = (await getFileSizeIfExistsAsync(params.partPath)) ?? 0;
      const headers: Record<string, string> = {};
      if (existingSize > 0) {
        headers["range"] = `bytes=${existingSize}-`;
      }

      const timeoutMs = ctx.getPolicy().timeoutMs;
      const response = await openHttpWithRedirects(
        params.url,
        headers,
        timeoutMs,
        ctx.maxRedirects,
        "GET",
        true,
        ctx.getHttpSecurityOptions(),
      );

      if (response.statusCode === 416) {
        response.stream.resume();
        const currentPartSize = await getFileSizeIfExistsAsync(params.partPath);
        if (currentPartSize !== null) {
          if (params.checkCompleteDigest !== undefined) {
            const checkExisting = await computeFileSha256(params.partPath);
            if (checkExisting.sha256 === params.checkCompleteDigest) {
              params.onChunkProgress(checkExisting.bytes, checkExisting.bytes);
              return {
                bytes: checkExisting.bytes,
                resumedFromBytes: checkExisting.bytes,
              };
            }
          } else if (params.expectedSizeHint !== null && existingSize === params.expectedSizeHint) {
            params.onChunkProgress(existingSize, existingSize);
            return {
              bytes: existingSize,
              resumedFromBytes: existingSize,
            };
          }
          await NodeFSP.rm(params.partPath, { force: true });
        }
        throw new RetryableTransferError("Server returned 416; restarting from byte 0.");
      }

      if (response.statusCode !== 200 && response.statusCode !== 206) {
        response.stream.resume();
        throw new UpdateHttpError(response.statusCode, params.url);
      }

      const contentRange = parseContentRangeHeader(response.headers["content-range"]);
      let appendMode = false;
      let currentOffset = 0;
      if (response.statusCode === 206 && existingSize > 0) {
        if (contentRange !== null && contentRange.start !== existingSize) {
          response.stream.resume();
          await NodeFSP.rm(params.partPath, { force: true });
          throw new RetryableTransferError(
            `Content-Range start ${contentRange.start} mismatched offset ${existingSize}.`,
          );
        }
        appendMode = true;
        currentOffset = existingSize;
        if (resumedFromBytes === 0) {
          resumedFromBytes = existingSize;
        }
      }

      const parsedContentLength = parsePositiveIntegerHeader(response.headers["content-length"]);
      const parsedContentRangeTotal =
        contentRange !== null &&
        contentRange.total !== null &&
        Number.isSafeInteger(contentRange.total) &&
        contentRange.total > 0
          ? contentRange.total
          : null;
      const totalBytesForProgress =
        parsedContentLength !== null
          ? currentOffset + parsedContentLength
          : parsedContentRangeTotal !== null
            ? parsedContentRangeTotal
            : params.expectedSizeHint;

      params.onChunkProgress(currentOffset, totalBytesForProgress);

      const writeStream = NodeFS.createWriteStream(params.partPath, {
        flags: appendMode ? "a" : "w",
        highWaterMark: FILE_WRITE_HIGH_WATER_MARK,
      });

      let streamError: unknown = null;
      const stallTimeoutMs =
        timeoutMs < 5_000 ? timeoutMs : Math.max(timeoutMs * 2, DEFAULT_STREAM_STALL_TIMEOUT_MS);
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const armStallWatchdog = () => {
        if (stallTimer !== null) {
          ctx.timers.clearTimeout(stallTimer);
        }
        stallTimer = ctx.timers.setTimeout(() => {
          response.stream.destroy(
            new RetryableTransferError(
              `Download stream stalled for ${stallTimeoutMs}ms with 0 bytes (${params.url}).`,
            ),
          );
        }, stallTimeoutMs);
      };

      try {
        armStallWatchdog();
        for await (const chunk of response.stream) {
          armStallWatchdog();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          if (buf.length === 0) {
            continue;
          }
          await writeChunkToStream(writeStream, buf);
          bytesWrittenThisAttempt += buf.length;
          params.onChunkProgress(currentOffset + bytesWrittenThisAttempt, totalBytesForProgress);
        }
      } catch (err) {
        streamError = err;
      } finally {
        if (stallTimer !== null) {
          ctx.timers.clearTimeout(stallTimer);
          stallTimer = null;
        }
      }

      if (streamError !== null) {
        await closeWriteStream(writeStream);
        throw streamError;
      }

      await endWriteStream(writeStream);

      if (!response.stream.complete) {
        throw new RetryableTransferError(
          `Download stream aborted prematurely (${bytesWrittenThisAttempt} bytes received).`,
        );
      }

      if (parsedContentLength !== null && bytesWrittenThisAttempt !== parsedContentLength) {
        throw new RetryableTransferError(
          `Truncated response body: expected ${parsedContentLength} bytes, got ${bytesWrittenThisAttempt}.`,
        );
      }

      const finalSize =
        (await getFileSizeIfExistsAsync(params.partPath)) ??
        currentOffset + bytesWrittenThisAttempt;
      params.onChunkProgress(finalSize, totalBytesForProgress ?? finalSize);
      return { bytes: finalSize, resumedFromBytes };
    } catch (error) {
      if (isRetryableDownloadError(error)) {
        if (bytesWrittenThisAttempt > 0 && totalProgressResumes < maxProgressResumes) {
          consecutiveNoProgressFailures = 0;
          totalProgressResumes += 1;
          const resumeDelayMs = Math.min(800, params.retryDelaysMs[0] ?? 500);
          await sleepMs(resumeDelayMs);
          continue;
        }
        if (consecutiveNoProgressFailures < params.maxRetries) {
          const delayMs =
            params.retryDelaysMs[
              Math.min(consecutiveNoProgressFailures, params.retryDelaysMs.length - 1)
            ] ?? 200;
          consecutiveNoProgressFailures += 1;
          await sleepMs(delayMs);
          continue;
        }
      }
      throw error;
    }
  }
}

async function downloadRangeSegmentWithResume(
  ctx: UpdaterDownloadContext,
  params: {
    url: string;
    fallbackUrl?: string;
    segPath: string;
    rangeStart: number;
    rangeEnd: number;
    maxRetries: number;
    retryDelaysMs: number[];
    agent?: NodeHttp.Agent | NodeHttps.Agent;
    onProgress: (writtenBytes: number) => void;
  },
): Promise<number> {
  const expectedSegBytes = params.rangeEnd - params.rangeStart + 1;
  let activeUrl = params.url;
  const timeoutMs = ctx.getPolicy().timeoutMs;

  for (let attempt = 0; attempt <= params.maxRetries; attempt += 1) {
    try {
      const existing = (await getFileSizeIfExistsAsync(params.segPath)) ?? 0;
      if (existing === expectedSegBytes) {
        params.onProgress(expectedSegBytes);
        return expectedSegBytes;
      }
      const offsetInSeg = existing > 0 && existing < expectedSegBytes ? existing : 0;
      if (existing > expectedSegBytes) {
        await NodeFSP.rm(params.segPath, { force: true });
      }
      const reqStart = params.rangeStart + offsetInSeg;
      const response = await openHttpWithRedirects(
        activeUrl,
        { range: `bytes=${reqStart}-${params.rangeEnd}` },
        timeoutMs,
        ctx.maxRedirects,
        "GET",
        true,
        ctx.getHttpSecurityOptions(),
        params.agent,
      );
      if (
        (response.statusCode === 403 || response.statusCode === 404) &&
        params.fallbackUrl &&
        activeUrl !== params.fallbackUrl
      ) {
        response.stream.resume();
        activeUrl = params.fallbackUrl;
        throw new RetryableTransferError(
          `Signed URL returned ${response.statusCode}; refreshing redirect.`,
        );
      }
      if (response.statusCode !== 206) {
        response.stream.resume();
        if (
          response.statusCode === 408 ||
          response.statusCode === 429 ||
          response.statusCode >= 500
        ) {
          throw new RetryableTransferError(
            `Range segment got transient HTTP ${response.statusCode}`,
          );
        }
        throw new Error(`Range segment expected HTTP 206, got ${response.statusCode}`);
      }
      const contentRange = parseContentRangeHeader(response.headers["content-range"]);
      if (contentRange !== null && contentRange.start !== reqStart) {
        response.stream.resume();
        throw new RetryableTransferError(
          `Segment Content-Range start ${contentRange.start} mismatched ${reqStart}.`,
        );
      }

      const writeStream = NodeFS.createWriteStream(params.segPath, {
        flags: offsetInSeg > 0 ? "a" : "w",
        highWaterMark: FILE_WRITE_HIGH_WATER_MARK,
      });
      let bytesWrittenThisAttempt = 0;
      let streamError: unknown = null;
      const stallTimeoutMs =
        timeoutMs < 5_000 ? timeoutMs : Math.max(timeoutMs * 2, DEFAULT_STREAM_STALL_TIMEOUT_MS);
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const armStallWatchdog = () => {
        if (stallTimer !== null) {
          ctx.timers.clearTimeout(stallTimer);
        }
        stallTimer = ctx.timers.setTimeout(() => {
          response.stream.destroy(
            new RetryableTransferError(
              `Range segment stalled for ${stallTimeoutMs}ms (${activeUrl}).`,
            ),
          );
        }, stallTimeoutMs);
      };

      try {
        armStallWatchdog();
        for await (const chunk of response.stream) {
          armStallWatchdog();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          if (buf.length === 0) continue;
          await writeChunkToStream(writeStream, buf);
          bytesWrittenThisAttempt += buf.length;
          params.onProgress(offsetInSeg + bytesWrittenThisAttempt);
        }
      } catch (err) {
        streamError = err;
      } finally {
        if (stallTimer !== null) {
          ctx.timers.clearTimeout(stallTimer);
          stallTimer = null;
        }
      }

      if (streamError !== null) {
        await closeWriteStream(writeStream);
        throw streamError;
      }
      await endWriteStream(writeStream);

      const totalSeg = offsetInSeg + bytesWrittenThisAttempt;
      if (!response.stream.complete || totalSeg !== expectedSegBytes) {
        throw new RetryableTransferError(
          `Truncated range segment: expected ${expectedSegBytes} bytes, got ${totalSeg}.`,
        );
      }
      params.onProgress(totalSeg);
      return totalSeg;
    } catch (error) {
      if (attempt < params.maxRetries && isRetryableDownloadError(error)) {
        const delayMs =
          params.retryDelaysMs[Math.min(attempt, params.retryDelaysMs.length - 1)] ?? 1_000;
        await sleepMs(delayMs);
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Exhausted retries for range segment ${params.rangeStart}-${params.rangeEnd}`);
}

async function tryParallelRangeDownload(
  ctx: UpdaterDownloadContext,
  params: {
    url: string;
    partPath: string;
    expectedSizeHint: number | null;
    maxRetries: number;
    retryDelaysMs: number[];
    onChunkProgress: (bytesWrittenTotal: number, fileTotalHint: number | null) => void;
  },
): Promise<{ bytes: number; resumedFromBytes: number } | null> {
  const existingPartSize = await getFileSizeIfExistsAsync(params.partPath);
  if (existingPartSize !== null && existingPartSize > 0) {
    // 已存在单流 .part 续传文件时，沿用单流断点续传
    return null;
  }
  const hint = params.expectedSizeHint;
  if (hint !== null && hint < SINGLE_ASSET_RANGE_MIN_BYTES) {
    return null;
  }
  const probe = await probeRemoteAssetCapabilities(ctx, params.url);
  const totalBytes = probe.sizeBytes ?? hint;
  if (!probe.acceptsRanges || totalBytes === null || totalBytes < SINGLE_ASSET_RANGE_MIN_BYTES) {
    return null;
  }

  const chunkCount = Math.ceil(totalBytes / DYNAMIC_RANGE_CHUNK_BYTES);
  const segPaths: string[] = Array.from(
    { length: chunkCount },
    (_, idx) => `${params.partPath}.seg${idx}`,
  );
  const segProgress: number[] = Array.from({ length: chunkCount }, () => 0);
  let directUrl = probe.finalUrl || params.url;
  const isHttps = directUrl.startsWith("https:");
  const poolAgent = isHttps
    ? new NodeHttps.Agent({ keepAlive: true, maxSockets: SINGLE_ASSET_RANGE_CONCURRENCY + 4 })
    : new NodeHttp.Agent({ keepAlive: true, maxSockets: SINGLE_ASSET_RANGE_CONCURRENCY + 4 });

  let maxReportedBytes = 0;
  const reportAggregate = () => {
    const sum = segProgress.reduce((a, b) => a + b, 0);
    if (sum > maxReportedBytes) {
      maxReportedBytes = sum;
    }
    params.onChunkProgress(maxReportedBytes, totalBytes);
  };

  const cleanupSegmentsAsync = async () => {
    await Promise.all(
      segPaths.map((segPath) =>
        NodeFSP.rm(segPath, { force: true }).catch(() => {
          // 忽略分片清理失败
        }),
      ),
    );
  };

  const runQueuePass = async (
    queue: number[],
    concurrency: number,
    urlForPass: string,
  ): Promise<number[]> => {
    let cursor = 0;
    const failed: number[] = [];
    const workerCount = Math.min(concurrency, queue.length);
    const runChunkWorker = async () => {
      while (cursor < queue.length) {
        const idx = queue[cursor]!;
        cursor += 1;
        const rangeStart = idx * DYNAMIC_RANGE_CHUNK_BYTES;
        const rangeEnd = Math.min(totalBytes - 1, rangeStart + DYNAMIC_RANGE_CHUNK_BYTES - 1);
        try {
          await downloadRangeSegmentWithResume(ctx, {
            url: urlForPass,
            fallbackUrl: params.url,
            segPath: segPaths[idx]!,
            rangeStart,
            rangeEnd,
            maxRetries: params.maxRetries,
            retryDelaysMs: params.retryDelaysMs,
            agent: poolAgent,
            onProgress: (written) => {
              segProgress[idx] = written;
              reportAggregate();
            },
          });
        } catch {
          failed.push(idx);
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runChunkWorker()));
    return failed;
  };

  try {
    const allChunks = Array.from({ length: chunkCount }, (_, i) => i);
    let failedChunks = await runQueuePass(allChunks, SINGLE_ASSET_RANGE_CONCURRENCY, directUrl);

    for (let round = 0; round < 2 && failedChunks.length > 0; round += 1) {
      await sleepMs(1_200 * (round + 1));
      const refreshed = await probeRemoteAssetCapabilities(ctx, params.url);
      directUrl = refreshed.finalUrl || params.url;
      failedChunks = await runQueuePass(failedChunks, 2, directUrl);
    }

    if (failedChunks.length > 0) {
      throw new Error(
        `Parallel range download still missing ${failedChunks.length}/${chunkCount} chunks after recovery.`,
      );
    }

    const merged = NodeFS.createWriteStream(params.partPath, {
      flags: "w",
      highWaterMark: FILE_WRITE_HIGH_WATER_MARK,
    });
    try {
      for (const segPath of segPaths) {
        const reader = NodeFS.createReadStream(segPath, {
          highWaterMark: FILE_WRITE_HIGH_WATER_MARK,
        });
        for await (const chunk of reader) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
          await writeChunkToStream(merged, buf);
        }
      }
      await endWriteStream(merged);
    } catch (mergeErr) {
      await closeWriteStream(merged);
      await NodeFSP.rm(params.partPath, { force: true });
      throw mergeErr;
    } finally {
      await cleanupSegmentsAsync();
    }

    const finalSize = (await NodeFSP.stat(params.partPath)).size;
    params.onChunkProgress(finalSize, totalBytes);
    return { bytes: finalSize, resumedFromBytes: 0 };
  } catch {
    await cleanupSegmentsAsync();
    return null;
  } finally {
    poolAgent.destroy();
  }
}

async function downloadAndVerifySingleAsset(
  ctx: UpdaterDownloadContext,
  params: ExecuteAssetDownloadParams,
): Promise<UpdateDownloadResult> {
  const effectiveDownloadUrl = ctx.resolveSourceUrl(params.asset.downloadUrl, params.asset.source);

  let lastDownloadPercent = 0;
  let lastLoggedPercentBucket = -1;
  let lastLogSampleAt = Date.now();
  let lastLogSampleBytes = 0;
  ctx.appendProgressLog(
    "info",
    "downloading",
    `开始下载 ${params.asset.name}（来源：${params.asset.source === "gitee" ? "Gitee" : "GitHub"}${params.asset.sizeBytes ? `，大小 ${formatLogBytes(params.asset.sizeBytes)}` : ""}）`,
    { emit: true },
  );
  const handleChunkProgress = (bytesDownloaded: number, totalBytes: number | null) => {
    const rawPercent = computeWeightedDownloadPercent(
      bytesDownloaded,
      totalBytes,
      DOWNLOAD_PROGRESS_MAX_PERCENT,
    );
    const percent = rawPercent !== null ? Math.max(lastDownloadPercent, rawPercent) : null;
    if (percent !== null) {
      lastDownloadPercent = percent;
    }
    const now = Date.now();
    const bucket = percent !== null ? Math.floor(percent / 15) : -1;
    if (
      (bucket > lastLoggedPercentBucket && bucket > 0) ||
      (now - lastLogSampleAt >= 2_500 && bytesDownloaded > lastLogSampleBytes)
    ) {
      const dtSec = Math.max(0.05, (now - lastLogSampleAt) / 1000);
      const speedText = formatLogSpeed((bytesDownloaded - lastLogSampleBytes) / dtSec);
      lastLoggedPercentBucket = Math.max(lastLoggedPercentBucket, bucket);
      lastLogSampleAt = now;
      lastLogSampleBytes = bytesDownloaded;
      ctx.appendProgressLog(
        "info",
        "downloading",
        `下载进度 ${percent !== null ? `${Math.round(percent)}%` : "传输中"} · ${formatLogBytes(bytesDownloaded)}${totalBytes ? ` / ${formatLogBytes(totalBytes)}` : ""}${speedText ? ` (${speedText})` : ""}`,
      );
    }
    params.onProgress({
      stage: "downloading",
      phase: "downloading",
      bytesDownloaded,
      totalBytes,
      percent,
      source: params.asset.source,
      partName: params.asset.name,
      message: `正在下载 ${params.asset.name}...`,
      updatedAt: now,
    });
  };

  const parallelTransfer = await tryParallelRangeDownload(ctx, {
    url: effectiveDownloadUrl,
    partPath: params.partPath,
    expectedSizeHint: params.asset.sizeBytes ?? null,
    maxRetries: params.maxRetries,
    retryDelaysMs: params.retryDelaysMs,
    onChunkProgress: handleChunkProgress,
  });

  const transfer =
    parallelTransfer ??
    (await streamDownloadFileWithResume(ctx, {
      url: effectiveDownloadUrl,
      partPath: params.partPath,
      expectedSizeHint: params.asset.sizeBytes ?? null,
      maxRetries: params.maxRetries,
      retryDelaysMs: params.retryDelaysMs,
      checkCompleteDigest: params.expectedSha256,
      onChunkProgress: handleChunkProgress,
    }));

  if ((await getFileSizeIfExistsAsync(params.partPath)) === null) {
    throw new Error(`Partial update file missing after download: ${params.partPath}`);
  }

  const verifyTotalBytes = params.asset.sizeBytes ?? transfer.bytes;
  ctx.appendProgressLog(
    "info",
    "verifying",
    `下载完成（${formatLogBytes(transfer.bytes)}），正在执行 SHA-256 完整性校验…`,
  );
  let lastVerifyPercent = DOWNLOAD_PROGRESS_MAX_PERCENT;
  const computed = await computeFileSha256(params.partPath, (hashedBytes, totalHashBytes) => {
    const frac = totalHashBytes > 0 ? Math.max(0, Math.min(1, hashedBytes / totalHashBytes)) : 1;
    const candidate = roundPercent1(
      DOWNLOAD_PROGRESS_MAX_PERCENT + frac * (VERIFY_MAX_PERCENT - DOWNLOAD_PROGRESS_MAX_PERCENT),
      DOWNLOAD_PROGRESS_MAX_PERCENT,
      VERIFY_MAX_PERCENT,
    );
    const percent = Math.max(lastVerifyPercent, candidate);
    lastVerifyPercent = percent;
    params.onProgress({
      stage: "verifying",
      phase: "verifying",
      bytesDownloaded: transfer.bytes,
      totalBytes: verifyTotalBytes,
      percent,
      source: params.asset.source,
      partName: params.asset.name,
      message: "正在执行 SHA-256 完整性校验...",
      updatedAt: Date.now(),
    });
  });
  if (computed.sha256 !== params.expectedSha256) {
    await NodeFSP.rm(params.partPath, { force: true });
    throw new UpdateIntegrityError(params.asset.name, params.expectedSha256, computed.sha256);
  }

  await NodeFSP.rm(params.targetPath, { force: true });
  await publishFileAsync(params.partPath, params.targetPath);

  return {
    downloadedAt: Date.now(),
    version: params.version,
    assetName: params.asset.name,
    filePath: params.targetPath,
    bytesDownloaded: computed.bytes,
    totalBytes: params.asset.sizeBytes ?? computed.bytes,
    resumedFromBytes: transfer.resumedFromBytes,
    sha256: computed.sha256,
    verified: true,
    sourceUsed: params.asset.source,
    usedFallbackSource: params.usedFallbackSource,
    downloadUrl: effectiveDownloadUrl,
    packageKind: params.asset.kind,
  };
}

async function downloadAndExtractSplit7zAsset(
  ctx: UpdaterDownloadContext,
  params: ExecuteAssetDownloadParams,
): Promise<UpdateDownloadResult> {
  const parts = params.asset.parts ?? [];
  if (parts.length === 0) {
    throw new Error(`Split-7z update asset "${params.asset.name}" contains no archive parts.`);
  }

  // 安全前置门禁：每个 .7z.001..N 分卷在下载与调用 7za.exe 前都必须具备合法 64 位 SHA-256。
  const expectedPartShas: string[] = parts.map((part) =>
    requireValidSha256(part.sha256, part.name),
  );

  const sevenZipExe = await ctx.resolve7zaPathAsync();
  if (!sevenZipExe) {
    throw new Error(
      "未找到受信任的 7za.exe，无法重组 Gitee 分卷安装包。请使用内置 resources/tools/7za.exe 或设置绝对路径 PRISMUX_7ZA_PATH。",
    );
  }

  const expectedExeName = sanitizeAssetFileName(params.asset.expectedExeName ?? params.asset.name);
  const workHash = NodeCrypto.createHash("sha256")
    .update(`${params.version}:${expectedExeName}:${params.expectedSha256}`)
    .digest("hex")
    .slice(0, 12);
  const workDir = NodePath.join(params.destDir, `.split-work-${workHash}`);
  const extractDir = NodePath.join(workDir, "extracted");
  await NodeFSP.mkdir(workDir, { recursive: true });

  const knownPartSizes: Array<number | null> = parts.map((p) =>
    typeof p.size === "number" && Number.isFinite(p.size) && p.size > 0 ? p.size : null,
  );

  const computeTotalArchiveBytes = (): number | null => {
    if (knownPartSizes.every((size): size is number => size !== null && size > 0)) {
      return knownPartSizes.reduce((sum, size) => sum + size, 0);
    }
    if (
      typeof params.asset.totalBytes === "number" &&
      Number.isFinite(params.asset.totalBytes) &&
      params.asset.totalBytes > 0
    ) {
      return params.asset.totalBytes;
    }
    return null;
  };

  // 对缺失体积元数据的分卷并发执行轻量 HEAD 探测
  if (computeTotalArchiveBytes() === null) {
    const missingIndices: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (knownPartSizes[i] === null) {
        missingIndices.push(i);
      }
    }
    if (missingIndices.length > 0) {
      await Promise.all(
        missingIndices.map(async (idx) => {
          const part = parts[idx]!;
          const probeUrl = part.effectiveUrl ?? ctx.resolveSourceUrl(part.url, params.asset.source);
          const probedSize = await probeRemoteAssetSize(ctx, probeUrl);
          if (probedSize !== null) {
            knownPartSizes[idx] = probedSize;
          }
        }),
      );
    }
  }

  let totalArchiveBytes = computeTotalArchiveBytes();
  let totalResumedBytes = 0;
  let lastDownloadPercent = 0;
  let maxReportedBytes = 0;
  const partDownloadedBytes: number[] = Array.from({ length: parts.length }, () => 0);
  const partCompleted: boolean[] = Array.from({ length: parts.length }, () => false);
  const downloadedPartPaths: string[] = Array.from({ length: parts.length }, () => "");
  const pendingIndices: number[] = [];

  const emitSplitAggregateProgress = (
    _activePartIndex: number,
    activePartName: string,
    customMessage?: string,
  ) => {
    const aggregateBytes = partDownloadedBytes.reduce((sum, n) => sum + n, 0);
    if (aggregateBytes > maxReportedBytes) {
      maxReportedBytes = aggregateBytes;
    }
    const completedCount = partCompleted.filter(Boolean).length;
    let weightedPercent: number;
    if (totalArchiveBytes !== null && totalArchiveBytes > 0) {
      weightedPercent = roundPercent1(
        (maxReportedBytes / totalArchiveBytes) * DOWNLOAD_PROGRESS_MAX_PERCENT,
        0,
        DOWNLOAD_PROGRESS_MAX_PERCENT,
      );
    } else {
      let sumFrac = 0;
      for (let idx = 0; idx < parts.length; idx += 1) {
        if (partCompleted[idx]) {
          sumFrac += 1;
        } else {
          const pTotal = knownPartSizes[idx] ?? null;
          const pBytes = partDownloadedBytes[idx] ?? 0;
          sumFrac +=
            pTotal !== null && pTotal > 0
              ? Math.max(0, Math.min(1, pBytes / pTotal))
              : pBytes > 0
                ? Math.min(0.95, 1 - 1 / (1 + pBytes / (32 * 1024 * 1024)))
                : 0;
        }
      }
      weightedPercent = roundPercent1(
        (sumFrac / Math.max(1, parts.length)) * DOWNLOAD_PROGRESS_MAX_PERCENT,
        0,
        DOWNLOAD_PROGRESS_MAX_PERCENT,
      );
    }
    const percent = Math.max(lastDownloadPercent, weightedPercent);
    lastDownloadPercent = percent;
    const concurrentRemaining = parts.length - completedCount;
    const activeWorkers = Math.min(SPLIT_PART_CONCURRENCY, Math.max(1, concurrentRemaining));
    const stableCurrentPart = Math.min(
      parts.length,
      completedCount + (concurrentRemaining > 0 ? 1 : 0),
    );
    params.onProgress({
      stage: "downloading",
      phase: "downloading",
      bytesDownloaded: maxReportedBytes,
      totalBytes: totalArchiveBytes,
      percent,
      source: params.asset.source,
      currentPart: stableCurrentPart,
      totalParts: parts.length,
      ...(activeWorkers > 1 ? {} : { partName: activePartName }),
      message:
        customMessage ??
        (activeWorkers > 1
          ? `正在 ${activeWorkers} 路并发下载安装包（已完成 ${completedCount}/${parts.length} 卷）`
          : `正在并发补齐最后分卷（已完成 ${completedCount}/${parts.length} 卷）`),
      updatedAt: Date.now(),
    });
  };

  // Phase 1：复用本地已完成且体积 + SHA-256 吻合的分卷
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const safePartName = sanitizeAssetFileName(part.name);
    const finalPartPath = NodePath.join(workDir, safePartName);
    const expectedPartSize = knownPartSizes[i] ?? null;

    let canReusePart = false;
    const existingFinalSize = await getFileSizeIfExistsAsync(finalPartPath);
    if (
      existingFinalSize !== null &&
      expectedPartSize !== null &&
      existingFinalSize === expectedPartSize
    ) {
      const cachedCheck = await computeFileSha256(finalPartPath);
      if (cachedCheck.sha256 === expectedPartShas[i]) {
        canReusePart = true;
      } else {
        await NodeFSP.rm(finalPartPath, { force: true });
      }
    }
    if (canReusePart && expectedPartSize !== null) {
      partDownloadedBytes[i] = expectedPartSize;
      partCompleted[i] = true;
      totalResumedBytes += expectedPartSize;
      downloadedPartPaths[i] = finalPartPath;
      emitSplitAggregateProgress(
        i,
        safePartName,
        `已复用分卷 ${i + 1}/${parts.length} (${safePartName})`,
      );
    } else {
      pendingIndices.push(i);
    }
  }

  const downloadSingleSplitPart = async (i: number) => {
    const part = parts[i]!;
    const safePartName = sanitizeAssetFileName(part.name);
    const finalPartPath = NodePath.join(workDir, safePartName);
    const tempPartPath = `${finalPartPath}.part`;
    const effectivePartUrl =
      part.effectiveUrl ?? ctx.resolveSourceUrl(part.url, params.asset.source);
    const expectedPartSize = knownPartSizes[i] ?? null;
    ctx.appendProgressLog(
      "info",
      "downloading",
      `开始下载分卷 [${i + 1}/${parts.length}] ${safePartName}${expectedPartSize ? ` (${formatLogBytes(expectedPartSize)})` : ""}`,
      { emit: true },
    );

    const transfer = await streamDownloadFileWithResume(ctx, {
      url: effectivePartUrl,
      partPath: tempPartPath,
      expectedSizeHint: expectedPartSize,
      maxRetries: params.maxRetries,
      retryDelaysMs: params.retryDelaysMs,
      checkCompleteDigest: expectedPartShas[i],
      onChunkProgress: (partBytes, partTotal) => {
        if (partTotal !== null && Number.isFinite(partTotal) && partTotal > 0) {
          knownPartSizes[i] = partTotal;
          totalArchiveBytes = computeTotalArchiveBytes();
        }
        partDownloadedBytes[i] = partBytes;
        emitSplitAggregateProgress(i, safePartName);
      },
    });

    await NodeFSP.rm(finalPartPath, { force: true });
    await publishFileAsync(tempPartPath, finalPartPath);
    knownPartSizes[i] = transfer.bytes;
    totalArchiveBytes = computeTotalArchiveBytes();
    partDownloadedBytes[i] = transfer.bytes;
    partCompleted[i] = true;
    totalResumedBytes += transfer.resumedFromBytes;
    downloadedPartPaths[i] = finalPartPath;
    const doneCount = partCompleted.filter(Boolean).length;
    ctx.appendProgressLog(
      "success",
      "downloading",
      `分卷 [${i + 1}/${parts.length}] ${safePartName} 下载完成 (${formatLogBytes(transfer.bytes)})`,
      { emit: true },
    );
    emitSplitAggregateProgress(
      i,
      safePartName,
      doneCount >= parts.length
        ? `全部 ${parts.length} 个分卷下载完成，准备校验合并…`
        : `正在并发下载安装包（已完成 ${doneCount}/${parts.length} 卷）`,
    );
  };

  // Phase 2：并发下载剩余分卷（Gitee 限制并发数为 2 以规避 CDN 尾部断流）
  let nextQueueCursor = 0;
  const failedPartIndices: number[] = [];
  const failedPartErrors = new Map<number, unknown>();
  const maxSplitConcurrency =
    params.asset.source === "gitee" ? Math.min(SPLIT_PART_CONCURRENCY, 2) : SPLIT_PART_CONCURRENCY;
  const workerCount = Math.min(maxSplitConcurrency, pendingIndices.length);
  const runWorker = async () => {
    while (nextQueueCursor < pendingIndices.length) {
      const i = pendingIndices[nextQueueCursor]!;
      nextQueueCursor += 1;
      try {
        await downloadSingleSplitPart(i);
      } catch (err) {
        failedPartIndices.push(i);
        failedPartErrors.set(i, err);
      }
    }
  };

  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  // Phase 2.5：针对并发波动失败的个别分卷执行单路稳态补齐
  if (failedPartIndices.length > 0) {
    const recoveryDelayMs = Math.min(1_500, params.retryDelaysMs[0] ?? 1_500);
    await sleepMs(recoveryDelayMs);
    for (const idx of failedPartIndices) {
      const safePartName = sanitizeAssetFileName(parts[idx]!.name);
      emitSplitAggregateProgress(
        idx,
        safePartName,
        `分卷 ${idx + 1}/${parts.length} 连接波动，正在单路稳定补齐…`,
      );
      try {
        await downloadSingleSplitPart(idx);
        failedPartErrors.delete(idx);
      } catch (err) {
        failedPartErrors.set(idx, err);
      }
    }
    if (failedPartErrors.size > 0) {
      const firstErr = failedPartErrors.values().next().value;
      throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
    }
  }

  const completedPartsBytes = partDownloadedBytes.reduce((sum, n) => sum + n, 0);

  // 解压前置门禁 1：逐卷校验 SHA-256，任意篡改立即销毁整个临时目录
  for (let i = 0; i < downloadedPartPaths.length; i += 1) {
    const volPath = downloadedPartPaths[i]!;
    const expectedVolSha = expectedPartShas[i]!;
    const safeVolName = sanitizeAssetFileName(parts[i]!.name);
    const computedVol = await computeFileSha256(volPath);
    if (computedVol.sha256 !== expectedVolSha) {
      await NodeFSP.rm(workDir, { recursive: true, force: true });
      await NodeFSP.rm(params.targetPath, { force: true });
      throw new UpdateIntegrityError(safeVolName, expectedVolSha, computedVol.sha256);
    }
    ctx.appendProgressLog(
      "success",
      "verifying",
      `分卷 [${i + 1}/${downloadedPartPaths.length}] ${safeVolName} SHA-256 校验通过 (${computedVol.sha256.slice(0, 12)}…)`,
      { emit: true },
    );
  }

  const firstVolumePath = downloadedPartPaths[0]!;
  const resolvedTotalBytes = totalArchiveBytes ?? completedPartsBytes;
  const reportExtractProgress = (percent: number, message: string) => {
    params.onProgress({
      stage: "extracting",
      phase: "extracting",
      bytesDownloaded: completedPartsBytes,
      totalBytes: resolvedTotalBytes,
      percent,
      source: params.asset.source,
      currentPart: parts.length,
      totalParts: parts.length,
      partName: expectedExeName,
      message,
      updatedAt: Date.now(),
    });
  };

  // 解压前置门禁 2：`7za l -slt` 校验归档仅包含单个扁平 `.exe`
  ctx.appendProgressLog(
    "info",
    "extracting",
    `执行 7za l -slt 扁平路径安全预检：${NodePath.basename(firstVolumePath)}`,
    { emit: true },
  );
  let listedExeName: string;
  try {
    const listing = await inspect7zArchiveListingAsync(sevenZipExe, firstVolumePath);
    listedExeName = listing.entryPath;
    ctx.appendProgressLog(
      "success",
      "extracting",
      `7za l -slt 扁平路径安全预检通过：${listedExeName}`,
      { emit: true },
    );
  } catch (error) {
    await NodeFSP.rm(workDir, { recursive: true, force: true });
    const errObj = error as { stdout?: Buffer | string; stderr?: Buffer | string };
    const extraStderr = decodeProcessOutputSafely(errObj?.stderr).trim();
    const baseDetail = error instanceof Error ? error.message : String(error);
    const detail =
      extraStderr.length > 0 && !baseDetail.includes(extraStderr)
        ? `${baseDetail} (${extraStderr})`
        : baseDetail;
    ctx.appendProgressLog("error", "extracting", `7za l -slt 安全预检失败：${detail}`, {
      emit: true,
    });
    throw new Error(`分卷 7z 归档安全预检失败（已自动清理残片）：${detail}`, { cause: error });
  }

  reportExtractProgress(
    DOWNLOAD_PROGRESS_MAX_PERCENT,
    `正在使用 7-Zip 无损合并解压 ${expectedExeName}...`,
  );
  ctx.appendProgressLog(
    "info",
    "extracting",
    `启动 7za x 无损合并解压 ${NodePath.basename(firstVolumePath)} -> ${expectedExeName}`,
    { emit: true },
  );

  await NodeFSP.rm(extractDir, { recursive: true, force: true });
  await NodeFSP.mkdir(extractDir, { recursive: true });

  let extractPercent = DOWNLOAD_PROGRESS_MAX_PERCENT;
  const extractHeartbeat = ctx.timers.setInterval(() => {
    if (extractPercent < SPLIT_EXTRACT_END_PERCENT - 1) {
      extractPercent =
        extractPercent < DOWNLOAD_PROGRESS_MAX_PERCENT + 2
          ? DOWNLOAD_PROGRESS_MAX_PERCENT + 2
          : Math.min(SPLIT_EXTRACT_END_PERCENT - 1, extractPercent + 1);
      reportExtractProgress(extractPercent, `正在使用 7-Zip 无损合并解压 ${expectedExeName}...`);
    }
  }, 350);
  unrefTimerHandle(extractHeartbeat);

  try {
    const { stdout: decodedExtract, stderr: rawDecodedErr } = await extract7zArchiveAsync(
      sevenZipExe,
      firstVolumePath,
      extractDir,
    );
    const decodedErr = rawDecodedErr.trim();
    const summaryLines = decodedExtract
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          (/^(Extracting|Everything is Ok|Files:|Size:|Volumes:)/i.test(line) ||
            line.toLowerCase().includes(".exe")),
      )
      .slice(-4);
    for (const line of summaryLines) {
      ctx.appendProgressLog("info", "extracting", `7za: ${line}`);
    }
    if (decodedErr.length > 0) {
      ctx.appendProgressLog("warn", "extracting", `7za stderr: ${decodedErr}`);
    }
    ctx.appendProgressLog("success", "extracting", `7za x 无损合并完成：${expectedExeName}`, {
      emit: true,
    });
  } catch (error) {
    await NodeFSP.rm(workDir, { recursive: true, force: true });
    const errObj = error as { stdout?: Buffer | string; stderr?: Buffer | string };
    const extraStderr = decodeProcessOutputSafely(errObj?.stderr).trim();
    const baseDetail = error instanceof Error ? error.message : String(error);
    const detail =
      extraStderr.length > 0 && !baseDetail.includes(extraStderr)
        ? `${baseDetail} (${extraStderr})`
        : baseDetail;
    ctx.appendProgressLog("error", "extracting", `7za x 解压失败：${detail}`, {
      emit: true,
    });
    throw new Error(`分卷 7z 解压失败（已自动清理残片）：${detail}`, { cause: error });
  } finally {
    ctx.timers.clearInterval(extractHeartbeat);
  }

  const directListedPath = NodePath.join(extractDir, listedExeName);
  let extractedExePath: string | null = null;
  try {
    const directLstat = await NodeFSP.lstat(directListedPath);
    if (
      !directLstat.isSymbolicLink() &&
      directLstat.isFile() &&
      (await isStrictlyInsideDirAsync(directListedPath, extractDir))
    ) {
      extractedExePath = directListedPath;
    }
  } catch {
    extractedExePath = null;
  }
  if (extractedExePath === null) {
    extractedExePath = await findExtractedExeFileAsync(extractDir, expectedExeName);
  }
  if (extractedExePath !== null) {
    let finalLstat;
    try {
      finalLstat = await NodeFSP.lstat(extractedExePath);
    } catch {
      finalLstat = null;
    }
    if (
      finalLstat === null ||
      finalLstat.isSymbolicLink() ||
      !(await isStrictlyInsideDirAsync(extractedExePath, extractDir))
    ) {
      extractedExePath = null;
    }
  }
  if (extractedExePath === null) {
    await NodeFSP.rm(workDir, { recursive: true, force: true });
    throw new Error(`分卷解压后未找到合法的目标安装包 "${expectedExeName}"（已清理临时残片）。`);
  }

  reportExtractProgress(
    SPLIT_EXTRACT_END_PERCENT,
    `分卷合并完成，准备执行 SHA-256 校验 (${expectedExeName})...`,
  );

  let lastVerifyPercent = SPLIT_EXTRACT_END_PERCENT;
  const computed = await computeFileSha256(extractedExePath, (hashedBytes, totalHashBytes) => {
    const frac = totalHashBytes > 0 ? Math.max(0, Math.min(1, hashedBytes / totalHashBytes)) : 1;
    const candidate = roundPercent1(
      SPLIT_EXTRACT_END_PERCENT + frac * (VERIFY_MAX_PERCENT - SPLIT_EXTRACT_END_PERCENT),
      SPLIT_EXTRACT_END_PERCENT,
      VERIFY_MAX_PERCENT,
    );
    const percent = Math.max(lastVerifyPercent, candidate);
    lastVerifyPercent = percent;
    params.onProgress({
      stage: "verifying",
      phase: "verifying",
      bytesDownloaded: completedPartsBytes,
      totalBytes: resolvedTotalBytes,
      percent,
      source: params.asset.source,
      currentPart: parts.length,
      totalParts: parts.length,
      partName: expectedExeName,
      message: `正在校验整包 SHA-256 (${expectedExeName})...`,
      updatedAt: Date.now(),
    });
  });
  if (computed.sha256 !== params.expectedSha256) {
    await NodeFSP.rm(workDir, { recursive: true, force: true });
    await NodeFSP.rm(params.targetPath, { force: true });
    throw new UpdateIntegrityError(expectedExeName, params.expectedSha256, computed.sha256);
  }

  await NodeFSP.rm(params.targetPath, { force: true });
  await publishFileAsync(extractedExePath, params.targetPath);
  await NodeFSP.rm(workDir, { recursive: true, force: true });

  return {
    downloadedAt: Date.now(),
    version: params.version,
    assetName: expectedExeName,
    filePath: params.targetPath,
    bytesDownloaded: completedPartsBytes,
    totalBytes: resolvedTotalBytes,
    resumedFromBytes: totalResumedBytes,
    sha256: computed.sha256,
    verified: true,
    sourceUsed: params.asset.source,
    usedFallbackSource: params.usedFallbackSource,
    downloadUrl: params.asset.effectiveUrl,
    packageKind: "split-7z-exe",
  };
}

export async function executeAssetDownload(
  ctx: UpdaterDownloadContext,
  params: ExecuteAssetDownloadParams,
): Promise<UpdateDownloadResult> {
  if (params.asset.kind === "split-7z-exe") {
    return downloadAndExtractSplit7zAsset(ctx, params);
  }
  return downloadAndVerifySingleAsset(ctx, params);
}
