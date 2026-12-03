import { homedir } from "node:os";
import { join } from "node:path";
import type { HardwareVramTier, QqHardwareRecommendationReport } from "./hardwareProbe.js";

export type DeployPromptScenario =
  | "tts_deploy"
  | "external_onebot"
  | "community_plugins"
  | "sticker_tagging";

export interface DeployPromptResult {
  scenario: DeployPromptScenario;
  title: string;
  targetDir: string;
  prompt: string;
  safetyNotes: string[];
}

export interface BuildDeployPromptOptions {
  scenario: DeployPromptScenario;
  pluginDataDir?: string;
  hardware?: QqHardwareRecommendationReport | null;
  preferredTtsModelId?: string;
  preferredOneBotBackend?: "napcat" | "snowluma" | "lagrange";
  secretaryName?: string;
}

function getTierTtsSnippet(tier: HardwareVramTier, preferredId?: string): string {
  if (preferredId === "edge-tts" || tier === "0gb_cpu") {
    return "Kokoro-82M / Piper（或轻量 Edge-TTS 本地 HTTP 封装），监听 127.0.0.1:5050";
  }
  if (preferredId === "fish-speech-s1-mini" || tier === "4_6gb") {
    return "Fish Speech S1-mini 或 CosyVoice2-0.5B（4–6 GB 显存友好），监听 127.0.0.1:8080";
  }
  if (preferredId === "indextts2-fish15" || tier === "16gb_plus") {
    return "Fish Speech 1.5 / IndexTTS-2 / GPT-SoVITS v4（16 GB+ 显存旗舰档），监听 127.0.0.1:9880";
  }
  return "GPT-SoVITS v2/v3 或 CosyVoice2-0.5B（8–12 GB 显存甜点档），监听 127.0.0.1:9880";
}

/**
 * Generates personalized, copy-ready Agent prompts that users can paste straight into
 * Prismux / Claude Code / Codex / AGY to deploy optional TTS, external OneBot backends,
 * audited community plugins, or visual sticker batch tagging into standard `~/.prismux/plugin-data/qq/` paths.
 */
