// @effect-diagnostics nodeBuiltinImport:off -- creates temporary skill files for ClaudeAdapterV2 context injection tests
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@prismux/core-contracts";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import { beforeEach, vi } from "vite-plus/test";

import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeSdk>()),
  resolveSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({ homePath: "" });
const TEST_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "medium" }],
} satisfies ModelSelection;

const NATIVE_SESSION_ID = "native-thread-claude-ctx-injection";

function makeSdkFrame(frame: unknown): SDKMessage {
  return frame as SDKMessage;
}

function makeInitFrame(input: {
  readonly uuid: string;
  readonly skills: ReadonlyArray<string | { readonly name: string; readonly description?: string }>;
}): SDKMessage {
  return makeSdkFrame({
    type: "system",
    subtype: "init",
    cwd: "/workspace",
    session_id: NATIVE_SESSION_ID,
    tools: ["Read", "Edit"],
    mcp_servers: [],
    model: "claude-sonnet-4-6",
    permissionMode: "default",
    apiKeySource: "user",
    claude_code_version: "2.1.0",
    capabilities: [],
    skills: input.skills,
    uuid: input.uuid,
  });
}

function makeAssistantFrame(uuid: string, text: string): SDKMessage {
  return makeSdkFrame({
    type: "assistant",
    message: {
      model: "claude-sonnet-4-6",
      id: `msg_${uuid}`,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
    parent_tool_use_id: null,
    uuid,
    session_id: NATIVE_SESSION_ID,
  });
}

function makeResultFrame(uuid: string, result = "Done."): SDKMessage {
  return makeSdkFrame({
    type: "result",
    subtype: "success",
    duration_ms: 10,
    duration_api_ms: 10,
    is_error: false,
    num_turns: 1,
    result,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    terminal_reason: "completed" satisfies NonNullable<SDKResultMessage["terminal_reason"]>,
    uuid,
    session_id: NATIVE_SESSION_ID,
  });
}

function upsertById<T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) return [...items, next];
  const updated = [...items];
  updated[index] = next;
  return updated;
}

const TestLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
);

