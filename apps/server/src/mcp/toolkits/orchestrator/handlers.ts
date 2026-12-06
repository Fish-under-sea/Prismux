import { NodeId, OrchestratorMcpFailure } from "@prismux/core-contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, input);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  prismux_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(
        scope,
        "prismux_background_wait",
      );
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unsupported" || cause.reason === "unmatched"
                    ? "invalid_request"
                    : "orchestration_error",
                message: cause.message,
              }),
          ),
        );
    }),
  ),
  prismux_scheduled_task: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listScheduledTasks(scope, {
          environmentId: input.environmentId,
          projectId: input.projectId,
        });
      }),
    ),
    McpToolAccess.either(
      (input) => input.action === "save" && input.scheduledTaskId === undefined,
      McpToolAccess.startsThreads(
        () => ({}),
        ({ action: _action, taskId: _tid, prompt, schedule, ...input }) =>
          Effect.gen(function* () {
            if (prompt === undefined || schedule === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "A new scheduled task needs `prompt` and `schedule`.",
              });
            }
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
          }),
        // A scheduled run starts long after its caller, with nothing to carry the link.
        { refused: "schedule tasks in this environment" },
      ),
      McpToolAccess.either(
        (input) => input.action === "run_now",
        McpToolAccess.writesEnvironment((input) =>
          Effect.gen(function* () {
            const targetId = input.taskId ?? input.scheduledTaskId;
            if (targetId === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "action:'run_now' requires `taskId` or `scheduledTaskId`.",
              });
            }
            const scheduler = yield* ScheduledTasks.ScheduledTaskService;
            const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
            if (!tasks.some((task) => task.id === targetId)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The scheduled task was not found.",
              });
            }
            const { task, threadId } = yield* scheduler.runNow({ id: targetId }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
            const scope = yield* McpInvocationContext.McpInvocationContext;
            return {
              taskId: task.id,
              threadId,
              ...(threadId === null
                ? {}
                : { link: McpInvocationContext.threadLinkFor(scope, threadId) }),
              lastRunStatus: task.lastRunStatus,
              lastRunError: task.lastRunError,
              runCount: task.runCount,
              nextRunAt: task.nextRunAt,
            };
          }),
        ),
        McpToolAccess.writes((input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const targetId = input.scheduledTaskId ?? input.taskId;
            if (targetId === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `action:'${input.action}' requires \`scheduledTaskId\`.`,
              });
            }
            if (input.action === "delete") {
              return yield* service.deleteScheduledTask(scope, {
                environmentId: input.environmentId,
                scheduledTaskId: targetId,
              });
            }
            return yield* service.updateScheduledTask(scope, {
              scheduledTaskId: targetId,
              prompt: input.prompt,
              title: input.title,
              schedule: input.schedule,
              enabled: input.enabled,
              freshSession: input.freshSession,
              bindToCurrentThread: input.bindToCurrentThread,
            });
          }),
        ),
      ),
    ),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  ask_user_question: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.askUserQuestion(scope, input);
    }),
  ),
  prismux_thread_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listThreads(scope, input);
    }),
  ),
  prismux_thread_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, input);
    }),
  ),
  prismux_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  prismux_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  prismux_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  prismux_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  prismux_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  prismux_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const removed = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, removed };
    }),
  ),
  prismux_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        if (input.subagentId !== undefined) {
          const { threads } = yield* readCaller();
          yield* threads
            .stopWorkflow({ threadId: input.threadId, subagentId: NodeId.make(input.subagentId) })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({
                    code:
                      cause.reason === "unavailable" || cause.reason === "stop-failed"
                        ? "orchestration_error"
                        : "invalid_request",
                    message: cause.message,
                  }),
              ),
            );
          return {
            threadId: input.threadId,
            runId: null,
            status: "interrupt_requested" as const,
          };
        }
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
