import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const providerInstanceId = modelSelection.instanceId;
const driver = ProviderDriverKind.make("codex");

const traceSql = () => {
  const statements: Array<string> = [];
  const transactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          transactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, transactions, tracer };
};

const baseThread = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
  readonly lineage?: OrchestrationV2AppThread["lineage"];
  readonly settledOverride?: OrchestrationV2AppThread["settledOverride"];
  readonly settledAt?: OrchestrationV2AppThread["settledAt"];
  readonly deletedAt?: OrchestrationV2AppThread["deletedAt"];
}): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: input.id,
  projectId: input.projectId,
  title: input.title,
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: input.lineage ?? {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: input.id,
  },
  forkedFrom: input.forkedFrom ?? null,
  createdAt: input.now,
  updatedAt: input.now,
  archivedAt: null,
  settledOverride: input.settledOverride ?? null,
  settledAt: input.settledAt ?? null,
  lastVisitedAt: null,
  deletedAt: input.deletedAt ?? null,
});

it.effect("Shell activity_run 查询与 threadShellFromProjection 在各状态语义 100% 等价", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const projectId = ProjectId.make("project:shell-activity-join");
    const ts0 = DateTime.makeUnsafe("2026-12-02T00:00:00.000Z");
    const ts1 = DateTime.add(ts0, { seconds: 10 });
    const ts2 = DateTime.add(ts0, { seconds: 20 });
    const ts3 = DateTime.add(ts0, { seconds: 30 });

    const idleThreadId = ThreadId.make("thread:shell-activity:idle");
    const waitingThreadId = ThreadId.make("thread:shell-activity:waiting");
    const workStartedThreadId = ThreadId.make("thread:shell-activity:work-started");
    const silentOverrideThreadId = ThreadId.make("thread:shell-activity:silent-override");

    for (const [id, title] of [
      [idleThreadId, "空闲线程"],
      [waitingThreadId, "等待中线程"],
      [workStartedThreadId, "含 workStartedAt 的运行线程"],
      [silentOverrideThreadId, "最新为静默空闲压缩的活跃线程"],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:${id}:created`),
        type: "thread.created",
        threadId: id,
        occurredAt: ts0,
        payload: baseThread({ id, projectId, title, now: ts0 }),
      });
    }

    // waiting 线程：activeRunId 应为 null，但 activityRunStatus 应为 waiting，activityRunStartedAt 取 requestedAt
    yield* store.apply({
      id: EventId.make("event:shell-activity:waiting-run"),
      type: "run.created",
      threadId: waitingThreadId,
      runId: RunId.make("run:shell-activity:waiting"),
      occurredAt: ts1,
      payload: {
        id: RunId.make("run:shell-activity:waiting"),
        threadId: waitingThreadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        rootNodeId: NodeId.make("node:shell-activity:waiting"),
        userMessageId: MessageId.make("msg:shell-activity:waiting"),
        activeAttemptId: null,
        status: "waiting",
        requestedAt: ts1,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });

    // workStarted 线程：存在多条活跃运行时取 ordinal 最高者，且优先使用 workStartedAt
    yield* store.apply({
      id: EventId.make("event:shell-activity:ws-run-1"),
      type: "run.created",
      threadId: workStartedThreadId,
      runId: RunId.make("run:shell-activity:ws-1"),
      occurredAt: ts1,
      payload: {
        id: RunId.make("run:shell-activity:ws-1"),
        threadId: workStartedThreadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        rootNodeId: NodeId.make("node:shell-activity:ws-1"),
        userMessageId: MessageId.make("msg:shell-activity:ws-1"),
        activeAttemptId: null,
        status: "starting",
        requestedAt: ts1,
        startedAt: ts1,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* store.apply({
      id: EventId.make("event:shell-activity:ws-run-2"),
      type: "run.created",
      threadId: workStartedThreadId,
      runId: RunId.make("run:shell-activity:ws-2"),
      occurredAt: ts2,
      payload: {
        id: RunId.make("run:shell-activity:ws-2"),
        threadId: workStartedThreadId,
        ordinal: 2,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        rootNodeId: NodeId.make("node:shell-activity:ws-2"),
        userMessageId: MessageId.make("msg:shell-activity:ws-2"),
        activeAttemptId: null,
        status: "running",
        requestedAt: ts1,
        startedAt: ts2,
        workStartedAt: ts3,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });

    // silentOverride 线程：run 1 运行中，run 2 是静默空闲压缩，应忽略 run 2 返回 run 1
    const silentMsgId = MessageId.make("msg:shell-activity:silent-compact");
    const silentRunId = RunId.make("run:shell-activity:silent-2");
    yield* store.apply({
      id: EventId.make("event:shell-activity:silent-run-1"),
      type: "run.created",
      threadId: silentOverrideThreadId,
      runId: RunId.make("run:shell-activity:silent-1"),
      occurredAt: ts1,
      payload: {
        id: RunId.make("run:shell-activity:silent-1"),
        threadId: silentOverrideThreadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        rootNodeId: NodeId.make("node:shell-activity:silent-1"),
        userMessageId: MessageId.make("msg:shell-activity:silent-1"),
        activeAttemptId: null,
        status: "running",
        requestedAt: ts1,
        startedAt: ts2,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* store.apply({
      id: EventId.make("event:shell-activity:silent-msg"),
      type: "message.updated",
      threadId: silentOverrideThreadId,
      runId: silentRunId,
      occurredAt: ts3,
      payload: {
        id: silentMsgId,
        threadId: silentOverrideThreadId,
        runId: silentRunId,
        nodeId: null,
        role: "user",
        text: "/compact",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: ts3,
        updatedAt: ts3,
      },
    });
    yield* store.apply({
      id: EventId.make("event:shell-activity:silent-run-2"),
      type: "run.created",
      threadId: silentOverrideThreadId,
      runId: silentRunId,
      occurredAt: ts3,
      payload: {
        id: silentRunId,
        threadId: silentOverrideThreadId,
        ordinal: 2,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        rootNodeId: NodeId.make("node:shell-activity:silent-2"),
        userMessageId: silentMsgId,
        activeAttemptId: null,
        status: "waiting",
        requestedAt: ts3,
        startedAt: ts3,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });

    const snapshot = yield* store.getShellSnapshot({ projectId });
    for (const threadId of [
      idleThreadId,
      waitingThreadId,
      workStartedThreadId,
      silentOverrideThreadId,
    ]) {
      const projection = yield* store.getThreadProjection(threadId);
      const expected = ProjectionStore.threadShellFromProjection(projection);
      const fromSnapshot = snapshot.threads.find((row) => row.id === threadId);
      const fromSingle = yield* store.getThreadShell(threadId);

      expect(fromSnapshot?.activityRunStatus).toBe(expected.activityRunStatus);
      expect(fromSnapshot?.activityRunStartedAt).toEqual(expected.activityRunStartedAt);
      expect(fromSnapshot?.activeRunId).toBe(expected.activeRunId);
      expect(fromSingle?.activityRunStatus).toBe(expected.activityRunStatus);
      expect(fromSingle?.activityRunStartedAt).toEqual(expected.activityRunStartedAt);
    }

    const waitingShell = snapshot.threads.find((row) => row.id === waitingThreadId)!;
    expect(waitingShell.activeRunId).toBeNull();
    expect(waitingShell.activityRunStatus).toBe("waiting");
    expect(waitingShell.activityRunStartedAt).toEqual(ts1);

    const wsShell = snapshot.threads.find((row) => row.id === workStartedThreadId)!;
    expect(wsShell.activityRunStatus).toBe("running");
    expect(wsShell.activityRunStartedAt).toEqual(ts3);

    const silentShell = snapshot.threads.find((row) => row.id === silentOverrideThreadId)!;
    expect(silentShell.activityRunStatus).toBe("running");
    expect(silentShell.activityRunStartedAt).toEqual(ts2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Shell Fork 祖先按 BFS 层级批量查询消除 N+1 往返，且 visibleItemCount 与全量投影一致",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:shell-bfs-ancestors");
      const now = DateTime.makeUnsafe("2026-12-02T01:00:00.000Z");

      const addRunWithItems = (threadId: ThreadId, runId: RunId, count: number) =>
        Effect.gen(function* () {
          const rootNodeId = NodeId.make(`node:${runId}`);
          yield* store.apply({
            id: EventId.make(`event:${runId}:created`),
            type: "run.created",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              rootNodeId,
              userMessageId: MessageId.make(`msg:${runId}`),
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          for (let i = 1; i <= count; i++) {
            yield* store.apply({
              id: EventId.make(`event:${runId}:item:${i}`),
              type: "turn-item.updated",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item:${runId}:${i}`),
                threadId,
                runId,
                nodeId: rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: i,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make(`msg:${runId}:${i}`),
                text: `消息 ${i}`,
                streaming: false,
              },
            });
          }
        });

      // 构造 3 组独立的两层已删除祖先链（共 6 个缺失祖先），再派生 3 个活跃叶子 Fork：
      // 若走旧的逐个 pop() 查询需 1 + 6 = 7 次 selectShellThreadRows；
      // 按 BFS 层级批量查询仅需 1（叶子）+ 1（第一层 3 个父）+ 1（第二层 3 个祖父）= 3 次！
      const leafIds: Array<ThreadId> = [];
      for (const group of ["a", "b", "c"] as const) {
        const rootId = ThreadId.make(`thread:bfs:${group}:root`);
        const midId = ThreadId.make(`thread:bfs:${group}:mid`);
        const leafId = ThreadId.make(`thread:bfs:${group}:leaf`);
        const rootRunId = RunId.make(`run:bfs:${group}:root`);
        const midRunId = RunId.make(`run:bfs:${group}:mid`);
        const leafRunId = RunId.make(`run:bfs:${group}:leaf`);

        yield* store.apply({
          id: EventId.make(`event:bfs:${group}:root`),
          type: "thread.created",
          threadId: rootId,
          occurredAt: now,
          payload: baseThread({ id: rootId, projectId, title: `根 ${group}`, now, deletedAt: now }),
        });
        yield* addRunWithItems(rootId, rootRunId, 2);

        yield* store.apply({
          id: EventId.make(`event:bfs:${group}:mid`),
          type: "thread.created",
          threadId: midId,
          occurredAt: DateTime.add(now, { seconds: 1 }),
          payload: baseThread({
            id: midId,
            projectId,
            title: `中层 ${group}`,
            now: DateTime.add(now, { seconds: 1 }),
            forkedFrom: { type: "run", threadId: rootId, runId: rootRunId },
            lineage: { parentThreadId: rootId, relationshipToParent: "fork", rootThreadId: rootId },
            deletedAt: DateTime.add(now, { seconds: 1 }),
          }),
        });
        yield* addRunWithItems(midId, midRunId, 1);

        yield* store.apply({
          id: EventId.make(`event:bfs:${group}:leaf`),
          type: "thread.created",
          threadId: leafId,
          occurredAt: DateTime.add(now, { seconds: 2 }),
          payload: baseThread({
            id: leafId,
            projectId,
            title: `叶子 ${group}`,
            now: DateTime.add(now, { seconds: 2 }),
            forkedFrom: { type: "run", threadId: midId, runId: midRunId },
            lineage: { parentThreadId: midId, relationshipToParent: "fork", rootThreadId: rootId },
          }),
        });
        yield* addRunWithItems(leafId, leafRunId, 1);
        leafIds.push(leafId);
      }

      const { statements, tracer } = traceSql();
      const snapshot = yield* store
        .getShellSnapshot({ threadIds: leafIds })
        .pipe(Effect.withTracer(tracer));

      const threadRowQueries = statements.filter((statement) =>
        statement.includes("AS forked_from_run_source_thread_id"),
      );
      // 1 次目标叶子批量查 + 2 次 BFS 层级批量查（中层 3 个一次，根层 3 个一次）= 3 次
      expect(threadRowQueries).toHaveLength(3);

      for (const leafId of leafIds) {
        const expectedVisibleCount = (yield* store.getThreadProjection(leafId)).visibleTurnItems
          .length;
        // 2 (root) + 1 (fork marker) + 1 (mid) + 1 (fork marker) + 1 (leaf) = 6
        expect(expectedVisibleCount).toBe(6);
        expect(snapshot.threads.find((row) => row.id === leafId)?.visibleItemCount).toBe(
          expectedVisibleCount,
        );
        expect((yield* store.getThreadShell(leafId))?.visibleItemCount).toBe(expectedVisibleCount);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "多语句只读查询（恢复投影 / 历史已结项分页 / 线程附件集合）均在单一只读事务快照内执行",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:tx-snapshot-isolation");
      const t0 = DateTime.makeUnsafe("2026-12-03T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-12-04T00:00:00.000Z");
      const parentId = ThreadId.make("thread:tx-iso:parent");
      const childId = ThreadId.make("thread:tx-iso:child");

      yield* store.apply({
        id: EventId.make("event:tx-iso:parent"),
        type: "thread.created",
        threadId: parentId,
        occurredAt: t0,
        payload: baseThread({
          id: parentId,
          projectId,
          title: "已结项父线程",
          now: t0,
          settledOverride: "settled",
          settledAt: t0,
        }),
      });
      yield* store.apply({
        id: EventId.make("event:tx-iso:child"),
        type: "thread.created",
        threadId: childId,
        occurredAt: t0,
        payload: baseThread({
          id: childId,
          projectId,
          title: "委派子线程",
          now: t0,
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          },
        }),
      });

      // 1. getRuntimeRecoveryProjection：threads 查询 + UNION ALL 查询共用同一事务 Span
      const recoveryTrace = traceSql();
      yield* store
        .getRuntimeRecoveryProjection(parentId)
        .pipe(Effect.withTracer(recoveryTrace.tracer));
      expect(recoveryTrace.statements.length).toBeGreaterThanOrEqual(2);
      expect(recoveryTrace.transactions.every((tx) => tx !== null)).toBe(true);
      expect(new Set(recoveryTrace.transactions).size).toBe(1);

      // 2. listOlderSettledThreads：分页查询 + 委派子线程 BFS 查询共用同一事务 Span
      const olderTrace = traceSql();
      const older = yield* store
        .listOlderSettledThreads({
          before: { settledAt: DateTime.formatIso(t1) },
          limit: 10,
        })
        .pipe(Effect.withTracer(olderTrace.tracer));
      expect(older.threadIds).toEqual([childId, parentId]);
      expect(olderTrace.statements.length).toBeGreaterThanOrEqual(2);
      expect(olderTrace.transactions.every((tx) => tx !== null)).toBe(true);
      expect(new Set(olderTrace.transactions).size).toBe(1);

      // 3. getThreadAttachmentIds：多表附件扫描与 Fork 边界判定共用同一事务 Span
      const attachmentTrace = traceSql();
      yield* store.getThreadAttachmentIds(parentId).pipe(Effect.withTracer(attachmentTrace.tracer));
      expect(attachmentTrace.statements.length).toBeGreaterThanOrEqual(4);
      expect(attachmentTrace.transactions.every((tx) => tx !== null)).toBe(true);
      expect(new Set(attachmentTrace.transactions).size).toBe(1);
    }).pipe(Effect.provide(layerTest)),
);
