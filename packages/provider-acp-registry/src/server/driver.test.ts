import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AcpRegistryOperationError,
  ProviderInstanceId,
  type ServerProvider,
} from "@prismux/core-contracts";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@prismux/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@prismux/provider-core/server/ProviderHost";
import * as TestProviderHost from "@prismux/provider-testing/TestProviderHost";
import { toCustomModelSetting } from "@prismux/core-shared/model";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  AcpRegistryDriver,
  applyAcpRegistryAvailableCommands,
  applyAcpRegistryLiveConfiguration,
  buildCheckedAcpRegistrySnapshot,
  checkAcpRegistryProviderReadiness,
  checkAcpRegistryProviderStatus,
  isAcpRegistryCacheValid,
  resolveAcpRegistryProbeCwd,
  updateAcpRegistryEnrichmentCache,
} from "./driver.ts";
import {
  acpRegistryAdvertisesModelCatalog,
  acpRegistryProbeResult,
  normalizeAcpRegistryLiveConfiguration,
} from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const identity = {
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  displayName: "Test ACP",
  accentColor: undefined,
  continuationKey: "acpRegistry:instance:acpRegistry_test",
};
const noSessionManagement = {
  canList: false,
  canLoad: false,
  canResume: false,
  canLogout: false,
  canDelete: false,
  canConfigureProviders: false,
} as const;

function catalogWithInspection(
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    search: () => Effect.die("unused search"),
    prepare: () => Effect.die("unused prepare"),
    inspect: () => Effect.succeed(inspection),
    resolve: () => Effect.die("unused resolve"),
    uninstallManagedBinary: () => Effect.die("unused uninstall"),
  };
}

function providerWithModels(
  models: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
  }>,
  currentModelId: string | null,
): ReturnType<typeof buildCheckedAcpRegistrySnapshot> {
  return buildCheckedAcpRegistrySnapshot({
    ...identity,
    settings: decodeSettings({ agentId: "test-agent" }),
    checkedAt: "2026-08-13T10:00:00.000Z",
    inspection: {
      status: "ready",
      agentId: "test-agent",
      version: "1.0.0",
      distribution: "npx",
    },
    probe: {
      probe: {
        instanceId: identity.instanceId,
        ready: true,
        icon: null,
        authMethods: [],
        models,
        currentModelId,
        configOptions: [],
        sessionManagement: noSessionManagement,
      },
      slashCommands: [],
      skills: [],
    },
  });
}

