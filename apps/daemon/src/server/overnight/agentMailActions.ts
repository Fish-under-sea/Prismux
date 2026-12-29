import * as NodeProcess from "node:process";
import type { CallerScope } from "@prismux/protocol";
import { refreshWindowsEnvironmentFromRegistry } from "../../system/WindowsEnvRefresh.js";
import { isPlainRecord } from "../business/errors.js";
import {
  defaultFindAgentMailCliAsync,
  defaultInstallAgentMailCli,
  defaultRunAgentMailCli,
  defaultSpawnAgentMailLogin,
  extractAgentMailVersion,
  extractJsonFromCliOutput,
  extractOpaqueOAuthUrl,
  parseAgentMailMeOutput,
  sanitizeAgentMailOutput,
} from "./agentMailCli.js";
import { refreshGmailAccessToken } from "./gmailOAuth.js";
import { defaultProbeImapConnection, defaultProbeSmtpConnection } from "./mimeAndSmtp.js";
import {
  assertOwnerChief,
  clampPort,
  isOvernightAgentMailAction,
  isOvernightEmailProvider,
  isOvernightMailPresetId,
  isValidTestRecipientEmail,
  normalizeOvernightMailPresetId,
  normalizeTestRecipient,
  resolveOvernightMailPresetSpec,
} from "./presetsAndConfig.js";
import {
  AGENT_MAIL_CLI_COMMAND,
  AGENT_MAIL_INSTALL_TIMEOUT_MS,
  AGENT_MAIL_LOGIN_MAX_LIFETIME_MS,
  AGENT_MAIL_LOGIN_URL_WAIT_MS,
  AGENT_MAIL_NPM_PACKAGE,
  AGENT_MAIL_PROBE_CACHE_TTL_MS,
  AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS,
  AGENT_MAIL_STATUS_TIMEOUT_MS,
  type AgentMailCommandOutput,
  type AgentMailLoginSpawnHandle,
  type AgentMailProbeCacheEntry,
  type OvernightAgentMailRuntimeSnapshot,
  type OvernightFactoryPersistedConfig,
  type OvernightMailChannelStatusSummary,
  type OvernightMailTestResult,
  type OvernightNetworkHooks,
  type OvernightSecretPresence,
  type ResolvedOvernightSecrets,
} from "./types.js";

export function resolveEffectiveMailInput(
  baseConfig: OvernightFactoryPersistedConfig,
  storedSecrets: ResolvedOvernightSecrets,
  rawOverride?: unknown,
): {
  config: OvernightFactoryPersistedConfig;
  secrets: ResolvedOvernightSecrets;
} {
  if (!isPlainRecord(rawOverride)) {
    return { config: structuredClone(baseConfig), secrets: storedSecrets };
  }

  const merged = structuredClone(baseConfig);
  if (isOvernightEmailProvider(rawOverride["emailProvider"])) {
    merged.emailProvider = rawOverride["emailProvider"];
    merged.mode = rawOverride["emailProvider"] === "gmail_oauth2" ? "gmail-oauth2" : "imap";
    if (rawOverride["emailProvider"] === "agent_mail") {
      merged.imapSmtp.preset = "agent_mail";
    }
  } else if (rawOverride["mode"] === "gmail-oauth2" || rawOverride["mode"] === "imap") {
    merged.mode = rawOverride["mode"];
    merged.emailProvider = rawOverride["mode"] === "gmail-oauth2" ? "gmail_oauth2" : "imap_smtp";
  }
  if (typeof rawOverride["agentMailAddress"] === "string") {
    merged.agentMailAddress = rawOverride["agentMailAddress"].trim();
  }
  if (typeof rawOverride["testRecipient"] === "string") {
    const normalizedTestRecipient = normalizeTestRecipient(rawOverride["testRecipient"]);
    if (
      normalizedTestRecipient.length === 0 ||
      isValidTestRecipientEmail(normalizedTestRecipient)
    ) {
      merged.testRecipient = normalizedTestRecipient;
    }
  }
  if (isPlainRecord(rawOverride["gmail"])) {
    const g = rawOverride["gmail"];
    if (typeof g["clientId"] === "string") merged.gmail.clientId = g["clientId"].trim();
    if (typeof g["boundEmail"] === "string") merged.gmail.boundEmail = g["boundEmail"].trim();
  }
  if (isPlainRecord(rawOverride["imapSmtp"])) {
    const im = rawOverride["imapSmtp"];
    const incomingEmail =
      typeof im["email"] === "string" ? im["email"].trim() : merged.imapSmtp.email;
    if (isOvernightMailPresetId(im["preset"])) {
      const canonicalPreset = normalizeOvernightMailPresetId(im["preset"], merged.imapSmtp.preset);
      merged.imapSmtp.preset = canonicalPreset;
      if (
        canonicalPreset === "agent_mail" &&
        !isOvernightEmailProvider(rawOverride["emailProvider"])
      ) {
        merged.emailProvider = "agent_mail";
        merged.mode = "imap";
      }
      if (canonicalPreset !== "custom" && canonicalPreset !== "agent_mail") {
        const presetSpec = resolveOvernightMailPresetSpec(im["preset"], incomingEmail);
        if (typeof im["imapHost"] !== "string" || im["imapHost"].trim().length === 0) {
          merged.imapSmtp.imapHost = presetSpec.imapHost;
        }
        if (im["imapPort"] === undefined) {
          merged.imapSmtp.imapPort = presetSpec.imapPort;
        }
        if (typeof im["imapSecure"] !== "boolean") {
          merged.imapSmtp.imapSecure = presetSpec.imapSecure;
        }
        if (typeof im["smtpHost"] !== "string" || im["smtpHost"].trim().length === 0) {
          merged.imapSmtp.smtpHost = presetSpec.smtpHost;
        }
        if (im["smtpPort"] === undefined) {
          merged.imapSmtp.smtpPort = presetSpec.smtpPort;
        }
        if (typeof im["smtpSecure"] !== "boolean") {
          merged.imapSmtp.smtpSecure = presetSpec.smtpSecure;
        }
      }
    }
    if (typeof im["email"] === "string") merged.imapSmtp.email = incomingEmail;
    if (
      typeof im["imapHost"] === "string" &&
      (merged.imapSmtp.preset === "custom" || im["imapHost"].trim().length > 0)
    ) {
      merged.imapSmtp.imapHost = im["imapHost"].trim();
    }
    if (im["imapPort"] !== undefined) {
      merged.imapSmtp.imapPort = clampPort(im["imapPort"], merged.imapSmtp.imapPort);
    }
    if (typeof im["imapSecure"] === "boolean") merged.imapSmtp.imapSecure = im["imapSecure"];
    if (typeof im["imapUsername"] === "string") {
      merged.imapSmtp.imapUsername = im["imapUsername"].trim();
    }
    if (typeof im["mailbox"] === "string" && im["mailbox"].trim().length > 0) {
      merged.imapSmtp.mailbox = im["mailbox"].trim();
    }
    if (
      typeof im["smtpHost"] === "string" &&
      (merged.imapSmtp.preset === "custom" || im["smtpHost"].trim().length > 0)
    ) {
      merged.imapSmtp.smtpHost = im["smtpHost"].trim();
    }
    if (im["smtpPort"] !== undefined) {
      merged.imapSmtp.smtpPort = clampPort(im["smtpPort"], merged.imapSmtp.smtpPort);
    }
    if (typeof im["smtpSecure"] === "boolean") merged.imapSmtp.smtpSecure = im["smtpSecure"];
    if (typeof im["smtpUsername"] === "string") {
      merged.imapSmtp.smtpUsername = im["smtpUsername"].trim();
    }
    if (typeof im["useSeparateSmtpPassword"] === "boolean") {
      merged.imapSmtp.useSeparateSmtpPassword = im["useSeparateSmtpPassword"];
    }
  }

  const secretsOverride = isPlainRecord(rawOverride["secrets"]) ? rawOverride["secrets"] : {};
  const hasExplicitSmtpSecretOverride =
    typeof secretsOverride["smtpPassword"] === "string" &&
    secretsOverride["smtpPassword"].trim().length > 0;
  const effectiveSecrets: ResolvedOvernightSecrets = {
    ...storedSecrets,
    ...(typeof secretsOverride["gmailClientSecret"] === "string" &&
    secretsOverride["gmailClientSecret"].trim()
      ? { gmailClientSecret: secretsOverride["gmailClientSecret"].trim() }
      : {}),
    ...(typeof secretsOverride["gmailRefreshToken"] === "string" &&
    secretsOverride["gmailRefreshToken"].trim()
      ? { gmailRefreshToken: secretsOverride["gmailRefreshToken"].trim() }
      : {}),
    ...(typeof secretsOverride["imapPassword"] === "string" &&
    secretsOverride["imapPassword"].trim()
      ? { imapPassword: secretsOverride["imapPassword"].trim() }
      : {}),
    ...(hasExplicitSmtpSecretOverride
      ? { smtpPassword: (secretsOverride["smtpPassword"] as string).trim() }
      : {}),
  };
  if (merged.imapSmtp.useSeparateSmtpPassword === false && !hasExplicitSmtpSecretOverride) {
    delete effectiveSecrets.smtpPassword;
  }

  return { config: merged, secrets: effectiveSecrets };
}

