import {
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProviderSetupError,
  settingsSecretLiteral,
} from "@prismux/core-contracts";
import { SessionCommandPrefixAllowlist } from "@prismux/core-shared/commandPrefixAllowlist";
import { brokenVersionDetail } from "@prismux/provider-core/server/compatibility";
import { prismuxOrchestrationSystemPrompt } from "@prismux/provider-core/server/orchestrationInstructions";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { OPENCODE_PROVIDER } from "../protocol.ts";
import { makeOpenCodeProtocolLogger } from "./logging.ts";
import { sdkResponseForRawLog, isOpenCodeNotFound } from "./sdk.ts";
import { OpenCodeProviderCapabilitiesV2, type OpenCodeV1Services } from "./services.ts";
import type {
  TerminalTurnStatus,
  ActiveOpenCodeTurn,
  OpenCodeSubagentContext,
  OpenCodeThreadState,
  PendingOpenCodeRequest,
} from "./state.ts";

export const makeOpenCodeV1Transport = Effect.fnUntraced(function* (
  services: OpenCodeV1Services,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const scope = yield* Effect.scope;
  const cwd = input.runtimePolicy.cwd ?? services.host.paths.cwd;
  const connection = yield* services.runtime.connectToOpenCodeServer({
    binaryPath: services.options.settings.binaryPath,
    directory: cwd,
    serverUrl: services.options.settings.serverUrl,
    ...(settingsSecretLiteral(services.options.settings.serverPassword)
      ? { serverPassword: settingsSecretLiteral(services.options.settings.serverPassword) }
      : {}),
    environment: services.options.environment,
  });
  const broken = brokenVersionDetail({
    name: "OpenCode",
    version: connection.version,
    advisory: yield* services.host.compatibility(OPENCODE_PROVIDER, connection.version),
  });
  if (broken !== undefined) {
    return yield* new ProviderSetupError({
      instanceId: services.options.instanceId,
      operation: "runtime",
      detail: broken,
    });
  }
  const client = services.runtime.createOpenCodeSdkClient({
    baseUrl: connection.url,
    directory: cwd,
    ...(connection.serverPassword !== undefined
      ? { serverPassword: connection.serverPassword }
      : {}),
  });

  const mcpSession = yield* services.mcpSessions.read(input.threadId);
  const hasPrismuxMcp = mcpSession !== undefined && !connection.external;
  const orchestrationSystemPrompt = prismuxOrchestrationSystemPrompt(
    hasPrismuxMcp,
    mcpSession?.capabilities?.has("device") === true,
  );
  if (hasPrismuxMcp) {
    yield* OpenCodeRuntime.runOpenCodeSdk("mcp.add", () =>
      client.mcp.add({
        name: "prismux",
        config: {
          type: "remote",
          url: mcpSession.endpoint,
          headers: {
            Authorization: mcpSession.authorizationHeader,
            "prismux-tool-exposure": "gateway",
          },
          oauth: false,
        },
      }),
    );
  }

  const now = yield* DateTime.now;
  let sessionEntity: OrchestrationV2ProviderSession = {
    id: input.providerSessionId,
    driver: OPENCODE_PROVIDER,
    providerInstanceId: services.options.instanceId,
    status: "ready",
    cwd,
    model: input.modelSelection.model,
    capabilities: OpenCodeProviderCapabilitiesV2,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
  let nativeStreamFailure: OrchestrationV2ProviderFailure | null = null;
  const threads = new Map<string, OpenCodeThreadState>();
  const sessionCommandPrefixes = new SessionCommandPrefixAllowlist();
  const variantCache: OpenCodeRuntime.OpenCodeVariantCache = new Map();
  const commandReceipts = new Map<string, Deferred.Deferred<void>>();
  const commandControllers = new Map<string, Set<AbortController>>();
  const pendingRequests = new Map<string, PendingOpenCodeRequest>();
  const pendingRequestsByNativeId = new Map<string, PendingOpenCodeRequest>();
  const subagentsByNativeItemId = new Map<string, OpenCodeSubagentContext>();
  const subagentsByChildSessionId = new Map<string, OpenCodeSubagentContext>();
  const relatedSessionOwners = new Map<string, OpenCodeThreadState>();
  // Busy children outlive parent settlement; keep their server open.
  const busySessionIds = new Set<string>();
  // A background task returns before its new child session reports busy.
  const unstartedSessionIds = new Set<string>();
  // A child can error before any turn of it is projected; its next idle settles the launch.
  const sessionErrorOutcomes = new Map<string, TerminalTurnStatus>();
  // Remember settled requests across routing retries to prevent resurrection; only recent IDs matter.
  const settledNativeRequestIds = new Set<string>();
  const pendingChildRequestRoutes = new Set<string>();
  const rememberSettledRequest = (nativeRequestId: string) => {
    if (settledNativeRequestIds.size >= 2_048) settledNativeRequestIds.clear();
    settledNativeRequestIds.add(nativeRequestId);
  };
  // @effect-diagnostics-next-line abortControllerInEffect:off - Session closure aborts this stream independently of the creation fiber.
  const abortController = new AbortController();
  let closing = false;
  let hasConnected = false;
  // Orders native events with turn installation, so a held wake replays before later events.
  const eventPermit = Semaphore.makeUnsafe(1);

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Queue.offer(events, event).pipe(Effect.asVoid);

  const logProtocolEvent = makeOpenCodeProtocolLogger({
    nativeEventLogger: services.options.nativeEventLogger,
    idAllocator: services.idAllocator,
    providerInstanceId: services.options.instanceId,
    providerSessionId: input.providerSessionId,
    threadId: input.threadId,
  });

  const sdkCall = <A>(
    method: string,
    payload: unknown,
    call: (signal: AbortSignal) => Promise<A>,
  ): Effect.Effect<A, OpenCodeRuntime.OpenCodeRuntimeError> =>
    logProtocolEvent({
      direction: "outgoing",
      messageKind: "request",
      method,
      payload,
    }).pipe(
      Effect.andThen(OpenCodeRuntime.runOpenCodeSdk(method, call)),
      Effect.tap((response) =>
        logProtocolEvent({
          direction: "incoming",
          messageKind: "response",
          method,
          payload: sdkResponseForRawLog(response),
        }),
      ),
    );

  const abortDescendants = Effect.fn("OpencodeAdapter.abortDescendants")(function* (
    rootId: string,
  ) {
    const visited = new Set([rootId]);
    const semaphore = Semaphore.makeUnsafe(8);
    const visit = Effect.fn("OpencodeAdapter.visit")(function* (
      sessionId: string,
      abort: boolean,
    ): Effect.fn.Return<OpenCodeRuntime.OpenCodeRuntimeError | undefined> {
      const abortResult = abort
        ? yield* sdkCall("session.abort", { sessionID: sessionId }, (signal) =>
            client.session.abort({ sessionID: sessionId }, { signal }),
          ).pipe(
            semaphore.withPermit,
            Effect.catchIf(isOpenCodeNotFound, () => Effect.void),
            Effect.result,
          )
        : undefined;
      const childrenResult = yield* sdkCall(
        "session.children",
        { sessionID: sessionId },
        (signal) => client.session.children({ sessionID: sessionId }, { signal }),
      ).pipe(
        semaphore.withPermit,
        Effect.catchIf(isOpenCodeNotFound, () => Effect.void),
        Effect.result,
      );
      const firstFailure = abortResult?._tag === "Failure" ? abortResult.failure : undefined;
      if (childrenResult._tag === "Failure") return firstFailure ?? childrenResult.failure;
      const fresh = (childrenResult.success?.data ?? []).filter((child) => {
        if (visited.has(child.id)) return false;
        visited.add(child.id);
        return true;
      });
      const failures = yield* Effect.forEach(fresh, (child) => visit(child.id, true), {
        concurrency: 8,
      });
      return firstFailure ?? failures.find((failure) => failure !== undefined);
    });
    const failure = yield* visit(rootId, false);
    if (failure) return yield* failure;
  }, Effect.timeout("15 seconds"));

  const updateProviderSession =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      status: OrchestrationV2ProviderSession["status"],
      lastError: string | null = sessionEntity.lastError,
    ) {
      const updatedAt = yield* DateTime.now;
      sessionEntity = { ...sessionEntity, status, lastError, updatedAt };
      yield* emitProviderEvent({
        type: "provider_session.updated",
        driver: OPENCODE_PROVIDER,
        providerSession: sessionEntity,
      });
    });

  const updateProviderThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      state: OpenCodeThreadState,
      patch: Partial<OrchestrationV2ProviderThread>,
    ) {
      const updatedAt = yield* DateTime.now;
      state.providerThread = { ...state.providerThread, ...patch, updatedAt };
      yield* emitProviderEvent({
        type: "provider_thread.updated",
        driver: OPENCODE_PROVIDER,
        providerThread: state.providerThread,
      });
    });

  const itemOrdinal = (turn: ActiveOpenCodeTurn, nativeItemId: string): number => {
    const existing = turn.itemOrdinals.get(nativeItemId);
    if (existing !== undefined) return existing;
    const ordinal = turn.nextItemOrdinal++;
    turn.itemOrdinals.set(nativeItemId, ordinal);
    return ordinal;
  };

  const inputProviderSessionId = input.providerSessionId;
  return {
    input,
    scope,
    connection,
    client,
    orchestrationSystemPrompt,
    get sessionEntity() {
      return sessionEntity;
    },
    events,
    get nativeStreamFailure() {
      return nativeStreamFailure;
    },
    set nativeStreamFailure(value) {
      nativeStreamFailure = value;
    },
    threads,
    sessionCommandPrefixes,
    variantCache,
    commandReceipts,
    commandControllers,
    pendingRequests,
    pendingRequestsByNativeId,
    subagentsByNativeItemId,
    subagentsByChildSessionId,
    relatedSessionOwners,
    busySessionIds,
    unstartedSessionIds,
    sessionErrorOutcomes,
    settledNativeRequestIds,
    pendingChildRequestRoutes,
    rememberSettledRequest,
    abortController,
    get closing() {
      return closing;
    },
    set closing(value) {
      closing = value;
    },
    get hasConnected() {
      return hasConnected;
    },
    set hasConnected(value) {
      hasConnected = value;
    },
    eventPermit,
    emitProviderEvent,
    logProtocolEvent,
    sdkCall,
    abortDescendants,
    updateProviderSession,
    updateProviderThread,
    itemOrdinal,
    inputProviderSessionId,
  };
});
export type OpenCodeV1Transport = Effect.Success<ReturnType<typeof makeOpenCodeV1Transport>>;
