import * as NodeCrypto from "node:crypto";
import { BRAND, type CallerScope, type OutboundFileAttachment } from "@prismux/protocol";
import type { ChiefIngressDispatcher } from "../../chief/ChiefIngressDispatcher.js";
import type { ChiefThreadManager } from "../../chief/ChiefThreadManager.js";
import type { CoreChiefBridgeClient } from "../../chief/CoreChiefBridgeClient.js";
import {
  normalizeBaseEmailSubject,
  renderOutboundEmailBody,
  resolveOutboundEmailSubject,
  stripQuotedEmailReply,
} from "../../chief/EmailGovernanceHelpers.js";
import type { OvernightCircuitBreaker } from "../../workflows/OvernightCircuitBreaker.js";
import {
  matchesFactoryTrigger,
  type InboundEmailMessage,
  type OvernightFactory,
} from "../../workflows/OvernightFactory.js";
import { BusinessRouteError, isPlainRecord } from "../business/errors.js";
import { resolveEffectiveMailInput } from "./agentMailActions.js";
import {
  createInboundAdapterForConfig,
  createMailerForConfig,
  loadValidatedEmailAttachmentsAsync,
  type MailChannelAdapterDeps,
} from "./mailChannelAdapters.js";
import {
  computeInboundEmailContentFingerprint,
  pathExistsAsync,
  type OvernightPersistenceStore,
} from "./overnightStorage.js";
import {
  assertOwnerChief,
  extractEmailAddress,
  isSenderAllowed,
  isStrictPersonalSenderAllowed,
  isWithinExecutionWindow,
} from "./presetsAndConfig.js";
import type { OvernightTaskAndRunExecutor } from "./taskAndRunExecutor.js";
import {
  ACTIVE_EMAIL_WINDOW_TTL_MS,
  BOOSTED_EMAIL_POLL_INTERVAL_MS,
  BOOSTED_EMAIL_POLL_WINDOW_MS,
  MAX_PERSISTED_EMAIL_INBOX,
  MAX_SENT_MAIL_REGISTRY_ENTRIES,
  REPLIED_EMAIL_GUARD_TTL_MS,
  type ActiveInboundEmailWindow,
  type EmailInboxRecord,
  type OutboundMailPayloadWithAttachments,
  type OvernightEmailProvider,
  type OvernightPollNowResult,
  type OvernightRunRecord,
  type SentMailRegistryEntry,
} from "./types.js";

export interface OvernightEmailChannelManagerDeps {
  readonly persistence: OvernightPersistenceStore;
  readonly overnightFactory: OvernightFactory;
  readonly circuitBreaker: OvernightCircuitBreaker;
  readonly chiefManager: ChiefThreadManager | undefined;
  readonly coreChiefBridge: CoreChiefBridgeClient | undefined;
  readonly mailAdapterDeps: MailChannelAdapterDeps;
  readonly taskAndRunExecutor: OvernightTaskAndRunExecutor;
  readonly now: () => number;
}

export class OvernightEmailChannelManager {
  private readonly deps: OvernightEmailChannelManagerDeps;
  private chiefIngress: ChiefIngressDispatcher | undefined;

  lastPollAt: number | null = null;
  lastPollError: string | null = null;

  private pollTimer: NodeJS.Timeout | undefined;
  private boostPollTimer: NodeJS.Timeout | undefined;
  private boostedPollUntilMs = 0;
  private pollingInFlight = false;
  private sentMailRegistry: SentMailRegistryEntry[] = [];
  private nextSentMailSeq = 1;
  private readonly activeInboundEmailWindows = new Map<string, ActiveInboundEmailWindow>();
  private readonly repliedInReplyToGuard = new Map<string, number>();

  constructor(deps: OvernightEmailChannelManagerDeps, chiefIngress?: ChiefIngressDispatcher) {
    this.deps = deps;
    this.chiefIngress = chiefIngress;
  }

  setChiefIngress(dispatcher: ChiefIngressDispatcher | undefined): void {
    this.chiefIngress = dispatcher;
  }

  isPollerActive(): boolean {
    const cfg = this.deps.persistence.config;
    return this.pollTimer !== undefined && (cfg.emailEnabled || cfg.enabled);
  }

  isEmailPollerActive(): boolean {
    return this.pollTimer !== undefined && this.deps.persistence.config.emailEnabled;
  }

