import { accumulateCodexTurnTokenUsage } from "../../../provider/CodexTurnTokenUsage.ts";
import {
  codexRateLimitsToUpdate,
  mergeCodexRateLimits,
} from "../../../provider/codexUsageLimits.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexMcpStartupFailure, CodexSessionState } from "./sessionState.ts";
import type { CodexPlans } from "./plans.ts";
import type { CodexSubagents } from "./subagents.ts";
import type { CodexTextStream } from "./textStream.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexProviderTurnTokenUsage } from "./contextUsage.ts";
import { failureResetAt } from "./failures.ts";
import { nonEmptyText, codexPlanStepStatus, trimText } from "./toolItems.ts";

/** Codex names an expired sign-in, but a missing one only in text that says to run `codex mcp login`. */
const codexMcpStartupNeedsSignIn = (payload: {
  readonly failureReason?: string | null;
  readonly error?: string | null;
}) =>
  payload.failureReason === "reauthenticationRequired" ||
  (payload.error ?? "").includes("mcp login");

export const registerCodexStreamNotifications = Effect.fnUntraced(function* ({
  adapterEnvironment: { idAllocator, adapterOptions },
  connection: { client },
  sessionState: {
    activeTurns,
    settledTurns,
    emitProviderEvent,
    rateLimitSnapshot,
    limitedTurnItems,
    usageStateForThread,
    reroutedThreads,
    reroutedTurnModels,
    mcpStartupFailures,
    mcpSignIns,
  },
  turnRegistration: {
    completeProviderRetry,
    awaitActiveTurn,
    findActiveTurnByNativeThreadId,
    emitMcpStartupFailures,
  },
  subagents: { updateSubagentSelection },
  textStream: { agentMessageDeltas, appendReasoning },
  plans: { planDeltas, buildTodoListArtifacts },
}: {
  readonly adapterEnvironment: CodexAdapterEnvironment;
  readonly connection: CodexConnection;
  readonly sessionState: CodexSessionState;
  readonly turnRegistration: CodexTurnRegistration;
  readonly subagents: CodexSubagents;
  readonly textStream: CodexTextStream;
  readonly plans: CodexPlans;
}) {
  yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
    Effect.gen(function* () {
      const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
      if (context !== undefined) {
        if (payload.delta.length > 0) {
          context.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
        }
        yield* completeProviderRetry(context, yield* DateTime.now);
      }
      yield* agentMessageDeltas.append({
        turnId: payload.turnId,
        itemId: payload.itemId,
        delta: payload.delta,
      });
    }),
  );

  yield* client.handleServerNotification("item/commandExecution/outputDelta", (payload) =>
    Effect.gen(function* () {
      // Background commands emit deltas after settlement; item/started already registered their turn.
      const context =
        (yield* Ref.get(activeTurns)).get(payload.turnId) ??
        (yield* Ref.get(settledTurns)).get(payload.turnId);
      if (context === undefined) return;
      yield* emitProviderEvent({
        type: "command_output.delta",
        driver: CODEX_PROVIDER,
        threadId: context.projectionThreadId,
        itemId: idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: payload.itemId,
        }),
        chunk: payload.delta,
      });
    }),
  );

  yield* client.handleServerNotification("item/reasoning/summaryTextDelta", (payload) =>
    appendReasoning(payload, "summary", payload.summaryIndex),
  );
  yield* client.handleServerNotification("item/reasoning/textDelta", (payload) =>
    appendReasoning(payload, "content", payload.contentIndex),
  );

  yield* client.handleServerNotification("item/plan/delta", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return;
      }
      if (payload.delta.length > 0) {
        context.stepTiming.recordTokenDelta(yield* Clock.currentTimeMillis);
      }
      yield* completeProviderRetry(context, yield* DateTime.now);
      yield* planDeltas.append({
        turnId: payload.turnId,
        itemId: payload.itemId,
        delta: payload.delta,
      });
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerNotification("turn/plan/updated", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return;
      }
      yield* completeProviderRetry(context, yield* DateTime.now);
      const steps = payload.plan.map((step, index) => ({
        id: `step-${index + 1}`,
        text: nonEmptyText(step.step, `Step ${index + 1}`),
        status: codexPlanStepStatus(step.status),
      }));
      const explanation = trimText(payload.explanation);
      const artifacts = yield* buildTodoListArtifacts({
        context,
        nativeItemId: `turn-plan:${payload.turnId}`,
        status: "active",
        // Each update is a complete snapshot; nothing later completes the item.
        completed: true,
        ...(explanation === undefined ? {} : { explanation }),
        steps,
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "plan.updated",
        driver: CODEX_PROVIDER,
        plan: artifacts.plan,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerNotification("account/rateLimits/updated", (payload) =>
    Effect.gen(function* () {
      const previous = yield* Ref.getAndUpdate(rateLimitSnapshot, (previous) =>
        mergeCodexRateLimits(previous, payload.rateLimits),
      );
      const snapshot = yield* Ref.get(rateLimitSnapshot);
      for (const item of (yield* Ref.get(limitedTurnItems)).values()) {
        const resetAt = failureResetAt(item.failure, snapshot);
        if (resetAt === null || item.failure.resetAt != null) continue;
        const updated = {
          ...item,
          updatedAt: yield* DateTime.now,
          failure: { ...item.failure, resetAt },
        };
        yield* Ref.update(limitedTurnItems, (current) =>
          new Map(current).set(item.providerThreadId!, updated),
        );
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver: CODEX_PROVIDER,
          turnItem: updated,
        });
      }
      const update = codexRateLimitsToUpdate(payload.rateLimits, previous);
      if (update && adapterOptions.onUsageLimits) {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        yield* adapterOptions.onUsageLimits({ ...update, checkedAt });
      }
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerNotification("thread/tokenUsage/updated", (payload) =>
    Effect.gen(function* () {
      const usageState = usageStateForThread(payload.threadId);
      const delta = accumulateCodexTurnTokenUsage(usageState, payload.turnId, payload.tokenUsage);
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const stepOutputTokens = Math.max(
        0,
        delta?.outputTokens ?? payload.tokenUsage.last.outputTokens,
      );
      if (stepOutputTokens > 0) {
        context.stepTiming.completeStep(stepOutputTokens, nowMs, {
          fallbackStartedAtMs: DateTime.toEpochMillis(context.startedAt),
        });
      }
      if (context.runningCompactionItemIds.size > 0) {
        // Suppress live context tokenUsage emission while compaction is running so the
        // compaction summarization step does not stamp pre-compaction context as latest.
        return;
      }
      const now = yield* DateTime.now;
      const accumulator = usageState.byTurnId.get(payload.turnId);
      const liveTokenUsage = codexProviderTurnTokenUsage(
        payload.tokenUsage,
        DateTime.formatIso(now),
        accumulator,
        context.stepTiming.summarize(),
      );
      context.latestContextUsage = {
        usedTokens: liveTokenUsage.usedTokens,
        ...(liveTokenUsage.maxTokens == null ? {} : { maxTokens: liveTokenUsage.maxTokens }),
      };
      yield* emitProviderEvent({
        type: "provider_turn.updated",
        driver: CODEX_PROVIDER,
        threadId: context.projectionThreadId,
        providerTurn: {
          id: context.providerTurnId,
          providerThreadId: context.providerThread.id,
          nodeId: context.providerNodeId,
          runAttemptId: context.subagent === null ? context.input.attemptId : null,
          nativeTurnRef: {
            driver: CODEX_PROVIDER,
            nativeId: payload.turnId,
            strength: "strong",
          },
          ordinal: context.providerTurnOrdinal,
          status: "running",
          startedAt: context.startedAt,
          completedAt: null,
          tokenUsage: liveTokenUsage,
        },
      });
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerNotification("thread/settings/updated", (payload) =>
    Effect.sync(() => reroutedThreads.delete(payload.threadId)).pipe(
      Effect.andThen(
        updateSubagentSelection(
          payload.threadId,
          payload.threadSettings.model,
          payload.threadSettings.effort,
          payload.threadSettings.serviceTier,
        ),
      ),
    ),
  );
  yield* client.handleServerNotification("model/rerouted", (payload) =>
    Effect.sync(() => {
      reroutedTurnModels.set(payload.turnId, payload.toModel);
      reroutedThreads.add(payload.threadId);
    }).pipe(Effect.andThen(updateSubagentSelection(payload.threadId, payload.toModel))),
  );

  yield* client.handleServerNotification("mcpServer/startupStatus/updated", (payload) =>
    Effect.gen(function* () {
      if (payload.threadId == null) return;
      const failures =
        mcpStartupFailures.get(payload.threadId) ?? new Map<string, CodexMcpStartupFailure>();
      if (payload.status === "failed") {
        failures.set(payload.name, {
          message: payload.error?.trim() || `MCP server ${payload.name} failed to start.`,
          signIn: codexMcpStartupNeedsSignIn(payload),
        });
        mcpStartupFailures.set(payload.threadId, failures);
      } else {
        failures.delete(payload.name);
        if (failures.size === 0) mcpStartupFailures.delete(payload.threadId);
        return;
      }
      const context = yield* findActiveTurnByNativeThreadId(payload.threadId);
      if (context !== undefined) yield* emitMcpStartupFailures(context);
    }),
  );

  yield* client.handleServerNotification("mcpServer/oauthLogin/completed", (payload) =>
    Effect.suspend(() => {
      const signIn = mcpSignIns.get(payload.name);
      return signIn === undefined
        ? Effect.void
        : Deferred.succeed(signIn.succeeded, payload.success).pipe(Effect.asVoid);
    }),
  );

  yield* client.handleServerNotification("hook/completed", (payload) =>
    Effect.gen(function* () {
      if (payload.turnId == null || payload.run.status !== "stopped") return;
      const context = (yield* Ref.get(activeTurns)).get(payload.turnId);
      if (context?.providerThread.nativeThreadRef?.nativeId !== payload.threadId) return;
      const reason = payload.run.entries
        .filter((entry) => entry.kind === "stop")
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n");
      if (!reason) return;
      const source = payload.run.source === undefined ? "" : ` (${payload.run.source})`;
      context.hookStopReason = `${payload.run.eventName} hook${source}: ${reason}`;
    }),
  );
});
