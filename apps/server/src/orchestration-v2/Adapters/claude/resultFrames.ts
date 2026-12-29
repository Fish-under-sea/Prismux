import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import { addClaudeLedgerUsage } from "../../../provider/ClaudeTurnTokenUsage.ts";
import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import {
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
} from "../../../provider/Drivers/ClaudeSkills.ts";
import { claudeRateLimitEventToUpdate } from "../../../provider/claudeUsageLimits.ts";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeBackgroundTasks } from "./backgroundTasks.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeLiveQueryContext, ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeMcpApps } from "./mcpApps.ts";
import type { ClaudeResponseStream } from "./responseStream.ts";
import type { ClaudeSessionState } from "./sessionState.ts";
import type { ClaudeSubagents } from "./subagents.ts";
import type { ClaudeTurnFinalization } from "./turnFinalization.ts";
import type { ClaudeWakeContinuations } from "./wakeContinuations.ts";
import {
  claudeUsageLimitResetAt,
  describeClaudeUsageLimit,
  claudeRewrittenVersion,
  providerFailureFromResult,
  terminalStatusFromResult,
} from "./results.ts";
import {
  isClaudeActiveSteeringAbortResult,
  isClaudeProviderContinuationTurn,
  claudeEchoedPromptUuids,
} from "./promptLifecycle.ts";

