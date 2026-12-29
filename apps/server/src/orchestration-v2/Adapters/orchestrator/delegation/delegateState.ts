import {
  type OrchestrationV2Subagent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2ServerCommand,
  type ThreadId,
  type ProviderInstanceId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Command,
  isCompactionCommandMessage,
} from "@prismux/core-contracts";
import { runRanAfter } from "@prismux/core-shared/orchestrationV2ThreadError";
import { monitorUpdateRunIds } from "@prismux/provider-core/server/subagentProjection";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type { ProjectionRecords } from "../../../ProjectionStore.ts";

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // 续发任务会获得新标识，子线程负责将其关联到 delegate_task 最初返回的任务。
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}

// 在此窗口内仍遗漏的任务由启动恢复流程结算。
export const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

export function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

export const DELEGATED_CHILD_RUN_WINDOW = 20;

export type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads"
> & {
  /** 限制历史读取时标记连续区间的下界。更早的条目只保留未完成运行和任务运行，不能视作完整历史。 */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

export function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** 向前追溯报告时，若停在读取下界之后实际执行过的运行上，结果就是精确的。 */
export function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}

export type DyingNativeSubagent = {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
  readonly subagent: Pick<
    Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
    "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
  >;
};

export const nativeSubagentRef = (
  subagent: OrchestrationV2Subagent,
): DyingNativeSubagent["subagent"] => ({
  subagentId: subagent.id,
  origin: subagent.origin,
  childThreadId: subagent.childThreadId,
  providerInstanceId: subagent.providerInstanceId,
});

export const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

export const completionDeliveryRun = (
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
) => {
  if (delivery == null) return undefined;
  const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
  return projection.runs.find((candidate) => candidate.id === message?.runId);
};

export const completionDeliveryMessage = (
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
  delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
) =>
  delivery === null || delivery === undefined
    ? undefined
    : projection.messages.find((candidate) => candidate.id === delivery.messageId);

export const isUnobservedAcknowledgement = (
  command: OrchestrationV2ServerCommand,
): command is Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "delegated_task.completion-delivery.acknowledge" }
> & { readonly observedByRunId: null } =>
  command.type === "delegated_task.completion-delivery.acknowledge" &&
  command.observedByRunId === null;

/** 提交 planDelegatedCompletionDelivery 结果所需的父运行事件和唤醒消息事件。 */
export const delegatedCompletionPlanEvents = (
  threadId: ThreadId,
  plan: {
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
  },
  threadProviderInstanceId: ProviderInstanceId,
  occurredAt: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
  ...(plan.parentRun === undefined
    ? []
    : [
        {
          type: "run.updated" as const,
          threadId,
          runId: plan.parentRun.id,
          ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
          providerInstanceId: plan.parentRun.providerInstanceId,
          occurredAt,
          payload: plan.parentRun,
        },
      ]),
  ...(plan.message === undefined
    ? []
    : [
        {
          type: "message.updated" as const,
          threadId,
          ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
          ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
          providerInstanceId: plan.parentRun?.providerInstanceId ?? threadProviderInstanceId,
          occurredAt,
          payload: plan.message,
        },
      ]),
];

/** 任务由停止操作结束，不向父代理投递结果。 */
export function cancelledAppOwnedTask(
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
): OrchestrationV2Subagent {
  return {
    ...task,
    status: "cancelled",
    completedAt: now,
    updatedAt: now,
    completionDelivery: { state: "disposed", observedByRunId: null },
  };
}

// 提供方的唤醒可以发起续跑，监控更新只报告进度。续跑接收时需要写入父线程，
// 因此调度会持有父线程锁。
export function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (command.scheduledTaskId !== undefined || command.restartContinuationOfRunId !== undefined)
    return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined
  );
}