export interface AgentMailControllerDeps {
  readonly getConfig: () => OvernightFactoryPersistedConfig;
  readonly persistConfigAndFlush: () => Promise<void>;
  readonly readSecrets: () => Promise<ResolvedOvernightSecrets>;
  readonly onConfigChanged: (() => void) | undefined;
  readonly hooks: OvernightNetworkHooks;
  readonly now: () => number;
}

export class AgentMailController {
  private readonly deps: AgentMailControllerDeps;

  private probeCache: AgentMailProbeCacheEntry | null = null;
  private probeInFlight: Promise<OvernightAgentMailRuntimeSnapshot> | null = null;
  private loginHandle: AgentMailLoginSpawnHandle | null = null;
  private loginTimer: NodeJS.Timeout | undefined;
  private authInProgress = false;
  private pendingAuthUrl: string | null = null;
  private lastError: string | null = null;
  lastTestResult: OvernightMailTestResult | null = null;

  constructor(deps: AgentMailControllerDeps) {
    this.deps = deps;
  }

  getCachedProbe(): AgentMailProbeCacheEntry | null {
    return this.probeCache;
  }

  stopActiveLogin(): void {
    if (this.loginTimer !== undefined) {
      clearTimeout(this.loginTimer);
      this.loginTimer = undefined;
    }
    if (this.loginHandle !== null) {
      const handle = this.loginHandle;
      this.loginHandle = null;
      handle.kill();
    }
    this.authInProgress = false;
    this.pendingAuthUrl = null;
  }

  async resolveCliPath(refreshEnvIfMissing = false): Promise<string | null> {
    try {
      if (this.deps.hooks.findAgentMailCli) {
        return this.deps.hooks.findAgentMailCli();
      }
      const direct = await defaultFindAgentMailCliAsync();
      if (direct) return direct;
      if (refreshEnvIfMissing && NodeProcess.platform === "win32") {
        await refreshWindowsEnvironmentFromRegistry().catch(() => undefined);
        return await defaultFindAgentMailCliAsync();
      }
      return null;
    } catch {
      return null;
    }
  }

  runCli(
    cliPath: string,
    args: readonly string[],
    timeoutMs: number,
    options?: { cwd?: string },
  ): Promise<AgentMailCommandOutput> {
    return (this.deps.hooks.runAgentMailCli ?? defaultRunAgentMailCli)(
      cliPath,
      args,
      timeoutMs,
      options,
    );
  }

  buildSnapshot(base: {
    cliInstalled: boolean;
    version: string | null;
    cliPath?: string;
    loggedIn: boolean;
    authorizedEmail: string | null;
    scopes: string[];
    dailySendQuota: number | null;
    lastError: string | null;
  }): OvernightAgentMailRuntimeSnapshot {
    const config = this.deps.getConfig();
    const resolvedEmail = base.authorizedEmail ?? (config.agentMailAddress || null);
    const loggedIn = Boolean(base.loggedIn || (base.cliInstalled && resolvedEmail));
    const configured = Boolean(base.cliInstalled && resolvedEmail);
    return {
      cliInstalled: base.cliInstalled,
      installed: base.cliInstalled,
      version: base.version,
      ...(base.cliPath ? { cliPath: base.cliPath } : {}),
      binaryPath: base.cliPath ?? null,
      loggedIn,
      authorizedEmail: resolvedEmail,
      address: resolvedEmail,
      configured,
      ...(base.scopes.length > 0 ? { scopes: [...base.scopes] } : {}),
      ...(base.dailySendQuota !== null ? { dailySendQuota: base.dailySendQuota } : {}),
      authInProgress: this.authInProgress,
      pendingAuthUrl: this.pendingAuthUrl,
      lastError: this.lastError ?? base.lastError,
    };
  }

