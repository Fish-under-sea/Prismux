import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import {
  parseLeadingPlanCommand,
  stripLeadingPlanCommandForProvider,
} from "@prismux/provider-core/server/proposedPlanExtraction";
import { applyClaudePromptEffortPrefix } from "@prismux/core-shared/model";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { compileClaudeModelSelection } from "../../../claudeModelOptions.ts";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeLiveQueryContext } from "./turnContext.ts";
import type { ClaudeLiveQuery } from "./liveQuery.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";
import { canApplyClaudeSelectionLive } from "./queryOptions.ts";
import {
  isClaudePromptUuid,
  reserveClaudePdfBudget,
  makeClaudeAttachmentBudget,
  CLAUDE_ATTACHMENT_MAX_PAGES,
  CLAUDE_ATTACHMENT_MAX_BYTES,
  makeClaudeUserMessageWithAttachments,
  withClaudeAppContext,
} from "./attachments.ts";

// A steer waits at most this long, from its request, for its foreground
// subagents to move to the background before it is sent.
const BACKGROUND_MOVE_TIMEOUT_MS = 5_000;

export function makeClaudeSteering({
  adapterEnvironment: {
    modelCatalog,
    loadModelCatalog,
    random,
    attachmentsDir,
    fileSystem,
    userInvocableSkills,
    spawner,
    path,
  },
  sessionState: {
    sessionSubagentsByTaskId,
    backgroundMovesByToolUseId,
    backgroundedSubagentTaskIds,
    sessionScope,
    queryContext,
    activeTurn,
    pdfBudgets,
    deliveredAppContext,
    steeredTurns,
  },
  turnEvents: { persistAttachmentBudget },
  backgroundTasks: { isNestedSubagentTask },
  turnFinalization: { emitSteerStatus },
  liveQuery: { routedCatalogFor, applySelectionLive },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly turnFinalization: ClaudeTurnFinalization;
  readonly liveQuery: ClaudeLiveQuery;
}) {
  // Move subagents to the background so a steer reaches Claude without waiting for them to finish.
  const backgroundForegroundSubagents = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    deadline: number,
  ) {
    const foreground: Array<{
      readonly taskId: string;
      readonly toolUseId: string;
    }> = [];
    for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
      const toolUseId = subagent.runToolUseId;
      if (
        toolUseId === null ||
        subagent.task.status !== "running" ||
        subagent.task.parentNodeId !== subagent.rootNodeId ||
        live.subagentsFromEarlierProcesses.has(subagent) ||
        (yield* isNestedSubagentTask(taskId))
      ) {
        continue;
      }
      foreground.push({ taskId, toolUseId });
    }
    for (const [toolUseId, move] of backgroundMovesByToolUseId) {
      if (move.pollUnsafe() !== undefined) backgroundMovesByToolUseId.delete(toolUseId);
    }
    const moves: Array<Fiber.Fiber<void>> = [];
    for (const { taskId, toolUseId } of foreground) {
      const inFlight = backgroundMovesByToolUseId.get(toolUseId);
      if (inFlight !== undefined) {
        moves.push(inFlight);
        continue;
      }
      const move = yield* live.query.backgroundTasks(toolUseId).pipe(
        Effect.flatMap((moved) =>
          moved
            ? Ref.get(sessionSubagentsByTaskId).pipe(
                Effect.flatMap((registry) =>
                  registry.get(taskId)?.task.status === "running" &&
                  registry.get(taskId)?.runToolUseId === toolUseId
                    ? Ref.update(backgroundedSubagentTaskIds, (current) =>
                        new Set(current).add(taskId),
                      )
                    : Effect.void,
                ),
              )
            : Effect.void,
        ),
        Effect.catch((cause) =>
          Effect.logWarning("orchestration-v2.claude-steer-background-subagent-failed", {
            taskId,
            toolUseId,
            cause,
          }),
        ),
        Effect.forkIn(sessionScope),
      );
      backgroundMovesByToolUseId.set(toolUseId, move);
      moves.push(move);
    }
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    yield* Fiber.joinAll(moves).pipe(Effect.timeoutOption(Math.max(0, remaining)));
  });

  const steerTurn = Effect.fn("ClaudeAdapterV2.steerTurn")(
    function* (turnInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
      modelCatalog.current = yield* loadModelCatalog;
      // Measured from the request, not from when the moves are forked:
      // building the message and the moves can take clock time a timer
      // started later would not count, and the steer would wait past it.
      const backgroundDeadline = (yield* Clock.currentTimeMillis) + BACKGROUND_MOVE_TIMEOUT_MS;
      const existing = yield* Ref.get(queryContext);
      if (existing === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
        });
      }
      const currentTurn = yield* Ref.get(activeTurn);
      if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
        });
      }
      // Claude echoes this uuid once it accepts the steer.
      const steerUuid = yield* random.uuidV4().pipe(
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
      const pdfReservation = yield* reserveClaudePdfBudget(
        pdfBudgets.get(existing.nativeThreadId) ??
          makeClaudeAttachmentBudget({
            pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
            bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
          }),
        persistAttachmentBudget(existing.nativeThreadId),
      );
      // A selection sent with the steer applies to the running turn when the live process can switch to it.
      const steerSelection =
        turnInput.modelSelection === undefined
          ? undefined
          : compileClaudeModelSelection(
              turnInput.modelSelection,
              yield* routedCatalogFor(existing),
            );
      const liveSteerSelection =
        steerSelection !== undefined &&
        existing.selection.queryIdentity !== steerSelection.queryIdentity &&
        canApplyClaudeSelectionLive(existing.selection, steerSelection) &&
        (existing.selection.apiModelId === steerSelection.apiModelId ||
          existing.openedPermissionMode === currentTurn.queryPolicy.permissionMode)
          ? steerSelection
          : undefined;
      const effectiveSteerText =
        currentTurn.input.runtimePolicy.interactionMode === "plan" &&
        parseLeadingPlanCommand(turnInput.message.text).matched
          ? stripLeadingPlanCommandForProvider(turnInput.message.text)
          : turnInput.message.text;
      const steerMessage = yield* makeClaudeUserMessageWithAttachments({
        text: applyClaudePromptEffortPrefix(
          effectiveSteerText,
          (
            liveSteerSelection ??
            compileClaudeModelSelection(currentTurn.input.modelSelection, modelCatalog.current)
          ).promptEffort,
        ),
        attachments: turnInput.message.attachments,
        // "now" makes Claude Code cancel the tool calls in flight and report them as a user refusal.
        priority: "next",
        uuid: steerUuid,
        attachmentsDir,
        fileSystem,
        pdfReservation,
        skills: yield* userInvocableSkills(currentTurn.input.runtimePolicy.cwd),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      );
      // Notes this turn's prompt or an earlier steer already carried are not sent again.
      const appContext = turnInput.appContext ?? [];
      const seenAppContext =
        currentTurn.appContextOffered ?? deliveredAppContext.get(existing.nativeThreadId);
      const userMessage = withClaudeAppContext(
        steerMessage,
        appContext.filter((entry) => seenAppContext?.get(entry.key) !== entry.text),
        pdfReservation,
      );
      // `offer` may call this twice; a second call must not restore notes compaction cleared.
      let offerCommitted = false;
      const appContextBefore = currentTurn.appContextOffered;
      const appContextOffered =
        userMessage === steerMessage
          ? undefined
          : new Map(appContext.map((entry) => [entry.key, entry.text]));
      const commitOffer = () => {
        if (offerCommitted) return;
        offerCommitted = true;
        pdfReservation.commit();
        if (appContextOffered !== undefined) {
          currentTurn.appContextOffered = appContextOffered;
        }
      };
      yield* backgroundForegroundSubagents(existing, backgroundDeadline);
      if (liveSteerSelection !== undefined) {
        yield* applySelectionLive(existing, liveSteerSelection);
      }
      // The turn can end while the moves or the selection change are answered.
      // A steer offered then would start a new turn the orchestrator never
      // asked for, so the steer fails and the orchestrator starts the follow-up turn.
      if (
        (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
        (yield* Ref.get(queryContext)) !== existing ||
        // No yield between this check and the set below.
        currentTurn.steersClosed
      ) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Claude provider turn ${turnInput.providerTurnId} ended before the steer was sent.`,
        });
      }
      // Register before offering: Claude can start the steer and end the turn before offer returns.
      const messageId = turnInput.message.messageId;
      currentTurn.steerUuids.add(steerUuid);
      currentTurn.pendingSteers.set(steerUuid, {
        messageId,
        text: turnInput.message.text,
        liveQuery: existing,
        pdfReservation,
        appContextOffered,
        appContextBefore,
      });
      yield* Ref.update(steeredTurns, (current) => {
        const next = new Set(current);
        next.add(turnInput.providerTurnId);
        return next;
      });
      yield* emitSteerStatus(currentTurn, messageId, "pending");
      yield* Effect.uninterruptibleMask((restore) =>
        restore(existing.query.offer(userMessage, commitOffer)).pipe(
          Effect.tap(() => Effect.sync(commitOffer)),
        ),
      ).pipe(
        Effect.onError(() =>
          currentTurn.pendingSteers.delete(steerUuid)
            ? emitSteerStatus(currentTurn, messageId, "completed")
            : Effect.void,
        ),
      );
    },
    (effect, turnInput) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterSteerRunError({
              driver: CLAUDE_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
              cause,
            }),
        ),
      ),
  );
  return { steerTurn } as const;
}

export type ClaudeSteering = ReturnType<typeof makeClaudeSteering>;
