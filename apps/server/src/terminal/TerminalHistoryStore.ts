// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto digest is effectful; a sync hash keeps historyPath a plain function.
import * as NodeCrypto from "node:crypto";

import {
  DEFAULT_TERMINAL_ID,
  TERMINAL_SEQUENCE_GROUND,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  TerminalHistoryError,
} from "@prismux/core-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

export const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
export const DEFAULT_HISTORY_BYTE_LIMIT = 2 * 1024 * 1024;
export const DEFAULT_PERSIST_DEBOUNCE_MS = 250;
// eCryptfs permits 143-byte names.
const MAX_HISTORY_FILENAME_BYTES = 143;
const MAX_HISTORY_CHUNK_LENGTH = 16 * 1024;

interface TerminalHistoryChunk {
  data: string;
  byteLength: number;
  lineBreaks: number;
}

interface TerminalHistoryPersistenceCursor {
  readonly generation: number;
  readonly offset: number;
  readonly fileBytes: number;
}

interface PersistHistoryRequest {
  readonly history: BoundedTerminalHistory;
  readonly immediate: boolean;
}

interface KeyPersistState {
  pending: PersistHistoryRequest | null;
  active: boolean;
  cancelled: boolean;
  wakeDebounce: Deferred.Deferred<void> | null;
  idleWaiters: Array<Deferred.Deferred<void>>;
}

function countLineBreaks(data: string): number {
  let lineBreaks = 0;
  for (let index = data.indexOf("\n"); index !== -1; index = data.indexOf("\n", index + 1)) {
    lineBreaks += 1;
  }
  return lineBreaks;
}

export class BoundedTerminalHistory {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private chunks: Array<TerminalHistoryChunk | undefined> = [];
  private start = 0;
  private byteLength = 0;
  private lineBreaks = 0;
  // Reading the old string's tail on each append can force chunk concatenation.
  private lastCodeUnit: number | undefined;
  // The terminal parser's state at the first retained code unit, which is where a replay starts.
  private sequenceState = TERMINAL_SEQUENCE_GROUND;
  private cachedValue: string | null = "";
  private generation = 0;
  private appendedLength = 0;

