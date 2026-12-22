import * as HostProcess from "@prismux/core-shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as MemoryDaemonClient from "./MemoryDaemonClient.ts";
import { buildWorkspaceMemoryNamespace, resolveMemoryCallerScope } from "./memoryScope.ts";

it.effect("本地审批请求中断时关闭连接且拒绝重定向", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal>();
    let redirect: RequestRedirect | undefined;
    const client = MemoryDaemonClient.make({
      baseUrl: "http://127.0.0.1:24680",
      token: "local-test",
      fetchImpl: (_input, init) => {
        redirect = init?.redirect;
        const signal = init?.signal;
        if (!signal) return Promise.reject(new Error("缺少取消信号"));
        Deferred.doneUnsafe(started, Effect.succeed(signal));
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const fiber = yield* client.postOwnerDaemonJson!("/v1/plugins/runtime/atoll/ask", {}).pipe(
      Effect.forkScoped,
    );
    const signal = yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(signal.aborted).toBe(true);
    expect(redirect).toBe("error");
  }),
);

describe("memoryScope", () => {
  it("resolves authoritative qq_group scope from thread tags, requestNamespace, or client label", () => {
    expect(resolveMemoryCallerScope({ requestNamespace: "qq_group:12345" })).toEqual({
      callerScope: "qq_group:12345",
      isQqGroup: true,
      groupId: "12345",
      groupNamespace: "social/qq-group-12345",
    });
    expect(resolveMemoryCallerScope({ threadTags: ["social/qq-group-999"] })).toEqual({
      callerScope: "qq_group:999",
      isQqGroup: true,
      groupId: "999",
      groupNamespace: "social/qq-group-999",
    });
    expect(resolveMemoryCallerScope({ threadId: "normal-thread", threadTags: ["chief"] })).toEqual({
      callerScope: "owner_chief",
      isQqGroup: false,
      groupId: null,
      groupNamespace: null,
    });
  });

  it("normalizes workspace root into workspace/<repoSlug> and excludes chief-workspace", () => {
    expect(buildWorkspaceMemoryNamespace("D:\\Fish-code\\AGY\\Prismux")).toBe("workspace/prismux");
    expect(buildWorkspaceMemoryNamespace("/Users/dev/My Cool Repo/")).toBe(
      "workspace/my-cool-repo",
    );
    expect(buildWorkspaceMemoryNamespace(null, "Fallback App")).toBe("workspace/fallback-app");
    expect(buildWorkspaceMemoryNamespace("C:\\Users\\Fish\\.prismux\\chief-workspace")).toBeNull();
    expect(buildWorkspaceMemoryNamespace("/Users/alice/.prismux/chief-workspace/")).toBeNull();
  });
});

describe("MemoryDaemonClient", () => {
  it("accepts strictly http://127.0.0.1:<port> URLs", () => {
    expect(MemoryDaemonClient.normalizeLoopbackDaemonUrl("http://127.0.0.1:4199/")).toBe(
      "http://127.0.0.1:4199",
    );
    expect(MemoryDaemonClient.normalizeLoopbackDaemonUrl("http://localhost:4199")).toBeNull();
    expect(MemoryDaemonClient.normalizeLoopbackDaemonUrl("http://0.0.0.0:4199")).toBeNull();
    expect(MemoryDaemonClient.normalizeLoopbackDaemonUrl("https://127.0.0.1:4199")).toBeNull();
    expect(MemoryDaemonClient.normalizeLoopbackDaemonUrl("http://10.0.0.5:4199")).toBeNull();
  });

  it.effect("degrades silently on timeout or offline daemon without throwing", () =>
    Effect.gen(function* () {
      const slowClient = MemoryDaemonClient.make({
        baseUrl: "http://127.0.0.1:4199",
        token: "owner-tok",
        recallTimeoutMs: 60,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      });

      const recallRes = yield* slowClient.recall({
        sessionId: "s-1",
        query: "hello",
        callerScope: "owner_chief",
      });
      expect(recallRes.available).toBe(false);
      expect(recallRes.memoriesBlock).toBe("");
      expect(recallRes.entries).toEqual([]);

      const unconfigured = MemoryDaemonClient.make({
        baseUrl: "http://192.168.1.10:4199",
        token: "owner-tok",
      });
      expect(unconfigured.isConfigured()).toBe(false);
      const searchRes = yield* unconfigured.search({
        query: "test",
        callerScope: "owner_chief",
      });
      expect(searchRes.available).toBe(false);
      expect(searchRes.hits).toEqual([]);
    }),
  );

  it.effect("caches runtime config with short TTL to avoid repeated HTTP roundtrips", () =>
    Effect.gen(function* () {
      let now = 1_000;
      let calls = 0;
      const client = MemoryDaemonClient.make({
        baseUrl: "http://127.0.0.1:4199",
        token: "owner-tok",
        configCacheTtlMs: 5_000,
        now: () => now,
        fetchImpl: async () => {
          calls += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              config: {
                mcpToolsEnabled: calls === 1,
                autoRecallEnabled: true,
                maxRecallChars: 1800,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      const first = yield* client.getConfig();
      const second = yield* client.getConfig();
      expect(calls).toBe(1);
      expect(first.mcpToolsEnabled).toBe(true);
      expect(second.maxRecallChars).toBe(1800);

      now += 6_000;
      const third = yield* client.getConfig();
      expect(calls).toBe(2);
      expect(third.mcpToolsEnabled).toBe(false);
    }),
  );

  it.effect("mints and caches narrowed qq_group bearer tokens and fails closed on mint error", () =>
    Effect.gen(function* () {
      const seenRequests: Array<{ url: string; auth: string | null }> = [];
      const client = MemoryDaemonClient.make({
        baseUrl: "http://127.0.0.1:4199",
        token: "owner-secret-token",
        fetchImpl: async (url, init) => {
          const headers = new Headers(init?.headers);
          seenRequests.push({ url: String(url), auth: headers.get("authorization") });
          if (String(url).endsWith("/v1/memory/scope-token")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { callerScope?: string };
            if (parsed.callerScope === "qq_group:777") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  token: "qq-777-scoped-token",
                  callerScope: "qq_group:777",
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ ok: false }), { status: 403 });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              fromCache: false,
              memoriesBlock: "<memories>group</memories>",
              deltaBlock: null,
              entries: [],
              deltas: [],
              degradedToFtsOnly: false,
            }),
            { status: 200 },
          );
        },
      });

      const okRes = yield* client.recall({
        sessionId: "qq-s1",
        query: "hi",
        callerScope: "qq_group:777",
      });
      expect(okRes.available).toBe(true);
      expect(seenRequests).toEqual([
        { url: "http://127.0.0.1:4199/v1/memory/scope-token", auth: "Bearer owner-secret-token" },
        { url: "http://127.0.0.1:4199/v1/memory/recall", auth: "Bearer qq-777-scoped-token" },
      ]);

      // Fail closed: if minting fails for qq_group:999, NEVER fall back to owner-secret-token!
      const failClosed = yield* client.recall({
        sessionId: "qq-s2",
        query: "secret",
        callerScope: "qq_group:999",
      });
      expect(failClosed.available).toBe(false);
      const leakedOwnerCalls = seenRequests.filter(
        (req) => req.url.endsWith("/v1/memory/recall") && req.auth === "Bearer owner-secret-token",
      );
      expect(leakedOwnerCalls).toEqual([]);
    }),
  );

  it.effect("scrubs PRISMUX_DAEMON_TOKEN from the host environment upon live layer capture", () =>
    Effect.gen(function* () {
      const hostEnv: Record<string, string | undefined> = {
        PRISMUX_DAEMON_URL: "http://127.0.0.1:4199",
        PRISMUX_DAEMON_TOKEN: "ephemeral-secret-token-123",
      };
      const client = yield* MemoryDaemonClient.MemoryDaemonClient.pipe(
        Effect.provide(
          MemoryDaemonClient.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Environment, hostEnv)),
          ),
        ),
      );
      expect(client.isConfigured()).toBe(true);
      expect(hostEnv.PRISMUX_DAEMON_TOKEN).toBeUndefined();
    }),
  );
});
