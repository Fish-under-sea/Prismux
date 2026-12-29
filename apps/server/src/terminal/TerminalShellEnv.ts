// @effect-diagnostics-next-line nodeBuiltinImport:off -- POSIX path normalization must stay POSIX even when running cross-platform tests on Windows.
import * as NodePath from "node:path";

import {
  ClaudeSettings,
  CodexSettings,
  ProviderInstanceId,
  TerminalProviderEnvironmentError,
  TerminalProviderInstanceNotFoundError,
} from "@prismux/core-contracts";
import type { AgentScope } from "@prismux/core-shared/AgentScope";
import * as PtyAdapter from "@prismux/core-shared/PtyAdapter";
import { mergePathEntries, type SpawnExecutableResolution } from "@prismux/core-shared/shell";
import { acpRegistryManagedBinaryDirectories } from "@prismux/provider-acp-registry/server/AcpRegistrySupport";
import { mergeProviderInstanceEnvironment } from "@prismux/provider-core/server/instanceEnvironment";
import { expandHomeVariable } from "@prismux/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as PortScanner from "../preview/PortScanner.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import type { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import type * as ServerSettings from "../serverSettings.ts";

export interface ShellCandidate {
  shell: string;
  args?: string[];
}

// Security and runtime-isolation keys must never propagate from either inherited or caller runtime env.
export const TERMINAL_RUNTIME_ENV_BLOCKLIST = new Set([
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "PRISMUX_DAEMON_TOKEN",
]);

// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
export const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  ...TERMINAL_RUNTIME_ENV_BLOCKLIST,
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

// PowerShell decodes native output with the console code page (often OEM 437), mangling UTF-8.
const POWERSHELL_UTF8_SETUP =
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()";

const APPIMAGE_RUNTIME_ENV_KEYS = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;
const APPIMAGE_PATH_LIKE_ENV_KEYS = [
  "PATH",
  "LD_LIBRARY_PATH",
  "XDG_DATA_DIRS",
  "GSETTINGS_SCHEMA_DIR",
] as const;

// Non-English Windows localizes "File not found" while keeping Win32 error codes 2/3 or HRESULTs.
const WIN32_FILE_NOT_FOUND_PATTERN =
  /\b(?:0x80070002|0x80070003|error_file_not_found|error_path_not_found)\b|\b(?:error\s*code|win32\s*error|errno)\s*[:=#]?\s*(?:2|3)\b|(?<!exit\s)\bcode\s*[:=#]\s*(?:2|3)\b/i;

export function defaultShellResolver(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === "win32") {
    return "pwsh.exe";
  }
  return env.SHELL ?? "bash";
}

export const normalizeShellCommand = Effect.fn("terminal.normalizeShellCommand")(function* (
  value: string | undefined,
  platform: NodeJS.Platform,
) {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (platform === "win32") {
    return trimmed;
  }

  const quoted = /^(['"])(.*?)\1(?:\s|$)/.exec(trimmed);
  if (quoted) return quoted[2] || null;

  if (trimmed.startsWith("/") && /\s/.test(trimmed)) {
    const fs = yield* FileSystem.FileSystem;
    const ends = [...trimmed.matchAll(/\s+/g)].map((match) => match.index);
    // Unquoted paths are ambiguous; prefer the longest existing file over flag syntax.
    for (const end of [trimmed.length, ...ends.reverse()]) {
      const candidate = trimmed.slice(0, end);
      const info = yield* fs
        .stat(candidate)
        .pipe(Effect.catchTags({ PlatformError: () => Effect.succeed(null) }));
      if (info?.type === "File") return candidate;
    }
  }

  return trimmed.split(/\s+(?=-)/)[0]?.replace(/^['"]|['"]$/g, "") || null;
});

function basenameForPlatform(command: string, platform: NodeJS.Platform): string {
  const normalized =
    platform === "win32" ? command.replaceAll("/", "\\") : command.replaceAll("\\", "/");
  const parts = normalized
    .split(platform === "win32" ? /\\+/ : /\/+/)
    .filter((part) => part.length > 0);
  return parts.at(-1) ?? normalized;
}

function joinWindowsPath(...parts: ReadonlyArray<string>): string {
  return parts
    .map((part, index) => {
      if (index === 0) return part.replace(/[\\/]+$/g, "");
      return part.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((part) => part.length > 0)
    .join("\\");
}

function shellCandidateFromCommand(
  command: string | null,
  platform: NodeJS.Platform,
): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = basenameForPlatform(command, platform).toLowerCase();
  if (platform === "win32" && (shellName === "pwsh.exe" || shellName === "powershell.exe")) {
    return { shell: command, args: ["-NoLogo", "-NoExit", "-Command", POWERSHELL_UTF8_SETUP] };
  }
  if (platform === "win32" && (shellName === "bash.exe" || shellName === "bash")) {
    return { shell: command, args: ["--login", "-i"] };
  }
  if (platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  // Login shells load ~/.bash_profile, matching macOS terminal startup.
  if (platform === "darwin" && shellName === "bash") {
    return { shell: command, args: ["-l"] };
  }
  return { shell: command };
}

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function windowsCmdPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(windowsSystemRoot(env), "System32", "cmd.exe");
}

export function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

export const resolveShellCandidates = Effect.fn("terminal.resolveShellCandidates")(function* (
  shellResolver: () => string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  terminalShell: string | undefined,
) {
  // This is an executable path, not a command line; spaces belong to the path.
  const configured = shellCandidateFromCommand(terminalShell?.trim() || null, platform);
  const requested = shellCandidateFromCommand(
    yield* normalizeShellCommand(shellResolver(), platform),
    platform,
  );

  if (platform === "win32") {
    return uniqueShellCandidates([
      configured,
      requested,
      shellCandidateFromCommand("pwsh.exe", platform),
      shellCandidateFromCommand(windowsPowerShellPath(env), platform),
      shellCandidateFromCommand("powershell.exe", platform),
      shellCandidateFromCommand(env.ComSpec ?? null, platform),
      shellCandidateFromCommand(windowsCmdPath(env), platform),
      shellCandidateFromCommand("cmd.exe", platform),
    ]);
  }

  return uniqueShellCandidates([
    configured,
    requested,
    shellCandidateFromCommand(yield* normalizeShellCommand(env.SHELL, platform), platform),
    shellCandidateFromCommand("/bin/zsh", platform),
    shellCandidateFromCommand("/bin/bash", platform),
    shellCandidateFromCommand("/bin/sh", platform),
    shellCandidateFromCommand("zsh", platform),
    shellCandidateFromCommand("bash", platform),
    shellCandidateFromCommand("sh", platform),
  ]);
});

function isRetryableErrorCode(code: unknown, errno: unknown): boolean {
  if (
    code === "ENOENT" ||
    code === "ERROR_FILE_NOT_FOUND" ||
    code === "ERROR_PATH_NOT_FOUND" ||
    code === 2 ||
    code === "2" ||
    code === 3 ||
    code === "3"
  ) {
    return true;
  }
  return errno === 2 || errno === 3 || errno === -4058 || errno === -2;
}

export function isRetryableShellSpawnError(error: PtyAdapter.PtySpawnError): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      const withCode = current as Error & { code?: unknown; errno?: unknown };
      if (isRetryableErrorCode(withCode.code, withCode.errno)) {
        return true;
      }
      messages.push(current.message);
      if (current.cause) {
        queue.push(current.cause);
      }
      continue;
    }

    if (typeof current === "object") {
      const value = current as {
        message?: unknown;
        cause?: unknown;
        code?: unknown;
        errno?: unknown;
      };
      if (isRetryableErrorCode(value.code, value.errno)) {
        return true;
      }
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      if (typeof value.code === "string") {
        messages.push(value.code);
      }
      if (value.cause) {
        queue.push(value.cause);
      }
    }
  }

  const message = messages.join(" ").toLowerCase();
  return (
    message.includes("posix_spawnp failed") ||
    message.includes("enoent") ||
    message.includes("not found") ||
    message.includes("file not found") ||
    message.includes("no such file") ||
    WIN32_FILE_NOT_FOUND_PATTERN.test(message)
  );
}

export function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("PRISMUX_")) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

export function shouldExcludeRuntimeEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("PRISMUX_")) {
    return true;
  }
  return TERMINAL_RUNTIME_ENV_BLOCKLIST.has(normalizedKey);
}

