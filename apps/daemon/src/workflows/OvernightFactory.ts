import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import {
  DocumentCollector,
  ForwardIdentityGuard,
  type CollectorChunk,
  type MemoryStore,
} from "@prismux/memory-core";
import {
  BRAND,
  type DispatchCallerKind,
  type DispatchReasoningEffort,
  type DispatchTaskArtifact,
  type MemoryNamespace,
  type MemoryQueryHit,
} from "@prismux/protocol";
import { ArtifactResultBackdoor } from "../dispatch/ArtifactResultBackdoor.js";
import type { DesktopIpcDispatchHub } from "../dispatch/DesktopIpcDispatchHub.js";
import {
  TaskDispatchRouter,
  detectExplicitAntigravityPrompt,
} from "../dispatch/TaskDispatchRouter.js";
import {
  HandoffEngine,
  isToolAllowedInDialMode,
  type HandoffExecutionResult,
  type HandoffTranscriptMessage,
} from "../handoff/HandoffEngine.js";
import { LifecycleHookBus, type HookDispatchResult } from "../hooks/LifecycleHookBus.js";
import { WorktreeSandbox } from "../sandbox/WorktreeSandbox.js";
import {
  AntigravityGuardDeniedError,
  AntigravityPolicyGuard,
} from "../security/AntigravityPolicyGuard.js";
import {
  buildGitCommitArgs,
  collectDiffStats,
  collectGitChangedPaths,
  createWorktreeSandboxTools,
  doesGitBranchExist,
  prepareIsolatedFactoryWorktree,
  removeWorktree,
  runGit,
} from "./overnight/gitAndSandbox.js";
import {
  buildFactoryPluginNotification,
  renderMorningReportHtml as renderMorningReportHtmlDoc,
  renderMorningReportPlainText,
} from "./overnight/reportRenderer.js";
import {
  analyzeDiffStaticRisks,
  buildFactoryBranchName,
  buildReviewDeepLink,
  extractDirective,
  extractEmailAddressOnly,
  extractSearchKeywords,
  extractSummarySentence,
  matchesFactoryTrigger,
  mergeTokenStats,
  normalizeMessageId,
} from "./overnight/textAndRiskUtils.js";
import {
  DEFAULT_FACTORY_WORKTREE_SWEEP_INTERVAL_MS,
  FACTORY_STAGES,
  OvernightTaskCancelledError,
  type CodingAgentExecutionResult,
  type CodingAgentExecutor,
  type FactoryChangedFileStat,
  type FactoryInboundConfig,
  type FactoryMorningReport,
  type FactoryPipelineResult,
  type FactoryPluginNotification,
  type FactoryRepoTarget,
  type FactoryRunOptions,
  type FactoryStage,
  type InboundEmailMessage,
  type MailInboundAdapter,
  type MorningReportTokenStats,
  type OracleReviewer,
  type OutboundMailReceipt,
  type OutboundMailer,
  type OvernightFactoryOptions,
  type OvernightProgressEvent,
  type OvernightSecretaryBrain,
  type StaleFactoryWorktreesSweepResult,
} from "./overnight/types.js";
import {
  discoverConfiguredFactoryJobDirs,
  resolveFactoryWorktreeRootForRepoAsync,
  sweepStaleFactoryWorktrees,
} from "./overnight/worktreeManager.js";

export {
  DEFAULT_FACTORY_WORKTREE_SWEEP_INTERVAL_MS,
  DEFAULT_STALE_FACTORY_WORKTREE_AGE_MS,
  FACTORY_STAGES,
  OVERNIGHT_FACTORY_MILESTONE,
  OvernightTaskCancelledError,
} from "./overnight/types.js";
export type {
  CodingAgentExecutionContext,
  CodingAgentExecutionResult,
  CodingAgentExecutor,
  DefaultOvernightCodingExecutorOptions,
  FactoryChangedFileStat,
  FactoryCommandResult,
  FactoryInboundConfig,
  FactoryInboundMode,
  FactoryMorningReport,
  FactoryPipelineResult,
  FactoryPluginNotification,
  FactoryRepoTarget,
  FactoryRunOptions,
  FactoryStage,
  GmailOAuth2Config,
  ImapIdleConfig,
  InboundEmailMessage,
  MailInboundAdapter,
  MailInboundPollResult,
  MorningReportTokenStats,
  OracleReviewContext,
  OracleReviewResult,
  OracleReviewer,
  OutboundMailPayload,
  OutboundMailReceipt,
  OutboundMailer,
  OvernightCliAgentPlan,
  OvernightExecutionStage,
  OvernightFactoryOptions,
  OvernightProgressEvent,
  OvernightSecretaryBrain,
  StaleFactoryWorktreesSweepResult,
} from "./overnight/types.js";
export {
  resolveFactoryWorktreeRootForRepo,
  resolveFactoryWorktreeRootForRepoAsync,
  sweepStaleFactoryWorktrees,
} from "./overnight/worktreeManager.js";
export { decodeRfc2047EncodedWords, parseRawRfc822Email } from "./overnight/emailParser.js";
export { GmailOAuth2InboundAdapter, ImapIdleInboundAdapter } from "./overnight/inboundAdapters.js";
export {
  analyzeDiffStaticRisks,
  buildFactoryBranchName,
  buildReviewDeepLink,
  escapeHtml,
  matchesFactoryTrigger,
} from "./overnight/textAndRiskUtils.js";
export {
  buildOvernightCliAgentPlan,
  createDefaultOvernightCodingExecutor,
} from "./overnight/cliCodingExecutor.js";

/**
 * Milestone M5 unattended overnight pipeline:
 * Gmail/IMAP `#factory` inbound -> Stage A Memory & Handoff -> Stage B Isolated git worktree & Sandbox coding
 * -> Stage C Read-only Oracle/Review dial -> Stage D Stop hook + Rich HTML morning report + optional plugin cards.
 */
