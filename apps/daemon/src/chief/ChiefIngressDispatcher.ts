import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHIEF_DELEGATION_POLICY,
  DEFAULT_CHIEF_SECRETARY_NAME,
  isAntigravityProvider,
  parseQqGroupScope,
  type PluginChiefReplyRequest,
  type PluginChiefReplyResult,
} from "@prismux/protocol";
import type { AntigravityPolicyGuard } from "../security/AntigravityPolicyGuard.js";
import type { ChiefThreadManager } from "./ChiefThreadManager.js";
import type {
  CoreChiefBridgeClient,
  CoreChiefDispatchTurnRequest,
} from "./CoreChiefBridgeClient.js";
import type { GroupChatWorkerPool } from "./GroupChatWorkerPool.js";

export type ChiefIngressPriority = 0 | 1 | 2;

export interface ChiefOwnerIngressItem {
  readonly priority: ChiefIngressPriority;
  readonly source: "desktop" | "qq_private" | "email" | "overnight_factory" | "generic";
  readonly text: string;
  readonly senderId?: string | undefined;
  readonly senderLabel?: string | undefined;
  readonly messageId?: string | undefined;
  readonly correlationId: string;
  readonly replyTarget?: CoreChiefDispatchTurnRequest["replyTarget"];
}

export interface ChiefTurnSettledPayload {
  readonly threadId: string;
  readonly runId: string;
  readonly status: string;
  readonly correlationId: string;
  readonly source: string;
  readonly replyTarget?: CoreChiefDispatchTurnRequest["replyTarget"];
  readonly replyText?: string | undefined;
  readonly error?: string | undefined;
}

export interface ChiefApprovalRequestedPayload {
  readonly threadId: string;
  readonly runId?: string | undefined;
  readonly requestId: string;
  readonly requestKind?: string | undefined;
  readonly title?: string | undefined;
  readonly detail?: string | undefined;
  readonly reason?: string | undefined;
  readonly isExtremeHighRisk?: boolean | undefined;
  readonly riskCategory?: string | undefined;
  readonly riskSummary?: string | undefined;
  readonly riskReason?: string | undefined;
  readonly createdAt?: number | undefined;
}

export interface ChiefApprovalResolvedPayload {
  readonly threadId?: string | undefined;
  readonly requestId: string;
  readonly status?: string | undefined;
}

export interface ChiefPendingApprovalItem {
  readonly shortCode: string;
  readonly threadId: string;
  readonly runId?: string | undefined;
  readonly requestId: string;
  readonly requestKind: string;
  readonly title?: string | undefined;
  readonly detail?: string | undefined;
  readonly reason?: string | undefined;
  readonly isExtremeHighRisk: boolean;
  readonly riskCategory?: string | undefined;
  readonly riskSummary?: string | undefined;
  readonly riskReason?: string | undefined;
  readonly createdAt: number;
}

export interface ParsedQqApprovalCommand {
  readonly decision: "accept" | "decline";
  readonly shortCode?: string | undefined;
}

