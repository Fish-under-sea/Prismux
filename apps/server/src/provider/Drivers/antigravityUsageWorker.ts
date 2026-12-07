// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";

import type { UsageRecord } from "@prismux/provider-core/server/usage";
import { ANTIGRAVITY_WORKER_MODEL_HELPERS_SOURCE } from "./antigravityModelCatalog.ts";

export interface AntigravityUsageCandidate {
  readonly record: UsageRecord;
  readonly modelId: number;
  readonly modelQuality: number;
  readonly keys: readonly string[];
  readonly timestampQuality: number;
  /** 3 = native gen_metadata f11/f12, 2 = step linked via explicit genIdx, 1 = step timestamps, 0 = none. */
  readonly timingQuality: number;
}

export interface AntigravityDecodedDatabase {
  readonly candidates: readonly AntigravityUsageCandidate[];
  readonly models: ReadonlyMap<number, string | null>;
}

export interface WorkerReadAntigravityDbRequest {
  readonly filePath: string;
  readonly sessionId: string;
  readonly fallbackTimestamp: number;
}

interface WorkerRawResult {
  readonly status: "ok" | "error";
  readonly data?: {
    readonly candidates: readonly AntigravityUsageCandidate[];
    readonly models: readonly (readonly [number, string | null])[];
  } | null;
  readonly message?: string;
}

export type WorkerReadAntigravityDbResult =
  | { readonly status: "ok"; readonly data: AntigravityDecodedDatabase | null }
  | { readonly status: "error"; readonly message: string };

const MIN_WORKER_THREADS = 2;
const MAX_WORKER_THREADS = 4;
const IDLE_TERMINATE_MS = 30_000;

/**
 * Self-contained inline worker source using only Node built-ins (`node:sqlite`, `node:worker_threads`)
 * so both Vitest TS and bundled production server builds decode Antigravity SQLite conversation DBs
 * off the main event loop in parallel without spawning a new Worker thread per database file.
 */
