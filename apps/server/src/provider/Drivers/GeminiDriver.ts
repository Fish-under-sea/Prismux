import {
  GEMINI_AUTO_MODEL,
  GeminiSettings,
  ProviderDriverKind,
  ProviderSetupError,
  TextGenerationError,
  type CustomModelSetting,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { createModelCapabilities, readCustomModelEntries } from "@prismux/core-shared/model";
import { resolveSelfInvocation } from "@prismux/core-shared/nodeRuntime";
import { resolveSpawnCommand } from "@prismux/core-shared/shell";
import * as AcpErrors from "@prismux/effect-acp/errors";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as AcpSessionRuntime from "@prismux/provider-acp/server/AcpSessionRuntime";
import { makeAcpNativeLoggerFactory } from "@prismux/provider-acp/server/nativeLogging";
import {
  collectSessionConfigOptionValues,
  findModelConfigOption,
} from "@prismux/provider-acp/server/runtimeModel";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
} from "@prismux/provider-acp/server/sessionConfig";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@prismux/provider-core/server/driver";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@prismux/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@prismux/provider-core/server/instanceIdentity";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@prismux/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@prismux/provider-core/server/managedProvider";
import * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@prismux/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@prismux/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@prismux/provider-core/server/ProviderHost";
import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@prismux/provider-core/server/snapshotProbe";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@prismux/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@prismux/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@prismux/provider-core/server/textGenerationOperations";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  GEMINI_DRIVER_KIND,
  makeGeminiAdapterV2,
  resolveGeminiAcpModelId,
} from "../../orchestration-v2/Adapters/GeminiAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";

const DRIVER = GEMINI_DRIVER_KIND;
const decodeSettings = Schema.decodeSync(GeminiSettings);
const isTextGenerationError = Schema.is(TextGenerationError);
const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const GEMINI_AUTO_MODEL_LABEL = "Auto（跟随 CLI 自动路由）";
const GEMINI_TEXT_GENERATION_TIMEOUT_MS = 120_000;
const GEMINI_TEXT_GENERATION_MAX_OUTPUT_CHARS = 128_000;

const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER,
  npmPackageName: "@google/gemini-cli",
  nativeUpdate: null,
});

export interface GeminiDiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface GeminiLiveCatalogState {
  readonly models: ReadonlyArray<GeminiDiscoveredModel>;
  readonly currentModelId: string | null;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
}

const EMPTY_LIVE_CATALOG: GeminiLiveCatalogState = {
  models: [],
  currentModelId: null,
  optionDescriptors: [],
  slashCommands: [],
};

/**
 * Splits optional extra CLI args cleanly while respecting simple quotes.
 */
export function parseGeminiExtraLaunchArgs(raw: string | undefined): ReadonlyArray<string> {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return [];
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

/**
 * Resolves the official ACP flag from `gemini --help` output:
 * prefers `--acp` when documented (newer `@google/gemini-cli` releases),
 * falls back to `--experimental-acp` for earlier releases.
 */
export function selectGeminiAcpFlagFromHelp(helpText: string): "--acp" | "--experimental-acp" {
  const hasStableAcp = /(?:^|[\s,])--acp(?:\b|[\s,])/m.test(helpText);
  if (hasStableAcp) {
    return "--acp";
  }
  if (/(?:^|[\s,])--experimental-acp(?:\b|[\s,])/m.test(helpText)) {
    return "--experimental-acp";
  }
  return "--experimental-acp";
}

/**
 * Builds the exact launch arguments for official `gemini` ACP mode without mutating
 * upstream identity or duplicating any user-supplied ACP flag.
 */
export function buildGeminiAcpLaunchArgs(
  extraLaunchArgs: string | undefined,
  detectedAcpFlag: "--acp" | "--experimental-acp",
): ReadonlyArray<string> {
  const userArgs = parseGeminiExtraLaunchArgs(extraLaunchArgs);
  const hasExplicitAcpFlag = userArgs.some(
    (arg) => arg === "--acp" || arg === "--experimental-acp",
  );
  return hasExplicitAcpFlag ? userArgs : [detectedAcpFlag, ...userArgs];
}

function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[key]?.trim();
  if (direct) return direct;
  if (platform === "win32") {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && typeof v === "string" && v.trim().length > 0) {
        return v.trim();
      }
    }
  }
  return undefined;
}

