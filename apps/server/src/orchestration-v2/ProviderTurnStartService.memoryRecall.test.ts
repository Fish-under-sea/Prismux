import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@prismux/core-contracts";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as MemoryDaemonClient from "../memory/MemoryDaemonClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

function makeMemoryRecallHarness(input: {
  readonly text: string;
  readonly hasPriorTurn?: boolean;
  readonly memoryClient: MemoryDaemonClient.MemoryDaemonClientService;
}) {
  const now = DateTime.makeUnsafe("2026-11-30T08:00:00Z");
  const threadId = ThreadId.make("thread-memory-recall-e2e");
  const runId = RunId.make(input.hasPriorTurn ? "run-memory-recall-2" : "run-memory-recall-1");
  const rootNodeId = NodeId.make("node-memory-recall");
  const attemptId = RunAttemptId.make("attempt-memory-recall");
  const providerThreadId = ProviderThreadId.make("provider-thread-memory-recall");
  const providerSessionId = ProviderSessionId.make("provider-session-memory-recall");
  const instanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-memory-recall");
  const messageId = MessageId.make("message-memory-recall");
  const projectId = ProjectId.make("project-prismux");

  const priorRunId = RunId.make("run-memory-recall-0");
  const priorAttemptId = RunAttemptId.make("attempt-memory-recall-0");
  const priorNodeId = NodeId.make("node-memory-recall-0");
  const priorTurnId = ProviderTurnId.make("provider-turn-memory-recall-0");

  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    id: runId,
    threadId,
    ordinal: input.hasPriorTurn ? 2 : 1,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  const nativeThreadRef = {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "native-memory-thread",
    strength: "strong" as const,
  };

  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: instanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: input.hasPriorTurn ? nativeThreadRef : null,
    nativeConversationHeadRef: null,
    status: input.hasPriorTurn ? "idle" : "not_loaded",
    firstRunOrdinal: 1,
    lastRunOrdinal: input.hasPriorTurn ? 2 : 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };

  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
  };

  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId,
      title: "记忆中枢测试会话",
      branch: null,
      worktreePath: null,
      runtimeMode: "full-access",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.hasPriorTurn
        ? [
            {
              ...run,
              id: priorRunId,
              ordinal: 1,
              rootNodeId: priorNodeId,
              activeAttemptId: priorAttemptId,
              status: "completed" as const,
              startedAt: now,
              completedAt: now,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      ...(input.hasPriorTurn
        ? [
            {
              id: priorAttemptId,
              runId: priorRunId,
              rootNodeId: priorNodeId,
              attemptOrdinal: 1,
              providerInstanceId: instanceId,
              providerThreadId,
              nativeThreadId: "native-memory-thread",
              providerTurnId: priorTurnId,
              reason: "initial" as const,
              status: "completed" as const,
              startedAt: now,
              completedAt: now,
            },
          ]
        : []),
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [providerThread],
    messages: [message],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/prismux",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: input.hasPriorTurn
      ? [
          {
            id: priorTurnId,
            threadId,
            runId: priorRunId,
            runAttemptId: priorAttemptId,
            nodeId: priorNodeId,
            providerThreadId,
            providerSessionId,
            driver: ProviderDriverKind.make("codex"),
            nativeTurnRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-turn-0",
            },
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          } as never,
        ]
      : [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };

  const events: Array<OrchestrationV2DomainEvent> = [];
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterV2TurnInput) => Effect.void);

  const loadedProviderThread = {
    ...providerThread,
    nativeThreadRef,
    status: "active" as const,
  };

  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: instanceId,
    status: "ready" as const,
    cwd: "/tmp/prismux",
    model: null,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };

  const sessionRuntime = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(loadedProviderThread),
    resumeThread: () => Effect.succeed(loadedProviderThread),
    startTurn,
  };

  let nextOrdinal = 1;
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(MemoryDaemonClient.MemoryDaemonClient, input.memoryClient),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent: ({ events: incoming, activeAttemptId, expectedStatus }) =>
            Effect.sync(() => {
              const current = projection.runs.find((candidate) => candidate.id === runId);
              const committed =
                current !== undefined &&
                current.activeAttemptId === activeAttemptId &&
                current.status === expectedStatus;
              if (committed) {
                for (const event of incoming) {
                  expect(isDomainEvent(event)).toBe(true);
                  events.push(event);
                  projection = ProjectionStore.applyToProjection(projection, event);
                }
              }
              return { committed, storedEvents: [] };
            }),
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
          allocate: () => Effect.sync(() => nextOrdinal++),
        }),
        Path.layer,
        Layer.mock(ServerConfig.ServerConfig)({
          worktreesDir: "/tmp/worktrees",
        } as ServerConfig.ServerConfig["Service"]),
        ServerSettings.layerTest(),
        layerNoTaskFolders,
        FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Prismux",
              workspaceRoot: "/tmp/prismux",
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => Effect.succeed(projection as never),
          getTurnStartContext: () =>
            Effect.succeed({
              ...projection,
              hasConversation: input.hasPriorTurn === true,
            } as never),
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              hasConversation: input.hasPriorTurn === true,
            } as never),
          getRun: (_t, id) => Effect.succeed(projection.runs.find((c) => c.id === id)),
          getTurnStartHistory: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: () => Effect.succeed(sessionRuntime as never),
          get: () => Effect.succeedNone,
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(true),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun: (runInput) => runInput.session.startTurn(runInput as never).pipe(Effect.orDie),
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: () => Effect.void,
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () =>
            Effect.succeed({
              permissionMode: "full-access",
              approvalPolicy: "never",
              sandboxMode: "danger-full-access",
              networkAccess: true,
              additionalWriteRoots: [],
              mcpServers: [],
              env: {},
            } as never),
        }),
      ),
    ),
  );

  return {
    startTurn,
    events,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
  };
}

