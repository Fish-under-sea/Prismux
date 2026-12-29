// @effect-diagnostics nodeBuiltinImport:off
import type { ProviderInteractionMode, RuntimeMode } from "@prismux/core-contracts";
import {
  assessExtremeHighRiskOperation,
  isChiefWorkspaceCwd,
} from "@prismux/core-shared/chiefExtremeRiskGuard";
import { classifyToolOperationCapability } from "@prismux/core-shared/permissionPolicy";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface AcpRuntimePolicy {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly cwd: string | null;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
  readonly workspace?: { readonly extraRoots: ReadonlyArray<string> } | undefined;
  /** Workspace-aligned `.prismux/artifacts/...` directories permitted for plan/walkthrough markdown writes in Plan Mode. */
  readonly managedArtifactRoots?: ReadonlyArray<string> | undefined;
}

export type AcpPermissionDisposition = "allow" | "ask" | "deny";

export function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveAcpPermissionPath(path: string, cwd: string | null): string | undefined {
  const trimmed = path.trim();
  if (trimmed.length === 0) return undefined;
  if (NodePath.isAbsolute(trimmed)) return trimmed;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return `${cwd}${cwd.endsWith(NodePath.sep) ? "" : NodePath.sep}${trimmed}`;
}

function acpPathIsWithinRoot(path: string, root: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

// Canonicalize existing ancestors for symlink-aware checks of new paths; fail closed on errors.
function canonicalizeExistingAncestor(path: string): string | undefined {
  let candidate = path;
  const missingSuffix: Array<string> = [];

  while (true) {
    try {
      return NodePath.resolve(NodeFS.realpathSync.native(candidate), ...missingSuffix);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    try {
      NodeFS.lstatSync(candidate);
      return undefined;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
    }

    const parent = NodePath.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(NodePath.basename(candidate));
    candidate = parent;
  }
}

function acpCanonicalPathForContainment(path: string): string | undefined {
  const canonical = canonicalizeExistingAncestor(path);
  if (canonical === undefined || NodePath.sep !== "\\" || !/[\\/]\.\.(?:[\\/]|$)/.test(path)) {
    return canonical;
  }
  // Windows 在解析目录联接之前折叠「..」。另按物理目录逐段回退，两个结果不一致时拒绝写入。
  const root = NodePath.parse(path).root;
  let physical = root;
  for (const segment of path.slice(root.length).split(/[\\/]+/)) {
    if (segment !== "..") {
      physical = NodePath.join(physical, segment);
      continue;
    }
    const beforeParent = canonicalizeExistingAncestor(physical);
    if (beforeParent === undefined) return undefined;
    physical = NodePath.dirname(beforeParent);
  }
  const resolved = canonicalizeExistingAncestor(physical);
  return resolved !== undefined && NodePath.relative(canonical, resolved) === ""
    ? canonical
    : undefined;
}

interface AcpPolicyOperation {
  readonly kind: string | null | undefined;
  readonly locations: ReadonlyArray<{ readonly path: string }> | null | undefined;
  readonly title?: string | null | undefined;
  readonly rawInput?: unknown;
}

function acpPolicyRequiresApproval(runtimePolicy: AcpRuntimePolicy): boolean {
  return runtimePolicy.approvalPolicy === undefined
    ? runtimePolicy.runtimeMode === "approval-required"
    : runtimePolicy.approvalPolicy !== "never";
}

function isAcpReadKind(toolKind: string): boolean {
  return toolKind === "read" || toolKind === "search" || toolKind === "think";
}

/** Reads never ask; an absent sandbox implies read-only in approval-required mode. */
function acpReadDisposition(runtimePolicy: AcpRuntimePolicy): "allow" | "deny" {
  switch (unknownRecord(runtimePolicy.sandboxPolicy)?.type) {
    case undefined:
    case "readOnly":
    case "workspaceWrite":
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    default:
      return "deny";
  }
}

function acpWorkspaceWriteAllowsMutation(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
  locations: AcpPolicyOperation["locations"],
): boolean {
  const cwd =
    typeof runtimePolicy.cwd === "string" && runtimePolicy.cwd.trim().length > 0
      ? (resolveAcpPermissionPath(runtimePolicy.cwd, process.cwd()) ?? null)
      : null;
  const roots: Array<string> = [];
  if (cwd !== null) {
    const canonicalCwd = acpCanonicalPathForContainment(cwd);
    if (canonicalCwd !== undefined) roots.push(canonicalCwd);
  }
  const writableRoots = [
    ...(Array.isArray(sandboxPolicy.writableRoots) ? sandboxPolicy.writableRoots : []),
    ...(runtimePolicy.workspace?.extraRoots ?? []),
  ];
  for (const writableRoot of writableRoots) {
    if (typeof writableRoot !== "string") continue;
    const resolved = resolveAcpPermissionPath(writableRoot, cwd);
    if (resolved === undefined) continue;
    const canonicalRoot = acpCanonicalPathForContainment(resolved);
    if (canonicalRoot !== undefined) roots.push(canonicalRoot);
  }
  if (roots.length === 0) return false;

  if (locations === undefined || locations === null || locations.length === 0) {
    return false;
  }
  for (const location of locations) {
    const resolved = resolveAcpPermissionPath(location.path, cwd);
    const canonicalPath =
      resolved === undefined ? undefined : acpCanonicalPathForContainment(resolved);
    if (
      canonicalPath === undefined ||
      !roots.some((root) => acpPathIsWithinRoot(canonicalPath, root))
    ) {
      return false;
    }
  }
  return true;
}

const PLAN_READONLY_FIRST_COMMANDS = new Set([
  "get-childitem",
  "gci",
  "dir",
  "ls",
  "get-content",
  "gc",
  "cat",
  "type",
  "head",
  "tail",
  "select-string",
  "sls",
  "findstr",
  "rg",
  "grep",
  "fd",
  "find",
  "tree",
  "pwd",
  "get-location",
  "gl",
  "wc",
  "stat",
  "file",
  "which",
  "where",
  "where.exe",
  "get-command",
  "gcm",
  "test-path",
  "get-item",
  "gi",
  "get-itemproperty",
  "gp",
  "resolve-path",
  "split-path",
  "get-filehash",
  "du",
  "df",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "env",
  "printenv",
  "echo",
  "write-output",
  "write-host",
  "printf",
  "git",
  "gh",
  "node",
  "pnpm",
  "npm",
  "cargo",
  "rustc",
  "go",
  "python",
  "python3",
]);

const PLAN_READONLY_VERSION_ONLY_COMMANDS = new Set([
  "node",
  "pnpm",
  "npm",
  "cargo",
  "rustc",
  "go",
  "python",
  "python3",
]);

const PLAN_READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "tag",
  "rev-parse",
  "ls-files",
  "grep",
  "describe",
  "ls-tree",
  "cat-file",
  "worktree",
  "remote",
  "blame",
  "shortlog",
  "rev-list",
  "config",
]);

