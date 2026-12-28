import type { ChiefEmailIntakeMode } from "@prismux/protocol";

import type { DaemonTransportLike } from "./transport";

export type DaemonOvernightInboundMode = "gmail-oauth2" | "imap";
export type DaemonOvernightEmailProvider = "imap_smtp" | "gmail_oauth2" | "agent_mail";
export type DaemonOvernightMailPreset =
  | "gmail"
  | "qq"
  | "agent_mail"
  | "outlook"
  | "netease"
  | "163"
  | "126"
  | "custom";
export type DaemonOvernightWindowMode = "scheduled" | "always";
export type DaemonOvernightExecutionStage =
  | "queued"
  | "preparing_worktree"
  | "running_agent"
  | "verifying"
  | "reporting"
  | "completed"
  | "failed"
  | "cancelled";
export type DaemonOvernightRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked_whitelist"
  | "blocked_policy"
  | "awaiting_human_confirmation"
  | "skipped";

export interface DaemonOvernightGmailConfigDto {
  clientId: string;
  redirectUri: string;
  boundEmail: string;
  connected: boolean;
  connectedAt: number | null;
  lastHistoryId?: string;
}

export interface DaemonOvernightImapSmtpConfigDto {
  preset: DaemonOvernightMailPreset;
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

export interface DaemonOvernightCircuitBreakerConfigDto {
  taskTimeoutMinutes: number;
  maxRetries: number;
  cooldownSeconds: number;
  consecutiveFailureThreshold: number;
  tripPauseMinutes: number;
  dailyTaskCap: number;
}

export interface DaemonOvernightCircuitBreakerStateDto {
  dayKey: string;
  dailyRuns: number;
  consecutiveFailures: number;
  lastRunStartedAt: number | null;
  lastRunCompletedAt: number | null;
  pausedUntil: number | null;
  lastTripReason: string | null;
}

export interface DaemonOvernightCircuitBreakerSnapshotDto {
  config: DaemonOvernightCircuitBreakerConfigDto;
  state: DaemonOvernightCircuitBreakerStateDto;
  tripped: boolean;
  effectiveDailyCapForAgy: number;
  remainingDailyRuns: number;
  cooldownRemainingMs: number;
  pauseRemainingMs: number;
}

export type DaemonOvernightEmailIntakeMode = ChiefEmailIntakeMode;

export interface DaemonOvernightStrategyConfigDto {
  triggerTag: string;
  emailIntakeMode?: DaemonOvernightEmailIntakeMode;
  allowedSenders: string[];
  windowMode: DaemonOvernightWindowMode;
  windowStart: string;
  windowEnd: string;
  pollIntervalMinutes: number;
  targetWorkspaceDir: string;
  agentProvider: string;
  agentModel: string;
  oracleReviewEnabled: boolean;
  localWorktreeOnlyNoPush: boolean;
  circuitBreaker?: DaemonOvernightCircuitBreakerConfigDto;
}

export interface DaemonOvernightConfigDto {
  schemaVersion: 1;
  updatedAt: number;
  enabled: boolean;
  emailEnabled?: boolean;
  mode: DaemonOvernightInboundMode;
  emailProvider?: DaemonOvernightEmailProvider;
  agentMailAddress?: string;
  testRecipient?: string;
  gmail: DaemonOvernightGmailConfigDto;
  imapSmtp: DaemonOvernightImapSmtpConfigDto;
  strategy: DaemonOvernightStrategyConfigDto;
}

export interface DaemonOvernightAgentMailStatusDto {
  cliInstalled: boolean;
  installed?: boolean;
  version?: string | null;
  cliPath?: string;
  binaryPath?: string | null;
  loggedIn?: boolean;
  authorizedEmail?: string | null;
  address?: string | null;
  configured?: boolean;
  scopes?: string[];
  dailySendQuota?: number | null;
  authInProgress?: boolean;
  pendingAuthUrl?: string | null;
  lastError?: string | null;
}

export interface DaemonOvernightMailStatusDto {
  activeProvider: DaemonOvernightEmailProvider;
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

export interface DaemonOvernightSecretPresenceDto {
  hasGmailClientSecret: boolean;
  hasGmailRefreshToken: boolean;
  hasImapPassword: boolean;
  hasSmtpPassword: boolean;
}

export interface DaemonOvernightMailProbeChannelDto {
  ok: boolean;
  latencyMs: number;
  message: string;
  detail?: string;
  hint?: string;
}

export interface DaemonOvernightMailTestResponse {
  ok: boolean;
  mode: DaemonOvernightInboundMode;
  emailProvider?: DaemonOvernightEmailProvider;
  checkedAt: number;
  durationMs: number;
  inbound: DaemonOvernightMailProbeChannelDto;
  outbound: DaemonOvernightMailProbeChannelDto;
  message: string;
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
  agentMail?: DaemonOvernightAgentMailStatusDto;
}

export interface DaemonOvernightConfigSnapshot {
  ok: true;
  config: DaemonOvernightConfigDto;
  secrets: DaemonOvernightSecretPresenceDto;
  credentialsFile: string;
  agentMail?: DaemonOvernightAgentMailStatusDto;
  mailStatus?: DaemonOvernightMailStatusDto;
  runtime: {
    pollerActive: boolean;
    emailPollerActive?: boolean;
    factoryActive?: boolean;
    inAllowedWindow: boolean;
    oauthPending: boolean;
    lastPollAt: number | null;
    lastPollError: string | null;
    lastTestResult: DaemonOvernightMailTestResponse | null;
    runsCount: number;
    activeRunsCount?: number;
    tasksCount?: number;
    circuitBreaker?: DaemonOvernightCircuitBreakerSnapshotDto;
  };
}

export interface DaemonOvernightConfigPatch {
  enabled?: boolean;
  emailEnabled?: boolean;
  mode?: DaemonOvernightInboundMode;
  emailProvider?: DaemonOvernightEmailProvider;
  agentMailAddress?: string;
  testRecipient?: string;
  agentMailAction?: "status" | "install" | "login";
  gmail?: Partial<Pick<DaemonOvernightGmailConfigDto, "clientId" | "redirectUri" | "boundEmail">>;
  imapSmtp?: Partial<DaemonOvernightImapSmtpConfigDto>;
  strategy?: Partial<DaemonOvernightStrategyConfigDto>;
  secrets?: {
    gmailClientSecret?: string;
    gmailRefreshToken?: string;
    imapPassword?: string;
    smtpPassword?: string;
  };
  clearSecrets?: {
    gmailClientSecret?: boolean;
    gmailRefreshToken?: boolean;
    imapPassword?: boolean;
    smtpPassword?: boolean;
  };
}

export interface DaemonOvernightTestReportResponse {
  ok: true;
  messageId: string;
  recipient: string;
  testRecipient?: string;
  provider: string;
  sentAt: number;
  subject: string;
  htmlPreviewLength: number;
  message: string;
}

export interface DaemonOvernightRunLogEntryDto {
  timestamp: number;
  level: "info" | "warn" | "error";
  stage: DaemonOvernightExecutionStage;
  message: string;
}

export interface DaemonOvernightChangedFileDto {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
}

export interface DaemonOvernightRunRecordDto {
  id: string;
  jobId: string;
  messageId: string;
  threadId: string;
  subject: string;
  sender: string;
  status: DaemonOvernightRunStatus;
  stage?: DaemonOvernightExecutionStage;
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
  changedFiles?: DaemonOvernightChangedFileDto[];
  diffSummary?: string | null;
  testPassed: boolean | null;
  oracleSummary: string;
  reviewComments: string[];
  deepLink: string | null;
  serverEnvironmentId?: string | null;
  serverProjectId?: string | null;
  serverThreadId?: string | null;
  reportSent: boolean;
  reportRecipient?: string | null;
  logs?: DaemonOvernightRunLogEntryDto[];
  createdAt: number;
  startedAt?: number | null;
  completedAt: number;
  errorMessage: string | null;
}

export interface DaemonOvernightTaskDto {
  id: string;
  title: string;
  prompt: string;
  workspaceDir: string;
  provider: string;
  model: string;
  verifyCommand: string;
  triggerMode: "manual" | "scheduled" | "email";
  scheduleKind?: "once" | "recurring";
  source?: "manual" | "chief_email" | "chief_chat";
  sourceMessageId?: string | null;
  sendEmailReport: boolean;
  reportRecipient: string;
  allowNoFileChanges: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunId: string | null;
  lastRunStatus: DaemonOvernightRunStatus | null;
  lastRunAt: number | null;
}

export interface DaemonEmailInboxRecordDto {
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

export interface DaemonEmailInboxResponse {
  ok: true;
  records: DaemonEmailInboxRecordDto[];
  total: number;
  lastPollAt: number | null;
  lastPollError: string | null;
}

export interface DaemonOvernightTasksResponse {
  ok: true;
  tasks: DaemonOvernightTaskDto[];
  total: number;
}

export interface DaemonOvernightTaskMutationResponse {
  ok: true;
  task: DaemonOvernightTaskDto;
}

export interface DaemonOvernightRunNowRequest {
  taskId?: string;
  title?: string;
  prompt: string;
  workspaceDir?: string;
  provider?: string;
  model?: string;
  verifyCommand?: string;
  sendEmailReport?: boolean;
  reportRecipient?: string;
  allowNoFileChanges?: boolean;
  wait?: boolean;
}

export interface DaemonOvernightRunMutationResponse {
  ok: true;
  run: DaemonOvernightRunRecordDto;
  message: string;
}

export interface DaemonOvernightRunsResponse {
  ok: true;
  runs: DaemonOvernightRunRecordDto[];
  total: number;
  activeRunsCount?: number;
  lastPollAt: number | null;
  lastPollError: string | null;
}

export interface DaemonOvernightPollNowResponse {
  ok: true;
  polledAt: number;
  fetchedCount: number;
  matchedCount: number;
  executedCount: number;
  blockedByWhitelistCount: number;
  skippedDuplicateCount: number;
  runs: DaemonOvernightRunRecordDto[];
  message: string;
}

export interface DaemonOvernightGmailOAuthStartResponse {
  ok: true;
  authUrl: string;
  state: string;
  redirectUri: string;
  expiresAt: number;
}

export function createOvernightClient(transport: DaemonTransportLike) {
  return {
    fetchOvernightConfig(forceRefresh = false): Promise<DaemonOvernightConfigSnapshot> {
      const suffix = forceRefresh ? "?refresh=1" : "";
      return transport.requestJson<DaemonOvernightConfigSnapshot>(`/v1/overnight/config${suffix}`);
    },

    fetchOvernightStatus(forceRefresh = false): Promise<DaemonOvernightConfigSnapshot> {
      const suffix = forceRefresh ? "?refresh=1" : "";
      return transport.requestJson<DaemonOvernightConfigSnapshot>(`/v1/overnight/status${suffix}`);
    },

    updateOvernightConfig(
      payload: DaemonOvernightConfigPatch,
    ): Promise<DaemonOvernightConfigSnapshot> {
      return transport.requestJson<DaemonOvernightConfigSnapshot>("/v1/overnight/config", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },

    resetOvernightCircuitBreaker(): Promise<{
      ok: boolean;
      circuitBreaker?: DaemonOvernightCircuitBreakerSnapshotDto;
      message?: string;
    }> {
      return transport.requestJson<{
        ok: boolean;
        circuitBreaker?: DaemonOvernightCircuitBreakerSnapshotDto;
        message?: string;
      }>("/v1/overnight/circuit-breaker/reset", {
        method: "POST",
        body: JSON.stringify({}),
      });
    },

    testOvernightMail(
      payload?: DaemonOvernightConfigPatch,
    ): Promise<DaemonOvernightMailTestResponse> {
      return transport.requestJson<DaemonOvernightMailTestResponse>("/v1/overnight/test-mail", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },

    sendOvernightTestReport(
      payload?: DaemonOvernightConfigPatch & { recipient?: string },
    ): Promise<DaemonOvernightTestReportResponse> {
      return transport.requestJson<DaemonOvernightTestReportResponse>(
        "/v1/overnight/send-test-report",
        {
          method: "POST",
          body: JSON.stringify(payload ?? {}),
        },
      );
    },

    pollOvernightNow(
      payload?: DaemonOvernightConfigPatch,
    ): Promise<DaemonOvernightPollNowResponse> {
      return transport.requestJson<DaemonOvernightPollNowResponse>("/v1/overnight/poll-now", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },

    pollEmailChannelNow(
      payload?: DaemonOvernightConfigPatch,
    ): Promise<DaemonOvernightPollNowResponse> {
      return transport.requestJson<DaemonOvernightPollNowResponse>("/v1/email/poll-now", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },

    fetchEmailInbox(limit = 30): Promise<DaemonEmailInboxResponse> {
      return transport.requestJson<DaemonEmailInboxResponse>(
        `/v1/email/inbox?limit=${encodeURIComponent(String(limit))}`,
      );
    },

    deleteEmailInboxRecord(recordId: string): Promise<{ ok: true; deletedId: string }> {
      return transport.requestJson<{ ok: true; deletedId: string }>(
        `/v1/email/inbox/${encodeURIComponent(recordId)}`,
        { method: "DELETE" },
      );
    },

    fetchOvernightTasks(): Promise<DaemonOvernightTasksResponse> {
      return transport.requestJson<DaemonOvernightTasksResponse>("/v1/overnight/tasks");
    },

    createOvernightTask(
      payload: Omit<DaemonOvernightRunNowRequest, "taskId" | "wait"> & {
        triggerMode?: "manual" | "scheduled" | "email";
        scheduleKind?: "once" | "recurring";
        source?: "manual" | "chief_email" | "chief_chat";
        sourceMessageId?: string | null;
        enabled?: boolean;
      },
    ): Promise<DaemonOvernightTaskMutationResponse> {
      return transport.requestJson<DaemonOvernightTaskMutationResponse>("/v1/overnight/tasks", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    deleteOvernightTask(taskId: string): Promise<{ ok: true; deletedId: string }> {
      return transport.requestJson<{ ok: true; deletedId: string }>(
        `/v1/overnight/tasks/${encodeURIComponent(taskId)}`,
        { method: "DELETE" },
      );
    },

    runOvernightTask(
      taskId: string,
      options?: { wait?: boolean },
    ): Promise<DaemonOvernightRunMutationResponse> {
      return transport.requestJson<DaemonOvernightRunMutationResponse>(
        `/v1/overnight/tasks/${encodeURIComponent(taskId)}/run`,
        {
          method: "POST",
          body: JSON.stringify(options ?? {}),
        },
      );
    },

    runOvernightNow(
      payload: DaemonOvernightRunNowRequest,
    ): Promise<DaemonOvernightRunMutationResponse> {
      return transport.requestJson<DaemonOvernightRunMutationResponse>("/v1/overnight/run-now", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    fetchOvernightRuns(limit = 30): Promise<DaemonOvernightRunsResponse> {
      return transport.requestJson<DaemonOvernightRunsResponse>(
        `/v1/overnight/runs?limit=${encodeURIComponent(String(limit))}`,
      );
    },

    cancelOvernightRun(runId: string): Promise<DaemonOvernightRunMutationResponse> {
      return transport.requestJson<DaemonOvernightRunMutationResponse>(
        `/v1/overnight/runs/${encodeURIComponent(runId)}/cancel`,
        { method: "POST", body: JSON.stringify({}) },
      );
    },

    retryOvernightRun(
      runId: string,
      options?: { wait?: boolean },
    ): Promise<DaemonOvernightRunMutationResponse> {
      return transport.requestJson<DaemonOvernightRunMutationResponse>(
        `/v1/overnight/runs/${encodeURIComponent(runId)}/retry`,
        { method: "POST", body: JSON.stringify(options ?? {}) },
      );
    },

    deleteOvernightRun(runId: string): Promise<{ ok: true; deletedId: string }> {
      return transport.requestJson<{ ok: true; deletedId: string }>(
        `/v1/overnight/runs/${encodeURIComponent(runId)}`,
        { method: "DELETE" },
      );
    },

    startOvernightGmailOAuth(payload?: {
      clientId?: string;
      clientSecret?: string;
      redirectUri?: string;
    }): Promise<DaemonOvernightGmailOAuthStartResponse> {
      return transport.requestJson<DaemonOvernightGmailOAuthStartResponse>(
        "/v1/overnight/oauth/gmail/start",
        {
          method: "POST",
          body: JSON.stringify(payload ?? {}),
        },
      );
    },

    disconnectOvernightGmail(): Promise<DaemonOvernightConfigSnapshot> {
      return transport.requestJson<DaemonOvernightConfigSnapshot>(
        "/v1/overnight/oauth/gmail/disconnect",
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
    },
  };
}