export class OvernightFactory {
  private readonly config: FactoryInboundConfig;
  private readonly memoryStore: MemoryStore | undefined;
  private readonly handoffEngine: HandoffEngine;
  private readonly hookBus: LifecycleHookBus;
  private readonly sandbox: WorktreeSandbox;
  private readonly policyGuard: AntigravityPolicyGuard;
  private readonly dispatchRouter: TaskDispatchRouter;
  private readonly artifactBackdoor: ArtifactResultBackdoor;
  private readonly dispatchHub: DesktopIpcDispatchHub | undefined;
  private readonly callerKind: DispatchCallerKind;
  private readonly agentProvider: string | undefined;
  private readonly agentModel: string | undefined;
  private readonly reasoningEffort: DispatchReasoningEffort | undefined;
  private readonly secretaryBrain: OvernightSecretaryBrain;
  private readonly enableOracleReview: boolean | undefined;
  private readonly identityGuard = new ForwardIdentityGuard();
  private readonly collector = new DocumentCollector();
  private readonly outboundMailer: OutboundMailer | undefined;
  private readonly codingExecutor: CodingAgentExecutor | undefined;
  private readonly oracleReviewer: OracleReviewer | undefined;
  private readonly onNotifyPlugins:
    | ((notification: FactoryPluginNotification) => Promise<void> | void)
    | undefined;
  private readonly repos: Record<string, FactoryRepoTarget>;
  private readonly defaultRepoTarget: FactoryRepoTarget | undefined;
  private readonly worktreeBaseDir: string | undefined;
  private readonly writableTempDirs: string[];
  private readonly egressEnabled: boolean;
  private readonly allowedDomains: string[] | undefined;
  private readonly maxSelfHealAttempts: number;
  private readonly cleanupWorktree: boolean;
  private readonly testTimeoutMs: number;
  private readonly now: () => number;

  private readonly processedMessageIds = new Set<string>();
  private readonly inFlightMessageIds = new Set<string>();
  private readonly activeBranchNames = new Set<string>();
  private readonly trackedRepoPaths = new Set<string>();
  private worktreeSweepTimer: ReturnType<typeof setInterval> | null = null;
  private worktreeSweepInFlight = false;

  constructor(options?: Partial<FactoryInboundConfig> | OvernightFactoryOptions) {
    const opts: OvernightFactoryOptions = options ?? {};
    this.config = {
      mode: opts.mode ?? "gmail-oauth2",
      matchAliasOrTag: opts.matchAliasOrTag ?? "#factory",
      pollIntervalMs: opts.pollIntervalMs ?? 60_000,
    };
    this.memoryStore = opts.memoryStore;
    this.handoffEngine = opts.handoffEngine ?? new HandoffEngine();
    this.hookBus = opts.hookBus ?? new LifecycleHookBus({ defaultPermissionMode: "auto" });
    this.sandbox = opts.sandbox ?? new WorktreeSandbox();
    this.policyGuard = opts.policyGuard ?? new AntigravityPolicyGuard();
    this.dispatchRouter = opts.dispatchRouter ?? new TaskDispatchRouter();
    this.artifactBackdoor =
      opts.artifactBackdoor ??
      new ArtifactResultBackdoor({
        policyGuard: this.policyGuard,
        now: opts.now,
      });
    this.dispatchHub = opts.dispatchHub;
    this.callerKind = opts.callerKind ?? "overnight_factory";
    this.agentProvider = opts.agentProvider;
    this.agentModel = opts.agentModel;
    this.reasoningEffort = opts.reasoningEffort;
    this.secretaryBrain = opts.secretaryBrain ?? "codex";
    this.enableOracleReview = opts.enableOracleReview;
    this.outboundMailer = opts.outboundMailer;
    this.codingExecutor = opts.codingExecutor;
    this.oracleReviewer = opts.oracleReviewer;
    this.onNotifyPlugins = opts.onNotifyPlugins;
    this.repos = { ...opts.repos };
    this.defaultRepoTarget = opts.defaultRepoTarget;
    this.worktreeBaseDir = opts.worktreeBaseDir;
    this.writableTempDirs = [...(opts.writableTempDirs ?? [])];
    this.egressEnabled = opts.egressEnabled ?? false;
    this.allowedDomains = opts.allowedDomains !== undefined ? [...opts.allowedDomains] : undefined;
    this.maxSelfHealAttempts = Math.max(1, opts.maxSelfHealAttempts ?? 3);
    this.cleanupWorktree = opts.cleanupWorktree ?? true;
    this.testTimeoutMs = Math.max(500, opts.testTimeoutMs ?? 120_000);
    this.now = opts.now ?? (() => Date.now());
  }

  getInboundConfig(): FactoryInboundConfig {
    return { ...this.config };
  }

  getStages(): readonly FactoryStage[] {
    return FACTORY_STAGES;
  }

  hasProcessedMessage(messageId: string): boolean {
    return this.processedMessageIds.has(normalizeMessageId(messageId));
  }

  markMessageProcessed(messageId: string): void {
    const norm = normalizeMessageId(messageId);
    if (norm.length > 0) {
      this.processedMessageIds.add(norm);
    }
  }

  getProcessedMessageIds(): string[] {
    return [...this.processedMessageIds];
  }

  getWorktreeBaseDir(): string {
    return (
      this.worktreeBaseDir ?? NodePath.join(NodeOS.tmpdir(), `${BRAND.appSlug}-factory-worktrees`)
    );
  }

  trackRepoPath(repoPath: string): void {
    const trimmed = repoPath.trim();
    if (trimmed.length > 0) {
      this.trackedRepoPaths.add(NodePath.resolve(trimmed));
    }
  }

