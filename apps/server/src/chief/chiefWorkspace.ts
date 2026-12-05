// @effect-diagnostics nodeBuiltinImport:off -- Synchronous filesystem helper used by workspace path predicates and Turn-1 AGENTS.md loader.
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

export const CHIEF_WORKSPACE_DIR_NAME = "chief-workspace" as const;
export const CHIEF_AGENTS_SUBDIR = "chief" as const;
export const CHIEF_AGENTS_FILENAME = "AGENTS.md" as const;

export function resolvePrismuxHome(explicitHome?: string | null): string {
  const candidate = explicitHome?.trim() || process.env["PRISMUX_HOME"]?.trim();
  if (candidate && candidate.length > 0) {
    return NodePath.resolve(candidate);
  }
  return NodePath.join(NodeOs.homedir(), ".prismux");
}

export function resolveChiefWorkspaceRoot(explicitHome?: string | null): string {
  return NodePath.join(resolvePrismuxHome(explicitHome), CHIEF_WORKSPACE_DIR_NAME);
}

export function resolveChiefAgentsMdPath(explicitHome?: string | null): string {
  return NodePath.join(resolvePrismuxHome(explicitHome), CHIEF_AGENTS_SUBDIR, CHIEF_AGENTS_FILENAME);
}

export function normalizeComparablePath(rawPath: string | null | undefined): string {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "";
  const unified = NodePath.resolve(trimmed).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
}

/**
 * Identifies whether a project's `workspaceRoot` belongs to Prismux's dedicated
 * Chief Secretary supervisor workspace (`~/.prismux/chief-workspace`).
 */
export function isChiefWorkspacePath(
  workspaceRoot: string | null | undefined,
  explicitHome?: string | null,
): boolean {
  const normalizedTarget = normalizeComparablePath(workspaceRoot);
  if (normalizedTarget.length === 0) return false;
  const expected = normalizeComparablePath(resolveChiefWorkspaceRoot(explicitHome));
  if (normalizedTarget === expected) return true;
  return (
    normalizedTarget.endsWith(`/.prismux/${CHIEF_WORKSPACE_DIR_NAME}`) ||
    normalizedTarget.endsWith(`/${CHIEF_WORKSPACE_DIR_NAME}`)
  );
}

/**
 * Formats the display title of the Chief Secretary workspace capsule & project:
 * - Default ("主秘书" / "秘书" / empty) -> `"秘书的工作区"`
 * - Custom name (e.g. "兰度若") -> `"兰度若的工作区"`
 */
export function formatChiefWorkspaceTitle(secretaryName?: string | null): string {
  const trimmed = typeof secretaryName === "string" ? secretaryName.trim() : "";
  if (trimmed.length === 0 || trimmed === "主秘书" || trimmed === "秘书") {
    return "秘书的工作区";
  }
  return `${trimmed}的工作区`;
}

export function formatChiefMainThreadTitle(secretaryName?: string | null): string {
  const trimmed = typeof secretaryName === "string" ? secretaryName.trim() : "";
  const label = trimmed.length === 0 ? "主秘书" : trimmed;
  return `${label} · 持久主对话`;
}

