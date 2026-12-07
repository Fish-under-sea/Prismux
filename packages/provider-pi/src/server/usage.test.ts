import { describe, expect, it } from "vite-plus/test";

import { piUsageFormat } from "./usage.ts";

describe("piUsageFormat", () => {
  it("extracts pure pre-tool step durationMs from entry.timestamp minus message.timestamp", () => {
    const state = piUsageFormat.state!.initial();
    expect(
      piUsageFormat.parseLine(JSON.stringify({ type: "session", id: "pi-sess-1" }), state),
    ).toEqual([]);

    const startMs = Date.parse("2026-11-11T10:00:00.000Z");
    const endIso = "2026-11-11T10:00:03.400Z";
    const [withEpochMsgTs] = piUsageFormat.parseLine(
      JSON.stringify({
        type: "message",
        id: "entry-1",
        timestamp: endIso,
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: startMs,
          usage: { input: 500, output: 140, cacheRead: 200, cacheWrite: 0, reasoning: 40 },
        },
      }),
      state,
    );
    expect(withEpochMsgTs?.durationMs).toBe(3400);
    expect(withEpochMsgTs?.totals.outputTokens).toBe(140);
    expect(withEpochMsgTs?.totals.reasoningTokens).toBe(40);

    const [withIsoMsgTs] = piUsageFormat.parseLine(
      JSON.stringify({
        type: "message",
        id: "entry-2",
        timestamp: "2026-11-11T10:01:02.250Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          timestamp: "2026-11-11T10:01:00.000Z",
          usage: { input: 300, output: 90, cacheRead: 0, cacheWrite: 0 },
        },
      }),
      state,
    );
    expect(withIsoMsgTs?.durationMs).toBe(2250);

    // Out-of-bounds or missing message.timestamp omits durationMs cleanly
    const [withoutMsgTs] = piUsageFormat.parseLine(
      JSON.stringify({
        type: "message",
        id: "entry-3",
        timestamp: "2026-11-11T10:02:00.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          usage: { input: 100, output: 50 },
        },
      }),
      state,
    );
    expect(withoutMsgTs?.durationMs).toBeUndefined();
  });
});
