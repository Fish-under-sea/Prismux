export type TerminalErrorKind =
  | "typescript"
  | "test"
  | "rust"
  | "python"
  | "build"
  | "runtime"
  | "command";

export interface TerminalErrorSelectionPayload {
  readonly terminalId: string;
  readonly terminalLabel: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
}

export interface DetectedTerminalError extends TerminalErrorSelectionPayload {
  readonly kind: TerminalErrorKind;
  readonly summary: string;
  readonly lineCount: number;
  readonly fingerprint: string;
  readonly exitCode?: number | null;
}

export interface DetectTerminalErrorInput {
  readonly text: string;
  readonly terminalId: string;
  readonly terminalLabel: string;
  readonly exitCode?: number | null;
  readonly scanLines?: number;
  readonly maxOutputLines?: number;
  readonly maxChars?: number;
}

const DEFAULT_SCAN_LINES = 160;
const DEFAULT_MAX_OUTPUT_LINES = 72;
const DEFAULT_MAX_CHARS = 6_000;
const CONTEXT_LINES_BEFORE_FIRST_MATCH = 4;

// Strip CSI, OSC, DCS and single-character ESC sequences commonly emitted by interactive CLIs.
const ANSI_ESCAPE_PATTERN =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001bP[\s\S]*?\u001b\\|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/gu;

