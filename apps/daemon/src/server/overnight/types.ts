import type { EncryptedPluginCredentialStore } from "@prismux/cordis-kernel";
import type { SqliteMemoryStore } from "@prismux/memory-core";
import type { ChiefIngressDispatcher } from "../../chief/ChiefIngressDispatcher.js";
import type { ChiefSessionManager } from "../../chief/ChiefSessionManager.js";
import type { ChiefThreadManager } from "../../chief/ChiefThreadManager.js";
import type { CoreChiefBridgeClient } from "../../chief/CoreChiefBridgeClient.js";
import type { DesktopIpcDispatchHub } from "../../dispatch/DesktopIpcDispatchHub.js";
import type { AntigravityPolicyGuard } from "../../security/AntigravityPolicyGuard.js";
import type {
  OvernightCircuitBreakerConfig,
  OvernightCircuitBreakerSnapshot,
} from "../../workflows/OvernightCircuitBreaker.js";
import type {
  FactoryChangedFileStat,
  FactoryInboundMode,
  MailInboundAdapter,
  OutboundMailPayload,
  OutboundMailReceipt,
  OutboundMailer,
  OvernightExecutionStage,
  OvernightFactory,
  OvernightSecretaryBrain,
} from "../../workflows/OvernightFactory.js";

export const OVERNIGHT_CREDENTIAL_BUCKET = "overnight-factory" as const;
export const OVERNIGHT_CONFIG_FILENAME = "overnight-factory.json" as const;
export const OVERNIGHT_RUNS_FILENAME = "overnight-factory-runs.json" as const;
export const OVERNIGHT_TASKS_FILENAME = "overnight-factory-tasks.json" as const;
export const EMAIL_INBOX_FILENAME = "email-inbox-history.json" as const;
export const EMAIL_PROCESSED_LEDGER_FILENAME = "email-processed-ids.json" as const;

export const MAX_PERSISTED_RUNS = 100;
export const MAX_PERSISTED_EMAIL_INBOX = 100;
export const MAX_PERSISTED_TASKS = 100;
export const MAX_PERSISTED_PROCESSED_EMAIL_IDS = 5_000;
export const MAX_PERSISTED_EMAIL_FINGERPRINTS = 500;
export const EMAIL_WATERMARK_CLOCK_SKEW_MS = 5 * 60_000;
export const EMAIL_STALE_POLL_GRACE_MS = 10 * 60_000;
export const EMAIL_FINGERPRINT_DEDUP_WINDOW_MS = 72 * 60 * 60_000;
export const EMAIL_UPGRADE_BASELINE_GRACE_MS = 10 * 60_000;
export const MAX_LOGS_PER_RUN = 160;
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
export const AGENT_MAIL_PROBE_CACHE_TTL_MS = 15_000;
export const AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS = 8_000;
export const AGENT_MAIL_STATUS_TIMEOUT_MS = 10_000;
export const AGENT_MAIL_INSTALL_TIMEOUT_MS = 120_000;
export const AGENT_MAIL_LOGIN_URL_WAIT_MS = 12_000;
export const AGENT_MAIL_LOGIN_MAX_LIFETIME_MS = 5 * 60_000;
export const AGENT_MAIL_CLI_OP_TIMEOUT_MS = 25_000;

export const BOOSTED_EMAIL_POLL_WINDOW_MS = 15 * 60_000;
export const BOOSTED_EMAIL_POLL_INTERVAL_MS = 20_000;
export const REPLIED_EMAIL_GUARD_TTL_MS = 60 * 60_000;
export const ACTIVE_EMAIL_WINDOW_TTL_MS = 15 * 60_000;
export const MAX_SENT_MAIL_REGISTRY_ENTRIES = 200;

export const AGENT_MAIL_CLI_COMMAND = "agently-cli" as const;
export const AGENT_MAIL_NPM_PACKAGE = "@tencent-qqmail/agently-cli" as const;
export const AGENT_MAIL_PORTAL_URL = "https://agent.qq.com/page" as const;
export const AGENT_MAIL_DOC_URL = "https://agent.qq.com/doc/cli-setup.md" as const;

export type OvernightEmailProvider = "imap_smtp" | "gmail_oauth2" | "agent_mail";
export type OvernightNeteaseDomain = "163.com" | "126.com" | "yeah.net";
export type OvernightCanonicalMailPresetId =
  | "gmail"
  | "qq"
  | "agent_mail"
  | "outlook"
  | "netease"
  | "custom";
