import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "./publicConfig";

describe("Prismux cloudless publicConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("keeps third-party cloud auth and relay telemetry disabled by default", () => {
    expect(hasCloudPublicConfig()).toBe(false);
    expect(relayTelemetryEnabled()).toBe(false);
    expect(resolveRelayTracingConfig()).toBeNull();
    expect(resolveCloudPublicConfig().relayTracing).toEqual({
      tracesUrl: null,
      tracesDataset: null,
      tracesToken: null,
    });
  });

  it("ignores legacy VITE_PRISMUX_RELAY_URL env overrides and keeps cloud auth/relay permanently disabled", () => {
    vi.stubEnv("VITE_PRISMUX_RELAY_URL", "https://relay.example.test");
    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);
    expect(relayTelemetryEnabled()).toBe(false);
  });
});
