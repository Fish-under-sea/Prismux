const MIN_STEP_DECODE_MS = 50;
const MAX_PLAUSIBLE_DECODE_TPS = 2_000;
const MIN_STEP_MODEL_DURATION_MS = 10;
const MAX_STEP_DURATION_MS = 60 * 60 * 1_000;
const MIN_PARTIAL_DECODED_OUTPUT_TOKENS = 20;
const MIN_PARTIAL_DECODE_COVERAGE_RATIO = 0.5;

export interface TurnStepTimingSummary {
  readonly ttftMs?: number;
  readonly decodeMs?: number;
  readonly decodedOutputTokens?: number;
  readonly modelDurationMs?: number;
  readonly latestStepOutputTokens?: number;
  readonly latestStepDecodeMs?: number;
}

export interface LiveTurnTimingFields {
  readonly ttftMs?: number;
  readonly decodeMs?: number;
  readonly decodedOutputTokens?: number;
  readonly durationMs?: number;
  readonly latestStepOutputTokens?: number;
  readonly latestStepDecodeMs?: number;
}

interface TrackedStep {
  id: string;
  anonymous: boolean;
  startedAtMs?: number;
  explicitTtftMs?: number;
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

function sanitizeExplicitTtft(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 && rounded <= MAX_STEP_DURATION_MS ? rounded : undefined;
}

export interface TurnStepTimingTracker {
  /** Mark the start of an LLM request step (e.g. turn start, requesting status, or tool completion). */
  readonly startStep: (
    nowMs: number,
    stepId?: string,
    options?: {
      readonly forceStartedAtMs?: boolean;
      readonly explicitTtftMs?: number;
    },
  ) => void;
  /** Record a non-empty streamed output/thinking/tool-arg token delta for the active step. */
  readonly recordTokenDelta: (nowMs: number, stepId?: string) => void;
  /**
   * Commit or update output token usage for a step.
   * When `keepOpen` is true (e.g. Claude `message_delta`), the step stays active for subsequent deltas.
   * When `endedAtMs` is omitted and the step was already frozen via `finishActiveStep`, its frozen
   * stream-end timestamp is preserved so delayed post-tool usage reports never pull tool waits into decodeMs.
   */
  readonly completeStep: (
    outputTokens: number,
    nowMs: number,
    options?: {
      readonly stepId?: string;
      readonly fallbackStartedAtMs?: number;
      readonly endedAtMs?: number;
      readonly explicitTtftMs?: number;
      readonly keepOpen?: boolean;
    },
  ) => void;
  /** Close the currently open step (e.g. `message_stop`, `step.streamed`, or entering tool execution). */
  readonly finishActiveStep: (nowMs: number, stepId?: string) => void;
  /** Aggregate measured timing across all completed/reported steps; omits all fields if nothing elapsed. */
  readonly summarize: () => TurnStepTimingSummary;
}

/**
 * Lightweight, monotonic per-turn LLM step timing tracker shared by native streaming adapters
 * (Claude Code, Codex, OpenCode v1/v2, Pi, ACP). Records true per-step TTFT, post-TTFT decode
 * duration (excluding tool execution waits and multi-step TTFT gaps), matched partial-coverage
 * `decodedOutputTokens`, and latest-step decode speed while emitting zero fields on instant (0ms)
 * synthetic mock fixtures.
 */
export function createTurnStepTimingTracker(): TurnStepTimingTracker {
  const orderedSteps: Array<TrackedStep> = [];
  const stepsById = new Map<string, TrackedStep>();
  let activeStep: TrackedStep | null = null;
  let nextAnonymousId = 0;

  const adoptAnonymousStep = (step: TrackedStep, stepId: string): TrackedStep => {
    stepsById.delete(step.id);
    step.id = stepId;
    step.anonymous = false;
    stepsById.set(stepId, step);
    return step;
  };

  const ensureStep = (
    stepId: string | undefined,
    startedAtMs?: number,
    options?: { readonly adoptUnfinalizedAnonymous?: boolean },
  ): TrackedStep => {
    if (stepId !== undefined) {
      const existing = stepsById.get(stepId);
      if (existing !== undefined) {
        if (startedAtMs !== undefined && existing.startedAtMs === undefined) {
          existing.startedAtMs = startedAtMs;
        }
        return existing;
      }
      if (
        options?.adoptUnfinalizedAnonymous === true &&
        activeStep !== null &&
        !activeStep.finalized &&
        activeStep.anonymous
      ) {
        const adopted = adoptAnonymousStep(activeStep, stepId);
        if (startedAtMs !== undefined && adopted.startedAtMs === undefined) {
          adopted.startedAtMs = startedAtMs;
        }
        return adopted;
      }
    }
    if (stepId === undefined && activeStep !== null && !activeStep.finalized) {
      if (startedAtMs !== undefined && activeStep.startedAtMs === undefined) {
        activeStep.startedAtMs = startedAtMs;
      }
      return activeStep;
    }
    const anonymous = stepId === undefined;
    const id = stepId ?? `step:${nextAnonymousId++}`;
    const created: TrackedStep = {
      id,
      anonymous,
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
      outputTokens: 0,
      finalized: false,
    };
    orderedSteps.push(created);
    stepsById.set(id, created);
    return created;
  };

  return {
    startStep(
      nowMs: number,
      stepId?: string,
      options?: {
        readonly forceStartedAtMs?: boolean;
        readonly explicitTtftMs?: number;
      },
    ): void {
      if (!Number.isFinite(nowMs)) return;
      const canAdopt =
        stepId !== undefined &&
        activeStep !== null &&
        !activeStep.finalized &&
        activeStep.anonymous &&
        activeStep.outputTokens === 0;
      const step = ensureStep(stepId, nowMs, { adoptUnfinalizedAnonymous: canAdopt });
      const explicitTtft = sanitizeExplicitTtft(options?.explicitTtftMs);
      if (explicitTtft !== undefined) {
        step.explicitTtftMs = explicitTtft;
      }
      if (options?.forceStartedAtMs === true) {
        step.startedAtMs = nowMs;
      } else if (step.startedAtMs === undefined) {
        step.startedAtMs = nowMs;
      } else if (
        stepId === undefined &&
        step.anonymous &&
        step.firstTokenAtMs === undefined &&
        step.outputTokens === 0 &&
        !step.finalized
      ) {
        // Advance anonymous request start when multiple parallel tools finish before the next LLM step begins.
        step.startedAtMs = nowMs;
      }
      step.finalized = false;
      activeStep = step;
    },

    recordTokenDelta(nowMs: number, stepId?: string): void {
      if (!Number.isFinite(nowMs)) return;
      const step = ensureStep(stepId, undefined, { adoptUnfinalizedAnonymous: true });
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
        readonly endedAtMs?: number;
        readonly explicitTtftMs?: number;
        readonly keepOpen?: boolean;
      },
    ): void {
      if (!Number.isFinite(nowMs)) return;
      const normalizedOutput =
        Number.isFinite(outputTokens) && outputTokens > 0 ? Math.trunc(outputTokens) : 0;
      const step = ensureStep(options?.stepId, options?.fallbackStartedAtMs, {
        adoptUnfinalizedAnonymous: true,
      });
      if (step.startedAtMs === undefined && options?.fallbackStartedAtMs !== undefined) {
        step.startedAtMs = options.fallbackStartedAtMs;
      }
      const explicitTtft = sanitizeExplicitTtft(options?.explicitTtftMs);
      if (explicitTtft !== undefined) {
        step.explicitTtftMs = explicitTtft;
      }
      step.outputTokens = Math.max(step.outputTokens, normalizedOutput);

      if (options?.endedAtMs !== undefined && Number.isFinite(options.endedAtMs)) {
        const explicitEnd =
          step.lastDeltaAtMs !== undefined
            ? Math.max(options.endedAtMs, step.lastDeltaAtMs)
            : options.endedAtMs;
        step.endedAtMs = explicitEnd;
      } else if (step.finalized && step.endedAtMs !== undefined) {
        // Preserve stream-end timestamp frozen earlier via finishActiveStep (e.g. post-tool usage flush).
      } else {
        const endMs =
          step.lastDeltaAtMs !== undefined ? Math.max(nowMs, step.lastDeltaAtMs) : nowMs;
        step.endedAtMs = step.endedAtMs === undefined ? endMs : Math.max(step.endedAtMs, endMs);
      }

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
      let step: TrackedStep | null | undefined =
        stepId !== undefined ? stepsById.get(stepId) : activeStep;
      if (
        step === undefined &&
        stepId !== undefined &&
        activeStep !== null &&
        activeStep.anonymous
      ) {
        step = adoptAnonymousStep(activeStep, stepId);
      }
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
      let decodedOutputTokensSum = 0;
      let latestStepOutputTokens: number | undefined;
      let latestStepDecodeMs: number | undefined;

      for (const step of orderedSteps) {
        const endMs = step.endedAtMs ?? step.lastDeltaAtMs;
        const measuredTtft =
          step.startedAtMs !== undefined && step.firstTokenAtMs !== undefined
            ? Math.round(step.firstTokenAtMs - step.startedAtMs)
            : undefined;
        const stepTtftMs =
          step.explicitTtftMs ??
          (measuredTtft !== undefined && measuredTtft > 0 && measuredTtft <= MAX_STEP_DURATION_MS
            ? measuredTtft
            : undefined);
        if (stepTtftMs !== undefined) {
          ttftSum += stepTtftMs;
          ttftCount += 1;
        }

        const rawDecode =
          step.firstTokenAtMs !== undefined && endMs !== undefined
            ? Math.round(endMs - step.firstTokenAtMs)
            : undefined;

        let stepModelDurationMs: number | undefined;
        if (step.startedAtMs !== undefined && endMs !== undefined) {
          let rawDuration = Math.round(endMs - step.startedAtMs);
          if (step.explicitTtftMs !== undefined) {
            const minWithExplicitTtft =
              step.explicitTtftMs + (rawDecode !== undefined && rawDecode > 0 ? rawDecode : 0);
            rawDuration = Math.max(rawDuration, minWithExplicitTtft);
          }
          if (rawDuration >= MIN_STEP_MODEL_DURATION_MS && rawDuration <= MAX_STEP_DURATION_MS) {
            stepModelDurationMs = rawDuration;
            modelDurationSum += rawDuration;
            hasModelDuration = true;
          }
        } else if (step.explicitTtftMs !== undefined && rawDecode !== undefined && rawDecode >= 0) {
          const syntheticDuration = step.explicitTtftMs + rawDecode;
          if (
            syntheticDuration >= MIN_STEP_MODEL_DURATION_MS &&
            syntheticDuration <= MAX_STEP_DURATION_MS
          ) {
            stepModelDurationMs = syntheticDuration;
            modelDurationSum += syntheticDuration;
            hasModelDuration = true;
          }
        }

        if (step.outputTokens > 0 && endMs !== undefined) {
          outputStepsCount += 1;
          totalOutputTokens += step.outputTokens;
          if (rawDecode !== undefined) {
            const clampedDecode =
              stepModelDurationMs === undefined
                ? rawDecode
                : Math.min(rawDecode, stepModelDurationMs);
            if (isPlausibleDecodeWindow(step.outputTokens, clampedDecode)) {
              decodeSum += clampedDecode;
              decodedOutputStepsCount += 1;
              decodedOutputTokensSum += step.outputTokens;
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

      const isFullDecodeCoverage =
        outputStepsCount > 0 && decodedOutputStepsCount === outputStepsCount;
      const isQualifiedPartialCoverage =
        !isFullDecodeCoverage &&
        decodedOutputStepsCount > 0 &&
        totalOutputTokens > 0 &&
        decodedOutputTokensSum >= MIN_PARTIAL_DECODED_OUTPUT_TOKENS &&
        decodedOutputTokensSum / totalOutputTokens >= MIN_PARTIAL_DECODE_COVERAGE_RATIO;

      const rawAggregatedDecodeMs =
        isFullDecodeCoverage || isQualifiedPartialCoverage
          ? Math.max(0, Math.round(decodeSum))
          : undefined;
      const clampedAggregatedDecodeMs =
        rawAggregatedDecodeMs === undefined
          ? undefined
          : modelDurationMs === undefined
            ? rawAggregatedDecodeMs
            : Math.min(rawAggregatedDecodeMs, modelDurationMs);
      const numeratorForDecode = isFullDecodeCoverage ? totalOutputTokens : decodedOutputTokensSum;
      const decodeMs =
        clampedAggregatedDecodeMs !== undefined &&
        isPlausibleDecodeWindow(numeratorForDecode, clampedAggregatedDecodeMs)
          ? clampedAggregatedDecodeMs
          : undefined;
      const decodedOutputTokens =
        decodeMs !== undefined && isQualifiedPartialCoverage ? decodedOutputTokensSum : undefined;

      return {
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(decodeMs !== undefined ? { decodeMs } : {}),
        ...(decodedOutputTokens !== undefined ? { decodedOutputTokens } : {}),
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
    ...(summary.decodedOutputTokens !== undefined
      ? { decodedOutputTokens: summary.decodedOutputTokens }
      : {}),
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
    ...(summary.decodedOutputTokens !== undefined
      ? { decodedOutputTokens: summary.decodedOutputTokens }
      : {}),
    ...(summary.modelDurationMs !== undefined ? { modelDurationMs: summary.modelDurationMs } : {}),
    ...(summary.latestStepOutputTokens !== undefined && summary.latestStepDecodeMs !== undefined
      ? {
          latestStepOutputTokens: summary.latestStepOutputTokens,
          latestStepDecodeMs: summary.latestStepDecodeMs,
        }
      : {}),
  };
}
