import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import {
  BRAND,
  CANONICAL_PROVIDER_DISPLAY_NAMES,
  isAntigravityProvider,
  isAntigravityThirdPartyModel,
  type CallerScope,
  type DispatchCallerKind,
} from "@prismux/protocol";
import type { ChiefSessionManager } from "../../chief/ChiefSessionManager.js";
import type { ChiefThreadManager } from "../../chief/ChiefThreadManager.js";
import {
  AntigravityGuardDeniedError,
  type AntigravityPolicyGuard,
} from "../../security/AntigravityPolicyGuard.js";
import type {
  OvernightCircuitBreaker,
  OvernightCircuitBreakerSnapshot,
} from "../../workflows/OvernightCircuitBreaker.js";
import {
  OvernightTaskCancelledError,
  buildReviewDeepLink,
  escapeHtml,
  type InboundEmailMessage,
  type MailInboundAdapter,
  type OutboundMailer,
  type OvernightExecutionStage,
  type OvernightFactory,
} from "../../workflows/OvernightFactory.js";
import { BusinessRouteError, isPlainRecord } from "../business/errors.js";
import { resolveEffectiveMailInput } from "./agentMailActions.js";
import { createMailerForConfig, type MailChannelAdapterDeps } from "./mailChannelAdapters.js";
import { pathExistsAsync, type OvernightPersistenceStore } from "./overnightStorage.js";
import { assertOwnerChief, extractEmailAddress } from "./presetsAndConfig.js";
import {
  MAX_LOGS_PER_RUN,
  MAX_PERSISTED_RUNS,
  type OvernightFactoryPersistedConfig,
  type OvernightRunRecord,
  type OvernightTaskDefinition,
  type ResolvedOvernightSecrets,
} from "./types.js";

export interface OvernightTaskAndRunExecutorDeps {
  readonly persistence: OvernightPersistenceStore;
  readonly overnightFactory: OvernightFactory;
  readonly circuitBreaker: OvernightCircuitBreaker;
  readonly policyGuard: AntigravityPolicyGuard | undefined;
  readonly chiefManager: ChiefThreadManager | undefined;
  readonly chiefSessionManager: ChiefSessionManager | undefined;
  readonly mailAdapterDeps: MailChannelAdapterDeps;
  readonly getPollStatus: () => { lastPollAt: number | null; lastPollError: string | null };
  readonly now: () => number;
}

export class OvernightTaskAndRunExecutor {
  private readonly deps: OvernightTaskAndRunExecutorDeps;
  private readonly activeRunControllers = new Map<string, AbortController>();
  private readonly activeRunPromises = new Map<string, Promise<OvernightRunRecord>>();

  constructor(deps: OvernightTaskAndRunExecutorDeps) {
    this.deps = deps;
  }

  getActiveRunsCount(): number {
    return this.activeRunControllers.size;
  }

  abortAllActiveRuns(): void {
    for (const controller of this.activeRunControllers.values()) {
      try {
        controller.abort();
      } catch {
        // ignore abort errors during shutdown
      }
    }
    this.activeRunControllers.clear();
  }

  resolveEffectiveAgentProvider(requestedProvider?: string): string {
    const raw = (
      requestedProvider ??
      this.deps.persistence.config.strategy.agentProvider ??
      "codex"
    ).trim();
    if (!raw || raw.toLowerCase() === "chief") {
      try {
        const slot = this.deps.chiefManager?.getSlot();
        if (slot?.activeProvider) {
          return slot.activeProvider;
        }
      } catch {
        // fallback below
      }
      return "codex";
    }
    return raw;
  }

  async requiresStrictPersonalSenderWhitelistAsync(
    provider: string,
    model?: string,
  ): Promise<boolean> {
    if (isAntigravityProvider(provider)) return true;
    if (!this.deps.policyGuard) return false;
    const decision = await this.deps.policyGuard.evaluateDispatchAsync({
      callerKind: "secretary_gmail",
      targetProvider: provider,
      ...(model ? { targetModelId: model } : {}),
      ownerVerified: false,
    });
    return !decision.allowed;
  }

  requiresStrictPersonalSenderWhitelist(provider: string, model?: string): boolean {
    if (isAntigravityProvider(provider)) return true;
    if (!this.deps.policyGuard) return false;
    const decision = this.deps.policyGuard.evaluateDispatch({
      callerKind: "secretary_gmail",
      targetProvider: provider,
      ...(model ? { targetModelId: model } : {}),
      ownerVerified: false,
    });
    return !decision.allowed;
  }

  assertOvernightProviderAndModelAllowed(provider: string, model?: string): void {
    if (!isAntigravityProvider(provider)) {
      return;
    }
    if (isAntigravityThirdPartyModel(model)) {
      const waiver = this.deps.policyGuard?.getWaiver();
      if (!(waiver?.signed && waiver.allowAntigravityAsControlledAgent)) {
        throw new BusinessRouteError(
          403,
          "AGY_THIRD_PARTY_MODEL_LOCKED",
          `个人版 ${CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity}（AGY）内置第三方模型（${model}）按 2026-12-01 条款限合作编辑器调用，默认不开放。请改用 Gemini 系列模型（免签直通），或在「设置 → 智能体配置 → 个人订阅风险免责」签署并开启高风险解锁。`,
        );
      }
    }
  }