describe("acpRegistrySnapshotReadiness", () => {
  it("keeps the custom model display name and options saved by the Settings editor", () => {
    const fastMode = { id: "fast", label: "Fast mode", type: "boolean" } as const;
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [
          toCustomModelSetting({
            slug: "gateway/my-model",
            name: "My model",
            capabilities: { optionDescriptors: [fastMode] },
          }),
        ],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0", distribution: "npx" },
    });
    const model = snapshot.models.find((entry) => entry.slug === "gateway/my-model");
    expect(model?.name).toBe("My model");
    expect(model?.capabilities?.optionDescriptors).toEqual([fastMode]);
  });

  it("shows the version reported by a local ACP agent", () => {
    const probe = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: {
        protocolVersion: 1,
        agentInfo: { name: "Example agent", version: "1.5.9" },
      },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "example" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "example", version: null, distribution: "local" },
      probe: { probe, slashCommands: [], skills: [] },
    });
    expect(snapshot.version).toBe("1.5.9");
    const withoutVersion = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    expect(
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ source: "local", commandPath: "example" }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: { status: "ready", agentId: "example", version: null, distribution: "local" },
        probe: { probe: withoutVersion, slashCommands: [], skills: [] },
      }).version,
    ).toBeNull();
  });

  it("treats a live empty command advertisement as an authoritative replacement", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
        documentationUrl: "https://example.test/agent/setup",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "stale" }],
        skills: [{ name: "stale-skill", path: "stale", enabled: true }],
      },
    });

    const replaced = applyAcpRegistryAvailableCommands(
      provider,
      Option.some({ slashCommands: [], skills: [] }),
    );
    expect(replaced.slashCommands).toEqual([]);
    expect(replaced.skills).toEqual([]);
    expect(applyAcpRegistryAvailableCommands(provider, Option.none()).slashCommands).toEqual([
      { name: "stale" },
    ]);
    expect(provider.iconUrl).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/test-agent.svg",
    );
    expect(provider.setup).toMatchObject({
      canAuthenticate: false,
      documentationUrl: "https://example.test/agent/setup",
    });
  });

  it("keeps authentication unknown when an agent permits a discovery session before sign-in", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [{ id: "browser", name: "Browser", description: null, type: "agent" }],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(snapshot.auth.status).toBe("unknown");
    expect(snapshot.setup?.canAuthenticate).toBe(true);
    expect(
      applyAcpRegistryLiveConfiguration(
        snapshot,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).auth.status,
    ).toBe("unknown");
  });

  it("overlays live configuration without dropping probe-owned session capabilities", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "probe-model", name: "Probe model", description: null }],
          currentModelId: "probe-model",
          configOptions: [],
          sessionManagement: {
            canList: true,
            canLoad: true,
            canResume: true,
            canLogout: true,
            canDelete: true,
            canConfigureProviders: true,
          },
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live model", description: null }],
          currentModelId: "live-model",
          configOptions: [],
          modelsFromModelSelect: false,
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true }],
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).models,
    ).toEqual(provider.models);

    const liveOptions = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "high", label: "High" }],
        currentValue: "high",
      },
    ];
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [],
          currentModelId: null,
          configOptions: liveOptions,
          modelsFromModelSelect: false,
        },
        [],
      ).models,
    ).toMatchObject([
      {
        slug: "probe-model",
        isDefault: true,
        capabilities: { optionDescriptors: [{ id: "effort", currentValue: "high" }] },
      },
    ]);

    // Session configOptions describe the current model only.
    const sharedMode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "ask", label: "Ask" }],
      currentValue: "ask",
    };
    const twoModelList = [
      { id: "glm", name: "GLM", description: null },
      { id: "opus", name: "Opus", description: null },
    ];
    const afterGlm = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: twoModelList,
        currentModelId: "glm",
        configOptions: [...liveOptions, sharedMode],
        modelOptionIds: ["effort"],
      },
      [],
    );
    const twoModels = afterGlm.models;
    expect(twoModels.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "effort" }, { id: "mode" }] },
    });
    expect(
      twoModels.find((model) => model.slug === "opus")?.capabilities?.optionDescriptors ?? [],
    ).toEqual([sharedMode]);
    // A later session on another model keeps the options learned for this one.
    const afterOpus = applyAcpRegistryLiveConfiguration(
      afterGlm,
      {
        models: twoModelList,
        currentModelId: "opus",
        configOptions: [{ ...liveOptions[0]!, id: "thinking" }, sharedMode],
        modelOptionIds: ["thinking"],
      },
      [],
    ).models;
    expect(afterOpus.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "mode" }, { id: "effort" }] },
    });
    expect(afterOpus.find((model) => model.slug === "opus")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "thinking" }, { id: "mode" }] },
    });

    // Other models take the levels they advertise in `_meta`.
    const effort = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    };
    const advertised = applyAcpRegistryLiveConfiguration(
      provider,
      normalizeAcpRegistryLiveConfiguration([effort], undefined, {
        currentModelId: "opus",
        availableModels: [
          { modelId: "opus", name: "Opus" },
          {
            modelId: "haiku",
            name: "Haiku",
            _meta: { reasoningEfforts: [{ value: "low", label: "Low" }], reasoningEffort: "low" },
          },
          { modelId: "glm", name: "GLM", _meta: { supportsReasoningEffort: false } },
        ],
      }),
      [],
    ).models.map((model) => model.capabilities?.optionDescriptors ?? []);
    expect(advertised).toEqual([
      [{ ...liveOptions[0]!, role: "reasoning" }],
      [
        {
          ...liveOptions[0]!,
          role: "reasoning",
          options: [{ id: "low", label: "Low" }],
          currentValue: "low",
        },
      ],
      [],
    ]);
  });

  it("keeps each Mistral Vibe model's own thinking levels", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "mistral-vibe" }),
      checkedAt: "2026-11-18T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "mistral-vibe",
        version: "3.1.1",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    // Mistral Vibe 3.1.1 sends its levels under category "thinking", for the session's model only.
    const vibeSession = (model: string, levels: ReadonlyArray<string>) =>
      normalizeAcpRegistryLiveConfiguration([
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: ["mistral-large-4-0-3", "mistral-medium-3.5"].map((value) => ({
            value,
            name: value,
          })),
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thinking",
          type: "select",
          currentValue: "high",
          options: levels.map((value) => ({ value, name: value })),
        },
      ]);
    const thinking = (levels: ReadonlyArray<string>) => ({
      id: "thinking",
      label: "Thinking",
      type: "select",
      options: levels.map((id) => ({ id, label: id })),
      currentValue: "high",
      role: "reasoning",
    });
    const descriptors = (snapshot: typeof provider) =>
      snapshot.models.map((model) => [model.slug, model.capabilities?.optionDescriptors ?? []]);

    const onLarge = applyAcpRegistryLiveConfiguration(
      provider,
      vibeSession("mistral-large-4-0-3", ["low", "medium", "high"]),
      [],
    );
    expect(descriptors(onLarge)).toEqual([
      ["mistral-large-4-0-3", [thinking(["low", "medium", "high"])]],
      ["mistral-medium-3.5", []],
    ]);
    const onMedium = applyAcpRegistryLiveConfiguration(
      onLarge,
      vibeSession("mistral-medium-3.5", ["off", "high"]),
      [],
    );
    expect(descriptors(onMedium)).toEqual([
      ["mistral-large-4-0-3", [thinking(["low", "medium", "high"])]],
      ["mistral-medium-3.5", [thinking(["off", "high"])]],
    ]);
  });

  it("strips phantom Provider default / empty / default reasoning effort sentinels while preserving concrete effort levels", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "dsh" }),
      checkedAt: "2026-11-25T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "dsh",
        version: "0.1.0",
        distribution: "local",
      },
    });

    // DeepSeek Harness / ACP advertising "" ("Provider default"), "provider_default", "low", "high", "max"
    const normalizedDsh = normalizeAcpRegistryLiveConfiguration([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "deepseek-v4-pro",
        options: [{ value: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "",
        options: [
          { value: "", name: "Provider default" },
          { value: "provider_default", name: "Provider default" },
          { value: "default", name: "Default" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
      // Non-reasoning select option with a "default" mode must NOT be altered
      {
        id: "mode",
        name: "Session mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
    ]);

    const effort = normalizedDsh.configOptions.find((d) => d.id === "reasoning_effort");
    expect(effort).toEqual({
      id: "reasoning_effort",
      label: "Reasoning effort",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
    });
    const mode = normalizedDsh.configOptions.find((d) => d.id === "mode");
    expect(mode?.type === "select" ? mode.options.map((o) => o.id) : []).toEqual([
      "default",
      "plan",
    ]);

    // When a model advertises medium, phantom default cleanly falls back to medium
    const withMedium = normalizeAcpRegistryLiveConfiguration([
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "provider_default",
        options: [
          { value: "provider_default", name: "Provider default" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ]);
    expect(withMedium.configOptions[0]).toMatchObject({
      currentValue: "medium",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    });

    // Driver snapshot also sanitizes cached/direct live configurations carrying phantom sentinels
    const applied = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", description: null }],
        currentModelId: "deepseek-v4-pro",
        configOptions: [
          {
            id: "reasoning_effort",
            label: "Reasoning effort",
            type: "select",
            role: "reasoning",
            currentValue: "provider_default",
            options: [
              { id: "provider_default", label: "Provider default" },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
              { id: "max", label: "Max" },
            ],
          },
        ],
        modelOptionIds: ["reasoning_effort"],
        modelsFromModelSelect: true,
      },
      [],
    );
    const modelEffort = applied.models[0]?.capabilities?.optionDescriptors?.find(
      (d) => d.id === "reasoning_effort",
    );
    expect(modelEffort).toEqual({
      id: "reasoning_effort",
      label: "Reasoning effort",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
    });
  });

  it("projects discovery without claiming authentication when no login methods are advertised", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [" custom-model ", "gpt-discovered"],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "gpt-discovered", name: "GPT Discovered", description: null }],
          currentModelId: "gpt-discovered",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "plan", description: "Create a plan", input: { hint: "topic" } }],
        skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
      },
    });

    expect(snapshot.auth).toEqual({ status: "unknown", canLogout: false });
    expect(snapshot.supportsTextGeneration).toBe(true);
    expect(
      snapshot.models.map(({ slug, name, isCustom, isDefault }) => ({
        slug,
        name,
        isCustom,
        isDefault,
      })),
    ).toEqual([
      {
        slug: "gpt-discovered",
        name: "GPT Discovered",
        isCustom: false,
        isDefault: true,
      },
      {
        slug: "custom-model",
        name: "custom-model",
        isCustom: true,
        isDefault: undefined,
      },
    ]);
    expect(snapshot.slashCommands).toEqual([
      { name: "plan", description: "Create a plan", input: { hint: "topic" } },
    ]);
    expect(snapshot.skills).toEqual([
      { name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true },
    ]);
  });

  it("keeps a default model only when the agent advertises none", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "uvx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(snapshot.models.map((model) => model.slug)).toEqual(["default"]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
  });

  it.each(["registry", "local"] as const)(
    "reports failed authentication after successful %s inspection",
    (source) => {
      const snapshot = buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({
          source,
          ...(source === "local" ? { commandPath: "test-agent" } : { agentId: "test-agent" }),
          authMethodId: "grok-login",
        }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "test-agent",
          version: source === "local" ? null : "1.0.0",
          distribution: source === "local" ? "local" : "binary",
        },
        probeError: new AcpRegistryOperationError({
          reason: "authentication_failed",
          message: "Login required.",
          authMethods: [
            {
              id: "api-key",
              name: "API key",
              description: null,
              type: "env_var",
            },
            {
              id: "grok-login",
              name: "Log in with Grok",
              description: null,
              type: "agent",
            },
          ],
        }),
      });

      expect(snapshot).toMatchObject({
        installed: true,
        version: source === "local" ? null : "1.0.0",
        status: "warning",
        setup: { canAuthenticate: true },
        auth: {
          status: "unauthenticated",
          type: "agent",
          label: "Log in with Grok",
        },
        message: 'Sign in in provider settings using "Log in with Grok".',
      });
    },
  );

  it.effect("runs the disposable probe only after local inspection is ready", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ agentId: "test-agent" });
      const environment = { PATH: "/provider/bin" };
      let receivedEnvironment: NodeJS.ProcessEnv | undefined;
      const snapshot = yield* checkAcpRegistryProviderStatus(
        {
          ...identity,
          settings,
          cwd: "/workspace",
          environment,
        },
        (input) =>
          Effect.sync(() => {
            receivedEnvironment = input.environment;
            return {
              probe: {
                instanceId: identity.instanceId,
                ready: true as const,
                icon: null,
                authMethods: [],
                models: [{ id: "agent-model", name: "Agent Model", description: null }],
                currentModelId: "agent-model",
                configOptions: [],
                sessionManagement: noSessionManagement,
              },
              slashCommands: [{ name: "review" }],
              skills: [],
            };
          }),
      ).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
        ),
      );

      expect(receivedEnvironment).toEqual({ ...environment, MISE_OFFLINE: "1" });
      expect(snapshot).toMatchObject({
        auth: { status: "unknown" },
        models: [{ slug: "agent-model" }],
        slashCommands: [{ name: "review" }],
        skills: [],
      });
    }),
  );

  it.effect("publishes concrete local readiness before background ACP discovery", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkAcpRegistryProviderReadiness({
        ...identity,
        settings: decodeSettings({ agentId: "test-agent" }),
        environment: { PATH: "/provider/bin" },
      }).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
        ),
      );

      expect(snapshot).toMatchObject({
        installed: true,
        status: "ready",
        version: "1.0.0",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
      });
    }),
  );

  it("keeps a richer probed catalog when a live session reports one provisional model", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const fallbackSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "smodel", name: "Default", description: null }],
        currentModelId: "smodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(fallbackSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(fallbackSelected.models.find((m) => m.slug === "auto")?.isDefault).toBe(true);

    const liveSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "auto", name: "Auto", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(liveSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(liveSelected.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
    expect(liveSelected.models.find((m) => m.slug === "auto")?.isDefault).not.toBe(true);
  });

  it("honors an explicit single-model select even when it is absent from the probe catalog", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const entitled = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "gmodel", name: "GPT-Pro", description: null }],
        currentModelId: "gmodel",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      [],
    );
    expect(entitled.models.map((m) => m.slug)).toEqual(["gmodel"]);
    expect(entitled.models.find((m) => m.slug === "gmodel")?.isDefault).toBe(true);

    const narrowed = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "qmodel", name: "Qwen", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      [],
    );
    expect(narrowed.models.map((m) => m.slug)).toEqual(["qmodel"]);
    expect(narrowed.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
  });
});

