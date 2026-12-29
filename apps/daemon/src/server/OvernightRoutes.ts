import * as NodePath from "node:path";
import type { EncryptedPluginCredentialStore } from "@prismux/cordis-kernel";
import type { CallerScope, OutboundFileAttachment } from "@prismux/protocol";
import type { ChiefIngressDispatcher } from "../chief/ChiefIngressDispatcher.js";
import {
  normalizeBaseEmailSubject,
  renderOutboundEmailBody,
  resolveOutboundEmailSubject,
  stripQuotedEmailReply,
  type RenderedOutboundEmailBody,
  type StripQuotedEmailReplyInput,
  type StripQuotedEmailReplyResult,
} from "../chief/EmailGovernanceHelpers.js";
import {
  OvernightCircuitBreaker,
  normalizeOvernightCircuitBreakerConfig,
  type OvernightCircuitBreakerSnapshot,
} from "../workflows/OvernightCircuitBreaker.js";
import {
  OvernightFactory,
  createDefaultOvernightCodingExecutor,
} from "../workflows/OvernightFactory.js";
import { BusinessRouteError, isPlainRecord } from "./business/errors.js";
import { AgentMailController } from "./overnight/agentMailActions.js";
import {
  extractAgentMailAddress,
  extractAgentMailVersion,
  extractJsonFromCliOutput,
  extractOpaqueOAuthUrl,
  getAgentMailCliSearchDirs,
  parseAgentMailListMessages,
  parseAgentMailMeOutput,
  sanitizeAgentMailOutput,
  stripAnsiEscapes,
} from "./overnight/agentMailCli.js";
import { OvernightEmailChannelManager } from "./overnight/emailReplyAndPolling.js";
import { GmailOAuthController } from "./overnight/gmailOAuth.js";
import {
  sendTestMorningReportAction,
  type MailChannelAdapterDeps,
} from "./overnight/mailChannelAdapters.js";
import {
  buildRfc2822MimeMessage,
  defaultProbeImapConnection,
  defaultProbeSmtpConnection,
  defaultSendSmtpMail,
  resolveEffectiveSmtpFromAddress,
} from "./overnight/mimeAndSmtp.js";
import { OvernightPersistenceStore } from "./overnight/overnightStorage.js";
import {
  NETEASE_MAIL_DOMAIN_HOSTS,
  OVERNIGHT_MAIL_PRESETS,
  OVERNIGHT_MAIL_PRESET_ORDER,
  assertOwnerChief,
  clampPollMinutes,
  clampPort,
  createDefaultOvernightConfig,
  detectNeteaseDomainFromEmail,
  extractEmailAddress,
  hasWildcardSenderRules,
  isOvernightEmailProvider,
  isOvernightMailPresetId,
  isSenderAllowed,
  isStrictPersonalSenderAllowed,
  isValidTestRecipientEmail,
  isWithinExecutionWindow,
  normalizeAllowedSenders,
  normalizeOvernightMailPresetId,
  normalizeTestRecipient,
  normalizeTimeHHMM,
  resolveOvernightMailPresetSpec,
} from "./overnight/presetsAndConfig.js";
import { OvernightTaskAndRunExecutor } from "./overnight/taskAndRunExecutor.js";
import {
  AGENT_MAIL_CLI_COMMAND,
  AGENT_MAIL_DOC_URL,
  AGENT_MAIL_NPM_PACKAGE,
  AGENT_MAIL_PORTAL_URL,
  AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS,
  AGENT_MAIL_STATUS_TIMEOUT_MS,
  OVERNIGHT_CREDENTIAL_BUCKET,
  type AgentMailCommandOutput,
  type AgentMailLoginSpawnHandle,
  type AgentMailMeMetadata,
  type EmailInboxRecord,
  type ImapProbeParams,
  type OutboundEmailMimeAttachment,
  type OutboundMailPayloadWithAttachments,
  type OvernightAgentMailAction,
  type OvernightAgentMailRuntimeSnapshot,
  type OvernightCanonicalMailPresetId,
  type OvernightConfigSnapshot,
  type OvernightEmailProvider,
  type OvernightFactoryPersistedConfig,
  type OvernightGmailConfig,
  type OvernightGmailOAuthCallbackResult,
  type OvernightGmailOAuthStartResult,
  type OvernightImapSmtpConfig,
  type OvernightMailChannelStatusSummary,
  type OvernightMailPresetId,
  type OvernightMailPresetSpec,
  type OvernightMailProbeChannelResult,
  type OvernightMailTestResult,
  type OvernightNeteaseDomain,
  type OvernightNetworkHooks,
  type OvernightPollNowResult,
  type OvernightRouteServiceOptions,
  type OvernightRunLogEntry,
  type OvernightRunRecord,
  type OvernightRunStatus,
  type OvernightSecretPresence,
  type OvernightStatusSnapshot,
  type OvernightStrategyConfig,
  type OvernightTaskDefinition,
  type OvernightTestReportResult,
  type OvernightWindowMode,
  type ResolvedOvernightSecrets,
  type SentMailRegistryEntry,
  type SmtpConfigParams,
} from "./overnight/types.js";

