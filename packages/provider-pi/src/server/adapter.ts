/** 保留 Pi 的公开驱动与适配器接口，按原生 RPC 会话独立组装传输、投影和回合控制。 */
import * as HostProcess from "@prismux/core-shared/HostProcess";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@prismux/provider-core/server/adapterDriver";
import type * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@prismux/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import type * as ProviderHost from "@prismux/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import { PiSettings } from "../settings.ts";
import { makePiEventLoop } from "./adapter/events.ts";
import { makePiExtensions } from "./adapter/extensionUi.ts";
import { makePiRequests } from "./adapter/requests.ts";
import {
  PI_PROVIDER,
  PiProviderCapabilitiesV2,
  type PiAdapterV2Options,
  makePiServices,
} from "./adapter/services.ts";
import { makePiSession } from "./adapter/session.ts";
import { makePiApi } from "./adapter/sessionApi.ts";
import { makePiUpdates } from "./adapter/sessionUpdates.ts";
import { makePiSettlement } from "./adapter/settlement.ts";
import { makePiStream } from "./adapter/streaming.ts";
import { makePiSubagents } from "./adapter/subagents.ts";
import { makePiThreads } from "./adapter/threads.ts";
import { makePiMetrics } from "./adapter/tokenUsage.ts";
import { makePiTools } from "./adapter/tools.ts";

const PI_DRIVER_KIND = PI_PROVIDER;

const DEFAULT_PI_SETTINGS = Schema.decodeSync(PiSettings)({});

export type PiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const PiAdapterV2Driver: ProviderAdapterDriver<PiSettings, PiAdapterV2DriverEnv> = {
  driverKind: PI_DRIVER_KIND,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => DEFAULT_PI_SETTINGS,
  create: Effect.fn("PiAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<PiSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return yield* makePiAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        continuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: PI_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create Pi adapter.",
              cause,
            }),
        ),
      ),
  ),
};

export { PI_PROVIDER, type PiAdapterV2Options } from "./adapter/services.ts";

export { extractPiTodoPlan } from "./adapter/todoPlan.ts";

export const makePiAdapterV2 = Effect.fn("makePiAdapterV2")(function* (
  options: PiAdapterV2Options,
) {
  const services = yield* makePiServices(options);
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: PI_PROVIDER,
    getCapabilities: Effect.fn("PiAdapter.getCapabilities")(function () {
      return Effect.succeed(PiProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("PiAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("PiAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const session = yield* makePiSession(services, input);
      const updates = makePiUpdates(session);
      const requests = makePiRequests(services, session, updates);
      const metrics = makePiMetrics(session, updates, requests);
      const stream = makePiStream(services, session, updates);
      const subagents = makePiSubagents(services, session, updates, stream);
      const turn = { services, session, updates, requests, metrics, stream, subagents };
      const tools = makePiTools(turn);
      const extensions = makePiExtensions(turn);
      const settlement = makePiSettlement(turn);
      const eventLoop = yield* makePiEventLoop({ ...turn, tools, extensions, settlement });
      const threads = makePiThreads(turn);
      return makePiApi({ ...turn, extensions, settlement, eventLoop, threads });
    }),
  });
});
