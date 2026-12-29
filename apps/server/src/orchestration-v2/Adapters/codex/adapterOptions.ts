import type { ManagedServerProvider } from "@prismux/provider-core/server/snapshot";
import type { CodexEffectiveRuntime } from "../../../provider/CodexManagedRuntime.ts";
import type {
  CodexSettings,
  ProviderSetupError,
  ServerProviderCompatibilityAdvisory,
  ServerProviderModel,
  ThreadId,
  OrchestrationV2ProviderSession,
  ProviderInstanceId,
} from "@prismux/core-contracts";
import type * as CodexClient from "@prismux/effect-codex-app-server/client";
import type * as Digest from "effect/crypto/Digest";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Scope from "effect/Scope";
import type * as PortScanner from "../../../preview/PortScanner.ts";
import type { ServerConfig } from "../../../config.ts";
import type * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import type * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";

export interface CodexAppServerClientFactoryShape {
  readonly open: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly providerSessionId: OrchestrationV2ProviderSession["id"];
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly settings: CodexSettings;
    readonly environment: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexClient.CodexAppServerClient["Service"],
    ProviderAdapter.ProviderAdapterOpenSessionError,
    Scope.Scope
  >;
}

export interface CodexAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly clientFactory: CodexAppServerClientFactoryShape;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /** The provider's published models, read per turn for catalog defaults. */
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly resolveRuntime?: Effect.Effect<CodexEffectiveRuntime, ProviderSetupError, Scope.Scope>;
  readonly compatibility?: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly digest: Digest.Digest["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly serverConfig: ServerConfig["Service"];
  /** Omitting this leaves late completions projection-only. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  /** Omitting this reports a command the user stopped as one that finished by itself. */
  readonly watchCommandStops?: PortScanner.PortDiscovery["Service"]["watchAgentCommandStops"];
}
