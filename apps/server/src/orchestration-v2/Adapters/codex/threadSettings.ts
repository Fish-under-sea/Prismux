import type { ThreadId } from "@prismux/core-contracts";
import type * as Schema from "effect/Schema";
import * as PortScanner from "../../../preview/PortScanner.ts";
import * as McpProviderSession from "@prismux/provider-core/server/mcpSession";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";

/** MCP startup grace in milliseconds; the 1 s default excludes cold npx/uvx servers from the first model request. */
export const CODEX_THREAD_CONFIG = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
  // Tool calls stop waiting on the detailed reasoning summary. Codex applies it only to its
  // built-in OpenAI provider and sends each summary section whole, not as token deltas.
  "features.concurrent_reasoning_summaries": true,
} as const;

// request_secret can wait an hour; keep Codex's MCP timeout above that.
const CODEX_PRISMUX_MCP_TOOL_TIMEOUT_SEC = 65 * 60;
// Holds T3 tools Codex must call directly, never from Code Mode. Calls arrive as
// `prismux-direct.<tool>`; prismuxMcpToolPresentation.ts must keep resolving that form.
const CODEX_PRISMUX_DIRECT_MCP_SERVER = "prismux-direct";
const CODEX_DIRECT_ONLY_PRISMUX_TOOLS = ["prismux_thread_wait", "delegate_task"];

/** Names of the stdio MCP servers in a `config/read` config, the ones Codex starts per thread. */
export function codexStdioMcpServerNames(mcpServers: unknown): ReadonlyArray<string> {
  if (mcpServers === null || typeof mcpServers !== "object") return [];
  return Object.entries(mcpServers)
    .filter(
      ([name, server]) =>
        // Codex splits config override keys on every dot.
        !name.includes(".") &&
        server !== null &&
        typeof server === "object" &&
        typeof Reflect.get(server, "command") === "string",
    )
    .map(([name]) => name);
}

export function codexThreadRuntimeParams(input: {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly stdioMcpServers?: ReadonlyArray<string>;
  readonly modelSelection?: { readonly model: string };
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): {
  readonly cwd?: string;
  readonly model?: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
} {
  const { mcpSession } = input;
  const coreServer =
    mcpSession === undefined
      ? undefined
      : {
          url: mcpSession.endpoint,
          tool_timeout_sec: CODEX_PRISMUX_MCP_TOOL_TIMEOUT_SEC,
          http_headers: {
            Authorization: mcpSession.authorizationHeader,
            [McpProviderSession.MCP_TOOL_EXPOSURE_HEADER]:
              McpProviderSession.resolveMcpToolExposureMode("gateway"),
          },
        };
  return {
    ...(input.runtimePolicy?.cwd == null ? {} : { cwd: input.runtimePolicy.cwd }),
    ...(input.modelSelection === undefined ? {} : { model: input.modelSelection.model }),
    config: {
      ...CODEX_THREAD_CONFIG,
      // One app-server serves many threads, so the id goes in per-thread shell config, not its env.
      ...(input.threadId === null
        ? {}
        : {
            [`shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`]: input.threadId,
            // Codex starts the user's stdio MCP servers per thread, outside the shell policy.
            ...Object.fromEntries(
              (input.stdioMcpServers ?? []).map((name) => [
                `mcp_servers.${name}.env.${PortScanner.AGENT_THREAD_ENV}`,
                input.threadId,
              ]),
            ),
          }),
      ...(coreServer === undefined
        ? {}
        : {
            // Override only T3's servers so launch-argument MCP servers survive.
            "mcp_servers.prismux": {
              ...coreServer,
              disabled_tools: CODEX_DIRECT_ONLY_PRISMUX_TOOLS,
            },
            // Code Mode runs a blocking wait or delegate wait as a nested call, and the model
            // keeps polling it. A second, direct-only registration makes it a plain tool call.
            [`mcp_servers.${CODEX_PRISMUX_DIRECT_MCP_SERVER}`]: {
              ...coreServer,
              enabled_tools: CODEX_DIRECT_ONLY_PRISMUX_TOOLS,
              omit_tools_from: ["code_mode", "deferred"],
            },
          }),
    },
  };
}