  buildMailChannelStatusSummary(
    secrets: OvernightSecretPresence,
    agentMail: OvernightAgentMailRuntimeSnapshot,
  ): OvernightMailChannelStatusSummary {
    const config = this.deps.getConfig();
    const activeProvider = config.emailProvider;
    const detectedAgentMailReady = Boolean(agentMail.cliInstalled && agentMail.authorizedEmail);
    const detectedAgentMailAddress = agentMail.authorizedEmail ?? null;

    if (activeProvider === "agent_mail") {
      const addr = agentMail.authorizedEmail || config.agentMailAddress || null;
      const configured = Boolean(agentMail.cliInstalled && addr);
      const scopes = agentMail.scopes ?? [];
      const inboundReady = configured && (scopes.length === 0 || scopes.includes("mail:read"));
      const outboundReady = configured && (scopes.length === 0 || scopes.includes("mail:send"));
      return {
        activeProvider,
        configured,
        ready: configured && inboundReady && outboundReady,
        address: addr,
        inboundReady,
        outboundReady,
        detectedAgentMailReady,
        detectedAgentMailAddress,
        label: configured ? "已配置" : agentMail.cliInstalled ? "已安装 CLI · 待授权" : "未配置",
        summary: configured
          ? `Agent 邮箱已就绪（${addr}${agentMail.version ? ` · v${agentMail.version}` : ""}）`
          : agentMail.cliInstalled
            ? `已检测到 ${AGENT_MAIL_CLI_COMMAND}${agentMail.version ? ` v${agentMail.version}` : ""}，请完成 OAuth 授权登录`
            : `尚未安装 ${AGENT_MAIL_CLI_COMMAND}`,
      };
    }

    if (activeProvider === "gmail_oauth2") {
      const addr = config.gmail.boundEmail.trim() || null;
      const configured = Boolean(
        config.gmail.connected && secrets.hasGmailRefreshToken && config.gmail.clientId,
      );
      return {
        activeProvider,
        configured,
        ready: configured,
        address: addr,
        inboundReady: configured,
        outboundReady: configured,
        detectedAgentMailReady,
        detectedAgentMailAddress,
        label: configured ? "已配置" : "未配置",
        summary: configured
          ? `Gmail OAuth2 已绑定（${addr || "已授权"}）`
          : "Gmail OAuth2 尚未完成浏览器授权绑定",
      };
    }

    const email = config.imapSmtp.email.trim();
    const imapConfigured = Boolean(
      email && config.imapSmtp.imapHost.trim() && secrets.hasImapPassword,
    );
    const smtpConfigured = Boolean(
      email &&
      config.imapSmtp.smtpHost.trim() &&
      (secrets.hasSmtpPassword || secrets.hasImapPassword),
    );
    const imapSmtpConfigured = imapConfigured && smtpConfigured;

    // If IMAP/SMTP is still completely unconfigured, surface live detected Agent Mail readiness clearly!
    const effectiveConfigured = imapSmtpConfigured || detectedAgentMailReady;
    return {
      activeProvider: imapSmtpConfigured
        ? "imap_smtp"
        : detectedAgentMailReady
          ? "agent_mail"
          : "imap_smtp",
      configured: effectiveConfigured,
      ready: imapSmtpConfigured || detectedAgentMailReady,
      address: imapSmtpConfigured
        ? email
        : detectedAgentMailReady
          ? detectedAgentMailAddress
          : email || null,
      inboundReady: imapConfigured || detectedAgentMailReady,
      outboundReady: smtpConfigured || detectedAgentMailReady,
      detectedAgentMailReady,
      detectedAgentMailAddress,
      label: effectiveConfigured ? "已配置" : "未配置",
      summary: imapSmtpConfigured
        ? `IMAP/SMTP 已配置（${email}）`
        : detectedAgentMailReady
          ? `已自动检测到本机 Agent 邮箱就绪（${detectedAgentMailAddress}）`
          : "尚未配置收发邮箱凭据",
    };
  }

