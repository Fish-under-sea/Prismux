import type { DesktopServerExposureState } from "@prismux/core-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { DEFAULT_TAILSCALE_SERVE_PORT } from "../settings/DesktopSettingsDefaults.ts";

const DESKTOP_LOOPBACK_HOST = "127.0.0.1";

export interface DesktopServerExposureBackendConfig {
  readonly port: number;
  readonly bindHost: string;
  readonly httpBaseUrl: URL;
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
}

export class DesktopServerExposure extends Context.Service<
  DesktopServerExposure,
  {
    readonly getState: Effect.Effect<DesktopServerExposureState>;
    readonly backendConfig: Effect.Effect<DesktopServerExposureBackendConfig>;
    readonly configureFromSettings: (input: {
      readonly port: number;
    }) => Effect.Effect<DesktopServerExposureState>;
  }
>()("@prismux/desktop/backend/DesktopServerExposure") {}

interface RuntimeState {
  readonly port: number;
  readonly bindHost: string;
  readonly httpBaseUrl: URL;
}

const makeLoopbackState = (port: number): RuntimeState => ({
  port,
  bindHost: DESKTOP_LOOPBACK_HOST,
  httpBaseUrl: new URL(`http://${DESKTOP_LOOPBACK_HOST}:${port}`),
});

const toContractState = (): DesktopServerExposureState => ({
  mode: "local-only",
  endpointUrl: null,
  advertisedHost: null,
  tailscaleServeEnabled: false,
  tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
});

const toBackendConfig = (state: RuntimeState): DesktopServerExposureBackendConfig => ({
  port: state.port,
  bindHost: state.bindHost,
  httpBaseUrl: state.httpBaseUrl,
  tailscaleServeEnabled: false,
  tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
});

/**
 * Local desktop backend exposure controller locked strictly to loopback (`127.0.0.1`).
 * LAN network exposure and Tailscale remote pairing have been permanently removed;
 * remote machines are reached strictly outbound via SSH.
 *
 * @public
 */
export const make = Effect.gen(function* () {
  const stateRef = yield* Ref.make(makeLoopbackState(0));

  const getState = Effect.succeed(toContractState());
  const backendConfig = Ref.get(stateRef).pipe(Effect.map(toBackendConfig));

  const configureFromSettings = Effect.fn("desktop.serverExposure.configureFromSettings")(
    function* ({ port }: { readonly port: number }) {
      yield* Effect.annotateCurrentSpan({ port });
      yield* Ref.set(stateRef, makeLoopbackState(port));
      return toContractState();
    },
  );

  return DesktopServerExposure.of({
    getState,
    backendConfig,
    configureFromSettings,
  });
});

export const layer = Layer.effect(DesktopServerExposure, make);
