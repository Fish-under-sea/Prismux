import * as HostProcess from "@prismux/core-shared/HostProcess";
import { type SelfInvocation, selfInvocationArgs } from "@prismux/core-shared/nodeRuntime";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as McpProviderSession from "@prismux/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export interface AcpMcpContext {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly endpoint?: string;
  readonly authorization?: string;
}

// A GUI-subsystem executable (packaged Windows desktop) does not hold the console, so PowerShell
// neither waits for it nor captures its output or exit code; cmd.exe running a batch file does.
// cmd.exe decodes batch files with the console code page, so paths come from the (UTF-16) environment.
const ACP_MCP_CALL_LAUNCHER = [
  "@echo off",
  "setlocal EnableExtensions DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  "if not defined PRISMUX_ACP_MCP_ENTRYPOINT goto packaged",
  '"%PRISMUX_ACP_MCP_NODE%" "%PRISMUX_ACP_MCP_ENTRYPOINT%" acp-mcp-call %*',
  "exit /b %errorlevel%",
  ":packaged",
  '"%PRISMUX_ACP_MCP_NODE%" acp-mcp-call %*',
  "",
].join("\r\n");

export const writeAcpMcpCallLauncher = Effect.fn("AcpAdapterV2.writeAcpMcpCallLauncher")(function* (
  stateDir: string,
) {
  if (!(yield* HostProcess.isWindows)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = `${stateDir}\\acp`;
  const launcherPath = `${dir}\\acp-mcp-call.cmd`;
  return yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(launcherPath, ACP_MCP_CALL_LAUNCHER)),
    Effect.as(launcherPath),
    Effect.catch((error) =>
      Effect.logWarning("Could not write the ACP terminal tool launcher.", error).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});

export function acpMcpContext(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
  self: SelfInvocation,
  mcpOverHttp: boolean | undefined,
  deferMcpTools: boolean | McpProviderSession.McpToolExposureMode | undefined,
  callLauncher: string | undefined,
): AcpMcpContext {
  if (session === undefined) {
    return { servers: [], acpServers: [], httpServers: [] };
  }
  const defaultExposure: McpProviderSession.McpToolExposureMode =
    deferMcpTools === true
      ? "gateway"
      : deferMcpTools === "deferred" || deferMcpTools === "gateway" || deferMcpTools === "full"
        ? deferMcpTools
        : "full";
  const effectiveExposure = McpProviderSession.resolveMcpToolExposureMode(defaultExposure);
  const exposeHeader =
    effectiveExposure === "deferred" || effectiveExposure === "gateway"
      ? effectiveExposure
      : undefined;
  // codex-acp 1.2.0 and pi-acp drop injected HTTP servers, so HTTP is opt-in per flavor.
  return {
    servers: [
      {
        name: "prismux",
        command: self.command,
        args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "PRISMUX_ACP_MCP_ENDPOINT", value: session.endpoint },
          { name: "PRISMUX_ACP_MCP_AUTHORIZATION", value: session.authorizationHeader },
          ...(exposeHeader === undefined
            ? []
            : [{ name: "PRISMUX_ACP_MCP_TOOL_EXPOSURE", value: exposeHeader }]),
        ],
      },
    ],
    acpServers: [{ type: "acp", name: "prismux", serverId: "prismux" }],
    httpServers:
      mcpOverHttp !== false
        ? [
            {
              type: "http",
              name: "prismux",
              url: session.endpoint,
              headers: [
                { name: "Authorization", value: session.authorizationHeader },
                ...(exposeHeader === undefined
                  ? []
                  : [{ name: McpProviderSession.MCP_TOOL_EXPOSURE_HEADER, value: exposeHeader }]),
              ],
            },
          ]
        : [],
    endpoint: session.endpoint,
    authorization: session.authorizationHeader,
    processEnvironment: {
      // The thread id every process the agent starts inherits, so a tool run
      // from its shell can find its T3 thread. Claude and Codex sessions set
      // the same variable (PortScanner.AGENT_THREAD_ENV; a string literal here
      // because this package cannot reach apps/server).
      PRISMUX_THREAD_ID: session.threadId,
      PRISMUX_ACP_MCP_ENDPOINT: session.endpoint,
      PRISMUX_ACP_MCP_AUTHORIZATION: session.authorizationHeader,
      PRISMUX_ACP_MCP_NODE: self.command,
      ...(self.entrypoint === undefined ? {} : { PRISMUX_ACP_MCP_ENTRYPOINT: self.entrypoint }),
      ...(callLauncher === undefined ? {} : { PRISMUX_ACP_MCP_CALL: callLauncher }),
    },
  };
}

export function acpMcpActivation(context: AcpMcpContext) {
  return {
    mcpServers: context.servers,
    acpMcpServers: context.acpServers,
    httpMcpServers: context.httpServers,
  };
}
