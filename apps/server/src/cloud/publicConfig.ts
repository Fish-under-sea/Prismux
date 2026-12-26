/**
 * Prismux operates strictly local-first on loopback (127.0.0.1) with SSH for remote computers.
 * Third-party hosted cloud relay, Clerk OAuth, QR remote pairing, and OTLP relay tracing are permanently disabled.
 */

export function resolveRelayClientTracingConfig(): null {
  return null;
}

export const hasCloudPublicConfig = false as const;
