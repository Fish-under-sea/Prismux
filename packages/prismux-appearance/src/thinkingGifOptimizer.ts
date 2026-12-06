import { THINKING_INDICATOR_LIMITS } from "./types.js";

export const THINKING_GIF_MAX_UPLOAD_BYTES = THINKING_INDICATOR_LIMITS.maxUploadBytes;
export const THINKING_GIF_TARGET_BUDGET_BYTES = THINKING_INDICATOR_LIMITS.targetBudgetBytes;
export const THINKING_GIF_MAX_STORED_BYTES = THINKING_INDICATOR_LIMITS.maxStoredGifBytes;
export const THINKING_GIF_DEFAULT_MAX_SQUARE = 96;
export const THINKING_GIF_DEFAULT_MAX_WIDE = 128;
export const THINKING_GIF_PIXEL_CRISP_THRESHOLD = 64;
export const THINKING_GIF_MAX_FRAMES = 72;
const MAX_DECODED_DIMENSION = 8192;
const MAX_SINGLE_FRAME_PIXELS = 4096 * 4096;
const MAX_TOTAL_DECODED_BYTES = 256 * 1024 * 1024;
const MAX_WORKING_DECODE_DIMENSION = 512;
const MAX_DECODED_FRAMES = 600;
const SMART_TRIM_ALPHA_THRESHOLD = 12;
const SMART_TRIM_PADDING_PX = 2;

export type ThinkingGifOptimizationErrorCode =
  | "EMPTY_INPUT"
  | "FILE_TOO_LARGE"
  | "INVALID_GIF_HEADER"
  | "INVALID_GIF_DIMENSIONS"
  | "CORRUPT_GIF"
  | "NO_FRAMES";

export class ThinkingGifOptimizationError extends Error {
  readonly code: ThinkingGifOptimizationErrorCode;

  constructor(code: ThinkingGifOptimizationErrorCode, message: string) {
    super(message);
    this.name = "ThinkingGifOptimizationError";
    this.code = code;
  }
}

export interface DecodedGifFrame {
  readonly width: number;
  readonly height: number;
  /** Composited full-frame RGBA pixels (`width * height * 4`). */
  readonly rgba: Uint8ClampedArray;
  /** Frame delay in milliseconds (normalized to >= 20ms; 0/1cs treated as 100ms). */
  readonly delayMs: number;
}

export interface DecodedGif {
  readonly version: "GIF87a" | "GIF89a";
  readonly width: number;
  readonly height: number;
  readonly frames: DecodedGifFrame[];
}

export interface ThinkingGifOptimizeOptions {
  readonly maxUploadBytes?: number;
  readonly maxSquarePx?: number;
  readonly maxWidePx?: number;
  readonly maxFrames?: number;
  readonly targetBudgetBytes?: number;
  /** Disable transparent margin trimming when false (defaults to true). */
  readonly smartTrim?: boolean;
}

export interface ThinkingGifOptimizationResult {
  readonly gifBytes: Uint8Array;
  readonly staticPngBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly originalBytes: number;
  readonly optimizedBytes: number;
  readonly frameCount: number;
  readonly originalFrameCount: number;
  readonly pixelCrisp: boolean;
  readonly durationMs: number;
  readonly colorsUsed: number;
  readonly trimmed: boolean;
}

export interface EncodedGifFrameInput {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly delayMs: number;
}

interface IndexedQuantizedFrames {
  readonly palette: Uint8Array; // length = paletteCount * 3
  readonly paletteCount: number;
  readonly transparentIndex: number; // 0 when transparent pixels exist, -1 otherwise
  readonly frames: ReadonlyArray<{
    readonly indices: Uint8Array;
    readonly delayMs: number;
  }>;
}