export function makeClaudeResultFrames({
  adapterEnvironment: { adapterOptions, idAllocator, fileSystem, path },
  sessionState: {
    activeTurn,
    resultsReportingNewContextWindow,
    interruptedTurns,
    steeredTurns,
    resultLedgerUsage,
    sessionSubagentsByTaskId,
    bufferedResultArrivals,
  },
  turnEvents: { emitProviderEvent, resolveItemOrdinal, emitContextUsage },
  backgroundTasks: { markAbsorbedWake },
  mcpApps: { announceMcpSignIns },
  subagents: { forkedSkillModel, updateClaudeSubagentNode },
  responseStream: { cutOffStreamedText, publishAssistantArtifacts },
  turnFinalization: { absorbHeldResult, finalizeActiveTurn },
  wakeContinuations: { bufferWakeMessage },
}: {
  readonly adapterEnvironment: ClaudeAdapterEnvironment;
  readonly sessionState: ClaudeSessionState;
  readonly turnEvents: ClaudeEvents;
  readonly backgroundTasks: ClaudeBackgroundTasks;
  readonly mcpApps: ClaudeMcpApps;
  readonly subagents: ClaudeSubagents;
  readonly responseStream: ClaudeResponseStream;
  readonly turnFinalization: ClaudeTurnFinalization;
  readonly wakeContinuations: ClaudeWakeContinuations;
}) {
  function* handleRateLimit(
    message: Extract<SDKMessage, { type: "rate_limit_event" }>,
    liveQuery: ClaudeLiveQueryContext,
  ) {
    const rateLimitInfo = message.rate_limit_info;
    if (!rateLimitInfo) return;
    const names = adapterOptions.scopedLimitNames
      ? yield* Ref.get(adapterOptions.scopedLimitNames)
      : { overageIncluded: undefined };
    const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
    const now = yield* DateTime.now;
    if (update && adapterOptions.onUsageLimits) {
      yield* adapterOptions.onUsageLimits({
        ...update,
        checkedAt: DateTime.formatIso(now),
      });
    }
    const context = yield* Ref.get(activeTurn);
    if (context === null) {
      yield* bufferWakeMessage({
        nativeThreadId: liveQuery.nativeThreadId,
        message,
      });
      return;
    }
    const overageAllowed =
      rateLimitInfo.overageStatus === "allowed" ||
      rateLimitInfo.overageStatus === "allowed_warning" ||
      rateLimitInfo.isUsingOverage === true ||
      rateLimitInfo.overageInUse === true;
    const blocked = rateLimitInfo.status === "rejected" && !overageAllowed;
    const limitType = rateLimitInfo.rateLimitType ?? "unknown";
    if (blocked) {
      context.rejectedRateLimitTypes.add(limitType);
      context.rateLimitResetTimes.set(limitType, claudeUsageLimitResetAt(rateLimitInfo.resetsAt));
    } else if (
      rateLimitInfo.status === "allowed" ||
      rateLimitInfo.status === "allowed_warning" ||
      overageAllowed
    ) {
      context.rejectedRateLimitTypes.delete(limitType);
      context.rateLimitResetTimes.delete(limitType);
    }
    if (blocked) {
      const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
      if (!context.announcedUsageLimits.has(limitKey)) {
        context.announcedUsageLimits.add(limitKey);
        const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
        const notice = describeClaudeUsageLimit(rateLimitInfo, DateTime.toEpochMillis(now), names);
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          turnItem: {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId,
            }),
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId: context.input.rootNodeId,
            providerThreadId: context.input.providerThread.id,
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
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
    }
    return;
  }

  function* handleResult(
    message: SDKResultMessage,
    context: ActiveClaudeTurnContext,
    liveQuery: ClaudeLiveQueryContext,
  ) {
    if (context === (yield* Ref.get(activeTurn))) {
      yield* announceMcpSignIns(liveQuery, context);
    }
    const contextUsage = context.streamUsage?.usage ?? context.compactionTokens;
    if (resultsReportingNewContextWindow.has(message) && contextUsage !== undefined) {
      yield* emitContextUsage(context, contextUsage);
    }
    const completedAt = yield* DateTime.now;
    const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
    const wasSteered = (yield* Ref.get(steeredTurns)).has(context.providerTurnId);
    absorbHeldResult(context);
    if (!interrupted && wasSteered && isClaudeActiveSteeringAbortResult(message)) {
      const cutOffReply = context.assistant.lastReply;
      context.assistant.lastReply = null;
      if (message.terminal_reason === "aborted_streaming") {
        yield* cutOffStreamedText(context);
      }
      if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
        yield* publishAssistantArtifacts({
          context,
          ...cutOffReply,
          status: "interrupted",
          completedAt,
        });
      }
      context.steeredSegmentUsage.push(message.usage);
      context.steeredLedgerUsage = addClaudeLedgerUsage(
        context.steeredLedgerUsage,
        resultLedgerUsage.get(message),
      );
      return;
    }
    yield* Ref.update(steeredTurns, (current) => {
      const next = new Set(current);
      next.delete(context.providerTurnId);
      return next;
    });
    for (const taskId of context.subagentsByTaskId.keys()) {
      const model = yield* forkedSkillModel(context, liveQuery.nativeThreadId, taskId);
      const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
      if (
        model !== undefined &&
        (status === "completed" || status === "failed" || status === "cancelled")
      ) {
        yield* updateClaudeSubagentNode({ context, taskId, model, status });
      }
    }
    if (!isClaudeProviderContinuationTurn(context.input)) {
      yield* markAbsorbedWake(liveQuery.nativeThreadId);
    }
    const usageLimited =
      context.authenticationFailureMessage === undefined &&
      (context.rejectedRateLimitTypes.size > 0 || context.latestAssistantRateLimit !== null) &&
      (message.subtype !== "success" ||
        message.api_error_status == null ||
        message.api_error_status === 429) &&
      (message.terminal_reason == null ||
        message.terminal_reason === "api_error" ||
        message.terminal_reason === "blocking_limit");
    // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
    const permissionDenied = message.subtype === "success" && message.api_error_status === 403;
    const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
    const endpointHost =
      rewrittenVersion === undefined
        ? undefined
        : customClaudeApiEndpointHost(
            (yield* readClaudeSettingsEnv(
              adapterOptions.settings,
              context.input.runtimePolicy.cwd ?? undefined,
              adapterOptions.environment,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
          );
    const rewrittenVersionError =
      endpointHost === undefined
        ? undefined
        : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
    const failureHint = permissionDenied
      ? message.result
      : (context.authenticationFailureMessage ??
        (usageLimited
          ? "Claude usage limit reached. Send the message again once the limit resets."
          : rewrittenVersionError));
    // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
    const limitedCompaction =
      usageLimited && message.subtype === "success" && message.local_command === "compact"
        ? context.compactionFailure
        : null;
    const resultFailure = interrupted
      ? null
      : limitedCompaction !== null
        ? makeProviderFailure({
            class: "usage_limit",
            message: limitedCompaction.message ?? failureHint,
            code: "compaction_failed",
          })
        : providerFailureFromResult(
            message,
            bufferedResultArrivals.get(message) ?? completedAt,
            failureHint,
            usageLimited,
          );
    const resultResetAt = resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
    // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
    const resetTimes = Array.from(context.rateLimitResetTimes)
      .filter(([type, time]) => !(type === "unknown" && time === null && resultResetAt != null))
      .map(([, time]) => time);
    const assistantLimit = context.latestAssistantRateLimit;
    if (assistantLimit?.type != null && !context.rateLimitResetTimes.has(assistantLimit.type)) {
      resetTimes.push(assistantLimit.resetAt);
    }
    if (resultResetAt != null) {
      resetTimes.push(resultResetAt);
    }
    const resetAt =
      resetTimes.length > 0 && resetTimes.every((time) => time !== null)
        ? resetTimes.reduce((latest, time) => (time! > latest ? time! : latest), "")
        : null;
    const terminalFailure =
      resultFailure?.class === "usage_limit" ? { ...resultFailure, resetAt } : resultFailure;
    const status = interrupted
      ? "interrupted"
      : limitedCompaction !== null
        ? "failed"
        : terminalStatusFromResult(message, failureHint);
    // Claude answers a steer it has not read yet as the next native turn, which echoes
    // the steer. A result without echoes cannot prove that turn will come.
    if (
      status === "completed" &&
      terminalFailure === null &&
      context.pendingSteers.size > 0 &&
      claudeEchoedPromptUuids(message).length > 0
    ) {
      context.heldResult = message;
      // Claude ended its native turn on this reply; the run continues only for the steer.
      const answer = context.assistant.lastReply;
      if (answer !== null) {
        yield* publishAssistantArtifacts({
          context,
          ...answer,
          createdAt: answer.startedAt,
          status: "completed",
          completedAt,
          finalAnswer: true,
        });
      }
      return;
    }
    yield* finalizeActiveTurn({
      context,
      status,
      completedAt,
      result: message,
      ...(terminalFailure === null ? {} : { failure: terminalFailure }),
    });
  }
  return { handleRateLimit, handleResult } as const;
}

export type ClaudeResultFrames = ReturnType<typeof makeClaudeResultFrames>;
