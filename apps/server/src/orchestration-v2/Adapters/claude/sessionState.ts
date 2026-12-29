import { SessionCommandPrefixAllowlist } from "@prismux/core-shared/commandPrefixAllowlist";
import type { WorkflowAgentMetadata } from "../../workflowAgentAnswers.ts";
import type { WorkflowAgentTranscriptCursor } from "../../workflowAgentTranscript.ts";
import type { ClaudeLedgerUsage } from "../../../provider/ClaudeTurnTokenUsage.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ProviderGoal,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Subagent,
  ProviderRequestKind,
  ProviderThreadId,
  ThreadId,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { BackgroundWorkReport } from "@prismux/provider-core/server/notification";
import type {
  ActiveClaudeTurnContext,
  ActiveClaudeToolCall,
  ClaudeLiveQueryContext,
  ActiveClaudeProviderRetry,
  ActiveClaudeSubagent,
} from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeTaskList } from "./taskList.ts";
import type { PendingClaudeRuntimeRequest } from "./permissions.ts";
import type { PendingClaudeSubagentLaunch } from "./subagentLaunch.ts";
import type { makeClaudeAttachmentBudget } from "./attachments.ts";
import { providerSession } from "./capabilities.ts";
import {
  type ClaudeBypassAvailability,
  permissionModeForClaudeRuntimePolicy,
  claudeRuntimeQueryPolicyForRuntimePolicy,
} from "./runtimePolicy.ts";

