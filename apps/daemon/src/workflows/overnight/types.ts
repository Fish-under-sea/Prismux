import type { MemoryStore } from "@prismux/memory-core";
import type {
  DispatchCallerKind,
  DispatchReasoningEffort,
  DispatchTaskArtifact,
  InboundMediaAttachment,
  IslandHookEvent,
  MemoryNamespace,
  MemoryQueryHit,
  PrismuxDispatchEnvelope,
} from "@prismux/protocol";
import type { ArtifactResultBackdoor } from "../../dispatch/ArtifactResultBackdoor.js";
import type { DesktopIpcDispatchHub } from "../../dispatch/DesktopIpcDispatchHub.js";
import type { TaskDispatchRouter } from "../../dispatch/TaskDispatchRouter.js";
import type { HandoffEngine, HandoffExecutionResult } from "../../handoff/HandoffEngine.js";
import type { HookDispatchResult, LifecycleHookBus } from "../../hooks/LifecycleHookBus.js";
import type {
  SandboxIsolationSpec,
  WorktreeSandbox,
  WorktreeSandboxPolicy,
} from "../../sandbox/WorktreeSandbox.js";
import type { AntigravityPolicyGuard } from "../../security/AntigravityPolicyGuard.js";

export const OVERNIGHT_FACTORY_MILESTONE = "M5" as const;
export const DEFAULT_STALE_FACTORY_WORKTREE_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_FACTORY_WORKTREE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface StaleFactoryWorktreesSweepResult {
  scannedDir: string;
  scannedDirs?: string[];
  removedPaths: string[];
  freedBytes: number;
  errors: string[];
}

export type FactoryWorktreeLocationMode =
  | "project-sibling"
  | "project-inside"
  | "prismux-home"
  | "custom";

export type FactoryInboundMode = "gmail-oauth2" | "imap";

export type FactoryStage =
  | "stage_a_handoff"
  | "stage_b_worktree_code"
  | "stage_c_oracle_review"
  | "stage_d_morning_report";

export type OvernightExecutionStage =
  | "queued"
  | "preparing_worktree"
  | "running_agent"
  | "verifying"
  | "reporting"
  | "completed"
  | "failed"
  | "cancelled";

export interface OvernightProgressEvent {
  stage: OvernightExecutionStage;
  level?: "info" | "warn" | "error";
  message: string;
  detail?: string;
  branchName?: string;
  worktreePath?: string;
}

export class OvernightTaskCancelledError extends Error {
  readonly code = "OVERNIGHT_TASK_CANCELLED" as const;

  constructor(message = "夜间工场任务已取消。") {
    super(message);
    this.name = "OvernightTaskCancelledError";
  }
}

export const FACTORY_STAGES: readonly FactoryStage[] = [
  "stage_a_handoff",
  "stage_b_worktree_code",
  "stage_c_oracle_review",
  "stage_d_morning_report",
] as const;

export interface FactoryInboundConfig {
  mode: FactoryInboundMode;
  matchAliasOrTag: string;
  pollIntervalMs: number;
}

export interface InboundEmailMessage {
  messageId: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  textBody?: string;
  htmlBody?: string;
  attachments?: InboundMediaAttachment[];
  rawRfc822?: string;
  labels?: string[];
  receivedAt?: number;
  historyId?: string;
  uid?: number;
}

export interface MailInboundPollResult {
  messages: InboundEmailMessage[];
  nextCursor?: string;
}

export interface MailInboundAdapter {
  readonly mode: FactoryInboundMode;
  pollIncremental(cursor?: string): Promise<MailInboundPollResult>;
  startIdle?(
    onMessage: (message: InboundEmailMessage) => Promise<void> | void,
  ): Promise<() => Promise<void> | void>;
  acknowledgeProcessed?(messageId: string): Promise<void>;
}

export interface OutboundMailPayload {
  to: string[];
  cc?: string[];
  subject: string;
  html: string;
  text?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
}

export interface OutboundMailReceipt {
  messageId: string;
  acceptedAt: number;
  provider: string;
}

export interface OutboundMailer {
  send(payload: OutboundMailPayload): Promise<OutboundMailReceipt>;
}

export interface MorningReportTokenStats {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  model?: string;
  provider?: string;
}

export interface FactoryChangedFileStat {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
}

export interface FactoryCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  combinedOutput: string;
}

export type OvernightSecretaryBrain = "gemini-api" | "codex" | "claude-code" | "antigravity";

