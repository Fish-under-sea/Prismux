import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
  ThreadTag,
} from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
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
import { CHIEF_MANAGED_THREAD_TAG, isChiefWorkspacePath } from "./chiefWorkspace.ts";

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

export interface ChiefDelegatedRunRegistration {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly projectTitle?: string | undefined;
  readonly threadTitle?: string | undefined;
  readonly parentThreadId: ThreadId;
  readonly correlationId?: string | undefined;
  readonly source?: string | undefined;
  readonly replyTarget?: ChiefAsyncTurnReplyTarget | undefined;
}

export interface ChiefPublicTaskStatus {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly status: "queued" | "running" | "completed" | "blocked";
  readonly updatedAt: number;
  readonly publishedByOwner: boolean;
}

const PENDING_TURN_TTL_MS = 4 * 60 * 60 * 1_000;
const MAX_PUBLIC_STATUS_ENTRIES = 32;
const TURN_SETTLED_POST_TIMEOUT_MS = 30_000;

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

interface InternalPendingTurnEntry extends ChiefPendingTurnRegistration {
  syncWaitActive: boolean;
  settledWhileWaiting?:
    | {
        readonly status: string;
        readonly threadId: ThreadId;
        readonly runId: RunId;
      }
    | undefined;
}

function continuationParentRunIds(run: OrchestrationV2Run): ReadonlyArray<RunId> {
  const parents: RunId[] = [];
  if (run.restartContinuationOfRunId !== undefined) parents.push(run.restartContinuationOfRunId);
  if (run.manualContinuationOfRunId !== undefined) parents.push(run.manualContinuationOfRunId);
  if (run.usageLimitContinuationOfRunId !== undefined) {
    parents.push(run.usageLimitContinuationOfRunId);
  }
  return parents;
}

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

export interface ChiefManagedThreadRegistration {
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly projectTitle?: string | undefined;
  readonly threadTitle?: string | undefined;
  readonly parentThreadId: ThreadId;
}

export interface ChiefCompletionBridgeService {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly registerAsyncTurn: (
    input: Omit<ChiefPendingTurnRegistration, "registeredAt">,
  ) => Effect.Effect<void>;
  readonly beginSyncWaitTurn: (
    input: Omit<ChiefPendingTurnRegistration, "registeredAt">,
  ) => Effect.Effect<void>;
  readonly releaseSyncWaitTurn: (runId: RunId) => Effect.Effect<void>;
  readonly ensureRunReplyTarget: (
    input: Omit<ChiefPendingTurnRegistration, "registeredAt">,
  ) => Effect.Effect<boolean>;
  readonly consumeAsyncTurn: (runId: RunId) => Effect.Effect<ChiefPendingTurnRegistration | null>;
  readonly registerDelegatedRun: (input: ChiefDelegatedRunRegistration) => Effect.Effect<boolean>;
  readonly registerManagedThread: (input: ChiefManagedThreadRegistration) => Effect.Effect<void>;
  readonly unregisterManagedThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly listManagedThreadIds: () => Effect.Effect<ReadonlySet<ThreadId>>;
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

  const pendingTurns = new Map<string, InternalPendingTurnEntry>();
  const continuationOriginByRunId = new Map<string, string>();
  const deliveredRunIds = new Set<string>();
  const delegatedRuns = new Map<
    string,
    {
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly projectId: string;
      readonly projectTitle?: string | undefined;
      readonly threadTitle?: string | undefined;
      readonly parentThreadId: ThreadId;
      readonly correlationId: string;
      readonly source: string;
      readonly replyTarget: ChiefAsyncTurnReplyTarget;
      readonly registeredAt: number;
    }
  >();
  const delegatedOriginByRunId = new Map<string, string>();
  const deliveredDelegatedRunIds = new Set<string>();
  const managedThreads = new Map<
    ThreadId,
    ChiefManagedThreadRegistration & { readonly managedAt: number }
  >();
  const lastExternalReplyTargetByThread = new Map<
    string,
    {
      readonly replyTarget: ChiefAsyncTurnReplyTarget;
      readonly correlationId: string;
      readonly source: string;
      readonly updatedAt: number;
    }
  >();
  const pendingSubagentWakeupByThread = new Map<
    string,
    {
      readonly replyTarget: ChiefAsyncTurnReplyTarget;
      readonly correlationId: string;
      readonly source: string;
      readonly createdAt: number;
    }
  >();
  const pushedApprovalRequestIds = new Set<string>();
  const pushedUserInputRequestIds = new Set<string>();
  const publicStatuses = new Map<string, ChiefPublicTaskStatus>();