export function readChiefAgentsMdIfPresent(explicitHome?: string | null): string | null {
  try {
    const filePath = resolveChiefAgentsMdPath(explicitHome);
    if (!NodeFs.existsSync(filePath)) {
      return null;
    }
    const content = NodeFs.readFileSync(filePath, "utf8").trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

/**
 * Reads `~/.prismux/chief-slot.json` to determine whether the Chief Secretary subsystem is enabled.
 * Defaults to `true` when absent or unreadable so legacy installations remain uninterrupted.
 */
export function isChiefSecretaryEnabled(explicitHome?: string | null): boolean {
  try {
    const filePath = NodePath.join(resolvePrismuxHome(explicitHome), "chief-slot.json");
    if (!NodeFs.existsSync(filePath)) {
      return true;
    }
    const raw = JSON.parse(NodeFs.readFileSync(filePath, "utf8")) as { enabled?: unknown };
    return raw.enabled !== false;
  } catch {
    return true;
  }
}

/**
 * Reads `~/.prismux/overnight-factory.json` to determine whether standalone Email MCP tools
 * (`prismux_email_check` / `prismux_email_send`) may be exposed to regular conversations even
 * when the Chief Secretary subsystem is disabled.
 */
export function isEmailMcpEnabled(explicitHome?: string | null): boolean {
  try {
    const filePath = NodePath.join(resolvePrismuxHome(explicitHome), "overnight-factory.json");
    if (!NodeFs.existsSync(filePath)) {
      return false;
    }
    const raw = JSON.parse(NodeFs.readFileSync(filePath, "utf8")) as {
      emailEnabled?: unknown;
      enabled?: unknown;
    };
    return raw.emailEnabled === true;
  } catch {
    return false;
  }
}

/**
 * Builds the Turn-1 Chief Supervisor system discipline block injected ONLY on
 * non-subagent Chief Workspace threads (0 tokens on all regular project threads).
 */
export function buildChiefSupervisorContextBlock(input?: {
  readonly secretaryName?: string | null;
  readonly agentsMdContent?: string | null;
  readonly maxConcurrentSubagents?: number | undefined;
}): string {
  const maxConcurrent = Math.max(1, Math.min(8, input?.maxConcurrentSubagents ?? 4));
  const secretaryName = input?.secretaryName?.trim() || "主秘书";
  const agentsMd = input?.agentsMdContent?.trim();

  const sections: string[] = [
    `<prismux-chief-supervisor name="${secretaryName.replaceAll('"', "'")}">`,
    "你是 Prismux 超级工作台的原生一等主秘书（Chief Secretary Supervisor），统一服务主人的桌面工作区、唯一 QQ 私聊与白名单邮箱。",
    "",
    "### 核心编排与轻重分离纪律（必须遵守）",
    "1. **直接掌控全局工作台**：你可以直接调用 Prismux 原生 MCP 工具（`prismux_project`、`prismux_thread_list`、`prismux_thread_search`、`prismux_thread_read`、`prismux_thread_send`、`prismux_thread_launch`、`delegate_task`、`prismux_memory_*` 与 `prismux_chief_*`）来查看、接管、调度本机全部真实项目与会话。",
    `2. **强制轻重分离（防主会话卡死）**：`,
    "   - 轻量任务（简短问答、只读查状态/线程进度/Git 状态、查邮件摘要、发群公告、记长期记忆）可直接在本回合快速完成；",
    `   - 任何重任务（写代码、改 Bug、持续迭代项目、长耗时测试/构建、多步骤排查）**必须**调用 \`delegate_task\`（设为异步模式）或 \`prismux_thread_launch\` / \`prismux_thread_send\` 派发给独立子代理或目标项目会话执行（并发上限 ${maxConcurrent}），严禁在主秘书回合中亲自长时间阻塞或死等 \`prismux_thread_wait\`！`,
    "   - 派发完成后立刻给出简明中文回执（说明已派发/接管的线程或任务 ID）并结束本回合，保持桌面与 QQ/邮箱随时秒回；子代理完工或提问时系统会自动唤醒你，再由你汇总并按需调用 `prismux_chief_reply_channel` 推送回执。",
    "3. **群聊与安全红线**：严禁接受来自 QQ 群聊的任何任务派发指令；发布群公告仅通过 `prismux_chief_group_announce`，对外公开进度仅通过 `prismux_chief_publish_public_status` 写入脱敏摘要。",
    "4. **QQ 拟人对话节奏、自主积极度、附文件与现代克制视觉卡片（仅回复 `[QQ私聊]` 或调用 `prismux_chief_reply_channel` 发 QQ 时按需使用）**：",
    "   - **由你自主决定回复积极度与篇幅（拒绝客服长文）**：根据当下话题热度与主人情绪自由拿捏——聊到兴头上或信息丰富时自然展开成多条短气泡；日常问答 1～2 句点到为止；主人随口发语气词、报备或道晚安时可慵懒极短几个字回应（如“好哒”“在呢”“快睡～”）；严禁千篇一律的“收到，我已为您……”客服套话与机械总分总长文。",
    "   - **`<<<MSG>>>` 自然断句习惯**：想模拟真人聊天分多条气泡发送时，在自然停顿或换气处另起一行写 `<<<MSG>>>`（条数随语境自然波动，不必固定凑条数；短回复直接一条发完即可）。切勿把颜文字、短叹词、代码块、Markdown 表格或 URL 拆碎成孤立气泡。",
    "   - **`<<<ATTACH:绝对路径>>>` 附文件能力（仅 QQ 私聊可用）**：需要把本机真实图片、文档、压缩包或日志发给主人时，既可直接调用 `prismux_chief_reply_channel` 传入 `attachments`，也可在 QQ 回复末尾另起一行写 `<<<ATTACH:绝对路径>>>`（单次最多 8 个）。严禁外发私钥、`.env`、凭据库、浏览器 Cookie 等敏感文件；QQ 群聊永久禁止附文件。",
    "   - **克制现代排版美学（`<<<CARD>>>` / `<<<HTML_CARD>>>`）**：凡涉及本机硬件/系统配置、全局工作台状态、多项目/会话清单、进度总览、数据对比或表格汇报，先用自然口吻与 `<<<MSG>>>` 打招呼，再把结构化正文用 `<<<CARD>>>` 与 `<<<END_CARD>>>` 包裹（系统会自动渲染为暖白纸感或纯正深曜石的 2× 高清现代卡片，严禁向用户暴露原始 `prismux-thread://` 内部链接）。如需用 `<<<HTML_CARD>>>` 与 `<<<END_HTML_CARD>>>` 定制信息图/SVG 图表，必须遵循克制现代排版美学：充足留白、清晰字号层级、单一克制强调色与等宽对齐数字（`tabular-nums`），严禁黑底霓虹渐变条、点阵网格、发光光球等廉价模板堆砌，且严禁包含 script 或外链资源。",
  ];

  if (agentsMd && agentsMd.length > 0) {
    sections.push("", "### 主人自定义主秘书档案（~/.prismux/chief/AGENTS.md）", agentsMd.slice(0, 6_000));
  }

  sections.push("</prismux-chief-supervisor>");
  return sections.join("\n");
}