  resolveDefaultReportRecipient(config: OvernightFactoryPersistedConfig): string {
    if (config.emailProvider === "agent_mail") {
      return (
        config.agentMailAddress ||
        this.deps.mailAdapterDeps.agentMail.getCachedProbe()?.authorizedEmail ||
        config.strategy.allowedSenders[0] ||
        ""
      );
    }
    if (config.mode === "gmail-oauth2") {
      return config.gmail.boundEmail || config.strategy.allowedSenders[0] || "";
    }
    return config.imapSmtp.email || config.strategy.allowedSenders[0] || "";
  }

  syncRunTraceSessionSafe(record: OvernightRunRecord): void {
    if (!this.deps.chiefSessionManager) return;
    try {
      const routedToChiefMain = record.jobId.startsWith("chief-mail-");
      const isActive = record.status === "queued" || record.status === "running";
      const logLines = (record.logs ?? [])
        .slice(-12)
        .map((entry) => `[${entry.stage}] ${entry.message}`)
        .join("\n");
      const summaryText =
        record.oracleSummary ||
        record.errorMessage ||
        (record.branchName
          ? `分支 ${record.branchName} · 状态 ${record.status}`
          : `状态：${record.status}`);
      const turns: Array<{
        role: "user" | "assistant" | "system";
        content: string;
        timestamp?: number;
      }> = [
        {
          role: "user",
          content: record.prompt?.trim() || record.subject,
          timestamp: record.createdAt,
        },
        {
          role: "assistant",
          content: [
            routedToChiefMain
              ? `邮件队列投递状态（已汇入主秘书主对话）：${record.status}`
              : `夜间工场运行状态：${record.status}${record.branchName ? `（分支：${record.branchName}）` : ""}`,
            record.oracleSummary
              ? `${routedToChiefMain ? "受理摘要" : "评审摘要"}：${record.oracleSummary}`
              : "",
            record.errorMessage ? `错误详情：${record.errorMessage}` : "",
            record.reviewComments.length > 0
              ? `评审意见：\n- ${record.reviewComments.join("\n- ")}`
              : "",
            logLines ? `近期阶段日志：\n${logLines}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          timestamp: record.completedAt || this.deps.now(),
        },
      ];
      this.deps.chiefSessionManager.upsertTraceSession({
        scopeKey: routedToChiefMain ? `chief-mail:${record.id}` : `overnight:${record.id}`,
        callerScope: "owner_chief",
        source: routedToChiefMain ? "email" : "overnight_factory",
        routingMode: routedToChiefMain ? "chief_main_thread" : "isolated_session",
        title: routedToChiefMain
          ? `邮件队列 · ${record.subject || record.id}`
          : `夜间工场 · ${record.subject || record.id}`,
        summary: summaryText,
        provider: record.provider || this.deps.persistence.config.strategy.agentProvider || "codex",
        ...(record.model ? { model: record.model } : {}),
        externalRefId: record.id,
        workspacePath:
          record.workspaceDir ?? this.deps.persistence.config.strategy.targetWorkspaceDir ?? null,
        status: isActive ? "active" : "archived",
        archiveReason: isActive ? null : "completed",
        turns,
      });
    } catch {
      // Non-fatal session trace sync
    }
  }

  appendRun(record: OvernightRunRecord): void {
    const runs = this.deps.persistence.runs;
    runs.unshift(record);
    if (runs.length > MAX_PERSISTED_RUNS) {
      runs.length = MAX_PERSISTED_RUNS;
    }
    void this.deps.persistence.persistRuns();
    this.syncRunTraceSessionSafe(record);
  }

  appendRunLog(
    record: OvernightRunRecord,
    stage: OvernightExecutionStage,
    message: string,
    level: "info" | "warn" | "error" = "info",
  ): void {
    const logs = record.logs ?? [];
    logs.push({
      timestamp: this.deps.now(),
      level,
      stage,
      message: message.slice(0, 500),
    });
    if (logs.length > MAX_LOGS_PER_RUN) {
      logs.splice(0, logs.length - MAX_LOGS_PER_RUN);
    }
    record.logs = logs;
    record.stage = stage;
    this.deps.persistence.schedulePersistRuns();
    this.syncRunTraceSessionSafe(record);
  }

  async executeJobIntoRunRecord(input: {
    record: OvernightRunRecord;
    email: InboundEmailMessage;
    workspaceDir: string;
    provider: string;
    model: string;
    verifyCommand: string;
    sendEmailReport: boolean;
    reportRecipient: string;
    allowNoFileChanges: boolean;
    config: OvernightFactoryPersistedConfig;
    secrets: ResolvedOvernightSecrets;
    controller: AbortController;
  }): Promise<OvernightRunRecord> {
    const {
      record,
      email,
      workspaceDir,
      provider,
      model,
      verifyCommand,
      config,
      secrets,
      controller,
    } = input;
    record.status = "running";
    record.stage = "preparing_worktree";
    record.startedAt = this.deps.now();
    this.appendRunLog(
      record,
      "preparing_worktree",
      `开始执行任务「${record.subject}」（工作区：${workspaceDir}，代理：${provider}${model ? ` / ${model}` : ""}）`,
    );

    if (!workspaceDir || !(await pathExistsAsync(workspaceDir))) {
      record.status = "failed";
      record.stage = "failed";
      record.completedAt = this.deps.now();
      record.oracleSummary = "目标工作区目录未配置或路径不存在，已中止本次任务。";
      record.errorMessage = "请先设置有效的本地 Git 目标工作区目录。";
      this.appendRunLog(record, "failed", record.errorMessage, "error");
      await this.deps.persistence.persistRuns();
      return record;
    }

    let outboundMailer: OutboundMailer | undefined;
    if (input.sendEmailReport) {
      try {
        outboundMailer = await createMailerForConfig(this.deps.mailAdapterDeps, config, secrets);
      } catch (mailErr) {
        const reason = mailErr instanceof Error ? mailErr.message : String(mailErr);
        this.appendRunLog(
          record,
          "preparing_worktree",
          `邮箱发信通道暂不可用（任务将继续执行，完成后跳过邮件回执）：${reason}`,
          "warn",
        );
        outboundMailer = undefined;
      }
    }

    const effectiveTestCommand =
      verifyCommand.trim().length > 0
        ? verifyCommand.trim()
        : `"${NodeProcess.execPath}" -e "process.exit(0)"`;

    this.deps.circuitBreaker.recordRunStarted(this.deps.now());
    try {
      const callerKind: DispatchCallerKind = "overnight_factory";
      const result = await this.deps.overnightFactory.runEmailPipeline(email, {
        repoTarget: {
          repoPath: workspaceDir,
          repoSlug: NodePath.basename(workspaceDir),
          testCommand: effectiveTestCommand,
        },
        callerKind,
        agentProvider: provider,
        ...(model ? { agentModel: model } : {}),
        ...(config.strategy.secretaryBrain
          ? { secretaryBrain: config.strategy.secretaryBrain }
          : {}),
        maxSelfHealAttempts: this.deps.circuitBreaker.getMaxRetries(),
        agentTimeoutMs: this.deps.circuitBreaker.getTaskTimeoutMs(),
        ownerVerified: true,
        enableOracleReview: config.strategy.oracleReviewEnabled,
        outboundMailer,
        ...(input.reportRecipient ? { reportRecipient: input.reportRecipient } : {}),
        ignoreTriggerCheck: true,
        allowNoFileChanges: input.allowNoFileChanges,
        signal: controller.signal,
        onProgress: (evt) => {
          if (evt.branchName && !record.branchName) {
            record.branchName = evt.branchName;
          }
          this.appendRunLog(record, evt.stage, evt.message, evt.level ?? "info");
        },
      });

      if (controller.signal.aborted) {
        record.status = "cancelled";
        record.stage = "cancelled";
        record.completedAt = this.deps.now();
        this.deps.circuitBreaker.recordRunFinished({
          succeeded: false,
          cancelled: true,
          nowMs: record.completedAt,
        });
        await this.deps.persistence.persistRuns();
        return record;
      }

      const completedAt = this.deps.now();
      this.deps.circuitBreaker.recordRunFinished({ succeeded: true, nowMs: completedAt });
      record.jobId = result.jobId;
      record.threadId = result.threadId;
      record.status =
        result.status === "completed"
          ? "completed"
          : result.status === "awaiting_human_confirmation"
            ? "awaiting_human_confirmation"
            : "skipped";
      record.stage = record.status === "completed" ? "completed" : "reporting";
      record.branchName = result.branchName ?? record.branchName;
      record.commitSha = result.commitSha ?? null;
      record.changedFilesCount = result.changedFiles.length;
      record.changedFiles = result.changedFiles;
      record.diffSummary = result.diff ? result.diff.slice(0, 4000) : null;
      record.testPassed = result.testPassed ?? null;
      record.oracleSummary =
        result.report?.summary ??
        result.artifact?.plainLanguageSummary ??
        result.reviewComments[0] ??
        (config.strategy.localWorktreeOnlyNoPush
          ? "已完成隔离 Worktree 分支提交（仅本地分支，未自动 push）。"
          : "任务已完成。");
      record.reviewComments = result.reviewComments;
      record.deepLink =
        result.deepLink ?? (result.threadId ? buildReviewDeepLink(result.threadId) : null);
      record.reportSent = Boolean(result.mailReceipt);
      record.reportRecipient = result.mailReceipt ? input.reportRecipient || record.sender : null;
      record.completedAt = completedAt;
      record.errorMessage = null;
      await this.deps.persistence.persistRuns();
      return record;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled = err instanceof OvernightTaskCancelledError || controller.signal.aborted;
      const isPolicyBlocked = err instanceof AntigravityGuardDeniedError;
      record.status = isCancelled ? "cancelled" : isPolicyBlocked ? "blocked_policy" : "failed";
      record.stage = isCancelled ? "cancelled" : "failed";
      record.testPassed = isPolicyBlocked || isCancelled ? null : false;
      record.oracleSummary = isCancelled
        ? "任务已手动取消并清理临时工作树。"
        : isPolicyBlocked
          ? `安全策略拦截：${msg}`
          : `执行失败：${msg}`;
      record.completedAt = this.deps.now();
      record.errorMessage = msg;
      this.deps.circuitBreaker.recordRunFinished({
        succeeded: false,
        cancelled: isCancelled || isPolicyBlocked,
        nowMs: record.completedAt,
      });
      this.appendRunLog(record, record.stage, record.oracleSummary, isCancelled ? "warn" : "error");

      if (
        !isCancelled &&
        !isPolicyBlocked &&
        input.sendEmailReport &&
        outboundMailer &&
        input.reportRecipient &&
        input.reportRecipient.includes("@")
      ) {
        try {
          const failureHtml = [
            "<!doctype html>",
            '<html lang="zh-CN"><body style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;padding:20px;background:#0f172a;color:#f8fafc;">',
            '<div style="max-width:640px;margin:0 auto;background:#1e293b;border-radius:12px;padding:20px;border:1px solid rgba(248,113,113,0.4);">',
            `<h2 style="margin:0 0 8px 0;color:#fca5a5;">${escapeHtml(BRAND.appName)} 夜间全自动工场任务失败通知</h2>`,
            `<p style="margin:0 0 12px 0;color:#e2e8f0;">任务：<strong>${escapeHtml(record.subject)}</strong></p>`,
            `<p style="margin:0 0 12px 0;color:#cbd5e1;">工作区：<code>${escapeHtml(workspaceDir)}</code> · 代理：<code>${escapeHtml(provider)}</code></p>`,
            `<pre style="white-space:pre-wrap;word-break:break-word;background:#0f172a;padding:12px;border-radius:8px;color:#fecaca;">${escapeHtml(msg)}</pre>`,
            "</div></body></html>",
          ].join("\n");
          await outboundMailer.send({
            to: [input.reportRecipient],
            subject: `[${BRAND.appName} Overnight] 任务执行失败：${record.subject}`,
            html: failureHtml,
            text: `${BRAND.appName} 夜间全自动工场任务失败\n任务：${record.subject}\n工作区：${workspaceDir}\n错误：${msg}`,
          });
          record.reportSent = true;
          record.reportRecipient = input.reportRecipient;
          this.appendRunLog(
            record,
            "failed",
            `已向 ${input.reportRecipient} 发送失败通知邮件。`,
            "info",
          );
        } catch (mailErr) {
          const mailReason = mailErr instanceof Error ? mailErr.message : String(mailErr);
          this.appendRunLog(record, "failed", `失败通知邮件发送未成功：${mailReason}`, "warn");
        }
      }

      await this.deps.persistence.persistRuns();
      return record;
    }
  }

  enqueueInboundEmailJobAsync(
    email: InboundEmailMessage,
    config: OvernightFactoryPersistedConfig,
    secrets: ResolvedOvernightSecrets,
    adapter: MailInboundAdapter,
  ): OvernightRunRecord {
    const startedAt = this.deps.now();
    const sender = extractEmailAddress(email.from) || email.from;
    const workspaceDir = config.strategy.targetWorkspaceDir.trim();
    const resolvedProvider = this.resolveEffectiveAgentProvider(config.strategy.agentProvider);
    const runId = `run-${startedAt}-${NodeCrypto.randomUUID().slice(0, 6)}`;
    const record: OvernightRunRecord = {
      id: runId,
      jobId: `fac-${startedAt}-${NodeCrypto.randomUUID().slice(0, 6)}`,
      messageId: email.messageId,
      threadId: "",
      subject: email.subject || "(无主题)",
      sender,
      status: "queued",
      stage: "queued",
      source: "email",
      taskId: null,
      workspaceDir: workspaceDir || null,
      provider: resolvedProvider,
      model: config.strategy.agentModel || null,
      prompt: email.textBody ?? email.htmlBody ?? email.subject ?? "",
      branchName: null,
      commitSha: null,
      changedFilesCount: 0,
      changedFiles: [],
      diffSummary: null,
      testPassed: null,
      oracleSummary: "已异步入队等待执行。",
      reviewComments: [],
      deepLink: null,
      reportSent: false,
      reportRecipient: sender,
      logs: [],
      createdAt: startedAt,
      startedAt: null,
      completedAt: startedAt,
      errorMessage: null,
    };
    this.appendRun(record);

    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    const promise = this.executeJobIntoRunRecord({
      record,
      email,
      workspaceDir,
      provider: resolvedProvider,
      model: config.strategy.agentModel,
      verifyCommand: "",
      sendEmailReport: true,
      reportRecipient: sender,
      allowNoFileChanges: true,
      config,
      secrets,
      controller,
    })
      .then(async (finished) => {
        if (finished.status === "completed") {
          await adapter.acknowledgeProcessed?.(email.messageId);
        }
        return finished;
      })
      .catch(() => record)
      .finally(() => {
        this.activeRunControllers.delete(runId);
        this.activeRunPromises.delete(runId);
      });
    this.activeRunPromises.set(runId, promise);
    return record;
  }

  async executeInboundEmailJob(
    email: InboundEmailMessage,
    config: OvernightFactoryPersistedConfig,
    secrets: ResolvedOvernightSecrets,
  ): Promise<OvernightRunRecord> {
    const startedAt = this.deps.now();
    const sender = extractEmailAddress(email.from) || email.from;
    const workspaceDir = config.strategy.targetWorkspaceDir.trim();
    const resolvedProvider = this.resolveEffectiveAgentProvider(config.strategy.agentProvider);
    const runId = `run-${startedAt}-${NodeCrypto.randomUUID().slice(0, 6)}`;
    const record: OvernightRunRecord = {
      id: runId,
      jobId: `fac-${startedAt}-${NodeCrypto.randomUUID().slice(0, 6)}`,
      messageId: email.messageId,
      threadId: "",
      subject: email.subject || "(无主题)",
      sender,
      status: "queued",
      stage: "queued",
      source: "email",
      taskId: null,
      workspaceDir: workspaceDir || null,
      provider: resolvedProvider,
      model: config.strategy.agentModel || null,
      prompt: email.textBody ?? email.htmlBody ?? email.subject ?? "",
      branchName: null,
      commitSha: null,
      changedFilesCount: 0,
      changedFiles: [],
      diffSummary: null,
      testPassed: null,
      oracleSummary: "",
      reviewComments: [],
      deepLink: null,
      reportSent: false,
      reportRecipient: sender,
      logs: [],
      createdAt: startedAt,
      startedAt: null,
      completedAt: startedAt,
      errorMessage: null,
    };
    this.appendRun(record);

    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);
    try {
      return await this.executeJobIntoRunRecord({
        record,
        email,
        workspaceDir,
        provider: resolvedProvider,
        model: config.strategy.agentModel,
        verifyCommand: "",
        sendEmailReport: true,
        reportRecipient: sender,
        allowNoFileChanges: true,
        config,
        secrets,
        controller,
      });
    } finally {
      this.activeRunControllers.delete(runId);
    }
  }

  resetCircuitBreaker(trustedCallerScope: CallerScope): {
    ok: true;
    circuitBreaker: OvernightCircuitBreakerSnapshot;
    message: string;
  } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/circuit-breaker/reset");
    const circuitBreaker = this.deps.circuitBreaker.reset(this.deps.now());
    return {
      ok: true,
      circuitBreaker,
      message: "已手动复位夜间工场防死循环熔断器（当日计数与连败暂停已清零）。",
    };
  }

  listTasks(trustedCallerScope: CallerScope): {
    ok: true;
    tasks: OvernightTaskDefinition[];
    total: number;
  } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/tasks");
    return {
      ok: true,
      tasks: structuredClone(this.deps.persistence.tasks),
      total: this.deps.persistence.tasks.length,
    };
  }

  createTask(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): { ok: true; task: OvernightTaskDefinition; deduplicated?: boolean } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/tasks");
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "任务参数必须为 JSON 对象。");
    }
    const prompt = typeof rawBody["prompt"] === "string" ? rawBody["prompt"].trim() : "";
    if (!prompt) {
      throw new BusinessRouteError(400, "TASK_PROMPT_REQUIRED", "请填写夜间任务目标或执行提示词。");
    }
    const sourceMessageId =
      typeof rawBody["sourceMessageId"] === "string" && rawBody["sourceMessageId"].trim().length > 0
        ? rawBody["sourceMessageId"].trim()
        : null;
    if (sourceMessageId) {
      const existingTask = this.deps.persistence.tasks.find(
        (item) => item.sourceMessageId && item.sourceMessageId === sourceMessageId,
      );
      if (existingTask) {
        return { ok: true, task: structuredClone(existingTask), deduplicated: true };
      }
    }
    const config = this.deps.persistence.config;
    const workspaceDir =
      typeof rawBody["workspaceDir"] === "string" && rawBody["workspaceDir"].trim().length > 0
        ? rawBody["workspaceDir"].trim()
        : config.strategy.targetWorkspaceDir.trim();
    const rawProvider =
      typeof rawBody["provider"] === "string" && rawBody["provider"].trim().length > 0
        ? rawBody["provider"].trim()
        : config.strategy.agentProvider;
    const effectiveProvider = this.resolveEffectiveAgentProvider(rawProvider);
    const taskModel =
      typeof rawBody["model"] === "string" ? rawBody["model"].trim() : config.strategy.agentModel;
    this.assertOvernightProviderAndModelAllowed(effectiveProvider, taskModel);

    const title =
      typeof rawBody["title"] === "string" && rawBody["title"].trim().length > 0
        ? rawBody["title"].trim()
        : prompt.split(/\r?\n/)[0]!.slice(0, 60);
    const source: NonNullable<OvernightTaskDefinition["source"]> =
      rawBody["source"] === "chief_email" || rawBody["source"] === "chief_chat"
        ? rawBody["source"]
        : "manual";
    const triggerMode: OvernightTaskDefinition["triggerMode"] =
      rawBody["triggerMode"] === "scheduled" || rawBody["triggerMode"] === "email"
        ? rawBody["triggerMode"]
        : source === "manual"
          ? "manual"
          : "scheduled";
    const scheduleKind: NonNullable<OvernightTaskDefinition["scheduleKind"]> =
      rawBody["scheduleKind"] === "once" || rawBody["scheduleKind"] === "recurring"
        ? rawBody["scheduleKind"]
        : source === "manual" && triggerMode === "scheduled"
          ? "recurring"
          : "once";
    const now = this.deps.now();
    const task: OvernightTaskDefinition = {
      id: `task-${now}-${NodeCrypto.randomUUID().slice(0, 6)}`,
      title,
      prompt,
      workspaceDir,
      provider: rawProvider,
      model:
        typeof rawBody["model"] === "string" ? rawBody["model"].trim() : config.strategy.agentModel,
      verifyCommand:
        typeof rawBody["verifyCommand"] === "string" ? rawBody["verifyCommand"].trim() : "",
      triggerMode,
      scheduleKind,
      source,
      sourceMessageId,
      sendEmailReport: rawBody["sendEmailReport"] !== false,
      reportRecipient:
        typeof rawBody["reportRecipient"] === "string"
          ? rawBody["reportRecipient"].trim()
          : this.resolveDefaultReportRecipient(config),
      allowNoFileChanges: rawBody["allowNoFileChanges"] !== false,
      enabled: rawBody["enabled"] !== false,
      createdAt: now,
      updatedAt: now,
      lastRunId: null,
      lastRunStatus: null,
      lastRunAt: null,
    };
    this.deps.persistence.tasks.unshift(task);
    void this.deps.persistence.persistTasks();
    if (sourceMessageId) {
      const inboxMatch = this.deps.persistence.emailInbox.find(
        (entry) => entry.messageId === sourceMessageId,
      );
      if (inboxMatch) {
        inboxMatch.routedTaskId = task.id;
        void this.deps.persistence.persistEmailInbox();
      }
    }
    return { ok: true, task: structuredClone(task) };
  }

  updateTask(
    taskId: string,
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): { ok: true; task: OvernightTaskDefinition } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/tasks");
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "任务更新参数必须为 JSON 对象。");
    }
    const task = this.deps.persistence.tasks.find((item) => item.id === taskId);
    if (!task) {
      throw new BusinessRouteError(404, "TASK_NOT_FOUND", `未找到夜间任务：${taskId}`);
    }
    if (typeof rawBody["provider"] === "string" && rawBody["provider"].trim().length > 0) {
      const effectiveProvider = this.resolveEffectiveAgentProvider(rawBody["provider"].trim());
      const nextModel = typeof rawBody["model"] === "string" ? rawBody["model"].trim() : task.model;
      this.assertOvernightProviderAndModelAllowed(effectiveProvider, nextModel);
      task.provider = rawBody["provider"].trim();
    } else if (typeof rawBody["model"] === "string") {
      const effectiveProvider = this.resolveEffectiveAgentProvider(task.provider);
      this.assertOvernightProviderAndModelAllowed(effectiveProvider, rawBody["model"].trim());
    }
    if (typeof rawBody["title"] === "string" && rawBody["title"].trim().length > 0) {
      task.title = rawBody["title"].trim();
    }
    if (typeof rawBody["prompt"] === "string" && rawBody["prompt"].trim().length > 0) {
      task.prompt = rawBody["prompt"].trim();
    }
    if (typeof rawBody["workspaceDir"] === "string") {
      task.workspaceDir = rawBody["workspaceDir"].trim();
    }
    if (typeof rawBody["model"] === "string") {
      task.model = rawBody["model"].trim();
    }
    if (typeof rawBody["verifyCommand"] === "string") {
      task.verifyCommand = rawBody["verifyCommand"].trim();
    }
    if (
      rawBody["triggerMode"] === "manual" ||
      rawBody["triggerMode"] === "scheduled" ||
      rawBody["triggerMode"] === "email"
    ) {
      task.triggerMode = rawBody["triggerMode"];
    }
    if (rawBody["scheduleKind"] === "once" || rawBody["scheduleKind"] === "recurring") {
      task.scheduleKind = rawBody["scheduleKind"];
    }
    if (typeof rawBody["sendEmailReport"] === "boolean") {
      task.sendEmailReport = rawBody["sendEmailReport"];
    }
    if (typeof rawBody["reportRecipient"] === "string") {
      task.reportRecipient = rawBody["reportRecipient"].trim();
    }
    if (typeof rawBody["allowNoFileChanges"] === "boolean") {
      task.allowNoFileChanges = rawBody["allowNoFileChanges"];
    }
    if (typeof rawBody["enabled"] === "boolean") {
      task.enabled = rawBody["enabled"];
    }
    task.updatedAt = this.deps.now();
    void this.deps.persistence.persistTasks();
    return { ok: true, task: structuredClone(task) };
  }

  deleteTask(taskId: string, trustedCallerScope: CallerScope): { ok: true; deletedId: string } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/tasks");
    const idx = this.deps.persistence.tasks.findIndex((item) => item.id === taskId);
    if (idx < 0) {
      throw new BusinessRouteError(404, "TASK_NOT_FOUND", `未找到夜间任务：${taskId}`);
    }
    this.deps.persistence.tasks.splice(idx, 1);
    void this.deps.persistence.persistTasks();
    return { ok: true, deletedId: taskId };
  }

  async runTaskById(
    taskId: string,
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<{ ok: true; run: OvernightRunRecord; message: string }> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/tasks");
    const task = this.deps.persistence.tasks.find((item) => item.id === taskId);
    if (!task) {
      throw new BusinessRouteError(404, "TASK_NOT_FOUND", `未找到夜间任务：${taskId}`);
    }
    const body = isPlainRecord(rawBody) ? rawBody : {};
    return this.runManualTask(
      {
        taskId: task.id,
        title: task.title,
        prompt: task.prompt,
        workspaceDir: task.workspaceDir,
        provider: task.provider,
        model: task.model,
        verifyCommand: task.verifyCommand,
        sendEmailReport: task.sendEmailReport,
        reportRecipient: task.reportRecipient,
        allowNoFileChanges: task.allowNoFileChanges,
        wait: body["wait"] === true,
        ...(body["source"] === "scheduled" ? { source: "scheduled" } : {}),
      },
      trustedCallerScope,
    );
  }

  async runManualTask(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<{ ok: true; run: OvernightRunRecord; message: string }> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/run-now");
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "执行参数必须为 JSON 对象。");
    }

    const baseConfig = this.deps.persistence.config;
    const prompt = typeof rawBody["prompt"] === "string" ? rawBody["prompt"].trim() : "";
    if (!prompt) {
      throw new BusinessRouteError(
        400,
        "TASK_PROMPT_REQUIRED",
        "请填写需要夜间工场执行的任务提示词。",
      );
    }
    const workspaceDir =
      typeof rawBody["workspaceDir"] === "string" && rawBody["workspaceDir"].trim().length > 0
        ? rawBody["workspaceDir"].trim()
        : baseConfig.strategy.targetWorkspaceDir.trim();
    if (!workspaceDir) {
      throw new BusinessRouteError(
        400,
        "WORKSPACE_REQUIRED",
        "请先选择或填写有效的本地 Git 目标工作区目录。",
      );
    }

    const requestedProvider =
      typeof rawBody["provider"] === "string" && rawBody["provider"].trim().length > 0
        ? rawBody["provider"].trim()
        : baseConfig.strategy.agentProvider;
    const effectiveProvider = this.resolveEffectiveAgentProvider(requestedProvider);
    const model =
      typeof rawBody["model"] === "string"
        ? rawBody["model"].trim()
        : baseConfig.strategy.agentModel;
    this.assertOvernightProviderAndModelAllowed(effectiveProvider, model);

    const runSourceForBreaker: "manual" | "scheduled" =
      rawBody["source"] === "scheduled" ? "scheduled" : "manual";
    const breakerDecision = this.deps.circuitBreaker.evaluate({
      provider: effectiveProvider,
      source: runSourceForBreaker,
      nowMs: this.deps.now(),
    });
    if (!breakerDecision.allowed) {
      throw new BusinessRouteError(
        429,
        "OVERNIGHT_CIRCUIT_BREAKER_TRIPPED",
        breakerDecision.reason ?? "夜间工场防死循环熔断器已触发，请稍后再试或手动复位。",
      );
    }
    const verifyCommand =
      typeof rawBody["verifyCommand"] === "string" ? rawBody["verifyCommand"].trim() : "";
    const title =
      typeof rawBody["title"] === "string" && rawBody["title"].trim().length > 0
        ? rawBody["title"].trim()
        : prompt.split(/\r?\n/)[0]!.slice(0, 64);
    const taskId =
      typeof rawBody["taskId"] === "string" && rawBody["taskId"].trim().length > 0
        ? rawBody["taskId"].trim()
        : null;
    const sendEmailReport = rawBody["sendEmailReport"] !== false;
    const allowNoFileChanges = rawBody["allowNoFileChanges"] !== false;
    const wait = rawBody["wait"] === true;

    const storedSecrets = await this.deps.mailAdapterDeps.readSecrets();
    const { config, secrets } = resolveEffectiveMailInput(baseConfig, storedSecrets, rawBody);
    const reportRecipient =
      typeof rawBody["reportRecipient"] === "string" && rawBody["reportRecipient"].trim().length > 0
        ? rawBody["reportRecipient"].trim()
        : this.resolveDefaultReportRecipient(config);

    const startedAt = this.deps.now();
    const runId = `run-${startedAt}-${NodeCrypto.randomUUID().slice(0, 6)}`;
    const messageId = `<manual-${runId}@prismux.local>`;
    const sender = reportRecipient || "manual@prismux.local";

    const runSource: OvernightRunRecord["source"] =
      rawBody["source"] === "scheduled" ? "scheduled" : "manual";
    const record: OvernightRunRecord = {
      id: runId,
      jobId: `fac-manual-${NodeCrypto.randomUUID().slice(0, 6)}`,
      messageId,
      threadId: "",
      subject: title,
      sender,
      status: "queued",
      stage: "queued",
      source: runSource,
      taskId,
      workspaceDir,
      provider: effectiveProvider,
      model: model || null,
      prompt,
      verifyCommand: verifyCommand || null,
      branchName: null,
      commitSha: null,
      changedFilesCount: 0,
      changedFiles: [],
      diffSummary: null,
      testPassed: null,
      oracleSummary: "任务已加入夜间工场执行队列...",
      reviewComments: [],
      deepLink: null,
      reportSent: false,
      reportRecipient: sendEmailReport ? reportRecipient || null : null,
      logs: [
        {
          timestamp: startedAt,
          level: "info",
          stage: "queued",
          message: `已创建手动执行任务「${title}」（代理：${effectiveProvider}${model ? ` / ${model}` : ""}）`,
        },
      ],
      createdAt: startedAt,
      startedAt: null,
      completedAt: startedAt,
      errorMessage: null,
    };
    this.appendRun(record);

    const syntheticEmail: InboundEmailMessage = {
      messageId,
      from: sender,
      to: [sender],
      subject: title,
      textBody: prompt,
      receivedAt: startedAt,
    };

    const controller = new AbortController();
    this.activeRunControllers.set(runId, controller);

    const execPromise = this.executeJobIntoRunRecord({
      record,
      email: syntheticEmail,
      workspaceDir,
      provider: effectiveProvider,
      model,
      verifyCommand,
      sendEmailReport,
      reportRecipient,
      allowNoFileChanges,
      config,
      secrets,
      controller,
    }).finally(() => {
      this.activeRunControllers.delete(runId);
      this.activeRunPromises.delete(runId);
      if (taskId) {
        const linkedTask = this.deps.persistence.tasks.find((t) => t.id === taskId);
        if (linkedTask) {
          linkedTask.lastRunId = record.id;
          linkedTask.lastRunStatus = record.status;
          linkedTask.lastRunAt = record.completedAt;
          if (linkedTask.scheduleKind === "once" && record.status === "completed") {
            linkedTask.enabled = false;
          }
          void this.deps.persistence.persistTasks();
        }
      }
    });
    this.activeRunPromises.set(runId, execPromise);

    if (wait) {
      const completed = await execPromise;
      await this.deps.persistence.flushAll();
      return {
        ok: true,
        run: structuredClone(completed),
        message:
          completed.status === "completed"
            ? `任务「${title}」已完成（分支：${completed.branchName ?? "-"}）。`
            : completed.status === "cancelled"
              ? `任务「${title}」已取消。`
              : `任务「${title}」执行结束（${completed.status}）：${completed.errorMessage ?? completed.oracleSummary}`,
      };
    }

    // Background execution: prevent unhandled rejection & return live queued/running record immediately.
    void execPromise.catch(() => undefined);
    return {
      ok: true,
      run: structuredClone(record),
      message: `已启动夜间工场任务「${title}」，正在隔离 Worktree 中执行。`,
    };
  }

  getRunById(
    runId: string,
    trustedCallerScope: CallerScope,
  ): { ok: true; run: OvernightRunRecord } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/runs");
    const run = this.deps.persistence.runs.find((item) => item.id === runId);
    if (!run) {
      throw new BusinessRouteError(404, "RUN_NOT_FOUND", `未找到运行记录：${runId}`);
    }
    return { ok: true, run: structuredClone(run) };
  }

  cancelRun(
    runId: string,
    trustedCallerScope: CallerScope,
  ): { ok: true; run: OvernightRunRecord; message: string } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/runs");
    const run = this.deps.persistence.runs.find((item) => item.id === runId);
    if (!run) {
      throw new BusinessRouteError(404, "RUN_NOT_FOUND", `未找到运行记录：${runId}`);
    }
    const controller = this.activeRunControllers.get(runId);
    if (controller) {
      controller.abort();
      this.activeRunControllers.delete(runId);
    }
    if (run.status === "queued" || run.status === "running") {
      run.status = "cancelled";
      run.stage = "cancelled";
      run.completedAt = this.deps.now();
      run.errorMessage = "用户已手动取消该任务。";
      run.oracleSummary = "任务已手动取消并清理临时工作树。";
      this.appendRunLog(run, "cancelled", "用户触发取消操作，正在终止子进程并清理工作树。", "warn");
    }
    return {
      ok: true,
      run: structuredClone(run),
      message: `已取消运行记录「${run.subject}」。`,
    };
  }

  async retryRun(
    runId: string,
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<{ ok: true; run: OvernightRunRecord; message: string }> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/runs");
    const existing = this.deps.persistence.runs.find((item) => item.id === runId);
    if (!existing) {
      throw new BusinessRouteError(404, "RUN_NOT_FOUND", `未找到运行记录：${runId}`);
    }
    if (existing.jobId.startsWith("chief-mail-")) {
      throw new BusinessRouteError(
        400,
        "INVALID_ACTION",
        "主秘书普通邮件记录不可作为夜间工场代码任务重跑。",
      );
    }
    // Wait for a cancelled/in-flight previous attempt of the same run to finish cleaning up
    // its git worktree before starting the retry, preventing branch/worktree lock races.
    const priorExecution = this.activeRunPromises.get(runId);
    if (priorExecution) {
      await priorExecution.catch(() => undefined);
    }
    const config = this.deps.persistence.config;
    const body = isPlainRecord(rawBody) ? rawBody : {};
    return this.runManualTask(
      {
        taskId: existing.taskId ?? undefined,
        title: existing.subject,
        prompt: existing.prompt || existing.subject,
        workspaceDir: existing.workspaceDir || config.strategy.targetWorkspaceDir,
        provider: existing.provider || config.strategy.agentProvider,
        model: existing.model || config.strategy.agentModel,
        verifyCommand: existing.verifyCommand || "",
        sendEmailReport: Boolean(existing.reportRecipient),
        reportRecipient: existing.reportRecipient || "",
        wait: body["wait"] === true,
      },
      trustedCallerScope,
    );
  }

  deleteRunByIdInternal(runId: string): boolean {
    if (this.activeRunControllers.has(runId)) {
      return false;
    }
    const idx = this.deps.persistence.runs.findIndex((item) => item.id === runId);
    if (idx < 0) {
      return false;
    }
    const removed = this.deps.persistence.runs[idx];
    if (removed?.messageId && removed.source !== "manual") {
      this.deps.persistence.recordProcessedEmailInLedger(
        removed.messageId,
        removed.createdAt || this.deps.now(),
        {
          persistNow: true,
        },
      );
    }
    this.deps.persistence.runs.splice(idx, 1);
    void this.deps.persistence.persistRuns();
    return true;
  }

  deleteRun(runId: string, trustedCallerScope: CallerScope): { ok: true; deletedId: string } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/runs");
    if (this.activeRunControllers.has(runId)) {
      throw new BusinessRouteError(409, "RUN_ACTIVE", "运行中的任务无法删除，请先取消运行。");
    }
    const idx = this.deps.persistence.runs.findIndex((item) => item.id === runId);
    if (idx < 0) {
      throw new BusinessRouteError(404, "RUN_NOT_FOUND", `未找到运行记录：${runId}`);
    }
    const removed = this.deps.persistence.runs[idx];
    if (removed?.messageId && removed.source !== "manual") {
      this.deps.persistence.recordProcessedEmailInLedger(
        removed.messageId,
        removed.createdAt || this.deps.now(),
        {
          persistNow: true,
        },
      );
    }
    this.deps.persistence.runs.splice(idx, 1);
    void this.deps.persistence.persistRuns();
    return { ok: true, deletedId: runId };
  }

  getRuns(
    rawLimit: number | null,
    trustedCallerScope: CallerScope,
  ): {
    ok: true;
    runs: OvernightRunRecord[];
    total: number;
    activeRunsCount: number;
    lastPollAt: number | null;
    lastPollError: string | null;
  } {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/runs");
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(MAX_PERSISTED_RUNS, Math.max(1, Math.trunc(rawLimit)))
        : 30;
    const { lastPollAt, lastPollError } = this.deps.getPollStatus();
    return {
      ok: true,
      runs: this.deps.persistence.runs.slice(0, limit),
      total: this.deps.persistence.runs.length,
      activeRunsCount: this.activeRunControllers.size,
      lastPollAt,
      lastPollError,
    };
  }
}
