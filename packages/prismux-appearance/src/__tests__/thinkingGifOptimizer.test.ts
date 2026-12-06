import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as NodeZlib from "node:zlib";
import {
  THINKING_GIF_MAX_FRAMES,
  THINKING_GIF_MAX_UPLOAD_BYTES,
  THINKING_GIF_TARGET_BUDGET_BYTES,
  ThinkingGifOptimizationError,
  base64ToBytes,
  bytesToBase64,
  computeOptimalThinkingGifDimensions,
  decodeGifFrames,
  encodeGif89a,
  formatThinkingGifStatsSummary,
  optimizeThinkingGif,
  validateGifInput,
  type EncodedGifFrameInput,
} from "../thinkingGifOptimizer.js";

function makeSolidFrame(
  width: number,
  height: number,
  fill: readonly [number, number, number, number],
  delayMs = 100,
): EncodedGifFrameInput {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = fill[0];
    rgba[i * 4 + 1] = fill[1];
    rgba[i * 4 + 2] = fill[2];
    rgba[i * 4 + 3] = fill[3];
  }
  return { width, height, rgba, delayMs };
}

function drawRect(
  rgba: Uint8ClampedArray,
  canvasW: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: readonly [number, number, number, number],
): void {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const off = (y * canvasW + x) * 4;
      rgba[off] = color[0];
      rgba[off + 1] = color[1];
      rgba[off + 2] = color[2];
      rgba[off + 3] = color[3];
    }
  }
}

/** Builds a raw uncompressed-style GIF89a with explicit per-frame disposal, local coords, LCT, and optional interlacing. */
function buildRawTestGif(options: {
  version?: "GIF87a" | "GIF89a";
  width: number;
  height: number;
  gct: number[]; // flat RGB triplets (power of 2 entries)
  frames: ReadonlyArray<{
    left: number;
    top: number;
    width: number;
    height: number;
    disposal: number;
    transparentIndex: number;
    delayCs: number;
    pixels: number[];
    lct?: number[];
    interlaced?: boolean;
  }>;
}): Uint8Array {
  const out: number[] = [];
  const pushAscii = (s: string) => {
    for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  };
  const pushU16 = (v: number) => {
    out.push(v & 0xff, (v >>> 8) & 0xff);
  };

  const version = options.version ?? "GIF89a";
  pushAscii(version);
  pushU16(options.width);
  pushU16(options.height);

  const gctCount = Math.floor(options.gct.length / 3);
  let gctExp = 1;
  while (1 << gctExp < gctCount) gctExp += 1;
  out.push(0x80 | 0x70 | (gctExp - 1), 0, 0);
  for (let i = 0; i < (1 << gctExp) * 3; i++) {
    out.push(options.gct[i] ?? 0);
  }

  for (const f of options.frames) {
    if (version === "GIF89a") {
      const packedGce = ((f.disposal & 0x07) << 2) | (f.transparentIndex >= 0 ? 1 : 0);
      out.push(0x21, 0xf9, 0x04, packedGce);
      pushU16(f.delayCs);
      out.push(f.transparentIndex >= 0 ? f.transparentIndex : 0, 0x00);
    }

    let lctFlag = 0;
    let lctExp = 0;
    if (f.lct && f.lct.length > 0) {
      lctFlag = 0x80;
      const lctCount = Math.floor(f.lct.length / 3);
      lctExp = 1;
      while (1 << lctExp < lctCount) lctExp += 1;
    }
    const interlaceFlag = f.interlaced ? 0x40 : 0;
    const imgPacked = lctFlag | interlaceFlag | (lctFlag ? lctExp - 1 : 0);

    out.push(0x2c);
    pushU16(f.left);
    pushU16(f.top);
    pushU16(f.width);
    pushU16(f.height);
    out.push(imgPacked);

    if (lctFlag && f.lct) {
      for (let i = 0; i < (1 << lctExp) * 3; i++) {
        out.push(f.lct[i] ?? 0);
      }
    }

    // Emit valid uncompressed-style LZW using periodic clear codes (minCodeSize = 8 -> clear=256, eoi=257, 9-bit codes)
    const minCodeSize = 8;
    const clearCode = 256;
    const eoiCode = 257;
    out.push(minCodeSize);
    const codeBytes: number[] = [];
    let bitBuf = 0;
    let bitCount = 0;
    const emit9 = (code: number) => {
      bitBuf |= code << bitCount;
      bitCount += 9;
      while (bitCount >= 8) {
        codeBytes.push(bitBuf & 0xff);
        bitBuf >>>= 8;
        bitCount -= 8;
      }
    };
    emit9(clearCode);
    let sinceClear = 0;
    for (const px of f.pixels) {
      emit9(px & 0xff);
      sinceClear += 1;
      if (sinceClear >= 200) {
        emit9(clearCode);
        sinceClear = 0;
      }
    }
    emit9(eoiCode);
    if (bitCount > 0) codeBytes.push(bitBuf & 0xff);

    for (let i = 0; i < codeBytes.length; i += 255) {
      const chunk = codeBytes.slice(i, i + 255);
      out.push(chunk.length, ...chunk);
    }
    out.push(0x00);
  }

  out.push(0x3b);
  return new Uint8Array(out);
}