/**
 * Pure existence-only check for official Gemini CLI auth signals.
 * Security floor: NEVER reads `~/.gemini/` OAuth token contents, OS keyrings, or cookies.
 */
export const inspectGeminiLocalAuth = Effect.fn("GeminiDriver.inspectLocalAuth")(function* (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<ServerProviderAuth, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasVertex =
    Boolean(getEnvCaseInsensitive(input.env, "VERTEX_API_KEY", input.platform)) ||
    /^(?:1|true|yes|on)$/i.test(
      getEnvCaseInsensitive(input.env, "GOOGLE_GENAI_USE_VERTEXAI", input.platform) ?? "",
    );
  if (hasVertex) {
    return {
      status: "authenticated",
      type: "vertex",
      label: "Vertex AI / Cloud IAM",
      canLogout: false,
    };
  }
  const hasApiKey =
    Boolean(getEnvCaseInsensitive(input.env, "GEMINI_API_KEY", input.platform)) ||
    Boolean(getEnvCaseInsensitive(input.env, "GOOGLE_API_KEY", input.platform));
  if (hasApiKey) {
    return {
      status: "authenticated",
      type: "apiKey",
      label: "Google AI Studio API Key",
      canLogout: false,
    };
  }
  const geminiHome =
    getEnvCaseInsensitive(input.env, "GEMINI_CLI_HOME", input.platform) ??
    path.join(input.homeDir, ".gemini");
  const candidateFiles = [
    path.join(geminiHome, "oauth_creds.json"),
    path.join(geminiHome, "google_accounts.json"),
    path.join(geminiHome, "settings.json"),
  ];
  for (const candidate of candidateFiles) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      return {
        status: "authenticated",
        type: "googleOAuth",
        label: "官方 Google 账号登录（Gemini CLI 免费额度）",
        canLogout: false,
      };
    }
  }
  return {
    status: "unknown",
    label: "请先在终端运行 gemini 完成官方 Google 登录或配置 GEMINI_API_KEY",
    canLogout: false,
  };
});

/**
 * Extracts live models (including Gemini 4, Gemini 3, Gemini 2.5, and any future releases)
 * from ACP `session/new` / `config_option_update` payloads.
 */
export function extractGeminiLiveModels(input: {
  readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined;
  readonly modelState?: EffectAcpSchema.SessionModelState | null | undefined;
}): {
  readonly models: ReadonlyArray<GeminiDiscoveredModel>;
  readonly currentModelId: string | null;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
} {
  const seen = new Set<string>();
  const models: Array<GeminiDiscoveredModel> = [];
  let currentModelId: string | null = null;

  const modelOption = findModelConfigOption(input.configOptions);
  if (modelOption?.type === "select") {
    currentModelId = modelOption.currentValue?.trim() || null;
    for (const option of flattenSelectChoices(modelOption.options)) {
      const id = option.value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: option.name?.trim() || id,
        ...(option.description?.trim() ? { description: option.description.trim() } : {}),
      });
    }
  }

  if (input.modelState) {
    if (!currentModelId && typeof input.modelState.currentModelId === "string") {
      currentModelId = input.modelState.currentModelId.trim() || null;
    }
    for (const available of input.modelState.availableModels ?? []) {
      const id = available.modelId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: available.name?.trim() || id,
        ...(available.description?.trim() ? { description: available.description.trim() } : {}),
      });
    }
  }

  const optionDescriptors = acpProviderOptionDescriptors({
    configOptions: input.configOptions,
    modeState: undefined,
  });

  return { models, currentModelId, optionDescriptors };
}