function isPathSegmentUnderAppDir(segment: string, appDir: string): boolean {
  return segment === appDir || segment.startsWith(`${appDir}/`);
}

// AppImage mount paths would make PTY tools resolve against the mount instead of the user's system.
export function stripAppImageRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;

  const scrubbed: NodeJS.ProcessEnv = { ...env };
  for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
    delete scrubbed[key];
  }

  const appDir = env.APPDIR?.replace(/\/+$/, "");
  if (appDir) {
    for (const key of APPIMAGE_PATH_LIKE_ENV_KEYS) {
      const value = scrubbed[key];
      if (value === undefined) continue;
      const kept = value
        .split(":")
        .filter((segment) => segment.length > 0 && !isPathSegmentUnderAppDir(segment, appDir));
      if (kept.length > 0) {
        scrubbed[key] = kept.join(":");
      } else {
        delete scrubbed[key];
      }
    }
  }

  return scrubbed;
}

export function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv: Record<string, string> | null | undefined,
  platform: NodeJS.Platform,
  home: string,
  threadId: string,
): NodeJS.ProcessEnv {
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    if (platform === "win32") {
      const normalizedKey = key.toUpperCase();
      if (normalizedKey === "TERM_PROGRAM" || normalizedKey === "TERM_PROGRAM_VERSION") continue;
    }
    spawnEnv[key] = value;
  }
  // The server inherits its launcher's identity (e.g. Apple_Terminal); shells
  // and tools inside the integrated terminal should see Prismux instead.
  spawnEnv.TERM_PROGRAM = "prismux";
  spawnEnv.TERM_PROGRAM_VERSION = packageJson.version;
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      if (shouldExcludeRuntimeEnvKey(key)) continue;
      const existingKey =
        platform === "win32"
          ? Object.keys(spawnEnv).find((candidate) => candidate.toLowerCase() === key.toLowerCase())
          : undefined;
      spawnEnv[existingKey ?? key] = expandHomeVariable(
        platform === "win32" ? key.toUpperCase() : key,
        value,
        home,
      );
    }
  }
  spawnEnv[PortScanner.AGENT_THREAD_ENV] = threadId;
  if (!spawnEnv.COLORTERM && runtimeEnv?.COLORTERM === undefined) {
    spawnEnv.COLORTERM = "truecolor";
  }
  // fish 4.1+ can wait 10s at startup for a DA1 reply before a renderer can answer.
  // Skip the query unless the user or provider already chose `query-term` or `no-query-term`.
  const fishFeaturesKey =
    platform === "win32"
      ? (Object.keys(spawnEnv).find((candidate) => candidate.toLowerCase() === "fish_features") ??
        "fish_features")
      : "fish_features";
  const fishFeatures = spawnEnv[fishFeaturesKey];
  if (!fishFeatures?.includes("query-term")) {
    spawnEnv[fishFeaturesKey] = fishFeatures ? `${fishFeatures},no-query-term` : "no-query-term";
  }
  return stripAppImageRuntimeEnv(spawnEnv);
}

