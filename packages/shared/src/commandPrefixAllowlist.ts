import { assessExtremeHighRiskOperation } from "./chiefExtremeRiskGuard.ts";

/**
 * Binaries that are NEVER eligible for session-scoped command prefix allowlisting
 * because they execute arbitrary scripts, escalate privileges, mutate system state,
 * perform destructive deletes, or fetch/pipe remote payloads.
 */
const FORBIDDEN_PREFIX_BINARIES: ReadonlySet<string> = new Set([
  // Shells & command wrappers
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "eval",
  "exec",
  "source",
  "xargs",
  "env",
  "nohup",
  "timeout",
  "watch",
  "time",
  // Privilege escalation & system / disk control
  "sudo",
  "su",
  "doas",
  "runas",
  "chmod",
  "chown",
  "chgrp",
  "mkfs",
  "fdisk",
  "parted",
  "diskpart",
  "format",
  "format-volume",
  "shutdown",
  "reboot",
  "halt",
  "stop-computer",
  "restart-computer",
  "reg",
  "bcdedit",
  "sc",
  "net",
  "netsh",
  "iptables",
  "ufw",
  "mount",
  "umount",
  "systemctl",
  "launchctl",
  // Destructive filesystem commands
  "rm",
  "rmdir",
  "rd",
  "del",
  "erase",
  "shred",
  "dd",
  "remove-item",
  "ri",
  "clear-content",
  "truncate",
  // Raw script interpreters (bare prefix would authorize arbitrary code execution)
  "node",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "php",
  "lua",
  "awk",
  "sed",
  // Network transfer & process termination
  "curl",
  "wget",
  "iwr",
  "irm",
  "invoke-webrequest",
  "invoke-restmethod",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "socat",
  "kill",
  "pkill",
  "killall",
  "taskkill",
  "stop-process",
]);

/**
 * Safe standalone single-token commands (read-only inspection, linters, typecheckers, test runners)
 * where a 1-token prefix like `vitest *` or `rg *` is bounded and predictable.
 */
const SAFE_SINGLE_TOKEN_BINARIES: ReadonlySet<string> = new Set([
  "vitest",
  "jest",
  "pytest",
  "mocha",
  "ava",
  "playwright",
  "tsc",
  "tsgo",
  "eslint",
  "oxlint",
  "oxfmt",
  "biome",
  "prettier",
  "ruff",
  "mypy",
  "pyright",
  "flake8",
  "black",
  "isort",
  "clang-format",
  "rustfmt",
  "gofmt",
  "rg",
  "ripgrep",
  "fd",
  "grep",
  "ls",
  "dir",
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "diff",
  "tree",
  "pwd",
  "which",
  "where",
  "whoami",
  "stat",
  "file",
  "uname",
  "get-childitem",
  "get-content",
  "select-string",
  "get-location",
  "test-path",
]);

/**
 * Multi-command CLIs that require at least `<bin> <subcommand>` (never bare `<bin>`),
 * paired with either an explicit allowlist of safe subcommands or a strict denylist.
 */