/**
 * Builds the live Gemini CLI model list:
 * - Always offers `"auto"` (Auto routing, omit `-m`) as the safe default;
 * - Dynamically appends every model discovered from official `gemini` CLI / ACP
 *   (naturally supporting Gemini 4, Gemini 3, Gemini 2.5, and future models with ZERO hardcoding);
 * - Merges user-specified `customModels` verbatim.
 */
export function buildGeminiServerModels(
  catalog: GeminiLiveCatalogState,
  customModels: ReadonlyArray<CustomModelSetting>,
): ReadonlyArray<ServerProviderModel> {
  const capabilities =
    catalog.optionDescriptors.length > 0
      ? createModelCapabilities({ optionDescriptors: catalog.optionDescriptors })
      : EMPTY_CAPABILITIES;

  const builtIn: Array<ServerProviderModel> = [
    {
      slug: GEMINI_AUTO_MODEL,
      name: GEMINI_AUTO_MODEL_LABEL,
      isCustom: false,
      isDefault: true,
      capabilities,
    },
  ];
  const seen = new Set<string>([GEMINI_AUTO_MODEL]);

  for (const model of catalog.models) {
    const slug = model.id.trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    builtIn.push({
      slug,
      name: model.name.trim() || slug,
      isCustom: false,
      capabilities,
    });
  }

  return providerModelsFromSettings(builtIn, customModels, capabilities);
}

export const resolveGeminiBinarySpawn = Effect.fn("GeminiDriver.resolveBinarySpawn")(function* (
  configuredBinaryPath: string | undefined,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const configured = nonEmptyTrimmed(configuredBinaryPath) ?? "gemini";
  const resolved = yield* resolveSpawnCommand(configured, args, {
    env,
    extendEnv: false,
    bypassNpmShim: true,
  });
  return {
    configured,
    command: resolved.command,
    args: resolved.args,
    shell: resolved.shell,
  };
});

