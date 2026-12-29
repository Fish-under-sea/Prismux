import type { OrchestrationV2PlanArtifact } from "@prismux/core-contracts";
import { isWorkspaceImagePreviewPath } from "@prismux/core-shared/filePreview";
import { mcpToolPresentation } from "@prismux/provider-core/server/mcpToolPresentation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcRecord,
} from "../rpc.js";
import { PI_PROVIDER, type PiServices } from "./services.js";
import type { PiSession } from "./session.js";
import type { PiUpdates } from "./sessionUpdates.js";
import type { PiStream } from "./streaming.js";
import type { PiSubagents } from "./subagents.js";
import { extractPiTodoPlan } from "./todoPlan.js";
import { contentText, piToolOutput } from "./toolOutput.js";
import type { ActivePiTurn } from "./turnState.js";

export function makePiTools({
  services,
  session,
  updates,
  stream,
  subagents,
}: {
  readonly services: PiServices;
  readonly session: PiSession;
  readonly updates: PiUpdates;
  readonly stream: PiStream;
  readonly subagents: PiSubagents;
}) {
  const emitToolItem = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    event: PiRpcRecord,
    phase: "start" | "update" | "end",
  ) {
    const toolCallId = recordString(event, "toolCallId");
    const toolName = recordString(event, "toolName") ?? "tool";
    // Pi tags every phase of a call made through ctx.executeTool, such as from a codemode script.
    const parentToolCallId = recordString(event, "parentToolCallId");
    if (toolCallId === undefined) return;
    if (phase === "update" && (toolName === "bash" || toolName === "powershell")) {
      yield* stream.emitCommandOutputDelta(turn, toolCallId, event["partialResult"]);
      return;
    }
    if (phase === "start") {
      turn.toolArgs.set(toolCallId, event["args"]);
    }
    const args = event["args"] ?? turn.toolArgs.get(toolCallId);
    const emittedAt = yield* DateTime.now;
    const startedAt = turn.toolStartedAt.get(toolCallId) ?? emittedAt;
    turn.toolStartedAt.set(toolCallId, startedAt);
    const completed = phase === "end";
    const isError = event["isError"] === true;
    const resultRecord = completed ? event["result"] : event["partialResult"];
    const outputText = contentText(recordField(resultRecord, "content"));
    const status = completed
      ? isError
        ? turn.interrupted
          ? "interrupted"
          : "failed"
        : "completed"
      : "running";
    const todoPlan =
      parentToolCallId === undefined && !isError
        ? extractPiTodoPlan(toolName, args, resultRecord)
        : undefined;
    if (todoPlan !== undefined && todoPlan.steps.length > 0) {
      const turnKey = String(turn.providerTurn.id);
      let planState = session.todoPlansByTurn.get(turnKey);
      if (planState === undefined) {
        planState = {
          id: yield* services.idAllocator.allocate.plan({
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            driver: PI_PROVIDER,
          }),
          nativeItemId: `${turn.providerTurn.id}:todo_list`,
          startedAt,
        };
        session.todoPlansByTurn.set(turnKey, planState);
      }
      const planNodeId = services.idAllocator.derive.nodeFromProviderItem({
        driver: PI_PROVIDER,
        nativeItemId: planState.nativeItemId,
      });
      const allCompleted = todoPlan.steps.every((step) => step.status === "completed");
      const plan: OrchestrationV2PlanArtifact = {
        id: planState.id,
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: planNodeId,
        kind: "todo_list",
        status: allCompleted ? "completed" : "active",
        steps: todoPlan.steps,
        ...(todoPlan.explanation === undefined ? {} : { explanation: todoPlan.explanation }),
      };
      if (
        session.latestTodoPlan !== null &&
        session.latestTodoPlan.id !== plan.id &&
        session.latestTodoPlan.status !== "superseded"
      ) {
        yield* updates.emit({
          type: "plan.updated",
          driver: PI_PROVIDER,
          plan: { ...session.latestTodoPlan, status: "superseded" },
        });
      }
      session.latestTodoPlan = plan;
      yield* stream.emitItemNode(
        turn,
        planState.nativeItemId,
        "todo_list",
        allCompleted ? "completed" : "running",
        planState.startedAt,
        allCompleted ? emittedAt : null,
      );
      yield* updates.emit({
        type: "plan.updated",
        driver: PI_PROVIDER,
        plan,
      });
      yield* updates.emit({
        type: "turn_item.updated",
        driver: PI_PROVIDER,
        turnItem: {
          ...stream.baseItemFields(turn, planState.nativeItemId, planState.startedAt, emittedAt),
          status: allCompleted ? "completed" : "running",
          title: null,
          completedAt: allCompleted ? emittedAt : null,
          type: "todo_list",
          planId: planState.id,
          steps: plan.steps,
          ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
        },
      });
      return;
    }
    const base = stream.baseItemFields(turn, toolCallId, startedAt, emittedAt, parentToolCallId);
    yield* stream.emitItemNode(
      turn,
      toolCallId,
      "tool_call",
      status,
      startedAt,
      completed ? emittedAt : null,
      parentToolCallId,
    );
    const shared = {
      ...base,
      status,
      completedAt: completed ? emittedAt : null,
    } as const;
    if (toolName === "bash" || toolName === "powershell") {
      const exitCode =
        recordNumber(recordField(resultRecord, "structuredContent"), "exit_code") ??
        recordNumber(recordField(resultRecord, "details"), "exitCode");
      yield* updates.emit({
        type: "turn_item.updated",
        driver: PI_PROVIDER,
        turnItem: {
          ...shared,
          title: toolName,
          type: "command_execution",
          input: recordString(args, "command") ?? "",
          ...(outputText.length > 0 ? { output: outputText } : {}),
          ...(exitCode === undefined ? {} : { exitCode }),
        },
      });
      return;
    }
    if (toolName === "edit" || toolName === "write") {
      const fileName = recordString(args, "path") ?? recordString(args, "file_path");
      if (fileName !== undefined) {
        const diffStr =
          recordString(recordField(resultRecord, "details"), "patch") ??
          (isError && outputText.trim().length > 0 ? outputText : undefined);
        const newStr = toolName === "write" ? recordString(args, "content") : undefined;
        yield* updates.emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...shared,
            title: toolName,
            type: "file_change",
            fileName,
            ...(diffStr === undefined ? {} : { diffStr }),
            ...(newStr === undefined ? {} : { newStr }),
          },
        });
        return;
      }
    }
    const output = piToolOutput(resultRecord, toolName);
    const readPath =
      toolName === "read"
        ? (recordString(args, "path") ?? recordString(args, "file_path"))?.trim()
        : undefined;
    const viewedImagePath =
      readPath &&
      readPath.length <= 4096 &&
      !/[\r\n]/.test(readPath) &&
      isWorkspaceImagePreviewPath(readPath)
        ? readPath
        : undefined;
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...shared,
        title: toolName,
        type: "dynamic_tool",
        ...mcpToolPresentation({ toolName }),
        toolName,
        input: args ?? {},
        ...(output === undefined ? {} : { output }),
        ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
      },
    });
    if (toolName === "subagent") {
      yield* subagents.emitSubagentTasks(turn, toolCallId, resultRecord, completed);
    }
  });
  return { emitToolItem };
}
export type PiTools = ReturnType<typeof makePiTools>;
