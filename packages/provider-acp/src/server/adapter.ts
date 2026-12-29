/** ACP 适配器公开入口。实例复用服务与提示词摘要，每个会话单独组装运行时和事件处理器。 */
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { acpSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as Effect from "effect/Effect";
import { makeAcpBackground } from "./adapter/background.js";
import { makeAcpBackgroundSettlement } from "./adapter/backgroundSettlement.js";
import { makeAcpDeferredChildren } from "./adapter/carryover.js";
import { makeAcpCloseSession } from "./adapter/closeSession.js";
import { makeAcpConfiguration } from "./adapter/configureSession.js";
import type { AcpAdapterV2Options } from "./adapter/flavor.js";
import { makeAcpHistory } from "./adapter/history.js";
import { makeAcpSessionContext } from "./adapter/identities.js";
import { makeAcpChildSessions } from "./adapter/nativeChildren.js";
import { makeAcpPlanning } from "./adapter/planning.js";
import { makeAcpPostSettleEvents } from "./adapter/postSettleEvents.js";
import { makeAcpPromptDelivery } from "./adapter/promptDelivery.js";
import { makeAcpInactivity } from "./adapter/promptInactivity.js";
import { makeAcpPrompts } from "./adapter/promptParts.js";
import { makeAcpRequestAdmission } from "./adapter/requestAdmission.js";
import { makeAcpApprovals } from "./adapter/requests.js";
import { makeAcpRuntimeHandlers } from "./adapter/runtimeHandlers.js";
import { makeAcpRuntimeInput } from "./adapter/runtimeInput.js";
import { makeAcpRuntimeLifecycle } from "./adapter/runtimeLifecycle.js";
import { makeAcpRuntimeState } from "./adapter/runtimeState.js";
import { makeAcpServices } from "./adapter/services.js";
import { makeAcpSessionApi } from "./adapter/sessionApi.js";
import { makeAcpSessionEvents } from "./adapter/sessionEvents.js";
import { makeAcpSessionState } from "./adapter/sessionState.js";
import { makeAcpTurnStart } from "./adapter/startTurn.js";
import { makeAcpSubagents } from "./adapter/subagents.js";
import { makeAcpTerminal } from "./adapter/terminalEnvironment.js";
import { makeAcpStreams } from "./adapter/textStreams.js";
import { makeAcpUsage } from "./adapter/tokenUsage.js";
import { makeAcpTools } from "./adapter/toolEvents.js";
import { makeAcpTransport } from "./adapter/transport.js";
import { makeAcpTurnCompletion } from "./adapter/turnCompletion.js";

export { ACP_PROTOCOL } from "./adapter/promptPolicy.js";

export {
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2NativeLogging,
  type AcpAdapterV2UserInputRequest,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpSubagentSessionEvent,
  type AcpAdapterV2SubagentUpdate,
  type AcpAdapterV2Options,
} from "./adapter/flavor.js";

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
} from "./adapter/usageModel.js";

export { acpScopedNativeId, acpUnfinishedStopMessage } from "./adapter/providerIdentity.js";

export { AcpProviderCapabilitiesV2 } from "./adapter/capabilities.js";

export { acpToolCallSnippetEdit, acpToolCallDiffPatch } from "./adapter/toolModel.js";

export {
  acpPostSettleWakeEvidence,
  acpPostSettleContinuationOfferEvidence,
  acpCompletedTurnShouldTerminalizeTool,
} from "./adapter/wakeEvidence.js";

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