const makeContextInjectionHarness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const rootDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "prismux-claude-ctx-inj-",
  });
  const workspaceDir = NodePath.join(rootDir, "workspace");
  const claudeConfigDir = NodePath.join(rootDir, "claude-config");
  const attachmentsDir = NodePath.join(rootDir, "attachments");
  const emptySystemDir = NodePath.join(rootDir, "empty-system");
  NodeFS.mkdirSync(NodePath.join(workspaceDir, ".git"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(workspaceDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  NodeFS.mkdirSync(NodePath.join(workspaceDir, ".claude", "skills", "alpha-pipe"), {
    recursive: true,
  });
  NodeFS.mkdirSync(NodePath.join(claudeConfigDir, "skills", "beta-fold"), { recursive: true });
  NodeFS.mkdirSync(attachmentsDir, { recursive: true });
  NodeFS.mkdirSync(emptySystemDir, { recursive: true });

  NodeFS.writeFileSync(
    NodePath.join(workspaceDir, ".claude", "skills", "alpha-pipe", "SKILL.md"),
    [
      "---",
      "name: alpha-pipe",
      "description: |",
      "  Workspace alpha line 1.",
      "  Workspace alpha line 2.",
      "---",
      "# Alpha",
    ].join("\n"),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(claudeConfigDir, "skills", "beta-fold", "SKILL.md"),
    [
      "---",
      "name: beta-fold",
      "description: >-",
      "  User beta folded line 1",
      "  and line 2.",
      "---",
      "# Beta",
    ].join("\n"),
    "utf8",
  );
  NodeFS.mkdirSync(NodePath.join(workspaceDir, ".claude", "skills", "hidden-pipe"), {
    recursive: true,
  });
  NodeFS.writeFileSync(
    NodePath.join(workspaceDir, ".claude", "skills", "hidden-pipe", "SKILL.md"),
    [
      "---",
      "name: hidden-pipe",
      "user-invocable: false",
      "description: |",
      "  Hidden multiline line 1.",
      "  Hidden multiline line 2.",
      "---",
      "# Hidden",
    ].join("\n"),
    "utf8",
  );

  const sdkMessages = yield* Queue.unbounded<SDKMessage>();
  const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
  const offerAndWait = Effect.fnUntraced(function* (message: SDKMessage) {
    const processed = yield* Deferred.make<void>();
    processedMessages.set(message, processed);
    yield* Queue.offer(sdkMessages, message);
    yield* Deferred.await(processed);
  });

  const openedQueries: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions[] = [];
  const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
    instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_CLAUDE_SETTINGS,
    environment: {
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      PROGRAMFILES: emptySystemDir,
      ProgramFiles: emptySystemDir,
      PROGRAMDATA: emptySystemDir,
      ProgramData: emptySystemDir,
    },
    attachmentsDir,
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator,
    queryRunner: {
      allocateSessionId: Effect.succeed(NATIVE_SESSION_ID),
      open: ({ options }) =>
        Effect.succeed({
          messages: Stream.fromQueue(sdkMessages).pipe(
            Stream.flatMap((message) =>
              Stream.make(message).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    Effect.suspend(() => {
                      const processed = processedMessages.get(message);
                      return processed === undefined
                        ? Effect.void
                        : Deferred.succeed(processed, undefined);
                    }),
                  ).pipe(Stream.drain),
                ),
              ),
            ),
          ),
          offer: (_message: SDKUserMessage) => Effect.void,
          setModel: () => Effect.void,
          applyFlagSettings: () => Effect.void,
          setPermissionMode: () => Effect.void,
          renameSession: () => Effect.void,
          backgroundTasks: () => Effect.succeed(false),
          mcpServerStatus: Effect.succeed([]),
          readMcpResource: () => Effect.die("unused"),
          callMcpTool: () => Effect.die("unused"),
          mcpAuthenticate: () => Effect.die("unused"),
          mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
          reconnectMcpServer: () => Effect.die("unused"),
          listPermissionRules: Effect.succeed([]),
          stopTask: () => Effect.void,
          interrupt: Effect.void,
          close: Effect.void,
        } satisfies ClaudeAdapterV2.ClaudeAgentSdkQuerySession & {
          readonly [key: string]: unknown;
        }).pipe(Effect.tap(() => Effect.sync(() => openedQueries.push(options)))),
      forkSession: () => Effect.die("unused"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
    },
  });

  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: workspaceDir,
  });
  const threadId = ThreadId.make("thread-claude-ctx-injection");
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("session-claude-ctx-injection"),
    modelSelection: TEST_MODEL_SELECTION,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: TEST_MODEL_SELECTION,
    runtimePolicy,
  });

  const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
  const terminalReceipts =
    yield* Queue.unbounded<
      Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
    >();
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "turn.terminal") {
          yield* Queue.offer(terminalReceipts, event);
        }
      }),
    ),
    Effect.forkScoped,
  );

  const makeTurnInput = (options: {
    readonly ordinal: number;
    readonly text: string;
    readonly resume?: boolean;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "provider";
  }): ProviderAdapter.ProviderAdapterV2TurnInput => {
    const now = DateTime.makeUnsafe("2026-11-29T10:00:00Z");
    const attemptId = RunAttemptId.make(`attempt-ctx-${options.ordinal}`);
    const appThread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project-ctx"),
      title: "Claude context injection test",
      providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
      modelSelection: TEST_MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    return {
      appThread,
      threadId,
      runId: RunId.make(`run-ctx-${options.ordinal}`),
      runOrdinal: options.ordinal,
      providerTurnOrdinal: options.ordinal,
      attemptId,
      rootNodeId: NodeId.make(`node-ctx-${options.ordinal}`),
      providerThread,
      message: {
        createdBy: options.createdBy ?? "user",
        creationSource: options.creationSource ?? "web",
        messageId: MessageId.make(`msg-ctx-${options.ordinal}`),
        text: options.text,
        attachments: [],
      },
      modelSelection: TEST_MODEL_SELECTION,
      runtimePolicy,
      ...(options.resume ? { resume: true } : {}),
    };
  };

  const skillCatalogEvents = () =>
    events.flatMap((event) =>
      event.type === "turn_item.updated" &&
      event.turnItem.type === "context_injection" &&
      event.turnItem.sourceKind === "skill-catalog"
        ? [event.turnItem]
        : [],
    );

  const projectedSkillCatalogItems = () => {
    let items: Array<Extract<OrchestrationV2TurnItem, { readonly type: "context_injection" }>> = [];
    for (const item of skillCatalogEvents()) {
      items = upsertById(items, item);
    }
    return items;
  };

  return {
    workspaceDir,
    claudeConfigDir,
    runtime,
    openedQueries,
    offerAndWait,
    terminalReceipts,
    makeTurnInput,
    events,
    skillCatalogEvents,
    projectedSkillCatalogItems,
  };
});

