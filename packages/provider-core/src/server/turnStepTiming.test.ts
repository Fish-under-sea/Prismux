import { describe, expect, it } from "vite-plus/test";

import {
  createTurnStepTimingTracker,
  toLiveTurnTimingFields,
  toTurnTokenTimingFields,
} from "./turnStepTiming.ts";

describe("createTurnStepTimingTracker", () => {
  it("emits zero fields on instant 0ms synthetic fixtures", () => {
    const tracker = createTurnStepTimingTracker();
    tracker.startStep(1_000, "msg-1");
    tracker.recordTokenDelta(1_000, "msg-1");
    tracker.completeStep(120, 1_000, { stepId: "msg-1" });
    expect(tracker.summarize()).toEqual({});
    expect(toLiveTurnTimingFields(tracker.summarize())).toEqual({});
    expect(toTurnTokenTimingFields(tracker.summarize())).toEqual({});
  });

  it("tracks multi-step TTFT, decodeMs, modelDurationMs, and latest step speed while excluding tool pauses", () => {
    const tracker = createTurnStepTimingTracker();
    // Step 1: start=0, firstToken=1500 (TTFT=1500ms), end=3500 (decode=2000ms, modelDur=3500ms), 400 out (200 tok/s)
    tracker.startStep(0, "step-1");
    tracker.recordTokenDelta(1_500, "step-1");
    tracker.completeStep(400, 3_500, { stepId: "step-1" });

    // Tool runs from 3_500 -> 23_500 (20s tool execution gap must NOT count!)
    // Step 2: start=23_500, firstToken=25_000 (TTFT=1500ms), end=27_500 (decode=2500ms, modelDur=4000ms), 1000 out (400 tok/s)
    tracker.startStep(23_500, "step-2");
    tracker.recordTokenDelta(25_000, "step-2");
    tracker.completeStep(1_000, 27_500, { stepId: "step-2" });

    const summary = tracker.summarize();
    expect(summary).toEqual({
      ttftMs: 1_500,
      decodeMs: 4_500, // 2000 + 2500 (excludes 20s tool pause + 3s combined TTFT!)
      modelDurationMs: 7_500, // 3500 + 4000
      latestStepOutputTokens: 1_000,
      latestStepDecodeMs: 2_500,
    });
    expect(toLiveTurnTimingFields(summary)).toEqual({
      ttftMs: 1_500,
      decodeMs: 4_500,
      durationMs: 7_500,
      latestStepOutputTokens: 1_000,
      latestStepDecodeMs: 2_500,
    });
  });

  it("guards micro-burst decode windows (< 50ms or > 2000 tok/s) without corrupting TTFT or modelDurationMs", () => {
    const tracker = createTurnStepTimingTracker();
    tracker.startStep(0, "burst-step");
    tracker.recordTokenDelta(2_000, "burst-step");
    // 10ms burst with 500 tokens => 50,000 tok/s (unplausible buffered flush)
    tracker.completeStep(500, 2_010, { stepId: "burst-step" });

    const summary = tracker.summarize();
    expect(summary).toEqual({
      ttftMs: 2_000,
      modelDurationMs: 2_010,
    });
    expect(summary.decodeMs).toBeUndefined();
    expect(summary.latestStepDecodeMs).toBeUndefined();
  });

  it("advances anonymous startStep across parallel tool completions before the next model delta", () => {
    const tracker = createTurnStepTimingTracker();
    // Parallel tool 1 completes at 1_000, tool 2 completes at 16_000 (15s later!)
    tracker.startStep(1_000);
    tracker.startStep(16_000);
    tracker.recordTokenDelta(17_200);
    tracker.completeStep(200, 19_200);

    expect(tracker.summarize()).toEqual({
      ttftMs: 1_200,
      decodeMs: 2_000,
      modelDurationMs: 3_200,
      latestStepOutputTokens: 200,
      latestStepDecodeMs: 2_000,
    });
  });

  it("adopts anonymous active steps when a named stepId arrives later and preserves frozen stream-end timestamps", () => {
    const tracker = createTurnStepTimingTracker();
    // Request starts anonymously (e.g. status:requesting), message_start binds id, stream finishes before a 20s tool
    tracker.startStep(1_000);
    tracker.startStep(2_200, "msg-1", { explicitTtftMs: 1_150 });
    tracker.recordTokenDelta(2_210, "msg-1");
    tracker.finishActiveStep(3_210, "msg-1");
    // 20s tool runs, usage arrives at 23_210 without overriding frozen 3_210 stream end!
    tracker.completeStep(150, 23_210, { stepId: "msg-1" });

    expect(tracker.summarize()).toEqual({
      ttftMs: 1_150,
      decodeMs: 1_000,
      modelDurationMs: 2_210,
      latestStepOutputTokens: 150,
      latestStepDecodeMs: 1_000,
    });
  });

  it("emits matched decodedOutputTokens + decodeMs for qualified partial coverage without distorting TPS", () => {
    const tracker = createTurnStepTimingTracker();
    // Step 1: pure non-streamed Codex tool call (60 tokens, no token delta)
    tracker.startStep(0, "tool-step");
    tracker.completeStep(60, 1_500, { stepId: "tool-step" });
    // Step 2: streamed text reply (440 tokens in 2_200ms decode = 200 tok/s; coverage 440/500 = 88% >= 50%)
    tracker.startStep(5_000, "text-step");
    tracker.recordTokenDelta(6_000, "text-step");
    tracker.completeStep(440, 8_200, { stepId: "text-step" });

    const summary = tracker.summarize();
    expect(summary).toEqual({
      ttftMs: 1_000,
      decodeMs: 2_200,
      decodedOutputTokens: 440,
      modelDurationMs: 4_700,
      latestStepOutputTokens: 440,
      latestStepDecodeMs: 2_200,
    });
    expect(toLiveTurnTimingFields(summary).decodedOutputTokens).toBe(440);
    expect(toTurnTokenTimingFields(summary).decodedOutputTokens).toBe(440);
  });

  it("withholds aggregated decodeMs when decoded coverage is below 50% threshold", () => {
    const tracker = createTurnStepTimingTracker();
    // Step 1: large non-streamed tool step (500 tokens)
    tracker.startStep(0, "tool-step");
    tracker.completeStep(500, 3_000, { stepId: "tool-step" });
    // Step 2: small text step (50 tokens -> 50/550 = 9% < 50%)
    tracker.startStep(4_000, "text-step");
    tracker.recordTokenDelta(4_500, "text-step");
    tracker.completeStep(50, 5_000, { stepId: "text-step" });

    const summary = tracker.summarize();
    expect(summary.decodeMs).toBeUndefined();
    expect(summary.decodedOutputTokens).toBeUndefined();
    expect(summary.latestStepOutputTokens).toBe(50);
    expect(summary.latestStepDecodeMs).toBe(500);
  });
});
