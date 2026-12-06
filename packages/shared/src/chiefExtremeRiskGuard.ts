export type ChiefExtremeRiskCategory =
  | "destructive_delete"
  | "irreversible_git"
  | "system_or_disk"
  | "credential_or_core_dir"
  | "destructive_database"
  | "external_release_or_infra";

export interface ChiefExtremeRiskAssessment {
  readonly isExtremeHighRisk: boolean;
  readonly category?: ChiefExtremeRiskCategory;
  readonly summaryZh?: string;
  readonly reasonZh?: string;
}

export interface ChiefExtremeRiskInput {
  readonly title?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly rawInput?: unknown;
}

/**
 * Pure path check (works across browser, server, and ACP packages without Node `os`/`fs`)
 * identifying Prismux's dedicated Chief Secretary workspace directory (`chief-workspace`).
 */
export function isChiefWorkspaceCwd(cwd: string | null | undefined): boolean {
  if (typeof cwd !== "string") return false;
  const normalized = cwd.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (normalized.length === 0) return false;
  return (
    normalized.endsWith("/.prismux/chief-workspace") || normalized.endsWith("/chief-workspace")
  );
}

/**
 * Extracts the human-readable Chief Secretary display name from a Chief workspace project title
 * (e.g. `"区区的工作区"` -> `"区区"`), falling back to `"主秘书"`.
 */
export function extractChiefSecretaryName(projectTitle: string | null | undefined): string {
  const trimmed = (projectTitle ?? "").trim();
  if (trimmed.length === 0) return "主秘书";
  if (trimmed.endsWith("的工作区")) {
    const stripped = trimmed.slice(0, -"的工作区".length).trim();
    if (stripped.length > 0) return stripped;
  }
  return trimmed;
}

const READONLY_KINDS = new Set(["read", "search", "think"]);

interface RiskPatternRule {
  readonly category: ChiefExtremeRiskCategory;
  readonly summaryZh: string;
  readonly reasonZh: string;
  readonly pattern: RegExp;
}

/**
 * Strictly catastrophic / irreversible operations that MUST pause in Chief Secretary
 * bounded-autonomy mode and request confirmation from the owner (Desktop + QQ DM).
 *
 * Routine workspace reads, searches, builds, tests, normal edits, local feature branch ops,
 * regenerable build-cache cleanups (`dist`/`node_modules`/`.work`/temp), and Prismux MCP
 * orchestration MUST NEVER match these rules.
 */
