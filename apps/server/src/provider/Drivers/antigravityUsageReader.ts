// @effect-diagnostics nodeBuiltinImport:off - Effect's File.Info has no ctime, which the cache fingerprint needs; direct node:sqlite and dirent walks avoid per-file worker spawns.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import type { TurnTokenUsage } from "@prismux/core-contracts";
import type { UsageRecord } from "@prismux/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ANTIGRAVITY_RUNTIME_DATA_SUBDIRS,
  antigravityManagedPath,
  antigravityManagedRuntimePath,
  antigravityProfileRoot,
} from "../acp/AntigravityProfilePaths.ts";
import {
  ANTIGRAVITY_MODEL_IDS,
  type AntigravityModelVoteBucket,
  antigravityRateModel,
  isConcreteAntigravityModel,
  normalizeAntigravityModelName,
  pickAntigravityMajorityModel,
  recordAntigravityModelVote,
} from "./antigravityModelCatalog.ts";
import {
  getAntigravityUsageWorkerConcurrency,
  readAntigravityDbWithWorker,
  type AntigravityDecodedDatabase,
  type AntigravityUsageCandidate,
} from "./antigravityUsageWorker.ts";

export { antigravityRateModel };

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const GEN_ROOT_KEYS: ReadonlySet<number> = new Set([1]);
const GEN_DATA_KEYS: ReadonlySet<number> = new Set([3, 4, 9, 11, 12, 17, 19, 21]);
const STEP_DATA_KEYS: ReadonlySet<number> = new Set([1, 6, 7, 8, 9, 20, 24, 28]);
const USAGE_KEYS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const RETRY_KEYS: ReadonlySet<number> = new Set([2]);
const STEP_MODEL_KEYS: ReadonlySet<number> = new Set([1, 8, 12]);
const STEP_REF_KEYS: ReadonlySet<number> = new Set([2, 3]);
const TIMESTAMP_KEYS: ReadonlySet<number> = new Set([1, 2]);
const GEN_F9_KEYS: ReadonlySet<number> = new Set([4]);
const TRAJ_ROOT_KEYS: ReadonlySet<number> = new Set([2]);

function fields(bytes: Uint8Array, allowedKeys?: ReadonlySet<number>): Fields {
  let offset = 0;
  const len = bytes.length;
  const result: Fields = new Map();
  const varint = (): number | bigint => {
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
        return big > BigInt(Number.MAX_SAFE_INTEGER) ? big : Number(big);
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

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number, allowedKeys?: ReadonlySet<number>) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, allowedKeys);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : UTF8_DECODER.decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

const MAX_CALL_DURATION_MS = 60 * 60 * 1000;
/** Antigravity `steps.step_type` for the planner LLM response step directly paired with `gen_metadata`. */
const PLANNER_RESPONSE_STEP_TYPE = 15;

const safeNested = (
  value: Fields,
  key: number,
  allowedKeys?: ReadonlySet<number>,
): Fields | null => {
  const bytes = bytesAt(value, key);
  if (bytes === undefined || bytes.length === 0) return null;
  try {
    return fields(bytes, allowedKeys);
  } catch {
    return null;
  }
};

/** Decode a `google.protobuf.Duration` (`{ 1: seconds, 2: nanos }`) into milliseconds. */
const protobufDurationMs = (value: Fields | null): number | null => {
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

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

const modelName = normalizeAntigravityModelName;
const isConcreteModel = isConcreteAntigravityModel;

interface DecodedUsageFields {
  readonly modelId: number;
  readonly uncachedInputTokens: number;
  readonly outputField3: number;
  readonly cacheCreationTokens: number;
  readonly cachedInputTokens: number;
  readonly reasoningField9: number;
  readonly outputField10: number;
  readonly key11: string;
  readonly key12: string;
  readonly key7: string;
}

function decodeUsageFields(usageBytes: Uint8Array): DecodedUsageFields {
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

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  ttftMs: number | null;
  decodeMs: number | null;
  durationMs: number | null;
  hasPrimaryUsage: boolean;
  /** For `steps` rows, the linked `gen_metadata.idx` encoded in `metadata.f20.f3` (proto3 default 0). */
  genIdx: number | null;
  /** For `steps` rows, `steps.step_type` when the column exists. */
  stepType: number | null;
  usages: DecodedUsageFields[];
}

function metadata(bytes: Uint8Array, step: boolean, stepType: number | null = null): Metadata {
  const root = fields(bytes, step ? STEP_DATA_KEYS : GEN_ROOT_KEYS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_DATA_KEYS);
  const model = step ? nested(data, 24, STEP_MODEL_KEYS) : data;
  const usageBytes = bytesAt(data, step ? 9 : 4);
  const primaryUsage = usageBytes === undefined ? undefined : decodeUsageFields(usageBytes);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_KEYS), 2);
    if (retryUsage !== undefined) usages.push(decodeUsageFields(retryUsage));
  }
  const nameA = modelName(textAt(model, step ? 12 : 19));
  const nameB = modelName(textAt(model, step ? 8 : 21));
  let resolvedModel = "";
  if (isConcreteModel(nameA)) resolvedModel = nameA;
  else if (isConcreteModel(nameB)) resolvedModel = nameB;
  else if (nameA && !/^model[_-]/.test(nameA)) resolvedModel = nameA;
  else if (nameB && !/^model[_-]/.test(nameB)) resolvedModel = nameB;

  let timestampMs: number | null;
  let ttftMs: number | null = null;
  let decodeMs: number | null = null;
  let durationMs: number | null = null;
  let genIdx: number | null = null;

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
        // Proto3 omits default varint value 0 (`f20.f3 = 0` for GEN 0).
        genIdx = 0;
      }
    }
  } else {
    timestampMs = timestamp(nested(nested(data, 9, GEN_F9_KEYS), 4, TIMESTAMP_KEYS));
    // Antigravity `gen_metadata.data -> f1` stores `google.protobuf.Duration` TTFT at field 11
    // and post-TTFT streaming/decode duration at field 12. Keep `decodeMs` distinct so single-missing
    // f11 or f12 never fabricates `durationMs = ttftMs` or subtracts TTFT from raw `f12`.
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
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : primaryUsage.modelId),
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

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

type UsageCandidate = AntigravityUsageCandidate;

