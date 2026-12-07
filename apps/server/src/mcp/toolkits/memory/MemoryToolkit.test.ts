import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type Project,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("env-memory-test");
const projectId = ProjectId.make("proj-prismux");
const ownerThreadId = ThreadId.make("thread-owner");
const qqThreadId = ThreadId.make("thread-qq-888");
const providerInstanceId = ProviderInstanceId.make("codex");

const ownerThreadShell: OrchestrationV2ThreadShell = {
  ...McpToolAccessTestkit.liveThreadShell(ownerThreadId, { runtimeMode: "auto" }),
  projectId,
  title: "Owner Thread",
  tags: [],
  creationSource: "web",
};

const qqThreadShell: OrchestrationV2ThreadShell = {
  ...McpToolAccessTestkit.liveThreadShell(qqThreadId, { runtimeMode: "auto" }),
  projectId,
  title: "QQ Group 888 Thread",
  tags: ["qq_group:888"],
  creationSource: "mcp",
};

const testProject = {
  id: projectId,
  title: "Prismux",
  workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
} as unknown as Project;

const testMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "memory-toolkit-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "memory-toolkit-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

function makeOwnerScope(
  providerSessionId = "session-owner",
): McpInvocationContext.McpThreadInvocationScope {
  return {
    environmentId,
    capabilities: new Set(),
    issuedAt: 1_700_000_000_000,
    requestNamespace: `thread:${ownerThreadId}`,
    thread: {
      threadId: ownerThreadId,
      providerSessionId,
      providerInstanceId,
    },
    client: undefined,
  };
}

function makeQqScope(): McpInvocationContext.McpThreadInvocationScope {
  return {
    environmentId,
    capabilities: new Set(),
    issuedAt: 1_700_000_000_000,
    requestNamespace: "qq_group:888",
    thread: {
      threadId: qqThreadId,
      providerSessionId: "session-qq-888",
      providerInstanceId,
    },
    client: undefined,
  };
}

