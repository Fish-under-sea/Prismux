import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ChiefCompletionBridge from "../../../chief/ChiefCompletionBridge.ts";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ServerSettings from "../../../serverSettings.ts";

describe("ChiefChannelToolkit visibility & execution", () => {
  const makeScope = (overrides: Partial<McpInvocationContext.McpInvocationScope>) =>
    ({
      environmentId: EnvironmentId.make("env-test"),
      capabilities: new Set(["orchestration"]),
      issuedAt: 1_796_256_000_000,
      requestNamespace: "thread:chief-main",
      thread: {
        threadId: ThreadId.make("chief-main"),
        providerSessionId: "sess-1",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        subagent: false,
      },
      client: undefined,
      isChiefWorkspace: true,
      ...overrides,
    }) satisfies McpInvocationContext.McpInvocationScope;

  it.effect("is visible ONLY on non-subagent Chief Workspace threads", () =>
    Effect.gen(function* () {
      const chiefScope = makeScope({ isChiefWorkspace: true });
      const normalScope = makeScope({ isChiefWorkspace: false });
      const subagentScope = makeScope({
        isChiefWorkspace: true,
        thread: {
          threadId: ThreadId.make("child-1"),
          providerSessionId: "sess-2",
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          subagent: true,
        },
      });
      const outsideScope = makeScope({ isChiefWorkspace: true, thread: undefined });

      const chiefVisible = yield* Effect.sync(() => McpInvocationContext.chiefWorkspaceOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, chiefScope),
      );
      const normalVisible = yield* Effect.sync(() =>
        McpInvocationContext.chiefWorkspaceOnly(),
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, normalScope));
      const subagentVisible = yield* Effect.sync(() =>
        McpInvocationContext.chiefWorkspaceOnly(),
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, subagentScope));
      const outsideVisible = yield* Effect.sync(() =>
        McpInvocationContext.chiefWorkspaceOnly(),
      ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, outsideScope));

      expect(chiefVisible).toBe(true);
      expect(normalVisible).toBe(false);
      expect(subagentVisible).toBe(false);
      expect(outsideVisible).toBe(false);
    }),
  );

  it.effect(
    "executes prismux_chief_publish_public_status, forwards attachments in prismux_chief_reply_channel, and blocks non-chief callers",
    () => {
      const published: Array<ChiefCompletionBridge.ChiefPublicTaskStatus> = [];
      const postedDaemonCalls: Array<{ path: string; body: unknown }> = [];
      const testLayer = McpHttpServer.layerChiefChannelToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(MemoryDaemonClient.MemoryDaemonClient)({
              isConfigured: () => true,
              postOwnerDaemonJson: (path, body) =>
                Effect.sync(() => {
                  postedDaemonCalls.push({ path, body });
                  return { ok: true, status: 200, data: { delivered: true } };
                }),
              getOwnerDaemonJson: () => Effect.succeed({ ok: true, status: 200, data: {} }),
            }),
            Layer.mock(ChiefCompletionBridge.ChiefCompletionBridge)({
              publishPublicStatus: (input) =>
                Effect.sync(() => {
                  const entry: ChiefCompletionBridge.ChiefPublicTaskStatus = {
                    id: input.id,
                    title: input.title,
                    stage: input.stage,
                    status: input.status,
                    updatedAt: 123456,
                    publishedByOwner: true,
                  };
                  published.push(entry);
                  return entry;
                }),
              listPublicStatuses: () => Effect.succeed(published),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  id: ThreadId.make("chief-main"),
                  projectId: "proj-chief" as never,
                  title: "主秘书",
                  runtimeMode: "auto",
                  interactionMode: "default",
                  providerInstanceId: ProviderInstanceId.make("antigravity"),
                  activeRunId: "run-live-1" as never,
                  pendingBackgroundTasks: [],
                  archivedAt: null,
                  deletedAt: null,
                  lineage: {
                    parentThreadId: null,
                    rootThreadId: ThreadId.make("chief-main"),
                    depth: 0,
                  },
                } as never),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(ServerSettings.ServerSettingsService)({}),
          ),
        ),
      );

      return Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const testClient = McpSchema.McpServerClient.of({
          clientId: 1,
          clientCapabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
          protocolVersion: "2025-06-18",
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
          getClient: Effect.die("unused"),
        });
        const okRes = yield* mcp
          .callTool({
            name: "prismux_chief_publish_public_status",
            arguments: {
              id: "release-v5",
              title: "Prismux 主秘书完全体开发",
              stage: "服务端编排验证中",
              status: "running",
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(okRes.isError).not.toBe(true);
        expect(published).toHaveLength(1);
        expect(published[0]?.title).toBe("Prismux 主秘书完全体开发");

        const deniedExit = yield* Effect.exit(
          mcp
            .callTool({
              name: "prismux_chief_publish_public_status",
              arguments: {
                id: "hack-1",
                title: "Injected",
                stage: "bad",
                status: "running",
              },
            })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, testClient),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                makeScope({ isChiefWorkspace: false }),
              ),
            ),
        );
        expect(deniedExit._tag).toBe("Failure");
        expect(published).toHaveLength(1);

        const outboundRes = yield* mcp
          .callTool({
            name: "prismux_chief_reply_channel",
            arguments: {
              channel: "qq_private",
              message: "附上测试报告",
              attachments: [{ path: "C:/tmp/report.pdf", name: "report.pdf" }],
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(outboundRes.isError).not.toBe(true);
        expect(postedDaemonCalls).toHaveLength(1);
        expect(postedDaemonCalls[0]?.path).toBe("/v1/chief/outbound");
        expect(
          (postedDaemonCalls[0]?.body as { attachments?: Array<{ path: string }> })
            ?.attachments?.[0]?.path,
        ).toBe("C:/tmp/report.pdf");

        // Owner qq_group reply with forward deliveryMode + attachments
        const groupOutboundRes = yield* mcp
          .callTool({
            name: "prismux_chief_reply_channel",
            arguments: {
              channel: "qq_group",
              groupId: "945310176",
              message: "鹈鹕骑车动态 HTML 测试完成",
              deliveryMode: "forward",
              forwardTitle: "鹈鹕骑车动态 HTML 测试报告",
              attachments: [{ path: "C:/tmp/pelican.html", name: "pelican.html" }],
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(groupOutboundRes.isError).not.toBe(true);
        expect(postedDaemonCalls[1]?.path).toBe("/v1/chief/outbound");
        expect(
          postedDaemonCalls[1]?.body as {
            channel?: string;
            groupId?: string;
            deliveryMode?: string;
          },
        ).toMatchObject({
          channel: "qq_group",
          groupId: "945310176",
          deliveryMode: "forward",
        });

        // Issue #41: QQ pure-attachment sends MUST NOT inject robotic fallback text; email keeps fallback.
        const qqPrivateAttOnly = yield* mcp
          .callTool({
            name: "prismux_chief_reply_channel",
            arguments: {
              channel: "qq_private",
              attachments: [{ path: "C:/tmp/photo.png", name: "photo.png" }],
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(qqPrivateAttOnly.isError).not.toBe(true);
        expect(postedDaemonCalls[2]?.body).toMatchObject({
          channel: "qq_private",
          message: "",
          attachments: [{ path: "C:/tmp/photo.png", name: "photo.png" }],
        });

        const qqGroupAttOnly = yield* mcp
          .callTool({
            name: "prismux_chief_reply_channel",
            arguments: {
              channel: "qq_group",
              groupId: "945310176",
              attachments: [{ path: "C:/tmp/meme.gif", name: "meme.gif" }],
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(qqGroupAttOnly.isError).not.toBe(true);
        expect(postedDaemonCalls[3]?.body).toMatchObject({
          channel: "qq_group",
          groupId: "945310176",
          message: "",
          attachments: [{ path: "C:/tmp/meme.gif", name: "meme.gif" }],
        });

        const emailAttOnly = yield* mcp
          .callTool({
            name: "prismux_chief_reply_channel",
            arguments: {
              channel: "email",
              attachments: [{ path: "C:/tmp/report.pdf", name: "report.pdf" }],
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(emailAttOnly.isError).not.toBe(true);
        expect(postedDaemonCalls[4]?.body).toMatchObject({
          channel: "email",
          message: "已附上 1 个文件，请查收。",
        });

        // Native QQ action tool succeeds for Chief and is denied for non-chief workspace
        const qqActRes = yield* mcp
          .callTool({
            name: "prismux_chief_qq_action",
            arguments: {
              action: "get_group_msg_history",
              groupId: "945310176",
              count: 15,
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, testClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeScope({ isChiefWorkspace: true }),
            ),
          );
        expect(qqActRes.isError).not.toBe(true);
        expect(postedDaemonCalls[5]?.path).toBe("/v1/chief/qq-action");

        const qqActDenied = yield* Effect.exit(
          mcp
            .callTool({
              name: "prismux_chief_qq_action",
              arguments: { action: "get_group_msg_history", groupId: "945310176" },
            })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, testClient),
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                makeScope({ isChiefWorkspace: false }),
              ),
            ),
        );
        expect(qqActDenied._tag).toBe("Failure");
      }).pipe(Effect.provide(testLayer));
    },
  );
});