/** Includes legacy `"163"` and `"126"` aliases for backwards-compatible persistence. */
export type OvernightMailPresetId = OvernightCanonicalMailPresetId | "163" | "126";
export type OvernightAgentMailAction = "status" | "install" | "login";
export type OvernightWindowMode = "scheduled" | "always";
export type OvernightRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked_whitelist"
  | "blocked_policy"
  | "awaiting_human_confirmation"
  | "skipped";

export interface OvernightMailPresetSpec {
  readonly id: OvernightCanonicalMailPresetId;
  readonly label: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapSecure: boolean;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpSecure: boolean;
}

export interface AgentMailMeMetadata {
  email: string | null;
  scopes: string[];
  dailySendQuota: number | null;
}

export interface OvernightGmailConfig {
  clientId: string;
  redirectUri: string;
  boundEmail: string;
  connected: boolean;
  connectedAt: number | null;
  lastHistoryId?: string;
}

export interface OvernightImapSmtpConfig {
  preset: OvernightCanonicalMailPresetId;
  email: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapUsername: string;
  mailbox: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUsername: string;
  fromName: string;
  useSeparateSmtpPassword?: boolean;
}

export interface OvernightStrategyConfig {
  triggerTag: string;
  allowedSenders: string[];
  windowMode: OvernightWindowMode;
  windowStart: string;
  windowEnd: string;
  pollIntervalMinutes: number;
  targetWorkspaceDir: string;
  agentProvider: string;
  agentModel: string;
  secretaryBrain?: OvernightSecretaryBrain;
  oracleReviewEnabled: boolean;
  localWorktreeOnlyNoPush: boolean;
  emailIntakeMode?: "unified_chief" | "factory_tag_only";
  circuitBreaker?: OvernightCircuitBreakerConfig;
}

export interface OvernightFactoryPersistedConfig {
  schemaVersion: 1;
  updatedAt: number;
  /** Independent toggle for Nightly Factory automated worktree jobs (`#factory` + scheduled tasks). */
  enabled: boolean;
  /** Independent toggle for Email channel background polling (can be ON while Nightly Factory is OFF). */
  emailEnabled: boolean;
  mode: FactoryInboundMode;
  emailProvider: OvernightEmailProvider;
  agentMailAddress: string;
  testRecipient: string;
  gmail: OvernightGmailConfig;
  imapSmtp: OvernightImapSmtpConfig;
  strategy: OvernightStrategyConfig;
}

export interface OvernightAgentMailRuntimeSnapshot {
  cliInstalled: boolean;
  installed: boolean;
  version: string | null;
  cliPath?: string;
  binaryPath: string | null;
  loggedIn: boolean;
  authorizedEmail: string | null;
  address: string | null;
  configured: boolean;
  scopes?: string[];
  dailySendQuota?: number | null;
  authInProgress?: boolean;
  pendingAuthUrl?: string | null;
  lastError?: string | null;
}

export interface OvernightMailChannelStatusSummary {
  activeProvider: OvernightEmailProvider;
  configured: boolean;
  ready: boolean;
  address: string | null;
  inboundReady: boolean;
  outboundReady: boolean;
  detectedAgentMailReady: boolean;
  detectedAgentMailAddress: string | null;
  label: string;
  summary: string;
}

export interface OvernightSecretPresence {
  hasGmailClientSecret: boolean;
  hasGmailRefreshToken: boolean;
  hasImapPassword: boolean;
  hasSmtpPassword: boolean;
}

export interface OvernightMailProbeChannelResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  detail?: string;
  hint?: string;
}

export interface OvernightMailTestResult {
  ok: boolean;
  mode: FactoryInboundMode;
  emailProvider?: OvernightEmailProvider;
  checkedAt: number;
  durationMs: number;
  inbound: OvernightMailProbeChannelResult;
  outbound: OvernightMailProbeChannelResult;
  message: string;
  agentMailAction?: OvernightAgentMailAction;
  installed?: boolean;
  version?: string | null;
  cliPath?: string;
  binaryPath?: string | null;
  loggedIn?: boolean;
  configured?: boolean;
  authorizedEmail?: string | null;
  address?: string | null;
  authUrl?: string | null;
  authInProgress?: boolean;
  stdout?: string;
  stderr?: string;
  agentMail?: OvernightAgentMailRuntimeSnapshot;
}

