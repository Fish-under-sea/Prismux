import type { ModelSelection, OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { getCodexServiceTierOptionValue } from "../../../codexModelOptions.ts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import type { ParsedCodexReviewCommand } from "./reviewCommand.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { buildCodexTurnStartParams, codexCyberAccess } from "./turnParameters.ts";
import {
  getNativeThreadId,
  codexTimestamp,
  toProtocolError,
  isCodexAppServerRequestError,
} from "./protocol.ts";

export function makeCodexNativeTurns(
  { mcpSessions, adapterOptions }: CodexAdapterEnvironment,
  {
    client,
    withAppServerDeadline,
    frozenContextIntentByThread,
    additionalContextByThread,
    rejectIfRetired,
  }: CodexConnection,
  {
    threadClosings,
    rootProviderThreads,
    pendingRootTurns,
    settledTurns,
    activeTurns,
  }: CodexSessionState,
  { registerRootTurn }: CodexTurnRegistration,
) {
  // Codex refuses to resume a session archived elsewhere until it is unarchived, and
  // one it is still unloading after thread/unsubscribe until it emits thread/closed.
  const resumeNativeThread = Effect.fn("CodexAdapterV2.resumeNativeThread")(function* (
    threadId: string,
    params: Record<string, unknown>,
  ) {
    const resume = client.raw.request("thread/resume", { threadId, ...params });
    return yield* resume.pipe(
      Effect.catchTags({
        CodexAppServerRequestError: (cause) => {
          if (/\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)) {
            return client.raw
              .request("thread/unarchive", { threadId })
              .pipe(Effect.andThen(resume));
          }
          if (/\bthread \S+ is closing\b/i.test(cause.errorMessage)) {
            const closing = threadClosings.get(threadId);
            return (
              closing === undefined
                ? Effect.void
                : Deferred.await(closing).pipe(Effect.timeoutOption("10 seconds"))
            ).pipe(Effect.andThen(resume));
          }
          return Effect.fail(cause);
        },
      }),
    );
  });

  const startNativeTurn = Effect.fn("CodexAdapterV2.startNativeTurn")(
    function* (
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      codexInput: ReadonlyArray<CodexSchema.V2TurnStartParams__UserInput>,
    ) {
      const threadId = yield* getNativeThreadId(turnInput.providerThread);
      const mcpSession = yield* mcpSessions.read(turnInput.threadId);
      const models = adapterOptions.models === undefined ? [] : yield* adapterOptions.models;
      const codexTurnConfig = yield* client
        .request("config/read", { cwd: turnInput.runtimePolicy.cwd, includeLayers: false })
        .pipe(
          Effect.map((response) => ({
            configuredReasoningSummary: response.config.model_reasoning_summary ?? undefined,
            modelProvider: response.config.model_provider ?? undefined,
          })),
          Effect.catch(() =>
            Effect.logDebug("Codex config read failed.").pipe(Effect.as(undefined)),
          ),
          withAppServerDeadline("config/read"),
        );
      const persistedIntent = turnInput.providerThread.nativeMetadata?.codexFrozenContextIntent;
      const existingIntent = frozenContextIntentByThread.get(threadId) ?? persistedIntent;
      const hasExistingTurns =
        turnInput.nativeThreadHasTurns === true || turnInput.providerTurnOrdinal > 1;
      const stableIntent =
        existingIntent !== undefined
          ? {
              prompt: existingIntent.prompt,
              hasOpenPreview: existingIntent.hasOpenPreview,
              hasOpenDeviceSession: existingIntent.hasOpenDeviceSession,
              hasLinkedEnvironments: existingIntent.hasLinkedEnvironments,
            }
          : hasExistingTurns
            ? {
                // Resumed thread after process restart without persisted intent: omit
                // per-turn keyword toggling so developer context stays stable across turns.
                prompt: "",
                hasOpenPreview: false,
                hasOpenDeviceSession: false,
                hasLinkedEnvironments: mcpSession?.hasLinkedEnvironments === true,
              }
            : {
                prompt: turnInput.message.text,
                hasOpenPreview: mcpSession?.hasOpenPreview === true,
                hasOpenDeviceSession: mcpSession?.hasOpenDeviceSession === true,
                hasLinkedEnvironments: mcpSession?.hasLinkedEnvironments === true,
              };
      if (!frozenContextIntentByThread.has(threadId)) {
        frozenContextIntentByThread.set(threadId, stableIntent);
        if (frozenContextIntentByThread.size > 256) {
          const oldest = frozenContextIntentByThread.keys().next().value;
          if (oldest !== undefined) frozenContextIntentByThread.delete(oldest);
        }
      }
      if (persistedIntent === undefined) {
        const updatedProviderThread: OrchestrationV2ProviderThread = {
          ...turnInput.providerThread,
          nativeMetadata: {
            ...turnInput.providerThread.nativeMetadata,
            codexFrozenContextIntent: stableIntent,
          },
        };
        rootProviderThreads.set(threadId, updatedProviderThread);
      }
      const turnStartParams = yield* buildCodexTurnStartParams({
        cyberAccess: codexCyberAccess(models, turnInput.modelSelection.model),
        nativeThreadId: threadId,
        codexInput,
        runtimePolicy: turnInput.runtimePolicy,
        modelSelection: turnInput.modelSelection,
        hasPrismuxMcp: mcpSession !== undefined,
        browserToolsAvailable: mcpSession?.browserToolsAvailable ?? true,
        deviceToolsAvailable: mcpSession?.capabilities?.has("device") ?? false,
        ...(stableIntent.prompt.length > 0 ? { prompt: stableIntent.prompt } : {}),
        isSubagent: turnInput.appThread.lineage.relationshipToParent === "subagent",
        hasOpenPreview: stableIntent.hasOpenPreview,
        hasOpenDeviceSession: stableIntent.hasOpenDeviceSession,
        hasLinkedEnvironments: stableIntent.hasLinkedEnvironments,
        omitServiceTier: adapterOptions.resolveRuntime !== undefined,
        ...(turnInput.appContext === undefined ? {} : { appContext: turnInput.appContext }),
        ...(codexTurnConfig?.configuredReasoningSummary === undefined
          ? {}
          : { configuredReasoningSummary: codexTurnConfig.configuredReasoningSummary }),
        ...(codexTurnConfig?.modelProvider === undefined
          ? {}
          : { modelProvider: codexTurnConfig.modelProvider }),
      });
      yield* Ref.update(pendingRootTurns, (current) => {
        const updated = new Map(current);
        updated.set(threadId, turnInput);
        return updated;
      });
      yield* Ref.update(additionalContextByThread, (current) => {
        const next = new Map(current);
        if (turnStartParams.additionalContext)
          next.set(threadId, turnStartParams.additionalContext);
        else next.delete(threadId);
        return next;
      });
      // Completion can remove the old context while turn/start is in flight.
      const previousTurns = new Map([
        ...(yield* Ref.get(settledTurns)),
        ...(yield* Ref.get(activeTurns)),
      ]);
      const started = yield* client
        .request("turn/start", turnStartParams)
        .pipe(withAppServerDeadline("turn/start"));
      const previousTurn =
        previousTurns.get(started.turn.id) ?? (yield* Ref.get(activeTurns)).get(started.turn.id);
      if (previousTurn !== undefined && previousTurn.input.attemptId !== turnInput.attemptId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CODEX_PROVIDER,
          detail:
            "Codex returned a turn belonging to an earlier run. Stop the existing turn before retrying this message.",
        });
      }
      // A turn/started notification may have registered and completed this turn already.
      if ((yield* Ref.get(pendingRootTurns)).get(threadId) !== turnInput) return;
      yield* registerRootTurn({
        turnInput,
        nativeTurnId: started.turn.id,
        startedAt: codexTimestamp(started.turn.startedAt),
        waitForNativeStart: started.turn.startedAt === null,
      });
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.ensuring(
          Effect.flatMap(getNativeThreadId(turnInput.providerThread), (threadId) =>
            Ref.update(pendingRootTurns, (current) => {
              if (current.get(threadId) !== turnInput) return current;
              const updated = new Map(current);
              updated.delete(threadId);
              return updated;
            }),
          ).pipe(Effect.ignore),
        ),
      ),
  );

  const startReviewTurn = Effect.fn("CodexAdapterV2.startReviewTurn")(
    function* (
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      command: ParsedCodexReviewCommand,
    ) {
      yield* rejectIfRetired;
      if (!command.ok) {
        return yield* toProtocolError(command.message);
      }
      const threadId = yield* getNativeThreadId(turnInput.providerThread);
      yield* Ref.update(pendingRootTurns, (current) => {
        const updated = new Map(current);
        updated.set(threadId, turnInput);
        return updated;
      });
      const previousTurns = new Map([
        ...(yield* Ref.get(settledTurns)),
        ...(yield* Ref.get(activeTurns)),
      ]);
      const started = yield* client
        .request("review/start", {
          threadId,
          delivery: "inline",
          target: command.target,
        })
        .pipe(
          withAppServerDeadline("review/start"),
          Effect.catchIf(
            (cause) => isCodexAppServerRequestError(cause) && cause.code === -32601,
            (cause) =>
              toProtocolError(
                "This Codex CLI version does not support app-server review/start for /review. Upgrade Codex CLI or run /review in Codex TUI.",
                cause,
              ),
          ),
        );
      const previousTurn =
        previousTurns.get(started.turn.id) ?? (yield* Ref.get(activeTurns)).get(started.turn.id);
      if (previousTurn !== undefined && previousTurn.input.attemptId !== turnInput.attemptId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CODEX_PROVIDER,
          detail:
            "Codex returned a review turn belonging to an earlier run. Stop the existing turn before retrying /review.",
        });
      }
      if ((yield* Ref.get(pendingRootTurns)).get(threadId) !== turnInput) return;
      yield* registerRootTurn({
        turnInput,
        nativeTurnId: started.turn.id,
        startedAt: codexTimestamp(started.turn.startedAt),
        waitForNativeStart: started.turn.startedAt === null,
      });
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.ensuring(
          Effect.flatMap(getNativeThreadId(turnInput.providerThread), (threadId) =>
            Ref.update(pendingRootTurns, (current) => {
              if (current.get(threadId) !== turnInput) return current;
              const updated = new Map(current);
              updated.delete(threadId);
              return updated;
            }),
          ).pipe(Effect.ignore),
        ),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: CODEX_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      ),
  );

  // turn/steer carries no settings, and the turns Codex starts on its own reuse the thread's.
  const applyServiceTier = Effect.fn("CodexAdapterV2.applyServiceTier")(function* (
    threadId: string,
    modelSelection: ModelSelection | undefined,
  ) {
    const serviceTier =
      adapterOptions.resolveRuntime === undefined
        ? getCodexServiceTierOptionValue(modelSelection)
        : undefined;
    if (serviceTier === undefined) return;
    const applied = yield* client.request("thread/settings/update", { threadId, serviceTier }).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("orchestration-v2.codex-service-tier-update-failed", {
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!applied) return;
    for (const turn of (yield* Ref.get(activeTurns)).values()) {
      if (turn.providerThread.nativeThreadRef?.nativeId === threadId) {
        turn.appliedServiceTier = serviceTier;
      }
    }
  });
  return { startNativeTurn, resumeNativeThread, startReviewTurn, applyServiceTier } as const;
}

export type CodexNativeTurns = ReturnType<typeof makeCodexNativeTurns>;
