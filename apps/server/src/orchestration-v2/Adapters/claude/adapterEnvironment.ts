import {
  createTurnContextInjectionTracker,
  type ContextInjectionMcpServerEntry,
  type ContextInjectionSkillEntry,
} from "@prismux/provider-core/server/contextInjectionTracker";
import {
  resolveSettings as resolveClaudeSettings,
  type Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import type { ModelSelection, ThreadId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { readClaudeLaunchArgSettings } from "../../../provider/Drivers/ClaudeLaunchArgSettings.ts";
import { discoverClaudeSkills } from "../../../provider/Drivers/ClaudeSkills.ts";
import { compileClaudeModelSelection } from "../../../claudeModelOptions.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  claudeLocalSettingsDirectory,
  resolveClaudeHomePath,
} from "../../../provider/Drivers/ClaudeHome.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogContextWindowTokens,
  scopeClaudeModelCatalog,
} from "../../../provider/ClaudeModelCatalog.ts";
import * as McpProviderSessions from "@prismux/provider-core/server/McpProviderSessions";
import type { ClaudeAdapterV2Options } from "./adapterOptions.ts";
import { claudeToolSearchOverride } from "./queryOptions.ts";
import {
  decodeClaudeBypassSettings,
  type ClaudeBypassSettings,
  claudeSdkBypassSettings,
  decodeClaudeLaunchArgBypassSettings,
  claudeBypassAvailability,
  decodeClaudePromptCacheTtl,
  decodeClaudeSubagentCacheSettings,
  decodeClaudeEnvSettings,
  decodeClaudeCompactSettings,
  decodeClaudeCompactWindow,
} from "./runtimePolicy.ts";
import { isClaudeEnvTruthy } from "./usage.ts";
import { queryRunnerError } from "./queryErrors.ts";