const WORKER_SCRIPT =
  String.raw`
const { parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

const MAX_CALL_DURATION_MS = 60 * 60 * 1000;
const PLANNER_RESPONSE_STEP_TYPE = 15;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const GEN_ROOT_KEYS = new Set([1]);
const GEN_DATA_KEYS = new Set([3, 4, 9, 11, 12, 17, 19, 21]);
const STEP_DATA_KEYS = new Set([1, 6, 7, 8, 9, 20, 24, 28]);
const USAGE_KEYS = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const RETRY_KEYS = new Set([2]);
const STEP_MODEL_KEYS = new Set([1, 8, 12]);
const STEP_REF_KEYS = new Set([2, 3]);
const TIMESTAMP_KEYS = new Set([1, 2]);
const GEN_F9_KEYS = new Set([4]);
const TRAJ_ROOT_KEYS = new Set([2]);

function fields(bytes, allowedKeys) {
  let offset = 0;
  const len = bytes.length;
  const result = new Map();
  const varint = () => {
    let b = bytes[offset++];
    if (b === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (b < 128) return b;
    let value = b & 127;
    b = bytes[offset++];
    if (b === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (b < 128) return value | (b << 7);
    value |= (b & 127) << 7;
    b = bytes[offset++];
    if (b === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (b < 128) return value | (b << 14);
    value |= (b & 127) << 14;
    b = bytes[offset++];
    if (b === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (b < 128) return value | (b << 21);
    value |= (b & 127) << 21;
    let big = BigInt(value);
    for (let shift = 28n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      big |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return big > 9007199254740991n ? big : Number(big);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < len) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    if (wire === 0) {
      const value = varint();
      if (allowedKeys === undefined || allowedKeys.has(number)) {
        const entries = result.get(number);
        if (entries === undefined) result.set(number, [value]);
        else entries.push(value);
      }
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > len - offset) throw new Error("Truncated protobuf field");
      if (wire === 2 && (allowedKeys === undefined || allowedKeys.has(number))) {
        const value = bytes.subarray(offset, offset + length);
        const entries = result.get(number);
        if (entries === undefined) result.set(number, [value]);
        else entries.push(value);
      }
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
  }
  return result;
}

const numberAt = (value, key) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value, key) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value, key, allowedKeys) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map() : fields(bytes, allowedKeys);
};
const textAt = (value, key) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : UTF8_DECODER.decode(bytes).trim();
};
const timestamp = (value) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};
const safeNested = (value, key, allowedKeys) => {
  const bytes = bytesAt(value, key);
  if (bytes === undefined || bytes.length === 0) return null;
  try {
    return fields(bytes, allowedKeys);
  } catch {
    return null;
  }
};
const protobufDurationMs = (value) => {
  if (value === null || value.size === 0) return null;
  for (const key of value.keys()) {
    if (key !== 1 && key !== 2) return null;
  }
  const rawSeconds = value.get(1)?.[0];
  const rawNanos = value.get(2)?.[0];
  if (
    (rawSeconds !== undefined && typeof rawSeconds !== "number") ||
    (rawNanos !== undefined && typeof rawNanos !== "number")
  ) {
    return null;
  }
  const seconds = typeof rawSeconds === "number" ? rawSeconds : 0;
  const nanos = typeof rawNanos === "number" ? rawNanos : 0;
  if (
    !Number.isFinite(seconds) ||
    !Number.isFinite(nanos) ||
    seconds < 0 ||
    seconds >= 86_400 ||
    nanos < 0 ||
    nanos >= 1_000_000_000
  ) {
    return null;
  }
  const totalMs = Math.round(seconds * 1000 + nanos / 1_000_000);
  return totalMs >= 0 && totalMs <= MAX_CALL_DURATION_MS ? totalMs : null;
};
` +
  ANTIGRAVITY_WORKER_MODEL_HELPERS_SOURCE +
  String.raw`
function blob(value) {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

function decodeUsageFields(usageBytes) {
  const parsed = fields(usageBytes, USAGE_KEYS);
  return {
    modelId: numberAt(parsed, 1),
    uncachedInputTokens: numberAt(parsed, 2),
    outputField3: numberAt(parsed, 3),
    cacheCreationTokens: numberAt(parsed, 4),
    cachedInputTokens: numberAt(parsed, 5),
    reasoningField9: numberAt(parsed, 9),
    outputField10: numberAt(parsed, 10),
    key11: textAt(parsed, 11),
    key12: textAt(parsed, 12),
    key7: textAt(parsed, 7),
  };
}

function metadata(bytes, step, stepType) {
  const root = fields(bytes, step ? STEP_DATA_KEYS : GEN_ROOT_KEYS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_DATA_KEYS);
  const model = step ? nested(data, 24, STEP_MODEL_KEYS) : data;
  const usageBytes = bytesAt(data, step ? 9 : 4);
  const primaryUsage = usageBytes === undefined ? undefined : decodeUsageFields(usageBytes);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  const retries = data.get(step ? 28 : 17);
  if (retries !== undefined) {
    for (let i = 0; i < retries.length; i += 1) {
      const retry = retries[i];
      if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
      const retryUsage = bytesAt(fields(retry, RETRY_KEYS), 2);
      if (retryUsage !== undefined) usages.push(decodeUsageFields(retryUsage));
    }
  }
  const nameA = modelName(textAt(model, step ? 12 : 19));
  const nameB = modelName(textAt(model, step ? 8 : 21));
  let resolvedModel = "";
  if (isConcreteModel(nameA)) resolvedModel = nameA;
  else if (isConcreteModel(nameB)) resolvedModel = nameB;
  else if (nameA && !/^model[_-]/.test(nameA)) resolvedModel = nameA;
  else if (nameB && !/^model[_-]/.test(nameB)) resolvedModel = nameB;

  let timestampMs = null;
  let ttftMs = null;
  let decodeMs = null;
  let durationMs = null;
  let genIdx = null;

  if (step) {
    const startedAtMs = timestamp(nested(data, 1, TIMESTAMP_KEYS));
    const firstTokenAtMs = timestamp(nested(data, 6, TIMESTAMP_KEYS));
    const streamEndAtMs = timestamp(nested(data, 7, TIMESTAMP_KEYS));
    const completedAtMs = timestamp(nested(data, 8, TIMESTAMP_KEYS));
    timestampMs = completedAtMs ?? streamEndAtMs ?? firstTokenAtMs ?? startedAtMs;
    if (
      startedAtMs !== null &&
      firstTokenAtMs !== null &&
      firstTokenAtMs >= startedAtMs &&
      firstTokenAtMs - startedAtMs <= MAX_CALL_DURATION_MS
    ) {
      ttftMs = firstTokenAtMs - startedAtMs;
    }
    if (
      firstTokenAtMs !== null &&
      streamEndAtMs !== null &&
      streamEndAtMs > firstTokenAtMs &&
      streamEndAtMs - firstTokenAtMs <= MAX_CALL_DURATION_MS
    ) {
      decodeMs = streamEndAtMs - firstTokenAtMs;
    }
    const endForDuration = streamEndAtMs ?? completedAtMs;
    if (
      startedAtMs !== null &&
      endForDuration !== null &&
      endForDuration > startedAtMs &&
      endForDuration - startedAtMs <= MAX_CALL_DURATION_MS
    ) {
      durationMs = endForDuration - startedAtMs;
    }
    const stepRef = safeNested(data, 20, STEP_REF_KEYS);
    if (stepRef !== null) {
      if (stepRef.has(3)) {
        const linkedIdx = stepRef.get(3)?.[0];
        if (typeof linkedIdx === "number" && Number.isSafeInteger(linkedIdx) && linkedIdx >= 0) {
          genIdx = linkedIdx;
        }
      } else if (stepRef.has(2) || stepType === PLANNER_RESPONSE_STEP_TYPE) {
        genIdx = 0;
      }
    }
  } else {
    timestampMs = timestamp(nested(nested(data, 9, GEN_F9_KEYS), 4, TIMESTAMP_KEYS));
    const rawTtftMs = protobufDurationMs(safeNested(data, 11));
    const rawDecodeMs = protobufDurationMs(safeNested(data, 12));
    ttftMs = rawTtftMs;
    decodeMs = rawDecodeMs !== null && rawDecodeMs > 0 ? rawDecodeMs : null;
    if (rawTtftMs !== null && rawDecodeMs !== null) {
      const total = rawTtftMs + rawDecodeMs;
      durationMs = total > 0 && total <= MAX_CALL_DURATION_MS ? total : null;
    } else {
      durationMs = null;
    }
  }

  return {
    model: resolvedModel,
    modelId: numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : primaryUsage.modelId),
    timestampMs,
    ttftMs,
    decodeMs,
    durationMs,
    hasPrimaryUsage: primaryUsage !== undefined,
    genIdx,
    stepType,
    usages,
  };
}

function usageCandidates(sessionId, generations, steps, trajectoryTimestamp, fallbackTimestamp) {
  const records = [];
  const generationModels = new Map();
  for (let i = 0; i < generations.length; i += 1) {
    generationModels.set(generations[i].idx, generations[i].entry);
  }
  const linkedStepByGenIdx = new Map();
  for (let i = 0; i < steps.length; i += 1) {
    const entry = steps[i].entry;
    if (entry.genIdx === null) continue;
    const existing = linkedStepByGenIdx.get(entry.genIdx);
    const isPlanner = entry.stepType === PLANNER_RESPONSE_STEP_TYPE;
    const existingIsPlanner = existing?.stepType === PLANNER_RESPONSE_STEP_TYPE;
    if (
      existing === undefined ||
      (!existingIsPlanner && isPlanner) ||
      (existingIsPlanner === isPlanner &&
        entry.timestampMs !== null &&
        (existing.timestampMs === null || entry.timestampMs < existing.timestampMs))
    ) {
      linkedStepByGenIdx.set(entry.genIdx, entry);
    }
  }
  const hasExplicitStepGenRefs = steps.some((item) => item.entry.genIdx !== null);
  const sources = [
    ["step", steps],
    ["generation", generations],
  ];
  for (let s = 0; s < sources.length; s += 1) {
    const [source, entries] = sources[s];
    for (let index = 0; index < entries.length; index += 1) {
      const { idx, entry } = entries[index];
      const linkedStep = source === "generation" ? linkedStepByGenIdx.get(idx) : undefined;
      const usages = entry.usages;
      for (let usageIndex = 0; usageIndex < usages.length; usageIndex += 1) {
        const usage = usages[usageIndex];
        const modelId = usage.modelId || entry.modelId;
        const linkedGeneration =
          source === "step" && entry.genIdx !== null
            ? generationModels.get(entry.genIdx)
            : undefined;
        let legacyModelFallbackGen;
        if (source === "step" && !hasExplicitStepGenRefs && entry.genIdx === null) {
          const candidate = generationModels.get(idx);
          if (candidate !== undefined && candidate.usages.length === 0) {
            legacyModelFallbackGen = candidate;
          }
        }
        const modelSourceGen = linkedGeneration ?? legacyModelFallbackGen;
        const matches = (m) => modelId === 0 || m.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : modelSourceGen && matches(modelSourceGen)
              ? modelSourceGen.model
              : "";
        const outputTokens = Math.max(usage.outputField3, usage.reasoningField9 + usage.outputField10);
        const totals = {
          uncachedInputTokens: usage.uncachedInputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          outputTokens,
          reasoningTokens: Math.min(outputTokens, usage.reasoningField9),
        };
        if (
          totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            outputTokens ===
          0
        ) {
          continue;
        }
        const keys = [];
        if (usage.key11) keys.push("antigravity:11:" + usage.key11);
        if (usage.key12) keys.push("antigravity:12:" + usage.key12);
        if (usage.key7) keys.push("antigravity:7:" + usage.key7);
        const isPrimary = usageIndex === 0 && entry.hasPrimaryUsage;
        const resolvedTimestampMs =
          entry.timestampMs ?? linkedStep?.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp;
        const timestampQuality =
          entry.timestampMs !== null || typeof linkedStep?.timestampMs === "number"
            ? 2
            : trajectoryTimestamp !== null
              ? 1
              : 0;
        let resolvedTtftMs = null;
        let resolvedDecodeMs = null;
        let resolvedDurationMs = null;
        let timingQuality = 0;
        if (isPrimary) {
          if (source === "generation") {
            const hasDirectGenTiming =
              entry.ttftMs !== null || entry.decodeMs !== null || entry.durationMs !== null;
            if (hasDirectGenTiming) {
              resolvedTtftMs = entry.ttftMs;
              resolvedDecodeMs = entry.decodeMs;
              resolvedDurationMs = entry.durationMs;
              timingQuality = 3;
            } else if (
              linkedStep !== undefined &&
              (linkedStep.ttftMs !== null ||
                linkedStep.decodeMs !== null ||
                linkedStep.durationMs !== null)
            ) {
              resolvedTtftMs = linkedStep.ttftMs;
              resolvedDecodeMs = linkedStep.decodeMs;
              resolvedDurationMs = linkedStep.durationMs;
              timingQuality = 1;
            }
          } else {
            const hasLinkedGenTiming =
              linkedGeneration !== undefined &&
              (linkedGeneration.ttftMs !== null ||
                linkedGeneration.decodeMs !== null ||
                linkedGeneration.durationMs !== null);
            if (hasLinkedGenTiming) {
              resolvedTtftMs = linkedGeneration.ttftMs;
              resolvedDecodeMs = linkedGeneration.decodeMs;
              resolvedDurationMs = linkedGeneration.durationMs;
              timingQuality = 2;
            } else if (
              entry.ttftMs !== null ||
              entry.decodeMs !== null ||
              entry.durationMs !== null
            ) {
              resolvedTtftMs = entry.ttftMs;
              resolvedDecodeMs = entry.decodeMs;
              resolvedDurationMs = entry.durationMs;
              timingQuality = 1;
            }
          }
        }
        const record = {
          provider: "antigravity",
          sessionId,
          timestampMs: resolvedTimestampMs,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? ("antigravity:" + sessionId + ":" + source + ":" + index + ":" + usageIndex),
          ...(resolvedTtftMs !== null ? { ttftMs: resolvedTtftMs } : {}),
          ...(resolvedDecodeMs !== null && resolvedDecodeMs > 0
            ? { decodeMs: resolvedDecodeMs }
            : {}),
          ...(resolvedDurationMs !== null && resolvedDurationMs > 0
            ? { durationMs: resolvedDurationMs }
            : {}),
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality,
          timingQuality,
        });
      }
    }
  }
  return records;
}

function handleReadDb(req) {
  let db;
  let inTx = false;
  try {
    db = new DatabaseSync(req.filePath, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA busy_timeout = 100;");
    db.exec("BEGIN");
    inTx = true;
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    if (!tables.has("gen_metadata") && !tables.has("steps")) {
      db.exec("COMMIT");
      inTx = false;
      return { status: "ok", data: null };
    }

    const generations = [];
    if (tables.has("gen_metadata")) {
      const stmt = db.prepare("SELECT idx, data FROM gen_metadata");
      for (const row of stmt.iterate()) {
        if (typeof row.idx !== "number") throw new Error("Invalid Antigravity generation idx");
        generations.push({
          idx: row.idx,
          entry: metadata(blob(row.data), false, null),
        });
      }
      generations.sort((a, b) => a.idx - b.idx);
    }

    let trajectoryTimestamp = null;
    if (tables.has("trajectory_metadata_blob")) {
      const stmt = db.prepare("SELECT data FROM trajectory_metadata_blob");
      for (const row of stmt.iterate()) {
        if (trajectoryTimestamp === null) {
          trajectoryTimestamp = timestamp(
            nested(fields(blob(row.data), TRAJ_ROOT_KEYS), 2, TIMESTAMP_KEYS),
          );
        }
      }
    }

    const steps = [];
    if (tables.has("steps")) {
      const stepColumns = db.prepare("PRAGMA table_info(steps)").all();
      const hasType = stepColumns.some((col) => col.name === "step_type");
      const stmt = db.prepare(
        hasType
          ? "SELECT idx, step_type, metadata AS data FROM steps WHERE metadata IS NOT NULL"
          : "SELECT idx, NULL AS step_type, metadata AS data FROM steps WHERE metadata IS NOT NULL",
      );
      for (const row of stmt.iterate()) {
        if (typeof row.idx !== "number") throw new Error("Invalid Antigravity step idx");
        const stepType = typeof row.step_type === "number" ? row.step_type : null;
        steps.push({
          idx: row.idx,
          entry: metadata(blob(row.data), true, stepType),
        });
      }
      steps.sort((a, b) => a.idx - b.idx);
    }

    db.exec("COMMIT");
    inTx = false;

    const modelVotes = new Map();
    for (let i = 0; i < generations.length; i += 1) {
      const entry = generations[i].entry;
      if (entry.modelId > 0 && isConcreteModel(entry.model)) {
        recordModelVote(modelVotes, entry.modelId, entry.model);
      }
    }
    for (let i = 0; i < steps.length; i += 1) {
      const entry = steps[i].entry;
      if (entry.modelId > 0 && isConcreteModel(entry.model)) {
        recordModelVote(modelVotes, entry.modelId, entry.model);
      }
    }

    return {
      status: "ok",
      data: {
        candidates: usageCandidates(
          req.sessionId,
          generations,
          steps,
          trajectoryTimestamp,
          req.fallbackTimestamp,
        ),
        models: finalizeModelVotes(modelVotes),
      },
    };
  } catch (error) {
    if (db !== undefined && inTx) {
      try {
        db.exec("ROLLBACK");
      } catch {}
    }
    return {
      status: "error",
      message: String(error && error.message ? error.message : error),
    };
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {}
    }
  }
}

parentPort.on("message", (message) => {
  const { id, task } = message;
  const result = handleReadDb(task);
  parentPort.postMessage({ id, result });
});
`;

