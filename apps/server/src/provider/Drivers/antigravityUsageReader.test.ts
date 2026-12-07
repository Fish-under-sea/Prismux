// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime or sub-millisecond mtime, which the cache tests compare.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";

import {
  getAntigravityUsageCacheRevision,
  hydrateAntigravityUsageCache,
  makeAntigravityTurnUsageWatcher,
  makeAntigravityUsageCache,
  readAntigravityConversationUsage,
  readAntigravityDatabaseDirect,
  readAntigravityUsage,
  serializeAntigravityUsageCache,
} from "./antigravityUsageReader.ts";
import {
  readAntigravityDbWithWorker,
  shutdownAntigravityUsageWorkerPool,
} from "./antigravityUsageWorker.ts";
import { listAntigravityChildConversations } from "../acp/AntigravityChildWork.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const records = (result: Effect.Success<ReturnType<typeof readAntigravityUsage>>) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  afterAll(async () => {
    await shutdownAntigravityUsageWorkerPool();
  });

  it.effect("learns numeric models from offline metadata and refreshes cached resolutions", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir;
      const cache = makeAntigravityUsageCache();
      yield* seedDatabase(path.join(dir, "a-usage.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, id] of [9001, 9002, 1319].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, [...protoNumber(1, id), ...protoNumber(2, 10)])),
            ]);
          }
        }),
      );
      const first = yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual(records(first)[0]?.model, "antigravity-model-9001");
      const evidence = path.join(dir, "z-names.db");
      yield* seedDatabase(evidence, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, [id, name]] of (
            [
              [9001, "Gemini 9.1 Flash (High)"],
              [9002, "Gemini default"],
              [1319, "Gemini 9.2 Flash"],
            ] as const
          ).entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, id),
                  ...protoText(19, "gemini-default"),
                  ...protoText(21, name),
                ]),
              ),
            ]);
          }
        }),
      );
      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(
        records(next).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-9.1-flash-high", "gemini-9.1-flash"],
          ["antigravity-model-9002", undefined],
          ["gemini-9.2-flash", undefined],
        ],
      );
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 0, cache)), records(next));
      yield* fs.remove(evidence);
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 0, cache)), records(first));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps explicit model evidence separate from retries and conflicting names", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "conflicts.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 9.1 Flash", "Gemini 9.2 Flash"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 1319),
                  ...protoText(19, name),
                  ...protoBytes(4, [
                    ...protoNumber(1, 1319),
                    ...protoNumber(2, 10),
                    ...protoText(11, `r-${idx}`),
                  ]),
                  ...protoBytes(
                    17,
                    protoBytes(2, [...protoNumber(1, 1026), ...protoNumber(2, 12)]),
                  ),
                ]),
              ),
            ]);
          }
          for (const [idx, id] of [1319, 9003].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              10 + idx,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, id),
                  ...protoNumber(2, 10),
                  ...(idx === 0 ? protoText(11, "r-0") : []),
                ]),
              ),
            ]);
          }
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 10)])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 9.3 Flash"),
                ...protoBytes(17, protoBytes(2, [...protoNumber(1, 9004), ...protoNumber(2, 10)])),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            4,
            new Uint8Array([
              ...protoBytes(24, protoText(12, "Claude 5.5 Opus (Thinking)")),
              ...protoBytes(9, [...protoNumber(1, 9005), ...protoNumber(2, 10)]),
            ]),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result)
          .map(({ model }) => model)
          .sort(),
        [
          "gemini-9.1-flash",
          "antigravity-model-9003",
          "gemini-3.8-flash-medium",
          "claude-opus-4-6",
          "gemini-9.2-flash",
          "claude-opus-4-6",
          "antigravity-model-9004",
          "claude-opus-5-5-thinking",
        ].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
      });
      const priced = records(result).map((record) => priceUsage(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(4).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices ACP effort variants at the base model rate", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "effort.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of [
            "gemini-4-argon-high",
            "gemini-4-argon",
            "gemini-3.7-flash-safety-le",
            "gemini-3-flash-agent",
            "gemini-3-flash",
            "gemini-default",
            "gemini-pro-orchestrator-neon",
            "gemini-4-hydrogen-orchestrator",
            "gemini-pro-orchestrator-g1-pro",
          ].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
          // Orchestrator (Neon), MODEL_PLACEHOLDER_M537, with no name in the metadata.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            20,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1537), ...protoNumber(2, 30)])),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(
        records(result).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-4-argon-high", "gemini-4-argon"],
          ["gemini-4-argon", undefined],
          ["gemini-3.7-flash-safety-le", "gemini-3.7-flash"],
          ["gemini-3-flash-agent", "gemini-3.5-flash"],
          ["gemini-3-flash", "gemini-3-flash-preview"],
          ["gemini-default", undefined],
          ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
          ["gemini-4-hydrogen-orchestrator", "gemini-4-hydrogen"],
          ["gemini-pro-orchestrator-g1-pro", "gemini-4-argon"],
          ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("merges Antigravity aliases that bridge previously separate step records", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "bridge.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(3, 40), ...protoText(12, "provider")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3 Pro"),
                ...protoBytes(4, [
                  ...protoNumber(2, 50),
                  ...protoNumber(5, 20),
                  ...protoText(11, "response"),
                  ...protoText(12, "provider"),
                ]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 1);
      assert.deepStrictEqual(read[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 20,
        cacheCreationTokens: 0,
        outputTokens: 40,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "merges Antigravity provider and message aliases across configured roots while keeping original ownership",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const roots = [path.join(dir, "first"), path.join(dir, "second")];
        for (const [index, root] of roots.entries()) {
          yield* fileSystem.makeDirectory(root);
          yield* seedDatabase(path.join(root, `session-${index}.db`), (db) =>
            Effect.gen(function* () {
              yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
              for (const identity of [7, 12]) {
                const usage = [
                  ...protoNumber(1, 246),
                  ...protoNumber(2, index === 0 ? 100 : 150),
                  ...protoText(11, `response-${index}-${identity}`),
                  ...protoText(identity, `shared-${identity}`),
                ];
                yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                  identity,
                  new Uint8Array(protoBytes(9, usage)),
                ]);
              }
            }),
          );
        }
        const result = yield* readAntigravityUsage(roots, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.strictEqual(result.files.length, 2);
        assert.strictEqual(result.files[0]?.root, roots[0]);
        assert.strictEqual(result.files[0]?.records.length, 2);
        assert.strictEqual(result.files[1]?.records.length, 0);
        assert.deepStrictEqual(
          result.files[0]?.records.map((record) => record.totals.uncachedInputTokens),
          [150, 150],
        );
        assert.isTrue(result.files[0]?.records.every((record) => record.sessionId === "session-0"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("upgrades Antigravity fallback timestamps before applying the date window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      for (const fallback of ["mtime", "trajectory"]) {
        const file = path.join(dir, `${fallback}.db`);
        yield* seedDatabase(file, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            if (fallback === "trajectory") {
              yield* db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
              yield* db.run("INSERT INTO trajectory_metadata_blob VALUES (?)", [
                new Uint8Array(protoBytes(2, protoNumber(1, 1780000200))),
              ]);
            }
            for (const [index, seconds] of [1780000000, 1780000200].entries()) {
              const usage = [...protoNumber(2, 10), ...protoText(11, `${fallback}-${index}`)];
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                index,
                new Uint8Array(protoBytes(9, usage)),
              ]);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                index,
                new Uint8Array(
                  protoBytes(1, [
                    ...protoBytes(4, usage),
                    ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
                  ]),
                ),
              ]);
            }
          }),
        );
        yield* fileSystem.utimes(file, 1780000000, 1780000000);
      }
      const result = yield* readAntigravityUsage(dir, 1780000100000);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 2);
      assert.deepStrictEqual(
        read.map((record) => record.timestampMs),
        [1780000200000, 1780000200000],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const antigravityGeneration = (responseId: string) =>
    new Uint8Array(
      protoBytes(1, [
        ...protoBytes(4, [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoText(11, responseId),
        ]),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000000))),
      ]),
    );

  it.effect("rereads an Antigravity database when only its WAL changed", () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      const dir = yield* tempDir;
      const path = pathService.join(dir, "session-1.db");
      const db = yield* openDatabase(path);
      yield* db.exec("PRAGMA journal_mode = WAL");
      yield* db.exec("PRAGMA wal_autocheckpoint = 0");
      yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      const insert = (idx: number, responseId: string) =>
        db.run("INSERT INTO gen_metadata VALUES (?, ?)", [idx, antigravityGeneration(responseId)]);
      yield* insert(0, "r-1");
      const cache = makeAntigravityUsageCache();
      const first = yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual(records(first).length, 1);

      const before = yield* Effect.promise(() => NodeFSP.stat(path));
      yield* insert(1, "r-2");
      const after = yield* Effect.promise(() => NodeFSP.stat(path));
      assert.strictEqual(after.size, before.size);
      assert.strictEqual(after.mtimeMs, before.mtimeMs);

      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(
        records(next).map((record) => record.dedupeKey),
        ["antigravity:11:r-1", "antigravity:11:r-2"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [path.join(dir, "broken.db")]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores large values in unused Antigravity protobuf fields", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "large-varint.db"), (db) =>
        Effect.gen(function* () {
          yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          const unusedField = [...protoNumber(99, 0).slice(0, -1), ...Array(9).fill(0xff), 0x01];
          const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...unusedField];
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, usage)),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.strictEqual(records(result)[0]?.totals.uncachedInputTokens, 10);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const stepUsage = (responseId: string) =>
    new Uint8Array(protoBytes(9, [...protoNumber(2, 10), ...protoText(11, responseId)]));

  it.effect("returns Antigravity records in idx order however the rows are stored", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.exec("BEGIN");
          for (let idx = 99; idx >= 0; idx--) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [idx, stepUsage(`s-${idx}`)]);
          }
          for (const idx of [1, 0]) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              antigravityGeneration(`g-${idx}`),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.dedupeKey),
        [
          ...Array.from({ length: 100 }, (_, idx) => `antigravity:11:s-${idx}`),
          "antigravity:11:g-0",
          "antigravity:11:g-1",
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "extracts exact TTFT, decode/total duration, and linked planner step timestamps from Antigravity gen_metadata",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const tsProto = (sec: number, nanos: number) => [
          ...protoNumber(1, sec),
          ...protoNumber(2, nanos),
        ];
        const durProto = (sec: number, nanos: number) => [
          ...(sec > 0 ? protoNumber(1, sec) : []),
          ...(nanos > 0 ? protoNumber(2, nanos) : []),
        ];
        yield* seedDatabase(path.join(dir, "timing-session.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
            yield* db.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB)");
            // Generation idx=0 with no f9.f4 timestamp, real f11 (TTFT=4.857s) and f12 (decode=9.342s)
            const gen0 = protoBytes(1, [
              ...protoNumber(3, 1535),
              ...protoBytes(4, [
                ...protoNumber(1, 1535),
                ...protoNumber(2, 3162),
                ...protoNumber(3, 1356),
                ...protoNumber(5, 167712),
                ...protoText(11, "resp-timing-0"),
              ]),
              ...protoBytes(11, durProto(4, 857_123_400)),
              ...protoBytes(12, durProto(9, 342_000_000)),
              ...protoText(19, "gemini-4-neon"),
            ]);
            // Generation idx=1 without f11/f12, falling back to linked planner step timestamps
            const gen1 = protoBytes(1, [
              ...protoNumber(3, 1535),
              ...protoBytes(4, [
                ...protoNumber(1, 1535),
                ...protoNumber(2, 500),
                ...protoNumber(3, 200),
                ...protoText(11, "resp-timing-1"),
              ]),
              ...protoText(19, "gemini-4-neon"),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, new Uint8Array(gen0)]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [1, new Uint8Array(gen1)]);

            // Tool step (step_type=132) referencing genIdx=0 should lose to planner step (step_type=15)
            const toolStep = [
              ...protoBytes(1, tsProto(1795472420, 438_000_000)),
              ...protoBytes(8, tsProto(1795472425, 0)),
              ...protoBytes(20, protoNumber(3, 0)),
            ];
            const plannerStep0 = [
              ...protoBytes(1, tsProto(1795472406, 238_000_000)),
              ...protoBytes(6, tsProto(1795472411, 95_000_000)),
              ...protoBytes(7, tsProto(1795472420, 437_000_000)),
              ...protoBytes(8, tsProto(1795472420, 437_000_000)),
              ...protoBytes(20, protoNumber(3, 0)),
            ];
            const plannerStep1 = [
              ...protoBytes(1, tsProto(1795472500, 0)),
              ...protoBytes(6, tsProto(1795472503, 500_000_000)),
              ...protoBytes(7, tsProto(1795472505, 500_000_000)),
              ...protoBytes(8, tsProto(1795472505, 500_000_000)),
              ...protoBytes(20, protoNumber(3, 1)),
            ];
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [
              10,
              132,
              new Uint8Array(toolStep),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [
              11,
              15,
              new Uint8Array(plannerStep0),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [
              12,
              15,
              new Uint8Array(plannerStep1),
            ]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const list = records(result);
        assert.strictEqual(list.length, 2);

        const rec0 = list.find((item) => item.dedupeKey === "antigravity:11:resp-timing-0");
        assert.isDefined(rec0);
        assert.strictEqual(rec0?.timestampMs, 1795472420437);
        assert.strictEqual(rec0?.ttftMs, 4857);
        assert.strictEqual(rec0?.durationMs, 4857 + 9342);

        const rec1 = list.find((item) => item.dedupeKey === "antigravity:11:resp-timing-1");
        assert.isDefined(rec1);
        assert.strictEqual(rec1?.timestampMs, 1795472505500);
        assert.strictEqual(rec1?.ttftMs, 3500);
        assert.strictEqual(rec1?.durationMs, 5500);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips historical Antigravity databases older than sinceMs before opening SQLite", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const staleBroken = path.join(dir, "stale-historical.db");
      yield* fileSystem.writeFileString(staleBroken, "not a sqlite database");
      // Set mtime 10 days before sinceMs so the mtime pre-filter skips it without opening SQLite.
      const sinceMs = Date.parse("2026-08-15T00:00:00Z");
      const staleSeconds = Date.parse("2026-08-01T00:00:00Z") / 1000;
      yield* fileSystem.utimes(staleBroken, staleSeconds, staleSeconds);

      const result = yield* readAntigravityUsage(dir, sinceMs);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(records(result), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("bounds makeAntigravityUsageCache as an LRU map", () =>
    Effect.sync(() => {
      const cache = makeAntigravityUsageCache(2);
      cache.set("a", { fingerprint: "1", data: null });
      cache.set("b", { fingerprint: "2", data: null });
      assert.strictEqual(cache.get("a")?.fingerprint, "1");
      cache.set("c", { fingerprint: "3", data: null });
      assert.deepStrictEqual([...cache.keys()], ["a", "c"]);
    }),
  );

  it.effect(
    "discovers Antigravity detached subagent child DBs and decodes their usage totals",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDir = yield* tempDir;
        const rootSessionId = "root-session-123";
        const childSessionId = "child-subagent-456";

        const subagentsDir = path.join(
          profileDir,
          "antigravity-acp",
          "brain",
          rootSessionId,
          ".system_generated",
          "subagents",
        );
        const conversationsDir = path.join(profileDir, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(subagentsDir, { recursive: true });
        yield* fileSystem.makeDirectory(conversationsDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(subagentsDir, `${childSessionId}.json`),
          JSON.stringify({
            conversationId: childSessionId,
            state: "SUBAGENT_STATE_COMPLETED",
            subagentDescriptor: { role: "researcher" },
          }),
        );

        const childDbPath = path.join(conversationsDir, `${childSessionId}.db`);
        yield* seedDatabase(childDbPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            const usage = [
              ...protoNumber(2, 1_000),
              ...protoNumber(3, 500),
              ...protoNumber(5, 99_000),
              ...protoText(11, "child-resp-1"),
            ];
            const generation = protoBytes(1, [
              ...protoBytes(4, usage),
              ...protoText(19, "Gemini 4 Hydrogen"),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
          }),
        );

        const children = yield* listAntigravityChildConversations({
          profileDirectory: profileDir,
          rootSessionId,
        });
        assert.strictEqual(children.length, 1);
        assert.strictEqual(children[0]?.conversationId, childSessionId);

        const childUsage = yield* readAntigravityConversationUsage(children[0]!.databasePath);
        assert.deepStrictEqual(childUsage, {
          inputTokens: 100_000,
          cachedInputTokens: 99_000,
          cacheCreationTokens: 0,
          outputTokens: 500,
          reasoningTokens: 0,
          models: ["gemini-4-hydrogen"],
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "matches worker-pool decoding against direct SQLite decoding bit-for-bit, including skipped giant protobuf fields",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const dbPath = path.join(dir, "parity.db");
        const giantUnusedPayload = new Array<number>(32_768).fill(0x61);
        const usage = [
          ...protoNumber(1, 1537),
          ...protoNumber(2, 420),
          ...protoNumber(3, 180),
          ...protoNumber(4, 15),
          ...protoNumber(5, 9_500),
          ...protoNumber(9, 60),
          ...protoText(11, "resp-parity-1"),
          ...protoText(12, "prov-parity-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 33),
          ...protoNumber(3, 11),
          ...protoText(11, "retry-parity-1"),
        ];
        const genBlob = new Uint8Array([
          ...protoBytes(99, giantUnusedPayload),
          ...protoBytes(1, [
            ...protoNumber(3, 1537),
            ...protoBytes(4, usage),
            ...protoBytes(9, protoBytes(4, protoNumber(1, 1795472400))),
            ...protoBytes(11, [...protoNumber(1, 2), ...protoNumber(2, 250_000_000)]),
            ...protoBytes(12, [...protoNumber(1, 5), ...protoNumber(2, 500_000_000)]),
            ...protoBytes(17, protoBytes(2, retry)),
            ...protoText(19, "Gemini Pro Orchestrator Neon"),
            ...protoBytes(88, giantUnusedPayload),
          ]),
        ]);
        const stepBlob = new Uint8Array([
          ...protoBytes(9, usage),
          ...protoBytes(1, protoNumber(1, 1795472398)),
          ...protoBytes(6, protoNumber(1, 1795472400)),
          ...protoBytes(8, protoNumber(1, 1795472406)),
          ...protoBytes(20, protoNumber(3, 0)),
          ...protoBytes(77, giantUnusedPayload),
        ]);
        yield* seedDatabase(dbPath, (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
            yield* db.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB)");
            yield* db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
            yield* db.run("INSERT INTO trajectory_metadata_blob VALUES (?)", [
              new Uint8Array(protoBytes(2, protoNumber(1, 1795472000))),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, genBlob]);
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [0, 15, stepBlob]);
          }),
        );

        const direct = readAntigravityDatabaseDirect(dbPath, "parity", 1_000);
        const worker = yield* Effect.promise(() =>
          readAntigravityDbWithWorker({
            filePath: dbPath,
            sessionId: "parity",
            fallbackTimestamp: 1_000,
          }),
        );
        assert.isNotNull(worker);
        assert.strictEqual(worker?.status, "ok");
        if (worker?.status === "ok") {
          assert.deepStrictEqual(worker.data, direct);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes and hydrates persistent disk cache entries cleanly and serves zero-change fast-path scans",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const dbPath = path.join(dir, "persist-session.db");
        yield* seedDatabase(dbPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              antigravityGeneration("persist-r1"),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)"),
        );

        const cache1 = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, cache1);
        assert.strictEqual(records(first).length, 1);
        const revAfterFirst = getAntigravityUsageCacheRevision(cache1);

        // Zero-change fast path returns identical records without mutating cache revision.
        const second = yield* readAntigravityUsage(dir, 0, cache1);
        assert.strictEqual(getAntigravityUsageCacheRevision(cache1), revAfterFirst);
        assert.deepStrictEqual(records(second), records(first));

        // Round-trip disk cache serialization & hydration into a brand-new cache (simulating restart).
        const serialized = serializeAntigravityUsageCache(cache1);
        const cache2 = makeAntigravityUsageCache();
        const hydratedCount = hydrateAntigravityUsageCache(serialized, cache2);
        assert.strictEqual(hydratedCount, 2);
        assert.strictEqual(getAntigravityUsageCacheRevision(cache2), 0);

        const afterRestart = yield* readAntigravityUsage(dir, 0, cache2);
        assert.strictEqual(getAntigravityUsageCacheRevision(cache2), 0);
        assert.deepStrictEqual(records(afterRestart), records(first));

        // Corrupt or mismatched-version payloads are ignored safely without throwing.
        assert.strictEqual(hydrateAntigravityUsageCache("{broken", cache2), 0);
        assert.strictEqual(
          hydrateAntigravityUsageCache(
            JSON.stringify({ v: 999, models: [], sessions: [], entries: {} }),
            cache2,
          ),
          0,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retains more than 200 databases in the default LRU cache without thrashing", () =>
    Effect.sync(() => {
      const cache = makeAntigravityUsageCache();
      for (let i = 0; i < 600; i += 1) {
        cache.set(`/db/session-${i}.db`, { fingerprint: `fp-${i}`, data: null });
      }
      assert.strictEqual(cache.size, 600);
      assert.strictEqual(cache.get("/db/session-0.db")?.fingerprint, "fp-0");
      assert.strictEqual(cache.get("/db/session-599.db")?.fingerprint, "fp-599");
    }),
  );

  it.effect(
    "canonicalizes effort suffixes in rememberModel and falls back to verified MODEL_IDS so 1535/1532/1533/1528/1525/1526 never emit ghost IDs",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        yield* seedDatabase(path.join(dir, "mixed-efforts.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            // Row 0: f19="gemini-4-neon", f21="Gemini 4 Neon (XHigh)" for modelId 1535
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 1535),
                  ...protoText(19, "gemini-4-neon"),
                  ...protoText(21, "Gemini 4 Neon (XHigh)"),
                  ...protoBytes(4, [
                    ...protoNumber(1, 1535),
                    ...protoNumber(2, 100),
                    ...protoText(11, "neon-1"),
                  ]),
                ]),
              ),
            ]);
            // Row 1: empty f19 falling back to f21="Gemini 4 Neon (XHigh)" (previously poisoned 1535 -> null!)
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 1535),
                  ...protoText(21, "Gemini 4 Neon (XHigh)"),
                  ...protoBytes(4, [
                    ...protoNumber(1, 1535),
                    ...protoNumber(2, 200),
                    ...protoText(11, "neon-2"),
                  ]),
                ]),
              ),
            ]);
            // Orphan step without f24 for 1535, 1528, 1525, 1526
            for (const [stepIdx, modelId] of [
              [10, 1535],
              [11, 1528],
              [12, 1525],
              [13, 1526],
              [14, 1532],
              [15, 1533],
            ] as const) {
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                stepIdx,
                new Uint8Array(
                  protoBytes(9, [
                    ...protoNumber(1, modelId),
                    ...protoNumber(2, 500),
                    ...protoText(11, `orphan-${modelId}`),
                  ]),
                ),
              ]);
            }
          }),
        );

        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const emitted = records(result).map((r) => r.model);
        assert.isFalse(
          emitted.some((model) => model.startsWith("antigravity-model-")),
          `unexpected ghost model in ${JSON.stringify(emitted)}`,
        );
        assert.strictEqual(emitted.filter((model) => model === "gemini-4-neon").length, 4);
        assert.strictEqual(emitted.filter((model) => model === "gemini-4-hydrogen").length, 3);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "makeAntigravityTurnUsageWatcher tracks incremental multi-step tokens, single-step context occupancy, and f11/f12 step decode speed",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const profileDir = yield* tempDir;
        const conversationsDir = path.join(profileDir, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversationsDir, { recursive: true });
        const sessionId = "conv-live-watcher-1";
        const dbPath = path.join(conversationsDir, `${sessionId}.db`);

        const makeGenBlob = (opts: {
          readonly key: string;
          readonly model: string;
          readonly tsSec: number;
          readonly uncached: number;
          readonly cached: number;
          readonly output: number;
          readonly reasoning?: number;
          readonly ttftSec: number;
          readonly decodeSec: number;
        }) =>
          new Uint8Array(
            protoBytes(1, [
              ...protoBytes(4, [
                ...protoNumber(2, opts.uncached),
                ...protoNumber(3, opts.output),
                ...protoNumber(5, opts.cached),
                ...(opts.reasoning ? protoNumber(9, opts.reasoning) : []),
                ...protoText(11, opts.key),
              ]),
              ...protoBytes(9, protoBytes(4, protoNumber(1, opts.tsSec))),
              ...protoBytes(11, protoNumber(1, opts.ttftSec)),
              ...protoBytes(12, protoNumber(1, opts.decodeSec)),
              ...protoText(19, opts.model),
            ]),
          );

        // Seed Turn 1 baseline step before creating watcher.
        yield* seedDatabase(dbPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              makeGenBlob({
                key: "turn1-step1",
                model: "Gemini 4 Hydrogen",
                tsSec: 1_780_000_000,
                uncached: 29_400,
                cached: 0,
                output: 1_000,
                ttftSec: 4,
                decodeSec: 2,
              }),
            ]);
          }),
        );

        const watcher = yield* Effect.promise(() =>
          makeAntigravityTurnUsageWatcher({
            profileDirectory: profileDir,
            sessionId,
            settleWaitMs: 0,
          }),
        );
        assert.isDefined(watcher);
        // Before any Turn 2 step is written, delta is undefined.
        assert.isUndefined(yield* watcher!.sampleLive());

        // Turn 2 Step 1 lands in SQLite.
        yield* seedDatabase(dbPath, (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            makeGenBlob({
              key: "turn2-step1",
              model: "Gemini 4 Hydrogen",
              tsSec: 1_780_000_020,
              uncached: 6_600,
              cached: 30_400,
              output: 750,
              reasoning: 250,
              ttftSec: 4,
              decodeSec: 2,
            }),
          ]),
        );

        const afterStep1 = yield* watcher!.sampleLive();
        assert.isDefined(afterStep1);
        assert.strictEqual(afterStep1!.liveTokenUsage.contextUsedTokens, 6_600 + 30_400 + 750);
        assert.strictEqual(afterStep1!.liveTokenUsage.inputTokens, 37_000);
        assert.strictEqual(afterStep1!.liveTokenUsage.cachedInputTokens, 30_400);
        assert.strictEqual(afterStep1!.liveTokenUsage.outputTokens, 750);
        assert.strictEqual(afterStep1!.liveTokenUsage.latestStepOutputTokens, 750);
        assert.strictEqual(afterStep1!.liveTokenUsage.latestStepDecodeMs, 2_000);

        // Turn 2 Step 2 lands in SQLite with higher context occupancy and faster decode speed.
        yield* seedDatabase(dbPath, (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            2,
            makeGenBlob({
              key: "turn2-step2",
              model: "Gemini 4 Hydrogen",
              tsSec: 1_780_000_035,
              uncached: 12_000,
              cached: 50_000,
              output: 1_200,
              reasoning: 400,
              ttftSec: 2,
              decodeSec: 3,
            }),
          ]),
        );

        const final = yield* watcher!.collectFinal();
        assert.isDefined(final);
        // Cumulative turn totals exclude Turn 1 baseline and sum Turn 2 Step 1 + Step 2:
        assert.strictEqual(final!.usage.inputTokens, 37_000 + 62_000);
        assert.strictEqual(final!.usage.cachedInputTokens, 30_400 + 50_000);
        assert.strictEqual(final!.usage.outputTokens, 750 + 1_200);
        assert.strictEqual(final!.usage.reasoningTokens, 250 + 400);
        assert.strictEqual(final!.usage.ttftMs, 3_000); // avg(4000, 2000)
        assert.strictEqual(final!.usage.decodeMs, 5_000); // 2000 + 3000
        assert.strictEqual(final!.usage.modelDurationMs, 11_000); // 6000 + 5000
        // Single-step context window occupancy MUST be Step 2 only (63,200), NOT cumulative sum!
        assert.strictEqual(final!.liveTokenUsage.contextUsedTokens, 12_000 + 50_000 + 1_200);
        // Latest step decode speed points to Step 2 (1200 / 3s = 400 tok/s).
        assert.strictEqual(final!.liveTokenUsage.latestStepOutputTokens, 1_200);
        assert.strictEqual(final!.liveTokenUsage.latestStepDecodeMs, 3_000);
        assert.deepStrictEqual(final!.models, ["gemini-4-hydrogen"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "restores Proto3 default genIdx=0, never cross-borrows timing via steps.idx, keeps f11/f12 single-missing atomic, and supports antigravity-cli watcher paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const tsProto = (sec: number, nanos = 0) => [
          ...protoNumber(1, sec),
          ...(nanos > 0 ? protoNumber(2, nanos) : []),
        ];
        const durProto = (sec: number, nanos = 0) => [
          ...(sec > 0 ? protoNumber(1, sec) : []),
          ...(nanos > 0 ? protoNumber(2, nanos) : []),
        ];

        const dbPath = path.join(dir, "proto3-and-single-missing.db");
        yield* seedDatabase(dbPath, (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
            yield* db.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB)");
            // GEN 0: has both f11=2s and f12=4s, linked by STEP 1 via f20={f2:1} (proto3 omits f3=0!)
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "Gemini 3 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(2, 1_000),
                    ...protoNumber(3, 400),
                    ...protoText(11, "gen0-key"),
                  ]),
                  ...protoBytes(11, durProto(2, 0)),
                  ...protoBytes(12, durProto(4, 0)),
                ]),
              ),
            ]);
            // GEN 1: ONLY f11=3s present (f12 missing -> must NOT fake durationMs=3000!)
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "Gemini 3 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(2, 2_000),
                    ...protoNumber(3, 500),
                    ...protoText(11, "gen1-f11-only"),
                  ]),
                  ...protoBytes(11, durProto(3, 0)),
                ]),
              ),
            ]);
            // GEN 2: ONLY f12=2.5s present (f11 missing -> decodeMs=2500, durationMs=undefined!)
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              2,
              new Uint8Array(
                protoBytes(1, [
                  ...protoText(19, "Gemini 3 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(2, 3_000),
                    ...protoNumber(3, 250),
                    ...protoText(11, "gen2-f12-only"),
                  ]),
                  ...protoBytes(12, durProto(2, 500_000_000)),
                ]),
              ),
            ]);
            // STEP 1 (idx=1 != genIdx=0!): has f20={f2: 1} (omits proto3 default f3=0!) + step timestamp
            // Notice idx=1 collides with GEN 1 if code wrongly looks up generationModels.get(steps.idx)!
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [
              1,
              15,
              new Uint8Array([
                ...protoBytes(1, tsProto(1_795_500_000)),
                ...protoBytes(6, tsProto(1_795_500_001)),
                ...protoBytes(7, tsProto(1_795_500_005)),
                ...protoBytes(8, tsProto(1_795_500_005)),
                ...protoBytes(9, [
                  ...protoNumber(2, 1_000),
                  ...protoNumber(3, 400),
                  ...protoText(11, "gen0-key"),
                ]),
                ...protoBytes(20, protoNumber(2, 1)),
              ]),
            ]);
            // STEP 5 (idx=5, f20.f3=1): linked to GEN 1 (f11-only), step has noisy 99s wall timestamps.
            // Native GEN 1 timingQuality=3 must win atomically over step timingQuality=1 (no leaking 99s durationMs!).
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [
              5,
              15,
              new Uint8Array([
                ...protoBytes(1, tsProto(1_795_500_100)),
                ...protoBytes(6, tsProto(1_795_500_101)),
                ...protoBytes(8, tsProto(1_795_500_199)),
                ...protoBytes(9, [
                  ...protoNumber(2, 2_000),
                  ...protoNumber(3, 500),
                  ...protoText(11, "gen1-f11-only"),
                ]),
                ...protoBytes(20, [...protoNumber(2, 1), ...protoNumber(3, 1)]),
              ]),
            ]);
            // STEP 9 (idx=9, f20.f3=2): linked to GEN 2 (f12-only)
            yield* db.run("INSERT INTO steps VALUES (?, ?, ?)", [
              9,
              15,
              new Uint8Array([
                ...protoBytes(1, tsProto(1_795_500_200)),
                ...protoBytes(8, tsProto(1_795_500_210)),
                ...protoBytes(9, [
                  ...protoNumber(2, 3_000),
                  ...protoNumber(3, 250),
                  ...protoText(11, "gen2-f12-only"),
                ]),
                ...protoBytes(20, [...protoNumber(2, 1), ...protoNumber(3, 2)]),
              ]),
            ]);
          }),
        );

        // Verify parity between direct reader and worker pool reader
        const direct = readAntigravityDatabaseDirect(dbPath, "proto3-and-single-missing", 0);
        assert.isNotNull(direct);
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const list = records(result);
        assert.strictEqual(list.length, 3);

        const rec0 = list.find((item) => item.dedupeKey === "antigravity:11:gen0-key");
        assert.isDefined(rec0);
        // GEN 0 received STEP 1's timestamp via Proto3 default genIdx=0 AND kept GEN 0's own f11/f12 (not GEN 1's!)
        assert.strictEqual(rec0?.timestampMs, 1_795_500_005_000);
        assert.strictEqual(rec0?.ttftMs, 2_000);
        assert.strictEqual(rec0?.decodeMs, 4_000);
        assert.strictEqual(rec0?.durationMs, 6_000);

        const rec1 = list.find((item) => item.dedupeKey === "antigravity:11:gen1-f11-only");
        assert.isDefined(rec1);
        assert.strictEqual(rec1?.ttftMs, 3_000);
        assert.isUndefined(rec1?.decodeMs);
        assert.isUndefined(rec1?.durationMs);

        const rec2 = list.find((item) => item.dedupeKey === "antigravity:11:gen2-f12-only");
        assert.isDefined(rec2);
        assert.isUndefined(rec2?.ttftMs);
        assert.strictEqual(rec2?.decodeMs, 2_500);
        assert.isUndefined(rec2?.durationMs);

        // Verify watcher finds official `antigravity-cli/conversations/<sessionId>.db` under profileDirectory
        const cliProfileDir = path.join(dir, "gemini-cli-profile");
        const cliConvDir = path.join(cliProfileDir, "antigravity-cli", "conversations");
        yield* fs.makeDirectory(cliConvDir, { recursive: true });
        yield* fs.copyFile(dbPath, path.join(cliConvDir, "cli-sess-1.db"));
        const cliWatcher = yield* Effect.promise(() =>
          makeAntigravityTurnUsageWatcher({
            profileDirectory: cliProfileDir,
            sessionId: "cli-sess-1",
            settleWaitMs: 0,
          }),
        );
        assert.isDefined(cliWatcher);
        // Baseline absorbed the 3 existing steps; adding a 4th step reports only the delta
        yield* seedDatabase(path.join(cliConvDir, "cli-sess-1.db"), (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3 Pro"),
                ...protoBytes(4, [
                  ...protoNumber(2, 500),
                  ...protoNumber(3, 150),
                  ...protoText(11, "cli-turn-new"),
                ]),
                ...protoBytes(11, durProto(1, 0)),
                ...protoBytes(12, durProto(2, 0)),
              ]),
            ),
          ]),
        );
        const cliFinal = yield* cliWatcher!.collectFinal();
        assert.isDefined(cliFinal);
        assert.strictEqual(cliFinal!.usage.outputTokens, 150);
        assert.strictEqual(cliFinal!.usage.decodeMs, 2_000);
        assert.strictEqual(cliFinal!.usage.decodedOutputTokens, 150);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
