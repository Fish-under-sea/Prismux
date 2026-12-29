import { brokenRuntimeError } from "../../../provider/providerCompatibility.ts";
import { buildCodexInitializeParams } from "../../../provider/CodexProvider.ts";
import { codexTimeZone } from "../../../provider/codexUsageLimits.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexTurnStartParams } from "./turnParameters.ts";
import { CODEX_PROVIDER, CODEX_CLIENT_CAPABILITIES, providerSession } from "./capabilities.ts";
import { codexStdioMcpServerNames } from "./threadSettings.ts";

// Initialize normally answers in under a second; leave room for a slow first launch.
const CODEX_INITIALIZE_TIMEOUT = "30 seconds";
// Session setup and turn start requests answer promptly; silence this long means a wedged app-server.
const CODEX_APP_SERVER_REQUEST_DEADLINE = "2 minutes";

class CodexAppServerUnresponsiveError extends Schema.TaggedError<CodexAppServerUnresponsiveError>()(
  "CodexAppServerUnresponsiveError",
  { method: Schema.String },
) {
  override get message() {
    return `Codex app-server did not answer ${this.method} within ${CODEX_APP_SERVER_REQUEST_DEADLINE}.`;
  }
}

class CodexAppServerRetiredError extends Schema.TaggedError<CodexAppServerRetiredError>()(
  "CodexAppServerRetiredError",
  {},
) {
  override get message() {
    return "Codex app-server was retired and accepts no new work.";
  }
}

