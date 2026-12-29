import { CLAUDE_PROVIDER } from "../ClaudeQueryRunner.ts";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { ActiveClaudeTurnContext } from "./turnContext.ts";
import type { ClaudeAdapterEnvironment } from "./adapterEnvironment.ts";
import type { ClaudeEvents } from "./events.ts";
import type { ClaudeSessionState } from "./sessionState.ts";

export function makeClaudePlans(
  { idAllocator }: ClaudeAdapterEnvironment,
  { planIdsByNativeItem, latestPlanByKind }: ClaudeSessionState,
  { resolveItemOrdinal, emitProviderEvent }: ClaudeEvents,
) {
  const emitClaudePlanProjection = Effect.fnUntraced(function* (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly kind: "todo_list" | "proposed_plan";
    readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
    readonly markdown?: string;
  }) {
    const updatedAt = yield* DateTime.now;
    const projectionNativeItemId = `${input.kind}:${input.nativeItemId}`;
    const planKey = `${input.context.input.threadId}:${projectionNativeItemId}`;
    const existingPlanId = (yield* Ref.get(planIdsByNativeItem)).get(planKey);
    const planId =
      existingPlanId ??
      (yield* idAllocator.allocate.plan({
        threadId: input.context.input.threadId,
        runId: input.context.input.runId,
        driver: CLAUDE_PROVIDER,
      }));
    if (existingPlanId === undefined) {
      yield* Ref.update(planIdsByNativeItem, (current) => {
        const updated = new Map(current);
        updated.set(planKey, planId);
        return updated;
      });
    }
    const nodeId = idAllocator.derive.nodeFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: projectionNativeItemId,
    });
    const nativeItemRef = {
      driver: CLAUDE_PROVIDER,
      nativeId: input.nativeItemId,
      strength: "strong" as const,
    };
    const ordinal = yield* resolveItemOrdinal(input.context, projectionNativeItemId);
    const steps = [...(input.steps ?? [])];
    const latestPlanKey = `${input.context.input.threadId}:${input.kind}`;
    const previousPlan = (yield* Ref.get(latestPlanByKind)).get(latestPlanKey);
    // Explicit empty TodoWrite (`todos: []`) clears & supersedes any active checklist in this thread
    // without persisting an empty phantom todo_list record.
    if (input.kind === "todo_list" && steps.length === 0) {
      if (previousPlan !== undefined && previousPlan.status !== "superseded") {
        yield* emitProviderEvent({
          type: "plan.updated" as const,
          driver: CLAUDE_PROVIDER,
          plan: { ...previousPlan, status: "superseded" as const },
        });
        yield* Ref.update(latestPlanByKind, (current) => {
          const updated = new Map(current);
          updated.delete(latestPlanKey);
          return updated;
        });
      }
      return;
    }
    const todoStatus = steps.every((step) => step.status === "completed") ? "completed" : "active";
    const plan: OrchestrationV2PlanArtifact =
      input.kind === "todo_list"
        ? {
            id: planId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            kind: "todo_list",
            status: todoStatus,
            steps,
          }
        : {
            id: planId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            kind: "proposed_plan",
            status: "active",
            markdown: input.markdown ?? "",
          };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: input.context.input.threadId,
      runId: input.context.input.runId,
      parentNodeId: input.context.input.rootNodeId,
      rootNodeId: input.context.input.rootNodeId,
      kind: input.kind === "todo_list" ? "todo_list" : "plan",
      status: "completed",
      countsForRun: false,
      providerThreadId: input.context.input.providerThread.id,
      providerTurnId: input.context.providerTurnId,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: updatedAt,
      completedAt: updatedAt,
    };
    const common = {
      id: idAllocator.derive.turnItemFromProviderItem({
        driver: CLAUDE_PROVIDER,
        nativeItemId: projectionNativeItemId,
      }),
      threadId: input.context.input.threadId,
      runId: input.context.input.runId,
      nodeId,
      providerThreadId: input.context.input.providerThread.id,
      providerTurnId: input.context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: updatedAt,
      completedAt: updatedAt,
      updatedAt,
    };
    const turnItem: OrchestrationV2TurnItem =
      input.kind === "todo_list"
        ? { ...common, type: "todo_list", planId, steps }
        : {
            ...common,
            type: "proposed_plan",
            planId,
            markdown: input.markdown ?? "",
            streaming: false,
          };
    yield* Effect.all(
      [
        ...(previousPlan === undefined ||
        previousPlan.id === plan.id ||
        (previousPlan.kind !== "todo_list" && previousPlan.status === "completed")
          ? []
          : [
              emitProviderEvent({
                type: "plan.updated" as const,
                driver: CLAUDE_PROVIDER,
                plan: { ...previousPlan, status: "superseded" as const },
              }),
            ]),
        emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node }),
        emitProviderEvent({ type: "plan.updated", driver: CLAUDE_PROVIDER, plan }),
        emitProviderEvent({ type: "turn_item.updated", driver: CLAUDE_PROVIDER, turnItem }),
      ],
      { concurrency: 1 },
    );
    yield* Ref.update(latestPlanByKind, (current) => {
      const updated = new Map(current);
      updated.set(latestPlanKey, plan);
      return updated;
    });
  });
  return { emitClaudePlanProjection } as const;
}

export type ClaudePlans = ReturnType<typeof makeClaudePlans>;
