import { Model, Provider, SessionMessage } from "@opencode/client/effect";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import { SKILL_MENTION_PATTERN } from "@prismux/core-shared/composerInlineTokens";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { toTurnTokenTimingFields } from "@prismux/provider-core/server/turnStepTiming";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as OpenCodeRuntime from "../OpenCodeRuntime.js";
import { OPENCODE_PROVIDER } from "../protocol.js";
import type { ActiveTurn, ModelRef } from "./sessionModel.js";

export const NativeGoal = Schema.NullOr(
  Schema.Struct({
    objective: Schema.NonEmptyString,
    status: Schema.Literals(["active", "paused", "complete"]),
    rounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    reason: Schema.optional(Schema.String),
  }),
);

export const decodeGoal = Schema.decodeUnknownEffect(NativeGoal);

export const NativeTodoList = Schema.Struct({
  todos: Schema.Array(
    Schema.Struct({
      content: Schema.String,
      status: Schema.Literals(["pending", "in_progress", "completed", "cancelled"]),
    }),
  ),
});

export const isNativeTodoList = Schema.is(NativeTodoList);

export const ref = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver: OPENCODE_PROVIDER,
  nativeId,
  strength,
});

export const sessionIdOf = (providerThread: OrchestrationV2ProviderThread) => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  return nativeId === undefined || nativeId === null
    ? Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: OPENCODE_PROVIDER,
          detail: `Provider thread ${providerThread.id} has no OpenCode session`,
        }),
      )
    : Effect.succeed(nativeId);
};

export const textOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
  content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

export const stringField = (record: unknown, key: string) => {
  const value =
    typeof record === "object" && record !== null && key in record
      ? Reflect.get(record, key)
      : undefined;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
};

export const reportOutcome = (state: string | undefined) =>
  state === "completed"
    ? ("completed" as const)
    : state === "error"
      ? ("failed" as const)
      : state === "cancelled"
        ? ("cancelled" as const)
        : ("unknown" as const);

export const subagentOutput = (text: string) =>
  /^<subagent\b[^>]*>\n?([\s\S]*?)\n?<\/subagent>$/.exec(text.trim())?.[1] ?? text;

export const isContinuation = (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
  turnInput.message.createdBy === "agent" && turnInput.message.creationSource === "provider";

export const wakeTurnId = (sessionId: string, attemptId: string) =>
  `${sessionId}:wake:${attemptId}`;

const isWakeTurn = (turn: OrchestrationV2ProviderTurn) =>
  turn.nativeTurnRef?.nativeId?.includes(":wake:") === true;

// OpenCode's claude-agent reports a spent Claude plan as provider.unknown with Claude's own text.
export const claudeUsageLimit = (message: string | undefined) =>
  message !== undefined && /^You've hit your [^\n·]*\blimit\b/.test(message)
    ? { resetAt: /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/.exec(message)?.[1] ?? null }
    : undefined;

// OpenCode types an empty balance as provider.quota too, but it answers
// that with HTTP 402 and it never resets. Usage windows and budgets are 429.
export const isUsageLimit = (error: {
  readonly type: string;
  readonly status?: number | undefined;
  readonly message: string;
}) =>
  (error.type === "provider.quota" && error.status !== 402) ||
  error.type === "provider.rate-limit" ||
  claudeUsageLimit(error.message) !== undefined;

// msg_ IDs cannot cross sessions; include session identity because T3 IDs repeat across environments.
// Pre-acknowledgement IDs also establish fork/rollback boundaries.
export const turnPromptId = (sessionId: string, attemptId: string) =>
  SessionMessage.ID.make(`msg_prismux_turn_${sessionId}:${attemptId}`);

export const steerPromptId = (sessionId: string, messageId: string) =>
  SessionMessage.ID.make(`msg_prismux_steer_${sessionId}:${messageId}`);

export const isOwnPrompt = (inboxId: string) => inboxId.startsWith("msg_prismux_");

export const promptOf = (turn: OrchestrationV2ProviderTurn) => {
  const nativeId = turn.nativeTurnRef?.nativeId;
  return nativeId?.startsWith("msg_") === true ? nativeId : undefined;
};

export const boundaryAfter = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  kept: OrchestrationV2ProviderTurn | undefined,
  prompts: ReadonlySet<string>,
) => {
  const later = turns
    .filter(
      (turn) =>
        turn.providerThreadId === providerThreadId &&
        (kept === undefined || turn.ordinal > kept.ordinal),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
  if (later.some((turn) => promptOf(turn) === undefined && !isWakeTurn(turn))) {
    return Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: OPENCODE_PROVIDER,
        detail:
          "This OpenCode conversation has turns from an earlier Prismux version, so it can't be cut there.",
      }),
    );
  }
  return Effect.succeed(
    later.map(promptOf).find((messageId) => messageId !== undefined && prompts.has(messageId)) ??
      null,
  );
};

export const isProviderAdapterError = Schema.is(ProviderAdapter.ProviderAdapterV2Error);

// A saved or inherited variant the catalog model does not list makes OpenCode reject the turn.
export const modelRef = (
  selection: ProviderAdapter.ProviderAdapterV2TurnInput["modelSelection"],
  listedVariants: ReadonlySet<string> | undefined,
) => {
  const parsed = OpenCodeRuntime.parseOpenCodeModelSlug(selection.model);
  if (parsed === null) return undefined;
  const selected = OpenCodeRuntime.openCodeVariant(selection);
  const variant =
    selected === undefined || listedVariants === undefined || listedVariants.has(selected)
      ? selected
      : undefined;
  return Model.Ref.make({
    providerID: Provider.ID.make(parsed.providerID),
    id: Model.ID.make(parsed.modelID),
    ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
  });
};

export const malformedModel = (model: string) =>
  `OpenCode model '${model}' must use provider/model format`;

// OpenCode 2 reports a session created without a variant as variant "default".
export const sameModel = (left: ModelRef, right: ModelRef | undefined) =>
  left.providerID === right?.providerID &&
  left.id === right?.id &&
  (left.variant ?? "default") === (right?.variant ?? "default");

export const agentFor = (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
  input.runtimePolicy.interactionMode === "plan" ? "plan" : "build";

export const commandOf = (text: string) => {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match === null ? undefined : { name: match[1]!, text: match[2] ?? "" };
};

export const skillMentions = (text: string) => [
  ...new Set([...text.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => match[2] ?? [])),
];

export const turnTokenUsage = (turn: ActiveTurn, status: OrchestrationV2ProviderTurn["status"]) => {
  // A step whose start was missed, in a reconnect gap or as an unreadable event, ran on an unreported model.
  const models =
    turn.models.size === 0 || turn.missedEvents || turn.steps > turn.startedSteps
      ? {}
      : { models: [...turn.models] };
  return turn.steps === 0
    ? {
        usageScope: "main_agent" as const,
        usageStatus: "unavailable" as const,
        hasSubagents: turn.usedSubagents,
        ...models,
      }
    : {
        ...models,
        usageScope: "main_agent" as const,
        usageStatus:
          status === "completed" && !turn.missedEvents && turn.steps >= turn.startedSteps
            ? ("complete" as const)
            : ("partial" as const),
        inputTokens: turn.usage.input,
        cachedInputTokens: turn.usage.cached,
        cacheCreationTokens: turn.usage.cacheWrite,
        outputTokens: turn.usage.output,
        reasoningTokens: turn.usage.reasoning,
        ...toTurnTokenTimingFields(turn.stepTiming.summarize()),
        hasSubagents: turn.usedSubagents,
      };
};
