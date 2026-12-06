const MIN_STEP_DECODE_MS = 50;
const MAX_PLAUSIBLE_DECODE_TPS = 2_000;
const MIN_STEP_MODEL_DURATION_MS = 10;
const MAX_STEP_DURATION_MS = 60 * 60 * 1_000;

export interface TurnStepTimingSummary {
  readonly ttftMs?: number;
  readonly decodeMs?: number;
  readonly modelDurationMs?: number;
  readonly latestStepOutputTokens?: number;
  readonly latestStepDecodeMs?: number;
}

export interface LiveTurnTimingFields {
  readonly ttftMs?: number;
  readonly decodeMs?: number;
  readonly durationMs?: number;
  readonly latestStepOutputTokens?: number;
  readonly latestStepDecodeMs?: number;
}

interface TrackedStep {
  readonly id: string;
  startedAtMs?: number;
  firstTokenAtMs?: number;
  lastDeltaAtMs?: number;
  endedAtMs?: number;
  outputTokens: number;
  finalized: boolean;
}

function isPlausibleDecodeWindow(outputTokens: number, decodeMs: number): boolean {
  if (!Number.isFinite(decodeMs) || decodeMs < MIN_STEP_DECODE_MS) return false;
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return false;
  return outputTokens / (decodeMs / 1_000) <= MAX_PLAUSIBLE_DECODE_TPS;
}

export interface TurnStepTimingTracker {
  /** Mark the start of an LLM request step (e.g. turn start, message_start, or tool completion). */
  readonly startStep: (nowMs: number, stepId?: string) => void;
  /** Record a non-empty streamed output/thinking/tool-arg token delta for the active step. */
  readonly recordTokenDelta: (nowMs: number, stepId?: string) => void;
  /**
   * Commit or update output token usage for a step.
   * When `keepOpen` is true (e.g. Claude `message_delta`), the step stays active for subsequent deltas.
   */
  readonly completeStep: (
    outputTokens: number,
    nowMs: number,
    options?: {
      readonly stepId?: string;
      readonly fallbackStartedAtMs?: number;
      readonly keepOpen?: boolean;
    },
  ) => void;
  /** Close the currently open step (e.g. Claude `message_stop`) without overwriting its output count. */
  readonly finishActiveStep: (nowMs: number, stepId?: string) => void;
  /** Aggregate measured timing across all completed/reported steps; omits all fields if nothing elapsed. */
  readonly summarize: () => TurnStepTimingSummary;
}

/**
 * Lightweight, monotonic per-turn LLM step timing tracker shared by native streaming adapters
 * (Claude Code, Codex, OpenCode v1/v2, Pi). Records true per-step TTFT, post-TTFT decode duration
 * (excluding tool execution waits and multi-step TTFT gaps), and latest-step decode speed while
 * emitting zero fields on instant (0ms) synthetic mock fixtures.
 */
