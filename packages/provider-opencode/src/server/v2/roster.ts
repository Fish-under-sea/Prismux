import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ThreadState } from "./sessionModel.ts";
import type { OpenCode2Transport } from "./transport.ts";

export function makeOpenCode2Roster(transport: OpenCode2Transport) {
  const syncRoster = Effect.fnUntraced(function* (state: ThreadState) {
    const roster: Array<import("@prismux/core-contracts").OrchestrationV2PendingBackgroundTask> =
      transport
        .runningCalls(state)
        .filter((call) => call.background)
        .map((call) => ({
          taskId: call.nativeId,
          kind: "subagent" as const,
          ...(call.title?.trim() ? { description: call.title.trim() } : {}),
          ...(call.child?.subagent === undefined
            ? {}
            : { childThreadId: call.child.subagent.appThread.id }),
        }));
    for (const [taskId, shell] of transport.shells) {
      if (shell.running && transport.sessionsOf(state).includes(shell.state)) {
        roster.push({
          taskId,
          kind: "command",
          description: shell.command,
          ...(shell.awaited === true ? { awaited: true } : {}),
          ...(shell.state.subagent === undefined
            ? {}
            : { parentTaskId: shell.state.subagent.call.nativeId }),
        });
      }
    }
    const imageTasks = transport.sessionsOf(state).flatMap((session) =>
      [...session.imageJobs.entries()].flatMap(([taskId, job]) =>
        job.status === "running"
          ? [
              {
                taskId,
                kind: "background_task" as const,
                description: `Image generation (${job.model})`,
              },
            ]
          : [],
      ),
    );
    const allTasks = roster.concat(imageTasks);
    const current = state.providerThread.pendingBackgroundTasks ?? [];
    if (
      state.publishedBackgroundWork === transport.hasBackground(state) &&
      current.length === allTasks.length &&
      current.every(
        (task, index) =>
          task.taskId === allTasks[index]?.taskId &&
          task.description === allTasks[index]?.description &&
          task.awaited === allTasks[index]?.awaited &&
          (task.kind === "subagent" ? task.childThreadId : undefined) ===
            (allTasks[index]?.kind === "subagent" ? allTasks[index]?.childThreadId : undefined),
      )
    ) {
      return;
    }
    state.providerThread = {
      ...state.providerThread,
      pendingBackgroundTasks: allTasks,
      updatedAt: yield* DateTime.now,
    };
    yield* transport.emitProviderThread(state);
  });

  const syncRosterAncestors = Effect.fnUntraced(function* (state: ThreadState) {
    let current: ThreadState | undefined = state;
    while (current !== undefined) {
      yield* syncRoster(current);
      current = current.subagent?.call.state;
    }
  });
  return { syncRoster, syncRosterAncestors };
}
export type OpenCode2Roster = ReturnType<typeof makeOpenCode2Roster>;