class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  // Link each `gen_metadata.idx` to its corresponding planner response step (`step_type = 15`),
  // falling back to the earliest step referencing `genIdx`, so generations without `f9.f4`
  // receive their exact per-call timestamp (and step timing fallback if `f11`/`f12` are absent).
  const linkedStepByGenIdx = new Map<number, Metadata>();
  for (const { entry } of steps) {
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
  const hasExplicitStepGenRefs = steps.some(({ entry }) => entry.genIdx !== null);
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      const linkedStep = source === "generation" ? linkedStepByGenIdx.get(idx) : undefined;
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = usage.modelId || entry.modelId;
        const linkedGeneration =
          source === "step" && entry.genIdx !== null
            ? generationModels.get(entry.genIdx)
            : undefined;
        // Legacy synthetic DBs without `f20` references and usage-less `gen_metadata` rows
        // still map model name by index, but NEVER borrow timing across mismatched `steps.idx`.
        const legacyModelFallbackGen =
          source === "step" && !hasExplicitStepGenRefs && entry.genIdx === null
            ? (() => {
                const candidate = generationModels.get(idx);
                return candidate !== undefined && candidate.usages.length === 0
                  ? candidate
                  : undefined;
              })()
            : undefined;
        const modelSourceGen = linkedGeneration ?? legacyModelFallbackGen;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (m: Metadata) => modelId === 0 || m.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : modelSourceGen && matches(modelSourceGen)
              ? modelSourceGen.model
              : "";
        const outputTokens = Math.max(
          usage.outputField3,
          usage.reasoningField9 + usage.outputField10,
        );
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
        )
          continue;
        const keys: string[] = [];
        if (usage.key11) keys.push(`antigravity:11:${usage.key11}`);
        if (usage.key12) keys.push(`antigravity:12:${usage.key12}`);
        if (usage.key7) keys.push(`antigravity:7:${usage.key7}`);
        const isPrimary = usageIndex === 0 && entry.hasPrimaryUsage;
        const resolvedTimestampMs =
          entry.timestampMs ?? linkedStep?.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp;
        const timestampQuality =
          entry.timestampMs !== null || typeof linkedStep?.timestampMs === "number"
            ? 2
            : trajectoryTimestamp !== null
              ? 1
              : 0;
        let resolvedTtftMs: number | null = null;
        let resolvedDecodeMs: number | null = null;
        let resolvedDurationMs: number | null = null;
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
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: resolvedTimestampMs,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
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

/** Direct synchronous SQLite fallback when the pooled worker is unavailable (also used for parity tests). */
export function readAntigravityDatabaseDirect(
  filePath: string,
  sessionId: string,
  fallbackTimestamp: number,
): AntigravityDecodedDatabase | null {
  let db: NodeSqlite.DatabaseSync | undefined;
  let inTx = false;
  try {
    db = new NodeSqlite.DatabaseSync(filePath, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA busy_timeout = 100;");
    db.exec("BEGIN");
    inTx = true;
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row["name"]),
    );
    if (!tables.has("gen_metadata") && !tables.has("steps")) {
      db.exec("COMMIT");
      inTx = false;
      return null;
    }

    const generations: Array<{ idx: number; entry: Metadata }> = [];
    if (tables.has("gen_metadata")) {
      const stmt = db.prepare("SELECT idx, data FROM gen_metadata");
      for (const row of stmt.iterate() as IterableIterator<{
        readonly idx: unknown;
        readonly data: unknown;
      }>) {
        if (typeof row.idx !== "number") throw new Error("Invalid Antigravity generation idx");
        generations.push({
          idx: row.idx,
          entry: metadata(blob(row.data), false, null),
        });
      }
      generations.sort((a, b) => a.idx - b.idx);
    }

    let trajectoryTimestamp: number | null = null;
    if (tables.has("trajectory_metadata_blob")) {
      const stmt = db.prepare("SELECT data FROM trajectory_metadata_blob");
      for (const row of stmt.iterate() as IterableIterator<{ readonly data: unknown }>) {
        if (trajectoryTimestamp === null) {
          trajectoryTimestamp = timestamp(
            nested(fields(blob(row.data), TRAJ_ROOT_KEYS), 2, TIMESTAMP_KEYS),
          );
        }
      }
    }

    const steps: Array<{ idx: number; entry: Metadata }> = [];
    if (tables.has("steps")) {
      const stepColumns = db.prepare("PRAGMA table_info(steps)").all();
      const hasType = stepColumns.some((col) => col["name"] === "step_type");
      const stmt = db.prepare(
        hasType
          ? "SELECT idx, step_type, metadata AS data FROM steps WHERE metadata IS NOT NULL"
          : "SELECT idx, NULL AS step_type, metadata AS data FROM steps WHERE metadata IS NOT NULL",
      );
      for (const row of stmt.iterate() as IterableIterator<{
        readonly idx: unknown;
        readonly step_type?: unknown;
        readonly data: unknown;
      }>) {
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

    const modelVotes = new Map<number, Map<string, AntigravityModelVoteBucket>>();
    for (const { entry } of generations) {
      if (entry.modelId > 0 && isConcreteModel(entry.model)) {
        recordAntigravityModelVote(modelVotes, entry.modelId, entry.model);
      }
    }
    for (const { entry } of steps) {
      if (entry.modelId > 0 && isConcreteModel(entry.model)) {
        recordAntigravityModelVote(modelVotes, entry.modelId, entry.model);
      }
    }
    const models = new Map<number, string | null>();
    for (const [id, counts] of modelVotes) {
      models.set(id, pickAntigravityMajorityModel(counts));
    }
    return {
      candidates: usageCandidates(
        sessionId,
        generations,
        steps,
        trajectoryTimestamp,
        fallbackTimestamp,
      ),
      models,
    };
  } catch (cause) {
    if (db !== undefined && inTx) {
      try {
        db.exec("ROLLBACK");
      } catch {}
    }
    throw cause;
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {}
    }
  }
}

async function decodeDatabaseFast(
  filePath: string,
  sessionId: string,
  fallbackTimestamp: number,
): Promise<AntigravityDecodedDatabase | null> {
  const workerResult = await readAntigravityDbWithWorker({
    filePath,
    sessionId,
    fallbackTimestamp,
  });
  if (workerResult !== null) {
    if (workerResult.status === "ok") {
      return workerResult.data;
    }
    throw new AntigravityDatabaseDecodeError({
      path: filePath,
      cause: new Error(workerResult.message),
    });
  }
  try {
    return readAntigravityDatabaseDirect(filePath, sessionId, fallbackTimestamp);
  } catch (cause) {
    throw new AntigravityDatabaseDecodeError({ path: filePath, cause });
  }
}

const ANTIGRAVITY_CACHE_MAX_ENTRIES = 4_096;
const ANTIGRAVITY_STAT_CONCURRENCY = 32;
const ANTIGRAVITY_UNION_YIELD_INTERVAL = 4_096;
// Slack preserves databases whose file mtime lags behind internal generation/trajectory timestamps.
const ANTIGRAVITY_MTIME_SLACK_MS = 24 * 60 * 60 * 1000;

export const ANTIGRAVITY_DISK_CACHE_VERSION = 3;

export interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: AntigravityDecodedDatabase | null;
}

interface SnapshotMemo {
  readonly sinceMs: number;
  readonly revision: number;
  readonly signature: string;
  readonly result: {
    readonly files: ReadonlyArray<{
      readonly root: string;
      readonly path: string;
      readonly records: ReadonlyArray<UsageRecord>;
    }>;
    readonly errors: ReadonlyArray<string>;
  };
}