describe("ClaudeAdapterV2 首轮提示词", () => {
  it.effect("恢复原生会话时沿用首轮提示词，后续用户输入不改变系统前缀", () =>
    Effect.gen(function* () {
      const first = yield* makeContextInjectionHarness;
      const prompt = "检查 iOS 模拟器的启动页面。";
      const turn = first.makeTurnInput({ ordinal: 1, text: prompt });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test"),
        threadId: turn.threadId,
        providerSessionId: first.runtime.providerSessionId,
        providerInstanceId: TEST_MODEL_SELECTION.instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: true,
        capabilities: new Set(["device"]),
      });
      yield* first.runtime.startTurn(turn);
      yield* first.offerAndWait(makeAssistantFrame("assistant-1", "完成"));
      yield* first.offerAndWait(makeResultFrame("result-1", "完成"));
      yield* Queue.take(first.terminalReceipts);
      const update = first.events.findLast((event) => event.type === "provider_thread.updated");
      assert.isDefined(update);
      assert.equal(update.providerThread.nativeMetadata?.claudeFrozenPromptSeed?.prompt, prompt);
      const prefix = first.openedQueries[0]?.systemPrompt;
      assert.include(JSON.stringify(prefix), "## Prismux devices");

      const restored = yield* makeContextInjectionHarness;
      yield* restored.runtime.startTurn({
        ...restored.makeTurnInput({ ordinal: 2, text: "只回复收到。" }),
        providerThread: update.providerThread,
      });
      assert.equal(restored.openedQueries[0]?.resume, NATIVE_SESSION_ID);
      assert.deepEqual(restored.openedQueries[0]?.systemPrompt, prefix);
      yield* restored.offerAndWait(makeResultFrame("result-2", "收到"));
      yield* Queue.take(restored.terminalReceipts);
    }).pipe(Effect.provide(TestLayer)),
  );
});

