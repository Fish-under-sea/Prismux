import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  MEMORY_KINDS,
  isValidMemoryNamespace,
  type CallerScope,
  type MemoryKind,
  type SyncChannelOperationResult,
  type SyncNowResponse,
  type SyncOperationChannel,
  type SyncTestResponse,
} from "@prismux/protocol";
import type {
  GitHubSyncConfig,
  MergeableMemoryRecord,
  S3SyncConfig,
  SyncDomainMatrix,
  SyncVaultPayload,
  WebDavSyncConfig,
} from "@prismux/sync-vault";
import { pathExistsAsync } from "@prismux/wallpaper/node";
import { DaemonStateDb } from "../../storage/DaemonStateDb.js";
import { writeFileAtomic } from "../../utils/atomicWrite.js";
import { BusinessRouteError, assertOwnerChief, hasSecret, isPlainRecord } from "./errors.js";
import type {
  DaemonBusinessContext,
  MergedInstalledPluginRecord,
  PersistedSanitizedSyncConfig,
} from "./types.js";

const SYNC_CREDENTIAL_BUCKET = "sync-vault" as const;

function sanitizeWebDavConfig(
  cfg: WebDavSyncConfig | undefined,
): PersistedSanitizedSyncConfig["channels"]["webdav"] | undefined {
  if (!cfg) {
    return undefined;
  }
  return {
    enabled: cfg.enabled,
    endpointUrl: cfg.endpointUrl,
    username: cfg.username,
    ...(cfg.remotePath !== undefined ? { remotePath: cfg.remotePath } : {}),
    ...(cfg.allowSelfSignedTls !== undefined ? { allowSelfSignedTls: cfg.allowSelfSignedTls } : {}),
    ...(cfg.stallTimeoutMs !== undefined ? { stallTimeoutMs: cfg.stallTimeoutMs } : {}),
    ...(cfg.metadataTimeoutMs !== undefined ? { metadataTimeoutMs: cfg.metadataTimeoutMs } : {}),
    ...(cfg.passwordRef !== undefined ? { passwordRef: cfg.passwordRef } : {}),
  };
}

function sanitizeS3Config(
  cfg: S3SyncConfig | undefined,
): PersistedSanitizedSyncConfig["channels"]["s3"] | undefined {
  if (!cfg) {
    return undefined;
  }
  return {
    enabled: cfg.enabled,
    endpointUrl: cfg.endpointUrl,
    region: cfg.region,
    bucket: cfg.bucket,
    forcePathStyle: cfg.forcePathStyle,
    allowSelfSignedTls: cfg.allowSelfSignedTls,
    accessKeyId: cfg.accessKeyId,
    ...(cfg.keyPrefix !== undefined ? { keyPrefix: cfg.keyPrefix } : {}),
    ...(cfg.remoteKey !== undefined ? { remoteKey: cfg.remoteKey } : {}),
    ...(cfg.stallTimeoutMs !== undefined ? { stallTimeoutMs: cfg.stallTimeoutMs } : {}),
    ...(cfg.metadataTimeoutMs !== undefined ? { metadataTimeoutMs: cfg.metadataTimeoutMs } : {}),
    ...(cfg.secretKeyRef !== undefined ? { secretKeyRef: cfg.secretKeyRef } : {}),
  };
}

function sanitizeGitHubConfig(
  cfg: GitHubSyncConfig | undefined,
): PersistedSanitizedSyncConfig["channels"]["github"] | undefined {
  if (!cfg) {
    return undefined;
  }
  return {
    enabled: cfg.enabled,
    owner: cfg.owner,
    repo: cfg.repo,
    branch: cfg.branch,
    ...(cfg.apiBaseUrl !== undefined ? { apiBaseUrl: cfg.apiBaseUrl } : {}),
    ...(cfg.filePath !== undefined ? { filePath: cfg.filePath } : {}),
    ...(cfg.stallTimeoutMs !== undefined ? { stallTimeoutMs: cfg.stallTimeoutMs } : {}),
    ...(cfg.metadataTimeoutMs !== undefined ? { metadataTimeoutMs: cfg.metadataTimeoutMs } : {}),
    ...(cfg.tokenRef !== undefined ? { tokenRef: cfg.tokenRef } : {}),
  };
}

function isSyncDomainKey(value: string): value is keyof SyncDomainMatrix {
  return (
    value === "privateMemory" ||
    value === "workspaceMemory" ||
    value === "socialMemory" ||
    value === "commandsAndMcp" ||
    value === "plugins" ||
    value === "appearancePresets" ||
    value === "usageLedger"
  );
}

async function renameWithRetryAsync(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await NodeFSP.rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 10 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) {
        throw error;
      }
      await NodeTimersPromises.setTimeout(50);
    }
  }
}

async function readJsonProtectedAsync(filePath: string): Promise<unknown> {
  let text: string;
  try {
    text = await NodeFSP.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    let time = Date.now();
    while (await pathExistsAsync(`${filePath}.corrupt-${time}`)) {
      time += 1;
    }
    const backup = `${filePath}.corrupt-${time}`;
    console.warn("JSON 文件损坏，正在备份到", backup);
    await renameWithRetryAsync(filePath, backup);
    return undefined;
  }
}