export const makeCodexConnection = Effect.fnUntraced(function* (
  { adapterOptions, clientFactory }: CodexAdapterEnvironment,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const scope = yield* Scope.Scope;
  const resolvedRuntime =
    adapterOptions.resolveRuntime === undefined
      ? undefined
      : yield* adapterOptions.resolveRuntime.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
  const client = yield* clientFactory.open({
    instanceId: adapterOptions.instanceId,
    threadId: input.threadId,
    providerSessionId: input.providerSessionId,
    runtimePolicy: input.runtimePolicy,
    settings: resolvedRuntime?.config ?? adapterOptions.settings,
    environment: resolvedRuntime?.environment ?? adapterOptions.environment,
  });
  const codexZone = codexTimeZone(resolvedRuntime?.environment ?? adapterOptions.environment);
  const additionalContextByThread = yield* Ref.make(
    new Map<string, NonNullable<CodexTurnStartParams["additionalContext"]>>(),
  );
  // Freeze Turn-1 developer-context prompt/preview/device intent per native thread so
  // Turn 2+ never mutates `additionalContext` based on ephemeral prompt keywords (which
  // forces Codex to re-inject developer instructions and drops Prompt Cache to 0%).
  const frozenContextIntentByThread = new Map<
    string,
    {
      readonly prompt: string;
      readonly hasOpenPreview: boolean;
      readonly hasOpenDeviceSession: boolean;
      readonly hasLinkedEnvironments: boolean;
    }
  >();
  const threadsAwaitingContextRestore = yield* Ref.make(new Set<string>());
  // Codex drops client developer messages during compaction but only resends additionalContext
  // when it changes. Restore after turn/completed: items injected mid-turn make the turn sample again.
  const restoreAdditionalContext = Effect.fn("CodexAdapterV2.restoreAdditionalContext")(
    function* (threadId: string) {
      const context = (yield* Ref.get(additionalContextByThread)).get(threadId);
      if (!context) return;
      yield* client.request("thread/inject_items", {
        threadId,
        items: Object.entries(context).map(([key, entry]) =>
          entry.kind === "untrusted"
            ? {
                type: "message",
                role: "user",
                content: [
                  {
                    type: "input_text",
                    text: `<external_${key}>${entry.value}</external_${key}>`,
                  },
                ],
              }
            : {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
              },
        ),
      });
    },
    Effect.timeout("10 seconds"),
    Effect.catch((cause) =>
      Effect.logWarning("Failed to restore Codex additional context after compaction.", {
        cause,
      }),
    ),
  );
  const events = yield* Queue.unbounded<
    ProviderAdapter.ProviderAdapterV2Event,
    ProviderAdapter.ProviderAdapterEventStreamError
  >();
  const initialized = yield* Ref.make(false);
  // After a timeout the session is retiring; waiters must not re-send to the hung app-server.
  const initializeTimeout = yield* Ref.make<
    ProviderAdapter.ProviderAdapterEventStreamError | undefined
  >(undefined);
  // Codex rejects a second initialize on the shared app-server.
  const initializePermit = yield* Semaphore.make(1);
  const ensureInitialized = initializePermit.withPermit(
    Effect.gen(function* () {
      const alreadyInitialized = yield* Ref.get(initialized);
      if (alreadyInitialized) {
        return;
      }
      const timedOut = yield* Ref.get(initializeTimeout);
      if (timedOut !== undefined) return yield* timedOut;

      const userAgent = yield* client
        .request("initialize", {
          clientInfo: buildCodexInitializeParams().clientInfo,
          capabilities: CODEX_CLIENT_CAPABILITIES,
        })
        .pipe(
          Effect.map((response) => response.userAgent),
          Effect.catchTags({
            // Interruption can leave Codex initialized before the local flag is set.
            CodexAppServerRequestError: (error) =>
              error.code === -32600 && error.errorMessage === "Already initialized"
                ? Effect.succeed(null)
                : Effect.fail(error),
          }),
          // A hung app-server never answers, and every thread on this shared
          // session waits behind the permit. Failing the event stream retires
          // the session, so the next turn spawns a fresh app-server.
          Effect.timeoutOrElse({
            duration: CODEX_INITIALIZE_TIMEOUT,
            orElse: () => {
              const error = new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: CODEX_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause: `Codex app-server did not answer initialize within ${CODEX_INITIALIZE_TIMEOUT}.`,
              });
              return Ref.set(initializeTimeout, error).pipe(
                Effect.andThen(Queue.fail(events, error)),
                Effect.andThen(Effect.fail(error)),
              );
            },
          }),
        );
      const version = userAgent && /\/(\S+)/u.exec(userAgent)?.[1];
      const advisory =
        version && adapterOptions.compatibility
          ? yield* adapterOptions.compatibility(version)
          : undefined;
      const refused =
        version &&
        brokenRuntimeError({
          instanceId: adapterOptions.instanceId,
          name: "Codex",
          version,
          advisory,
        });
      if (refused) return yield* refused;
      yield* client.notify("initialized", undefined);
      yield* Ref.set(initialized, true);
    }),
  );
  // A failed open is discarded, so the next turn spawns the updated binary.
  if (adapterOptions.compatibility !== undefined) yield* ensureInitialized;
  // Failing the event stream makes the session manager release this app-server.
  // Queue.fail lets readers take items already buffered before they see the failure.
  // Buffered events drain before the session manager drops this runtime; refuse work meanwhile.
  let retired = false;
  const retireAppServer = (cause: unknown) =>
    Effect.suspend(() => {
      retired = true;
      return Queue.fail(
        events,
        new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: CODEX_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause,
        }),
      );
    });
  const rejectIfRetired = Effect.suspend(() =>
    retired ? Effect.fail(new CodexAppServerRetiredError()) : Effect.void,
  );
  yield* client.awaitTermination.pipe(Effect.catch(retireAppServer), Effect.forkScoped);
  // The outcome of an unanswered request is unknown, so it fails rather than retries.
  const withAppServerDeadline =
    (method: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: CODEX_APP_SERVER_REQUEST_DEADLINE,
          orElse: () => {
            const error = new CodexAppServerUnresponsiveError({ method });
            return retireAppServer(error).pipe(Effect.andThen(Effect.fail(error)));
          },
        }),
      );
  // Read per thread: a workspace's project config can add its own servers.
  const readStdioMcpServers = (cwd: string | null | undefined) =>
    ensureInitialized.pipe(
      Effect.andThen(
        client.request("config/read", {
          ...(cwd == null ? {} : { cwd }),
          includeLayers: false,
        }),
      ),
      Effect.map((response) => codexStdioMcpServerNames(response.config.mcp_servers)),
      Effect.catch(() =>
        Effect.logDebug("Codex config read failed.").pipe(Effect.as<ReadonlyArray<string>>([])),
      ),
      withAppServerDeadline("config/read"),
    );
  const now = yield* DateTime.now;
  const session = providerSession({
    providerSessionId: input.providerSessionId,
    providerInstanceId: adapterOptions.instanceId,
    cwd: input.runtimePolicy.cwd,
    model: input.modelSelection.model,
    now,
  });
  return {
    client,
    frozenContextIntentByThread,
    events,
    input,
    additionalContextByThread,
    resolvedRuntime,
    scope,
    codexZone,
    withAppServerDeadline,
    rejectIfRetired,
    readStdioMcpServers,
    ensureInitialized,
    threadsAwaitingContextRestore,
    restoreAdditionalContext,
    session,
  } as const;
});

export type CodexConnection = Effect.Success<ReturnType<typeof makeCodexConnection>>;