const PLAN_READONLY_GH_RESOURCE_SUBCOMMANDS = new Set([
  "pr",
  "issue",
  "release",
  "run",
  "repo",
  "workflow",
]);

const PLAN_READONLY_GH_ACTIONS = new Set(["list", "view", "status", "diff", "checks"]);

const PLAN_READONLY_PIPE_FILTERS = new Set([
  "select-object",
  "select",
  "where-object",
  "where",
  "?",
  "foreach-object",
  "foreach",
  "%",
  "sort-object",
  "sort",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "format-custom",
  "fc",
  "measure-object",
  "measure",
  "select-string",
  "sls",
  "out-string",
  "group-object",
  "group",
  "convertfrom-json",
  "convertto-json",
  "convertfrom-csv",
  "convertfrom-stringdata",
  "join-string",
  "grep",
  "rg",
  "findstr",
  "head",
  "tail",
  "wc",
  "uniq",
  "cut",
  "tr",
  "jq",
]);

const SHELL_UNSAFE_OPERATORS_OR_MUTATIONS =
  /(?:`|\$\(|(?:^|[;|&({\r\n])\s*(?:rm|del|erase|rd|rmdir|mv|move|cp|copy|ren|rename|mkdir|md|ni|new-item|set-content|add-content|out-file|remove-item|move-item|copy-item|clear-content|rename-item|set-item|set-itemproperty|chmod|chown|touch|tee|tee-object|iex|invoke-expression|invoke-restmethod|invoke-webrequest|start-process|saps)\b|(?:^|[;|&({\r\n])\s*sed\s+[^;|&]*-i\b|::\s*(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|Delete|Move|Copy|Create|CreateDirectory)\b)/iu;

const SHELL_PLAN_BLOCKING_UNQUOTED_MUTATION_PATTERN =
  /(?:(?:^|[;|&({\r\n])\s*(?:rm|del|erase|rd|rmdir|mv|move|cp|copy|ren|rename|mkdir|md|ni|new-item|set-content|add-content|out-file|remove-item|move-item|copy-item|clear-content|rename-item|set-item|set-itemproperty|chmod|chown|touch|tee|tee-object|iex|invoke-expression|start-process|saps|kill|stop-process|taskkill)\b|(?:^|[;|&({\r\n])\s*sed\s+[^;|&]*-i\b|::\s*(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|Delete|Move|Copy|Create|CreateDirectory)\b|(?:^|[;|&({\r\n])\s*git\s+(?:-\S+\s+)*(?:add|commit|push|pull|checkout|switch|reset|merge|rebase|cherry-pick|revert|clean|apply|stash|am|rm|mv|init|clone)\b|(?:^|[;|&({\r\n])\s*git\s+(?:-\S+\s+)*branch\s+[^;|&]*-(?:d|D|m|M|c|C|f|--delete|--move|--copy|--force)\b|(?:^|[;|&({\r\n])\s*git\s+(?:-\S+\s+)*tag\s+[^;|&]*-(?:a|d|f|s|m|--delete|--force|--annotate|--sign)\b|(?:^|[;|&({\r\n])\s*gh\s+(?:pr|issue|release)\s+(?:create|edit|close|reopen|merge|delete|comment|review|upload)\b|(?:^|[;|&({\r\n])\s*gh\s+api\b[^;|&]*(?:\s-(?:f|F)\b|\s--(?:field|raw-field|input)\b|\s(?:-X|--method)(?:\s+|=)["']?(?:POST|PUT|PATCH|DELETE)\b)|(?:^|[;|&({\r\n])\s*(?:npm|pnpm|yarn|bun|pip|pip3|uv|cargo|go)\s+(?:install|i|add|remove|rm|uninstall|publish|unpublish|update|upgrade|ci|link|unlink|init)\b|(?:^|[;|&({\r\n])\s*(?:curl|wget)\b[^;|&]*(?:\s(?:-X|--request)(?:\s+|=)["']?(?:POST|PUT|PATCH|DELETE)\b|\s-(?:d|F|o|O)\b|\s--(?:data|data-raw|data-binary|form|output)\b))/iu;

const SHELL_PLAN_BLOCKING_INLINE_SCRIPT_MUTATION_PATTERN =
  /(?:\b(?:writeFileSync|appendFileSync|unlinkSync|rmSync|rmdirSync|mkdirSync|renameSync|copyFileSync|writeFile|appendFile|unlink)\s*\(|::\s*(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|Delete|Move|Copy|Create|CreateDirectory)\b|\bopen\s*\([^)]*,\s*["'][wax+]|\bshutil\.(?:rmtree|move|copy)\s*\(|\bos\.(?:remove|unlink|rmdir|rename|makedirs|mkdir)\s*\()/iu;

// Matches file-writing redirections while ignoring harmless stream merges (`2>&1`, `1>&2`) and null sinks (`2>$null`, `2>/dev/null`, `2>NUL`).
const SHELL_FILE_REDIRECTION_PATTERN = /(?:>>?|\d+>|&>|\*>)/u;
const HARMLESS_STREAM_REDIRECTION_PATTERN =
  /(?:^|\s)(?:2>&1|1>&2|2>\s*(?:\$null|\/dev\/null|nul))(?=$|\s|[;|&])/giu;

/**
 * Splits a shell command by top-level delimiters (respecting quotes, `{ ... }`, and `( ... )`).
 * Returns `null` if quotes, braces, or parentheses are unbalanced.
 */
function splitShellTopLevel(
  input: string,
  mode: "statements" | "pipeline",
): ReadonlyArray<string> | null {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if ((ch === "\\" || ch === "`") && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "}") {
      if (braceDepth === 0) return null;
      braceDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
      current += ch;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0) {
      if (mode === "statements") {
        if (ch === ";" || ch === "\n" || ch === "\r") {
          parts.push(current);
          current = "";
          continue;
        }
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          parts.push(current);
          current = "";
          i += 1;
          continue;
        }
      } else if (ch === "|" && next !== "|") {
        parts.push(current);
        current = "";
        continue;
      }
    }

    current += ch;
  }

  if (inSingle || inDouble || braceDepth !== 0 || parenDepth !== 0) return null;
  parts.push(current);
  return parts;
}