function parsePngChunks(png: Uint8Array): Map<string, Uint8Array> {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    assert.equal(png[i], sig[i], `PNG signature mismatch at byte ${i}`);
  }
  const chunks = new Map<string, Uint8Array>();
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let pos = 8;
  while (pos + 8 <= png.length) {
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(
      png[pos + 4] ?? 0,
      png[pos + 5] ?? 0,
      png[pos + 6] ?? 0,
      png[pos + 7] ?? 0,
    );
    const data = png.subarray(pos + 8, pos + 8 + len);
    chunks.set(type, data);
    pos += 12 + len;
  }
  return chunks;
}

describe("thinkingGifOptimizer pure-TS GIF compression engine", () => {
  it("validates GIF87a/GIF89a headers and rejects non-GIF or oversized payloads with clear Chinese errors", () => {
    assert.throws(
      () => validateGifInput(new Uint8Array(4)),
      (err: unknown) =>
        err instanceof ThinkingGifOptimizationError &&
        err.code === "EMPTY_INPUT" &&
        /有效/.test(err.message),
    );

    const fakePng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0,
    ]);
    assert.throws(
      () => validateGifInput(fakePng),
      (err: unknown) =>
        err instanceof ThinkingGifOptimizationError &&
        err.code === "INVALID_GIF_HEADER" &&
        /GIF87a \/ GIF89a/.test(err.message),
    );

    const oversized = new Uint8Array(1024);
    oversized.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 10, 0, 10, 0], 0);
    assert.throws(
      () => validateGifInput(oversized, 512),
      (err: unknown) =>
        err instanceof ThinkingGifOptimizationError &&
        err.code === "FILE_TOO_LARGE" &&
        /过大/.test(err.message),
    );
    assert.equal(THINKING_GIF_MAX_UPLOAD_BYTES, 15 * 1024 * 1024);
  });

  it("correctly composites all 4 GIF disposal methods (keep, restore-bg, restore-prev), local coordinates, local palette, and interlacing", () => {
    // 4x8 canvas:
    // Frame 0 (disposal=1 keep): fills entire canvas with red (palette idx 1) using GIF interlaced row order
    // Frame 1 (disposal=2 restore-bg): draws 2x2 green box at (0,0) -> after frame 1, (0,0)-(1,1) clears to transparent!
    // Frame 2 (disposal=3 restore-prev): draws 2x2 yellow LCT box at (2,0) -> after frame 2, reverts to post-frame-1 state!
    // Frame 3 (disposal=0 keep): draws 1x1 blue pixel at (3,7) -> sees transparent at (0,0) and red at (2,0), proving zero ghosting!
    const gct = [
      0,
      0,
      0, // 0: transparent
      255,
      0,
      0, // 1: red
      0,
      255,
      0, // 2: green
      0,
      0,
      255, // 3: blue
    ];
    const lctYellow = [
      0,
      0,
      0, // 0: transparent
      255,
      255,
      0, // 1: yellow
    ];

    // Interlaced 4x8 frame 0: rows appear in order [0, 4, 2, 6, 1, 3, 5, 7].
    // Put green on row 0 (pass 1) and red on all other rows so deinterlace order is verified too.
    const interlacedPixels = [
      2,
      2,
      2,
      2, // pass 1 -> row 0 (green)
      1,
      1,
      1,
      1, // pass 2 -> row 4 (red)
      1,
      1,
      1,
      1, // pass 3 -> row 2 (red)
      1,
      1,
      1,
      1, // pass 3 -> row 6 (red)
      1,
      1,
      1,
      1, // pass 4 -> row 1 (red)
      1,
      1,
      1,
      1, // pass 4 -> row 3 (red)
      1,
      1,
      1,
      1, // pass 4 -> row 5 (red)
      1,
      1,
      1,
      1, // pass 4 -> row 7 (red)
    ];

    const gif = buildRawTestGif({
      width: 4,
      height: 8,
      gct,
      frames: [
        {
          left: 0,
          top: 0,
          width: 4,
          height: 8,
          disposal: 1,
          transparentIndex: 0,
          delayCs: 10,
          pixels: interlacedPixels,
          interlaced: true,
        },
        {
          left: 0,
          top: 0,
          width: 2,
          height: 2,
          disposal: 2, // Restore to background clears (0..1, 0..1) after frame 1
          transparentIndex: 0,
          delayCs: 10,
          pixels: [2, 2, 2, 2],
        },
        {
          left: 2,
          top: 0,
          width: 2,
          height: 2,
          disposal: 3, // Restore to previous reverts yellow box after frame 2
          transparentIndex: 0,
          delayCs: 10,
          pixels: [1, 1, 1, 1],
          lct: lctYellow,
        },
        {
          left: 3,
          top: 7,
          width: 1,
          height: 1,
          disposal: 0,
          transparentIndex: 0,
          delayCs: 10,
          pixels: [3],
        },
      ],
    });

    const decoded = decodeGifFrames(gif);
    assert.equal(decoded.frames.length, 4);

    // Frame 0: row 0 is green (deinterlaced!), row 1 is red
    const px = (frameIdx: number, x: number, y: number) => {
      const f = decoded.frames[frameIdx]!;
      const off = (y * 4 + x) * 4;
      return [f.rgba[off], f.rgba[off + 1], f.rgba[off + 2], f.rgba[off + 3]];
    };

    assert.deepEqual(px(0, 0, 0), [0, 255, 0, 255]);
    assert.deepEqual(px(0, 0, 1), [255, 0, 0, 255]);

    // Frame 1: (0,0) and (1,1) painted green
    assert.deepEqual(px(1, 1, 1), [0, 255, 0, 255]);

    // Frame 2: disposal=2 from frame 1 cleared (0,0)-(1,1) to transparent; LCT painted yellow at (2,0)-(3,1)
    assert.deepEqual(px(2, 0, 0), [0, 0, 0, 0]);
    assert.deepEqual(px(2, 1, 1), [0, 0, 0, 0]);
    assert.deepEqual(px(2, 2, 0), [255, 255, 0, 255]);
    assert.deepEqual(px(2, 2, 1), [255, 255, 0, 255]);

    // Frame 3: disposal=3 from frame 2 reverted yellow box back to frame-1 post-disposal (green at row 0, red at row 1)
    assert.deepEqual(px(3, 0, 0), [0, 0, 0, 0]);
    assert.deepEqual(px(3, 2, 0), [0, 255, 0, 255]);
    assert.deepEqual(px(3, 2, 1), [255, 0, 0, 255]);
    assert.deepEqual(px(3, 3, 7), [0, 0, 255, 255]);
  });

  it("smart-trims excess transparent margins with 2px breathing room and preserves small pixel art without upscaling", () => {
    // 180x180 transparent canvas with a tiny 32x32 moving character in the center across 3 frames
    const frames: EncodedGifFrameInput[] = [0, 1, 2].map((step) => {
      const f = makeSolidFrame(180, 180, [0, 0, 0, 0], 100);
      drawRect(f.rgba, 180, 74 + step * 2, 74, 28, 32, [64, 180, 255, 255]);
      return f;
    });
    const rawGif = encodeGif89a(frames);
    const res = optimizeThinkingGif(rawGif);

    // Union bbox is x: 74..105 (width 32), y: 74..105 (height 32); +2px breathing margin each side => 36x36!
    assert.equal(res.originalWidth, 180);
    assert.equal(res.originalHeight, 180);
    assert.equal(res.trimmed, true);
    assert.equal(res.width, 36);
    assert.equal(res.height, 36);
    // <= 64px pixel-art protection: never upscaled, auto-flags pixelCrisp = true!
    assert.equal(res.pixelCrisp, true);
    assert.equal(res.frameCount, 3);
    assert.equal(res.durationMs, 300);

    // Re-decode output GIF to prove moving transparent sprite has zero ghosting on left edge
    const redecoded = decodeGifFrames(res.gifBytes);
    assert.equal(redecoded.width, 36);
    assert.equal(redecoded.height, 36);
    assert.equal(redecoded.frames.length, 3);
    // Frame 2 moved +4px right; pixel at local x=2 (was opaque in frame 0) MUST now be transparent!
    const f2LeftPixelAlpha = redecoded.frames[2]!.rgba[(18 * 36 + 2) * 4 + 3];
    assert.equal(f2LeftPixelAlpha, 0, "Moving transparent sprite must not leave ghost pixels");
  });

  it("downscales large square and wide GIFs with premultiplied alpha (no dark halo) and generates valid static first-frame PNG", () => {
    // 256x256 square with bright red circle-ish block over transparent background
    const f0 = makeSolidFrame(256, 256, [0, 0, 0, 0], 80);
    drawRect(f0.rgba, 256, 0, 0, 256, 128, [255, 20, 20, 255]);
    const f1 = makeSolidFrame(256, 256, [0, 0, 0, 0], 80);
    drawRect(f1.rgba, 256, 0, 128, 256, 128, [20, 220, 255, 255]);

    const rawSquare = encodeGif89a([f0, f1]);
    const resSquare = optimizeThinkingGif(rawSquare, { smartTrim: false });

    assert.equal(resSquare.width, 96);
    assert.equal(resSquare.height, 96);
    assert.equal(resSquare.pixelCrisp, false);
    assert.equal(String.fromCharCode(...resSquare.gifBytes.subarray(0, 6)), "GIF89a");
    assert.equal(resSquare.gifBytes.at(-1), 0x3b);
    // Contains NETSCAPE2.0 infinite loop block
    const gifText = new TextDecoder("latin1").decode(resSquare.gifBytes);
    assert.ok(
      gifText.includes("NETSCAPE2.0"),
      "Multi-frame output must include NETSCAPE2.0 loop block",
    );

    // Verify no dark edge halo on the red boundary row (y=47 in 96x96)
    const decodedOut = decodeGifFrames(resSquare.gifBytes);
    const edgeOff = (47 * 96 + 48) * 4;
    const edgeR = decodedOut.frames[0]!.rgba[edgeOff] ?? 0;
    const edgeA = decodedOut.frames[0]!.rgba[edgeOff + 3] ?? 0;
    assert.equal(edgeA, 255);
    assert.ok(edgeR >= 230, `Premultiplied alpha must keep red edge bright (got R=${edgeR})`);

    // Validate static first-frame PNG chunks & zlib payload decompression
    const chunks = parsePngChunks(resSquare.staticPngBytes);
    const ihdr = chunks.get("IHDR");
    assert.ok(ihdr && ihdr.length === 13);
    const ihdrView = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);
    assert.equal(ihdrView.getUint32(0, false), 96);
    assert.equal(ihdrView.getUint32(4, false), 96);
    assert.equal(ihdr[8], 8);
    assert.equal(ihdr[9], 3); // Indexed color
    assert.ok(chunks.has("PLTE"));
    assert.ok(chunks.has("tRNS"), "Transparent GIF must emit tRNS chunk in static PNG");
    const idat = chunks.get("IDAT");
    assert.ok(idat);
    const inflated = NodeZlib.inflateSync(idat);
    assert.equal(inflated.length, 96 * (1 + 96));

    // Wide landscape GIF (320x160) -> optimal wide bounding box 128x64
    const wideFrame = makeSolidFrame(320, 160, [24, 144, 255, 255], 100);
    const resWide = optimizeThinkingGif(encodeGif89a([wideFrame]), { smartTrim: false });
    assert.equal(resWide.width, 128);
    assert.equal(resWide.height, 64);
    assert.equal(resWide.pixelCrisp, false);
  });

  it("merges duplicate frames, throttles dense 50fps animations under 72 frames & 320 KB budget while preserving total duration", () => {
    // 1. Duplicate frame merging: 10 identical 40ms frames -> merged to 1 frame of 400ms
    const dupFrames = Array.from({ length: 10 }, () =>
      makeSolidFrame(48, 48, [120, 90, 240, 255], 40),
    );
    const dupRes = optimizeThinkingGif(encodeGif89a(dupFrames), { smartTrim: false });
    assert.equal(dupRes.originalFrameCount, 10);
    assert.equal(dupRes.frameCount, 1);
    assert.equal(dupRes.durationMs, 400);

    // 2. High-FPS 90-frame animation at 20ms/frame (50 FPS, 1800ms total) with rich changing patterns
    const denseFrames: EncodedGifFrameInput[] = [];
    for (let f = 0; f < 90; f++) {
      const rgba = new Uint8ClampedArray(120 * 120 * 4);
      for (let y = 0; y < 120; y++) {
        for (let x = 0; x < 120; x++) {
          const off = (y * 120 + x) * 4;
          rgba[off] = (x * 2 + f * 7) & 0xff;
          rgba[off + 1] = (y * 2 + f * 11) & 0xff;
          rgba[off + 2] = ((x ^ y) + f * 5) & 0xff;
          rgba[off + 3] = 255;
        }
      }
      denseFrames.push({ width: 120, height: 120, rgba, delayMs: 20 });
    }
    const rawDense = encodeGif89a(denseFrames);
    const denseRes = optimizeThinkingGif(rawDense, { smartTrim: false });

    assert.equal(denseRes.originalFrameCount, 90);
    assert.ok(
      denseRes.frameCount <= THINKING_GIF_MAX_FRAMES,
      `Expected <= 72 frames, got ${denseRes.frameCount}`,
    );
    assert.ok(
      denseRes.frameCount <= 35,
      `Expected ~16-18 FPS throttling (<=35 frames), got ${denseRes.frameCount}`,
    );
    assert.ok(
      Math.abs(denseRes.durationMs - 1800) <= 60,
      `Duration must be preserved near 1800ms (got ${denseRes.durationMs}ms)`,
    );
    assert.ok(
      denseRes.optimizedBytes <= THINKING_GIF_TARGET_BUDGET_BYTES,
      `Output ${denseRes.optimizedBytes}B must stay within 320 KB budget`,
    );
    assert.ok(
      denseRes.optimizedBytes < rawDense.length,
      "Optimized GIF must be smaller than raw input",
    );

    // Verify helper exports work cleanly
    const b64 = bytesToBase64(denseRes.gifBytes);
    assert.deepEqual(base64ToBytes(b64), denseRes.gifBytes);
    const dims = computeOptimalThinkingGifDimensions(48, 48);
    assert.deepEqual(dims, { width: 48, height: 48, pixelCrisp: true });
    const summary = formatThinkingGifStatsSummary({
      originalWidth: 480,
      originalHeight: 480,
      width: 96,
      height: 96,
      originalBytes: 1_908_408,
      optimizedBytes: 65_536,
      frameCount: 24,
    });
    assert.match(summary, /480×480.*→ 96×96.*节省 97%.*24 帧/);
  });

  it("rejects malformed oversized local Image Descriptor frames (65535x65535) without OOM and handles single-frame GIF87a & fully transparent GIFs", () => {
    // 1. 34-byte malformed GIF: logical canvas 10x10, local Image Descriptor 65535x65535
    const bomb = new Uint8Array([
      0x47,
      0x49,
      0x46,
      0x38,
      0x39,
      0x61, // GIF89a
      0x0a,
      0x00,
      0x0a,
      0x00, // logical 10x10
      0x80,
      0x00,
      0x00, // GCT 2 colors
      0x00,
      0x00,
      0x00,
      0xff,
      0xff,
      0xff,
      0x2c, // Image Descriptor
      0x00,
      0x00,
      0x00,
      0x00, // left=0, top=0
      0xff,
      0xff,
      0xff,
      0xff, // frameW=65535, frameH=65535
      0x00, // packed
      0x02,
      0x02,
      0x44,
      0x01,
      0x00,
      0x3b,
    ]);
    assert.throws(
      () => decodeGifFrames(bomb),
      (err: unknown) =>
        err instanceof ThinkingGifOptimizationError && err.code === "INVALID_GIF_DIMENSIONS",
    );

    // 2. Single-frame GIF87a (no NETSCAPE2.0, no GCE)
    const gif89 = buildRawTestGif({
      width: 16,
      height: 16,
      gct: [0, 0, 0, 40, 200, 120],
      frames: [
        {
          left: 0,
          top: 0,
          width: 16,
          height: 16,
          disposal: 0,
          transparentIndex: -1,
          delayCs: 10,
          pixels: new Array(256).fill(1),
        },
      ],
    });
    const gif87a = new Uint8Array(gif89);
    gif87a[4] = 0x37; // '7' -> GIF87a
    const singleRes = optimizeThinkingGif(gif87a);
    assert.equal(singleRes.frameCount, 1);
    assert.equal(singleRes.width, 16);
    assert.equal(singleRes.height, 16);
    assert.equal(singleRes.pixelCrisp, true);

    // 3. Fully transparent 32x32 GIF must optimize cleanly without crashing smartTrim
    const transparentGif = buildRawTestGif({
      width: 32,
      height: 32,
      gct: [0, 0, 0, 255, 255, 255],
      frames: [
        {
          left: 0,
          top: 0,
          width: 32,
          height: 32,
          disposal: 2,
          transparentIndex: 0,
          delayCs: 10,
          pixels: new Array(32 * 32).fill(0),
        },
      ],
    });
    const transparentRes = optimizeThinkingGif(transparentGif);
    assert.equal(transparentRes.frameCount, 1);
    assert.equal(transparentRes.trimmed, false);
    assert.ok(transparentRes.gifBytes.length > 0);
    assert.ok(transparentRes.staticPngBytes.length > 0);
  });
});
