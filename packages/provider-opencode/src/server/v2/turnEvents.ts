import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import { toLiveTurnTimingFields } from "@prismux/provider-core/server/turnStepTiming";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { readableProviderErrorMessage } from "../providerErrorMessage.ts";
import {
  textOf,
  stringField,
  subagentOutput,
  claudeUsageLimit,
  isUsageLimit,
} from "./eventModel.ts";
import type * as OpenCode2Client from "./OpenCode2Client.ts";
import type { OpenCode2Projection } from "./projection.ts";
import type { OpenCode2Roster } from "./roster.ts";
import type { ActiveTurn, SubagentCall, ThreadState } from "./sessionModel.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Terminal } from "./shells.ts";
import type { OpenCode2Subagents } from "./subagents.ts";
import type { OpenCode2Transport } from "./transport.ts";

export function makeOpenCode2TurnEvents({
  transport,
  roster,
  projection,
  terminal,
  subagents,
  settlement,
}: {
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly projection: OpenCode2Projection;
  readonly terminal: OpenCode2Terminal;
  readonly subagents: OpenCode2Subagents;
  readonly settlement: OpenCode2Settlement;
}) {
  const startCall = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    toolId: string,
  ) {
    const nativeId = `${turn.scope}${toolId}`;
    const call: SubagentCall = {
      toolId,
      nativeId,
      state,
      turn,
      ordinal: projection.ordinalOf(turn, nativeId),
      startedAt: yield* DateTime.now,
      prompt: "",
      title: null,
      agent: undefined,
      model: null,
      background: false,
      run: undefined,
      answer: undefined,
      child: undefined,
      status: "running",
      result: null,
      completedAt: null,
    };
    turn.usedSubagents = true;
    state.calls.set(toolId, call);
    yield* subagents.emitSubagent(call);
  });

  const onTurnEvent = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    event: OpenCode2Client.OpenCode2StreamEvent,
  ) {
    // OpenCode sends nothing when a retry goes through; the provider's first output marks it.
    if (
      turn.retry !== undefined &&
      (event.type === "session.text.started" ||
        event.type === "session.reasoning.started" ||
        event.type === "session.tool.input.started")
    ) {
      yield* projection.emitRetry(state, turn, "completed");
      turn.retry = undefined;
    }
    switch (event.type) {
      case "session.text.started":
      case "session.reasoning.started":
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.text.ended":
      case "session.reasoning.ended": {
        const data = event.data;
        if ("delta" in data && data.delta.length > 0) {
          const nowMs =
            typeof event.created === "number" && Number.isFinite(event.created) && event.created > 0
              ? Math.round(event.created)
              : yield* Clock.currentTimeMillis;
          turn.stepTiming.recordTokenDelta(nowMs, data.assistantMessageID);
        }
        const kind = event.type.startsWith("session.text.") ? "text" : "reasoning";
        return yield* projection.emitText(state, turn, data, kind, (text) =>
          "delta" in data ? text + data.delta : "text" in data ? data.text : text,
        );
      }
      case "session.tool.input.started": {
        const nowMs =
          typeof event.created === "number" && Number.isFinite(event.created) && event.created > 0
            ? Math.round(event.created)
            : yield* Clock.currentTimeMillis;
        turn.stepTiming.recordTokenDelta(nowMs, event.data.assistantMessageID);
        turn.closingText = undefined;
        if (event.data.name === "question") return;
        if (event.data.name === "subagent") return yield* startCall(state, turn, event.data.id);
        turn.tools.set(event.data.id, { name: event.data.name, input: {} });
        turn.startedAt.set(event.data.id, yield* DateTime.now);
        return yield* projection.emitTool(state, turn, event.data.id, "running");
      }
      case "session.tool.input.delta":
        if (event.data.delta.length > 0) {
          const nowMs =
            typeof event.created === "number" && Number.isFinite(event.created) && event.created > 0
              ? Math.round(event.created)
              : yield* Clock.currentTimeMillis;
          turn.stepTiming.recordTokenDelta(nowMs, event.data.assistantMessageID);
        }
        return;
      case "session.tool.input.ended": {
        const nowMs =
          typeof event.created === "number" && Number.isFinite(event.created) && event.created > 0
            ? Math.round(event.created)
            : yield* Clock.currentTimeMillis;
        turn.stepTiming.recordTokenDelta(nowMs, event.data.assistantMessageID);
        return;
      }
      case "session.tool.called": {
        const call = state.calls.get(event.data.id);
        if (call !== undefined) {
          const { input } = event.data;
          call.prompt = stringField(input, "prompt") ?? call.prompt;
          call.title = stringField(input, "description") ?? call.title;
          call.agent = stringField(input, "agent");
          call.model = stringField(input, "model") ?? call.model;
          call.background = input["background"] === true;
          return yield* subagents.emitSubagent(call);
        }
        const tool = turn.tools.get(event.data.id);
        if (tool !== undefined) tool.input = event.data.input;
        return yield* projection.emitTool(state, turn, event.data.id, "running");
      }
      case "session.tool.progress": {
        const call = state.calls.get(event.data.id);
        const childId = stringField(event.data.metadata, "sessionID");
        if (call !== undefined && childId !== undefined)
          yield* subagents.attachChild(call, childId);
        return;
      }
      case "session.tool.success": {
        const call = state.calls.get(event.data.id);
        if (call !== undefined) {
          const childId = stringField(event.data.metadata, "sessionID");
          if (childId !== undefined) yield* subagents.attachChild(call, childId);
          // Background and joined-background calls return at launch; reports settle them.
          if (event.data.metadata?.["status"] === "running") {
            if (call.background) return;
            call.background = true;
            return yield* subagents.emitSubagent(call);
          }
          return yield* settlement.settleCall(
            call,
            "completed",
            subagentOutput(textOf(event.data.content)),
          );
        }
        const shellId = stringField(event.data.metadata, "shellID");
        const tool = turn.tools.get(event.data.id);
        if (
          shellId !== undefined &&
          tool?.name === "shell" &&
          event.data.metadata?.["exit"] === undefined &&
          event.data.metadata?.["signal"] === undefined &&
          event.data.metadata?.["timeout"] !== true
        ) {
          transport.shells.set(shellId, {
            state,
            turn,
            toolId: event.data.id,
            tool,
            command: stringField(tool.input, "command") ?? "Shell command",
            ...(transport.replaying?.awaited.has(shellId) === true ? { awaited: true } : {}),
            running: true,
            output: "",
            cursor: 0,
          });
          const known = transport.shellInfo.get(shellId);
          const ended = transport.replaying?.ended.get(shellId);
          const tracked = transport.shells.get(shellId)!;
          tracked.running =
            ended === undefined && (known === undefined || known.status === "running");
          yield* terminal
            .readShellOutput(shellId, !tracked.running)
            .pipe(Effect.ignore({ log: true }));
          yield* terminal.emitShell(
            shellId,
            tracked.running
              ? "running"
              : (ended?.status ??
                  (known?.status === "killed"
                    ? "interrupted"
                    : known?.exit === 0
                      ? "completed"
                      : "failed")),
            ended?.exit ?? known?.exit,
          );
          if (ended !== undefined) transport.shells.delete(shellId);
          yield* roster.syncRosterAncestors(state);
          return;
        }
        if (shellId !== undefined) transport.shellInfo.delete(shellId);
        const output = textOf(event.data.content);
        yield* projection.emitTool(state, turn, event.data.id, "completed", {
          output,
          files: event.data.content.flatMap((part) => (part.type === "file" ? [part] : [])),
          metadata: event.data.metadata,
        });
        if (
          ![...state.imageJobs.values()].some(
            (job) => job.turn === turn && job.toolId === event.data.id,
          )
        )
          turn.tools.delete(event.data.id);
        return;
      }
      case "session.tool.failed": {
        const aborted = event.data.error.type === "aborted";
        const call = state.calls.get(event.data.id);
        if (call !== undefined) {
          return yield* settlement.settleCall(
            call,
            aborted ? "interrupted" : "failed",
            event.data.error.message,
          );
        }
        yield* projection.emitTool(state, turn, event.data.id, aborted ? "interrupted" : "failed", {
          output: event.data.error.message,
          metadata: event.data.metadata,
        });
        turn.tools.delete(event.data.id);
        return;
      }
      case "session.compaction.started":
        turn.compaction = {
          nativeId: `${turn.providerTurn.id}:compaction:${turn.compactions++}`,
          startedAt: yield* DateTime.now,
        };
        return yield* projection.emitCompaction(state, turn, "running");
      case "session.compaction.ended":
        return yield* projection.emitCompaction(state, turn, "completed", event.data.text);
      case "session.compaction.failed":
        return yield* projection.emitCompaction(state, turn, "failed");
      case "session.step.started": {
        turn.startedSteps += 1;
        turn.models.add(`${event.data.model.providerID}/${event.data.model.id}`);
        const fallbackNowMs = yield* Clock.currentTimeMillis;
        const startedAtMs =
          typeof event.data.started === "number" &&
          Number.isFinite(event.data.started) &&
          event.data.started > 0
            ? Math.round(event.data.started)
            : typeof event.created === "number" &&
                Number.isFinite(event.created) &&
                event.created > 0
              ? Math.round(event.created)
              : fallbackNowMs;
        turn.stepTiming.startStep(startedAtMs, event.data.assistantMessageID, {
          forceStartedAtMs: true,
        });
        return;
      }
      case "session.step.streamed": {
        const streamedAtMs =
          typeof event.created === "number" && Number.isFinite(event.created) && event.created > 0
            ? Math.round(event.created)
            : yield* Clock.currentTimeMillis;
        turn.stepTiming.finishActiveStep(streamedAtMs, event.data.assistantMessageID);
        return;
      }
      case "session.step.ended":
      case "session.step.failed": {
        const tokens = event.data.tokens;
        if (tokens === undefined) return;
        turn.steps += 1;
        turn.usage.input += tokens.input + tokens.cache.read + tokens.cache.write;
        turn.usage.cached += tokens.cache.read;
        turn.usage.cacheWrite += tokens.cache.write;
        turn.usage.output += tokens.output + tokens.reasoning;
        turn.usage.reasoning += tokens.reasoning;
        const endedAtMs =
          typeof event.created === "number" && Number.isFinite(event.created) && event.created > 0
            ? Math.round(event.created)
            : yield* Clock.currentTimeMillis;
        turn.stepTiming.completeStep(tokens.output + tokens.reasoning, endedAtMs, {
          stepId: event.data.assistantMessageID,
          ...(turn.providerTurn.startedAt !== null
            ? { fallbackStartedAtMs: DateTime.toEpochMillis(turn.providerTurn.startedAt) }
            : {}),
        });
        // During an in-flight compaction step, keep cumulative turn billing above, but do NOT
        // emit live pre-compaction context `tokenUsage` that would outlive `emitCompaction`.
        if (turn.compaction !== undefined) {
          return;
        }
        turn.lastStep = tokens;
        const now = yield* DateTime.now;
        const window = transport.windowOf(
          turn.input.runtimePolicy.cwd,
          turn.input.modelSelection.model,
        );
        const reportedModel = [...turn.models].at(-1);
        yield* projection.emitProviderTurn(state, turn, {
          ...turn.providerTurn,
          status: "running",
          completedAt: null,
          ...(reportedModel === undefined ? {} : { model: reportedModel }),
          tokenUsage: {
            usedTokens: tokens.input + tokens.cache.read + tokens.cache.write + tokens.output,
            maxTokens: window ?? null,
            inputTokens: turn.usage.input,
            cachedInputTokens: turn.usage.cached,
            ...(turn.usage.cacheWrite > 0 ? { cacheCreationTokens: turn.usage.cacheWrite } : {}),
            outputTokens: turn.usage.output,
            reasoningOutputTokens: turn.usage.reasoning,
            ...toLiveTurnTimingFields(turn.stepTiming.summarize()),
            updatedAt: DateTime.formatIso(now),
          },
        });
        return;
      }
      case "session.retry.scheduled":
        return yield* projection.updateRetry(
          state,
          turn,
          event.data,
          event.data.at - event.created,
        );
      case "session.execution.started":
        turn.heldEnd = undefined;
        return;
      case "session.execution.succeeded":
        return yield* settlement.endExecution(state, turn, {
          status: turn.interrupted ? "interrupted" : "completed",
        });
      case "session.execution.interrupted":
        return yield* settlement.endExecution(state, turn, { status: "interrupted" });
      case "session.execution.failed": {
        const { type, message, status, response } = event.data.error;
        return yield* settlement.endExecution(state, turn, {
          status: "failed",
          failure: makeProviderFailure({
            message: readableProviderErrorMessage(message, status, response?.body),
            code: type,
            class: isUsageLimit(event.data.error) ? "usage_limit" : "provider_error",
            resetAt: claudeUsageLimit(message)?.resetAt ?? null,
          }),
        });
      }
      default:
        return;
    }
  });
  return { onTurnEvent };
}
export type OpenCode2TurnEvents = ReturnType<typeof makeOpenCode2TurnEvents>;