interface PendingTask {
  readonly id: number;
  readonly task: WorkerReadAntigravityDbRequest;
  readonly resolve: (result: WorkerReadAntigravityDbResult | null) => void;
}

interface WorkerSlot {
  readonly worker: NodeWorkerThreads.Worker;
  busy: boolean;
  currentTask: PendingTask | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

function defaultPoolSize(): number {
  const parallelism =
    typeof NodeOS.availableParallelism === "function"
      ? NodeOS.availableParallelism()
      : NodeOS.cpus().length;
  return Math.max(MIN_WORKER_THREADS, Math.min(MAX_WORKER_THREADS, Math.floor(parallelism / 2)));
}

function sanitizeWorkerExecArgv(): string[] {
  const filtered: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--input-type") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--input-type=")) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

class AntigravityUsageWorkerPool {
  private readonly maxWorkers: number;
  private readonly slots = new Set<WorkerSlot>();
  private readonly queue: Array<PendingTask> = [];
  private nextId = 1;
  private workersDisabled = false;

  constructor(maxWorkers = defaultPoolSize()) {
    this.maxWorkers = Math.max(1, Math.min(MAX_WORKER_THREADS, maxWorkers));
  }

  get concurrency(): number {
    return this.maxWorkers;
  }

  run(task: WorkerReadAntigravityDbRequest): Promise<WorkerReadAntigravityDbResult | null> {
    if (this.workersDisabled) {
      return Promise.resolve(null);
    }
    return new Promise<WorkerReadAntigravityDbResult | null>((resolve) => {
      const pending: PendingTask = {
        id: this.nextId++,
        task,
        resolve,
      };
      this.queue.push(pending);
      this.pump();
    });
  }