export {
  AGENT_MAIL_CLI_COMMAND,
  AGENT_MAIL_DOC_URL,
  AGENT_MAIL_NPM_PACKAGE,
  AGENT_MAIL_PORTAL_URL,
  NETEASE_MAIL_DOMAIN_HOSTS,
  OVERNIGHT_CREDENTIAL_BUCKET,
  OVERNIGHT_MAIL_PRESETS,
  OVERNIGHT_MAIL_PRESET_ORDER,
  buildRfc2822MimeMessage,
  createDefaultOvernightConfig,
  defaultProbeImapConnection,
  defaultProbeSmtpConnection,
  defaultSendSmtpMail,
  detectNeteaseDomainFromEmail,
  extractAgentMailAddress,
  extractAgentMailVersion,
  extractEmailAddress,
  extractJsonFromCliOutput,
  extractOpaqueOAuthUrl,
  getAgentMailCliSearchDirs,
  hasWildcardSenderRules,
  isSenderAllowed,
  isStrictPersonalSenderAllowed,
  isWithinExecutionWindow,
  normalizeAllowedSenders,
  normalizeBaseEmailSubject,
  normalizeOvernightMailPresetId,
  parseAgentMailListMessages,
  parseAgentMailMeOutput,
  renderOutboundEmailBody,
  resolveEffectiveSmtpFromAddress,
  resolveOutboundEmailSubject,
  resolveOvernightMailPresetSpec,
  sanitizeAgentMailOutput,
  stripAnsiEscapes,
  stripQuotedEmailReply,
  type AgentMailCommandOutput,
  type AgentMailLoginSpawnHandle,
  type AgentMailMeMetadata,
  type EmailInboxRecord,
  type ImapProbeParams,
  type OutboundEmailMimeAttachment,
  type OutboundMailPayloadWithAttachments,
  type OvernightAgentMailAction,
  type OvernightAgentMailRuntimeSnapshot,
  type OvernightCanonicalMailPresetId,
  type OvernightConfigSnapshot,
  type OvernightEmailProvider,
  type OvernightFactoryPersistedConfig,
  type OvernightGmailConfig,
  type OvernightGmailOAuthCallbackResult,
  type OvernightGmailOAuthStartResult,
  type OvernightImapSmtpConfig,
  type OvernightMailChannelStatusSummary,
  type OvernightMailPresetId,
  type OvernightMailPresetSpec,
  type OvernightMailProbeChannelResult,
  type OvernightMailTestResult,
  type OvernightNeteaseDomain,
  type OvernightNetworkHooks,
  type OvernightPollNowResult,
  type OvernightRouteServiceOptions,
  type OvernightRunLogEntry,
  type OvernightRunRecord,
  type OvernightRunStatus,
  type OvernightSecretPresence,
  type OvernightStrategyConfig,
  type OvernightTaskDefinition,
  type OvernightTestReportResult,
  type OvernightWindowMode,
  type RenderedOutboundEmailBody,
  type ResolvedOvernightSecrets,
  type SmtpConfigParams,
  type StripQuotedEmailReplyInput,
  type StripQuotedEmailReplyResult,
};

/**
 * Self-contained Overnight Factory control service managing non-secret JSON config,
 * write-only AES-256-GCM credentials, Gmail OAuth2, IMAP/SMTP, and Tencent Agent Mail CLI.
 *
 * Thin facade delegating persistence, OAuth2, Agent Mail CLI, mail adapters, task/run execution,
 * and email polling/reply orchestration to acyclic modules under `./overnight/*`.
 */
export class OvernightRouteService {
  private readonly dataDir: string;
  private readonly credentialStore: EncryptedPluginCredentialStore | undefined;
  private readonly onConfigChanged: (() => void) | undefined;
  private readonly now: () => number;

  private readonly overnightFactory: OvernightFactory;
  private readonly persistence: OvernightPersistenceStore;
  private readonly circuitBreaker: OvernightCircuitBreaker;
  private readonly gmailOAuth: GmailOAuthController;
  private readonly agentMail: AgentMailController;
  private readonly mailAdapterDeps: MailChannelAdapterDeps;
  private readonly taskAndRunExecutor: OvernightTaskAndRunExecutor;
  private readonly emailChannel: OvernightEmailChannelManager;