/** Strips single- and double-quoted string literals so operator checks never misfire on echo/regex text. */
function stripQuotedLiterals(input: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if ((ch === "\\" || ch === "`") && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += " ";
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function tokenizeShellStage(stage: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    const next = stage[i + 1];
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if ((ch === "\\" || ch === "`") && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && /\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function isReadOnlyGhInvocation(tokens: ReadonlyArray<string>): boolean {
  const sub = tokens[1]?.toLowerCase();
  if (!sub) return false;
  if (sub === "api") {
    for (let idx = 2; idx < tokens.length; idx += 1) {
      const tok = tokens[idx]!;
      if (
        tok === "-f" ||
        tok === "-F" ||
        tok === "--field" ||
        tok === "--raw-field" ||
        tok === "--input" ||
        tok.startsWith("--field=") ||
        tok.startsWith("--raw-field=") ||
        tok.startsWith("--input=")
      ) {
        return false;
      }
      if (tok === "-X" || tok === "--method") {
        const method = tokens[idx + 1]?.replace(/^["']|["']$/g, "").toUpperCase();
        if (method !== "GET" && method !== "HEAD") return false;
        idx += 1;
        continue;
      }
      if (tok.startsWith("--method=")) {
        const method = tok
          .slice("--method=".length)
          .replace(/^["']|["']$/g, "")
          .toUpperCase();
        if (method !== "GET" && method !== "HEAD") return false;
      }
    }
    return true;
  }
  if (sub === "search") {
    const target = tokens[2]?.toLowerCase();
    return (
      target === "code" ||
      target === "commits" ||
      target === "issues" ||
      target === "prs" ||
      target === "repos"
    );
  }
  if (PLAN_READONLY_GH_RESOURCE_SUBCOMMANDS.has(sub)) {
    const action = tokens[2]?.toLowerCase();
    return action !== undefined && PLAN_READONLY_GH_ACTIONS.has(action);
  }
  return false;
}

const POWERSHELL_LOCAL_ASSIGNMENT_RE = /^\$[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/su;
const POWERSHELL_READONLY_VALUE_EXPR_RE =
  /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\(\s*\$[A-Za-z_][A-Za-z0-9_]*(?:[^;|&()]*|\([^()]*\))*\s*\))(?:\s*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\]]+\]|-(?:split|join|replace|match|notmatch|cmatch|imatch|eq|ne|gt|lt|ge|le|contains|in|like|notlike)\b(?:\s+(?:"(?:[^"`\\]|\\.|`.)*"|'[^']*'|\$[A-Za-z0-9_.]+|\d+))?|\+\s*(?:"(?:[^"`\\]|\\.|`.)*"|'[^']*'|\$[A-Za-z0-9_.]+|\d+)))*$/iu;

function extractBalancedPrefix(
  input: string,
  open: "(" | "{",
  close: ")" | "}",
): { readonly inner: string; readonly rest: string } | null {
  if (!input.startsWith(open)) return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if ((ch === "\\" || ch === "`") && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return { inner: input.slice(1, i), rest: input.slice(i + 1) };
      }
    }
  }
  return null;
}

function isReadOnlyPlanSingleStatement(statement: string, depth = 0): boolean {
  if (depth > 4) return false;
  const withoutHarmlessRedir = statement.replace(HARMLESS_STREAM_REDIRECTION_PATTERN, " ").trim();
  if (withoutHarmlessRedir.length === 0 || withoutHarmlessRedir.startsWith("#")) return true;

  const unquoted = stripQuotedLiterals(withoutHarmlessRedir);
  if (SHELL_UNSAFE_OPERATORS_OR_MUTATIONS.test(unquoted)) return false;
  if (SHELL_FILE_REDIRECTION_PATTERN.test(unquoted)) return false;

  // Read-only PowerShell `if (<cond>) { <body> }` guard (e.g. `if ($idx) { $p[...] -join "`n" }`)
  if (/^if\s*\(/iu.test(withoutHarmlessRedir)) {
    const afterIf = withoutHarmlessRedir.slice(withoutHarmlessRedir.indexOf("("));
    const cond = extractBalancedPrefix(afterIf, "(", ")");
    if (!cond) return false;
    const afterCond = cond.rest.trim();
    const body = extractBalancedPrefix(afterCond, "{", "}");
    if (!body || body.rest.trim().length > 0) return false;
    const condExpr = cond.inner.trim();
    const condOk =
      /^(?:!|-not\s+)?\$[A-Za-z_][A-Za-z0-9_.]*(?:\s+-(?:eq|ne|gt|lt|ge|le|match|like)\s+(?:\$[A-Za-z0-9_.]+|\d+|"(?:[^"`\\]|\\.|`.)*"|'[^']*'))?$/iu.test(
        condExpr,
      ) || isReadOnlyPlanSingleStatement(condExpr, depth + 1);
    if (!condOk) return false;
    const bodyStatements = splitShellTopLevel(body.inner.trim(), "statements");
    if (bodyStatements === null) return false;
    const nonEmptyBody = bodyStatements.map((s) => s.trim()).filter((s) => s.length > 0);
    return (
      nonEmptyBody.length > 0 &&
      nonEmptyBody.every((part) => isReadOnlyPlanSingleStatement(part, depth + 1))
    );
  }

  // Local PowerShell variable assignment: `$var = <read-only pipeline or parenthesized query>`
  const assignmentMatch = POWERSHELL_LOCAL_ASSIGNMENT_RE.exec(withoutHarmlessRedir);
  if (assignmentMatch?.[1]) {
    const rhs = assignmentMatch[1].trim();
    if (rhs.startsWith("(")) {
      const paren = extractBalancedPrefix(rhs, "(", ")");
      if (paren && /^(?:\.[A-Za-z_][A-Za-z0-9_]*|\[[^\]]+\])*$/u.test(paren.rest.trim())) {
        return isReadOnlyPlanSingleStatement(paren.inner.trim(), depth + 1);
      }
    }
    return isReadOnlyPlanSingleStatement(rhs, depth + 1);
  }

  const stages = splitShellTopLevel(withoutHarmlessRedir, "pipeline");
  if (stages === null || stages.length === 0 || stages.some((stage) => stage.trim().length === 0)) {
    return false;
  }

  for (let i = 0; i < stages.length; i += 1) {
    const stageText = stages[i]!.trim();
    const tokens = tokenizeShellStage(stageText);
    if (tokens.length === 0) return false;
    const rawHead = tokens[0]!.replace(/^["']|["']$/g, "");
    const head = rawHead.toLowerCase();

    if (i === 0) {
      if (POWERSHELL_READONLY_VALUE_EXPR_RE.test(stageText)) {
        continue;
      }
      if (!PLAN_READONLY_FIRST_COMMANDS.has(head)) return false;
      if (PLAN_READONLY_VERSION_ONLY_COMMANDS.has(head)) {
        const arg = tokens[1]?.toLowerCase();
        if (tokens.length !== 2 || (arg !== "-v" && arg !== "--version" && arg !== "version")) {
          return false;
        }
        continue;
      }
      if (head === "gh") {
        if (!isReadOnlyGhInvocation(tokens)) return false;
        continue;
      }
      if (head === "git") {
        // Skip safe read-only global flags like `-C <dir>` or `--no-pager`
        let subIdx = 1;
        while (subIdx < tokens.length) {
          const tok = tokens[subIdx]!;
          if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree") {
            subIdx += 2;
            continue;
          }
          if (tok === "--no-pager" || tok === "-P") {
            subIdx += 1;
            continue;
          }
          break;
        }
        const sub = tokens[subIdx]?.toLowerCase();
        if (!sub || !PLAN_READONLY_GIT_SUBCOMMANDS.has(sub)) return false;
        if (sub === "worktree" && tokens[subIdx + 1]?.toLowerCase() !== "list") return false;
        if (
          sub === "remote" &&
          tokens[subIdx + 1] &&
          !/^(?:-v|--verbose|show)$/i.test(tokens[subIdx + 1]!)
        ) {
          return false;
        }
        if (
          sub === "config" &&
          !tokens
            .slice(subIdx + 1)
            .some((arg) => /^(?:--get|--get-all|--list|-l|--show-origin)$/i.test(arg))
        ) {
          return false;
        }
        if (
          sub === "branch" &&
          tokens
            .slice(subIdx + 1)
            .some((arg) =>
              /^-(?:d|D|m|M|c|C|f|--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream)$/i.test(
                arg,
              ),
            )
        ) {
          return false;
        }
        if (
          sub === "tag" &&
          tokens
            .slice(subIdx + 1)
            .some((arg) => /^-(?:a|d|f|s|m|--delete|--force|--annotate|--sign)$/i.test(arg))
        ) {
          return false;
        }
      }
      if (
        head === "find" &&
        tokens.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fls)$/i.test(arg))
      ) {
        return false;
      }
    } else {
      if (!PLAN_READONLY_PIPE_FILTERS.has(head)) return false;
    }
  }
  return true;
}

/** Returns true when a shell command contains explicit write/delete/git-mutate/install intent blocked in Plan Mode. */
export function hasPlanBlockingShellMutation(commandLine: string): boolean {
  const withoutHarmlessRedir = commandLine.replace(HARMLESS_STREAM_REDIRECTION_PATTERN, " ").trim();
  if (withoutHarmlessRedir.length === 0) return false;
  const unquoted = stripQuotedLiterals(withoutHarmlessRedir);
  return (
    SHELL_FILE_REDIRECTION_PATTERN.test(unquoted) ||
    SHELL_PLAN_BLOCKING_UNQUOTED_MUTATION_PATTERN.test(unquoted) ||
    SHELL_PLAN_BLOCKING_INLINE_SCRIPT_MUTATION_PATTERN.test(withoutHarmlessRedir)
  );
}

function extractOperationCommandLine(operation: AcpPolicyOperation): string | null {
  const raw = unknownRecord(operation.rawInput);
  if (raw) {
    for (const key of ["CommandLine", "commandLine", "command_line", "command", "cmd", "script"]) {
      const value = raw[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  const title = operation.title?.trim();
  if (title && title.length > 0) {
    const quoted = /^Run(?:ning)?\s+(?:command\s+)?"([^"]+)"\??$/iu.exec(title);
    if (quoted?.[1]) return quoted[1].trim();
  }
  return null;
}

/**
 * Strictly validates that an execute command (including compound `;` / `&&` / multiline
 * read-only inspections and PowerShell variable/slice/ForEach-Object pipelines) in Plan Mode
 * is purely read-only with zero file redirection or mutating commands/flags.
 */
export function isReadOnlyPlanInspectionCommand(commandLine: string): boolean {
  const trimmed = commandLine.trim();
  if (trimmed.length === 0 || trimmed.length > 8_000) return false;
  const statements = splitShellTopLevel(trimmed, "statements");
  if (statements === null) return false;
  const nonEmpty = statements.map((part) => part.trim()).filter((part) => part.length > 0);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every((part) => isReadOnlyPlanSingleStatement(part, 0));
}

const PLAN_ARTIFACT_BRAIN_FILE_RE =
  /[\\/]\.gemini[\\/]antigravity[\\/]brain[\\/][^\\/]+[\\/](?:implementation_plan|walkthrough)\.md$/i;
const PLAN_ARTIFACT_MANAGED_FILE_RE = /\.md$/i;

function extractOperationTargetPaths(operation: AcpPolicyOperation): string[] {
  const paths: string[] = [];
  if (Array.isArray(operation.locations)) {
    for (const loc of operation.locations) {
      if (typeof loc?.path === "string" && loc.path.trim().length > 0) {
        paths.push(loc.path.trim());
      }
    }
  }
  const raw = unknownRecord(operation.rawInput);
  if (raw) {
    for (const key of ["Path", "path", "TargetFile", "target_file", "file_path", "filePath"]) {
      const value = raw[key];
      if (typeof value === "string" && value.trim().length > 0 && !paths.includes(value.trim())) {
        paths.push(value.trim());
      }
    }
  }
  return paths;
}

function isAllowedPlanArtifactWrite(
  runtimePolicy: AcpRuntimePolicy,
  operation: AcpPolicyOperation,
): boolean {
  const toolKind = operation.kind ?? "other";
  if (toolKind !== "edit" && toolKind !== "other") return false;
  const targets = extractOperationTargetPaths(operation);
  if (targets.length === 0) return false;

  const cwd =
    typeof runtimePolicy.cwd === "string" && runtimePolicy.cwd.trim().length > 0
      ? (resolveAcpPermissionPath(runtimePolicy.cwd, process.cwd()) ?? null)
      : null;

  const managedRoots: string[] = [];
  for (const root of runtimePolicy.managedArtifactRoots ?? []) {
    const resolved = resolveAcpPermissionPath(root, cwd);
    if (!resolved) continue;
    const canonical = acpCanonicalPathForContainment(resolved);
    if (canonical) managedRoots.push(canonical);
  }

  for (const rawTarget of targets) {
    const resolved = resolveAcpPermissionPath(rawTarget, cwd);
    if (!resolved || !PLAN_ARTIFACT_MANAGED_FILE_RE.test(resolved)) return false;
    const canonical = acpCanonicalPathForContainment(resolved);
    if (!canonical) return false;
    const inManagedRoot = managedRoots.some((root) => acpPathIsWithinRoot(canonical, root));
    const isBrainPlanArtifact = PLAN_ARTIFACT_BRAIN_FILE_RE.test(canonical);
    if (!inManagedRoot && !isBrainPlanArtifact) {
      return false;
    }
  }
  return true;
}

function acpOperationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  operation: AcpPolicyOperation,
): AcpPermissionDisposition {
  const toolKind = operation.kind ?? "other";
  if (isAcpReadKind(toolKind)) {
    return acpReadDisposition(runtimePolicy);
  }
  const classified = classifyToolOperationCapability({
    kind: operation.kind,
    title: operation.title,
    rawInput: operation.rawInput,
  });
  if (classified.capability === "read_observe" && classified.isStructuredMcpTool) {
    return acpReadDisposition(runtimePolicy);
  }
  if (runtimePolicy.interactionMode === "plan") {
    if (toolKind === "execute") {
      const commandLine = extractOperationCommandLine(operation);
      if (commandLine !== null && isReadOnlyPlanInspectionCommand(commandLine)) {
        return acpReadDisposition(runtimePolicy);
      }
      // Under explicit full-access without a hard sandbox, allow non-mutating shell inspection in Plan Mode.
      const sandboxType = unknownRecord(runtimePolicy.sandboxPolicy)?.type;
      if (
        runtimePolicy.runtimeMode === "full-access" &&
        !acpPolicyRequiresApproval(runtimePolicy) &&
        sandboxType !== "readOnly" &&
        sandboxType !== "workspaceWrite" &&
        commandLine !== null &&
        !hasPlanBlockingShellMutation(commandLine)
      ) {
        return "allow";
      }
    }
    if (isAllowedPlanArtifactWrite(runtimePolicy, operation)) {
      return "allow";
    }
    return "deny";
  }
  if (acpPolicyRequiresApproval(runtimePolicy)) {
    return "ask";
  }

  const sandboxPolicy = unknownRecord(runtimePolicy.sandboxPolicy);
  switch (sandboxPolicy?.type) {
    case "readOnly":
      return "deny";
    case "workspaceWrite":
      if (isAcpMutationKind(toolKind)) {
        return acpWorkspaceWriteAllowsMutation(
          runtimePolicy,
          sandboxPolicy ?? {},
          operation.locations,
        )
          ? "allow"
          : "deny";
      }
      return "deny";
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    case undefined:
      if (runtimePolicy.runtimeMode === "approval-required") return "deny";
      if (
        runtimePolicy.runtimeMode === "auto-accept-edits" &&
        runtimePolicy.approvalPolicy === undefined &&
        !isAcpMutationKind(toolKind)
      ) {
        return "ask";
      }
      return "allow";
    default:
      return "deny";
  }
}

function isAcpMutationKind(toolKind: string): boolean {
  return toolKind === "edit" || toolKind === "delete" || toolKind === "move";
}

export function acpPermissionDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const base = acpOperationDisposition(runtimePolicy, {
    kind: request.toolCall.kind,
    locations: request.toolCall.locations,
    title: request.toolCall.title,
    rawInput: request.toolCall.rawInput,
  });
  // Chief Secretary Dedicated Mode: Chief Workspace runs with full-access open for smooth
  // autonomy, EXCEPT genuinely catastrophic / extreme high-risk operations which pause for
  // desktop + QQ private chat approval.
  if (
    base === "allow" &&
    runtimePolicy.runtimeMode === "full-access" &&
    isChiefWorkspaceCwd(runtimePolicy.cwd)
  ) {
    const assessment = assessExtremeHighRiskOperation({
      title: request.toolCall.title,
      kind: request.toolCall.kind,
      rawInput: request.toolCall.rawInput,
    });
    if (assessment.isExtremeHighRisk) {
      return "ask";
    }
  }
  return base;
}

export function acpMcpToolApprovalElicitationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.CreateElicitationRequest,
  nativeRequestId?: string,
): "ask" | "allow" | undefined {
  if (
    request.mode !== "form" ||
    (unknownRecord(request._meta)?.codex_approval_kind !== "mcp_tool_call" &&
      nativeRequestId?.startsWith("mcp_tool_call_approval_") !== true)
  ) {
    return undefined;
  }
  // T3's authenticated MCP endpoint enforces scope; only explicit approval mode needs a user prompt.
  return acpPolicyRequiresApproval(runtimePolicy) ? "ask" : "allow";
}

export function acpClientExecuteDisposition(
  runtimePolicy: AcpRuntimePolicy,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, { kind: "execute", locations: undefined });
}

export interface AcpApprovalGrantInput {
  /** The approved request's ACP tool kind, after ID-only requests take their tracked call's kind. */
  readonly toolKind: string;
  readonly scope: "session" | "turn";
  readonly turnKey: string;
}

export interface AcpClientPolicyGrants {
  readonly recordApproval: (input: AcpApprovalGrantInput) => void;
  readonly allowsExecute: (turnKey: string | null) => boolean;
}

/** ACP cannot link commands to terminals; approved execute requests grant execution for the turn or accepted session. */
export function makeAcpClientPolicyGrants(): AcpClientPolicyGrants {
  let sessionExecute = false;
  let turnExecute: string | null = null;
  return {
    recordApproval: (input) => {
      // Other kinds also show as command cards, but approving them must not open terminals.
      if (input.toolKind !== "execute") return;
      if (input.scope === "session") {
        sessionExecute = true;
      } else {
        turnExecute = input.turnKey;
      }
    },
    allowsExecute: (turnKey) => sessionExecute || (turnKey !== null && turnExecute === turnKey),
  };
}
