import {
  PrismuxReasoningEffortSlider,
  computeReasoningEffortStopPercent,
  resolveReasoningEffortStopIndexFromPointer,
} from "@prismux/appearance";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@prismux/core-contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@prismux/core-contracts/settings";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DSH_BRAND_COLOR, DSH_FISH_LOGO_PATH } from "../agentBrand";
import {
  publishSubscriptionWaiverState,
  resetSubscriptionWaiverStateCache,
} from "../SubscriptionRiskWaiverSection";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    hash,
    ...props
  }: {
    children?: unknown;
    to?: string;
    hash?: string;
    [key: string]: unknown;
  }) => (
    <a
      href={typeof to === "string" ? (hash ? `${to}#${hash}` : to) : undefined}
      data-hash={hash}
      {...props}
    >
      {children as never}
    </a>
  ),
  useNavigate: () => () => Promise.resolve(),
  useLocation: (opts?: {
    select?: (loc: { hash: string; pathname: string; state: Record<string, unknown> }) => unknown;
  }) => {
    const loc = { hash: "", pathname: "/settings/memory", state: {} };
    return opts?.select ? opts.select(loc) : loc;
  },
}));

import {
  GEMINI_QQ_FALLBACK_RECOMMENDED_LABEL,
  PrismuxMemorySettingsPage,
  PrismuxMemorySyncSettingsPage,
  buildChiefModelDropdownItems,
  buildChiefProviderOptions,
  buildQqGroupFallbackProviderOptions,
  formatChiefProviderLabel,
  reconcileChiefSelectionOnProviderChange,
  resolveChiefEffortSpec,
} from "./PrismuxMemorySyncSettingsPage";
import { PrismuxSyncSettingsPage } from "./PrismuxSyncSettingsPage";

