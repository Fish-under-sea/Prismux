import {
  type MessageId,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  canonicalizeProviderAlias,
  DelegationSubscriptionGuardConfig,
  evaluateDelegationSubscriptionGuard,
  isAntigravityTargetProvider,
  type DelegationGuardTargetProvider,
} from "./DelegationSubscriptionGuard.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

/**
 * Shared MCP subscription & Antigravity delegation policy gate for toolkit handlers.
 * Uses optional service lookups so minimal unit tests run while still blocking Antigravity IDs.
 */
export const assertMcpDelegationAllowed = Effect.fn("mcp.assertMcpDelegationAllowed")(
  function* (input: {
    readonly scope: McpInvocationContext.McpInvocationScope;
    readonly caller: OrchestrationV2ThreadShell | undefined;
    readonly threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">;
    readonly targetInstanceId: ProviderInstanceId;
    readonly targetModel?: string | null | undefined;
    readonly cwd: string | undefined;
  }): Effect.fn.Return<void, OrchestratorMcpFailure> {
    if (input.scope.thread === undefined && input.scope.client === undefined) {
      return;
    }

    const guardConfig = yield* DelegationSubscriptionGuardConfig;
    const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providers = Option.isSome(providerRegistryOption)
      ? yield* providerRegistryOption.value.getProviders.pipe(Effect.orElseSucceed(() => []))
      : [];
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const rawSettings = Option.isSome(serverSettingsOption)
      ? yield* serverSettingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;

    const instanceConfig = rawSettings?.providerInstances?.[input.targetInstanceId];
    const matchedProvider = providers.find(
      (provider) => provider.instanceId === input.targetInstanceId,
    );
    const targetProvider: DelegationGuardTargetProvider = matchedProvider ?? {
      instanceId: input.targetInstanceId,
      driver: ProviderDriverKind.make(
        instanceConfig?.driver ??
          (canonicalizeProviderAlias(input.targetInstanceId) === "antigravity"
            ? "antigravity"
            : String(input.targetInstanceId)),
      ),
      displayName: instanceConfig?.displayName ?? String(input.targetInstanceId),
      auth: { status: "authenticated" },
    };

    let userMessageId: MessageId | undefined;
    let scheduledTaskId: string | undefined;
    if (input.caller !== undefined && isAntigravityTargetProvider(targetProvider, instanceConfig)) {
      const callerRuns = yield* input.threads
        .getThreadRecords(input.caller.id, ["runs"])
        .pipe(Effect.orElseSucceed(() => undefined));
      const activeRun =
        callerRuns === undefined ? undefined : ThreadManagement.latestActiveRun(callerRuns);
      userMessageId = activeRun?.userMessageId;
      if (
        userMessageId !== undefined &&
        !String(userMessageId).startsWith("scheduled-task-message:")
      ) {
        const msgRecords = yield* input.threads
          .getThreadRecords(input.caller.id, ["messages"], { messageIds: [userMessageId] })
          .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
        const originMsg = msgRecords.messages.find((candidate) => candidate.id === userMessageId);
        if (originMsg?.scheduledTaskId !== undefined) {
          scheduledTaskId = originMsg.scheduledTaskId;
        }
      }
    }

    const decision = evaluateDelegationSubscriptionGuard({
      provider: targetProvider,
      instanceConfig,
      workspacePath: input.cwd,
      targetModel: input.targetModel,
      caller: {
        createdBy: input.caller?.createdBy,
        creationSource: input.caller?.creationSource,
        threadTags: input.caller?.tags,
        userMessageId,
        scheduledTaskId,
        requestNamespace: input.scope.requestNamespace,
        clientLabel: input.scope.client?.label,
      },
      config: guardConfig,
    });

    if (!decision.allowed) {
      return yield* new OrchestratorMcpFailure({
        code: decision.code,
        message: decision.message,
        reasonCode: decision.reasonCode,
        settingsRoute: decision.settingsRoute,
        providerId: decision.providerId,
      });
    }
  },
);