const EXTREME_RISK_COMMAND_RULES: ReadonlyArray<RiskPatternRule> = [
  {
    category: "system_or_disk",
    summaryZh: "系统磁盘格式化 / 分区 / 关机或注册表破坏",
    reasonZh: "检测到不可逆系统级或磁盘级破坏命令，必须经主人确认后才允许执行。",
    pattern:
      /\b(?:diskpart|mkfs(?:\.[a-z0-9]+)?|fdisk|parted|bcdedit|shutdown(?:\s|$)|reboot(?:\s|$)|Stop-Computer|Restart-Computer|Format-Volume)\b|\bformat\s+[a-z]:|\bdd\s+[^\n]*\bof=\/dev\/|\breg\s+delete\b/i,
  },
  {
    category: "destructive_delete",
    summaryZh: "递归强制删除文件或目录",
    reasonZh:
      "检测到高危递归强制删除命令（如 rm -rf / Remove-Item -Recurse -Force / rd /s），删除后难以恢复。",
    pattern:
      /(?:^|[\s;&|(])rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b|\bRemove-Item\b[^\n]*(?:-Recurse[^\n]*-Force|-Force[^\n]*-Recurse)|\b(?:rmdir|rd)\s+(?:\/s\b[^\n]*\/q\b|\/q\b[^\n]*\/s\b|\/s\b)|\bdel\s+[^\n]*\/f\b[^\n]*\/s\b|\bshred\s+/i,
  },
  {
    category: "irreversible_git",
    summaryZh: "不可逆 Git 强推 / 硬重置 / 清空忽略文件",
    reasonZh:
      "检测到不可逆 Git 操作（force push / reset --hard / clean -fdx / 强删主干分支），可能永久丢失历史或本地环境配置。",
    pattern:
      /\bgit\s+(?:push\b[^\n]*(?:--force\b|-f\b|--force-with-lease\b|--delete\b)|reset\s+--hard\b|clean\s+(?:-[a-z]*f[a-z]*x|-[a-z]*x[a-z]*f)\b|branch\s+-D\s+(?:main|master|production|release)\b)/i,
  },
  {
    category: "destructive_database",
    summaryZh: "数据库整库 / 整表清空或删除",
    reasonZh: "检测到破坏性 SQL（DROP DATABASE / DROP TABLE / TRUNCATE TABLE），可能永久清空数据。",
    pattern: /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i,
  },
  {
    category: "external_release_or_infra",
    summaryZh: "公开发布 / 删除线上版本或销毁云资源",
    reasonZh:
      "检测到对外发布或不可逆云端变更命令（npm publish / gh release delete / terraform destroy / kubectl delete）。",
    pattern:
      /\b(?:npm\s+publish|pnpm\s+publish|gh\s+release\s+delete|terraform\s+destroy|kubectl\s+delete\s+(?:namespace|ns|deployment|statefulset|pvc|pv|secret)|docker\s+system\s+prune\s+-a)\b/i,
  },
];

const SENSITIVE_PATH_PATTERN =
  /(?:~[\\/]|[/\\])(?:\.prismux[/\\](?:credentials|data[/\\]memory\.db|chief)|\.ssh[/\\]|\.gitconfig\b|\.git-credentials\b|\.npmrc\b)|\\AppData\\Local\\Programs\\Prismux\b|\/etc\/(?:passwd|shadow|sudoers)\b|C:\\Windows\\System32\b/i;

/** Benign Windows system executables under System32 that are routinely invoked for read-only / shell execution. */
const BENIGN_SYSTEM32_EXEC_RE =
  /C:\\Windows\\System32\\(?:WindowsPowerShell\\v1\.0\\powershell\.exe|cmd\.exe|wbem\\wmic\.exe|tasklist\.exe|where\.exe|findstr\.exe|ipconfig\.exe|systeminfo\.exe|netstat\.exe|chcp\.com)\b/gi;

/** Explicit shell write / delete / overwrite / ACL verbs required before flagging a sensitive path inside `execute`. */
const SHELL_MUTATION_VERB_PATTERN =
  /(?:^|[\s;&|(])(?:rm|rmdir|rd|del|erase|unlink|shred|truncate|mv|move|cp|copy|tee|chmod|chown|icacls|takeown|Remove-Item|Set-Content|Out-File|Add-Content|Clear-Content|Move-Item|Rename-Item|Copy-Item|New-Item|Set-Acl)\b|(?:^|[^0-9])>{1,2}\s*\S/i;

/** Strictly read-only inspection / search / commit-message command prefixes that never execute destructive sub-payloads. */
const SAFE_READONLY_SEGMENT_PREFIX_RE =
  /^(?:git\s+(?:grep|log|show|diff|status|rev-parse|describe|tag\s+-l|branch(?:\s+(?:--list|-a|-r|-v|--all|--remotes|--verbose))*\s*$|commit\s+[^\n]*-m\b)|(?:rg|grep|egrep|fgrep|findstr|Select-String|Get-Content|Get-ChildItem|Get-Item|Get-CimInstance|Get-WmiObject|Get-ComputerInfo|Get-Process|Get-Service|Get-PSDrive|Get-Volume|Get-NetIPAddress|ls|dir|cat|type|head|tail|wc|pwd|whoami|hostname|systeminfo|uname|df|free|echo|Write-Output|Write-Host)\b)/i;

/** Harmless regenerable build/cache leaf directories safe for local recursive cleanup. */
const HARMLESS_BUILD_CACHE_DIR_NAMES = new Set([
  "dist",
  "build",
  ".turbo",
  ".next",
  ".nuxt",
  ".vite",
  ".cache",
  ".work",
  "coverage",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  "target/debug",
  "target/release",
]);

function isHarmlessRecursiveDeleteSegment(segment: string): boolean {
  const trimmed = segment.trim();
  // Match `rm -rf <targets...>`
  const rmMatch = /^rm\s+(?:(?:-[a-z]+|--recursive|--force)\s+)+(.+)$/i.exec(trimmed);
  // Match `Remove-Item [-Path] <target> -Recurse -Force` (either flag order)
  const psMatch =
    /^Remove-Item\b(?:\s+-LiteralPath|\s+-Path)?\s+["']?([^\s"';&|]+)["']?\s+(?:-[a-z]+\s*)+$/i.exec(
      trimmed,
    );

  const rawTargets = rmMatch
    ? rmMatch[1]!
        .trim()
        .split(/\s+/)
        .filter((tok) => !tok.startsWith("-"))
    : psMatch
      ? [psMatch[1]!.trim()]
      : null;

  if (!rawTargets || rawTargets.length === 0) return false;

  return rawTargets.every((rawTarget) => {
    const cleaned = rawTarget
      .replace(/^["']|["']$/g, "")
      .replaceAll("\\", "/")
      .replace(/\/+$/, "");
    if (!cleaned || cleaned.includes("..") || cleaned.includes("*")) return false;
    // Allow explicit temp scratch subpaths (must be a child under $env:TEMP or /tmp, never temp root itself)
    if (
      /^(?:\$env:TEMP|\$\{?TMPDIR\}?|\/tmp)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/i.test(cleaned)
    ) {
      return true;
    }
    // Never allow absolute paths or drive roots for build-cache allowlist
    if (cleaned.startsWith("/") || cleaned.startsWith("~") || /^[a-z]:/i.test(cleaned)) {
      return false;
    }
    const normalizedRel = cleaned.replace(/^\.\//, "");
    if (HARMLESS_BUILD_CACHE_DIR_NAMES.has(normalizedRel)) {
      return true;
    }
    // Also allow monorepo subpackage build output like `apps/web/dist` or `packages/shared/dist`
    const lastSeg = normalizedRel.split("/").pop() ?? "";
    return (
      /^(?:apps|packages|plugins-official)\/[A-Za-z0-9._-]+\/(?:dist|build|\.turbo|coverage|\.vite|node_modules)$/.test(
        normalizedRel,
      ) && HARMLESS_BUILD_CACHE_DIR_NAMES.has(lastSeg)
    );
  });
}

function splitShellCommandSegments(commandText: string): string[] {
  const segments: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < commandText.length; i += 1) {
    const ch = commandText[i]!;
    const next = commandText[i + 1];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "\n" || ch === ";") {
        if (buf.trim()) segments.push(buf.trim());
        buf = "";
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (buf.trim()) segments.push(buf.trim());
        buf = "";
        i += 1;
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) segments.push(buf.trim());
  return segments;
}

function extractRawInputText(rawInput: unknown): {
  readonly commandText: string;
  readonly pathText: string;
  readonly serialized: string;
  readonly mcpToolName: string;
} {
  if (typeof rawInput === "string") {
    return { commandText: rawInput, pathText: "", serialized: rawInput, mcpToolName: "" };
  }
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) {
    return { commandText: "", pathText: "", serialized: "", mcpToolName: "" };
  }
  const rec = rawInput as Record<string, unknown>;
  const commandParts: string[] = [];
  for (const key of ["CommandLine", "command", "cmd", "script", "args", "argv"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      commandParts.push(val.trim());
    } else if (Array.isArray(val)) {
      const joined = val
        .filter((v): v is string => typeof v === "string")
        .join(" ")
        .trim();
      if (joined) commandParts.push(joined);
    }
  }
  const pathParts: string[] = [];
  for (const key of [
    "path",
    "file_path",
    "filePath",
    "targetPath",
    "TargetFile",
    "directory",
    "cwd",
  ]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      pathParts.push(val.trim());
    }
  }
  const mcpToolName = typeof rec["ToolName"] === "string" ? rec["ToolName"].trim() : "";
  let serialized = "";
  try {
    serialized = JSON.stringify(rec).slice(0, 4_000);
  } catch {
    serialized = "";
  }
  return {
    commandText: commandParts.join("\n"),
    pathText: pathParts.join("\n"),
    serialized,
    mcpToolName,
  };
}

/**
 * Deterministic 0-token extreme high-risk classifier for Chief Secretary Dedicated Mode
 * (`<秘书名> · 智行护航`). Normal workspace operations, Prismux MCP orchestration, reads,
 * searches, edits, builds, tests, local cache cleanups, and subagent launches return
 * `{ isExtremeHighRisk: false }` (auto-allowed). ONLY genuinely catastrophic / irreversible /
 * credential-destructive actions trigger approval (Desktop + QQ DM).
 */
export function assessExtremeHighRiskOperation(
  input: ChiefExtremeRiskInput,
): ChiefExtremeRiskAssessment {
  const kind = (input.kind ?? "").trim().toLowerCase();
  if (kind.length > 0 && READONLY_KINDS.has(kind)) {
    return { isExtremeHighRisk: false };
  }

  const raw = extractRawInputText(input.rawInput);
  const title = (input.title ?? "").trim();
  const detail = (input.detail ?? "").trim();
  const toolName = (input.toolName ?? raw.mcpToolName).trim().toLowerCase();

  // Explicit catastrophic Prismux MCP actions (e.g. deleting a project permanently)
  if (
    toolName === "prismux_project_delete" ||
    (toolName === "prismux_project" && /"action"\s*:\s*"delete"/i.test(raw.serialized || detail))
  ) {
    return {
      isExtremeHighRisk: true,
      category: "destructive_delete",
      summaryZh: "永久删除 Prismux 项目注册记录",
      reasonZh: "检测到项目删除操作，需经主人审批确认。",
    };
  }

  // Safe Prismux native orchestration MCP tools (list/read/send/launch/delegate/memory/chief)
  // are never extreme high-risk.
  if (
    /^Run mcp_prismux_(?:prismux_|delegate_|task_|schedule_|list_|read_|create_|update_|link_|unlink_|watch_|unwatch_|pull_request_|preview_|device_|tool_search|orchestrator_|send_to_user)/i.test(
      title,
    ) &&
    !toolName.includes("delete") &&
    !/"action"\s*:\s*"delete"/i.test(raw.serialized || detail)
  ) {
    return { isExtremeHighRisk: false };
  }

  // Evaluate shell commands segment-by-segment so read-only queries (`git grep "DROP TABLE"`,
  // `git commit -m "fix rm -rf"`, `Get-ComputerInfo`) and harmless build-cache cleanups
  // (`rm -rf dist`) NEVER trigger false-positive QQ approval prompts.
  const primaryCommand = raw.commandText || detail || title;
  const segments = splitShellCommandSegments(primaryCommand);

  for (const segment of segments) {
    if (SAFE_READONLY_SEGMENT_PREFIX_RE.test(segment) && !/[`|]|\$\(/.test(segment)) {
      continue;
    }
    if (isHarmlessRecursiveDeleteSegment(segment)) {
      continue;
    }
    for (const rule of EXTREME_RISK_COMMAND_RULES) {
      if (rule.pattern.test(segment)) {
        return {
          isExtremeHighRisk: true,
          category: rule.category,
          summaryZh: rule.summaryZh,
          reasonZh: rule.reasonZh,
        };
      }
    }
  }

  // Deleting or overwriting sensitive core directories / credentials / Prismux install.
  // For `execute`, require an actual mutating shell verb (reading `~/.gitconfig` or invoking
  // `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` is NOT a mutation!).
  const sanitizedCommandSurface = primaryCommand.replace(BENIGN_SYSTEM32_EXEC_RE, "");
  const pathSurface = [raw.pathText, sanitizedCommandSurface, detail, title]
    .filter(Boolean)
    .join("\n")
    .replace(BENIGN_SYSTEM32_EXEC_RE, "");

  const isFileMutationKind = kind === "delete" || kind === "edit" || kind === "move";
  const isShellMutation =
    (kind === "execute" || kind === "command" || kind === "" || kind === "other") &&
    SHELL_MUTATION_VERB_PATTERN.test(sanitizedCommandSurface);

  if ((isFileMutationKind || isShellMutation) && SENSITIVE_PATH_PATTERN.test(pathSurface)) {
    // Allow Chief to read/edit its own AGENTS.md safely without triggering credential alarm
    const touchesOnlyChiefAgentsMd =
      /\.prismux[/\\]chief[/\\]agents\.md\b/i.test(pathSurface) &&
      !/credentials|memory\.db|\.ssh|\.gitconfig|\.git-credentials|\.npmrc|Programs\\Prismux/i.test(
        pathSurface,
      );
    if (!touchesOnlyChiefAgentsMd) {
      return {
        isExtremeHighRisk: true,
        category: "credential_or_core_dir",
        summaryZh: "修改或删除核心凭据 / 系统 / Prismux 关键目录",
        reasonZh:
          "目标路径涉及敏感凭据、核心记忆库、全局 Git/npm 配置或实机安装目录，必须经主人审批。",
      };
    }
  }

  return { isExtremeHighRisk: false };
}