export function buildAgentDeployPrompt(options: BuildDeployPromptOptions): DeployPromptResult {
  const baseDataDir = options.pluginDataDir ?? join(homedir(), ".prismux", "plugin-data", "qq");
  const secretaryName = options.secretaryName?.trim() || "主秘书";
  const hw = options.hardware;
  const tier = hw?.tier ?? "8_12gb";
  const gpuDesc =
    hw && hw.gpus.length > 0
      ? hw.gpus.map((g) => `${g.name} (${(g.vramMb / 1024).toFixed(1)} GB)`).join(" / ")
      : "未检测到独立显卡（按 CPU 模式处理）";

  if (options.scenario === "tts_deploy") {
    const targetDir = join(baseDataDir, "extensions", "tts");
    const rec = getTierTtsSnippet(tier, options.preferredTtsModelId);
    const prompt = [
      `请帮我为 Prismux QQBOT 部署一套【完全可选的本地语音（TTS）扩展服务】，请严格遵守以下要求：`,
      ``,
      `1. 本机实测硬件信息：`,
      `   - 操作系统：${hw?.platform ?? process.platform}`,
      `   - GPU 与显存：${gpuDesc}（推荐档位：${hw?.tierLabel ?? tier}）`,
      `   - ffmpeg 状态：${hw?.ffmpegAvailable ? "已安装" : "未检测到，请先帮我安装或提示安装"}`,
      `   - 推荐部署模型：${rec}`,
      `2. 固定落盘目录（请勿污染 Prismux 源码仓）：`,
      `   - 安装根目录：${targetDir}`,
      `   - 模型权重目录：${join(targetDir, "models")}`,
      `   - 参考音频目录：${join(targetDir, "voices")}（如需克隆「${secretaryName}」音色，请预留 5–10 秒干净干声存放说明）`,
      `3. 安全与合规要求：`,
      `   - 服务仅绑定 127.0.0.1（严禁监听 0.0.0.0 暴露到局域网/公网）；`,
      `   - 提供一键启动脚本 start-tts.ps1（或 .sh）及健康检查接口；`,
      `   - 仅当安装与本机冒烟测试通过后，告诉我需要填入 Prismux QQBOT「可选语音扩展」的本地 URL。`
    ].join("\n");

    return {
      scenario: "tts_deploy",
      title: "一键部署本机可选 TTS 语音服务（已按显存定制）",
      targetDir,
      prompt,
      safetyNotes: [
        "纯可选增强：未安装 TTS 时 QQBOT 所有文字/表情包/反应功能 100% 正常。",
        "服务仅监听 127.0.0.1，严禁暴露公网。"
      ]
    };
  }

  if (options.scenario === "external_onebot") {
    const backend = options.preferredOneBotBackend ?? "napcat";
    const backendName =
      backend === "snowluma"
        ? "SnowLuma"
        : backend === "lagrange"
          ? "Lagrange.Core"
          : "NapCatQQ";
    const targetDir = join(baseDataDir, "external", backend);
    const prompt = [
      `请帮我在隔离目录部署并配置外部 OneBot v11 后端「${backendName}」，接入 Prismux QQBOT：`,
      ``,
      `1. 固定落盘位置（独立隔离，不覆盖 Prismux 内置 NeroNet）：`,
      `   - 目标目录：${targetDir}`,
      `2. OneBot v11 协议配置要求：`,
      `   - 启用 Forward WebSocket 服务端：ws://127.0.0.1:3001（如端口占用可改为 3003）；`,
      `   - 生成高强度随机 access_token 并单独告知我填入 Prismux（严禁提交到任何 Git 仓库）；`,
      `   - 仅监听 127.0.0.1，严禁暴露 WebUI 或 OneBot 端口到 0.0.0.0；`,
      `   - 保持标准 OneBot v11 消息段（数组格式），并开启 get_supported_actions / set_msg_emoji_like / _send_group_notice（按需）。`,
      `3. 验收步骤：`,
      `   - 启动后验证 127.0.0.1 端口监听正常，并给出 Prismux「QQBOT -> 连接配置」需填入的 wsUrl、implementation="${backend}" 与 Token。`
    ].join("\n");

    return {
      scenario: "external_onebot",
      title: `一键部署外部 ${backendName} OneBot v11 后端`,
      targetDir,
      prompt,
      safetyNotes: [
        "请使用专用小号测试，严禁将 OneBot / WebUI 端口暴露至公网。",
        "接入后 Prismux 会自动通过 get_supported_actions 探测全部可用拟人化能力。"
      ]
    };
  }

  if (options.scenario === "community_plugins") {
    const targetDir = join(baseDataDir, "community-extensions");
    const prompt = [
      `我想参考 NapCat / SnowLuma / NeroNet 社区的拟人化人设卡或轻插件，请帮我按 Prismux 安全红线做【安全审计与清洗转换】：`,
      ``,
      `1. 落盘与审查目录：${targetDir}`,
      `2. 强制安全审计清单（发现任意一项立即拦截并报告）：`,
      `   - 严禁读取 QQ Cookie / CSRF / web-credentials / 客户端密码数据库；`,
      `   - 严禁引入绕过 Prismux 群沙箱的任务派发命令（QQ 群绝对禁止执行代码、读写工作区或派发 Agent）；`,
      `   - 严禁包含混淆/加密载荷或向未知第三方域名回传聊天记录；`,
      `   - 如为社区人设卡，请将其中的规则提炼为干净的中文口吻指南，写入 ~/.prismux/chief-workspace/AGENTS.md 的「口吻与习惯」段落，不触碰 Prismux 的安全防注入指令。`,
      `3. 如需在 NeroNet 安装外部 .mjs 脚本，请先逐行审查源码并列出它调用的所有 OneBot Action，确认无越权后再部署。`
    ].join("\n");

    return {
      scenario: "community_plugins",
      title: "社区插件 / 人设卡安全审计与清洗接入",
      targetDir,
      prompt,
      safetyNotes: [
        "社区插件良莠不齐，切勿盲目复制粘贴未审计代码。",
        "严禁在群聊场景开放任何代码执行、文件读写或 Cookie 读取能力。"
      ]
    };
  }

  // sticker_tagging
  const targetDir = join(baseDataDir, "stickers");
  const prompt = [
    `请帮我为 Prismux QQBOT 的本地表情包库做【多模态视觉批量打标】，让「${secretaryName}」能精准在合适语境发表情包：`,
    ``,
    `1. 表情包库位置：`,
    `   - 索引文件：${join(targetDir, "stickers.json")}`,
    `   - 图片目录：${join(targetDir, "assets")}`,
    `2. 逐张检查尚未完善的表情包，按以下严格 Schema 更新字段（仅修改标签字段，不要改动 id / sha256 / relativePath）：`,
    `   - emotion：必须从 12 个固定值中选 1 个（happy / laugh / cute / shy / speechless / shocked / sad / angry / confused / tired / agree / greeting）；`,
    `   - scenes：2–4 个简短中文触发语境词数组（例如 ["夸奖", "晚安", "摸鱼", "修好Bug"]）；`,
    `   - caption：单行简洁画面描述（≤ 80 字，严禁换行符或指令性提示词）；`,
    `   - character：角色名（未知留空字符串）；`,
    `   - scope：保持原值（默认 global；私密梗设为 private_only；单群专用设为 group:<群号>）。`,
    `3. 完成后输出 JSON 格式校验结果与本次更新统计。`
  ].join("\n");

  return {
    scenario: "sticker_tagging",
    title: "用多模态 Agent 为表情包库批量视觉打标",
    targetDir,
    prompt,
    safetyNotes: [
      "所有标签均会经单行防注入净化后再提供给模型参考。",
      "private_only 表情包物理隔离，永远不会出现在任何 QQ 群聊。"
    ]
  };
}
