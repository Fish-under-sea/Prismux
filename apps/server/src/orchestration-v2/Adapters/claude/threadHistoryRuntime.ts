import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type { ForkSessionOptions } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import type { OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeInterruption } from "./interruption.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import {
  isClaudeConversationLine,
  makeProviderThread,
  normalizeClaudeSessionTitle,
  getNativeThreadId,
  resolveClaudeRollbackResumeSessionAt,
  resolveClaudeForkUpToMessageId,
} from "./threadHistory.ts";
import { isProviderAdapterRollbackThreadError } from "./queryErrors.ts";

export function makeClaudeThreadHistoryRuntime(
  { adapterOptions, path, fileSystem, queryRunner, idAllocator }: ClaudeAdapterEnvironment,
  {
    session,
    appliedSessionTitles,
    input,
    queryContext,
    missingNativeThreads,
    openedNativeThreads,
    activeTurn,
    deliveredAppContext,
    frozenSystemPromptSeedByNativeThread,
  }: ClaudeSessionState,
  { rememberProviderThread }: ClaudeEvents,
  { closeLiveQueryForNativeThread }: ClaudeInterruption,
) {
  // Metadata-only transcripts cannot be resumed or recreated; fail resumeThread to trigger a fresh session and handoff.
  const claudeTranscriptState = Effect.fn("ClaudeAdapterV2.claudeTranscriptState")(function* (
    nativeThreadId: string,
  ) {
    const configuredDir = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
    const projectsDir = path.join(
      configuredDir.length > 0
        ? path.resolve(session.cwd, configuredDir)
        : path.join(yield* HostProcess.HomeDirectory, ".claude"),
      "projects",
    );
    // Any message in any transcript copy means Claude may still resume it.
    let found = false;
    let unreadable = false;
    for (const project of yield* fileSystem.readDirectory(projectsDir)) {
      const transcriptPath = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
      // Stray files beside the project dirs fail with ENOTDIR.
      if (!(yield* fileSystem.exists(transcriptPath).pipe(Effect.orElseSucceed(() => false)))) {
        continue;
      }
      const conversationLine = yield* fileSystem
        .stream(transcriptPath)
        .pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter(isClaudeConversationLine),
          Stream.runHead,
          Effect.option,
        );
      if (Option.isNone(conversationLine)) {
        unreadable = true;
        continue;
      }
      if (Option.isSome(conversationLine.value)) {
        return "conversation" as const;
      }
      found = true;
    }
    return found && !unreadable ? ("empty" as const) : ("missing" as const);
  });

  const ensureThread: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"]> =
    Effect.fn("ClaudeAdapterV2.ensureThread")(
      function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
        const createdAt = yield* DateTime.now;
        const nativeThreadId = yield* queryRunner.allocateSessionId;
        if (threadInput.title !== undefined) {
          appliedSessionTitles.set(nativeThreadId, threadInput.title);
        }
        const providerThread = makeProviderThread({
          idAllocator,
          providerInstanceId: adapterOptions.instanceId,
          appThreadId: threadInput.threadId,
          providerSessionId: input.providerSessionId,
          nativeThreadId,
          ...(threadInput.title !== undefined
            ? { nativeMetadata: { title: normalizeClaudeSessionTitle(threadInput.title) } }
            : {}),
          now: createdAt,
        });
        yield* rememberProviderThread(providerThread);
        return providerThread;
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterEnsureThreadError({
                driver: CLAUDE_PROVIDER,
                threadId: threadInput.threadId,
                cause,
              }),
          ),
        ),
    );

  const resumeThread: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]> =
    Effect.fn("ClaudeAdapterV2.resumeThread")(
      function* (threadInput: {
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly importedNativeSession?: boolean;
      }) {
        const nativeThreadId = threadInput.providerThread.nativeThreadRef?.nativeId;
        if (nativeThreadId !== undefined && nativeThreadId !== null) {
          const recordedTitle = threadInput.providerThread.nativeMetadata?.title;
          if (recordedTitle !== undefined && recordedTitle !== null) {
            appliedSessionTitles.set(nativeThreadId, recordedTitle);
          }
        }
        if (
          nativeThreadId !== undefined &&
          nativeThreadId !== null &&
          // A live process holds the conversation even before saving it.
          (yield* Ref.get(queryContext))?.nativeThreadId !== nativeThreadId
        ) {
          if (missingNativeThreads.has(nativeThreadId)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Claude Code has no conversation ${nativeThreadId} to resume.`,
            });
          }
          // An unreadable transcript leaves the resume to the CLI.
          const transcript = yield* claudeTranscriptState(nativeThreadId).pipe(
            Effect.orElseSucceed(() => "missing" as const),
          );
          // Opening a missing imported session would start an empty one under its id.
          if (
            transcript === "empty" ||
            (transcript === "missing" && threadInput.importedNativeSession === true)
          ) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
            });
          }
          // A session imported from the terminal has history but no T3
          // provider turns; opening it with sessionId fails "already in use".
          if (transcript === "conversation") {
            yield* Ref.update(openedNativeThreads, (current) =>
              current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
            );
          }
        }
        const updatedAt = yield* DateTime.now;
        const appliedTitle =
          nativeThreadId !== undefined && nativeThreadId !== null
            ? appliedSessionTitles.get(nativeThreadId)
            : undefined;
        const providerThread: OrchestrationV2ProviderThread = {
          ...threadInput.providerThread,
          providerSessionId: input.providerSessionId,
          status: "idle" as const,
          ...(appliedTitle !== undefined
            ? {
                nativeMetadata: {
                  ...threadInput.providerThread.nativeMetadata,
                  title: normalizeClaudeSessionTitle(appliedTitle),
                },
              }
            : {}),
          updatedAt,
        };
        yield* rememberProviderThread(providerThread);
        return providerThread;
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterResumeThreadError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                providerThreadId: threadInput.providerThread.id,
                cause,
              }),
          ),
        ),
    );

  const readThreadSnapshot: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["readThreadSnapshot"]
  > = (snapshotInput) =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: snapshotInput.providerThread.id,
        cause: "Claude V2 adapter does not implement snapshots.",
      }),
    );

  const rollbackThread: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]
  > = Effect.fn("ClaudeAdapterV2.rollbackThread")(
    function* (rollbackInput) {
      const currentTurn = yield* Ref.get(activeTurn);
      if (currentTurn !== null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
        });
      }

      const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
      yield* closeLiveQueryForNativeThread(nativeThreadId);
      // The rewound history may no longer hold the turns that carried app notes.
      deliveredAppContext.delete(nativeThreadId);
      const now = yield* DateTime.now;
      const resumeSessionAt = yield* resolveClaudeRollbackResumeSessionAt(rollbackInput);

      if (rollbackInput.target.type === "thread_start" && resumeSessionAt === null) {
        const resetNativeThreadId = yield* queryRunner.allocateSessionId;
        return {
          providerThread: {
            ...makeProviderThread({
              idAllocator,
              providerInstanceId: adapterOptions.instanceId,
              appThreadId: rollbackInput.providerThread.appThreadId,
              ...(rollbackInput.providerThread.ownerNodeId === null
                ? {}
                : { ownerNodeId: rollbackInput.providerThread.ownerNodeId }),
              providerSessionId: input.providerSessionId,
              nativeThreadId: resetNativeThreadId,
              ...(rollbackInput.providerThread.forkedFrom === null
                ? {}
                : { forkedFrom: rollbackInput.providerThread.forkedFrom }),
              now,
            }),
            handoffIds: rollbackInput.providerThread.handoffIds,
          },
          providerTurns: [],
          messages: [],
          runtimeRequests: [],
        };
      }

      return {
        providerThread: {
          ...rollbackInput.providerThread,
          providerSessionId: input.providerSessionId,
          nativeConversationHeadRef:
            resumeSessionAt === null
              ? null
              : {
                  driver: CLAUDE_PROVIDER,
                  nativeId: resumeSessionAt,
                  strength: "weak" as const,
                },
          status: "idle" as const,
          lastRunOrdinal: rollbackInput.target.appRunOrdinal,
          updatedAt: now,
        },
        providerTurns: [],
        messages: [],
        runtimeRequests: [],
      };
    },
    (effect, rollbackInput) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProviderAdapterRollbackThreadError(cause)
            ? cause
            : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: rollbackInput.providerThread.id,
                cause,
              }),
        ),
      ),
  );

  const forkThread: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"]> =
    Effect.fn("ClaudeAdapterV2.forkThread")(
      function* (forkInput) {
        const currentTurn = yield* Ref.get(activeTurn);
        if (currentTurn !== null) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
          });
        }

        const sourceNativeThreadId = yield* getNativeThreadId(forkInput.sourceProviderThread);
        yield* closeLiveQueryForNativeThread(sourceNativeThreadId);
        const upToMessageId = yield* resolveClaudeForkUpToMessageId(forkInput);
        // A moved project still has its transcript under the original cwd.
        // Let the SDK find the session by ID within this Claude home.
        const forkOptions: ForkSessionOptions =
          upToMessageId === undefined ? {} : { upToMessageId };
        const forked = yield* queryRunner.forkSession({
          sessionId: sourceNativeThreadId,
          options: forkOptions,
          environment: adapterOptions.environment,
          threadId: forkInput.targetThreadId,
          providerSessionId: input.providerSessionId,
        });
        yield* Ref.update(openedNativeThreads, (current) => {
          const updated = new Set(current);
          updated.add(forked.sessionId);
          return updated;
        });
        const now = yield* DateTime.now;
        // Native forks retain document/image history. Inherit full current
        // usage even at an earlier fork point; this is conservative.
        const claudeAttachmentBudget =
          forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
        const inheritedFrozenSeed =
          frozenSystemPromptSeedByNativeThread.get(sourceNativeThreadId) ??
          forkInput.sourceProviderThread.nativeMetadata?.claudeFrozenPromptSeed;
        const clonedFrozenSeed =
          inheritedFrozenSeed === undefined
            ? undefined
            : {
                ...(inheritedFrozenSeed.prompt === undefined
                  ? {}
                  : { prompt: inheritedFrozenSeed.prompt }),
                hasOpenPreview: inheritedFrozenSeed.hasOpenPreview,
                hasOpenDeviceSession: inheritedFrozenSeed.hasOpenDeviceSession,
                hasLinkedEnvironments: inheritedFrozenSeed.hasLinkedEnvironments,
              };
        if (clonedFrozenSeed !== undefined) {
          frozenSystemPromptSeedByNativeThread.set(forked.sessionId, {
            prompt: clonedFrozenSeed.prompt,
            hasOpenPreview: clonedFrozenSeed.hasOpenPreview,
            hasOpenDeviceSession: clonedFrozenSeed.hasOpenDeviceSession,
            hasLinkedEnvironments: clonedFrozenSeed.hasLinkedEnvironments,
          });
        }
        return makeProviderThread({
          idAllocator,
          providerInstanceId: adapterOptions.instanceId,
          appThreadId: forkInput.targetThreadId,
          ownerNodeId: forkInput.ownerNodeId ?? null,
          providerSessionId: input.providerSessionId,
          nativeThreadId: forked.sessionId,
          forkedFrom: {
            providerThreadId: forkInput.sourceProviderThread.id,
            ...(forkInput.providerTurnId === undefined
              ? {}
              : { providerTurnId: forkInput.providerTurnId }),
          },
          ...(forked.headMessageId === undefined &&
          claudeAttachmentBudget === undefined &&
          clonedFrozenSeed === undefined
            ? {}
            : {
                nativeMetadata: {
                  ...(forked.headMessageId === undefined
                    ? {}
                    : { forkHeadMessageId: forked.headMessageId }),
                  ...(claudeAttachmentBudget === undefined ? {} : { claudeAttachmentBudget }),
                  ...(clonedFrozenSeed === undefined
                    ? {}
                    : { claudeFrozenPromptSeed: clonedFrozenSeed }),
                },
              }),
          now,
        });
      },
      (effect, forkInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: forkInput.sourceProviderThread.id,
                cause,
              }),
          ),
        ),
    );
  return { ensureThread, resumeThread, readThreadSnapshot, rollbackThread, forkThread } as const;
}

export type ClaudeThreadHistoryRuntime = ReturnType<typeof makeClaudeThreadHistoryRuntime>;