export class SyncBusinessController {
  readonly syncConfigPath: string;
  private readonly ctx: DaemonBusinessContext;
  private readonly getMergedInstalledPlugins: () => Promise<MergedInstalledPluginRecord[]>;
  private restorePromise: Promise<void> | null = null;
  private hasLocalConfigMutation = false;
  private syncConfigWriteChain: Promise<void> = Promise.resolve();

  constructor(
    ctx: DaemonBusinessContext,
    getMergedInstalledPlugins: () => Promise<MergedInstalledPluginRecord[]>,
  ) {
    this.ctx = ctx;
    this.syncConfigPath = NodePath.join(NodePath.resolve(ctx.dataDir), "sync-config.json");
    this.getMergedInstalledPlugins = getMergedInstalledPlugins;
  }

  /**
   * Triggers idempotent non-blocking hydration of `<dataDir>/sync-config.json`
   * on daemon startup. Async sync methods await `ensureSyncConfigRestored()`.
   */
  restorePersistedSyncConfig(): void {
    if (this.restorePromise === null) {
      this.restorePromise = this.restorePersistedSyncConfigAsync();
    }
  }

  async ensureSyncConfigRestored(): Promise<void> {
    if (this.restorePromise !== null) {
      await this.restorePromise;
    }
  }

  private async restorePersistedSyncConfigAsync(): Promise<void> {
    const syncVault = this.ctx.syncVault;
    if (!syncVault) {
      return;
    }
    try {
      const raw = await readJsonProtectedAsync(this.syncConfigPath);
      if (this.hasLocalConfigMutation || !isPlainRecord(raw)) {
        return;
      }
      if (isPlainRecord(raw["syncMatrix"])) {
        const partial: Partial<SyncDomainMatrix> = {};
        for (const [key, val] of Object.entries(raw["syncMatrix"])) {
          if (isSyncDomainKey(key) && isPlainRecord(val)) {
            partial[key] = {
              upload: Boolean(val["upload"]),
              download: Boolean(val["download"]),
            };
          }
        }
        syncVault.setSyncMatrix(partial);
      }

      if (isPlainRecord(raw["channels"])) {
        const webdav = raw["channels"]["webdav"];
        if (isPlainRecord(webdav) && typeof webdav["endpointUrl"] === "string") {
          syncVault.setChannelConfig("webdav", {
            enabled: Boolean(webdav["enabled"]),
            endpointUrl: webdav["endpointUrl"],
            username: typeof webdav["username"] === "string" ? webdav["username"] : "",
            ...(typeof webdav["remotePath"] === "string"
              ? { remotePath: webdav["remotePath"] }
              : {}),
            ...(typeof webdav["allowSelfSignedTls"] === "boolean"
              ? { allowSelfSignedTls: webdav["allowSelfSignedTls"] }
              : {}),
            ...(typeof webdav["passwordRef"] === "string"
              ? { passwordRef: webdav["passwordRef"] }
              : {}),
          });
        }

        const s3 = raw["channels"]["s3"];
        if (isPlainRecord(s3) && typeof s3["endpointUrl"] === "string") {
          syncVault.setChannelConfig("s3", {
            enabled: Boolean(s3["enabled"]),
            endpointUrl: s3["endpointUrl"],
            region: typeof s3["region"] === "string" ? s3["region"] : "us-east-1",
            bucket: typeof s3["bucket"] === "string" ? s3["bucket"] : "",
            forcePathStyle: s3["forcePathStyle"] !== false,
            allowSelfSignedTls: Boolean(s3["allowSelfSignedTls"]),
            accessKeyId: typeof s3["accessKeyId"] === "string" ? s3["accessKeyId"] : "",
            ...(typeof s3["keyPrefix"] === "string" ? { keyPrefix: s3["keyPrefix"] } : {}),
            ...(typeof s3["remoteKey"] === "string" ? { remoteKey: s3["remoteKey"] } : {}),
            ...(typeof s3["secretKeyRef"] === "string" ? { secretKeyRef: s3["secretKeyRef"] } : {}),
          });
        }

        const github = raw["channels"]["github"];
        if (isPlainRecord(github) && typeof github["owner"] === "string") {
          syncVault.setChannelConfig("github", {
            enabled: Boolean(github["enabled"]),
            owner: github["owner"],
            repo: typeof github["repo"] === "string" ? github["repo"] : "",
            branch: typeof github["branch"] === "string" ? github["branch"] : "main",
            ...(typeof github["apiBaseUrl"] === "string"
              ? { apiBaseUrl: github["apiBaseUrl"] }
              : {}),
            ...(typeof github["filePath"] === "string" ? { filePath: github["filePath"] } : {}),
            ...(typeof github["tokenRef"] === "string" ? { tokenRef: github["tokenRef"] } : {}),
          });
        }
      }
    } catch {
      // Ignore corrupt sync-config.json on startup rather than crashing daemon.
    }
  }