export interface FactoryMorningReport {
  jobId: string;
  threadId: string;
  branchName: string;
  summary: string;
  changedFilesCount: number;
  reviewComments: string[];
  deepLink: string;
  emailSubject?: string;
  repoName?: string;
  commitSha?: string;
  changedFiles?: FactoryChangedFileStat[];
  diff?: string;
  testCommand?: string;
  testOutput?: string;
  testPassed?: boolean;
  tokenStats?: MorningReportTokenStats;
  artifact?: DispatchTaskArtifact;
  oracleReviewSkipped?: boolean;
  completedAt?: number;
  durationMs?: number;
}

export interface FactoryRepoTarget {
  repoPath: string;
  repoSlug?: string;
  workspaceNamespace?: MemoryNamespace;
  testCommand: string;
  baseBranch?: string;
}

export interface CodingAgentExecutionContext {
  jobId: string;
  threadId: string;
  attempt: number;
  maxAttempts: number;
  worktreePath: string;
  branchName: string;
  handoff: HandoffExecutionResult;
  memoryHits: MemoryQueryHit[];
  email: InboundEmailMessage;
  cleanedEmailText: string;
  testCommand: string;
  lastTestFailure?: string;
  routedProvider?: string;
  routedModelId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (message: string, level?: "info" | "warn" | "error") => void;
  sandbox: WorktreeSandbox;
  sandboxPolicy: WorktreeSandboxPolicy;
  isolationSpec: SandboxIsolationSpec;
  hookBus: LifecycleHookBus;
  tools: {
    readFile: (filePath: string) => Promise<string>;
    writeFile: (filePath: string, content: string) => Promise<string>;
    assertWriteAllowed: (filePath: string) => void;
    isWriteAllowed: (filePath: string) => boolean;
    runCommand: (command: string) => Promise<FactoryCommandResult>;
  };
}

export interface CodingAgentExecutionResult {
  summary?: string;
  modifiedFiles?: string[];
  notes?: string;
  tokenStats?: Partial<MorningReportTokenStats>;
}

export type CodingAgentExecutor = (
  context: CodingAgentExecutionContext,
) => Promise<CodingAgentExecutionResult | void>;

export interface OracleReviewContext {
  jobId: string;
  reviewThreadId: string;
  codingThreadId: string;
  branchName: string;
  worktreePath: string;
  diff: string;
  changedFiles: FactoryChangedFileStat[];
  testCommand: string;
  testOutput: string;
  testPassed: boolean;
  handoff: HandoffExecutionResult;
  heuristicFindings: string[];
  assertReadOnlyTool: (toolName: string) => void;
}

export interface OracleReviewResult {
  comments: string[];
  tokenStats?: Partial<MorningReportTokenStats>;
}

export type OracleReviewer = (
  context: OracleReviewContext,
) => Promise<string[] | OracleReviewResult>;

export interface FactoryPluginNotification {
  jobId: string;
  threadId: string;
  branchName: string;
  title: string;
  summary: string;
  changedFilesCount: number;
  testPassed: boolean;
  reviewComments: string[];
  deepLink: string;
  estimatedCostUsd: number;
  totalTokens: number;
  islandCard: IslandHookEvent;
  shortMessage: string;
}

export interface OvernightFactoryOptions extends Partial<FactoryInboundConfig> {
  memoryStore?: MemoryStore;
  handoffEngine?: HandoffEngine;
  hookBus?: LifecycleHookBus;
  sandbox?: WorktreeSandbox;
  policyGuard?: AntigravityPolicyGuard;
  dispatchRouter?: TaskDispatchRouter;
  artifactBackdoor?: ArtifactResultBackdoor;
  dispatchHub?: DesktopIpcDispatchHub;
  callerKind?: DispatchCallerKind;
  agentProvider?: string;
  agentModel?: string;
  reasoningEffort?: DispatchReasoningEffort;
  secretaryBrain?: OvernightSecretaryBrain;
  enableOracleReview?: boolean;
  outboundMailer?: OutboundMailer;
  codingExecutor?: CodingAgentExecutor;
  oracleReviewer?: OracleReviewer;
  onNotifyPlugins?: (notification: FactoryPluginNotification) => Promise<void> | void;
  repos?: Record<string, FactoryRepoTarget>;
  defaultRepoTarget?: FactoryRepoTarget;
  worktreeBaseDir?: string;
  writableTempDirs?: string[];
  egressEnabled?: boolean;
  allowedDomains?: string[];
  maxSelfHealAttempts?: number;
  cleanupWorktree?: boolean;
  testTimeoutMs?: number;
  agentTimeoutMs?: number;
  ownerVerified?: boolean;
  machineId?: string;
  now?: () => number;
}