  async shutdown(): Promise<void> {
    while (this.queue.length > 0) {
      this.queue.shift()!.resolve(null);
    }
    const terminations: Array<Promise<number>> = [];
    for (const slot of this.slots) {
      if (slot.idleTimer !== null) {
        clearTimeout(slot.idleTimer);
        slot.idleTimer = null;
      }
      if (slot.currentTask !== null) {
        slot.currentTask.resolve(null);
        slot.currentTask = null;
      }
      terminations.push(slot.worker.terminate().catch(() => 0));
    }
    this.slots.clear();
    await Promise.all(terminations);
  }

  private pump(): void {
    while (this.queue.length > 0) {
      let slot = this.findIdleSlot();
      if (slot === null && this.slots.size < this.maxWorkers) {
        slot = this.spawnSlot();
      }
      if (slot === null) {
        if (this.workersDisabled) {
          while (this.queue.length > 0) {
            this.queue.shift()!.resolve(null);
          }
        }
        return;
      }
      const next = this.queue.shift()!;
      this.dispatch(slot, next);
    }
  }

  private findIdleSlot(): WorkerSlot | null {
    for (const slot of this.slots) {
      if (!slot.busy) return slot;
    }
    return null;
  }

  private spawnSlot(): WorkerSlot | null {
    let worker: NodeWorkerThreads.Worker;
    try {
      worker = new NodeWorkerThreads.Worker(WORKER_SCRIPT, {
        eval: true,
        execArgv: sanitizeWorkerExecArgv(),
      });
    } catch {
      this.workersDisabled = true;
      return null;
    }
    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentTask: null,
      idleTimer: null,
    };
    this.slots.add(slot);

