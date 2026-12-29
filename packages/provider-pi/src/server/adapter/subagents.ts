import type { OrchestrationV2Subagent } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcRecord,
} from "../rpc.js";
import { PI_SUBAGENT_ASYNC_PREFIX, decodePiJson } from "./limits.js";
import { PI_PROVIDER, type PiServices } from "./services.js";
import type { PiSession } from "./session.js";
import type { PiUpdates } from "./sessionUpdates.js";
import type { PiStream } from "./streaming.js";
import { piAsyncSubagentStatus, piSubagentOutput } from "./toolOutput.js";
import { providerRef, type ActivePiTurn } from "./turnState.js";

export function makePiSubagents(
  services: PiServices,
  session: PiSession,
  updates: PiUpdates,
  stream: PiStream,
) {
  const emitSubagentTasks = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    toolCallId: string,
    resultRecord: unknown,
    completed: boolean,
  ) {
    const details = recordField(resultRecord, "details");
    const results = recordField(details, "results");
    if (!Array.isArray(results)) return;
    let emitted = false;
    for (const [index, result] of results.entries()) {
      const agent = recordString(result, "agent");
      const task = recordString(result, "task");
      if (agent === undefined || task === undefined) continue;
      emitted = true;
      const finished = completed || recordField(result, "finished") === true;
      const stopReason = recordString(result, "stopReason");
      const interrupted = finished && stopReason === "aborted";
      const failed =
        finished &&
        !interrupted &&
        ((recordNumber(result, "exitCode") ?? 0) !== 0 || stopReason === "error");
      const outputText = piSubagentOutput(result);
      yield* emitSubagent(turn, toolCallId, `${recordNumber(result, "step") ?? index}`, {
        agent,
        task,
        model: recordString(result, "model") ?? null,
        status: interrupted
          ? "interrupted"
          : failed
            ? "failed"
            : finished
              ? "completed"
              : "running",
        progress: !finished && outputText.length > 0 ? outputText.slice(0, 200) : undefined,
        result: finished && outputText.length > 0 ? outputText.slice(0, 10_000) : null,
      });
    }
    // Async launches return no results; their members arrive in the subagent-async widget.
    const asyncId = recordString(details, "asyncId");
    if (!emitted && asyncId !== undefined && !session.piAsyncRuns.has(asyncId)) {
      const tracked = { turn, toolCallId, emitted: new Map<string, string>() };
      session.piAsyncRuns.set(asyncId, tracked);
      // Keeps the run ingesting after the coordinator's turn ends, until the run settles.
      yield* updates.emit({
        type: "background_work.updated",
        driver: PI_PROVIDER,
        providerTurnId: turn.providerTurn.id,
        pending: true,
      });
      const run = session.latestAsyncSnapshotRuns.find(
        (run) => recordString(run, "id") === asyncId,
      );
      if (run !== undefined) yield* updateAsyncRun(asyncId, tracked, run);
    }
  });

  const emitSubagent = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    toolCallId: string,
    taskKey: string,
    task: {
      readonly agent: string;
      readonly task: string;
      readonly model: string | null;
      readonly status: OrchestrationV2Subagent["status"];
      readonly progress?: string | undefined;
      readonly result: string | null;
    },
  ) {
    const emittedAt = yield* DateTime.now;
    const parentNodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId: toolCallId,
    });
    const nativeTaskId = `${toolCallId}:subagent:${taskKey}`;
    const subagentId = services.idAllocator.derive.nodeFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId: nativeTaskId,
    });
    const startedAt = turn.toolStartedAt.get(nativeTaskId) ?? emittedAt;
    turn.toolStartedAt.set(nativeTaskId, startedAt);
    const finished =
      task.status !== "running" && task.status !== "pending" && task.status !== "waiting";
    const progress = task.progress === undefined ? {} : { progress: task.progress };
    yield* updates.emit({
      type: "subagent.updated",
      driver: PI_PROVIDER,
      subagent: {
        id: subagentId,
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: PI_PROVIDER,
        providerInstanceId: services.options.instanceId,
        providerThreadId: turn.turnInput.providerThread.id,
        childThreadId: null,
        nativeTaskRef: providerRef(nativeTaskId),
        prompt: task.task,
        title: task.agent,
        model: task.model,
        status: task.status,
        ...progress,
        result: task.result,
        startedAt,
        completedAt: finished ? emittedAt : null,
        updatedAt: emittedAt,
      },
    });
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...stream.baseItemFields(turn, nativeTaskId, startedAt, emittedAt),
        status: task.status,
        title: task.agent,
        completedAt: finished ? emittedAt : null,
        type: "subagent",
        subagentId,
        origin: "provider_native",
        driver: PI_PROVIDER,
        providerInstanceId: services.options.instanceId,
        childThreadId: null,
        prompt: task.task,
        ...progress,
        result: task.result,
      },
    });
  });

  const updateAsyncRun = Effect.fnUntraced(function* (
    runId: string,
    tracked: {
      readonly turn: ActivePiTurn;
      readonly toolCallId: string;
      readonly emitted: Map<string, string>;
    },
    run: unknown,
  ) {
    const children = recordField(run, "children");
    let childrenSettled = true;
    for (const child of Array.isArray(children) ? children : []) {
      const id = recordString(child, "id");
      const agent = recordString(child, "agent");
      const status = piAsyncSubagentStatus(recordString(child, "state"));
      if (recordString(child, "kind") !== "step" || id === undefined) continue;
      if (agent === undefined || status === undefined) continue;
      if (status === "running" || status === "pending") childrenSettled = false;
      const model = recordString(child, "model") ?? null;
      const key = `${status}:${model}`;
      if (tracked.emitted.get(id) === key) continue;
      tracked.emitted.set(id, key);
      yield* emitSubagent(tracked.turn, tracked.toolCallId, id, {
        agent,
        task: "",
        model,
        status,
        result: null,
      });
    }
    const runStatus = piAsyncSubagentStatus(recordString(run, "state"));
    if (runStatus === undefined || runStatus === "running" || runStatus === "pending") return;
    // pi-subagents can settle the run one snapshot before its last step.
    if (!childrenSettled) return;
    session.piAsyncRuns.delete(runId);
    const providerTurnId = tracked.turn.providerTurn.id;
    for (const other of session.piAsyncRuns.values()) {
      if (other.turn.providerTurn.id === providerTurnId) return;
    }
    yield* updates.emit({
      type: "background_work.updated",
      driver: PI_PROVIDER,
      providerTurnId,
      pending: false,
    });
  });

  const updateAsyncSubagents = Effect.fnUntraced(function* (event: PiRpcRecord) {
    const lines = recordField(event, "widgetLines");
    if (!Array.isArray(lines)) return;
    for (const line of lines) {
      if (typeof line !== "string" || !line.startsWith(PI_SUBAGENT_ASYNC_PREFIX)) continue;
      const snapshot = Option.getOrUndefined(
        decodePiJson(line.slice(PI_SUBAGENT_ASYNC_PREFIX.length)),
      );
      const runs = recordField(snapshot, "runs");
      if (!Array.isArray(runs)) continue;
      session.latestAsyncSnapshotRuns = runs;
      for (const run of runs) {
        const runId = recordString(run, "id");
        const tracked = runId === undefined ? undefined : session.piAsyncRuns.get(runId);
        if (runId === undefined || tracked === undefined) continue;
        yield* updateAsyncRun(runId, tracked, run);
      }
    }
  });
  return { emitSubagentTasks, updateAsyncSubagents };
}
export type PiSubagents = ReturnType<typeof makePiSubagents>;