export interface FactoryRunOptions {
  repoTarget?: FactoryRepoTarget;
  worktreePath?: string;
  writableTempDirs?: string[];
  egressEnabled?: boolean;
  allowedDomains?: string[];
  maxSelfHealAttempts?: number;
  cleanupWorktree?: boolean;
  testTimeoutMs?: number;
  agentTimeoutMs?: number;
  ownerVerified?: boolean;
  callerKind?: DispatchCallerKind;
  agentProvider?: string;
  agentModel?: string;
  reasoningEffort?: DispatchReasoningEffort;
  secretaryBrain?: OvernightSecretaryBrain;
  enableOracleReview?: boolean;
  codingExecutor?: CodingAgentExecutor;
  oracleReviewer?: OracleReviewer;
  outboundMailer?: OutboundMailer;
  onNotifyPlugins?: (notification: FactoryPluginNotification) => Promise<void> | void;
  reportRecipient?: string;
  ignoreTriggerCheck?: boolean;
  allowNoFileChanges?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: OvernightProgressEvent) => void;
}

export interface FactoryPipelineResult {
  status: "completed" | "awaiting_human_confirmation" | "skipped_unmatched" | "skipped_duplicate";
  jobId: string;
  messageId: string;
  threadId: string;
  codingThreadId?: string;
  reviewThreadId?: string;
  branchName?: string;
  baseBranch?: string;
  baseCommitSha?: string;
  commitSha?: string;
  worktreePath?: string;
  worktreeCleaned: boolean;
  cleanedEmailText?: string;
  memoryContext: MemoryQueryHit[];
  handoff?: HandoffExecutionResult;
  diff?: string;
  changedFiles: FactoryChangedFileStat[];
  testCommand?: string;
  testOutput?: string;
  testPassed?: boolean;
  selfHealAttempts?: number;
  reviewComments: string[];
  stopHookResult?: HookDispatchResult;
  tokenStats?: MorningReportTokenStats;
  report?: FactoryMorningReport;
  reportHtml?: string;
  mailReceipt?: OutboundMailReceipt;
  notification?: FactoryPluginNotification;
  deepLink?: string;
  requiresHumanConfirmation?: boolean;
  dispatchEnvelope?: PrismuxDispatchEnvelope;
  artifact?: DispatchTaskArtifact;
  oracleReviewSkipped?: boolean;
  routedProvider?: string;
  routedModelId?: string;
  routedReasoningEffort?: DispatchReasoningEffort;
  secretaryBrain?: OvernightSecretaryBrain;
}

export interface GmailOAuth2Config {
  userEmail: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  initialHistoryId?: string;
  apiBaseUrl?: string;
  tokenUrl?: string;
  /** When true (unified Chief inbox mode), cold-start fallback queries `in:inbox` instead of only `#factory` tags. */
  includeAllInbox?: boolean;
  fetchFn?: typeof fetch;
  historyFetcher?: (input: {
    startHistoryId?: string;
    accessToken: string;
    userEmail: string;
  }) => Promise<{
    messages: InboundEmailMessage[];
    historyId?: string;
  }>;
}

export interface ImapIdleConfig {
  host: string;
  port: number;
  secure?: boolean;
  username: string;
  password: string;
  mailbox?: string;
  initialUid?: number;
  idlePollFallbackMs?: number;
  connectTimeoutMs?: number;
  pollHandler?: (input: {
    lastUid?: number;
    mailbox: string;
  }) => Promise<{ messages: InboundEmailMessage[]; nextUid?: number }>;
  idleHandler?: (
    onMessage: (message: InboundEmailMessage) => Promise<void> | void,
  ) => Promise<() => Promise<void> | void>;
}

export interface DefaultOvernightCodingExecutorOptions {
  /** Per-attempt execution timeout in milliseconds (default 15 minutes). */
  timeoutMs?: number;
  /** Optional executable resolver override for deterministic unit tests. */
  findExecutable?: (commands: readonly string[]) => Promise<string | null> | string | null;
  /** Optional custom CLI runner override for deterministic unit tests. */
  spawnRunner?: (input: {
    executablePath: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string>;
    stdinPrompt?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    onLine?: (line: string, level: "info" | "warn" | "error") => void;
  }) => Promise<FactoryCommandResult>;
}

export interface OvernightCliAgentPlan {
  readonly commands: readonly string[];
  readonly args: readonly string[];
  readonly stdinPrompt?: string;
  readonly providerLabel: string;
}
