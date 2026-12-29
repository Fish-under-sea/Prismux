import { revertCodexThread } from "../../../provider/CodexThreadRevert.ts";
import { historyResponseItems } from "@prismux/provider-core/server/handoffBudget";
import type { OrchestrationV2ProviderThread } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexNativeTurns } from "./nativeTurns.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexThreadRuntimeParams } from "./threadSettings.ts";
import {
  getNativeThreadId,
  codexTimestamp,
  isCodexActiveWriterError,
  CODEX_THREAD_IN_USE_MESSAGE,
} from "./protocol.ts";
import {
  providerThreadFromCodexThread,
  decodeCodexResumeMetadata,
  resolveCodexRollbackTurnCount,
  readCodexThreadHistoryMetadata,
  resolveCodexForkBoundary,
} from "./threadHistory.ts";

export function makeCodexThreadHistoryRuntime({
  adapterEnvironment: { mcpSessions, idAllocator, adapterOptions, readMcpSession },
  connection: {
    rejectIfRetired,
    ensureInitialized,
    readStdioMcpServers,
    client,
    input,
    withAppServerDeadline,
    frozenContextIntentByThread,
  },
  sessionState: { rootProviderThreads, turnTokenUsageByThread },
  turnRegistration: { goalUpdatesHeld, releaseGoalUpdates },
  nativeTurns: { resumeNativeThread },
}: {
  readonly adapterEnvironment: CodexAdapterEnvironment;
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly turnRegistration: CodexTurnRegistration;
  readonly nativeTurns: CodexNativeTurns;
}) {
  const ensureThread: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"]
  > = (threadInput) =>
    rejectIfRetired.pipe(
      Effect.andThen(ensureInitialized),
      Effect.andThen(
        Effect.all([
          mcpSessions.read(threadInput.threadId),
          readStdioMcpServers(threadInput.runtimePolicy.cwd),
        ]),
      ),
      Effect.flatMap(([mcpSession, stdioMcpServers]) =>
        client.request("thread/start", {
          ...codexThreadRuntimeParams({
            threadId: threadInput.threadId,
            mcpSession,
            stdioMcpServers,
            modelSelection: threadInput.modelSelection,
            runtimePolicy: threadInput.runtimePolicy,
          }),
          // Codex tags the child's MCP calls with thread_source "subagent".
          ...(IdAllocator.isDelegatedTaskThread(threadInput.threadId)
            ? { threadSource: "subagent" }
            : {}),
        }),
      ),
      Effect.map((response): OrchestrationV2ProviderThread =>
        providerThreadFromCodexThread({
          appThreadId: threadInput.threadId,
          idAllocator,
          ownerNodeId: null,
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          thread: response.thread,
        }),
      ),
      withAppServerDeadline("thread/start"),
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterEnsureThreadError({
            driver: CODEX_PROVIDER,
            threadId: threadInput.threadId,
            cause,
          }),
      ),
    );

  const resumeThread: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]> =
    Effect.fn("CodexAdapterV2.resumeThread")(
      function* (threadInput) {
        yield* rejectIfRetired;
        const nativeThreadId = yield* getNativeThreadId(threadInput.providerThread);
        const appThreadId = threadInput.threadId ?? threadInput.providerThread.appThreadId;
        const resume = resumeNativeThread(nativeThreadId, {
          excludeTurns: true,
          ...codexThreadRuntimeParams({
            threadId: appThreadId,
            mcpSession: yield* readMcpSession(appThreadId),
            stdioMcpServers: yield* readStdioMcpServers(threadInput.runtimePolicy?.cwd),
            ...(threadInput.modelSelection === undefined
              ? {}
              : { modelSelection: threadInput.modelSelection }),
            ...(threadInput.runtimePolicy === undefined
              ? {}
              : { runtimePolicy: threadInput.runtimePolicy }),
          }),
        });
        // Codex resumes an active goal's turns right after the response; own them before it.
        const previousRoot = rootProviderThreads.get(nativeThreadId);
        rootProviderThreads.set(nativeThreadId, threadInput.providerThread);
        goalUpdatesHeld.add(nativeThreadId);
        const response = yield* ensureInitialized.pipe(
          Effect.andThen(resume),
          withAppServerDeadline("thread/resume"),
          Effect.flatMap(decodeCodexResumeMetadata),
          // Stay registered: a lost or undecodable response may still have resumed the thread.
          Effect.onError(() =>
            Effect.suspend(() => {
              if (previousRoot !== undefined) {
                rootProviderThreads.set(nativeThreadId, previousRoot);
              }
              return releaseGoalUpdates(nativeThreadId);
            }),
          ),
        );
        const resumed = {
          ...threadInput.providerThread,
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          status: "idle",
          nativeThreadRef: {
            driver: CODEX_PROVIDER,
            nativeId: response.thread.id,
            strength: "strong",
          },
          nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
          updatedAt: codexTimestamp(response.thread.updatedAt),
        } satisfies OrchestrationV2ProviderThread;
        rootProviderThreads.set(nativeThreadId, resumed);
        yield* releaseGoalUpdates(nativeThreadId);
        return rootProviderThreads.get(nativeThreadId) ?? resumed;
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isCodexActiveWriterError(cause)
              ? new ProviderAdapter.ProviderAdapterThreadInUseError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: threadInput.providerThread.id,
                  detail: CODEX_THREAD_IN_USE_MESSAGE,
                  cause,
                })
              : new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: CODEX_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
          ),
        ),
    );

  const readThreadSnapshot: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["readThreadSnapshot"]
  > = Effect.fn("CodexAdapterV2.readThreadSnapshot")(
    function* (threadInput) {
      const threadId = yield* getNativeThreadId(threadInput.providerThread);
      const response = yield* ensureInitialized.pipe(
        Effect.andThen(client.request("thread/read", { threadId, includeTurns: true })),
      );
      return {
        providerThread: {
          ...threadInput.providerThread,
          nativeThreadRef: {
            driver: CODEX_PROVIDER,
            nativeId: response.thread.id,
            strength: "strong" as const,
          },
          nativeConversationHeadRef: threadInput.providerThread.nativeConversationHeadRef,
          updatedAt: codexTimestamp(response.thread.updatedAt),
        },
        providerTurns: [],
        messages: [],
        runtimeRequests: [],
        providerPayload: response.thread,
      };
    },
    (effect, threadInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
              driver: CODEX_PROVIDER,
              providerThreadId: threadInput.providerThread.id,
              cause,
            }),
        ),
      ),
  );

  const rollbackThread: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]
  > = Effect.fn("CodexAdapterV2.rollbackThread")(
    function* (threadInput) {
      const threadId = yield* getNativeThreadId(threadInput.providerThread);
      const numTurns = yield* resolveCodexRollbackTurnCount(threadInput);
      const nativeConversationHeadRef =
        threadInput.target.type === "provider_turn"
          ? threadInput.target.providerTurn.nativeTurnRef
          : null;
      if (numTurns === 0) {
        return {
          providerThread: {
            ...threadInput.providerThread,
            nativeConversationHeadRef,
            status: "idle" as const,
          },
          providerTurns: [],
          messages: [],
          runtimeRequests: [],
        };
      }
      const { historyMode, loaded } = yield* ensureInitialized.pipe(
        Effect.andThen(readCodexThreadHistoryMetadata(client.raw, threadId)),
      );
      if (historyMode !== "paginated") {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CODEX_PROVIDER,
          providerThreadId: threadInput.providerThread.id,
          cause: `Cannot roll back Codex thread ${threadId}: the thread uses legacy history, which Codex 0.156 cannot revert.`,
        });
      }
      // thread/revert requires the thread loaded in this app-server; resume after restart or idle release.
      // Like withLoadedThread, resume with the thread's saved model and cwd, not the session's.
      if (!loaded) {
        yield* resumeNativeThread(threadId, {
          excludeTurns: true,
          ...codexThreadRuntimeParams({
            threadId: threadInput.providerThread.appThreadId,
            mcpSession: yield* readMcpSession(threadInput.providerThread.appThreadId),
            stdioMcpServers: yield* readStdioMcpServers(undefined),
          }),
        });
      }
      const response = yield* ensureInitialized.pipe(
        Effect.andThen(revertCodexThread(client, threadId, numTurns)),
      );
      turnTokenUsageByThread.delete(threadId);
      return {
        providerThread: {
          ...threadInput.providerThread,
          nativeThreadRef: {
            driver: CODEX_PROVIDER,
            nativeId: response.thread.id,
            strength: "strong" as const,
          },
          nativeConversationHeadRef,
          status: "idle" as const,
          updatedAt: codexTimestamp(response.thread.updatedAt),
        },
        providerTurns: [],
        messages: [],
        runtimeRequests: [],
        providerPayload: response.thread,
      };
    },
    (effect, threadInput) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: CODEX_PROVIDER,
              providerThreadId: threadInput.providerThread.id,
              cause,
            }),
        ),
      ),
  );

  const forkThread: NonNullable<ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"]> =
    Effect.fn("CodexAdapterV2.forkThread")(
      function* (threadInput) {
        const threadId = yield* getNativeThreadId(threadInput.sourceProviderThread);
        const boundary = yield* resolveCodexForkBoundary(threadInput);
        const fork = client.request("thread/fork", {
          threadId,
          excludeTurns: true,
          ...(boundary.lastTurnId === undefined ? {} : { lastTurnId: boundary.lastTurnId }),
          ...codexThreadRuntimeParams({
            threadId: threadInput.targetThreadId,
            mcpSession: yield* mcpSessions.read(threadInput.targetThreadId),
            stdioMcpServers: yield* readStdioMcpServers(threadInput.runtimePolicy?.cwd),
            ...(threadInput.modelSelection === undefined
              ? {}
              : { modelSelection: threadInput.modelSelection }),
            ...(threadInput.runtimePolicy === undefined
              ? {}
              : { runtimePolicy: threadInput.runtimePolicy }),
          }),
        });
        const response = yield* ensureInitialized.pipe(
          Effect.andThen(
            fork.pipe(
              Effect.catchTags({
                CodexAppServerRequestError: (cause) =>
                  /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(cause.errorMessage)
                    ? client.raw
                        .request("thread/unarchive", { threadId })
                        .pipe(Effect.andThen(fork))
                    : Effect.fail(cause),
              }),
            ),
          ),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: CODEX_PROVIDER,
                providerThreadId: threadInput.sourceProviderThread.id,
                cause,
              }),
          ),
        );
        let forkedThread = response.thread;
        if (boundary.rollbackTurnCount > 0) {
          const { historyMode } = yield* ensureInitialized.pipe(
            Effect.andThen(readCodexThreadHistoryMetadata(client.raw, response.thread.id)),
          );
          if (historyMode !== "paginated") {
            return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: CODEX_PROVIDER,
              providerThreadId: threadInput.sourceProviderThread.id,
              cause: `Cannot fork Codex thread ${threadId} at provider turn ${threadInput.providerTurnId}: the source turn has no native Codex turn reference, and the forked thread uses legacy history which Codex 0.156 cannot revert.`,
            });
          }
          forkedThread = (yield* ensureInitialized.pipe(
            Effect.andThen(
              revertCodexThread(client, response.thread.id, boundary.rollbackTurnCount),
            ),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver: CODEX_PROVIDER,
                  providerThreadId: threadInput.sourceProviderThread.id,
                  cause,
                }),
            ),
          )).thread;
        }
        const inheritedIntent =
          frozenContextIntentByThread.get(threadId) ??
          threadInput.sourceProviderThread.nativeMetadata?.codexFrozenContextIntent;
        const clonedIntent =
          inheritedIntent === undefined
            ? undefined
            : {
                prompt: inheritedIntent.prompt,
                hasOpenPreview: inheritedIntent.hasOpenPreview,
                hasOpenDeviceSession: inheritedIntent.hasOpenDeviceSession,
                hasLinkedEnvironments: inheritedIntent.hasLinkedEnvironments,
              };
        if (clonedIntent !== undefined) {
          frozenContextIntentByThread.set(forkedThread.id, clonedIntent);
        }
        return providerThreadFromCodexThread({
          appThreadId: threadInput.targetThreadId,
          idAllocator,
          ownerNodeId: threadInput.ownerNodeId ?? null,
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          thread: forkedThread,
          ...(clonedIntent === undefined
            ? {}
            : {
                nativeMetadata: {
                  codexFrozenContextIntent: clonedIntent,
                },
              }),
          forkedFrom: {
            providerThreadId: threadInput.sourceProviderThread.id,
            ...(threadInput.providerTurnId === undefined
              ? {}
              : { providerTurnId: threadInput.providerTurnId }),
          },
        });
      },
      (effect, threadInput) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: CODEX_PROVIDER,
                providerThreadId: threadInput.sourceProviderThread.id,
                cause,
              }),
          ),
        ),
    );

  const injectHistory: NonNullable<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["injectHistory"]
  > = Effect.fn("CodexAdapterV2.injectHistory")(
    function* (input) {
      const threadId = yield* getNativeThreadId(input.providerThread);
      return yield* client
        .request("thread/inject_items", {
          threadId,
          items: historyResponseItems(input.messages, input.context),
        })
        .pipe(
          Effect.as(true),
          // Retry only unknown-method errors, which precede history mutation. Transport or payload errors leave delivery ambiguous.
          Effect.catchTags({
            CodexAppServerRequestError: (error) =>
              error.code === -32601 ? Effect.succeed(false) : Effect.fail(error),
          }),
        );
    },
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CODEX_PROVIDER,
          detail: "Failed to inject historical context",
          cause,
        }),
    ),
  );
  return {
    ensureThread,
    resumeThread,
    injectHistory,
    readThreadSnapshot,
    rollbackThread,
    forkThread,
  } as const;
}

export type CodexThreadHistoryRuntime = ReturnType<typeof makeCodexThreadHistoryRuntime>;