const cacheSnapshotMemos = new WeakMap<Map<string, CachedDatabase>, SnapshotMemo>();
const cacheRevisions = new WeakMap<Map<string, CachedDatabase>, number>();

function bumpCacheRevision(cache: Map<string, CachedDatabase>): void {
  cacheRevisions.set(cache, (cacheRevisions.get(cache) ?? 0) + 1);
  cacheSnapshotMemos.delete(cache);
}

export function getAntigravityUsageCacheRevision(cache: Map<string, CachedDatabase>): number {
  return cacheRevisions.get(cache) ?? 0;
}

class BoundedLruAntigravityUsageCache extends Map<string, CachedDatabase> {
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    super();
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  override get(key: string): CachedDatabase | undefined {
    const value = super.get(key);
    if (value !== undefined) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }

  override set(key: string, value: CachedDatabase): this {
    if (super.has(key)) {
      super.delete(key);
    } else if (this.size >= this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) {
        super.delete(oldestKey);
      }
    }
    super.set(key, value);
    bumpCacheRevision(this);
    return this;
  }

  override delete(key: string): boolean {
    const removed = super.delete(key);
    if (removed) bumpCacheRevision(this);
    return removed;
  }

  override clear(): void {
    if (this.size > 0) {
      super.clear();
      bumpCacheRevision(this);
    }
  }
}

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; bounded LRU caps RAM growth. */
export const makeAntigravityUsageCache = (
  maxEntries = ANTIGRAVITY_CACHE_MAX_ENTRIES,
): Map<string, CachedDatabase> => new BoundedLruAntigravityUsageCache(maxEntries);

/** Compact JSON serializer for persisting Antigravity parsed DB entries across restarts. */
export function serializeAntigravityUsageCache(cache: ReadonlyMap<string, CachedDatabase>): string {
  const models: string[] = [];
  const modelIndex = new Map<string, number>();
  const sessions: string[] = [];
  const sessionIndex = new Map<string, number>();
  const intern = (table: string[], index: Map<string, number>, value: string): number => {
    const existing = index.get(value);
    if (existing !== undefined) return existing;
    const next = table.length;
    table.push(value);
    index.set(value, next);
    return next;
  };

  const entries: Record<string, unknown> = {};
  const stripKeyPrefix = (key: string) =>
    key.startsWith("antigravity:") ? key.slice("antigravity:".length) : key;
  for (const [canonicalPath, cached] of cache) {
    if (cached.data === null) {
      entries[canonicalPath] = { f: cached.fingerprint, d: null };
      continue;
    }
    const serializedCandidates = cached.data.candidates.map((cand) => {
      const r = cand.record;
      const t = r.totals;
      const dedupeEncoded = cand.keys.length > 0 && r.dedupeKey === cand.keys[0] ? 0 : r.dedupeKey;
      const compactKeys = cand.keys.map(stripKeyPrefix);
      return [
        r.timestampMs,
        intern(models, modelIndex, r.model),
        intern(sessions, sessionIndex, r.sessionId),
        t.uncachedInputTokens,
        t.cachedInputTokens,
        t.cacheCreationTokens,
        t.outputTokens,
        t.reasoningTokens,
        dedupeEncoded,
        r.ttftMs ?? null,
        r.durationMs ?? null,
        cand.modelId,
        cand.modelQuality,
        compactKeys,
        cand.timestampQuality,
        cand.timingQuality,
        r.decodeMs ?? null,
      ];
    });
    const serializedModels: Array<[number, string | null]> = [];
    for (const [id, name] of cached.data.models) {
      serializedModels.push([id, name]);
    }
    entries[canonicalPath] = {
      f: cached.fingerprint,
      d: {
        m: serializedModels,
        c: serializedCandidates,
      },
    };
  }

  return JSON.stringify({
    v: ANTIGRAVITY_DISK_CACHE_VERSION,
    models,
    sessions,
    entries,
  });
}

/** Hydrates persisted Antigravity DB cache entries into `cache` without overwriting live entries. */
export function hydrateAntigravityUsageCache(
  raw: string,
  cache: Map<string, CachedDatabase>,
): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (typeof parsed !== "object" || parsed === null) return 0;
  const doc = parsed as Record<string, unknown>;
  if (doc.v !== ANTIGRAVITY_DISK_CACHE_VERSION) return 0;
  if (!Array.isArray(doc.models) || !Array.isArray(doc.sessions)) return 0;
  if (typeof doc.entries !== "object" || doc.entries === null) return 0;

  const modelTable = doc.models;
  const sessionTable = doc.sessions;
  if (
    !modelTable.every((item): item is string => typeof item === "string") ||
    !sessionTable.every((item): item is string => typeof item === "string")
  ) {
    return 0;
  }

  const prevRevision = getAntigravityUsageCacheRevision(cache);
  let loaded = 0;
  for (const [canonicalPath, rawEntry] of Object.entries(doc.entries as Record<string, unknown>)) {
    if (cache.has(canonicalPath)) continue;
    if (typeof rawEntry !== "object" || rawEntry === null) continue;
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.f !== "string") continue;
    if (entry.d === null) {
      cache.set(canonicalPath, { fingerprint: entry.f, data: null });
      loaded += 1;
      continue;
    }
    if (typeof entry.d !== "object" || entry.d === null) continue;
    const dataObj = entry.d as Record<string, unknown>;
    if (!Array.isArray(dataObj.m) || !Array.isArray(dataObj.c)) continue;

    const learnedModels = new Map<number, string | null>();
    let valid = true;
    for (const pair of dataObj.m) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "number" ||
        (pair[1] !== null && typeof pair[1] !== "string")
      ) {
        valid = false;
        break;
      }
      learnedModels.set(pair[0], pair[1]);
    }
    if (!valid) continue;

    const candidates: UsageCandidate[] = [];
    for (const row of dataObj.c) {
      if (!Array.isArray(row) || row.length < 16) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIdx,
        sessionIdx,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        dedupeKey,
        ttftMs,
        durationMs,
        modelId,
        modelQuality,
        keys,
        timestampQuality,
        timingQuality,
        decodeMs = null,
      ] = row;
      if (
        typeof timestampMs !== "number" ||
        typeof modelIdx !== "number" ||
        typeof sessionIdx !== "number" ||
        typeof uncachedInputTokens !== "number" ||
        typeof cachedInputTokens !== "number" ||
        typeof cacheCreationTokens !== "number" ||
        typeof outputTokens !== "number" ||
        typeof reasoningTokens !== "number" ||
        (dedupeKey !== 0 && dedupeKey !== null && typeof dedupeKey !== "string") ||
        (ttftMs !== null && typeof ttftMs !== "number") ||
        (durationMs !== null && typeof durationMs !== "number") ||
        (decodeMs !== null && typeof decodeMs !== "number") ||
        typeof modelId !== "number" ||
        typeof modelQuality !== "number" ||
        !Array.isArray(keys) ||
        !keys.every((k): k is string => typeof k === "string") ||
        typeof timestampQuality !== "number" ||
        typeof timingQuality !== "number"
      ) {
        valid = false;
        break;
      }
      const model = modelTable[modelIdx];
      const sessionId = sessionTable[sessionIdx];
      if (model === undefined || sessionId === undefined) {
        valid = false;
        break;
      }
      const restoredKeys = keys.map((k) => (k.startsWith("antigravity:") ? k : `antigravity:${k}`));
      const restoredDedupeKey = dedupeKey === 0 ? (restoredKeys[0] ?? null) : dedupeKey;
      candidates.push({
        record: {
          provider: "antigravity",
          sessionId,
          timestampMs,
          model,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: restoredDedupeKey,
          ...(ttftMs !== null ? { ttftMs } : {}),
          ...(decodeMs !== null && decodeMs > 0 ? { decodeMs } : {}),
          ...(durationMs !== null && durationMs > 0 ? { durationMs } : {}),
        },
        modelId,
        modelQuality,
        keys: restoredKeys,
        timestampQuality,
        timingQuality,
      });
    }
    if (!valid) continue;

    cache.set(canonicalPath, {
      fingerprint: entry.f,
      data: { candidates, models: learnedModels },
    });
    loaded += 1;
  }

  // Hydrating from disk should not mark the cache dirty for immediate re-serialization.
  cacheRevisions.set(cache, prevRevision);
  return loaded;
}

