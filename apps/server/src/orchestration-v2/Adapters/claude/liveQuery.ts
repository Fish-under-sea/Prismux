import type {
  ContextInjectionMcpServerEntry,
  ContextInjectionSkillEntry,
} from "@prismux/provider-core/server/contextInjectionTracker";
import { claudeTaskOutputRoot } from "../ClaudeTaskOutputTail.ts";
import {
  claudeLedgerDelta,
  claudeModelLedger,
  claudeReportedContextWindows,
} from "../../../provider/ClaudeTurnTokenUsage.ts";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { isDelegatedAppThread } from "@prismux/core-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { readClaudeLaunchArgSettings } from "../../../provider/Drivers/ClaudeLaunchArgSettings.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../../claudeModelOptions.ts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeApprovals } from "./approvals.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeLiveQueryContext } from "./turnContext.ts";
import type { ClaudeMessageRouting } from "./messageRouting.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeToolCalls } from "./toolCalls.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";
import {
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  type ClaudeQueryStreamExit,
} from "./queryProtocol.ts";
import {
  claudeLiveSelectionFlagSettings,
  claudeMcpQueryOverrides,
  canApplyClaudeSelectionLive,
  readClaudeAppendSystemPromptFile,
  makeClaudeQueryOptions,
  claudeQueryEnvironment,
  CLAUDE_CODE_PRESET_TOOLS,
} from "./queryOptions.ts";
import { getNativeConversationHeadId } from "./threadHistory.ts";
import { isClaudeConversationNotFound } from "./queryErrors.ts";
import { isClaudeProviderContinuationTurn } from "./promptLifecycle.ts";
import {
  sandboxPolicyKindForClaudeRuntimePolicy,
  claudeEffectiveQueryPolicyKey,
  claudeSdkLaunchArgSettings,
} from "./runtimePolicy.ts";