const ALLOWLISTED_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  // Strictly read-only git inspection subcommands (no commit/add/stash/branch/fetch mutations or remote hooks).
  git: new Set([
    "status",
    "diff",
    "log",
    "show",
    "rev-parse",
    "ls-files",
    "ls-tree",
    "grep",
    "blame",
    "describe",
    "shortlog",
    "reflog",
    "check-ignore",
    "merge-base",
    "symbolic-ref",
  ]),
  pnpm: new Set([
    "test",
    "lint",
    "fmt",
    "format",
    "check",
    "typecheck",
    "build",
    "dev",
    "start",
    "list",
    "ls",
    "why",
    "outdated",
    "audit",
    "run",
  ]),
  npm: new Set([
    "test",
    "t",
    "lint",
    "build",
    "list",
    "ls",
    "outdated",
    "audit",
    "explain",
    "run",
    "run-script",
  ]),
  yarn: new Set(["test", "lint", "fmt", "format", "check", "typecheck", "build", "why", "run"]),
  vp: new Set(["test", "lint", "fmt", "check", "build", "run"]),
  bun: new Set(["test", "lint", "fmt", "check", "typecheck", "build", "run"]),
  deno: new Set(["test", "lint", "fmt", "check", "info", "doc", "bench"]),
  cargo: new Set(["test", "check", "clippy", "fmt", "build", "doc", "bench", "tree", "metadata"]),
  go: new Set(["test", "vet", "build", "fmt", "doc", "list", "env", "version"]),
  uv: new Set(["run", "pip", "tree", "version"]),
  poetry: new Set(["run", "check", "show", "version"]),
  dotnet: new Set(["test", "build", "format", "list"]),
  gradle: new Set(["test", "check", "build", "assemble", "tasks"]),
  mvn: new Set(["test", "verify", "compile", "checkstyle:check", "validate"]),
  make: new Set(["test", "check", "lint", "fmt", "build"]),
  just: new Set(["test", "check", "lint", "fmt", "build"]),
  docker: new Set(["ps", "images", "logs", "inspect", "version", "info", "stats"]),
  kubectl: new Set(["get", "describe", "logs", "version", "cluster-info", "top"]),
  helm: new Set(["list", "status", "get", "template", "lint", "version"]),
  terraform: new Set(["plan", "validate", "fmt", "show", "output", "version"]),
  gh: new Set(["status", "version"]),
};

/**
 * Subcommands that take a script/tool name as the next token, so we require a 3-token prefix
 * (e.g. `pnpm run lint`, `vp run build:desktop`) instead of over-broad `pnpm run *`.
 */
const SCRIPT_DISPATCH_SUBCOMMANDS: ReadonlySet<string> = new Set(["run", "run-script"]);

/** Script names containing these words are never eligible for prefix allowlisting. */
const BLOCKED_SCRIPT_NAME_PATTERN =
  /(?:publish|unpublish|deploy|release|delete|destroy|drop|reset|wipe|clean|purge|format|rm|force|prod|production|migrate:reset)/i;

/**
 * Flags that turn otherwise-safe commands into arbitrary execution, destructive mutations,
 * cross-directory breakouts, or bypasses — rejected both when extracting a prefix and when
 * matching incoming commands (both standalone `--flag` and `--flag=value` forms).
 */
const DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  "-exec",
  "-execdir",
  "-toolexec",
  "-ok",
  "-delete",
  "-e",
  "--eval",
  "-c",
  "-command",
  "-encodedcommand",
  "-enc",
  "--force",
  "--hard",
  "--no-verify",
  "--delete",
  "--amend",
  "--config",
  "--config-env",
  "--userconfig",
  "--globalconfig",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--ext-diff",
  "--textconv",
  "--output",
  "--script-shell",
  "--shell",
  "--pre",
  "--pre-glob",
  "--compress-program",
  "--dir",
  "--prefix",
  "--cwd",
  "--manifest-path",
  "--git-dir",
  "--work-tree",
  "--directory",
  "--project",
  "--with",
  "--from",
]);

/**
 * Benign value-taking wrapper flags accepted before subcommands (strictly workspace-scoped,
 * never allowing directory breakouts like `--dir`, `--prefix`, `--cwd`, `--manifest-path`, or `git -C`).
 */
const VALUE_TAKING_PRE_SUBCOMMAND_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(["--filter", "-F"]),
  npm: new Set(["--workspace", "-w"]),
};

/** Reject Windows `%VAR%` environment expansion anywhere in a command. */
const WINDOWS_ENV_EXPANSION_PATTERN = /%[^%\s]+%/;

