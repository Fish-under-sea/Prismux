import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@prismux/core-contracts";
import * as MemoryDaemonClient from "../memory/MemoryDaemonClient.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  buildChiefSupervisorContextBlock,
  formatChiefMainThreadTitle,
  formatChiefWorkspaceTitle,
  isChiefWorkspacePath,
  resolveChiefWorkspaceRoot,
} from "./chiefWorkspace.ts";
import { resolveChiefModelSelection } from "./chiefHttp.ts";
import * as ChiefCompletionBridge from "./ChiefCompletionBridge.ts";
import { extractLatestAssistantReplyForRun } from "./ChiefCompletionBridge.ts";

describe("chiefWorkspace helpers", () => {
  it("formats default and custom Chief workspace titles cleanly", () => {
    expect(formatChiefWorkspaceTitle(undefined)).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("主秘书")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("秘书")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("兰度若")).toBe("兰度若的工作区");
    expect(formatChiefMainThreadTitle("兰度若")).toBe("兰度若 · 持久主对话");
  });

  it("identifies chief-workspace paths across platforms", () => {
    const customHome = "/tmp/prismux-test-home";
    const chiefRoot = resolveChiefWorkspaceRoot(customHome);
    expect(isChiefWorkspacePath(chiefRoot, customHome)).toBe(true);
    expect(isChiefWorkspacePath("C:\\Users\\Fish\\.prismux\\chief-workspace")).toBe(true);
    expect(isChiefWorkspacePath("/Users/alice/.prismux/chief-workspace/")).toBe(true);
    expect(isChiefWorkspacePath("D:\\Fish-code\\AGY\\Prismux")).toBe(false);
    expect(isChiefWorkspacePath(null)).toBe(false);
  });

  it("builds Turn-1 Chief supervisor discipline block with delegation rules and custom AGENTS.md", () => {
    const block = buildChiefSupervisorContextBlock({
      secretaryName: "兰度若",
      agentsMdContent: "永远用温柔简洁的中文回复主人。",
      maxConcurrentSubagents: 6,
    });
    expect(block).toContain('name="兰度若"');
    expect(block).toContain("delegate_task");
    expect(block).toContain("并发上限 6");
    expect(block).toContain("永远用温柔简洁的中文回复主人。");
    expect(block).toContain("prismux_chief_group_announce");
    expect(block).toContain("自主决定回复积极度");
    expect(block).toContain("<<<MSG>>>");
    expect(block).toContain("<<<ATTACH:绝对路径>>>");
    expect(block).toContain("<<<HTML_CARD>>>");
    expect(block).toContain("tabular-nums");
  });
});

describe("resolveChiefModelSelection", () => {
  const providers: ServerProvider[] = [
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T00:00:00.000Z",
      models: [
        { slug: "gemini-3-flash", name: "Gemini 3 Flash", isDefault: true, isCustom: false },
        { slug: "gemini-3-pro", name: "Gemini 3 Pro", isDefault: false, isCustom: false },
      ],
    } as unknown as ServerProvider,
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude Code",
      enabled: true,
      installed: true,
      version: "2.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T00:00:00.000Z",
      models: [
        { slug: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true, isCustom: false },
      ],
    } as unknown as ServerProvider,
  ];

  it("maps alias claude-code to claudeAgent instance and default model", () => {
    const sel = resolveChiefModelSelection({
      requestedProvider: "claude-code",
      providers,
      fallbackSelection: null,
    });
    expect(sel.instanceId).toBe("claudeAgent");
    expect(sel.model).toBe("claude-sonnet-5");
  });

  it("maps agy alias with explicit model and Antigravity thought_level reasoning effort", () => {
    const sel = resolveChiefModelSelection({
      requestedProvider: "agy",
      requestedModel: "gemini-3-pro",
      requestedEffort: "high",
      providers,
      fallbackSelection: null,
    });
    expect(sel.instanceId).toBe("antigravity");
    expect(sel.model).toBe("gemini-3-pro");
    expect(sel.options).toEqual([{ id: "thought_level", value: "high" }]);
  });

  it("matches advertised provider reasoning descriptor & case-insensitive choice values and clears on empty/default", () => {
    const providersWithCaps: ServerProvider[] = [
      {
        ...(providers[0] as unknown as Record<string, unknown>),
        models: [
          {
            slug: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            isDefault: true,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking Level",
                  role: "reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                  ],
                },
              ],
            },
          },
        ],
      } as unknown as ServerProvider,
    ];

    const sel = resolveChiefModelSelection({
      requestedProvider: "antigravity",
      requestedModel: "gemini-4-hydrogen",
      requestedEffort: "Low",
      providers: providersWithCaps,
      fallbackSelection: null,
    });
    expect(sel.options).toEqual([{ id: "thought_level", value: "low" }]);

    const cleared = resolveChiefModelSelection({
      requestedProvider: "antigravity",
      requestedModel: "gemini-4-hydrogen",
      requestedEffort: "",
      providers: providersWithCaps,
      fallbackSelection: sel,
    });
    expect(cleared.options).toBeUndefined();
  });
});