export function createTurnStepTimingTracker(): TurnStepTimingTracker {
  const orderedSteps: Array<TrackedStep> = [];
  const stepsById = new Map<string, TrackedStep>();
  let activeStep: TrackedStep | null = null;
  let nextAnonymousId = 0;

  const ensureStep = (stepId: string | undefined, startedAtMs?: number): TrackedStep => {
    if (stepId !== undefined) {
      const existing = stepsById.get(stepId);
      if (existing !== undefined) {
        if (startedAtMs !== undefined && existing.startedAtMs === undefined) {
          existing.startedAtMs = startedAtMs;
        }
        return existing;
      }
    }
    if (stepId === undefined && activeStep !== null && !activeStep.finalized) {
      if (startedAtMs !== undefined && activeStep.startedAtMs === undefined) {
        activeStep.startedAtMs = startedAtMs;
      }
      return activeStep;
    }
    const id = stepId ?? `step:${nextAnonymousId++}`;
    const created: TrackedStep = {
      id,
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
      outputTokens: 0,
      finalized: false,
    };
    orderedSteps.push(created);
    stepsById.set(id, created);
    return created;
  };

  return {
    startStep(nowMs: number, stepId?: string): void {
      if (!Number.isFinite(nowMs)) return;
      const step = ensureStep(stepId, nowMs);
      if (step.startedAtMs === undefined) {
        step.startedAtMs = nowMs;
      }
      step.finalized = false;
      activeStep = step;
    },

    recordTokenDelta(nowMs: number, stepId?: string): void {
      if (!Number.isFinite(nowMs)) return;
      const step = ensureStep(stepId);
      activeStep = step;
      if (step.firstTokenAtMs === undefined) {
        step.firstTokenAtMs = nowMs;
      }
      step.lastDeltaAtMs =
        step.lastDeltaAtMs === undefined ? nowMs : Math.max(step.lastDeltaAtMs, nowMs);
    },

    completeStep(
      outputTokens: number,
      nowMs: number,
      options?: {
        readonly stepId?: string;
        readonly fallbackStartedAtMs?: number;
        readonly keepOpen?: boolean;
      },
    ): void {
      if (!Number.isFinite(nowMs)) return;
      const normalizedOutput =
        Number.isFinite(outputTokens) && outputTokens > 0 ? Math.trunc(outputTokens) : 0;
      const step = ensureStep(options?.stepId, options?.fallbackStartedAtMs);
      if (step.startedAtMs === undefined && options?.fallbackStartedAtMs !== undefined) {
        step.startedAtMs = options.fallbackStartedAtMs;
      }
      step.outputTokens = Math.max(step.outputTokens, normalizedOutput);
      const endMs = step.lastDeltaAtMs !== undefined ? Math.max(nowMs, step.lastDeltaAtMs) : nowMs;
      step.endedAtMs = step.endedAtMs === undefined ? endMs : Math.max(step.endedAtMs, endMs);
      if (options?.keepOpen === true) {
        activeStep = step;
      } else {
        step.finalized = true;
        if (activeStep === step) {
          activeStep = null;
        }
      }
    },

    finishActiveStep(nowMs: number, stepId?: string): void {
      if (!Number.isFinite(nowMs)) return;
      const step = stepId !== undefined ? stepsById.get(stepId) : activeStep;
      if (step === undefined || step === null) return;
      const endMs = step.lastDeltaAtMs !== undefined ? Math.max(nowMs, step.lastDeltaAtMs) : nowMs;
      step.endedAtMs = step.endedAtMs === undefined ? endMs : Math.max(step.endedAtMs, endMs);
      step.finalized = true;
      if (activeStep === step) {
        activeStep = null;
      }
    },

    summarize(): TurnStepTimingSummary {
      let ttftSum = 0;
      let ttftCount = 0;
      let modelDurationSum = 0;
      let hasModelDuration = false;
      let decodeSum = 0;
      let outputStepsCount = 0;
      let decodedOutputStepsCount = 0;
      let totalOutputTokens = 0;
      let latestStepOutputTokens: number | undefined;
      let latestStepDecodeMs: number | undefined;

      for (const step of orderedSteps) {
        const endMs = step.endedAtMs ?? step.lastDeltaAtMs;
        let stepModelDurationMs: number | undefined;
        if (step.startedAtMs !== undefined && endMs !== undefined) {
          const rawDuration = Math.round(endMs - step.startedAtMs);
          if (rawDuration >= MIN_STEP_MODEL_DURATION_MS && rawDuration <= MAX_STEP_DURATION_MS) {
            stepModelDurationMs = rawDuration;
            modelDurationSum += rawDuration;
            hasModelDuration = true;
          }
        }
        if (step.startedAtMs !== undefined && step.firstTokenAtMs !== undefined) {
          const rawTtft = Math.round(step.firstTokenAtMs - step.startedAtMs);
          if (rawTtft > 0 && rawTtft <= MAX_STEP_DURATION_MS) {
            ttftSum += rawTtft;
            ttftCount += 1;
          }
        }
        if (step.outputTokens > 0 && endMs !== undefined) {
          outputStepsCount += 1;
          totalOutputTokens += step.outputTokens;
          if (step.firstTokenAtMs !== undefined) {
            const rawDecode = Math.round(endMs - step.firstTokenAtMs);
            const clampedDecode =
              stepModelDurationMs === undefined
                ? rawDecode
                : Math.min(rawDecode, stepModelDurationMs);
            if (isPlausibleDecodeWindow(step.outputTokens, clampedDecode)) {
              decodeSum += clampedDecode;
              decodedOutputStepsCount += 1;
              latestStepOutputTokens = step.outputTokens;
              latestStepDecodeMs = clampedDecode;
            }
          }
        }
      }

      const modelDurationMs = hasModelDuration
        ? Math.max(0, Math.round(modelDurationSum))
        : undefined;
      const rawAvgTtftMs = ttftCount > 0 ? Math.max(0, Math.round(ttftSum / ttftCount)) : undefined;
      const ttftMs =
        rawAvgTtftMs === undefined
          ? undefined
          : modelDurationMs === undefined
            ? rawAvgTtftMs
            : Math.min(rawAvgTtftMs, modelDurationMs);
      const rawAggregatedDecodeMs =
        outputStepsCount > 0 && decodedOutputStepsCount === outputStepsCount
          ? Math.max(0, Math.round(decodeSum))
          : undefined;
      const clampedAggregatedDecodeMs =
        rawAggregatedDecodeMs === undefined
          ? undefined
          : modelDurationMs === undefined
            ? rawAggregatedDecodeMs
            : Math.min(rawAggregatedDecodeMs, modelDurationMs);
      const decodeMs =
        clampedAggregatedDecodeMs !== undefined &&
        isPlausibleDecodeWindow(totalOutputTokens, clampedAggregatedDecodeMs)
          ? clampedAggregatedDecodeMs
          : undefined;

      return {
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(decodeMs !== undefined ? { decodeMs } : {}),
        ...(modelDurationMs !== undefined ? { modelDurationMs } : {}),
        ...(latestStepOutputTokens !== undefined && latestStepDecodeMs !== undefined
          ? { latestStepOutputTokens, latestStepDecodeMs }
          : {}),
      };
    },
  };
}