function makeMockProvider(input: {
  instanceId: string;
  driver: string;
  displayName?: string;
  enabled?: boolean;
  models: ServerProvider["models"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-23T00:00:00.000Z",
    models: input.models,
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;
}

describe("PrismuxMemorySyncSettingsPage Chief Thread Slot logic & rendering", () => {
  beforeAll(async () => {
    await initializeGT({
      defaultLocale: "zh",
      locales: ["en", "zh"],
      loadTranslations: async () => ({}),
      cacheExpiryTime: null,
    });
  });

  beforeEach(() => {
    resetSubscriptionWaiverStateCache();
  });

  const mockProviders: ServerProvider[] = [
    makeMockProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "codex",
      models: [
        {
          slug: "gpt-6-astra",
          name: "GPT-6 Astra",
          isCustom: false,
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                type: "select",
                id: "reasoningEffort",
                label: "Reasoning effort",
                options: [
                  { id: "minimal", label: "Minimal" },
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra High" },
                ],
              },
            ],
          },
        } as ServerProvider["models"][number],
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
        } as ServerProvider["models"][number],
      ],
    }),
    makeMockProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          isDefault: true,
        } as ServerProvider["models"][number],
        {
          slug: "custom-claude-proxy",
          name: "Claude Proxy",
          subProvider: "OpenRouter",
          isCustom: true,
        } as ServerProvider["models"][number],
      ],
    }),
    makeMockProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      models: [
        {
          slug: "antigravity-default",
          name: "Default",
          isCustom: false,
          isDefault: true,
        } as ServerProvider["models"][number],
        {
          slug: "gemini-3-pro",
          name: "Gemini 3 Pro",
          isCustom: false,
        } as ServerProvider["models"][number],
        {
          slug: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          subProvider: "Anthropic",
          isCustom: false,
        } as ServerProvider["models"][number],
      ],
    }),
    makeMockProvider({
      instanceId: "dsh",
      driver: "dsh",
      displayName: "DeepSeek Harness",
      models: [
        {
          slug: "default",
          name: "Default",
          isCustom: false,
          isDefault: true,
        } as ServerProvider["models"][number],
        {
          slug: "deepseek-r1",
          name: "DeepSeek R1",
          isCustom: false,
        } as ServerProvider["models"][number],
      ],
    }),
  ];

  it("only includes live configured & enabled providers, deduplicates acpRegistry_dsh with whale logo, and excludes unconfigured or retired providers", () => {
    const options = buildChiefProviderOptions({
      serverProviders: [
        ...mockProviders,
        // Real acpRegistry DeepSeek Harness entry must merge into canonical "dsh" (no duplicate, no ACP hexagon)
        makeMockProvider({
          instanceId: "acpRegistry_dsh",
          driver: "acpRegistry",
          displayName: "DeepSeek Harness",
          models: [
            {
              slug: "deepseek-v4-pro",
              name: "DeepSeek V4 Pro",
              isCustom: false,
            } as ServerProvider["models"][number],
          ],
        }),
        // Disabled / unconfigured providers must NOT appear
        makeMockProvider({
          instanceId: "cursor",
          driver: "cursor",
          displayName: "Cursor",
          enabled: false,
          models: [{ slug: "cursor-fast", name: "Cursor Fast", isCustom: false } as ServerProvider["models"][number]],
        }),
        makeMockProvider({
          instanceId: "opencode",
          driver: "opencode",
          displayName: "OpenCode",
          enabled: false,
          models: [],
        }),
        // Retired omp must never appear even if marked enabled
        makeMockProvider({
          instanceId: "omp",
          driver: "omp",
          displayName: "oh-my-pi",
          enabled: true,
          models: [],
        }),
      ],
      settings: null,
      daemonAvailableProviders: [
        "claude-code",
        "codex",
        "antigravity",
        "dsh",
        "opencode",
        "cursor",
        "gemini",
        "pi",
        "omp",
      ],
    });

    const codexOpt = options.find((o) => o.value === "codex");
    const claudeOpt = options.find((o) => o.value === "claude-code");
    const agyOpt = options.find((o) => o.value === "antigravity");
    const dshOpt = options.find((o) => o.value === "dsh");

    expect(codexOpt?.label).toBe("Codex");
    expect(claudeOpt?.label).toBe("Claude");
    expect(claudeOpt?.label).not.toBe("Claude Code");
    expect(agyOpt?.label).toBe("Antigravity");
    expect(dshOpt?.label).toBe("DeepSeek Harness");

    // Strictly configured & enabled providers ONLY: no Cursor, Gemini CLI, OpenCode, Pi, OMP, or generic ACP duplicate!
    expect(options.map((o) => o.value)).toEqual(["codex", "claude-code", "antigravity", "dsh"]);
    expect(options.every((o) => o.configured)).toBe(true);
    expect(options.filter((o) => o.value === "dsh")).toHaveLength(1);
    expect(options.some((o) => o.value === "acp" || o.value === "acpRegistry")).toBe(false);
    expect(options.some((o) => o.value === "claudeAgent")).toBe(false);
    expect(options.some((o) => o.label === "codex")).toBe(false);
    expect(
      options.some((o) => /^(cursor|gemini|opencode|pi|omp|oh-my-pi)$/i.test(o.value)),
    ).toBe(false);

    // Ensure placeholder slugs ("antigravity-default", "default") AND unwaived AGY third-party models (Claude) are filtered out while first-party Gemini & merged models stay.
    expect(agyOpt?.models.map((m) => m.slug)).toEqual(["gemini-3-pro"]);
    expect(dshOpt?.models.map((m) => m.slug)).toEqual(["deepseek-r1", "deepseek-v4-pro"]);
    expect(claudeOpt?.models.map((m) => m.slug)).toEqual([
      "claude-opus-5-5",
      "custom-claude-proxy",
    ]);
    expect(claudeOpt?.models[1]?.subtitle).toContain("OpenRouter");

    // Once Switch A waiver is signed, AGY bundled third-party models become visible in Chief model list too
    const signedAgyOptions = buildChiefProviderOptions({
      serverProviders: mockProviders,
      settings: null,
      waiver: { signed: true, allowAntigravityAsControlledAgent: true },
    });
    expect(
      signedAgyOptions.find((o) => o.value === "antigravity")?.models.map((m) => m.slug),
    ).toEqual(["gemini-3-pro", "claude-sonnet-4-5"]);
  });

  it("orders Chief providers by settings.providerOrder and preserves user custom display names", () => {
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const dshId = ProviderInstanceId.make("acpRegistry_dsh");
    const options = buildChiefProviderOptions({
      serverProviders: [
        makeMockProvider({
          instanceId: codexId,
          driver: "codex",
          enabled: true,
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        }),
        makeMockProvider({
          instanceId: claudeId,
          driver: "claudeAgent",
          enabled: true,
          models: [
            {
              slug: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              isCustom: false,
              capabilities: null,
            },
          ],
        }),
        makeMockProvider({
          instanceId: dshId,
          driver: "acpRegistry",
          displayName: "DeepSeek Harness",
          enabled: true,
          models: [
            {
              slug: "deepseek-chat",
              name: "DeepSeek Chat",
              isCustom: false,
              capabilities: null,
            },
          ],
        }),
      ],
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerOrder: [dshId, claudeId, codexId],
        providerInstances: {
          [dshId]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            displayName: "dsh",
            config: { agentId: "dsh" },
          },
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            displayName: "主力 Claude",
          },
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            displayName: "备用 Codex",
          },
        },
      },
    });

    expect(options.map((opt) => opt.value)).toEqual(["dsh", "claude-code", "codex"]);
    expect(options.map((opt) => opt.label)).toEqual(["dsh", "主力 Claude", "备用 Codex"]);
  });

  it("aligns Claude naming strictly with agent settings (Claude by default, custom rename preserved) and supports ACP/Pi/custom providers", () => {
    expect(formatChiefProviderLabel("claude-code")).toBe("Claude");
    expect(formatChiefProviderLabel("claudeAgent")).toBe("Claude");
    expect(formatChiefProviderLabel("claude-code", "Claude")).toBe("Claude");
    expect(formatChiefProviderLabel("claudeAgent", "Claude")).toBe("Claude");
    expect(
      formatChiefProviderLabel("claude-code", "主力 Claude", { explicitCustomName: true }),
    ).toBe("主力 Claude");
    expect(formatChiefProviderLabel("codex", "codex", { driverKind: "codex" })).toBe("Codex");
    expect(formatChiefProviderLabel("pi")).toBe("Pi");
    expect(formatChiefProviderLabel("dsh")).toBe("DeepSeek Harness");

    // Cold-start fallback for claude-code uses "Claude" rather than "Claude Code"
    const coldClaude = buildChiefProviderOptions({
      serverProviders: [],
      settings: null,
      currentProvider: "claude-code",
    });
    expect(coldClaude).toHaveLength(1);
    expect(coldClaude[0]?.value).toBe("claude-code");
    expect(coldClaude[0]?.label).toBe("Claude");

    // Default Claude + Pi + ACP Registry providers (GLM / Qwen / Kimi)
    const multiAgentOptions = buildChiefProviderOptions({
      serverProviders: [
        makeMockProvider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          displayName: "Claude",
          models: [
            { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false } as ServerProvider["models"][number],
          ],
        }),
        makeMockProvider({
          instanceId: "pi",
          driver: "pi",
          displayName: "Pi",
          models: [{ slug: "pi-default", name: "Pi Default", isCustom: false } as ServerProvider["models"][number]],
        }),
        makeMockProvider({
          instanceId: "acpRegistry_glm",
          driver: "acpRegistry",
          displayName: "GLM Agent",
          models: [{ slug: "glm-5", name: "GLM-5", isCustom: false } as ServerProvider["models"][number]],
        }),
        makeMockProvider({
          instanceId: "acpRegistry_qwen",
          driver: "acpRegistry",
          displayName: "Qwen Code",
          models: [{ slug: "qwen3-coder", name: "Qwen3 Coder", isCustom: false } as ServerProvider["models"][number]],
        }),
        makeMockProvider({
          instanceId: "acpRegistry_kimi",
          driver: "acpRegistry",
          displayName: "Kimi Code",
          models: [{ slug: "kimi-k2", name: "Kimi K2", isCustom: false } as ServerProvider["models"][number]],
        }),
      ],
      settings: null,
    });
    expect(multiAgentOptions.find((o) => o.value === "claude-code")?.label).toBe("Claude");
    expect(multiAgentOptions.find((o) => o.value === "pi")?.label).toBe("Pi");
    expect(multiAgentOptions.find((o) => o.value === "glm-acp-agent")?.label).toBe("GLM Agent");
    expect(multiAgentOptions.find((o) => o.value === "qwen-code")?.label).toBe("Qwen Code");
    expect(multiAgentOptions.find((o) => o.value === "kimi-code")?.label).toBe("Kimi Code");

    // Rendered Chief tab shows "Claude" and never leaks "Claude Code"
    const claudeOnlyHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySyncSettingsPage
          serverProvidersOverride={[mockProviders[1]!]}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );
    expect(claudeOnlyHtml).toContain("Claude");
    expect(claudeOnlyHtml).not.toContain("Claude Code");
  });

  it("emits Daemon-safe ASCII provider IDs for local custom ACP agents with spaces or Chinese display names", () => {
    const safeDaemonProviderPattern = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
    const options = buildChiefProviderOptions({
      serverProviders: [
        makeMockProvider({
          instanceId: "acpRegistry_local_bot",
          driver: "acpRegistry",
          displayName: "My Local Bot",
          models: [{ slug: "local-1", name: "Local 1", isCustom: false } as ServerProvider["models"][number]],
        }),
        makeMockProvider({
          instanceId: "acpRegistry_cn_helper",
          driver: "acpRegistry",
          displayName: "我的自定义助手",
          models: [{ slug: "cn-1", name: "CN 1", isCustom: false } as ServerProvider["models"][number]],
        }),
        makeMockProvider({
          instanceId: "acpRegistry",
          driver: "acpRegistry",
          displayName: "通用本地代理",
          models: [{ slug: "gen-1", name: "Gen 1", isCustom: false } as ServerProvider["models"][number]],
        }),
        // Retired ACP omp must still be excluded
        makeMockProvider({
          instanceId: "acpRegistry_omp",
          driver: "acpRegistry",
          displayName: "oh-my-pi",
          models: [],
        }),
      ],
      settings: null,
    });

    const localBot = options.find((o) => o.label === "My Local Bot");
    const cnHelper = options.find((o) => o.label === "我的自定义助手");
    const genericAcp = options.find((o) => o.label === "通用本地代理");

    expect(localBot?.value).toBe("acpregistry_local_bot");
    expect(cnHelper?.value).toBe("acpregistry_cn_helper");
    expect(genericAcp?.value).toBe("acp");
    expect(options).toHaveLength(3);
    for (const opt of options) {
      expect(opt.value).toMatch(safeDaemonProviderPattern);
    }
  });

  it("falls back gracefully ONLY to currentProvider during cold start (never dumps dead unconfigured providers) and renders empty hint when none are configured", () => {
    expect(
      buildChiefProviderOptions({
        serverProviders: [],
        settings: null,
      }),
    ).toEqual([]);

    expect(
      buildChiefProviderOptions({
        serverProviders: [],
        settings: null,
        daemonAvailableProviders: ["cursor", "gemini", "opencode", "pi", "omp"],
        currentProvider: "codex",
      }).map((o) => o.value),
    ).toEqual(["codex"]);

    // Retired omp is excluded even if persisted as currentProvider
    expect(
      buildChiefProviderOptions({
        serverProviders: [],
        settings: null,
        currentProvider: "omp",
      }),
    ).toEqual([]);

    // All providers disabled -> empty list and clean empty hint linking to /settings/providers
    const disabledOnlyProviders = [
      makeMockProvider({
        instanceId: "codex",
        driver: "codex",
        enabled: false,
        models: [],
      }),
    ];
    expect(
      buildChiefProviderOptions({
        serverProviders: disabledOnlyProviders,
        settings: null,
      }),
    ).toEqual([]);

    const emptyHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySyncSettingsPage
          serverProvidersOverride={disabledOnlyProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );
    expect(emptyHtml).toContain("data-pmx-chief-empty-providers");
    expect(emptyHtml).toContain('href="/settings/providers"');
    expect(emptyHtml).toContain("智能体配置");
  });

  it("renders DeepSeek Harness with whale icon, allows AGY + Gemini Chief without waiver alongside QQ group fallback engine, and hides third-party AGY models until Switch A", () => {
    const dshOnlyProviders = [
      makeMockProvider({
        instanceId: "acpRegistry_dsh",
        driver: "acpRegistry",
        displayName: "DeepSeek Harness",
        models: [
          { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro", isCustom: false } as ServerProvider["models"][number],
        ],
      }),
    ];
    const dshHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySyncSettingsPage
          serverProvidersOverride={dshOnlyProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );
    expect(dshHtml).toContain("DeepSeek Harness");
    expect(dshHtml).toContain(DSH_FISH_LOGO_PATH);
    expect(dshHtml).toContain(DSH_BRAND_COLOR);

    // 2026-12-01 Section 6: Antigravity + Gemini is exempt WITHOUT waiver, shows no waiver blocker,
    // and surfaces the compliant QQ group fallback engine row!
    const agyOnlyProviders = [
      makeMockProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        models: [
          { slug: "gemini-3-pro", name: "Gemini 3 Pro", isCustom: false } as ServerProvider["models"][number],
          { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", isCustom: false } as ServerProvider["models"][number],
        ],
      }),
    ];
    const agyGeminiHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySyncSettingsPage
          serverProvidersOverride={agyOnlyProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );
    expect(agyGeminiHtml).not.toContain('data-pmx-chief-agy-waiver-banner="true"');
    expect(agyGeminiHtml).toContain("data-pmx-chief-qq-fallback-provider");
    expect(agyGeminiHtml).toContain("QQ 群聊独立合规引擎");
    expect(agyGeminiHtml).not.toContain("Claude Sonnet 4.5");

    // Once waiver is signed + Switch A ON, third-party models become selectable
    publishSubscriptionWaiverState({
      signed: true,
      waiverVersion: "v3-unified-2026",
      signedAt: "2026-11-25T16:00:00.000Z",
      allowAntigravityAsControlledAgent: true,
      allowExternalSubscriptionAgentsInSwarm: false,
      defaultLocked: true,
    });
    const allowedAgyHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySyncSettingsPage
          serverProvidersOverride={agyOnlyProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );
    expect(allowedAgyHtml).not.toContain('data-pmx-chief-agy-waiver-banner="true"');
    expect(allowedAgyHtml).toContain("data-pmx-chief-qq-fallback-provider");
  });

  it("preserves a compatibility fallback model item when a saved custom model is absent from the catalog", () => {
    const options = buildChiefProviderOptions({
      serverProviders: mockProviders,
      settings: null,
    });
    const codexOpt = options.find((o) => o.value === "codex");
    const items = buildChiefModelDropdownItems({
      providerOption: codexOpt,
      selectedModel: "legacy-custom-gpt-4.9",
    });

    expect(items[0]?.slug).toBe("legacy-custom-gpt-4.9");
    expect(items[0]?.label).toBe("当前配置：legacy-custom-gpt-4.9");
    expect(items[0]?.isCompatibilityFallback).toBe(true);
    expect(items.slice(1).map((m) => m.slug)).toEqual(["gpt-6-astra", "gpt-5.4"]);
  });

  it("resolves model-aware reasoning effort stops from capabilities and family presets", () => {
    const options = buildChiefProviderOptions({
      serverProviders: mockProviders,
      settings: null,
    });
    const codexOpt = options.find((o) => o.value === "codex")!;
    const astraModel = codexOpt.models.find((m) => m.slug === "gpt-6-astra");

    const astraSpec = resolveChiefEffortSpec({
      provider: "codex",
      modelSlug: "gpt-6-astra",
      modelOption: astraModel,
    });
    expect(astraSpec.source).toBe("model-capabilities");
    expect(astraSpec.stops.map((s) => s.value)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(astraSpec.stops.map((s) => s.label)).toEqual([
      "Minimal",
      "Low",
      "Medium",
      "High",
      "XHigh",
    ]);

    const codexDefaultSpec = resolveChiefEffortSpec({
      provider: "codex",
      modelSlug: "",
    });
    expect(codexDefaultSpec.source).toBe("model-family-preset");
    expect(codexDefaultSpec.stops.map((s) => s.value)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    const claudeSpec = resolveChiefEffortSpec({
      provider: "claude-code",
      modelSlug: "claude-opus-5-5",
    });
    expect(claudeSpec.familyId).toBe("claude");
    expect(claudeSpec.stops.map((s) => s.value)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultracode",
    ]);

    const gatewayClaudeSpec = resolveChiefEffortSpec({
      provider: "antigravity",
      modelSlug: "claude-sonnet-4-5",
    });
    expect(gatewayClaudeSpec.familyId).toBe("claude");
    expect(gatewayClaudeSpec.stops.some((s) => s.value === "ultracode")).toBe(true);
  });

  it("reconciles model and reasoning effort automatically when switching providers", () => {
    const options = buildChiefProviderOptions({
      serverProviders: mockProviders,
      settings: null,
    });

    const toClaude = reconcileChiefSelectionOnProviderChange({
      nextProviderRaw: "claudeAgent",
      providerOptions: options,
      currentModel: "gpt-5.4",
      currentEffort: "minimal",
    });
    expect(toClaude).toEqual({
      provider: "claude-code",
      model: "",
      reasoningEffort: "",
    });

    const toClaudeKeepEffort = reconcileChiefSelectionOnProviderChange({
      nextProviderRaw: "claude-code",
      providerOptions: options,
      currentModel: "gpt-5.4",
      currentEffort: "high",
    });
    expect(toClaudeKeepEffort).toEqual({
      provider: "claude-code",
      model: "",
      reasoningEffort: "high",
    });

    const toAgySharedModel = reconcileChiefSelectionOnProviderChange({
      nextProviderRaw: "antigravity",
      providerOptions: buildChiefProviderOptions({
        serverProviders: mockProviders,
        settings: null,
        waiver: { signed: true, allowAntigravityAsControlledAgent: true },
      }),
      currentModel: "claude-sonnet-4-5",
      currentEffort: "ultracode",
    });
    expect(toAgySharedModel).toEqual({
      provider: "antigravity",
      model: "claude-sonnet-4-5",
      reasoningEffort: "ultracode",
    });
  });

  it("renders Chief tab with single reasoning slider ONLY (no duplicate effort select), identity, AGENTS.md, and denoised copy", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySyncSettingsPage
          serverProvidersOverride={mockProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );

    expect(html).toContain("秘书与记忆");
    expect(html).toContain("data-pmx-chief-provider-select");
    expect(html).toContain("data-pmx-chief-model-select");
    // Single reasoning slider ONLY — duplicate effort <Select> dropdown is deleted!
    expect(html).toContain("data-pmx-chief-effort-slider");
    expect(html).not.toContain("data-pmx-chief-effort-select");
    expect(html).toContain("Codex");
    expect(html).toContain("跟随提供方默认");
    expect(html).not.toContain("可选模型覆盖（留空默认）");

    // Chief custom identity & independent AGENTS.md section
    expect(html).toContain("data-pmx-chief-name-input");
    expect(html).toContain("data-pmx-chief-agents-md-section");
    expect(html).toContain("data-pmx-chief-agents-md-editor");
    expect(html).toContain("~/.prismux/chief/AGENTS.md");
    expect(html).not.toContain("oh-my-pi");
    expect(html).not.toMatch(/magpie/i);
  });

  it("renders /settings/memory across 3 segmented tabs (chief / memory / obsidian) with fixed maintenance#diagnostics link and denoised copy", () => {
    // Tab 1: Chief
    const chiefTabHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySettingsPage
          serverProvidersOverride={mockProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="chief"
        />
      </GTProvider>,
    );
    expect(chiefTabHtml).toContain('id="prismux-memory"');
    expect(chiefTabHtml).toContain("data-pmx-memory-settings-page");
    expect(chiefTabHtml).toContain("主秘书与人设");
    expect(chiefTabHtml).toContain("混合记忆库");
    expect(chiefTabHtml).toContain("Obsidian 迁移");
    expect(chiefTabHtml).toContain("data-pmx-chief-provider-select");
    expect(chiefTabHtml).toContain("data-pmx-chief-effort-slider");
    expect(chiefTabHtml).not.toContain("data-pmx-chief-effort-select");
    expect(chiefTabHtml).toContain("data-pmx-chief-agents-md-editor");
    expect(chiefTabHtml).not.toContain('id="prismux-e2ee-sync"');

    // Tab 2: Memory (compact single-line KPI strip + namespace filter + fixed /settings/maintenance#diagnostics link)
    const memoryTabHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySettingsPage
          serverProvidersOverride={mockProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="memory"
        />
      </GTProvider>,
    );
    expect(memoryTabHtml).toContain('id="prismux-memory-engine"');
    expect(memoryTabHtml).toContain("data-pmx-memory-kpi-strip");
    expect(memoryTabHtml).toContain("data-pmx-memory-ns-filter");
    expect(memoryTabHtml).toContain('href="/settings/maintenance#diagnostics"');
    expect(memoryTabHtml).not.toContain('href="/settings/diagnostics"');
    expect(memoryTabHtml).not.toContain("POST /v1/memory/search");
    expect(memoryTabHtml).not.toContain("vec0.dll");
    expect(memoryTabHtml).not.toContain("_callerScope");

    // Tab 3: Obsidian migration
    const obsidianTabHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxMemorySettingsPage
          serverProvidersOverride={mockProviders}
          settingsOverride={null}
          daemonReadyOverride
          initialTabOverride="obsidian"
        />
      </GTProvider>,
    );
    expect(obsidianTabHtml).toContain("data-pmx-obsidian-agent-import");
    expect(obsidianTabHtml).toContain("由主秘书 Agent 智能整理后再入库（推荐）");
    expect(obsidianTabHtml).toContain("Agent 智能扫描与整理");
  });

  it("renders /settings/sync with a single header and 2 segmented tabs (overview & channels) with denoised copy", () => {
    const syncOverviewHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxSyncSettingsPage daemonReadyOverride initialTabOverride="overview" />
      </GTProvider>,
    );

    expect(syncOverviewHtml).toContain('id="prismux-sync"');
    expect(syncOverviewHtml).toContain("data-pmx-sync-settings-page");
    expect(syncOverviewHtml).toContain("Prismux 端到端加密同步");
    expect(syncOverviewHtml).toContain("同步概览与策略");
    expect(syncOverviewHtml).toContain("云端通道与密钥");
    expect(syncOverviewHtml).toContain('id="prismux-e2ee-sync"');
    expect(syncOverviewHtml).toContain("data-pmx-sync-upload");
    expect(syncOverviewHtml).toContain("data-pmx-sync-download");
    expect(syncOverviewHtml).toContain("data-pmx-sync-test-all");
    expect(syncOverviewHtml).toContain("data-pmx-sync-now");
    expect(syncOverviewHtml).toContain("data-pmx-sync-matrix-list");
    expect(syncOverviewHtml).not.toContain("Argon2id");
    expect(syncOverviewHtml).not.toContain("AEAD");
    expect(syncOverviewHtml).not.toContain("If-Match");
    expect(syncOverviewHtml).not.toContain('id="prismux-chief-slot"');
    expect(syncOverviewHtml).not.toContain('id="prismux-memory-engine"');
    expect(syncOverviewHtml).not.toMatch(/magpie/i);

    const syncChannelsHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={{}}>
        <PrismuxSyncSettingsPage
          daemonReadyOverride
          initialTabOverride="channels"
          initialChannelOverride="github"
        />
      </GTProvider>,
    );
    expect(syncChannelsHtml).toContain('data-pmx-sync-channel-tab="github"');
    expect(syncChannelsHtml).toContain('data-pmx-sync-channel-tab="webdav"');
    expect(syncChannelsHtml).toContain('data-pmx-sync-channel-tab="s3"');
    expect(syncChannelsHtml).toContain('data-pmx-sync-channel="github"');
    expect(syncChannelsHtml).toContain('data-pmx-sync-channel-expanded="false"');
    expect(syncChannelsHtml).toContain("data-pmx-sync-passphrase-input");
    expect(syncChannelsHtml).toContain('id="sync-portable"');
  });

  it("aligns reasoning runner linearly across [0%, 100%] with edge-clamped full-bleed geometry for N=2..7", () => {
    const allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    for (const count of [2, 3, 4, 5, 6, 7]) {
      const options = allLevels.slice(0, count);
      for (let i = 0; i < count; i += 1) {
        const expectedProgress = i / (count - 1);
        const expectedPercent = expectedProgress * 100;
        expect(computeReasoningEffortStopPercent(i, count)).toBeCloseTo(expectedPercent, 9);

        const html = renderToStaticMarkup(
          <PrismuxReasoningEffortSlider
            modelId="gemini-2.5-pro"
            provider="antigravity"
            options={options}
            value={options[i]}
            showStops
            showRunner
            compact
          />,
        );
        expect(html).toContain(`--pmx-progress:${expectedProgress}`);
        expect(html).toContain(`--pmx-re-progress:${expectedPercent}%`);
        expect(html).toContain(`--pmx-re-count:${count}`);

        const pointerX = 100 + expectedProgress * 600;
        expect(
          resolveReasoningEffortStopIndexFromPointer(pointerX, { left: 100, width: 600 }, count),
        ).toBe(i);
      }
    }
  });

  it("pins official Google Gemini CLI at the top of QQ Group fallback options with dynamic Gemini 4 models and Auto", () => {
    const baseWithoutGemini = buildChiefProviderOptions({
      serverProviders: mockProviders,
      settings: null,
    });
    const pinnedWithoutGemini = buildQqGroupFallbackProviderOptions(baseWithoutGemini);
    expect(pinnedWithoutGemini[0]?.value).toBe("gemini");
    expect(pinnedWithoutGemini[0]?.label).toBe(GEMINI_QQ_FALLBACK_RECOMMENDED_LABEL);
    expect(pinnedWithoutGemini[0]?.models.map((m) => m.slug)).toEqual(["auto"]);
    expect(pinnedWithoutGemini.some((opt) => opt.value === "antigravity")).toBe(false);

    const withLiveGemini = buildChiefProviderOptions({
      serverProviders: [
        ...mockProviders,
        makeMockProvider({
          instanceId: "gemini",
          driver: "gemini",
          displayName: "Gemini CLI",
          models: [
            { slug: "auto", name: "Auto（跟随 CLI 自动路由）", isCustom: false, isDefault: true },
            { slug: "gemini-4-pro", name: "Gemini 4 Pro", isCustom: false },
            { slug: "gemini-4-flash", name: "Gemini 4 Flash", isCustom: false },
          ],
        }),
      ],
      settings: null,
    });
    const pinnedWithLiveGemini = buildQqGroupFallbackProviderOptions(withLiveGemini);
    expect(pinnedWithLiveGemini[0]?.value).toBe("gemini");
    expect(pinnedWithLiveGemini[0]?.label).toBe(GEMINI_QQ_FALLBACK_RECOMMENDED_LABEL);
    expect(pinnedWithLiveGemini[0]?.models.map((m) => m.slug)).toEqual([
      "auto",
      "gemini-4-pro",
      "gemini-4-flash",
    ]);
  });
});