  async getSyncStatus(trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/sync/status");
    if (!this.ctx.syncVault) {
      throw new BusinessRouteError(503, "SYNC_UNAVAILABLE", "SyncVaultEngine is not initialized.");
    }
    await this.ensureSyncConfigRestored();

    const credHandle = this.ctx.pluginCredentialStore?.openForPlugin(SYNC_CREDENTIAL_BUCKET);
    const hasWebdavSecret = credHandle ? hasSecret(await credHandle.get("webdav.password")) : false;
    const hasS3Secret = credHandle ? hasSecret(await credHandle.get("s3.secretAccessKey")) : false;
    const hasGithubSecret = credHandle ? hasSecret(await credHandle.get("github.token")) : false;
    const hasPassphrase = credHandle ? hasSecret(await credHandle.get("vault.passphrase")) : false;

    const webdavCfg = sanitizeWebDavConfig(this.ctx.syncVault.getChannelConfig("webdav"));
    const s3Cfg = sanitizeS3Config(this.ctx.syncVault.getChannelConfig("s3"));
    const githubCfg = sanitizeGitHubConfig(this.ctx.syncVault.getChannelConfig("github"));

    return {
      ok: true,
      status: this.ctx.syncVault.getStatus(),
      syncMatrix: this.ctx.syncVault.getSyncMatrix(),
      vaultPaths: this.ctx.syncVault.getVaultPaths(),
      channels: {
        webdav: webdavCfg ? { ...webdavCfg, hasSecret: hasWebdavSecret } : null,
        s3: s3Cfg ? { ...s3Cfg, hasSecret: hasS3Secret } : null,
        github: githubCfg ? { ...githubCfg, hasSecret: hasGithubSecret } : null,
      },
      hasPassphrase,
      configPath: this.syncConfigPath,
    };
  }

  async updateSyncConfig(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/sync/config");
    if (!this.ctx.syncVault) {
      throw new BusinessRouteError(503, "SYNC_UNAVAILABLE", "SyncVaultEngine is not initialized.");
    }
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const run = this.syncConfigWriteChain
      .catch(() => {})
      .then(() => this.updateSyncConfigSerialized(rawBody, trustedCallerScope));
    this.syncConfigWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  private async updateSyncConfigSerialized(
    rawBody: Record<string, unknown>,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    if (!this.ctx.syncVault) {
      throw new BusinessRouteError(503, "SYNC_UNAVAILABLE", "SyncVaultEngine is not initialized.");
    }
    await this.ensureSyncConfigRestored();
    this.hasLocalConfigMutation = true;

    const credHandle = this.ctx.pluginCredentialStore?.openForPlugin(SYNC_CREDENTIAL_BUCKET);
    const channelsRaw = isPlainRecord(rawBody["channels"]) ? rawBody["channels"] : null;

    // Validate all enabled channel payloads upfront so invalid configs return 400
    // cleanly without partially mutating stored credentials or channel configs.
    const webdavRaw =
      channelsRaw && isPlainRecord(channelsRaw["webdav"]) ? channelsRaw["webdav"] : null;
    const s3Raw = channelsRaw && isPlainRecord(channelsRaw["s3"]) ? channelsRaw["s3"] : null;
    const githubRaw =
      channelsRaw && isPlainRecord(channelsRaw["github"]) ? channelsRaw["github"] : null;

    const assertValidHttpUrl = (rawUrl: string, label: string): void => {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error("invalid protocol");
        }
      } catch {
        throw new BusinessRouteError(
          400,
          "INVALID_SYNC_CHANNEL",
          `${label} 的 Endpoint URL 格式无效，请以 http:// 或 https:// 开头。`,
        );
      }
    };

    const existingWebdav = webdavRaw ? this.ctx.syncVault.getChannelConfig("webdav") : undefined;
    const webdavEnabled = webdavRaw
      ? typeof webdavRaw["enabled"] === "boolean"
        ? webdavRaw["enabled"]
        : (existingWebdav?.enabled ?? false)
      : false;
    const webdavEndpointUrl = webdavRaw
      ? typeof webdavRaw["endpointUrl"] === "string"
        ? webdavRaw["endpointUrl"].trim()
        : (existingWebdav?.endpointUrl ?? "")
      : "";
    if (webdavRaw && webdavEnabled) {
      if (webdavEndpointUrl.length === 0) {
        throw new BusinessRouteError(
          400,
          "INVALID_SYNC_CHANNEL",
          "启用 WebDAV 通道时必须填写 Endpoint URL。",
        );
      }
      assertValidHttpUrl(webdavEndpointUrl, "WebDAV 通道");
    }

    const existingS3 = s3Raw ? this.ctx.syncVault.getChannelConfig("s3") : undefined;
    const s3Enabled = s3Raw
      ? typeof s3Raw["enabled"] === "boolean"
        ? s3Raw["enabled"]
        : (existingS3?.enabled ?? false)
      : false;
    const s3EndpointUrl = s3Raw
      ? typeof s3Raw["endpointUrl"] === "string"
        ? s3Raw["endpointUrl"].trim()
        : (existingS3?.endpointUrl ?? "")
      : "";
    const s3Bucket = s3Raw
      ? typeof s3Raw["bucket"] === "string"
        ? s3Raw["bucket"].trim()
        : (existingS3?.bucket ?? "")
      : "";
    if (s3Raw && s3Enabled) {
      const missing: string[] = [];
      if (s3EndpointUrl.length === 0) missing.push("Endpoint URL");
      if (s3Bucket.length === 0) missing.push("Bucket 名称");
      if (missing.length > 0) {
        throw new BusinessRouteError(
          400,
          "INVALID_SYNC_CHANNEL",
          `启用 S3 对象存储通道时必须填写：${missing.join("、")}。`,
        );
      }
      assertValidHttpUrl(s3EndpointUrl, "S3 对象存储通道");
    }

