export interface CloudPublicConfig {
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

/**
 * Prismux runs strictly locally on loopback (127.0.0.1) with SSH for remote computers,
 * zero third-party hosted cloud account, cloud relay, QR pairing, or telemetry dependencies.
 */
export function resolveCloudPublicConfig(): CloudPublicConfig {
  return {
    relayUrl: null,
    relayTracing: {
      tracesUrl: null,
      tracesDataset: null,
      tracesToken: null,
    },
  };
}

/** Prismux hard-disables relay telemetry export in both browser and desktop builds. */
export function relayTelemetryEnabled(): boolean {
  return false;
}

export function resolveRelayTracingConfig(): null {
  return null;
}

/** Third-party hosted cloud auth is permanently disabled in Prismux. */
export function hasCloudPublicConfig(): boolean {
  return false;
}
