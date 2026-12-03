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