    const existingGithub = githubRaw ? this.ctx.syncVault.getChannelConfig("github") : undefined;
    const githubEnabled = githubRaw
      ? typeof githubRaw["enabled"] === "boolean"
        ? githubRaw["enabled"]
        : (existingGithub?.enabled ?? false)
      : false;
    const githubOwner = githubRaw
      ? typeof githubRaw["owner"] === "string"
        ? githubRaw["owner"].trim()
        : (existingGithub?.owner ?? "")
      : "";
    const githubRepo = githubRaw
      ? typeof githubRaw["repo"] === "string"
        ? githubRaw["repo"].trim()
        : (existingGithub?.repo ?? "")
      : "";
    if (githubRaw && githubEnabled) {
      const missing: string[] = [];
      if (githubOwner.length === 0) missing.push("Owner（GitHub 用户名或组织）");
      if (githubRepo.length === 0) missing.push("私有仓库名（Repo）");
      if (missing.length > 0) {
        throw new BusinessRouteError(
          400,
          "INVALID_SYNC_CHANNEL",
          `启用 GitHub 私有仓库通道时必须填写：${missing.join("、")}。`,
        );
      }
    }

    if (
      typeof rawBody["passphrase"] === "string" &&
      rawBody["passphrase"].length > 0 &&
      credHandle
    ) {
      await credHandle.set("vault.passphrase", rawBody["passphrase"]);
    }

    if (isPlainRecord(rawBody["syncMatrix"])) {
      const partial: Partial<SyncDomainMatrix> = {};
      for (const [key, entry] of Object.entries(rawBody["syncMatrix"])) {
        if (isSyncDomainKey(key) && isPlainRecord(entry)) {
          partial[key] = {
            upload:
              typeof entry["upload"] === "boolean"
                ? entry["upload"]
                : this.ctx.syncVault.getSyncMatrix()[key].upload,
            download:
              typeof entry["download"] === "boolean"
                ? entry["download"]
                : this.ctx.syncVault.getSyncMatrix()[key].download,
          };
        }
      }
      this.ctx.syncVault.setSyncMatrix(partial);
    }

    if (channelsRaw) {
      if (webdavRaw) {
        if (
          typeof webdavRaw["password"] === "string" &&
          webdavRaw["password"].length > 0 &&
          credHandle
        ) {
          await credHandle.set("webdav.password", webdavRaw["password"]);
        }
        if (webdavEndpointUrl.length > 0) {
          const hasStoredWebdavSecret =
            (typeof webdavRaw["password"] === "string" && webdavRaw["password"].length > 0) ||
            (credHandle ? hasSecret(await credHandle.get("webdav.password")) : false);
          const passwordRef =
            typeof webdavRaw["passwordRef"] === "string"
              ? webdavRaw["passwordRef"]
              : (existingWebdav?.passwordRef ??
                (hasStoredWebdavSecret ? `${SYNC_CREDENTIAL_BUCKET}:webdav.password` : undefined));
          const remotePath =
            typeof webdavRaw["remotePath"] === "string"
              ? webdavRaw["remotePath"].trim()
              : undefined;
          this.ctx.syncVault.setChannelConfig("webdav", {
            enabled: webdavEnabled,
            endpointUrl: webdavEndpointUrl,
            username:
              typeof webdavRaw["username"] === "string"
                ? webdavRaw["username"].trim()
                : (existingWebdav?.username ?? ""),
            ...(remotePath && remotePath.length > 0
              ? { remotePath }
              : existingWebdav?.remotePath !== undefined
                ? { remotePath: existingWebdav.remotePath }
                : {}),
            ...(typeof webdavRaw["allowSelfSignedTls"] === "boolean"
              ? { allowSelfSignedTls: webdavRaw["allowSelfSignedTls"] }
              : existingWebdav?.allowSelfSignedTls !== undefined
                ? { allowSelfSignedTls: existingWebdav.allowSelfSignedTls }
                : {}),
            ...(passwordRef !== undefined ? { passwordRef } : {}),
          });
        } else if (typeof webdavRaw["enabled"] === "boolean" && existingWebdav) {
          this.ctx.syncVault.setChannelEnabled("webdav", webdavRaw["enabled"]);
        }
      }

      if (s3Raw) {
        if (
          typeof s3Raw["secretAccessKey"] === "string" &&
          s3Raw["secretAccessKey"].length > 0 &&
          credHandle
        ) {
          await credHandle.set("s3.secretAccessKey", s3Raw["secretAccessKey"]);
        }
        if (s3EndpointUrl.length > 0 && s3Bucket.length > 0) {
          const hasStoredS3Secret =
            (typeof s3Raw["secretAccessKey"] === "string" && s3Raw["secretAccessKey"].length > 0) ||
            (credHandle ? hasSecret(await credHandle.get("s3.secretAccessKey")) : false);
          const secretKeyRef =
            typeof s3Raw["secretKeyRef"] === "string"
              ? s3Raw["secretKeyRef"]
              : (existingS3?.secretKeyRef ??
                (hasStoredS3Secret ? `${SYNC_CREDENTIAL_BUCKET}:s3.secretAccessKey` : undefined));
          const regionRaw = typeof s3Raw["region"] === "string" ? s3Raw["region"].trim() : "";
          this.ctx.syncVault.setChannelConfig("s3", {
            enabled: s3Enabled,
            endpointUrl: s3EndpointUrl,
            region: regionRaw.length > 0 ? regionRaw : (existingS3?.region ?? "us-east-1"),
            bucket: s3Bucket,
            forcePathStyle:
              typeof s3Raw["forcePathStyle"] === "boolean"
                ? s3Raw["forcePathStyle"]
                : (existingS3?.forcePathStyle ?? true),
            allowSelfSignedTls:
              typeof s3Raw["allowSelfSignedTls"] === "boolean"
                ? s3Raw["allowSelfSignedTls"]
                : (existingS3?.allowSelfSignedTls ?? false),
            accessKeyId:
              typeof s3Raw["accessKeyId"] === "string"
                ? s3Raw["accessKeyId"].trim()
                : (existingS3?.accessKeyId ?? ""),
            ...(typeof s3Raw["keyPrefix"] === "string"
              ? { keyPrefix: s3Raw["keyPrefix"] }
              : existingS3?.keyPrefix !== undefined
                ? { keyPrefix: existingS3.keyPrefix }
                : {}),
            ...(typeof s3Raw["remoteKey"] === "string"
              ? { remoteKey: s3Raw["remoteKey"] }
              : existingS3?.remoteKey !== undefined
                ? { remoteKey: existingS3.remoteKey }
                : {}),
            ...(secretKeyRef !== undefined ? { secretKeyRef } : {}),
          });
        } else if (typeof s3Raw["enabled"] === "boolean" && existingS3) {
          this.ctx.syncVault.setChannelEnabled("s3", s3Raw["enabled"]);
        }
      }

      if (githubRaw) {
        if (typeof githubRaw["token"] === "string" && githubRaw["token"].length > 0 && credHandle) {
          await credHandle.set("github.token", githubRaw["token"]);
        }
        if (githubOwner.length > 0 && githubRepo.length > 0) {
          const hasStoredGithubSecret =
            (typeof githubRaw["token"] === "string" && githubRaw["token"].length > 0) ||
            (credHandle ? hasSecret(await credHandle.get("github.token")) : false);
          const tokenRef =
            typeof githubRaw["tokenRef"] === "string"
              ? githubRaw["tokenRef"]
              : (existingGithub?.tokenRef ??
                (hasStoredGithubSecret ? `${SYNC_CREDENTIAL_BUCKET}:github.token` : undefined));
          const branchRaw =
            typeof githubRaw["branch"] === "string" ? githubRaw["branch"].trim() : "";
          const filePathRaw =
            typeof githubRaw["filePath"] === "string" ? githubRaw["filePath"].trim() : "";
          this.ctx.syncVault.setChannelConfig("github", {
            enabled: githubEnabled,
            owner: githubOwner,
            repo: githubRepo,
            branch: branchRaw.length > 0 ? branchRaw : (existingGithub?.branch ?? "main"),
            ...(typeof githubRaw["apiBaseUrl"] === "string"
              ? { apiBaseUrl: githubRaw["apiBaseUrl"] }
              : existingGithub?.apiBaseUrl !== undefined
                ? { apiBaseUrl: existingGithub.apiBaseUrl }
                : {}),
            ...(filePathRaw.length > 0
              ? { filePath: filePathRaw }
              : existingGithub?.filePath !== undefined
                ? { filePath: existingGithub.filePath }
                : {}),
            ...(tokenRef !== undefined ? { tokenRef } : {}),
          });
        } else if (typeof githubRaw["enabled"] === "boolean" && existingGithub) {
          this.ctx.syncVault.setChannelEnabled("github", githubRaw["enabled"]);
        }
      }
    }