const QQ_APPROVE_CMD_RE =
  /^(?:\/)?(?:批准|同意|通过|放行|允许|确认执行|approve|allow)(?:\s+#?([A-Za-z]\d{2,4}))?[！!。.？?]*$/i;
const QQ_DECLINE_CMD_RE =
  /^(?:\/)?(?:拒绝|不同意|取消|拦截|驳回|禁止|deny|reject|cancel)(?:\s+#?([A-Za-z]\d{2,4}))?[！!。.？?]*$/i;

/**
 * Parses an explicit QQ DM remote approval command (e.g. `批准`, `批准 A101`, `拒绝`, `拒绝 #A101`).
 * Only matches standalone commands so ordinary conversation sentences are never hijacked.
 */
export function parseQqApprovalCommand(text: string): ParsedQqApprovalCommand | null {
  const normalized = text.trim();
  if (normalized.length === 0 || normalized.length > 48) {
    return null;
  }
  const approveMatch = QQ_APPROVE_CMD_RE.exec(normalized);
  if (approveMatch) {
    const code = approveMatch[1]?.toUpperCase();
    return {
      decision: "accept",
      ...(code ? { shortCode: code } : {}),
    };
  }
  const declineMatch = QQ_DECLINE_CMD_RE.exec(normalized);
  if (declineMatch) {
    const code = declineMatch[1]?.toUpperCase();
    return {
      decision: "decline",
      ...(code ? { shortCode: code } : {}),
    };
  }
  return null;
}

export interface ChiefIngressDispatcherOptions {
  readonly chiefManager: ChiefThreadManager;
  readonly coreBridge?: CoreChiefBridgeClient;
  readonly groupPool: GroupChatWorkerPool;
  readonly policyGuard?: AntigravityPolicyGuard;
  readonly ownerDebounceMs?: number;
  readonly dedupTtlMs?: number;
  readonly fallbackOwnerReply?: (request: PluginChiefReplyRequest) => Promise<PluginChiefReplyResult>;
  readonly onPushOwnerOutbound?: (payload: {
    readonly channel: "qq_private" | "email";
    readonly message: string;
    readonly targetId?: string | undefined;
    readonly recipient?: string | undefined;
    readonly subject?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly correlationId?: string | undefined;
    readonly segmented?: boolean | undefined;
    readonly source?: string | undefined;
  }) => Promise<{ readonly ok: boolean; readonly error?: string }>;
}

interface QueuedOwnerTask {
  readonly item: ChiefOwnerIngressItem;
  readonly enqueuedAt: number;
  readonly resolve: (result: PluginChiefReplyResult) => void;
}

const DEFAULT_OWNER_DEBOUNCE_MS = 1_500;
const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1_000;
const MAX_DEDUP_CACHE_ENTRIES = 512;
const PENDING_APPROVAL_TTL_MS = 15 * 60 * 1_000;

/**
 * Dual-lane, non-blocking Chief Ingress Dispatcher.
 *
 * Architecture:
 * - Lane A (`owner_chief`): Priority Mailbox (`P0` Desktop/QQ DM > `P1` Subagent Wakeup > `P2` Email/Cron),
 *   10-minute idempotent deduplication, 1.5s same-source burst debounce, native `apps/server` Chief Main Thread
 *   dispatch with 12s Fast-Ack + async settlement pushback (zero 60s timeout kills!).
 * - Lane B (`qq_group:<gid>`): Physically hard-routed to isolated, tool-less `GroupChatWorkerPool`
 *   with ZERO shared locks against Owner Lane.
 */
export class ChiefIngressDispatcher {
  private readonly chiefManager: ChiefThreadManager;
  private readonly coreBridge?: CoreChiefBridgeClient;
  private readonly groupPool: GroupChatWorkerPool;
  private readonly policyGuard?: AntigravityPolicyGuard;
  private readonly ownerDebounceMs: number;
  private readonly dedupTtlMs: number;
  private readonly fallbackOwnerReply?: (
    request: PluginChiefReplyRequest,
  ) => Promise<PluginChiefReplyResult>;
  private readonly onPushOwnerOutbound?: ChiefIngressDispatcherOptions["onPushOwnerOutbound"];

  private readonly ownerQueue: QueuedOwnerTask[] = [];
  private readonly dedupCache = new Map<string, { readonly seenAt: number; readonly result?: PluginChiefReplyResult }>();
  private readonly pendingApprovals = new Map<string, ChiefPendingApprovalItem>();
  private nextApprovalCodeSeq = 101;
  private ownerProcessing = false;
  private p0DebounceTimer: NodeJS.Timeout | undefined;
  private pendingP0Batch: QueuedOwnerTask[] = [];

  constructor(options: ChiefIngressDispatcherOptions) {
    this.chiefManager = options.chiefManager;
    this.coreBridge = options.coreBridge;
    this.groupPool = options.groupPool;
    this.policyGuard = options.policyGuard;
    this.ownerDebounceMs = Math.max(0, options.ownerDebounceMs ?? DEFAULT_OWNER_DEBOUNCE_MS);
    this.dedupTtlMs = Math.max(1_000, options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS);
    this.fallbackOwnerReply = options.fallbackOwnerReply;
    this.onPushOwnerOutbound = options.onPushOwnerOutbound;
  }

  getPendingQueueDepth(): number {
    return this.ownerQueue.length + this.pendingP0Batch.length + (this.ownerProcessing ? 1 : 0);
  }

  /**
   * Main entry point for `POST /v1/chief/reply` and plugin `askChief`.
   * Physically partitions `qq_group:<gid>` vs `owner_chief` before touching any queue.
   */
  async dispatchPluginReply(request: PluginChiefReplyRequest): Promise<PluginChiefReplyResult> {
    if (parseQqGroupScope(request.callerScope) !== null) {
      return this.groupPool.enqueue(request);
    }
    if (request.callerScope !== "owner_chief") {
      return {
        ok: false,
        reply: "",
        error: `Invalid callerScope "${request.callerScope}".`,
      };
    }

    const message = typeof request.message === "string" ? request.message.trim() : "";
    if (message.length === 0) {
      return { ok: false, reply: "", error: "Inbound message is empty." };
    }

    const source: ChiefOwnerIngressItem["source"] =
      request.channel === "qq_private" ? "qq_private" : "generic";
    const correlationId = request.correlationId?.trim() || `chief-${randomUUID().slice(0, 12)}`;

    // Intercept explicit owner QQ DM remote approval replies (`批准` / `批准 A101` / `拒绝`)
    // immediately BEFORE debounce/queue so an awaiting Chief thread never deadlocks.
    const approvalResult = await this.tryHandleOwnerApprovalCommand(message, source, correlationId);
    if (approvalResult !== null) {
      return approvalResult;
    }

    return this.enqueueOwner({
      priority: 0,
      source,
      text: message,
      senderId: request.senderId,
      senderLabel: request.senderName ?? "主人",
      messageId: request.messageId,
      correlationId,
      ...(source === "qq_private"
        ? {
            replyTarget: {
              kind: "qq_private",
              ...(request.senderId ? { targetId: request.senderId } : {}),
            },
          }
        : {}),
    });
  }

  /**
   * Enqueues an owner-scoped task (`P0` interactive, `P1` subagent wakeup, `P2` whitelisted email/cron).
   */
  enqueueOwner(item: ChiefOwnerIngressItem): Promise<PluginChiefReplyResult> {
    const dedupKey = item.messageId?.trim() || undefined;
    if (dedupKey) {
      this.pruneDedupCache();
      const seen = this.dedupCache.get(dedupKey);
      if (seen !== undefined) {
        return Promise.resolve(
          seen.result ?? {
            ok: true,
            accepted: true,
            reply: "",
            correlationId: item.correlationId,
          },
        );
      }
      this.dedupCache.set(dedupKey, { seenAt: Date.now() });
    }

    return new Promise<PluginChiefReplyResult>((resolve) => {
      const task: QueuedOwnerTask = {
        item,
        enqueuedAt: Date.now(),
        resolve: (result) => {
          if (dedupKey) {
            this.dedupCache.set(dedupKey, { seenAt: Date.now(), result });
          }
          resolve(result);
        },
      };

      // Debounce rapid burst P0 QQ private messages from the owner (e.g. 2-3 bubbles in 1.5s)
      // so the Chief Secretary sees the complete intent in one clean turn.
      if (item.priority === 0 && item.source === "qq_private" && this.ownerDebounceMs > 0) {
        this.pendingP0Batch.push(task);
        if (this.p0DebounceTimer !== undefined) {
          clearTimeout(this.p0DebounceTimer);
        }
        this.p0DebounceTimer = setTimeout(() => {
          this.p0DebounceTimer = undefined;
          this.flushP0DebounceBatch();
        }, this.ownerDebounceMs);
        return;
      }

      this.insertByPriority(task);
      void this.drainOwnerQueue();
    });
  }

  /**
   * Called by Daemon HTTP `POST /v1/chief/turn-settled` when `apps/server` finishes a Chief turn
   * that previously returned a 12s Fast-Ack receipt.
   */
  async handleTurnSettled(payload: ChiefTurnSettledPayload): Promise<{ readonly pushed: boolean; readonly detail: string }> {
    const target = payload.replyTarget;
    if (!target || target.kind === "desktop" || !this.onPushOwnerOutbound) {
      return { pushed: false, detail: "No external outbound target registered." };
    }
    const text =
      payload.replyText?.trim() ||
      (payload.error ? `主秘书处理任务时遇到问题：${payload.error}` : "");
    if (text.length === 0) {
      return { pushed: false, detail: "Settled turn produced no text to push." };
    }

    if (target.kind === "qq_private") {
      const res = await this.onPushOwnerOutbound({
        channel: "qq_private",
        message: text,
        targetId: target.targetId,
        correlationId: payload.correlationId,
        segmented: true,
        source: "chief_async_settled",
      });
      return {
        pushed: res.ok,
        detail: res.ok ? "Pushed async completion reply to owner QQ DM." : (res.error ?? "QQ push failed."),
      };
    }

    if (target.kind === "email" || target.kind === "overnight_factory") {
      const res = await this.onPushOwnerOutbound({
        channel: "email",
        message: text,
        recipient: target.recipient,
        subject: target.subject,
        inReplyTo: target.inReplyTo,
        correlationId: payload.correlationId,
      });
      return {
        pushed: res.ok,
        detail: res.ok ? "Sent async email reply to owner." : (res.error ?? "Email push failed."),
      };
    }

    return { pushed: false, detail: "Unsupported reply target." };
  }

  /**
   * Called by Daemon HTTP `POST /v1/chief/approval-requested` when a Chief Workspace thread pauses
   * on an approval request (typically extreme high-risk operations in Chief full-access mode).
   * Pushes an unsegmented approval card to the owner's whitelisted QQ private chat so the owner
   * can approve or deny directly via QQ DM (`批准` / `拒绝`).
   */
  async handleApprovalRequested(
    payload: ChiefApprovalRequestedPayload,
  ): Promise<{
    readonly accepted: boolean;
    readonly pushed: boolean;
    readonly shortCode?: string;
    readonly detail: string;
  }> {
    this.pruneExpiredApprovals();
    const requestId = typeof payload.requestId === "string" ? payload.requestId.trim() : "";
    const threadId = typeof payload.threadId === "string" ? payload.threadId.trim() : "";
    if (!requestId || !threadId) {
      return { accepted: false, pushed: false, detail: "Missing threadId or requestId." };
    }
    const existing = this.pendingApprovals.get(requestId);
    if (existing) {
      return {
        accepted: true,
        pushed: false,
        shortCode: existing.shortCode,
        detail: "Approval already registered.",
      };
    }

    const shortCode = `A${this.nextApprovalCodeSeq}`;
    this.nextApprovalCodeSeq = this.nextApprovalCodeSeq >= 999 ? 101 : this.nextApprovalCodeSeq + 1;

    const item: ChiefPendingApprovalItem = {
      shortCode,
      threadId,
      ...(payload.runId ? { runId: payload.runId } : {}),
      requestId,
      requestKind: payload.requestKind?.trim() || "command",
      ...(payload.title ? { title: payload.title } : {}),
      ...(payload.detail ? { detail: payload.detail } : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
      isExtremeHighRisk: payload.isExtremeHighRisk !== false,
      ...(payload.riskCategory ? { riskCategory: payload.riskCategory } : {}),
      ...(payload.riskSummary ? { riskSummary: payload.riskSummary } : {}),
      ...(payload.riskReason ? { riskReason: payload.riskReason } : {}),
      createdAt: typeof payload.createdAt === "number" ? payload.createdAt : Date.now(),
    };
    this.pendingApprovals.set(requestId, item);

    if (!this.onPushOwnerOutbound) {
      return {
        accepted: true,
        pushed: false,
        shortCode,
        detail: "Approval recorded; QQ outbound handler unavailable.",
      };
    }

    const slot = this.chiefManager.getSlot();
    const secretaryName = slot.secretaryName?.trim() || DEFAULT_CHIEF_SECRETARY_NAME;
    const rawDetail = (item.detail || item.title || item.reason || "待确认的高危操作").trim();
    const compactDetail =
      rawDetail.length > 400 ? `${rawDetail.slice(0, 397)}...` : rawDetail;
    const headline = item.isExtremeHighRisk
      ? `【${secretaryName} · 极度高危操作审批 #${shortCode}】`
      : `【${secretaryName} · 权限审批请求 #${shortCode}】`;
    const lines = [
      headline,
      `触发原因：${item.riskSummary || item.reason || "命中高危操作安全护栏"}`,
      ...(item.riskReason ? [`安全说明：${item.riskReason}`] : []),
      `待执行操作：${compactDetail}`,
      "请直接回复指令：",
      `· 回复「批准」或「批准 ${shortCode}」→ 放行执行`,
      `· 回复「拒绝」或「拒绝 ${shortCode}」→ 拦截取消`,
      "（也可直接在 Prismux 桌面端输入框上方审批框操作）",
    ];

    const pushRes = await this.onPushOwnerOutbound({
      channel: "qq_private",
      message: lines.join("\n"),
      correlationId: requestId,
      segmented: false,
      source: "chief_extreme_approval",
    });

    return {
      accepted: true,
      pushed: pushRes.ok,
      shortCode,
      detail: pushRes.ok
        ? `Pushed approval card #${shortCode} to owner QQ DM.`
        : (pushRes.error ?? "QQ approval push failed."),
    };
  }

  handleApprovalResolved(payload: ChiefApprovalResolvedPayload): { readonly removed: boolean } {
    const requestId = typeof payload.requestId === "string" ? payload.requestId.trim() : "";
    if (!requestId) {
      return { removed: false };
    }
    return { removed: this.pendingApprovals.delete(requestId) };
  }

  listPendingApprovals(): ChiefPendingApprovalItem[] {
    this.pruneExpiredApprovals();
    return Array.from(this.pendingApprovals.values()).toSorted((a, b) => b.createdAt - a.createdAt);
  }

  private async tryHandleOwnerApprovalCommand(
    message: string,
    source: ChiefOwnerIngressItem["source"],
    correlationId: string,
  ): Promise<PluginChiefReplyResult | null> {
    this.pruneExpiredApprovals();
    if (this.pendingApprovals.size === 0) {
      return null;
    }
    const parsed = parseQqApprovalCommand(message);
    if (!parsed) {
      return null;
    }
    // Outside qq_private, only honor commands with an explicit shortCode to avoid colliding with desktop text.
    if (source !== "qq_private" && !parsed.shortCode) {
      return null;
    }

    const slot = this.chiefManager.getSlot();
    const secretaryName = slot.secretaryName?.trim() || DEFAULT_CHIEF_SECRETARY_NAME;
    const active = this.listPendingApprovals();
    const target = parsed.shortCode
      ? active.find((item) => item.shortCode.toUpperCase() === parsed.shortCode)
      : active[0];

    if (!target) {
      const codes = active.map((item) => `#${item.shortCode}`).join("、");
      return {
        ok: true,
        accepted: true,
        fastAck: false,
        reply: `未找到编号为 #${parsed.shortCode} 的待审批高危操作。当前待审批编号：${codes}。`,
        correlationId,
        secretaryName,
        provider: slot.activeProvider,
        model: slot.model,
      };
    }

    if (!this.coreBridge?.isConfigured()) {
      return {
        ok: false,
        accepted: false,
        reply: `无法执行远程审批（#${target.shortCode}）：核心服务端桥接未连接，请在桌面端审批框中操作。`,
        correlationId,
        secretaryName,
        provider: slot.activeProvider,
        model: slot.model,
        error: "Core chief bridge is not configured.",
      };
    }

    const decision = parsed.decision;
    const res = await this.coreBridge.respondChiefApproval({
      threadId: target.threadId,
      requestId: target.requestId,
      decision,
      feedback:
        decision === "accept"
          ? `经主人 QQ 私聊远程批准（#${target.shortCode}）`
          : `经主人 QQ 私聊远程拒绝（#${target.shortCode}）`,
    });

    if (!res.ok) {
      return {
        ok: false,
        accepted: false,
        reply: `远程审批 #${target.shortCode} 提交失败：${res.error ?? "核心服务端响应失败"}，请检查桌面端审批框。`,
        correlationId,
        secretaryName,
        provider: slot.activeProvider,
        model: slot.model,
        error: res.error,
      };
    }

    this.pendingApprovals.delete(target.requestId);
    const remainingCount = this.pendingApprovals.size;
    const suffix =
      remainingCount > 0 ? `（还有 ${remainingCount} 条待审批操作）` : "";
    return {
      ok: true,
      accepted: true,
      fastAck: false,
      reply:
        decision === "accept"
          ? `✅ 已批准高危操作（#${target.shortCode}），${secretaryName}已恢复执行！${suffix}`
          : `🛑 已拒绝高危操作（#${target.shortCode}），已安全拦截并通知${secretaryName}。${suffix}`,
      correlationId,
      threadId: target.threadId,
      secretaryName,
      provider: slot.activeProvider,
      model: slot.model,
    };
  }

  private pruneExpiredApprovals(): void {
    const now = Date.now();
    for (const [key, entry] of this.pendingApprovals.entries()) {
      if (now - entry.createdAt > PENDING_APPROVAL_TTL_MS) {
        this.pendingApprovals.delete(key);
      }
    }
  }

  private flushP0DebounceBatch(): void {
    if (this.pendingP0Batch.length === 0) return;
    const batch = this.pendingP0Batch.splice(0, this.pendingP0Batch.length);
    if (batch.length === 1) {
      this.insertByPriority(batch[0]!);
    } else {
      const last = batch[batch.length - 1]!;
      const mergedText = batch.map((b) => b.item.text).join("\n");
      const mergedTask: QueuedOwnerTask = {
        enqueuedAt: batch[0]!.enqueuedAt,
        item: {
          ...last.item,
          text: mergedText,
        },
        resolve: (result) => {
          for (let i = 0; i < batch.length; i += 1) {
            if (i === batch.length - 1) {
              batch[i]!.resolve(result);
            } else {
              batch[i]!.resolve({
                ok: true,
                accepted: true,
                reply: "",
                correlationId: last.item.correlationId,
              });
            }
          }
        },
      };
      this.insertByPriority(mergedTask);
    }
    void this.drainOwnerQueue();
  }

  private insertByPriority(task: QueuedOwnerTask): void {
    const idx = this.ownerQueue.findIndex((existing) => existing.item.priority > task.item.priority);
    if (idx === -1) {
      this.ownerQueue.push(task);
    } else {
      this.ownerQueue.splice(idx, 0, task);
    }
  }

  private async drainOwnerQueue(): Promise<void> {
    if (this.ownerProcessing) return;
    this.ownerProcessing = true;
    try {
      while (this.ownerQueue.length > 0) {
        const next = this.ownerQueue.shift()!;
        try {
          const result = await this.executeOwnerItem(next.item);
          next.resolve(result);
        } catch (error: unknown) {
          next.resolve({
            ok: false,
            reply: "",
            correlationId: next.item.correlationId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.ownerProcessing = false;
    }
  }

  private async executeOwnerItem(item: ChiefOwnerIngressItem): Promise<PluginChiefReplyResult> {
    const slot = this.chiefManager.getSlot();
    const secretaryName = slot.secretaryName?.trim() || DEFAULT_CHIEF_SECRETARY_NAME;
    const provider = slot.activeProvider;
    const model = slot.model;

    // 1. Enforce 2026-12-01 Section 6 policy guard (Switch A third-party model lock, owner verification).
    if (isAntigravityProvider(provider) && this.policyGuard) {
      const callerKind =
        item.source === "qq_private"
          ? "secretary_qq"
          : item.source === "email"
            ? "secretary_gmail"
            : item.source === "overnight_factory"
              ? "overnight_factory"
              : "human_desktop";
      const decision = this.policyGuard.evaluateDispatch({
        callerKind,
        targetProvider: provider,
        ...(model ? { targetModelId: model } : {}),
        callerScope: "owner_chief",
        ownerVerified: true,
      });
      if (!decision.allowed) {
        return {
          ok: false,
          reply: "",
          secretaryName,
          provider,
          model,
          correlationId: item.correlationId,
          error: `${decision.reasonCode ?? decision.code ?? "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED"}: ${decision.reason}`,
        };
      }
    }

    // 2. Primary native path: dispatch to `apps/server` persistent Chief Main Thread
    //    (mounts full Prismux MCP + ChiefChannelToolkit + native subagent delegation!).
    if (this.coreBridge?.isConfigured()) {
      const policy = this.chiefManager.getUnifiedPolicy();
      const waitTimeoutMs = Math.max(
        1_000,
        policy.delegation.fastAckTimeoutMs ?? DEFAULT_CHIEF_DELEGATION_POLICY.fastAckTimeoutMs,
      );

      const response = await this.coreBridge.dispatchTurn({
        text: item.text,
        source: item.source,
        correlationId: item.correlationId,
        senderLabel: item.senderLabel,
        waitTimeoutMs,
        mode: item.priority === 0 ? "auto" : "queue",
        preferredThreadId: slot.serverThreadId,
        secretaryName,
        provider,
        model,
        reasoningEffort: slot.reasoningEffort,
        workspaceRoot: this.chiefManager.workspacePath,
        replyTarget: item.replyTarget,
      });

      if (response.projectId && response.threadId) {
        this.chiefManager.updateServerBinding({
          serverEnvironmentId: response.environmentId,
          serverProjectId: response.projectId,
          serverThreadId: response.threadId,
        });
      }

      if (response.ok) {
        if (response.settled) {
          return {
            ok: true,
            accepted: true,
            fastAck: false,
            reply: response.replyText?.trim() || "已处理完成。",
            correlationId: item.correlationId,
            threadId: response.threadId,
            runId: response.runId,
            secretaryName,
            provider,
            model,
          };
        }
        // Fast-Ack triggered: keep QQ/Email responsive and let ChiefCompletionBridge push back async!
        return {
          ok: true,
          accepted: true,
          fastAck: true,
          reply: `收到，${secretaryName}已接手并正在调度处理中，稍后完成后会自动把结果推给你。`,
          correlationId: item.correlationId,
          threadId: response.threadId,
          runId: response.runId,
          secretaryName,
          provider,
          model,
        };
      }

      // If apps/server is temporarily unreachable, fall through only when fallback runner exists;
      // otherwise surface clear diagnostic.
      if (!this.fallbackOwnerReply) {
        return {
          ok: false,
          reply: "",
          secretaryName,
          provider,
          model,
          correlationId: item.correlationId,
          error: response.error ?? "无法连接 Prismux 核心编排服务端。",
        };
      }
    }

    // 3. Standalone headless fallback (e.g. unit tests or daemon started without apps/server).
    if (this.fallbackOwnerReply) {
      return this.fallbackOwnerReply({
        callerScope: "owner_chief",
        message: item.text,
        channel: item.source === "qq_private" ? "qq_private" : "generic",
        senderId: item.senderId,
        senderName: item.senderLabel,
        messageId: item.messageId,
        correlationId: item.correlationId,
      });
    }

    return {
      ok: false,
      reply: "",
      secretaryName,
      provider,
      model,
      correlationId: item.correlationId,
      error: "主秘书编排通道尚未就绪（apps/server 未连接）。",
    };
  }

  private pruneDedupCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.dedupCache.entries()) {
      if (now - entry.seenAt > this.dedupTtlMs) {
        this.dedupCache.delete(key);
      }
    }
    if (this.dedupCache.size > MAX_DEDUP_CACHE_ENTRIES) {
      const oldest = Array.from(this.dedupCache.keys()).slice(
        0,
        this.dedupCache.size - MAX_DEDUP_CACHE_ENTRIES / 2,
      );
      for (const k of oldest) {
        this.dedupCache.delete(k);
      }
    }
  }
}
