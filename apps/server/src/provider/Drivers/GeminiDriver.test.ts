import {
  GEMINI_AUTO_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@prismux/core-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import { resolveChiefModelSelection } from "../../chief/chiefHttp.ts";
import {
  classifyGeminiPromptFailure,
  resolveGeminiAcpModelId,
} from "../../orchestration-v2/Adapters/GeminiAdapterV2.ts";
import { BUILT_IN_DRIVERS } from "../builtInDrivers.ts";
import {
  buildGeminiAcpLaunchArgs,
  buildGeminiServerModels,
  extractGeminiLiveModels,
  GeminiDriver,
  inspectGeminiLocalAuth,
  resolveGeminiBinarySpawn,
  selectGeminiAcpFlagFromHelp,
} from "./GeminiDriver.ts";

describe("GeminiDriver & first-class Gemini CLI integration", () => {
  it("registers GeminiDriver as a built-in first-class driver", () => {
    const found = BUILT_IN_DRIVERS.find(
      (driver) => driver.driverKind === ProviderDriverKind.make("gemini"),
    );
    expect(found).toBe(GeminiDriver);
    expect(GeminiDriver.metadata.displayName).toBe("Gemini CLI");
    expect(GeminiDriver.metadata.supportsMultipleInstances).toBe(true);
    expect(GeminiDriver.defaultConfig().enabled).toBe(false);
  });

  it("auto-detects --acp vs --experimental-acp without duplicating user flags", () => {
    expect(selectGeminiAcpFlagFromHelp("Usage: gemini [options]\n  --acp  Start ACP server")).toBe(
      "--acp",
    );
    expect(
      selectGeminiAcpFlagFromHelp("Usage: gemini [options]\n  --experimental-acp  Start ACP"),
    ).toBe("--experimental-acp");
    expect(selectGeminiAcpFlagFromHelp("Usage: gemini [options]")).toBe("--experimental-acp");

    expect(buildGeminiAcpLaunchArgs("", "--acp")).toEqual(["--acp"]);
    expect(buildGeminiAcpLaunchArgs("--sandbox", "--experimental-acp")).toEqual([
      "--experimental-acp",
      "--sandbox",
    ]);
    expect(buildGeminiAcpLaunchArgs("--acp --debug", "--experimental-acp")).toEqual([
      "--acp",
      "--debug",
    ]);
  });

  it("dynamically discovers Gemini 4 / 3 / 2.5 models while preserving Auto and custom model IDs", () => {
    const extracted = extractGeminiLiveModels({
      modelState: {
        currentModelId: "gemini-4-pro",
        availableModels: [
          { modelId: "gemini-4-pro", name: "Gemini 4 Pro" },
          { modelId: "gemini-4-flash", name: "Gemini 4 Flash" },
          { modelId: "gemini-3.5-pro", name: "Gemini 3.5 Pro" },
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        ],
      },
    });
    expect(extracted.currentModelId).toBe("gemini-4-pro");
    expect(extracted.models.map((m) => m.id)).toEqual([
      "gemini-4-pro",
      "gemini-4-flash",
      "gemini-3.5-pro",
      "gemini-2.5-pro",
    ]);

    const models = buildGeminiServerModels(
      {
        models: extracted.models,
        currentModelId: extracted.currentModelId,
        optionDescriptors: [],
        slashCommands: [],
      },
      ["gemini-4-ultra-preview"],
    );
    expect(models[0]?.slug).toBe(GEMINI_AUTO_MODEL);
    expect(models[0]?.isDefault).toBe(true);
    expect(models.map((m) => m.slug)).toEqual([
      "auto",
      "gemini-4-pro",
      "gemini-4-flash",
      "gemini-3.5-pro",
      "gemini-2.5-pro",
      "gemini-4-ultra-preview",
    ]);
    expect(models.find((m) => m.slug === "gemini-4-ultra-preview")?.isCustom).toBe(true);
  });

  it("maps Auto/default to undefined for ACP routing and passes explicit/custom models verbatim", () => {
    const instanceId = ProviderInstanceId.make("gemini");
    expect(resolveGeminiAcpModelId({ instanceId, model: "auto" })).toBeUndefined();
    expect(resolveGeminiAcpModelId({ instanceId, model: "default" })).toBeUndefined();
    expect(resolveGeminiAcpModelId({ instanceId, model: "gemini-4-pro" })).toBe("gemini-4-pro");
    expect(resolveGeminiAcpModelId({ instanceId, model: "custom-gemini-next" })).toBe(
      "custom-gemini-next",
    );

    const failure = classifyGeminiPromptFailure(
      new Error("HTTP 429 RESOURCE_EXHAUSTED: free tier RPM limit"),
    );
    expect(failure.class).toBe("usage_limit");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("429 RESOURCE_EXHAUSTED");
  });

  it("detects local Gemini CLI auth signals via existence-only checks without reading OAuth files", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpHome = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-gemini-auth-" });
          const geminiDir = path.join(tmpHome, ".gemini");
          yield* fs.makeDirectory(geminiDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(geminiDir, "oauth_creds.json"),
            "SECRET_DO_NOT_READ",
          );

          const oauthAuth = yield* inspectGeminiLocalAuth({
            env: {},
            homeDir: tmpHome,
            platform: process.platform,
          });
          const apiKeyAuth = yield* inspectGeminiLocalAuth({
            env: { GEMINI_API_KEY: "test-key" },
            homeDir: tmpHome,
            platform: process.platform,
          });
          const vertexAuth = yield* inspectGeminiLocalAuth({
            env: { GOOGLE_GENAI_USE_VERTEXAI: "true" },
            homeDir: tmpHome,
            platform: process.platform,
          });
          return { oauthAuth, apiKeyAuth, vertexAuth };
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );

    expect(result.oauthAuth.status).toBe("authenticated");
    expect(result.oauthAuth.type).toBe("googleOAuth");
    expect(JSON.stringify(result.oauthAuth)).not.toContain("SECRET_DO_NOT_READ");
    expect(result.apiKeyAuth.type).toBe("apiKey");
    expect(result.vertexAuth.type).toBe("vertex");
  });

  it("resolves Chief model selection for native gemini driver instances", () => {
    const geminiProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("gemini"),
      driver: ProviderDriverKind.make("gemini"),
      displayName: "Gemini CLI",
      enabled: true,
      installed: true,
      version: "0.24.0",
      status: "ready",
      auth: { status: "authenticated", type: "googleOAuth", canLogout: false },
      setup: { canAuthenticate: false, canInstall: false },
      checkedAt: "2026-12-05T00:00:00.000Z",
      models: [
        {
          slug: "auto",
          name: "Auto（跟随 CLI 自动路由）",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        { slug: "gemini-4-pro", name: "Gemini 4 Pro", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };

    const autoSel = resolveChiefModelSelection({
      requestedProvider: "gemini-cli",
      providers: [geminiProvider],
      fallbackSelection: null,
    });
    expect(autoSel.instanceId).toBe(ProviderInstanceId.make("gemini"));
    expect(autoSel.model).toBe("auto");

    const explicitSel = resolveChiefModelSelection({
      requestedProvider: "gemini",
      requestedModel: "gemini-4-pro",
      providers: [geminiProvider],
      fallbackSelection: null,
    });
    expect(explicitSel.instanceId).toBe(ProviderInstanceId.make("gemini"));
    expect(explicitSel.model).toBe("gemini-4-pro");
  });

  effectIt.effect(
    "resolves Windows npm .cmd shims directly to node.exe (shell: false) or preserves shell flag for custom wrappers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const tmpBin = yield* fs.makeTempDirectoryScoped({ prefix: "prismux-gemini-shim-" });
        const bundleDir = path.join(tmpBin, "node_modules", "@google", "gemini-cli", "bundle");
        yield* fs.makeDirectory(bundleDir, { recursive: true });
        const bundleEntry = path.join(bundleDir, "gemini.js");
        yield* fs.writeFileString(bundleEntry, "console.log('0.72.0');\n");
        yield* fs.writeFileString(path.join(tmpBin, "node.exe"), "");
        yield* fs.writeFileString(
          path.join(tmpBin, "gemini.cmd"),
          [
            "@ECHO off",
            "GOTO start",
            ":find_dp0",
            "SET dp0=%~dp0",
            "EXIT /b",
            ":start",
            "SETLOCAL",
            "CALL :find_dp0",
            'IF EXIST "%dp0%\\node.exe" (',
            '  SET "_prog=%dp0%\\node.exe"',
            ") ELSE (",
            '  SET "_prog=node"',
            "  SET PATHEXT=%PATHEXT:;.JS;=;%",
            ")",
            'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\bundle\\gemini.js" %*',
          ].join("\r\n"),
        );
        yield* fs.writeFileString(
          path.join(tmpBin, "custom-gemini.cmd"),
          "@echo off\r\necho 0.72.0\r\n",
        );
        const env: NodeJS.ProcessEnv = {
          PATH: tmpBin,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        };
        const npmShim = yield* resolveGeminiBinarySpawn(undefined, ["--version"], env);
        const customCmd = yield* resolveGeminiBinarySpawn("custom-gemini", ["--version"], env);

        if (platform === "win32") {
          expect(npmShim.shell).toBe(false);
          expect(npmShim.command.toLowerCase()).toBe(`${tmpBin}\\node.exe`.toLowerCase());
          expect(npmShim.args).toEqual([bundleEntry, "--version"]);

          expect(customCmd.shell).toBe(true);
          expect(customCmd.args).toEqual([]);
          expect(customCmd.command.toLowerCase()).toContain("custom-gemini.cmd");
        } else {
          expect(npmShim.shell).toBe(false);
          expect(npmShim.command).toBe("gemini");
          expect(npmShim.args).toEqual(["--version"]);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