function makeMockMemoryClient(
  overrides: Partial<MemoryDaemonClient.MemoryDaemonClientService> = {},
): MemoryDaemonClient.MemoryDaemonClientService {
  return {
    isConfigured: () => true,
    getConfig: () =>
      Effect.succeed({
        mcpToolsEnabled: true,
        autoRecallEnabled: true,
        maxRecallChars: 2400,
      }),
    isMcpToolsEnabled: () => Effect.succeed(true),
    recall: () =>
      Effect.succeed({
        available: false,
        fromCache: false,
        memoriesBlock: "",
        deltaBlock: null,
        entries: [],
        deltas: [],
        degradedToFtsOnly: false,
      }),
    search: () =>
      Effect.succeed({
        available: false,
        hits: [],
        totalCandidates: 0,
        degradedToFtsOnly: false,
      }),
    save: () => Effect.succeed({ ok: false, error: "unavailable" }),
    forget: (req) => Effect.succeed({ ok: false, id: req.id, deleted: false, error: "unavailable" }),
    context: () =>
      Effect.succeed({
        available: false,
        hits: [],
        totalCandidates: 0,
        degradedToFtsOnly: false,
      }),
    ...overrides,
  };
}

effectIt.effect(
  "Turn 1 注入冻结 <memories> 并写入可观测 context_injection TurnItem 事件",
  () =>
    Effect.gen(function* () {
      const recallSpy = vi.fn<MemoryDaemonClient.MemoryDaemonClientService["recall"]>(() =>
        Effect.succeed({
          available: true,
          fromCache: false,
          memoriesBlock:
            "<memories>\n- [fact] Prismux 架构红线: 单文件 SQLite WAL + FTS5 + sqlite-vec\n</memories>",
          deltaBlock: null,
          entries: [
            {
              id: "mem-arch-1",
              namespace: "workspace/prismux",
              kind: "fact",
              title: "Prismux 架构红线",
              content: "单文件 SQLite WAL + FTS5 + sqlite-vec",
              updatedAt: 1_700_000_000_000,
            },
          ],
          deltas: [],
          degradedToFtsOnly: false,
        }),
      );

      const harness = makeMemoryRecallHarness({
        text: "帮我检查记忆引擎存储架构",
        hasPriorTurn: false,
        memoryClient: makeMockMemoryClient({ recall: recallSpy }),
      });

      yield* harness.start;

      expect(recallSpy).toHaveBeenCalledTimes(1);
      expect(recallSpy.mock.calls[0]?.[0]).toMatchObject({
        sessionId: "thread-memory-recall-e2e",
        query: "帮我检查记忆引擎存储架构",
        namespaces: ["workspace/prismux", "private/chief"],
      });

      expect(harness.startTurn).toHaveBeenCalledTimes(1);
      const sentText = harness.startTurn.mock.calls[0]?.[0].message.text ?? "";
      expect(sentText).toContain("<memories>");
      expect(sentText).toContain("Prismux 架构红线");
      expect(sentText).toContain("帮我检查记忆引擎存储架构");

      const memoryTurnItemEvents = harness.events.filter(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }> =>
          event.type === "turn-item.updated" && event.payload.type === "context_injection",
      );
      expect(memoryTurnItemEvents).toHaveLength(1);
      const payload = memoryTurnItemEvents[0]!.payload;
      expect(payload.type).toBe("context_injection");
      if (payload.type === "context_injection") {
        expect(payload.sourceKind).toBe("runtime-context");
        expect(payload.form).toBe("catalog");
        expect(payload.label).toBe("长期记忆召回（1 条）");
        expect(payload.baseline).toBe(true);
        expect(payload.supersedesPrevious).toBe(false);
        expect(payload.entries).toEqual([
          {
            name: "Prismux 架构红线",
            description: "[workspace/prismux · fact] 单文件 SQLite WAL + FTS5 + sqlite-vec",
          },
        ]);
      }
    }),
);

