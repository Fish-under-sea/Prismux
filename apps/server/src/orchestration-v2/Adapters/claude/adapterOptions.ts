import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings, ProviderInstanceId } from "@prismux/core-contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as Ref from "effect/Ref";
import type * as ProviderInstallationGate from "../../../provider/ProviderInstallationGate.ts";
import type { ClaudeModelCatalog } from "../../../provider/ClaudeModelCatalog.ts";
import type { ClaudeScopedLimitNames } from "../../../provider/claudeUsageLimits.ts";
import type { ManagedServerProvider } from "@prismux/provider-core/server/snapshot";
import type * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import type * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import type { ClaudeAgentSdkQueryRunnerShape } from "./queryProtocol.ts";

export interface ClaudeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ClaudeSettings;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly environment: NodeJS.ProcessEnv;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
  readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /**
   * Called with the requested cwd on a process's first init message, after its synchronous
   * SessionStart hooks have run, so cwd-keyed workspace scans can be refreshed.
   */
  readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
  /**
   * Applies Claude Code's reported model ids for a turn's cwd, so turns send ids its backend
   * accepts. Defaults to the catalog unchanged.
   */
  readonly routeModelCatalog?: (
    catalog: ClaudeModelCatalog,
    cwd: string | null,
    launchSettings?: ClaudeSdkSettings,
  ) => Effect.Effect<ClaudeModelCatalog>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
}
