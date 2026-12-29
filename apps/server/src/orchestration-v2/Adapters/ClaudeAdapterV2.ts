import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  ClaudeAgentSdkQueryRunner,
} from "./ClaudeQueryRunner.ts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import type { ClaudeSettings } from "@prismux/core-contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveClaudeSdkExecutablePath } from "../../provider/Drivers/ClaudeExecutable.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import {
  ClaudeSettingsLaunchArgError,
  readClaudeLaunchArgSettings,
} from "../../provider/Drivers/ClaudeLaunchArgSettings.ts";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@prismux/provider-core/server/pathExpansion";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "../../provider/Drivers/ClaudeHome.ts";
import type * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import { turnScopedSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@prismux/provider-core/server/adapterDriver";
import * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import type { ClaudeAdapterV2Options } from "./claude/adapterOptions.ts";
import { ClaudeProviderCapabilitiesV2 } from "./claude/capabilities.ts";
import { makeClaudeAdapterEnvironment } from "./claude/adapterEnvironment.ts";
import { makeClaudeApprovals } from "./claude/approvals.ts";
import { makeClaudeBackgroundControl } from "./claude/backgroundControl.ts";
import { makeClaudeBackgroundTasks } from "./claude/backgroundTasks.ts";
import { makeClaudeEvents } from "./claude/events.ts";
import { makeClaudeInterruption } from "./claude/interruption.ts";
import { makeClaudeLiveQuery } from "./claude/liveQuery.ts";
import { makeClaudeMcpApps } from "./claude/mcpApps.ts";
import { makeClaudeMessageRouting } from "./claude/messageRouting.ts";
import { makeClaudePlans } from "./claude/plans.ts";
import { makeClaudeResponseStream } from "./claude/responseStream.ts";
import { makeClaudeResultFrames } from "./claude/resultFrames.ts";
import { makeClaudeSdkFrames } from "./claude/sdkFrames.ts";
import { makeClaudeSessionRuntime } from "./claude/runtime.ts";
import { makeClaudeSessionState } from "./claude/sessionState.ts";
import { makeClaudeSteering } from "./claude/steering.ts";
import { makeClaudeStreamFrames } from "./claude/streamFrames.ts";
import { makeClaudeSubagents } from "./claude/subagents.ts";
import { makeClaudeTaskFrames } from "./claude/taskFrames.ts";
import { makeClaudeTaskRoster } from "./claude/taskRoster.ts";
import { makeClaudeThreadHistoryRuntime } from "./claude/threadHistoryRuntime.ts";
import { makeClaudeToolCalls } from "./claude/toolCalls.ts";
import { makeClaudeToolFrames } from "./claude/toolFrames.ts";
import { makeClaudeTurnFinalization } from "./claude/turnFinalization.ts";
import { makeClaudeTurnStart } from "./claude/turnStart.ts";
import { makeClaudeWakeContinuations } from "./claude/wakeContinuations.ts";
import { makeClaudeWorkflowMembers } from "./claude/workflowMembers.ts";

export {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  ClaudeAgentSdkQueryRunner,
  ClaudeSettingsLaunchArgError,
  readClaudeLaunchArgSettings,
};
export { claudeProviderTurnTokenUsage } from "./claude/usage.ts";
export { CLAUDE_DEFAULT_INSTANCE_ID, ClaudeProviderCapabilitiesV2 } from "./claude/capabilities.ts";
export { spawnClaudeProcessGroup, makeClaudeDescendantTracker } from "./claude/queryProcess.ts";
export {
  type ClaudeAgentSdkQueryToolList,
  type ClaudeAgentSdkQueryPresetTools,
  type ClaudeAgentSdkQueryTools,
  type ClaudeAgentSdkQueryOptions,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQuerySession,
  ClaudeAgentSdkQueryRunnerError,
  ClaudeCodeRootRefusalError,
  ClaudeConversationNotFoundError,
  ClaudeCodeStartupExitError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeAppendSystemPromptFileError,
  ClaudeAppendSystemPromptMissingValueError,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
  type ClaudePermissionRule,
} from "./claude/queryProtocol.ts";
export {
  CLAUDE_READ_ONLY_ALLOWED_TOOLS,
  claudeQueryEnvironment,
  claudeToolSearchOverride,
  makeClaudeQueryOptions,
  CLAUDE_PRISMUX_MCP_TOOL_WILDCARD,
  CLAUDE_READ_ONLY_PRISMUX_MCP_ALLOWED_TOOLS,
  CLAUDE_PRISMUX_MCP_TOOL_TIMEOUT_MS,
  claudeMcpQueryOverrides,
} from "./claude/queryOptions.ts";
export {
  claudeQueryMessages,
  withoutClaudeCanUseToolShadowedWarning,
  makeQueryRunner,
  layerQueryRunner,
} from "./claude/queryRunner.ts";
export {
  type ClaudeAgentSdkLoggedQueryOptions,
  type ClaudeAgentSdkProtocolLogEvent,
  type ClaudeAgentSdkProtocolLogger,
  loggedClaudeQueryOptions,
} from "./claude/protocolLog.ts";
export { claudeResumeSessionAt } from "./claude/historyWorker.ts";
export { makeClaudeUserMessage, isClaudePromptUuid } from "./claude/attachments.ts";
export {
  type ClaudeRuntimeQueryPolicy,
  claudeRuntimeQueryPolicyForRuntimePolicy,
  claudeEffectiveQueryPolicyKey,
} from "./claude/runtimePolicy.ts";
export {
  claudeApprovalPresentation,
  permissionResultFromDecision,
  awaitClaudeApprovalDecision,
  claudeMcpElicitationAcceptance,
  claudeUserInputQuestions,
  claudeSdkUserInputAnswers,
} from "./claude/permissions.ts";
export type { ClaudeAdapterV2Options } from "./claude/adapterOptions.ts";

export const makeClaudeAdapterV2 = Effect.fn("makeClaudeAdapterV2")(function* (
  adapterOptions: ClaudeAdapterV2Options,
) {
  const adapterEnvironment = yield* makeClaudeAdapterEnvironment(adapterOptions);

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    getCapabilities: Effect.fn("ClaudeAdapterV2.getCapabilities")(function () {
      return Effect.succeed(ClaudeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("ClaudeAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("ClaudeAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        // 会话拥有事件队列、活动轮次和后台任务。各轮重新开查询时仍须使用同一份状态。
        const sessionState = yield* makeClaudeSessionState(adapterEnvironment, input);
        const turnEvents = makeClaudeEvents(adapterEnvironment, sessionState);
        const backgroundTasks = makeClaudeBackgroundTasks(sessionState, turnEvents);
        const toolCalls = makeClaudeToolCalls(adapterEnvironment, sessionState, turnEvents);
        const mcpApps = makeClaudeMcpApps(adapterEnvironment, sessionState, turnEvents);
        const workflowMembers = makeClaudeWorkflowMembers(
          adapterEnvironment,
          sessionState,
          turnEvents,
          toolCalls,
        );
        const subagents = makeClaudeSubagents({
          adapterEnvironment,
          sessionState,
          turnEvents,
          toolCalls,
          workflowMembers,
        });
        const plans = makeClaudePlans(adapterEnvironment, sessionState, turnEvents);
        const responseStream = yield* makeClaudeResponseStream(
          adapterEnvironment,
          sessionState,
          turnEvents,
        );
        const turnFinalization = makeClaudeTurnFinalization({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          toolCalls,
          subagents,
          responseStream,
        });
        const wakeContinuations = makeClaudeWakeContinuations(
          adapterEnvironment,
          sessionState,
          backgroundTasks,
        );
        const taskRoster = makeClaudeTaskRoster(
          adapterEnvironment,
          sessionState,
          backgroundTasks,
          toolCalls,
        );
        const interruption = yield* makeClaudeInterruption({
          adapterEnvironment,
          sessionState,
          backgroundTasks,
          toolCalls,
          turnFinalization,
        });

        // 先组装各类帧的处理器，再统一接入 SDK 消息流，避免多个消费者争抢同一帧。
        const streamFrames = makeClaudeStreamFrames({
          adapterEnvironment,
          sessionState,
          turnEvents,
          responseStream,
          interruption,
        });
        const taskFrames = makeClaudeTaskFrames({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          toolCalls,
          subagents,
          taskRoster,
        });
        const toolFrames = makeClaudeToolFrames({
          adapterEnvironment,
          sessionState,
          toolCalls,
          mcpApps,
          subagents,
          plans,
        });
        const resultFrames = makeClaudeResultFrames({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          mcpApps,
          subagents,
          responseStream,
          turnFinalization,
          wakeContinuations,
        });
        const sdkFrames = makeClaudeSdkFrames({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          toolCalls,
          workflowMembers,
          subagents,
          responseStream,
          turnFinalization,
          wakeContinuations,
          taskRoster,
          interruption,
          streamFrames,
          taskFrames,
          toolFrames,
          resultFrames,
        });
        const messageRouting = makeClaudeMessageRouting({
          sessionState,
          turnEvents,
          backgroundTasks,
          turnFinalization,
          wakeContinuations,
          sdkFrames,
        });

        // 查询和审批共用同一路由，恢复、转向与新轮次沿用原生线程的首轮提示词。
        const approvals = makeClaudeApprovals({
          adapterEnvironment,
          sessionState,
          turnEvents,
          toolCalls,
          plans,
          messageRouting,
        });
        const liveQuery = makeClaudeLiveQuery({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          toolCalls,
          turnFinalization,
          messageRouting,
          approvals,
        });
        const turnStart = makeClaudeTurnStart({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          turnFinalization,
          wakeContinuations,
          messageRouting,
          liveQuery,
        });
        const steering = makeClaudeSteering({
          adapterEnvironment,
          sessionState,
          turnEvents,
          backgroundTasks,
          turnFinalization,
          liveQuery,
        });
        const backgroundControl = makeClaudeBackgroundControl(
          sessionState,
          backgroundTasks,
          taskRoster,
        );
        const threadHistoryRuntime = makeClaudeThreadHistoryRuntime(
          adapterEnvironment,
          sessionState,
          turnEvents,
          interruption,
        );

        return makeClaudeSessionRuntime({
          adapterEnvironment,
          sessionState,
          turnEvents,
          mcpApps,
          interruption,
          liveQuery,
          turnStart,
          steering,
          backgroundControl,
          threadHistoryRuntime,
        });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type ClaudeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | ClaudeAgentSdkQueryRunner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderInstallationGate.ProviderInstallationGate
  | ServerConfig.ServerConfig;

export const createClaudeAdapterV2 = Effect.fn("ClaudeAdapterV2Driver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterV2Options,
      "scopedLimitNames" | "onUsageLimits" | "onSessionInit" | "modelCatalog" | "routeModelCatalog"
    > = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const baseEnvironment = yield* mergeClaudeProcessEnvironment(
      config,
      environment,
      hostEnvironment,
    );
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const binaryPath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      claudeEnvironment,
    );
    return yield* makeClaudeAdapterV2({
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: claudeEnvironment,
      attachmentsDir: serverConfig.attachmentsDir,
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner,
      continuationRequests,
      installationGate,
      ...hooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);
