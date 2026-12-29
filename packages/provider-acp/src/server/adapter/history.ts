import type { OrchestrationV2PlanArtifact, OrchestrationV2PlanStep } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { AcpPlanUpdate } from "../runtimeModel.ts";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpStreams } from "./textStreams.ts";
import { nonEmptyText } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { ActiveAcpTurn } from "./turnState.ts";

export function makeAcpHistory({
  services,
  sessionContext,
  sessionState,
  transport,
  planning,
  streams,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
}) {
  /**
   * Notices have no id; each is its own item, numbered by the turn's item count.
   * A notice is not conversation content, so an open message keeps streaming across it.
   */
  const emitNotice = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    notice: { readonly title: string; readonly description?: string },
  ) {
    const nativeItemId = `${context.nativeTurnId}:notice:${context.itemOrdinals.size}`;
    const now = yield* DateTime.now;
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: {
        id: sessionContext.providerTurnItemId(nativeItemId),
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: { driver: services.driver, nativeId: nativeItemId, strength: "weak" },
        parentItemId: null,
        ordinal: yield* planning.resolveItemOrdinal(context, nativeItemId),
        type: "system_notice",
        status: "completed",
        title: notice.title,
        message:
          notice.description === undefined
            ? notice.title
            : `${notice.title}\n\n${notice.description}`,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  });

  const emitPlan = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    update: AcpPlanUpdate,
    sessionScoped: boolean,
  ) {
    yield* streams.closeTextStreams(context);
    let plans = sessionScoped
      ? sessionState.plansBySessionId.get(context.nativeThreadId)
      : context.plans;
    if (plans === undefined) {
      plans = new Map();
      sessionState.plansBySessionId.set(context.nativeThreadId, plans);
    }
    const existing = plans.get(update.nativePlanId);
    if (update.kind === "removed" && existing === undefined) return;
    const now = yield* DateTime.now;
    let planState = existing;
    // When a new run in the same session reuses a nativePlanId whose previous run's plan was
    // already completed, supersede the completed plan and allocate a fresh plan bound to the
    // new run. Active/in-progress named session plans retain ACP v2 in-place replacement semantics.
    if (
      planState !== undefined &&
      update.kind === "items" &&
      planState.origin.runId !== context.input.runId &&
      planState.latest?.status === "completed"
    ) {
      yield* sessionState.emitProviderEvent({
        type: "plan.updated",
        driver: services.driver,
        plan: { ...planState.latest, status: "superseded" },
      });
      plans.delete(update.nativePlanId);
      planState = undefined;
    }
    if (planState === undefined) {
      const nativeItemId = `${context.nativeTurnId}:plan:${encodeURIComponent(update.nativePlanId)}`;
      planState = {
        id: yield* services.idAllocator.allocate.plan({
          threadId: context.input.threadId,
          runId: context.input.runId,
          driver: services.driver,
        }),
        startedAt: now,
        origin: {
          runId: context.input.runId,
          rootNodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemId,
          ordinal: yield* planning.resolveItemOrdinal(context, nativeItemId),
        },
        lastUpdatedRunId: context.input.runId,
        latest: null,
      };
    }
    const { origin } = planState;
    const nodeId = sessionContext.providerNodeId(origin.nativeItemId);
    const turnItemId = sessionContext.providerTurnItemId(origin.nativeItemId);
    const planId = planState.id;
    const nativeItemRef = {
      driver: services.driver,
      nativeId: origin.nativeItemId,
      strength: "weak" as const,
    };
    const base = {
      id: planId,
      threadId: context.input.threadId,
      runId: origin.runId,
      nodeId,
    } as const;
    let plan: OrchestrationV2PlanArtifact;
    if (update.kind === "removed") {
      if (planState.latest === null) return;
      plan = { ...planState.latest, status: "superseded" };
    } else if (update.kind === "items") {
      // A cancelled entry is not outstanding work, and plan steps have no
      // cancelled status, so drop it rather than show it as pending.
      const steps: ReadonlyArray<OrchestrationV2PlanStep> = update.plan.flatMap((step, index) =>
        step.status === "cancelled"
          ? []
          : [
              {
                id: `acp-step-${index + 1}`,
                text: nonEmptyText(step.step, `Step ${index + 1}`),
                status:
                  step.status === "inProgress"
                    ? "running"
                    : step.status === "completed"
                      ? "completed"
                      : "pending",
              },
            ],
      );
      const completed =
        update.plan.length > 0 && steps.every((step) => step.status === "completed");
      plan = {
        ...base,
        status: completed ? "completed" : "active",
        kind: "todo_list",
        steps,
        ...(update.explanation == null ? {} : { explanation: update.explanation }),
      };
    } else {
      const markdown =
        update.kind === "markdown"
          ? update.markdown
          : update.kind === "file"
            ? `Plan file: ${update.uri}`
            : `[Unsupported ACP plan content: ${update.contentType}]`;
      plan = {
        ...base,
        status: "active",
        kind: "proposed_plan",
        markdown,
      };
    }
    if (update.kind === "removed") {
      plans.delete(update.nativePlanId);
    } else {
      planState.latest = plan;
      planState.lastUpdatedRunId = context.input.runId;
      plans.set(update.nativePlanId, planState);
    }
    const completed =
      plan.status === "completed" || plan.status === "superseded" || plan.status === "stale";
    const nodeKind = plan.kind === "todo_list" ? "todo_list" : "plan";
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        rootNodeId: origin.rootNodeId,
        kind: nodeKind,
        status: completed ? "completed" : "running",
        countsForRun: false,
        providerThreadId: origin.providerThreadId,
        providerTurnId: origin.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: planState.startedAt,
        completedAt: completed ? now : null,
      },
    });
    yield* sessionState.emitProviderEvent({ type: "plan.updated", driver: services.driver, plan });
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: origin.runId,
        nodeId,
        providerThreadId: origin.providerThreadId,
        providerTurnId: origin.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: origin.ordinal,
        status: completed ? "completed" : "running",
        title: null,
        startedAt: planState.startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
        ...(plan.kind === "todo_list"
          ? {
              type: "todo_list" as const,
              planId,
              steps: plan.steps,
              ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
            }
          : {
              type: "proposed_plan" as const,
              planId,
              markdown: plan.markdown,
              streaming: !completed,
            }),
      },
    });
  });

  const appendLoadedHistory =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      notification: EffectAcpSchema.SessionNotification,
      role: "user" | "assistant" | "thought",
      text: string,
      replace = false,
    ) {
      if (text.length === 0 && !replace) return;
      const now = yield* DateTime.now;
      yield* Ref.update(transport.snapshot, (current) => {
        const update = notification.update;
        const sourceMessageId =
          (update.sessionUpdate === "user_message_chunk" ||
            update.sessionUpdate === "agent_message_chunk" ||
            update.sessionUpdate === "agent_thought_chunk" ||
            update.sessionUpdate === "user_message" ||
            update.sessionUpdate === "agent_message" ||
            update.sessionUpdate === "agent_thought") &&
          update.messageId
            ? update.messageId
            : null;
        const startsNew =
          current.loadingRole !== role ||
          (sourceMessageId !== null && current.loadingMessageId !== sourceMessageId);
        const loadingIndex = startsNew ? current.loadingIndex + 1 : current.loadingIndex;
        const nativeItemId =
          sourceMessageId === null
            ? `${notification.sessionId}:history:${role}:${loadingIndex}`
            : `${notification.sessionId}:history:${role}:message:${sourceMessageId}`;
        const messageId = sessionContext.providerMessageId(nativeItemId);
        const key = String(messageId);
        const previous = current.messages.get(key);
        if (previous === undefined) current.order.push(key);
        current.messages.set(key, {
          createdBy: previous?.createdBy ?? (role === "user" ? "user" : "agent"),
          creationSource: previous?.creationSource ?? "provider",
          id: messageId,
          threadId: sessionContext.input.threadId,
          runId: null,
          nodeId: null,
          role: role === "user" ? "user" : "assistant",
          text: replace ? text : `${previous?.text ?? ""}${text}`,
          attachments: [],
          streaming: false,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        });
        return {
          ...current,
          reasoningIds:
            role === "thought" && !current.reasoningIds.has(messageId)
              ? new Set(current.reasoningIds).add(messageId)
              : current.reasoningIds,
          loadingRole: role,
          loadingMessageId: sourceMessageId ?? (startsNew ? null : current.loadingMessageId),
          loadingIndex,
        };
      });
    });
  return { emitNotice, emitPlan, appendLoadedHistory };
}
export type AcpHistory = ReturnType<typeof makeAcpHistory>;
