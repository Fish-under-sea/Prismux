// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
  UsageDay,
} from "@prismux/core-contracts";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as NativeSessionCleanupService from "../orchestration-v2/NativeSessionCleanupService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import { BUNDLED_LITELLM_RATES_DOCUMENT } from "./bundledLitellmRates.ts";
import { parseRateTable } from "./usagePricing.ts";
import {
  buildLiveTurnLedgerRecord,
  ledgerRowToUsageRecord,
  mapDriverToUsageProvider,
  UsageLedgerStore,
  layer as usageLedgerLayer,
} from "./UsageLedgerStore.ts";
import * as UsageService from "./UsageService.ts";

describe("UsageLedgerStore", () => {
  it.effect(
    "applies Migration 108 cleanly, deduplicates repeated upserts with MAX/MIN semantics, suppresses live_turn when granular records exist, and keeps non-DSH ACP live_turn records",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const ledger = yield* UsageLedgerStore;
        const baseTs = Date.parse("2026-11-28T10:00:00Z");

        // 1. Live turn written first for DSH session-1 (inclusive inputTokens = 1000 -> uncached 200, cached 800)
        const dshLive = buildLiveTurnLedgerRecord({
          driver: "acpRegistry",
          providerInstanceId: "acp:deepseek-harness",
          providerSessionId: "dsh-sess-1",
          threadId: ThreadId.make("thread-dsh-1"),
          providerTurn: {
            id: ProviderTurnId.make("turn-1"),
            startedAt: DateTime.makeUnsafe(baseTs),
            completedAt: DateTime.makeUnsafe(baseTs + 1_500),
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 1_000,
              cachedInputTokens: 800,
              cacheCreationTokens: 0,
              outputTokens: 120,
              reasoningTokens: 40,
              hasSubagents: false,
              models: ["group/glm"],
            },
          },
          catalogDisplayName: "GLM5.4-Max · 付费组",
        });
        assert.isNotNull(dshLive);
        assert.strictEqual(dshLive!.provider, "dsh");
        assert.strictEqual(dshLive!.uncachedInputTokens, 200);
        assert.strictEqual(dshLive!.cachedInputTokens, 800);
        assert.strictEqual(dshLive!.catalogDisplayName, "GLM5.4-Max · 付费组");

        // 2. Live turn for non-DSH ACP agent (Kimi) which has no disk transcript scanner
        const kimiLive = buildLiveTurnLedgerRecord({
          driver: "acpRegistry",
          providerInstanceId: "acp:kimi",
          providerSessionId: "kimi-sess-1",
          threadId: ThreadId.make("thread-kimi-1"),
          providerTurn: {
            id: ProviderTurnId.make("turn-kimi-1"),
            startedAt: DateTime.makeUnsafe(baseTs + 5_000),
            completedAt: DateTime.makeUnsafe(baseTs + 7_000),
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              outputTokens: 400,
              hasSubagents: false,
              models: ["kimi-k2.5"],
            },
          },
        });
        assert.isNotNull(kimiLive);
        assert.strictEqual(kimiLive!.provider, "dsh");

        yield* ledger.upsertRecords([dshLive!, kimiLive!]);

        // Before granular scan arrives, BOTH live_turn records are returned
        const beforeGranular = yield* ledger.queryWindow({
          sinceMs: baseTs - 60_000,
          untilMs: baseTs + 60_000,
        });
        assert.strictEqual(beforeGranular.length, 2);

        // 3. Now granular DSH disk scan arrives for dsh-sess-1 (repeated twice to prove idempotency)
        const granularDsh = {
          provider: "dsh" as const,
          recordKey: "dsh:dsh-sess-1:step-1",
          sourceOrigin: "scan" as const,
          sessionId: "dsh-sess-1",
          sourceDir: "/home/user/.dsh/sessions",
          timestampMs: baseTs + 200,
          model: "group/glm",
          rateModel: null,
          catalogDisplayName: "GLM5.4-Max · 付费组",
          uncachedInputTokens: 200,
          cachedInputTokens: 800,
          cacheCreationTokens: 0,
          outputTokens: 120,
          reasoningTokens: 40,
          reportedCostUsd: null,
          speed: "standard" as const,
          ttftMs: 420,
          durationMs: 1_450,
        };
        yield* ledger.upsertRecords([granularDsh]);
        // Re-scan with slightly higher tokens & earlier timestamp -> MAX tokens / MIN timestamp, 0 duplication!
        yield* ledger.upsertRecords([
          {
            ...granularDsh,
            timestampMs: baseTs + 100,
            outputTokens: 135,
          },
        ]);

        const afterGranular = yield* ledger.queryWindow({
          sinceMs: baseTs - 60_000,
          untilMs: baseTs + 60_000,
        });
        // dsh-sess-1 live_turn is suppressed; only granular dsh-sess-1 + kimi-sess-1 live_turn remain!
        assert.strictEqual(afterGranular.length, 2);
        const dshRow = afterGranular.find((r) => r.sessionId === "dsh-sess-1");
        const kimiRow = afterGranular.find((r) => r.sessionId === "kimi-sess-1");
        assert.isDefined(dshRow);
        assert.isDefined(kimiRow);
        assert.strictEqual(dshRow!.sourceOrigin, "scan");
        assert.strictEqual(dshRow!.timestampMs, baseTs + 100);
        assert.strictEqual(dshRow!.outputTokens, 135);
        assert.strictEqual(kimiRow!.sourceOrigin, "live_turn");
        assert.strictEqual(kimiRow!.model, "kimi-k2.5");

        // Verify frozen catalogDisplayName prices group/glm cleanly via UsageAggregator!
        const rates = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);
        const aggregator = new UsageAggregator({
          timeZone: "UTC",
          sinceDay: UsageDay.make("2026-11-28"),
          untilDay: UsageDay.make("2026-11-28"),
          resolution: "day",
          rates,
        });
        for (const row of afterGranular) {
          aggregator.add(ledgerRowToUsageRecord(row), row.sourceDir);
        }
        const finished = aggregator.finish();
        const glmBucket = finished.buckets.find((b) => b.model === "group/glm");
        assert.isDefined(glmBucket);
        assert.strictEqual(glmBucket!.unpricedRecords, 0);
        assert.isAbove(glmBucket!.costUsd, 0);
      }).pipe(
        Effect.provide(
          usageLedgerLayer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect(
    "repairs persisted antigravity-model-<id> ghost rows via verified ANTIGRAVITY_MODEL_IDS while preserving 100% of tokens",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* UsageLedgerStore;
        const ts = Date.parse("2026-11-28T11:00:00Z");

        // Seed raw legacy ghost rows directly via SQL to simulate pre-upgrade ledger/backfill state
        for (const [idx, [ghostModel, tokens]] of (
          [
            ["antigravity-model-1535", 50_000],
            ["antigravity-model-1532", 40_000],
            ["antigravity-model-1533", 30_000],
            ["antigravity-model-1528", 20_000],
            ["antigravity-model-1525", 10_000],
            ["antigravity-model-1526", 15_000],
          ] as const
        ).entries()) {
          yield* sql`
            INSERT INTO usage_ledger_records (
              provider, record_key, source_origin, session_id, source_dir, timestamp_ms,
              model, uncached_input_tokens, cached_input_tokens, cache_creation_tokens,
              cache_creation_1h_tokens, output_tokens, reasoning_tokens, first_seen_at_ms, updated_at_ms
            ) VALUES (
              'antigravity', ${`ag:ghost:${idx}`}, 'scan', ${`sess-${idx}`}, '/ag/conversations', ${ts + idx},
              ${ghostModel}, ${tokens}, 0, 0, 0, 1000, 0, ${ts}, ${ts}
            )
          `;
        }

        const repaired = yield* ledger.repairAntigravityPlaceholders();
        assert.strictEqual(repaired, 6);

        const rows = yield* ledger.queryWindow({ sinceMs: ts - 10_000, untilMs: ts + 10_000 });
        assert.deepStrictEqual(
          rows.map((r) => [r.model, r.uncachedInputTokens]),
          [
            ["gemini-4-neon", 50_000],
            ["gemini-4-neon", 40_000],
            ["gemini-4-neon", 30_000],
            ["gemini-4-hydrogen", 20_000],
            ["gemini-4-hydrogen", 10_000],
            ["gemini-4-hydrogen", 15_000],
          ],
        );
      }).pipe(
        Effect.provide(
          usageLedgerLayer.pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );

  it.effect(
    "UsageService retains historical DSH usage permanently after deleting the native session directory and restarting",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pmx-ledger-e2e-"));
        try {
          const dshHome = NodePath.join(tempRoot, ".dsh");
          const sessionDir = NodePath.join(dshHome, "sessions", "proj-x", "sess-doomed");
          NodeFS.mkdirSync(sessionDir, { recursive: true });
          const ts = Date.parse("2026-11-28T12:00:00Z");
          const payload =
            [
              { type: "session", version: 4, id: "sess-doomed", createdAt: ts - 100 },
              { seq: 1, type: "step/start", time: ts, data: { turn: 1, step: 1 } },
              {
                seq: 2,
                type: "assistant/message",
                time: ts + 500,
                data: {
                  turn: 1,
                  step: 1,
                  usage: { inputTokens: 2_500, cacheReadTokens: 2_000, outputTokens: 300 },
                  message: {
                    source: { provider: "magpie", model: "deepseek-chat" },
                    content: [],
                  },
                },
              },
            ]
              .map((line) => JSON.stringify(line))
              .join("\n") + "\n";
          NodeFS.writeFileSync(
            NodePath.join(sessionDir, "session.jsonl.zstd"),
            NodeZlib.zstdCompressSync(Buffer.from(payload, "utf8")),
          );

          const sqliteLayer = NodeSqliteClient.layer({
            filename: NodePath.join(tempRoot, "statev2.sqlite"),
          });
          const ledgerLayer = usageLedgerLayer.pipe(Layer.provideMerge(sqliteLayer));
          const testLayer = Layer.mergeAll(
            ServerConfig.layerTest(tempRoot, { prefix: "pmx-ledger-svc-" }),
            ServerSettings.layerTest({
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [ProviderInstanceId.make("acp-deepseek-harness")]: {
                  driver: "acpRegistry",
                  enabled: true,
                  config: {
                    source: "local",
                    agentId: "deepseek-harness",
                    commandPath: "dsh",
                  },
                  environment: [{ name: "DSH_HOME", value: dshHome, sensitive: false }],
                },
              },
            }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 })),
                ),
              ),
            ),
            Layer.mock(AntigravityUsage.AntigravityUsage)({
              scan: () => Effect.succeed([]),
              awaitPersisted: Effect.void,
            }),
            Layer.mock(CodexUsageHistory.CodexUsageHistory)({
              resolve: () => Effect.succeed(new Map()),
            }),
            ledgerLayer,
          ).pipe(Layer.provideMerge(NodeServices.layer));

          const window = {
            sinceDay: UsageDay.make("2026-11-28"),
            untilDay: UsageDay.make("2026-11-28"),
            timeZone: "UTC",
          };

          yield* Effect.gen(function* () {
            const firstService = yield* UsageService.make;
            const firstSummary = yield* firstService.readSummary(window);
            const firstBucket = firstSummary.buckets.find((b) => b.provider === "dsh");
            assert.isDefined(firstBucket);
            assert.strictEqual(firstBucket!.totals.outputTokens, 300);
            yield* firstService.awaitPersisted;

            // Delete the entire ~/.dsh/sessions directory on disk!
            NodeFS.rmSync(NodePath.join(dshHome, "sessions"), { recursive: true, force: true });

            // Recreate UsageService from scratch (fresh in-memory cache, empty disk dir)
            const restartedService = yield* UsageService.make;
            const afterDelete = yield* restartedService.readSummary(window);
            const retainedBucket = afterDelete.buckets.find((b) => b.provider === "dsh");
            assert.isDefined(retainedBucket);
            assert.strictEqual(retainedBucket!.totals.outputTokens, 300);
            assert.strictEqual(retainedBucket!.totals.cachedInputTokens, 2_000);
            assert.isAbove(retainedBucket!.costUsd, 0);

            // Second scan after deletion still produces identical totals (0 double-counting)
            const repeated = yield* restartedService.readSummary(window);
            const repeatedBucket = repeated.buckets.find((b) => b.provider === "dsh");
            assert.strictEqual(repeatedBucket!.totals.outputTokens, 300);
          }).pipe(Effect.provide(testLayer));
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "NativeSessionCleanupService flushes DSH single-session records into UsageLedgerStore BEFORE deleting the session directory",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pmx-predelete-flush-"));
        const previousDshHome = process.env["DSH_HOME"];
        try {
          const dshHome = NodePath.join(tempRoot, ".dsh");
          process.env["DSH_HOME"] = dshHome;
          const sessionDir = NodePath.join(dshHome, "sessions", "proj-del", "sess-pre-flush");
          NodeFS.mkdirSync(sessionDir, { recursive: true });
          const ts = Date.parse("2026-11-28T13:00:00Z");
          const payload =
            [
              { type: "session", version: 4, id: "sess-pre-flush", createdAt: ts - 100 },
              { seq: 1, type: "step/start", time: ts, data: { turn: 1, step: 1 } },
              {
                seq: 2,
                type: "assistant/message",
                time: ts + 400,
                data: {
                  turn: 1,
                  step: 1,
                  usage: { inputTokens: 4_000, cacheReadTokens: 3_500, outputTokens: 250 },
                  message: { source: { provider: "magpie", model: "group/glm" }, content: [] },
                },
              },
            ]
              .map((line) => JSON.stringify(line))
              .join("\n") + "\n";
          NodeFS.writeFileSync(
            NodePath.join(sessionDir, "session.jsonl.zstd"),
            NodeZlib.zstdCompressSync(Buffer.from(payload, "utf8")),
          );

          let deletedNativeDir = false;
          const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledgerLayer = usageLedgerLayer.pipe(Layer.provideMerge(sqliteLayer));
          const cleanupLayer = NativeSessionCleanupService.layer.pipe(
            Layer.provideMerge(ledgerLayer),
            Layer.provide(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    driverKind: "acpRegistry",
                    deleteNativeSession: () =>
                      Effect.sync(() => {
                        NodeFS.rmSync(sessionDir, { recursive: true, force: true });
                        deletedNativeDir = true;
                      }),
                  } as never),
              }),
            ),
            Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
            Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
            Layer.provide(
              ServerConfig.layerTest(tempRoot, { prefix: "pmx-cleanup-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const cleanup = yield* NativeSessionCleanupService.NativeSessionCleanupService;
            const ledger = yield* UsageLedgerStore;
            yield* cleanup.deleteNativeSession({
              threadId: ThreadId.make("thread-pre-flush"),
              providerInstanceId: ProviderInstanceId.make("acp-deepseek-harness"),
              nativeSessionId: "sess-pre-flush",
              cwd: tempRoot,
            });
            assert.isTrue(deletedNativeDir);
            assert.isFalse(NodeFS.existsSync(sessionDir));

            const persisted = yield* ledger.queryWindow({
              sinceMs: ts - 60_000,
              untilMs: ts + 60_000,
            });
            assert.strictEqual(persisted.length, 1);
            assert.strictEqual(persisted[0]!.sessionId, "sess-pre-flush");
            assert.strictEqual(persisted[0]!.model, "group/glm");
            assert.strictEqual(persisted[0]!.outputTokens, 250);
          }).pipe(Effect.provide(cleanupLayer));
        } finally {
          if (previousDshHome === undefined) delete process.env["DSH_HOME"];
          else process.env["DSH_HOME"] = previousDshHome;
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it("maps provider drivers and ACP instances cleanly into UsageProviderKind", () => {
    assert.strictEqual(mapDriverToUsageProvider("codex"), "codex");
    assert.strictEqual(mapDriverToUsageProvider("claudeAgent"), "claude");
    assert.strictEqual(mapDriverToUsageProvider("antigravity"), "antigravity");
    assert.strictEqual(mapDriverToUsageProvider("opencode"), "opencode");
    assert.strictEqual(mapDriverToUsageProvider("pi"), "pi");
    assert.strictEqual(mapDriverToUsageProvider("acpRegistry", "acp:deepseek-harness"), "dsh");
    assert.strictEqual(mapDriverToUsageProvider("acpRegistry", "acp:kimi"), "dsh");
    assert.strictEqual(mapDriverToUsageProvider("acpRegistry", "acp:gemini"), "dsh");
  });
});