export type GeminiDriverEnv =
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const GeminiDriver: ProviderDriver<GeminiSettings, GeminiDriverEnv> = {
  driverKind: DRIVER,
  metadata: {
    displayName: "Gemini CLI",
    supportsMultipleInstances: true,
  },
  configSchema: GeminiSettings,
  defaultConfig: (): GeminiSettings => decodeSettings({}),
  create: Effect.fn("GeminiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const host = yield* ProviderHost.ProviderHost;
    const hostPlatform = yield* HostProcess.Platform;
    const hostHome = yield* HostProcess.HomeDirectory;
    const selfInvocation = yield* resolveSelfInvocation();
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();

    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const settings = { ...config, enabled } satisfies GeminiSettings;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });

    const liveCatalogRef = yield* Ref.make<GeminiLiveCatalogState>(EMPTY_LIVE_CATALOG);
    const detectedAcpFlagRef = yield* Ref.make<"--acp" | "--experimental-acp" | null>(null);

    const resolveBinarySpawn = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
      resolveGeminiBinarySpawn(settings.binaryPath, args, env);

    const detectAcpFlag = Effect.fn("GeminiDriver.detectAcpFlag")(function* (
      env: NodeJS.ProcessEnv,
    ): Effect.fn.Return<"--acp" | "--experimental-acp", never> {
      const cached = yield* Ref.get(detectedAcpFlagRef);
      if (cached !== null) {
        return cached;
      }
      const userArgs = parseGeminiExtraLaunchArgs(settings.launchArgs);
      if (userArgs.includes("--acp")) {
        yield* Ref.set(detectedAcpFlagRef, "--acp");
        return "--acp";
      }
      if (userArgs.includes("--experimental-acp")) {
        yield* Ref.set(detectedAcpFlagRef, "--experimental-acp");
        return "--experimental-acp";
      }
      const probeEnv = providerProbeEnvironment(env);
      const bin = yield* resolveBinarySpawn(["--help"], probeEnv);
      const helpCmd = ChildProcess.make(bin.command, bin.args, {
        env: probeEnv,
        extendEnv: false,
        shell: bin.shell,
      });
      const helpOut = yield* spawnAndCollect(bin.configured, helpCmd).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeoutOption(resolveProviderProbeTimeoutMs("gemini", DEFAULT_TIMEOUT_MS, env)),
        Effect.map((opt) =>
          Option.match(opt, {
            onNone: () => "",
            onSome: (res) => `${res.stdout}\n${res.stderr}`,
          }),
        ),
        Effect.orElseSucceed(() => ""),
      );
      const selected = selectGeminiAcpFlagFromHelp(helpOut);
      yield* Ref.set(detectedAcpFlagRef, selected);
      return selected;
    });

    const mergeLiveCatalog = Effect.fn("GeminiDriver.mergeLiveCatalog")(function* (update: {
      readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      readonly modelState?: EffectAcpSchema.SessionModelState | null;
      readonly commands?: ReadonlyArray<EffectAcpSchema.AvailableCommand>;
    }) {
      yield* Ref.update(liveCatalogRef, (prev) => {
        const extracted =
          update.configOptions !== undefined || update.modelState !== undefined
            ? extractGeminiLiveModels({
                configOptions: update.configOptions,
                modelState: update.modelState,
              })
            : null;
        const slashCommands: ReadonlyArray<ServerProviderSlashCommand> =
          update.commands !== undefined
            ? update.commands
                .filter((cmd) => cmd.name.trim().length > 0)
                .map((cmd) => ({
                  name: cmd.name.trim().replace(/^\/+/, ""),
                  ...(cmd.description?.trim() ? { description: cmd.description.trim() } : {}),
                }))
            : prev.slashCommands;
        return {
          models: extracted && extracted.models.length > 0 ? extracted.models : prev.models,
          currentModelId: extracted?.currentModelId ?? prev.currentModelId,
          optionDescriptors:
            extracted && extracted.optionDescriptors.length > 0
              ? extracted.optionDescriptors
              : prev.optionDescriptors,
          slashCommands,
        };
      });
    });

    type GeminiRuntimeInput = Omit<
      AcpSessionRuntime.AcpSessionRuntimeOptions,
      "spawn" | "clientInfo" | "customModels"
    > & {
      readonly clientInfo?: AcpSessionRuntime.AcpSessionRuntimeOptions["clientInfo"];
      readonly processEnvironment?: NodeJS.ProcessEnv;
    };

    const makeRuntime = Effect.fn("GeminiDriver.makeRuntime")(function* (
      input: GeminiRuntimeInput,
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
    > {
      const { processEnvironment: threadEnv, clientInfo, ...runtimeInput } = input;
      const mergedEnv = threadEnv === undefined ? processEnv : { ...processEnv, ...threadEnv };
      const acpFlag = yield* detectAcpFlag(mergedEnv);
      const acpArgs = buildGeminiAcpLaunchArgs(settings.launchArgs, acpFlag);
      const bin = yield* resolveBinarySpawn(acpArgs, mergedEnv);
      const spawnInput: AcpSessionRuntime.AcpSpawnInput = bin.shell
        ? {
            command: bin.configured,
            args: acpArgs,
            cwd: runtimeInput.cwd,
            env: mergedEnv,
            extendEnv: false,
          }
        : {
            command: bin.command,
            args: bin.args,
            cwd: runtimeInput.cwd,
            env: mergedEnv,
            extendEnv: false,
            shell: false,
          };
      const runtimeContext = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          clientInfo: clientInfo ?? { name: "prismux-gemini", version: "0.0.0" },
          spawn: spawnInput,
          customModels: readCustomModelEntries(settings.customModels).map((entry) => entry.slug),
        }),
      );
      return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(runtimeContext),
      );
    });

    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: nonEmptyTrimmed(settings.binaryPath) ?? "gemini",
        env: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const checkProvider = Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const catalog = yield* Ref.get(liveCatalogRef);
      const models = buildGeminiServerModels(catalog, settings.customModels);
      const presentation = {
        displayName: "Gemini CLI",
        badgeLabel: "Gemini",
        reportsContextWindow: true,
      };
      if (!settings.enabled) {
        return stampIdentity(
          buildServerProvider({
            driver: DRIVER,
            presentation,
            enabled: false,
            checkedAt,
            models,
            slashCommands: catalog.slashCommands,
            probe: {
              installed: false,
              version: null,
              status: "ready",
              auth: { status: "unknown", canLogout: false },
            },
          }),
        );
      }

      const probeEnv = providerProbeEnvironment(processEnv);
      const timeoutMs = resolveProviderProbeTimeoutMs("gemini", DEFAULT_TIMEOUT_MS, processEnv);
      const bin = yield* resolveBinarySpawn(["--version"], probeEnv);

      const versionResult = yield* spawnAndCollect(
        bin.configured,
        ChildProcess.make(bin.command, bin.args, {
          env: probeEnv,
          extendEnv: false,
          shell: bin.shell,
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeoutOption(timeoutMs),
        Effect.result,
      );

      let probe: ProviderProbeResult;
      if (Result.isFailure(versionResult)) {
        const cause = versionResult.failure;
        const missing = isCommandMissingCause(cause);
        probe = {
          installed: !missing,
          version: null,
          status: "error",
          auth: { status: missing ? "unauthenticated" : "unknown", canLogout: false },
          message: missing
            ? "未在本机检测到官方 Google Gemini CLI（gemini）。请运行 npm install -g @google/gemini-cli 安装。"
            : `检测官方 Gemini CLI 版本失败：${cause instanceof Error ? cause.message : String(cause)}`,
        };
      } else if (Option.isNone(versionResult.success)) {
        const auth = yield* inspectGeminiLocalAuth({
          env: processEnv,
          homeDir: hostHome,
          platform: hostPlatform,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );
        probe = {
          installed: true,
          version: null,
          status: "ready",
          auth,
        };
      } else {
        const version = parseCliVersionResult(versionResult.success.value);
        const auth = yield* inspectGeminiLocalAuth({
          env: processEnv,
          homeDir: hostHome,
          platform: hostPlatform,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );
        probe = {
          installed: true,
          version,
          status: versionResult.success.value.code === 0 ? "ready" : "warning",
          auth,
          ...(versionResult.success.value.code !== 0
            ? { message: "检测到 gemini 可执行文件，但 --version 返回非零退出码。" }
            : {}),
        };
      }

      const draft: ServerProviderDraft = buildServerProvider({
        driver: DRIVER,
        presentation,
        enabled: true,
        checkedAt,
        models,
        slashCommands: catalog.slashCommands,
        probe,
      });
      return stampIdentity(draft);
    });

    const initialSnapshot = Effect.fn("GeminiDriver.initialSnapshot")(function* (
      currentSettings: ProviderSnapshotSettings<GeminiSettings>,
    ) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const catalog = yield* Ref.get(liveCatalogRef);
      const models = buildGeminiServerModels(catalog, currentSettings.provider.customModels);
      return stampIdentity(
        buildServerProvider({
          driver: DRIVER,
          presentation: {
            displayName: "Gemini CLI",
            badgeLabel: "Gemini",
            reportsContextWindow: true,
          },
          enabled: currentSettings.provider.enabled,
          checkedAt,
          models,
          slashCommands: catalog.slashCommands,
          probe: {
            installed: false,
            version: null,
            status: "ready",
            auth: { status: "unknown", canLogout: false },
          },
        }),
      );
    });

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(settings);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<GeminiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot,
      checkProvider,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Failed to build Gemini CLI provider snapshot.",
            cause,
          }),
      ),
    );

    const refreshModels = Effect.fn("GeminiDriver.refreshModels")(
      function* () {
        const helperCwd = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "prismux-gemini-probe-" })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER,
                  instanceId,
                  detail: "无法创建 Gemini CLI 模型探测临时目录。",
                  cause,
                }),
            ),
          );
        const runtime = yield* makeRuntime({
          cwd: helperCwd,
          mcpServers: [],
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER,
                instanceId,
                detail: "无法启动官方 Gemini CLI ACP 会话以探测可用模型。",
                cause,
              }),
          ),
        );
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) => {
            if (event._tag === "EventStreamBarrier") {
              return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
            }
            if (event._tag === "ConfigOptionsUpdated") {
              return mergeLiveCatalog({ configOptions: event.configOptions });
            }
            if (event._tag === "AvailableCommandsUpdated") {
              return mergeLiveCatalog({ commands: event.availableCommands });
            }
            return Effect.void;
          }),
          Effect.forkScoped,
        );
        const started = yield* runtime.start().pipe(
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER,
                instanceId,
                detail:
                  "官方 Gemini CLI 模型探测失败；请确认已在终端执行 gemini 完成 Google 登录或配置 GEMINI_API_KEY。",
                cause,
              }),
          ),
        );
        yield* mergeLiveCatalog({
          configOptions: started.sessionSetupResult.configOptions ?? null,
          modelState: started.sessionSetupResult.models ?? null,
        });
        yield* runtime.drainEvents.pipe(Effect.ignore);
        yield* snapshot.refresh.pipe(Effect.ignore);
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "刷新官方 Gemini CLI 模型列表超时，请检查本机网络与登录状态。",
            }),
          ),
      }),
    );

    const orchestrationAdapter = yield* makeGeminiAdapterV2({
      instanceId,
      selfInvocation,
      customModels: readCustomModelEntries(settings.customModels).map((entry) => entry.slug),
      makeRuntime,
      onSessionConfigurationUpdate: (configOptions, _modeState, modelState) =>
        mergeLiveCatalog({
          configOptions,
          modelState: modelState ?? null,
        }).pipe(Effect.andThen(snapshot.refresh.pipe(Effect.ignore))),
      onAvailableCommandsUpdate: (commands) =>
        mergeLiveCatalog({ commands }).pipe(Effect.andThen(snapshot.refresh.pipe(Effect.ignore))),
      continuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: loggers.native,
          provider: DRIVER,
          threadId,
        }),
    });

    const runGeminiTextGenJson: TextGenerationOperations.Runner = Effect.fn(
      "GeminiTextGeneration.runJson",
    )(
      function* <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) {
        const { operation } = request;
        const helperCwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "prismux-gemini-text-",
        });
        const runtime = yield* makeRuntime({
          cwd: helperCwd,
          mcpServers: [],
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(SecureRandom.SecureRandom, random),
        );
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.forkScoped,
        );

        const output = yield* Ref.make("");
        const rejected = yield* Deferred.make<never, TextGenerationError>();
        const reject = (detail: string) =>
          Deferred.fail(rejected, new TextGenerationError({ operation, detail })).pipe(
            Effect.asVoid,
          );
        const rejectToolRequest = () =>
          reject("Gemini CLI text generation requested a tool or user input.").pipe(
            Effect.andThen(
              Effect.fail(
                new AcpErrors.AcpRequestError({
                  code: -32601,
                  errorMessage: "Tools are disabled during text generation.",
                }),
              ),
            ),
          );

        yield* runtime.handleRequestPermission(() =>
          reject("Gemini CLI text generation requested tool permission.").pipe(
            Effect.as({ outcome: { outcome: "cancelled" as const } }),
          ),
        );
        yield* runtime.handleElicitation(() =>
          reject("Gemini CLI text generation requested user input.").pipe(
            Effect.as({ action: "decline" as const }),
          ),
        );
        yield* runtime.handleReadTextFile(rejectToolRequest);
        yield* runtime.handleWriteTextFile(rejectToolRequest);
        yield* runtime.handleCreateTerminal(rejectToolRequest);
        yield* runtime.handleTerminalOutput(rejectToolRequest);
        yield* runtime.handleTerminalWaitForExit(rejectToolRequest);
        yield* runtime.handleTerminalKill(rejectToolRequest);
        yield* runtime.handleTerminalRelease(rejectToolRequest);
        yield* runtime.handleUnknownExtRequest(rejectToolRequest);
        yield* runtime.handleSessionUpdate((notification) =>
          Effect.gen(function* () {
            const update = notification.update;
            if (
              update.sessionUpdate !== "agent_message_chunk" ||
              update.content.type !== "text"
            ) {
              return;
            }
            const chunk = update.content.text;
            const exceeded = yield* Ref.modify(output, (current) =>
              current.length + chunk.length > GEMINI_TEXT_GENERATION_MAX_OUTPUT_CHARS
                ? [true, current]
                : [false, current + chunk],
            );
            if (exceeded) {
              return yield* reject("Gemini CLI text generation exceeded output limit.");
            }
          }),
        );

        const rawResult = yield* Effect.gen(function* () {
          const started = yield* runtime.start();
          const requestedModel = resolveGeminiAcpModelId(request.modelSelection);
          if (requestedModel !== undefined) {
            const initialOptions = yield* runtime.getConfigOptions;
            const modelOpt = findModelConfigOption(initialOptions);
            const currentModel =
              modelOpt?.type === "select"
                ? modelOpt.currentValue
                : started.sessionSetupResult.models?.currentModelId;
            if (requestedModel !== currentModel) {
              yield* runtime.setModel(requestedModel).pipe(Effect.ignore);
            }
          }
          const savedOptions = request.modelSelection.options;
          if (savedOptions?.length) {
            const latestOptions = yield* runtime.getConfigOptions;
            for (const saved of savedOptions) {
              if (typeof saved.value !== "string") continue;
              const descriptor = latestOptions.find(
                (opt) =>
                  opt.id === saved.id &&
                  opt.type === "select" &&
                  opt.category !== "model" &&
                  opt.id !== "model",
              );
              if (
                descriptor?.type === "select" &&
                saved.value !== descriptor.currentValue &&
                collectSessionConfigOptionValues(descriptor).includes(saved.value)
              ) {
                yield* runtime.setConfigOption(descriptor.id, saved.value).pipe(Effect.ignore);
              }
            }
          }
          const promptResult = yield* runtime.prompt({
            prompt: [
              {
                type: "text",
                text: [
                  "Use only the input below. Do not use tools, read or write files, or run commands.",
                  "Return only the requested JSON object.",
                  "",
                  request.prompt,
                ].join("\n"),
              },
            ],
          });
          if (yield* Deferred.isDone(rejected)) {
            return yield* Deferred.await(rejected);
          }
          if (promptResult.stopReason === "cancelled") {
            return yield* new TextGenerationError({
              operation,
              detail: "Gemini CLI text generation was cancelled.",
            });
          }
          return (yield* Ref.get(output)).trim();
        }).pipe(
          Effect.onInterrupt(() => runtime.cancel.pipe(Effect.timeoutOption(2_000), Effect.ignore)),
          Effect.raceFirst(Deferred.await(rejected)),
        );

        if (!rawResult) {
          return yield* new TextGenerationError({
            operation,
            detail: "Gemini CLI returned empty text generation output.",
          });
        }
        return yield* TextGenerationOperations.decodeJsonReply(request, "Gemini CLI", rawResult);
      },
      (effect, request) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.scoped,
          Effect.timeoutOption(GEMINI_TEXT_GENERATION_TIMEOUT_MS),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new TextGenerationError({
                    operation: request.operation,
                    detail: "Gemini CLI text generation timed out.",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
          Effect.mapError((cause) =>
            isTextGenerationError(cause)
              ? cause
              : new TextGenerationError({
                  operation: request.operation,
                  detail: "Gemini CLI text generation failed.",
                  cause,
                }),
          ),
        ),
    );

    const textGeneration: ProviderTextGeneration = TextGenerationOperations.fromRunner(
      "GeminiTextGeneration",
      TextGenerationOperations.withoutInvestigation("Gemini CLI", runGeminiTextGenJson),
    );

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
      refreshModels,
    } satisfies ProviderInstance;
  }),
};