  const rememberExternalReplyTarget = (
    threadId: ThreadId,
    replyTarget: ChiefAsyncTurnReplyTarget,
    correlationId: string,
    source: string,
    now: number,
  ) => {
    if (replyTarget.kind === "desktop") return;
    lastExternalReplyTargetByThread.set(threadId, {
      replyTarget,
      correlationId,
      source,
      updatedAt: now,
    });
  };

  const readRecentExternalReplyTarget = (threadId: ThreadId, now: number) => {
    const remembered = lastExternalReplyTargetByThread.get(threadId);
    if (remembered === undefined) return null;
    if (now - remembered.updatedAt > PENDING_TURN_TTL_MS) {
      lastExternalReplyTargetByThread.delete(threadId);
      return null;
    }
    return remembered;
  };

  const pruneExpiredPending = (now: number) => {
    for (const [key, entry] of pendingTurns.entries()) {
      if (now - entry.registeredAt > PENDING_TURN_TTL_MS) {
        pendingTurns.delete(key);
      }
    }
    if (continuationOriginByRunId.size > 512) {
      const oldest = Array.from(continuationOriginByRunId.keys()).slice(
        0,
        continuationOriginByRunId.size - 256,
      );
      for (const id of oldest) {
        continuationOriginByRunId.delete(id);
      }
    }
    if (deliveredRunIds.size > 512) {
      const oldest = Array.from(deliveredRunIds).slice(0, deliveredRunIds.size - 256);
      for (const id of oldest) {
        deliveredRunIds.delete(id);
      }
    }
    for (const [key, entry] of delegatedRuns.entries()) {
      if (now - entry.registeredAt > PENDING_TURN_TTL_MS) {
        delegatedRuns.delete(key);
      }
    }
    if (delegatedOriginByRunId.size > 512) {
      const oldest = Array.from(delegatedOriginByRunId.keys()).slice(
        0,
        delegatedOriginByRunId.size - 256,
      );
      for (const id of oldest) {
        delegatedOriginByRunId.delete(id);
      }
    }
    if (deliveredDelegatedRunIds.size > 512) {
      const oldest = Array.from(deliveredDelegatedRunIds).slice(
        0,
        deliveredDelegatedRunIds.size - 256,
      );
      for (const id of oldest) {
        deliveredDelegatedRunIds.delete(id);
      }
    }
    for (const [tid, entry] of lastExternalReplyTargetByThread.entries()) {
      if (now - entry.updatedAt > PENDING_TURN_TTL_MS) {
        lastExternalReplyTargetByThread.delete(tid);
      }
    }
    for (const [tid, entry] of pendingSubagentWakeupByThread.entries()) {
      if (now - entry.createdAt > 15 * 60_000) {
        pendingSubagentWakeupByThread.delete(tid);
      }
    }
  };

  const resolveOrInheritDelegatedForRun = (run: OrchestrationV2Run, now: number) => {
    const direct = delegatedRuns.get(run.id);
    if (direct !== undefined) return direct;
    for (const parentId of continuationParentRunIds(run)) {
      const originId = delegatedOriginByRunId.get(parentId) ?? parentId;
      const inherited = delegatedRuns.get(parentId) ?? delegatedRuns.get(originId);
      if (inherited !== undefined) {
        delegatedOriginByRunId.set(run.id, originId);
        const childEntry = {
          ...inherited,
          runId: run.id,
          registeredAt: now,
        };
        delegatedRuns.set(run.id, childEntry);
        return childEntry;
      }
    }
    return undefined;
  };

