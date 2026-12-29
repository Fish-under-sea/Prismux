import type { ThreadId } from "@prismux/core-contracts";
import { AgentScope } from "@prismux/core-shared/AgentScope";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@prismux/provider-core/server/ProviderHost";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { AcpAdapterV2Options } from "./flavor.js";
import { writeAcpMcpCallLauncher, acpMcpContext } from "./mcpContext.js";

export const makeAcpServices = Effect.fnUntraced(function* (options: AcpAdapterV2Options) {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { flavor, selfInvocation: self } = options;
  const callLauncher = yield* writeAcpMcpCallLauncher(host.paths.stateDir);
  const readMcpContext = (threadId: ThreadId | null) =>
    threadId === null
      ? Effect.succeed(
          acpMcpContext(undefined, self, flavor.mcpOverHttp, flavor.deferMcpTools, callLauncher),
        )
      : mcpSessions
          .read(threadId)
          .pipe(
            Effect.map((session) =>
              acpMcpContext(session, self, flavor.mcpOverHttp, flavor.deferMcpTools, callLauncher),
            ),
          );
  const driver = flavor.driver;
  const continuationRequests = options.continuationRequests;
  const emittedContextDigestsByThread = new Map<string, Map<string, string>>();
  const getThreadContextDigests = (providerThreadId: string): Map<string, string> => {
    const existing = emittedContextDigestsByThread.get(providerThreadId);
    if (existing !== undefined) {
      emittedContextDigestsByThread.delete(providerThreadId);
      emittedContextDigestsByThread.set(providerThreadId, existing);
      return existing;
    }
    if (emittedContextDigestsByThread.size >= 512) {
      const oldest = emittedContextDigestsByThread.keys().next().value;
      if (oldest !== undefined) emittedContextDigestsByThread.delete(oldest);
    }
    const created = new Map<string, string>();
    emittedContextDigestsByThread.set(providerThreadId, created);
    return created;
  };

  const readCapabilities = Effect.gen(function* () {
    if (flavor.supportsNativeGoals === undefined) return flavor.capabilities;
    return {
      ...flavor.capabilities,
      turns: {
        ...flavor.capabilities.turns,
        supportsNativeGoals: yield* flavor.supportsNativeGoals,
      },
    };
  });
  return {
    options,
    random,
    fileSystem,
    childProcessSpawner,
    agentScope,
    idAllocator,
    host,
    mcpSessions,
    flavor,
    readMcpContext,
    driver,
    continuationRequests,
    getThreadContextDigests,
    readCapabilities,
  };
});
export type AcpServices = Effect.Success<ReturnType<typeof makeAcpServices>>;
