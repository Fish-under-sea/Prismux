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
});
