// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  DSH_USAGE_DISK_CACHE_FILE_NAME,
  DSH_USAGE_DISK_CACHE_SCHEMA_VERSION,
  decodeDshSessionJsonl,
  deleteDshLocalSession,
  dshRateModel,
  encodeDshProjectKey,
  encodeDshSegment,
  estimateDshReasoningTokens,
  extractDshStreamFirstTokenTime,
  findDshSessionFile,
  formatDshModelId,
  makeDshTurnUsageWatcher,
  makeDshUsageFileCache,
  readPersistedDshUsageCacheFilesAsync,
  resolveDefaultDshUsageCachePath,
  resolveDshHomeDir,
  scanDshUsageFiles,
  scanDshUsageRecords,
  scanZstdFrames,
} from "./dshSessionUsage.ts";

const tempDirs: Array<string> = [];

function createTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function compressFrame(lines: ReadonlyArray<unknown>, withChecksum = true): Buffer {
  const payload = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
  return NodeZlib.zstdCompressSync(
    Buffer.from(payload, "utf8"),
    withChecksum ? { params: { [NodeZlib.constants.ZSTD_c_checksumFlag]: 1 } } : undefined,
  );
}

describe("dshSessionUsage", () => {
  describe("scanZstdFrames & decodeDshSessionJsonl", () => {
    it("scans and decodes concatenated multi-frame Zstandard JSONL buffers", () => {
      const frame1 = compressFrame([
        {
          type: "session",
          version: 4,
          id: "sess-multi",
          createdAt: 1_700_000_000_000,
          isSeeded: false,
          delegationDepth: 0,
        },
      ]);
      const frame2 = compressFrame([
        { seq: 1, type: "step/start", time: 1_700_000_001_000, data: { turn: 1, step: 1 } },
      ]);
      const frame3 = compressFrame(
        [
          {
            seq: 2,
            type: "assistant/message",
            time: 1_700_000_004_000,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            },
          },
        ],
        false,
      );
      const combined = Buffer.concat([frame1, frame2, frame3]);

      const scan = scanZstdFrames(combined);
      expect(scan.tornStart).toBeUndefined();
      expect(scan.frames).toEqual([
        { start: 0, end: frame1.length },
        { start: frame1.length, end: frame1.length + frame2.length },
        { start: frame1.length + frame2.length, end: combined.length },
      ]);

      const records = decodeDshSessionJsonl(combined);
      expect(records).toHaveLength(3);
      expect(records[0]?.type).toBe("session");
      expect(records[1]?.type).toBe("step/start");
      expect(records[2]?.type).toBe("assistant/message");
    });

    it("gracefully recovers complete frames when the final frame is torn mid-write", () => {
      const frame1 = compressFrame([
        { type: "session", version: 4, id: "sess-torn", createdAt: 1 },
      ]);
      const frame2 = compressFrame([
        { seq: 1, type: "step/start", time: 1000, data: { turn: 1, step: 1 } },
      ]);
      const frame3 = compressFrame([
        {
          seq: 2,
          type: "assistant/message",
          time: 2000,
          data: { turn: 1, step: 1, padding: "x".repeat(400) },
        },
      ]);

      // Truncate in header, mid-block, and mid-checksum
      for (const cut of [2, 6, Math.floor(frame3.length / 2), frame3.length - 2]) {
        const torn = Buffer.concat([frame1, frame2, frame3.subarray(0, cut)]);
        const scan = scanZstdFrames(torn);
        expect(scan.frames).toHaveLength(2);
        expect(scan.tornStart).toBe(frame1.length + frame2.length);

        const records = decodeDshSessionJsonl(torn);
        expect(records).toHaveLength(2);
        expect(records[1]?.type).toBe("step/start");
      }
    });

    it("rejects invalid Zstd magic in scanZstdFrames and decodes plain JSONL fallback", () => {
      expect(() => scanZstdFrames(Buffer.from("not-zstd-payload"))).toThrow(/invalid frame magic/u);

      const plain = Buffer.from(
        [
          JSON.stringify({ type: "session", version: 4, id: "plain-1", createdAt: 10 }),
          JSON.stringify({ seq: 1, type: "step/start", time: 20, data: { turn: 1, step: 1 } }),
          '{"seq":2,"type":"assistant/message","truncated',
        ].join("\n"),
        "utf8",
      );
      const records = decodeDshSessionJsonl(plain);
      expect(records).toHaveLength(2);
      expect(records[0]?.id).toBe("plain-1");
      expect(records[1]?.type).toBe("step/start");
    });
  });

  describe("path, model, reasoning, and stream timing helpers", () => {
    it("resolves DSH_HOME and defaults to <homeDir>/.dsh", () => {
      expect(resolveDshHomeDir({ DSH_HOME: "/custom/dsh-home" }, "/home/tester", "linux")).toBe(
        NodePath.posix.resolve("/custom/dsh-home"),
      );
      expect(resolveDshHomeDir({ DSH_HOME: "~/my-dsh" }, "/home/tester", "linux")).toBe(
        NodePath.posix.resolve("/home/tester/my-dsh"),
      );
      expect(resolveDshHomeDir({}, "/home/tester", "linux")).toBe("/home/tester/.dsh");
    });

    it("encodes project keys and segments identically to DSH", () => {
      expect(encodeDshProjectKey("D:\\Fish-code\\AGY\\Prismux")).toBe(
        "--D-Fish-code-AGY-Prismux--",
      );
      expect(encodeDshSegment("c84fb8fd-a786-4c31-b2e8-28c7bcfbadf1")).toBe(
        "c84fb8fd-a786-4c31-b2e8-28c7bcfbadf1",
      );
      expect(encodeDshSegment("..")).toBe("~002E~002E");
    });

    it("formats clean human-friendly model strings and strips proxy prefixes for rateModel", () => {
      expect(formatDshModelId({ provider: "magpie", model: "group/deepseek" })).toBe(
        "group/deepseek",
      );
      expect(formatDshModelId('["magpie","group/deepseek"]')).toBe("group/deepseek");
      expect(formatDshModelId(undefined, { provider: "magpie", model: "deepseek-chat" })).toBe(
        "deepseek-chat",
      );
      expect(dshRateModel("dragon-api-max/claude-opus-5-5")).toBe("claude-opus-5-5");
      expect(dshRateModel("deepseek/deepseek-chat")).toBe("deepseek/deepseek-chat");
    });

    it("keeps omitted reasoning tokens honestly at 0 and clamps explicit upstream values", () => {
      expect(estimateDshReasoningTokens(100, 42, [])).toBe(42);
      expect(estimateDshReasoningTokens(100, 250, [])).toBe(100);
      expect(
        estimateDshReasoningTokens(100, undefined, [{ type: "text", text: "Hello world" }]),
      ).toBe(0);
      expect(
        estimateDshReasoningTokens(100, undefined, [
          { type: "reasoning", text: "Thinking deeply..." },
        ]),
      ).toBe(0);
      expect(
        estimateDshReasoningTokens(100, undefined, [
          { type: "reasoning", text: "a".repeat(75) },
          { type: "text", text: "b".repeat(25) },
        ]),
      ).toBe(0);
      expect(
        estimateDshReasoningTokens(82, undefined, [
          { type: "reasoning", text: "a".repeat(73) },
          { type: "tool-call", name: "pwsh", arguments: "b".repeat(84) },
        ]),
      ).toBe(0);
    });

    it("extracts first non-empty token delta timestamps across compact and raw stream shapes", () => {
      expect(
        extractDshStreamFirstTokenTime([
          {
            type: "chunk",
            time: 1000,
            chunk: { type: "block-start", index: 0, blockType: "text" },
          },
          { type: "text-chunks", time0: 1200, index: 0, dt: [15, 30], texts: ["", "Hi", "!"] },
        ]),
      ).toBe(1215);

      expect(
        extractDshStreamFirstTokenTime([
          { type: "reasoning-chunks", time0: 2500, index: 0, dt: [5], texts: ["Think", "ing"] },
        ]),
      ).toBe(2500);

      expect(
        extractDshStreamFirstTokenTime([
          {
            type: "tool-call-chunks",
            time0: 3100,
            index: 0,
            dt: [],
            id: "tc-1",
            name: "pwsh",
            args: [""],
          },
        ]),
      ).toBe(3100);

      expect(
        extractDshStreamFirstTokenTime([
          { type: "chunk", time: 4500, chunk: { type: "text-delta", text: "final" } },
          { type: "chunk", time: 4100, chunk: { type: "reasoning-delta", reasoning: "thought" } },
        ]),
      ).toBe(4100);
    });
  });

  describe("makeDshTurnUsageWatcher", () => {
    it("computes exact token breakdown, cache math, reasoning split, and server-side TTFT/decodeMs across steps", async () => {
      const root = createTempDir("prismux-dsh-watcher-");
      const cwd = "D:\\Fish-code\\Prismux";
      const sessionId = "sess-live-1";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      // Turn 1 (already on disk before watcher starts)
      const turn1Frame = compressFrame([
        {
          type: "session",
          version: 4,
          id: sessionId,
          createdAt: 1_700_000_000_000,
          cwd,
          isSeeded: false,
          delegationDepth: 0,
        },
        {
          seq: 1,
          type: "model/selection",
          time: 1_700_000_000_100,
          data: { provider: "magpie", model: "group/deepseek" },
        },
        { seq: 2, type: "step/start", time: 1_700_000_000_200, data: { turn: 1, step: 1 } },
        {
          seq: 3,
          type: "assistant/message",
          time: 1_700_000_001_200,
          data: {
            turn: 1,
            step: 1,
            usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 },
            message: {
              source: { provider: "magpie", model: "group/deepseek" },
              content: [{ type: "text", text: "old" }],
            },
            stream: [
              { type: "text-chunks", time0: 1_700_000_000_500, index: 0, dt: [], texts: ["old"] },
            ],
          },
        },
        { seq: 4, type: "turn/end", time: 1_700_000_001_300, data: { turn: 1 } },
      ]);
      NodeFS.writeFileSync(filePath, turn1Frame);

      expect(findDshSessionFile(root, sessionId, cwd)).toBe(filePath);
      expect(findDshSessionFile(root, sessionId)).toBe(filePath);

      // Start watching before turn 2
      const watcher = makeDshTurnUsageWatcher({ dshHome: root, sessionId, cwd, settleWaitMs: 0 });
      expect(watcher.baselineSeq).toBe(4);
      expect(watcher.readTurnDelta()).toBeUndefined();

      // Step 1 of turn 2: reasoning + tool call (no explicit reasoningTokens)
      const turn2Step1 = compressFrame([
        { seq: 5, type: "step/start", time: 1_700_000_010_000, data: { turn: 2, step: 1 } },
        {
          seq: 6,
          type: "assistant/message",
          time: 1_700_000_013_000, // modelDurationMs = 3000
          data: {
            turn: 2,
            step: 1,
            usage: {
              inputTokens: 500,
              outputTokens: 80,
              totalTokens: 51780,
              cacheReadTokens: 50000,
              cacheWriteTokens: 1200,
            },
            message: {
              source: { provider: "magpie", model: "group/deepseek" },
              content: [
                { type: "reasoning", text: "r".repeat(60) },
                { type: "tool-call", name: "pwsh", arguments: "a".repeat(36) },
              ],
            },
            stream: [
              {
                type: "reasoning-chunks",
                time0: 1_700_000_011_000,
                index: 0,
                dt: [],
                texts: ["think"],
              }, // ttft = 1000, decode = 2000
            ],
          },
        },
        { seq: 7, type: "step/end", time: 1_700_000_013_050, data: { turn: 2, step: 1 } },
      ]);
      NodeFS.appendFileSync(filePath, turn2Step1);

      const midTurn = watcher.readTurnDelta();
      expect(midTurn).toBeDefined();
      expect(midTurn?.hasTurnEnd).toBe(false);
      expect(midTurn?.usage.usageStatus).toBe("complete");
      // Total input = uncached (500) + cacheRead (50000) + cacheWrite (1200) = 51700
      expect(midTurn?.usage.inputTokens).toBe(51700);
      expect(midTurn?.usage.cachedInputTokens).toBe(50000);
      expect(midTurn?.usage.cacheCreationTokens).toBe(1200);
      expect(midTurn?.usage.outputTokens).toBe(80);
      expect(midTurn?.usage.reasoningTokens).toBe(0); // omitted upstream: never fabricated via char ratio
      expect(midTurn?.usage.ttftMs).toBe(1000);
      expect(midTurn?.usage.decodeMs).toBe(2000);
      expect(midTurn?.usage.decodedOutputTokens).toBe(80);
      expect(midTurn?.usage.modelDurationMs).toBe(3000);

      // Step 2 of turn 2: text answer (real DSH example: 357 uncached + 51200 cacheRead + 189 output = 51746)
      const turn2Step2 = compressFrame([
        { seq: 8, type: "step/start", time: 1_700_000_014_000, data: { turn: 2, step: 2 } },
        {
          seq: 9,
          type: "assistant/message",
          time: 1_700_000_018_000, // modelDurationMs = 4000
          data: {
            turn: 2,
            step: 2,
            usage: {
              inputTokens: 357,
              outputTokens: 189,
              totalTokens: 51746,
              cacheReadTokens: 51200,
            },
            message: {
              source: { provider: "magpie", model: "group/deepseek" },
              content: [{ type: "text", text: "PowerShell 7.5" }],
            },
            stream: [
              {
                type: "text-chunks",
                time0: 1_700_000_016_000,
                index: 0,
                dt: [],
                texts: ["PowerShell"],
              }, // ttft = 2000, decode = 2000
            ],
          },
        },
        { seq: 10, type: "step/end", time: 1_700_000_018_010, data: { turn: 2, step: 2 } },
        { seq: 11, type: "turn/end", time: 1_700_000_018_020, data: { turn: 2 } },
      ]);
      NodeFS.appendFileSync(filePath, turn2Step2);
      // Pin integer-second mtime so NTFS sub-ms precision does not skew utimes restoration below.
      NodeFS.utimesSync(filePath, 1_700_000_020, 1_700_000_020);

      const final = await watcher.collectFinal();
      expect(final).toBeDefined();
      expect(final?.hasTurnEnd).toBe(true);
      expect(final?.stepCount).toBe(2);
      expect(final?.models).toEqual(["group/deepseek"]);
      // Combined across step 1 + step 2:
      // uncached = 500 + 357 = 857; cacheRead = 50000 + 51200 = 101200; cacheWrite = 1200
      // totalInput = 857 + 101200 + 1200 = 103257
      expect(final?.usage.inputTokens).toBe(103257);
      expect(final?.usage.cachedInputTokens).toBe(101200);
      expect(final?.usage.cacheCreationTokens).toBe(1200);
      expect(final?.usage.outputTokens).toBe(269); // 80 + 189
      expect(final?.usage.reasoningTokens).toBe(0); // neither step reported explicit reasoningTokens
      expect(final?.usage.ttftMs).toBe(1500); // avg(1000, 2000)
      expect(final?.usage.decodeMs).toBe(4000); // 2000 + 2000
      expect(final?.usage.decodedOutputTokens).toBe(269);
      expect(final?.usage.modelDurationMs).toBe(7000); // 3000 + 4000
      expect(final?.liveTokenUsage).toEqual({
        contextUsedTokens: 51746,
        inputTokens: 103257,
        cachedInputTokens: 101200,
        cacheCreationTokens: 1200,
        outputTokens: 269,
        reasoningOutputTokens: 0,
        ttftMs: 1500,
        decodeMs: 4000,
        decodedOutputTokens: 269,
        durationMs: 7000,
        latestStepOutputTokens: 189,
        latestStepDecodeMs: 2000,
      });

      // Calling readTurnDelta() again while (mtimeMs, size) are unchanged reuses the cached
      // result without re-reading or re-decompressing the zstd log.
      const repeated = watcher.readTurnDelta();
      expect(repeated).toBe(final);
      const stat = NodeFS.statSync(filePath);
      NodeFS.writeFileSync(filePath, Buffer.alloc(stat.size, 0));
      NodeFS.utimesSync(filePath, 1_700_000_020, 1_700_000_020);
      expect(watcher.readTurnDelta()).toBe(final);
    });

    it("omits bogus decodeMs on single-packet 1ms micro-burst responses (128 tok, TTFT 6.66s, dur 6.66s)", async () => {
      const root = createTempDir("prismux-dsh-microburst-");
      const cwd = "D:\\Fish-code\\Prismux";
      const sessionId = "sess-microburst";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      NodeFS.writeFileSync(
        filePath,
        compressFrame([
          {
            type: "session",
            version: 4,
            id: sessionId,
            createdAt: 1_795_687_360_000,
            cwd,
            isSeeded: false,
            delegationDepth: 0,
          },
        ]),
      );

      const watcher = makeDshTurnUsageWatcher({ dshHome: root, sessionId, cwd, settleWaitMs: 0 });
      NodeFS.appendFileSync(
        filePath,
        compressFrame([
          { seq: 116, type: "step/start", time: 1_795_687_368_902, data: { turn: 5, step: 1 } },
          {
            seq: 119,
            type: "assistant/message",
            time: 1_795_687_375_558, // modelDurationMs = 6656ms
            data: {
              turn: 5,
              step: 1,
              usage: { inputTokens: 43_944, outputTokens: 128, totalTokens: 44_072 },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [
                  { type: "text", text: "Buffered full reply delivered in a single packet." },
                ],
              },
              stream: [
                {
                  type: "chunk",
                  time: 1_795_687_375_557,
                  chunk: { type: "block-start", index: 0, blockType: "text" },
                },
                {
                  type: "text-chunks",
                  time0: 1_795_687_375_557,
                  index: 0,
                  dt: [],
                  texts: ["Buffered full reply"],
                },
                { type: "chunk", time: 1_795_687_375_557, chunk: { type: "block-end", index: 0 } },
                { type: "chunk", time: 1_795_687_375_557, chunk: { type: "usage" } },
                { type: "chunk", time: 1_795_687_375_558, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 120, type: "step/end", time: 1_795_687_375_559, data: { turn: 5, step: 1 } },
          { seq: 121, type: "turn/end", time: 1_795_687_375_560, data: { turn: 5 } },
        ]),
      );

      const final = await watcher.collectFinal();
      expect(final).toBeDefined();
      expect(final?.usage.inputTokens).toBe(43_944);
      expect(final?.usage.outputTokens).toBe(128);
      expect(final?.usage.ttftMs).toBe(6_655);
      expect(final?.usage.modelDurationMs).toBe(6_656);
      // 1ms buffered flush must never emit decodeMs=1 (which would inflate TPS to 128000 tok/s).
      expect(final?.usage.decodeMs).toBeUndefined();
      expect(final?.liveTokenUsage.decodeMs).toBeUndefined();
    });

    it("prevents multi-step partial decodeSum inflation (242 tok, TTFT 3.54s, dur 7.37s) on buffered and mixed steps", async () => {
      const root = createTempDir("prismux-dsh-multistep-burst-");
      const cwd = "D:\\Fish-code\\Prismux";
      const sessionId = "sess-multistep-burst";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      NodeFS.writeFileSync(
        filePath,
        compressFrame([
          {
            type: "session",
            version: 4,
            id: sessionId,
            createdAt: 1_795_689_270_000,
            cwd,
            isSeeded: false,
            delegationDepth: 0,
          },
        ]),
      );

      // Turn A: exact real DSH structure (step 1 buffered 170 tok in 1ms + 291ms finish delay;
      // step 2 buffered 72 tok in 0ms).
      const watcherA = makeDshTurnUsageWatcher({ dshHome: root, sessionId, cwd, settleWaitMs: 0 });
      NodeFS.appendFileSync(
        filePath,
        compressFrame([
          { seq: 126, type: "step/start", time: 1_795_689_280_342, data: { turn: 6, step: 1 } },
          {
            seq: 129,
            type: "assistant/message",
            time: 1_795_689_285_237, // dur = 4895ms, ttft = 4603ms, rawDecode = 292ms, tokSpan = 1ms
            data: {
              turn: 6,
              step: 1,
              usage: {
                inputTokens: 2_473,
                cacheReadTokens: 43_776,
                outputTokens: 170,
                totalTokens: 46_419,
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [
                  { type: "reasoning", text: "Checking environment before running pwsh." },
                  { type: "tool-call", name: "pwsh", arguments: { command: "echo ok" } },
                ],
              },
              stream: [
                {
                  type: "chunk",
                  time: 1_795_689_284_945,
                  chunk: { type: "block-start", index: 0, blockType: "reasoning" },
                },
                {
                  type: "reasoning-chunks",
                  time0: 1_795_689_284_945,
                  index: 0,
                  dt: [0, 0, 0, 1, 0],
                  texts: ["a", "b", "c", "d", "e", "f"],
                },
                {
                  type: "chunk",
                  time: 1_795_689_284_946,
                  chunk: { type: "block-start", index: 1, blockType: "tool-call" },
                },
                {
                  type: "tool-call-chunks",
                  time0: 1_795_689_284_946,
                  index: 1,
                  dt: [],
                  id: "tc-1",
                  name: "pwsh",
                  args: ['{"command":"echo ok"}'],
                },
                { type: "chunk", time: 1_795_689_285_236, chunk: { type: "block-end", index: 0 } },
                { type: "chunk", time: 1_795_689_285_236, chunk: { type: "usage" } },
                { type: "chunk", time: 1_795_689_285_236, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 134, type: "step/end", time: 1_795_689_285_974, data: { turn: 6, step: 1 } },
          { seq: 135, type: "step/start", time: 1_795_689_285_987, data: { turn: 6, step: 2 } },
          {
            seq: 136,
            type: "assistant/message",
            time: 1_795_689_288_457, // dur = 2470ms, ttft = 2470ms, rawDecode = 0ms
            data: {
              turn: 6,
              step: 2,
              usage: {
                inputTokens: 379,
                cacheReadTokens: 46_080,
                outputTokens: 72,
                totalTokens: 46_531,
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "text", text: "Connected." }],
              },
              stream: [
                {
                  type: "chunk",
                  time: 1_795_689_288_457,
                  chunk: { type: "block-start", index: 0, blockType: "text" },
                },
                {
                  type: "text-chunks",
                  time0: 1_795_689_288_457,
                  index: 0,
                  dt: [],
                  texts: ["Connected."],
                },
                { type: "chunk", time: 1_795_689_288_457, chunk: { type: "block-end", index: 0 } },
                { type: "chunk", time: 1_795_689_288_457, chunk: { type: "usage" } },
                { type: "chunk", time: 1_795_689_288_457, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 137, type: "step/end", time: 1_795_689_288_458, data: { turn: 6, step: 2 } },
          { seq: 138, type: "turn/end", time: 1_795_689_288_459, data: { turn: 6 } },
        ]),
      );

      const finalA = await watcherA.collectFinal();
      expect(finalA).toBeDefined();
      expect(finalA?.usage.outputTokens).toBe(242);
      expect(finalA?.usage.ttftMs).toBe(3_537);
      expect(finalA?.usage.modelDurationMs).toBe(7_365);
      // Must NOT emit decodeMs=292 (which produced 242 / 0.292 = 829 tok/s).
      expect(finalA?.usage.decodeMs).toBeUndefined();
      expect(finalA?.liveTokenUsage.decodeMs).toBeUndefined();

      // Turn B: step 1 genuinely streams for 292ms (tokSpan = 260ms, valid step decodeMs = 292),
      // while step 2 is a 0ms buffered flush. Partial decodeSum must still be omitted so 242 total
      // tokens are never divided by step 1's 292ms alone.
      const watcherB = makeDshTurnUsageWatcher({ dshHome: root, sessionId, cwd, settleWaitMs: 0 });
      NodeFS.appendFileSync(
        filePath,
        compressFrame([
          { seq: 201, type: "step/start", time: 1_795_689_300_000, data: { turn: 7, step: 1 } },
          {
            seq: 202,
            type: "assistant/message",
            time: 1_795_689_304_895, // dur = 4895ms, ttft = 4603ms, valid decode = 292ms
            data: {
              turn: 7,
              step: 1,
              usage: { inputTokens: 1_000, outputTokens: 170, totalTokens: 1_170 },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "reasoning", text: "streamed" }],
              },
              stream: [
                {
                  type: "reasoning-chunks",
                  time0: 1_795_689_304_603,
                  index: 0,
                  dt: [130, 130],
                  texts: ["part1", "part2", "part3"],
                },
                { type: "chunk", time: 1_795_689_304_895, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 203, type: "step/end", time: 1_795_689_304_900, data: { turn: 7, step: 1 } },
          { seq: 204, type: "step/start", time: 1_795_689_305_000, data: { turn: 7, step: 2 } },
          {
            seq: 205,
            type: "assistant/message",
            time: 1_795_689_307_470, // dur = 2470ms, buffered decode = 0ms
            data: {
              turn: 7,
              step: 2,
              usage: { inputTokens: 400, outputTokens: 72, totalTokens: 472 },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "text", text: "ok" }],
              },
              stream: [
                { type: "text-chunks", time0: 1_795_689_307_470, index: 0, dt: [], texts: ["ok"] },
                { type: "chunk", time: 1_795_689_307_470, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 206, type: "turn/end", time: 1_795_689_307_471, data: { turn: 7 } },
        ]),
      );

      // Turn B: step 1 genuinely streams 170 tokens over 292ms (70.2% coverage >= 50%), while
      // step 2 is a 0ms buffered flush (72 tokens). Emit paired decodeMs=292 + decodedOutputTokens=170
      // so TPS uses 170 / 0.292s instead of inflating to 242 / 0.292s.
      const finalB = await watcherB.collectFinal();
      expect(finalB).toBeDefined();
      expect(finalB?.usage.outputTokens).toBe(242);
      expect(finalB?.usage.ttftMs).toBe(3_537);
      expect(finalB?.usage.modelDurationMs).toBe(7_365);
      expect(finalB?.usage.decodeMs).toBe(292);
      expect(finalB?.usage.decodedOutputTokens).toBe(170);
      expect(finalB?.liveTokenUsage.decodeMs).toBe(292);
      expect(finalB?.liveTokenUsage.decodedOutputTokens).toBe(170);
    });

    it("rejects buffered >2000 tok/s tool-call bursts and isolates committed decodeMs from retried attempts", async () => {
      const root = createTempDir("prismux-dsh-retry-burst-");
      const cwd = "D:\\Fish-code\\Prismux";
      const sessionId = "sess-retry-burst";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      NodeFS.writeFileSync(
        filePath,
        compressFrame([
          {
            type: "session",
            version: 4,
            id: sessionId,
            createdAt: 1_794_085_100_000,
            cwd,
            isSeeded: false,
            delegationDepth: 0,
          },
        ]),
      );

      // 1. Buffered tool-call burst with 158ms trailing finish delay (745 tok / 0.158s = 4715 tok/s)
      const watcherBurst = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId,
        cwd,
        settleWaitMs: 0,
      });
      NodeFS.appendFileSync(
        filePath,
        compressFrame([
          { seq: 1, type: "step/start", time: 1_794_085_122_455, data: { turn: 1, step: 1 } },
          {
            seq: 2,
            type: "assistant/message",
            time: 1_794_085_127_470, // dur = 5015ms, rawDecode = 158ms -> 4715 tok/s > 2000
            data: {
              turn: 1,
              step: 1,
              usage: {
                inputTokens: 1_469,
                cacheReadTokens: 128_256,
                outputTokens: 745,
                totalTokens: 130_470,
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "tool-call", name: "edit", arguments: "{}" }],
              },
              stream: [
                {
                  type: "tool-call-chunks",
                  time0: 1_794_085_127_312,
                  index: 0,
                  dt: [],
                  id: "tc-1",
                  name: "edit",
                  args: ["{}"],
                },
                { type: "chunk", time: 1_794_085_127_470, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 3, type: "turn/end", time: 1_794_085_127_471, data: { turn: 1 } },
        ]),
      );
      const burstResult = await watcherBurst.collectFinal();
      expect(burstResult?.usage.outputTokens).toBe(745);
      expect(burstResult?.usage.modelDurationMs).toBe(5_015);
      expect(burstResult?.usage.ttftMs).toBe(4_857);
      expect(burstResult?.usage.decodeMs).toBeUndefined();

      // 2. Failed assistant/attempt followed by retry: decodeMs uses committed stream, not failed attempt
      const watcherRetry = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId,
        cwd,
        settleWaitMs: 0,
      });
      NodeFS.appendFileSync(
        filePath,
        compressFrame([
          { seq: 10, type: "step/start", time: 1_794_318_708_563, data: { turn: 2, step: 1 } },
          {
            seq: 11,
            type: "assistant/attempt",
            time: 1_794_318_719_643,
            data: {
              turn: 2,
              step: 1,
              stream: [
                {
                  type: "reasoning-chunks",
                  time0: 1_794_318_713_499,
                  index: 0,
                  dt: [100],
                  texts: ["aborted", " attempt"],
                },
              ],
            },
          },
          {
            seq: 12,
            type: "assistant/message",
            time: 1_794_318_729_581, // dur = 21018ms
            data: {
              turn: 2,
              step: 1,
              usage: {
                inputTokens: 173,
                cacheReadTokens: 58_624,
                outputTokens: 855,
                totalTokens: 59_652,
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "text", text: "retry ok" }],
              },
              stream: [
                {
                  type: "text-chunks",
                  time0: 1_794_318_724_356,
                  index: 0,
                  dt: [2_500, 2_500],
                  texts: ["retry ", "succeeded ", "cleanly"],
                },
                { type: "chunk", time: 1_794_318_729_581, chunk: { type: "finish" } },
              ],
            },
          },
          { seq: 13, type: "turn/end", time: 1_794_318_729_582, data: { turn: 2 } },
        ]),
      );
      const retryResult = await watcherRetry.collectFinal();
      expect(retryResult?.usage.modelDurationMs).toBe(21_018);
      expect(retryResult?.usage.ttftMs).toBe(4_936); // 1794318713499 - 1794318708563
      expect(retryResult?.usage.decodeMs).toBe(5_225); // 1794318729581 - 1794318724356 (committed stream only)
      expect(retryResult!.usage.ttftMs!).toBeLessThanOrEqual(retryResult!.usage.modelDurationMs!);
      expect(retryResult!.usage.decodeMs!).toBeLessThanOrEqual(retryResult!.usage.modelDurationMs!);
    });
  });

  describe("scanDshUsageRecords & scanDshUsageFiles", () => {
    it("enforces bounded LRU eviction on makeDshUsageFileCache", () => {
      const cache = makeDshUsageFileCache(2);
      cache.set("a", { mtimeMs: 1, size: 1, records: [] });
      cache.set("b", { mtimeMs: 2, size: 2, records: [] });
      // Touch "a" so "b" becomes least recently used.
      expect(cache.get("a")?.size).toBe(1);
      cache.set("c", { mtimeMs: 3, size: 3, records: [] });
      expect([...cache.keys()]).toEqual(["a", "c"]);
    });

    it("scans DSH sessions with uncached input semantics, skips seeded prefixes and stale mtime files, and caches unchanged files", async () => {
      const root = createTempDir("prismux-dsh-scan-");
      const freshDir = NodePath.join(root, "sessions", "--D-Proj--", "sess-fresh");
      const staleDir = NodePath.join(root, "sessions", "--D-Proj--", "sess-stale");
      const forkedDir = NodePath.join(root, "sessions", "--D-Proj--", "sess-fork");
      NodeFS.mkdirSync(freshDir, { recursive: true });
      NodeFS.mkdirSync(staleDir, { recursive: true });
      NodeFS.mkdirSync(forkedDir, { recursive: true });

      const freshTime = Date.parse("2026-08-01T10:00:05Z");
      const freshFile = NodePath.join(freshDir, "session.v4.jsonl.zstd");
      NodeFS.writeFileSync(
        freshFile,
        Buffer.concat([
          compressFrame([
            {
              type: "session",
              version: 4,
              id: "sess-fresh",
              createdAt: freshTime - 5000,
              isSeeded: false,
              delegationDepth: 0,
            },
          ]),
          compressFrame([
            { seq: 1, type: "step/start", time: freshTime - 4000, data: { turn: 1, step: 1 } },
            {
              seq: 2,
              type: "assistant/message",
              time: freshTime,
              data: {
                turn: 1,
                step: 1,
                usage: {
                  inputTokens: 357,
                  outputTokens: 189,
                  totalTokens: 51746,
                  cacheReadTokens: 51200,
                },
                message: {
                  source: { provider: "magpie", model: '["magpie","group/deepseek"]' },
                  content: [{ type: "text", text: "ok" }],
                },
                stream: [
                  { type: "text-chunks", time0: freshTime - 3000, index: 0, dt: [], texts: ["ok"] },
                ],
              },
            },
          ]),
        ]),
      );

      // Stale file with old mtime
      const staleTime = Date.parse("2026-01-01T00:00:00Z");
      const staleFile = NodePath.join(staleDir, "session.v4.jsonl.zstd");
      NodeFS.writeFileSync(
        staleFile,
        compressFrame([
          {
            type: "session",
            version: 4,
            id: "sess-stale",
            createdAt: staleTime,
            isSeeded: false,
            delegationDepth: 0,
          },
          {
            seq: 1,
            type: "assistant/message",
            time: staleTime,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 999, outputTokens: 111, totalTokens: 1110 },
              message: {
                source: { provider: "magpie", model: "old-model" },
                content: [{ type: "text", text: "old" }],
              },
            },
          },
        ]),
      );
      NodeFS.utimesSync(staleFile, staleTime / 1000, staleTime / 1000);

      // Forked/seeded session: inherited event before session/end-seed must be skipped
      const forkedFile = NodePath.join(forkedDir, "session.v4.jsonl");
      NodeFS.writeFileSync(
        forkedFile,
        [
          {
            type: "session",
            version: 4,
            id: "sess-fork",
            createdAt: freshTime,
            isSeeded: true,
            delegationDepth: 0,
          },
          {
            seq: 1,
            type: "assistant/message",
            time: freshTime,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 777, outputTokens: 77, totalTokens: 854 },
              message: { source: { provider: "magpie", model: "inherited-model" }, content: [] },
            },
          },
          { seq: 2, type: "session/end-seed", time: freshTime + 1, data: {} },
          {
            seq: 3,
            type: "assistant/message",
            time: freshTime + 2000,
            data: {
              turn: 2,
              step: 1,
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                totalTokens: 250,
                cacheWriteTokens: 100,
              },
              message: {
                source: { provider: "magpie-anthropic", model: "dragon-api-max/claude-opus-5-5" },
                content: [],
              },
            },
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n",
      );

      const cache = makeDshUsageFileCache();
      const sinceMs = Date.parse("2026-07-31T00:00:00Z");
      const records = await scanDshUsageRecords({ dshHome: root, sinceMs, cache });
      expect(records).toHaveLength(2);

      const freshRecord = records.find((r) => r.sessionId === "sess-fresh");
      expect(freshRecord).toEqual({
        provider: "dsh",
        timestampMs: freshTime,
        model: "group/deepseek",
        rateModel: "deepseek",
        sessionId: "sess-fresh",
        totals: {
          uncachedInputTokens: 357,
          cachedInputTokens: 51200,
          cacheCreationTokens: 0,
          outputTokens: 189,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: "dsh:sess-fresh:2",
        ttftMs: 1000,
        decodeMs: 3000,
        durationMs: 4000,
      });

      const forkRecord = records.find((r) => r.sessionId === "sess-fork");
      expect(forkRecord?.model).toBe("dragon-api-max/claude-opus-5-5");
      expect(forkRecord?.rateModel).toBe("claude-opus-5-5");
      expect(forkRecord?.totals).toEqual({
        uncachedInputTokens: 100,
        cachedInputTokens: 0,
        cacheCreationTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
      });

      // Second scan hits cache and produces identical records
      const secondScan = await scanDshUsageFiles({ dshHome: root, sinceMs, cache });
      expect(secondScan.missing).toBe(false);
      expect(secondScan.error).toBe(false);
      expect(secondScan.files.flatMap((f) => f.records)).toEqual(records);
    });

    it("reports missing when <dshHome>/sessions does not exist", async () => {
      const root = createTempDir("prismux-dsh-missing-");
      const result = await scanDshUsageFiles({ dshHome: root });
      expect(result.missing).toBe(true);
      expect(result.error).toBe(false);
      expect(result.files).toEqual([]);
    });

    it("reads live local ~/.dsh/sessions without crashing when present on host", async () => {
      const localDshHome = NodePath.join(NodeOS.homedir(), ".dsh");
      const localSessionsDir = NodePath.join(localDshHome, "sessions");
      if (!NodeFS.existsSync(localSessionsDir)) {
        return;
      }
      const records = await scanDshUsageRecords({ dshHome: localDshHome });
      expect(records.length).toBeGreaterThan(0);
      for (const record of records.slice(0, 50)) {
        expect(record.provider).toBe("dsh");
        expect(record.model.startsWith("[")).toBe(false);
        expect(record.totals.uncachedInputTokens).toBeGreaterThanOrEqual(0);
        expect(record.totals.cachedInputTokens).toBeGreaterThanOrEqual(0);
        expect(record.totals.outputTokens).toBeGreaterThanOrEqual(0);
      }
    });
  });

  describe("native DSH context_injection projection", () => {
    it("extracts agent-instructions, runtime-context, skill-catalog, and time-context while skipping user/tool-jobs", async () => {
      const root = createTempDir("prismux-dsh-ctx-");
      const cwd = "D:\\Fish-code\\Prismux";
      const sessionId = "sess-ctx-1";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      // Baseline prior turn (seq <= 2) must not be re-emitted
      const baselineFrame = compressFrame([
        { type: "session", version: 4, id: sessionId, createdAt: 1_794_083_200_000 },
        {
          seq: 2,
          type: "user/message",
          time: 1_794_083_201_000,
          data: {
            id: "old-ctx",
            role: "user",
            source: {
              kind: "time-context",
              form: "snapshot",
              sections: [{ name: "t", text: "old" }],
            },
            content: [{ type: "text", text: "old time" }],
          },
        },
      ]);
      NodeFS.writeFileSync(filePath, baselineFrame);

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId,
        cwd,
        settleWaitMs: 0,
      });
      expect(watcher.baselineSeq).toBe(2);
      expect(watcher.readContextInjections()).toEqual([]);

      // New turn appends non-user context injections BEFORE any assistant/message step
      const ctxFrame = compressFrame([
        {
          seq: 10,
          type: "user/message",
          time: 1_794_083_211_685,
          data: {
            id: "msg-inst",
            role: "user",
            source: {
              kind: "agent-instructions",
              form: "instructions",
              baseline: true,
              changes: [
                {
                  action: "set",
                  scope: "user-global\u0000AGENTS.md",
                  path: "~/.dsh/AGENTS.md",
                  digest: "a367a9aa2ec0aab7d8214e62c04760cd811b9ce8",
                },
              ],
            },
            content: [
              {
                type: "text",
                text: "<system-reminder>\nThe following workspace instructions apply.\n</system-reminder>",
              },
            ],
          },
        },
        {
          seq: 11,
          type: "user/message",
          time: 1_794_083_211_686,
          data: {
            id: "msg-runtime",
            role: "user",
            source: {
              kind: "runtime-context",
              form: "snapshot",
              sections: [{ name: "working-directory:current", text: "C:\\workspace" }],
            },
            content: [{ type: "text", text: "Current runtime context." }],
          },
        },
        {
          seq: 12,
          type: "user/message",
          time: 1_794_083_211_687,
          data: {
            id: "msg-skills",
            role: "user",
            source: {
              kind: "skill-catalog",
              form: "catalog",
              entries: [
                { name: "core-rules", description: "Core baseline rules" },
                { name: "tdd", description: "Test driven development" },
              ],
            },
            content: [{ type: "text", text: "<system-reminder>\nSkills list\n</system-reminder>" }],
          },
        },
        {
          seq: 13,
          type: "user/message",
          time: 1_794_083_211_688,
          data: {
            id: "msg-time",
            role: "user",
            source: {
              kind: "time-context",
              form: "snapshot",
              sections: [
                { name: "time-context", text: "2026-11-26T01:00:00+08:00[Asia/Shanghai]" },
              ],
            },
            content: [{ type: "text", text: "Time sampled while preparing turn 1" }],
          },
        },
        {
          seq: 14,
          type: "user/message",
          time: 1_794_083_211_689,
          data: {
            id: "msg-user",
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "Hello DSH" }],
          },
        },
        {
          seq: 15,
          type: "user/message",
          time: 1_794_083_211_690,
          data: {
            id: "msg-job",
            role: "user",
            source: { kind: "tool-jobs", form: "notice", summary: "bg job" },
            content: [{ type: "text", text: "bg job output" }],
          },
        },
      ]);
      NodeFS.writeFileSync(filePath, Buffer.concat([baselineFrame, ctxFrame]));

      // Works immediately before any assistant/message step commits
      expect(watcher.readTurnDelta()).toBeUndefined();
      const injected = watcher.readContextInjections();
      expect(injected.map((item) => item.sourceKind)).toEqual([
        "agent-instructions",
        "runtime-context",
        "skill-catalog",
        "time-context",
      ]);
      expect(injected[0]).toMatchObject({
        nativeId: "dsh-ctx:msg-inst:agent-instructions",
        label: "~/.dsh/AGENTS.md",
        sourcePath: "~/.dsh/AGENTS.md",
        statusLabel: "已载入",
        form: "instructions",
        baseline: true,
        files: [
          {
            action: "set",
            path: "~/.dsh/AGENTS.md",
            digest: "a367a9aa2ec0aab7d8214e62c04760cd811b9ce8",
          },
        ],
      });
      expect(injected[0]?.content).toContain("<system-reminder>");
      expect(injected[2]?.entries).toEqual([
        { name: "core-rules", description: "Core baseline rules" },
        { name: "tdd", description: "Test driven development" },
      ]);

      // Appending assistant/message + turn/end exposes both usage and contextInjections on collectFinal
      const stepFrame = compressFrame([
        {
          seq: 20,
          type: "assistant/message",
          time: 1_794_083_215_000,
          data: {
            turn: 1,
            step: 1,
            usage: {
              inputTokens: 120,
              cacheReadTokens: 800,
              cacheWriteTokens: 0,
              outputTokens: 50,
            },
            message: { source: { provider: "magpie", model: "group/deepseek" } },
          },
        },
        { seq: 21, type: "turn/end", time: 1_794_083_215_100, data: { turn: 1 } },
      ]);
      NodeFS.writeFileSync(filePath, Buffer.concat([baselineFrame, ctxFrame, stepFrame]));

      const finalDelta = await watcher.collectFinal();
      expect(finalDelta?.usage.inputTokens).toBe(920);
      expect(finalDelta?.contextInjections?.map((i) => i.sourceKind)).toEqual([
        "agent-instructions",
        "runtime-context",
        "skill-catalog",
        "time-context",
      ]);
    });

    it("extracts system/message, Prismux XML wrappers, and request/header.tools split into mcp & tool-definitions with calibrated estimatedTokens", () => {
      const root = createTempDir("prismux-dsh-ctx-full-");
      const cwd = "D:\\Fish-code\\dsh-wallpaper-engine";
      const sessionId = "sess-ctx-full";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      const frame = compressFrame([
        { type: "session", version: 4, id: sessionId, createdAt: 1_796_723_150_917 },
        {
          seq: 9,
          type: "system/message",
          time: 1_796_723_151_436,
          data: {
            turn: 1,
            step: 1,
            message: {
              role: "system",
              content: [
                {
                  type: "text",
                  text: "You are an AI agent powered by DeepSeek Harness. ".repeat(75),
                },
              ],
            },
          },
        },
        {
          seq: 10,
          type: "user/message",
          time: 1_796_723_151_436,
          data: {
            id: "msg-user-wrapped",
            role: "user",
            source: { kind: "user" },
            content: [
              {
                type: "text",
                text: "<prismux_instructions>\n## Prismux mode\nFollow rules.\n</prismux_instructions>\n\n<user_request>\ntest\n</user_request><runtime_info>Running in Prismux.</runtime_info>\n\n<task_progress>Use update_steps.</task_progress>",
              },
            ],
          },
        },
        {
          seq: 14,
          type: "request/header",
          time: 1_796_723_151_439,
          data: {
            header: {
              tools: [
                {
                  name: "pwsh",
                  description: "Run PowerShell command",
                  inputSchema: { type: "object", properties: { command: { type: "string" } } },
                },
                {
                  name: "read",
                  description: "Read a file",
                  inputSchema: { type: "object", properties: { path: { type: "string" } } },
                },
                {
                  name: "mcp__prismux__delegate_task",
                  description: "Delegate to another agent",
                  inputSchema: { type: "object", properties: { task: { type: "string" } } },
                },
                {
                  name: "mcp__magpie-image__generate_image",
                  description: "Generate image",
                  inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
                },
              ],
            },
          },
        },
      ]);
      NodeFS.writeFileSync(filePath, frame);

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId,
        cwd,
        settleWaitMs: 0,
      });
      // Since baselineSeq starts at 14 on an already-written file, test fresh turn appending after empty session
      NodeFS.writeFileSync(
        filePath,
        compressFrame([
          { type: "session", version: 4, id: sessionId, createdAt: 1_796_723_150_917 },
        ]),
      );
      const liveWatcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId,
        cwd,
        settleWaitMs: 0,
      });
      expect(watcher.baselineSeq).toBe(14);
      NodeFS.writeFileSync(filePath, frame);
      const injections = liveWatcher.readContextInjections();
      expect(injections.map((i) => i.sourceKind)).toEqual([
        "system-prompt",
        "prismux-instructions",
        "mcp",
        "tool-definitions",
      ]);
      const sys = injections.find((i) => i.sourceKind === "system-prompt")!;
      const wrapper = injections.find((i) => i.sourceKind === "prismux-instructions")!;
      const mcp = injections.find((i) => i.sourceKind === "mcp")!;
      const toolDefs = injections.find((i) => i.sourceKind === "tool-definitions")!;
      expect(sys.estimatedTokens).toBeGreaterThan(800);
      expect(wrapper.content).toContain("<prismux_instructions>");
      expect(wrapper.content).toContain("<task_progress>");
      expect(wrapper.content).not.toContain("<user_request>");
      expect(mcp.entries?.map((e) => e.name)).toEqual(["magpie-image", "prismux"]);
      expect(mcp.estimatedTokens).toBeGreaterThan(50);
      expect(toolDefs.entries?.map((e) => e.name)).toEqual(["pwsh", "read"]);
      expect(toolDefs.estimatedTokens).toBeGreaterThan(40);
    });

    it("produces canonical order-independent skill-catalog digests when DSH logs reordered skills across turns", () => {
      const root = createTempDir("prismux-dsh-ctx-canonical-");
      const cwd = "D:/Proj/DshCanonical";
      const projectKey = encodeDshProjectKey(cwd);
      const sessionDir = NodePath.join(root, "sessions", projectKey, "sess-canon");
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      const header = compressFrame([
        { seq: 0, type: "session", version: 4, id: "sess-canon", cwd },
      ]);
      NodeFS.writeFileSync(filePath, header);

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId: "sess-canon",
        cwd,
        settleWaitMs: 0,
      });

      const twoRecords = compressFrame([
        {
          seq: 5,
          type: "user/message",
          time: 1_794_083_300_000,
          data: {
            id: "msg-cat-1",
            role: "user",
            source: {
              kind: "skill-catalog",
              form: "catalog",
              entries: [
                { name: "zeta", description: "Zeta skill" },
                { name: "alpha", description: "Alpha skill" },
              ],
            },
            content: [{ type: "text", text: "raw order 1" }],
          },
        },
        {
          seq: 12,
          type: "user/message",
          time: 1_794_083_305_000,
          data: {
            id: "msg-cat-2",
            role: "user",
            source: {
              kind: "skill-catalog",
              form: "catalog",
              entries: [
                { name: "alpha", description: "Alpha skill" },
                { name: "zeta", description: "Zeta skill" },
                { name: "ALPHA", description: "" },
              ],
            },
            content: [{ type: "text", text: "raw order 2 different formatting" }],
          },
        },
      ]);
      NodeFS.writeFileSync(filePath, Buffer.concat([header, twoRecords]));

      const injections = watcher.readContextInjections();
      expect(injections).toHaveLength(2);
      expect(injections[0]?.entries).toEqual([
        { name: "alpha", description: "Alpha skill" },
        { name: "zeta", description: "Zeta skill" },
      ]);
      expect(injections[1]?.entries).toEqual(injections[0]?.entries);
      expect(injections[1]?.digest).toBe(injections[0]?.digest);
    });

    it("preserves ~99% cache hit when gateway logs inclusive usage.inputTokens and aggregates native DSH subagent child sessions without double-counting scans", async () => {
      const root = createTempDir("prismux-dsh-cache-subagents-");
      const cwd = "D:/Proj/CacheSub";
      const projectKey = encodeDshProjectKey(cwd);
      const parentDir = NodePath.join(root, "sessions", projectKey, "sess-parent");
      const childDir = NodePath.join(root, "sessions", projectKey, "sess-child-1");
      NodeFS.mkdirSync(parentDir, { recursive: true });
      NodeFS.mkdirSync(childDir, { recursive: true });

      const parentFile = NodePath.join(parentDir, "session.v4.jsonl");
      const childFile = NodePath.join(childDir, "session.v4.jsonl");
      const baseTime = Date.parse("2026-11-27T02:00:00Z");

      // Write parent header before starting watcher
      NodeFS.writeFileSync(
        parentFile,
        `${JSON.stringify({
          type: "session",
          version: 4,
          id: "sess-parent",
          createdAt: baseTime,
          isSeeded: false,
          delegationDepth: 0,
        })}\n`,
      );

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId: "sess-parent",
        cwd,
        settleWaitMs: 0,
      });

      // Append an inclusive-gateway parent step (inputTokens=100_000 already includes cacheReadTokens=99_000)
      // plus a `subagent` tool call.
      NodeFS.appendFileSync(
        parentFile,
        [
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 2_000,
            data: {
              turn: 1,
              step: 1,
              usage: {
                inputTokens: 100_000,
                cacheReadTokens: 99_000,
                outputTokens: 500,
                totalTokens: 100_500,
              },
              message: {
                source: { provider: "openai-gateway", model: "group/deepseek" },
                content: [{ type: "tool_use", name: "subagent", id: "call-1" }],
              },
            },
          },
          { seq: 2, type: "turn/end", time: baseTime + 4_000, data: { turn: 1 } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Write child DSH subagent session linked via parentSessionId & delegationDepth: 1
      NodeFS.writeFileSync(
        childFile,
        [
          {
            type: "session",
            version: 4,
            id: "sess-child-1",
            parentSessionId: "sess-parent",
            createdAt: baseTime + 2_100,
            isSeeded: false,
            delegationDepth: 1,
          },
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 3_500,
            data: {
              turn: 1,
              step: 1,
              usage: {
                inputTokens: 1_000,
                cacheReadTokens: 29_000,
                outputTokens: 400,
                totalTokens: 30_400,
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek-sub" },
                content: [{ type: "text", text: "child done" }],
              },
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      const finalDelta = await watcher.collectFinal();
      expect(finalDelta).toBeDefined();
      // Inclusive gateway: uncached=1_000, cached=99_000 -> total input=100_000 (99% cache hit, NEVER 199_000!)
      expect(finalDelta?.usage.inputTokens).toBe(100_000);
      expect(finalDelta?.usage.cachedInputTokens).toBe(99_000);
      expect(finalDelta?.usage.outputTokens).toBe(500);
      expect(finalDelta?.usage.hasSubagents).toBe(true);
      expect(finalDelta?.usage.otherUsage).toEqual({
        inputTokens: 30_000,
        outputTokens: 400,
      });

      // Historical scan records each session once without double-counting child usage into parent
      const scanned = await scanDshUsageRecords({ dshHome: root, sinceMs: baseTime - 1_000 });
      expect(scanned).toHaveLength(2);
      const parentRec = scanned.find((r) => r.sessionId === "sess-parent");
      expect(parentRec?.totals.uncachedInputTokens).toBe(1_000);
      expect(parentRec?.totals.cachedInputTokens).toBe(99_000);
      const childRec = scanned.find((r) => r.sessionId === "sess-child-1");
      expect(childRec?.totals.uncachedInputTokens).toBe(1_000);
      expect(childRec?.totals.cachedInputTokens).toBe(29_000);
    });

    it("prioritizes newest 64 sibling DSH sessions by mtimeMs so fresh children are discovered in large projects", async () => {
      const root = createTempDir("prismux-dsh-mtime-cap-");
      const cwd = "D:/Proj/LargeDshHistory";
      const projectKey = encodeDshProjectKey(cwd);
      const projectDir = NodePath.join(root, "sessions", projectKey);
      const parentDir = NodePath.join(projectDir, "sess-parent-large");
      NodeFS.mkdirSync(parentDir, { recursive: true });

      const baseTime = Date.parse("2026-11-27T03:00:00Z");
      // Create 70 older unrelated sessions that sort lexicographically BEFORE "zzz-fresh-child"
      for (let i = 0; i < 70; i += 1) {
        const oldId = `aaa-old-${String(i).padStart(3, "0")}`;
        const oldDir = NodePath.join(projectDir, oldId);
        NodeFS.mkdirSync(oldDir, { recursive: true });
        const oldFile = NodePath.join(oldDir, "session.v4.jsonl");
        NodeFS.writeFileSync(
          oldFile,
          `${JSON.stringify({ type: "session", version: 4, id: oldId, delegationDepth: 0 })}\n`,
        );
        const oldSec = (baseTime - 3_600_000 - i * 1_000) / 1_000;
        NodeFS.utimesSync(oldFile, oldSec, oldSec);
      }

      const parentFile = NodePath.join(parentDir, "session.v4.jsonl");
      NodeFS.writeFileSync(
        parentFile,
        `${JSON.stringify({ type: "session", version: 4, id: "sess-parent-large", delegationDepth: 0 })}\n`,
      );

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId: "sess-parent-large",
        cwd,
        settleWaitMs: 0,
      });

      NodeFS.appendFileSync(
        parentFile,
        [
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 1_000,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 200, cacheReadTokens: 19_800, outputTokens: 100 },
              message: { source: { provider: "magpie", model: "group/deepseek" }, content: [] },
            },
          },
          { seq: 2, type: "turn/end", time: baseTime + 2_000, data: { turn: 1 } },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );

      // Fresh child sorts lexicographically AFTER all 70 old dirs, but has newest mtimeMs
      const childDir = NodePath.join(projectDir, "zzz-fresh-child");
      NodeFS.mkdirSync(childDir, { recursive: true });
      const childFile = NodePath.join(childDir, "session.v4.jsonl");
      NodeFS.writeFileSync(
        childFile,
        [
          {
            type: "session",
            version: 4,
            id: "zzz-fresh-child",
            parentSessionId: "sess-parent-large",
            delegationDepth: 1,
          },
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 1_500,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 500, cacheReadTokens: 9_500, outputTokens: 250 },
              message: { source: { provider: "magpie", model: "group/deepseek" }, content: [] },
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const freshSec = (baseTime + 2_000) / 1_000;
      NodeFS.utimesSync(childFile, freshSec, freshSec);

      const delta = await watcher.collectFinal();
      expect(delta?.usage.hasSubagents).toBe(true);
      expect(delta?.usage.otherUsage).toEqual({
        inputTokens: 10_000,
        outputTokens: 250,
      });
    });

    it("skips sibling scans during polling when no subagent signal exists and probes exact referencedChildIds paths without scanning sibling dirs", async () => {
      const root = createTempDir("prismux-dsh-async-poll-");
      const cwd = "D:/Proj/AsyncPoll";
      const projectKey = encodeDshProjectKey(cwd);
      const projectDir = NodePath.join(root, "sessions", projectKey);
      const parentDir = NodePath.join(projectDir, "sess-parent-poll");
      const unreferencedSiblingDir = NodePath.join(projectDir, "sess-unreferenced-sibling");
      const refChildDir = NodePath.join(projectDir, "sess-exact-child");
      NodeFS.mkdirSync(parentDir, { recursive: true });
      NodeFS.mkdirSync(unreferencedSiblingDir, { recursive: true });
      NodeFS.mkdirSync(refChildDir, { recursive: true });

      const baseTime = Date.parse("2026-11-27T04:00:00Z");
      const parentFile = NodePath.join(parentDir, "session.v4.jsonl.zstd");
      const unreferencedSiblingFile = NodePath.join(
        unreferencedSiblingDir,
        "session.v4.jsonl.zstd",
      );
      const refChildFile = NodePath.join(refChildDir, "session.v4.jsonl.zstd");

      NodeFS.writeFileSync(
        parentFile,
        compressFrame([{ type: "session", version: 4, id: "sess-parent-poll", cwd }]),
      );
      // Unreferenced sibling claims parentSessionId="sess-parent-poll" to detect whether a full sibling scan ran.
      NodeFS.writeFileSync(
        unreferencedSiblingFile,
        compressFrame([
          {
            type: "session",
            version: 4,
            id: "sess-unreferenced-sibling",
            parentSessionId: "sess-parent-poll",
            delegationDepth: 1,
          },
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 1_500,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 9_999, outputTokens: 888 },
              message: { source: { provider: "magpie", model: "group/deepseek" }, content: [] },
            },
          },
        ]),
      );
      NodeFS.writeFileSync(
        refChildFile,
        compressFrame([
          {
            type: "session",
            version: 4,
            id: "sess-exact-child",
            parentSessionId: "sess-parent-poll",
            delegationDepth: 1,
          },
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 2_000,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 300, cacheReadTokens: 700, outputTokens: 120 },
              message: { source: { provider: "magpie", model: "group/deepseek" }, content: [] },
            },
          },
        ]),
      );

      // Pin projectDir mtime in the past so steady-state turns do not trigger un-signaled sibling scans.
      const pastSec = baseTime / 1_000;
      NodeFS.utimesSync(projectDir, pastSec, pastSec);

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId: "sess-parent-poll",
        cwd,
        settleWaitMs: 0,
        childScanMinIntervalMs: 60_000,
      });

      // Repeated polling with no subagent signals does not scan sibling directories.
      expect(watcher.readTurnDelta()).toBeUndefined();
      expect(await watcher.readTurnDeltaAsync()).toBeUndefined();
      expect(await watcher.readTurnDeltaAsync()).toBeUndefined();

      // Appending a step referencing `sess-exact-child` via tool result (without generic subagent tool)
      // probes ONLY the exact `sess-exact-child` path and skips scanning `sess-unreferenced-sibling`!
      NodeFS.appendFileSync(
        parentFile,
        compressFrame([
          {
            seq: 1,
            type: "assistant/message",
            time: baseTime + 1_000,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 500, outputTokens: 80 },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "text", text: "spawned" }],
              },
            },
          },
          {
            seq: 2,
            type: "subagent/spawn",
            time: baseTime + 2_500,
            data: {
              childSessionId: "sess-exact-child",
            },
          },
          { seq: 3, type: "turn/end", time: baseTime + 3_000, data: { turn: 1 } },
        ]),
      );

      const finalDelta = await watcher.collectFinal();
      expect(finalDelta?.usage.inputTokens).toBe(500);
      // Only exact referenced child (1_000 in / 120 out) is counted; unreferenced sibling (9_999 in) was NOT scanned.
      expect(finalDelta?.usage.otherUsage).toEqual({
        inputTokens: 1_000,
        outputTokens: 120,
      });
    });

    it("persists scanDshUsageFiles cache to disk by (filePath, mtimeMs, size) and recovers cleanly from corrupt/mismatched cache files", async () => {
      const root = createTempDir("prismux-dsh-disk-cache-");
      const cachePath = NodePath.join(root, "cache", DSH_USAGE_DISK_CACHE_FILE_NAME);
      const sessDir = NodePath.join(root, "sessions", "--D-Proj--", "sess-cached-1");
      NodeFS.mkdirSync(sessDir, { recursive: true });

      const freshTime = Date.parse("2026-09-01T12:00:00Z");
      const sessFile = NodePath.join(sessDir, "session.v4.jsonl.zstd");
      NodeFS.writeFileSync(
        sessFile,
        compressFrame([
          { type: "session", version: 4, id: "sess-cached-1", createdAt: freshTime - 1_000 },
          {
            seq: 1,
            type: "assistant/message",
            time: freshTime,
            data: {
              turn: 1,
              step: 1,
              usage: { inputTokens: 400, cacheReadTokens: 1_600, outputTokens: 90 },
              message: { source: { provider: "magpie", model: "group/deepseek" }, content: [] },
            },
          },
        ]),
      );
      const pinnedSec = freshTime / 1_000;
      NodeFS.utimesSync(sessFile, pinnedSec, pinnedSec);
      const originalStat = NodeFS.statSync(sessFile);

      // 1. Cold scan parses file once and persists disk cache.
      const firstFiles = await scanDshUsageFiles({
        dshHome: root,
        sinceMs: freshTime - 10_000,
        cache: makeDshUsageFileCache(),
        cachePath,
      });
      expect(firstFiles.files).toHaveLength(1);
      expect(firstFiles.files[0]?.records[0]?.totals.uncachedInputTokens).toBe(400);
      expect(NodeFS.existsSync(cachePath)).toBe(true);
      const persisted = JSON.parse(NodeFS.readFileSync(cachePath, "utf8")) as {
        schemaVersion: number;
        entries: Array<{ filePath: string; mtimeMs: number; size: number }>;
      };
      expect(persisted.schemaVersion).toBe(DSH_USAGE_DISK_CACHE_SCHEMA_VERSION);
      expect(persisted.entries).toHaveLength(1);

      // 2. Simulated restart with a brand-new in-memory cache: overwrite file bytes with zeros while
      // keeping exact (mtimeMs, size) to prove the persisted disk cache serves records with ZERO zstd decode!
      const originalBytes = NodeFS.readFileSync(sessFile);
      NodeFS.writeFileSync(sessFile, Buffer.alloc(originalStat.size, 0));
      NodeFS.utimesSync(sessFile, pinnedSec, pinnedSec);

      const coldRestartResult = await scanDshUsageFiles({
        dshHome: root,
        sinceMs: freshTime - 10_000,
        cache: makeDshUsageFileCache(),
        cachePath,
      });
      expect(coldRestartResult.files).toEqual(firstFiles.files);

      // 3. Restore valid bytes and verify corrupt JSON + wrong schemaVersion fall back to full scan cleanly.
      NodeFS.writeFileSync(sessFile, originalBytes);
      NodeFS.utimesSync(sessFile, pinnedSec, pinnedSec);

      NodeFS.writeFileSync(cachePath, "{corrupt json", "utf8");
      const recoveredFromCorrupt = await scanDshUsageFiles({
        dshHome: root,
        sinceMs: freshTime - 10_000,
        cache: makeDshUsageFileCache(),
        cachePath,
      });
      expect(recoveredFromCorrupt.files).toEqual(firstFiles.files);
      expect(
        (JSON.parse(NodeFS.readFileSync(cachePath, "utf8")) as { schemaVersion: number })
          .schemaVersion,
      ).toBe(DSH_USAGE_DISK_CACHE_SCHEMA_VERSION);

      NodeFS.writeFileSync(cachePath, JSON.stringify({ schemaVersion: 999, entries: [] }), "utf8");
      const recoveredFromSchemaMismatch = await scanDshUsageFiles({
        dshHome: root,
        sinceMs: freshTime - 10_000,
        cache: makeDshUsageFileCache(),
        cachePath,
      });
      expect(recoveredFromSchemaMismatch.files).toEqual(firstFiles.files);

      // 4. Default cache path resolution respects PRISMUX_DATA_DIR / PRISMUX_HOME and stays disabled under VITEST.
      expect(resolveDefaultDshUsageCachePath({ PRISMUX_HOME: "D:\\CustomPrismux" }, "win32")).toBe(
        `D:\\CustomPrismux\\cache\\${DSH_USAGE_DISK_CACHE_FILE_NAME}`,
      );
      expect(
        resolveDefaultDshUsageCachePath(
          { VITEST: "true", USERPROFILE: "C:\\Users\\Test" },
          "win32",
        ),
      ).toBeUndefined();
      expect(resolveDefaultDshUsageCachePath({ USERPROFILE: "C:\\Users\\Test" }, "win32")).toBe(
        `C:\\Users\\Test\\.prismux\\cache\\${DSH_USAGE_DISK_CACHE_FILE_NAME}`,
      );
    });
  });

  describe("deleteDshLocalSession", () => {
    it("deletes target session directory, preserves siblings, tidies empty project dirs, and rejects unsafe targets", () => {
      const dshHome = createTempDir("dsh-del-");
      const cwd = "D:\\workspace\\prismux";
      const projectKey = encodeDshProjectKey(cwd);
      const targetDir = NodePath.join(dshHome, "sessions", projectKey, "sess-remove-me");
      const siblingDir = NodePath.join(dshHome, "sessions", projectKey, "sess-keep-me");
      const nonSessionDir = NodePath.join(dshHome, "sessions", projectKey, "not-a-session");

      NodeFS.mkdirSync(targetDir, { recursive: true });
      NodeFS.mkdirSync(siblingDir, { recursive: true });
      NodeFS.mkdirSync(nonSessionDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(targetDir, "session.jsonl"), "{}\n");
      NodeFS.writeFileSync(NodePath.join(siblingDir, "session.jsonl"), "{}\n");
      NodeFS.writeFileSync(NodePath.join(nonSessionDir, "readme.txt"), "keep\n");

      // Path traversal rejected
      expect(deleteDshLocalSession(dshHome, "../escape", cwd).deleted).toBe(false);
      // Directory without DSH session log file is never deleted
      expect(deleteDshLocalSession(dshHome, "not-a-session", cwd).deleted).toBe(false);
      expect(NodeFS.existsSync(nonSessionDir)).toBe(true);

      // Real DSH session deleted while sibling stays intact
      const deletedFirst = deleteDshLocalSession(dshHome, "sess-remove-me", cwd);
      expect(deletedFirst.deleted).toBe(true);
      expect(NodeFS.existsSync(targetDir)).toBe(false);
      expect(NodeFS.existsSync(siblingDir)).toBe(true);

      // Removing the sole session in an isolated project also tidies the now-empty project directory
      const loneProjectDir = NodePath.join(dshHome, "sessions", "lone-project");
      const loneSessionDir = NodePath.join(loneProjectDir, "sess-lone");
      NodeFS.mkdirSync(loneSessionDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(loneSessionDir, "session.jsonl.zstd"), compressFrame([]));
      const deletedLone = deleteDshLocalSession(dshHome, "sess-lone");
      expect(deletedLone.deleted).toBe(true);
      expect(NodeFS.existsSync(loneSessionDir)).toBe(false);
      expect(NodeFS.existsSync(loneProjectDir)).toBe(false);
    });
  });

  describe("archive directory scanning and persisted cache backfill", () => {
    it("scans both sessions/ and dsh-session-archive/ (nested and flat) and exports persisted cache records for backfill", async () => {
      const dshHome = createTempDir("dsh-archive-");
      const cachePath = NodePath.join(createTempDir("dsh-cache-"), DSH_USAGE_DISK_CACHE_FILE_NAME);
      const baseNow = Date.parse("2026-11-28T12:00:00Z");
      const tActive = baseNow - 2_000;
      const tArchiveNested = baseNow - 4_000;
      const tArchiveFlat = baseNow - 6_000;

      const writeSession = (
        dir: string,
        sessionId: string,
        time: number,
        model: string,
        input: number,
      ) => {
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(dir, "session.jsonl.zstd"),
          compressFrame([
            { type: "session", version: 4, id: sessionId, createdAt: time - 100 },
            {
              seq: 1,
              type: "step/start",
              time,
              data: { turn: 1, step: 1 },
            },
            {
              seq: 2,
              type: "assistant/message",
              time: time + 50,
              data: {
                turn: 1,
                step: 1,
                usage: { inputTokens: input, outputTokens: 25, totalTokens: input + 25 },
                message: { source: { provider: "magpie", model }, content: [] },
              },
            },
          ]),
        );
      };

      const activeDir = NodePath.join(dshHome, "sessions", "proj-a", "sess-active");
      const archiveNestedDir = NodePath.join(
        dshHome,
        "dsh-session-archive",
        "proj-b",
        "sess-archived-nested",
      );
      const archiveFlatDir = NodePath.join(dshHome, "dsh-session-archive", "sess-archived-flat");

      writeSession(activeDir, "sess-active", tActive, "group/glm", 100);
      writeSession(archiveNestedDir, "sess-archived-nested", tArchiveNested, "group/deepseek", 200);
      writeSession(archiveFlatDir, "sess-archived-flat", tArchiveFlat, "deepseek-chat", 300);

      const scan = await scanDshUsageFiles({
        dshHome,
        sinceMs: tArchiveFlat - 10_000,
        cache: makeDshUsageFileCache(),
        cachePath,
      });

      const bySession = new Map(
        scan.files.flatMap((file) =>
          file.records.map((record) => [record.sessionId, record] as const),
        ),
      );
      expect(bySession.get("sess-active")?.model).toBe("group/glm");
      expect(bySession.get("sess-archived-nested")?.model).toBe("group/deepseek");
      expect(bySession.get("sess-archived-flat")?.model).toBe("deepseek-chat");

      // Even after deleting the active session directory, readPersistedDshUsageCacheFilesAsync rescues it.
      NodeFS.rmSync(activeDir, { recursive: true, force: true });
      const cachedFiles = await readPersistedDshUsageCacheFilesAsync(cachePath);
      const rescuedIds = new Set(
        cachedFiles.flatMap((file) => file.records.map((record) => record.sessionId)),
      );
      expect(rescuedIds.has("sess-active")).toBe(true);
      expect(rescuedIds.has("sess-archived-nested")).toBe(true);
      expect(rescuedIds.has("sess-archived-flat")).toBe(true);
    });

    it("emits decodeMs and explicit reasoning details in /usage scan while withholding timing on buffered burst steps", async () => {
      const root = createTempDir("dsh-burst-");
      const sessionDir = NodePath.join(root, "sessions", "proj-burst", "sess-burst");
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.jsonl.zstd");
      const base = 1_760_000_000_000;
      NodeFS.writeFileSync(
        filePath,
        compressFrame([
          { type: "session", version: 4, id: "sess-burst", createdAt: base - 100 },
          // Step 1: clean streaming step with explicit outputTokensDetails.reasoningTokens
          { seq: 1, type: "step/start", time: base, data: { turn: 1, step: 1 } },
          {
            seq: 2,
            type: "assistant/message",
            time: base + 4_000,
            data: {
              turn: 1,
              step: 1,
              usage: {
                inputTokens: 1000,
                outputTokens: 200,
                totalTokens: 1200,
                outputTokensDetails: { reasoningTokens: 75 },
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "text", text: "clean response" }],
              },
              stream: [
                {
                  type: "text-chunks",
                  time0: base + 1_000,
                  index: 0,
                  dt: [500, 500],
                  texts: ["clean ", "res", "ponse"],
                },
              ],
            },
          },
          // Step 2: buffered burst (500 tokens flushed in 2ms right at the end -> >250k tok/s if exposed)
          { seq: 3, type: "step/start", time: base + 10_000, data: { turn: 1, step: 2 } },
          {
            seq: 4,
            type: "assistant/message",
            time: base + 15_000,
            data: {
              turn: 1,
              step: 2,
              usage: {
                inputTokens: 1200,
                outputTokens: 500,
                totalTokens: 1700,
              },
              message: {
                source: { provider: "magpie", model: "group/deepseek" },
                content: [{ type: "text", text: "buffered burst" }],
              },
              stream: [
                {
                  type: "text-chunks",
                  time0: base + 14_998,
                  index: 0,
                  dt: [1],
                  texts: ["buffered ", "burst"],
                },
              ],
            },
          },
        ]),
      );

      const scan = await scanDshUsageFiles({
        dshHome: root,
        sinceMs: base - 10_000,
        cache: makeDshUsageFileCache(),
      });
      const records = scan.files.flatMap((file) => file.records);
      expect(records).toHaveLength(2);
      const [cleanStep, burstStep] = records;
      expect(cleanStep?.totals.reasoningTokens).toBe(75);
      expect(cleanStep?.ttftMs).toBe(1000);
      expect(cleanStep?.decodeMs).toBe(3000);
      expect(cleanStep?.durationMs).toBe(4000);
      expect(burstStep?.totals.reasoningTokens).toBe(0);
      expect(burstStep?.decodeMs).toBeUndefined();
      expect(burstStep?.durationMs).toBeUndefined();
    });

    it("tracks DSH Magpie real-time retained surface, compaction/prune shadow deductions, and request/context window (Issue #39)", () => {
      const root = createTempDir("prismux-dsh-surface-");
      const cwd = "D:\\Harbor\\01_Core\\Prismux";
      const sessionId = "sess-surface-prune";
      const sessionDir = NodePath.join(root, "sessions", encodeDshProjectKey(cwd), sessionId);
      NodeFS.mkdirSync(sessionDir, { recursive: true });
      const filePath = NodePath.join(sessionDir, "session.v4.jsonl.zstd");

      const base = Date.UTC(2026, 11, 12, 8, 0, 0);
      NodeFS.writeFileSync(
        filePath,
        compressFrame([
          { type: "session", version: 4, id: sessionId, createdAt: base },
          { seq: 1, type: "request/context", time: base + 10, data: { contextWindow: 128_000 } },
          {
            seq: 2,
            type: "system/message",
            surfaceOp: "append",
            time: base + 20,
            data: { content: "S".repeat(4_000) },
          },
          {
            seq: 3,
            type: "user/message",
            surfaceOp: "append",
            time: base + 30,
            data: { content: "U".repeat(20_000) },
          },
          {
            seq: 4,
            type: "assistant/message",
            surfaceOp: "append",
            time: base + 1_000,
            data: {
              turn: 1,
              step: 1,
              usage: {
                inputTokens: 10_000,
                cacheReadTokens: 80_000,
                cacheWriteTokens: 0,
                outputTokens: 1_500,
                totalTokens: 91_500,
              },
              message: {
                source: { provider: "deepseek", model: "deepseek-reasoner" },
                content: [{ type: "text", text: "A".repeat(4_000) }],
              },
            },
          },
          // Compaction / prune replaces seq 3..4 (shadowed 60_000 tokens) with compact summary (2_000 chars ~ 500 tok)
          {
            seq: 5,
            type: "compaction/summary",
            time: base + 2_000,
            data: {
              shadowedRange: { start: 3, end: 4 },
              shadowedSeqs: [3, 4],
              shadowedTokenCount: 60_000,
            },
          },
          {
            seq: 6,
            type: "user/message",
            surfaceOp: { startSeq: 3, endSeq: 4 },
            time: base + 2_010,
            data: { content: "C".repeat(2_000) },
          },
        ]),
      );

      const watcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId,
        cwd,
        settleWaitMs: 0,
      });
      // Simulate watching from before the turn by reading a fresh watcher anchored at seq 0
      const freshFilePath = NodePath.join(
        root,
        "sessions",
        encodeDshProjectKey(cwd),
        `${sessionId}-live`,
        "session.v4.jsonl.zstd",
      );
      NodeFS.mkdirSync(NodePath.dirname(freshFilePath), { recursive: true });
      NodeFS.writeFileSync(
        freshFilePath,
        compressFrame([{ type: "session", version: 4, id: `${sessionId}-live`, createdAt: base }]),
      );
      const liveWatcher = makeDshTurnUsageWatcher({
        dshHome: root,
        sessionId: `${sessionId}-live`,
        cwd,
        settleWaitMs: 0,
      });
      NodeFS.copyFileSync(filePath, freshFilePath);
      const delta = liveWatcher.readTurnDelta();
      expect(watcher.baselineSeq).toBe(6);
      expect(delta?.liveTokenUsage.contextMaxTokens).toBe(128_000);
      // Prompt pressure was 90_000; after compaction shadowed 60_000 + assistant 1_000 + summary 500 => ~31_500 (never 91_500 or cumulative)
      expect(delta?.liveTokenUsage.contextUsedTokens).toBeGreaterThan(25_000);
      expect(delta?.liveTokenUsage.contextUsedTokens).toBeLessThan(40_000);
    });
  });
});