describe("ClaudeAdapterV2 context_injection skill-catalog deduplication", () => {
  it.effect(
    "emits <= 1 skill-catalog on Turn 1 when system/init matches local multiline skills, 0 on Turns 2-4, and 1 supersedesPrevious on genuine change",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeContextInjectionHarness;

        // Turn 1: attachTurn discovers alpha-pipe (multiline |) + beta-fold (multiline >-)
        yield* harness.runtime.startTurn(
          harness.makeTurnInput({ ordinal: 1, text: "Turn 1 prompt" }),
        );
        // system/init arrives with bare skill names (no descriptions) in reverse order
        yield* harness.offerAndWait(
          makeInitFrame({ uuid: "init-1", skills: ["hidden-pipe", "beta-fold", "alpha-pipe"] }),
        );
        yield* harness.offerAndWait(makeAssistantFrame("asst-1", "Reply 1"));
        yield* harness.offerAndWait(makeResultFrame("res-1", "Reply 1"));
        yield* Queue.take(harness.terminalReceipts);

        assert.lengthOf(harness.skillCatalogEvents(), 1);
        assert.lengthOf(harness.projectedSkillCatalogItems(), 1);
        const turn1Item = harness.skillCatalogEvents()[0]!;
        assert.equal(turn1Item.baseline, true);
        assert.isUndefined(turn1Item.supersedesPrevious);
        assert.equal(turn1Item.statusLabel, "已载入");
        assert.deepEqual(turn1Item.entries, [
          {
            name: "alpha-pipe",
            description: "Workspace alpha line 1.\nWorkspace alpha line 2.",
          },
          {
            name: "beta-fold",
            description: "User beta folded line 1 and line 2.",
          },
          {
            name: "hidden-pipe",
            description: "Hidden multiline line 1.\nHidden multiline line 2.",
          },
        ]);

        // Turns 2..4: repeated turns with system/init bare names must emit ZERO redundant skill-catalog events.
        for (const ordinal of [2, 3, 4]) {
          const countBefore = harness.skillCatalogEvents().length;
          yield* harness.runtime.startTurn(
            harness.makeTurnInput({ ordinal, text: `Turn ${ordinal} prompt` }),
          );
          yield* harness.offerAndWait(
            makeInitFrame({
              uuid: `init-${ordinal}`,
              skills: ["alpha-pipe", "beta-fold", "hidden-pipe"],
            }),
          );
          yield* harness.offerAndWait(makeAssistantFrame(`asst-${ordinal}`, `Reply ${ordinal}`));
          yield* harness.offerAndWait(makeResultFrame(`res-${ordinal}`, `Reply ${ordinal}`));
          yield* Queue.take(harness.terminalReceipts);

          assert.equal(
            harness.skillCatalogEvents().length,
            countBefore,
            `Turn ${ordinal} must not emit redundant skill-catalog items`,
          );
        }

        assert.lengthOf(harness.projectedSkillCatalogItems(), 1);

        // Turn 5: genuine skill addition on disk emits a single supersedesPrevious update.
        NodeFS.mkdirSync(NodePath.join(harness.workspaceDir, ".claude", "skills", "gamma-new"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(harness.workspaceDir, ".claude", "skills", "gamma-new", "SKILL.md"),
          ["---", "name: gamma-new", "description: Newly added skill.", "---"].join("\n"),
          "utf8",
        );

        yield* harness.runtime.startTurn(
          harness.makeTurnInput({ ordinal: 5, text: "Turn 5 prompt" }),
        );
        yield* harness.offerAndWait(
          makeInitFrame({
            uuid: "init-5",
            skills: ["alpha-pipe", "beta-fold", "gamma-new", "hidden-pipe"],
          }),
        );
        yield* harness.offerAndWait(makeAssistantFrame("asst-5", "Reply 5"));
        yield* harness.offerAndWait(makeResultFrame("res-5", "Reply 5"));
        yield* Queue.take(harness.terminalReceipts);

        assert.lengthOf(harness.skillCatalogEvents(), 2);
        assert.lengthOf(harness.projectedSkillCatalogItems(), 2);
        const turn5Item = harness.skillCatalogEvents()[1]!;
        assert.equal(turn5Item.supersedesPrevious, true);
        assert.isUndefined(turn5Item.baseline);
        assert.equal(turn5Item.statusLabel, "已更新");
        assert.deepEqual(
          turn5Item.entries?.map((entry) => entry.name),
          ["alpha-pipe", "beta-fold", "gamma-new", "hidden-pipe"],
        );
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect(
    "updates Turn 1 skill-catalog in place keeping baseline: true when system/init adds genuinely new SDK-only skills, and emits 0 duplicates on Turns 2-3",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeContextInjectionHarness;

        yield* harness.runtime.startTurn(
          harness.makeTurnInput({ ordinal: 1, text: "Turn 1 prompt" }),
        );
        yield* harness.offerAndWait(
          makeInitFrame({
            uuid: "init-sdk-1",
            skills: [
              "alpha-pipe",
              "beta-fold",
              { name: "sdk-only-skill", description: "Injected by Claude SDK" },
            ],
          }),
        );
        yield* harness.offerAndWait(makeAssistantFrame("asst-sdk-1", "Reply 1"));
        yield* harness.offerAndWait(makeResultFrame("res-sdk-1", "Reply 1"));
        yield* Queue.take(harness.terminalReceipts);

        // Two updates may occur in Turn 1 (attachTurn + init enrichment), BOTH targeting the same
        // turnItem.id / nativeItemId / ordinal so projection has strictly 1 Turn 1 item with baseline: true.
        const turn1Events = harness.skillCatalogEvents();
        assert.lengthOf(turn1Events, 2);
        assert.equal(turn1Events[0]!.id, turn1Events[1]!.id);
        assert.equal(turn1Events[0]!.ordinal, turn1Events[1]!.ordinal);
        assert.equal(
          turn1Events[0]!.nativeItemRef?.nativeId,
          `context-injection:${turn1Events[0]!.providerTurnId}:skill-catalog`,
        );
        assert.equal(
          turn1Events[1]!.nativeItemRef?.nativeId,
          `context-injection:${turn1Events[1]!.providerTurnId}:skill-catalog`,
        );
        const projectedAfterTurn1 = harness.projectedSkillCatalogItems();
        assert.lengthOf(projectedAfterTurn1, 1);
        const turn1Projected = projectedAfterTurn1[0]!;
        assert.equal(turn1Projected.baseline, true);
        assert.isUndefined(turn1Projected.supersedesPrevious);
        assert.equal(turn1Projected.statusLabel, "已载入");
        assert.deepEqual(turn1Projected.entries, [
          {
            name: "alpha-pipe",
            description: "Workspace alpha line 1.\nWorkspace alpha line 2.",
          },
          {
            name: "beta-fold",
            description: "User beta folded line 1 and line 2.",
          },
          {
            name: "hidden-pipe",
            description: "Hidden multiline line 1.\nHidden multiline line 2.",
          },
          {
            name: "sdk-only-skill",
            description: "Injected by Claude SDK",
          },
        ]);

        // Turns 2 & 3 emit zero additional skill-catalog events regardless of whether system/init fires.
        const eventCountAfterTurn1 = harness.skillCatalogEvents().length;
        yield* harness.runtime.startTurn(
          harness.makeTurnInput({ ordinal: 2, text: "Turn 2 prompt" }),
        );
        yield* harness.offerAndWait(makeAssistantFrame("asst-sdk-2", "Reply 2"));
        yield* harness.offerAndWait(makeResultFrame("res-sdk-2", "Reply 2"));
        yield* Queue.take(harness.terminalReceipts);
        assert.equal(harness.skillCatalogEvents().length, eventCountAfterTurn1);

        yield* harness.runtime.startTurn(
          harness.makeTurnInput({ ordinal: 3, text: "Turn 3 prompt" }),
        );
        yield* harness.offerAndWait(
          makeInitFrame({
            uuid: "init-sdk-3",
            skills: [
              { name: "sdk-only-skill", description: "Injected by Claude SDK" },
              "beta-fold",
              "alpha-pipe",
            ],
          }),
        );
        yield* harness.offerAndWait(makeAssistantFrame("asst-sdk-3", "Reply 3"));
        yield* harness.offerAndWait(makeResultFrame("res-sdk-3", "Reply 3"));
        yield* Queue.take(harness.terminalReceipts);
        assert.equal(harness.skillCatalogEvents().length, eventCountAfterTurn1);
        assert.lengthOf(harness.projectedSkillCatalogItems(), 1);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect(
    "skips emitInitContextInjections on resume and continuation turns matching attachTurn",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeContextInjectionHarness;

        // 1. Resume turn: attachTurn skips observeTurn, and system/init arrives while activeTurn is live.
        yield* harness.runtime.startTurn(
          harness.makeTurnInput({
            ordinal: 1,
            text: "Resume",
            resume: true,
          }),
        );
        yield* harness.offerAndWait(
          makeInitFrame({ uuid: "init-resume-1", skills: ["alpha-pipe", "sdk-resume-skill"] }),
        );
        yield* harness.offerAndWait(makeAssistantFrame("asst-resume-1", "Resumed"));
        yield* harness.offerAndWait(makeResultFrame("res-resume-1", "Resumed"));
        yield* Queue.take(harness.terminalReceipts);

        assert.lengthOf(harness.skillCatalogEvents(), 0);
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "context_injection",
          ),
        );

        // 2. Continuation turn: neither attachTurn nor system/init emits context_injection items.
        yield* harness.runtime.startTurn(
          harness.makeTurnInput({
            ordinal: 2,
            text: "Continuation",
            createdBy: "agent",
            creationSource: "provider",
          }),
        );
        yield* harness.offerAndWait(
          makeInitFrame({ uuid: "init-cont-2", skills: ["alpha-pipe", "sdk-cont-skill"] }),
        );
        yield* Queue.take(harness.terminalReceipts);

        assert.lengthOf(harness.skillCatalogEvents(), 0);
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "context_injection",
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
