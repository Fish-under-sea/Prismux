import { CodexAppServerClientFactory } from "./CodexClientFactory.ts";
import {
  mcpToolPresentation,
  type McpToolPresentation,
} from "../../provider/CodexToolPresentation.ts";
import type { CodexSettings } from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import {
  COMPUTER_USE_TOOL_SOURCE,
  dynamicToolSurface,
  dynamicToolTitle,
} from "@prismux/core-shared/toolActivity";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PortScanner from "../../preview/PortScanner.ts";
import { ServerConfig } from "../../config.ts";
import { expandHomePath } from "@prismux/provider-core/server/pathExpansion";
import {
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "../../provider/Drivers/CodexHomeLayout.ts";
import { mergeProviderInstanceEnvironment } from "@prismux/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@prismux/provider-core/server/adapterDriver";
import * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import { turnScopedSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterV2Options } from "./codex/adapterOptions.ts";
import type { CodexDynamicToolItem } from "./codex/turnContext.ts";
import {
  CODEX_DRIVER_KIND,
  CodexProviderCapabilitiesV2,
  CODEX_PROVIDER,
} from "./codex/capabilities.ts";
import { makeCodexAdapterEnvironment } from "./codex/adapterEnvironment.ts";
import { makeCodexBackgroundWork } from "./codex/backgroundWork.ts";
import { makeCodexCapacityRecovery } from "./codex/capacityRecovery.ts";
import { makeCodexConnection } from "./codex/connection.ts";
import { makeCodexGoalControl } from "./codex/goalControl.ts";
import { makeCodexInterruption } from "./codex/interruption.ts";
import { makeCodexMcpApps } from "./codex/mcpApps.ts";
import { makeCodexMessageInput } from "./codex/messageInput.ts";
import { makeCodexNativeTurns } from "./codex/nativeTurns.ts";
import { makeCodexPlans } from "./codex/plans.ts";
import { makeCodexRootCompletion } from "./codex/rootCompletion.ts";
import { makeCodexRuntimeRequests } from "./codex/runtimeRequests.ts";
import { makeCodexSessionRuntime } from "./codex/runtime.ts";
import { makeCodexSessionState } from "./codex/sessionState.ts";
import { makeCodexSubagents } from "./codex/subagents.ts";
import { makeCodexTextStream } from "./codex/textStream.ts";
import { makeCodexThreadHistoryRuntime } from "./codex/threadHistoryRuntime.ts";
import { makeCodexToolProjection } from "./codex/toolProjection.ts";
import { makeCodexTurnCompletion } from "./codex/turnCompletion.ts";
import { makeCodexTurnRegistration } from "./codex/turnRegistration.ts";
import { registerCodexCompletionNotifications } from "./codex/completionNotifications.ts";
import { registerCodexItemNotifications } from "./codex/itemNotifications.ts";
import { registerCodexServerRequests } from "./codex/serverRequests.ts";
import { registerCodexStreamNotifications } from "./codex/streamNotifications.ts";
import { registerCodexTurnNotifications } from "./codex/turnNotifications.ts";
import {
  type CodexDynamicToolProjection,
  codexMcpToolOutput,
  codexDynamicToolOutput,
  trimText,
  codexItemStatus,
} from "./codex/toolItems.ts";

export { CodexAppServerClientFactory };
export {
  CODEX_DRIVER_KIND,
  CODEX_DEFAULT_INSTANCE_ID,
  CodexProviderCapabilitiesV2,
} from "./codex/capabilities.ts";
export {
  normalizeCodexThreadLoadModelSelection,
  canReuseCodexContextUsage,
  codexProviderTurnTokenUsage,
} from "./codex/contextUsage.ts";
export { CODEX_PROMPT_SUGGESTION_PROMPT } from "./codex/turnRegistration.ts";
export { type ParsedCodexReviewCommand, parseCodexReviewCommand } from "./codex/reviewCommand.ts";
export { type CodexDynamicToolProjection, codexDynamicToolOutput } from "./codex/toolItems.ts";
export { resolveCodexReasoningSummary, buildCodexTurnStartParams } from "./codex/turnParameters.ts";
export { resolveCodexForkBoundary, resolveCodexRollbackTurnCount } from "./codex/threadHistory.ts";
export type { CodexDynamicToolItem } from "./codex/turnContext.ts";
export type {
  CodexAppServerClientFactoryShape,
  CodexAdapterV2Options,
} from "./codex/adapterOptions.ts";
export { CODEX_THREAD_CONFIG } from "./codex/threadSettings.ts";
export {
  makeCodexAppServerSpawnCommand,
  makeCodexAppServerProtocolLogger,
  makeAppServerClientFactory,
  layerAppServerClientFactory,
} from "./codex/appServerProcess.ts";

export function normalizeCodexMcpServerName(server: string): string {
  const trimmed = server.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "t3-code" || lower === "t3_code") return "prismux";
  if (lower === "t3-code-direct" || lower === "t3_code_direct") return "prismux-direct";
  if (lower.startsWith("t3-code-") || lower.startsWith("t3-code.")) {
    return `prismux${trimmed.slice("t3-code".length)}`;
  }
  if (lower.startsWith("t3_code_") || lower.startsWith("t3_code.")) {
    return `prismux${trimmed.slice("t3_code".length)}`;
  }
  return server;
}

