import { pipe } from "effect/Function";
import { CodexAppServerClientFactory } from "../CodexClientFactory.ts";
import { codexAppServerEnvironment } from "../../../provider/CodexProvider.ts";
import { ThreadId, type OrchestrationV2ProviderSession } from "@prismux/core-contracts";
import { AgentScope } from "@prismux/core-shared/AgentScope";
import { resolveSpawnCommand } from "@prismux/core-shared/shell";
import * as CodexClient from "@prismux/effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as PortScanner from "../../../preview/PortScanner.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../../provider/EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "@prismux/provider-core/server/ProviderEventLoggers";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "../../../provider/codexLaunchArgs.ts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAppServerClientFactoryShape } from "./adapterOptions.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";

// Without a deadline the spawner waits indefinitely for a process that ignores SIGTERM.
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds";

export const makeCodexAppServerSpawnCommand = Effect.fn(
  "CodexAdapterV2.makeCodexAppServerSpawnCommand",
)(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly threadId?: string | undefined;
}) {
  const launch = yield* (yield* AgentScope).wrap({
    command: input.command,
    args: input.args,
    name: "codex",
    threadId: input.threadId,
    env: input.env,
    shared: true,
  });
  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, {
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
    bypassNpmShim: true,
  });
  return ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
    shell: spawnCommand.shell,
    forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
  });
});

function readCodexProtocolPath(value: unknown, ...path: ReadonlyArray<string>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

/** Codex sets this on every command it starts, to that command's item id. */
export const CODEX_COMMAND_ITEM_ENV = "CODEX_TOOL_CALL_ID";
const CODEX_THREAD_ENV_CONFIG_KEY = `shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`;

/**
 * One app-server serves every Codex thread on an instance, so each frame is routed to the
 * T3 thread it belongs to. Frames tied to no thread, such as `initialize`, go to the global log.
 */
function makeCodexProtocolThreadRouter() {
  const threadIdsByNativeId = new Map<string, ThreadId>();
  const threadIdsByRequest = new Map<string, ThreadId>();
  return (direction: "incoming" | "outgoing", frame: unknown): ThreadId | null => {
    const id = readCodexProtocolPath(frame, "id");
    const method = readCodexProtocolPath(frame, "method");
    const isRequest = typeof method === "string";
    const requestKey =
      typeof id === "string" || typeof id === "number"
        ? `${isRequest === (direction === "outgoing") ? "client" : "server"}:${id}`
        : undefined;
    if (!isRequest) {
      if (requestKey === undefined) return null;
      const threadId = threadIdsByRequest.get(requestKey);
      threadIdsByRequest.delete(requestKey);
      const nativeThreadId = readCodexProtocolPath(frame, "result", "thread", "id");
      if (threadId !== undefined && typeof nativeThreadId === "string") {
        threadIdsByNativeId.set(nativeThreadId, threadId);
      }
      return threadId ?? null;
    }

    const params = readCodexProtocolPath(frame, "params");
    const configuredThreadId = readCodexProtocolPath(params, "config", CODEX_THREAD_ENV_CONFIG_KEY);
    const nativeThreadId =
      readCodexProtocolPath(params, "threadId") ?? readCodexProtocolPath(params, "thread", "id");
    let threadId =
      typeof configuredThreadId === "string"
        ? ThreadId.make(configuredThreadId)
        : typeof nativeThreadId === "string"
          ? threadIdsByNativeId.get(nativeThreadId)
          : undefined;
    if (threadId === undefined && typeof nativeThreadId === "string") {
      const parentNativeThreadId = readCodexProtocolPath(
        params,
        "thread",
        "source",
        "subAgent",
        "thread_spawn",
        "parent_thread_id",
      );
      threadId =
        typeof parentNativeThreadId === "string"
          ? threadIdsByNativeId.get(parentNativeThreadId)
          : undefined;
      if (threadId !== undefined) threadIdsByNativeId.set(nativeThreadId, threadId);
    }
    if (threadId !== undefined && requestKey !== undefined) {
      threadIdsByRequest.set(requestKey, threadId);
    }
    return threadId ?? null;
  };
}

export function makeCodexAppServerProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): CodexClient.CodexAppServerClientOptions["logger"] | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  const routeThread = makeCodexProtocolThreadRouter();
  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    const threadId = event.stage === "decoded" ? routeThread(event.direction, event.payload) : null;
    return nativeEventLogger
      .write(
        {
          provider: CODEX_PROVIDER,
          protocol: "codex.app-server",
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: redactCodexProtocolValue(boundProviderEventForLogging(event)),
        },
        threadId,
      )
      .pipe(Effect.ignore);
  };
}

function redactCodexProtocolValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactCodexProtocolValue);
  }
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") {
      return value;
    }
    if (/^Bearer\s+/i.test(value)) {
      return "[REDACTED]";
    }
    const trimmed = value.trim();
    if (
      !(
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      )
    ) {
      return value;
    }
    try {
      return pipe(
        JSON.parse(trimmed) as unknown,
        boundProviderEventForLogging,
        redactCodexProtocolValue,
        JSON.stringify,
      );
    } catch {
      return value;
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [
      key,
      isSensitiveCodexProtocolKey(key) ? "[REDACTED]" : redactCodexProtocolValue(nested),
    ]),
  );
}

function isSensitiveCodexProtocolKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return (
    normalized.endsWith("authorization") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("token") ||
    normalized.endsWith("password") ||
    normalized.endsWith("secret")
  );
}

export const makeAppServerClientFactory: Effect.Effect<
  CodexAppServerClientFactoryShape,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const agentScope = yield* AgentScope;
  const portDiscovery = yield* PortScanner.PortDiscovery;

  return CodexAppServerClientFactory.of({
    open: Effect.fn("CodexAdapterV2.open")(function* (input) {
      const scope = yield* Scope.Scope;
      const environment = {
        ...codexAppServerEnvironment(input.environment),
        ...(input.settings.homePath ? { CODEX_HOME: input.settings.homePath } : {}),
      };
      const command = yield* makeCodexAppServerSpawnCommand({
        command: input.settings.binaryPath || "codex",
        args: codexAppServerArgs(
          resolveCodexLaunchArgs(input.settings.launchArgs, input.environment),
        ),
        env: environment,
        threadId: input.threadId,
      }).pipe(Effect.provideService(AgentScope, agentScope));
      const handle = yield* spawner.spawn(command).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: CODEX_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      // Its shells carry each thread's PRISMUX_THREAD_ID, so port discovery reads listeners' threads.
      yield* Effect.acquireRelease(Effect.sync(portDiscovery.trackAgent), (release) =>
        Effect.sync(release),
      );
      const protocolLogger = makeCodexAppServerProtocolLogger({
        nativeEventLogger,
        providerSessionId: input.providerSessionId,
      });
      const clientOptions: CodexClient.CodexAppServerClientOptions =
        protocolLogger === undefined
          ? {}
          : {
              logIncoming: true,
              logOutgoing: true,
              logger: protocolLogger,
            };
      const context = yield* Layer.build(CodexClient.layerChildProcess(handle, clientOptions));
      return yield* Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context));
    }),
  });
});

export const layerAppServerClientFactory = Layer.effect(
  CodexAppServerClientFactory,
  makeAppServerClientFactory,
);