    const sanitizedPersist: PersistedSanitizedSyncConfig = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      channels: {
        ...(this.ctx.syncVault.getChannelConfig("webdav")
          ? {
              webdav: sanitizeWebDavConfig(this.ctx.syncVault.getChannelConfig("webdav")),
            }
          : {}),
        ...(this.ctx.syncVault.getChannelConfig("s3")
          ? {
              s3: sanitizeS3Config(this.ctx.syncVault.getChannelConfig("s3")),
            }
          : {}),
        ...(this.ctx.syncVault.getChannelConfig("github")
          ? {
              github: sanitizeGitHubConfig(this.ctx.syncVault.getChannelConfig("github")),
            }
          : {}),
      },
      syncMatrix: this.ctx.syncVault.getSyncMatrix(),
    };

    await writeFileAtomic(this.syncConfigPath, `${JSON.stringify(sanitizedPersist, null, 2)}\n`);
    return this.getSyncStatus(trustedCallerScope);
  }

  private async scrubSyncErrorMessage(rawMessage: string): Promise<string> {
    let message = rawMessage;
    const secretsToScrub: string[] = [];
    if (this.ctx.syncVault) {
      try {
        secretsToScrub.push(...(await this.ctx.syncVault.collectConfiguredRemoteSecrets()));
      } catch {
        // Ignore secret lookup errors during redaction.
      }
    }
    const credHandle = this.ctx.pluginCredentialStore?.openForPlugin(SYNC_CREDENTIAL_BUCKET);
    if (credHandle) {
      for (const key of [
        "vault.passphrase",
        "webdav.password",
        "s3.secretAccessKey",
        "github.token",
      ]) {
        try {
          const val = await credHandle.get(key);
          if (val && val.length > 0) {
            secretsToScrub.push(val);
          }
        } catch {
          // Ignore unavailable credential entries during redaction.
        }
      }
    }
    for (const secret of secretsToScrub) {
      if (secret.length >= 3) {
        message = message.replaceAll(secret, "[REDACTED]");
      }
    }
    message = message.replace(
      /(authorization\s*[:=]\s*(?:basic|bearer|token)\s+)[^\s,;"']+/gi,
      "$1[REDACTED]",
    );
    message = message.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+\b/g, "[REDACTED]");
    message = message.replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED]");
    return message;
  }

  private parseRequestedSyncChannels(
    rawBody: unknown,
    fallback: SyncOperationChannel[],
  ): SyncOperationChannel[] {
    if (isPlainRecord(rawBody) && Array.isArray(rawBody["channels"])) {
      const parsed = rawBody["channels"].filter(
        (c): c is SyncOperationChannel => c === "webdav" || c === "s3" || c === "github",
      );
      if (parsed.length > 0) {
        return [...new Set(parsed)];
      }
    }
    return fallback;
  }

  private async buildLocalSyncPayload(): Promise<{
    payload: SyncVaultPayload;
    entryCount: number;
  }> {
    const privateMemory: MergeableMemoryRecord[] = [];
    const workspaceMemory: MergeableMemoryRecord[] = [];
    const socialMemory: MergeableMemoryRecord[] = [];

    if (this.ctx.memoryStore) {
      let offset = 0;
      const pageSize = 1000;
      while (true) {
        const batch = await this.ctx.memoryStore.listEntries("owner_chief", {
          limit: pageSize,
          offset,
          includeDeleted: true,
        });
        for (const entry of batch) {
          const record: MergeableMemoryRecord = {
            id: entry.id,
            namespace: entry.namespace,
            kind: entry.kind,
            title: entry.title,
            content: entry.content,
            ...(entry.tags && entry.tags.length > 0 ? { tags: entry.tags } : {}),
            sourceRef: entry.sourceRef ?? null,
            importance: entry.importance,
            machineId: entry.machineId,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
            deletedAt: entry.deletedAt ?? null,
          };
          if (entry.namespace === "private/chief") {
            privateMemory.push(record);
          } else if (entry.namespace.startsWith("workspace/")) {
            workspaceMemory.push(record);
          } else if (entry.namespace.startsWith("social/qq-group-")) {
            socialMemory.push(record);
          }
        }
        if (batch.length < pageSize) {
          break;
        }
        offset += batch.length;
      }
    }

    const appearance = this.ctx.appearanceStore?.get().config;
    const appearancePresets = appearance
      ? [
          {
            id: "current",
            themeMode: appearance.themeMode,
            accent: appearance.accent,
            glassPreset: appearance.glassPreset,
            glassThemeBase: appearance.glassThemeBase,
            updatedAt: appearance.updatedAt,
          },
        ]
      : [];
    const plugins = (await this.getMergedInstalledPlugins()).map(({ manifest }) => ({
      id: manifest.id,
      version: manifest.version,
    }));
    const total = privateMemory.length + workspaceMemory.length + socialMemory.length;
    return {
      payload: {
        schemaVersion: 1,
        sourceMachineId: this.ctx.machineId ?? "local",
        exportedAt: Date.now(),
        appearancePresets,
        plugins,
        privateMemory,
        workspaceMemory,
        socialMemory,
      },
      entryCount: total,
    };
  }

  async testSyncConnection(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<SyncTestResponse> {
    assertOwnerChief(trustedCallerScope, "/v1/sync/test");
    if (!this.ctx.syncVault) {
      throw new BusinessRouteError(503, "SYNC_UNAVAILABLE", "SyncVaultEngine is not initialized.");
    }
    await this.ensureSyncConfigRestored();

    const getSyncChannelCfg = (kind: SyncOperationChannel) =>
      kind === "webdav"
        ? this.ctx.syncVault!.getChannelConfig("webdav")
        : kind === "s3"
          ? this.ctx.syncVault!.getChannelConfig("s3")
          : this.ctx.syncVault!.getChannelConfig("github");

    const allKinds: SyncOperationChannel[] = ["webdav", "s3", "github"];
    const configuredKinds = allKinds.filter((kind) => getSyncChannelCfg(kind) !== undefined);
    const enabledKinds = configuredKinds.filter(
      (kind) => getSyncChannelCfg(kind)?.enabled === true,
    );
    const defaultTargetKinds =
      enabledKinds.length > 0
        ? enabledKinds
        : configuredKinds.length > 0
          ? configuredKinds
          : allKinds;
    const targetChannels = this.parseRequestedSyncChannels(rawBody, defaultTargetKinds);

    const results: SyncChannelOperationResult[] = [];
    for (const kind of targetChannels) {
      const cfg = getSyncChannelCfg(kind);
      if (!cfg) {
        results.push({
          channel: kind,
          ok: false,
          enabled: false,
          configured: false,
          reachable: false,
          latencyMs: 0,
          error: `同步通道「${kind}」尚未配置。`,
        });
        continue;
      }

      const started = performance.now();
      try {
        if (kind === "github") {
          const ghCfg = this.ctx.syncVault.getChannelConfig("github");
          const client = this.ctx.syncVault.getChannelClient("github");
          const probe = await client.verifyAccess();
          const latencyMs = Math.max(0, Math.round(performance.now() - started));
          const repoLabel =
            probe.repoFullName ?? (ghCfg ? `${ghCfg.owner}/${ghCfg.repo}` : "github");
          const readOnlyHint =
            probe.canPush === false
              ? "（注意：当前 Token 仅有只读权限，无法上传）"
              : !probe.hasToken
                ? "（注意：未配置 PAT，仅可读取公开仓库）"
                : "";
          results.push({
            channel: kind,
            ok: true,
            enabled: cfg.enabled,
            configured: true,
            reachable: true,
            exists: probe.exists,
            etag: probe.etag,
            latencyMs,
            message: probe.exists
              ? `连接成功（仓库 ${repoLabel} 已存在加密快照）${readOnlyHint}`
              : probe.emptyRepo
                ? `连接成功（仓库 ${repoLabel} 当前为空仓库，首次同步将自动创建快照）${readOnlyHint}`
                : `连接成功（仓库 ${repoLabel} 可访问，远端尚未上传首次快照）${readOnlyHint}`,
          });
        } else {
          const client =
            kind === "webdav"
              ? this.ctx.syncVault.getChannelClient("webdav")
              : this.ctx.syncVault.getChannelClient("s3");
          const headResult = await client.head();
          const latencyMs = Math.max(0, Math.round(performance.now() - started));
          results.push({
            channel: kind,
            ok: true,
            enabled: cfg.enabled,
            configured: true,
            reachable: true,
            exists: headResult.exists,
            etag: headResult.etag,
            latencyMs,
            message: headResult.exists
              ? "连接成功（远端已存在加密快照）"
              : "连接成功（远端尚未上传首次快照）",
          });
        }
      } catch (err) {
        const latencyMs = Math.max(0, Math.round(performance.now() - started));
        const safeErr = await this.scrubSyncErrorMessage(
          err instanceof Error ? err.message : String(err),
        );
        results.push({
          channel: kind,
          ok: false,
          enabled: cfg.enabled,
          configured: true,
          reachable: false,
          latencyMs,
          error: safeErr,
        });
      }
    }

    const now = Date.now();
    const configuredResults = results.filter((r) => r.configured);
    const overallOk = configuredResults.length > 0 && configuredResults.every((r) => r.ok);
    const firstError = configuredResults.find((r) => !r.ok)?.error;

    return {
      ok: overallOk,
      testedAt: now,
      timestamp: now,
      channels: results,
      results,
      ...(configuredResults.length === 0
        ? {
            error: "尚未配置任何同步通道（WebDAV / S3 / GitHub）。",
            message: "尚未配置任何同步通道。",
          }
        : overallOk
          ? {
              message:
                enabledKinds.length > 0
                  ? `全部 ${configuredResults.length} 个已启用同步通道连通性测试通过。`
                  : `已检测 ${configuredResults.length} 个已配置同步通道（当前未启用），连通性测试通过。`,
            }
          : {
              ...(firstError !== undefined ? { error: firstError } : {}),
              message:
                configuredResults.length === 1 && firstError
                  ? firstError
                  : "部分同步通道连通性测试失败，请检查端点地址与认证凭据。",
            }),
    };
  }

  async triggerSyncNow(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<SyncNowResponse> {
    assertOwnerChief(trustedCallerScope, "/v1/sync/now");
    if (!this.ctx.syncVault) {
      throw new BusinessRouteError(503, "SYNC_UNAVAILABLE", "SyncVaultEngine is not initialized.");
    }
    await this.ensureSyncConfigRestored();

    const enabledChannels = this.ctx.syncVault.getEnabledChannels();
    const targetChannels = this.parseRequestedSyncChannels(rawBody, enabledChannels);
    const now = Date.now();

    if (targetChannels.length === 0) {
      return {
        ok: false,
        syncedAt: now,
        timestamp: now,
        uploaded: 0,
        downloaded: 0,
        etag: null,
        conflictDetected: false,
        channels: [],
        results: [],
        error: "当前未启用任何同步通道，请先启用 WebDAV / S3 / GitHub 通道。",
        message: "当前未启用任何同步通道。",
      };
    }

    const credHandle = this.ctx.pluginCredentialStore?.openForPlugin(SYNC_CREDENTIAL_BUCKET);
    let passphrase =
      isPlainRecord(rawBody) &&
      typeof rawBody["passphrase"] === "string" &&
      rawBody["passphrase"].length > 0
        ? rawBody["passphrase"]
        : undefined;
    if (!passphrase && credHandle) {
      const storedPass = await credHandle.get("vault.passphrase");
      passphrase = storedPass ?? undefined;
    }

    if (!passphrase) {
      throw new BusinessRouteError(
        400,
        "SYNC_PASSPHRASE_REQUIRED",
        "未配置端到端加密口令（Passphrase），请先在「记忆与同步」设置加密口令后再执行同步。",
      );
    }

    // 在读取本地快照前锁定各通道的比较基线，防止并发同步推进版本后旧快照误用新版本。
    const baselines = DaemonStateDb.use(
      this.ctx.dataDir,
      (db) => new Map(targetChannels.map((kind) => [kind, db.syncChannelState.get(kind)])),
    );
    let { payload: localPayload, entryCount } = await this.buildLocalSyncPayload();

    const channelResults: SyncChannelOperationResult[] = [];
    let primaryEtag: string | null = null;
    let anyConflict = false;
    let totalUploaded = 0;
    let totalDownloaded = 0;

    for (const kind of targetChannels) {
      const cfg =
        kind === "webdav"
          ? this.ctx.syncVault.getChannelConfig("webdav")
          : kind === "s3"
            ? this.ctx.syncVault.getChannelConfig("s3")
            : this.ctx.syncVault.getChannelConfig("github");
      const started = performance.now();
      if (!cfg || !cfg.enabled) {
        channelResults.push({
          channel: kind,
          ok: false,
          enabled: Boolean(cfg?.enabled),
          configured: Boolean(cfg),
          latencyMs: 0,
          error: `同步通道「${kind}」未配置或未启用。`,
        });
        continue;
      }

      try {
        const previous = baselines.get(kind);
        const outcome = await this.ctx.syncVault.syncNow({
          channel: kind,
          passphrase,
          localPayload,
          expectedEtag: previous?.lastSyncedEtag ?? null,
          baseConfig: previous?.baseConfig ?? {},
          autoMergeOnConflict: true,
          retryOnCleanMerge: true,
        });
        const latencyMs = Math.max(0, Math.round(performance.now() - started));
        const single = outcome.channelResults[0];
        if (primaryEtag === null && outcome.etag !== null) {
          primaryEtag = outcome.etag;
        }
        if (outcome.conflictDetected) {
          anyConflict = true;
        }
        const uploaded = outcome.conflictDetected ? 0 : entryCount;
        totalUploaded += uploaded;

        let mergedInboundCount = 0;
        if (!outcome.conflictDetected && outcome.mergedPayload && this.ctx.memoryStore) {
          const updates = [];
          const mergedAll = [
            ...(outcome.mergedPayload.privateMemory ?? []),
            ...(outcome.mergedPayload.workspaceMemory ?? []),
            ...(outcome.mergedPayload.socialMemory ?? []),
          ];
          for (const rec of mergedAll) {
            if (
              typeof rec.id === "string" &&
              typeof rec.namespace === "string" &&
              isValidMemoryNamespace(rec.namespace) &&
              typeof rec["title"] === "string" &&
              typeof rec["content"] === "string" &&
              typeof rec["kind"] === "string" &&
              (MEMORY_KINDS as readonly string[]).includes(rec["kind"])
            ) {
              if (rec.deletedAt != null) {
                await this.ctx.memoryStore.softDelete(rec.id, rec.deletedAt);
              } else {
                const rawTags = Array.isArray(rec["tags"])
                  ? rec["tags"].filter((t): t is string => typeof t === "string")
                  : undefined;
                updates.push({
                  input: {
                    id: rec.id,
                    namespace: rec.namespace,
                    kind: rec["kind"] as MemoryKind,
                    title: rec["title"],
                    content: rec["content"],
                    ...(rawTags !== undefined ? { tags: rawTags } : {}),
                    sourceRef: typeof rec["sourceRef"] === "string" ? rec["sourceRef"] : null,
                    importance: typeof rec["importance"] === "number" ? rec["importance"] : 0.5,
                    machineId:
                      typeof rec["machineId"] === "string"
                        ? rec["machineId"]
                        : (this.ctx.machineId ?? "local"),
                  },
                });
              }
              mergedInboundCount += 1;
            }
          }
          if (updates.length) await this.ctx.memoryStore.upsertBatch(updates);
          totalDownloaded += mergedInboundCount;
        }
        if (!outcome.conflictDetected && single) {
          DaemonStateDb.use(this.ctx.dataDir, (db) =>
            db.syncChannelState.set(kind, {
              lastSyncedEtag: single.etag ?? outcome.etag,
              lastSyncedAt: Date.now(),
              baseConfig: (outcome.mergedPayload ?? localPayload).config ?? {},
            }),
          );
          if (mergedInboundCount && kind !== targetChannels.at(-1)) {
            ({ payload: localPayload, entryCount } = await this.buildLocalSyncPayload());
          }
        }

        channelResults.push({
          channel: kind,
          ok: !outcome.conflictDetected,
          enabled: true,
          configured: true,
          reachable: true,
          etag: single?.etag ?? outcome.etag,
          conflictDetected: outcome.conflictDetected,
          degradedToHead: single?.degradedToHead,
          commitSha: single?.commitSha,
          latencyMs,
          uploaded,
          downloaded: mergedInboundCount,
          message: outcome.conflictDetected
            ? "检测到远端并发写入冲突，请复核合并状态"
            : "加密快照同步成功",
        });
      } catch (err) {
        const latencyMs = Math.max(0, Math.round(performance.now() - started));
        const safeErr = await this.scrubSyncErrorMessage(
          err instanceof Error ? err.message : String(err),
        );
        channelResults.push({
          channel: kind,
          ok: false,
          enabled: true,
          configured: true,
          reachable: false,
          latencyMs,
          error: safeErr,
        });
      }
    }

    const finishedAt = Date.now();
    const overallOk = channelResults.length > 0 && channelResults.every((r) => r.ok);
    const firstError = channelResults.find((r) => !r.ok)?.error;

    return {
      ok: overallOk,
      syncedAt: finishedAt,
      timestamp: finishedAt,
      uploaded: totalUploaded,
      downloaded: totalDownloaded,
      etag: primaryEtag,
      conflictDetected: anyConflict,
      channels: channelResults,
      results: channelResults,
      ...(firstError !== undefined ? { error: firstError } : {}),
      message: overallOk
        ? `同步完成（共 ${channelResults.length} 个通道，上传 ${totalUploaded} 条记录）。`
        : (firstError ?? "部分同步通道执行失败。"),
    };
  }
}