  stopTimers(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.boostPollTimer !== undefined) {
      clearInterval(this.boostPollTimer);
      this.boostPollTimer = undefined;
    }
    this.boostedPollUntilMs = 0;
  }

  reconfigurePollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    const config = this.deps.persistence.config;
    // Decoupled scheduler: Email polling runs whenever `emailEnabled` is true (independent of
    // Nightly Factory), and Nightly Factory scheduled tasks run whenever `enabled` is true.
    if (!config.emailEnabled && !config.enabled) {
      return;
    }
    const intervalMs = Math.max(60_000, config.strategy.pollIntervalMinutes * 60_000);
    this.pollTimer = setInterval(() => {
      const currentConfig = this.deps.persistence.config;
      if (!currentConfig.emailEnabled && !currentConfig.enabled) return;
      if (this.deps.chiefManager && !this.deps.chiefManager.isEnabled()) {
        // Chief Secretary master toggle is OFF: disable autonomous email intake & Nightly Factory
        // background polling; standalone Email MCP remains available on demand.
        return;
      }
      const now = this.deps.now();
      const inFactoryWindow = isWithinExecutionWindow(currentConfig.strategy, now);
      const factoryRunnableNow = currentConfig.enabled && inFactoryWindow;
      const intakeMode =
        currentConfig.strategy.emailIntakeMode ??
        this.deps.chiefManager?.getUnifiedPolicy().channels.emailIntakeMode ??
        "unified_chief";
      const shouldPollEmail =
        currentConfig.emailEnabled && (intakeMode === "unified_chief" || factoryRunnableNow);
      if (shouldPollEmail) {
        void this.pollNow({ scheduledEmailOnly: !factoryRunnableNow }, "owner_chief").catch(() => {
          // Error already recorded in lastPollError.
        });
      }
      if (!factoryRunnableNow) {
        return;
      }
      // Trigger enabled scheduled Nightly Factory tasks at most once per 12h window.
      const twelveHoursMs = 12 * 60 * 60 * 1000;
      for (const task of this.deps.persistence.tasks) {
        if (!task.enabled || task.triggerMode !== "scheduled") continue;
        if (task.lastRunAt !== null && now - task.lastRunAt < twelveHoursMs) continue;
        const alreadyRunning = this.deps.persistence.runs.some(
          (r) => r.taskId === task.id && (r.status === "queued" || r.status === "running"),
        );
        if (alreadyRunning) continue;
        void this.deps.taskAndRunExecutor
          .runTaskById(task.id, { wait: false, source: "scheduled" }, "owner_chief")
          .catch(() => {
            // Non-fatal scheduled task dispatch failure recorded on run or ignored.
          });
      }
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  /**
   * Synchronous zero-I/O summary of email channel configuration & active enablement
   * for high-frequency `GET /v1/chief/status` probes.
   */
  getFastEmailChannelSummary(): {
    readonly enabled: boolean;
    readonly configured: boolean;
    readonly provider: OvernightEmailProvider;
    readonly address: string | null;
    readonly intakeMode: "unified_chief" | "factory_tag_only";
  } {
    const config = this.deps.persistence.config;
    const provider = config.emailProvider;
    const intakeMode = "unified_chief" as const;
    let configured = false;
    let address: string | null = null;

    if (provider === "agent_mail" || config.imapSmtp.preset === "agent_mail") {
      const addr =
        config.agentMailAddress.trim() ||
        this.deps.mailAdapterDeps.agentMail.getCachedProbe()?.authorizedEmail?.trim() ||
        "";
      configured =
        addr.length > 0 || this.deps.mailAdapterDeps.agentMail.getCachedProbe()?.loggedIn === true;
      address = addr || null;
    } else if (provider === "gmail_oauth2" || config.mode === "gmail-oauth2") {
      const addr = config.gmail.boundEmail.trim();
      configured = config.gmail.connected === true || addr.length > 0;
      address = addr || null;
    } else {
      const addr = config.imapSmtp.email.trim() || config.imapSmtp.imapUsername.trim();
      const host = config.imapSmtp.imapHost.trim();
      configured = addr.length > 0 && host.length > 0;
      address = addr || null;
    }

    return {
      enabled: config.emailEnabled === true,
      configured,
      provider,
      address,
      intakeMode,
    };
  }

  /**
   * Pure read-only email check callable by standalone Email MCP (`prismux_email_check`)
   * even when the Chief Secretary subsystem is disabled (never triggers smart intake or factory runs).
   */
  async checkStandaloneEmails(input: {
    readonly refresh?: boolean;
    readonly limit?: number;
  }): Promise<{
    readonly available: boolean;
    readonly refreshed: boolean;
    readonly provider: string;
    readonly address: string | null;
    readonly messages: Array<{
      readonly messageId: string;
      readonly from: string;
      readonly subject: string;
      readonly receivedAt: string;
      readonly snippet: string;
      readonly attachmentCount: number;
    }>;
    readonly summary: string;
  }> {
    const config = this.deps.persistence.config;
    const fast = this.getFastEmailChannelSummary();
    const limit = Math.max(1, Math.min(20, input.limit ?? 10));
    if (!config.emailEnabled && !fast.configured) {
      return {
        available: false,
        refreshed: false,
        provider: fast.provider,
        address: fast.address,
        messages: [],
        summary: "邮箱通道未启用或未完成配置。",
      };
    }

    if (input.refresh !== false) {
      try {
        const secrets = await this.deps.mailAdapterDeps.readSecrets();
        const adapter = await createInboundAdapterForConfig(
          this.deps.mailAdapterDeps,
          config,
          secrets,
        );
        const pollRes = await adapter.pollIncremental();
        const messages = pollRes.messages.slice(0, limit).map((msg) => ({
          messageId: msg.messageId,
          from: msg.from,
          subject: msg.subject || "(无主题)",
          receivedAt: new Date(msg.receivedAt ?? this.deps.now()).toISOString(),
          snippet: (msg.textBody ?? msg.htmlBody ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
          attachmentCount: msg.attachments?.length ?? 0,
        }));
        return {
          available: true,
          refreshed: true,
          provider: fast.provider,
          address: fast.address,
          messages,
          summary:
            messages.length === 0
              ? `已实时拉取收件箱（${fast.address ?? fast.provider}），暂无新邮件。`
              : `已实时拉取收件箱（${fast.address ?? fast.provider}），共获取 ${messages.length} 封邮件。`,
        };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        const fallbackEntries = this.collectCachedEmailSnapshots(limit);
        return {
          available: fast.configured,
          refreshed: false,
          provider: fast.provider,
          address: fast.address,
          messages: fallbackEntries,
          summary: `实时拉取失败（${msg}）；返回本地缓存的 ${fallbackEntries.length} 条记录。`,
        };
      }
    }

    const cachedEntries = this.collectCachedEmailSnapshots(limit);
    return {
      available: config.emailEnabled || cachedEntries.length > 0,
      refreshed: false,
      provider: fast.provider,
      address: fast.address,
      messages: cachedEntries,
      summary: `本地记录中共有 ${cachedEntries.length} 封邮件。`,
    };
  }

  private collectCachedEmailSnapshots(limit: number): Array<{
    readonly messageId: string;
    readonly from: string;
    readonly subject: string;
    readonly receivedAt: string;
    readonly snippet: string;
    readonly attachmentCount: number;
  }> {
    const seen = new Set<string>();
    const combined: Array<{
      readonly messageId: string;
      readonly from: string;
      readonly subject: string;
      readonly receivedAt: string;
      readonly snippet: string;
      readonly attachmentCount: number;
      readonly createdAt: number;
    }> = [];
    for (const entry of this.deps.persistence.emailInbox) {
      if (entry.messageId && seen.has(entry.messageId)) continue;
      if (entry.messageId) seen.add(entry.messageId);
      combined.push({
        messageId: entry.messageId,
        from: entry.sender,
        subject: entry.subject,
        receivedAt: new Date(entry.createdAt).toISOString(),
        snippet: (entry.prompt || entry.summary || "").replace(/\s+/g, " ").trim().slice(0, 220),
        attachmentCount: 0,
        createdAt: entry.createdAt,
      });
    }
    for (const r of this.deps.persistence.runs) {
      if (r.source !== "email") continue;
      if (r.messageId && seen.has(r.messageId)) continue;
      if (r.messageId) seen.add(r.messageId);
      combined.push({
        messageId: r.messageId,
        from: r.sender,
        subject: r.subject,
        receivedAt: new Date(r.createdAt).toISOString(),
        snippet: (r.prompt ?? r.oracleSummary ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
        attachmentCount: 0,
        createdAt: r.createdAt,
      });
    }
    combined.sort((a, b) => b.createdAt - a.createdAt);
    return combined.slice(0, limit).map(({ createdAt: _ts, ...rest }) => rest);
  }

  /**
   * Records a tool-initiated outbound email (e.g. `prismux_chief_reply_channel(email)` or
   * `prismux_email_send`) so any in-flight Chief email intake turn skips auto-replying a second time.
   */
  recordToolEmailReply(input: {
    readonly recipient?: string | undefined;
    readonly inReplyTo?: string | undefined;
  }): void {
    const now = this.deps.now();
    this.pruneEmailReplyGuards(now);
    const cleanReplyTo = input.inReplyTo?.trim();
    if (cleanReplyTo) {
      this.repliedInReplyToGuard.set(cleanReplyTo, now);
      const win = this.activeInboundEmailWindows.get(cleanReplyTo);
      if (win) {
        win.repliedViaTool = true;
      }
      this.chiefIngress?.markInboundEmailReplied(cleanReplyTo);
    }

    const cleanRecipient = extractEmailAddress(input.recipient ?? "").toLowerCase();
    if (cleanRecipient) {
      for (const win of this.activeInboundEmailWindows.values()) {
        if (win.recipient.toLowerCase() === cleanRecipient) {
          win.repliedViaTool = true;
          this.repliedInReplyToGuard.set(win.messageId, now);
          this.chiefIngress?.markInboundEmailReplied(win.messageId);
        }
      }
    }
  }

  hasInboundEmailBeenReplied(inReplyTo?: string | null, recipient?: string | null): boolean {
    const now = this.deps.now();
    this.pruneEmailReplyGuards(now);
    const key = typeof inReplyTo === "string" ? inReplyTo.trim() : "";
    if (key) {
      if (this.repliedInReplyToGuard.has(key)) {
        return true;
      }
      const win = this.activeInboundEmailWindows.get(key);
      if (win?.repliedViaTool) {
        return true;
      }
    }
    const cleanRecipient = extractEmailAddress(recipient ?? "").toLowerCase();
    if (!key && cleanRecipient) {
      for (const win of this.activeInboundEmailWindows.values()) {
        if (win.recipient.toLowerCase() === cleanRecipient && win.repliedViaTool) {
          return true;
        }
      }
    }
    return false;
  }

  getSentMailRegistry(): ReadonlyArray<SentMailRegistryEntry> {
    return [...this.sentMailRegistry];
  }

  private pruneEmailReplyGuards(now: number): void {
    for (const [key, ts] of this.repliedInReplyToGuard.entries()) {
      if (now - ts > REPLIED_EMAIL_GUARD_TTL_MS) {
        this.repliedInReplyToGuard.delete(key);
      }
    }
    for (const [key, win] of this.activeInboundEmailWindows.entries()) {
      if (now - win.startedAt > ACTIVE_EMAIL_WINDOW_TTL_MS) {
        this.activeInboundEmailWindows.delete(key);
      }
    }
  }

  private registerSentMailEntry(input: {
    readonly messageId: string;
    readonly subject: string;
    readonly recipient: string;
  }): SentMailRegistryEntry {
    const shortCode = `M${String(this.nextSentMailSeq).padStart(3, "0")}`;
    this.nextSentMailSeq += 1;
    const entry: SentMailRegistryEntry = {
      shortCode,
      messageId: input.messageId.trim(),
      subject: input.subject.trim() || "(无主题)",
      baseSubject: normalizeBaseEmailSubject(input.subject),
      recipient: extractEmailAddress(input.recipient) || input.recipient,
      sentAt: this.deps.now(),
    };
    this.sentMailRegistry.unshift(entry);
    if (this.sentMailRegistry.length > MAX_SENT_MAIL_REGISTRY_ENTRIES) {
      this.sentMailRegistry.length = MAX_SENT_MAIL_REGISTRY_ENTRIES;
    }
    this.armBoostedEmailPollWindow();
    return entry;
  }

  private findReferencedOriginalMail(input: {
    readonly inReplyTo?: string | undefined;
    readonly references?: ReadonlyArray<string> | undefined;
    readonly normalizedBaseSubject: string;
    readonly senderAddr: string;
  }): { readonly refCode: string; readonly title: string } | null {
    const candidateIds = new Set<string>();
    const pushId = (raw?: string) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      candidateIds.add(trimmed);
      candidateIds.add(trimmed.replace(/^<|>$/g, ""));
    };
    pushId(input.inReplyTo);
    for (const ref of input.references ?? []) {
      pushId(ref);
    }

    // 1. Exact ID match against sent mail registry
    if (candidateIds.size > 0) {
      for (const sent of this.sentMailRegistry) {
        const bare = sent.messageId.replace(/^<|>$/g, "");
        if (candidateIds.has(sent.messageId) || candidateIds.has(bare)) {
          return { refCode: sent.shortCode, title: sent.subject };
        }
      }
      for (const entry of this.deps.persistence.emailInbox) {
        const bare = entry.messageId.replace(/^<|>$/g, "");
        if (candidateIds.has(entry.messageId) || candidateIds.has(bare)) {
          return { refCode: entry.id.slice(-6).toUpperCase(), title: entry.subject };
        }
      }
      for (const run of this.deps.persistence.runs) {
        const bare = run.messageId.replace(/^<|>$/g, "");
        if (candidateIds.has(run.messageId) || candidateIds.has(bare)) {
          return { refCode: run.id.slice(-6).toUpperCase(), title: run.subject };
        }
      }
    }

    // 2. Normalized subject match against recent sent mails, inbox entries, or prior runs
    const targetBase = input.normalizedBaseSubject.trim().toLowerCase();
    if (targetBase.length > 0) {
      const sentMatch = this.sentMailRegistry.find(
        (s) => s.baseSubject.toLowerCase() === targetBase || s.subject.toLowerCase() === targetBase,
      );
      if (sentMatch) {
        return { refCode: sentMatch.shortCode, title: sentMatch.subject };
      }
      const inboxMatch = this.deps.persistence.emailInbox.find(
        (entry) =>
          normalizeBaseEmailSubject(entry.subject).toLowerCase() === targetBase ||
          entry.subject.trim().toLowerCase() === targetBase,
      );
      if (inboxMatch) {
        return { refCode: inboxMatch.id.slice(-6).toUpperCase(), title: inboxMatch.subject };
      }
      const runMatch = this.deps.persistence.runs.find(
        (r) =>
          r.source === "email" &&
          (normalizeBaseEmailSubject(r.subject).toLowerCase() === targetBase ||
            r.subject.trim().toLowerCase() === targetBase),
      );
      if (runMatch) {
        return { refCode: runMatch.id.slice(-6).toUpperCase(), title: runMatch.subject };
      }
    }

    return null;
  }

  private armBoostedEmailPollWindow(): void {
    const config = this.deps.persistence.config;
    const intakeMode =
      config.strategy.emailIntakeMode ??
      this.deps.chiefManager?.getUnifiedPolicy().channels.emailIntakeMode ??
      "unified_chief";
    if (!config.emailEnabled || intakeMode !== "unified_chief") {
      return;
    }
    this.boostedPollUntilMs = this.deps.now() + BOOSTED_EMAIL_POLL_WINDOW_MS;
    if (this.boostPollTimer !== undefined) {
      return;
    }
    this.boostPollTimer = setInterval(() => {
      const currentConfig = this.deps.persistence.config;
      const now = this.deps.now();
      if (!currentConfig.emailEnabled || now >= this.boostedPollUntilMs) {
        if (this.boostPollTimer !== undefined) {
          clearInterval(this.boostPollTimer);
          this.boostPollTimer = undefined;
        }
        return;
      }
      if (this.deps.chiefManager && !this.deps.chiefManager.isEnabled()) {
        return;
      }
      if (this.pollingInFlight) {
        return;
      }
      const inFactoryWindow = isWithinExecutionWindow(currentConfig.strategy, now);
      const factoryRunnableNow = currentConfig.enabled && inFactoryWindow;
      void this.pollNow({ scheduledEmailOnly: !factoryRunnableNow }, "owner_chief").catch(() => {
        // Error recorded in lastPollError.
      });
    }, BOOSTED_EMAIL_POLL_INTERVAL_MS);
    this.boostPollTimer.unref?.();
  }

  /**
   * Pure outbound email send callable by standalone Email MCP (`prismux_email_send`)
   * even when the Chief Secretary subsystem is disabled.
   */
  async sendStandaloneEmail(input: {
    readonly recipient?: string | undefined;
    readonly subject: string;
    readonly text: string;
    readonly inReplyTo?: string | undefined;
    readonly attachments?: ReadonlyArray<OutboundFileAttachment> | undefined;
    readonly isToolInitiated?: boolean | undefined;
  }): Promise<{
    readonly ok: boolean;
    readonly recipient?: string;
    readonly messageId?: string;
    readonly shortCode?: string;
    readonly error?: string;
  }> {
    const config = this.deps.persistence.config;
    const recipient =
      input.recipient?.trim() ||
      config.testRecipient.trim() ||
      this.deps.taskAndRunExecutor.resolveDefaultReportRecipient(config);
    if (!recipient) {
      return { ok: false, error: "未指定收件人且未配置默认收件邮箱。" };
    }
    const res = await this.sendChiefOutboundEmail({
      recipient,
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
      attachments: input.attachments,
      isToolInitiated: input.isToolInitiated !== false,
    });
    return {
      ...res,
      ...(res.ok ? { recipient } : {}),
    };
  }

  async sendChiefOutboundEmail(input: {
    readonly recipient?: string | undefined;
    readonly subject?: string | undefined;
    readonly text: string;
    readonly inReplyTo?: string | undefined;
    readonly attachments?: ReadonlyArray<OutboundFileAttachment> | undefined;
    readonly isToolInitiated?: boolean | undefined;
    readonly skipIfAlreadyReplied?: boolean | undefined;
  }): Promise<{
    readonly ok: boolean;
    readonly messageId?: string;
    readonly shortCode?: string;
    readonly skippedDuplicate?: boolean;
    readonly error?: string;
  }> {
    try {
      const config = this.deps.persistence.config;
      const secrets = await this.deps.mailAdapterDeps.readSecrets();
      const recipient =
        input.recipient?.trim() ||
        config.testRecipient.trim() ||
        this.deps.taskAndRunExecutor.resolveDefaultReportRecipient(config);
      if (!recipient) {
        return { ok: false, error: "未配置收件人邮箱地址。" };
      }

      if (
        input.skipIfAlreadyReplied === true &&
        this.hasInboundEmailBeenReplied(input.inReplyTo, recipient)
      ) {
        return { ok: true, skippedDuplicate: true };
      }

      const mimeAttachments = await loadValidatedEmailAttachmentsAsync(input.attachments);
      const mailer = await createMailerForConfig(this.deps.mailAdapterDeps, config, secrets);
      const subject = resolveOutboundEmailSubject({
        subject: input.subject,
        inReplyTo: input.inReplyTo,
        fallbackSubject: `[${BRAND.appName} 主秘书回复]`,
      });
      const secretaryName = this.deps.chiefManager?.getSlot().secretaryName?.trim() || "主秘书";
      const rendered = renderOutboundEmailBody(input.text, {
        secretaryName,
        subject,
      });

      const sendPayload: OutboundMailPayloadWithAttachments = {
        to: [recipient],
        subject,
        text: rendered.text,
        html: rendered.html,
        ...(input.inReplyTo ? { inReplyTo: input.inReplyTo, references: [input.inReplyTo] } : {}),
        ...(mimeAttachments.length > 0 ? { attachments: mimeAttachments } : {}),
      };
      const receipt = await mailer.send(sendPayload);

      const registered = this.registerSentMailEntry({
        messageId: receipt.messageId,
        subject,
        recipient,
      });

      if (input.isToolInitiated) {
        this.recordToolEmailReply({
          recipient,
          inReplyTo: input.inReplyTo,
        });
      } else if (input.inReplyTo?.trim()) {
        const key = input.inReplyTo.trim();
        this.repliedInReplyToGuard.set(key, this.deps.now());
        this.chiefIngress?.markInboundEmailReplied(key);
      }

      return {
        ok: true,
        messageId: receipt.messageId,
        shortCode: registered.shortCode,
      };
    } catch (error: unknown) {
      if (error instanceof BusinessRouteError) {
        throw error;
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async checkRecentEmailsForChief(input: {
    readonly triggerPoll?: boolean;
    readonly limit?: number;
  }): Promise<{
    readonly available: boolean;
    readonly polled: boolean;
    readonly intakeMode: string;
    readonly recentEmails: Array<{
      readonly messageId: string;
      readonly from: string;
      readonly subject: string;
      readonly receivedAt: string;
      readonly snippet: string;
      readonly status: string;
    }>;
    readonly summary: string;
  }> {
    const config = this.deps.persistence.config;
    const intakeMode =
      config.strategy.emailIntakeMode ??
      this.deps.chiefManager?.getUnifiedPolicy().channels.emailIntakeMode ??
      "unified_chief";
    let polled = false;
    if (input.triggerPoll === true && !this.pollingInFlight) {
      try {
        await this.pollNow({ emailOnly: true }, "owner_chief");
        polled = true;
      } catch {
        // Non-fatal: still return persisted recent email history below.
      }
    }
    const limit = Math.max(1, Math.min(20, input.limit ?? 10));
    const seenIds = new Set<string>();
    const emailRecords: Array<{
      messageId: string;
      from: string;
      subject: string;
      receivedAt: string;
      snippet: string;
      status: string;
      createdAt: number;
    }> = [];
    for (const entry of this.deps.persistence.emailInbox) {
      if (entry.messageId && seenIds.has(entry.messageId)) continue;
      if (entry.messageId) seenIds.add(entry.messageId);
      emailRecords.push({
        messageId: entry.messageId,
        from: entry.sender,
        subject: entry.subject,
        receivedAt: new Date(entry.createdAt).toISOString(),
        snippet: (entry.prompt || entry.summary || "").replace(/\s+/g, " ").trim().slice(0, 180),
        status: entry.status,
        createdAt: entry.createdAt,
      });
    }
    for (const r of this.deps.persistence.runs) {
      if (r.source !== "email") continue;
      if (r.messageId && seenIds.has(r.messageId)) continue;
      if (r.messageId) seenIds.add(r.messageId);
      emailRecords.push({
        messageId: r.messageId,
        from: r.sender,
        subject: r.subject,
        receivedAt: new Date(r.createdAt).toISOString(),
        snippet: (r.prompt ?? r.oracleSummary ?? "").replace(/\s+/g, " ").trim().slice(0, 180),
        status: r.status,
        createdAt: r.createdAt,
      });
    }
    emailRecords.sort((a, b) => b.createdAt - a.createdAt);
    const emailRuns = emailRecords.slice(0, limit).map(({ createdAt: _ts, ...rest }) => rest);
    return {
      available: config.emailEnabled || emailRuns.length > 0,
      polled,
      intakeMode,
      recentEmails: emailRuns,
      summary:
        emailRuns.length === 0
          ? `邮箱通道当前${config.emailEnabled ? "已启用" : "未启用"}（统一由主秘书受理，夜间意图自动转入夜间工场队列），近期暂无入站白名单邮件记录。`
          : `最近收到 ${emailRuns.length} 封白名单邮件记录（统一由主秘书受理）。`,
    };
  }

  /**
   * Called by `ChiefIngressDispatcher.handleTurnSettled` when a Fast-Ack (>12s) async
   * email turn finishes, ensuring the Email Inbox record never stays stranded in `running`.
   */
  markInboundEmailSettled(input: {
    readonly messageId?: string | undefined;
    readonly recipient?: string | undefined;
    readonly ok: boolean;
    readonly reply?: string | undefined;
    readonly error?: string | undefined;
  }): void {
    const cleanMsgId = input.messageId?.trim();
    const cleanRecipient = input.recipient?.trim().toLowerCase();
    const target = this.deps.persistence.emailInbox.find((entry) => {
      if (entry.status !== "running") return false;
      if (cleanMsgId && entry.messageId === cleanMsgId) return true;
      if (!cleanMsgId && cleanRecipient && entry.sender.toLowerCase() === cleanRecipient) {
        return true;
      }
      return false;
    });
    if (!target) {
      if (cleanMsgId) {
        this.activeInboundEmailWindows.delete(cleanMsgId);
      }
      return;
    }
    target.status = input.ok ? "completed" : "failed";
    target.replied = input.ok ? true : target.replied;
    target.completedAt = this.deps.now();
    if (input.reply && input.reply.trim().length > 0) {
      target.summary = input.reply.trim().slice(0, 320);
    } else if (input.ok) {
      target.summary = target.summary || "主秘书已完成受理并回邮。";
    }
    if (!input.ok && input.error) {
      target.errorMessage = input.error;
    }
    if (target.messageId) {
      this.activeInboundEmailWindows.delete(target.messageId);
    }
    void this.deps.persistence.persistEmailInbox();
  }

  getEmailInbox(
    rawLimit: number | null,
    trustedCallerScope: CallerScope,
  ): {
    ok: true;
    records: EmailInboxRecord[];
    total: number;
    lastPollAt: number | null;
    lastPollError: string | null;
  } {
    assertOwnerChief(trustedCallerScope, "/v1/email/inbox");
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(MAX_PERSISTED_EMAIL_INBOX, Math.max(1, Math.trunc(rawLimit)))
        : 30;
    return {
      ok: true,
      records: this.deps.persistence.emailInbox.slice(0, limit),
      total: this.deps.persistence.emailInbox.length,
      lastPollAt: this.lastPollAt,
      lastPollError: this.lastPollError,
    };
  }

  deleteEmailInboxRecord(
    recordId: string,
    trustedCallerScope: CallerScope,
  ): { ok: true; deletedId: string } {
    assertOwnerChief(trustedCallerScope, "/v1/email/inbox");
    const idx = this.deps.persistence.emailInbox.findIndex((item) => item.id === recordId);
    if (idx < 0) {
      throw new BusinessRouteError(404, "EMAIL_RECORD_NOT_FOUND", `未找到收件记录：${recordId}`);
    }
    const removed = this.deps.persistence.emailInbox[idx];
    if (removed?.messageId) {
      this.deps.persistence.recordProcessedEmailInLedger(
        removed.messageId,
        removed.createdAt || this.deps.now(),
        {
          persistNow: true,
        },
      );
    }
    this.deps.persistence.emailInbox.splice(idx, 1);
    void this.deps.persistence.persistEmailInbox();
    return { ok: true, deletedId: recordId };
  }

  async pollNow(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<OvernightPollNowResult> {
    assertOwnerChief(trustedCallerScope, "/v1/overnight/poll-now");
    if (this.pollingInFlight) {
      throw new BusinessRouteError(409, "POLL_IN_PROGRESS", "夜间工场正在拉取邮件中，请稍候片刻。");
    }

    this.pollingInFlight = true;
    const polledAt = this.deps.now();
    try {
      const body = isPlainRecord(rawBody) ? rawBody : {};
      const storedSecrets = await this.deps.mailAdapterDeps.readSecrets();
      const { config, secrets } = resolveEffectiveMailInput(
        this.deps.persistence.config,
        storedSecrets,
        body,
      );
      const adapter = await createInboundAdapterForConfig(
        this.deps.mailAdapterDeps,
        config,
        secrets,
      );
      const pollResult = await adapter.pollIncremental();

      if (
        config.mode === "gmail-oauth2" &&
        pollResult.nextCursor &&
        pollResult.nextCursor !== this.deps.persistence.config.gmail.lastHistoryId
      ) {
        this.deps.persistence.config.gmail.lastHistoryId = pollResult.nextCursor;
        void this.deps.persistence.persistConfig();
      }

      let matchedCount = 0;
      let executedCount = 0;
      let blockedByWhitelistCount = 0;
      let skippedDuplicateCount = 0;
      const newRuns: OvernightRunRecord[] = [];
      const newInboxRecords: EmailInboxRecord[] = [];

      const triggerTag = config.strategy.triggerTag || "#factory";
      const intakeMode =
        config.strategy.emailIntakeMode ??
        this.deps.chiefManager?.getUnifiedPolicy().channels.emailIntakeMode ??
        "unified_chief";
      const waitForCompletion = body["sync"] === true;
      const scheduledEmailOnly = body["scheduledEmailOnly"] === true || body["emailOnly"] === true;
      const legacyDirectFactoryPoll = body["legacyDirectFactoryPoll"] === true;
      const chiefEnabled = this.deps.chiefManager ? this.deps.chiefManager.isEnabled() : true;

      if (!chiefEnabled) {
        await this.deps.persistence.flushAll();
        return {
          ok: true,
          polledAt,
          fetchedCount: pollResult.messages.length,
          matchedCount: 0,
          executedCount: 0,
          blockedByWhitelistCount: 0,
          skippedDuplicateCount: 0,
          runs: [],
          inboxRecords: [],
          message: `主秘书已关闭，已跳过智能邮件受理与夜间工场执行（共拉取 ${pollResult.messages.length} 封邮件；可在普通对话中直接调用独立邮箱 MCP 收发邮件）。`,
        };
      }

      for (const email of pollResult.messages) {
        const rawFactoryTagged = matchesFactoryTrigger(email, triggerTag);
        // In unified Chief architecture (when ChiefIngressDispatcher is present and not explicitly
        // requesting legacy direct factory execution), ALL whitelisted emails — including `#factory` —
        // are received by Chief Secretary first. Chief handles ordinary emails directly and enqueues
        // overnight-intent emails into the Nightly Factory queue via MCP (`prismux_chief_enqueue_overnight_task`).
        const routeViaChief =
          Boolean(this.chiefIngress) && intakeMode === "unified_chief" && !legacyDirectFactoryPoll;

        // When NOT routing via Chief, respect scheduledEmailOnly so `#factory` mails are never consumed
        // prematurely while Nightly Factory is OFF or outside its execution window.
        if (!routeViaChief && rawFactoryTagged && scheduledEmailOnly) {
          continue;
        }
        if (!routeViaChief && !rawFactoryTagged) {
          continue;
        }

        if (this.deps.persistence.isInboundEmailStaleOrProcessed(email)) {
          this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
            persistNow: true,
          });
          if (rawFactoryTagged) {
            matchedCount += 1;
          }
          skippedDuplicateCount += 1;
          continue;
        }
        const contentFingerprint = computeInboundEmailContentFingerprint({
          sender: email.from,
          subject: email.subject || "",
          body: email.textBody ?? email.htmlBody ?? "",
        });
        if (
          this.deps.persistence.hasRecentDuplicateContentFingerprint(contentFingerprint, polledAt)
        ) {
          this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
            receivedAtMs: email.receivedAt,
            persistNow: true,
          });
          if (rawFactoryTagged) {
            matchedCount += 1;
          }
          skippedDuplicateCount += 1;
          continue;
        }

        const effectiveProvider = this.deps.taskAndRunExecutor.resolveEffectiveAgentProvider(
          config.strategy.agentProvider,
        );
        const chiefProvider = this.deps.chiefManager?.getSlot().activeProvider ?? effectiveProvider;
        const resolvedProvider = routeViaChief ? chiefProvider : effectiveProvider;
        const targetIsStrictPersonal =
          await this.deps.taskAndRunExecutor.requiresStrictPersonalSenderWhitelistAsync(
            resolvedProvider,
            config.strategy.agentModel,
          );

        // Physical security boundary: enforce sender whitelist before any execution!
        // Personal Antigravity & Google subscription OAuth enforce strict exact-email personal whitelist.
        const senderAllowed = targetIsStrictPersonal
          ? isStrictPersonalSenderAllowed(email.from, config.strategy.allowedSenders)
          : isSenderAllowed(email.from, config.strategy.allowedSenders);

        if (routeViaChief && this.chiefIngress) {
          if (!senderAllowed) {
            if (rawFactoryTagged) {
              blockedByWhitelistCount += 1;
              this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
                receivedAtMs: email.receivedAt,
                persistNow: true,
              });
              const blockedInbox: EmailInboxRecord = {
                id: `mail-${polledAt}-${NodeCrypto.randomUUID().slice(0, 6)}`,
                messageId: email.messageId,
                threadId: "",
                subject: email.subject || "(无主题)",
                sender: extractEmailAddress(email.from) || email.from,
                status: "blocked_whitelist",
                prompt: (email.textBody ?? email.htmlBody ?? "").trim().slice(0, 500),
                summary: "发件人未命中精确个人白名单，已安全拦截。",
                deepLink: null,
                replied: false,
                recipient: null,
                taggedFactory: true,
                createdAt: polledAt,
                completedAt: this.deps.now(),
                errorMessage: "发件人未命中白名单（已安全拦截）。",
              };
              this.deps.persistence.appendEmailInboxRecord(blockedInbox);
              newInboxRecords.push(blockedInbox);
            }
            continue;
          }
          matchedCount += 1;
          this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
            receivedAtMs: email.receivedAt,
            contentFingerprint,
            persistNow: true,
          });
          const senderAddr = extractEmailAddress(email.from) || email.from;
          const recordId = `mail-${polledAt}-${NodeCrypto.randomUUID().slice(0, 6)}`;
          const emailWithThread = email as InboundEmailMessage & {
            readonly inReplyTo?: string;
            readonly references?: readonly string[];
          };
          const stripped = stripQuotedEmailReply({
            textBody: email.textBody,
            htmlBody: email.htmlBody,
            subject: email.subject,
            inReplyTo: emailWithThread.inReplyTo,
            references: emailWithThread.references,
          });
          const matchedOriginal = stripped.isReply
            ? this.findReferencedOriginalMail({
                inReplyTo: emailWithThread.inReplyTo,
                references: emailWithThread.references,
                normalizedBaseSubject: stripped.normalizedBaseSubject,
                senderAddr,
              })
            : null;
          const cleanBody = stripped.cleanBody || "(邮件正文为空)";

          const inboxRecord: EmailInboxRecord = {
            id: recordId,
            messageId: email.messageId,
            threadId: this.deps.chiefManager?.getSlot().serverThreadId ?? "",
            serverProjectId: this.deps.chiefManager?.getSlot().serverProjectId ?? null,
            serverThreadId: this.deps.chiefManager?.getSlot().serverThreadId ?? null,
            subject: email.subject || "(无主题)",
            sender: senderAddr,
            status: "running",
            prompt: cleanBody,
            summary: rawFactoryTagged
              ? "已交由主秘书识别夜间工场意图并排入队列…"
              : "已交由主秘书工作区统一受理（P2 优先级异步队列）。",
            deepLink: this.deps.chiefManager?.getSlot().serverThreadId
              ? `prismux://thread/${this.deps.chiefManager.getSlot().serverThreadId}`
              : null,
            replied: false,
            recipient: senderAddr,
            taggedFactory: rawFactoryTagged,
            routedTaskId: null,
            createdAt: polledAt,
            completedAt: null,
            errorMessage: null,
          };
          this.deps.persistence.appendEmailInboxRecord(inboxRecord);
          executedCount += 1;
          newInboxRecords.push(inboxRecord);

          const replyRefLine = stripped.isReply
            ? matchedOriginal
              ? `回复原件：#${matchedOriginal.refCode}《${matchedOriginal.title}》`
              : `回复原件：《${stripped.normalizedBaseSubject || email.subject || "(无主题)"}》`
            : null;
          const overnightHintLine = rawFactoryTagged
            ? `[系统路由提示：该邮件带有夜间工场标记（messageId: ${email.messageId}），请优先调用 prismux_chief_enqueue_overnight_task 将任务存入夜间工场队列等待夜间执行，并简明回邮确认已排期；无需立即同步执行重代码任务。]`
            : `[系统路由提示：messageId: ${email.messageId}；若主人明确要求今晚/夜间延后由夜间工场执行，请调用 prismux_chief_enqueue_overnight_task 入队并回邮确认，否则直接受理回复。]`;
          const mailPrompt = [
            `主题：${email.subject || "(无主题)"}`,
            `发件人：${senderAddr}`,
            ...(replyRefLine ? [replyRefLine] : []),
            overnightHintLine,
            "",
            cleanBody,
          ].join("\n");

          this.activeInboundEmailWindows.set(email.messageId, {
            messageId: email.messageId,
            recipient: senderAddr,
            startedAt: polledAt,
            repliedViaTool: false,
          });

          void this.chiefIngress
            .enqueueOwner({
              priority: 2,
              source: "email",
              text: mailPrompt,
              ...(email.attachments && email.attachments.length > 0
                ? { attachments: email.attachments }
                : {}),
              senderLabel: senderAddr,
              messageId: email.messageId,
              correlationId: `email-${recordId}`,
              replyTarget: {
                kind: "email",
                recipient: senderAddr,
                subject: email.subject || "(无主题)",
                inReplyTo: email.messageId,
              },
            })
            .then(async (res) => {
              if (res.threadId) {
                inboxRecord.threadId = res.threadId;
                inboxRecord.serverThreadId = res.threadId;
                inboxRecord.deepLink = `prismux://thread/${res.threadId}`;
              }
              const alreadyRepliedViaTool = this.hasInboundEmailBeenReplied(
                email.messageId,
                senderAddr,
              );
              if (res.ok && !res.fastAck) {
                if (alreadyRepliedViaTool) {
                  inboxRecord.replied = true;
                  inboxRecord.status = "completed";
                  inboxRecord.summary =
                    res.reply.trim().slice(0, 320) || "主秘书已通过邮件工具直接回复。";
                  inboxRecord.completedAt = this.deps.now();
                  await adapter.acknowledgeProcessed?.(email.messageId);
                } else if (res.reply.trim().length > 0) {
                  const sent = await this.sendChiefOutboundEmail({
                    recipient: senderAddr,
                    subject: email.subject || "(无主题)",
                    text: res.reply,
                    inReplyTo: email.messageId,
                    skipIfAlreadyReplied: true,
                  });
                  inboxRecord.replied = sent.ok;
                  inboxRecord.status = "completed";
                  inboxRecord.summary = res.reply.slice(0, 320);
                  inboxRecord.completedAt = this.deps.now();
                  await adapter.acknowledgeProcessed?.(email.messageId);
                }
                this.activeInboundEmailWindows.delete(email.messageId);
              } else if (res.ok && res.fastAck) {
                if (alreadyRepliedViaTool) {
                  inboxRecord.replied = true;
                  inboxRecord.status = "completed";
                  inboxRecord.summary = "主秘书已通过邮件工具直接回复。";
                  inboxRecord.completedAt = this.deps.now();
                  await adapter.acknowledgeProcessed?.(email.messageId);
                  this.activeInboundEmailWindows.delete(email.messageId);
                } else {
                  inboxRecord.summary = "主秘书已受理并异步处理，完成后将自动回邮。";
                }
              } else {
                inboxRecord.status = "failed";
                inboxRecord.errorMessage = res.error ?? "主秘书受理邮件失败。";
                inboxRecord.completedAt = this.deps.now();
                this.activeInboundEmailWindows.delete(email.messageId);
              }
              void this.deps.persistence.persistEmailInbox();
            })
            .catch((err: unknown) => {
              inboxRecord.status = "failed";
              inboxRecord.errorMessage = err instanceof Error ? err.message : String(err);
              inboxRecord.completedAt = this.deps.now();
              this.activeInboundEmailWindows.delete(email.messageId);
              void this.deps.persistence.persistEmailInbox();
            });
          continue;
        }

        matchedCount += 1;

        if (!senderAllowed) {
          blockedByWhitelistCount += 1;
          this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
            receivedAtMs: email.receivedAt,
            persistNow: true,
          });
          const wildcardBlocked =
            targetIsStrictPersonal &&
            !isStrictPersonalSenderAllowed(email.from, config.strategy.allowedSenders) &&
            isSenderAllowed(email.from, config.strategy.allowedSenders);
          const blockedRecord: OvernightRunRecord = {
            id: `run-${polledAt}-${NodeCrypto.randomUUID().slice(0, 6)}`,
            jobId: `blocked-${NodeCrypto.randomUUID().slice(0, 8)}`,
            messageId: email.messageId,
            threadId: "",
            subject: email.subject || "(无主题)",
            sender: extractEmailAddress(email.from) || email.from,
            status: "blocked_whitelist",
            stage: "failed",
            source: "email",
            branchName: null,
            changedFilesCount: 0,
            testPassed: null,
            oracleSummary: wildcardBlocked
              ? "个人版 Antigravity 禁止通过域通配符（*@domain）触发，请在发件人白名单中填写主人精确个人邮箱。"
              : config.strategy.allowedSenders.length === 0
                ? "发件人白名单为空，已按安全策略拦截陌生邮件触发。"
                : "发件人不在白名单中，已物理拦截代码执行。",
            reviewComments: [],
            deepLink: null,
            reportSent: false,
            createdAt: polledAt,
            completedAt: this.deps.now(),
            errorMessage: wildcardBlocked
              ? "AGY_MULTI_USER_FORBIDDEN: 个人版 Antigravity 仅允许精确个人白名单邮箱触发（禁止 *@domain 通配符）。"
              : "发件人未命中白名单（已安全拦截）。",
          };
          this.deps.taskAndRunExecutor.appendRun(blockedRecord);
          newRuns.push(blockedRecord);
          continue;
        }

        // Anti-loop & rate-limit circuit breaker check before waking any automated agent!
        const breakerDecision = this.deps.circuitBreaker.evaluate({
          provider: effectiveProvider,
          source: "email",
          nowMs: this.deps.now(),
        });
        if (!breakerDecision.allowed) {
          const breakerRecord: OvernightRunRecord = {
            id: `run-${polledAt}-${NodeCrypto.randomUUID().slice(0, 6)}`,
            jobId: `breaker-${NodeCrypto.randomUUID().slice(0, 8)}`,
            messageId: email.messageId,
            threadId: "",
            subject: email.subject || "(无主题)",
            sender: extractEmailAddress(email.from) || email.from,
            status: "blocked_policy",
            stage: "failed",
            source: "email",
            provider: effectiveProvider,
            model: config.strategy.agentModel || null,
            branchName: null,
            changedFilesCount: 0,
            testPassed: null,
            oracleSummary:
              breakerDecision.reason ?? "夜间工场防死循环熔断器生效中，已跳过本次执行。",
            reviewComments: [],
            deepLink: null,
            reportSent: false,
            createdAt: polledAt,
            completedAt: this.deps.now(),
            errorMessage: `${breakerDecision.code ?? "OVERNIGHT_CIRCUIT_BREAKER_TRIPPED"}: ${breakerDecision.reason ?? "熔断器已触发"}`,
          };
          this.deps.taskAndRunExecutor.appendRun(breakerRecord);
          newRuns.push(breakerRecord);
          continue;
        }

        // Mark processed immediately so rapid subsequent polls or daemon restarts never duplicate the job.
        this.deps.overnightFactory.markMessageProcessed(email.messageId);

        // Preferred v5 path: launch a real visible Prismux Worktree thread on `apps/server` (< 200ms)!
        const workspaceDir = config.strategy.targetWorkspaceDir.trim();
        if (
          !waitForCompletion &&
          this.deps.coreChiefBridge?.isConfigured() &&
          workspaceDir &&
          (await pathExistsAsync(workspaceDir))
        ) {
          const senderAddr = extractEmailAddress(email.from) || email.from;
          const runId = `run-${polledAt}-${NodeCrypto.randomUUID().slice(0, 6)}`;
          const launched = await this.deps.coreChiefBridge.launchWorktreeTask({
            workspaceRoot: workspaceDir,
            title: `夜间工场 · ${email.subject || "(无主题)"}`,
            prompt: [
              `[夜间工场 #factory 邮件任务 · 发件人：${senderAddr}]`,
              `主题：${email.subject || "(无主题)"}`,
              "",
              (email.textBody ?? email.htmlBody ?? "").trim() || email.subject || "",
            ].join("\n"),
            provider: effectiveProvider,
            ...(config.strategy.agentModel ? { model: config.strategy.agentModel } : {}),
            parentThreadId: this.deps.chiefManager?.getSlot().serverThreadId,
          });
          if (launched.ok && launched.threadId) {
            this.deps.circuitBreaker.recordRunStarted(this.deps.now());
            const launchedRecord: OvernightRunRecord = {
              id: runId,
              jobId: `wt-${NodeCrypto.randomUUID().slice(0, 8)}`,
              messageId: email.messageId,
              threadId: launched.threadId,
              serverProjectId: launched.projectId ?? null,
              serverThreadId: launched.threadId,
              subject: email.subject || "(无主题)",
              sender: senderAddr,
              status: "running",
              stage: "preparing_worktree",
              source: "email",
              workspaceDir,
              provider: launched.providerInstanceId ?? effectiveProvider,
              model: launched.model ?? (config.strategy.agentModel || null),
              prompt: email.textBody ?? email.htmlBody ?? email.subject ?? "",
              branchName: null,
              changedFilesCount: 0,
              testPassed: null,
              oracleSummary: `已在 Prismux 启动实时隔离 Worktree 子代理线程（${launched.threadId}），可随时打开围观或插话。`,
              reviewComments: [],
              deepLink: `prismux://thread/${launched.threadId}`,
              reportSent: false,
              reportRecipient: senderAddr,
              createdAt: polledAt,
              startedAt: polledAt,
              completedAt: polledAt,
              errorMessage: null,
            };
            this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
              receivedAtMs: email.receivedAt,
              contentFingerprint,
              persistNow: true,
            });
            this.deps.taskAndRunExecutor.appendRun(launchedRecord);
            executedCount += 1;
            newRuns.push(launchedRecord);
            await adapter.acknowledgeProcessed?.(email.messageId);
            continue;
          }
        }

        // Non-blocking background execution for headless OvernightFactory pipeline:
        // releases `pollingInFlight` immediately instead of stalling for 15 minutes!
        this.deps.persistence.recordProcessedEmailInLedger(email.messageId, polledAt, {
          receivedAtMs: email.receivedAt,
          contentFingerprint,
          persistNow: true,
        });
        if (waitForCompletion) {
          const runRecord = await this.deps.taskAndRunExecutor.executeInboundEmailJob(
            email,
            config,
            secrets,
          );
          executedCount += 1;
          newRuns.push(runRecord);
          if (runRecord.status === "completed") {
            await adapter.acknowledgeProcessed?.(email.messageId);
          }
        } else {
          const queuedRecord = this.deps.taskAndRunExecutor.enqueueInboundEmailJobAsync(
            email,
            config,
            secrets,
            adapter,
          );
          executedCount += 1;
          newRuns.push(queuedRecord);
        }
      }

      this.lastPollAt = polledAt;
      this.lastPollError = null;
      this.deps.persistence.emailProcessedLedger.lastSuccessfulPollAtMs = polledAt;
      void this.deps.persistence.persistEmailProcessedLedger();
      await this.deps.persistence.flushAll();

      return {
        ok: true,
        polledAt,
        fetchedCount: pollResult.messages.length,
        matchedCount,
        executedCount,
        blockedByWhitelistCount,
        skippedDuplicateCount,
        runs: newRuns,
        inboxRecords: newInboxRecords,
        message:
          matchedCount === 0
            ? `已扫描 ${pollResult.messages.length} 封邮件，暂无新的白名单邮件。`
            : `已扫描 ${pollResult.messages.length} 封邮件：受理 ${executedCount} 封，白名单拦截 ${blockedByWhitelistCount} 封。`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastPollAt = polledAt;
      this.lastPollError = msg;
      if (err instanceof BusinessRouteError) {
        throw err;
      }
      throw new BusinessRouteError(502, "OVERNIGHT_POLL_FAILED", msg);
    } finally {
      this.pollingInFlight = false;
    }
  }
}