  constructor(options: OvernightRouteServiceOptions) {
    this.dataDir = options.dataDir;
    this.credentialStore = options.credentialStore;
    this.onConfigChanged = options.onConfigChanged;
    const hooks = options.networkHooks ?? {};
    this.now = hooks.now ?? (() => Date.now());

    this.overnightFactory =
      options.overnightFactory ??
      new OvernightFactory({
        ...(options.memoryStore !== undefined ? { memoryStore: options.memoryStore } : {}),
        ...(options.policyGuard !== undefined ? { policyGuard: options.policyGuard } : {}),
        ...(options.dispatchHub !== undefined ? { dispatchHub: options.dispatchHub } : {}),
        codingExecutor: createDefaultOvernightCodingExecutor(),
      });

    this.persistence = new OvernightPersistenceStore({
      dataDir: options.dataDir,
      overnightFactory: this.overnightFactory,
      now: this.now,
    });

    this.circuitBreaker = new OvernightCircuitBreaker({
      dataDir: options.dataDir,
      config: this.persistence.config.strategy.circuitBreaker,
      now: this.now,
    });

    const persistConfigAndFlush = async (): Promise<void> => {
      await this.persistence.persistConfig();
      await this.persistence.flushAll();
    };

    this.gmailOAuth = new GmailOAuthController({
      getConfig: () => this.persistence.config,
      persistConfigAndFlush,
      openCredentials: () => this.openCredentials(),
      readSecrets: () => this.readSecrets(),
      getConfigSnapshot: (scope) => this.getConfigSnapshot(scope),
      onConfigChanged: this.onConfigChanged,
      fetchFn: hooks.fetchFn,
      now: this.now,
    });

    this.agentMail = new AgentMailController({
      getConfig: () => this.persistence.config,
      persistConfigAndFlush,
      readSecrets: () => this.readSecrets(),
      onConfigChanged: this.onConfigChanged,
      hooks,
      now: this.now,
    });

    this.mailAdapterDeps = {
      agentMail: this.agentMail,
      persistence: this.persistence,
      overnightFactory: this.overnightFactory,
      chiefManager: options.chiefManager,
      readSecrets: () => this.readSecrets(),
      onConfigChanged: this.onConfigChanged,
      hooks,
      now: this.now,
    };

    this.taskAndRunExecutor = new OvernightTaskAndRunExecutor({
      persistence: this.persistence,
      overnightFactory: this.overnightFactory,
      circuitBreaker: this.circuitBreaker,
      policyGuard: options.policyGuard,
      chiefManager: options.chiefManager,
      chiefSessionManager: options.chiefSessionManager,
      mailAdapterDeps: this.mailAdapterDeps,
      getPollStatus: () => ({
        lastPollAt: this.emailChannel.lastPollAt,
        lastPollError: this.emailChannel.lastPollError,
      }),
      now: this.now,
    });

    this.emailChannel = new OvernightEmailChannelManager(
      {
        persistence: this.persistence,
        overnightFactory: this.overnightFactory,
        circuitBreaker: this.circuitBreaker,
        chiefManager: options.chiefManager,
        coreChiefBridge: options.coreChiefBridge,
        mailAdapterDeps: this.mailAdapterDeps,
        taskAndRunExecutor: this.taskAndRunExecutor,
        now: this.now,
      },
      options.chiefIngress,
    );
  }

  private getCredentialFilePathDisplay(): string {
    if (this.credentialStore) {
      return this.credentialStore.getCredentialFilePath(OVERNIGHT_CREDENTIAL_BUCKET);
    }
    return NodePath.join(this.dataDir, "credentials", `${OVERNIGHT_CREDENTIAL_BUCKET}.enc`);
  }

  private openCredentials() {
    return this.credentialStore?.openForPlugin(OVERNIGHT_CREDENTIAL_BUCKET);
  }

  private async readSecrets(): Promise<ResolvedOvernightSecrets> {
    const handle = this.openCredentials();
    if (!handle) {
      return {};
    }
    const [gmailClientSecret, gmailRefreshToken, gmailAccessToken, imapPassword, smtpPassword] =
      await Promise.all([
        handle.get("gmail.clientSecret"),
        handle.get("gmail.refreshToken"),
        handle.get("gmail.accessToken"),
        handle.get("imap.password"),
        handle.get("smtp.password"),
      ]);
    return {
      ...(gmailClientSecret ? { gmailClientSecret } : {}),
      ...(gmailRefreshToken ? { gmailRefreshToken } : {}),
      ...(gmailAccessToken ? { gmailAccessToken } : {}),
      ...(imapPassword ? { imapPassword } : {}),
      ...(smtpPassword ? { smtpPassword } : {}),
    };
  }