export interface OvernightRunLogEntry {
  timestamp: number;
  level: "info" | "warn" | "error";
  stage: OvernightExecutionStage;
  message: string;
}

export interface OvernightRunRecord {
  id: string;
  jobId: string;
  messageId: string;
  threadId: string;
  serverProjectId?: string | null;
  serverThreadId?: string | null;
  subject: string;
  sender: string;
  status: OvernightRunStatus;
  stage?: OvernightExecutionStage;
  source?: "email" | "manual" | "scheduled";
  taskId?: string | null;
  workspaceDir?: string | null;
  provider?: string | null;
  model?: string | null;
  prompt?: string | null;
  verifyCommand?: string | null;
  branchName: string | null;
  commitSha?: string | null;
  changedFilesCount: number;
  changedFiles?: FactoryChangedFileStat[];
  diffSummary?: string | null;
  testPassed: boolean | null;
  oracleSummary: string;
  reviewComments: string[];
  deepLink: string | null;
  reportSent: boolean;
  reportRecipient?: string | null;
  logs?: OvernightRunLogEntry[];
  createdAt: number;
  startedAt?: number | null;
  completedAt: number;
  errorMessage: string | null;
}

export interface OvernightTaskDefinition {
  id: string;
  title: string;
  prompt: string;
  workspaceDir: string;
  provider: string;
  model: string;
  verifyCommand: string;
  triggerMode: "manual" | "scheduled" | "email";
  /** `"once"` auto-disables after a successful run (default for Chief-dispatched overnight tasks); `"recurring"` repeats per overnight window. */
  scheduleKind?: "once" | "recurring";
  /** Origin of this queued overnight task. */
  source?: "manual" | "chief_email" | "chief_chat";
  /** Optional inbound email messageId used to prevent duplicate overnight task enqueueing. */
  sourceMessageId?: string | null;
  sendEmailReport: boolean;
  reportRecipient: string;
  allowNoFileChanges: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunId: string | null;
  lastRunStatus: OvernightRunStatus | null;
  lastRunAt: number | null;
}

export interface EmailInboxRecord {
  id: string;
  messageId: string;
  threadId: string;
  serverProjectId?: string | null;
  serverThreadId?: string | null;
  subject: string;
  sender: string;
  status: "running" | "completed" | "failed" | "blocked_whitelist";
  prompt: string;
  summary: string;
  deepLink: string | null;
  replied: boolean;
  recipient: string | null;
  taggedFactory?: boolean;
  routedTaskId?: string | null;
  createdAt: number;
  completedAt: number | null;
  errorMessage: string | null;
}

export interface OvernightConfigSnapshot {
  ok: true;
  config: OvernightFactoryPersistedConfig;
  secrets: OvernightSecretPresence;
  credentialsFile: string;
  agentMail: OvernightAgentMailRuntimeSnapshot;
  mailStatus: OvernightMailChannelStatusSummary;
  runtime: {
    pollerActive: boolean;
    emailPollerActive: boolean;
    factoryActive: boolean;
    inAllowedWindow: boolean;
    oauthPending: boolean;
    lastPollAt: number | null;
    lastPollError: string | null;
    lastTestResult: OvernightMailTestResult | null;
    runsCount: number;
    activeRunsCount: number;
    tasksCount: number;
    emailInboxCount?: number;
    circuitBreaker?: OvernightCircuitBreakerSnapshot;
  };
}

export interface OvernightStatusSnapshot extends OvernightConfigSnapshot {
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  address: string | null;
  configured: boolean;
  binaryPath: string | null;
}

export interface OvernightTestReportResult {
  ok: true;
  messageId: string;
  recipient: string;
  testRecipient: string;
  provider: string;
  sentAt: number;
  subject: string;
  htmlPreviewLength: number;
  message: string;
}

export interface OvernightPollNowResult {
  ok: true;
  polledAt: number;
  fetchedCount: number;
  matchedCount: number;
  executedCount: number;
  blockedByWhitelistCount: number;
  skippedDuplicateCount: number;
  runs: OvernightRunRecord[];
  inboxRecords?: EmailInboxRecord[];
  message: string;
}