  const clearDelegatedChain = (runId: string) => {
    const originId = delegatedOriginByRunId.get(runId) ?? runId;
    deliveredDelegatedRunIds.add(runId);
    deliveredDelegatedRunIds.add(originId);
    delegatedRuns.delete(runId);
    delegatedRuns.delete(originId);
    for (const [childId, mappedOrigin] of delegatedOriginByRunId.entries()) {
      if (mappedOrigin === originId) {
        delegatedRuns.delete(childId);
        deliveredDelegatedRunIds.add(childId);
      }
    }
  };

  const deliverDelegatedRunSettled = Effect.fn("ChiefCompletionBridge.deliverDelegatedRunSettled")(
    function* (
      entry: NonNullable<ReturnType<typeof delegatedRuns.get>>,
      settled: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly status: string;
      },
    ) {
      if (deliveredDelegatedRunIds.has(settled.runId)) {
        delegatedRuns.delete(settled.runId);
        return;
      }
      clearDelegatedChain(settled.runId);

      const records = yield* projections
        .getThreadRecords(settled.threadId, ["messages", "runs"])
        .pipe(Effect.orElseSucceed(() => null));
      let summary =
        records === null ? "" : extractLatestAssistantReplyForRun(records.messages, settled.runId);
      if (summary.length === 0 && settled.status === "completed") {
        const itemRecords = yield* projections
          .getThreadRecords(settled.threadId, ["turnItems"], {
            turnItemRunIds: [settled.runId],
            turnItemTypes: ["assistant_message"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const assistantItems = (itemRecords?.turnItems ?? []).filter(
          (
            item,
          ): item is Extract<
            typeof itemRecords extends null
              ? never
              : NonNullable<typeof itemRecords>["turnItems"][number],
            { readonly type: "assistant_message" }
          > =>
            item.type === "assistant_message" &&
            typeof item.text === "string" &&
            item.text.trim().length > 0,
        );
        if (assistantItems.length > 0) {
          summary = assistantItems[assistantItems.length - 1]!.text.trim();
        }
      }
      if (summary.length > 2_000) {
        summary = `${summary.slice(0, 1_400)}\n…\n${summary.slice(-450)}`;
      }
      if (daemonClient.postOwnerDaemonJson !== undefined) {
        const payload = {
          kind: "cross_workspace_thread" as const,
          parentThreadId: entry.parentThreadId,
          childThreadId: settled.threadId,
          childProjectId: entry.projectId,
          ...(entry.projectTitle ? { childProjectTitle: entry.projectTitle } : {}),
          runId: settled.runId,
          taskId: settled.runId,
          title: entry.threadTitle ?? null,
          status: settled.status,
          summary,
          correlationId: entry.correlationId,
          source: entry.source,
          replyTarget: entry.replyTarget,
        };
        const firstAttempt = yield* daemonClient.postOwnerDaemonJson(
          "/v1/chief/subagent-settled",
          payload,
          { timeoutMs: TURN_SETTLED_POST_TIMEOUT_MS },
        );
        if (!firstAttempt.ok) {
          yield* Effect.logWarning(
            "ChiefCompletionBridge delegated cross-workspace subagent-settled push failed; retrying once",
            {
              threadId: settled.threadId,
              runId: settled.runId,
              status: firstAttempt.status,
            },
          );
          yield* Effect.sleep(Duration.millis(1_500));
          yield* daemonClient.postOwnerDaemonJson("/v1/chief/subagent-settled", payload, {
            timeoutMs: TURN_SETTLED_POST_TIMEOUT_MS,
          });
        }
      }
    },
  );

  const resolveOrInheritPendingForRun = (
    run: OrchestrationV2Run,
    now: number,
  ): InternalPendingTurnEntry | undefined => {
    const direct = pendingTurns.get(run.id);
    if (direct !== undefined) {
      return direct;
    }
    for (const parentId of continuationParentRunIds(run)) {
      const originId = continuationOriginByRunId.get(parentId) ?? parentId;
      const inherited = pendingTurns.get(parentId) ?? pendingTurns.get(originId);
      if (inherited !== undefined) {
        continuationOriginByRunId.set(run.id, originId);
        const childEntry: InternalPendingTurnEntry = {
          ...inherited,
          runId: run.id,
          registeredAt: now,
          settledWhileWaiting: undefined,
        };
        pendingTurns.set(run.id, childEntry);
        return childEntry;
      }
    }
    return undefined;
  };

  const refreshPendingTtlForThreadOrRun = (
    threadId: ThreadId,
    runId: RunId | null | undefined,
    now: number,
  ) => {
    if (runId != null) {
      const entry = pendingTurns.get(runId);
      if (entry !== undefined) {
        pendingTurns.set(runId, { ...entry, registeredAt: now });
        return;
      }
      const originId = continuationOriginByRunId.get(runId);
      if (originId !== undefined) {
        const originEntry = pendingTurns.get(originId);
        if (originEntry !== undefined) {
          pendingTurns.set(originId, { ...originEntry, registeredAt: now });
          return;
        }
      }
    }
    for (const [key, entry] of pendingTurns.entries()) {
      if (entry.threadId === threadId) {
        pendingTurns.set(key, { ...entry, registeredAt: now });
      }
    }
  };

  const clearPendingChain = (runId: string) => {
    const originId = continuationOriginByRunId.get(runId) ?? runId;
    deliveredRunIds.add(runId);
    deliveredRunIds.add(originId);
    pendingTurns.delete(runId);
    pendingTurns.delete(originId);
    for (const [childId, mappedOrigin] of continuationOriginByRunId.entries()) {
      if (mappedOrigin === originId) {
        pendingTurns.delete(childId);
        deliveredRunIds.add(childId);
      }
    }
  };

  const deliverTurnSettled = Effect.fn("ChiefCompletionBridge.deliverTurnSettled")(function* (
    pending: InternalPendingTurnEntry,
    settled: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: string;
    },
  ) {
    if (deliveredRunIds.has(settled.runId)) {
      pendingTurns.delete(settled.runId);
      return;
    }
    clearPendingChain(settled.runId);

    const records = yield* projections
      .getThreadRecords(settled.threadId, ["messages", "runs"])
      .pipe(Effect.orElseSucceed(() => null));
    let replyText =
      records === null ? "" : extractLatestAssistantReplyForRun(records.messages, settled.runId);
    if (replyText.length === 0 && settled.status === "completed") {
      const itemRecords = yield* projections
        .getThreadRecords(settled.threadId, ["turnItems"], {
          turnItemRunIds: [settled.runId],
          turnItemTypes: ["assistant_message"],
        })
        .pipe(Effect.orElseSucceed(() => null));
      const assistantItems = (itemRecords?.turnItems ?? []).filter(
        (
          item,
        ): item is Extract<
          typeof itemRecords extends null
            ? never
            : NonNullable<typeof itemRecords>["turnItems"][number],
          { readonly type: "assistant_message" }
        > =>
          item.type === "assistant_message" &&
          typeof item.text === "string" &&
          item.text.trim().length > 0,
      );
      if (assistantItems.length > 0) {
        replyText = assistantItems[assistantItems.length - 1]!.text.trim();
      }
    }
    const errorText =
      settled.status === "failed"
        ? "主秘书回合执行失败。"
        : settled.status === "cancelled" || settled.status === "interrupted"
          ? "主秘书回合已被中断或取消。"
          : undefined;

    if (daemonClient.postOwnerDaemonJson !== undefined) {
      const payload = {
        threadId: settled.threadId,
        runId: settled.runId,
        status: settled.status,
        correlationId: pending.correlationId,
        source: pending.source,
        replyTarget: pending.replyTarget,
        replyText,
        ...(errorText !== undefined ? { error: errorText } : {}),
      };
      const firstAttempt = yield* daemonClient.postOwnerDaemonJson(
        "/v1/chief/turn-settled",
        payload,
        { timeoutMs: TURN_SETTLED_POST_TIMEOUT_MS },
      );
      if (!firstAttempt.ok) {
        yield* Effect.logWarning("ChiefCompletionBridge turn-settled push failed; retrying once", {
          threadId: settled.threadId,
          runId: settled.runId,
          status: firstAttempt.status,
        });
        yield* Effect.sleep(Duration.millis(1_500));
        const retryAttempt = yield* daemonClient.postOwnerDaemonJson(
          "/v1/chief/turn-settled",
          payload,
          { timeoutMs: TURN_SETTLED_POST_TIMEOUT_MS },
        );
        if (!retryAttempt.ok) {
          yield* Effect.logWarning("ChiefCompletionBridge turn-settled retry failed", {
            threadId: settled.threadId,
            runId: settled.runId,
            status: retryAttempt.status,
          });
        }
      }
    }
  });

  const registerAsyncTurn: ChiefCompletionBridgeService["registerAsyncTurn"] = Effect.fn(
    "ChiefCompletionBridge.registerAsyncTurn",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    pruneExpiredPending(now);
    rememberExternalReplyTarget(
      input.threadId,
      input.replyTarget,
      input.correlationId,
      input.source,
      now,
    );
    const existing = pendingTurns.get(input.runId);
    pendingTurns.set(input.runId, {
      ...input,
      registeredAt: now,
      syncWaitActive: false,
      ...(existing?.settledWhileWaiting !== undefined
        ? { settledWhileWaiting: existing.settledWhileWaiting }
        : {}),
    });
  });