// Matches common shell prompt lines (PowerShell, cmd, bash/zsh/starship) to bound the latest command block.
const SHELL_PROMPT_LINE_PATTERN =
  /^(?:PS\s+[A-Za-z]:\\[^>]*>|PS\s+[^>]*>|[A-Za-z]:\\[^>]*>|[^\s@]+@[^\s:]+:[^$#%]*[$#%]\s*|\(base\)\s+.*[$#%]\s*|❯\s*)/u;

interface ErrorPatternRule {
  readonly kind: TerminalErrorKind;
  readonly pattern: RegExp;
  readonly priority: number;
}

const ERROR_PATTERN_RULES: ReadonlyArray<ErrorPatternRule> = [
  {
    kind: "typescript",
    pattern: /\berror\s+TS\d{3,5}\b|\bTS\d{4}:\s+/u,
    priority: 100,
  },
  {
    kind: "test",
    pattern:
      /^\s*(?:FAIL|FAILED)\s+\S+|\bAssertionError\b|\bERR_TEST_FAILURE\b|\bTest Files\s+\d+\s+failed\b|\bTests\s+\d+\s+failed\b|^\s*not ok\s+\d+\b|^\s*✖\s+.+\(\d+/u,
    priority: 95,
  },
  {
    kind: "rust",
    pattern: /^error(?:\[E\d{4}\])?:\s+|\bpanicked at\b|could not compile `[^`]+`/u,
    priority: 94,
  },
  {
    kind: "python",
    pattern:
      /^Traceback \(most recent call last\):|\b(?:ModuleNotFoundError|ImportError|AttributeError|KeyError|ValueError|ZeroDivisionError|IndentationError|NameError):/u,
    priority: 92,
  },
  {
    kind: "build",
    pattern:
      /\bBuild failed\b|\bERROR\s+Command failed\b|\bELIFECYCLE\b|\bERR_PNPM_[A-Z0-9_]+\b|\bnpm error\b|\bVite\b.*\berror\b|\bRollupError\b|\bTransform failed with\b/iu,
    priority: 88,
  },
  {
    kind: "runtime",
    pattern:
      /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|AggregateError|UnhandledPromiseRejection|FATAL ERROR|Segmentation fault)\b|\bError:\s+\S+/u,
    priority: 84,
  },
  {
    kind: "command",
    pattern:
      /\bCommandNotFoundException\b|\bParserError\b|\bFullyQualifiedErrorId\b|不是内部或外部命令|无法将“[^”]+”项识别为|command not found|No such file or directory|Permission denied|\bexit code\s+[1-9]\d*\b/iu,
    priority: 76,
  },
];

// False-positive guard for lines that only report 0 failures / 0 errors.
const ZERO_FAILURE_LINE_PATTERN =
  /\b0\s+(?:errors?|failed|failures?)\b|found\s+0\s+errors?|All\s+\d+\s+tests?\s+passed/iu;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function collapseCarriageReturns(line: string): string {
  if (!line.includes("\r")) return line;
  const segments = line.split("\r");
  let result = "";
  for (const segment of segments) {
    if (segment.length === 0) continue;
    result = segment;
  }
  return result;
}

/** Strips terminal ANSI escape codes and normalizes carriage-return progress rewrites. */
export function stripTerminalAnsi(text: string): string {
  if (text.length === 0) return "";
  const withoutAnsi = text.replace(ANSI_ESCAPE_PATTERN, "");
  return withoutAnsi.replace(/\r\n/g, "\n").split("\n").map(collapseCarriageReturns).join("\n");
}

function trimBlankEdgeLines(lines: ReadonlyArray<string>): {
  readonly startOffset: number;
  readonly endOffset: number;
} {
  let startOffset = 0;
  while (startOffset < lines.length && (lines[startOffset]?.trim().length ?? 0) === 0) {
    startOffset += 1;
  }
  let endOffset = lines.length - 1;
  while (endOffset >= startOffset && (lines[endOffset]?.trim().length ?? 0) === 0) {
    endOffset -= 1;
  }
  return { startOffset, endOffset };
}

function isBarePromptLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (!SHELL_PROMPT_LINE_PATTERN.test(trimmed)) return false;
  // Bare prompt ends with `>`, `$`, `#`, `%`, or `❯` with no command text after it.
  return /[>$#%❯]\s*$/u.test(trimmed);
}

function isCommandPromptLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  return SHELL_PROMPT_LINE_PATTERN.test(trimmed) && !isBarePromptLine(trimmed);
}

function resolveLatestCommandSegment(
  lines: ReadonlyArray<string>,
  scanStartIndex: number,
): { readonly startIndex: number; readonly endIndex: number } {
  let endIndex = lines.length - 1;
  while (endIndex >= scanStartIndex) {
    const current = lines[endIndex] ?? "";
    if (current.trim().length === 0 || isBarePromptLine(current)) {
      endIndex -= 1;
      continue;
    }
    break;
  }
  if (endIndex < scanStartIndex) {
    return { startIndex: scanStartIndex, endIndex: scanStartIndex - 1 };
  }

  // Walk back to the most recent command prompt (e.g., `PS D:\repo> pnpm test`).
  for (let index = endIndex; index >= scanStartIndex; index -= 1) {
    if (isCommandPromptLine(lines[index] ?? "")) {
      return { startIndex: index, endIndex };
    }
  }
  return { startIndex: scanStartIndex, endIndex };
}

function clampSnippetChars(
  lines: ReadonlyArray<string>,
  firstIndex: number,
  maxLines: number,
  maxChars: number,
): { readonly text: string; readonly lineStart: number; readonly lineEnd: number } {
  const cappedLines = lines.slice(0, maxLines);
  let text = cappedLines.join("\n").trimEnd();
  let lineEnd = firstIndex + cappedLines.length;
  if (text.length > maxChars) {
    // Prefer keeping the tail of the error stack when output is huge, while preserving header line.
    const head = cappedLines[0] ?? "";
    const budget = Math.max(256, maxChars - head.length - 32);
    const tail = text.slice(text.length - budget);
    const tailNewline = tail.indexOf("\n");
    const cleanTail = tailNewline >= 0 ? tail.slice(tailNewline + 1) : tail;
    text = head.length > 0 ? `${head}\n... (truncated)\n${cleanTail}` : cleanTail;
  }
  const actualLineStart = firstIndex + 1;
  lineEnd = Math.max(actualLineStart, lineEnd);
  return { text, lineStart: actualLineStart, lineEnd };
}

function formatSummaryLine(line: string, fallback: string): string {
  const compact = line.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return fallback;
  return compact.length > 96 ? `${compact.slice(0, 95)}…` : compact;
}

/**
 * Inspects the tail of a terminal ring buffer and extracts a compact, high-confidence
 * error snapshot suitable for one-click `/btw` diagnosis or composer context injection.
 */
export function detectTerminalErrorSnapshot(
  input: DetectTerminalErrorInput,
): DetectedTerminalError | null {
  const plain = stripTerminalAnsi(input.text);
  if (plain.trim().length === 0) return null;

  const allLines = plain.split("\n");
  const scanLines = Math.max(20, input.scanLines ?? DEFAULT_SCAN_LINES);
  const maxOutputLines = Math.max(10, input.maxOutputLines ?? DEFAULT_MAX_OUTPUT_LINES);
  const maxChars = Math.max(512, input.maxChars ?? DEFAULT_MAX_CHARS);
  const scanStartIndex = Math.max(0, allLines.length - scanLines);

  const segment = resolveLatestCommandSegment(allLines, scanStartIndex);
  if (segment.endIndex < segment.startIndex) {
    return null;
  }

  let bestRule: ErrorPatternRule | null = null;
  let firstMatchedIndex = -1;
  let headlineIndex = -1;

  for (let index = segment.startIndex; index <= segment.endIndex; index += 1) {
    const line = allLines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || ZERO_FAILURE_LINE_PATTERN.test(trimmed)) {
      continue;
    }
    for (const rule of ERROR_PATTERN_RULES) {
      if (!rule.pattern.test(line)) continue;
      if (firstMatchedIndex === -1) {
        firstMatchedIndex = index;
      }
      if (bestRule === null || rule.priority > bestRule.priority) {
        bestRule = rule;
        headlineIndex = index;
      }
      break;
    }
  }

  const hasNonZeroExit =
    typeof input.exitCode === "number" && Number.isFinite(input.exitCode) && input.exitCode !== 0;

  if (bestRule === null && !hasNonZeroExit) {
    return null;
  }

  const sliceStart =
    firstMatchedIndex >= 0
      ? Math.max(segment.startIndex, firstMatchedIndex - CONTEXT_LINES_BEFORE_FIRST_MATCH)
      : Math.max(segment.startIndex, segment.endIndex - 30);
  const sliceEnd = segment.endIndex;
  const rawSlice = allLines.slice(sliceStart, sliceEnd + 1);
  const { startOffset, endOffset } = trimBlankEdgeLines(rawSlice);
  if (endOffset < startOffset) {
    return null;
  }

  const trimmedSlice = rawSlice.slice(startOffset, endOffset + 1);
  const absoluteStartIndex = sliceStart + startOffset;
  const clamped = clampSnippetChars(trimmedSlice, absoluteStartIndex, maxOutputLines, maxChars);
  if (clamped.text.trim().length === 0) {
    return null;
  }

  const kind: TerminalErrorKind = bestRule?.kind ?? "command";
  const headlineLine =
    headlineIndex >= 0
      ? (allLines[headlineIndex] ?? "")
      : (trimmedSlice[trimmedSlice.length - 1] ?? "");
  const fallbackSummary = hasNonZeroExit
    ? `Process exited with code ${input.exitCode}`
    : "Terminal error detected";
  const summary = formatSummaryLine(headlineLine, fallbackSummary);
  const lineCount = Math.max(1, clamped.lineEnd - clamped.lineStart + 1);
  const fingerprint = `${kind}:${clamped.lineStart}:${fnv1aHex(clamped.text)}`;

  return {
    kind,
    summary,
    terminalId: input.terminalId,
    terminalLabel: input.terminalLabel,
    lineStart: clamped.lineStart,
    lineEnd: clamped.lineEnd,
    lineCount,
    text: clamped.text,
    fingerprint,
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
  };
}

/**
 * Extracts the latest command block (or trailing lines) as a clean context payload
 * for manual "Send recent output to /btw" actions even without an automatic error match.
 */
export function extractRecentTerminalOutput(input: {
  readonly text: string;
  readonly terminalId: string;
  readonly terminalLabel: string;
  readonly maxLines?: number;
  readonly maxChars?: number;
}): TerminalErrorSelectionPayload | null {
  const plain = stripTerminalAnsi(input.text);
  if (plain.trim().length === 0) return null;

  const allLines = plain.split("\n");
  const maxLines = Math.max(10, input.maxLines ?? 60);
  const maxChars = Math.max(512, input.maxChars ?? DEFAULT_MAX_CHARS);
  const scanStartIndex = Math.max(0, allLines.length - maxLines);
  const segment = resolveLatestCommandSegment(allLines, scanStartIndex);
  if (segment.endIndex < segment.startIndex) return null;

  const rawSlice = allLines.slice(segment.startIndex, segment.endIndex + 1);
  const { startOffset, endOffset } = trimBlankEdgeLines(rawSlice);
  if (endOffset < startOffset) return null;

  const trimmedSlice = rawSlice.slice(startOffset, endOffset + 1);
  const absoluteStartIndex = segment.startIndex + startOffset;
  const clamped = clampSnippetChars(trimmedSlice, absoluteStartIndex, maxLines, maxChars);
  if (clamped.text.trim().length === 0) return null;

  return {
    terminalId: input.terminalId,
    terminalLabel: input.terminalLabel,
    lineStart: clamped.lineStart,
    lineEnd: clamped.lineEnd,
    text: clamped.text,
  };
}