export const makeClaudeSessionState = Effect.fnUntraced(function* (
  { adapterOptions, resolveBypassAvailability }: ClaudeAdapterEnvironment,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
  const sessionScope = yield* Effect.scope;
  const now = yield* DateTime.now;
  const session = providerSession({
    providerSessionId: input.providerSessionId,
    providerInstanceId: adapterOptions.instanceId,
    cwd: input.runtimePolicy.cwd,
    model: input.modelSelection.model,
    now,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const activeTurn = yield* Ref.make<ActiveClaudeTurnContext | null>(null);
  const taskOutputTails = new Map<
    string,
    { readonly fiber: Fiber.Fiber<void>; readonly stop: Deferred.Deferred<void> }
  >();
  // Waits for the tail's last read so its output lands before the call settles.
  const stopTaskOutputTail = (toolUseId: string) =>
    Effect.suspend(() => {
      const tail = taskOutputTails.get(toolUseId);
      if (tail === undefined) return Effect.void;
      taskOutputTails.delete(toolUseId);
      return Deferred.succeed(tail.stop, undefined).pipe(
        Effect.andThen(Fiber.await(tail.fiber)),
        Effect.asVoid,
      );
    });
  const sdkMessageLock = yield* Semaphore.make(1);
  // Members can finish after the launching turn; retain state to emit each transition once.
  const workflowMemberStates = yield* Ref.make(
    new Map<
      string,
      {
        readonly status: OrchestrationV2Subagent["status"];
        readonly attempt: number;
        readonly transcriptReadAttempts: number;
        readonly finalTranscriptRead: boolean;
        readonly agentId: string | undefined;
        readonly transcriptCursor: WorkflowAgentTranscriptCursor;
        readonly transcriptMetadata: WorkflowAgentMetadata;
        readonly nextItemOrdinal: number;
        readonly toolCalls: Map<string, ActiveClaudeToolCall>;
        readonly textShown: boolean;
        readonly turnEnded: boolean;
        readonly resultShown: boolean;
        readonly result: string | undefined;
        readonly label: string;
        readonly prompt: string;
        readonly model: string;
        readonly createdAt: DateTime.Utc;
        readonly startedAt: DateTime.Utc | null;
        readonly completedAt: DateTime.Utc | null;
      }
    >(),
  );
  const interruptedTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
  const steeredTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
  const queryContext = yield* Ref.make<ClaudeLiveQueryContext | null>(null);
  // Wake buffers replay result frames, so ledger growth is measured once on arrival.
  const resultLedgerUsage = new WeakMap<SDKMessage, ClaudeLedgerUsage>();
  const resultsReportingNewContextWindow = new WeakSet<SDKMessage>();
  // A worktree handoff changes the project settings even within one session.
  let bypassCache: { cwd: string | null; availability: ClaudeBypassAvailability } | null = null;
  const queryPolicyForTurn = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    if (permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions") {
      return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
    }
    const cwd = turnInput.runtimePolicy.cwd;
    if (bypassCache === null || bypassCache.cwd !== cwd) {
      const resolved = yield* resolveBypassAvailability(cwd).pipe(Effect.option);
      if (Option.isNone(resolved)) {
        return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy, {
          bypassDisabled: true,
          autoDisabled: false,
        });
      }
      bypassCache = { cwd, availability: resolved.value };
    }
    return claudeRuntimeQueryPolicyForRuntimePolicy(
      turnInput.runtimePolicy,
      bypassCache.availability,
    );
  });
  const openedNativeThreads = yield* Ref.make(new Set<string>());
  // Freeze Turn-1 system-prompt intent inputs per native thread so resumed Claude turns
  // preserve byte-identical `systemPrompt.append` and never drop Prompt Cache to 0%.
  const frozenSystemPromptSeedByNativeThread = new Map<
    string,
    {
      readonly prompt: string | undefined;
      readonly hasOpenPreview: boolean;
      readonly hasOpenDeviceSession: boolean;
      readonly hasLinkedEnvironments: boolean;
    }
  >();
  // Sessions Claude Code reported gone on resume; resumeThread fails them into a fresh session.
  const missingNativeThreads = new Set<string>();
  const pdfBudgets = new Map<string, ReturnType<typeof makeClaudeAttachmentBudget>>();
  // MCP app notes already in each native session's history, by key. Cleared when it compacts.
  const deliveredAppContext = new Map<string, ReadonlyMap<string, string>>();
  const latestPlanByKind = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact>());
  // Claude 5 task tools edit one list per native session, across turns.
  const taskListsByNativeThread = yield* Ref.make(new Map<string, ClaudeTaskList | undefined>());
  const planIdsByNativeItem = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());
  const providerRetries = yield* Ref.make(
    new Map<OrchestrationV2ProviderTurn["id"], ActiveClaudeProviderRetry>(),
  );
  const pendingRuntimeRequests = yield* Ref.make(new Map<string, PendingClaudeRuntimeRequest>());
  const mcpElicitationSessionGrants = yield* Ref.make(new Set<string>());
  const sessionApprovedRequestKinds = yield* Ref.make(new Set<ProviderRequestKind>());
  const sessionCommandPrefixes = new SessionCommandPrefixAllowlist();
  // Background local_bash tasks can trigger wake turns on the query stream with no active provider turn.
  const lastTurnRouteByNativeThread = yield* Ref.make(
    new Map<string, { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId }>(),
  );
  const pendingBackgroundTasksByNativeThread = yield* Ref.make(
    new Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>(),
  );
  // Survives roster REPLACE levels, which rebuild every entry without the agent's mark.
  const awaitedBackgroundTasksByNativeThread = yield* Ref.make(new Map<string, Set<string>>());
  // Wake eligibility is separate from the Waiting roster. It survives empty
  // background_tasks_changed levels (SDK: empty level can precede task_notification) and
  // is consumed when the first idle notification is buffered/offered so duplicates cannot
  // re-buffer.
  const wakeEligibleBackgroundTasksByNativeThread = yield* Ref.make(new Map<string, Set<string>>());
  const opaqueBackgroundTaskReplayTombstonesByNativeThread = yield* Ref.make(
    new Map<string, Set<string>>(),
  );
  const lastProviderThreadByNativeThread = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThread>(),
  );
  const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
  // The title T3 last applied to each native session, so a turn renames it only when the
  // thread title changed. A native `/rename` T3 never applied survives later turns.
  const appliedSessionTitles = new Map<string, string>();
  const goalCheckedTurns = new Set<string>();
  // Background subagents can finish after root settlement; retain their registry for wake evidence and hydration.
  const sessionSubagentsByTaskId = yield* Ref.make(new Map<string, ActiveClaudeSubagent>());
  const sessionSubagentTaskIdsByToolUseId = yield* Ref.make(new Map<string, string>());
  // Claude may never answer a background move; later steers must wait on the same request.
  const backgroundMovesByToolUseId = new Map<string, Fiber.Fiber<void>>();
  const subagentToolCalls = new Map<string, ActiveClaudeToolCall>();
  const pendingSubagentLaunchesByToolUseId = new Map<string, PendingClaudeSubagentLaunch>();
  const settledTurnByNativeThread = new Map<string, ActiveClaudeTurnContext>();
  const subagentStopOutcomes = new Map<
    string,
    Deferred.Deferred<ProviderAdapter.ProviderAdapterV2SubagentOutcome>
  >();
  // Claude reports a stopped workflow's members as failed; this is the only evidence it was Stop.
  const workflowStopRequestedAt = new Map<string, number>();
  // Buffered idle outcomes must not settle a resumed child again.
  const appliedSubagentOutcomes = new WeakSet<SDKMessage>();
  // Subagent frames can precede the task_started that registers their owner.
  const pendingSubagentFramesByToolUseId = yield* Ref.make(
    new Map<string, ReadonlyArray<SDKMessage>>(),
  );
  // A gateway's relative reset counts from the result's arrival, not its replay.
  const bufferedResultArrivals = new WeakMap<SDKMessage, DateTime.Utc>();
  const wakeBuffers = yield* Ref.make(
    new Map<
      string,
      { readonly messages: ReadonlyArray<SDKMessage>; readonly detail: string | null }
    >(),
  );
  // Wake results lack task ids and can follow queued prompts; retain reports for one user turn.
  // Keep report stamps atomic with turn changes.
  const wakeReportsByNativeThread = yield* Ref.make<{
    readonly userTurns: ReadonlyMap<string, number>;
    readonly reports: ReadonlyMap<
      string,
      ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
    >;
  }>({ userTurns: new Map(), reports: new Map() });
  const backgroundedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Nested subagent completions notify their owner and never wake the root.
  const nestedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Empty roster levels can precede notifications; retain tasks for wake attribution.
  const lastKnownOpaqueTasks = yield* Ref.make(
    new Map<string, OrchestrationV2PendingBackgroundTask>(),
  );
  // Roster entries carry only Claude's task id; the timeline item is keyed by the tool call.
  const toolUseIdsByTaskId = yield* Ref.make(new Map<string, string>());
  const claudeMonitors = yield* Ref.make<{
    readonly calls: ReadonlySet<string>;
    readonly tasks: ReadonlyMap<
      string,
      { readonly toolUseId: string; readonly nativeThreadId: string }
    >;
  }>({ calls: new Set(), tasks: new Map() });
  // ScheduleWakeup reports no background task: its tool result is the only sign that Claude
  // will start a turn by itself, and Claude keeps one pending wakeup per session. It stays
  // out of pendingBackgroundTasksByNativeThread because a wakeup must not refuse a model or
  // mode change; replacing the process cancels it, and that clears this record too.
  const scheduleWakeupCalls = new Set<string>();
  const scheduledWakeupsByNativeThread = new Map<string, number>();
  // Native threads whose current turn Claude started by itself inside the early-fire margin.
  const possibleEarlyWakeNativeThreads = new Set<string>();
  // Turn starts a due or nearly due ScheduleWakeup may have caused.
  const possibleScheduledWakeStarts = new WeakSet<SDKMessage>();
  // A Monitor event wakes Claude with a bare turn and no task_notification frame, so the
  // only evidence is a turn start while a Monitor runs that no ScheduleWakeup explains.
  const monitorEventWakeStarts = new WeakSet<SDKMessage>();
  // `end` is the offered wake's last frame once known: its result, or the last frame a user turn absorbed.
  // A retired latch belongs to a cancelled wake that has not ended; its root frames are dropped until it does.
  // Claude may never open an "unopened" one, so a later task's notification releases it instead.
  const requestedContinuations = yield* Ref.make(
    new Map<
      string,
      {
        readonly token: symbol;
        readonly end: SDKMessage | undefined;
        readonly retired: "unopened" | "opened" | null;
        // Offered as Monitor progress, which starts no delegated follow-up.
        readonly monitorEvent: boolean;
      }
    >(),
  );
  const absorbedWakes = yield* Ref.make(new Set<string>());
  const heldProposedPlansByToolUseId = new Map<string, string>();
  // /clear moves a live process to a new native session; persist that one so a reopen resumes it.
  const clearedNativeSessions = new Map<string, string>();
  const runtimeContext = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(runtimeContext);
  return {
    pdfBudgets,
    appliedSessionTitles,
    frozenSystemPromptSeedByNativeThread,
    clearedNativeSessions,
    events,
    lastProviderThreadByNativeThread,
    activeTurn,
    providerRetries,
    sessionCommandPrefixes,
    nestedSubagentTaskIds,
    wakeReportsByNativeThread,
    claudeMonitors,
    scheduledWakeupsByNativeThread,
    possibleScheduledWakeStarts,
    possibleEarlyWakeNativeThreads,
    scheduleWakeupCalls,
    monitorEventWakeStarts,
    pendingBackgroundTasksByNativeThread,
    lastKnownOpaqueTasks,
    wakeEligibleBackgroundTasksByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    awaitedBackgroundTasksByNativeThread,
    session,
    goalsByNativeThread,
    goalCheckedTurns,
    absorbedWakes,
    wakeBuffers,
    requestedContinuations,
    sessionSubagentsByTaskId,
    sessionSubagentTaskIdsByToolUseId,
    subagentToolCalls,
    interruptedTurns,
    stopTaskOutputTail,
    settledTurnByNativeThread,
    queryContext,
    workflowMemberStates,
    workflowStopRequestedAt,
    input,
    appliedSubagentOutcomes,
    subagentStopOutcomes,
    planIdsByNativeItem,
    latestPlanByKind,
    resultLedgerUsage,
    deliveredAppContext,
    sessionScope,
    bufferedResultArrivals,
    lastTurnRouteByNativeThread,
    sdkMessageLock,
    toolUseIdsByTaskId,
    taskOutputTails,
    pendingSubagentLaunchesByToolUseId,
    backgroundedSubagentTaskIds,
    heldProposedPlansByToolUseId,
    taskListsByNativeThread,
    resultsReportingNewContextWindow,
    steeredTurns,
    pendingSubagentFramesByToolUseId,
    pendingRuntimeRequests,
    sessionApprovedRequestKinds,
    runPromise,
    mcpElicitationSessionGrants,
    queryPolicyForTurn,
    openedNativeThreads,
    promptSuggestionsEnabled,
    missingNativeThreads,
    backgroundMovesByToolUseId,
  } as const;
});

export type ClaudeSessionState = Effect.Success<ReturnType<typeof makeClaudeSessionState>>;