function toUint8Array(input: Uint8Array | ArrayBuffer): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1).replace(/\.0$/, "")} KB`;
  }
  return `${bytes} B`;
}

/**
 * Formats a concise Chinese optimization badge summary for UI display,
 * e.g. `480×480 (1.82 MB) → 96×96 (64 KB，节省 96%) · 24 帧`.
 */
export function formatThinkingGifStatsSummary(stats: {
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly width: number;
  readonly height: number;
  readonly originalBytes: number;
  readonly optimizedBytes: number;
  readonly frameCount: number;
}): string {
  const savedPct =
    stats.originalBytes > 0 && stats.optimizedBytes < stats.originalBytes
      ? Math.round(((stats.originalBytes - stats.optimizedBytes) / stats.originalBytes) * 100)
      : 0;
  const savedPart = savedPct > 0 ? `，节省 ${savedPct}%` : "";
  const framesPart = stats.frameCount > 0 ? ` · ${stats.frameCount} 帧` : "";
  return `${stats.originalWidth}×${stats.originalHeight} (${formatByteSize(stats.originalBytes)}) → ${stats.width}×${stats.height} (${formatByteSize(stats.optimizedBytes)}${savedPart})${framesPart}`;
}

/**
 * Encodes raw bytes to standard base64 in both browser and Node.js runtimes.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const globalBuf = (
    globalThis as { Buffer?: { from: (arr: Uint8Array) => { toString: (enc: string) => string } } }
  ).Buffer;
  if (globalBuf && typeof globalBuf.from === "function") {
    return globalBuf.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Decodes standard base64 (with optional `data:...;base64,` prefix) into a `Uint8Array`.
 */
export function base64ToBytes(rawBase64: string): Uint8Array {
  const commaIdx = rawBase64.indexOf(",");
  const clean = (commaIdx >= 0 ? rawBase64.slice(commaIdx + 1) : rawBase64).trim();
  const globalBuf = (globalThis as { Buffer?: { from: (str: string, enc: string) => Uint8Array } })
    .Buffer;
  if (globalBuf && typeof globalBuf.from === "function") {
    const buf = globalBuf.from(clean, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Validates raw GIF header (`GIF87a` / `GIF89a`), file size ceiling, and logical dimensions.
 */
export function validateGifInput(
  rawInput: Uint8Array | ArrayBuffer,
  maxUploadBytes: number = THINKING_GIF_MAX_UPLOAD_BYTES,
): { readonly version: "GIF87a" | "GIF89a"; readonly width: number; readonly height: number } {
  const bytes = toUint8Array(rawInput);
  if (bytes.length < 14) {
    throw new ThinkingGifOptimizationError(
      "EMPTY_INPUT",
      "文件为空或长度不足，请选择有效的 GIF 动图文件。",
    );
  }
  if (bytes.length > maxUploadBytes) {
    throw new ThinkingGifOptimizationError(
      "FILE_TOO_LARGE",
      `动图文件过大（${formatByteSize(bytes.length)}），最大支持 ${formatByteSize(maxUploadBytes)} 的 GIF 文件。`,
    );
  }
  const header = String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
    bytes[4] ?? 0,
    bytes[5] ?? 0,
  );
  if (header !== "GIF87a" && header !== "GIF89a") {
    throw new ThinkingGifOptimizationError(
      "INVALID_GIF_HEADER",
      "仅支持标准 GIF 动图文件（GIF87a / GIF89a）。",
    );
  }
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_DECODED_DIMENSION ||
    height > MAX_DECODED_DIMENSION ||
    width * height > MAX_SINGLE_FRAME_PIXELS
  ) {
    throw new ThinkingGifOptimizationError(
      "INVALID_GIF_DIMENSIONS",
      `GIF 尺寸异常（${width}×${height}），无法解析。`,
    );
  }
  return { version: header, width, height };
}

function decodeGifLzw(
  minCodeSize: number,
  subBlockData: Uint8Array,
  expectedPixels: number,
): Uint8Array {
  const output = new Uint8Array(expectedPixels);
  if (minCodeSize < 2 || minCodeSize > 8 || expectedPixels <= 0) {
    return output;
  }

  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const prefix = new Int16Array(4096);
  const suffix = new Uint8Array(4096);
  const pixelStack = new Uint8Array(4097);

  for (let i = 0; i < clearCode; i++) {
    prefix[i] = -1;
    suffix[i] = i;
  }

  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let nextCode = eoiCode + 1;
  let oldCode = -1;
  let firstChar = 0;

  let bitBuf = 0;
  let bitCount = 0;
  let bytePos = 0;
  let outPos = 0;

  const readCode = (): number => {
    while (bitCount < codeSize && bytePos < subBlockData.length) {
      bitBuf |= (subBlockData[bytePos++] ?? 0) << bitCount;
      bitCount += 8;
    }
    if (bitCount < codeSize) {
      return -1;
    }
    const code = bitBuf & codeMask;
    bitBuf >>>= codeSize;
    bitCount -= codeSize;
    return code;
  };

  while (outPos < expectedPixels) {
    const code = readCode();
    if (code < 0 || code === eoiCode) {
      break;
    }
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      nextCode = eoiCode + 1;
      oldCode = -1;
      continue;
    }
    if (oldCode === -1) {
      if (code >= clearCode) {
        break;
      }
      output[outPos++] = suffix[code] ?? 0;
      oldCode = code;
      firstChar = code;
      continue;
    }

    let inCode = code;
    let stackTop = 0;
    let cur = code;

    if (cur === nextCode) {
      pixelStack[stackTop++] = firstChar;
      cur = oldCode;
    } else if (cur > nextCode) {
      break;
    }

    while (cur >= clearCode && stackTop < 4096) {
      pixelStack[stackTop++] = suffix[cur] ?? 0;
      cur = prefix[cur] ?? -1;
      if (cur < 0) break;
    }
    if (cur < 0 || cur >= clearCode) {
      break;
    }

    firstChar = suffix[cur] ?? 0;
    pixelStack[stackTop++] = firstChar;

    while (stackTop > 0 && outPos < expectedPixels) {
      output[outPos++] = pixelStack[--stackTop] ?? 0;
    }

    if (nextCode < 4096) {
      prefix[nextCode] = oldCode;
      suffix[nextCode] = firstChar;
      nextCode += 1;
      if (nextCode === 1 << codeSize && codeSize < 12) {
        codeSize += 1;
        codeMask = (1 << codeSize) - 1;
      }
    }

    oldCode = inCode;
  }

  return output;
}

function deinterlaceIndices(indices: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const starts = [0, 4, 2, 1];
  const steps = [8, 8, 4, 2];
  let srcRow = 0;
  for (let pass = 0; pass < 4; pass++) {
    const start = starts[pass] ?? 0;
    const step = steps[pass] ?? 1;
    for (let dstRow = start; dstRow < height; dstRow += step) {
      if (srcRow >= height) break;
      const srcOff = srcRow * width;
      const dstOff = dstRow * width;
      out.set(indices.subarray(srcOff, srcOff + width), dstOff);
      srcRow += 1;
    }
  }
  return out;
}

function readSubBlocks(
  bytes: Uint8Array,
  startPos: number,
): { readonly data: Uint8Array; readonly nextPos: number } {
  let pos = startPos;
  let totalLen = 0;
  const ranges: Array<{ start: number; end: number }> = [];

  while (pos < bytes.length) {
    const blockLen = bytes[pos++] ?? 0;
    if (blockLen === 0) break;
    const end = Math.min(bytes.length, pos + blockLen);
    ranges.push({ start: pos, end });
    totalLen += end - pos;
    pos = end;
  }

  const out = new Uint8Array(totalLen);
  let writePos = 0;
  for (const r of ranges) {
    out.set(bytes.subarray(r.start, r.end), writePos);
    writePos += r.end - r.start;
  }
  return { data: out, nextPos: pos };
}

function skipSubBlocks(bytes: Uint8Array, startPos: number): number {
  let pos = startPos;
  while (pos < bytes.length) {
    const blockLen = bytes[pos++] ?? 0;
    if (blockLen === 0) break;
    pos = Math.min(bytes.length, pos + blockLen);
  }
  return pos;
}

/**
 * Full GIF87a/GIF89a frame decoder & compositor.
 * Correctly handles local frame coordinates, global/local palettes, interlacing,
 * transparency index, and all 4 GIF Disposal Methods (0/1 keep, 2 restore background, 3 restore previous).
 */
export function decodeGifFrames(
  rawInput: Uint8Array | ArrayBuffer,
  options?: {
    readonly maxUploadBytes?: number;
    readonly maxWorkingDimension?: number;
  },
): DecodedGif {
  const bytes = toUint8Array(rawInput);
  const {
    version,
    width: logicalWidth,
    height: logicalHeight,
  } = validateGifInput(bytes, options?.maxUploadBytes ?? THINKING_GIF_MAX_UPLOAD_BYTES);

  const lsdPacked = bytes[10] ?? 0;
  const hasGct = (lsdPacked & 0x80) !== 0;
  const gctCount = hasGct ? 1 << ((lsdPacked & 0x07) + 1) : 0;

  let pos = 13;
  let globalPalette: Uint8Array | null = null;
  if (hasGct) {
    const gctBytes = gctCount * 3;
    if (pos + gctBytes > bytes.length) {
      throw new ThinkingGifOptimizationError("CORRUPT_GIF", "GIF 全局调色板数据不完整。");
    }
    globalPalette = bytes.subarray(pos, pos + gctBytes);
    pos += gctBytes;
  }

  const maxWorkDim = options?.maxWorkingDimension ?? 0;
  let storedWidth = logicalWidth;
  let storedHeight = logicalHeight;
  if (maxWorkDim > 0 && (logicalWidth > maxWorkDim || logicalHeight > maxWorkDim)) {
    const scale = Math.min(maxWorkDim / logicalWidth, maxWorkDim / logicalHeight);
    storedWidth = Math.max(1, Math.round(logicalWidth * scale));
    storedHeight = Math.max(1, Math.round(logicalHeight * scale));
  }
  const needsPreDownscale = storedWidth !== logicalWidth || storedHeight !== logicalHeight;

  const fallbackPalette = new Uint8Array([0, 0, 0, 255, 255, 255]);
  const canvas = new Uint8ClampedArray(logicalWidth * logicalHeight * 4);
  const frames: DecodedGifFrame[] = [];
  let totalDecodedBytes = 0;

  let disposal = 0;
  let transparentIndex = -1;
  let delayMs = 100;

  while (pos < bytes.length && frames.length < MAX_DECODED_FRAMES) {
    const sentinel = bytes[pos++];
    if (sentinel === 0x3b) {
      break;
    }
    if (sentinel === 0x21) {
      if (pos >= bytes.length) break;
      const label = bytes[pos++];
      if (label === 0xf9 && pos + 5 <= bytes.length) {
        const blockSize = bytes[pos++] ?? 0;
        if (blockSize === 4 && pos + 4 <= bytes.length) {
          const gcePacked = bytes[pos] ?? 0;
          disposal = (gcePacked >> 2) & 0x07;
          const hasTransparent = (gcePacked & 0x01) !== 0;
          const delayCs = readU16LE(bytes, pos + 1);
          delayMs = delayCs < 2 ? 100 : delayCs * 10;
          transparentIndex = hasTransparent ? (bytes[pos + 3] ?? -1) : -1;
          pos += 4;
          // Consume terminator / any trailing sub-blocks
          pos = skipSubBlocks(bytes, pos);
        } else {
          pos = skipSubBlocks(bytes, pos + blockSize);
        }
      } else {
        pos = skipSubBlocks(bytes, pos);
      }
      continue;
    }

    if (sentinel === 0x2c) {
      if (pos + 9 > bytes.length) {
        break;
      }
      const left = readU16LE(bytes, pos);
      const top = readU16LE(bytes, pos + 2);
      const frameW = readU16LE(bytes, pos + 4);
      const frameH = readU16LE(bytes, pos + 6);
      const imgPacked = bytes[pos + 8] ?? 0;
      pos += 9;

      if (
        frameW <= 0 ||
        frameH <= 0 ||
        frameW > MAX_DECODED_DIMENSION ||
        frameH > MAX_DECODED_DIMENSION ||
        frameW * frameH > MAX_SINGLE_FRAME_PIXELS
      ) {
        throw new ThinkingGifOptimizationError(
          "INVALID_GIF_DIMENSIONS",
          `GIF 局部帧尺寸异常（${frameW}×${frameH}），无法解析。`,
        );
      }

      const hasLct = (imgPacked & 0x80) !== 0;
      const interlaced = (imgPacked & 0x40) !== 0;
      const lctCount = hasLct ? 1 << ((imgPacked & 0x07) + 1) : 0;

      let palette = globalPalette ?? fallbackPalette;
      if (hasLct) {
        const lctBytes = lctCount * 3;
        if (pos + lctBytes > bytes.length) {
          throw new ThinkingGifOptimizationError("CORRUPT_GIF", "GIF 局部调色板数据不完整。");
        }
        palette = bytes.subarray(pos, pos + lctBytes);
        pos += lctBytes;
      }

      if (pos >= bytes.length) break;
      const lzwMinCodeSize = bytes[pos++] ?? 2;
      const { data: compressed, nextPos } = readSubBlocks(bytes, pos);
      pos = nextPos;

      const pixelCount = frameW * frameH;
      let indices = decodeGifLzw(lzwMinCodeSize, compressed, pixelCount);
      if (interlaced && frameW > 0 && frameH > 0) {
        indices = deinterlaceIndices(indices, frameW, frameH);
      }

      // Snapshot previous canvas for disposal method 3 (Restore to Previous)
      const prevCanvas = disposal === 3 ? new Uint8ClampedArray(canvas) : null;

      // Paint current frame onto persistent logical canvas
      const paletteEntries = Math.floor(palette.length / 3);
      for (let y = 0; y < frameH; y++) {
        const gy = top + y;
        if (gy < 0 || gy >= logicalHeight) continue;
        const srcRow = y * frameW;
        const dstRow = gy * logicalWidth;
        for (let x = 0; x < frameW; x++) {
          const gx = left + x;
          if (gx < 0 || gx >= logicalWidth) continue;
          const colorIdx = indices[srcRow + x] ?? 0;
          if (colorIdx === transparentIndex) continue;
          const safeIdx = colorIdx < paletteEntries ? colorIdx : 0;
          const palOff = safeIdx * 3;
          const dstOff = (dstRow + gx) * 4;
          canvas[dstOff] = palette[palOff] ?? 0;
          canvas[dstOff + 1] = palette[palOff + 1] ?? 0;
          canvas[dstOff + 2] = palette[palOff + 2] ?? 0;
          canvas[dstOff + 3] = 255;
        }
      }

      const frameRgba = needsPreDownscale
        ? resampleRgbaPremultiplied(canvas, logicalWidth, logicalHeight, storedWidth, storedHeight)
        : new Uint8ClampedArray(canvas);
      totalDecodedBytes += frameRgba.byteLength;
      if (totalDecodedBytes > MAX_TOTAL_DECODED_BYTES) {
        throw new ThinkingGifOptimizationError(
          "FILE_TOO_LARGE",
          "GIF 解码帧像素总量超出安全上限，请裁剪分辨率或缩短时长后再导入。",
        );
      }

      frames.push({
        width: storedWidth,
        height: storedHeight,
        rgba: frameRgba,
        delayMs,
      });

      // Apply disposal method after capturing composited frame
      if (disposal === 2) {
        for (let y = 0; y < frameH; y++) {
          const gy = top + y;
          if (gy < 0 || gy >= logicalHeight) continue;
          const dstRow = gy * logicalWidth;
          for (let x = 0; x < frameW; x++) {
            const gx = left + x;
            if (gx < 0 || gx >= logicalWidth) continue;
            const dstOff = (dstRow + gx) * 4;
            canvas[dstOff] = 0;
            canvas[dstOff + 1] = 0;
            canvas[dstOff + 2] = 0;
            canvas[dstOff + 3] = 0;
          }
        }
      } else if (disposal === 3 && prevCanvas) {
        canvas.set(prevCanvas);
      }

      // Reset GCE state for next frame
      disposal = 0;
      transparentIndex = -1;
      delayMs = 100;
      continue;
    }

    // Ignore unexpected zero padding bytes cleanly
    if (sentinel === 0x00) {
      continue;
    }
    break;
  }

  if (frames.length === 0) {
    throw new ThinkingGifOptimizationError("NO_FRAMES", "未在 GIF 文件中解析到有效图像帧。");
  }

  return {
    version,
    width: storedWidth,
    height: storedHeight,
    frames,
  };
}

/**
 * Computes the union bounding box of all non-transparent pixels across every frame,
 * keeping a 2px breathing margin so characters feel full inside the thinking indicator slot.
 */
function smartTrimFrames(
  frames: readonly DecodedGifFrame[],
  width: number,
  height: number,
): {
  readonly frames: DecodedGifFrame[];
  readonly width: number;
  readonly height: number;
  readonly trimmed: boolean;
} {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (const frame of frames) {
    const rgba = frame.rgba;
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const a = rgba[(rowOff + x) * 4 + 3] ?? 0;
        if (a > SMART_TRIM_ALPHA_THRESHOLD) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { frames: [...frames], width, height, trimmed: false };
  }

  const cropLeft = Math.max(0, minX - SMART_TRIM_PADDING_PX);
  const cropTop = Math.max(0, minY - SMART_TRIM_PADDING_PX);
  const cropRight = Math.min(width - 1, maxX + SMART_TRIM_PADDING_PX);
  const cropBottom = Math.min(height - 1, maxY + SMART_TRIM_PADDING_PX);
  const cropW = cropRight - cropLeft + 1;
  const cropH = cropBottom - cropTop + 1;

  if (cropW >= width && cropH >= height) {
    return { frames: [...frames], width, height, trimmed: false };
  }

  const croppedFrames: DecodedGifFrame[] = frames.map((frame) => {
    const out = new Uint8ClampedArray(cropW * cropH * 4);
    for (let y = 0; y < cropH; y++) {
      const srcStart = ((cropTop + y) * width + cropLeft) * 4;
      const dstStart = y * cropW * 4;
      out.set(frame.rgba.subarray(srcStart, srcStart + cropW * 4), dstStart);
    }
    return {
      width: cropW,
      height: cropH,
      rgba: out,
      delayMs: frame.delayMs,
    };
  });

  return { frames: croppedFrames, width: cropW, height: cropH, trimmed: true };
}

/**
 * Computes optimal target dimensions preserving aspect ratio without upscaling small sprites.
 */
export function computeOptimalThinkingGifDimensions(
  srcWidth: number,
  srcHeight: number,
  maxSquarePx: number = THINKING_GIF_DEFAULT_MAX_SQUARE,
  maxWidePx: number = THINKING_GIF_DEFAULT_MAX_WIDE,
): { readonly width: number; readonly height: number; readonly pixelCrisp: boolean } {
  const smallPixelArt =
    srcWidth <= THINKING_GIF_PIXEL_CRISP_THRESHOLD &&
    srcHeight <= THINKING_GIF_PIXEL_CRISP_THRESHOLD;

  if (smallPixelArt) {
    return { width: srcWidth, height: srcHeight, pixelCrisp: true };
  }

  const isWide = srcWidth > srcHeight;
  const maxW = isWide ? Math.max(maxSquarePx, maxWidePx) : maxSquarePx;
  const maxH = maxSquarePx;

  if (srcWidth <= maxW && srcHeight <= maxH) {
    return { width: srcWidth, height: srcHeight, pixelCrisp: false };
  }

  const scale = Math.min(maxW / srcWidth, maxH / srcHeight);
  return {
    width: Math.max(1, Math.round(srcWidth * scale)),
    height: Math.max(1, Math.round(srcHeight * scale)),
    pixelCrisp: false,
  };
}

/**
 * High-quality premultiplied-alpha area-average (box) resampler.
 * Eliminates dark/white fringe halos along transparent sprite borders during downscaling.
 */
function resampleRgbaPremultiplied(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) {
    return new Uint8ClampedArray(src);
  }
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcH - 1, Math.ceil(sy1) - 1);

    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcW - 1, Math.ceil(sx1) - 1);

      let totalArea = 0;
      let sumA = 0;
      let sumPrR = 0;
      let sumPrG = 0;
      let sumPrB = 0;

      for (let iy = iy0; iy <= iy1; iy++) {
        const wy = Math.min(sy1, iy + 1) - Math.max(sy0, iy);
        if (wy <= 0) continue;
        const rowOff = iy * srcW;

        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = Math.min(sx1, ix + 1) - Math.max(sx0, ix);
          if (wx <= 0) continue;
          const w = wx * wy;
          totalArea += w;

          const p = (rowOff + ix) * 4;
          const a = (src[p + 3] ?? 0) / 255;
          if (a > 0) {
            const wa = w * a;
            sumA += wa;
            sumPrR += (src[p] ?? 0) * wa;
            sumPrG += (src[p + 1] ?? 0) * wa;
            sumPrB += (src[p + 2] ?? 0) * wa;
          }
        }
      }

      const outOff = (dy * dstW + dx) * 4;
      if (totalArea > 0 && sumA > 1e-6) {
        const avgAlpha = sumA / totalArea;
        dst[outOff] = Math.min(255, Math.max(0, Math.round(sumPrR / sumA)));
        dst[outOff + 1] = Math.min(255, Math.max(0, Math.round(sumPrG / sumA)));
        dst[outOff + 2] = Math.min(255, Math.max(0, Math.round(sumPrB / sumA)));
        dst[outOff + 3] = Math.min(255, Math.max(0, Math.round(avgAlpha * 255)));
      }
    }
  }

  return dst;
}

function areFramesNearlyIdentical(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  pixelCount: number,
): boolean {
  const maxDiffPixels = Math.floor(pixelCount * 0.0015);
  let diffPixels = 0;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const aOpaque = (a[off + 3] ?? 0) >= 128;
    const bOpaque = (b[off + 3] ?? 0) >= 128;
    if (aOpaque !== bOpaque) {
      diffPixels += 1;
      if (diffPixels > maxDiffPixels) return false;
      continue;
    }
    if (!aOpaque) continue;
    const dr = Math.abs((a[off] ?? 0) - (b[off] ?? 0));
    const dg = Math.abs((a[off + 1] ?? 0) - (b[off + 1] ?? 0));
    const db = Math.abs((a[off + 2] ?? 0) - (b[off + 2] ?? 0));
    if (dr + dg + db > 12) {
      diffPixels += 1;
      if (diffPixels > maxDiffPixels) return false;
    }
  }
  return true;
}

function deduplicateAdjacentFrames(frames: readonly DecodedGifFrame[]): DecodedGifFrame[] {
  if (frames.length <= 1) return [...frames];
  const first = frames[0]!;
  const pixelCount = first.width * first.height;
  const out: Array<{ width: number; height: number; rgba: Uint8ClampedArray; delayMs: number }> = [
    { width: first.width, height: first.height, rgba: first.rgba, delayMs: first.delayMs },
  ];

  for (let i = 1; i < frames.length; i++) {
    const cur = frames[i]!;
    const prev = out[out.length - 1]!;
    if (areFramesNearlyIdentical(prev.rgba, cur.rgba, pixelCount)) {
      prev.delayMs += cur.delayMs;
    } else {
      out.push({ width: cur.width, height: cur.height, rgba: cur.rgba, delayMs: cur.delayMs });
    }
  }
  return out;
}

/**
 * Merges near-identical adjacent frames and throttles overly dense high-FPS streams (~16-18 FPS)
 * while preserving total animation duration.
 */
function optimizeFrameTimeline(
  frames: readonly DecodedGifFrame[],
  maxFrames: number,
): DecodedGifFrame[] {
  let working = deduplicateAdjacentFrames(frames);
  if (working.length <= 1) return working;

  const totalDurationMs = working.reduce((sum, f) => sum + f.delayMs, 0);
  const avgDelayMs = totalDurationMs / working.length;
  const needsFpsThrottle = avgDelayMs < 50 && working.length > 8;
  const needsFrameCap = working.length > maxFrames;

  if (needsFpsThrottle || needsFrameCap) {
    let targetIntervalMs = needsFpsThrottle ? 60 : 0;
    if (needsFrameCap) {
      targetIntervalMs = Math.max(targetIntervalMs, totalDurationMs / maxFrames);
    }

    const throttled: Array<{
      width: number;
      height: number;
      rgba: Uint8ClampedArray;
      delayMs: number;
    }> = [];
    let i = 0;
    while (i < working.length) {
      const head = working[i]!;
      let accDelay = head.delayMs;
      let j = i + 1;
      while (j < working.length && accDelay < targetIntervalMs) {
        accDelay += working[j]!.delayMs;
        j += 1;
      }
      throttled.push({
        width: head.width,
        height: head.height,
        rgba: head.rgba,
        delayMs: accDelay,
      });
      i = j;
    }
    working = deduplicateAdjacentFrames(throttled);

    // Hard safety cap if deduplication + interval rounding still exceeded maxFrames
    while (working.length > maxFrames) {
      const next: DecodedGifFrame[] = [];
      for (let k = 0; k < working.length; k += 2) {
        const a = working[k]!;
        const b = working[k + 1];
        next.push({
          width: a.width,
          height: a.height,
          rgba: a.rgba,
          delayMs: a.delayMs + (b ? b.delayMs : 0),
        });
      }
      working = next;
    }
  }

  return working;
}

interface ColorBucket {
  r5: number;
  g5: number;
  b5: number;
  count: number;
  sumR: number;
  sumG: number;
  sumB: number;
}

interface ColorBox {
  buckets: ColorBucket[];
  totalCount: number;
  minR: number;
  maxR: number;
  minG: number;
  maxG: number;
  minB: number;
  maxB: number;
}

function buildColorBox(buckets: ColorBucket[]): ColorBox {
  let minR = 31;
  let maxR = 0;
  let minG = 31;
  let maxG = 0;
  let minB = 31;
  let maxB = 0;
  let totalCount = 0;
  for (const b of buckets) {
    if (b.r5 < minR) minR = b.r5;
    if (b.r5 > maxR) maxR = b.r5;
    if (b.g5 < minG) minG = b.g5;
    if (b.g5 > maxG) maxG = b.g5;
    if (b.b5 < minB) minB = b.b5;
    if (b.b5 > maxB) maxB = b.b5;
    totalCount += b.count;
  }
  return { buckets, totalCount, minR, maxR, minG, maxG, minB, maxB };
}

function boxPriority(box: ColorBox): number {
  if (box.buckets.length <= 1) return 0;
  const rSpan = box.maxR - box.minR;
  const gSpan = box.maxG - box.minG;
  const bSpan = box.maxB - box.minB;
  const span = Math.max(rSpan * 2, gSpan * 4, bSpan * 3);
  return span * Math.sqrt(box.totalCount);
}

/**
 * Transparent-protected median-cut palette quantizer across all frames.
 * Uses lossless exact colors whenever unique opaque colors fit within budget.
 */
function quantizeFramesMedianCut(
  frames: readonly EncodedGifFrameInput[],
  maxColors: number,
): IndexedQuantizedFrames {
  const safeMaxColors = Math.max(2, Math.min(256, maxColors));
  let hasTransparency = false;

  // Check exact unique opaque colors (fast lossless path for pixel art / crisp UI sprites)
  const exactColorSet = new Set<number>();
  let exactOverflow = false;

  const counts = new Uint32Array(32768);
  const sumR = new Float64Array(32768);
  const sumG = new Float64Array(32768);
  const sumB = new Float64Array(32768);

  for (const frame of frames) {
    const rgba = frame.rgba;
    for (let i = 0; i < rgba.length; i += 4) {
      const a = rgba[i + 3] ?? 0;
      if (a < 128) {
        hasTransparency = true;
        continue;
      }
      const r = rgba[i] ?? 0;
      const g = rgba[i + 1] ?? 0;
      const b = rgba[i + 2] ?? 0;
      if (!exactOverflow) {
        exactColorSet.add((r << 16) | (g << 8) | b);
        if (exactColorSet.size > safeMaxColors) {
          exactOverflow = true;
        }
      }
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[key] = (counts[key] ?? 0) + 1;
      sumR[key] = (sumR[key] ?? 0) + r;
      sumG[key] = (sumG[key] ?? 0) + g;
      sumB[key] = (sumB[key] ?? 0) + b;
    }
  }

  const transparentIndex = hasTransparency ? 0 : -1;
  const maxOpaqueColors = hasTransparency ? safeMaxColors - 1 : safeMaxColors;
  const opaqueRgb: Array<readonly [number, number, number]> = [];

  if (!exactOverflow && exactColorSet.size <= maxOpaqueColors) {
    for (const packed of exactColorSet) {
      opaqueRgb.push([(packed >>> 16) & 0xff, (packed >>> 8) & 0xff, packed & 0xff]);
    }
  } else {
    const buckets: ColorBucket[] = [];
    for (let key = 0; key < 32768; key++) {
      const count = counts[key] ?? 0;
      if (count === 0) continue;
      buckets.push({
        r5: (key >>> 10) & 31,
        g5: (key >>> 5) & 31,
        b5: key & 31,
        count,
        sumR: sumR[key] ?? 0,
        sumG: sumG[key] ?? 0,
        sumB: sumB[key] ?? 0,
      });
    }

    if (buckets.length <= maxOpaqueColors) {
      for (const bucket of buckets) {
        opaqueRgb.push([
          Math.round(bucket.sumR / bucket.count),
          Math.round(bucket.sumG / bucket.count),
          Math.round(bucket.sumB / bucket.count),
        ]);
      }
    } else {
      const boxes: ColorBox[] = [buildColorBox(buckets)];
      while (boxes.length < maxOpaqueColors) {
        let bestIdx = -1;
        let bestScore = 0;
        for (let i = 0; i < boxes.length; i++) {
          const score = boxPriority(boxes[i]!);
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) break;
        const box = boxes[bestIdx]!;
        const rSpan = (box.maxR - box.minR) * 2;
        const gSpan = (box.maxG - box.minG) * 4;
        const bSpan = (box.maxB - box.minB) * 3;
        if (gSpan >= rSpan && gSpan >= bSpan) {
          box.buckets.sort((a, b) => a.g5 - b.g5);
        } else if (rSpan >= bSpan) {
          box.buckets.sort((a, b) => a.r5 - b.r5);
        } else {
          box.buckets.sort((a, b) => a.b5 - b.b5);
        }

        const halfCount = box.totalCount / 2;
        let acc = 0;
        let splitIdx = 1;
        for (let i = 0; i < box.buckets.length - 1; i++) {
          acc += box.buckets[i]!.count;
          if (acc >= halfCount) {
            splitIdx = Math.max(1, i + 1);
            break;
          }
        }

        const left = buildColorBox(box.buckets.slice(0, splitIdx));
        const right = buildColorBox(box.buckets.slice(splitIdx));
        boxes.splice(bestIdx, 1, left, right);
      }

      for (const box of boxes) {
        let tr = 0;
        let tg = 0;
        let tb = 0;
        let tc = 0;
        for (const bucket of box.buckets) {
          tr += bucket.sumR;
          tg += bucket.sumG;
          tb += bucket.sumB;
          tc += bucket.count;
        }
        if (tc > 0) {
          opaqueRgb.push([Math.round(tr / tc), Math.round(tg / tc), Math.round(tb / tc)]);
        }
      }
    }
  }

  if (opaqueRgb.length === 0) {
    opaqueRgb.push([0, 0, 0]);
  }

  const paletteCount = (hasTransparency ? 1 : 0) + opaqueRgb.length;
  const palette = new Uint8Array(paletteCount * 3);
  const startIdx = hasTransparency ? 1 : 0;
  for (let i = 0; i < opaqueRgb.length; i++) {
    const rgb = opaqueRgb[i]!;
    const off = (startIdx + i) * 3;
    palette[off] = rgb[0];
    palette[off + 1] = rgb[1];
    palette[off + 2] = rgb[2];
  }

  // Exact lookup for lossless palettes, plus 5-bit perceptual nearest-neighbor cache for quantized palettes
  const exactMap =
    !exactOverflow && exactColorSet.size <= maxOpaqueColors ? new Map<number, number>() : null;
  if (exactMap) {
    for (let i = 0; i < opaqueRgb.length; i++) {
      const rgb = opaqueRgb[i]!;
      exactMap.set((rgb[0] << 16) | (rgb[1] << 8) | rgb[2], startIdx + i);
    }
  }

  const cache5 = new Int16Array(32768).fill(-1);
  const findNearestIndex = (r: number, g: number, b: number): number => {
    if (exactMap) {
      const hit = exactMap.get((r << 16) | (g << 8) | b);
      if (hit !== undefined) return hit;
    }
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const cached = cache5[key] ?? -1;
    if (cached >= 0) return cached;

    let bestIdx = startIdx;
    let bestDist = Infinity;
    for (let i = startIdx; i < paletteCount; i++) {
      const off = i * 3;
      const dr = r - (palette[off] ?? 0);
      const dg = g - (palette[off + 1] ?? 0);
      const db = b - (palette[off + 2] ?? 0);
      const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
        if (dist === 0) break;
      }
    }
    cache5[key] = bestIdx;
    return bestIdx;
  };

  const indexedFrames = frames.map((frame) => {
    const pixelCount = frame.width * frame.height;
    const indices = new Uint8Array(pixelCount);
    const rgba = frame.rgba;
    for (let i = 0; i < pixelCount; i++) {
      const off = i * 4;
      if ((rgba[off + 3] ?? 0) < 128) {
        indices[i] = transparentIndex >= 0 ? transparentIndex : 0;
      } else {
        indices[i] = findNearestIndex(rgba[off] ?? 0, rgba[off + 1] ?? 0, rgba[off + 2] ?? 0);
      }
    }
    return { indices, delayMs: frame.delayMs };
  });

  return {
    palette,
    paletteCount,
    transparentIndex,
    frames: indexedFrames,
  };
}

class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity = 8192) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < needed) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  writeByte(b: number): void {
    this.ensure(1);
    this.buf[this.len++] = b & 0xff;
  }

  writeU16LE(v: number): void {
    this.ensure(2);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
  }

  writeU32BE(v: number): void {
    this.ensure(4);
    this.buf[this.len++] = (v >>> 24) & 0xff;
    this.buf[this.len++] = (v >>> 16) & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
    this.buf[this.len++] = v & 0xff;
  }

  writeBytes(arr: Uint8Array): void {
    this.ensure(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
  }

  writeAscii(str: string): void {
    this.ensure(str.length);
    for (let i = 0; i < str.length; i++) {
      this.buf[this.len++] = str.charCodeAt(i) & 0xff;
    }
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/**
 * Standard GIF variable-width LSB-first LZW encoder writing directly to sub-blocks.
 */
function writeGifLzwSubBlocks(writer: ByteWriter, indices: Uint8Array, minCodeSize: number): void {
  writer.writeByte(minCodeSize);

  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  // Open-addressing hash table for (prefix << 8 | suffix) -> code (size 8192 prime-ish power of 2)
  const TABLE_SIZE = 8192;
  const TABLE_MASK = TABLE_SIZE - 1;
  const keys = new Int32Array(TABLE_SIZE).fill(-1);
  const vals = new Int16Array(TABLE_SIZE);

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let bitBuf = 0;
  let bitCount = 0;

  const subBlock = new Uint8Array(255);
  let subLen = 0;

  const flushSubBlock = () => {
    if (subLen > 0) {
      writer.writeByte(subLen);
      writer.writeBytes(subBlock.subarray(0, subLen));
      subLen = 0;
    }
  };

  const emitCode = (code: number) => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      subBlock[subLen++] = bitBuf & 0xff;
      bitBuf >>>= 8;
      bitCount -= 8;
      if (subLen === 255) {
        flushSubBlock();
      }
    }
  };

  const resetTable = () => {
    keys.fill(-1);
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  };

  emitCode(clearCode);
  if (indices.length > 0) {
    let prefix = indices[0] ?? 0;

    for (let i = 1; i < indices.length; i++) {
      const k = indices[i] ?? 0;
      const key = (prefix << 8) | k;
      let slot = ((prefix << 5) ^ k ^ (prefix >>> 3)) & TABLE_MASK;
      let found = -1;

      while (true) {
        const storedKey = keys[slot] ?? -1;
        if (storedKey === -1) break;
        if (storedKey === key) {
          found = vals[slot] ?? -1;
          break;
        }
        slot = (slot + 1) & TABLE_MASK;
      }

      if (found >= 0) {
        prefix = found;
      } else {
        emitCode(prefix);
        if (nextCode < 4096) {
          keys[slot] = key;
          vals[slot] = nextCode;
          // Increase code width when nextCode exceeds current max code representable in codeSize
          if (nextCode === 1 << codeSize && codeSize < 12) {
            codeSize += 1;
          }
          nextCode += 1;
        } else {
          emitCode(clearCode);
          resetTable();
        }
        prefix = k;
      }
    }
    emitCode(prefix);
    if (nextCode === 1 << codeSize && codeSize < 12) {
      codeSize += 1;
    }
  }

  emitCode(eoiCode);
  if (bitCount > 0) {
    subBlock[subLen++] = bitBuf & 0xff;
    if (subLen === 255) {
      flushSubBlock();
    }
  }
  flushSubBlock();
  writer.writeByte(0x00); // Block terminator
}

function hasOpaqueToTransparentTransition(
  prev: Uint8Array,
  next: Uint8Array,
  transparentIndex: number,
): boolean {
  if (transparentIndex < 0) return false;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== transparentIndex && next[i] === transparentIndex) {
      return true;
    }
  }
  return false;
}

function encodeQuantizedGif89a(
  width: number,
  height: number,
  quantized: IndexedQuantizedFrames,
): Uint8Array {
  const { palette, paletteCount, transparentIndex, frames } = quantized;

  let colorTableExp = 1;
  while (1 << colorTableExp < paletteCount && colorTableExp < 8) {
    colorTableExp += 1;
  }
  const gctSize = 1 << colorTableExp;
  const minCodeSize = Math.max(2, colorTableExp);

  const writer = new ByteWriter(Math.max(4096, width * height * frames.length));
  // Header
  writer.writeAscii("GIF89a");
  // Logical Screen Descriptor
  writer.writeU16LE(width);
  writer.writeU16LE(height);
  // Packed: GCT flag (0x80) | color resolution 7 (0x70) | sort 0 | GCT size exponent - 1
  writer.writeByte(0x80 | 0x70 | (colorTableExp - 1));
  writer.writeByte(transparentIndex >= 0 ? transparentIndex : 0);
  writer.writeByte(0);

  // Global Color Table (padded to 2^colorTableExp entries)
  const gct = new Uint8Array(gctSize * 3);
  gct.set(palette.subarray(0, Math.min(palette.length, gct.length)), 0);
  writer.writeBytes(gct);

  // NETSCAPE2.0 infinite loop extension for multi-frame GIFs
  if (frames.length > 1) {
    writer.writeByte(0x21);
    writer.writeByte(0xff);
    writer.writeByte(0x0b);
    writer.writeAscii("NETSCAPE2.0");
    writer.writeByte(0x03);
    writer.writeByte(0x01);
    writer.writeU16LE(0); // 0 = loop forever
    writer.writeByte(0x00);
  }

  // Pre-compute disposal per frame: if next frame (including wrap-around to frame 0)
  // turns any opaque pixel back to transparent, clear full canvas cleanly via disposal=2.
  const frameCount = frames.length;
  const disposals = new Uint8Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    if (frameCount === 1) {
      disposals[i] = 1;
      continue;
    }
    const nextIdx = (i + 1) % frameCount;
    const needsClear = hasOpaqueToTransparentTransition(
      frames[i]!.indices,
      frames[nextIdx]!.indices,
      transparentIndex,
    );
    disposals[i] = needsClear ? 2 : 1;
  }

  for (let i = 0; i < frameCount; i++) {
    const frame = frames[i]!;
    const disposal = disposals[i] ?? 1;
    const prevCleared = i === 0 || (disposals[i - 1] ?? 1) === 2;
    const mustBeFullFrame = disposal === 2 || prevCleared;

    let left = 0;
    let top = 0;
    let subW = width;
    let subH = height;
    let subIndices = frame.indices;

    if (!mustBeFullFrame && i > 0) {
      const prevIndices = frames[i - 1]!.indices;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const idx = row + x;
          if (frame.indices[idx] !== prevIndices[idx]) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX >= minX && maxY >= minY) {
        left = minX;
        top = minY;
        subW = maxX - minX + 1;
        subH = maxY - minY + 1;
        subIndices = new Uint8Array(subW * subH);
        for (let y = 0; y < subH; y++) {
          const srcRow = (top + y) * width + left;
          const dstRow = y * subW;
          for (let x = 0; x < subW; x++) {
            const curVal = frame.indices[srcRow + x] ?? 0;
            const prevVal = prevIndices[srcRow + x] ?? 0;
            subIndices[dstRow + x] =
              transparentIndex >= 0 && curVal === prevVal ? transparentIndex : curVal;
          }
        }
      } else {
        // Identical frame edge case: emit minimal 1x1 transparent/unchanged pixel
        left = 0;
        top = 0;
        subW = 1;
        subH = 1;
        subIndices = new Uint8Array([
          transparentIndex >= 0 ? transparentIndex : (frame.indices[0] ?? 0),
        ]);
      }
    }

    // Graphic Control Extension
    const delayCs = Math.max(2, Math.min(65535, Math.round(frame.delayMs / 10)));
    const hasTransFlag = transparentIndex >= 0 ? 1 : 0;
    writer.writeByte(0x21);
    writer.writeByte(0xf9);
    writer.writeByte(0x04);
    writer.writeByte((disposal << 2) | hasTransFlag);
    writer.writeU16LE(delayCs);
    writer.writeByte(transparentIndex >= 0 ? transparentIndex : 0);
    writer.writeByte(0x00);

    // Image Descriptor
    writer.writeByte(0x2c);
    writer.writeU16LE(left);
    writer.writeU16LE(top);
    writer.writeU16LE(subW);
    writer.writeU16LE(subH);
    writer.writeByte(0x00); // No local color table, non-interlaced

    // Image LZW Data
    writeGifLzwSubBlocks(writer, subIndices, minCodeSize);
  }

  // Trailer
  writer.writeByte(0x3b);
  return writer.toUint8Array();
}

/**
 * Encodes RGBA frame buffers into a standard GIF89a binary (exported for direct testing & tooling).
 */
export function encodeGif89a(
  frames: readonly EncodedGifFrameInput[],
  options?: { readonly maxColors?: number },
): Uint8Array {
  if (frames.length === 0) {
    throw new ThinkingGifOptimizationError("NO_FRAMES", "至少需要一帧图像才能编码 GIF。");
  }
  const first = frames[0]!;
  const quantized = quantizeFramesMedianCut(frames, options?.maxColors ?? 256);
  return encodeQuantizedGif89a(first.width, first.height, quantized);
}

// IEEE 802.3 CRC-32 table for PNG chunks
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) {
    c = (CRC32_TABLE[(c ^ (typeBytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    c = (CRC32_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length; i++) {
    s1 = (s1 + (data[i] ?? 0)) % MOD;
    s2 = (s2 + s1) % MOD;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function writePngChunk(writer: ByteWriter, type: string, data: Uint8Array): void {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0) & 0xff,
    type.charCodeAt(1) & 0xff,
    type.charCodeAt(2) & 0xff,
    type.charCodeAt(3) & 0xff,
  ]);
  writer.writeU32BE(data.length);
  writer.writeBytes(typeBytes);
  writer.writeBytes(data);
  writer.writeU32BE(crc32(typeBytes, data));
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new ByteWriter(raw.length + numBlocks * 5 + 6);
  // RFC 1950 zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (check bits)
  out.writeByte(0x78);
  out.writeByte(0x01);

  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const isLast = b === numBlocks - 1;
    const len = Math.min(maxBlock, raw.length - offset);
    out.writeByte(isLast ? 0x01 : 0x00);
    out.writeU16LE(len);
    out.writeU16LE(~len & 0xffff);
    if (len > 0) {
      out.writeBytes(raw.subarray(offset, offset + len));
    }
    offset += len;
  }

  out.writeU32BE(adler32(raw));
  return out.toUint8Array();
}

/**
 * Encodes an 8-bit indexed PNG (color type 3) with optional `tRNS` transparency chunk
 * for the first frame — pure TypeScript, zero native/zlib dependencies, ~4-12 KB output.
 */
function encodeIndexedStaticPng(
  width: number,
  height: number,
  indices: Uint8Array,
  palette: Uint8Array,
  paletteCount: number,
  transparentIndex: number,
): Uint8Array {
  const rawScanlines = new Uint8Array(height * (1 + width));
  for (let y = 0; y < height; y++) {
    const dstOff = y * (1 + width);
    rawScanlines[dstOff] = 0; // PNG filter type 0 (None)
    rawScanlines.set(indices.subarray(y * width, (y + 1) * width), dstOff + 1);
  }

  const idatPayload = zlibStore(rawScanlines);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // color type: indexed-color
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const plte = palette.subarray(0, paletteCount * 3);

  const writer = new ByteWriter(idatPayload.length + plte.length + 128);
  // PNG 8-byte signature
  writer.writeBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writePngChunk(writer, "IHDR", ihdr);
  writePngChunk(writer, "PLTE", plte);
  if (transparentIndex >= 0) {
    const trns = new Uint8Array(transparentIndex + 1).fill(255);
    trns[transparentIndex] = 0;
    writePngChunk(writer, "tRNS", trns);
  }
  writePngChunk(writer, "IDAT", idatPayload);
  writePngChunk(writer, "IEND", new Uint8Array(0));
  return writer.toUint8Array();
}

/**
 * Decodes, trims, resizes, quantizes, and re-encodes a GIF87a/GIF89a thinking indicator
 * within the HiDPI size and <= 320 KB budget, plus extracts a first-frame static PNG.
 */
export function optimizeThinkingGif(
  rawInput: Uint8Array | ArrayBuffer,
  options: ThinkingGifOptimizeOptions = {},
): ThinkingGifOptimizationResult {
  const bytes = toUint8Array(rawInput);
  const maxUploadBytes = options.maxUploadBytes ?? THINKING_GIF_MAX_UPLOAD_BYTES;
  const targetBudgetBytes = options.targetBudgetBytes ?? THINKING_GIF_TARGET_BUDGET_BYTES;
  const maxSquarePx = options.maxSquarePx ?? THINKING_GIF_DEFAULT_MAX_SQUARE;
  const maxWidePx = options.maxWidePx ?? THINKING_GIF_DEFAULT_MAX_WIDE;
  const maxFrames = options.maxFrames ?? THINKING_GIF_MAX_FRAMES;

  const headerInfo = validateGifInput(bytes, maxUploadBytes);
  const decoded = decodeGifFrames(bytes, {
    maxUploadBytes,
    maxWorkingDimension: MAX_WORKING_DECODE_DIMENSION,
  });
  const originalWidth = headerInfo.width;
  const originalHeight = headerInfo.height;
  const originalFrameCount = decoded.frames.length;

  const trimmedResult =
    options.smartTrim === false
      ? { frames: decoded.frames, width: decoded.width, height: decoded.height, trimmed: false }
      : smartTrimFrames(decoded.frames, decoded.width, decoded.height);

  const initialDims = computeOptimalThinkingGifDimensions(
    trimmedResult.width,
    trimmedResult.height,
    maxSquarePx,
    maxWidePx,
  );
  const initialColors = originalFrameCount <= 20 ? 256 : 128;

  const passes: ReadonlyArray<{
    readonly maxSquare: number;
    readonly maxWide: number;
    readonly maxColors: number;
    readonly maxFrames: number;
  }> = [
    { maxSquare: maxSquarePx, maxWide: maxWidePx, maxColors: initialColors, maxFrames },
    { maxSquare: maxSquarePx, maxWide: maxWidePx, maxColors: 64, maxFrames },
    {
      maxSquare: Math.min(maxSquarePx, 72),
      maxWide: Math.min(maxWidePx, 96),
      maxColors: 64,
      maxFrames: Math.min(maxFrames, 48),
    },
    {
      maxSquare: Math.min(maxSquarePx, 64),
      maxWide: Math.min(maxWidePx, 80),
      maxColors: 32,
      maxFrames: Math.min(maxFrames, 36),
    },
  ];

  // Cache resampled + timeline-optimized frames by `(width, height, maxFrames)` to avoid repeated work
  const resizedCache = new Map<
    string,
    { readonly frames: DecodedGifFrame[]; readonly width: number; readonly height: number }
  >();

  const getPreparedFrames = (passMaxSquare: number, passMaxWide: number, passMaxFrames: number) => {
    const dims = computeOptimalThinkingGifDimensions(
      trimmedResult.width,
      trimmedResult.height,
      passMaxSquare,
      passMaxWide,
    );
    const cacheKey = `${dims.width}x${dims.height}:${passMaxFrames}`;
    const cached = resizedCache.get(cacheKey);
    if (cached) return cached;

    const resized: DecodedGifFrame[] = trimmedResult.frames.map((frame) => ({
      width: dims.width,
      height: dims.height,
      rgba: resampleRgbaPremultiplied(
        frame.rgba,
        trimmedResult.width,
        trimmedResult.height,
        dims.width,
        dims.height,
      ),
      delayMs: frame.delayMs,
    }));
    const timeline = optimizeFrameTimeline(resized, passMaxFrames);
    const entry = { frames: timeline, width: dims.width, height: dims.height };
    resizedCache.set(cacheKey, entry);
    return entry;
  };

  let best: {
    gifBytes: Uint8Array;
    quantized: IndexedQuantizedFrames;
    width: number;
    height: number;
    durationMs: number;
  } | null = null;

  for (const pass of passes) {
    const prepared = getPreparedFrames(pass.maxSquare, pass.maxWide, pass.maxFrames);
    const quantized = quantizeFramesMedianCut(prepared.frames, pass.maxColors);
    const gifBytes = encodeQuantizedGif89a(prepared.width, prepared.height, quantized);
    const durationMs = prepared.frames.reduce((sum, f) => sum + f.delayMs, 0);

    if (!best || gifBytes.length < best.gifBytes.length) {
      best = {
        gifBytes,
        quantized,
        width: prepared.width,
        height: prepared.height,
        durationMs,
      };
    }
    if (gifBytes.length <= targetBudgetBytes) {
      break;
    }
  }

  const chosen = best!;
  const firstFrameIndices = chosen.quantized.frames[0]!.indices;
  const staticPngBytes = encodeIndexedStaticPng(
    chosen.width,
    chosen.height,
    firstFrameIndices,
    chosen.quantized.palette,
    chosen.quantized.paletteCount,
    chosen.quantized.transparentIndex,
  );

  return {
    gifBytes: chosen.gifBytes,
    staticPngBytes,
    width: chosen.width,
    height: chosen.height,
    originalWidth,
    originalHeight,
    originalBytes: bytes.length,
    optimizedBytes: chosen.gifBytes.length,
    frameCount: chosen.quantized.frames.length,
    originalFrameCount,
    pixelCrisp: initialDims.pixelCrisp,
    durationMs: chosen.durationMs,
    colorsUsed: chosen.quantized.paletteCount,
    trimmed: trimmedResult.trimmed,
  };
}
