import {
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@prismux/core-shared/KeyedLock";
import { assessExtremeHighRiskOperation } from "@prismux/core-shared/chiefExtremeRiskGuard";
import * as MemoryDaemonClient from "../memory/MemoryDaemonClient.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import { isChiefWorkspacePath } from "./chiefWorkspace.ts";

export interface ChiefAsyncTurnReplyTarget {
  readonly kind: "qq_private" | "qq_group" | "email" | "overnight_factory" | "desktop";
  readonly targetId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly senderId?: string | undefined;
  readonly groupName?: string | undefined;
  readonly recipient?: string | undefined;
  readonly subject?: string | undefined;
  readonly inReplyTo?: string | undefined;
}

export interface ChiefPendingTurnRegistration {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly correlationId: string;
  readonly source: string;
  readonly replyTarget: ChiefAsyncTurnReplyTarget;
  readonly registeredAt: number;
}

export interface ChiefPublicTaskStatus {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly status: "queued" | "running" | "completed" | "blocked";
  readonly updatedAt: number;
  readonly publishedByOwner: boolean;
}

const PENDING_TURN_TTL_MS = 30 * 60 * 1_000;
const MAX_PUBLIC_STATUS_ENTRIES = 32;

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export function extractLatestAssistantReplyForRun(
  messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly runId?: string | null | undefined;
    readonly createdAt?: unknown;
  }>,
  runId: string,
): string {
  const byRun = messages.filter(
    (msg) => msg.role === "assistant" && msg.runId === runId && msg.text.trim().length > 0,
  );
  if (byRun.length > 0) {
    return byRun[byRun.length - 1]!.text.trim();
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.text.trim().length > 0) {
      return msg.text.trim();
    }
  }
  return "";
}

export interface ChiefCompletionBridgeService {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly registerAsyncTurn: (
    input: Omit<ChiefPendingTurnRegistration, "registeredAt">,
  ) => Effect.Effect<void>;
  readonly consumeAsyncTurn: (runId: RunId) => Effect.Effect<ChiefPendingTurnRegistration | null>;
  readonly publishPublicStatus: (input: {
    readonly id: string;
    readonly title: string;
    readonly stage: string;
    readonly status: "queued" | "running" | "completed" | "blocked";
    readonly publishedByOwner?: boolean;
  }) => Effect.Effect<ChiefPublicTaskStatus>;
  readonly listPublicStatuses: () => Effect.Effect<ReadonlyArray<ChiefPublicTaskStatus>>;
}

export class ChiefCompletionBridge extends Context.Service<
  ChiefCompletionBridge,
  ChiefCompletionBridgeService
