import {
  ProviderMcpSignInError,
  type OrchestrationV2ProviderThread,
} from "@prismux/core-contracts";
import { oauthCallbackUrl } from "@prismux/core-shared/oauthCallback";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexNativeTurns } from "./nativeTurns.ts";
import type { CodexSessionState } from "./sessionState.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexThreadRuntimeParams } from "./threadSettings.ts";
import { isCodexThreadNotFoundError, getNativeThreadId } from "./protocol.ts";

const isProviderMcpSignInError = Schema.is(ProviderMcpSignInError);

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function makeCodexMcpApps(
  { readMcpSession }: CodexAdapterEnvironment,
  { readStdioMcpServers, ensureInitialized, client }: CodexConnection,
  { mcpSignIns }: CodexSessionState,
  { resumeNativeThread }: CodexNativeTurns,
) {
  const mcpAppsError = (detail: string) => (cause: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_PROVIDER,
      detail,
      payload: cause,
    });
  // Codex unloads idle threads; MCP requests against one fail until it is resumed.
  // The session's model and cwd belong to whichever thread opened this shared
  // app-server, so leave them out: Codex resumes with the thread's saved settings
  // and loads that workspace's project MCP servers.
  const withLoadedThread = <A, E, R>(
    providerThread: OrchestrationV2ProviderThread,
    threadId: string,
    request: Effect.Effect<A, E, R>,
  ) =>
    request.pipe(
      Effect.catchIf(isCodexThreadNotFoundError, () =>
        Effect.all([
          readMcpSession(providerThread.appThreadId),
          readStdioMcpServers(undefined),
        ]).pipe(
          Effect.flatMap(([mcpSession, stdioMcpServers]) =>
            resumeNativeThread(threadId, {
              excludeTurns: true,
              ...codexThreadRuntimeParams({
                threadId: providerThread.appThreadId,
                mcpSession,
                stdioMcpServers,
              }),
            }),
          ),
          Effect.andThen(request),
        ),
      ),
    );
  const mcpApps: ProviderAdapter.ProviderAdapterV2McpApps = {
    listTools: Effect.fn("CodexAdapterV2.listTools")(
      function* (toolsInput) {
        const threadId = yield* getNativeThreadId(toolsInput.providerThread);
        const response = yield* withLoadedThread(
          toolsInput.providerThread,
          threadId,
          ensureInitialized.pipe(
            Effect.andThen(
              client.request("mcpServerStatus/list", {
                threadId,
                serverName: toolsInput.server,
                detail: "toolsAndAuthOnly",
              }),
            ),
          ),
        );
        const server = response.data.find((entry) => entry.name === toolsInput.server);
        return Object.values(server?.tools ?? {});
      },
      Effect.mapError(mcpAppsError("Failed to list Codex MCP tools.")),
    ),
    callTool: Effect.fn("CodexAdapterV2.callTool")(
      function* (callInput) {
        const threadId = yield* getNativeThreadId(callInput.providerThread);
        const response = yield* withLoadedThread(
          callInput.providerThread,
          threadId,
          ensureInitialized.pipe(
            Effect.andThen(
              client.request("mcpServer/tool/call", {
                threadId,
                server: callInput.server,
                tool: callInput.tool,
                arguments: callInput.arguments as Schema.Json,
              }),
            ),
          ),
        );
        return {
          content: response.content,
          ...(response.structuredContent === undefined
            ? {}
            : { structuredContent: response.structuredContent }),
          ...(response.isError === true ? { isError: true } : {}),
          ...(response._meta === undefined ? {} : { _meta: response._meta }),
        };
      },
      Effect.mapError(mcpAppsError("Codex MCP tool call failed.")),
    ),
    readResource: Effect.fn("CodexAdapterV2.readResource")(
      function* (readInput) {
        const threadId = yield* getNativeThreadId(readInput.providerThread);
        const response = yield* withLoadedThread(
          readInput.providerThread,
          threadId,
          ensureInitialized.pipe(
            Effect.andThen(
              client.request("mcpServer/resource/read", {
                threadId,
                server: readInput.server,
                uri: readInput.uri,
              }),
            ),
          ),
        );
        return { contents: response.contents };
      },
      Effect.mapError(mcpAppsError("Codex MCP resource read failed.")),
    ),
  };

  const mcpSignIn: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["mcpSignIn"]> = {
    start: Effect.fn("CodexAdapterV2.mcpSignIn.start")(
      function* ({ providerThread, server }) {
        const threadId = yield* getNativeThreadId(providerThread);
        // A notice can outlive its problem, as when another client signed the server in.
        const status = yield* ensureInitialized.pipe(
          Effect.andThen(
            withLoadedThread(
              providerThread,
              threadId,
              client.request("mcpServerStatus/list", {
                serverName: server,
                threadId,
                detail: "toolsAndAuthOnly",
              }),
            ),
          ),
          Effect.orElseSucceed(() => ({ data: [] })),
        );
        if (status.data.some((entry) => entry.runtimeStatus === "connected")) {
          return { authorizationUrl: null };
        }
        // With the thread, Codex reconnects the server there once the sign-in succeeds.
        const { authorizationUrl } = yield* ensureInitialized.pipe(
          Effect.andThen(
            withLoadedThread(
              providerThread,
              threadId,
              client.request("mcpServer/oauth/login", { name: server, threadId }),
            ),
          ),
        );
        const params = yield* Effect.try({
          try: () => new URL(authorizationUrl).searchParams,
          catch: () =>
            new ProviderMcpSignInError({
              server,
              detail: `Codex returned a sign-in page for ${server} that Prismux can't open.`,
            }),
        });
        const redirectUri = params.get("redirect_uri");
        const state = params.get("state");
        if (redirectUri !== null && state !== null) {
          mcpSignIns.set(server, {
            redirectUri,
            state,
            succeeded: yield* Deferred.make<boolean>(),
          });
        }
        return { authorizationUrl };
      },
      Effect.mapError((cause) =>
        isProviderMcpSignInError(cause)
          ? cause
          : new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CODEX_PROVIDER,
              detail: "Failed to start a Codex MCP sign-in.",
              payload: cause,
            }),
      ),
    ),
    complete: Effect.fn("CodexAdapterV2.mcpSignIn.complete")(function* ({ server, callbackUrl }) {
      const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
      const signIn = mcpSignIns.get(server);
      if (signIn === undefined) return yield* fail(`Start the sign-in to ${server} again.`);
      // A browser on this machine may already have opened Codex's callback page.
      let delivered = true;
      if (!(yield* Deferred.isDone(signIn.succeeded))) {
        const callback = yield* Effect.try({
          try: () => oauthCallbackUrl(callbackUrl, signIn.redirectUri, signIn.state),
          catch: () =>
            fail(
              "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
            ),
        });
        if (!LOOPBACK_HOSTNAMES.has(callback.hostname)) {
          return yield* fail(
            `Codex takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
          );
        }
        // Codex listens on the machine it runs on, which may not be the browser's. Its
        // listener closes once a browser reached it, so a refused request can still win.
        delivered = yield* HttpClient.get(callback).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.timeout("10 seconds"),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      const succeeded = yield* Deferred.await(signIn.succeeded).pipe(
        Effect.timeoutOrElse({
          duration: delivered ? "30 seconds" : "2 seconds",
          orElse: () =>
            Effect.fail(
              fail(
                delivered
                  ? `Codex didn't finish the sign-in to ${server}. Start again.`
                  : `Codex didn't take the sign-in to ${server}. Start again.`,
              ),
            ),
        }),
      );
      // A newer start may have replaced this sign-in while it finished.
      if (mcpSignIns.get(server) === signIn) mcpSignIns.delete(server);
      if (!succeeded) {
        return yield* fail(`${server} didn't accept the sign-in. Start again.`);
      }
    }),
  };
  return { mcpApps, mcpSignIn } as const;
}

export type CodexMcpApps = ReturnType<typeof makeCodexMcpApps>;