  private async readSecretPresence(): Promise<OvernightSecretPresence> {
    const secrets = await this.readSecrets();
    return {
      hasGmailClientSecret: Boolean(secrets.gmailClientSecret),
      hasGmailRefreshToken: Boolean(secrets.gmailRefreshToken),
      hasImapPassword: Boolean(secrets.imapPassword),
      hasSmtpPassword: Boolean(secrets.smtpPassword || secrets.imapPassword),
    };
  }

  /**
   * Awaits completion of all queued async atomic JSON persistence writes.
   */
  async flushPersistence(): Promise<void> {
    await this.persistence.flushAll();
  }

  getConfig(): OvernightFactoryPersistedConfig {
    return structuredClone(this.persistence.config);
  }

  getRunsCount(): number {
    return this.persistence.runs.length;
  }

  setChiefIngress(dispatcher: ChiefIngressDispatcher | undefined): void {
    this.emailChannel.setChiefIngress(dispatcher);
  }

  checkStandaloneEmails(input: { readonly refresh?: boolean; readonly limit?: number }) {
    return this.emailChannel.checkStandaloneEmails(input);
  }

  recordToolEmailReply(input: {
    readonly recipient?: string | undefined;
    readonly inReplyTo?: string | undefined;
  }): void {
    this.emailChannel.recordToolEmailReply(input);
  }

  hasInboundEmailBeenReplied(inReplyTo?: string | null, recipient?: string | null): boolean {
    return this.emailChannel.hasInboundEmailBeenReplied(inReplyTo, recipient);
  }

  getSentMailRegistry(): ReadonlyArray<SentMailRegistryEntry> {
    return this.emailChannel.getSentMailRegistry();
  }

  sendStandaloneEmail(input: {
    readonly recipient?: string | undefined;
    readonly subject: string;
    readonly text: string;
    readonly inReplyTo?: string | undefined;
    readonly attachments?: ReadonlyArray<OutboundFileAttachment> | undefined;
    readonly isToolInitiated?: boolean | undefined;
  }) {
    return this.emailChannel.sendStandaloneEmail(input);
  }

  sendChiefOutboundEmail(input: {
    readonly recipient?: string | undefined;
    readonly subject?: string | undefined;
    readonly text: string;
    readonly inReplyTo?: string | undefined;
    readonly attachments?: ReadonlyArray<OutboundFileAttachment> | undefined;
    readonly isToolInitiated?: boolean | undefined;
    readonly skipIfAlreadyReplied?: boolean | undefined;
  }) {
    return this.emailChannel.sendChiefOutboundEmail(input);
  }

  checkRecentEmailsForChief(input: { readonly triggerPoll?: boolean; readonly limit?: number }) {
    return this.emailChannel.checkRecentEmailsForChief(input);
  }

  getFastEmailChannelSummary() {
    return this.emailChannel.getFastEmailChannelSummary();
  }

  startSchedulerIfEnabled(): void {
    this.persistence.markStarted();
    this.emailChannel.reconfigurePollTimer();
  }

  stop(): void {
    this.emailChannel.stopTimers();
    this.taskAndRunExecutor.abortAllActiveRuns();
    this.agentMail.stopActiveLogin();
    this.gmailOAuth.clearPendingStates();
    this.persistence.markStopped();
  }

  async stopAndFlush(): Promise<void> {
    this.emailChannel.stopTimers();
    this.taskAndRunExecutor.abortAllActiveRuns();
    this.agentMail.stopActiveLogin();
    this.gmailOAuth.clearPendingStates();
    await this.persistence.flushAll();
    this.persistence.markStopped();
  }

  markInboundEmailSettled(input: {
    readonly messageId?: string | undefined;
    readonly recipient?: string | undefined;
    readonly ok: boolean;
    readonly reply?: string | undefined;
    readonly error?: string | undefined;
  }): void {
    this.emailChannel.markInboundEmailSettled(input);
  }

  getEmailInbox(rawLimit: number | null, trustedCallerScope: CallerScope) {
    return this.emailChannel.getEmailInbox(rawLimit, trustedCallerScope);
  }

  deleteEmailInboxRecord(recordId: string, trustedCallerScope: CallerScope) {
    return this.emailChannel.deleteEmailInboxRecord(recordId, trustedCallerScope);
  }

