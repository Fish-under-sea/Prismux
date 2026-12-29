import * as NodeStream from "node:stream";
import { readStreamWithStallWatchdog, requestWithStallWatchdog } from "../stallWatchdog.js";
import type { ConditionalWriteResult, GitHubSyncConfig } from "../types.js";
import { DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STALL_TIMEOUT_MS } from "../types.js";
import {
  resolveConfiguredSecret,
  sha256Hex,
  SyncHttpError,
  type ChannelRuntimeOptions,
  type GitHubAccessProbeResult,
  type GitHubCommitSummary,
  type GitHubDiffFile,
  type GitHubDiffPreview,
  type GitHubRollbackResult,
  type RemoteDownloadResult,
  type RemoteHeadResult,
} from "./channelShared.js";

/**
 * GitHub 私有仓库同步通道（基于 Contents API 的 sha 乐观锁、提交差异预览与历史提交回滚）。
 */
export class GitHubSyncChannel {
  readonly kind = "github" as const;
  private readonly config: GitHubSyncConfig;
  private readonly options: ChannelRuntimeOptions;

  constructor(config: GitHubSyncConfig, options: ChannelRuntimeOptions = {}) {
    this.config = config;
    this.options = options;
  }

  private getApiBaseUrl(): string {
    return (this.config.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  }

  private getDefaultFilePath(filePath?: string): string {
    return (filePath ?? this.config.filePath ?? "vault/prismux-sync.prismux-backup").replace(
      /^\/+/,
      "",
    );
  }

  private getStallTimeoutMs(): number {
    return this.config.stallTimeoutMs ?? this.options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  }

  private getMetadataTimeoutMs(): number {
    return (
      this.config.metadataTimeoutMs ?? this.options.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS
    );
  }

  private encodeRepoPath(filePath: string): string {
    return filePath
      .split("/")
      .filter((s) => s.length > 0)
      .map((s) => encodeURIComponent(s))
      .join("/");
  }

  private async buildHeaders(): Promise<Record<string, string>> {
    const token = await resolveConfiguredSecret(
      this.config.token,
      this.config.tokenRef,
      this.options.resolveSecret,
    );
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Prismux-SyncVault/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token.length > 0) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  private repoUrl(): string {
    const base = this.getApiBaseUrl();
    const encodedOwner = encodeURIComponent(this.config.owner);
    const encodedRepo = encodeURIComponent(this.config.repo);
    return `${base}/repos/${encodedOwner}/${encodedRepo}`;
  }

  private contentsUrl(filePath: string, ref?: string): string {
    const base = this.getApiBaseUrl();
    const encodedOwner = encodeURIComponent(this.config.owner);
    const encodedRepo = encodeURIComponent(this.config.repo);
    const encodedPath = this.encodeRepoPath(filePath);
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    return `${base}/repos/${encodedOwner}/${encodedRepo}/contents/${encodedPath}${refQuery}`;
  }

  async verifyAccess(filePath?: string, ref?: string): Promise<GitHubAccessProbeResult> {
    const headers = await this.buildHeaders();
    const hasToken =
      typeof headers["Authorization"] === "string" && headers["Authorization"].length > 0;
    const repoLabel = `${this.config.owner}/${this.config.repo}`;

    const repoRes = await requestWithStallWatchdog({
      url: this.repoUrl(),
      method: "GET",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      headers,
    });

    const repoBodyText = repoRes.body.toString("utf8");
    if (repoRes.statusCode === 401) {
      throw new SyncHttpError(
        401,
        "GitHub 认证失败（HTTP 401）：Personal Access Token 无效或已过期，请检查并重新保存 Token。",
        repoBodyText,
      );
    }
    if (repoRes.statusCode === 403) {
      let ghMsg = "";
      try {
        ghMsg = String((JSON.parse(repoBodyText) as { message?: unknown }).message ?? "");
      } catch {
        // 忽略非 JSON 响应体
      }
      const isRateLimit = /rate limit/i.test(ghMsg);
      throw new SyncHttpError(
        403,
        isRateLimit
          ? "GitHub API 请求频率受限（HTTP 403）：请稍后重试或配置已认证的 Personal Access Token。"
          : `GitHub 权限不足（HTTP 403）：Token 无权访问仓库「${repoLabel}」，请授予目标仓库 Contents 读写权限。`,
        repoBodyText,
      );
    }
    if (repoRes.statusCode === 404) {
      throw new SyncHttpError(
        404,
        hasToken
          ? `未找到 GitHub 仓库「${repoLabel}」或当前 Token 无访问权限（HTTP 404）：请核对 Owner / 私有仓库名，并确认 PAT 已勾选目标仓库的 Contents 读写权限。`
          : `未找到 GitHub 仓库「${repoLabel}」或私有仓库未提供访问凭据（HTTP 404）：请填写具备目标仓库 Contents 读写权限的 Personal Access Token。`,
        repoBodyText,
      );
    }
    if (repoRes.statusCode < 200 || repoRes.statusCode >= 300) {
      throw new SyncHttpError(
        repoRes.statusCode,
        `GitHub 仓库探测失败（HTTP ${repoRes.statusCode}）。`,
        repoBodyText,
      );
    }

    let repoMeta: {
      full_name?: string;
      private?: boolean;
      default_branch?: string;
      size?: number;
      permissions?: { push?: boolean; pull?: boolean };
    } = {};
    try {
      repoMeta = JSON.parse(repoBodyText) as typeof repoMeta;
    } catch {
      // 非 JSON 响应保持默认元数据
    }

    const targetPath = this.getDefaultFilePath(filePath);
    const targetBranch = ref ?? this.config.branch;
    const contentsRes = await requestWithStallWatchdog({
      url: this.contentsUrl(targetPath, targetBranch),
      method: "GET",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      headers,
    });
    const contentsBodyText = contentsRes.body.toString("utf8");

    if (contentsRes.statusCode === 401) {
      throw new SyncHttpError(
        401,
        "GitHub 内容读取认证失败（HTTP 401）：Personal Access Token 无效或已过期。",
        contentsBodyText,
      );
    }
    if (contentsRes.statusCode === 403) {
      throw new SyncHttpError(
        403,
        `GitHub 仓库内容访问被拒绝（HTTP 403）：请确认 Token 具备「${repoLabel}」的 Contents 读写权限。`,
        contentsBodyText,
      );
    }
    if (contentsRes.statusCode === 404) {
      let ghMsg = "";
      try {
        ghMsg = String((JSON.parse(contentsBodyText) as { message?: unknown }).message ?? "");
      } catch {
        // 忽略非 JSON 响应体
      }
      const isEmptyRepo = /repository is empty/i.test(ghMsg) || repoMeta.size === 0;
      if (!isEmptyRepo && /no commit found for the ref/i.test(ghMsg)) {
        const defaultHint = repoMeta.default_branch
          ? `（仓库默认分支为「${repoMeta.default_branch}」）`
          : "";
        throw new SyncHttpError(
          404,
          `GitHub 分支「${targetBranch}」在仓库「${repoLabel}」中不存在${defaultHint}，请修正分支名称。`,
          contentsBodyText,
        );
      }
      return {
        exists: false,
        etag: null,
        repoFullName: repoMeta.full_name ?? repoLabel,
        isPrivate: repoMeta.private,
        defaultBranch: repoMeta.default_branch,
        emptyRepo: isEmptyRepo,
        hasToken,
        ...(typeof repoMeta.permissions?.push === "boolean"
          ? { canPush: repoMeta.permissions.push }
          : {}),
      };
    }
    if (contentsRes.statusCode < 200 || contentsRes.statusCode >= 300) {
      throw new SyncHttpError(
        contentsRes.statusCode,
        `GitHub Contents 探测失败（HTTP ${contentsRes.statusCode}）。`,
        contentsBodyText,
      );
    }

    const parsed = JSON.parse(contentsBodyText) as {
      sha?: string;
      size?: number;
    };
    return {
      exists: true,
      etag: parsed.sha ?? null,
      contentLength: parsed.size,
      repoFullName: repoMeta.full_name ?? repoLabel,
      isPrivate: repoMeta.private,
      defaultBranch: repoMeta.default_branch,
      emptyRepo: false,
      hasToken,
      ...(typeof repoMeta.permissions?.push === "boolean"
        ? { canPush: repoMeta.permissions.push }
        : {}),
    };
  }

  async head(filePath?: string, ref?: string): Promise<RemoteHeadResult> {
    const targetPath = this.getDefaultFilePath(filePath);
    const url = this.contentsUrl(targetPath, ref ?? this.config.branch);
    const headers = await this.buildHeaders();
    const res = await requestWithStallWatchdog({
      url,
      method: "GET",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      headers,
    });

    if (res.statusCode === 404) {
      return { exists: false, etag: null };
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(
        res.statusCode,
        `GitHub Contents HEAD/GET failed with HTTP ${res.statusCode}`,
        res.body.toString("utf8"),
      );
    }

    const parsed = JSON.parse(res.body.toString("utf8")) as {
      sha?: string;
      size?: number;
    };
    return {
      exists: true,
      etag: parsed.sha ?? null,
      contentLength: parsed.size,
    };
  }

  async download(filePath?: string, ref?: string): Promise<RemoteDownloadResult> {
    const targetPath = this.getDefaultFilePath(filePath);
    const url = this.contentsUrl(targetPath, ref ?? this.config.branch);
    const headers = await this.buildHeaders();
    const res = await requestWithStallWatchdog({
      url,
      method: "GET",
      stallTimeoutMs: this.getStallTimeoutMs(),
      headers,
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(
        res.statusCode,
        `GitHub Contents GET failed with HTTP ${res.statusCode}`,
        res.body.toString("utf8"),
      );
    }

    const parsed = JSON.parse(res.body.toString("utf8")) as {
      content?: string;
      encoding?: string;
      sha?: string;
    };

    let b64 = parsed.content ?? "";
    if (b64.length === 0 && parsed.sha) {
      const blobUrl = `${this.getApiBaseUrl()}/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}/git/blobs/${encodeURIComponent(parsed.sha)}`;
      const blobRes = await requestWithStallWatchdog({
        url: blobUrl,
        method: "GET",
        stallTimeoutMs: this.getStallTimeoutMs(),
        headers,
      });
      if (blobRes.statusCode < 200 || blobRes.statusCode >= 300) {
        throw new SyncHttpError(
          blobRes.statusCode,
          `GitHub Git Blob GET failed with HTTP ${blobRes.statusCode}`,
          blobRes.body.toString("utf8"),
        );
      }
      const blobJson = JSON.parse(blobRes.body.toString("utf8")) as {
        content?: string;
      };
      b64 = blobJson.content ?? "";
    }

    const data = Buffer.from(b64.replace(/\s+/g, ""), "base64");
    return {
      data,
      etag: parsed.sha ?? null,
    };
  }

  async uploadConditional(
    data: Buffer | Uint8Array | NodeStream.Readable,
    expectedSha: string | null,
    filePath?: string,
    commitMessage = "chore(sync-vault): update encrypted backup snapshot",
  ): Promise<ConditionalWriteResult> {
    const targetPath = this.getDefaultFilePath(filePath);
    const bodyBuffer: Buffer =
      data instanceof NodeStream.Readable
        ? await readStreamWithStallWatchdog(data, this.getStallTimeoutMs())
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    const payload: Record<string, string> = {
      message: commitMessage,
      content: bodyBuffer.toString("base64"),
      branch: this.config.branch,
    };
    if (expectedSha !== null) {
      payload["sha"] = expectedSha;
    }

    const headers = await this.buildHeaders();
    headers["Content-Type"] = "application/json; charset=utf-8";

    const res = await requestWithStallWatchdog({
      url: this.contentsUrl(targetPath),
      method: "PUT",
      stallTimeoutMs: this.getStallTimeoutMs(),
      headers,
      body: JSON.stringify(payload),
    });

    if (res.statusCode >= 200 && res.statusCode < 300) {
      const parsed = JSON.parse(res.body.toString("utf8")) as {
        content?: { sha?: string };
        commit?: { sha?: string };
      };
      return {
        etag: parsed.content?.sha ?? null,
        commitSha: parsed.commit?.sha,
        conflictDetected: false,
      };
    }

    if (res.statusCode === 409 || res.statusCode === 422 || res.statusCode === 412) {
      const currentHead = await this.head(targetPath).catch(() => ({
        exists: false,
        etag: null,
      }));
      return {
        etag: currentHead.etag,
        conflictDetected: true,
      };
    }

    throw new SyncHttpError(
      res.statusCode,
      `GitHub Contents PUT failed with HTTP ${res.statusCode}`,
      res.body.toString("utf8"),
    );
  }

  async previewDiff(options?: {
    baseRef?: string;
    headRef?: string;
    filePath?: string;
    localBytes?: Uint8Array;
  }): Promise<GitHubDiffPreview> {
    const targetPath = this.getDefaultFilePath(options?.filePath);
    const headers = await this.buildHeaders();
    const base = this.getApiBaseUrl();
    const owner = encodeURIComponent(this.config.owner);
    const repo = encodeURIComponent(this.config.repo);

    const commitsUrl = `${base}/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(this.config.branch)}&path=${encodeURIComponent(targetPath)}&per_page=10`;
    const commitsRes = await requestWithStallWatchdog({
      url: commitsUrl,
      method: "GET",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      headers,
    });

    let commits: GitHubCommitSummary[] = [];
    if (commitsRes.statusCode >= 200 && commitsRes.statusCode < 300) {
      const rawCommits = JSON.parse(commitsRes.body.toString("utf8")) as Array<{
        sha: string;
        commit?: {
          message?: string;
          author?: { name?: string; date?: string };
        };
      }>;
      commits = rawCommits.map((item) => ({
        sha: item.sha,
        message: item.commit?.message ?? "",
        author: item.commit?.author?.name,
        date: item.commit?.author?.date,
      }));
    } else if (commitsRes.statusCode !== 404) {
      throw new SyncHttpError(
        commitsRes.statusCode,
        `GitHub commits lookup failed with HTTP ${commitsRes.statusCode}`,
        commitsRes.body.toString("utf8"),
      );
    }

    const baseRef = options?.baseRef ?? commits[1]?.sha;
    const headRef = options?.headRef ?? commits[0]?.sha;
    let compare: GitHubDiffPreview["compare"];

    if (baseRef && headRef) {
      const compareUrl = `${base}/repos/${owner}/${repo}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headRef)}`;
      const compareRes = await requestWithStallWatchdog({
        url: compareUrl,
        method: "GET",
        isMetadataRequest: true,
        metadataTimeoutMs: this.getMetadataTimeoutMs(),
        headers,
      });
      if (compareRes.statusCode >= 200 && compareRes.statusCode < 300) {
        const rawCompare = JSON.parse(compareRes.body.toString("utf8")) as {
          status?: string;
          ahead_by?: number;
          behind_by?: number;
          files?: GitHubDiffFile[];
        };
        compare = {
          baseRef,
          headRef,
          status: rawCompare.status ?? "diverged",
          aheadBy: rawCompare.ahead_by ?? 0,
          behindBy: rawCompare.behind_by ?? 0,
          files: rawCompare.files ?? [],
        };
      }
    }

    let localComparison: GitHubDiffPreview["localComparison"];
    if (options?.localBytes !== undefined) {
      const localBuf = Buffer.isBuffer(options.localBytes)
        ? options.localBytes
        : Buffer.from(
            options.localBytes.buffer,
            options.localBytes.byteOffset,
            options.localBytes.byteLength,
          );
      const localSha256 = sha256Hex(localBuf);
      try {
        const remote = await this.download(targetPath);
        const remoteSha256 = sha256Hex(remote.data);
        localComparison = {
          hasRemote: true,
          remoteSha: remote.etag,
          remoteBytes: remote.data.length,
          localBytes: localBuf.length,
          remoteSha256,
          localSha256,
          changed: remoteSha256 !== localSha256,
        };
      } catch (err) {
        if (err instanceof SyncHttpError && err.statusCode === 404) {
          localComparison = {
            hasRemote: false,
            remoteSha: null,
            remoteBytes: 0,
            localBytes: localBuf.length,
            remoteSha256: null,
            localSha256,
            changed: true,
          };
        } else {
          throw err;
        }
      }
    }

    return {
      branch: this.config.branch,
      filePath: targetPath,
      commits,
      compare,
      localComparison,
    };
  }

  async rollbackToCommit(
    commitSha: string,
    filePath?: string,
    expectedSha?: string | null,
  ): Promise<GitHubRollbackResult> {
    const targetPath = this.getDefaultFilePath(filePath);
    const historical = await this.download(targetPath, commitSha);
    const targetExpectedSha =
      expectedSha !== undefined
        ? expectedSha
        : (await this.head(targetPath, this.config.branch)).etag;

    const writeRes = await this.uploadConditional(
      historical.data,
      targetExpectedSha,
      targetPath,
      `revert(sync-vault): rollback ${targetPath} to ${commitSha}`,
    );

    return {
      rolledBackToCommit: commitSha,
      newCommitSha: writeRes.commitSha ?? null,
      etag: writeRes.etag,
      conflictDetected: writeRes.conflictDetected,
      restoredBytes: historical.data.length,
    };
  }
}
