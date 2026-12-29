import { ClaudeAgentSdkQueryRunner } from "../ClaudeQueryRunner.ts";
import { field, text } from "../../unknownField.ts";
import {
  forkSession as forkClaudeSession,
  type ForkSessionResult,
  getSessionMessages,
  getSubagentMessages,
  query,
  type Query as ClaudeQuery,
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess as ClaudeSpawnedProcess,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AgentScope } from "@prismux/core-shared/AgentScope";
import * as ProviderProcesses from "../../../process/providerProcesses.ts";
import * as SpawnWorker from "../../../process/SpawnWorker.ts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PortScanner from "../../../preview/PortScanner.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ProviderEventLoggers from "@prismux/provider-core/server/ProviderEventLoggers";
import { providerProcessExitGuidance } from "@prismux/provider-core/server/failure";
import {
  makeClaudeAgentSdkProtocolLogger,
  type ClaudeAgentSdkProtocolLogEvent,
  loggedClaudeQueryOptions,
} from "./protocolLog.ts";
import {
  parseClaudeProcessTable,
  makeClaudeDescendantTracker,
  killClaudeDescendant,
  CLAUDE_SCRIPT_EXTENSIONS,
  CLAUDE_STDERR_TAIL_LENGTH,
  spawnClaudeProcessGroup,
  CLAUDE_DESCENDANT_POLL,
  CLAUDE_STDERR_DRAIN_TIMEOUT,
  CLAUDE_CONVERSATION_NOT_FOUND,
} from "./queryProcess.ts";
import {
  queryRunnerError,
  claudeProcessExit,
  isClaudeMcpRegistrationTimeoutError,
} from "./queryErrors.ts";
import {
  runClaudeWorker,
  decodeClaudeHistoryMessages,
  claudeResumeSessionAt,
  claudeConfigDirOf,
  forkClaudeSessionInWorker,
} from "./historyWorker.ts";
import {
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQueryOpenInput,
  ClaudeMcpRegistrationTimeoutError,
  CLAUDE_ROOT_REFUSAL,
  ClaudeCodeRootRefusalError,
  ClaudeConversationNotFoundError,
  ClaudeCodeStartupExitError,
  decodeClaudePermissionRules,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
} from "./queryProtocol.ts";

// The SDK has no control-request deadline; the CLI waits up to 30 s per MCP server.
const CLAUDE_MCP_REGISTRATION_TIMEOUT = "90 seconds";
const CLAUDE_BOOT_TIMEOUT = "5 minutes";

function closeClaudeQuery(queryRuntime: ClaudeQuery) {
  return Effect.try({
    try: () => queryRuntime.close(),
    catch: (cause) => queryRunnerError(cause, "close"),
  });
}

// SDK 0.3.316 types `mcp_call` and `list_permission_rules` but has no Query method for them; its own readMcpResource sends control requests this way.
async function sendClaudeControlRequest(
  queryRuntime: ClaudeQuery,
  request: {
    readonly subtype:
      | "mcp_call"
      | "list_permission_rules"
      | "rename_session"
      | "mcp_authenticate"
      | "mcp_oauth_callback_url";
    readonly [key: string]: unknown;
  },
): Promise<unknown> {
  const send: unknown = Reflect.get(queryRuntime, "request");
  if (typeof send !== "function") {
    throw new Error(`This Claude Agent SDK cannot send ${request.subtype}.`);
  }
  const reply: unknown = await Reflect.apply(send, queryRuntime, [request]);
  return Predicate.isObject(reply) ? reply.response : undefined;
}

const decodeClaudeMcpAuthenticateReply = Schema.decodeUnknownEffect(
  Schema.Struct({
    authUrl: Schema.optional(Schema.String),
    requiresUserAction: Schema.optional(Schema.Boolean),
  }),
);

