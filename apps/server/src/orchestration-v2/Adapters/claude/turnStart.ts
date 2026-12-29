import { CLAUDE_PROVIDER, CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL } from "../ClaudeQueryRunner.ts";
import { createTurnStepTimingTracker } from "@prismux/provider-core/server/turnStepTiming";
import {
  parseLeadingPlanCommand,
  stripLeadingPlanCommandForProvider,
} from "@prismux/provider-core/server/proposedPlanExtraction";
import { createClaudeStepUsageTracker } from "../../../provider/ClaudeTurnTokenUsage.ts";
import { applyClaudePromptEffortPrefix } from "@prismux/core-shared/model";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { compileClaudeModelSelection } from "../../../claudeModelOptions.ts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeLiveQuery } from "./liveQuery.ts";
import type { ClaudeMessageRouting } from "./messageRouting.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";
import type { ClaudeWakeContinuations } from "./wakeContinuations.ts";
import { getNativeThreadId } from "./threadHistory.ts";
import {
  isClaudePromptUuid,
  makeClaudeAttachmentBudget,
  reserveClaudePdfBudget,
  makeClaudeUserMessageWithAttachments,
  withClaudeAppContext,
} from "./attachments.ts";
import {
  isClaudeProviderContinuationTurn,
  isClaudeEmptyTaskNotificationSuccess,
} from "./promptLifecycle.ts";
import { isClaudeTurnStartMessage } from "./taskMessages.ts";
import { permissionModeForClaudeRuntimePolicy } from "./runtimePolicy.ts";
import { terminalStatusFromResult } from "./results.ts";

// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";