export interface OvernightGmailOAuthStartResult {
  ok: true;
  authUrl: string;
  state: string;
  redirectUri: string;
  expiresAt: number;
}

export interface OvernightGmailOAuthCallbackResult {
  statusCode: number;
  ok: boolean;
  boundEmail?: string;
  html: string;
  message: string;
}

export interface ImapProbeParams {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  mailbox: string;
  timeoutMs?: number;
}

export interface SmtpConfigParams {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  fromAddress: string;
  fromName?: string;
  timeoutMs?: number;
}

export interface AgentMailCommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorMessage?: string;
}

export interface AgentMailLoginSpawnHandle {
  onStdout: (cb: (chunk: string) => void) => void;
  onStderr: (cb: (chunk: string) => void) => void;
  onExit: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
  onError: (cb: (err: Error) => void) => void;
  kill: () => void;
}

export interface OvernightNetworkHooks {
  probeImap?: (params: ImapProbeParams) => Promise<OvernightMailProbeChannelResult>;
  probeSmtp?: (params: SmtpConfigParams) => Promise<OvernightMailProbeChannelResult>;
  sendSmtp?: (
    params: SmtpConfigParams,
    payload: OutboundMailPayload,
  ) => Promise<OutboundMailReceipt>;
  createInboundAdapter?: (
    config: OvernightFactoryPersistedConfig,
    secrets: ResolvedOvernightSecrets,
  ) => MailInboundAdapter | null;
  createOutboundMailer?: (
    config: OvernightFactoryPersistedConfig,
    secrets: ResolvedOvernightSecrets,
  ) => OutboundMailer | null;
  findAgentMailCli?: () => string | null;
  runAgentMailCli?: (
    cliPath: string,
    args: readonly string[],
    timeoutMs: number,
    options?: { cwd?: string },
  ) => Promise<AgentMailCommandOutput>;
  installAgentMailCli?: (timeoutMs: number) => Promise<AgentMailCommandOutput>;
  spawnAgentMailLogin?: (cliPath: string) => AgentMailLoginSpawnHandle;
  agentMailLoginUrlWaitMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface ResolvedOvernightSecrets {
  gmailClientSecret?: string;
  gmailRefreshToken?: string;
  gmailAccessToken?: string;
  imapPassword?: string;
  smtpPassword?: string;
}

export interface OvernightRouteServiceOptions {
  dataDir: string;
  overnightFactory?: OvernightFactory;
  credentialStore?: EncryptedPluginCredentialStore;
  memoryStore?: SqliteMemoryStore;
  policyGuard?: AntigravityPolicyGuard;
  dispatchHub?: DesktopIpcDispatchHub;
  chiefManager?: ChiefThreadManager;
  chiefSessionManager?: ChiefSessionManager;
  coreChiefBridge?: CoreChiefBridgeClient;
  chiefIngress?: ChiefIngressDispatcher;
  onConfigChanged?: () => void;
  networkHooks?: OvernightNetworkHooks;
}

export interface OutboundEmailMimeAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: Buffer;
}

export interface OutboundMailPayloadWithAttachments extends OutboundMailPayload {
  readonly attachments?: ReadonlyArray<OutboundEmailMimeAttachment>;
}

export interface PendingGmailOAuthSession {
  state: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
}

export interface SentMailRegistryEntry {
  readonly shortCode: string;
  readonly messageId: string;
  readonly subject: string;
  readonly baseSubject: string;
  readonly recipient: string;
  readonly sentAt: number;
}

export interface ActiveInboundEmailWindow {
  readonly messageId: string;
  readonly recipient: string;
  readonly startedAt: number;
  repliedViaTool: boolean;
}

export interface EmailProcessedLedger {
  version: 1;
  highWaterReceivedAtMs: number;
  lastSuccessfulPollAtMs: number | null;
  processedIds: Record<string, number>;
  contentFingerprints: Record<string, number>;
}

export interface AgentMailProbeCacheEntry {
  checkedAt: number;
  cliInstalled: boolean;
  version: string | null;
  cliPath?: string;
  loggedIn: boolean;
  authorizedEmail: string | null;
  scopes: string[];
  dailySendQuota: number | null;
  lastError: string | null;
}

export type OvernightCredentialHandle = ReturnType<EncryptedPluginCredentialStore["openForPlugin"]>;
