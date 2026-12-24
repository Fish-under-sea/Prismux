import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
} from "@prismux/core-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeAtollApprovalBridge } from "./AtollApprovalBridge.ts";
import { approvalPurpose, sessionIdentity, userInputBridgePlan } from "./AtollApprovalPolicy.ts";
import type {
  ProjectionRuntimeResponseContext,
  ProjectionThreadProviderContext,
} from "./ProjectionStore.ts";

const threadId = ThreadId.make("thread-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const providerSessionId = ProviderSessionId.make("session-1");
const requestId = RuntimeRequestId.make("request-1");
const providerInstanceId = ProviderInstanceId.make("custom");
const driver = ProviderDriverKind.make("codex");
const provider = {
  id: providerThreadId,
  appThreadId: threadId,
  providerInstanceId,
  providerSessionId,
  driver,
  nativeThreadRef: { nativeId: "abc", driver, strength: "strong" },
  ownerNodeId: null,
  status: "active",
} as OrchestrationV2ProviderThread;
const request = {
  id: requestId,
  nodeId: "n",
  kind: "command",
  status: "pending",
  responseCapability: { type: "live", providerSessionId },
} as OrchestrationV2RuntimeRequest;
const item = {
  type: "approval_request",
  requestId,
  requestKind: "command",
  title: null,
  threadId,
  nodeId: request.nodeId,
  providerThreadId,
  status: "waiting",
  prompt: "git status",
  reason: "查看变更",
} as Extract<OrchestrationV2TurnItem, { type: "approval_request" }>;

const event = (type: OrchestrationV2DomainEvent["type"], payload: unknown) =>
  ({ type, payload, threadId }) as OrchestrationV2DomainEvent;

describe("上岛边界", () => {
  it("只信任强绑定，ACP 使用显式配置，Pi 使用跨平台会话路径", () => {
    const identity = (name: string, nativeId: string, agent?: string) => {
      const kind = ProviderDriverKind.make(name);
      return sessionIdentity(
        threadId,
        {
          ...provider,
          driver: kind,
          nativeThreadRef: { driver: kind, nativeId, strength: "strong" },
        },
        agent,
      );
    };
    expect(identity("pi", "D:\\A\\session.jsonl")).toEqual({
      agent: "pi",
      nativeId: "D:/A/session.jsonl",
    });
    expect(identity("claudeAgent", "abc")?.agent).toBe("claude");
    expect(identity("antigravity", "abc")?.agent).toBe("agy");
    expect(identity("acpRegistry", "abc", "deepseek-harness")?.agent).toBe("dsh");
    expect(identity("acpRegistry", "abc", "oh-my-pi")?.agent).toBe("omp");
    expect(identity("acpRegistry", "abc", "unknown")).toBeUndefined();
    expect(identity("unknown", "abc", "codex")).toBeUndefined();
    for (const change of [
      { status: "closed" as const },
      { appThreadId: null },
      { providerSessionId: null },
      { ownerNodeId: request.nodeId },
      { nativeThreadRef: { driver, nativeId: "abc", strength: "weak" as const } },
    ])
      expect(sessionIdentity(threadId, { ...provider, ...change })).toBeUndefined();
  });

  it("保留完整命令和理由，长命令安全截断，含密钥、截断、警告、极高风险或非单次选项均留在本地", () => {
    expect(approvalPurpose(item)).toContain("git status");
    expect(approvalPurpose(item)).toContain("查看变更");
    for (const prompt of [
      "git status\n\u202eX",
      "git diff…",
      "echo $env:API_KEY",
      "echo token=secret",
      "curl --header 'Authorization: Bearer abcdefghijklmnop'",
      "rm -rf /",
      "cat .env",
      "git " + "A".repeat(600) + " && echo token=secret",
      "git " + "A".repeat(600) + " && rm -rf /",
      '{"content":"private"}',
      '{"command":"git status","cwd":{"content":"private"}}',
      '{"command":"git status","timeout":{"content":"private"}}',
      '{"command":"git status","path":"/w/other"}',
      '{"command":"first","command":"second"}',
      '{"command":"git status","cwd":"\\u002eenv"}',
      "update /w/a.ts\n+12 more",
      '{"grantRoot":"/w/scope"}',
      '{"kind":"writeStdin","command":"test"}',
      '{"command":"ls","networkApprovalContext":{"host":"example.test"}}',
      '{"fileSystem":{"read":["/w/scope"]}}',
      'Write: {"file_path":"demo.txt","content":"private"}',
      "Ran command",
      "Run command",
    ])
      expect(approvalPurpose({ ...item, prompt }), prompt).toBeUndefined();

    // 长命令（含无害制表符）在全文安全审查通过后安全裁剪到上限内，不再静默丢弃
    const longSafePrompt =
      "pwsh.exe -Command \"@'\n## 交接摘要\n\t" + "实现步骤说明 ".repeat(120) + "\n'@\"";
    const clippedDefault = approvalPurpose({ ...item, prompt: longSafePrompt });
    expect(clippedDefault).toBeDefined();
    expect([...(clippedDefault ?? "")].length).toBeLessThanOrEqual(500);
    expect(clippedDefault).toContain("内容较长，完整内容见 Prismux");
    const clippedExtended = approvalPurpose(
      { ...item, prompt: longSafePrompt },
      { capabilities: ["approval-claims-v1", "interactions-v1"] },
    );
    expect(clippedExtended).toBeDefined();
    expect([...(clippedExtended ?? "")].length).toBeLessThanOrEqual(2000);
    expect([...(clippedExtended ?? "")].length).toBeGreaterThan(500);

    const prompt = JSON.stringify({ command: "printf check", cwd: "/w", timeout: 15 }, null, 2);
    const purpose = approvalPurpose({ ...item, prompt });
    expect(purpose).toContain("printf check");
    expect(purpose).toContain("/w");
    expect(purpose).toContain("15");
    // MCP 授权带明确非警告 accept/decline 时可安全上岛
    expect(
      approvalPurpose({
        ...item,
        requestKind: "mcp-elicitation",
        prompt: "允许访问本地构建状态工具",
        options: [
          { decision: "accept", label: "允许" },
          { decision: "decline", label: "拒绝" },
        ],
      }),
    ).toContain("允许访问本地构建状态工具");
    expect(
      approvalPurpose({ ...item, options: [{ decision: "acceptAlways", label: "永久允许" }] }),
    ).toBeUndefined();
    expect(
      approvalPurpose({
        ...item,
        options: [
          { decision: "accept", label: "允许", warning: "请确认" },
          { decision: "decline", label: "拒绝" },
        ],
      }),
    ).toBeUndefined();

    // 用户询问：v3.0.4 二选一确认走 binary-ask，多选项等待 interactions-v1 能力后走 structured-question
    const binaryQuestionItem = {
      type: "user_input_request",
      requestId,
      threadId,
      nodeId: request.nodeId,
      providerThreadId,
      status: "waiting",
      questions: [
        {
          id: "q-channel",
          header: "发布通道",
          question: "本次构建要发往哪个通道？",
          options: [
            { label: "Beta 先行版", description: "仅推送给先行版" },
            { label: "暂不发布", description: "先留本地检查" },
          ],
        },
      ],
    } as unknown as Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
    const binaryPlan = userInputBridgePlan(binaryQuestionItem, ["approval-claims-v1"]);
    expect(binaryPlan?.mode).toBe("binary-ask");
    if (binaryPlan?.mode === "binary-ask") {
      expect(binaryPlan.acceptAnswer).toBe("Beta 先行版");
      expect(binaryPlan.declineAnswer).toBe("暂不发布");
    }
    const structuredPlan = userInputBridgePlan(binaryQuestionItem, [
      "approval-claims-v1",
      "interactions-v1",
    ]);
    expect(structuredPlan?.mode).toBe("structured-question");
    const multiOptionItem = {
      ...binaryQuestionItem,
      questions: [
        {
          ...binaryQuestionItem.questions[0]!,
          options: [
            ...binaryQuestionItem.questions[0]!.options,
            { label: "正式版", description: "全量推送" },
          ],
        },
      ],
    } as unknown as Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
    expect(userInputBridgePlan(multiOptionItem, ["approval-claims-v1"])).toBeUndefined();
    expect(
      userInputBridgePlan(multiOptionItem, ["approval-claims-v1", "interactions-v1"])?.mode,
    ).toBe("structured-question");
  });
});

const setup = Effect.fnUntraced(function* (
  options: {
    offline?: boolean;
    hold?: boolean;
    decision?: string;
    wrongId?: boolean;
    connected?: boolean;
    wrongSession?: boolean;
    wrongKind?: boolean;
  } = {},
) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const dispatched: Array<unknown> = [];
  const asked = yield* Deferred.make<void>();
  const answer = yield* Deferred.make<void>();
  const session = { id: providerSessionId, providerInstanceId, driver, status: "waiting" };
  const runtime = {
    request: options.wrongKind ? { ...request, kind: "file-read" } : request,
    item,
    session,
    node: {
      id: request.nodeId,
      threadId,
      kind: "approval_request",
      status: "waiting",
      runtimeRequestId: requestId,
      providerThreadId,
    },
  } as ProjectionRuntimeResponseContext;
  const selected = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      providerInstanceId,
      archivedAt: null,
      deletedAt: null,
    },
    providerThreads: [provider],
    providerSessions: [session],
  } as unknown as ProjectionThreadProviderContext;
  let context = runtime;
  let current = selected;
  const bridge = yield* makeAtollApprovalBridge({
    ...(options.connected === undefined
      ? {}
      : {
          liveAttachments: Effect.sync(() =>
            options.connected
              ? [
                  {
                    threadId,
                    providerSessionId: options.wrongSession
                      ? ProviderSessionId.make("old")
                      : providerSessionId,
                    providerInstanceId,
                  },
                ]
              : [],
          ),
        }),
    projections: {
      getRuntimeResponseContext: () => Effect.succeed(context),
      getThreadProviderContext: () => Effect.succeed(current),
    },
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: 1, storedEvents: [] };
      }),
    post: Effect.fnUntraced(function* (path: string, value: unknown) {
      const body = value as Record<string, unknown>;
      calls.push({ path, body });
      if (options.offline) return { ok: false, status: 404, data: null };
      if (path.endsWith("/sessions"))
        return {
          ok: true,
          status: 200,
          data: {
            ok: true,
            ttlMs: 30000,
            revision: body.revision,
            count: (body.sessions as unknown[]).length,
          },
        };
      if (path.endsWith("/ask")) {
        yield* Deferred.succeed(asked, undefined);
        if (options.hold) yield* Deferred.await(answer);
        return {
          ok: true,
          status: 200,
          data: { id: options.wrongId ? "other" : body.id, decision: options.decision ?? "accept" },
        };
      }
      return { ok: true, status: 200, data: { ok: true } };
    }),
  });
  const select = bridge.handle(event("provider-thread.updated", provider));
  const first = bridge.handle(event("runtime-request.updated", request));
  const second = bridge.handle(event("turn-item.updated", item));
  const send = Effect.gen(function* () {
    yield* select;
    yield* first;
    yield* second;
  });
  return {
    ...bridge,
    calls,
    dispatched,
    asked,
    answer,
    send,
    select,
    first,
    second,
    resolve: () => {
      context = { ...runtime, request: { ...request, status: "resolved" } };
    },
    change: () => {
      context = { ...runtime, item: { ...item, prompt: "git add ." } };
    },
    switchProvider: () => {
      current = { ...selected, thread: { ...selected.thread, activeProviderThreadId: null } };
    },
  };
});