  async getConfigSnapshot(
    trustedCallerScope: CallerScope,
    options: { forceProbe?: boolean } = {},
  ): Promise<OvernightConfigSnapshot> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/config");
    this.gmailOAuth.purgeExpiredStates();
    const [secrets, agentMail] = await Promise.all([
      this.readSecretPresence(),
      this.agentMail.probeStatus({
        force: options.forceProbe === true,
        timeoutMs: options.forceProbe
          ? AGENT_MAIL_STATUS_TIMEOUT_MS
          : AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS,
        persistOnSuccess: true,
      }),
    ]);
    await this.persistence.flushAll();
    const mailStatus = this.agentMail.buildMailChannelStatusSummary(secrets, agentMail);
    return {
      ok: true,
      config: structuredClone(this.persistence.config),
      secrets,
      credentialsFile: this.getCredentialFilePathDisplay(),
      agentMail,
      mailStatus,
      runtime: {
        pollerActive: this.emailChannel.isPollerActive(),
        emailPollerActive: this.emailChannel.isEmailPollerActive(),
        factoryActive: this.persistence.config.enabled,
        inAllowedWindow: isWithinExecutionWindow(this.persistence.config.strategy, this.now()),
        oauthPending: this.gmailOAuth.hasPendingStates(),
        lastPollAt: this.emailChannel.lastPollAt,
        lastPollError: this.emailChannel.lastPollError,
        lastTestResult: this.agentMail.lastTestResult,
        runsCount: this.persistence.runs.length,
        activeRunsCount: this.taskAndRunExecutor.getActiveRunsCount(),
        tasksCount: this.persistence.tasks.length,
        emailInboxCount: this.persistence.emailInbox.length,
        circuitBreaker: this.circuitBreaker.getSnapshot(this.now()),
      },
    };
  }

  async getStatusSnapshot(
    trustedCallerScope: CallerScope,
    options: { forceProbe?: boolean } = {},
  ): Promise<OvernightStatusSnapshot> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/status");
    const snap = await this.getConfigSnapshot(trustedCallerScope, options);
    return {
      ...snap,
      installed: snap.agentMail.installed,
      version: snap.agentMail.version,
      loggedIn: snap.agentMail.loggedIn,
      address: snap.mailStatus.address,
      configured: snap.mailStatus.configured,
      binaryPath: snap.agentMail.binaryPath,
    };
  }

  async updateConfig(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<OvernightConfigSnapshot> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/config");
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }

    const next = structuredClone(this.persistence.config);

    if (typeof rawBody["enabled"] === "boolean") {
      next.enabled = rawBody["enabled"];
    } else if (typeof rawBody["factoryEnabled"] === "boolean") {
      next.enabled = rawBody["factoryEnabled"];
    }
    if (typeof rawBody["emailEnabled"] === "boolean") {
      next.emailEnabled = rawBody["emailEnabled"];
    }
    if (isOvernightEmailProvider(rawBody["emailProvider"])) {
      next.emailProvider = rawBody["emailProvider"];
      next.mode = rawBody["emailProvider"] === "gmail_oauth2" ? "gmail-oauth2" : "imap";
      if (rawBody["emailProvider"] === "agent_mail") {
        next.imapSmtp.preset = "agent_mail";
      }
    } else if (rawBody["mode"] === "gmail-oauth2" || rawBody["mode"] === "imap") {
      next.mode = rawBody["mode"];
      next.emailProvider = rawBody["mode"] === "gmail-oauth2" ? "gmail_oauth2" : "imap_smtp";
    }
    if (typeof rawBody["agentMailAddress"] === "string") {
      next.agentMailAddress = rawBody["agentMailAddress"].trim();
    }
    if (typeof rawBody["testRecipient"] === "string") {
      const normalizedTestRecipient = normalizeTestRecipient(rawBody["testRecipient"]);
      if (
        normalizedTestRecipient.length === 0 ||
        isValidTestRecipientEmail(normalizedTestRecipient)
      ) {
        next.testRecipient = normalizedTestRecipient;
      }
    }

    if (isPlainRecord(rawBody["gmail"])) {
      const g = rawBody["gmail"];
      if (typeof g["clientId"] === "string") next.gmail.clientId = g["clientId"].trim();
      if (typeof g["redirectUri"] === "string") next.gmail.redirectUri = g["redirectUri"].trim();
      if (typeof g["boundEmail"] === "string") next.gmail.boundEmail = g["boundEmail"].trim();
    }

    if (isPlainRecord(rawBody["imapSmtp"])) {
      const im = rawBody["imapSmtp"];
      const incomingEmail =
        typeof im["email"] === "string" ? im["email"].trim() : next.imapSmtp.email;
      if (isOvernightMailPresetId(im["preset"])) {
        const canonicalPreset = normalizeOvernightMailPresetId(im["preset"], next.imapSmtp.preset);
        next.imapSmtp.preset = canonicalPreset;
        if (
          canonicalPreset === "agent_mail" &&
          !isOvernightEmailProvider(rawBody["emailProvider"])
        ) {
          next.emailProvider = "agent_mail";
          next.mode = "imap";
        } else if (
          canonicalPreset !== "agent_mail" &&
          !isOvernightEmailProvider(rawBody["emailProvider"]) &&
          rawBody["mode"] !== "gmail-oauth2" &&
          next.emailProvider === "agent_mail"
        ) {
          next.emailProvider = "imap_smtp";
        }
        if (canonicalPreset !== "custom" && canonicalPreset !== "agent_mail") {
          const presetSpec = resolveOvernightMailPresetSpec(im["preset"], incomingEmail);
          if (typeof im["imapHost"] !== "string" || im["imapHost"].trim().length === 0) {
            next.imapSmtp.imapHost = presetSpec.imapHost;
          }
          if (im["imapPort"] === undefined) {
            next.imapSmtp.imapPort = presetSpec.imapPort;
          }
          if (typeof im["imapSecure"] !== "boolean") {
            next.imapSmtp.imapSecure = presetSpec.imapSecure;
          }
          if (typeof im["smtpHost"] !== "string" || im["smtpHost"].trim().length === 0) {
            next.imapSmtp.smtpHost = presetSpec.smtpHost;
          }
          if (im["smtpPort"] === undefined) {
            next.imapSmtp.smtpPort = presetSpec.smtpPort;
          }
          if (typeof im["smtpSecure"] !== "boolean") {
            next.imapSmtp.smtpSecure = presetSpec.smtpSecure;
          }
        }
      }
      if (typeof im["email"] === "string") {
        next.imapSmtp.email = incomingEmail;
        const detectedNetease = detectNeteaseDomainFromEmail(incomingEmail);
        if (
          detectedNetease !== null &&
          next.imapSmtp.preset === "netease" &&
          (typeof im["imapHost"] !== "string" || im["imapHost"].trim().length === 0) &&
          (typeof im["smtpHost"] !== "string" || im["smtpHost"].trim().length === 0)
        ) {
          const hosts = NETEASE_MAIL_DOMAIN_HOSTS[detectedNetease];
          next.imapSmtp.imapHost = hosts.imapHost;
          next.imapSmtp.imapPort = hosts.imapPort;
          next.imapSmtp.imapSecure = hosts.imapSecure;
          next.imapSmtp.smtpHost = hosts.smtpHost;
          next.imapSmtp.smtpPort = hosts.smtpPort;
          next.imapSmtp.smtpSecure = hosts.smtpSecure;
        }
      }
      if (
        typeof im["imapHost"] === "string" &&
        (next.imapSmtp.preset === "custom" || im["imapHost"].trim().length > 0)
      ) {
        next.imapSmtp.imapHost = im["imapHost"].trim();
      }
      if (im["imapPort"] !== undefined) {
        next.imapSmtp.imapPort = clampPort(im["imapPort"], next.imapSmtp.imapPort);
      }
      if (typeof im["imapSecure"] === "boolean") next.imapSmtp.imapSecure = im["imapSecure"];
      if (typeof im["imapUsername"] === "string") {
        next.imapSmtp.imapUsername = im["imapUsername"].trim();
      }
      if (typeof im["mailbox"] === "string" && im["mailbox"].trim().length > 0) {
        next.imapSmtp.mailbox = im["mailbox"].trim();
      }
      if (
        typeof im["smtpHost"] === "string" &&
        (next.imapSmtp.preset === "custom" || im["smtpHost"].trim().length > 0)
      ) {
        next.imapSmtp.smtpHost = im["smtpHost"].trim();
      }
      if (im["smtpPort"] !== undefined) {
        next.imapSmtp.smtpPort = clampPort(im["smtpPort"], next.imapSmtp.smtpPort);
      }
      if (typeof im["smtpSecure"] === "boolean") next.imapSmtp.smtpSecure = im["smtpSecure"];
      if (typeof im["smtpUsername"] === "string") {
        next.imapSmtp.smtpUsername = im["smtpUsername"].trim();
      }
      if (typeof im["fromName"] === "string" && im["fromName"].trim().length > 0) {
        next.imapSmtp.fromName = im["fromName"].trim();
      }
      if (typeof im["useSeparateSmtpPassword"] === "boolean") {
        next.imapSmtp.useSeparateSmtpPassword = im["useSeparateSmtpPassword"];
      }
    }

    if (isPlainRecord(rawBody["strategy"])) {
      const st = rawBody["strategy"];
      if (typeof st["triggerTag"] === "string" && st["triggerTag"].trim().length > 0) {
        next.strategy.triggerTag = st["triggerTag"].trim();
      }
      if (st["allowedSenders"] !== undefined) {
        next.strategy.allowedSenders = normalizeAllowedSenders(st["allowedSenders"]);
      }
      if (st["windowMode"] === "scheduled" || st["windowMode"] === "always") {
        next.strategy.windowMode = st["windowMode"];
      }
      if (st["windowStart"] !== undefined) {
        next.strategy.windowStart = normalizeTimeHHMM(st["windowStart"], next.strategy.windowStart);
      }
      if (st["windowEnd"] !== undefined) {
        next.strategy.windowEnd = normalizeTimeHHMM(st["windowEnd"], next.strategy.windowEnd);
      }
      if (st["pollIntervalMinutes"] !== undefined) {
        next.strategy.pollIntervalMinutes = clampPollMinutes(
          st["pollIntervalMinutes"],
          next.strategy.pollIntervalMinutes,
        );
      }
      if (typeof st["targetWorkspaceDir"] === "string") {
        next.strategy.targetWorkspaceDir = st["targetWorkspaceDir"].trim();
      }
      if (typeof st["agentProvider"] === "string" && st["agentProvider"].trim().length > 0) {
        next.strategy.agentProvider = st["agentProvider"].trim();
      }
      if (typeof st["agentModel"] === "string") {
        next.strategy.agentModel = st["agentModel"].trim();
      }
      if (
        st["secretaryBrain"] === "gemini-api" ||
        st["secretaryBrain"] === "codex" ||
        st["secretaryBrain"] === "claude-code" ||
        st["secretaryBrain"] === "antigravity"
      ) {
        next.strategy.secretaryBrain = st["secretaryBrain"];
      }
      if (typeof st["oracleReviewEnabled"] === "boolean") {
        next.strategy.oracleReviewEnabled = st["oracleReviewEnabled"];
      }
      if (typeof st["localWorktreeOnlyNoPush"] === "boolean") {
        next.strategy.localWorktreeOnlyNoPush = st["localWorktreeOnlyNoPush"];
      }
      if (
        st["emailIntakeMode"] === "unified_chief" ||
        st["emailIntakeMode"] === "factory_tag_only"
      ) {
        next.strategy.emailIntakeMode = "unified_chief";
      }
      if (isPlainRecord(st["circuitBreaker"])) {
        next.strategy.circuitBreaker = normalizeOvernightCircuitBreakerConfig(
          st["circuitBreaker"],
          next.strategy.circuitBreaker,
        );
      }
      const effectiveProviderAfterUpdate = this.taskAndRunExecutor.resolveEffectiveAgentProvider(
        next.strategy.agentProvider,
      );
      this.taskAndRunExecutor.assertOvernightProviderAndModelAllowed(
        effectiveProviderAfterUpdate,
        next.strategy.agentModel,
      );
      if (
        (await this.taskAndRunExecutor.requiresStrictPersonalSenderWhitelistAsync(
          effectiveProviderAfterUpdate,
          next.strategy.agentModel,
        )) &&
        next.strategy.allowedSenders.some((entry) => entry.includes("*"))
      ) {
        throw new BusinessRouteError(
          403,
          "AGY_MULTI_USER_FORBIDDEN",
          "个人版 Antigravity（AGY）及个人订阅 OAuth 通道仅允许精确本人发件人白名单邮箱（例如 me@gmail.com），禁止配置 *@domain 通配符规则（防踩多用户共享订阅红线）。",
        );
      }
    }

    // Write-only encrypted secrets handling (NEVER persisted to overnight-factory.json)
    const credHandle = this.openCredentials();
    const secretsBody = isPlainRecord(rawBody["secrets"]) ? rawBody["secrets"] : {};
    const writeSecretIfNonEmpty = async (key: string, value: unknown): Promise<void> => {
      if (typeof value === "string" && value.trim().length > 0) {
        if (!credHandle) {
          throw new BusinessRouteError(
            503,
            "CREDENTIAL_STORE_UNAVAILABLE",
            "Encrypted credential store is not configured.",
          );
        }
        await credHandle.set(key, value.trim());
      }
    };

    const gmailRaw = isPlainRecord(rawBody["gmail"]) ? rawBody["gmail"] : {};
    const imapRaw = isPlainRecord(rawBody["imapSmtp"]) ? rawBody["imapSmtp"] : {};

    await writeSecretIfNonEmpty(
      "gmail.clientSecret",
      secretsBody["gmailClientSecret"] ?? gmailRaw["clientSecret"],
    );
    await writeSecretIfNonEmpty(
      "gmail.refreshToken",
      secretsBody["gmailRefreshToken"] ?? gmailRaw["refreshToken"],
    );
    await writeSecretIfNonEmpty(
      "imap.password",
      secretsBody["imapPassword"] ?? imapRaw["password"] ?? imapRaw["imapPassword"],
    );
    await writeSecretIfNonEmpty(
      "smtp.password",
      secretsBody["smtpPassword"] ?? imapRaw["smtpPassword"],
    );

    // If user explicitly disabled separate SMTP password without providing a new one,
    // clear any stale separate `smtp.password` so SMTP reliably inherits `imap.password`.
    if (
      credHandle &&
      next.imapSmtp.useSeparateSmtpPassword === false &&
      !(
        typeof (secretsBody["smtpPassword"] ?? imapRaw["smtpPassword"]) === "string" &&
        String(secretsBody["smtpPassword"] ?? imapRaw["smtpPassword"]).trim().length > 0
      )
    ) {
      await credHandle.delete("smtp.password");
    }

    // Optional explicit secret clearing
    if (isPlainRecord(rawBody["clearSecrets"]) && credHandle) {
      const clear = rawBody["clearSecrets"];
      if (clear["gmailClientSecret"] === true) await credHandle.delete("gmail.clientSecret");
      if (clear["gmailRefreshToken"] === true) {
        await credHandle.delete("gmail.refreshToken");
        await credHandle.delete("gmail.accessToken");
        next.gmail.connected = false;
        next.gmail.connectedAt = null;
      }
      if (clear["imapPassword"] === true) await credHandle.delete("imap.password");
      if (clear["smtpPassword"] === true) await credHandle.delete("smtp.password");
    }

    // If refresh token was manually supplied, mark connected state if boundEmail exists
    const postSecrets = await this.readSecrets();
    if (postSecrets.gmailRefreshToken && next.gmail.boundEmail && !next.gmail.connected) {
      next.gmail.connected = true;
      next.gmail.connectedAt = this.now();
    }

    this.persistence.config = next;
    if (next.strategy.circuitBreaker) {
      this.circuitBreaker.updateConfig(next.strategy.circuitBreaker);
    }
    await this.persistence.persistConfig();
    await this.persistence.flushAll();
    this.emailChannel.reconfigurePollTimer();
    this.onConfigChanged?.();

    return this.getConfigSnapshot(trustedCallerScope);
  }

  startGmailOAuth(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
    daemonOrigin: string,
  ): Promise<OvernightGmailOAuthStartResult> {
    return this.gmailOAuth.startGmailOAuth(rawBody, trustedCallerScope, daemonOrigin);
  }

  handleGmailOAuthCallback(
    searchParams: URLSearchParams,
  ): Promise<OvernightGmailOAuthCallbackResult> {
    return this.gmailOAuth.handleGmailOAuthCallback(searchParams);
  }

  disconnectGmail(trustedCallerScope: CallerScope): Promise<OvernightConfigSnapshot> {
    return this.gmailOAuth.disconnectGmail(trustedCallerScope);
  }

  async testMailConnection(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<OvernightMailTestResult> {
    const res = await this.agentMail.testMailConnection(rawBody, trustedCallerScope);
    await this.persistence.flushAll();
    return res;
  }

  sendTestMorningReport(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<OvernightTestReportResult> {
    return sendTestMorningReportAction(this.mailAdapterDeps, rawBody, trustedCallerScope);
  }

  pollNow(rawBody: unknown, trustedCallerScope: CallerScope): Promise<OvernightPollNowResult> {
    return this.emailChannel.pollNow(rawBody, trustedCallerScope);
  }

  resetCircuitBreaker(trustedCallerScope: CallerScope): {
    ok: true;
    circuitBreaker: OvernightCircuitBreakerSnapshot;
    message: string;
  } {
    return this.taskAndRunExecutor.resetCircuitBreaker(trustedCallerScope);
  }

  listTasks(trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.listTasks(trustedCallerScope);
  }

  createTask(rawBody: unknown, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.createTask(rawBody, trustedCallerScope);
  }

  updateTask(taskId: string, rawBody: unknown, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.updateTask(taskId, rawBody, trustedCallerScope);
  }

  deleteTask(taskId: string, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.deleteTask(taskId, trustedCallerScope);
  }

  runTaskById(taskId: string, rawBody: unknown, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.runTaskById(taskId, rawBody, trustedCallerScope);
  }

  runManualTask(rawBody: unknown, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.runManualTask(rawBody, trustedCallerScope);
  }

  getRunById(runId: string, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.getRunById(runId, trustedCallerScope);
  }

  cancelRun(runId: string, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.cancelRun(runId, trustedCallerScope);
  }

  retryRun(runId: string, rawBody: unknown, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.retryRun(runId, rawBody, trustedCallerScope);
  }

  deleteRunByIdInternal(runId: string): boolean {
    return this.taskAndRunExecutor.deleteRunByIdInternal(runId);
  }

  deleteRun(runId: string, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.deleteRun(runId, trustedCallerScope);
  }

  getRuns(rawLimit: number | null, trustedCallerScope: CallerScope) {
    return this.taskAndRunExecutor.getRuns(rawLimit, trustedCallerScope);
  }
}
