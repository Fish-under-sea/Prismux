import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as DesktopServerExposure from "./DesktopServerExposure.ts";

describe("DesktopServerExposure (loopback-only)", () => {
  it.effect(
    "locks desktop backend binding strictly to 127.0.0.1 with zero LAN/Tailscale exposure",
    () =>
      Effect.gen(function* () {
        const exposure = yield* DesktopServerExposure.DesktopServerExposure;
        const configured = yield* exposure.configureFromSettings({ port: 4780 });
        assert.deepEqual(configured, {
          mode: "local-only",
          endpointUrl: null,
          advertisedHost: null,
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        });

        const state = yield* exposure.getState;
        assert.deepEqual(state, configured);

        const backend = yield* exposure.backendConfig;
        assert.equal(backend.port, 4780);
        assert.equal(backend.bindHost, "127.0.0.1");
        assert.equal(backend.httpBaseUrl.href, "http://127.0.0.1:4780/");
        assert.equal(backend.tailscaleServeEnabled, false);
        assert.equal(backend.tailscaleServePort, 443);
      }).pipe(Effect.provide(DesktopServerExposure.layer)),
  );
});