export function normalizedRuntimeEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

export function resolvePosixPathEntry(cwd: string, entry: string, path: Path.Path): string {
  return entry.startsWith("/") ? NodePath.posix.normalize(entry) : path.resolve(cwd, entry);
}

export interface TrySpawnShellInput {
  readonly shellCandidates: ReadonlyArray<ShellCandidate>;
  readonly spawnEnv: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly platform: NodeJS.Platform;
  readonly ptyAdapter: PtyAdapter.PtyAdapter["Service"];
  readonly agentScope: (typeof AgentScope)["Service"];
  readonly resolveExecutable: (typeof SpawnExecutableResolution)["Service"];
  readonly path: Path.Path;
  readonly restoreInterruptibility: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

export const trySpawnShell = Effect.fn("terminal.trySpawn")(function* (
  input: TrySpawnShellInput,
  index = 0,
  lastError: PtyAdapter.PtySpawnError | null = null,
): Effect.fn.Return<
  { process: PtyAdapter.PtyProcess; shell: string; shellLabel: string },
  PtyAdapter.PtySpawnError
> {
  const { shellCandidates, spawnEnv, platform, path } = input;
  if (index >= shellCandidates.length) {
    return yield* new PtyAdapter.PtySpawnError({
      adapter: "terminal-manager",
      attemptedShells: shellCandidates.map((candidate) => formatShellCandidate(candidate)),
      ...(lastError ? { cause: lastError } : {}),
    });
  }

  const candidate = shellCandidates[index];
  if (!candidate) {
    return yield* (
      lastError ??
        new PtyAdapter.PtySpawnError({
          adapter: "terminal-manager",
          attemptedShells: [],
        })
    );
  }

  // PATH lookup must use the child's working directory, not the server's.
  const lookupEnv =
    platform === "win32"
      ? spawnEnv
      : {
          ...spawnEnv,
          PATH: (spawnEnv.PATH ?? spawnEnv.Path ?? spawnEnv.path ?? "")
            .split(":")
            // An empty entry means the working directory, which resolve("") yields.
            .map((entry) => resolvePosixPathEntry(input.cwd, entry.replace(/^"+|"+$/g, ""), path))
            .join(":"),
        };
  // POSIX node-pty can return a PTY before exec fails, so validate before accepting a candidate.
  const executable =
    platform !== "win32"
      ? input.resolveExecutable(
          candidate.shell.includes("/")
            ? resolvePosixPathEntry(input.cwd, candidate.shell, path)
            : candidate.shell,
          platform,
          lookupEnv,
        )
      : candidate.shell;
  if (executable === undefined) {
    return yield* trySpawnShell(
      input,
      index + 1,
      new PtyAdapter.PtySpawnError({ adapter: "terminal-manager", shell: candidate.shell }),
    );
  }

  const launch = yield* input.restoreInterruptibility(
    input.agentScope.wrap({
      command: executable,
      args: candidate.args ?? [],
      name: "terminal",
      env: spawnEnv,
      survivesRestart: true,
    }),
  );
  const attempt = yield* Effect.result(
    input.restoreInterruptibility(
      input.ptyAdapter.spawn({
        shell: launch.command,
        ...(launch.args.length > 0 ? { args: [...launch.args] } : {}),
        cwd: input.cwd,
        cols: input.cols,
        rows: input.rows,
        env: spawnEnv,
      }),
    ),
  );

  if (attempt._tag === "Success") {
    return {
      process: attempt.success,
      shell: candidate.shell,
      shellLabel: formatShellCandidate(candidate),
    };
  }

  const spawnError = attempt.failure;
  if (!isRetryableShellSpawnError(spawnError)) {
    return yield* spawnError;
  }

  return yield* trySpawnShell(input, index + 1, spawnError);
});

export const appendManagedBinaryDirectoriesToEnv = Effect.fn(
  "terminal.appendManagedBinaryDirectoriesToEnv",
)(function* (input: {
  readonly terminalEnv: NodeJS.ProcessEnv;
  readonly cacheDir: string | undefined;
  readonly toolsDir: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.cacheDir === undefined || input.toolsDir === undefined) {
    return;
  }
  const managedDirectories = yield* acpRegistryManagedBinaryDirectories({
    cacheDir: input.cacheDir,
    toolsDir: input.toolsDir,
    platform: input.platform,
    architecture: input.architecture,
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
  );
  if (managedDirectories.length === 0) {
    return;
  }
  const delimiter = input.platform === "win32" ? ";" : ":";
  const pathKey =
    input.platform === "win32"
      ? (Object.keys(input.terminalEnv).find((candidate) => candidate.toLowerCase() === "path") ??
        "PATH")
      : "PATH";
  const merged = mergePathEntries(
    input.terminalEnv[pathKey],
    managedDirectories.join(delimiter),
    input.platform,
  );
  if (merged !== undefined) {
    input.terminalEnv[pathKey] = merged;
  }
});

export const resolveProviderInstanceTerminalEnvironment = Effect.fn(
  "terminal.resolveProviderInstanceTerminalEnvironment",
)(function* (input: {
  readonly deriveProviderInstanceConfigMap: typeof deriveProviderInstanceConfigMap;
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly path: Path.Path;
  readonly rawProviderInstanceId: string;
  readonly env: Record<string, string> | undefined;
}) {
  const providerInstanceId = ProviderInstanceId.make(input.rawProviderInstanceId);
  const settings = yield* input.serverSettings.getSettings.pipe(
    Effect.mapError((cause) => new TerminalProviderEnvironmentError({ providerInstanceId, cause })),
  );
  const instance = input.deriveProviderInstanceConfigMap(settings)[providerInstanceId];
  if (instance === undefined) {
    return yield* new TerminalProviderInstanceNotFoundError({ providerInstanceId });
  }

  let resolved = yield* mergeProviderInstanceEnvironment(instance.environment, input.env ?? {});
  if (instance.driver === "codex") {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      const layout = yield* resolveCodexHomeLayout(config.value).pipe(
        Effect.provideService(Path.Path, input.path),
      );
      if (layout.effectiveHomePath) {
        resolved = { ...resolved, CODEX_HOME: layout.effectiveHomePath };
      }
    }
  } else if (instance.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isSome(config)) {
      resolved = yield* makeClaudeEnvironment(config.value, resolved).pipe(
        Effect.provideService(Path.Path, input.path),
      );
    }
  }

  return Object.fromEntries(
    Object.entries(resolved).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
});