describe("Prismux 与 Atoll 的会话联动", () => {
  it.effect("启动时只登记运行中且与投影匹配的会话，漏掉分离事件也会释放", () =>
    Effect.gen(function* () {
      const stale = yield* setup({ connected: true, wrongSession: true });
      const options = { connected: true };
      const b = yield* setup(options);
      yield* TestClock.adjust("100 millis");
      expect(stale.calls).toHaveLength(0);
      yield* stale.send;
      yield* stale.drain();
      expect(stale.calls).toHaveLength(0);
      expect(stale.dispatched).toHaveLength(0);
      expect(b.calls).toHaveLength(1);
      expect(b.calls[0]?.body.sessions).toMatchObject([{ agent: "codex" }]);
      options.connected = false;
      yield* TestClock.adjust("11 seconds");
      expect(b.calls.at(-1)?.body.sessions).toEqual([]);
      const count = b.calls.length;
      yield* TestClock.adjust("65 seconds");
      expect(b.calls).toHaveLength(count);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("后安装的插件自动接收已有会话，无需重新选择或触发审批", () =>
    Effect.gen(function* () {
      const options = { connected: true, offline: true };
      const b = yield* setup(options);
      yield* TestClock.adjust("1 second");
      expect(b.calls).toHaveLength(1);
      options.offline = false;
      yield* TestClock.adjust("30 seconds");
      expect(b.calls).toHaveLength(2);
      expect(b.calls[1]?.body.sessions).toMatchObject([{ agent: "codex" }]);
      expect(b.dispatched).toHaveLength(0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("切换到已绑定的主会话时立即登记，不依赖下一次工具调用", () =>
    Effect.gen(function* () {
      const b = yield* setup();
      yield* b.handle(
        event("thread.provider-switched", {
          activeProviderThreadId: providerThreadId,
          providerInstanceId,
        }),
      );
      yield* TestClock.adjust("100 millis");
      expect(b.calls).toHaveLength(1);
      expect(b.calls[0]?.body.sessions).toMatchObject([{ agent: "codex" }]);
      expect(b.dispatched).toHaveLength(0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("服务晚于会话启动时，从已绑定的活动投影恢复选中会话", () =>
    Effect.gen(function* () {
      const b = yield* setup();
      yield* b.first;
      yield* b.second;
      yield* b.drain();
      expect(b.dispatched).toHaveLength(1);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("已切换代理的旧线程更新不能登记租约", () =>
    Effect.gen(function* () {
      const b = yield* setup();
      b.switchProvider();
      yield* b.send;
      yield* b.drain();
      expect(b.calls).toHaveLength(0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("释放后即便重新选回同一个会话，旧请求也不能复活", () =>
    Effect.gen(function* () {
      const b = yield* setup({ hold: true });
      yield* b.send;
      yield* Deferred.await(b.asked);
      yield* b.handle(event("thread.provider-switched", { activeProviderThreadId: null }));
      yield* b.send;
      yield* Deferred.succeed(b.answer, undefined);
      yield* b.drain();
      expect(b.dispatched).toHaveLength(0);
      expect(b.calls.filter((c) => c.path.endsWith("/ask"))).toHaveLength(1);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect.each([false, true])("详情先于请求为 %s 时只答一次", (reversed) =>
    Effect.gen(function* () {
      const b = yield* setup({ decision: reversed ? "decline" : "accept" });
      yield* b.select;
      yield* reversed ? b.second : b.first;
      yield* b.drain();
      expect(b.calls.some((c) => c.path.endsWith("/ask"))).toBe(false);
      yield* reversed ? b.first : b.second;
      yield* b.drain();
      yield* b.send;
      yield* b.drain();
      const asks = b.calls.filter((c) => c.path.endsWith("/ask"));
      expect(asks).toHaveLength(1);
      expect(asks[0]?.body).toMatchObject({
        agent: "codex",
        sessionKey: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      });
      expect(JSON.stringify(b.calls)).not.toMatch(/thread-1|session-1|request-1|"abc"/);
      expect(b.dispatched).toEqual([
        expect.objectContaining({
          type: "runtime-request.respond",
          threadId,
          requestId,
          decision: reversed ? "decline" : "accept",
        }),
      ]);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("插件缺席、错误编号、本地回退和扩大权限的答复不能覆盖本地审批", () =>
    Effect.gen(function* () {
      for (const options of [
        { offline: true },
        { wrongId: true },
        { wrongKind: true },
        { decision: "local" },
        { decision: "acceptAlways" },
      ]) {
        const b = yield* setup(options);
        yield* b.send;
        yield* b.drain();
        expect(b.dispatched).toHaveLength(0);
        if (options.offline || options.wrongKind)
          expect(b.calls.some((c) => c.path.endsWith("/ask"))).toBe(false);
      }
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("本地答复、切换线程和内容改变均会使迟到答复失效", () =>
    Effect.gen(function* () {
      for (const key of ["resolve", "switchProvider", "change"] as const) {
        const b = yield* setup({ hold: true });
        yield* b.send;
        yield* Deferred.await(b.asked);
        b[key]();
        yield* Deferred.succeed(b.answer, undefined);
        yield* b.drain();
        expect(b.dispatched).toHaveLength(0);
      }
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("心跳只续期活动会话，分离后立刻撤回并停止心跳", () =>
    Effect.gen(function* () {
      const b = yield* setup({ hold: true });
      yield* b.send;
      yield* Deferred.await(b.asked);
      yield* TestClock.adjust("11 seconds");
      const snapshots = () =>
        b.calls.filter((c) => c.path.endsWith("/sessions")).map((c) => c.body);
      expect(snapshots().length).toBeGreaterThan(1);
      yield* b.handle(event("provider-session.detached", { providerSessionId }));
      yield* TestClock.adjust("100 millis");
      expect(snapshots().at(-1)?.sessions).toEqual([]);
      const count = snapshots().length;
      yield* TestClock.adjust("31 seconds");
      expect(snapshots()).toHaveLength(count);
      yield* Deferred.succeed(b.answer, undefined);
      yield* b.drain();
      expect(b.dispatched).toHaveLength(0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect("原生审批在本地完成时撤掉岛上请求", () =>
    Effect.gen(function* () {
      const b = yield* setup({ hold: true });
      yield* b.send;
      yield* Deferred.await(b.asked);
      yield* b.handle(event("runtime-request.updated", { ...request, status: "resolved" }));
      yield* b.drain();
      const ask = b.calls.find((c) => c.path.endsWith("/ask"));
      expect(b.calls).toContainEqual({
        path: "/v1/plugins/runtime/atoll/cancel",
        body: { id: ask?.body.id, owner: ask?.body.owner },
      });
      expect(b.dispatched).toHaveLength(0);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
  it.effect(
    "用户询问在 Atoll 仅开放 approval-claims-v1 时支持二选一上岛并在开放 interactions-v1 后支持完整结构化问答",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<unknown> = [];
        const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
        const session = { id: providerSessionId, providerInstanceId, driver, status: "waiting" };
        const qRequest = {
          ...request,
          kind: "user_input",
        } as OrchestrationV2RuntimeRequest;
        const qItem = {
          type: "user_input_request",
          requestId,
          threadId,
          nodeId: request.nodeId,
          providerThreadId,
          status: "waiting",
          questions: [
            {
              id: "q-target",
              header: "目标",
              question: "选择发布方式",
              options: [
                { label: "Beta", description: "先行版", value: "beta" },
                { label: "取消", description: "暂不发", value: "cancel" },
              ],
            },
          ],
        } as unknown as Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
        const bridge = yield* makeAtollApprovalBridge({
          projections: {
            getRuntimeResponseContext: () =>
              Effect.succeed({
                request: qRequest,
                item: qItem,
                session,
                node: {
                  id: request.nodeId,
                  threadId,
                  kind: "user_input_request",
                  status: "waiting",
                  runtimeRequestId: requestId,
                  providerThreadId,
                },
              } as ProjectionRuntimeResponseContext),
            getThreadProviderContext: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  activeProviderThreadId: providerThreadId,
                  providerInstanceId,
                  archivedAt: null,
                  deletedAt: null,
                },
                providerThreads: [provider],
                providerSessions: [session],
              } as unknown as ProjectionThreadProviderContext),
          },
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] };
            }),
          post: (path: string, value: unknown) =>
            Effect.sync(() => {
              const body = value as Record<string, unknown>;
              calls.push({ path, body });
              if (path.endsWith("/sessions")) {
                return {
                  ok: true,
                  status: 200,
                  data: {
                    ok: true,
                    ttlMs: 30000,
                    revision: body.revision,
                    count: (body.sessions as unknown[]).length,
                    capabilities: ["approval-claims-v1", "interactions-v1"],
                  },
                };
              }
              if (path.endsWith("/question")) {
                return {
                  ok: true,
                  status: 200,
                  data: {
                    id: body.id,
                    action: "answer",
                    answers: [{ id: "q-target", selected: ["Beta"] }],
                  },
                };
              }
              return { ok: true, status: 200, data: { ok: true } };
            }),
        });
        yield* bridge.handle(event("provider-thread.updated", provider));
        yield* bridge.handle(event("runtime-request.updated", qRequest));
        yield* bridge.handle(event("turn-item.updated", qItem));
        yield* bridge.drain();
        expect(calls.some((c) => c.path.endsWith("/question"))).toBe(true);
        expect(dispatched).toEqual([
          expect.objectContaining({
            type: "runtime-request.respond",
            threadId,
            requestId,
            answers: { "q-target": "beta" },
          }),
        ]);
      }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