  async sweepStaleWorktrees(options?: {
    maxAgeMs?: number;
    nowMs?: number;
    repoPaths?: readonly string[];
    extraDirs?: readonly string[];
  }): Promise<StaleFactoryWorktreesSweepResult> {
    const repoPaths = new Set<string>(this.trackedRepoPaths);
    for (const target of Object.values(this.repos)) {
      if (target.repoPath) repoPaths.add(NodePath.resolve(target.repoPath));
    }
    if (this.defaultRepoTarget?.repoPath) {
      repoPaths.add(NodePath.resolve(this.defaultRepoTarget.repoPath));
    }
    for (const repoPath of options?.repoPaths ?? []) {
      if (repoPath.trim().length > 0) repoPaths.add(NodePath.resolve(repoPath));
    }
    const discoveredFactoryDirs =
      this.worktreeBaseDir !== undefined &&
      (options?.repoPaths === undefined || options.repoPaths.length === 0) &&
      repoPaths.size === 0
        ? []
        : await discoverConfiguredFactoryJobDirs(repoPaths);
    const extraDirs = [...discoveredFactoryDirs, ...(options?.extraDirs ?? [])];
    return sweepStaleFactoryWorktrees({
      baseDir: this.getWorktreeBaseDir(),
      ...(extraDirs.length > 0 ? { extraDirs } : {}),
      ...(options?.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
  }

  /** Starts periodic stale factory worktree sweeping with non-overlapping guard. */
  startPeriodicWorktreeSweep(
    intervalMs: number = DEFAULT_FACTORY_WORKTREE_SWEEP_INTERVAL_MS,
    options?: { readonly maxAgeMs?: number; readonly repoPaths?: readonly string[] },
  ): void {
    this.stopPeriodicWorktreeSweep();
    const safeIntervalMs = Math.max(1_000, Math.floor(intervalMs));
    this.worktreeSweepTimer = setInterval(() => {
      if (this.worktreeSweepInFlight) return;
      this.worktreeSweepInFlight = true;
      void this.sweepStaleWorktrees(options)
        .catch(() => {
          // Non-fatal periodic worktree sweep
        })
        .finally(() => {
          this.worktreeSweepInFlight = false;
        });
    }, safeIntervalMs);
    this.worktreeSweepTimer.unref?.();
  }

  /** Stops any active periodic stale factory worktree sweep timer. */
  stopPeriodicWorktreeSweep(): void {
    if (this.worktreeSweepTimer !== null) {
      clearInterval(this.worktreeSweepTimer);
      this.worktreeSweepTimer = null;
    }
  }

  async pollInbound(
    adapter: MailInboundAdapter,
    runOptions?: FactoryRunOptions,
  ): Promise<FactoryPipelineResult[]> {
    const pollResult = await adapter.pollIncremental();
    const results: FactoryPipelineResult[] = [];

    for (const email of pollResult.messages) {
      if (!matchesFactoryTrigger(email, this.config.matchAliasOrTag)) {
        continue;
      }
      if (this.hasProcessedMessage(email.messageId)) {
        results.push({
          status: "skipped_duplicate",
          jobId: `dup-${normalizeMessageId(email.messageId)}`,
          messageId: email.messageId,
          threadId: "",
          worktreeCleaned: false,
          memoryContext: [],
          changedFiles: [],
          reviewComments: [],
        });
        continue;
      }

      const result = await this.runEmailPipeline(email, runOptions);
      results.push(result);
      if (result.status === "completed") {
        await adapter.acknowledgeProcessed?.(email.messageId);
      }
    }

    return results;
  }

  async runEmailPipeline(
    email: InboundEmailMessage,
    runOptions?: FactoryRunOptions,
  ): Promise<FactoryPipelineResult> {
    const startedAt = this.now();
    const normMsgId = normalizeMessageId(email.messageId);

    if (
      !runOptions?.ignoreTriggerCheck &&
      !matchesFactoryTrigger(email, this.config.matchAliasOrTag)
    ) {
      return {
        status: "skipped_unmatched",
        jobId: `skip-${normMsgId || NodeCrypto.randomUUID().slice(0, 8)}`,
        messageId: email.messageId,
        threadId: "",
        worktreeCleaned: false,
        memoryContext: [],
        changedFiles: [],
        reviewComments: [],
      };
    }

    if (this.processedMessageIds.has(normMsgId) || this.inFlightMessageIds.has(normMsgId)) {
      return {
        status: "skipped_duplicate",
        jobId: `dup-${normMsgId}`,
        messageId: email.messageId,
        threadId: "",
        worktreeCleaned: false,
        memoryContext: [],
        changedFiles: [],
        reviewComments: [],
      };
    }

    this.inFlightMessageIds.add(normMsgId);
    const jobId = `fac-${startedAt}-${NodeCrypto.randomUUID().slice(0, 6)}`;
    let worktreePathForCleanup: string | undefined;
    let targetRepoPathForCleanup: string | undefined;
    let reservedBranchKeyForCleanup: string | undefined;
    let worktreeCreated = false;
    let worktreeCleaned = false;
    const shouldCleanupWorktree = runOptions?.cleanupWorktree ?? this.cleanupWorktree;

    const emitProgress = (event: OvernightProgressEvent) => {
      try {
        runOptions?.onProgress?.(event);
      } catch {
        // Progress observer errors must never crash pipeline execution.
      }
    };
    const assertNotCancelled = () => {
      if (runOptions?.signal?.aborted) {
        throw new OvernightTaskCancelledError();
      }
    };

    try {
      assertNotCancelled();
      // Pre-flight: Parameter Backdoor Routing & AGY Hard-Lock Role Guard
      const preClean = this.collectCleanEmailBody(email);
      const effectiveCallerKind = runOptions?.callerKind ?? this.callerKind;
      const effectiveSecretaryBrain = runOptions?.secretaryBrain ?? this.secretaryBrain;
      const emailProviderDirective =
        extractDirective(preClean.cleanedEmailText, "provider") ??
        extractDirective(preClean.cleanedEmailText, "agent") ??
        extractDirective(email.subject, "provider");
      const explicitProvider =
        runOptions?.agentProvider?.trim() ||
        emailProviderDirective?.trim() ||
        this.agentProvider?.trim() ||
        undefined;
      const combinedEmailPrompt = `${email.subject}\n${preClean.cleanedEmailText}`;
      const explicitAgyMention = detectExplicitAntigravityPrompt(combinedEmailPrompt);

      const routedTarget = await this.dispatchRouter.routeAsync({
        prompt: combinedEmailPrompt,
        callerKind: effectiveCallerKind,
        ...(explicitProvider !== undefined ? { provider: explicitProvider } : {}),
        ...((runOptions?.agentModel ?? this.agentModel)
          ? { modelId: (runOptions?.agentModel ?? this.agentModel)!.trim() }
          : {}),
        ...((runOptions?.reasoningEffort ?? this.reasoningEffort)
          ? { reasoningEffort: runOptions?.reasoningEffort ?? this.reasoningEffort }
          : {}),
        ...(explicitAgyMention ? { explicitAntigravityRequested: true } : {}),
      });

      const guardDecision = await this.policyGuard.evaluateDispatchAsync({
        callerKind: effectiveCallerKind,
        targetProvider: routedTarget.provider,
        targetModelId: routedTarget.modelId,
        explicitAntigravityRequested: routedTarget.explicitAntigravityRequested,
        ...(runOptions?.ownerVerified !== undefined
          ? { ownerVerified: runOptions.ownerVerified }
          : {}),
      });

      if (!guardDecision.allowed) {
        throw new AntigravityGuardDeniedError(
          guardDecision.code ?? "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED",
          guardDecision.reason,
          guardDecision,
        );
      }

      assertNotCancelled();
      emitProgress({
        stage: "preparing_worktree",
        level: "info",
        message: `合规校验通过（代理：${routedTarget.provider}），正在召回记忆并准备隔离 Git Worktree...`,
      });

      // Stage A: DocumentCollector -> owner_chief MemoryStore -> HandoffEngine
      const stageA = await this.runStageA(jobId, email, startedAt, runOptions, (reservationKey) => {
        reservedBranchKeyForCleanup = reservationKey;
      });

      targetRepoPathForCleanup = stageA.repoTarget.repoPath;
      worktreePathForCleanup = stageA.worktreePath;
      assertNotCancelled();

      // Stage B: Isolated git worktree + WorktreeSandbox + Self-heal + Commit
      const stageB = await this.runStageB(
        jobId,
        email,
        stageA,
        runOptions,
        () => {
          worktreeCreated = true;
        },
        {
          provider: routedTarget.provider,
          modelId: routedTarget.modelId,
        },
      );
      assertNotCancelled();

      // Extract structured deliverables directly via ArtifactResultBackdoor
      // (default v3 straight-to-email pipeline, skipping heavy Oracle second-review!).
      const totalInsertions = stageB.changedFiles.reduce((sum, f) => sum + f.additions, 0);
      const totalDeletions = stageB.changedFiles.reduce((sum, f) => sum + f.deletions, 0);
      const artifact = await this.artifactBackdoor.extractArtifactAsync({
        taskId: jobId,
        threadId: stageA.handoff.newThreadId,
        workspacePath: stageA.worktreePath,
        finalAssistantText: stageB.codingSummary ?? stageA.handoff.summary.goal,
        modifiedFiles: stageB.changedFiles.map((f) => f.path),
        diffStats: {
          filesChanged: stageB.changedFiles.length,
          insertions: totalInsertions,
          deletions: totalDeletions,
        },
        provider: stageB.tokenStats?.provider ?? routedTarget.provider,
        modelId: stageB.tokenStats?.model ?? routedTarget.modelId,
        branchName: stageA.branchName,
        commitSha: stageB.commitSha,
        testPassed: stageB.testPassed,
        skipGitInspection: true,
      });

      // Optional Legacy Stage C: Only when caller explicitly enables Oracle review
      const explicitReviewer = runOptions?.oracleReviewer ?? this.oracleReviewer;
      const shouldRunOracleReview =
        runOptions?.enableOracleReview === true ||
        (runOptions?.enableOracleReview !== false &&
          this.enableOracleReview !== false &&
          explicitReviewer !== undefined);

      if (shouldRunOracleReview) {
        emitProgress({
          stage: "verifying",
          level: "info",
          message: "正在执行 Oracle 只读风险审阅...",
          branchName: stageA.branchName,
        });
      }

      const stageC = shouldRunOracleReview
        ? await this.runStageC(jobId, stageA, stageB, runOptions)
        : {
            reviewThreadId: stageA.handoff.newThreadId,
            reviewComments: [
              `[ArtifactResultBackdoor 直出] 已跳过重型 Oracle 二次审查，直接基于 Diff 与单测输出生成完工早报。`,
              ...analyzeDiffStaticRisks(stageB.diff, stageB.changedFiles, stageB.testPassed),
            ],
          };
      const oracleReviewSkipped = !shouldRunOracleReview;

      assertNotCancelled();
      emitProgress({
        stage: "reporting",
        level: "info",
        message: "正在生成完工早报并触发 Stop 钩子与邮件回执...",
        branchName: stageA.branchName,
      });

      // Stage D: Stop Hook + Rich HTML Morning Report + Mailer + Plugin Push
      const stageD = await this.runStageD(
        jobId,
        startedAt,
        email,
        stageA,
        stageB,
        stageC,
        runOptions,
        {
          artifact,
          oracleReviewSkipped,
        },
      );

      if (shouldCleanupWorktree && worktreeCreated) {
        await removeWorktree(stageA.repoTarget.repoPath, stageA.worktreePath);
        worktreeCleaned = true;
      }

      this.processedMessageIds.add(normMsgId);
      emitProgress({
        stage: "completed",
        level: "info",
        message: `任务完成：分支 ${stageA.branchName}（变更 ${stageB.changedFiles.length} 个文件）`,
        branchName: stageA.branchName,
      });

      return {
        status: "completed",
        jobId,
        messageId: email.messageId,
        threadId: stageC.reviewThreadId,
        codingThreadId: stageA.handoff.newThreadId,
        reviewThreadId: stageC.reviewThreadId,
        branchName: stageA.branchName,
        baseBranch: stageB.baseBranch,
        baseCommitSha: stageB.baseCommitSha,
        commitSha: stageB.commitSha,
        worktreePath: stageA.worktreePath,
        worktreeCleaned,
        cleanedEmailText: stageA.cleanedEmailText,
        memoryContext: stageA.memoryHits,
        handoff: stageA.handoff,
        diff: stageB.diff,
        changedFiles: stageB.changedFiles,
        testCommand: stageA.repoTarget.testCommand,
        testOutput: stageB.testOutput,
        testPassed: stageB.testPassed,
        selfHealAttempts: stageB.attemptsUsed,
        reviewComments: stageC.reviewComments,
        stopHookResult: stageD.stopHookResult,
        tokenStats: stageD.tokenStats,
        report: stageD.report,
        reportHtml: stageD.reportHtml,
        mailReceipt: stageD.mailReceipt,
        notification: stageD.notification,
        deepLink: stageD.report.deepLink,
        artifact,
        oracleReviewSkipped,
        routedProvider: routedTarget.provider,
        routedModelId: routedTarget.modelId,
        routedReasoningEffort: routedTarget.reasoningEffort,
        secretaryBrain: effectiveSecretaryBrain,
      };
    } catch (error) {
      if (
        shouldCleanupWorktree &&
        worktreeCreated &&
        !worktreeCleaned &&
        targetRepoPathForCleanup !== undefined &&
        worktreePathForCleanup !== undefined
      ) {
        try {
          await removeWorktree(targetRepoPathForCleanup, worktreePathForCleanup);
        } catch {
          // Preserve original pipeline failure.
        }
      }
      throw error;
    } finally {
      if (reservedBranchKeyForCleanup !== undefined) {
        this.activeBranchNames.delete(reservedBranchKeyForCleanup);
      }
      this.inFlightMessageIds.delete(normMsgId);
    }
  }

  /**
   * Renders an XSS-safe, email-client-compatible minimalist HTML morning report containing all 7 required sections.
   */
  renderMorningReportHtml(report: FactoryMorningReport): string {
    return renderMorningReportHtmlDoc(report);
  }

  private collectCleanEmailBody(email: InboundEmailMessage): {
    cleanedEmailText: string;
    chunks: CollectorChunk[];
  } {
    const sourceRef = `email:${email.messageId}`;
    let chunks: CollectorChunk[] = [];

    if (email.rawRfc822 !== undefined && email.rawRfc822.trim().length > 0) {
      chunks = this.collector.collect({
        kind: "email",
        raw: email.rawRfc822,
        sourceRef,
      });
    } else if (email.textBody !== undefined && email.textBody.trim().length > 0) {
      chunks = this.collector.collect({
        kind: "email",
        raw: email.textBody,
        sourceRef,
      });
    } else if (email.htmlBody !== undefined && email.htmlBody.trim().length > 0) {
      chunks = this.collector.collect({
        kind: "html",
        raw: email.htmlBody,
        sourceRef,
      });
    }

    const cleanedEmailText =
      chunks.length > 0
        ? chunks
            .map((chunk) => chunk.text)
            .join("\n\n")
            .trim()
        : (email.subject ?? "").trim();

    return { cleanedEmailText, chunks };
  }

  private resolveTargetConfig(
    email: InboundEmailMessage,
    cleanedEmailText: string,
    runOptions?: FactoryRunOptions,
  ): FactoryRepoTarget {
    if (runOptions?.repoTarget !== undefined) {
      return runOptions.repoTarget;
    }

    const repoDirective =
      extractDirective(cleanedEmailText, "repo") ?? extractDirective(email.subject, "repo");
    if (repoDirective !== undefined && repoDirective in this.repos) {
      return this.repos[repoDirective]!;
    }

    const combinedText = `${email.subject}\n${cleanedEmailText}`.toLowerCase();
    for (const [key, candidate] of Object.entries(this.repos)) {
      if (combinedText.includes(key.toLowerCase())) {
        return candidate;
      }
    }

    if (this.defaultRepoTarget !== undefined) {
      return this.defaultRepoTarget;
    }

    throw new Error(
      `OvernightFactory could not resolve target repository for email "${email.subject}". Provide repoTarget or defaultRepoTarget.`,
    );
  }

  private async resolveUniqueBranchName(
    repoPath: string,
    subject: string,
    timestampMs: number,
    onReserved?: (reservationKey: string) => void,
  ): Promise<string> {
    const resolvedRepo = NodePath.resolve(repoPath);
    const baseBranchName = buildFactoryBranchName(subject, timestampMs);
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate =
        attempt === 0 ? baseBranchName : `${baseBranchName}-${NodeCrypto.randomUUID().slice(0, 6)}`;
      const reservationKey = `${resolvedRepo}::${candidate}`;
      if (this.activeBranchNames.has(reservationKey)) {
        continue;
      }
      // Reserve before awaiting git show-ref to eliminate concurrent TOCTOU branch collisions.
      this.activeBranchNames.add(reservationKey);
      if (!(await doesGitBranchExist(repoPath, candidate))) {
        onReserved?.(reservationKey);
        return candidate;
      }
      this.activeBranchNames.delete(reservationKey);
    }
    const fallback = `${baseBranchName}-${NodeCrypto.randomUUID().slice(0, 8)}`;
    const fallbackKey = `${resolvedRepo}::${fallback}`;
    this.activeBranchNames.add(fallbackKey);
    onReserved?.(fallbackKey);
    return fallback;
  }

  private async runStageA(
    jobId: string,
    email: InboundEmailMessage,
    startedAt: number,
    runOptions?: FactoryRunOptions,
    onBranchReserved?: (reservationKey: string) => void,
  ): Promise<{
    cleanedEmailText: string;
    repoTarget: FactoryRepoTarget;
    repoSlug: string;
    workspaceNamespace: MemoryNamespace;
    memoryHits: MemoryQueryHit[];
    branchName: string;
    worktreePath: string;
    sourceThreadId: string;
    handoff: HandoffExecutionResult;
  }> {
    const { cleanedEmailText } = this.collectCleanEmailBody(email);
    const repoTarget = this.resolveTargetConfig(email, cleanedEmailText, runOptions);
    const repoSlug =
      repoTarget.repoSlug ??
      (NodePath.basename(repoTarget.repoPath)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-") ||
        "default-repo");
    const workspaceNamespace: MemoryNamespace =
      repoTarget.workspaceNamespace ?? `workspace/${repoSlug}`;

    // Query MemoryStore using authoritative `owner_chief` scope across `workspace/<repo>` + `private/chief`.
    const memoryHits: MemoryQueryHit[] = [];
    if (this.memoryStore !== undefined) {
      const namespaces: MemoryNamespace[] = [workspaceNamespace, "private/chief"];
      const primaryQuery = extractSearchKeywords(email.subject, cleanedEmailText, repoSlug);

      const seenIds = new Set<string>();
      const pushHits = (hits: ReadonlyArray<MemoryQueryHit>) => {
        for (const hit of hits) {
          if (!seenIds.has(hit.entry.id)) {
            seenIds.add(hit.entry.id);
            memoryHits.push(hit);
          }
        }
      };

      const primaryRequest = this.identityGuard.bindCallerScope("owner_chief", {
        callerScope: "owner_chief",
        query: primaryQuery,
        namespaces,
        limit: 8,
        mode: "hybrid",
      });
      const primaryRes = await this.memoryStore.query(primaryRequest, "owner_chief");
      pushHits(primaryRes.hits);

      if (memoryHits.length === 0) {
        const fallbackRequest = this.identityGuard.bindCallerScope("owner_chief", {
          callerScope: "owner_chief",
          query: `${repoSlug} architecture convention stack test 规范 架构 技术栈`,
          namespaces,
          limit: 8,
          mode: "hybrid",
        });
        const fallbackRes = await this.memoryStore.query(fallbackRequest, "owner_chief");
        pushHits(fallbackRes.hits);
      }

      memoryHits.sort((a, b) => b.score - a.score);
    }

    const branchName = await this.resolveUniqueBranchName(
      repoTarget.repoPath,
      email.subject,
      email.receivedAt ?? startedAt,
      onBranchReserved,
    );

    this.trackRepoPath(repoTarget.repoPath);
    const worktreeRoot =
      this.worktreeBaseDir ?? (await resolveFactoryWorktreeRootForRepoAsync(repoTarget.repoPath));
    const worktreePath = runOptions?.worktreePath ?? NodePath.join(worktreeRoot, jobId);

    const sourceThreadId = `factory-inbound-${jobId}`;
    const memorySummaryLines =
      memoryHits.length > 0
        ? memoryHits.map(
            (hit) =>
              `[${hit.entry.namespace}/${hit.entry.kind}] ${hit.entry.title}: ${hit.entry.content}`,
          )
        : ["（暂无命中历史仓库记忆，按标准严格工程规范执行）"];

    const transcript: HandoffTranscriptMessage[] = [
      {
        role: "user",
        content: [
          `Goal: ${email.subject.replace(/\[idea\]|#factory/gi, "").trim() || email.subject}`,
          `From: ${email.from}`,
          cleanedEmailText,
        ].join("\n\n"),
      },
      {
        role: "assistant",
        content: [
          `Decision: 创建隔离分支 ${branchName} 于工作树 ${worktreePath}，并在完成后执行验收测试 \`${repoTarget.testCommand}\`。`,
          `仓库技术栈与规范记忆（owner_chief 跨 ${workspaceNamespace} 与 private/chief 检索）：`,
          ...memorySummaryLines,
        ].join("\n"),
      },
    ];

    const handoff = await this.handoffEngine.executeHandoff({
      sourceThreadId,
      targetDialMode: "agent",
      targetWorkspace: worktreePath,
      targetBranch: branchName,
      additionalContext: [
        `目标仓库：${repoTarget.repoPath}`,
        `验收命令：${repoTarget.testCommand}`,
        `分支名称：${branchName}`,
      ].join("\n"),
      transcript,
    });

    return {
      cleanedEmailText,
      repoTarget,
      repoSlug,
      workspaceNamespace,
      memoryHits,
      branchName,
      worktreePath,
      sourceThreadId,
      handoff,
    };
  }

  private async runStageB(
    jobId: string,
    email: InboundEmailMessage,
    stageA: {
      cleanedEmailText: string;
      repoTarget: FactoryRepoTarget;
      memoryHits: MemoryQueryHit[];
      branchName: string;
      worktreePath: string;
      handoff: HandoffExecutionResult;
    },
    runOptions: FactoryRunOptions | undefined,
    onWorktreeCreated: () => void,
    routedMeta?: { provider: string; modelId: string },
  ): Promise<{
    baseBranch: string;
    baseCommitSha: string;
    commitSha: string;
    diff: string;
    changedFiles: FactoryChangedFileStat[];
    testOutput: string;
    testPassed: boolean;
    attemptsUsed: number;
    codingSummary?: string;
    tokenStats?: Partial<MorningReportTokenStats>;
  }> {
    const codingExecutor = runOptions?.codingExecutor ?? this.codingExecutor;
    if (codingExecutor === undefined) {
      throw new Error(
        "OvernightFactory Stage B requires a CodingAgentExecutor (pass codingExecutor in options or runEmailPipeline).",
      );
    }

    if (runOptions?.signal?.aborted) {
      throw new OvernightTaskCancelledError();
    }

    const repoPath = stageA.repoTarget.repoPath;
    const { baseBranch, baseCommitSha } = await prepareIsolatedFactoryWorktree({
      repoPath,
      branchName: stageA.branchName,
      worktreePath: stageA.worktreePath,
      onWorktreeCreated,
    });

    runOptions?.onProgress?.({
      stage: "preparing_worktree",
      level: "info",
      message: `已创建隔离分支 ${stageA.branchName}（基于 ${baseBranch}@${baseCommitSha.slice(0, 7)}）`,
      branchName: stageA.branchName,
      worktreePath: stageA.worktreePath,
    });

    const policy = this.sandbox.createPolicy({
      worktreePath: stageA.worktreePath,
      writableTempDirs: runOptions?.writableTempDirs ?? this.writableTempDirs,
      egressEnabled: runOptions?.egressEnabled ?? this.egressEnabled,
      allowedDomains: runOptions?.allowedDomains ?? this.allowedDomains,
    });
    const isolationSpec = this.sandbox.buildIsolationSpec(policy, NodeProcess.execPath, []);

    const sessionId = `factory-sess-${jobId}`;
    const threadId = stageA.handoff.newThreadId;
    const testTimeoutMs = runOptions?.testTimeoutMs ?? this.testTimeoutMs;
    const maxAttempts = Math.max(1, runOptions?.maxSelfHealAttempts ?? this.maxSelfHealAttempts);

    await this.hookBus.emit({
      event: "SessionStart",
      sessionId,
      threadId,
      permissionMode: "auto",
      toolName: "overnight_factory_stage_b",
      toolInput: {
        worktreePath: stageA.worktreePath,
        branchName: stageA.branchName,
      },
      timestamp: this.now(),
    });

    const tools = createWorktreeSandboxTools({
      worktreePath: stageA.worktreePath,
      sessionId,
      threadId,
      sandbox: this.sandbox,
      policy,
      isolationSpec,
      hookBus: this.hookBus,
      testTimeoutMs,
      ...(runOptions?.signal ? { signal: runOptions.signal } : {}),
      now: this.now,
    });

    let lastTestFailure: string | undefined;
    let testOutput = "";
    let testPassed = false;
    let attemptsUsed = 0;
    let codingResult: CodingAgentExecutionResult | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (runOptions?.signal?.aborted) {
        throw new OvernightTaskCancelledError();
      }
      attemptsUsed = attempt;
      runOptions?.onProgress?.({
        stage: "running_agent",
        level: "info",
        message: `正在执行编码代理（第 ${attempt}/${maxAttempts} 轮）...`,
        branchName: stageA.branchName,
        worktreePath: stageA.worktreePath,
      });
      const execRes = await codingExecutor({
        jobId,
        threadId,
        attempt,
        maxAttempts,
        worktreePath: stageA.worktreePath,
        branchName: stageA.branchName,
        handoff: stageA.handoff,
        memoryHits: stageA.memoryHits,
        email,
        cleanedEmailText: stageA.cleanedEmailText,
        testCommand: stageA.repoTarget.testCommand,
        ...(lastTestFailure !== undefined ? { lastTestFailure } : {}),
        ...(routedMeta?.provider ? { routedProvider: routedMeta.provider } : {}),
        ...(runOptions?.agentTimeoutMs !== undefined
          ? { timeoutMs: runOptions.agentTimeoutMs }
          : {}),
        ...(routedMeta?.modelId ? { routedModelId: routedMeta.modelId } : {}),
        ...(runOptions?.signal ? { signal: runOptions.signal } : {}),
        onLog: (message, level = "info") => {
          runOptions?.onProgress?.({
            stage: "running_agent",
            level,
            message,
            branchName: stageA.branchName,
            worktreePath: stageA.worktreePath,
          });
        },
        sandbox: this.sandbox,
        sandboxPolicy: policy,
        isolationSpec,
        hookBus: this.hookBus,
        tools,
      });
      if (execRes !== undefined) {
        codingResult = execRes;
      }

      if (runOptions?.signal?.aborted) {
        throw new OvernightTaskCancelledError();
      }
      runOptions?.onProgress?.({
        stage: "verifying",
        level: "info",
        message: `正在运行验收测试：${stageA.repoTarget.testCommand}`,
        branchName: stageA.branchName,
      });
      const testRun = await tools.runCommand(stageA.repoTarget.testCommand);
      testOutput = testRun.combinedOutput;
      testPassed = testRun.exitCode === 0;
      if (testPassed) {
        runOptions?.onProgress?.({
          stage: "verifying",
          level: "info",
          message: "验收测试通过。",
          branchName: stageA.branchName,
        });
        break;
      }
      runOptions?.onProgress?.({
        stage: "verifying",
        level: "warn",
        message: `第 ${attempt} 轮验收测试未通过（退出码 ${testRun.exitCode}）${attempt < maxAttempts ? "，准备进入自愈重试" : ""}`,
        branchName: stageA.branchName,
      });
      lastTestFailure = testOutput;
    }

    if (!testPassed) {
      throw new Error(
        `OvernightFactory Stage B tests failed after ${attemptsUsed} attempt(s) for command "${stageA.repoTarget.testCommand}":\n${testOutput}`,
      );
    }

    // Stage ONLY concrete changed/untracked files inside worktree (never `git add .` / `-A`).
    const filesToStage = await collectGitChangedPaths(stageA.worktreePath);
    if (filesToStage.length === 0) {
      if (runOptions?.allowNoFileChanges === true) {
        return {
          baseBranch,
          baseCommitSha,
          commitSha: baseCommitSha,
          diff: "",
          changedFiles: [],
          testOutput,
          testPassed,
          attemptsUsed,
          ...(codingResult?.summary !== undefined ? { codingSummary: codingResult.summary } : {}),
          ...(codingResult?.tokenStats !== undefined
            ? { tokenStats: codingResult.tokenStats }
            : {}),
        };
      }
      throw new Error(
        `OvernightFactory Stage B produced no file changes in worktree "${stageA.worktreePath}".`,
      );
    }

    await runGit(stageA.worktreePath, ["add", "--", ...filesToStage]);

    const commitMessage = `feat(factory): ${stageA.handoff.summary.goal.slice(0, 72).replace(/\r?\n/g, " ")}`;
    const commitArgs = await buildGitCommitArgs(stageA.worktreePath, commitMessage);
    await runGit(stageA.worktreePath, commitArgs);

    const [rawCommitSha, diff, changedFiles] = await Promise.all([
      runGit(stageA.worktreePath, ["rev-parse", "HEAD"]),
      runGit(stageA.worktreePath, ["diff", "HEAD~1"]),
      collectDiffStats(stageA.worktreePath),
    ]);
    const commitSha = rawCommitSha.trim();

    return {
      baseBranch,
      baseCommitSha,
      commitSha,
      diff,
      changedFiles,
      testOutput,
      testPassed,
      attemptsUsed,
      ...(codingResult?.summary !== undefined ? { codingSummary: codingResult.summary } : {}),
      ...(codingResult?.tokenStats !== undefined ? { tokenStats: codingResult.tokenStats } : {}),
    };
  }

  private async runStageC(
    jobId: string,
    stageA: {
      branchName: string;
      worktreePath: string;
      repoTarget: FactoryRepoTarget;
      handoff: HandoffExecutionResult;
    },
    stageB: {
      diff: string;
      changedFiles: FactoryChangedFileStat[];
      testOutput: string;
      testPassed: boolean;
    },
    runOptions?: FactoryRunOptions,
  ): Promise<{
    reviewThreadId: string;
    reviewComments: string[];
    reviewTokenStats?: Partial<MorningReportTokenStats>;
  }> {
    const reviewHandoff = await this.handoffEngine.executeHandoff({
      sourceThreadId: stageA.handoff.newThreadId,
      targetDialMode: "review",
      targetWorkspace: stageA.worktreePath,
      targetBranch: stageA.branchName,
      additionalContext: `只读审阅分支 ${stageA.branchName} 的 git diff 与单测结果。`,
      transcript: [
        {
          role: "assistant",
          content: `Goal: 对分支 ${stageA.branchName} 执行独立只读 Review。\n变更文件：${stageB.changedFiles.map((f) => f.path).join(", ")}`,
          touchedFiles: stageB.changedFiles.map((f) => f.path),
        },
      ],
    });

    const reviewThreadId = reviewHandoff.newThreadId;
    this.handoffEngine.setDialMode(reviewThreadId, "review");

    // Enforce read-only invariant in Review dial mode.
    if (
      isToolAllowedInDialMode("review", "write_file") ||
      this.handoffEngine.isToolAllowedForThread(reviewThreadId, "write_file")
    ) {
      throw new Error(
        `Dial mode invariant violated: write_file must be denied in review mode for thread "${reviewThreadId}".`,
      );
    }

    const assertReadOnlyTool = (toolName: string): void => {
      this.handoffEngine.assertToolAllowedForThread(reviewThreadId, toolName);
    };

    assertReadOnlyTool("git_diff");
    assertReadOnlyTool("read_file");

    const heuristicFindings = analyzeDiffStaticRisks(
      stageB.diff,
      stageB.changedFiles,
      stageB.testPassed,
    );

    const oracleReviewer = runOptions?.oracleReviewer ?? this.oracleReviewer;
    let customComments: string[] = [];
    let reviewTokenStats: Partial<MorningReportTokenStats> | undefined;

    if (oracleReviewer !== undefined) {
      const reviewResult = await oracleReviewer({
        jobId,
        reviewThreadId,
        codingThreadId: stageA.handoff.newThreadId,
        branchName: stageA.branchName,
        worktreePath: stageA.worktreePath,
        diff: stageB.diff,
        changedFiles: stageB.changedFiles,
        testCommand: stageA.repoTarget.testCommand,
        testOutput: stageB.testOutput,
        testPassed: stageB.testPassed,
        handoff: reviewHandoff,
        heuristicFindings,
        assertReadOnlyTool,
      });

      if (Array.isArray(reviewResult)) {
        customComments = reviewResult;
      } else {
        customComments = reviewResult.comments;
        reviewTokenStats = reviewResult.tokenStats;
      }
    }

    const mergedComments: string[] = [];
    const seen = new Set<string>();
    const appendComment = (item: string) => {
      const cleaned = item.trim();
      if (cleaned.length === 0) {
        return;
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        mergedComments.push(cleaned);
      }
    };

    for (const c of customComments) {
      appendComment(c);
    }
    for (const h of heuristicFindings) {
      if (customComments.length > 0 && h.startsWith("[Review OK]")) {
        continue;
      }
      appendComment(h);
    }

    return {
      reviewThreadId,
      reviewComments: mergedComments,
      ...(reviewTokenStats !== undefined ? { reviewTokenStats } : {}),
    };
  }

  private async runStageD(
    jobId: string,
    startedAt: number,
    email: InboundEmailMessage,
    stageA: {
      repoSlug: string;
      repoTarget: FactoryRepoTarget;
      branchName: string;
      handoff: HandoffExecutionResult;
    },
    stageB: {
      commitSha: string;
      diff: string;
      changedFiles: FactoryChangedFileStat[];
      testOutput: string;
      testPassed: boolean;
      codingSummary?: string;
      tokenStats?: Partial<MorningReportTokenStats>;
    },
    stageC: {
      reviewThreadId: string;
      reviewComments: string[];
      reviewTokenStats?: Partial<MorningReportTokenStats>;
    },
    runOptions?: FactoryRunOptions,
    backdoorMeta?: {
      artifact?: DispatchTaskArtifact;
      oracleReviewSkipped?: boolean;
    },
  ): Promise<{
    stopHookResult: HookDispatchResult;
    tokenStats: MorningReportTokenStats;
    report: FactoryMorningReport;
    reportHtml: string;
    mailReceipt?: OutboundMailReceipt;
    notification?: FactoryPluginNotification;
  }> {
    const completedAt = this.now();
    const deepLink = buildReviewDeepLink(stageC.reviewThreadId);
    const summary = extractSummarySentence(
      stageB.codingSummary,
      stageA.handoff,
      stageB.changedFiles,
      stageB.testPassed,
    );

    const tokenStats = mergeTokenStats(stageB.tokenStats, stageC.reviewTokenStats);

    const stopHookResult = await this.hookBus.emit({
      event: "Stop",
      sessionId: `factory-sess-${jobId}`,
      threadId: stageC.reviewThreadId,
      permissionMode: "auto",
      toolName: "overnight_factory_report",
      toolInput: {
        jobId,
        branchName: stageA.branchName,
        commitSha: stageB.commitSha,
        changedFilesCount: stageB.changedFiles.length,
        testPassed: stageB.testPassed,
      },
      toolOutput: {
        summary,
        deepLink,
        tokenStats,
      },
      timestamp: completedAt,
    });

    if (stopHookResult.decision === "block") {
      throw new Error(
        stopHookResult.feedback ??
          `Stop hook blocked OvernightFactory report delivery for job "${jobId}".`,
      );
    }

    const report: FactoryMorningReport = {
      jobId,
      threadId: stageC.reviewThreadId,
      branchName: stageA.branchName,
      summary,
      changedFilesCount: stageB.changedFiles.length,
      reviewComments: stageC.reviewComments,
      deepLink,
      emailSubject: email.subject,
      repoName: stageA.repoSlug,
      commitSha: stageB.commitSha,
      changedFiles: stageB.changedFiles,
      diff: stageB.diff,
      testCommand: stageA.repoTarget.testCommand,
      testOutput: stageB.testOutput,
      testPassed: stageB.testPassed,
      tokenStats,
      ...(backdoorMeta?.artifact !== undefined ? { artifact: backdoorMeta.artifact } : {}),
      ...(backdoorMeta?.oracleReviewSkipped !== undefined
        ? { oracleReviewSkipped: backdoorMeta.oracleReviewSkipped }
        : {}),
      completedAt,
      durationMs: Math.max(0, completedAt - startedAt),
    };

    const reportHtml = renderMorningReportHtmlDoc(report);

    const mailer = runOptions?.outboundMailer ?? this.outboundMailer;
    let mailReceipt: OutboundMailReceipt | undefined;
    if (mailer !== undefined) {
      const recipient = runOptions?.reportRecipient ?? extractEmailAddressOnly(email.from);
      if (recipient.length > 0) {
        mailReceipt = await mailer.send({
          to: [recipient],
          subject: `[${BRAND.appName} 夜间工场早报] ${email.subject}`,
          html: reportHtml,
          text: renderMorningReportPlainText({
            report,
            commitSha: stageB.commitSha,
            tokenStats,
            deepLink,
          }),
          inReplyTo: email.messageId,
          references: [email.messageId],
          threadId: report.threadId,
        });
      }
    }

    const notifyPlugins = runOptions?.onNotifyPlugins ?? this.onNotifyPlugins;
    let notification: FactoryPluginNotification | undefined;
    if (notifyPlugins !== undefined) {
      notification = buildFactoryPluginNotification({
        jobId,
        repoSlug: stageA.repoSlug,
        report,
        testPassed: stageB.testPassed,
        tokenStats,
        deepLink,
        completedAt,
      });
      await notifyPlugins(notification);
    }

    return {
      stopHookResult,
      tokenStats,
      report,
      reportHtml,
      ...(mailReceipt !== undefined ? { mailReceipt } : {}),
      ...(notification !== undefined ? { notification } : {}),
    };
  }
}
