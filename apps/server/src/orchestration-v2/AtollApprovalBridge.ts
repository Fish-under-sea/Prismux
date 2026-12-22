import {
  CommandId,
  isQueuedProviderThreadPlaceholder,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  type ProviderSessionId,
  type RuntimeRequestId,
  type ThreadId,
} from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  MemoryDaemonClient,
  type MemoryDaemonClientService,
} from "../memory/MemoryDaemonClient.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { approvalPurpose, sessionIdentity } from "./AtollApprovalPolicy.ts";
import { OrchestratorV2, type OrchestratorV2Shape } from "./Orchestrator.ts";
import {
  ProviderSessionManagerV2,
  type ProviderSessionManagerV2Shape,
} from "./ProviderSessionManager.ts";
import { ProjectionStoreV2, type ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const base = "/v1/plugins/runtime/atoll/";
const renewMs = 10_000;
const maxSessions = 128;
interface Dependencies {
  readonly liveAttachments?: ProviderSessionManagerV2Shape["liveAttachments"];
  readonly post: NonNullable<MemoryDaemonClientService["postOwnerDaemonJson"]>;
  readonly projections: Pick<
    ProjectionStoreV2Shape,
    "getRuntimeResponseContext" | "getThreadProviderContext"
  >;
  readonly dispatch: OrchestratorV2Shape["dispatch"];
  readonly registeredAgent?: (id: ProviderInstanceId) => Effect.Effect<string | undefined>;
}
interface Binding {
  readonly provider: OrchestrationV2ProviderThread;
  readonly agent: string;
  readonly sessionKey: string;
}
interface Pending {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  seen: number;
  id?: string;
  worker?: Fiber.Fiber<void>;
}

// 每个服务实例使用独立所有者。凭证只存在于守护进程与插件之间，投影中的真实会话标识不会离开服务。
export const makeAtollApprovalBridge = Effect.fnUntraced(function* ({
  post,
  liveAttachments,
  projections,
  dispatch,
  registeredAgent,
}: Dependencies) {
  const scope = yield* Effect.scope;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const owner = yield* random.uuidV4();
  const selected = new Map<ThreadId, Binding>();
  const pending = new Map<string, Pending>();
  const completed = new Set<string>();
  const wake = yield* Queue.sliding<void>(1);
  const lock = yield* Semaphore.make(1);
  let revision = 0;
  let acceptedRevision = 0;
  let generation = 0;
  let confirmed = -1;
  let nextRenewal = 0;
  let installed = false;
  let claimed = false;

  function changed() {
    generation++;
    Queue.offerUnsafe(wake, undefined);
  }

  const synchronize = lock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (confirmed === generation && now < nextRenewal) return true;
      if (!selected.size && !claimed) return false;
      const version = generation;
      const unique = new Map<string, { agent: string; sessionKey: string }>();
      for (const { agent, sessionKey } of selected.values())
        unique.set(agent + "." + sessionKey, { agent, sessionKey });
      const sessions = Array.from(unique.values());
      const sent = ++revision;
      // 请求到达对端后本地可能超时，此时仍应尝试主动释放。
      claimed = true;
      const { ok, status, data } = yield* post(
        base + "sessions",
        { owner, revision: sent, sessions },
        { timeoutMs: 3500 },
      );
      installed = status !== 404 && status !== 403;
      const valid =
        ok &&
        status === 200 &&
        Predicate.isObject(data) &&
        data.ok === true &&
        data.revision === sent &&
        data.count === sessions.length &&
        data.ttlMs === 30_000;
      confirmed = valid ? version : -1;
      if (valid) acceptedRevision = sent;
      nextRenewal = now + renewMs;
      claimed = installed && (!valid || sessions.length !== 0);
      return valid && version === generation;
    }),
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (claimed)
        yield* post(
          base + "sessions",
          { owner, revision: ++revision, sessions: [] },
          { timeoutMs: 2500 },
        );
    }),
  );

  function finish(key: string, entry: Pending) {
    if (pending.get(key) !== entry) return;
    pending.delete(key);
    completed.add(key);
    if (completed.size > 512) completed.delete(completed.values().next().value!);
  }
  const cancel = Effect.fnUntraced(function* (key: string, entry: Pending) {
    finish(key, entry);
    if (entry.worker) yield* Fiber.interrupt(entry.worker).pipe(Effect.forkIn(scope));
    if (entry.id)
      yield* post(base + "cancel", { owner, id: entry.id }, { timeoutMs: 3000 }).pipe(
        Effect.forkIn(scope, { startImmediately: true }),
      );
  });
  const release = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (selected.delete(threadId)) changed();
    for (const [key, entry] of pending) if (entry.threadId === threadId) yield* cancel(key, entry);
  });
  const readSelection = Effect.fnUntraced(function* (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
  ) {
    const { thread, providerThreads, providerSessions } =
      yield* projections.getThreadProviderContext(threadId, instanceId);
    const active = providerThreads.find((t) => t.id === thread.activeProviderThreadId);
    if (
      !active ||
      thread.id !== threadId ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      active.appThreadId !== threadId ||
      active.ownerNodeId !== null ||
      active.providerInstanceId !== thread.providerInstanceId ||
      (active.status !== "active" && active.status !== "idle") ||
      active.nativeThreadRef?.strength !== "strong" ||
      active.nativeThreadRef.driver !== active.driver ||
      !providerSessions.some(
        (s) =>
          s.id === active.providerSessionId &&
          s.driver === active.driver &&
          s.providerInstanceId === active.providerInstanceId &&
          s.status !== "stopped" &&
          s.status !== "error",
      )
    )
      return;
    if (
      liveAttachments &&
      !(yield* liveAttachments).some(
        (link) =>
          link.threadId === threadId &&
          link.providerSessionId === active.providerSessionId &&
          link.providerInstanceId === active.providerInstanceId,
      )
    )
      return;
    return active;
  });

  function unchanged(
    previous: OrchestrationV2ProviderThread | undefined,
    provider: OrchestrationV2ProviderThread,
  ) {
    return (
      previous !== undefined &&
      previous.id === provider.id &&
      previous.driver === provider.driver &&
      previous.providerSessionId === provider.providerSessionId &&
      previous.providerInstanceId === provider.providerInstanceId &&
      previous.nativeThreadRef?.nativeId === provider.nativeThreadRef?.nativeId &&
      provider.nativeThreadRef?.driver === provider.driver &&
      provider.nativeThreadRef.strength === "strong" &&
      (provider.status === "idle" || provider.status === "active") &&
      provider.ownerNodeId === null
    );
  }
  const select = Effect.fnUntraced(function* (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
    restoring?: ProviderSessionId,
  ) {
    const previous = selected.get(threadId)?.provider;
    const provider = yield* readSelection(threadId, instanceId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (restoring && (selected.has(threadId) || provider?.providerSessionId !== restoring)) return;
    if (provider && unchanged(previous, provider)) return;
    if (previous) yield* release(threadId);
    if (!provider || selected.size >= maxSessions) return;
    const configured =
      registeredAgent && (provider.driver === "acpRegistry" || provider.driver === "pi")
        ? yield* registeredAgent(provider.providerInstanceId)
        : undefined;
    const identity = sessionIdentity(threadId, provider, configured);
    if (!identity) return;
    const sessionKey = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(identity.nativeId))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    if (restoring && selected.has(threadId)) return;
    selected.set(threadId, { provider, agent: identity.agent, sessionKey });
    changed();
  });

  // 先恢复进程中仍有绑定的线程，再按事件增量维护。停止事件丢失也不能无限续租。
  const restore = Effect.fnUntraced(function* (onlyThread?: ThreadId) {
    if (!liveAttachments) return;
    const live = yield* liveAttachments;
    for (const { threadId, providerInstanceId, providerSessionId } of live) {
      if (onlyThread !== undefined && onlyThread !== threadId) continue;
      if (selected.has(threadId)) continue;
      if (selected.size >= maxSessions) break;
      yield* select(threadId, providerInstanceId, providerSessionId);
    }
  });
  yield* forkParked(
    Effect.gen(function* () {
      yield* restore();
      while (true) {
        if (selected.size) {
          // 插件可能晚于会话才启用。未安装时只对仍在运行的会话低频重试。
          yield* Queue.take(wake).pipe(Effect.timeoutOption(installed ? renewMs : 30_000));
          if (liveAttachments) {
            const current = new Set<ThreadId>();
            for (const link of yield* liveAttachments) {
              const chosen = selected.get(link.threadId)?.provider;
              if (
                chosen?.providerSessionId === link.providerSessionId &&
                chosen.providerInstanceId === link.providerInstanceId
              )
                current.add(link.threadId);
            }
            for (const threadId of selected.keys())
              if (!current.has(threadId)) yield* release(threadId);
          }
        } else yield* Queue.take(wake);
        yield* synchronize;
      }
    }),
  );

  // 在发送和采纳答复前分别读取索引投影，避免把历史记录或旧代理的答复作用在当前线程。
  const inspect = Effect.fnUntraced(function* ({ threadId, requestId }: Pending, binding: Binding) {
    const { request, item, session, node } = yield* projections.getRuntimeResponseContext(
      threadId,
      requestId,
    );
    const p = binding.provider;
    if (
      !request ||
      request.id !== requestId ||
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      request.responseCapability.providerSessionId !== p.providerSessionId ||
      !["command", "permission", "file-change", "file-read"].includes(request.kind) ||
      !session ||
      session.id !== p.providerSessionId ||
      session.providerInstanceId !== p.providerInstanceId ||
      session.driver !== p.driver ||
      session.status === "stopped" ||
      session.status === "error" ||
      node?.id !== request.nodeId ||
      node.kind !== "approval_request" ||
      node.threadId !== threadId ||
      node.status !== "waiting" ||
      node.runtimeRequestId !== requestId ||
      node.providerThreadId !== p.id ||
      item?.type !== "approval_request" ||
      item.requestId !== requestId ||
      item.requestKind !== request.kind ||
      item.nodeId !== node.id ||
      item.threadId !== threadId ||
      item.providerThreadId !== p.id ||
      item.status !== "waiting"
    )
      return;
    const purpose = approvalPurpose(item);
    if (!purpose) return;
    const active = yield* readSelection(threadId, p.providerInstanceId);
    if (!active || !unchanged(p, active)) return;
    return purpose;
  });

  const forward = Effect.fnUntraced(function* (key: string, entry: Pending) {
    const { threadId, requestId } = entry;
    const binding = selected.get(threadId);
    if (!binding || !(yield* synchronize)) return;
    const current = () => selected.get(threadId) === binding && pending.get(key) === entry;
    const purpose = yield* inspect(entry, binding);
    if (!purpose || !current()) return;
    const id = yield* random.uuidV4();
    if (!current() || confirmed !== generation) return;
    entry.id = id;
    const { agent, sessionKey } = binding;
    const { ok, status, data } = yield* post(
      base + "ask",
      { owner, id, agent, sessionKey, revision: acceptedRevision, purpose },
      { timeoutMs: 125_000 },
    );
    if (
      !ok ||
      status !== 200 ||
      !Predicate.isObject(data) ||
      data.id !== id ||
      (data.decision !== "accept" && data.decision !== "decline") ||
      !current()
    )
      return;
    if ((yield* inspect(entry, binding)) !== purpose || !current()) return;
    // 自己的答复也会发布终态事件，提交开始后不能再由该事件中断提交。
    finish(key, entry);
    yield* dispatch({
      type: "runtime-request.respond",
      threadId,
      requestId,
      commandId: CommandId.make("server:atoll:" + id),
      decision: data.decision,
    });
  });

  // Codex 和 Pi 发布请求与详情的顺序不同。只在两份事件都就绪时启动一个可中断的工作协程。
  const observe = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    part: number,
  ) {
    const key = threadId.length + ":" + threadId + requestId;
    if (completed.has(key)) return;
    let entry = pending.get(key);
    if (!part) {
      if (entry) yield* cancel(key, entry);
      return;
    }
    if (!entry) {
      if (pending.size >= 256) {
        const stale = Array.from(pending.entries()).find(([, v]) => !v.worker);
        if (!stale) return;
        pending.delete(stale[0]);
      }
      entry = { threadId, requestId, seen: 0 };
      pending.set(key, entry);
    }
    entry.seen |= part;
    if (entry.seen === 3 && !entry.worker) {
      // 启动前已经存在的会话可能不会重发 provider-thread.updated。
      if (!selected.has(threadId)) {
        const response = yield* projections
          .getRuntimeResponseContext(threadId, requestId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (response?.session) yield* select(threadId, response.session.providerInstanceId);
      }
      const target = entry;
      target.worker = yield* forward(key, target).pipe(
        Effect.ignoreCause,
        Effect.ensuring(Effect.sync(() => finish(key, target))),
        Effect.forkIn(scope),
      );
    }
  });
  const handle = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const { threadId } = event;
    switch (event.type) {
      case "provider-thread.updated":
        if (
          event.payload.appThreadId === threadId &&
          (event.payload.ownerNodeId === null ||
            event.payload.id === selected.get(threadId)?.provider.id) &&
          !isQueuedProviderThreadPlaceholder(event.payload) &&
          !unchanged(selected.get(threadId)?.provider, event.payload)
        )
          yield* select(threadId, event.payload.providerInstanceId);
        return;
      case "provider-session.attached":
        if (!selected.has(threadId)) yield* select(threadId, event.payload.providerInstanceId);
        return;
      case "thread.unarchived":
        return yield* restore(threadId);
      case "thread.archived":
      case "thread.deleted":
        return yield* release(threadId);
      case "thread.provider-switched":
      case "thread.model-selection-updated": {
        const p = selected.get(threadId)?.provider;
        if (
          p &&
          (p.id !== event.payload.activeProviderThreadId ||
            p.providerInstanceId !== event.payload.providerInstanceId)
        )
          yield* release(threadId);
        if (event.payload.activeProviderThreadId && !selected.has(threadId))
          yield* select(threadId, event.payload.providerInstanceId);
        return;
      }
      case "provider-session.detached":
        if (event.payload.providerSessionId === selected.get(threadId)?.provider.providerSessionId)
          yield* release(threadId);
        return;
      case "provider-session.updated":
        if (
          (event.payload.status === "stopped" || event.payload.status === "error") &&
          event.payload.id === selected.get(threadId)?.provider.providerSessionId
        )
          yield* release(threadId);
        return;
      case "runtime-request.updated": {
        const r = event.payload;
        if (r.kind === "user_input" || r.kind === "dynamic_tool_call" || r.kind === "auth_refresh")
          return;
        yield* observe(
          threadId,
          r.id,
          r.status === "pending" && r.responseCapability.type === "live" ? 1 : 0,
        );
        return;
      }
      case "turn-item.updated": {
        const i = event.payload;
        if (i.type === "approval_request")
          yield* observe(threadId, i.requestId, i.status === "waiting" ? 2 : 0);
        return;
      }
    }
  });
  const drain = () =>
    Fiber.awaitAll(Array.from(pending.values()).flatMap((v) => (v.worker ? [v.worker] : [])));
  return { handle, drain };
});

export const start = Effect.gen(function* () {
  const daemon = yield* MemoryDaemonClient;
  if (!daemon.isConfigured() || !daemon.postOwnerDaemonJson) return;
  const engine = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const settings = yield* ServerSettingsService;
  const sessions = yield* ProviderSessionManagerV2;
  const bridge = yield* makeAtollApprovalBridge({
    liveAttachments: sessions.liveAttachments,
    projections,
    dispatch: engine.dispatch,
    post: daemon.postOwnerDaemonJson,
    registeredAgent: (id) =>
      settings.getSettings.pipe(
        Effect.map(({ providerInstances }) => {
          const config = providerInstances[id]?.config;
          if (!Predicate.isObject(config)) return;
          if (typeof config.agentId === "string" && config.agentId.trim())
            return config.agentId.trim();
          if (
            typeof config.binaryPath === "string" &&
            /(?:^|[\\/])omp(?:\.cmd|\.exe)?$/i.test(config.binaryPath)
          )
            return "omp";
          return;
        }),
        Effect.orElseSucceed(() => undefined),
      ),
  });
  yield* forkParked(Stream.runForEach(engine.streamDomainEvents, bridge.handle));
});