export function toLiveTurnTimingFields(summary: TurnStepTimingSummary): LiveTurnTimingFields {
  return {
    ...(summary.ttftMs !== undefined ? { ttftMs: summary.ttftMs } : {}),
    ...(summary.decodeMs !== undefined ? { decodeMs: summary.decodeMs } : {}),
    ...(summary.modelDurationMs !== undefined ? { durationMs: summary.modelDurationMs } : {}),
    ...(summary.latestStepOutputTokens !== undefined && summary.latestStepDecodeMs !== undefined
      ? {
          latestStepOutputTokens: summary.latestStepOutputTokens,
          latestStepDecodeMs: summary.latestStepDecodeMs,
        }
      : {}),
  };
}

export function toTurnTokenTimingFields(summary: TurnStepTimingSummary): TurnStepTimingSummary {
  return {
    ...(summary.ttftMs !== undefined ? { ttftMs: summary.ttftMs } : {}),
    ...(summary.decodeMs !== undefined ? { decodeMs: summary.decodeMs } : {}),
    ...(summary.modelDurationMs !== undefined ? { modelDurationMs: summary.modelDurationMs } : {}),
    ...(summary.latestStepOutputTokens !== undefined && summary.latestStepDecodeMs !== undefined
      ? {
          latestStepOutputTokens: summary.latestStepOutputTokens,
          latestStepDecodeMs: summary.latestStepDecodeMs,
        }
      : {}),
  };
}
