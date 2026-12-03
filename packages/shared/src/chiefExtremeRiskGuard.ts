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

const READONLY_KINDS = new Set(["read", "search", "think"]);

interface RiskPatternRule {
  readonly category: ChiefExtremeRiskCategory;
  readonly summaryZh: string;
  readonly reasonZh: string;
  readonly pattern: RegExp;
}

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
    reasonZh: "检测到高危递归强制删除命令（如 rm -rf / Remove-Item -Recurse -Force / rd /s），删除后难以恢复。",
    pattern:
      /(?:^|[\s;&|(])rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b|\bRemove-Item\b[^\n]*(?:-Recurse[^\n]*-Force|-Force[^\n]*-Recurse)|\b(?:rmdir|rd)\s+(?:\/s\b[^\n]*\/q\b|\/q\b[^\n]*\/s\b|\/s\b)|\bdel\s+[^\n]*\/f\b[^\n]*\/s\b|\bshred\s+/i,
  },
  {
    category: "irreversible_git",
    summaryZh: "不可逆 Git 覆盖 / 强推 / 清空操作",
    reasonZh: "检测到不可逆 Git 操作（force push / reset --hard / clean -fdx / 删除远程分支），可能丢失未提交或远端历史。",
    pattern:
      /\bgit\s+(?:push\b[^\n]*(?:--force\b|-f\b|--force-with-lease\b|--delete\b)|reset\s+--hard\b|clean\s+-[a-z]*f[a-z]*d|\bbranch\s+-D\b)/i,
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
    reasonZh: "检测到对外发布或不可逆云端变更命令（npm publish / gh release delete / terraform destroy / kubectl delete）。",
    pattern:
      /\b(?:npm\s+publish|pnpm\s+publish|gh\s+release\s+delete|terraform\s+destroy|kubectl\s+delete\s+(?:namespace|ns|deployment|statefulset|pvc|pv|secret)|docker\s+system\s+prune\s+-a)\b/i,
  },
];

const SENSITIVE_PATH_PATTERN =
  /(?:~[\\/]|[/\\])(?:\.prismux[/\\](?:credentials|data[/\\]memory\.db|chief)|\.ssh[/\\]|\.gitconfig\b|\.git-credentials\b|\.npmrc\b)|\\AppData\\Local\\Programs\\Prismux\b|\/etc\/(?:passwd|shadow|sudoers)\b|C:\\Windows\\System32\b/i;

const DESTRUCTIVE_VERB_PATTERN =
  /\b(?:rm|del|erase|unlink|remove|delete|rmdir|truncate|wipe|overwrite|clear|destroy|format|mv|move)\b|删除|清空|覆写|移除/i;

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
      const joined = val.filter((v): v is string => typeof v === "string").join(" ").trim();
      if (joined) commandParts.push(joined);
    }
  }
  const pathParts: string[] = [];
  for (const key of ["path", "file_path", "filePath", "targetPath", "TargetFile", "directory", "cwd"]) {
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
 * (`秘书区专用模式`). Normal workspace operations, Prismux MCP orchestration, reads, edits,
 * builds, tests, and subagent launches return `{ isExtremeHighRisk: false }` (auto-allowed).
 * ONLY genuinely catastrophic / irreversible / credential-destructive actions trigger approval.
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

  const commandSurface = [raw.commandText, detail, title].filter(Boolean).join("\n");
  for (const rule of EXTREME_RISK_COMMAND_RULES) {
    if (rule.pattern.test(commandSurface)) {
      return {
        isExtremeHighRisk: true,
        category: rule.category,
        summaryZh: rule.summaryZh,
        reasonZh: rule.reasonZh,
      };
    }
  }

  // Deleting or overwriting sensitive core directories / credentials / Prismux install
  const pathSurface = [raw.pathText, raw.commandText, detail, title].filter(Boolean).join("\n");
  const isMutation =
    kind === "delete" ||
    kind === "edit" ||
    kind === "move" ||
    kind === "execute" ||
    DESTRUCTIVE_VERB_PATTERN.test(commandSurface);
  if (isMutation && SENSITIVE_PATH_PATTERN.test(pathSurface)) {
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
        reasonZh: "目标路径涉及敏感凭据、核心记忆库、全局 Git/npm 配置或实机安装目录，必须经主人审批。",
      };
    }
  }

  return { isExtremeHighRisk: false };
}
