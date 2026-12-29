import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import { pastedUrl } from "@prismux/core-shared/oauthCallback";
import type { McpServerStatus as ClaudeMcpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import {
  claudeMcpToolName,
  MCP_APP_OUTPUT_KEY,
  mcpAppToolResourceUri,
} from "@prismux/core-shared/mcpApp";
import {
  type OrchestrationV2ProviderThread,
  ProviderMcpSignInError,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import { snapshotMcpApp } from "../../../mcpApps/McpAppSnapshot.ts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type {
  ClaudeLiveQueryContext,
  ActiveClaudeTurnContext,
  ActiveClaudeToolCall,
} from "./turnContext.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import {
  claudeSupportsMcpApps,
  claudeMcpServerPrefixOverlaps,
  findClaudeMcpTool,
  claudeMcpCallToolResult,
  CLAUDE_MCP_APP_CAPTURE_TIMEOUT,
  claudeMcpToolForApps,
  claudeRulesMayCoverMcpTools,
} from "./mcpTools.ts";
import { type ClaudeNativeToolOutput, claudeNativeToolOutputValue } from "./nativeTools.ts";

export function makeClaudeMcpApps(
  { idAllocator, attachmentsDir, fileSystem }: ClaudeAdapterEnvironment,
  { queryContext, clearedNativeSessions }: ClaudeSessionState,
  { emitProviderEvent, resolveItemOrdinal }: ClaudeEvents,
) {
  const liveQueryForThread = Effect.fn("ClaudeAdapterV2.liveQueryForThread")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const liveQuery = yield* Ref.get(queryContext);
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    // After /clear the thread carries the new session id; the live query keeps the old one.
    if (
      liveQuery === null ||
      liveQuery.stopping ||
      (liveQuery.nativeThreadId !== nativeId &&
        clearedNativeSessions.get(liveQuery.nativeThreadId) !== nativeId)
    ) {
      return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
        driver: CLAUDE_PROVIDER,
      });
    }
    return liveQuery;
  });

  // Keyed by native thread and server: one notice per server for as long as the session runs.
  const announcedMcpSignIns = new Set<string>();
  /** Claude reports a server that needs a sign-in only in its status, which settles after start. */
  const announceMcpSignIns = Effect.fn("ClaudeAdapterV2.announceMcpSignIns")(function* (
    liveQuery: ClaudeLiveQueryContext,
    context: ActiveClaudeTurnContext,
  ) {
    if (!liveQuery.checkMcpSignIns) return;
    const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.succeed<ReadonlyArray<ClaudeMcpServerStatus>>([]),
      }),
      Effect.orElseSucceed((): ReadonlyArray<ClaudeMcpServerStatus> => []),
    );
    liveQuery.checkMcpSignIns = statuses.some((status) => status.status === "pending");
    for (const status of statuses) {
      // Every claude.ai connector the user never connected reports this too.
      if (status.status !== "needs-auth" || status.scope === "claudeai") continue;
      const key = `${liveQuery.nativeThreadId}\u0000${status.name}`;
      if (announcedMcpSignIns.has(key)) continue;
      announcedMcpSignIns.add(key);
      const nativeItemId = `mcp-sign-in:${context.providerTurnId}:${status.name}`;
      const now = yield* DateTime.now;
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CLAUDE_PROVIDER,
        turnItem: {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId,
          }),
          threadId: context.input.threadId,
          runId: context.input.runId,
          nodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: nativeItemId,
            strength: "weak",
          },
          parentItemId: null,
          ordinal: yield* resolveItemOrdinal(context, nativeItemId),
          type: "system_notice",
          status: "completed",
          title: `MCP server ${status.name} needs a sign-in`,
          message: `The ${status.name} MCP server needs a sign-in before Claude can use it.`,
          mcpSignIn: { server: status.name },
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    }
  });

  // App requests never start a CLI; they reuse the live process that ran the tool.
  const mcpAppQuery = Effect.fn("ClaudeAdapterV2.mcpAppQuery")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const liveQuery = yield* Ref.get(queryContext);
    if (
      liveQuery === null ||
      liveQuery.stopping ||
      liveQuery.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
    ) {
      return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
        driver: CLAUDE_PROVIDER,
      });
    }
    if (!claudeSupportsMcpApps(liveQuery.capabilities)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: "This Claude process does not support MCP Apps.",
      });
    }
    return liveQuery;
  });

  // Servers can connect after capture, and a forged app reference can name a colliding server.
  const mcpAppServerStatuses = Effect.fn("ClaudeAdapterV2.mcpAppServerStatuses")(function* (
    providerThread: OrchestrationV2ProviderThread,
    server: string,
  ) {
    const liveQuery = yield* mcpAppQuery(providerThread);
    const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: "Failed to list Claude MCP tools.",
            cause,
          }),
      ),
    );
    if (claudeMcpServerPrefixOverlaps(statuses, server)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: "Another MCP server's tool names overlap this app's server.",
      });
    }
    return { liveQuery, statuses };
  });

  /** Reads an app tool's `ui://` document into an attachment; a plain tool row is the fallback. */
  const captureClaudeMcpApp = Effect.fn("ClaudeAdapterV2.captureMcpApp")(
    function* (input: {
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly toolCall: ActiveClaudeToolCall;
      readonly output: ClaudeNativeToolOutput;
    }) {
      const { liveQuery, toolCall } = input;
      if (
        !toolCall.toolName.startsWith("mcp__") ||
        toolCall.toolName.startsWith("mcp__prismux__") ||
        !claudeSupportsMcpApps(liveQuery.capabilities)
      ) {
        return undefined;
      }
      const match = findClaudeMcpTool(yield* liveQuery.query.mcpServerStatus, toolCall.toolName);
      const resourceUri = mcpAppToolResourceUri(match?.tool._meta);
      if (match === undefined || resourceUri === undefined) return undefined;
      const { contents } = yield* liveQuery.query.readMcpResource({
        server: match.server,
        uri: resourceUri,
      });
      const reference = yield* snapshotMcpApp({
        attachmentsDir,
        threadId: toolCall.threadId,
        server: match.server,
        tool: match.tool.name,
        resourceUri,
        contents,
      }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
      if (reference === undefined) return undefined;
      return {
        type: "structured_tool_use_result",
        value: {
          [MCP_APP_OUTPUT_KEY]: reference,
          result: claudeMcpCallToolResult(claudeNativeToolOutputValue(input.output)),
        },
      } satisfies ClaudeNativeToolOutput;
    },
    Effect.timeout(CLAUDE_MCP_APP_CAPTURE_TIMEOUT),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Failed to capture an MCP app; showing a plain tool row.", {
          cause,
        }).pipe(Effect.as(undefined)),
    ),
    Effect.orDie,
  );

  const mcpApps: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["mcpApps"]> = {
    listTools: Effect.fn("ClaudeAdapterV2.listMcpTools")(function* ({ providerThread, server }) {
      const { liveQuery, statuses } = yield* mcpAppServerStatuses(providerThread, server);
      const status = statuses.find((candidate) => candidate.name === server);
      const rules = yield* liveQuery.query.listPermissionRules.pipe(
        Effect.orElseSucceed(() => null),
      );
      return (status?.tools ?? []).map((tool) => claudeMcpToolForApps(tool, rules));
    }),
    callTool: Effect.fn("ClaudeAdapterV2.callMcpTool")(function* (call) {
      const { liveQuery, statuses } = yield* mcpAppServerStatuses(call.providerThread, call.server);
      const tool = claudeMcpToolName(call.server, call.tool);
      const sameName = (statuses.find((status) => status.name === call.server)?.tools ?? []).filter(
        (candidate) => claudeMcpToolName(call.server, candidate.name) === tool,
      );
      // `refresh.weather` and `refresh_weather` reach Claude as one name, so the checked tool may not be the one run.
      if (sameName.length > 1) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: "Another tool on this MCP server has the same Claude tool name.",
        });
      }
      // mcp_call skips Claude's permission check, so its deny rules are applied here.
      const rules = yield* liveQuery.query.listPermissionRules.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Claude's permission rules could not be read, so ${tool} was not called.`,
              cause,
            }),
        ),
      );
      if (claudeRulesMayCoverMcpTools(rules, ["deny"])) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `A Claude deny rule may cover ${tool}, so it was not called.`,
        });
      }
      return claudeMcpCallToolResult(
        yield* liveQuery.query
          .callMcpTool({
            tool,
            arguments: call.arguments,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Claude MCP tool call failed.",
                  cause,
                }),
            ),
          ),
      );
    }),
    readResource: Effect.fn("ClaudeAdapterV2.readMcpResource")(function* (read) {
      const { liveQuery } = yield* mcpAppServerStatuses(read.providerThread, read.server);
      return yield* liveQuery.query.readMcpResource({ server: read.server, uri: read.uri }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "Claude MCP resource read failed.",
              cause,
            }),
        ),
      );
    }),
  };

  const mcpSignIn: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["mcpSignIn"]> = {
    start: Effect.fn("ClaudeAdapterV2.mcpSignIn.start")(function* ({ providerThread, server }) {
      const liveQuery = yield* liveQueryForThread(providerThread);
      const authorizationUrl = yield* liveQuery.query.mcpAuthenticate(server).pipe(
        Effect.mapError(
          () =>
            new ProviderMcpSignInError({
              server,
              detail: `Claude couldn't start the sign-in to ${server}.`,
            }),
        ),
      );
      return { authorizationUrl };
    }),
    complete: Effect.fn("ClaudeAdapterV2.mcpSignIn.complete")(function* ({
      providerThread,
      server,
      callbackUrl,
    }) {
      const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
      const liveQuery = yield* liveQueryForThread(providerThread);
      const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
        Effect.mapError(() => fail(`Claude couldn't finish the sign-in to ${server}.`)),
      );
      // A browser on this machine may already have finished it on Claude's own page.
      if (statuses.find((status) => status.name === server)?.status === "connected") return;
      const pasted = yield* Effect.try({
        try: () => pastedUrl(callbackUrl).toString(),
        catch: () => fail("That isn't an address. Paste the whole address from your browser."),
      });
      yield* liveQuery.query
        .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
        .pipe(
          Effect.mapError(() =>
            fail(
              "Claude didn't accept that address. Paste the address your browser went to after you approved, or start again.",
            ),
          ),
        );
      // The CLI reconnects after its own callback page, but not after a pasted address.
      yield* liveQuery.query
        .reconnectMcpServer(server)
        .pipe(
          Effect.mapError(() =>
            fail(`Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`),
          ),
        );
    }),
  };
  return { captureClaudeMcpApp, announceMcpSignIns, mcpApps, mcpSignIn } as const;
}

export type ClaudeMcpApps = ReturnType<typeof makeClaudeMcpApps>;
