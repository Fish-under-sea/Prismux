import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { WebSocketServer } from "ws";
import {
  CoreRpcClient,
  PrismuxDaemon,
  PrismuxProviderProbeService,
  TaskDispatchRouter,
  createDynamicDefaultModelResolver,
  parseCodexDefaultModelFromToml,
  resolveDefaultModelForProvider,
} from "../index.js";

const assert: typeof NodeAssert = NodeAssert;
const { after, describe, test } = NodeTest;
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = NodeFS;
const { tmpdir } = NodeOS;
const { join } = NodePath;

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

after(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("TaskDispatchRouter & PrismuxProviderProbeService dynamic default model resolution (Issue #13)", () => {
  test("falls back cleanly to 'default' / 'antigravity-default' with ZERO hardcoded version-pinned model IDs when unconfigured", () => {
    const dataDir = makeTempDir("pmx-router-clean-data-");
    const homeDir = makeTempDir("pmx-router-clean-home-");
    const router = new TaskDispatchRouter({ dataDir, homeDir, env: {} });

    const cases = [
      {
        prompt: "Implement pagination",
        callerKind: "human_desktop" as const,
        taskCategory: "backend_standard" as const,
        expectedProvider: "codex",
        expectedModel: "default",
        expectedEffort: "medium",
      },
      {
        prompt: "Fix concurrency deadlock",
        callerKind: "human_desktop" as const,
        taskCategory: "backend_hard" as const,
        expectedProvider: "codex",
        expectedModel: "default",
        expectedEffort: "high",
      },
      {
        prompt: "Polish UI layout",
        callerKind: "human_desktop" as const,
        taskCategory: "frontend" as const,
        expectedProvider: "antigravity",
        expectedModel: "antigravity-default",
        expectedEffort: "high",
      },
      {
        prompt: "Plan roadmap",
        callerKind: "human_desktop" as const,
        taskCategory: "planning" as const,
        expectedProvider: "antigravity",
        expectedModel: "antigravity-default",
        expectedEffort: "high",
      },
      {
        prompt: "Refactor Claude code",
        callerKind: "secretary_qq" as const,
        provider: "claudeAgent",
        expectedProvider: "claudeAgent",
        expectedModel: "default",
        expectedEffort: "medium",
      },
      {
        prompt: "Debug OpenCode",
        callerKind: "secretary_qq" as const,
        provider: "opencode",
        expectedProvider: "opencode",
        expectedModel: "default",
        expectedEffort: "medium",
      },
      {
        prompt: "Debug DSH",
        callerKind: "secretary_qq" as const,
        provider: "dsh",
        expectedProvider: "dsh",
        expectedModel: "default",
        expectedEffort: "medium",
      },
      {
        prompt: "Check Gemini",
        callerKind: "secretary_qq" as const,
        provider: "gemini",
        expectedProvider: "gemini",
        expectedModel: "default",
        expectedEffort: "medium",
      },
    ];

    for (const c of cases) {
      const routed = router.route(c);
      assert.equal(routed.provider, c.expectedProvider);
      assert.equal(routed.modelId, c.expectedModel);
      assert.equal(routed.reasoningEffort, c.expectedEffort);
      assert.ok(
        !/gpt-6\.2|claude-(?:opus|sonnet)-4-6|gemini-2\.5-pro|antigravity-commander/i.test(
          routed.modelId,
        ),
      );
      assert.ok(
        !/gpt-6\.2|claude-(?:opus|sonnet)-4-6|gemini-2\.5-pro|antigravity-commander/i.test(
          routed.routeReason,
        ),
      );
    }
  });

  test("honors exact 5-tier priority: explicit modelId > DI resolveDefaultModel > settings.json > chief slot > CLI config > caches/probe > fallback", () => {
    const dataDir = makeTempDir("pmx-router-prio-data-");
    const homeDir = makeTempDir("pmx-router-prio-home-");
    mkdirSync(join(dataDir, "caches"), { recursive: true });
    mkdirSync(join(dataDir, "userdata"), { recursive: true });
    mkdirSync(join(homeDir, ".codex"), { recursive: true });

    // Tier 4: Live disk cache
    writeFileSync(
      join(dataDir, "caches", "codex.json"),
      JSON.stringify({
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        status: "ready",
        models: [{ slug: "tier4-cache-model", isDefault: true }],
      }),
      "utf8",
    );

    // Tier 3c: CLI config
    writeFileSync(
      join(homeDir, ".codex", "config.toml"),
      'model = "tier3c-codex-toml-model"\n',
      "utf8",
    );

    // Tier 3b: Chief slot
    let chiefSlot: { activeProvider?: string; model?: string } | null = {
      activeProvider: "codex",
      model: "tier3b-chief-slot-model",
    };

    // Tier 3a: settings.json
    writeFileSync(
      join(dataDir, "userdata", "settings.json"),
      JSON.stringify({
        defaultModelSelection: { instanceId: "codex", model: "tier3a-settings-model" },
      }),
      "utf8",
    );

    let diOverride: string | undefined = "tier2-di-model";

    const router = new TaskDispatchRouter({
      dataDir,
      homeDir,
      env: {},
      getChiefSlot: () => chiefSlot,
      resolveDefaultModel: () => diOverride,
    });

    // Tier 1 beats everything verbatim (except synthetic "default")
    assert.equal(
      router.route({ prompt: "test", callerKind: "human_desktop", modelId: "tier1-explicit-model" })
        .modelId,
      "tier1-explicit-model",
    );

    // Synthetic "default" falls through Tier 1 to Tier 2 DI hook
    assert.equal(
      router.route({ prompt: "test", callerKind: "human_desktop", modelId: "default" }).modelId,
      "tier2-di-model",
    );

    // Disable Tier 2 -> Tier 3a settings.json wins
    diOverride = undefined;
    assert.equal(
      router.route({ prompt: "test", callerKind: "human_desktop" }).modelId,
      "tier3a-settings-model",
    );

    // Remove Tier 3a -> Tier 3b Chief slot wins
    writeFileSync(join(dataDir, "userdata", "settings.json"), JSON.stringify({}), "utf8");
    assert.equal(
      router.route({ prompt: "test", callerKind: "human_desktop" }).modelId,
      "tier3b-chief-slot-model",
    );

    // Switch Chief slot to another provider -> Tier 3c ~/.codex/config.toml wins
    chiefSlot = { activeProvider: "claudeAgent", model: "claude-chief-only" };
    assert.equal(
      router.route({ prompt: "test", callerKind: "human_desktop" }).modelId,
      "tier3c-codex-toml-model",
    );

    // Remove Tier 3c -> Tier 4 caches/codex.json wins
    writeFileSync(join(homeDir, ".codex", "config.toml"), "# no top-level model\n", "utf8");
    assert.equal(
      router.route({ prompt: "test", callerKind: "human_desktop" }).modelId,
      "tier4-cache-model",
    );
  });

  test("reads userdata/settings.json (and dev/settings.json fallback) matching providerInstances driver & fallbackModelSelection", () => {
    const dataDir = makeTempDir("pmx-router-settings-");
    const homeDir = makeTempDir("pmx-router-settings-home-");
    mkdirSync(join(dataDir, "dev"), { recursive: true });

    // dev/settings.json fallback when userdata/settings.json is absent
    writeFileSync(
      join(dataDir, "dev", "settings.json"),
      JSON.stringify({
        defaultModelSelection: { instanceId: "codex-work", model: "dev-custom-codex" },
        fallbackModelSelection: { instanceId: "claudeAgent", model: "dev-fallback-claude" },
        providerInstances: {
          "codex-work": { driver: "codex", enabled: true },
          "disabled-agy": { driver: "antigravity", enabled: false },
        },
      }),
      "utf8",
    );

    const resolver = createDynamicDefaultModelResolver({ dataDir, homeDir, env: {} });
    assert.equal(resolver("codex", "backend_standard"), "dev-custom-codex");
    assert.equal(resolver("claudeAgent", "backend_standard"), "dev-fallback-claude");

    // userdata/settings.json takes precedence over dev/settings.json
    mkdirSync(join(dataDir, "userdata"), { recursive: true });
    writeFileSync(
      join(dataDir, "userdata", "settings.json"),
      JSON.stringify({
        defaultModelSelection: { instanceId: "antigravity", model: "userdata-agy-model" },
        fallbackModelSelection: { instanceId: "codex", model: "userdata-codex-fallback" },
      }),
      "utf8",
    );
    assert.equal(resolver("antigravity", "frontend"), "userdata-agy-model");
    assert.equal(resolver("codex", "backend_hard"), "userdata-codex-fallback");
  });

  test("reads chief-slot.json from disk safely when getChiefSlot throws or is omitted", () => {
    const dataDir = makeTempDir("pmx-router-chief-disk-");
    const homeDir = makeTempDir("pmx-router-chief-home-");
    writeFileSync(
      join(dataDir, "chief-slot.json"),
      JSON.stringify({
        threadId: "chief-1",
        activeProvider: "claude-code",
        model: "chief-disk-claude-model",
      }),
      "utf8",
    );

    const resolved = resolveDefaultModelForProvider(
      { provider: "claudeAgent", taskCategory: "backend_standard" },
      {
        dataDir,
        homeDir,
        env: {},
        getChiefSlot: () => {
          throw new Error("not initialized yet");
        },
      },
    );
    assert.equal(resolved, "chief-disk-claude-model");
  });

  test("reads non-secret native CLI user defaults from CODEX_HOME/config.toml & CLAUDE_CONFIG_DIR/settings.json without touching secrets", () => {
    const dataDir = makeTempDir("pmx-router-cli-data-");
    const homeDir = makeTempDir("pmx-router-cli-home-");
    const customCodexHome = join(homeDir, "custom-codex");
    const customClaudeDir = join(homeDir, "custom-claude");
    mkdirSync(customCodexHome, { recursive: true });
    mkdirSync(customClaudeDir, { recursive: true });

    // Top-level model vs section-scoped model
    const toml = [
      "# Codex user config",
      'model = "user-codex-top-model" # inline comment',
      'model_provider = "custom_relay"',
      "",
      "[profiles.fast]",
      'model = "section-only-model"',
    ].join("\n");
    assert.equal(parseCodexDefaultModelFromToml(toml), "user-codex-top-model");
    assert.equal(
      parseCodexDefaultModelFromToml('[profiles.fast]\nmodel = "section-only-model"\n'),
      undefined,
    );

    writeFileSync(join(customCodexHome, "config.toml"), toml, "utf8");
    // Secret files that MUST NEVER be read or leaked
    writeFileSync(
      join(customCodexHome, "auth.json"),
      JSON.stringify({ tokens: { access_token: "secret-tok" } }),
      "utf8",
    );
    writeFileSync(
      join(customClaudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "secret-cc" } }),
      "utf8",
    );

    // Claude settings with ANTHROPIC_DEFAULT_OPUS_MODEL / ANTHROPIC_DEFAULT_SONNET_MODEL / ANTHROPIC_MODEL
    writeFileSync(
      join(customClaudeDir, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_API_KEY: "sk-ant-secret-do-not-read",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "custom-claude-opus-gateway",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "custom-claude-sonnet-gateway",
          ANTHROPIC_MODEL: "custom-claude-generic",
        },
      }),
      "utf8",
    );

    const router = new TaskDispatchRouter({
      dataDir,
      homeDir,
      env: {
        CODEX_HOME: customCodexHome,
        CLAUDE_CONFIG_DIR: customClaudeDir,
      },
    });

    const codexRes = router.route({ prompt: "Simple task", callerKind: "secretary_qq" });
    assert.equal(codexRes.modelId, "user-codex-top-model");
    assert.ok(!codexRes.routeReason.includes("secret-tok"));

    const claudeHard = router.route({
      prompt: "Debug concurrency",
      callerKind: "secretary_qq",
      provider: "claudeAgent",
      taskCategory: "backend_hard",
    });
    assert.equal(claudeHard.modelId, "custom-claude-opus-gateway");

    const claudePlan = router.route({
      prompt: "Design spec",
      callerKind: "secretary_qq",
      provider: "claudeAgent",
      taskCategory: "planning",
    });
    assert.equal(claudePlan.modelId, "custom-claude-opus-gateway");

    const claudeStd = router.route({
      prompt: "Add button",
      callerKind: "secretary_qq",
      provider: "claudeAgent",
      taskCategory: "backend_standard",
    });
    assert.equal(claudeStd.modelId, "custom-claude-sonnet-gateway");

    // Explicit `model` in Claude settings.json (with alias expansion when "opus")
    writeFileSync(
      join(customClaudeDir, "settings.json"),
      JSON.stringify({
        model: "opus",
        env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "bedrock.opus.custom-v1" },
      }),
      "utf8",
    );
    assert.equal(
      router.route({
        prompt: "Normal task",
        callerKind: "secretary_qq",
        provider: "claudeAgent",
        taskCategory: "backend_standard",
      }).modelId,
      "bedrock.opus.custom-v1",
    );

    writeFileSync(
      join(customClaudeDir, "settings.json"),
      JSON.stringify({ model: "direct-pinned-claude-model" }),
      "utf8",
    );
    assert.equal(
      router.route({
        prompt: "Normal task",
        callerKind: "secretary_qq",
        provider: "claudeAgent",
      }).modelId,
      "direct-pinned-claude-model",
    );
  });

  test("selects tier-matched / isDefault / first registered models from <dataDir>/caches/*.json without hardcoded IDs", () => {
    const dataDir = makeTempDir("pmx-router-caches-");
    const homeDir = makeTempDir("pmx-router-caches-home-");
    mkdirSync(join(dataDir, "caches"), { recursive: true });

    // Codex cache with custom models (no hardcoded gpt-6.2-*!)
    writeFileSync(
      join(dataDir, "caches", "codex.json"),
      JSON.stringify({
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        status: "ready",
        models: [
          { slug: "custom-mini", name: "Custom Mini", isCustom: false, isDefault: true },
          { slug: "custom-pro-max", name: "Custom Pro Max", isCustom: false },
        ],
      }),
      "utf8",
    );

    // ACP DSH cache (`acpRegistry_dsh.json`) with no `isDefault` -> first model for standard, reasoner for hard
    writeFileSync(
      join(dataDir, "caches", "acpRegistry_dsh.json"),
      JSON.stringify({
        instanceId: "acpRegistry_dsh",
        driver: "acpRegistry",
        displayName: "DeepSeek Harness",
        enabled: true,
        status: "ready",
        models: [
          { slug: "deepseek-chat", isCustom: false },
          { slug: "deepseek-reasoner", isCustom: false },
        ],
      }),
      "utf8",
    );

    // Disabled cache MUST be ignored
    writeFileSync(
      join(dataDir, "caches", "gemini.json"),
      JSON.stringify({
        instanceId: "gemini",
        driver: "gemini",
        enabled: false,
        status: "disabled",
        models: [{ slug: "disabled-gemini-model", isDefault: true }],
      }),
      "utf8",
    );

    const router = new TaskDispatchRouter({ dataDir, homeDir, env: {} });

    // backend_standard -> isDefault ("custom-mini")
    assert.equal(
      router.route({
        prompt: "Add endpoint",
        callerKind: "secretary_qq",
        taskCategory: "backend_standard",
      }).modelId,
      "custom-mini",
    );
    // backend_hard -> tier-matched high-tier ("custom-pro-max")
    assert.equal(
      router.route({
        prompt: "Fix deadlock",
        callerKind: "secretary_qq",
        taskCategory: "backend_hard",
      }).modelId,
      "custom-pro-max",
    );
    // DSH standard -> first registered ("deepseek-chat"); DSH hard -> tier-matched ("deepseek-reasoner")
    assert.equal(
      router.route({
        prompt: "Write docs",
        callerKind: "secretary_qq",
        provider: "dsh",
        taskCategory: "backend_standard",
      }).modelId,
      "deepseek-chat",
    );
    assert.equal(
      router.route({
        prompt: "Trace race condition",
        callerKind: "secretary_qq",
        provider: "dsh",
        taskCategory: "backend_hard",
      }).modelId,
      "deepseek-reasoner",
    );
    // Disabled gemini cache ignored -> falls back cleanly to "default"
    assert.equal(
      router.route({ prompt: "Test gemini", callerKind: "secretary_qq", provider: "gemini" })
        .modelId,
      "default",
    );
  });

  test("PrismuxProviderProbeService caches CoreProviderSummary.models from listProviders() non-destructively and feeds TaskDispatchRouter + PrismuxDaemon", async () => {
    const homeDir = makeTempDir("pmx-probe-models-home-");
    const dataDir = makeTempDir("pmx-probe-models-data-");

    // Start mock WS server implementing `provider.list` with custom registered models
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
    );

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: string; method: string };
        if (msg.method === "provider.list") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              ok: true,
              result: {
                providers: [
                  {
                    id: "codex",
                    state: "ready",
                    models: ["custom-mini", "custom-pro-max"],
                  },
                  {
                    id: "antigravity",
                    state: "ready",
                    models: [
                      { slug: "antigravity-default", name: "Current" },
                      { slug: "gemini-3-pro", isDefault: true },
                    ],
                  },
                  {
                    id: "gemini",
                    state: "disabled",
                    models: ["should-not-cache"],
                  },
                ],
              },
            }),
          );
        }
      });
    });

    const address = wss.address();
    assert.ok(address && typeof address === "object");
    const client = new CoreRpcClient({
      url: `ws://127.0.0.1:${address.port}`,
      autoReconnect: false,
    });
    cleanups.push(() => client.close());
    await client.connect();

    const probeService = new PrismuxProviderProbeService({
      coreRpcClient: client,
      homeDir,
      env: { OPENAI_BASE_URL: "https://relay.example/v1" },
      refreshEnv: () => undefined,
      cliProbe: async (cmd) =>
        cmd === "codex" || cmd === "agy"
          ? { found: true, path: join(homeDir, cmd), version: "1.0.0", latencyMs: 2 }
          : { found: false, path: null, version: null, latencyMs: 1 },
    });

    // Trigger probeAll -> calls fetchServerAuthMap -> caches listProviders().models non-destructively
    const report = await probeService.probeAll({
      providers: ["codex", "antigravity"],
      refresh: true,
    });
    assert.equal(report.providers.length, 2);

    assert.deepEqual(probeService.getCachedProviderModels("codex"), [
      "custom-mini",
      "custom-pro-max",
    ]);
    assert.deepEqual(probeService.getCachedProviderModels("agy"), [
      "antigravity-default",
      "gemini-3-pro",
    ]);
    assert.deepEqual(probeService.getCachedProviderModels("gemini"), []);

    const router = new TaskDispatchRouter({
      dataDir,
      homeDir,
      env: {},
      providerProbeService: probeService,
    });

    assert.equal(
      router.route({
        prompt: "Simple task",
        callerKind: "human_desktop",
        taskCategory: "backend_standard",
      }).modelId,
      "custom-mini",
    );
    assert.equal(
      router.route({
        prompt: "Fix concurrency deadlock",
        callerKind: "human_desktop",
        taskCategory: "backend_hard",
      }).modelId,
      "custom-pro-max",
    );
    assert.equal(
      router.route({
        prompt: "Polish UI layout",
        callerKind: "human_desktop",
        taskCategory: "frontend",
      }).modelId,
      "gemini-3-pro",
    );

    // Verify PrismuxDaemon wires dataDir + providerProbeService + chiefSlotProvider to taskDispatchRouter
    const daemonDir = makeTempDir("pmx-daemon-wired-");
    const daemon = new PrismuxDaemon({
      headless: true,
      dataDir: daemonDir,
      host: "127.0.0.1",
      port: 0,
      defaultChiefProvider: "claude-code",
      defaultChiefModel: "wired-chief-claude",
      disableAutoUpdateCheck: true,
    });
    // Even before daemon.start(), chiefSlotProvider handles uninitialized chiefManager cleanly without throwing
    const preStartRoute = daemon.taskDispatchRouter.route({
      prompt: "Check pre-start",
      callerKind: "secretary_qq",
      provider: "claudeAgent",
    });
    assert.ok(preStartRoute.modelId.length > 0);

    await daemon.start();
    cleanups.push(() => daemon.stop());

    // After daemon.start(), chiefSlotProvider returns live chief slot model!
    const postStartRoute = daemon.taskDispatchRouter.route({
      prompt: "Check chief-wired",
      callerKind: "secretary_qq",
      provider: "claudeAgent",
    });
    assert.equal(postStartRoute.modelId, "wired-chief-claude");
  });
});