export const makeClaudeAdapterEnvironment = Effect.fnUntraced(function* (
  adapterOptions: ClaudeAdapterV2Options,
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const { attachmentsDir, fileSystem, path, random, idAllocator, queryRunner } = adapterOptions;
  const loadModelCatalog = (
    adapterOptions.modelCatalog ?? Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG)
  ).pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, adapterOptions.settings.customModels)),
  );
  // Reloaded at each turn and steer so downloaded manifest updates apply without a release.
  // 开启和转向轮次都能刷新模型目录，已建立的查询和帧处理器也要看到最新值。
  const modelCatalog = { current: yield* loadModelCatalog };
  // Results report the window Claude Code compacts against; outside the catalog it is the only source.
  const reportedContextWindows = new Map<string, number>();
  const claudeContextWindow = (modelSelection: ModelSelection): number | null =>
    resolveClaudeCatalogContextWindowTokens(modelCatalog.current, modelSelection) ??
    reportedContextWindows.get(
      compileClaudeModelSelection(modelSelection, modelCatalog.current).apiModelId,
    ) ??
    null;
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };
  const homePath = yield* resolveClaudeHomePath(
    adapterOptions.settings,
    adapterOptions.environment,
  ).pipe(Effect.provideService(Path.Path, path));
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostUserId = yield* HostProcess.UserId;
  const hostHomeDir = yield* HostProcess.HomeDirectory;
  const contextInjectionTracker = createTurnContextInjectionTracker();
  const sdkInitSkillsByNativeThread = new Map<string, ReadonlyArray<ContextInjectionSkillEntry>>();
  const sdkInitMcpServersByNativeThread = new Map<
    string,
    ReadonlyArray<ContextInjectionMcpServerEntry>
  >();
  const sdkInitBuiltinToolsByNativeThread = new Map<string, ReadonlyArray<string>>();
  const customHome =
    adapterOptions.settings.homePath.trim().length > 0 ||
    adapterOptions.environment.CLAUDE_CONFIG_DIR !== hostEnvironment.CLAUDE_CONFIG_DIR;
  const announcedBypassDowngrades = new Set<ThreadId>();
  const readBypassSettings = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeBypassSettings),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed({} as typeof ClaudeBypassSettings.Type),
      ),
    );
  const resolveBypassAvailability = Effect.fn("ClaudeAdapterV2.resolveBypassAvailability")(
    function* (cwd: string | null) {
      // resolveSettings does not initialize remote-cache eligibility in the SDK host.
      // Keep the payload intact so the SDK also honors managedSourcesBehavior.
      const remote = yield* readBypassSettings(path.join(homePath, "remote-settings.json"));
      const home = customHome
        ? yield* readBypassSettings(path.join(homePath, "settings.json"))
        : {};
      const resolved = yield* Effect.tryPromise({
        try: () =>
          resolveClaudeSettings({
            ...(cwd === null ? {} : { cwd }),
            settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
            serverManagedSettings: claudeSdkBypassSettings(remote),
          }),
        catch: (cause) => queryRunnerError(cause, "resolveSettings"),
      });
      const launchArgSettings = yield* readClaudeLaunchArgSettings({
        settings: adapterOptions.settings,
        cwd,
        fileSystem,
        path,
      });
      const launch = yield* decodeClaudeLaunchArgBypassSettings(launchArgSettings ?? {});
      const sources = [resolved.effective, home, remote, launch].map(claudeBypassAvailability);
      return {
        bypassDisabled: sources.some((source) => source.bypassDisabled),
        autoDisabled: sources.some((source) => source.autoDisabled),
      };
    },
  );
  const routeModelCatalog = adapterOptions.routeModelCatalog ?? Effect.succeed;

  // Claude Code's own subagent TTL setting, in its precedence order. Unset or unreadable means
  // Anthropic's default applies.
  const resolveSubagentPromptCacheTtl = Effect.fn("ClaudeAdapterV2.resolveSubagentPromptCacheTtl")(
    function* (cwd: string | null) {
      const fromEnvironment = decodeClaudePromptCacheTtl(
        adapterOptions.environment.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL,
      );
      if (Option.isSome(fromEnvironment)) return fromEnvironment.value;
      const resolved = yield* Effect.tryPromise({
        try: () =>
          resolveClaudeSettings({
            ...(cwd === null ? {} : { cwd }),
            settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          }),
        catch: (cause) => queryRunnerError(cause, "resolveSettings"),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const home = customHome
        ? yield* fileSystem.readFileString(path.join(homePath, "settings.json")).pipe(
            Effect.flatMap(decodeClaudeSubagentCacheSettings),
            Effect.orElseSucceed(() => ({ subagentPromptCacheTtl: undefined })),
          )
        : undefined;
      return resolved?.effective.subagentPromptCacheTtl ?? home?.subagentPromptCacheTtl;
    },
  );

  const readSettingsEnv = (filePath: string, name: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeEnvSettings),
      Effect.map((settings) => {
        const value = settings.env?.[name];
        return typeof value === "string" ? value : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );
  const settingsFilesByPrecedence = Effect.fn("ClaudeAdapterV2.settingsFilesByPrecedence")(
    function* (cwd: string | null) {
      const localDirectory =
        cwd === null
          ? null
          : yield* claudeLocalSettingsDirectory(cwd).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
      return [
        ...(cwd === null || localDirectory === null
          ? []
          : [
              path.join(localDirectory, ".claude", "settings.local.json"),
              ...(localDirectory === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
              path.join(cwd, ".claude", "settings.json"),
            ]),
        path.join(homePath, "settings.json"),
      ];
    },
  );
  // Settings env beats the process env, --settings over local over project over user, and a local
  // file an older Claude Code left in cwd applies under the root one. resolveSettings reads local
  // from cwd only.
  const resolveClaudeEnv = Effect.fn("ClaudeAdapterV2.resolveClaudeEnv")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
    name: string,
  ) {
    const launchValue = launchArgSettings?.env?.[name];
    if (typeof launchValue === "string") return launchValue;
    for (const settingsFile of yield* settingsFilesByPrecedence(cwd)) {
      const value = yield* readSettingsEnv(settingsFile, name);
      if (value !== undefined) return value;
    }
    return adapterOptions.environment[name];
  });
  const resolveToolSearchOverride = (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) =>
    resolveClaudeEnv(cwd, launchArgSettings, "ENABLE_TOOL_SEARCH").pipe(
      Effect.map(claudeToolSearchOverride),
    );

  const resolveAutoCompactWindow = Effect.fn("ClaudeAdapterV2.resolveAutoCompactWindow")(function* (
    cwd: string | null,
    modelSelection: ModelSelection,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    // With auto-compaction off Claude never compacts, so there is no threshold to report.
    for (const name of ["DISABLE_COMPACT", "DISABLE_AUTO_COMPACT"]) {
      const value = yield* resolveClaudeEnv(cwd, launchArgSettings, name);
      if (isClaudeEnvTruthy(value)) return "";
    }
    const launchEnabled = launchArgSettings?.autoCompactEnabled;
    let autoCompactEnabled = typeof launchEnabled === "boolean" ? launchEnabled : undefined;
    for (const settingsFile of yield* settingsFilesByPrecedence(cwd)) {
      if (autoCompactEnabled !== undefined) break;
      const settings = yield* fileSystem.readFileString(settingsFile).pipe(
        Effect.flatMap(decodeClaudeCompactSettings),
        Effect.orElseSucceed(() => undefined),
      );
      if (typeof settings?.autoCompactEnabled === "boolean") {
        autoCompactEnabled = settings.autoCompactEnabled;
      }
    }
    if (autoCompactEnabled === false) return "";
    if (adapterOptions.settings.autoCompactWindow !== "")
      return adapterOptions.settings.autoCompactWindow;
    const validWindow = (value: unknown) => {
      const selected = Option.getOrUndefined(decodeClaudeCompactWindow(value));
      return typeof selected === "number" && selected >= 100_000 && selected <= 1_000_000
        ? String(selected)
        : undefined;
    };
    // Claude gives CLAUDE_CODE_AUTO_COMPACT_WINDOW precedence over the autoCompactWindow keys.
    const envValue = yield* resolveClaudeEnv(
      cwd,
      launchArgSettings,
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    );
    const envWindow = envValue === undefined ? undefined : validWindow(Number(envValue));
    if (envWindow !== undefined) return envWindow;
    const model = compileClaudeModelSelection(modelSelection).apiModelId.replace(/\[1m\]$/i, "");
    const windowFrom = (settings: unknown) => {
      if (typeof settings !== "object" || settings === null) return undefined;
      const models = Reflect.get(settings, "modelSettings");
      const modelSetting =
        typeof models === "object" && models !== null ? Reflect.get(models, model) : undefined;
      const modelWindow =
        typeof modelSetting === "object" && modelSetting !== null
          ? Reflect.get(modelSetting, "autoCompactWindow")
          : undefined;
      return modelWindow === "auto"
        ? ""
        : (validWindow(modelWindow) ?? validWindow(Reflect.get(settings, "autoCompactWindow")));
    };
    const launchWindow = windowFrom(launchArgSettings);
    if (launchWindow !== undefined) return launchWindow;
    for (const settingsFile of yield* settingsFilesByPrecedence(cwd)) {
      const settings = yield* fileSystem.readFileString(settingsFile).pipe(
        Effect.flatMap(decodeClaudeCompactSettings),
        Effect.orElseSucceed(() => undefined),
      );
      const value = windowFrom(settings);
      if (value !== undefined) return value;
    }
    return "";
  });

  const userInvocableSkills = (cwd: string | null) =>
    discoverClaudeSkills(
      adapterOptions.settings,
      cwd ?? undefined,
      adapterOptions.environment,
    ).pipe(
      Effect.map(
        (skills) =>
          new Map(
            skills
              .filter((skill) => skill.enabled && skill.userInvocable !== false)
              .map((skill) => [skill.name, skill]),
          ),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  return {
    adapterOptions,
    resolveBypassAvailability,
    claudeContextWindow,
    sdkInitSkillsByNativeThread,
    sdkInitMcpServersByNativeThread,
    sdkInitBuiltinToolsByNativeThread,
    contextInjectionTracker,
    hostHomeDir,
    hostEnvironment,
    hostPlatform,
    idAllocator,
    attachmentsDir,
    fileSystem,
    path,
    queryRunner,
    modelCatalog,
    continuationRequests,
    serverSettings,
    routeModelCatalog,
    mcpSessions,
    resolveToolSearchOverride,
    resolveSubagentPromptCacheTtl,
    hostUserId,
    reportedContextWindows,
    loadModelCatalog,
    random,
    userInvocableSkills,
    spawner,
    resolveAutoCompactWindow,
    announcedBypassDowngrades,
  } as const;
});

export type ClaudeAdapterEnvironment = Effect.Success<
  ReturnType<typeof makeClaudeAdapterEnvironment>
>;
