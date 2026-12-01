import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@prismux/core-contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. The T3 MCP server then
 * lists only a core set plus `tool_search` (and `prismux_invoke` in `gateway` mode).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "prismux-tool-exposure";
export const MCP_TOOL_EXPOSURE_ENV = "PRISMUX_MCP_TOOL_EXPOSURE";
export type McpToolExposureMode = "full" | "deferred" | "gateway";

export function parseMcpToolExposureMode(
  raw: string | undefined,
): McpToolExposureMode | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "full" || normalized === "deferred" || normalized === "gateway") {
    return normalized;
  }
  return undefined;
}

/**
 * Resolves the effective MCP tool exposure mode for a non-Claude provider session,
 * allowing `PRISMUX_MCP_TOOL_EXPOSURE=full` (or `deferred`/`gateway`) as an instant override.
 */
export function resolveMcpToolExposureMode(
  defaultMode: McpToolExposureMode,
  env: Readonly<Record<string, string | undefined>> = process.env,
): McpToolExposureMode {
  return parseMcpToolExposureMode(env[MCP_TOOL_EXPOSURE_ENV]) ?? defaultMode;
}

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True when a preview tab is already active on this thread. */
  readonly hasOpenPreview?: boolean;
  /** True when a device session is already open on this thread. */
  readonly hasOpenDeviceSession?: boolean;
  /** True when linked remote environments are configured. */
  readonly hasLinkedEnvironments?: boolean;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