export function makeClaudeTurnStart({
  adapterEnvironment: {
    modelCatalog,
    loadModelCatalog,
    random,
    idAllocator,
    userInvocableSkills,
    attachmentsDir,
    fileSystem,
    spawner,
    path,
    resolveAutoCompactWindow,
    announcedBypassDowngrades,
  },
  sessionState: {
    activeTurn,
    lastTurnRouteByNativeThread,
    goalsByNativeThread,
    pdfBudgets,
    appliedSessionTitles,
    queryPolicyForTurn,
    deliveredAppContext,
    queryContext,
    sdkMessageLock,
    wakeBuffers,
    requestedContinuations,
    absorbedWakes,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    interruptedTurns,
    sessionScope,
  },
  turnEvents: {
    rememberProviderThread,
    persistAttachmentBudget,
    applySessionTitle,
    emitProviderEvent,
    resolveItemOrdinal,
    providerTurnPayload,
    emitObservedContextInjections,
  },
  backgroundTasks: {
    owedWakeTasksForNativeThread,
    startUserTurnForWakeReports,
    forgetAbsorbedWake,
    taskIdSetForNativeThread,
  },
  turnFinalization: { finalizeActiveTurn },
  wakeContinuations: { holdsBufferedWake, offerBufferedWake },
  messageRouting: { handleSdkMessage },
  liveQuery: { openQuery },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly turnFinalization: ClaudeTurnFinalization;
  readonly wakeContinuations: ClaudeWakeContinuations;
  readonly messageRouting: ClaudeMessageRouting;
  readonly liveQuery: ClaudeLiveQuery;
}) {
  const startTurn = Effect.fn("ClaudeAdapterV2.startTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
      modelCatalog.current = yield* loadModelCatalog;
      const startedAt = yield* DateTime.now;
      const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
      const nativeTurnId = `turn:${turnInput.attemptId}`;
      // Use fresh uuids: native sessions can outlive this database, and Claude skips previously recorded prompts.
      const promptUuid = isClaudeProviderContinuationTurn(turnInput)
        ? null
        : yield* random.uuidV4().pipe(
            Effect.filterOrFail(isClaudePromptUuid),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Failed to allocate a Claude prompt uuid.",
                  payload: cause,
                }),
            ),
          );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CLAUDE_PROVIDER,
        nativeTurnId,
      });
      const providerTurnOrdinal = turnInput.providerTurnOrdinal;
      const currentTurn = yield* Ref.get(activeTurn);
      if (currentTurn !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
          reason: "previous_turn_active",
        });
      }
      yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
        const updated = new Map(current);
        updated.set(nativeThreadId, {
          threadId: turnInput.threadId,
          providerThreadId: turnInput.providerThread.id,
        });
        return updated;
      });
      // A queued turn's snapshot can predate another task's exit.
      const owedWakeTasks = yield* owedWakeTasksForNativeThread(nativeThreadId);
      yield* rememberProviderThread(
        owedWakeTasks.length === 0
          ? turnInput.providerThread
          : {
              ...turnInput.providerThread,
              pendingBackgroundTasks: [
                ...(turnInput.providerThread.pendingBackgroundTasks ?? []),
                ...owedWakeTasks.filter(
                  (task) =>
                    !(turnInput.providerThread.pendingBackgroundTasks ?? []).some(
                      (current) => current.taskId === task.taskId,
                    ),
                ),
              ],
            },
      );
      if (!goalsByNativeThread.has(nativeThreadId)) {
        goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
      }
      if (!pdfBudgets.has(nativeThreadId)) {
        // Older sessions did not record retained attachments. Keep their
        // existing native-image allowance rather than disabling images.
        const used = turnInput.providerThread.nativeMetadata?.claudeAttachmentBudget;
        pdfBudgets.set(nativeThreadId, makeClaudeAttachmentBudget(used));
      }
      if (!appliedSessionTitles.has(nativeThreadId)) {
        const recordedTitle = turnInput.providerThread.nativeMetadata?.title;
        if (recordedTitle !== undefined && recordedTitle !== null) {
          appliedSessionTitles.set(nativeThreadId, recordedTitle);
        }
      }
      const [skills, queryPolicy] = yield* Effect.all(
        [
          promptUuid === null ? Effect.undefined : userInvocableSkills(turnInput.runtimePolicy.cwd),
          queryPolicyForTurn(turnInput),
        ],
        { concurrency: "unbounded" },
      );
      const pdfReservation = yield* reserveClaudePdfBudget(
        pdfBudgets.get(nativeThreadId)!,
        persistAttachmentBudget(nativeThreadId),
      );
      const effectiveMessageText =
        turnInput.runtimePolicy.interactionMode === "plan" &&
        turnInput.inlineContextLength === undefined &&
        parseLeadingPlanCommand(turnInput.message.text).matched
          ? stripLeadingPlanCommandForProvider(turnInput.message.text)
          : turnInput.message.text;
      const promptText = applyClaudePromptEffortPrefix(
        effectiveMessageText,
        compileClaudeModelSelection(turnInput.modelSelection, modelCatalog.current).promptEffort,
      );
      const appContext = turnInput.appContext ?? [];
      const delivered = deliveredAppContext.get(nativeThreadId);
      let appContextSent = false;
      const userMessage =
        promptUuid === null
          ? null
          : turnInput.resume
            ? {
                type: "user" as const,
                message: { role: "user" as const, content: [] },
                parent_tool_use_id: null,
                uuid: promptUuid,
              }
            : yield* makeClaudeUserMessageWithAttachments({
                text: promptText,
                // Mentions in inline handoff history are history, not this turn's skill.
                ...(turnInput.inlineContextLength === undefined
                  ? {}
                  : {
                      skillMentionsFrom:
                        promptText.length -
                        turnInput.message.text.slice(turnInput.inlineContextLength).trimEnd()
                          .length,
                    }),
                attachments: turnInput.message.attachments,
                attachmentsDir,
                fileSystem,
                pdfReservation,
                ...(skills === undefined ? {} : { skills }),
                uuid: promptUuid,
              }).pipe(
                Effect.map((message) => {
                  const withContext = withClaudeAppContext(
                    message,
                    appContext.filter((entry) => delivered?.get(entry.key) !== entry.text),
                    pdfReservation,
                  );
                  appContextSent = withContext !== message;
                  return withContext;
                }),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(Path.Path, path),
              );
      const querySession = yield* openQuery(turnInput, nativeThreadId, queryPolicy);
      yield* applySessionTitle(querySession.query, nativeThreadId, turnInput.appThread.title);
      const autoCompactWindow = yield* resolveAutoCompactWindow(
        querySession.settingsCwd,
        turnInput.modelSelection,
        querySession.launchArgSettings,
      );
      const context: ActiveClaudeTurnContext = {
        input: turnInput,
        autoCompactWindow,
        queryPolicy: querySession.queryPolicy,
        nativeThreadId,
        nativeTurnId,
        nativeMessageCursor: null,
        providerTurnId,
        providerTurnOrdinal,
        startedAt,
        itemOrdinals: new Map(),
        localSkills: skills,
        skillCatalogBaselineEmitted: false,
        assistant: {
          fallbackText: "",
          earlierFallbackText: "",
          fallbackNativeItemId: `assistant:${turnInput.runId}`,
          emittedNativeItemIds: new Set(),
          streamBlocks: new Map(),
          nextBlockIndex: new Map(),
          snapshotBlockIndex: new Map(),
          streamItems: new Map(),
          lastReply: null,
          noticeTexts: new Set(),
        },
        reasoning: {
          messageId: null,
          streamBlocks: new Map(),
          nextBlockIndex: new Map(),
          snapshotBlockIndex: new Map(),
          lastThinking: null,
          snapshots: new Set(),
          blocks: new Map(),
        },
        streamUsage: null,
        recordStepUsage: createClaudeStepUsageTracker(),
        stepTiming: createTurnStepTimingTracker(),
        compactionTokens: undefined,
        latestContextUsage: undefined,
        toolCalls: new Map(),
        compaction: null,
        ignoredTaskIds: new Set(),
        announcedUsageLimits: new Set(),
        authenticationFailureMessage: undefined,
        rejectedRateLimitTypes: new Set(),
        rateLimitResetTimes: new Map(),
        latestAssistantRateLimit: null,
        compactionFailure: null,
        nativeSessionTitle: null,
        steeredSegmentUsage: [],
        steersClosed: false,
        steeredLedgerUsage: { inputTokens: 0, outputTokens: 0 },
        rootModels: new Set(),
        subagentsByTaskId: new Map(),
        subagentsByToolUseId: new Map(),
        promptUuid,
        promptEcho:
          isClaudeProviderContinuationTurn(turnInput) || turnInput.resume ? "confirmed" : "pending",
        promptStarted: false,
        nativeWakeStarted: false,
        gatedFramesBeforeEcho: 0,
        heldRootFrames: [],
        pendingSteers: new Map(),
        steerUuids: new Set(),
        heldResult: undefined,
        executedModel: undefined,
      };
      const attachTurn = Effect.gen(function* () {
        // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
        yield* Ref.set(activeTurn, context);
        const attached = yield* Ref.modify(queryContext, (current) => {
          if (current?.query !== querySession.query || querySession.stopping) {
            return [false, current];
          }
          querySession.lastTurn = context;
          return [true, current];
        });
        if (!attached) {
          yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
            ...(querySession.exitCause === undefined ? {} : { cause: querySession.exitCause }),
          });
        }
        if (
          !isClaudeProviderContinuationTurn(turnInput) &&
          permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) === "bypassPermissions" &&
          context.queryPolicy.permissionMode !== "bypassPermissions" &&
          !announcedBypassDowngrades.has(turnInput.threadId)
        ) {
          announcedBypassDowngrades.add(turnInput.threadId);
          if (announcedBypassDowngrades.size > 1000) {
            const oldest = announcedBypassDowngrades.values().next().value;
            if (oldest !== undefined) announcedBypassDowngrades.delete(oldest);
          }
          const nativeItemId = `bypass-policy-downgrade:${context.providerTurnId}`;
          const notice =
            "Prismux could not confirm Claude bypass permissions here, so Full access is running with approval checks.";
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: turnInput.threadId,
              runId: turnInput.runId,
              nodeId: turnInput.rootNodeId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: notice,
              message: notice,
              startedAt,
              completedAt: startedAt,
              updatedAt: startedAt,
            },
          });
        }
        yield* emitProviderEvent({
          type: "provider_turn.updated",
          driver: CLAUDE_PROVIDER,
          providerTurn: providerTurnPayload({
            context,
            status: "running",
            completedAt: null,
          }),
        });
        yield* emitObservedContextInjections(context, startedAt);
      });
      // `offer` may call this twice; a second call must not restore notes compaction cleared.
      let offerCommitted = false;
      const commitOffer = () => {
        if (offerCommitted) return;
        offerCommitted = true;
        pdfReservation.commit();
        if (appContextSent) {
          context.appContextOffered = new Map(appContext.map((entry) => [entry.key, entry.text]));
        }
      };
      const offerUserMessage =
        userMessage === null
          ? Effect.void
          : startUserTurnForWakeReports(nativeThreadId).pipe(
              Effect.andThen(
                Effect.uninterruptibleMask((restore) =>
                  restore(querySession.query.offer(userMessage, commitOffer)).pipe(
                    Effect.tap(() =>
                      Clock.currentTimeMillis.pipe(
                        Effect.tap((nowMs) =>
                          Effect.sync(() => {
                            commitOffer();
                            context.stepTiming.startStep(nowMs);
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
      if (userMessage !== null && !turnInput.resume) {
        yield* attachTurn;
        yield* offerUserMessage;
        return;
      }
      // Transcript reads suspend replay; hold SDK frames until the buffer is applied to preserve order.
      yield* sdkMessageLock.withPermits(1)(
        Effect.gen(function* () {
          yield* attachTurn;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
          // buffered behind the Monitor event is left for a continuation of its own.
          const ownEndIndex =
            latch?.monitorEvent === true && latch.end !== undefined
              ? buffered.indexOf(latch.end)
              : -1;
          const leavesLaterWake =
            ownEndIndex !== -1 &&
            (yield* holdsBufferedWake(nativeThreadId, buffered.slice(ownEndIndex + 1)));
          const drained = leavesLaterWake ? buffered.slice(0, ownEndIndex + 1) : buffered;
          yield* Ref.update(requestedContinuations, (current) => {
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });
          // A root frame clears the absorbed marker, so behind a split it is the later wake's
          // and stays; the split wake was absorbed when its end is not a result.
          const wakeAbsorbed = leavesLaterWake
            ? latch?.end?.type !== "result"
            : (yield* Ref.get(absorbedWakes)).has(nativeThreadId);
          if (!leavesLaterWake) yield* forgetAbsorbedWake(nativeThreadId);
          if (drained.length === 0) {
            if (turnInput.resume) return;
            const completedAt = yield* DateTime.now;
            yield* finalizeActiveTurn({ context, status: "completed", completedAt });
            return;
          }
          // Replay results last to avoid rebuffering later frames. An empty turn's result must not settle a newer running turn.
          const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
          const tailResult = drained[lastResultIndex];
          const emptyTurnBeforeNextTurn =
            tailResult?.type === "result" &&
            tailResult.num_turns === 0 &&
            !tailResult.is_error &&
            terminalStatusFromResult(tailResult) === "completed" &&
            drained.slice(lastResultIndex + 1).some((entry) => isClaudeTurnStartMessage(entry));
          // The CLI can append empty task successes after a failure. Filter
          // those for replay without changing the raw-tail successor guard.
          const replayResultIndex = drained.findLastIndex(
            (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
          );
          const lastResult =
            drained[replayResultIndex === -1 ? lastResultIndex : replayResultIndex];
          const opaqueReplayTombstones = taskIdSetForNativeThread(
            yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
            nativeThreadId,
          );
          const hasOpaqueTaskNotification = drained.some(
            (entry) =>
              entry.type === "system" &&
              entry.subtype === "task_notification" &&
              opaqueReplayTombstones.has(entry.task_id),
          );
          for (const entry of drained) {
            if (!(yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages.includes(entry)) {
              continue;
            }
            if (entry.type !== "result") {
              yield* handleSdkMessage({ query: querySession.query, message: entry });
            }
            yield* Ref.update(wakeBuffers, (current) => {
              const buffered = current.get(nativeThreadId);
              if (buffered === undefined) return current;
              const index = buffered.messages.indexOf(entry);
              if (index === -1) return current;
              const messages = [
                ...buffered.messages.slice(0, index),
                ...buffered.messages.slice(index + 1),
              ];
              const next = new Map(current);
              if (messages.length === 0) next.delete(nativeThreadId);
              else next.set(nativeThreadId, { ...buffered, messages });
              return next;
            });
          }
          if (lastResult !== undefined && !emptyTurnBeforeNextTurn) {
            yield* handleSdkMessage({ query: querySession.query, message: lastResult });
            if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
            return;
          }
          if (wakeAbsorbed || (hasOpaqueTaskNotification && !context.nativeWakeStarted)) {
            const completedAt = yield* DateTime.now;
            yield* finalizeActiveTurn({ context, status: "completed", completedAt });
            if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
          } else if (!context.nativeWakeStarted && !turnInput.resume) {
            yield* Effect.sleep(CLAUDE_WAKE_TURN_START_DEADLINE).pipe(
              Effect.andThen(
                sdkMessageLock.withPermits(1)(
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(activeTurn)) !== context ||
                      (yield* Ref.get(queryContext)) !== querySession ||
                      querySession.stopping ||
                      context.nativeWakeStarted ||
                      (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                    )
                      return;
                    yield* Effect.logWarning("orchestration-v2.claude-wake-turn-never-opened", {
                      providerTurnId: context.providerTurnId,
                      nativeThreadId,
                    });
                    const completedAt = yield* DateTime.now;
                    yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  }),
                ),
              ),
              Effect.forkIn(sessionScope),
            );
          }
        }),
      );
      if (userMessage !== null) {
        yield* sdkMessageLock.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* Ref.get(activeTurn)) === context) yield* offerUserMessage;
          }),
        );
      }
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: CLAUDE_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
            }),
        ),
      ),
  );
  return { startTurn } as const;
}

export type ClaudeTurnStart = ReturnType<typeof makeClaudeTurnStart>;