export const projectCodexDynamicToolItem = Effect.fn("CodexAdapterV2.projectDynamicToolItem")(
  function* (
    item: CodexDynamicToolItem,
  ): Effect.fn.Return<CodexDynamicToolProjection, never, Digest.Digest> {
    const normalizedServer =
      item.type === "mcpToolCall" ? normalizeCodexMcpServerName(item.server) : undefined;
    const normalizedTool =
      item.type === "mcpToolCall" &&
      normalizedServer !== undefined &&
      normalizedServer !== item.server &&
      /^t3_/i.test(item.tool)
        ? `prismux_${item.tool.slice(3)}`
        : item.tool;
    const normalizedItem =
      item.type === "mcpToolCall" &&
      (normalizedServer !== item.server || normalizedTool !== item.tool)
        ? { ...item, server: normalizedServer!, tool: normalizedTool }
        : item;
    const output =
      normalizedItem.type === "mcpToolCall"
        ? codexMcpToolOutput(normalizedItem)
        : codexDynamicToolOutput(normalizedItem);
    const toolName =
      normalizedItem.type === "mcpToolCall"
        ? `${normalizedItem.server}.${normalizedItem.tool}`
        : [trimText(normalizedItem.namespace), normalizedItem.tool].filter(Boolean).join(".");
    const presentation: McpToolPresentation =
      normalizedItem.type === "mcpToolCall" ? yield* mcpToolPresentation(normalizedItem) : {};
    const title =
      dynamicToolTitle(toolName, item.arguments, presentation.title) ?? presentation.title;
    const toolSurface = presentation.toolSurface ?? dynamicToolSurface(toolName, item.arguments);
    const toolSource =
      toolSurface === "computer" && presentation.toolSource?.kind !== "computer"
        ? COMPUTER_USE_TOOL_SOURCE
        : presentation.toolSource;
    const projection: CodexDynamicToolProjection = {
      ...presentation,
      ...(toolSurface ? { toolSurface } : {}),
      ...(toolSource ? { toolSource } : {}),
      toolName,
      ...(title ? { title } : {}),
      input: item.arguments,
      status: codexItemStatus(item.status).turnItem,
    };
    return output === undefined ? projection : { ...projection, output };
  },
);

export type CodexAdapterV2DriverEnv =
  | CodexAppServerClientFactory
  | Digest.Digest
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | PortScanner.PortDiscovery
  | ServerConfig;

export const createCodexAdapterV2 = Effect.fn("CodexAdapterV2.createCodexAdapterV2")(function* (
  { instanceId, environment, enabled, config }: ProviderAdapterDriverCreateInput<CodexSettings>,
  hooks: Pick<
    CodexAdapterV2Options,
    "onUsageLimits" | "resolveRuntime" | "compatibility" | "models"
  > = {},
) {
  const clientFactory = yield* CodexAppServerClientFactory;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const serverConfig = yield* ServerConfig;
  const homeLayout = yield* resolveCodexHomeLayout(config);

  yield* materializeCodexShadowHome(homeLayout).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterDriverCreateError({
          driver: CODEX_DRIVER_KIND,
          instanceId,
          detail: "Failed to materialize the Codex shadow home.",
          cause,
        }),
    ),
  );

  const settings = {
    ...config,
    enabled,
    binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    homePath: homeLayout.effectiveHomePath ?? "",
    launchArgs: codexHomeLaunchArgs(yield* Path.Path, homeLayout, config.launchArgs),
  } satisfies CodexSettings;

  return yield* makeCodexAdapterV2({
    instanceId,
    settings,
    environment: yield* mergeProviderInstanceEnvironment(environment, hostEnvironment),
    clientFactory,
    digest,
    fileSystem,
    idAllocator,
    serverConfig,
    continuationRequests,
    watchCommandStops: portDiscovery.watchAgentCommandStops,
    ...hooks,
  });
});