  constructor(maxLines: number, initial: string, maxBytes = DEFAULT_HISTORY_BYTE_LIMIT) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
    this.append(initial);
  }

  append(text: string): void {
    if (text.length === 0) return;
    this.appendedLength += text.length;
    this.cachedValue = null;
    if (this.maxBytes <= 0 || this.maxLines <= 0) {
      this.clear();
      if (this.maxBytes > 0 && text.endsWith("\n")) this.appendChunk("\n");
      return;
    }

    let offset = 0;
    const previous = this.chunks.at(-1);
    const lastCode = this.lastCodeUnit;
    const firstCode = text.charCodeAt(0);
    if (
      previous &&
      lastCode !== undefined &&
      lastCode >= 0xd800 &&
      lastCode <= 0xdbff &&
      firstCode >= 0xdc00 &&
      firstCode <= 0xdfff
    ) {
      // Joining a split surrogate changes its UTF-8 size from 3 to 4 bytes.
      // The previous flush may have encoded the lone surrogate as a replacement character.
      this.generation += 1;
      previous.data += text[0];
      previous.byteLength += 1;
      this.byteLength += 1;
      this.lastCodeUnit = firstCode;
      offset = 1;
      this.trim();
    }

    while (offset < text.length) {
      let end = Math.min(offset + MAX_HISTORY_CHUNK_LENGTH, text.length);
      const before = text.charCodeAt(end - 1);
      const after = text.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
        end -= 1;
      }
      const data = text.slice(offset, end);
      // Detach small chunks from large input strings so evicted prefixes can be collected.
      this.appendChunk(
        text.length > MAX_HISTORY_CHUNK_LENGTH
          ? Buffer.from(data, "utf16le").toString("utf16le")
          : data,
      );
      this.trim();
      offset = end;
    }
  }

  private appendChunk(data: string): void {
    const byteLength = Buffer.byteLength(data);
    const lineBreaks = countLineBreaks(data);
    const previous = this.chunks.at(-1);
    if (previous && previous.data.length + data.length <= MAX_HISTORY_CHUNK_LENGTH) {
      previous.data += data;
      previous.byteLength += byteLength;
      previous.lineBreaks += lineBreaks;
    } else {
      this.chunks.push({ data, byteLength, lineBreaks });
    }
    this.byteLength += byteLength;
    this.lineBreaks += lineBreaks;
    this.lastCodeUnit = data.charCodeAt(data.length - 1);
    this.cachedValue = null;
  }

  private discardChunk(): void {
    const first = this.chunks[this.start]!;
    this.sequenceState = terminalSequenceStateAfter(this.sequenceState, first.data);
    this.byteLength -= first.byteLength;
    this.lineBreaks -= first.lineBreaks;
    this.chunks[this.start++] = undefined;
  }

  private trimChunk(offset: number, byteLength: number, lineBreaks: number): void {
    const first = this.chunks[this.start]!;
    if (offset === first.data.length) {
      this.discardChunk();
      return;
    }
    this.sequenceState = terminalSequenceStateAfter(this.sequenceState, first.data, 0, offset);
    first.data = first.data.slice(offset);
    first.byteLength -= byteLength;
    first.lineBreaks -= lineBreaks;
    this.byteLength -= byteLength;
    this.lineBreaks -= lineBreaks;
  }

  private trim(): void {
    const trailingNewline = this.lastCodeUnit === 10;
    let linesToDrop = this.lineBreaks + (trailingNewline ? 0 : 1) - this.maxLines;
    while (linesToDrop > 0) {
      const first = this.chunks[this.start]!;
      if (first.lineBreaks < linesToDrop) {
        linesToDrop -= first.lineBreaks;
        this.discardChunk();
        continue;
      }
      let offset = 0;
      for (let line = 0; line < linesToDrop; line += 1) {
        offset = first.data.indexOf("\n", offset) + 1;
      }
      this.trimChunk(offset, Buffer.byteLength(first.data.slice(0, offset)), linesToDrop);
      linesToDrop = 0;
    }

    while (this.byteLength > this.maxBytes) {
      const first = this.chunks[this.start]!;
      const bytesToDrop = this.byteLength - this.maxBytes;
      if (first.byteLength <= bytesToDrop) {
        this.discardChunk();
        continue;
      }
      if (first.byteLength === first.data.length && first.lineBreaks === 0) {
        this.trimChunk(bytesToDrop, bytesToDrop, 0);
        continue;
      }
      let offset = 0;
      let bytes = 0;
      let lineBreaks = 0;
      while (bytes < bytesToDrop) {
        const codePoint = first.data.codePointAt(offset)!;
        bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
        offset += codePoint <= 0xffff ? 1 : 2;
        if (codePoint === 10) lineBreaks += 1;
      }
      this.trimChunk(offset, bytes, lineBreaks);
    }
    // A cut inside a control sequence would replay the rest of it as text.
    while (this.sequenceState !== TERMINAL_SEQUENCE_GROUND && this.start < this.chunks.length) {
      const first = this.chunks[this.start]!;
      const dropped = first.data.slice(0, terminalSequenceEnd(this.sequenceState, first.data));
      this.trimChunk(dropped.length, Buffer.byteLength(dropped), countLineBreaks(dropped));
    }
    if (
      this.start === this.chunks.length ||
      (this.start > 2_048 && this.start * 2 >= this.chunks.length)
    ) {
      this.chunks = this.chunks.slice(this.start);
      this.start = 0;
      if (this.chunks.length === 0) this.lastCodeUnit = undefined;
    }
  }

  clear(): void {
    this.generation += 1;
    this.appendedLength = 0;
    this.chunks = [];
    this.start = 0;
    this.byteLength = 0;
    this.lineBreaks = 0;
    this.lastCodeUnit = undefined;
    this.sequenceState = TERMINAL_SEQUENCE_GROUND;
    this.cachedValue = "";
  }

  persistenceUpdate(previous?: TerminalHistoryPersistenceCursor) {
    const offset = this.appendedLength;
    let data: string | undefined;
    if (previous?.generation === this.generation) {
      let remaining = offset - previous.offset;
      const tail: string[] = [];
      for (let index = this.chunks.length - 1; remaining > 0 && index >= this.start; index -= 1) {
        const chunk = this.chunks[index]!.data;
        const suffix = chunk.slice(Math.max(0, chunk.length - remaining));
        tail.push(suffix);
        remaining -= suffix.length;
      }
      if (remaining === 0) data = tail.toReversed().join("");
    }
    // Keep the on-disk log bounded while amortizing compaction across new output.
    // Readers already cap the plain-text tail by bytes and lines.
    const append =
      data !== undefined &&
      previous !== undefined &&
      previous.fileBytes + Buffer.byteLength(data) <= this.maxBytes * 2;
    const output = append && data !== undefined ? data : this.value();
    return {
      data: output,
      append,
      cursor: {
        generation: this.generation,
        offset,
        fileBytes: (append ? previous.fileBytes : 0) + Buffer.byteLength(output),
      },
    };
  }

  value(): string {
    if (this.cachedValue !== null) return this.cachedValue;
    this.cachedValue = this.chunks
      .slice(this.start)
      .map((chunk) => chunk!.data)
      .join("");
    return this.cachedValue;
  }
}

