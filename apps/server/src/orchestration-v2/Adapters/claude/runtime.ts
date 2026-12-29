import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { compileClaudeModelSelection } from "../../../claudeModelOptions.ts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundControl } from "./backgroundControl.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeInterruption } from "./interruption.ts";
import type { ClaudeLiveQuery } from "./liveQuery.ts";
import type { ClaudeMcpApps } from "./mcpApps.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeSteering } from "./steering.ts";
import type { ClaudeThreadHistoryRuntime } from "./threadHistoryRuntime.ts";
import type { ClaudeTurnStart } from "./turnStart.ts";
import { canApplyClaudeSelectionLive } from "./queryOptions.ts";
import { isProviderAdapterRuntimeRequestResponseError } from "./queryErrors.ts";

export function makeClaudeSessionRuntime({
  adapterEnvironment: { adapterOptions, claudeContextWindow },
  sessionState: { input, session, events, queryContext, pendingRuntimeRequests },
  turnEvents: { applySessionTitle },
  mcpApps: { mcpApps, mcpSignIn },
  interruption: { interruptTurn },
  liveQuery: { routedCatalogFor, applySelectionLive },
  turnStart: { startTurn },
  steering: { steerTurn },
  backgroundControl: {
    hasPendingBackgroundWork,
    hasPendingBackgroundWorkForThread,
    stopTask,
    awaitBackgroundTasks,
    stopSubagent,
  },
  threadHistoryRuntime: {
    ensureThread,
    resumeThread,
    readThreadSnapshot,
    rollbackThread,
    forkThread,
  },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly mcpApps: ClaudeMcpApps;
  readonly interruption: ClaudeInterruption;
  readonly liveQuery: ClaudeLiveQuery;
  readonly turnStart: ClaudeTurnStart;
  readonly steering: ClaudeSteering;
  readonly backgroundControl: ClaudeBackgroundControl;
  readonly threadHistoryRuntime: ClaudeThreadHistoryRuntime;
}) {
  const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    providerSessionId: input.providerSessionId,
    providerSession: session,
    getModelContextWindow: (selection) => claudeContextWindow(selection) ?? undefined,
    events: Stream.fromEffectRepeat(Queue.take(events)),
    backgroundTasksEndWithProcess: true,
    hasPendingBackgroundWork,
    hasPendingBackgroundWorkForThread,
    ensureThread,
    resumeThread,
    resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
    startTurn,
    compactThread: (turnInput) =>
      startTurn({
        ...turnInput,
        message: { ...turnInput.message, text: "/compact" },
      }),
    steerTurn,
    mcpApps,
    applyModelSelection: Effect.fn("ClaudeAdapterV2.applyModelSelection")(function* ({
      providerThread,
      modelSelection,
    }) {
      const live = yield* Ref.get(queryContext);
      if (
        live === null ||
        live.stopping ||
        live.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
      ) {
        return;
      }
      const selection = compileClaudeModelSelection(modelSelection, yield* routedCatalogFor(live));
      // A model change still waits for the next turn, which checks it against the turn's permission mode.
      if (
        live.selection.queryIdentity === selection.queryIdentity ||
        live.selection.apiModelId !== selection.apiModelId ||
        !canApplyClaudeSelectionLive(live.selection, selection)
      ) {
        return;
      }
      // A failed update clears the live identity, so the next turn applies the selection again.
      yield* applySelectionLive(live, selection).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
        ),
      );
    }),
    applyThreadTitle: Effect.fn("ClaudeAdapterV2.applyThreadTitle")(function* ({
      providerThread,
      title,
    }) {
      const live = yield* Ref.get(queryContext);
      if (
        live === null ||
        live.stopping ||
        live.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
      ) {
        return;
      }
      yield* applySessionTitle(live.query, live.nativeThreadId, title);
    }),
    mcpSignIn,
    stopTask,
    awaitBackgroundTasks,
    interruptTurn,
    stopSubagent,
    respondToRuntimeRequest: Effect.fn("ClaudeAdapterV2.respondToRuntimeRequest")(
      function* (requestInput) {
        const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
          String(requestInput.requestId),
        );
        if (pending === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
            driver: CLAUDE_PROVIDER,
            requestId: requestInput.requestId,
            cause: new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `No pending Claude runtime request ${requestInput.requestId}.`,
            }),
          });
        }
        if (pending.type === "user_input") {
          yield* Deferred.succeed(pending.answers, requestInput.answers ?? {});
          return;
        }
        if (requestInput.decision === undefined) {
          return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
            driver: CLAUDE_PROVIDER,
            requestId: requestInput.requestId,
            cause: new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Claude ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
            }),
          });
        }
        yield* Deferred.succeed(pending.decision, {
          decision: requestInput.decision,
          ...(requestInput.feedback === undefined ? {} : { feedback: requestInput.feedback }),
          ...(requestInput.approvedCommandPrefix === undefined
            ? {}
            : { approvedCommandPrefix: requestInput.approvedCommandPrefix }),
        });
      },
      (effect, requestInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderAdapterRuntimeRequestResponseError(cause)
              ? cause
              : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause,
                }),
          ),
        ),
    ),
    readThreadSnapshot,
    rollbackThread,
    forkThread,
  };
  return runtime;
}