// Iterate Query itself: the raw generator's return() queues behind a pending CLI read and deadlocks interruption.
export function claudeQueryMessages(queryRuntime: ClaudeQuery): AsyncIterable<SDKMessage, void> {
  return { [Symbol.asyncIterator]: () => queryRuntime };
}

const CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

// query() warns when canUseTool meets bypassPermissions or bare allowedTools. T3 installs
// canUseTool in every mode on purpose (AskUserQuestion, ask rules), so it is per-session noise.
export function withoutClaudeCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options.code === CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING) {
      return;
    }
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

export const makeQueryRunner: Effect.Effect<
  ClaudeAgentSdkQueryRunnerShape,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const agentScope = yield* AgentScope;
  const providerProcesses = yield* ProviderProcesses.ProviderProcesses;
  const platform = yield* HostProcess.Platform;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const hostEnvironment = yield* HostProcess.Environment;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const processRunner = yield* ProcessRunner.make();
  const readProcessTable = processRunner
    .run({ command: "ps", args: ["-A", "-o", "pid=,ppid=,pgid=,lstart="], timeout: "5 seconds" })
    .pipe(
      Effect.map((result) => (result.code === 0 ? parseClaudeProcessTable(result.stdout) : [])),
      Effect.orElseSucceed(() => []),
    );
  // Without an agent scope, a job that left the CLI's group escapes the group kill and is
  // re-parented once the CLI exits. So the CLI's tree is recorded while it runs, and what is
  // still the same process (pid and start time) is stopped after it exits.
  const trackDescendants = (cliPid: number) => {
    const tracker = makeClaudeDescendantTracker(cliPid, readProcessTable);
    const stop = tracker.leftovers.pipe(
      Effect.map((rows) => {
        for (const row of rows) killClaudeDescendant(row);
      }),
    );
    return { refresh: tracker.refresh, stop };
  };

  // The open span below is the tracing boundary for both attempts.
  const openQuery = Effect.fnUntraced(function* (input: ClaudeAgentSdkQueryOpenInput) {
    const protocolLogger = makeClaudeAgentSdkProtocolLogger({
      nativeEventLogger,
      threadId: input.threadId,
      providerSessionId: input.providerSessionId,
    });
    const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
      protocolLogger === undefined ? Effect.void : protocolLogger(event);
    // A failed open shuts down its queue before retrying, so the old CLI cannot take the prompt.
    const promptQueue = yield* Queue.unbounded<SDKUserMessage>();
    const prompt = Stream.fromQueue(promptQueue).pipe(
      Stream.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
      ),
      Stream.toAsyncIterable,
    );
    // Send MCP credentials over stdin to keep them out of SDK argv and inherited command environments.
    const { mcpServers, ...sdkOptions } = input.options;
    // Jobs the agent starts inherit the thread, so port discovery can attribute their servers.
    let resumeSessionAt = sdkOptions.resumeSessionAt;
    if (input.resume && sdkOptions.resume !== undefined) {
      const messages = yield* runClaudeWorker({
        method: "getSessionMessages",
        sessionId: sdkOptions.resume,
        options: sdkOptions.cwd === undefined ? {} : { dir: sdkOptions.cwd },
        environment: sdkOptions.env ?? hostEnvironment,
      }).pipe(
        Effect.flatMap(decodeClaudeHistoryMessages),
        Effect.mapError((cause) => queryRunnerError(cause, "getSessionMessages")),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      );
      const boundary =
        resumeSessionAt === undefined
          ? messages.length
          : messages.findIndex((message) => message.uuid === resumeSessionAt) + 1;
      resumeSessionAt = claudeResumeSessionAt(messages.slice(0, boundary)) ?? resumeSessionAt;
    }
    const queryOptions = {
      ...sdkOptions,
      ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
      env: {
        ...(sdkOptions.env ?? hostEnvironment),
        ...(input.resume
          ? {
              CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
              CLAUDE_CODE_RESUME_REASON: "user_resume",
            }
          : {}),
        [PortScanner.AGENT_THREAD_ENV]: input.threadId,
      },
    };
    // The SDK can prepend a scope wrapper to native binaries; script entries run through node.
    const binaryPath = queryOptions.pathToClaudeCodeExecutable;
    const launch =
      binaryPath === undefined || CLAUDE_SCRIPT_EXTENSIONS.some((ext) => binaryPath.endsWith(ext))
        ? undefined
        : yield* agentScope.wrap({
            command: binaryPath,
            args: [],
            name: "claude",
            threadId: input.threadId,
            env: queryOptions.env,
          });
    const options =
      launch === undefined || launch.args.length === 0
        ? queryOptions
        : {
            ...queryOptions,
            pathToClaudeCodeExecutable: launch.command,
            executableArgs: [...launch.args, ...(queryOptions.executableArgs ?? [])],
          };
    const unit = launch?.unit;
    const stopScope = unit === undefined ? undefined : () => void runFork(agentScope.stop(unit));
    // Only a CLI that fails before its first message explains itself on
    // stderr. The known root refusal becomes a curated failure; any other
    // stderr can hold private text, so it stays out of turn failures.
    let stderrTail = "";
    let stderrClosed: Promise<void> = Promise.resolve();
    let answered = false;
    let conversationMissing = false;
    const appendStderr = (text: string) => {
      if (answered) return;
      stderrTail = (stderrTail + text).slice(-CLAUDE_STDERR_TAIL_LENGTH);
    };
    let refreshDescendants: Effect.Effect<void> = Effect.void;
    const spawnProcess =
      options.spawnClaudeCodeProcess ??
      ((spawnOptions: ClaudeSpawnOptions) => {
        if (platform !== "win32") {
          // Node can report "exit" before it has read the stderr the CLI wrote.
          let stderrDone = () => {};
          stderrClosed = new Promise((resolve) => (stderrDone = resolve));
          const child = spawnClaudeProcessGroup(
            spawnOptions,
            stopScope,
            appendStderr,
            stderrDone,
            providerProcesses.register,
          );
          if (unit === undefined && child.pid !== undefined) {
            const tracker = trackDescendants(child.pid);
            const polling = runFork(
              tracker.refresh.pipe(Effect.repeat(Schedule.spaced(CLAUDE_DESCENDANT_POLL))),
            );
            let stopped = false;
            const stopPolling = () => {
              if (stopped) return;
              stopped = true;
              runFork(Fiber.interrupt(polling).pipe(Effect.andThen(tracker.stop)));
            };
            child.once("exit", stopPolling);
            child.once("error", stopPolling);
            refreshDescendants = tracker.refresh;
          }
          return child;
        }
        const child = SpawnWorker.spawnPiped(spawnOptions.command, spawnOptions.args, {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          signal: spawnOptions.signal,
          windowsHide: true,
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => options.stderr?.(chunk));
        return child;
      });
    let spawnedProcess: ClaudeSpawnedProcess | undefined;
    let processExited = false;
    let processExit: Promise<void> | undefined;
    const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions) => {
      const child = spawnProcess(spawnOptions);
      spawnedProcess = child;
      // A spawn that fails emits only "error".
      const releaseAgent = portDiscovery.trackAgent();
      child.once("exit", releaseAgent);
      child.on("error", releaseAgent);
      processExited = child.exitCode !== null || child.signalCode != null;
      processExit = new Promise<void>((resolve) => {
        if (processExited) {
          resolve();
          return;
        }
        const finish = () => {
          processExited = true;
          resolve();
        };
        child.once("exit", finish);
        child.once("error", finish);
      });
      return child;
    };
    const queryRuntime = yield* Effect.uninterruptibleMask((restore) =>
      Effect.try({
        try: () =>
          withoutClaudeCanUseToolShadowedWarning(() =>
            query({
              prompt,
              options: { ...options, spawnClaudeCodeProcess },
            }),
          ),
        catch: (cause) => queryRunnerError(cause, "query"),
      }).pipe(
        Effect.tap((queryRuntime) =>
          restore(
            Effect.gen(function* () {
              if (mcpServers !== undefined) {
                const timedOut = (phase: ClaudeMcpRegistrationTimeoutError["phase"]) => () =>
                  Effect.logWarning("orchestration-v2.claude-mcp-registration-timeout", {
                    threadId: input.threadId,
                    providerSessionId: input.providerSessionId,
                    phase,
                  }).pipe(
                    Effect.andThen(
                      Effect.fail(
                        queryRunnerError(new ClaudeMcpRegistrationTimeoutError({ phase }), phase),
                      ),
                    ),
                  );
                // The SDK leaves query() boot unbounded, and it takes about a minute on a host
                // with CPUs 12x oversubscribed, so it gets its own, longer deadline.
                yield* Effect.promise(() =>
                  queryRuntime.initializationResult().catch(() => undefined),
                ).pipe(
                  Effect.timeoutOrElse({
                    duration: CLAUDE_BOOT_TIMEOUT,
                    orElse: timedOut("initialize"),
                  }),
                );
                // Errors and mcp_status can echo headers; log only server names.
                const failed = yield* Effect.tryPromise({
                  try: () => queryRuntime.setMcpServers(mcpServers),
                  catch: (cause) => queryRunnerError(cause, "setMcpServers"),
                }).pipe(
                  Effect.map((result) => Object.keys(result.errors)),
                  Effect.orElseSucceed(() => Object.keys(mcpServers)),
                  Effect.timeoutOrElse({
                    duration: CLAUDE_MCP_REGISTRATION_TIMEOUT,
                    orElse: timedOut("setMcpServers"),
                  }),
                );
                if (failed.length > 0) {
                  yield* Effect.logWarning("orchestration-v2.claude-mcp-servers-unavailable", {
                    threadId: input.threadId,
                    servers: failed,
                  });
                }
              }
              yield* logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.open",
                  options: loggedClaudeQueryOptions(input.options),
                },
              });
            }),
          ).pipe(
            Effect.onError(() =>
              Queue.shutdown(promptQueue).pipe(
                // SDK disposal can return before process exit; await the owned child's exit before retrying.
                Effect.andThen(
                  Effect.tryPromise({
                    try: async () => {
                      if (spawnedProcess !== undefined && !processExited) {
                        spawnedProcess.kill("SIGKILL");
                      }
                      await processExit;
                    },
                    catch: (cause) => queryRunnerError(cause, "close"),
                  }).pipe(Effect.timeout("10 seconds")),
                ),
                Effect.ensuring(
                  Effect.tryPromise({
                    try: () => queryRuntime[Symbol.asyncDispose](),
                    catch: (cause) => queryRunnerError(cause, "close"),
                  }).pipe(Effect.orDie),
                ),
                Effect.orDie,
              ),
            ),
          ),
        ),
      ),
    );

    return {
      messages: Stream.fromAsyncIterable(claudeQueryMessages(queryRuntime), (cause) => cause).pipe(
        Stream.catch((cause) =>
          Stream.fromEffect(
            Effect.gen(function* () {
              if (!answered) {
                yield* Effect.promise(() => stderrClosed).pipe(
                  Effect.timeoutOption(CLAUDE_STDERR_DRAIN_TIMEOUT),
                );
              }
              const refusedRoot = !answered && stderrTail.includes(CLAUDE_ROOT_REFUSAL);
              const startupExit = answered ? undefined : claudeProcessExit(cause);
              if (startupExit !== undefined) {
                // The turn failure omits this output, so the log is the only place it is kept.
                yield* Effect.logWarning("orchestration-v2.claude-startup-exit", {
                  threadId: input.threadId,
                  status: startupExit.status,
                  stderr: stderrTail,
                });
              }
              return yield* queryRunnerError(
                refusedRoot
                  ? new ClaudeCodeRootRefusalError({ cause })
                  : conversationMissing ||
                      (!answered && stderrTail.includes(CLAUDE_CONVERSATION_NOT_FOUND))
                    ? new ClaudeConversationNotFoundError({ cause })
                    : startupExit !== undefined
                      ? new ClaudeCodeStartupExitError({
                          status: startupExit.status,
                          guidance: providerProcessExitGuidance(stderrTail),
                          cause,
                        })
                      : cause,
                "fromAsyncIterable",
              );
            }),
          ),
        ),
        Stream.tap((message) =>
          Effect.sync(() => {
            answered = true;
            if (
              message.type === "result" &&
              message.subtype !== "success" &&
              message.errors.some((error) => error.startsWith(CLAUDE_CONVERSATION_NOT_FOUND))
            ) {
              conversationMissing = true;
            }
          }),
        ),
        Stream.tap((message) =>
          logProtocolEvent({
            direction: "incoming",
            stage: "decoded",
            payload: message,
          }),
        ),
      ),
      offer: (message, onQueued) =>
        Effect.uninterruptibleMask((restore) =>
          restore(Queue.offer(promptQueue, message)).pipe(
            Effect.tap(() => Effect.sync(() => onQueued?.())),
          ),
        ).pipe(
          Effect.asVoid,
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "prompt.offer",
                message,
              },
            }),
          ),
        ),
      setModel: (model) =>
        Effect.tryPromise({
          try: () => queryRuntime.setModel(model),
          catch: (cause) => queryRunnerError(cause, "setModel"),
        }).pipe(
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.set_model",
                model,
              },
            }),
          ),
        ),
      applyFlagSettings: (settings) =>
        Effect.tryPromise({
          try: () => queryRuntime.applyFlagSettings(settings),
          catch: (cause) => queryRunnerError(cause, "applyFlagSettings"),
        }).pipe(
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.apply_flag_settings",
                settings,
              },
            }),
          ),
        ),
      setPermissionMode: (mode) =>
        Effect.tryPromise({
          try: () => queryRuntime.setPermissionMode(mode),
          catch: (cause) => queryRunnerError(cause, "setPermissionMode"),
        }).pipe(
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.set_permission_mode",
                mode,
              },
            }),
          ),
        ),
      renameSession: (title) =>
        Effect.tryPromise({
          try: () =>
            sendClaudeControlRequest(queryRuntime, {
              subtype: "rename_session",
              title,
              source: "host",
            }),
          catch: (cause) => queryRunnerError(cause, "renameSession"),
        }).pipe(
          Effect.asVoid,
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.rename_session",
                title,
              },
            }),
          ),
        ),
      stopTask: (taskId) =>
        Effect.tryPromise({
          try: () => queryRuntime.stopTask(taskId),
          catch: (cause) => queryRunnerError(cause, "stopTask"),
        }).pipe(
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: { type: "query.stop_task", taskId },
            }),
          ),
        ),
      backgroundTasks: (toolUseId) =>
        Effect.tryPromise({
          try: () => queryRuntime.backgroundTasks(toolUseId),
          catch: (cause) => queryRunnerError(cause, "backgroundTasks"),
        }).pipe(
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: { type: "query.background_tasks", toolUseId },
            }),
          ),
        ),
      mcpServerStatus: Effect.tryPromise({
        try: () => queryRuntime.mcpServerStatus(),
        catch: (cause) => queryRunnerError(cause, "mcpServerStatus"),
      }),
      readMcpResource: ({ server, uri }) =>
        Effect.tryPromise({
          try: () => queryRuntime.readMcpResource(server, uri),
          catch: (cause) => queryRunnerError(cause, "readMcpResource"),
        }),
      mcpAuthenticate: (server) =>
        Effect.tryPromise({
          try: () =>
            sendClaudeControlRequest(queryRuntime, {
              subtype: "mcp_authenticate",
              serverName: server,
            }),
          catch: (cause) => queryRunnerError(cause, "mcpAuthenticate"),
        }).pipe(
          Effect.flatMap(decodeClaudeMcpAuthenticateReply),
          Effect.map((reply) =>
            reply.requiresUserAction === true && reply.authUrl !== undefined ? reply.authUrl : null,
          ),
          Effect.mapError((cause) => queryRunnerError(cause, "mcpAuthenticate")),
        ),
      mcpSubmitOAuthCallbackUrl: ({ server, callbackUrl }) =>
        Effect.tryPromise({
          try: () =>
            sendClaudeControlRequest(queryRuntime, {
              subtype: "mcp_oauth_callback_url",
              serverName: server,
              callbackUrl,
            }),
          catch: (cause) => queryRunnerError(cause, "mcpSubmitOAuthCallbackUrl"),
        }).pipe(Effect.asVoid),
      reconnectMcpServer: (server) =>
        Effect.tryPromise({
          try: () => queryRuntime.reconnectMcpServer(server),
          catch: (cause) => queryRunnerError(cause, "reconnectMcpServer"),
        }),
      callMcpTool: (call) =>
        Effect.tryPromise({
          try: () =>
            sendClaudeControlRequest(queryRuntime, {
              subtype: "mcp_call",
              tool: call.tool,
              arguments: call.arguments,
              result_not_for_model: true,
            }),
          catch: (cause) => queryRunnerError(cause, "callMcpTool"),
        }),
      listPermissionRules: Effect.tryPromise({
        try: () => sendClaudeControlRequest(queryRuntime, { subtype: "list_permission_rules" }),
        catch: (cause) => queryRunnerError(cause, "listPermissionRules"),
      }).pipe(
        Effect.flatMap(decodeClaudePermissionRules),
        // A settings file Claude couldn't parse was skipped, so its rules are missing from the list.
        Effect.filterOrFail(
          ({ state }) => (state.errors ?? []).length === 0,
          ({ state }) => new Error(`Claude skipped ${state.errors?.length} settings file(s)`),
        ),
        Effect.map(({ state }) => state.rules),
        Effect.mapError((cause) => queryRunnerError(cause, "listPermissionRules")),
      ),
      interrupt: Effect.tryPromise({
        try: () => queryRuntime.interrupt(),
        catch: (cause) => queryRunnerError(cause, "interrupt"),
      }).pipe(
        Effect.tap(() =>
          logProtocolEvent({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              type: "query.interrupt",
            },
          }),
        ),
      ),
      // A job started since the last poll is recorded before the CLI is told to exit.
      close: Effect.suspend(() => (processExited ? Effect.void : refreshDescendants)).pipe(
        Effect.andThen(Queue.shutdown(promptQueue)),
        Effect.andThen(closeClaudeQuery(queryRuntime)),
        Effect.tap(() =>
          logProtocolEvent({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              type: "query.close",
            },
          }),
        ),
      ),
    } satisfies ClaudeAgentSdkQuerySession;
  });

  return ClaudeAgentSdkQueryRunner.of({
    allocateSessionId: random.uuidV4(),
    open: Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (
      input: ClaudeAgentSdkQueryOpenInput,
    ) {
      // A fresh ID may already have a transcript, so a fresh session retries under a new ID;
      // the adapter adopts it from the init message, as it does after /clear.
      return yield* openQuery(input).pipe(
        Effect.catchIf(
          (error) => isClaudeMcpRegistrationTimeoutError(error.cause),
          Effect.fnUntraced(function* () {
            const { resume, ...options } = input.options;
            if (resume !== undefined) return yield* openQuery(input);
            const sessionId = yield* random.uuidV4();
            return yield* openQuery({ ...input, options: { ...options, sessionId } });
          }),
        ),
      );
    }),
    forkSession: Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")(function* (
      input: ClaudeAgentSdkSessionForkInput,
    ) {
      const protocolLogger = makeClaudeAgentSdkProtocolLogger({
        nativeEventLogger,
        threadId: input.threadId,
        providerSessionId: input.providerSessionId,
      });
      const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
        protocolLogger === undefined ? Effect.void : protocolLogger(event);
      yield* logProtocolEvent({
        direction: "outgoing",
        stage: "decoded",
        payload: {
          type: "session.fork",
          sessionId: input.sessionId,
          options: input.options,
        },
      });
      const hostEnvironment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const usesHostConfig =
        claudeConfigDirOf(path, input.environment, homeDirectory) ===
        claudeConfigDirOf(path, hostEnvironment, homeDirectory);
      const fork: Effect.Effect<ForkSessionResult & { readonly headMessageId?: string }, unknown> =
        usesHostConfig
          ? Effect.tryPromise({
              try: () => forkClaudeSession(input.sessionId, input.options),
              catch: (cause) => queryRunnerError(cause, "forkSession"),
            })
          : forkClaudeSessionInWorker(input).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Path.Path, path),
            );
      const result = yield* fork.pipe(
        Effect.mapError((cause) => queryRunnerError(cause, "forkSession")),
      );
      yield* logProtocolEvent({
        direction: "incoming",
        stage: "decoded",
        payload: {
          type: "session.forked",
          sessionId: result.sessionId,
        },
      });
      // The SDK remaps copied UUIDs. Capture the inherited head before the
      // fork's first run appends messages.
      const headMessageId = usesHostConfig
        ? yield* Effect.tryPromise({
            try: () =>
              getSessionMessages(
                result.sessionId,
                input.options.dir === undefined ? {} : { dir: input.options.dir },
              ),
            catch: (cause) => queryRunnerError(cause, "getSessionMessages"),
          }).pipe(
            Effect.map((messages) => messages.at(-1)?.uuid),
            Effect.orElseSucceed(() => undefined),
          )
        : result.headMessageId;
      return headMessageId === undefined ? result : { ...result, headMessageId };
    }),
    subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
      function* (input: ClaudeAgentSdkSubagentLookupInput) {
        const protocolLogger = makeClaudeAgentSdkProtocolLogger({
          nativeEventLogger,
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        });
        const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
          protocolLogger === undefined ? Effect.void : protocolLogger(event);
        yield* logProtocolEvent({
          direction: "outgoing",
          stage: "decoded",
          payload: {
            type: "subagent.lookup",
            sessionId: input.sessionId,
            agentId: input.agentId,
          },
        });
        const messages = yield* Effect.tryPromise({
          try: () =>
            getSubagentMessages(input.sessionId, input.agentId, {
              ...(input.dir === null ? {} : { dir: input.dir }),
              limit: 1,
            }),
          catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
        });
        const toolUseId = messages[0]?.parent_tool_use_id ?? null;
        yield* logProtocolEvent({
          direction: "incoming",
          stage: "decoded",
          payload: { type: "subagent.found", toolUseId },
        });
        return toolUseId;
      },
    ),
    subagentModel: Effect.fn("ClaudeAgentSdkQueryRunner.subagentModel")(function* (
      input: ClaudeAgentSdkSubagentLookupInput,
    ) {
      const messages = yield* Effect.tryPromise({
        try: () =>
          getSubagentMessages(
            input.sessionId,
            input.agentId,
            input.dir === null ? {} : { dir: input.dir },
          ),
        catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
      });
      return (
        messages
          .toReversed()
          .flatMap((message) =>
            message.type === "assistant" ? [text(field(message.message, "model"))] : [],
          )
          .find((model) => model !== undefined) ?? null
      );
    }),
    assertComplete: Effect.void,
  });
});

export const layerQueryRunner = Layer.effect(ClaudeAgentSdkQueryRunner, makeQueryRunner);