// Pop beyond Ghostty's eight-entry Kitty stacks on both screens before clearing
// flags. A 1049 round trip preserves the main cursor, text, and scrollback.
const INHERITED_INPUT_RESET =
  "\u001b[?1049h\u001b[<100u\u001b[=0;1u\u001b[?1049l" +
  "\u001b[?1;9;66;67;1000;1002;1003;1004;1005;1006;1015;2004l" +
  "\u001b[?25;1035;1036h\u001b[<100u\u001b[=0;1u\u001b[>4m";

export function neutralizeInheritedHistory(
  history: string,
  maxLines: number,
  maxBytes: number,
): string {
  // Scan exactly the cold replay window, reserving the entire longest reset so
  // neither the server nor the client can trim away the entry after we choose its exit.
  const resetBytes = history.includes("\u001b")
    ? Buffer.byteLength(INHERITED_INPUT_RESET + "\u001b7\u001b[?1049l")
    : 0;
  history = new BoundedTerminalHistory(
    // The suffix occupies the empty line after a trailing newline, too.
    resetBytes > 0 && history.endsWith("\n") ? maxLines - 1 : maxLines,
    history,
    Math.max(0, maxBytes - resetBytes),
  ).value();
  if (!history.includes("\u001b")) return history;
  // An unconditional 1049 reset restores a stale saved cursor on the main
  // screen. The exit must match the inherited screen's cursor-save behavior.
  let alternateScreen: number | undefined;
  for (const match of history.matchAll(/\u001b(?:\[\?([0-9;]+)([hl])|(c))/gu)) {
    if (match[3]) alternateScreen = undefined;
    for (const parameter of (match[1] ?? "").split(";")) {
      const mode = Number(parameter);
      if (mode === 47 || mode === 1047 || mode === 1049) {
        alternateScreen = match[2] === "h" ? (alternateScreen ?? mode) : undefined;
      }
    }
  }
  // A client may trim away the entry, leaving us on main: save its current
  // cursor before exiting. On alternate this saves only the alternate cursor.
  const leaveAlternateScreen =
    alternateScreen === undefined ? "" : `\u001b7\u001b[?${alternateScreen}l`;
  return history + leaveAlternateScreen + INHERITED_INPUT_RESET;
}

function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function encodedHistoryThreadPart(threadId: string): string {
  return `terminal_${Base64Url.encode(threadId)}`;
}

function hashId(id: string): string {
  return NodeCrypto.createHash("sha256").update(id).digest("base64url");
}

// "." is outside the base64url alphabet, so a hashed name can never collide with an encoded one.
function hashedHistoryThreadPart(threadId: string): string {
  return `terminal_sha256.${hashId(threadId)}`;
}

function joinHistoryFileName(threadPart: string, terminalPart: string | null): string {
  return terminalPart === null ? `${threadPart}.log` : `${threadPart}_${terminalPart}.log`;
}

export function toSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

export interface TerminalHistoryStoreOptions {
  readonly logsDir: string;
  readonly historyLineLimit: number;
  readonly historyByteLimit: number;
  readonly workerScope: Scope.Scope;
  readonly persistDebounceMs?: number;
}

export interface TerminalHistoryStore {
  readonly queuePersist: (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) => Effect.Effect<void>;
  readonly enqueueImmediatePersist: (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) => Effect.Effect<void>;
  readonly flushPersist: (threadId: string, terminalId: string) => Effect.Effect<void>;
  readonly cancelAndFlushPersist: (threadId: string, terminalId: string) => Effect.Effect<void>;
  readonly persistHistory: (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) => Effect.Effect<void>;
  readonly readHistoryTail: (
    filePath: string,
  ) => Effect.Effect<
    { history: string; truncated: boolean },
    PlatformError.PlatformError,
    Scope.Scope
  >;
  readonly readHistory: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<BoundedTerminalHistory, TerminalHistoryError>;
  readonly deleteHistory: (threadId: string, terminalId: string) => Effect.Effect<void>;
  readonly deleteAllHistoryForThread: (threadId: string) => Effect.Effect<void>;
}

export const makeTerminalHistoryStore = Effect.fn("terminal.makeTerminalHistoryStore")(function* (
  options: TerminalHistoryStoreOptions,
): Effect.fn.Return<TerminalHistoryStore, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { logsDir, historyLineLimit, historyByteLimit, workerScope } = options;
  const persistDebounceMs = options.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;

  const encodedHistoryPath = (threadId: string, terminalId: string) =>
    path.join(
      logsDir,
      joinHistoryFileName(
        encodedHistoryThreadPart(threadId),
        terminalId === DEFAULT_TERMINAL_ID ? null : Base64Url.encode(terminalId),
      ),
    );

  const historyPath = (threadId: string, terminalId: string) => {
    const encoded = encodedHistoryPath(threadId, terminalId);
    if (path.basename(encoded).length <= MAX_HISTORY_FILENAME_BYTES) return encoded;
    return path.join(
      logsDir,
      joinHistoryFileName(
        hashedHistoryThreadPart(threadId),
        terminalId === DEFAULT_TERMINAL_ID ? null : hashId(terminalId),
      ),
    );
  };

  const legacyHistoryName = (threadId: string) => `${legacySafeThreadId(threadId)}.log`;
  // Legacy names in the current "terminal_" namespace would alias another thread's history,
  // case-insensitively on some filesystems.
  const hasLegacyHistoryName = (threadId: string) =>
    !legacySafeThreadId(threadId).toLowerCase().startsWith("terminal_");

  const historyPaths = (threadId: string, terminalId: string) => [
    ...new Set([
      historyPath(threadId, terminalId),
      encodedHistoryPath(threadId, terminalId),
      ...(terminalId === DEFAULT_TERMINAL_ID && hasLegacyHistoryName(threadId)
        ? [path.join(logsDir, legacyHistoryName(threadId))]
        : []),
    ]),
  ];

  const historyExists = (filePath: string) => {
    const name = path.basename(filePath);
    // An oversized old path can itself fail on access. Directory entries also
    // preserve migration of such histories on filesystems with a larger limit.
    return name.length <= MAX_HISTORY_FILENAME_BYTES
      ? fileSystem.exists(filePath)
      : fileSystem.readDirectory(logsDir).pipe(Effect.map((entries) => entries.includes(name)));
  };

  const persistedHistory = new WeakMap<BoundedTerminalHistory, TerminalHistoryPersistenceCursor>();
  // Independent per-key serialization avoids cross-terminal head-of-line blocking during debounce or slow disk writes.
  const keyStates = new Map<string, KeyPersistState>();

  const finishKeyState = (sessionKey: string, entry: KeyPersistState) => {
    entry.active = false;
    entry.wakeDebounce = null;
    if (keyStates.get(sessionKey) === entry) {
      keyStates.delete(sessionKey);
    }
    const waiters = entry.idleWaiters;
    entry.idleWaiters = [];
    for (const waiter of waiters) {
      Deferred.doneUnsafe(waiter, Effect.void);
    }
  };

  const writeHistorySnapshot = Effect.fn("terminal.writeHistorySnapshot")(function* (
    sessionKey: string,
    request: PersistHistoryRequest,
  ) {
    const [threadId, terminalId] = sessionKey.split("\u0000");
    if (!threadId || !terminalId) {
      return;
    }

    const update = request.history.persistenceUpdate(
      request.immediate ? undefined : persistedHistory.get(request.history),
    );
    if (update.append && update.data.length === 0) return;
    // An append may partially succeed before failing. Retry from a full snapshot,
    // never from an uncertain file offset.
    persistedHistory.delete(request.history);
    yield* fileSystem
      .writeFileString(historyPath(threadId, terminalId), update.data, {
        flag: update.append ? "a" : "w",
      })
      .pipe(
        Effect.tap(() => Effect.sync(() => persistedHistory.set(request.history, update.cursor))),
        Effect.catch((error) =>
          Effect.logWarning("failed to persist terminal history", {
            threadId,
            terminalId,
            error,
          }),
        ),
      );
  });

  const runKeyPersistLoop = Effect.fn("terminal.persistHistoryKeyLoop")(function* (
    sessionKey: string,
    entry: KeyPersistState,
  ) {
    yield* Effect.gen(function* () {
      while (true) {
        const next = yield* Effect.sync(() => {
          if (entry.cancelled || entry.pending === null) {
            entry.pending = null;
            finishKeyState(sessionKey, entry);
            return null;
          }
          if (!entry.pending.immediate && entry.idleWaiters.length === 0) {
            const wake = Deferred.makeUnsafe<void>();
            entry.wakeDebounce = wake;
            return { type: "sleep" as const, wake };
          }
          const current = entry.pending;
          entry.pending = null;
          return { type: "write" as const, request: current };
        });

        if (next === null) {
          return;
        }

        if (next.type === "sleep") {
          yield* Deferred.await(next.wake).pipe(
            Effect.timeoutOrElse({
              duration: persistDebounceMs,
              orElse: () => Effect.void,
            }),
          );
          const afterSleep = yield* Effect.sync(() => {
            entry.wakeDebounce = null;
            if (entry.cancelled || entry.pending === null) {
              entry.pending = null;
              finishKeyState(sessionKey, entry);
              return null;
            }
            const current = entry.pending;
            entry.pending = null;
            return current;
          });
          if (afterSleep === null) {
            return;
          }
          yield* writeHistorySnapshot(sessionKey, afterSleep);
        } else {
          yield* writeHistorySnapshot(sessionKey, next.request);
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          entry.pending = null;
          finishKeyState(sessionKey, entry);
        }),
      ),
    );
  });

  const enqueuePersist = Effect.fn("terminal.enqueuePersist")(function* (
    threadId: string,
    terminalId: string,
    request: PersistHistoryRequest,
  ) {
    const sessionKey = toSessionKey(threadId, terminalId);
    const shouldStart = yield* Effect.sync(() => {
      let entry = keyStates.get(sessionKey);
      if (!entry) {
        entry = {
          pending: null,
          active: false,
          cancelled: false,
          wakeDebounce: null,
          idleWaiters: [],
        };
        keyStates.set(sessionKey, entry);
      }
      entry.cancelled = false;
      entry.pending =
        entry.pending === null
          ? request
          : {
              history: request.history,
              immediate: entry.pending.immediate || request.immediate,
            };
      if (request.immediate && entry.wakeDebounce !== null) {
        Deferred.doneUnsafe(entry.wakeDebounce, Effect.void);
      }
      if (entry.active) {
        return null;
      }
      entry.active = true;
      return entry;
    });

    if (shouldStart !== null) {
      yield* runKeyPersistLoop(sessionKey, shouldStart).pipe(Effect.forkIn(workerScope));
    }
  });

  const queuePersist = Effect.fn("terminal.queuePersist")(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    yield* enqueuePersist(threadId, terminalId, { history, immediate: false });
  });

  const enqueueImmediatePersist = Effect.fn("terminal.enqueueImmediatePersist")(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    yield* enqueuePersist(threadId, terminalId, { history, immediate: true });
  });

  const flushPersist = Effect.fn("terminal.flushPersist")(function* (
    threadId: string,
    terminalId: string,
  ) {
    const sessionKey = toSessionKey(threadId, terminalId);
    const waiter = yield* Effect.sync(() => {
      const entry = keyStates.get(sessionKey);
      if (!entry || (!entry.active && entry.pending === null)) {
        return null;
      }
      if (entry.wakeDebounce !== null) {
        Deferred.doneUnsafe(entry.wakeDebounce, Effect.void);
      }
      const deferred = Deferred.makeUnsafe<void>();
      entry.idleWaiters.push(deferred);
      return deferred;
    });

    if (waiter !== null) {
      yield* Deferred.await(waiter);
    }
  });

  const cancelAndFlushPersist = Effect.fn("terminal.cancelAndFlushPersist")(function* (
    threadId: string,
    terminalId: string,
  ) {
    const sessionKey = toSessionKey(threadId, terminalId);
    const waiter = yield* Effect.sync(() => {
      const entry = keyStates.get(sessionKey);
      if (!entry) {
        return null;
      }
      entry.cancelled = true;
      entry.pending = null;
      if (entry.wakeDebounce !== null) {
        Deferred.doneUnsafe(entry.wakeDebounce, Effect.void);
      }
      if (!entry.active) {
        finishKeyState(sessionKey, entry);
        return null;
      }
      const deferred = Deferred.makeUnsafe<void>();
      entry.idleWaiters.push(deferred);
      return deferred;
    });

    if (waiter !== null) {
      yield* Deferred.await(waiter);
    }
  });

  const persistHistory = Effect.fn("terminal.persistHistory")(function* (
    threadId: string,
    terminalId: string,
    history: BoundedTerminalHistory,
  ) {
    yield* enqueuePersist(threadId, terminalId, { history, immediate: true });
    yield* flushPersist(threadId, terminalId);
  });

  const readHistoryTail = Effect.fn("terminal.readHistoryTail")(function* (filePath: string) {
    const file = yield* fileSystem.open(filePath, { flag: "r" });
    const info = yield* file.stat;
    const limit = BigInt(historyByteLimit);
    const offset = info.size > limit ? info.size - limit : 0n;
    // The tail can start inside a control sequence; only the bytes before it say which.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let sequenceState = TERMINAL_SEQUENCE_GROUND;
    const skipped = new Uint8Array(Math.min(Number(offset), 64 * 1024));
    for (let remaining = Number(offset); remaining > 0;) {
      const read = Number(yield* file.read(skipped.subarray(0, remaining)));
      if (read === 0) break;
      remaining -= read;
      sequenceState = terminalSequenceStateAfter(
        sequenceState,
        decoder.decode(skipped.subarray(0, read), { stream: true }),
      );
    }
    yield* file.seek(offset, "start");
    const bytes = new Uint8Array(Number(info.size - offset));
    let length = 0;
    while (length < bytes.length) {
      const read = Number(yield* file.read(bytes.subarray(length)));
      if (read === 0) break;
      length += read;
    }
    let start = 0;
    if (offset > 0n) {
      // A tail read can start inside a UTF-8 code point. Skip its remaining bytes.
      while (start < length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
    }
    sequenceState = terminalSequenceStateAfter(
      sequenceState,
      decoder.decode(bytes.subarray(0, start)),
    );
    const history = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      bytes.subarray(start, length),
    );
    return {
      history: history.slice(terminalSequenceEnd(sequenceState, history)),
      truncated: offset > 0n,
    };
  });

  const readHistory = Effect.fn("terminal.readHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    const nextPath = historyPath(threadId, terminalId);
    for (const sourcePath of historyPaths(threadId, terminalId)) {
      const migrating = sourcePath !== nextPath;
      const operation = migrating ? "migrate" : "read";
      if (
        !(yield* historyExists(sourcePath).pipe(
          Effect.mapError(
            (cause) => new TerminalHistoryError({ operation, threadId, terminalId, cause }),
          ),
        ))
      ) {
        continue;
      }
      const { history: raw, truncated } = yield* readHistoryTail(sourcePath).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) => new TerminalHistoryError({ operation, threadId, terminalId, cause }),
        ),
      );
      const history = new BoundedTerminalHistory(historyLineLimit, raw, historyByteLimit);
      const capped = history.value();
      if (migrating || truncated || capped !== raw) {
        const write = Effect.gen(function* () {
          const temporaryPath = yield* fileSystem.makeTempFileScoped({
            directory: logsDir,
            prefix: ".history-",
          });
          yield* fileSystem.writeFileString(temporaryPath, capped);
          yield* fileSystem.rename(temporaryPath, nextPath);
        }).pipe(
          Effect.scoped,
          Effect.mapError(
            (cause) =>
              new TerminalHistoryError({
                operation: migrating ? "migrate" : "truncate",
                threadId,
                terminalId,
                cause,
              }),
          ),
        );
        yield* migrating
          ? write
          : write.pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to compact terminal history", {
                  threadId,
                  terminalId,
                  error,
                }),
              ),
            );
      }
      if (migrating) {
        yield* fileSystem.remove(sourcePath, { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to remove legacy terminal history", {
              threadId,
              terminalId,
              error,
            }),
          ),
        );
      }
      return history;
    }
    return new BoundedTerminalHistory(historyLineLimit, "", historyByteLimit);
  });

  const deleteHistory = Effect.fn("terminal.deleteHistory")(function* (
    threadId: string,
    terminalId: string,
  ) {
    yield* cancelAndFlushPersist(threadId, terminalId);
    yield* Effect.forEach(
      historyPaths(threadId, terminalId),
      (filePath) =>
        Effect.gen(function* () {
          if (yield* historyExists(filePath)) {
            yield* fileSystem.remove(filePath, { force: true });
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal history", {
              threadId,
              terminalId,
              error,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const deleteAllHistoryForThread = Effect.fn("terminal.deleteAllHistoryForThread")(function* (
    threadId: string,
  ) {
    const threadParts = [encodedHistoryThreadPart(threadId), hashedHistoryThreadPart(threadId)];
    const entries = yield* fileSystem
      .readDirectory(logsDir, { recursive: false })
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    yield* Effect.forEach(
      entries.filter(
        (name) =>
          (hasLegacyHistoryName(threadId) && name === legacyHistoryName(threadId)) ||
          threadParts.some((part) => name === `${part}.log` || name.startsWith(`${part}_`)),
      ),
      (name) =>
        fileSystem.remove(path.join(logsDir, name), { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal histories for thread", {
              threadId,
              error,
            }),
          ),
        ),
      { discard: true },
    );
  });

  return {
    queuePersist,
    enqueueImmediatePersist,
    flushPersist,
    cancelAndFlushPersist,
    persistHistory,
    readHistoryTail,
    readHistory,
    deleteHistory,
    deleteAllHistoryForThread,
  };
});