export function makeClaudeLiveQuery({
  adapterEnvironment: {
    routeModelCatalog,
    modelCatalog,
    mcpSessions,
    adapterOptions,
    fileSystem,
    path,
    resolveToolSearchOverride,
    attachmentsDir,
    resolveSubagentPromptCacheTtl,
    queryRunner,
    hostPlatform,
    hostUserId,
    sdkInitBuiltinToolsByNativeThread,
    sdkInitMcpServersByNativeThread,
    sdkInitSkillsByNativeThread,
    reportedContextWindows,
  },
  sessionState: {
    queryPolicyForTurn,
    runPromise,
    goalsByNativeThread,
    queryContext,
    clearedNativeSessions,
    openedNativeThreads,
    frozenSystemPromptSeedByNativeThread,
    promptSuggestionsEnabled,
    input,
    appliedSessionTitles,
    sessionSubagentsByTaskId,
    sdkMessageLock,
    resultLedgerUsage,
    resultsReportingNewContextWindow,
    activeTurn,
    missingNativeThreads,
    sessionScope,
  },
  turnEvents: { emitObservedContextInjections },
  backgroundTasks: {
    liveProcessRunsBackgroundWork,
    clearWakeStateForNativeThread,
    resetBackgroundTaskStateForNativeThreadProcess,
  },
  toolCalls: { endSubagentCallsOfClosedQuery },
  turnFinalization: { finalizeActiveTurnAfterQueryExit, endSubagentsOfReplacedQuery },
  messageRouting: { handleSdkMessage, releaseHeldRootFrames },
  approvals: { canUseTool, onUserDialog, onElicitation },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly toolCalls: ClaudeToolCalls;
  readonly turnFinalization: ClaudeTurnFinalization;
  readonly messageRouting: ClaudeMessageRouting;
  readonly approvals: ClaudeApprovals;
}) {
  const routedCatalogFor = (live: ClaudeLiveQueryContext) =>
    routeModelCatalog(modelCatalog.current, live.settingsCwd, live.launchArgSettings);

  const applySelectionLive = Effect.fnUntraced(function* (
    live: ClaudeLiveQueryContext,
    selection: CompiledClaudeModelSelection,
  ) {
    // Preserve launcher-selected models unless the model changed or a failed update left it unknown.
    yield* (
      live.selection.queryIdentity === "" || live.selection.apiModelId !== selection.apiModelId
        ? live.query.setModel(selection.apiModelId)
        : Effect.void
    ).pipe(
      Effect.andThen(live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(selection))),
      Effect.tapError(() =>
        Effect.sync(() => {
          live.selection = { ...live.selection, queryIdentity: "" };
        }),
      ),
    );
    live.selection = selection;
  });

  const openQuery = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    nativeThreadId: string,
    queryPolicy: Effect.Success<ReturnType<typeof queryPolicyForTurn>>,
  ) {
    const mcpSession = yield* mcpSessions.read(turnInput.threadId);
    // Claude Code defers its goal Stop hook only for its own background tasks, so a goal
    // re-prompts in a loop while T3 work that will wake this thread is still running.
    const onStop: HookCallback = () =>
      runPromise(
        Effect.gen(function* () {
          if (goalsByNativeThread.get(nativeThreadId)?.status !== "active") return {};
          const pendingWake = (yield* mcpSessions.read(turnInput.threadId))?.hasPendingWake;
          return pendingWake !== undefined && (yield* pendingWake) ? { continue: false } : {};
        }),
      );
    const mcpOverrides = claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox:
        sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
      ...(queryPolicy.allowedTools === undefined ? {} : { allowedTools: queryPolicy.allowedTools }),
    });
    const queryPolicyKey = claudeEffectiveQueryPolicyKey(
      queryPolicy,
      mcpOverrides,
      turnInput.runtimePolicy.workspace,
    );
    const resumeSessionAt = yield* getNativeConversationHeadId(turnInput.providerThread);
    const existing = yield* Ref.get(queryContext);
    // Continuations drain existing output without prompting; retain the live process regardless of selection.
    if (
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      !existing.stopping &&
      isClaudeProviderContinuationTurn(turnInput)
    ) {
      return existing;
    }
    const reuseLaunchSettings =
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping;
    const readLaunchSettings = readClaudeLaunchArgSettings({
      settings: adapterOptions.settings,
      cwd: turnInput.runtimePolicy.cwd,
      fileSystem,
      path,
    });
    let launchArgSettings = reuseLaunchSettings
      ? existing.launchArgSettings
      : yield* readLaunchSettings;
    let catalog = yield* routeModelCatalog(
      modelCatalog.current,
      turnInput.runtimePolicy.cwd,
      launchArgSettings,
    );
    let compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
    if (
      !turnInput.resume &&
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping &&
      existing.selection.queryIdentity !== compiledSelection.queryIdentity &&
      canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&
      (existing.selection.apiModelId === compiledSelection.apiModelId ||
        existing.openedPermissionMode === queryPolicy.permissionMode)
    ) {
      yield* applySelectionLive(existing, compiledSelection);
    }
    if (
      !turnInput.resume &&
      existing !== null &&
      existing.nativeThreadId === nativeThreadId &&
      existing.queryPolicyKey === queryPolicyKey &&
      !existing.stopping &&
      existing.selection.queryIdentity === compiledSelection.queryIdentity
    ) {
      // A denied ExitPlanMode leaves Claude in plan mode. Restore only from plan:
      // Auto/default may reflect a policy restriction that forbids restoring bypass.
      if (existing.permissionMode === "plan" && existing.openedPermissionMode !== "plan") {
        existing.permissionMode = yield* existing.query
          .setPermissionMode(existing.openedPermissionMode)
          .pipe(
            Effect.as(existing.openedPermissionMode),
            Effect.catchTags({
              ClaudeAgentSdkQueryRunnerError: (error) =>
                existing.openedPermissionMode === "bypassPermissions"
                  ? existing.query.setPermissionMode("default").pipe(Effect.as("default" as const))
                  : Effect.fail(error),
            }),
          );
      }
      return existing;
    }

    // Replacing this thread's process kills its background work, even with a new native identity.
    if (
      existing !== null &&
      (existing.nativeThreadId === nativeThreadId ||
        existing.lastTurn?.input.threadId === turnInput.threadId) &&
      !existing.stopping &&
      (yield* liveProcessRunsBackgroundWork(existing))
    ) {
      return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
    }

    if (reuseLaunchSettings) {
      launchArgSettings = yield* readLaunchSettings;
      catalog = yield* routeModelCatalog(
        modelCatalog.current,
        turnInput.runtimePolicy.cwd,
        launchArgSettings,
      );
      compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
    }

    // Read before closing the live process so a bad path leaves it running.
    const [appendSystemPromptFileText, toolSearchOverride] = yield* Effect.all(
      [
        readClaudeAppendSystemPromptFile({
          settings: adapterOptions.settings,
          cwd: turnInput.runtimePolicy.cwd,
          fileSystem,
          path,
        }),
        resolveToolSearchOverride(turnInput.runtimePolicy.cwd, launchArgSettings),
      ],
      { concurrency: "unbounded" },
    );
    const closedExistingNativeThreadId = existing !== null ? existing.nativeThreadId : null;
    clearedNativeSessions.delete(nativeThreadId);
    if (existing !== null) {
      existing.stopping = true;
      yield* existing.query.close.pipe(Effect.ignore);
      if (existing.nativeThreadId !== nativeThreadId) {
        yield* clearWakeStateForNativeThread(existing.nativeThreadId);
        yield* resetBackgroundTaskStateForNativeThreadProcess(existing.nativeThreadId, {
          status: "idle",
        });
      }
    }

    const openedWithResume = (yield* Ref.get(openedNativeThreads)).has(nativeThreadId);
    // Idle release loses openedNativeThreads; persisted turns still require resume to avoid "already in use".
    const hasPersistedProviderTurn =
      turnInput.nativeThreadHasTurns ?? turnInput.providerTurnOrdinal > 1;
    const shouldResume =
      resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
    const existingSeed =
      frozenSystemPromptSeedByNativeThread.get(nativeThreadId) ??
      turnInput.providerThread.nativeMetadata?.claudeFrozenPromptSeed;
    const stablePromptSeed =
      existingSeed !== undefined
        ? {
            prompt: existingSeed.prompt,
            hasOpenPreview: existingSeed.hasOpenPreview,
            hasOpenDeviceSession: existingSeed.hasOpenDeviceSession,
            hasLinkedEnvironments: existingSeed.hasLinkedEnvironments,
          }
        : shouldResume
          ? {
              // On cold process restart resume without persisted metadata, avoid mutating
              // `systemPrompt.append` from ephemeral per-turn user keywords.
              prompt: undefined,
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
    if (!frozenSystemPromptSeedByNativeThread.has(nativeThreadId)) {
      frozenSystemPromptSeedByNativeThread.set(nativeThreadId, stablePromptSeed);
      if (frozenSystemPromptSeedByNativeThread.size > 256) {
        const oldest = frozenSystemPromptSeedByNativeThread.keys().next().value;
        if (oldest !== undefined) frozenSystemPromptSeedByNativeThread.delete(oldest);
      }
    }
    const queryOptions = makeClaudeQueryOptions({
      modelSelection: turnInput.modelSelection,
      modelCatalog: catalog,
      nativeThreadId,
      title: turnInput.appThread.title,
      resume: shouldResume,
      ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
      cwd: turnInput.runtimePolicy.cwd,
      interactionMode: turnInput.runtimePolicy.interactionMode,
      managedArtifactRoots: turnInput.runtimePolicy.managedArtifactRoots,
      ...(turnInput.runtimePolicy.workspace === undefined
        ? {}
        : { workspace: turnInput.runtimePolicy.workspace }),
      attachmentsDir,
      settings: adapterOptions.settings,
      // Delegated threads have no one typing, so they never ask for suggestions.
      promptSuggestions:
        !isDelegatedAppThread(turnInput.appThread) && (yield* promptSuggestionsEnabled),
      ...(launchArgSettings === undefined
        ? {}
        : { sdkSettings: claudeSdkLaunchArgSettings(launchArgSettings) }),
      environment: claudeQueryEnvironment(
        adapterOptions.environment,
        turnInput.appThread,
        turnInput.appThread.lineage.relationshipToParent === "subagent"
          ? yield* resolveSubagentPromptCacheTtl(turnInput.runtimePolicy.cwd)
          : undefined,
        shouldResume,
      ),
      tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
      ...(mcpOverrides.allowedTools === undefined
        ? {}
        : { allowedTools: mcpOverrides.allowedTools }),
      ...(mcpOverrides.mcpServers === undefined ? {} : { mcpServers: mcpOverrides.mcpServers }),
      deviceToolsAvailable: mcpSession?.capabilities?.has("device") === true,
      ...(stablePromptSeed.prompt !== undefined ? { prompt: stablePromptSeed.prompt } : {}),
      isSubagent: turnInput.appThread.lineage.relationshipToParent === "subagent",
      hasOpenPreview: stablePromptSeed.hasOpenPreview,
      hasOpenDeviceSession: stablePromptSeed.hasOpenDeviceSession,
      hasLinkedEnvironments: stablePromptSeed.hasLinkedEnvironments,
      permissionMode: queryPolicy.permissionMode,
      ...(queryPolicy.allowDangerouslySkipPermissions === undefined
        ? {}
        : {
            allowDangerouslySkipPermissions: queryPolicy.allowDangerouslySkipPermissions,
          }),
      canUseTool,
      onUserDialog,
      onElicitation,
      onStop,
      supportedDialogKinds: ["resume_return"],
      ...(appendSystemPromptFileText === undefined ? {} : { appendSystemPromptFileText }),
      ...(toolSearchOverride === undefined ? {} : { toolSearchOverride }),
    });
    const resolvedTurnCwd = yield* fileSystem
      .realPath(turnInput.runtimePolicy.cwd ?? ".")
      .pipe(Effect.orElseSucceed(() => turnInput.runtimePolicy.cwd));
    const openQueryRuntime = queryRunner.open({
      threadId: turnInput.threadId,
      providerSessionId: input.providerSessionId,
      options: queryOptions,
      ...(turnInput.resume ? { resume: true } : {}),
    });
    // The SDK spawns the CLI per turn, so only the open waits for a provider update.
    const querySession = yield* (
      adapterOptions.installationGate === undefined
        ? openQueryRuntime
        : adapterOptions.installationGate.execute(adapterOptions.instanceId, openQueryRuntime)
    ).pipe(
      Effect.onError(() =>
        closedExistingNativeThreadId === nativeThreadId
          ? Effect.gen(function* () {
              yield* clearWakeStateForNativeThread(nativeThreadId);
              yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                status: "idle",
              });
            })
          : Effect.void,
      ),
    );
    // Mark only successful opens; retries must not resume sessions that failed to create.
    yield* Ref.update(openedNativeThreads, (current) => {
      if (current.has(nativeThreadId)) {
        return current;
      }
      const updated = new Set(current);
      updated.add(nativeThreadId);
      return updated;
    });
    // A new session's spawn applied this turn's title. A resume keeps the session's stored
    // title, so the last applied one stays authoritative until a turn compares again.
    if (!shouldResume) {
      appliedSessionTitles.set(nativeThreadId, turnInput.appThread.title);
    }
    yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
      status: "active",
    });
    const closed = yield* Deferred.make<void, never>();
    const context: ClaudeLiveQueryContext = {
      queryPolicy,
      nativeThreadId,
      settingsCwd: turnInput.runtimePolicy.cwd,
      launchArgSettings,
      query: querySession,
      queryPolicyKey,
      selection: compiledSelection,
      closed,
      lastTurn: null,
      promptEchoMode: "unknown",
      openedPermissionMode: queryOptions.permissionMode,
      receivedInit: false,
      checkMcpSignIns: false,
      capabilities: new Set(),
      claudeCodeVersion: undefined,
      permissionMode: queryOptions.permissionMode,
      stopping: false,
      exitCause: undefined,
      handedOffSubagents: new Set(),
      subagentsFromEarlierProcesses: new Set(
        [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
          (subagent) => subagent.task.status === "running",
        ),
      ),
      modelLedger: new Map(),
      taskOutputRoot: claudeTaskOutputRoot(
        adapterOptions.environment,
        path,
        resolvedTurnCwd,
        hostPlatform,
        hostUserId,
      ),
    };
    // One step, so the replaced process cannot exit between the install and the handoff.
    yield* Ref.update(queryContext, (replaced) => {
      if (replaced !== null) {
        replaced.handedOffSubagents = new Set(
          [...context.subagentsFromEarlierProcesses].filter(
            (subagent) => !replaced.subagentsFromEarlierProcesses.has(subagent),
          ),
        );
      }
      return context;
    });
    yield* querySession.messages.pipe(
      Stream.runForEach((message) =>
        sdkMessageLock.withPermits(1)(
          Effect.suspend(() => {
            let firstInit = false;
            if (message.type === "system" && message.subtype === "init" && !context.receivedInit) {
              firstInit = true;
              context.openedPermissionMode = message.permissionMode ?? context.openedPermissionMode;
              context.receivedInit = true;
              context.capabilities = new Set(message.capabilities ?? []);
              context.claudeCodeVersion = message.claude_code_version;
            }
            let sdkInitSkills: ReadonlyArray<ContextInjectionSkillEntry> | undefined;
            let sdkInitMcpServers: ReadonlyArray<ContextInjectionMcpServerEntry> | undefined;
            let sdkInitBuiltinTools: ReadonlyArray<string> | undefined;
            if (message.type === "system" && message.subtype === "init") {
              // Recorded frames from older CLIs can omit the list.
              const rawMcpServers = message.mcp_servers ?? [];
              context.checkMcpSignIns = rawMcpServers.some(
                (server) =>
                  (server.status === "pending" || server.status === "needs-auth") &&
                  // claude.ai connectors the user never connected need a sign-in too.
                  !server.name.startsWith("claude.ai "),
              );
              const toolsByMcpServer = new Map<string, Array<string>>();
              const builtinTools: Array<string> = [];
              const rawTools = (message as { readonly tools?: unknown }).tools;
              if (Array.isArray(rawTools)) {
                for (const toolEntry of rawTools) {
                  const toolName =
                    typeof toolEntry === "string"
                      ? toolEntry.trim()
                      : typeof toolEntry === "object" &&
                          toolEntry !== null &&
                          typeof (toolEntry as { readonly name?: unknown }).name === "string"
                        ? (toolEntry as { readonly name: string }).name.trim()
                        : "";
                  if (toolName.length === 0) continue;
                  if (!toolName.startsWith("mcp__")) {
                    builtinTools.push(toolName);
                    continue;
                  }
                  const rest = toolName.slice("mcp__".length);
                  const sepIdx = rest.indexOf("__");
                  const serverName = sepIdx > 0 ? rest.slice(0, sepIdx) : rest;
                  const bareTool = sepIdx > 0 ? rest.slice(sepIdx + 2) : toolName;
                  if (serverName.length === 0) continue;
                  const list = toolsByMcpServer.get(serverName) ?? [];
                  list.push(bareTool);
                  toolsByMcpServer.set(serverName, list);
                }
              }
              if (builtinTools.length > 0) {
                sdkInitBuiltinTools = builtinTools;
                sdkInitBuiltinToolsByNativeThread.set(context.nativeThreadId, builtinTools);
              }
              const mcpEntries: Array<ContextInjectionMcpServerEntry> = [];
              const seenMcpNames = new Set<string>();
              for (const server of rawMcpServers) {
                const name = server.name.trim();
                if (name.length === 0) continue;
                seenMcpNames.add(name);
                const toolNames = toolsByMcpServer.get(name);
                mcpEntries.push({
                  name,
                  status: server.status,
                  ...(toolNames && toolNames.length > 0 ? { toolNames } : {}),
                });
              }
              for (const [serverName, toolNames] of toolsByMcpServer.entries()) {
                if (seenMcpNames.has(serverName)) continue;
                mcpEntries.push({ name: serverName, toolNames });
              }
              if (mcpEntries.length > 0) {
                sdkInitMcpServers = mcpEntries;
                sdkInitMcpServersByNativeThread.set(context.nativeThreadId, mcpEntries);
              }
              const rawSkills = (message as { readonly skills?: unknown }).skills;
              if (Array.isArray(rawSkills) && rawSkills.length > 0) {
                const extracted: Array<ContextInjectionSkillEntry> = [];
                for (const entry of rawSkills) {
                  if (typeof entry === "string" && entry.trim().length > 0) {
                    extracted.push({ name: entry.trim() });
                  } else if (typeof entry === "object" && entry !== null) {
                    const rec = entry as Record<string, unknown>;
                    const name = typeof rec.name === "string" ? rec.name.trim() : "";
                    if (name.length > 0) {
                      const description =
                        typeof rec.description === "string" ? rec.description.trim() : undefined;
                      extracted.push({
                        name,
                        ...(description ? { description } : {}),
                      });
                    }
                  }
                }
                if (extracted.length > 0) {
                  sdkInitSkills = extracted;
                  sdkInitSkillsByNativeThread.set(context.nativeThreadId, extracted);
                }
              }
            }
            if (
              message.type === "system" &&
              message.subtype === "init" &&
              message.session_id.length > 0 &&
              message.session_id !== context.nativeThreadId
            ) {
              clearedNativeSessions.set(context.nativeThreadId, message.session_id);
              if (sdkInitSkills !== undefined) {
                sdkInitSkillsByNativeThread.set(message.session_id, sdkInitSkills);
              }
              if (sdkInitMcpServers !== undefined) {
                sdkInitMcpServersByNativeThread.set(message.session_id, sdkInitMcpServers);
              }
              if (sdkInitBuiltinTools !== undefined) {
                sdkInitBuiltinToolsByNativeThread.set(message.session_id, sdkInitBuiltinTools);
              }
            }
            if (
              message.type === "system" &&
              (message.subtype === "init" || message.subtype === "status") &&
              message.permissionMode !== undefined
            ) {
              context.permissionMode = message.permissionMode;
            }
            if (message.type === "result") {
              const ledger = claudeModelLedger(message.modelUsage);
              const growth = claudeLedgerDelta(context.modelLedger, ledger);
              if (growth !== undefined) resultLedgerUsage.set(message, growth);
              // A ledger that went backwards cannot anchor the next turn's growth.
              context.modelLedger =
                growth === undefined && context.modelLedger !== undefined ? undefined : ledger;
              for (const [model, window] of claudeReportedContextWindows(message.modelUsage)) {
                if (reportedContextWindows.get(model) === window) continue;
                reportedContextWindows.set(model, window);
                resultsReportingNewContextWindow.add(message);
              }
            }
            const emitInitContextInjections =
              sdkInitSkills === undefined && sdkInitMcpServers === undefined
                ? Effect.void
                : Effect.gen(function* () {
                    const current = yield* Ref.get(activeTurn);
                    if (
                      current === null ||
                      current.nativeThreadId !== context.nativeThreadId ||
                      isClaudeProviderContinuationTurn(current.input) ||
                      current.input.resume ||
                      current.input.restartContinuationOfRunId !== undefined
                    ) {
                      return;
                    }
                    yield* emitObservedContextInjections(current);
                  });
            const handled = emitInitContextInjections.pipe(
              Effect.andThen(handleSdkMessage({ query: querySession, message })),
            );
            const reportedCwd = turnInput.runtimePolicy.cwd;
            if (!firstInit || reportedCwd === null || !adapterOptions.onSessionInit) {
              return handled;
            }
            return adapterOptions.onSessionInit(reportedCwd).pipe(Effect.andThen(handled));
          }),
        ),
      ),
      Effect.exit,
      Effect.flatMap(
        Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
          if (exit._tag === "Failure") {
            context.exitCause = exit.cause;
            if (isClaudeConversationNotFound(exit.cause)) {
              missingNativeThreads.add(context.nativeThreadId);
            }
          }
          const heldContext = yield* Ref.get(activeTurn);
          if (
            (yield* Ref.get(queryContext))?.query === querySession &&
            heldContext !== null &&
            heldContext.heldRootFrames.length > 0
          ) {
            yield* releaseHeldRootFrames(heldContext);
          }
          const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === querySession ? [true, null] : [false, current],
          );
          if (ownsLiveQuery) {
            yield* finalizeActiveTurnAfterQueryExit(
              context,
              exit._tag === "Failure" ? exit.cause : undefined,
            );
            yield* endSubagentCallsOfClosedQuery(
              context.nativeThreadId,
              context.stopping ? "interrupted" : "failed",
            );
          } else {
            yield* endSubagentsOfReplacedQuery(context);
          }
        }),
      ),
      Effect.ensuring(Deferred.succeed(closed, undefined)),
      Effect.forkIn(sessionScope),
    );
    return context;
  });
  return { openQuery, routedCatalogFor, applySelectionLive } as const;
}

export type ClaudeLiveQuery = ReturnType<typeof makeClaudeLiveQuery>;