describe("acpRegistryEnrichmentCache", () => {
  it("reuses a local probe until expiry even when inspection has no version", () => {
    const entry = { provider: providerWithModels([], null), expiresAt: 1_000 };
    expect(isAcpRegistryCacheValid(entry, null, true, 999)).toBe(true);
    expect(isAcpRegistryCacheValid(entry, null, true, 1_000)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "2.0.0", false, 999)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "1.0.0", false, 999)).toBe(true);
  });
  const settledConfiguration = {
    models: [
      { id: "auto", name: "Auto", description: null },
      { id: "qmodel", name: "Qwen", description: null },
      { id: "kmodel", name: "Kimi", description: null },
    ],
    currentModelId: "auto",
    configOptions: [],
    modelsFromModelSelect: true,
  };

  it("does not renew the cache deadline when live configuration is replayed unchanged", () => {
    const provider = providerWithModels(settledConfiguration.models, "auto");
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const replayed = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 2_000,
    });

    expect(replayed).toBe(cache);
    expect(replayed.entry?.expiresAt).toBe(1_000);
  });

  it("updates the cache and promotes the expiry when live configuration discovers a catalog", () => {
    const provider = providerWithModels(
      [{ id: "smodel", name: "Default", description: null }],
      "smodel",
    );
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.entry?.provider.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect((updated.entry?.expiresAt ?? 0) - 5_000).toBe(15 * 60 * 1_000);
    expect(updated.generation).toBe(2);
  });

  it("advances the cache epoch when a live update arrives before any probe lands", () => {
    const cache = { generation: 4, entry: null };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.generation).toBe(5);
    expect(updated.entry).toBeNull();
  });
});