  async probeStatus(
    options: {
      force?: boolean;
      timeoutMs?: number;
      persistOnSuccess?: boolean;
    } = {},
  ): Promise<OvernightAgentMailRuntimeSnapshot> {
    const force = options.force === true;
    const timeoutMs = options.timeoutMs ?? AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS;
    const now = this.deps.now();

    if (
      !force &&
      this.probeCache !== null &&
      now - this.probeCache.checkedAt < AGENT_MAIL_PROBE_CACHE_TTL_MS
    ) {
      return this.buildSnapshot(this.probeCache);
    }

    if (!force && this.probeInFlight !== null) {
      return this.probeInFlight;
    }

    const execute = async (): Promise<OvernightAgentMailRuntimeSnapshot> => {
      const config = this.deps.getConfig();
      const cliPath = await this.resolveCliPath(force);
      if (!cliPath) {
        const entry: AgentMailProbeCacheEntry = {
          checkedAt: this.deps.now(),
          cliInstalled: false,
          version: null,
          loggedIn: false,
          authorizedEmail: config.agentMailAddress || null,
          scopes: [],
          dailySendQuota: null,
          lastError: null,
        };
        this.probeCache = entry;
        return this.buildSnapshot(entry);
      }

      try {
        const [meRes, verRes] = await Promise.all([
          this.runCli(cliPath, ["+me"], timeoutMs),
          this.runCli(cliPath, ["--version"], Math.min(timeoutMs, 3_000)).catch(() => ({
            exitCode: 1,
            stdout: "",
            stderr: "",
          })),
        ]);
        const version =
          verRes.exitCode === 0
            ? extractAgentMailVersion(`${verRes.stdout}\n${verRes.stderr}`)
            : null;
        const combined = `${meRes.stdout}\n${meRes.stderr}`;
        const meMeta = meRes.exitCode === 0 ? parseAgentMailMeOutput(combined) : null;
        const parsedEmail = meMeta?.email ?? null;
        let loggedIn = Boolean(parsedEmail);
        let lastError: string | null =
          meRes.exitCode === 0
            ? null
            : meRes.timedOut
              ? "检测 agently-cli +me 超时，请检查网络连接或点击「重新检测环境」。"
              : sanitizeAgentMailOutput(
                  meRes.stderr || meRes.stdout || meRes.errorMessage || "",
                  320,
                ) || null;

        // If `+me` failed (e.g. network hiccup or expired token), check local `auth status` quickly
        // so we accurately distinguish "not logged in" from "logged in locally, remote check failed".
        if (!parsedEmail) {
          try {
            const authStatusRes = await this.runCli(
              cliPath,
              ["auth", "status"],
              Math.min(timeoutMs, 3_000),
            );
            const parsedAuth = extractJsonFromCliOutput(authStatusRes.stdout);
            if (isPlainRecord(parsedAuth)) {
              const authData = isPlainRecord(parsedAuth["data"]) ? parsedAuth["data"] : parsedAuth;
              if (authData["logged_in"] === true || authData["status"] === "logged_in") {
                loggedIn = true;
                if (authData["token_status"] === "expired") {
                  lastError =
                    "本地 agently-cli 登录令牌已过期，请重新点击「发起 OAuth 浏览器授权」或执行 agently-cli auth refresh。";
                } else if (meRes.timedOut) {
                  lastError =
                    "本机已登录 agently-cli，但联网校验身份（+me）超时，请检查网络后重试。";
                }
              }
            }
          } catch {
            // Older or mocked CLI may not implement `auth status`.
          }
        }

        if (parsedEmail) {
          this.lastError = null;
          if (options.persistOnSuccess !== false && parsedEmail !== config.agentMailAddress) {
            config.agentMailAddress = parsedEmail;
            await this.deps.persistConfigAndFlush();
            this.deps.onConfigChanged?.();
          }
        }

        const entry: AgentMailProbeCacheEntry = {
          checkedAt: this.deps.now(),
          cliInstalled: true,
          version,
          cliPath,
          loggedIn,
          authorizedEmail: parsedEmail,
          scopes: meMeta?.scopes ?? [],
          dailySendQuota: meMeta?.dailySendQuota ?? null,
          lastError,
        };
        this.probeCache = entry;
        return this.buildSnapshot(entry);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const entry: AgentMailProbeCacheEntry = {
          checkedAt: this.deps.now(),
          cliInstalled: true,
          version: null,
          cliPath,
          loggedIn: Boolean(config.agentMailAddress),
          authorizedEmail: config.agentMailAddress || null,
          scopes: [],
          dailySendQuota: null,
          lastError: sanitizeAgentMailOutput(msg, 320),
        };
        this.probeCache = entry;
        return this.buildSnapshot(entry);
      }
    };

    const runPromise = execute().finally(() => {
      if (this.probeInFlight === runPromise) {
        this.probeInFlight = null;
      }
    });
    if (!force) {
      this.probeInFlight = runPromise;
    }
    return runPromise;
  }

  private async persistAgentMailActiveIfUnconfigured(
    authorizedEmail: string | null,
  ): Promise<void> {
    const config = this.deps.getConfig();
    let changed = false;
    if (authorizedEmail && authorizedEmail !== config.agentMailAddress) {
      config.agentMailAddress = authorizedEmail;
      changed = true;
    }
    const hasOtherConfigured = config.gmail.connected || Boolean(config.imapSmtp.email.trim());
    if (authorizedEmail && !hasOtherConfigured && config.emailProvider !== "agent_mail") {
      config.emailProvider = "agent_mail";
      config.mode = "imap";
      config.imapSmtp.preset = "agent_mail";
      changed = true;
    }
    if (changed) {
      await this.deps.persistConfigAndFlush();
      this.deps.onConfigChanged?.();
    }
  }

  private async handleStatusAction(startedAt: number): Promise<OvernightMailTestResult> {
    const snapshot = await this.probeStatus({
      force: true,
      timeoutMs: AGENT_MAIL_STATUS_TIMEOUT_MS,
      persistOnSuccess: true,
    });
    if (snapshot.authorizedEmail) {
      await this.persistAgentMailActiveIfUnconfigured(snapshot.authorizedEmail);
    }
    const durationMs = Math.max(1, this.deps.now() - startedAt);
    const installed = snapshot.cliInstalled;
    const authorizedEmail = snapshot.authorizedEmail ?? null;
    const ok = installed && Boolean(authorizedEmail);
    const scopes = snapshot.scopes ?? [];
    const hasSendScope = scopes.length === 0 || scopes.includes("mail:send");
    const hasReadScope = scopes.length === 0 || scopes.includes("mail:read");
    const message = !installed
      ? `未检测到 ${AGENT_MAIL_CLI_COMMAND}，请先点击「一键安装 / 更新 CLI」安装 ${AGENT_MAIL_NPM_PACKAGE}。`
      : authorizedEmail
        ? `Agent 邮箱已配置并授权：${authorizedEmail}${snapshot.version ? `（agently-cli v${snapshot.version}）` : ""}`
        : snapshot.lastError ||
          `已安装 ${AGENT_MAIL_CLI_COMMAND}${snapshot.version ? ` v${snapshot.version}` : ""}，但尚未完成 OAuth 授权，请点击「发起 OAuth 浏览器授权」。`;

    const res: OvernightMailTestResult = {
      ok: ok && hasSendScope && hasReadScope,
      mode: "imap",
      emailProvider: "agent_mail",
      agentMailAction: "status",
      installed,
      version: snapshot.version,
      ...(snapshot.cliPath ? { cliPath: snapshot.cliPath } : {}),
      binaryPath: snapshot.binaryPath,
      loggedIn: snapshot.loggedIn,
      configured: snapshot.configured,
      authorizedEmail,
      address: authorizedEmail,
      authInProgress: Boolean(snapshot.authInProgress),
      authUrl: snapshot.pendingAuthUrl ?? null,
      agentMail: snapshot,
      checkedAt: this.deps.now(),
      durationMs,
      inbound: {
        ok: ok && hasReadScope,
        latencyMs: durationMs,
        message:
          ok && !hasReadScope
            ? "当前 Agent 邮箱授权缺少 mail:read 收信权限，请重新发起 OAuth 授权。"
            : message,
        ...(snapshot.cliPath ? { detail: snapshot.cliPath } : {}),
      },
      outbound: {
        ok: ok && hasSendScope,
        latencyMs: durationMs,
        message:
          ok && !hasSendScope
            ? "当前 Agent 邮箱授权缺少 mail:send 发信权限，请重新发起 OAuth 授权。"
            : ok
              ? `agently-cli 发信通道就绪（${authorizedEmail}${snapshot.dailySendQuota ? ` · 日额度 ${snapshot.dailySendQuota} 封` : ""}）`
              : message,
      },
      message,
    };
    this.lastTestResult = res;
    return res;
  }