// Measured ~3x faster than `fs.promises.stat` across hundreds of files on Windows/macOS.
const statFile = NodeUtil.promisify(NodeFS.stat);

interface DiscoveredDbTarget {
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
  readonly hasWal: boolean;
}

interface StatCandidateResult {
  readonly canonical: string;
  readonly fingerprint: string;
  readonly mtimeMs: number;
  readonly skippedOld: boolean;
}

async function discoverAntigravityDbTargets(roots: readonly string[]): Promise<{
  readonly targets: readonly DiscoveredDbTarget[];
  readonly walkErrors: readonly string[];
}> {
  const targets: DiscoveredDbTarget[] = [];
  const walkErrors: string[] = [];

  const walk = async (directory: string, root: string): Promise<void> => {
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(directory, { withFileTypes: true });
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") walkErrors.push(directory);
      return;
    }
    const dirCanonical = await NodeFSP.realpath(directory).catch(() => directory);
    const walNames = new Set<string>();
    for (let i = 0; i < entries.length; i += 1) {
      const name = entries[i]!.name;
      if (name.endsWith(".db-wal")) walNames.add(name);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, root);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".db")) {
          targets.push({
            root,
            path: fullPath,
            canonical: NodePath.join(dirCanonical, entry.name),
            hasWal: walNames.has(`${entry.name}-wal`),
          });
        }
      } else {
        // Unknown dirent type (e.g. certain virtual/network mounts): inspect with lstat once.
        try {
          const info = await NodeFSP.lstat(fullPath);
          if (info.isSymbolicLink()) continue;
          if (info.isDirectory()) {
            await walk(fullPath, root);
          } else if (info.isFile() && entry.name.endsWith(".db")) {
            targets.push({
              root,
              path: fullPath,
              canonical: NodePath.join(dirCanonical, entry.name),
              hasWal: walNames.has(`${entry.name}-wal`),
            });
          }
        } catch {
          if (entry.name.endsWith(".db")) {
            targets.push({
              root,
              path: fullPath,
              canonical: NodePath.join(dirCanonical, entry.name),
              hasWal: walNames.has(`${entry.name}-wal`),
            });
          }
        }
      }
    }
  };

  for (const root of roots) {
    await walk(root, root);
  }
  return { targets, walkErrors };
}