describe("acpRegistryAdvertisesModelCatalog", () => {
  it("counts choices inside option groups and available model state", () => {
    expect(
      acpRegistryAdvertisesModelCatalog([
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "auto",
          options: [
            {
              groupId: "qwen",
              name: "Qwen",
              options: [
                { value: "auto", name: "Auto" },
                { value: "qmodel", name: "Qwen3.8-Max" },
              ],
            },
          ],
        },
      ]),
    ).toBe(true);
    expect(
      acpRegistryAdvertisesModelCatalog([
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "smodel",
          options: [{ value: "smodel", name: "Sonus" }],
        },
      ]),
    ).toBe(false);
    expect(acpRegistryAdvertisesModelCatalog(undefined)).toBe(false);
    expect(
      acpRegistryAdvertisesModelCatalog(undefined, {
        availableModels: [
          { modelId: "auto", name: "Auto", description: null },
          { modelId: "qmodel", name: "Qwen", description: null },
        ],
        currentModelId: "auto",
      }),
    ).toBe(true);
  });
});

const fakeAgentSource = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "fake", version: "1.5.9" } },
    });
  } else if (method === "session/new") {
    const modelIds = JSON.parse(readFileSync(process.argv[2], "utf8"));
    send({
      id,
      result: {
        sessionId: "probe-session",
        models: {
          currentModelId: modelIds[0],
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`;

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(driverLayer, { excludeTestServices: true })("AcpRegistryDriver", (it) => {
  it.effect("creates without inspecting the agent, which may fetch the registry", () =>
    Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({ status: "unconfigured" }),
          inspect: () => Effect.die("inspected during creation"),
        }),
      );
      expect(yield* instance.snapshot.getSnapshot).toMatchObject({
        installed: false,
        message: "Checking ACP Registry agent readiness...",
      });
    }),
  );

  it.effect("drops cached and session-reported models when its caches are invalidated", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "other-model"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const modelSlugs = instance.snapshot.streamChanges.pipe(
        Stream.map((snapshot) => snapshot.models.map((model) => model.slug)),
      );
      const waitForModels = (expected: ReadonlyArray<string>) =>
        modelSlugs.pipe(
          Stream.filter((slugs) => slugs.join() === expected.join()),
          Stream.runHead,
        );

      const probed = yield* waitForModels(["old-model", "other-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "old-model",
          availableModels: [
            { modelId: "old-model", name: "old-model" },
            { modelId: "session-model", name: "session-model" },
          ],
        }),
      );
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "new-model"]));

      const refreshed = yield* waitForModels(["old-model", "new-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      expect(Option.isSome(yield* Fiber.join(refreshed))).toBe(true);
    }),
  );

  it.effect("keeps a local agent's reported version through the next readiness check", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a"]));

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "local", commandPath: "agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "agent",
            version: null,
            distribution: "local",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "local" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const probed = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.version === "1.5.9"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);

      const nextPublished = yield* instance.snapshot.streamChanges.pipe(
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      const next = yield* Fiber.join(nextPublished);
      expect(Option.map(next, (snapshot) => snapshot.version)).toEqual(Option.some("1.5.9"));
    }),
  );

  it.effect("keeps options learned for each model across a refresh", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const effortBySlug = (snapshot: ServerProvider) =>
        snapshot.models
          .map(
            (model) =>
              `${model.slug}:${(model.capabilities?.optionDescriptors ?? []).map((option) => option.id).join("+")}`,
          )
          .join();
      const waitFor = (expected: string) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => effortBySlug(snapshot) === expected),
          Stream.runHead,
        );
      const session = (currentModelId: string) =>
        normalizeAcpRegistryLiveConfiguration(
          [
            {
              id: "effort",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          undefined,
          {
            currentModelId,
            availableModels: [
              { modelId: "model-a", name: "model-a" },
              { modelId: "model-b", name: "model-b" },
            ],
          },
        );

      const probed = yield* waitFor("model-a:,model-b:").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      const learned = yield* waitFor("model-a:effort,model-b:effort").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-b"));
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-a"));
      yield* Fiber.join(learned);

      yield* instance.snapshot.refresh;
      expect(effortBySlug(yield* instance.snapshot.getSnapshot)).toBe(
        "model-a:effort,model-b:effort",
      );
    }),
  );

  it.effect(
    "probes per-model thought_level across all models for model-select ACP agents like agy acp",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-agy-probe-" });
        const agentPath = path.join(directory, "agy-fake.mjs");
        const agyAgentSource = `
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const thinkingByModel = {
  "gemini-4-neon": {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
    ],
  },
  "gemini-4-argon": {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  "claude-opus-5.5": {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
  "fast-plain": null,
};
let currentModel = "gemini-4-neon";
const configFor = (modelId) => {
  const modelOpt = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: modelId,
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      { value: "claude-opus-5.5", name: "Claude Opus 5.5" },
      { value: "fast-plain", name: "Fast Plain" },
    ],
  };
  const thinking = thinkingByModel[modelId];
  return thinking ? [modelOpt, thinking] : [modelOpt];
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
        agentInfo: { name: "antigravity-acp", version: "1.6.0" },
      },
    });
  } else if (method === "session/new") {
    send({
      id,
      result: { sessionId: "agy-probe", configOptions: configFor(currentModel) },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "agy-probe",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else if (method === "session/set_config_option") {
    if (params?.configId === "model" && typeof params?.value === "string") {
      currentModel = params.value;
    }
    send({ id, result: { configOptions: configFor(currentModel) } });
  } else {
    send({ id, result: {} });
  }
});
`;
        yield* fileSystem.writeFileString(agentPath, agyAgentSource);

        const instance = yield* AcpRegistryDriver.create({
          instanceId: identity.instanceId,
          displayName: "Local agy",
          enabled: true,
          environment: [],
          config: decodeSettings({ source: "local", commandPath: "agy.exe" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "agy",
              version: null,
              distribution: "local",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: { command: process.execPath, args: [agentPath] },
              }),
          }),
        );

        const probed = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.models.length === 4),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        const snapshot = Option.getOrThrow(yield* Fiber.join(probed));

        const describe = (slug: string) => {
          const model = snapshot.models.find((entry) => entry.slug === slug);
          const thinking = model?.capabilities?.optionDescriptors?.find(
            (descriptor) => descriptor.id === "thought_level",
          );
          return thinking?.type === "select"
            ? {
                default: model?.isDefault ?? false,
                currentValue: thinking.currentValue,
                levels: thinking.options.map((choice) => choice.id),
              }
            : { default: model?.isDefault ?? false, currentValue: undefined, levels: [] };
        };

        expect(describe("gemini-4-neon")).toEqual({
          default: true,
          currentValue: "high",
          levels: ["low", "medium", "high", "xhigh"],
        });
        expect(describe("gemini-4-argon")).toEqual({
          default: false,
          currentValue: "medium",
          levels: ["low", "medium", "high"],
        });
        expect(describe("claude-opus-5.5")).toEqual({
          default: false,
          currentValue: "high",
          levels: ["low", "high"],
        });
        expect(describe("fast-plain")).toEqual({
          default: false,
          currentValue: undefined,
          levels: [],
        });
      }),
  );

  it.effect(
    "discovers per-workspace DSH skills via snapshotForCwd without leaking across workspaces and preserves DSH skills on live command updates",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-dsh-workspace-" });
        const dshHome = path.join(root, "dsh-home");
        const agentsHome = path.join(root, "agents-home");
        const repoA = path.join(root, "repo-a");
        const repoB = path.join(root, "repo-b");

        yield* fileSystem.makeDirectory(path.join(dshHome, "skills", "tdd"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(dshHome, "skills", "tdd", "SKILL.md"),
          "---\nname: tdd\ndescription: User TDD skill\n---\n",
        );
        yield* fileSystem.makeDirectory(path.join(repoA, ".dsh", "skills", "alpha-skill"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(repoA, ".dsh", "skills", "alpha-skill", "SKILL.md"),
          "---\nname: alpha-skill\ndescription: Repo A only skill\n---\n",
        );
        yield* fileSystem.makeDirectory(path.join(repoB, ".agents", "skills", "beta-skill"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(repoB, ".agents", "skills", "beta-skill", "SKILL.md"),
          "---\nname: beta-skill\ndescription: Repo B only skill\n---\n",
        );
        const fakeDshPath = path.join(root, "fake-dsh-acp.mjs");
        yield* fileSystem.writeFileString(
          fakeDshPath,
          `import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [],
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
      },
    });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "dsh-probe-1",
        models: {
          currentModelId: "deepseek-v4-pro",
          availableModels: [{ modelId: "deepseek-v4-pro", name: "deepseek-v4-pro" }],
        },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("dsh-ws-test"),
          displayName: "DeepSeek Harness",
          enabled: true,
          environment: [
            { name: "DSH_HOME", value: dshHome, sensitive: false },
            { name: "AGENTS_HOME", value: agentsHome, sensitive: false },
          ],
          config: decodeSettings({
            source: "local",
            commandPath: "dsh",
            commandArgs: ["acp"],
          }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "dsh",
              version: "0.2.2",
              distribution: "local",
            }),
            resolve: (_settings, _cwd, env) =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: {
                  command: process.execPath,
                  args: [fakeDshPath],
                  ...(env === undefined ? {} : { env }),
                },
              }),
          }),
        );

        yield* instance.snapshot.refresh;
        const initial = yield* instance.snapshot.getSnapshot;
        expect(initial.slashCommands.map((cmd) => cmd.name)).toEqual(
          expect.arrayContaining(["plan", "goal", "permission", "feedback"]),
        );
        expect(initial.skills.map((skill) => skill.name)).toContain("tdd");

        expect(instance.snapshotForCwd).toBeDefined();
        const snapA = yield* instance.snapshotForCwd!(repoA);
        expect(snapA.skills.map((skill) => skill.name)).toEqual(["alpha-skill", "tdd"]);
        expect(snapA.skills[0]?.scope).toBe("project");

        const snapB = yield* instance.snapshotForCwd!(repoB);
        expect(snapB.skills.map((skill) => skill.name)).toEqual(["beta-skill", "tdd"]);
        expect(snapB.skills.some((skill) => skill.name === "alpha-skill")).toBe(false);

        // Publishing an empty live available_commands_update must never wipe DSH built-ins or disk skills
        yield* coordinator.publishAvailableCommands(instance.instanceId, {
          slashCommands: [{ name: "compact", description: "Native compact" }],
          skills: [],
        });
        const afterLive = yield* instance.snapshotForCwd!(repoB);
        expect(afterLive.slashCommands.map((cmd) => cmd.name)).toEqual(
          expect.arrayContaining(["compact", "plan", "goal", "permission", "feedback"]),
        );
        expect(afterLive.skills.map((skill) => skill.name)).toEqual(["beta-skill", "tdd"]);
      }),
  );

  it.effect(
    "waits through an initial empty available_commands_update to capture a delayed non-empty command list during probe",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "acp-delayed-commands-",
        });
        const agentPath = path.join(directory, "delayed-commands-acp.mjs");
        yield* fileSystem.writeFileString(
          agentPath,
          `import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, authMethods: [] } });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "delayed-1",
        configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] }],
      },
    });
    // Emit cold-start empty list first, then real commands 80ms later
    send({
      method: "session/update",
      params: { sessionId: "delayed-1", update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
    });
    setTimeout(() => {
      send({
        method: "session/update",
        params: {
          sessionId: "delayed-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "/review", description: "Review patch", input: { hint: "[ref]" } },
              { name: "skill:tdd", description: "Run TDD workflow" },
            ],
          },
        },
      });
    }, 80);
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("delayed-acp-test"),
          displayName: "Delayed ACP",
          enabled: true,
          environment: [],
          config: decodeSettings({ source: "local", commandPath: "delayed-acp" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "delayed-acp",
              version: null,
              distribution: "local",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: { command: process.execPath, args: [agentPath] },
              }),
          }),
        );

        const probed = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.slashCommands.length > 0),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        const snapshot = Option.getOrThrow(yield* Fiber.join(probed));
        expect(snapshot.slashCommands).toEqual([
          { name: "review", description: "Review patch", input: { hint: "[ref]" } },
        ]);
        expect(snapshot.skills).toEqual([
          {
            name: "tdd",
            description: "Run TDD workflow",
            path: "acp://skill/tdd",
            scope: "agent",
            enabled: true,
          },
        ]);
      }),
  );

  it.effect(
    "runs real text generation for ACP Registry / DeepSeek Harness instances and isolates DSH history",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-dsh-textgen-" });
        const dshBinDir = path.join(root, "node_modules", "@deepseek-ai", "dsh", "lib");
        const fakeDshScript = path.join(dshBinDir, "bin.js");
        const recordPath = path.join(root, "textgen-record.json");
        yield* fileSystem.makeDirectory(dshBinDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(root, "node_modules", "@deepseek-ai", "dsh", "package.json"),
          JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.4" }),
        );
        yield* fileSystem.writeFileString(
          fakeDshScript,
          `import * as fs from "node:fs";
import * as readline from "node:readline";
const record = { argv: process.argv.slice(2), selectedModels: [], closed: false };
const flush = () => fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(record));
flush();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let currentModel = "deepseek-v4-flash";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [],
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
      },
    });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "dsh-textgen-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "deepseek-v4-flash", name: "deepseek-v4-flash" },
              { value: "deepseek-v4-pro", name: "deepseek-v4-pro" },
            ],
          },
        ],
      },
    });
  } else if (method === "session/set_config_option") {
    if (params?.configId === "model" && typeof params?.value === "string") {
      currentModel = params.value;
      record.selectedModels.push(currentModel);
      flush();
    }
    send({ id, result: { configOptions: [] } });
  } else if (method === "session/prompt") {
    send({
      method: "session/update",
      params: {
        sessionId: "dsh-textgen-session",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "thinking..." },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "dsh-textgen-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '{"title":"Fix DSH version badge"}' },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (method === "session/close") {
    record.closed = true;
    flush();
    send({ id, result: {} });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("dsh-textgen"),
          displayName: "DeepSeek Harness",
          enabled: true,
          environment: [],
          config: decodeSettings({
            source: "local",
            commandPath: process.execPath,
            commandArgs: [fakeDshScript, "acp"],
          }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "dsh",
              version: null,
              distribution: "local",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: { command: process.execPath, args: [fakeDshScript, "acp"] },
              }),
          }),
        );

        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        expect(snapshot.supportsTextGeneration).toBe(true);
        expect(snapshot.version).toBe("0.2.2-rc.4");

        const generated = yield* instance.textGeneration.generateThreadTitle({
          cwd: root,
          message: "Show real DSH version instead of v0.0.1",
          modelSelection: {
            instanceId: instance.instanceId,
            model: "deepseek-v4-pro",
          },
        });
        expect(generated).toEqual({ title: "Fix DSH version badge" });

        const recorded = JSON.parse(yield* fileSystem.readFileString(recordPath)) as {
          argv: string[];
          selectedModels: string[];
          closed: boolean;
        };
        expect(recorded.argv).toContain("--patch");
        expect(recorded.selectedModels).toEqual(["deepseek-v4-pro"]);
        expect(recorded.closed).toBe(true);
      }),
  );

  it.effect(
    "gates local Antigravity (agy) ACP Registry text generation behind persisted subscription waiver",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-agy-waiver-" });
        const dataDir = path.join(root, "prismux-data");
        const waiverPath = path.join(dataDir, "config", "subscription-waiver.json");
        const promptLogPath = path.join(root, "agy-prompts.json");
        const fakeAgyScript = path.join(root, "fake-agy.mjs");
        yield* fileSystem.writeFileString(promptLogPath, "0");
        yield* fileSystem.writeFileString(
          fakeAgyScript,
          `import * as fs from "node:fs";
import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [],
        agentInfo: { name: "antigravity-acp", version: "1.6.0" },
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "agy-text-session" } });
  } else if (method === "session/prompt") {
    const count = Number(fs.readFileSync(${JSON.stringify(promptLogPath)}, "utf8")) + 1;
    fs.writeFileSync(${JSON.stringify(promptLogPath)}, String(count));
    send({
      method: "session/update",
      params: {
        sessionId: "agy-text-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '{"title":"Waiver signed title"}' },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("agy-local-acp"),
          displayName: "Local AGY",
          enabled: true,
          environment: [{ name: "PRISMUX_DATA_DIR", value: dataDir, sensitive: false }],
          config: decodeSettings({
            source: "local",
            commandPath: "agy",
            commandArgs: ["acp"],
          }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "agy",
              version: null,
              distribution: "local",
            }),
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: { command: process.execPath, args: [fakeAgyScript] },
              }),
          }),
        );

        yield* instance.snapshot.refresh;
        expect((yield* instance.snapshot.getSnapshot).supportsTextGeneration).toBe(false);
        const denied = yield* instance.textGeneration
          .generateThreadTitle({
            cwd: root,
            message: "test",
            modelSelection: { instanceId: instance.instanceId, model: "default" },
          })
          .pipe(Effect.flip);
        expect(denied.detail).toContain("ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");
        expect(yield* fileSystem.readFileString(promptLogPath)).toBe("0");

        yield* fileSystem.makeDirectory(path.dirname(waiverPath), { recursive: true });
        yield* fileSystem.writeFileString(
          waiverPath,
          JSON.stringify({
            signed: true,
            waiverVersion: "v3-2026",
            signedAt: "2026-11-25T00:00:00.000Z",
            allowAntigravityAsControlledAgent: true,
            allowExternalSubscriptionAgentsInSwarm: false,
          }),
        );
        yield* instance.snapshot.refresh;
        expect((yield* instance.snapshot.getSnapshot).supportsTextGeneration).toBe(true);
        expect(
          yield* instance.textGeneration.generateThreadTitle({
            cwd: root,
            message: "test",
            modelSelection: { instanceId: instance.instanceId, model: "default" },
          }),
        ).toEqual({ title: "Waiver signed title" });
        expect(yield* fileSystem.readFileString(promptLogPath)).toBe("1");
      }),
  );

  it.effect(
    "keeps fresh local DSH boot strictly read-only without spawning and isolates explicit refresh probes away from host cwd",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-dsh-clean-boot-" });
        const dshBinDir = path.join(root, "node_modules", "@deepseek-ai", "dsh", "lib");
        const fakeDshScript = path.join(dshBinDir, "bin.js");
        const resolvedCwds: Array<string> = [];
        const instanceId = ProviderInstanceId.make("dsh-clean-boot");
        const expectedProbeCwd = resolveAcpRegistryProbeCwd(
          path,
          host.paths.providerStatusCacheDir,
          instanceId,
        );
        yield* fileSystem
          .remove(expectedProbeCwd, { recursive: true, force: true })
          .pipe(Effect.ignore);
        yield* fileSystem.makeDirectory(dshBinDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(root, "node_modules", "@deepseek-ai", "dsh", "package.json"),
          JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.4" }),
        );
        yield* fileSystem.writeFileString(
          fakeDshScript,
          `import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [],
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
      },
    });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "dsh-isolated-probe",
        models: {
          currentModelId: "deepseek-v4-pro",
          availableModels: [{ modelId: "deepseek-v4-pro", name: "deepseek-v4-pro" }],
        },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const instance = yield* AcpRegistryDriver.create({
          instanceId,
          displayName: "DSH",
          enabled: true,
          environment: [],
          config: decodeSettings({
            source: "local",
            commandPath: process.execPath,
            commandArgs: [fakeDshScript, "acp"],
          }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "dsh",
              version: null,
              distribution: "local",
            }),
            resolve: (_settings, cwd) =>
              Effect.sync(() => {
                resolvedCwds.push(cwd);
                return {
                  distribution: "local" as const,
                  spawn: { command: process.execPath, args: [fakeDshScript, "acp"] },
                };
              }),
          }),
        );

        // Wait for the initial read-only boot readiness check to settle.
        const initialReady = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.installed),
          Stream.runHead,
        );
        const bootSnapshot = Option.getOrThrow(initialReady);
        expect(bootSnapshot.installed).toBe(true);
        expect(bootSnapshot.status).toBe("ready");
        expect(bootSnapshot.version).toBe("0.2.2-rc.4");
        expect(bootSnapshot.message).toBeUndefined();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(resolvedCwds).toEqual([]);
        expect(yield* fileSystem.exists(expectedProbeCwd)).toBe(false);

        // Explicit refresh runs the ACP probe inside caches/probes/<safeInstanceId>, never host.paths.cwd.
        const probed = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) =>
            snapshot.models.some((model) => model.slug === "deepseek-v4-pro"),
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        const refreshed = Option.getOrThrow(yield* Fiber.join(probed));
        expect(refreshed.models.map((model) => model.slug)).toEqual(["deepseek-v4-pro"]);
        expect(resolvedCwds.length).toBeGreaterThanOrEqual(1);
        expect(resolvedCwds.every((cwd) => cwd === expectedProbeCwd)).toBe(true);
        expect(resolvedCwds.includes(host.paths.cwd)).toBe(false);
        expect(yield* fileSystem.exists(expectedProbeCwd)).toBe(true);
      }),
  );

  it.effect(
    "runs startup enrichment in isolated probe cwd when a persisted model cache already exists",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-cached-boot-" });
        const agentPath = path.join(root, "agent.mjs");
        const modelsPath = path.join(root, "models.json");
        yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["cached-model-a"]));

        const instanceId = ProviderInstanceId.make("dsh-cached-boot");
        const expectedProbeCwd = resolveAcpRegistryProbeCwd(
          path,
          host.paths.providerStatusCacheDir,
          instanceId,
        );
        const cachePath = path.join(host.paths.providerStatusCacheDir, `${instanceId}.json`);
        yield* fileSystem.writeFileString(
          cachePath,
          JSON.stringify({
            instanceId,
            driver: "acpRegistry",
            enabled: true,
            installed: true,
            status: "ready",
            models: [{ slug: "cached-model-a", name: "Cached Model A", isCustom: false }],
          }),
        );

        const resolvedCwds: Array<string> = [];
        const instance = yield* AcpRegistryDriver.create({
          instanceId,
          displayName: "Cached Local ACP",
          enabled: true,
          environment: [],
          config: decodeSettings({ source: "local", commandPath: "agent" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "agent",
              version: null,
              distribution: "local",
            }),
            resolve: (_settings, cwd) =>
              Effect.sync(() => {
                resolvedCwds.push(cwd);
                return {
                  distribution: "local" as const,
                  spawn: { command: process.execPath, args: [agentPath, modelsPath] },
                };
              }),
          }),
        );

        const enriched = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) =>
            snapshot.models.some((model) => model.slug === "cached-model-a"),
          ),
          Stream.runHead,
        );
        expect(Option.isSome(enriched)).toBe(true);
        expect(resolvedCwds.length).toBeGreaterThanOrEqual(1);
        expect(resolvedCwds.every((cwd) => cwd === expectedProbeCwd)).toBe(true);
        expect(resolvedCwds.includes(host.paths.cwd)).toBe(false);
      }),
  );

  it.effect(
    "unlocks local ACP probe via auth.refreshMethods and forwards auth.start stopSessions and methodId",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-auth-unlock-" });
        const fakeAgentScript = path.join(root, "fake-auth-agent.mjs");
        const authLogPath = path.join(root, "auth-log.json");
        const resolvedCwds: Array<string> = [];
        const instanceId = ProviderInstanceId.make("local-auth-unlock");
        const expectedProbeCwd = resolveAcpRegistryProbeCwd(
          path,
          host.paths.providerStatusCacheDir,
          instanceId,
        );
        yield* fileSystem
          .remove(expectedProbeCwd, { recursive: true, force: true })
          .pipe(Effect.ignore);
        yield* fileSystem.writeFileString(authLogPath, JSON.stringify([]));
        yield* fileSystem.writeFileString(
          fakeAgentScript,
          `import * as fs from "node:fs";
import * as readline from "node:readline";
const logPath = ${JSON.stringify(authLogPath)};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [
          { id: "primary-login", name: "Primary Login", type: "agent" },
          { id: "secondary-login", name: "Secondary Login", type: "agent" },
        ],
        agentInfo: { name: "local-auth-agent", version: "1.0.0" },
      },
    });
  } else if (method === "authenticate") {
    const seen = JSON.parse(fs.readFileSync(logPath, "utf8"));
    seen.push(params?.methodId ?? null);
    fs.writeFileSync(logPath, JSON.stringify(seen));
    send({ id, result: {} });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "auth-session-1",
        models: {
          currentModelId: "local-model-1",
          availableModels: [{ modelId: "local-model-1", name: "Local Model 1" }],
        },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const instance = yield* AcpRegistryDriver.create({
          instanceId,
          displayName: "Local Auth Agent",
          enabled: true,
          environment: [],
          config: decodeSettings({
            source: "local",
            commandPath: process.execPath,
            commandArgs: [fakeAgentScript],
          }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "local-auth-agent",
              version: null,
              distribution: "local",
            }),
            resolve: (_settings, cwd) =>
              Effect.sync(() => {
                resolvedCwds.push(cwd);
                return {
                  distribution: "local" as const,
                  spawn: { command: process.execPath, args: [fakeAgentScript] },
                };
              }),
          }),
        );

        const initialReady = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.installed),
          Stream.runHead,
        );
        expect(Option.isSome(initialReady)).toBe(true);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(resolvedCwds).toEqual([]);
        expect(yield* fileSystem.exists(expectedProbeCwd)).toBe(false);

        // Calling auth.refreshMethods directly (before snapshot.refresh) unlocks real ACP probing.
        expect(instance.auth?.refreshMethods).toBeDefined();
        yield* instance.auth!.refreshMethods!;
        const discoveredState = Option.getOrThrow(
          yield* instance.auth!.subscribe("owner-1").pipe(
            Stream.filter((state) => (state.methods?.length ?? 0) === 2),
            Stream.runHead,
          ),
        );
        expect(discoveredState.methods?.map((method) => method.id)).toEqual([
          "primary-login",
          "secondary-login",
        ]);
        expect(resolvedCwds.length).toBeGreaterThanOrEqual(1);
        expect(resolvedCwds.every((cwd) => cwd === expectedProbeCwd)).toBe(true);
        expect(resolvedCwds.includes(host.paths.cwd)).toBe(false);

        // Calling auth.start forwards stopSessions and selected methodId instead of dropping trailing args.
        let stoppedSessions = 0;
        const succeeded = yield* instance.auth!.subscribe("owner-1").pipe(
          Stream.filter((state) => state.phase === "succeeded"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.auth!.start(
          "owner-1",
          Effect.sync(() => {
            stoppedSessions += 1;
          }),
          "secondary-login",
          "https://return.example/callback",
          "client",
        );
        const finalState = Option.getOrThrow(yield* Fiber.join(succeeded));
        expect(finalState.phase).toBe("succeeded");
        expect(stoppedSessions).toBe(1);
        expect(JSON.parse(yield* fileSystem.readFileString(authLogPath))).toEqual([
          "secondary-login",
        ]);
      }),
  );

  it.effect(
    "locks Gemini CLI ACP text generation on Google OAuth while allowing explicit GEMINI_API_KEY mode",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-gemini-oauth-" });
        const fakeGeminiScript = path.join(root, "fake-gemini.mjs");
        yield* fileSystem.writeFileString(
          fakeGeminiScript,
          `import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
        authMethods: [{ id: "oauth-personal", name: "Login with Google" }],
        agentInfo: { name: "gemini-cli", version: "0.56.0" },
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "gemini-session" } });
  } else if (method === "session/prompt") {
    send({
      method: "session/update",
      params: {
        sessionId: "gemini-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '{"title":"Gemini API key title"}' },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, result: {} });
  }
});
`,
        );

        const catalog = {
          ...catalogWithInspection({
            status: "ready",
            agentId: "gemini-cli",
            version: "0.56.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [fakeGeminiScript] },
            }),
        };

        const oauthInstance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("gemini-oauth"),
          displayName: "Gemini CLI",
          enabled: true,
          environment: [],
          config: decodeSettings({ source: "registry", agentId: "gemini-cli" }),
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

        yield* oauthInstance.snapshot.refresh;
        expect((yield* oauthInstance.snapshot.getSnapshot).supportsTextGeneration).toBe(false);
        const denied = yield* oauthInstance.textGeneration
          .generateThreadTitle({
            cwd: root,
            message: "test",
            modelSelection: { instanceId: oauthInstance.instanceId, model: "default" },
          })
          .pipe(Effect.flip);
        expect(denied.detail).toContain("ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED");

        const apiKeyInstance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("gemini-apikey"),
          displayName: "Gemini CLI (API Key)",
          enabled: true,
          environment: [{ name: "GEMINI_API_KEY", value: "AIza-fake-test", sensitive: false }],
          config: decodeSettings({ source: "registry", agentId: "gemini-cli" }),
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

        yield* apiKeyInstance.snapshot.refresh;
        expect((yield* apiKeyInstance.snapshot.getSnapshot).supportsTextGeneration).toBe(true);
        expect(
          yield* apiKeyInstance.textGeneration.generateThreadTitle({
            cwd: root,
            message: "test",
            modelSelection: { instanceId: apiKeyInstance.instanceId, model: "default" },
          }),
        ).toEqual({ title: "Gemini API key title" });
      }),
  );
});