export const makeCodexAdapterV2 = Effect.fn("makeCodexAdapterV2")(function* (
  adapterOptions: CodexAdapterV2Options,
) {
  const adapterEnvironment = yield* makeCodexAdapterEnvironment(adapterOptions);

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CODEX_PROVIDER,
    checksVersionAtHandshake: adapterOptions.compatibility !== undefined,
    getCapabilities: Effect.fn("CodexAdapterV2.getCapabilities")(function () {
      return Effect.succeed(CodexProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("CodexAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("CodexAdapterV2.openSession")(
      function* (input) {
        // 连接持有原生线程的首轮上下文。会话里的所有轮次共用事件队列和终态同步锁。
        const connection = yield* makeCodexConnection(adapterEnvironment, input);
        const sessionState = yield* makeCodexSessionState(adapterEnvironment, connection);
        const turnRegistration = makeCodexTurnRegistration(
          adapterEnvironment,
          connection,
          sessionState,
        );
        const messageInput = makeCodexMessageInput(adapterEnvironment);
        const subagents = makeCodexSubagents(
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
        );
        const textStream = yield* makeCodexTextStream(
          adapterEnvironment,
          sessionState,
          turnRegistration,
        );
        const toolProjection = makeCodexToolProjection(
          adapterEnvironment,
          sessionState,
          projectCodexDynamicToolItem,
        );
        const backgroundWork = makeCodexBackgroundWork(
          adapterEnvironment,
          connection,
          sessionState,
          toolProjection,
        );
        const plans = yield* makeCodexPlans(adapterEnvironment, sessionState, turnRegistration);
        const runtimeRequests = makeCodexRuntimeRequests(adapterEnvironment, sessionState);

        const rootCompletion = makeCodexRootCompletion(
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
        );
        const turnCompletion = makeCodexTurnCompletion({
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
          subagents,
          textStream,
          toolProjection,
          backgroundWork,
          plans,
          rootCompletion,
        });
        const nativeTurns = makeCodexNativeTurns(
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
        );
        const capacityRecovery = makeCodexCapacityRecovery({
          connection,
          sessionState,
          rootCompletion,
          turnCompletion,
          nativeTurns,
        });
        const goalControl = makeCodexGoalControl({
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
          messageInput,
          textStream,
          rootCompletion,
          nativeTurns,
        });
        const mcpApps = makeCodexMcpApps(adapterEnvironment, connection, sessionState, nativeTurns);
        const interruption = makeCodexInterruption({
          connection,
          sessionState,
          toolProjection,
          backgroundWork,
          turnCompletion,
          goalControl,
        });

        // 按原顺序注册通知和审批，最后处理轮次结束，确保末帧与容量重试仍有完整状态。
        yield* registerCodexStreamNotifications({
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
          subagents,
          textStream,
          plans,
        });
        yield* registerCodexTurnNotifications({
          connection,
          sessionState,
          turnRegistration,
          subagents,
          rootCompletion,
          turnCompletion,
        });
        yield* registerCodexItemNotifications({
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
          subagents,
          textStream,
          toolProjection,
          backgroundWork,
          plans,
          runtimeRequests,
        });
        yield* registerCodexServerRequests(
          connection,
          sessionState,
          turnRegistration,
          runtimeRequests,
        );
        yield* registerCodexCompletionNotifications(
          connection,
          sessionState,
          turnCompletion,
          capacityRecovery,
        );

        const threadHistoryRuntime = makeCodexThreadHistoryRuntime({
          adapterEnvironment,
          connection,
          sessionState,
          turnRegistration,
          nativeTurns,
        });
        return makeCodexSessionRuntime({
          adapterEnvironment,
          connection,
          sessionState,
          messageInput,
          backgroundWork,
          nativeTurns,
          goalControl,
          mcpApps,
          interruption,
          threadHistoryRuntime,
        });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