  const beginSyncWaitTurn: ChiefCompletionBridgeService["beginSyncWaitTurn"] = Effect.fn(
    "ChiefCompletionBridge.beginSyncWaitTurn",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    pruneExpiredPending(now);
    rememberExternalReplyTarget(
      input.threadId,
      input.replyTarget,
      input.correlationId,
      input.source,
      now,
    );
    deliveredRunIds.delete(input.runId);
    pendingTurns.set(input.runId, {
      ...input,
      registeredAt: now,
      syncWaitActive: true,
    });
  });

  const releaseSyncWaitTurn: ChiefCompletionBridgeService["releaseSyncWaitTurn"] = Effect.fn(
    "ChiefCompletionBridge.releaseSyncWaitTurn",
  )(function* (runId) {
    const existing = pendingTurns.get(runId);
    if (existing === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const updated: InternalPendingTurnEntry = {
      ...existing,
      registeredAt: now,
      syncWaitActive: false,
    };
    pendingTurns.set(runId, updated);
    if (updated.settledWhileWaiting !== undefined) {
      yield* deliverTurnSettled(updated, updated.settledWhileWaiting);
      return;
    }
    // Check if any continuation child already inherited and settled while waiting.
    for (const [childId, originId] of continuationOriginByRunId.entries()) {
      if (originId !== runId) continue;
      const childEntry = pendingTurns.get(childId);
      if (childEntry === undefined) continue;
      const updatedChild: InternalPendingTurnEntry = {
        ...childEntry,
        registeredAt: now,
        syncWaitActive: false,
      };
      pendingTurns.set(childId, updatedChild);
      if (updatedChild.settledWhileWaiting !== undefined) {
        yield* deliverTurnSettled(updatedChild, updatedChild.settledWhileWaiting);
        return;
      }
    }
  });

  const ensureRunReplyTarget: ChiefCompletionBridgeService["ensureRunReplyTarget"] = Effect.fn(
    "ChiefCompletionBridge.ensureRunReplyTarget",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    pruneExpiredPending(now);
    rememberExternalReplyTarget(
      input.threadId,
      input.replyTarget,
      input.correlationId,
      input.source,
      now,
    );
    if (deliveredRunIds.has(input.runId)) {
      return false;
    }
    const existing = pendingTurns.get(input.runId);
    if (existing !== undefined) {
      pendingTurns.set(input.runId, { ...existing, registeredAt: now });
      return false;
    }
    pendingTurns.set(input.runId, {
      ...input,
      registeredAt: now,
      syncWaitActive: false,
    });
    return true;
  });

  const consumeAsyncTurn: ChiefCompletionBridgeService["consumeAsyncTurn"] = Effect.fn(
    "ChiefCompletionBridge.consumeAsyncTurn",
  )(function* (runId) {
    const existing = pendingTurns.get(runId) ?? null;
    if (existing !== null) {
      clearPendingChain(runId);
    }
    return existing;
  });

  const registerManagedThread: ChiefCompletionBridgeService["registerManagedThread"] = Effect.fn(
    "ChiefCompletionBridge.registerManagedThread",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    managedThreads.set(input.threadId, { ...input, managedAt: now });
    if (managedThreads.size > 256) {
      const oldest = Array.from(managedThreads.keys()).slice(0, managedThreads.size - 128);
      for (const tid of oldest) managedThreads.delete(tid);
    }
    // 持久化写入 `chief-managed` 线程标签，重启后仍能准确区分“主秘书创建/管辖的跨工作区会话”与“用户手动创建的会话”。
    if (typeof engine.dispatch === "function") {
      yield* engine
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`chief:tag:${input.threadId}:${now}`),
          threadId: input.threadId,
          tag: ThreadTag.make(CHIEF_MANAGED_THREAD_TAG),
          tagged: true,
        })
        .pipe(Effect.ignore);
    }
  });

  const unregisterManagedThread: ChiefCompletionBridgeService["unregisterManagedThread"] = (
    threadId,
  ) =>
    Effect.sync(() => {
      managedThreads.delete(threadId);
      lastExternalReplyTargetByThread.delete(threadId);
      pendingSubagentWakeupByThread.delete(threadId);
      for (const [runId, entry] of delegatedRuns.entries()) {
        if (entry.threadId === threadId) {
          delegatedRuns.delete(runId);
        }
      }
      for (const [runId, entry] of pendingTurns.entries()) {
        if (entry.threadId === threadId) {
          pendingTurns.delete(runId);
        }
      }
    });

  const listManagedThreadIds: ChiefCompletionBridgeService["listManagedThreadIds"] = () =>
    Effect.sync(() => new Set<ThreadId>(managedThreads.keys()));

  const registerDelegatedRun: ChiefCompletionBridgeService["registerDelegatedRun"] = Effect.fn(
    "ChiefCompletionBridge.registerDelegatedRun",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    pruneExpiredPending(now);
    if (deliveredDelegatedRunIds.has(input.runId)) {
      return false;
    }
    const inherited = readRecentExternalReplyTarget(input.parentThreadId, now);
    // 无论指令来自桌面端主秘书窗口、QQ 私聊、QQ 群还是邮件，跨工作区派发任务完成后一律回执给主秘书：
    // - 源自外部渠道（QQ/邮件）：回灌主秘书整理并自动推送回原外部渠道；
    // - 源自桌面端（无外部渠道）：回灌主秘书持久主会话汇报验收，不打扰 QQ。
    const resolvedReplyTarget: ChiefAsyncTurnReplyTarget = input.replyTarget ??
      inherited?.replyTarget ?? { kind: "desktop" };
    delegatedRuns.set(input.runId, {
      runId: input.runId,
      threadId: input.threadId,
      projectId: input.projectId,
      ...(input.projectTitle ? { projectTitle: input.projectTitle } : {}),
      ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
      parentThreadId: input.parentThreadId,
      correlationId: input.correlationId ?? inherited?.correlationId ?? `delegated-${input.runId}`,
      source:
        input.source ??
        inherited?.source ??
        (resolvedReplyTarget.kind === "desktop" ? "desktop" : "qq_private"),
      replyTarget: resolvedReplyTarget,
      registeredAt: now,
    });
    return true;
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
      if (event.type === "thread.deleted") {
        yield* unregisterManagedThread(event.threadId);
        return;
      }

      if (event.type === "run.created") {
        const now = yield* Clock.currentTimeMillis;
        resolveOrInheritPendingForRun(event.payload, now);
        resolveOrInheritDelegatedForRun(event.payload, now);
        // 若此前该主秘书线程刚收到异步子代理终态通知并等待自动唤醒汇总，则为新产生的自动汇总 run
        // 自动补绑原外部渠道 replyTarget，避免主秘书写完总结却只停在桌面而主人 QQ 收不到回执！
        if (!pendingTurns.has(event.payload.id)) {
          const wakeup = pendingSubagentWakeupByThread.get(event.threadId);
          if (wakeup !== undefined && now - wakeup.createdAt <= 15 * 60_000) {
            pendingSubagentWakeupByThread.delete(event.threadId);
            pendingTurns.set(event.payload.id, {
              runId: event.payload.id,
              threadId: event.threadId,
              correlationId: `${wakeup.correlationId}:subagent-wakeup`,
              source: wakeup.source,
              replyTarget: wakeup.replyTarget,
              registeredAt: now,
              syncWaitActive: false,
            });
          }
        }
        return;
      }

      if (event.type === "run.updated") {
        const now = yield* Clock.currentTimeMillis;
        const status = event.payload.status;
        const runId = event.payload.id;
        const pending = resolveOrInheritPendingForRun(event.payload, now);
        const delegated = resolveOrInheritDelegatedForRun(event.payload, now);
        if (!TERMINAL_RUN_STATUSES.has(status)) {
          if (pending !== undefined) {
            pendingTurns.set(runId, { ...pending, registeredAt: now });
          }
          if (delegated !== undefined) {
            delegatedRuns.set(runId, { ...delegated, registeredAt: now });
          }
          return;
        }
        if (delegated !== undefined && !deliveredDelegatedRunIds.has(runId)) {
          let delegatedContinuationPending = false;
          if (status !== "completed" && typeof engine.restartContinuationPending === "function") {
            delegatedContinuationPending = yield* engine
              .restartContinuationPending(event.payload)
              .pipe(Effect.orElseSucceed(() => false));
          }
          if (delegatedContinuationPending) {
            delegatedRuns.set(runId, { ...delegated, registeredAt: now });
          } else {
            yield* deliverDelegatedRunSettled(delegated, {
              threadId: event.threadId,
              runId,
              status,
            });
          }
        }
        if (deliveredRunIds.has(runId)) return;
        if (pending === undefined) return;

        // If a run was cut/interrupted and the orchestrator is actively spawning a restart
        // continuation run, keep the pending registration alive so the continuation delivers
        // the real final answer instead of pushing a premature interruption error!
        if (status !== "completed" && typeof engine.restartContinuationPending === "function") {
          const continuationPending = yield* engine
            .restartContinuationPending(event.payload)
            .pipe(Effect.orElseSucceed(() => false));
          if (continuationPending) {
            pendingTurns.set(runId, { ...pending, registeredAt: now });
            return;
          }
        }

        if (pending.syncWaitActive) {
          pendingTurns.set(runId, {
            ...pending,
            registeredAt: now,
            settledWhileWaiting: {
              status,
              threadId: event.threadId,
              runId,
            },
          });
          return;
        }

        yield* deliverTurnSettled(pending, {
          threadId: event.threadId,
          runId,
          status,
        });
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
        const nowMs = yield* Clock.currentTimeMillis;
        // Keep any QQ-originated pending turn alive across long human approval / Ask-User pauses!
        refreshPendingTtlForThreadOrRun(event.threadId, item.runId, nowMs);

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
                ...(item.runId !== null ? { runId: item.runId } : {}),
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
        const nowMs = yield* Clock.currentTimeMillis;
        const rememberedExternal = readRecentExternalReplyTarget(task.threadId, nowMs);
        if (rememberedExternal !== null) {
          pendingSubagentWakeupByThread.set(task.threadId, {
            replyTarget: rememberedExternal.replyTarget,
            correlationId: rememberedExternal.correlationId,
            source: rememberedExternal.source,
            createdAt: nowMs,
          });
        }
        yield* daemonClient.postOwnerDaemonJson(
          "/v1/chief/subagent-settled",
          {
            kind: "app_owned_subagent",
            parentThreadId: task.threadId,
            childThreadId: task.childThreadId,
            taskId: task.id,
            title: task.title ?? null,
            status: task.status,
            ...(rememberedExternal !== null
              ? {
                  correlationId: rememberedExternal.correlationId,
                  source: rememberedExternal.source,
                  replyTarget: rememberedExternal.replyTarget,
                }
              : {}),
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
            event.type !== "run.created" &&
            event.type !== "run.updated" &&
            event.type !== "subagent.updated" &&
            event.type !== "turn-item.updated" &&
            event.type !== "thread.deleted"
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
    beginSyncWaitTurn,
    releaseSyncWaitTurn,
    ensureRunReplyTarget,
    consumeAsyncTurn,
    registerDelegatedRun,
    registerManagedThread,
    unregisterManagedThread,
    listManagedThreadIds,
    publishPublicStatus,
    listPublicStatuses,
  } satisfies ChiefCompletionBridgeService;
});

export const layer = Layer.effect(ChiefCompletionBridge, make);