async function statDbTarget(
  target: DiscoveredDbTarget,
  sinceMs: number,
): Promise<StatCandidateResult | { readonly error: true }> {
  try {
    const mainStatPromise = statFile(target.path);
    const walStatPromise = target.hasWal
      ? statFile(`${target.path}-wal`).catch(() => null)
      : Promise.resolve(null);
    const [mainStat, walStat] = await Promise.all([mainStatPromise, walStatPromise]);
    const effectiveMtimeMs = Math.max(mainStat.mtimeMs, walStat !== null ? walStat.mtimeMs : 0);
    const skippedOld = sinceMs > 0 && effectiveMtimeMs + ANTIGRAVITY_MTIME_SLACK_MS < sinceMs;
    const mainPart = `${mainStat.size}:${mainStat.mtimeMs}:${mainStat.ctimeMs}`;
    const walPart =
      walStat !== null ? `${walStat.size}:${walStat.mtimeMs}:${walStat.ctimeMs}` : "-";
    return {
      canonical: target.canonical,
      fingerprint: `${mainPart}/${walPart}`,
      mtimeMs: mainStat.mtimeMs,
      skippedOld,
    };
  } catch {
    return { error: true };
  }
}

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: Map<string, CachedDatabase>,
) {
  // Keep Effect service requirements compatible with callers expecting FileSystem | Path.
  yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;

  const { targets, walkErrors } = yield* Effect.promise(() => discoverAntigravityDbTargets(roots));

  // Stat & canonicalize all discovered `.db` files concurrently while preserving deterministic walk order.
  const statResults: Array<StatCandidateResult | { readonly error: true } | undefined> = Array.from(
    { length: targets.length },
  );
  if (targets.length > 0) {
    yield* Effect.promise(async () => {
      const queue = targets.entries();
      const worker = async (): Promise<void> => {
        for (const [index, target] of queue) {
          statResults[index] = await statDbTarget(target, sinceMs);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(ANTIGRAVITY_STAT_CONCURRENCY, targets.length) }, worker),
      );
    });
  }

  const errors: string[] = [...walkErrors];
  const visited = new Set<string>();

  interface PlannedDbEntry {
    readonly root: string;
    readonly path: string;
    readonly canonical: string;
    readonly fingerprint: string;
    readonly mtimeMs: number;
    data: AntigravityDecodedDatabase | null | undefined;
    failed: boolean;
  }

  const planned: PlannedDbEntry[] = [];
  const misses: PlannedDbEntry[] = [];

  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    const stat = statResults[index];
    if (stat === undefined || "error" in stat) {
      errors.push(target.path);
      continue;
    }
    if (visited.has(stat.canonical)) continue;
    visited.add(stat.canonical);
    if (stat.skippedOld) continue;

    const cached = cache?.get(stat.canonical);
    if (cached !== undefined && cached.fingerprint === stat.fingerprint) {
      planned.push({
        root: target.root,
        path: target.path,
        canonical: stat.canonical,
        fingerprint: stat.fingerprint,
        mtimeMs: stat.mtimeMs,
        data: cached.data,
        failed: false,
      });
    } else {
      const entry: PlannedDbEntry = {
        root: target.root,
        path: target.path,
        canonical: stat.canonical,
        fingerprint: stat.fingerprint,
        mtimeMs: stat.mtimeMs,
        data: undefined,
        failed: false,
      };
      planned.push(entry);
      misses.push(entry);
    }
  }

  if (cache !== undefined) {
    for (const key of cache.keys()) if (!visited.has(key)) cache.delete(key);
  }

  // Zero-change fast path: when every discovered DB hit cache and the snapshot matches the last run,
  // skip re-running union-find over tens of thousands of unchanged candidates.
  const buildSnapshotSignature = (): string => {
    const parts: string[] = [];
    for (const entry of planned) {
      parts.push(`${entry.root}\0${entry.path}\0${entry.fingerprint}`);
    }
    if (errors.length > 0) {
      parts.push(`\x01ERR:${errors.join("\0")}`);
    }
    return parts.join("\n");
  };

  if (cache !== undefined && misses.length === 0) {
    const memo = cacheSnapshotMemos.get(cache);
    const currentRevision = getAntigravityUsageCacheRevision(cache);
    if (memo !== undefined && memo.sinceMs === sinceMs && memo.revision === currentRevision) {
      const signature = buildSnapshotSignature();
      if (memo.signature === signature) {
        return {
          files: memo.result.files.map((file) => ({
            root: file.root,
            path: file.path,
            records: [...file.records],
          })),
          errors: [...memo.result.errors],
        };
      }
    }
  }

  // Decode all cache-miss DBs in parallel across the persistent SQLite/protobuf worker pool.
  if (misses.length > 0) {
    const concurrency = Math.max(1, getAntigravityUsageWorkerConcurrency());
    yield* Effect.promise(async () => {
      const queue = misses.values();
      const worker = async (): Promise<void> => {
        for (const miss of queue) {
          try {
            const decoded = await decodeDatabaseFast(
              miss.path,
              pathService.basename(miss.path, ".db"),
              miss.mtimeMs,
            );
            miss.data = decoded;
          } catch {
            miss.failed = true;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, misses.length) }, worker));
    });

    for (const miss of misses) {
      if (!miss.failed && miss.data !== undefined) {
        cache?.set(miss.canonical, { fingerprint: miss.fingerprint, data: miss.data });
      }
    }
  }

  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = [];
  const modelVotes = new Map<number, Map<string, AntigravityModelVoteBucket>>();
  const pending: Array<{ data: NonNullable<CachedDatabase["data"]>; fileIndex: number }> = [];

  for (const entry of planned) {
    if (entry.failed) {
      errors.push(entry.path);
      continue;
    }
    const data = entry.data;
    if (data === null || data === undefined) continue;
    for (const [id, model] of data.models) {
      recordAntigravityModelVote(modelVotes, id, model);
    }
    const fileIndex = files.length;
    files.push({ root: entry.root, path: entry.path, records: [] });
    pending.push({ data, fileIndex });
  }

  const identities = new Map<string, number>();
  const groups: Array<
    { -readonly [K in keyof UsageCandidate]: UsageCandidate[K] } & {
      parent: number;
      size: number;
      owner: number;
      fileIndex: number;
    }
  > = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const bestTiming =
      source.timingQuality === target.timingQuality
        ? first
        : source.timingQuality > target.timingQuality
          ? source
          : target;
    const fallbackTiming = bestTiming === source ? target : source;
    const timingSource =
      bestTiming.timingQuality > 0
        ? bestTiming.record
        : fallbackTiming.timingQuality > 0
          ? fallbackTiming.record
          : bestTiming.record;
    const {
      ttftMs: _dropTtft,
      decodeMs: _dropDecode,
      durationMs: _dropDuration,
      ...baseRecord
    } = first.record;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...baseRecord,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      ...(timingSource.ttftMs !== undefined ? { ttftMs: timingSource.ttftMs } : {}),
      ...(timingSource.decodeMs !== undefined ? { decodeMs: timingSource.decodeMs } : {}),
      ...(timingSource.durationMs !== undefined ? { durationMs: timingSource.durationMs } : {}),
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.timingQuality = Math.max(target.timingQuality, source.timingQuality);
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const learnedModelById = new Map<number, string>();
  for (const [modelId, votes] of modelVotes) {
    const majority = pickAntigravityMajorityModel(votes);
    if (majority !== null) {
      learnedModelById.set(modelId, majority);
    }
  }
  let processedCandidates = 0;
  for (const { data, fileIndex } of pending) {
    for (const candidate of data.candidates) {
      const learned = learnedModelById.get(candidate.modelId);
      const fallback = ANTIGRAVITY_MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      const groupIndex = groups.length;
      groups.push({
        record:
          model === candidate.record.model ? candidate.record : { ...candidate.record, model },
        modelId: candidate.modelId,
        modelQuality:
          candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        keys: candidate.keys,
        timestampQuality: candidate.timestampQuality,
        timingQuality: candidate.timingQuality,
        parent: groupIndex,
        size: 1,
        owner: groupIndex,
        fileIndex,
      });
      for (let k = 0; k < candidate.keys.length; k += 1) {
        const key = candidate.keys[k]!;
        const existing = identities.get(key);
        if (existing !== undefined) merge(groupIndex, existing);
        identities.set(key, groupIndex);
      }
      processedCandidates += 1;
      if (processedCandidates % ANTIGRAVITY_UNION_YIELD_INTERVAL === 0) {
        yield* Effect.yieldNow;
      }
    }
  }
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    if (group.parent === index && group.record.timestampMs >= sinceMs) {
      files[group.fileIndex]!.records.push(withRateModel(group.record));
    }
  }

  if (cache !== undefined && misses.every((miss) => !miss.failed)) {
    cacheSnapshotMemos.set(cache, {
      sinceMs,
      revision: getAntigravityUsageCacheRevision(cache),
      signature: buildSnapshotSignature(),
      result: {
        files: files.map((file) => ({
          root: file.root,
          path: file.path,
          records: [...file.records],
        })),
        errors: [...errors],
      },
    });
  }

  return { files, errors };
});

export interface AntigravityConversationUsageTotals {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly models: ReadonlyArray<string>;
}

interface MergedAntigravityStep {
  readonly record: UsageRecord;
  readonly keys: readonly string[];
  readonly timingQuality: number;
  readonly owner: number;
}

const ANTIGRAVITY_NATIVE_SESSION_ID = /^[\w-]+$/;
const ANTIGRAVITY_MIN_STEP_DECODE_MS = 50;
const ANTIGRAVITY_MAX_PLAUSIBLE_DECODE_TPS = 2_000;
const ANTIGRAVITY_MIN_PARTIAL_DECODE_TOKENS = 20;
const ANTIGRAVITY_MIN_PARTIAL_DECODE_COVERAGE = 0.5;
const ANTIGRAVITY_DEFAULT_SETTLE_WAIT_MS = 200;
const ANTIGRAVITY_SETTLE_POLL_MS = 50;
const ANTIGRAVITY_BASELINE_READ_RETRIES = 3;
const ANTIGRAVITY_BASELINE_RETRY_DELAY_MS = 30;

