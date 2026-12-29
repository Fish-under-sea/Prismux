/** 只有探测到 OpenCode 1.x 或版本未知时才打开 SSE 会话。创建驱动时只获取实例依赖。 */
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
import * as ProviderEventLoggers from "@prismux/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@prismux/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@prismux/provider-core/server/selectionTransition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OpenCodeSettings } from "../../settings.ts";
import type * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { OPENCODE_PROVIDER } from "../protocol.ts";
import {
  OpenCodeProviderCapabilitiesV2,
  type OpenCodeAdapterV2Options,
  makeOpenCodeV1Services,
} from "./services.ts";

const DEFAULT_OPENCODE_SETTINGS = Schema.decodeSync(OpenCodeSettings)({});
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);

export type OpenCodeAdapterV2DriverEnv =
  | OpenCodeRuntime.OpenCodeRuntime
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const OpenCodeAdapterV2Driver: ProviderAdapterDriver<
  OpenCodeSettings,
  OpenCodeAdapterV2DriverEnv
> = {
  driverKind: OPENCODE_PROVIDER,
  configSchema: OpenCodeSettings,
  defaultConfig: (): OpenCodeSettings => DEFAULT_OPENCODE_SETTINGS,
  create: Effect.fn("OpenCodeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<OpenCodeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      return yield* makeOpenCodeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        ...(providerEventLoggers.native === undefined
          ? {}
          : { nativeEventLogger: providerEventLoggers.native }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: OPENCODE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create OpenCode v2 adapter.",
              cause,
            }),
        ),
      ),
  ),
};

export const makeOpenCodeAdapterV2 = Effect.fn("makeOpenCodeAdapterV2")(function* (
  options: OpenCodeAdapterV2Options,
) {
  const services = yield* makeOpenCodeV1Services(options);
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: OPENCODE_PROVIDER,
    checksVersionAtHandshake: true,
    getCapabilities: Effect.fn("OpencodeAdapter.getCapabilities")(function () {
      return Effect.succeed(OpenCodeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("OpencodeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("OpenCodeAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const { openV1Session } = yield* Effect.tryPromise({
          try: () => import("./session.ts"),
          catch: (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: OPENCODE_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        });
        return yield* openV1Session(services, input);
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isOpenSessionError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: OPENCODE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
          ),
        ),
    ),
  });
});
