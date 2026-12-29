/** 组装 OpenCode 2 实例与会话。连接租约覆盖整个会话，确保工具执行期间服务不会被回收。 */
import type { ProviderInstanceId } from "@prismux/core-contracts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { makeOpenCode2BackgroundWork } from "./background.js";
import { makeOpenCode2Cleanup } from "./backgroundCleanup.js";
import { makeOpenCode2Routing } from "./eventRouting.js";
import { makeOpenCode2ThreadHistory } from "./history.js";
import { makeOpenCode2Access } from "./modelAccess.js";
import type * as OpenCode2Server from "./OpenCode2Server.js";
import { makeOpenCode2Projection } from "./projection.js";
import { makeOpenCode2Recovery } from "./recovery.js";
import { makeOpenCode2Reports } from "./reports.js";
import { makeOpenCode2RequestRouting } from "./requestRouting.js";
import { makeOpenCode2Requests } from "./requests.js";
import { makeOpenCode2Roster } from "./roster.js";
import { OpenCode2ProviderCapabilities, makeOpenCode2Services } from "./services.js";
import { makeOpenCode2SessionApi } from "./sessionApi.js";
import { makeOpenCode2Settlement } from "./settlement.js";
import { makeOpenCode2Terminal } from "./shells.js";
import { makeOpenCode2Subagents } from "./subagents.js";
import { makeOpenCode2Transport } from "./transport.js";
import { makeOpenCode2TurnEvents } from "./turnEvents.js";
import { makeOpenCode2TurnSubmission } from "./turnSubmission.js";

export { prismuxMcpServerName } from "./permissionRules.js";

export { OPENCODE_2_STILL_STOPPING } from "./turnPolicy.js";

export const make = Effect.fn("OpenCode2Adapter.make")(function* (instanceId: ProviderInstanceId) {
  const services = yield* makeOpenCode2Services(instanceId);
  const { driver, borrow } = services;
  const openSession = Effect.fn("OpenCode2Adapter.openSession")(function* (
    input: Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0],
    initial: {
      readonly connection: OpenCode2Server.OpenCode2Connection;
      readonly scope: Scope.Closeable;
    },
  ) {
    const transport = yield* makeOpenCode2Transport(services, input, initial);
    const roster = makeOpenCode2Roster(transport);
    const projection = makeOpenCode2Projection(services, transport, roster);
    const terminal = makeOpenCode2Terminal(services, transport, roster, projection);
    const access = makeOpenCode2Access(services, transport);
    const session = { services, transport, roster, projection, terminal, access };
    const subagents = makeOpenCode2Subagents(session);
    const requests = makeOpenCode2Requests(services, transport, projection);
    const settlement = makeOpenCode2Settlement({ ...session, subagents, requests });
    const requestRouting = makeOpenCode2RequestRouting(transport, requests, settlement);

    // 流式订阅与重连补发共用回合路由和待答复请求。
    const turn = { ...session, subagents, requests, settlement, requestRouting };
    const turnEvents = makeOpenCode2TurnEvents(turn);
    const reports = makeOpenCode2Reports(turn);
    const routing = makeOpenCode2Routing({ ...turn, turnEvents, reports });
    const cleanup = makeOpenCode2Cleanup(transport);
    const recovery = yield* makeOpenCode2Recovery({ ...turn, reports, routing, cleanup });
    const threadHistory = makeOpenCode2ThreadHistory(services, transport, subagents, settlement);
    const turnSubmission = yield* makeOpenCode2TurnSubmission({ ...turn, recovery });
    const backgroundWork = makeOpenCode2BackgroundWork({
      ...turn,
      routing,
      cleanup,
      turnSubmission,
    });
    return makeOpenCode2SessionApi({
      ...turn,
      recovery,
      threadHistory,
      turnSubmission,
      backgroundWork,
    });
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("OpencodeAdapter.getCapabilities")(function () {
      return Effect.succeed({
        ...OpenCode2ProviderCapabilities,
        turns: {
          ...OpenCode2ProviderCapabilities.turns,
          ...(services.nativeGoalSupport === undefined
            ? {}
            : { supportsNativeGoals: services.nativeGoalSupport }),
        },
      });
    }),
    planSelectionTransition: Effect.fn("OpencodeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    // The session borrows the instance's server for as long as it is open, so a
    // spawned server is not idle-stopped under a long tool call.
    openSession: Effect.fn("OpenCode2Adapter.borrowAndOpenSession")(
      function* (input) {
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
        const connection = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        return yield* openSession(input, { connection, scope });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