    worker.on("message", (msg: { readonly id: number; readonly result: WorkerRawResult }) => {
      const task = slot.currentTask;
      slot.currentTask = null;
      slot.busy = false;
      if (task !== null && task.id === msg.id) {
        if (msg.result.status === "ok") {
          task.resolve({
            status: "ok",
            data:
              msg.result.data === null || msg.result.data === undefined
                ? null
                : {
                    candidates: msg.result.data.candidates,
                    models: new Map(msg.result.data.models),
                  },
          });
        } else {
          task.resolve({
            status: "error",
            message: msg.result.message ?? "Antigravity database worker decode failed",
          });
        }
      }
      if (!slot.busy) {
        worker.unref();
      }
      this.scheduleIdleShutdown(slot);
      this.pump();
    });

    const onWorkerFailure = () => {
      this.evictSlot(slot);
      this.pump();
    };
    worker.on("error", onWorkerFailure);
    worker.on("exit", onWorkerFailure);
    // Unref AFTER attaching listeners so an idle pool never keeps Node/tests alive.
    worker.unref();

    return slot;
  }

  private dispatch(slot: WorkerSlot, pending: PendingTask): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    slot.busy = true;
    slot.currentTask = pending;
    slot.worker.ref();
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads Worker.postMessage has no targetOrigin parameter.
      slot.worker.postMessage({ id: pending.id, task: pending.task });
    } catch {
      slot.currentTask = null;
      slot.busy = false;
      slot.worker.unref();
      pending.resolve(null);
      this.evictSlot(slot);
    }
  }

  private scheduleIdleShutdown(slot: WorkerSlot): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
    }
    slot.idleTimer = setTimeout(() => {
      if (!slot.busy && this.slots.has(slot)) {
        this.evictSlot(slot);
      }
    }, IDLE_TERMINATE_MS);
    slot.idleTimer.unref();
  }

  private evictSlot(slot: WorkerSlot): void {
    if (!this.slots.delete(slot)) return;
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    const task = slot.currentTask;
    slot.currentTask = null;
    slot.busy = false;
    if (task !== null) {
      task.resolve(null);
    }
    void slot.worker.terminate().catch(() => undefined);
  }
}

let sharedPool: AntigravityUsageWorkerPool | null = null;

function getSharedPool(): AntigravityUsageWorkerPool {
  if (sharedPool === null) {
    sharedPool = new AntigravityUsageWorkerPool();
  }
  return sharedPool;
}

export function getAntigravityUsageWorkerConcurrency(): number {
  return getSharedPool().concurrency;
}

export function readAntigravityDbWithWorker(
  request: WorkerReadAntigravityDbRequest,
): Promise<WorkerReadAntigravityDbResult | null> {
  return getSharedPool().run(request);
}

export async function shutdownAntigravityUsageWorkerPool(): Promise<void> {
  if (sharedPool === null) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.shutdown();
}