function isPlausibleAntigravityDecodeWindow(outputTokens: number, decodeMs: number): boolean {
  if (!Number.isFinite(decodeMs) || decodeMs < ANTIGRAVITY_MIN_STEP_DECODE_MS) return false;
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return false;
  return outputTokens / (decodeMs / 1_000) <= ANTIGRAVITY_MAX_PLAUSIBLE_DECODE_TPS;
}

function extractAntigravityStepDecodeMs(step: MergedAntigravityStep): number | undefined {
  const { record } = step;
  const outputTokens = record.totals.outputTokens;
  if (outputTokens <= 0) return undefined;
  let candidateDecodeMs: number | undefined;
  if (record.decodeMs !== undefined && record.decodeMs > 0) {
    candidateDecodeMs = record.decodeMs;
  } else if (
    record.durationMs !== undefined &&
    record.durationMs > 0 &&
    record.ttftMs !== undefined &&
    record.ttftMs >= 0
  ) {
    const diff = record.durationMs - record.ttftMs;
    if (diff > 0) candidateDecodeMs = diff;
  }
  if (candidateDecodeMs === undefined) return undefined;
  return isPlausibleAntigravityDecodeWindow(outputTokens, candidateDecodeMs)
    ? Math.round(candidateDecodeMs)
    : undefined;
}

function mergeSingleAntigravityDatabase(
  data: AntigravityDecodedDatabase,
): ReadonlyArray<MergedAntigravityStep> {
  const identities = new Map<string, number>();
  const groups: Array<
    { -readonly [K in keyof UsageCandidate]: UsageCandidate[K] } & {
      parent: number;
      size: number;
      owner: number;
      allKeys: Set<string>;
    }
  > = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const bestTiming =
      source.timingQuality === target.timingQuality
        ? first
        : source.timingQuality > target.timingQuality
          ? source
          : target;
    const fallbackTiming = bestTiming === source ? target : source;
    const timingSource =
      bestTiming.timingQuality > 0
        ? bestTiming.record
        : fallbackTiming.timingQuality > 0
          ? fallbackTiming.record
          : bestTiming.record;
    const {
      ttftMs: _dropTtft,
      decodeMs: _dropDecode,
      durationMs: _dropDuration,
      ...baseRecord
    } = first.record;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...baseRecord,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      ...(timingSource.ttftMs !== undefined ? { ttftMs: timingSource.ttftMs } : {}),
      ...(timingSource.decodeMs !== undefined ? { decodeMs: timingSource.decodeMs } : {}),
      ...(timingSource.durationMs !== undefined ? { durationMs: timingSource.durationMs } : {}),
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.timingQuality = Math.max(target.timingQuality, source.timingQuality);
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.size += source.size;
    for (const key of source.allKeys) target.allKeys.add(key);
    source.parent = a;
    return a;
  };

  for (const candidate of data.candidates) {
    const learned = data.models.get(candidate.modelId) ?? undefined;
    const fallback = ANTIGRAVITY_MODEL_IDS[candidate.modelId];
    const model =
      (candidate.modelQuality === 4 ? candidate.record.model : "") ||
      learned ||
      fallback ||
      candidate.record.model ||
      "";
    const index = groups.length;
    const allKeys = new Set<string>(candidate.keys);
    if (candidate.record.dedupeKey !== null) allKeys.add(candidate.record.dedupeKey);
    groups.push({
      ...candidate,
      record: { ...candidate.record, model },
      modelQuality:
        candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
      parent: index,
      size: 1,
      owner: index,
      allKeys,
    });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  }

  const merged: Array<MergedAntigravityStep> = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    if (group.parent !== index) continue;
    merged.push({
      record: group.record,
      keys: [...group.allKeys],
      timingQuality: group.timingQuality,
      owner: group.owner,
    });
  }
  return merged;
}

/**
 * Strictly read-only summary of one Antigravity conversation SQLite DB
 * (`<profile>/antigravity-acp/conversations/<conversationId>.db`), reusing the
 * exact protobuf decoder & deduplication rules of `readAntigravityUsage`.
 */
export const readAntigravityConversationUsage = Effect.fn("readAntigravityConversationUsage")(
  function* (
    databasePath: string,
  ): Effect.fn.Return<AntigravityConversationUsageTotals | null, never, Path.Path> {
    const pathService = yield* Path.Path;
    const sessionId = pathService.basename(databasePath, ".db");
    const data = yield* Effect.tryPromise({
      try: () => decodeDatabaseFast(databasePath, sessionId, 0),
      catch: (cause) => new AntigravityDatabaseDecodeError({ path: databasePath, cause }),
    }).pipe(Effect.orElseSucceed(() => null));
    if (data === null || data.candidates.length === 0) return null;

    const merged = mergeSingleAntigravityDatabase(data);
    let uncached = 0;
    let cached = 0;
    let cacheCreate = 0;
    let output = 0;
    let reasoning = 0;
    const models: Array<string> = [];
    for (const step of merged) {
      const t = step.record.totals;
      uncached += t.uncachedInputTokens;
      cached += t.cachedInputTokens;
      cacheCreate += t.cacheCreationTokens;
      output += t.outputTokens;
      reasoning += t.reasoningTokens;
      const resolvedModel = step.record.model.trim();
      if (resolvedModel.length > 0 && !models.includes(resolvedModel)) {
        models.push(resolvedModel);
      }
    }
    const inputTokens = uncached + cached + cacheCreate;
    if (inputTokens + output === 0) return null;
    return {
      inputTokens,
      cachedInputTokens: cached,
      cacheCreationTokens: cacheCreate,
      outputTokens: output,
      reasoningTokens: reasoning,
      models,
    };
  },
);

/**
 * Read-only granular UsageRecord extraction for a single Antigravity conversation `.db`
 * (used by `NativeSessionCleanupService` to flush historical records to SQLite before deletion).
 */
export async function readAntigravitySingleSessionUsageRecordsAsync(
  profileDirectory: string,
  sessionId: string,
): Promise<
  { readonly sourceDir: string; readonly records: ReadonlyArray<UsageRecord> } | undefined
> {
  if (!ANTIGRAVITY_NATIVE_SESSION_ID.test(sessionId)) return undefined;
  const root = await antigravityProfileRoot(profileDirectory);
  if (root === undefined) return undefined;
  const db = await antigravityManagedRuntimePath(
    root,
    ["conversations", `${sessionId}.db`],
    "file",
  );
  if (db === undefined) return undefined;
  try {
    const decoded = readAntigravityDatabaseDirect(db.path, sessionId, db.info.mtimeMs);
    if (decoded === null || decoded.candidates.length === 0) return undefined;
    const merged = mergeSingleAntigravityDatabase(decoded);
    const records = merged.map((step) => withRateModel(step.record));
    return records.length > 0 ? { sourceDir: NodePath.dirname(db.path), records } : undefined;
  } catch {
    return undefined;
  }
}