>()("@prismux/server/chief/ChiefCompletionBridge") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const daemonClient = yield* MemoryDaemonClient.MemoryDaemonClient;

  const pendingTurns = new Map<string, ChiefPendingTurnRegistration>();
  const deliveredRunIds = new Set<string>();
  const pushedApprovalRequestIds = new Set<string>();
  const pushedUserInputRequestIds = new Set<string>();
  const publicStatuses = new Map<string, ChiefPublicTaskStatus>();

  const pruneExpiredPending = (now: number) => {
    for (const [key, entry] of pendingTurns.entries()) {
      if (now - entry.registeredAt > PENDING_TURN_TTL_MS) {
        pendingTurns.delete(key);
      }
    }
    if (deliveredRunIds.size > 512) {
      const oldest = Array.from(deliveredRunIds).slice(0, deliveredRunIds.size - 256);
      for (const id of oldest) {
        deliveredRunIds.delete(id);
      }
    }
  };

  const registerAsyncTurn: ChiefCompletionBridgeService["registerAsyncTurn"] = Effect.fn(
    "ChiefCompletionBridge.registerAsyncTurn",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    pruneExpiredPending(now);
    pendingTurns.set(input.runId, {
      ...input,
      registeredAt: now,
    });
  });

  const consumeAsyncTurn: ChiefCompletionBridgeService["consumeAsyncTurn"] = Effect.fn(
    "ChiefCompletionBridge.consumeAsyncTurn",
  )(function* (runId) {
    const existing = pendingTurns.get(runId) ?? null;
    if (existing !== null) {
      pendingTurns.delete(runId);
      deliveredRunIds.add(runId);
    }
    return existing;
  });

  const publishPublicStatus: ChiefCompletionBridgeService["publishPublicStatus"] = Effect.fn(
    "ChiefCompletionBridge.publishPublicStatus",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const cleanId = input.id.trim().slice(0, 80) || `pub-${now}`;
    const entry: ChiefPublicTaskStatus = {
      id: cleanId,
      title: input.title
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 120),
      stage: input.stage
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, 120),
      status: input.status,
      updatedAt: now,
      publishedByOwner: input.publishedByOwner !== false,
    };
    publicStatuses.set(cleanId, entry);
    if (publicStatuses.size > MAX_PUBLIC_STATUS_ENTRIES) {
      const sorted = Array.from(publicStatuses.values()).toSorted(
        (a, b) => a.updatedAt - b.updatedAt,
      );
      for (const stale of sorted.slice(0, publicStatuses.size - MAX_PUBLIC_STATUS_ENTRIES)) {
        publicStatuses.delete(stale.id);
      }
    }
    return entry;
  });

  const listPublicStatuses: ChiefCompletionBridgeService["listPublicStatuses"] = () =>
    Effect.sync(() =>
      Array.from(publicStatuses.values()).toSorted((a, b) => b.updatedAt - a.updatedAt),
    );

  const handle: ChiefCompletionBridgeService["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        const status = event.payload.status;
        if (!TERMINAL_RUN_STATUSES.has(status)) return;
        const runId = event.payload.id;
        if (deliveredRunIds.has(runId)) return;
        const pending = pendingTurns.get(runId);
        if (pending === undefined) return;
        pendingTurns.delete(runId);
        deliveredRunIds.add(runId);

        const records = yield* projections
          .getThreadRecords(event.threadId, ["messages", "runs"])
          .pipe(Effect.orElseSucceed(() => null));
        const replyText =
          records === null ? "" : extractLatestAssistantReplyForRun(records.messages, runId);
        const errorText =
          status === "failed"
            ? "主秘书回合执行失败。"
            : status === "cancelled" || status === "interrupted"
              ? "主秘书回合已被中断或取消。"
              : undefined;

        if (daemonClient.postOwnerDaemonJson !== undefined) {
          yield* daemonClient.postOwnerDaemonJson(
            "/v1/chief/turn-settled",
            {
              threadId: event.threadId,
              runId,
              status,
              correlationId: pending.correlationId,
              source: pending.source,
              replyTarget: pending.replyTarget,
              replyText,
              ...(errorText !== undefined ? { error: errorText } : {}),
            },
            { timeoutMs: 8_000 },
          );
        }
        return;
      }

      if (event.type === "turn-item.updated") {
        const item = event.payload;
        if (
          (item.type !== "approval_request" && item.type !== "user_input_request") ||
          daemonClient.postOwnerDaemonJson === undefined
        ) {
          return;
        }
        const threadShell = yield* projections
          .getThreadShell(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (threadShell === null) return;
        const projectOpt = yield* projects
          .getById(threadShell.projectId, { includeDeleted: true })
          .pipe(Effect.orElseSucceed(() => ({ _tag: "None" as const })));
        if (projectOpt._tag !== "Some" || !isChiefWorkspacePath(projectOpt.value.workspaceRoot)) {
          return;
        }
        const isTerminal =
          item.status === "completed" ||
          item.status === "failed" ||
          item.status === "cancelled" ||
          item.status === "interrupted";
        if (item.type === "approval_request") {
          if (!isTerminal) {
            if (pushedApprovalRequestIds.has(item.requestId)) return;
            pushedApprovalRequestIds.add(item.requestId);
            if (pushedApprovalRequestIds.size > 512) {
              const oldest = Array.from(pushedApprovalRequestIds).slice(0, 256);
              for (const id of oldest) pushedApprovalRequestIds.delete(id);
            }
            const risk = assessExtremeHighRiskOperation({
              title: item.title,
              detail: item.prompt ?? item.reason,
              kind: item.requestKind,
            });
            yield* daemonClient.postOwnerDaemonJson(
              "/v1/chief/approval-requested",
              {
                threadId: event.threadId,
                requestId: item.requestId,
                requestKind: item.requestKind,
                title: item.title ?? null,
                detail: item.prompt ?? item.title ?? "",
                reason: item.reason ?? null,
                isExtremeHighRisk: risk.isExtremeHighRisk,
                riskCategory: risk.category ?? null,
                riskSummary: risk.summaryZh ?? null,
                riskReason: risk.reasonZh ?? null,
              },
              { timeoutMs: 6_000 },
            );
          } else if (pushedApprovalRequestIds.delete(item.requestId)) {
            yield* daemonClient.postOwnerDaemonJson(
              "/v1/chief/approval-resolved",
              {
                threadId: event.threadId,
                requestId: item.requestId,
                status: item.status,
              },
              { timeoutMs: 4_000 },
            );
          }
          return;
        }

        // item.type === "user_input_request": bidirectional sync between Desktop Ask-User panel & Owner QQ DM.
        if (!isTerminal) {
          if (pushedUserInputRequestIds.has(item.requestId)) return;
          pushedUserInputRequestIds.add(item.requestId);
          if (pushedUserInputRequestIds.size > 512) {
            const oldest = Array.from(pushedUserInputRequestIds).slice(0, 256);
            for (const id of oldest) pushedUserInputRequestIds.delete(id);
          }
          const nowMs = yield* Clock.currentTimeMillis;
          yield* daemonClient.postOwnerDaemonJson(
            "/v1/chief/user-input-requested",
            {
              requestId: item.requestId,
              threadId: event.threadId,
              turnId: item.runId,
              projectId: threadShell.projectId,
              title: item.title ?? null,
              questions: item.questions.map((q) => ({
                id: q.id,
                header: q.header,
                question: q.question,
                multiSelect: q.multiSelect === true,
                allowCustom: q.allowCustomAnswer !== false,
                options: q.options.map((opt) => ({
                  label: opt.label,
                  ...(opt.description ? { description: opt.description } : {}),
                })),
              })),
              createdAt: nowMs,
            },
            { timeoutMs: 6_000 },
          );
        } else if (pushedUserInputRequestIds.delete(item.requestId)) {
          yield* daemonClient.postOwnerDaemonJson(
            "/v1/chief/user-input-resolved",
            {
              threadId: event.threadId,
              requestId: item.requestId,
              status: item.status,
            },
            { timeoutMs: 4_000 },
          );
        }
        return;
      }

      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          !TERMINAL_RUN_STATUSES.has(task.status) ||
          daemonClient.postOwnerDaemonJson === undefined
        ) {
          return;
        }
        const parentShell = yield* projections
          .getThreadShell(task.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (parentShell === null) return;
        const projectOpt = yield* projects
          .getById(parentShell.projectId, { includeDeleted: true })
          .pipe(Effect.orElseSucceed(() => ({ _tag: "None" as const })));
        if (projectOpt._tag !== "Some" || !isChiefWorkspacePath(projectOpt.value.workspaceRoot)) {
          return;
        }
        yield* daemonClient.postOwnerDaemonJson(
          "/v1/chief/subagent-settled",
          {
            parentThreadId: task.threadId,
            childThreadId: task.childThreadId,
            taskId: task.id,
            title: task.title ?? null,
            status: task.status,
          },
          { timeoutMs: 4_000 },
        );
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("ChiefCompletionBridge event handler failed", {
            eventType: event.type,
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: ChiefCompletionBridgeService["start"] = Effect.fn("ChiefCompletionBridge.start")(
    function* () {
      const locks = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) => {
          if (
            event.type !== "run.updated" &&
            event.type !== "subagent.updated" &&
            event.type !== "turn-item.updated"
          ) {
            return Effect.void;
          }
          return locks.run(event.threadId, handle(event));
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("ChiefCompletionBridge domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return {
    start,
    handle,
    registerAsyncTurn,
    consumeAsyncTurn,
    publishPublicStatus,
    listPublicStatuses,
  } satisfies ChiefCompletionBridgeService;
});

export const layer = Layer.effect(ChiefCompletionBridge, make);