  private async handleInstallAction(startedAt: number): Promise<OvernightMailTestResult> {
    const installFn = this.deps.hooks.installAgentMailCli ?? defaultInstallAgentMailCli;
    const cmdOut = await installFn(AGENT_MAIL_INSTALL_TIMEOUT_MS);
    this.probeCache = null;

    const stdout = sanitizeAgentMailOutput(cmdOut.stdout);
    const stderr = sanitizeAgentMailOutput(cmdOut.stderr);
    const snapshot = await this.probeStatus({
      force: true,
      timeoutMs: AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS,
      persistOnSuccess: true,
    });
    if (snapshot.authorizedEmail) {
      await this.persistAgentMailActiveIfUnconfigured(snapshot.authorizedEmail);
    }
    const durationMs = Math.max(1, this.deps.now() - startedAt);
    const ok = cmdOut.exitCode === 0 && snapshot.cliInstalled;
    const message = ok
      ? snapshot.authorizedEmail
        ? `已安装并验证 ${AGENT_MAIL_NPM_PACKAGE}${snapshot.version ? ` v${snapshot.version}` : ""}（当前已授权邮箱：${snapshot.authorizedEmail}）。`
        : `已成功安装 / 更新 ${AGENT_MAIL_NPM_PACKAGE}${snapshot.version ? ` v${snapshot.version}` : ""}，接下来请点击「发起 OAuth 浏览器授权」。`
      : cmdOut.timedOut
        ? `安装 ${AGENT_MAIL_NPM_PACKAGE} 超时，请检查网络连接或在终端手动运行 npm install -g ${AGENT_MAIL_NPM_PACKAGE}。`
        : `安装 ${AGENT_MAIL_NPM_PACKAGE} 失败（退出码 ${cmdOut.exitCode}）：${stderr || cmdOut.errorMessage || stdout || "未知错误"}`;

    this.lastError = ok ? null : message;

    return {
      ok,
      mode: "imap",
      emailProvider: "agent_mail",
      agentMailAction: "install",
      installed: snapshot.cliInstalled,
      version: snapshot.version,
      ...(snapshot.cliPath ? { cliPath: snapshot.cliPath } : {}),
      binaryPath: snapshot.binaryPath,
      loggedIn: snapshot.loggedIn,
      configured: snapshot.configured,
      authorizedEmail: snapshot.authorizedEmail ?? null,
      address: snapshot.authorizedEmail ?? null,
      authInProgress: Boolean(snapshot.authInProgress),
      authUrl: snapshot.pendingAuthUrl ?? null,
      stdout,
      stderr,
      agentMail: {
        ...snapshot,
        lastError: ok ? null : message,
      },
      checkedAt: this.deps.now(),
      durationMs,
      inbound: {
        ok,
        latencyMs: durationMs,
        message,
      },
      outbound: {
        ok,
        latencyMs: durationMs,
        message,
      },
      message,
    };
  }