export interface AntigravityTurnLiveTokenUsage {
  readonly contextUsedTokens?: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly ttftMs?: number;
  readonly decodeMs?: number;
  readonly decodedOutputTokens?: number;
  readonly durationMs?: number;
  readonly latestStepOutputTokens?: number;
  readonly latestStepDecodeMs?: number;
}

export interface AntigravityTurnUsageSample {
  readonly usage: TurnTokenUsage;
  readonly liveTokenUsage: AntigravityTurnLiveTokenUsage;
  readonly models: ReadonlyArray<string>;
}

export interface AntigravityTurnUsageWatcher {
  readonly sampleLive: () => Effect.Effect<AntigravityTurnUsageSample | undefined>;
  readonly collectFinal: () => Effect.Effect<AntigravityTurnUsageSample | undefined>;
}

export interface MakeAntigravityTurnUsageWatcherInput {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly settleWaitMs?: number;
}

/**
 * Strictly read-only per-turn watcher over this session's own Antigravity conversation SQLite DB
 * (`<profile>/antigravity-acp/conversations/<sessionId>.db`). Snapshots existing step keys before
 * the prompt starts and reports incremental multi-step token/cache/TTFT/decode telemetry during
 * streaming and at turn settlement without touching any auth or credential files.
 */
export async function makeAntigravityTurnUsageWatcher(
  input: MakeAntigravityTurnUsageWatcherInput,
): Promise<AntigravityTurnUsageWatcher | undefined> {
  if (!ANTIGRAVITY_NATIVE_SESSION_ID.test(input.sessionId)) return undefined;
  const root = await antigravityProfileRoot(input.profileDirectory);
  if (root === undefined) return undefined;

  const relativeSegments = ["conversations", `${input.sessionId}.db`] as const;
  let lockedSubdir: (typeof ANTIGRAVITY_RUNTIME_DATA_SUBDIRS)[number] | undefined;
  let baselineIdentity: NodeFS.Stats | undefined;

  const resolveVerifiedDb = async (): Promise<
    { readonly path: string; readonly info: NodeFS.Stats } | undefined
  > => {
    const db =
      lockedSubdir !== undefined
        ? await antigravityManagedPath(root, [lockedSubdir, ...relativeSegments], "file")
        : await antigravityManagedRuntimePath(root, relativeSegments, "file").then((hit) => {
            if (hit !== undefined) lockedSubdir = hit.subdir;
            return hit;
          });
    if (db === undefined) return undefined;
    if (
      baselineIdentity !== undefined &&
      (db.info.dev !== baselineIdentity.dev || db.info.ino !== baselineIdentity.ino)
    ) {
      return undefined;
    }
    return db;
  };

  const baselineKeys = new Set<string>();
  const initialDb = await resolveVerifiedDb();
  if (initialDb !== undefined) {
    baselineIdentity = initialDb.info;
    // Brief SQLITE_BUSY retry so a transient mid-write before turn start does not drop the baseline
    // and accidentally bill previous turns into the new turn.
    for (let attempt = 0; attempt < ANTIGRAVITY_BASELINE_READ_RETRIES; attempt += 1) {
      try {
        const initialData = readAntigravityDatabaseDirect(initialDb.path, input.sessionId, 0);
        if (initialData !== null) {
          for (const step of mergeSingleAntigravityDatabase(initialData)) {
            for (const key of step.keys) baselineKeys.add(key);
          }
        }
        break;
      } catch {
        if (attempt + 1 < ANTIGRAVITY_BASELINE_READ_RETRIES) {
          await NodeTimersPromises.setTimeout(ANTIGRAVITY_BASELINE_RETRY_DELAY_MS * (attempt + 1));
        }
      }
    }
  } else {
    // Reject symlinks or non-file entries occupying any expected conversation DB path.
    for (const subdir of ANTIGRAVITY_RUNTIME_DATA_SUBDIRS) {
      const existingEntry = await NodeFSP.lstat(
        NodePath.join(root, subdir, ...relativeSegments),
      ).catch(() => undefined);
      if (existingEntry !== undefined) return undefined;
    }
  }

  let cachedDbPath: string | null = initialDb?.path ?? null;
  let lastFingerprint: string | null = null;
  let lastSample: AntigravityTurnUsageSample | undefined;
  const settleWaitMs = Math.max(0, input.settleWaitMs ?? ANTIGRAVITY_DEFAULT_SETTLE_WAIT_MS);

  const statFingerprint = async (filePath: string): Promise<string | null> => {
    try {
      const [mainStat, walStat] = await Promise.all([
        statFile(filePath),
        statFile(`${filePath}-wal`).catch(() => null),
      ]);
      if (
        baselineIdentity !== undefined &&
        (mainStat.dev !== baselineIdentity.dev || mainStat.ino !== baselineIdentity.ino)
      ) {
        return null;
      }
      const mainPart = `${mainStat.size}:${mainStat.mtimeMs}:${mainStat.ctimeMs}`;
      const walPart =
        walStat !== null ? `${walStat.size}:${walStat.mtimeMs}:${walStat.ctimeMs}` : "-";
      return `${mainPart}/${walPart}`;
    } catch {
      return null;
    }
  };

  const sampleLiveAsync = async (): Promise<AntigravityTurnUsageSample | undefined> => {
    if (cachedDbPath === null) {
      const verified = await resolveVerifiedDb();
      if (verified === undefined) return lastSample;
      cachedDbPath = verified.path;
      baselineIdentity ??= verified.info;
    }
    const fingerprint = await statFingerprint(cachedDbPath);
    if (fingerprint === null) {
      // Re-verify path in case DB was replaced or temporarily unavailable.
      const verified = await resolveVerifiedDb();
      if (verified === undefined) return lastSample;
      cachedDbPath = verified.path;
      const retryFingerprint = await statFingerprint(cachedDbPath);
      if (retryFingerprint === null) return lastSample;
      if (retryFingerprint === lastFingerprint) return lastSample;
      lastFingerprint = retryFingerprint;
    } else if (fingerprint === lastFingerprint) {
      return lastSample;
    } else {
      lastFingerprint = fingerprint;
    }

    let decoded: AntigravityDecodedDatabase | null;
    try {
      decoded = readAntigravityDatabaseDirect(cachedDbPath, input.sessionId, 0);
    } catch {
      return lastSample;
    }
    if (decoded === null || decoded.candidates.length === 0) return lastSample;

    const merged = mergeSingleAntigravityDatabase(decoded);
    const turnSteps = merged
      .filter((step) => !step.keys.some((key) => baselineKeys.has(key)))
      .toSorted((a, b) => a.record.timestampMs - b.record.timestampMs || a.owner - b.owner);
    if (turnSteps.length === 0) return lastSample;

    let uncachedInput = 0;
    let cachedInput = 0;
    let cacheCreation = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let modelDurationSum = 0;
    let hasModelDuration = false;
    let decodeSum = 0;
    let decodedOutputTokensSum = 0;
    let outputStepsCount = 0;
    let decodedOutputStepsCount = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let latestStepOutputTokens: number | undefined;
    let latestStepDecodeMs: number | undefined;
    const models: Array<string> = [];

    for (const step of turnSteps) {
      const t = step.record.totals;
      uncachedInput += t.uncachedInputTokens;
      cachedInput += t.cachedInputTokens;
      cacheCreation += t.cacheCreationTokens;
      outputTokens += t.outputTokens;
      reasoningTokens += t.reasoningTokens;
      if (step.record.durationMs !== undefined && step.record.durationMs > 0) {
        modelDurationSum += step.record.durationMs;
        hasModelDuration = true;
      }
      if (step.record.ttftMs !== undefined && step.record.ttftMs >= 0) {
        ttftSum += step.record.ttftMs;
        ttftCount += 1;
      }
      if (t.outputTokens > 0) {
        outputStepsCount += 1;
        const stepDecodeMs = extractAntigravityStepDecodeMs(step);
        if (stepDecodeMs !== undefined) {
          decodeSum += stepDecodeMs;
          decodedOutputTokensSum += t.outputTokens;
          decodedOutputStepsCount += 1;
          latestStepOutputTokens = t.outputTokens;
          latestStepDecodeMs = stepDecodeMs;
        }
      }
      const resolvedModel = step.record.model.trim();
      if (
        resolvedModel.length > 0 &&
        resolvedModel !== "antigravity-unknown" &&
        !models.includes(resolvedModel)
      ) {
        models.push(resolvedModel);
      }
    }

    const totalInputTokens = uncachedInput + cachedInput + cacheCreation;
    if (totalInputTokens + outputTokens === 0) return lastSample;

    const latestTotals = turnSteps.at(-1)!.record.totals;
    const contextUsedTokens =
      latestTotals.uncachedInputTokens +
      latestTotals.cachedInputTokens +
      latestTotals.cacheCreationTokens +
      latestTotals.outputTokens;
    const clampedReasoning = Math.min(outputTokens, reasoningTokens);
    const modelDurationMs = hasModelDuration
      ? Math.max(0, Math.round(modelDurationSum))
      : undefined;
    const hasFullDecodeCoverage =
      outputStepsCount > 0 && decodedOutputStepsCount === outputStepsCount;
    const hasQualifiedPartialDecodeCoverage =
      !hasFullDecodeCoverage &&
      decodedOutputStepsCount > 0 &&
      decodedOutputTokensSum >= ANTIGRAVITY_MIN_PARTIAL_DECODE_TOKENS &&
      outputTokens > 0 &&
      decodedOutputTokensSum / outputTokens >= ANTIGRAVITY_MIN_PARTIAL_DECODE_COVERAGE;
    const rawAggregatedDecodeMs =
      hasFullDecodeCoverage || hasQualifiedPartialDecodeCoverage
        ? Math.max(0, Math.round(decodeSum))
        : undefined;
    const clampedAggregatedDecodeMs =
      rawAggregatedDecodeMs === undefined
        ? undefined
        : modelDurationMs === undefined
          ? rawAggregatedDecodeMs
          : Math.min(rawAggregatedDecodeMs, modelDurationMs);
    const pairedDecodedTokens = hasFullDecodeCoverage
      ? outputTokens
      : hasQualifiedPartialDecodeCoverage
        ? decodedOutputTokensSum
        : 0;
    const decodeMs =
      clampedAggregatedDecodeMs !== undefined &&
      isPlausibleAntigravityDecodeWindow(pairedDecodedTokens, clampedAggregatedDecodeMs)
        ? clampedAggregatedDecodeMs
        : undefined;
    const decodedOutputTokens =
      decodeMs !== undefined && pairedDecodedTokens > 0 ? pairedDecodedTokens : undefined;
    const rawAvgTtftMs = ttftCount > 0 ? Math.max(0, Math.round(ttftSum / ttftCount)) : undefined;
    const ttftMs =
      rawAvgTtftMs === undefined
        ? undefined
        : modelDurationMs === undefined
          ? rawAvgTtftMs
          : Math.min(rawAvgTtftMs, modelDurationMs);

    const usage: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: totalInputTokens,
      outputTokens,
      cachedInputTokens: cachedInput,
      cacheCreationTokens: cacheCreation,
      reasoningTokens: clampedReasoning,
      ...(models.length > 0 ? { models } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(decodeMs !== undefined ? { decodeMs } : {}),
      ...(decodedOutputTokens !== undefined ? { decodedOutputTokens } : {}),
      ...(modelDurationMs !== undefined ? { modelDurationMs } : {}),
      ...(latestStepOutputTokens !== undefined && latestStepDecodeMs !== undefined
        ? { latestStepOutputTokens, latestStepDecodeMs }
        : {}),
    };

    const liveTokenUsage: AntigravityTurnLiveTokenUsage = {
      ...(contextUsedTokens > 0 ? { contextUsedTokens } : {}),
      inputTokens: totalInputTokens,
      cachedInputTokens: cachedInput,
      cacheCreationTokens: cacheCreation,
      outputTokens,
      reasoningOutputTokens: clampedReasoning,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(decodeMs !== undefined ? { decodeMs } : {}),
      ...(decodedOutputTokens !== undefined ? { decodedOutputTokens } : {}),
      ...(modelDurationMs !== undefined ? { durationMs: modelDurationMs } : {}),
      ...(latestStepOutputTokens !== undefined && latestStepDecodeMs !== undefined
        ? { latestStepOutputTokens, latestStepDecodeMs }
        : {}),
    };

    lastSample = { usage, liveTokenUsage, models };
    return lastSample;
  };

  const collectFinalAsync = async (): Promise<AntigravityTurnUsageSample | undefined> => {
    let latest = await sampleLiveAsync();
    if (settleWaitMs <= 0) return latest;
    const maxPolls = Math.max(1, Math.ceil(settleWaitMs / ANTIGRAVITY_SETTLE_POLL_MS));
    let previousFingerprint = lastFingerprint;
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      const remaining = settleWaitMs - attempt * ANTIGRAVITY_SETTLE_POLL_MS;
      await NodeTimersPromises.setTimeout(
        Math.min(ANTIGRAVITY_SETTLE_POLL_MS, Math.max(1, remaining)),
      );
      const next = await sampleLiveAsync();
      if (next !== undefined) {
        latest = next;
        if (lastFingerprint !== null && lastFingerprint === previousFingerprint) {
          return latest;
        }
      }
      previousFingerprint = lastFingerprint;
    }
    return latest;
  };

  return {
    sampleLive: () => Effect.promise(() => sampleLiveAsync()),
    collectFinal: () => Effect.promise(() => collectFinalAsync()),
  };
}