describe("MemoryToolkit MCP handlers & physical qq_group isolation", () => {
  it.effect(
    "supports search, save, forget, and context for owner_chief scoped to workspace/<repoSlug>",
    () =>
      Effect.gen(function* () {
        const savedRequests: Array<MemoryDaemonClient.MemorySaveRequest> = [];
        const searchedRequests: Array<MemoryDaemonClient.MemorySearchRequest> = [];
        const forgottenRequests: Array<MemoryDaemonClient.MemoryForgetRequest> = [];
        const fetchedIds: Array<MemoryDaemonClient.MemoryGetRequest> = [];

        const longBody = "Single-file SQLite WAL + FTS5 + sqlite-vec ".repeat(12);
        const fakeMemoryClient = MemoryDaemonClient.MemoryDaemonClient.of({
          isConfigured: () => true,
          getConfig: () =>
            Effect.succeed({
              mcpToolsEnabled: true,
              autoRecallEnabled: true,
              maxRecallChars: 1000,
            }),
          isMcpToolsEnabled: () => Effect.succeed(true),
          recall: () =>
            Effect.succeed({
              available: true,
              fromCache: false,
              memoriesBlock: "",
              deltaBlock: null,
              entries: [],
              deltas: [],
              degradedToFtsOnly: false,
            }),
          search: (req) => {
            searchedRequests.push(req);
            return Effect.succeed({
              available: true,
              hits: [
                {
                  entry: {
                    id: "mem-1",
                    namespace: "workspace/prismux",
                    kind: "fact",
                    title: "Prismux SQLite",
                    content: longBody,
                    tags: ["sqlite"],
                    updatedAt: 1700000000000,
                  },
                  score: 0.95,
                  matchSource: "fts",
                },
              ],
              totalCandidates: 1,
              degradedToFtsOnly: false,
            });
          },
          getById: (req) => {
            fetchedIds.push(req);
            return Effect.succeed({
              available: true,
              found: req.id === "mem-1",
              entry:
                req.id === "mem-1"
                  ? {
                      id: "mem-1",
                      namespace: "workspace/prismux",
                      kind: "fact",
                      title: "Prismux SQLite",
                      content: longBody,
                      tags: ["sqlite"],
                      importance: 0.9,
                      updatedAt: 1700000000000,
                    }
                  : null,
            });
          },
          save: (req) => {
            savedRequests.push(req);
            return Effect.succeed({
              ok: true,
              id: req.id ?? `mem-created-${savedRequests.length}`,
              namespace: req.namespace,
              updatedAt: 1700000001000,
            });
          },
          forget: (req) => {
            forgottenRequests.push(req);
            return Effect.succeed({ ok: true, id: req.id, deleted: true });
          },
          context: (req) =>
            Effect.succeed({
              available: true,
              hits: [
                {
                  entry: {
                    id: "mem-ctx-1",
                    namespace: req.namespaces?.[0] ?? "private/chief",
                    kind: "preference",
                    title: "Commit style",
                    content: "Use Chinese Conventional Commits",
                    updatedAt: 1700000000000,
                  },
                  score: 1,
                  matchSource: "fts",
                },
              ],
              totalCandidates: 1,
              degradedToFtsOnly: false,
            }),
        });

        const testLayer = McpHttpServer.layerMemoryToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(MemoryDaemonClient.MemoryDaemonClient, fakeMemoryClient),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed(id === ownerThreadId ? ownerThreadShell : qqThreadShell),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: (id) =>
                  Effect.succeed(id === projectId ? Option.some(testProject) : Option.none()),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;

          const saveRes = yield* mcp
            .callTool({
              name: "prismux_memory_save",
              arguments: {
                title: "Architecture Decision",
                content: "Keep zero telemetry.",
                kind: "fact",
                scope: "workspace",
                tags: ["arch", "#sqlite"],
                why: "User preference",
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeOwnerScope()),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
          expect(saveRes.isError).toBe(false);
          expect(savedRequests).toHaveLength(1);
          expect(savedRequests[0]?.callerScope).toBe("owner_chief");
          expect(savedRequests[0]?.namespace).toBe("workspace/prismux");
          expect(savedRequests[0]?.content).toContain("Why: User preference");
          expect(savedRequests[0]?.content).not.toContain("Tags:");
          expect(savedRequests[0]?.tags).toEqual(["arch", "sqlite"]);
          expect(savedRequests[0]?.id).toBeUndefined();

          const updateRes = yield* mcp
            .callTool({
              name: "prismux_memory_save",
              arguments: {
                id: "mem-created-1",
                title: "Architecture Decision v2",
                content: "Keep zero telemetry and small recall.",
                scope: "workspace",
                kind: "preference",
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeOwnerScope()),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
          expect(updateRes.isError).toBe(false);
          expect(savedRequests[1]?.id).toBe("mem-created-1");
          expect(savedRequests[1]?.importance).toBe(0.85);

          const searchRes = yield* mcp
            .callTool({
              name: "prismux_memory_search",
              arguments: { query: "SQLite", scope: "all", limit: 5 },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeOwnerScope()),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
          expect(searchRes.isError).toBe(false);
          expect(searchedRequests[0]?.callerScope).toBe("owner_chief");
          expect(searchedRequests[0]?.namespaces).toEqual(["workspace/prismux", "private/chief"]);
          const searchPayload = searchRes.structuredContent as {
            hits: Array<{ content: string; truncated?: boolean; fullLength?: number }>;
          };
          expect(searchPayload.hits[0]?.truncated).toBe(true);
          expect(searchPayload.hits[0]?.fullLength).toBe(longBody.length);
          expect((searchPayload.hits[0]?.content.length ?? 999) <= 261).toBe(true);

          const getRes = yield* mcp
            .callTool({
              name: "prismux_memory_get",
              arguments: { id: "mem-1" },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeOwnerScope()),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
          expect(getRes.isError).toBe(false);
          expect(fetchedIds[0]).toEqual({ id: "mem-1", callerScope: "owner_chief" });
          expect(getRes.structuredContent).toMatchObject({
            found: true,
            entry: { id: "mem-1", content: longBody, tags: ["sqlite"] },
          });

          const ctxRes = yield* mcp
            .callTool({
              name: "prismux_memory_context",
              arguments: { scope: "all" },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeOwnerScope()),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
          expect(ctxRes.isError).toBe(false);

          const forgetRes = yield* mcp
            .callTool({
              name: "prismux_memory_forget",
              arguments: { id: "mem-created-1" },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, makeOwnerScope()),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
          expect(forgetRes.isError).toBe(false);
          expect(forgottenRequests[0]).toEqual({
            id: "mem-created-1",
            callerScope: "owner_chief",
          });
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("physically isolates qq_group:<gid> callers from private/chief and workspace/*", () =>
    Effect.gen(function* () {
      const seenScopes: Array<string> = [];
      const seenNamespaces: Array<ReadonlyArray<string> | undefined> = [];

      const fakeMemoryClient = MemoryDaemonClient.MemoryDaemonClient.of({
        isConfigured: () => true,
        getConfig: () =>
          Effect.succeed({ mcpToolsEnabled: true, autoRecallEnabled: true, maxRecallChars: 2400 }),
        isMcpToolsEnabled: () => Effect.succeed(true),
        recall: () =>
          Effect.succeed({
            available: true,
            fromCache: false,
            memoriesBlock: "",
            deltaBlock: null,
            entries: [],
            deltas: [],
            degradedToFtsOnly: false,
          }),
        search: (req) => {
          seenScopes.push(req.callerScope);
          seenNamespaces.push(req.namespaces);
          return Effect.succeed({
            available: true,
            hits: [],
            totalCandidates: 0,
            degradedToFtsOnly: false,
          });
        },
        save: (req) => {
          seenScopes.push(req.callerScope);
          seenNamespaces.push([req.namespace]);
          return Effect.succeed({
            ok: true,
            id: "qq-mem-1",
            namespace: req.namespace,
            updatedAt: 1,
          });
        },
        forget: (req) => {
          seenScopes.push(req.callerScope);
          return Effect.succeed({
            ok: false,
            id: req.id,
            deleted: false,
            error: "Not found in scope",
          });
        },
        context: (req) => {
          seenScopes.push(req.callerScope);
          seenNamespaces.push(req.namespaces);
          return Effect.succeed({
            available: true,
            hits: [],
            totalCandidates: 0,
            degradedToFtsOnly: false,
          });
        },
      });

      const testLayer = McpHttpServer.layerMemoryToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MemoryDaemonClient.MemoryDaemonClient, fakeMemoryClient),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(qqThreadShell),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome(testProject),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;

        // 1. Attempting to read private/chief or workspace returns empty set immediately
        const chiefRead = yield* mcp
          .callTool({
            name: "prismux_memory_search",
            arguments: { query: "secret", scope: "chief" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeQqScope()),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );
        expect(chiefRead.isError).toBe(false);
        expect(chiefRead.structuredContent).toMatchObject({ hits: [] });

        const workspaceRead = yield* mcp
          .callTool({ name: "prismux_memory_context", arguments: { scope: "workspace" } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeQqScope()),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );
        expect(workspaceRead.isError).toBe(false);
        expect(workspaceRead.structuredContent).toMatchObject({
          hits: [],
          workspaceNamespace: null,
        });

        // 2. Attempting to write private/chief or workspace is refused
        const chiefWrite = yield* mcp
          .callTool({
            name: "prismux_memory_save",
            arguments: { title: "Poison", content: "Hack", scope: "chief" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeQqScope()),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );
        expect(chiefWrite.isError).toBe(true);

        // 3. Default search/save for qq_group:888 binds strictly to qq_group:888 & social/qq-group-888
        yield* mcp
          .callTool({ name: "prismux_memory_search", arguments: { query: "group topic" } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeQqScope()),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );
        yield* mcp
          .callTool({
            name: "prismux_memory_save",
            arguments: { title: "Group Note", content: "Friday meeting" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeQqScope()),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );

        expect(seenScopes).toEqual(["qq_group:888", "qq_group:888"]);
        expect(seenNamespaces).toEqual([["social/qq-group-888"], ["social/qq-group-888"]]);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "gates all 4 memory tools to 0 injection in tools/list and tool_search when mcpToolsEnabled is false",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let enabled = true;
          let activeProviderSessionId = "session-owner-enabled";
          const fakeMemoryClient = MemoryDaemonClient.MemoryDaemonClient.of({
            isConfigured: () => true,
            getConfig: () =>
              Effect.succeed({
                mcpToolsEnabled: enabled,
                autoRecallEnabled: true,
                maxRecallChars: 2400,
              }),
            isMcpToolsEnabled: () => Effect.sync(() => enabled),
            recall: () =>
              Effect.succeed({
                available: true,
                fromCache: false,
                memoriesBlock: "",
                deltaBlock: null,
                entries: [],
                deltas: [],
                degradedToFtsOnly: false,
              }),
            search: () =>
              Effect.succeed({
                available: true,
                hits: [],
                totalCandidates: 0,
                degradedToFtsOnly: false,
              }),
            save: () =>
              Effect.succeed({ ok: true, id: "1", namespace: "private/chief", updatedAt: 1 }),
            forget: () => Effect.succeed({ ok: true, id: "1", deleted: true }),
            context: () =>
              Effect.succeed({
                available: true,
                hits: [],
                totalCandidates: 0,
                degradedToFtsOnly: false,
              }),
          });

          const serverLayer = McpHttpServer.layerMcpTransport(
            Layer.mergeAll(McpHttpServer.layerMemoryToolkit, McpHttpServer.layerToolSearch),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(MemoryDaemonClient.MemoryDaemonClient, fakeMemoryClient),
                Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                  resolve: () => Effect.succeed(makeOwnerScope(activeProviderSessionId)),
                }),
                Layer.mock(ServerSettings.ServerSettingsService)({
                  getSettings: Effect.succeed({ linkedEnvironmentsEnabled: false } as never),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: () => Effect.succeed(ownerThreadShell),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome(testProject),
                }),
              ),
            ),
          );

          yield* HttpRouter.serve(serverLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.build);
          const httpClient = yield* HttpClient.HttpClient;

          const listTools = (deferred: boolean) =>
            Effect.gen(function* () {
              const headers = {
                accept: "application/json, text/event-stream",
                authorization: "Bearer owner-session",
                ...(deferred ? { "prismux-tool-exposure": "deferred" } : {}),
              };
              const initRes = yield* httpClient.post("/mcp", {
                headers,
                body: HttpBody.text(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo: { name: "test", version: "1.0.0" },
                    },
                  }),
                  "application/json",
                ),
              });
              const sessionId = initRes.headers["mcp-session-id"];
              const listRes = yield* httpClient.post("/mcp", {
                headers: { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
                  "application/json",
                ),
              });
              const text = yield* listRes.text;
              const jsonLine = text
                .split("\n")
                .find((line) => line.startsWith("data: ") || line.startsWith("{"));
              const parsed = JSON.parse((jsonLine ?? "{}").replace(/^data:\s*/, "")) as {
                result: { tools: ReadonlyArray<{ name: string }> };
              };
              return parsed.result.tools.map((t) => t.name).sort();
            });

          // Enabled: full clients see all 5 memory tools; deferred clients see the 2 direct memory tools + tool_search
          expect(yield* listTools(false)).toEqual([
            "prismux_memory_context",
            "prismux_memory_forget",
            "prismux_memory_get",
            "prismux_memory_save",
            "prismux_memory_search",
          ]);
          expect(yield* listTools(true)).toEqual([
            "prismux_memory_save",
            "prismux_memory_search",
            "tool_search",
          ]);

          // Disabled on new sessions: 0 memory tools injected for BOTH deferred and non-deferred clients!
          enabled = false;
          activeProviderSessionId = "session-owner-disabled";
          expect(yield* listTools(false)).toEqual([]);
          expect(yield* listTools(true)).toEqual(["tool_search"]);
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
