import type { QqLogEntry } from "./types.js";

const SECRET_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  /((?:access[_-]?token|token|password|passwd|secret|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
];

export function redactSensitiveLogText(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "$1[REDACTED]");
  }
  return out;
}

export class QqLogRingBuffer {
  private readonly maxEntries: number;
  private readonly entries: QqLogEntry[] = [];
  private nextId = 1;

  constructor(maxEntries = 400) {
    this.maxEntries = Math.max(20, maxEntries);
  }

  push(level: QqLogEntry["level"], source: string, message: string): QqLogEntry {
    const entry: QqLogEntry = {
      id: this.nextId++,
      timestamp: Date.now(),
      level,
      source,
      message: redactSensitiveLogText(message.trim()),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    return entry;
  }

  list(options?: { level?: QqLogEntry["level"]; limit?: number }): QqLogEntry[] {
    const filtered =
      options?.level !== undefined
        ? this.entries.filter((item) => item.level === options.level)
        : this.entries;
    const limit =
      options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
        ? Math.min(Math.floor(options.limit), this.maxEntries)
        : this.maxEntries;
    return filtered.slice(-limit);
  }

  clear(): void {
    this.entries.length = 0;
  }

  get size(): number {
    return this.entries.length;
  }
}
