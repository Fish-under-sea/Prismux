/** ACP 适配器公开入口。实例复用服务与提示词摘要，每个会话单独组装运行时和事件处理器。 */
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { acpSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as Effect from "effect/Effect";
import { makeAcpBackground } from "./adapter/background.ts";
import { makeAcpBackgroundSettlement } from "./adapter/backgroundSettlement.ts";
import { makeAcpDeferredChildren } from "./adapter/carryover.ts";
import { makeAcpCloseSession } from "./adapter/closeSession.ts";
import { makeAcpConfiguration } from "./adapter/configureSession.ts";
import type { AcpAdapterV2Options } from "./adapter/flavor.ts";
import { makeAcpHistory } from "./adapter/history.ts";
import { makeAcpSessionContext } from "./adapter/identities.ts";
import { makeAcpChildSessions } from "./adapter/nativeChildren.ts";
import { makeAcpPlanning } from "./adapter/planning.ts";
import { makeAcpPostSettleEvents } from "./adapter/postSettleEvents.ts";
import { makeAcpPromptDelivery } from "./adapter/promptDelivery.ts";
import { makeAcpInactivity } from "./adapter/promptInactivity.ts";
import { makeAcpPrompts } from "./adapter/promptParts.ts";
import { makeAcpRequestAdmission } from "./adapter/requestAdmission.ts";
import { makeAcpApprovals } from "./adapter/requests.ts";
import { makeAcpRuntimeHandlers } from "./adapter/runtimeHandlers.ts";
import { makeAcpRuntimeInput } from "./adapter/runtimeInput.ts";
import { makeAcpRuntimeLifecycle } from "./adapter/runtimeLifecycle.ts";
import { makeAcpRuntimeState } from "./adapter/runtimeState.ts";
import { makeAcpServices } from "./adapter/services.ts";
import { makeAcpSessionApi } from "./adapter/sessionApi.ts";
import { makeAcpSessionEvents } from "./adapter/sessionEvents.ts";
import { makeAcpSessionState } from "./adapter/sessionState.ts";
import { makeAcpTurnStart } from "./adapter/startTurn.ts";
import { makeAcpSubagents } from "./adapter/subagents.ts";
import { makeAcpTerminal } from "./adapter/terminalEnvironment.ts";
import { makeAcpStreams } from "./adapter/textStreams.ts";
import { makeAcpUsage } from "./adapter/tokenUsage.ts";
import { makeAcpTools } from "./adapter/toolEvents.ts";
import { makeAcpTransport } from "./adapter/transport.ts";
import { makeAcpTurnCompletion } from "./adapter/turnCompletion.ts";

export { ACP_PROTOCOL } from "./adapter/promptPolicy.ts";

export {
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2NativeLogging,
  type AcpAdapterV2UserInputRequest,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpSubagentSessionEvent,
  type AcpAdapterV2SubagentUpdate,
  type AcpAdapterV2Options,
} from "./adapter/flavor.ts";

export {
  acpPerTurnPromptUsage,
  type AcpTurnLiveTokenUsage,
  type AcpTurnContextInjection,
  type AcpNativeSubagentUsageSnapshot,
  type AcpTurnUsageSample,
  type AcpTurnLiveStatus,
  type AcpTurnUsageWatcher,
  buildAcpProviderTurnTokenUsage,
  enrichAcpContextUsageFromTurnTokenUsage,
} from "./adapter/usageModel.ts";

export { acpScopedNativeId, acpUnfinishedStopMessage } from "./adapter/providerIdentity.ts";

export { AcpProviderCapabilitiesV2 } from "./adapter/capabilities.ts";

export { acpToolCallSnippetEdit, acpToolCallDiffPatch } from "./adapter/toolModel.ts";

export {
  acpPostSettleWakeEvidence,
  acpPostSettleContinuationOfferEvidence,
  acpCompletedTurnShouldTerminalizeTool,
} from "./adapter/wakeEvidence.ts";

export const makeAcpAdapterV2 = Effect.fn("makeAcpAdapterV2")(function* (
  options: AcpAdapterV2Options,
) {
  const services = yield* makeAcpServices(options);
  const { driver, flavor, readCapabilities } = services;
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver,
    checksVersionAtHandshake: flavor.checksVersionAtHandshake === true,
    getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
      return yield* readCapabilities;
    }),
    planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")(function (input) {
      return Effect.succeed(acpSelectionTransition(input));
    }),
    openSession: Effect.fn("AcpAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        // 会话资源按作用域分配。后续模块始终通过同一份运行时状态读取当前连接。
        const sessionContext = yield* makeAcpSessionContext(services, input);
        const terminal = yield* makeAcpTerminal(services, sessionContext);
        const sessionState = yield* makeAcpSessionState(services, sessionContext);
        const transport = yield* makeAcpTransport(services);
        const background = yield* makeAcpBackground(services, sessionContext, sessionState);
        const runtimeState = yield* makeAcpRuntimeState(services, sessionContext, sessionState);
        const planning = yield* makeAcpPlanning(services, sessionState, transport, background);
        const streams = yield* makeAcpStreams(services, sessionContext, sessionState, planning);
        const session = {
          services,
          sessionContext,
          terminal,
          sessionState,
          transport,
          background,
          runtimeState,
          planning,
          streams,
        };
        const subagents = makeAcpSubagents(session);
        const childSessions = makeAcpChildSessions({ ...session, subagents });
        const backgroundSettlement = makeAcpBackgroundSettlement(
          services,
          sessionState,
          runtimeState,
          subagents,
        );
        const history = makeAcpHistory(session);

        // 工具、子会话和用量在回合结算前完成投影，迟到的通知由独立处理器接纳。
        const projection = { ...session, subagents, childSessions, backgroundSettlement, history };
        const tools = makeAcpTools(projection);
        const usage = makeAcpUsage(services, sessionState, transport, planning);
        const postSettleEvents = makeAcpPostSettleEvents({ ...projection, tools });
        const deferredChildren = makeAcpDeferredChildren(projection);
        const turnCompletion = makeAcpTurnCompletion({ ...projection, tools, usage });

        // 原生进程启动就可能发出请求，必须先备好请求和事件处理器。
        const turn = {
          ...projection,
          tools,
          usage,
          postSettleEvents,
          deferredChildren,
          turnCompletion,
        };
        const requestAdmission = makeAcpRequestAdmission(turn);
        const approvals = makeAcpApprovals({ ...turn, requestAdmission });
        const runtimeInput = makeAcpRuntimeInput({ ...turn, approvals });
        const sessionEvents = makeAcpSessionEvents({ ...turn, requestAdmission });
        const handlers = { ...turn, requestAdmission, approvals, runtimeInput, sessionEvents };
        const runtimeHandlers = makeAcpRuntimeHandlers(handlers);
        const runtimeLifecycle = makeAcpRuntimeLifecycle({ ...handlers, runtimeHandlers });

        // 会话配置完成后才能投递提示词，并在返回接口前注册退出清理。
        const configuration = yield* makeAcpConfiguration({ ...handlers, runtimeLifecycle });
        const inactivity = makeAcpInactivity(handlers);
        const prompts = makeAcpPrompts(services, sessionState, configuration);
        const configured = { ...handlers, runtimeLifecycle, configuration, inactivity, prompts };
        const promptDelivery = makeAcpPromptDelivery(configured);
        const turnStart = makeAcpTurnStart({ ...configured, promptDelivery });
        yield* makeAcpCloseSession(configured);
        return makeAcpSessionApi({ ...configured, promptDelivery, turnStart });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                ...(flavor.requiresSignIn?.(cause) === true ? { requiresSignIn: true } : {}),
                cause,
              }),
          ),
        ),
    ),
  });
});