  private async handleLoginAction(startedAt: number): Promise<OvernightMailTestResult> {
    const config = this.deps.getConfig();
    const cliPath = await this.resolveCliPath(true);
    if (!cliPath) {
      const durationMs = Math.max(1, this.deps.now() - startedAt);
      const message = `尚未安装 ${AGENT_MAIL_CLI_COMMAND}，请先执行步骤 1 安装 ${AGENT_MAIL_NPM_PACKAGE}。`;
      return {
        ok: false,
        mode: "imap",
        emailProvider: "agent_mail",
        agentMailAction: "login",
        installed: false,
        version: null,
        binaryPath: null,
        loggedIn: false,
        configured: false,
        authorizedEmail: config.agentMailAddress || null,
        address: config.agentMailAddress || null,
        authUrl: null,
        authInProgress: false,
        agentMail: {
          cliInstalled: false,
          installed: false,
          version: null,
          binaryPath: null,
          loggedIn: false,
          authorizedEmail: config.agentMailAddress || null,
          address: config.agentMailAddress || null,
          configured: false,
          authInProgress: false,
          pendingAuthUrl: null,
          lastError: message,
        },
        checkedAt: this.deps.now(),
        durationMs,
        inbound: { ok: false, latencyMs: durationMs, message },
        outbound: { ok: false, latencyMs: durationMs, message },
        message,
      };
    }

    if (this.authInProgress && this.pendingAuthUrl) {
      const durationMs = Math.max(1, this.deps.now() - startedAt);
      const message = "请点击或复制以下链接在浏览器中完成授权：";
      const existingEmail = config.agentMailAddress || null;
      return {
        ok: true,
        mode: "imap",
        emailProvider: "agent_mail",
        agentMailAction: "login",
        installed: true,
        version: this.probeCache?.version ?? null,
        cliPath,
        binaryPath: cliPath,
        loggedIn: Boolean(existingEmail),
        configured: Boolean(existingEmail),
        authorizedEmail: existingEmail,
        address: existingEmail,
        authUrl: this.pendingAuthUrl,
        authInProgress: true,
        agentMail: {
          cliInstalled: true,
          installed: true,
          version: this.probeCache?.version ?? null,
          cliPath,
          binaryPath: cliPath,
          loggedIn: Boolean(existingEmail),
          authorizedEmail: existingEmail,
          address: existingEmail,
          configured: Boolean(existingEmail),
          authInProgress: true,
          pendingAuthUrl: this.pendingAuthUrl,
          lastError: null,
        },
        checkedAt: this.deps.now(),
        durationMs,
        inbound: { ok: true, latencyMs: durationMs, message },
        outbound: { ok: true, latencyMs: durationMs, message },
        message,
      };
    }

    this.stopActiveLogin();
    const spawnLogin = this.deps.hooks.spawnAgentMailLogin ?? defaultSpawnAgentMailLogin;
    const urlWaitMs = this.deps.hooks.agentMailLoginUrlWaitMs ?? AGENT_MAIL_LOGIN_URL_WAIT_MS;
    const handle = spawnLogin(cliPath);
    this.loginHandle = handle;
    this.authInProgress = true;
    this.pendingAuthUrl = null;
    this.lastError = null;

    this.loginTimer = setTimeout(() => {
      if (this.loginHandle === handle) {
        this.lastError = "OAuth 授权等待超时，请重新发起授权。";
        this.stopActiveLogin();
      }
    }, AGENT_MAIL_LOGIN_MAX_LIFETIME_MS);
    this.loginTimer.unref?.();

    let combinedOutput = "";

    const captured = await new Promise<{
      ok: boolean;
      authUrl: string | null;
      authInProgress: boolean;
      authorizedEmail: string | null;
      message: string;
    }>((resolveCapture) => {
      let settled = false;
      const finish = (outcome: {
        ok: boolean;
        authUrl: string | null;
        authInProgress: boolean;
        authorizedEmail: string | null;
        message: string;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        resolveCapture(outcome);
      };

      const waitTimer = setTimeout(() => {
        const sanitized = sanitizeAgentMailOutput(combinedOutput, 400);
        this.lastError = sanitized || "启动 agently-cli auth login 超时，未捕获到浏览器授权链接。";
        if (this.loginHandle === handle) {
          this.stopActiveLogin();
        }
        finish({
          ok: false,
          authUrl: null,
          authInProgress: false,
          authorizedEmail: this.deps.getConfig().agentMailAddress || null,
          message: this.lastError,
        });
      }, urlWaitMs);
      waitTimer.unref?.();

      const inspectChunk = (chunk: string) => {
        combinedOutput += chunk;
        if (this.pendingAuthUrl === null) {
          const url = extractOpaqueOAuthUrl(combinedOutput);
          if (url) {
            this.pendingAuthUrl = url;
            finish({
              ok: true,
              authUrl: url,
              authInProgress: true,
              authorizedEmail: this.deps.getConfig().agentMailAddress || null,
              message: "请点击或复制以下链接在浏览器中完成授权：",
            });
          }
        }
      };

      handle.onStdout(inspectChunk);
      handle.onStderr(inspectChunk);

      handle.onError((err) => {
        const msg = `无法启动 ${AGENT_MAIL_CLI_COMMAND} auth login：${err.message}`;
        this.lastError = msg;
        if (this.loginHandle === handle) {
          this.stopActiveLogin();
        }
        finish({
          ok: false,
          authUrl: null,
          authInProgress: false,
          authorizedEmail: this.deps.getConfig().agentMailAddress || null,
          message: msg,
        });
      });

      handle.onExit((code) => {
        if (this.loginTimer !== undefined && this.loginHandle === handle) {
          clearTimeout(this.loginTimer);
          this.loginTimer = undefined;
        }
        if (this.loginHandle === handle) {
          this.loginHandle = null;
        }
        this.authInProgress = false;
        this.pendingAuthUrl = null;

        if (code === 0) {
          this.lastError = null;
          void this.probeStatus({
            force: true,
            timeoutMs: AGENT_MAIL_STATUS_TIMEOUT_MS,
            persistOnSuccess: true,
          }).then(async (probed) => {
            if (probed.authorizedEmail) {
              await this.persistAgentMailActiveIfUnconfigured(probed.authorizedEmail);
            }
            finish({
              ok: true,
              authUrl: null,
              authInProgress: false,
              authorizedEmail: probed.authorizedEmail ?? null,
              message: probed.authorizedEmail
                ? `邮箱地址 ${probed.authorizedEmail} 已授权成功，可以用它来收发邮件了。`
                : "Agent 邮箱 OAuth 授权已完成，请点击「检测授权身份」同步邮箱地址。",
            });
          });
        } else {
          const detail = sanitizeAgentMailOutput(combinedOutput, 400);
          const msg = `agently-cli auth login 异常退出（退出码 ${code ?? "null"}）${detail ? `：${detail}` : ""}`;
          this.lastError = msg;
          finish({
            ok: false,
            authUrl: null,
            authInProgress: false,
            authorizedEmail: this.deps.getConfig().agentMailAddress || null,
            message: msg,
          });
        }
      });
    });

    const durationMs = Math.max(1, this.deps.now() - startedAt);
    const snapshot: OvernightAgentMailRuntimeSnapshot = {
      cliInstalled: true,
      installed: true,
      version: this.probeCache?.version ?? null,
      cliPath,
      binaryPath: cliPath,
      loggedIn: Boolean(captured.authorizedEmail),
      authorizedEmail: captured.authorizedEmail,
      address: captured.authorizedEmail,
      configured: Boolean(captured.authorizedEmail),
      authInProgress: captured.authInProgress,
      pendingAuthUrl: captured.authUrl,
      lastError: captured.ok ? null : captured.message,
    };
    return {
      ok: captured.ok,
      mode: "imap",
      emailProvider: "agent_mail",
      agentMailAction: "login",
      installed: true,
      version: snapshot.version,
      cliPath,
      binaryPath: cliPath,
      loggedIn: snapshot.loggedIn,
      configured: snapshot.configured,
      authorizedEmail: captured.authorizedEmail,
      address: captured.authorizedEmail,
      authUrl: captured.authUrl,
      authInProgress: captured.authInProgress,
      agentMail: snapshot,
      checkedAt: this.deps.now(),
      durationMs,
      inbound: {
        ok: captured.ok,
        latencyMs: durationMs,
        message: captured.message,
      },
      outbound: {
        ok: captured.ok,
        latencyMs: durationMs,
        message: captured.message,
      },
      message: captured.message,
    };
  }

  private async handleVerifyConnection(startedAt: number): Promise<OvernightMailTestResult> {
    const snapshot = await this.probeStatus({
      force: true,
      timeoutMs: AGENT_MAIL_STATUS_TIMEOUT_MS,
      persistOnSuccess: true,
    });
    const email = snapshot.authorizedEmail ?? null;
    const isValidAgentMailbox = Boolean(email && /@agent\.qq\.com$/i.test(email));
    if (isValidAgentMailbox && email) {
      await this.persistAgentMailActiveIfUnconfigured(email);
    }

    const scopes = snapshot.scopes ?? [];
    const hasReadScope = scopes.length === 0 || scopes.includes("mail:read");
    const hasSendScope = scopes.length === 0 || scopes.includes("mail:send");
    const inboundOk = snapshot.cliInstalled && isValidAgentMailbox && hasReadScope;
    let outboundOk = snapshot.cliInstalled && isValidAgentMailbox && hasSendScope;
    let outboundMessage = outboundOk
      ? `Agent 邮箱发信就绪（agently-cli · ${email}${snapshot.dailySendQuota ? ` · 日额度 ${snapshot.dailySendQuota} 封` : ""}）`
      : !hasSendScope && isValidAgentMailbox
        ? "当前 Agent 邮箱授权缺少 mail:send 发信权限，请重新发起 OAuth 授权。"
        : !snapshot.cliInstalled
          ? `未检测到 ${AGENT_MAIL_CLI_COMMAND}，请先安装 ${AGENT_MAIL_NPM_PACKAGE}。`
          : email
            ? `检测到已登录邮箱 ${email}，但并非 @agent.qq.com 地址，请重新授权腾讯 Agent 邮箱。`
            : snapshot.lastError ||
              "尚未完成 Agent 邮箱 OAuth 授权，请点击「发起 OAuth 浏览器授权」后重试。";
    let outboundHint: string | undefined;

    // Validate outbound CLI send syntax with `--dry-run` (zero network spam!) when CLI is ready.
    const outboundStart = this.deps.now();
    if (outboundOk && snapshot.cliPath && email) {
      const dryRunRes = await this.runCli(
        snapshot.cliPath,
        [
          "message",
          "+send",
          "--to",
          email,
          "--subject",
          "Prismux send check",
          "--body",
          "Prismux outbound send verification",
          "--body-format",
          "plain",
          "--confirmed",
          "--dry-run",
        ],
        Math.min(AGENT_MAIL_STATUS_TIMEOUT_MS, 5_000),
      );
      if (dryRunRes.exitCode !== 0) {
        const combined = `${dryRunRes.stderr} ${dryRunRes.stdout}`;
        if (!/unknown flag|unknown option|unrecognized/i.test(combined)) {
          outboundOk = false;
          outboundMessage = `agently-cli 发信校验失败（退出码 ${dryRunRes.exitCode}）：${sanitizeAgentMailOutput(dryRunRes.stderr || dryRunRes.stdout || dryRunRes.errorMessage || "", 260)}`;
          outboundHint = "请确认 agently-cli 已升级至最新版本且 OAuth 令牌未过期。";
        }
      }
    }
    const outboundLatency = Math.max(1, this.deps.now() - outboundStart);
    const durationMs = Math.max(1, this.deps.now() - startedAt);
    const ok = inboundOk && outboundOk;

    const baseFailMsg = !snapshot.cliInstalled
      ? `未检测到 ${AGENT_MAIL_CLI_COMMAND}，请先安装 ${AGENT_MAIL_NPM_PACKAGE}。`
      : !isValidAgentMailbox
        ? email
          ? `检测到已登录邮箱 ${email}，但并非 @agent.qq.com 地址，请重新授权腾讯 Agent 邮箱。`
          : snapshot.lastError ||
            "尚未完成 Agent 邮箱 OAuth 授权，请点击「发起 OAuth 浏览器授权」后重试。"
        : !inboundOk
          ? "当前 Agent 邮箱授权缺少 mail:read 收信权限，请重新发起 OAuth 授权。"
          : outboundMessage;

    const message = ok
      ? `Agent 邮箱双向收发校验通过（${email}${snapshot.version ? ` · v${snapshot.version}` : ""}）。`
      : baseFailMsg;

    const res: OvernightMailTestResult = {
      ok,
      mode: "imap",
      emailProvider: "agent_mail",
      installed: snapshot.cliInstalled,
      version: snapshot.version,
      ...(snapshot.cliPath ? { cliPath: snapshot.cliPath } : {}),
      binaryPath: snapshot.binaryPath,
      loggedIn: snapshot.loggedIn,
      configured: snapshot.configured,
      authorizedEmail: email,
      address: email,
      authInProgress: Boolean(snapshot.authInProgress),
      authUrl: snapshot.pendingAuthUrl ?? null,
      agentMail: snapshot,
      checkedAt: this.deps.now(),
      durationMs,
      inbound: {
        ok: inboundOk,
        latencyMs: durationMs,
        message: inboundOk ? `Agent 邮箱收信就绪（${email}）` : baseFailMsg,
        ...(snapshot.cliPath ? { detail: snapshot.cliPath } : {}),
      },
      outbound: {
        ok: outboundOk,
        latencyMs: outboundLatency,
        message: outboundMessage,
        ...(outboundHint ? { hint: outboundHint } : {}),
      },
      message,
    };
    this.lastTestResult = res;
    return res;
  }

  async testMailConnection(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<OvernightMailTestResult> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/test-mail");
    const startedAt = this.deps.now();

    if (isPlainRecord(rawBody) && isOvernightAgentMailAction(rawBody["agentMailAction"])) {
      const action = rawBody["agentMailAction"];
      if (action === "status") {
        return this.handleStatusAction(startedAt);
      }
      if (action === "install") {
        return this.handleInstallAction(startedAt);
      }
      return this.handleLoginAction(startedAt);
    }

    const storedSecrets = await this.deps.readSecrets();
    const { config, secrets } = resolveEffectiveMailInput(
      this.deps.getConfig(),
      storedSecrets,
      rawBody,
    );

    if (config.emailProvider === "agent_mail") {
      return this.handleVerifyConnection(startedAt);
    }

    if (config.mode === "gmail-oauth2") {
      const probeStart = this.deps.now();
      if (!config.gmail.clientId || !secrets.gmailClientSecret) {
        const res: OvernightMailTestResult = {
          ok: false,
          mode: "gmail-oauth2",
          checkedAt: this.deps.now(),
          durationMs: Math.max(1, this.deps.now() - startedAt),
          inbound: {
            ok: false,
            latencyMs: 0,
            message: "缺少 Google OAuth Client ID 或已密封的 Client Secret。",
          },
          outbound: {
            ok: false,
            latencyMs: 0,
            message: "请先完成 Gmail OAuth2 配置与浏览器授权绑定。",
          },
          message: "Gmail OAuth2 尚未完成凭据配置。",
        };
        this.lastTestResult = res;
        return res;
      }
      if (!secrets.gmailRefreshToken) {
        const res: OvernightMailTestResult = {
          ok: false,
          mode: "gmail-oauth2",
          checkedAt: this.deps.now(),
          durationMs: Math.max(1, this.deps.now() - startedAt),
          inbound: {
            ok: false,
            latencyMs: 0,
            message: "尚未绑定 Gmail 账号（缺少已密封的 Refresh Token）。",
          },
          outbound: {
            ok: false,
            latencyMs: 0,
            message: "请先点击「一键浏览器登录绑定 Gmail」完成授权。",
          },
          message: "请先完成 Gmail 浏览器 OAuth 登录绑定。",
        };
        this.lastTestResult = res;
        return res;
      }

      try {
        const fetchImpl = this.deps.hooks.fetchFn ?? fetch;
        const refreshed = await refreshGmailAccessToken(
          fetchImpl,
          config.gmail.clientId,
          secrets.gmailClientSecret,
          secrets.gmailRefreshToken,
        );
        const accessToken = refreshed.accessToken;
        const profileRes = await fetchImpl(
          "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );
        if (!profileRes.ok) {
          throw new Error(`Gmail Profile 检查失败 (HTTP ${profileRes.status})`);
        }
        const profile = (await profileRes.json()) as {
          emailAddress?: string;
          messagesTotal?: number;
        };
        const latencyMs = Math.max(1, this.deps.now() - probeStart);
        const emailLabel = profile.emailAddress ?? config.gmail.boundEmail ?? "Gmail";
        const grantedScopes = refreshed.scope
          ? refreshed.scope.split(/\s+/).filter((s) => s.length > 0)
          : [];
        const hasSendScope =
          grantedScopes.length === 0 ||
          grantedScopes.some(
            (s) =>
              s.includes("gmail.send") ||
              s.includes("gmail.compose") ||
              s.includes("mail.google.com"),
          );
        const ok = hasSendScope;
        const res: OvernightMailTestResult = {
          ok,
          mode: "gmail-oauth2",
          emailProvider: "gmail_oauth2",
          checkedAt: this.deps.now(),
          durationMs: Math.max(1, this.deps.now() - startedAt),
          inbound: {
            ok: true,
            latencyMs,
            message: `Gmail API 收信通道正常（${emailLabel}）`,
            ...(profile.messagesTotal !== undefined
              ? { detail: `历史邮件 ${profile.messagesTotal} 封` }
              : {}),
          },
          outbound: hasSendScope
            ? {
                ok: true,
                latencyMs,
                message: "Gmail OAuth2 发信权限就绪（gmail.send）",
              }
            : {
                ok: false,
                latencyMs,
                message: "当前 Gmail OAuth 令牌缺少 gmail.send 发信权限。",
                hint: "请在 Google Cloud 同意屏幕添加 gmail.send Scope 后解除绑定并重新授权。",
              },
          message: ok
            ? `Gmail OAuth2 收发连通性校验通过（${latencyMs} ms）。`
            : "Gmail OAuth2 收信正常，但缺少发信权限（gmail.send）。",
        };
        this.lastTestResult = res;
        return res;
      } catch (err) {
        const latencyMs = Math.max(1, this.deps.now() - probeStart);
        const msg = err instanceof Error ? err.message : String(err);
        const res: OvernightMailTestResult = {
          ok: false,
          mode: "gmail-oauth2",
          emailProvider: "gmail_oauth2",
          checkedAt: this.deps.now(),
          durationMs: Math.max(1, this.deps.now() - startedAt),
          inbound: { ok: false, latencyMs, message: msg },
          outbound: { ok: false, latencyMs, message: msg },
          message: `Gmail OAuth2 连通性测试失败：${msg}`,
        };
        this.lastTestResult = res;
        return res;
      }
    }

    // IMAP / SMTP dual probe
    const imapUser = config.imapSmtp.imapUsername || config.imapSmtp.email;
    const smtpUser = config.imapSmtp.smtpUsername || config.imapSmtp.email;
    const imapPass = secrets.imapPassword ?? "";
    const smtpPass =
      config.imapSmtp.useSeparateSmtpPassword === false
        ? imapPass
        : secrets.smtpPassword || imapPass;

    const probeImap = this.deps.hooks.probeImap ?? defaultProbeImapConnection;
    const probeSmtp = this.deps.hooks.probeSmtp ?? defaultProbeSmtpConnection;

    const [inbound, outbound] = await Promise.all([
      probeImap({
        host: config.imapSmtp.imapHost,
        port: config.imapSmtp.imapPort,
        secure: config.imapSmtp.imapSecure,
        username: imapUser,
        password: imapPass,
        mailbox: config.imapSmtp.mailbox,
      }),
      probeSmtp({
        host: config.imapSmtp.smtpHost,
        port: config.imapSmtp.smtpPort,
        secure: config.imapSmtp.smtpSecure,
        username: smtpUser,
        password: smtpPass,
        fromAddress: config.imapSmtp.email || smtpUser,
        fromName: config.imapSmtp.fromName,
      }),
    ]);

    const ok = inbound.ok && outbound.ok;
    const durationMs = Math.max(1, this.deps.now() - startedAt);
    const res: OvernightMailTestResult = {
      ok,
      mode: "imap",
      emailProvider: "imap_smtp",
      checkedAt: this.deps.now(),
      durationMs,
      inbound,
      outbound,
      message: ok
        ? `IMAP 与 SMTP 双向收发连通性测试全部通过（${durationMs} ms）。`
        : !inbound.ok && !outbound.ok
          ? `IMAP 与 SMTP 均连接失败：收信(${inbound.message}) / 发信(${outbound.message})`
          : !inbound.ok
            ? `IMAP 收信验证失败：${inbound.message}`
            : `SMTP 发信验证失败：${outbound.message}`,
    };
    this.lastTestResult = res;
    return res;
  }
}
