import { createTurnContextInjectionTracker } from "@prismux/provider-core/server/contextInjectionTracker";
import type { ThreadId } from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import type { CodexAdapterV2Options } from "./adapterOptions.ts";

export const makeCodexAdapterEnvironment = Effect.fnUntraced(function* (
  adapterOptions: CodexAdapterV2Options,
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const hostHomeDir = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const contextInjectionTracker = createTurnContextInjectionTracker();
  const readMcpSession = (threadId: ThreadId | null) =>
    threadId === null ? Effect.undefined : mcpSessions.read(threadId);
  const { clientFactory, digest, fileSystem, idAllocator, serverConfig } = adapterOptions;
  const continuationRequests = adapterOptions.continuationRequests;
  return {
    adapterOptions,
    clientFactory,
    idAllocator,
    contextInjectionTracker,
    hostHomeDir,
    hostEnvironment,
    hostPlatform,
    serverConfig,
    fileSystem,
    continuationRequests,
    digest,
    mcpSessions,
    readMcpSession,
  } as const;
});

export type CodexAdapterEnvironment = Effect.Success<
  ReturnType<typeof makeCodexAdapterEnvironment>
>;