effectIt.effect("后续轮次未变更时跳过重复注入与重复事件，变更时仅追加紧凑 <memory-delta>", () =>
  Effect.gen(function* () {
    const unchangedHarness = makeMemoryRecallHarness({
      text: "继续下一步改造",
      hasPriorTurn: true,
      memoryClient: makeMockMemoryClient({
        recall: () =>
          Effect.succeed({
            available: true,
            fromCache: true,
            memoriesBlock: "<memories>\n- [fact] Prismux 架构红线\n</memories>",
            deltaBlock: null,
            entries: [
              {
                id: "mem-arch-1",
                namespace: "workspace/prismux",
                kind: "fact",
                title: "Prismux 架构红线",
                content: "单文件 SQLite WAL + FTS5 + sqlite-vec",
                updatedAt: 1_700_000_000_000,
              },
            ],
            deltas: [],
            degradedToFtsOnly: false,
          }),
      }),
    });

    yield* unchangedHarness.start;
    expect(unchangedHarness.startTurn).toHaveBeenCalledTimes(1);
    expect(unchangedHarness.startTurn.mock.calls[0]?.[0].message.text).toBe("继续下一步改造");
    expect(
      unchangedHarness.events.filter(
        (event) =>
          event.type === "turn-item.updated" && event.payload.type === "context_injection",
      ),
    ).toHaveLength(0);

    const deltaHarness = makeMemoryRecallHarness({
      text: "确认最新增量规则",
      hasPriorTurn: true,
      memoryClient: makeMockMemoryClient({
        recall: () =>
          Effect.succeed({
            available: true,
            fromCache: true,
            memoriesBlock: "<memories>\n- [fact] Prismux 架构红线\n</memories>",
            deltaBlock: "<memory-delta>\n+ [preference] 增量约束: 零遥测纯本地\n</memory-delta>",
            entries: [
              {
                id: "mem-arch-1",
                namespace: "workspace/prismux",
                kind: "fact",
                title: "Prismux 架构红线",
                content: "单文件 SQLite WAL + FTS5 + sqlite-vec",
                updatedAt: 1_700_000_000_000,
              },
            ],
            deltas: [
              {
                id: "mem-delta-2",
                namespace: "private/chief",
                kind: "preference",
                title: "增量约束",
                changeType: "updated",
                updatedTitle: "增量约束",
                updatedContent: "零遥测纯本地",
              },
            ],
            degradedToFtsOnly: false,
          }),
      }),
    });

    yield* deltaHarness.start;
    const deltaSentText = deltaHarness.startTurn.mock.calls[0]?.[0].message.text ?? "";
    expect(deltaSentText).toContain("<memory-delta>");
    expect(deltaSentText).not.toContain("<memories>");
    expect(deltaSentText).toContain("确认最新增量规则");

    const deltaEvents = deltaHarness.events.filter(
      (
        event,
      ): event is Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }> =>
        event.type === "turn-item.updated" && event.payload.type === "context_injection",
    );
    expect(deltaEvents).toHaveLength(1);
    const deltaPayload = deltaEvents[0]!.payload;
    if (deltaPayload.type === "context_injection") {
      expect(deltaPayload.label).toBe("长期记忆更新（1 条变更）");
      expect(deltaPayload.supersedesPrevious).toBe(true);
      expect(deltaPayload.entries).toEqual([
        {
          name: "增量约束",
          description: "[已更新 · private/chief] 零遥测纯本地",
        },
      ]);
    }
  }),
);

effectIt.effect("Daemon 离线降级或未配置时静默透传原始用户消息，绝不阻塞对话", () =>
  Effect.gen(function* () {
    const offlineHarness = makeMemoryRecallHarness({
      text: "离线模式也要正常开始对话",
      hasPriorTurn: false,
      memoryClient: makeMockMemoryClient({
        recall: () =>
          Effect.succeed({
            available: false,
            fromCache: false,
            memoriesBlock: "",
            deltaBlock: null,
            entries: [],
            deltas: [],
            degradedToFtsOnly: false,
          }),
      }),
    });

    yield* offlineHarness.start;

    expect(offlineHarness.startTurn).toHaveBeenCalledTimes(1);
    expect(offlineHarness.startTurn.mock.calls[0]?.[0].message.text).toBe(
      "离线模式也要正常开始对话",
    );
    expect(
      offlineHarness.events.filter(
        (event) =>
          event.type === "turn-item.updated" && event.payload.type === "context_injection",
      ),
    ).toHaveLength(0);
  }),
);