/**
 * Strictly tokenizes a single simple shell command.
 * Returns `null` if the input contains newlines, NUL bytes, unclosed quotes,
 * compound operators (`;`, `&&`, `||`, `|`, `&`), redirections (`>`, `<`),
 * Windows `cmd.exe` injection metacharacters inside single quotes or `%VAR%` expansions,
 * or command substitutions (`` ` ``, `$(`, `${`, `<(`, `>(`) anywhere in the command.
 */
export function tokenizeSingleSimpleCommand(raw: string): string[] | null {
  const input = raw.trim();
  if (input.length === 0 || input.length > 4096) return null;
  if (/[\r\n\0]/.test(input)) return null;
  if (WINDOWS_ENV_EXPANSION_PATTERN.test(input)) return null;

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!;
    const next = input[index + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        // Cross-platform fail-closed: Windows `cmd.exe` does NOT treat `'` as a quote delimiter,
        // so metacharacters inside single quotes can execute chained commands on Windows.
        if (
          ch === ";" ||
          ch === "|" ||
          ch === "&" ||
          ch === ">" ||
          ch === "<" ||
          ch === "`" ||
          ch === "^" ||
          (ch === "$" && (next === "(" || next === "{"))
        ) {
          return null;
        }
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      // Reject command / variable substitution inside double quotes (POSIX & PowerShell).
      if (ch === "`" || (ch === "$" && (next === "(" || next === "{"))) {
        return null;
      }
      if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
        current += next;
        index += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes: reject every shell control, pipeline, redirection, escape, and substitution token.
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === ">" ||
      ch === "<" ||
      ch === "`" ||
      ch === "^" ||
      (ch === "$" && (next === "(" || next === "{")) ||
      ch === "(" ||
      ch === ")"
    ) {
      return null;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

function normalizeBinaryName(token: string): string {
  const normalizedPath = token.replaceAll("\\", "/");
  const base = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function isSimpleCommandWord(token: string): boolean {
  return /^[a-z0-9][a-z0-9._:@/-]*$/i.test(token);
}

function hasDangerousFlag(binary: string, tokens: ReadonlyArray<string>): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const raw = tokens[index]!;
    const lower = raw.toLowerCase();
    const flagName = lower.includes("=") ? lower.slice(0, lower.indexOf("=")) : lower;

    if (DANGEROUS_FLAGS.has(flagName)) return true;

    // Cross-directory `-C` breakout for git / pnpm / make / cargo / tar-like CLIs.
    if (raw === "-C" || raw.startsWith("-C=")) return true;

    // Short attached-value forms for `-o` (`sort -o`, `git diff -o`, `go build -o`).
    if (
      (binary === "sort" || binary === "git" || binary === "go") &&
      (raw === "-o" || raw.startsWith("-o"))
    ) {
      return true;
    }

    if (binary === "git") {
      // Catch attached `-c<key>=<val>` (e.g. `git -ccore.pager=sh`) as well as `-f`, `-d`, `-D`.
      if (raw.startsWith("-c") || raw.startsWith("-C")) return true;
      if (lower === "-f" || lower === "-d" || lower === "-D") return true;
    }

    if (
      binary === "go" &&
      (flagName === "-o" || raw.startsWith("-exec") || raw.startsWith("-toolexec"))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts the canonical semantic command sequence (e.g. `["pnpm", "test"]`, `["pnpm", "run", "lint"]`,
 * `["git", "status"]`, `["vitest"]`) after skipping strictly allowlisted workspace-scoped
 * pre-subcommand wrapper flags (e.g. `pnpm --filter @prismux/web test`).
 * Unknown pre-subcommand flags are rejected fail-closed.
 */
function extractCanonicalCommandTuple(tokens: ReadonlyArray<string>): string[] | null {
  const first = tokens[0];
  if (!first) return null;
  const binary = normalizeBinaryName(first);
  if (!binary || FORBIDDEN_PREFIX_BINARIES.has(binary)) return null;
  if (hasDangerousFlag(binary, tokens)) return null;

  if (SAFE_SINGLE_TOKEN_BINARIES.has(binary)) {
    return [binary];
  }

  const allowedSubs = ALLOWLISTED_SUBCOMMANDS[binary];
  if (!allowedSubs) return null;

  const valueFlags = VALUE_TAKING_PRE_SUBCOMMAND_FLAGS[binary];
  let cursor = 1;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (!token.startsWith("-")) break;
    // Fail-closed: only explicitly allowlisted workspace-scoped pre-subcommand flags may appear
    // before the subcommand. Unknown flags (e.g. `git --exec-path=...` or `npm --script-shell=...`)
    // are immediately rejected.
    if (valueFlags?.has(token)) {
      if (cursor + 1 >= tokens.length) return null;
      cursor += 2;
      continue;
    }
    if (token.includes("=")) {
      const flagName = token.slice(0, token.indexOf("="));
      if (valueFlags?.has(flagName)) {
        cursor += 1;
        continue;
      }
    }
    return null;
  }

  const subcommandRaw = tokens[cursor];
  if (!subcommandRaw) return null;
  const subcommand = subcommandRaw.toLowerCase();
  if (!allowedSubs.has(subcommand)) return null;

  if (SCRIPT_DISPATCH_SUBCOMMANDS.has(subcommand)) {
    const scriptRaw = tokens[cursor + 1];
    if (!scriptRaw || scriptRaw.startsWith("-") || !isSimpleCommandWord(scriptRaw)) {
      return null;
    }
    const scriptName = scriptRaw.toLowerCase();
    if (
      FORBIDDEN_PREFIX_BINARIES.has(normalizeBinaryName(scriptName)) ||
      BLOCKED_SCRIPT_NAME_PATTERN.test(scriptName)
    ) {
      return null;
    }
    // `uv run` / `poetry run` execute an arbitrary binary: only allow known safe binaries.
    if (binary === "uv" || binary === "poetry") {
      const innerBin = normalizeBinaryName(scriptName);
      if (!SAFE_SINGLE_TOKEN_BINARIES.has(innerBin)) return null;
    }
    return [binary, subcommand, scriptName];
  }

  return [binary, subcommand];
}

/**
 * Extracts a raw command string from an approval request detail payload.
 * Supports plain shell command text as well as structured JSON payloads (e.g. Pi `{"command": "..."}`).
 */
export function extractCommandFromApprovalDetail(detail: string | null | undefined): string | null {
  if (typeof detail !== "string") return null;
  const trimmed = detail.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed["command"] === "string" && parsed["command"].trim().length > 0) {
        return parsed["command"].trim();
      }
      if (Array.isArray(parsed["command"])) {
        const parts = parsed["command"].filter(
          (part): part is string => typeof part === "string" && part.trim().length > 0,
        );
        if (parts.length > 0) return parts.join(" ");
      }
      return null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

/**
 * Extracts a safe, canonical session-allowlist prefix from a command (e.g. `"pnpm test"`,
 * `"pnpm run lint"`, `"git status"`, `"cargo check"`, `"vitest"`).
 *
 * Returns `null` for compound commands, shell redirections/substitutions, high-risk commands,
 * raw interpreters/shells, or unrecognized binaries (fail-closed).
 */
export function extractSafeCommandPrefix(command: string | null | undefined): string | null {
  const rawCommand = extractCommandFromApprovalDetail(command);
  if (!rawCommand) return null;
  if (assessExtremeHighRiskOperation({ detail: rawCommand }).isExtremeHighRisk) {
    return null;
  }
  const tokens = tokenizeSingleSimpleCommand(rawCommand);
  if (!tokens) return null;
  const tuple = extractCanonicalCommandTuple(tokens);
  return tuple ? tuple.join(" ") : null;
}

/**
 * Validates and canonicalizes a prefix string supplied over RPC or UI before storing it.
 * Always fail-closed: an unsafe or crafted prefix returns `null`.
 */
export function normalizeCommandPrefix(prefix: string | null | undefined): string | null {
  if (typeof prefix !== "string") return null;
  const trimmed = prefix.trim();
  if (trimmed.length === 0 || trimmed.length > 160) return null;
  const extracted = extractSafeCommandPrefix(trimmed);
  if (extracted === null) return null;
  const normalizedInput = trimmed
    .split(/\s+/)
    .map((part, index) => (index === 0 ? normalizeBinaryName(part) : part.toLowerCase()))
    .join(" ");
  return normalizedInput === extracted ? extracted : null;
}

/**
 * Checks whether an incoming command safely matches a previously approved session command prefix.
 * Both the incoming command and the stored prefix undergo strict fail-closed validation, so
 * chained payloads like `pnpm test && rm -rf /` can NEVER match `pnpm test`.
 */
export function matchesApprovedCommandPrefix(
  command: string | null | undefined,
  approvedPrefix: string,
): boolean {
  const normalizedPrefix = normalizeCommandPrefix(approvedPrefix);
  if (normalizedPrefix === null) return false;
  const commandPrefix = extractSafeCommandPrefix(command);
  if (commandPrefix === null) return false;
  return commandPrefix === normalizedPrefix;
}

interface SessionPrefixEntry {
  runtimeMode: string | undefined;
  readonly prefixes: Set<string>;
}

/**
 * In-memory, session-scoped safe command prefix allowlist shared across all Prismux providers.
 * Cleared automatically when a session ends or when its `runtimeMode` changes.
 */
export class SessionCommandPrefixAllowlist {
  private readonly entries = new Map<string, SessionPrefixEntry>();

  private getOrResetEntry(sessionKey: string, runtimeMode?: string): SessionPrefixEntry {
    const existing = this.entries.get(sessionKey);
    if (existing !== undefined) {
      if (runtimeMode !== undefined && existing.runtimeMode !== runtimeMode) {
        existing.prefixes.clear();
        existing.runtimeMode = runtimeMode;
      }
      return existing;
    }
    const created: SessionPrefixEntry = { runtimeMode, prefixes: new Set<string>() };
    this.entries.set(sessionKey, created);
    return created;
  }

  /**
   * Synchronizes the session's active `runtimeMode`, clearing any previously stored
   * prefixes immediately when the mode transitions (prevents `A -> B -> A` resurrection).
   */
  syncRuntimeMode(sessionKey: string, runtimeMode: string | undefined): void {
    if (runtimeMode === undefined) return;
    const existing = this.entries.get(sessionKey);
    if (existing !== undefined && existing.runtimeMode !== runtimeMode) {
      existing.prefixes.clear();
      existing.runtimeMode = runtimeMode;
    }
  }

  allow(sessionKey: string, prefix: string, runtimeMode?: string): string | null {
    const normalized = normalizeCommandPrefix(prefix);
    if (normalized === null) return null;
    const entry = this.getOrResetEntry(sessionKey, runtimeMode);
    entry.prefixes.add(normalized);
    return normalized;
  }

  matches(sessionKey: string, command: string | null | undefined, runtimeMode?: string): boolean {
    const entry = this.entries.get(sessionKey);
    if (entry === undefined) return false;
    if (runtimeMode !== undefined && entry.runtimeMode !== runtimeMode) {
      entry.prefixes.clear();
      entry.runtimeMode = runtimeMode;
      return false;
    }
    if (entry.prefixes.size === 0) return false;
    const candidate = extractSafeCommandPrefix(command);
    if (candidate === null) return false;
    return entry.prefixes.has(candidate);
  }

  list(sessionKey: string): ReadonlyArray<string> {
    const entry = this.entries.get(sessionKey);
    return entry ? [...entry.prefixes] : [];
  }

  clearSession(sessionKey: string): void {
    this.entries.delete(sessionKey);
  }

  clearAll(): void {
    this.entries.clear();
  }
}