describe("extractLatestAssistantReplyForRun", () => {
  it("prefers assistant message bound to runId and falls back to newest assistant reply", () => {
    const messages = [
      { role: "assistant", text: "旧回复", runId: "run-1" },
      { role: "user", text: "新问题", runId: "run-2" },
      { role: "assistant", text: "已派发子代理处理 tack 持续迭代。", runId: "run-2" },
    ];
    expect(extractLatestAssistantReplyForRun(messages, "run-2")).toBe(
      "已派发子代理处理 tack 持续迭代。",
    );
    expect(extractLatestAssistantReplyForRun(messages, "run-99")).toBe(
      "已派发子代理处理 tack 持续迭代。",
    );
  });
});

describe("ChiefCompletionBridge Bug 4 resilience (Desktop approval, continuation chains & sync-wait release)", () => {
  const makeRun = (
    id: string,
    status: OrchestrationV2Run["status"],
    extra?: Partial<OrchestrationV2Run>,
  ): OrchestrationV2Run =>
    ({
      id: RunId.make(id),
      threadId: ThreadId.make("th-chief-1"),
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-3-pro",
      },
      providerThreadId: null,
      userMessageId: MessageId.make("msg-user-1"),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: DateTime.nowUnsafe(),
      startedAt: DateTime.nowUnsafe(),
      completedAt: status === "completed" ? DateTime.nowUnsafe() : null,
      checkpointId: null,
      contextHandoffId: null,
      ...extra,
    }) as OrchestrationV2Run;

  const makeBridgeLayer = (opts: {
    readonly messagesByRun: Map<string, string>;
    readonly continuationPendingRunIds?: ReadonlySet<string>;
    readonly posted: Array<{ path: string; body: Record<string, unknown> }>;
  }) => {
    const chiefRoot = resolveChiefWorkspaceRoot();
    return ChiefCompletionBridge.layer.pipe(
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.empty,
          restartContinuationPending: (run) =>
            Effect.succeed(opts.continuationPendingRunIds?.has(run.id) === true),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: ThreadId.make("th-chief-1"),
              projectId: ProjectId.make("proj-chief-1"),
            } as never),
          getThreadRecords: (_threadId, _fields) =>
            Effect.succeed({
              messages: Array.from(opts.messagesByRun.entries()).map(([runId, text], idx) => ({
                id: MessageId.make(`msg-a-${idx}`),
                role: "assistant",
                runId: RunId.make(runId),
                text,
              })),
              runs: [],
              turnItems: [],
            } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: ProjectId.make("proj-chief-1"),
              workspaceRoot: chiefRoot,
            } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(MemoryDaemonClient.MemoryDaemonClient)({
          isConfigured: () => true,
          postOwnerDaemonJson: (path, body) =>
            Effect.sync(() => {
              opts.posted.push({ path, body: body as Record<string, unknown> });
              return { ok: true, status: 200, data: { ok: true, pushed: true } };
            }),
        }),
      ),
    );
  };

  it("delivers completion to QQ after Desktop approval and follows restartContinuationOfRunId chains", async () => {
    const posted: Array<{ path: string; body: Record<string, unknown> }> = [];
    const messagesByRun = new Map<string, string>([
      ["run-cont-2", "搞定啦主人！10 张表情包全部打好标签啦！[STICKER:happy]"],
    ]);
    const layer = makeBridgeLayer({
      messagesByRun,
      continuationPendingRunIds: new Set(["run-orig-1"]),
      posted,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const bridge = yield* ChiefCompletionBridge.ChiefCompletionBridge;
        const threadId = ThreadId.make("th-chief-1");
        const run1 = RunId.make("run-orig-1");
        const run2 = RunId.make("run-cont-2");
        const now = DateTime.nowUnsafe();

        // 1. QQ DM turn begins sync wait immediately after dispatch
        yield* bridge.beginSyncWaitTurn({
          runId: run1,
          threadId,
          correlationId: "corr-qq-1",
          source: "qq_private",
          replyTarget: { kind: "qq_private", targetId: "1661715118" },
        });

        // 2. Approval request opens & is pushed to QQ DM; Fast-Ack window times out -> released to async bridge
        yield* bridge.handle({
          id: EventId.make("ev-1"),
          type: "turn-item.updated",
          threadId,
          runId: run1,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("ti-appr-1"),
            threadId,
            runId: run1,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: "Ran command",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "approval_request",
            requestId: RuntimeRequestId.make("req-a102"),
            requestKind: "command",
            prompt: "Ran command",
          },
        } as OrchestrationV2DomainEvent);
        yield* bridge.releaseSyncWaitTurn(run1);

        // 3. User clicks Approve on Desktop -> approval resolves -> R1 is cut with continuation pending!
        yield* bridge.handle({
          id: EventId.make("ev-2"),
          type: "turn-item.updated",
          threadId,
          runId: run1,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("ti-appr-1"),
            threadId,
            runId: run1,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Ran command",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "approval_request",
            requestId: RuntimeRequestId.make("req-a102"),
            requestKind: "command",
          },
        } as OrchestrationV2DomainEvent);

        yield* bridge.handle({
          id: EventId.make("ev-3"),
          type: "run.updated",
          threadId,
          runId: run1,
          occurredAt: now,
          payload: makeRun("run-orig-1", "interrupted"),
        } as OrchestrationV2DomainEvent);

        // Must NOT emit a premature turn-settled interruption error while continuation is pending!
        expect(posted.filter((p) => p.path === "/v1/chief/turn-settled")).toHaveLength(0);

        // 4. Continuation run R2 spawns and finishes -> inherits QQ replyTarget and delivers final answer!
        yield* bridge.handle({
          id: EventId.make("ev-4"),
          type: "run.created",
          threadId,
          runId: run2,
          occurredAt: now,
          payload: makeRun("run-cont-2", "running", { restartContinuationOfRunId: run1 }),
        } as OrchestrationV2DomainEvent);

        yield* bridge.handle({
          id: EventId.make("ev-5"),
          type: "run.updated",
          threadId,
          runId: run2,
          occurredAt: now,
          payload: makeRun("run-cont-2", "completed", { restartContinuationOfRunId: run1 }),
        } as OrchestrationV2DomainEvent);
      }).pipe(Effect.provide(layer)),
    );

    const settledPosts = posted.filter((p) => p.path === "/v1/chief/turn-settled");
    expect(settledPosts).toHaveLength(1);
    expect(settledPosts[0]?.body["runId"]).toBe("run-cont-2");
    expect(settledPosts[0]?.body["replyText"]).toContain("10 张表情包全部打好标签");
    expect((settledPosts[0]?.body["replyTarget"] as { kind?: string })?.kind).toBe("qq_private");
  });

  it("delivers immediately if a run settles during sync wait and the HTTP client disconnects (releaseSyncWaitTurn)", async () => {
    const posted: Array<{ path: string; body: Record<string, unknown> }> = [];
    const messagesByRun = new Map<string, string>([["run-sync-abort", "断连兜底回传成功！"]]);
    const layer = makeBridgeLayer({ messagesByRun, posted });

    await Effect.runPromise(
      Effect.gen(function* () {
        const bridge = yield* ChiefCompletionBridge.ChiefCompletionBridge;
        const threadId = ThreadId.make("th-chief-1");
        const runId = RunId.make("run-sync-abort");
        const now = DateTime.nowUnsafe();

        yield* bridge.beginSyncWaitTurn({
          runId,
          threadId,
          correlationId: "corr-abort-1",
          source: "qq_private",
          replyTarget: { kind: "qq_private", targetId: "1661715118" },
        });

        // Run finishes while HTTP route is still in sync wait -> held from pushing yet (no double-send)
        yield* bridge.handle({
          id: EventId.make("ev-s1"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: makeRun("run-sync-abort", "completed"),
        } as OrchestrationV2DomainEvent);
        expect(posted.filter((p) => p.path === "/v1/chief/turn-settled")).toHaveLength(0);

        // HTTP route interrupted/timed out -> releaseSyncWaitTurn immediately pushes the held reply!
        yield* bridge.releaseSyncWaitTurn(runId);
      }).pipe(Effect.provide(layer)),
    );

    const settledPosts = posted.filter((p) => p.path === "/v1/chief/turn-settled");
    expect(settledPosts).toHaveLength(1);
    expect(settledPosts[0]?.body["replyText"]).toBe("断连兜底回传成功！");
  });
});
