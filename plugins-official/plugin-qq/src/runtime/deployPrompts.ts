import { homedir } from "node:os";
import { join } from "node:path";
import {
  normalizeProbedGpus,
  type HardwareVramTier,
  type QqHardwareRecommendationReport
} from "./hardwareProbe.js";
import type { QqRuntimeMode } from "./types.js";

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

export interface QqDeployRuntimeContext {
  activeMode?: QqRuntimeMode;
  wslDistro?: string;
  oneBotWsUrl?: string;
  implementation?: string;
  neronetLinuxDir?: string;
  neronetWindowsDir?: string;
  winIsolatedDataDir?: string;
}

export interface BuildDeployPromptOptions {
  scenario: DeployPromptScenario;
  pluginDataDir?: string;
  hardware?: QqHardwareRecommendationReport | null;
  preferredTtsModelId?: string;
  preferredOneBotBackend?: "napcat" | "snowluma" | "lagrange";
  secretaryName?: string;
  runtimeContext?: QqDeployRuntimeContext | null;
}

function getTierTtsSnippet(tier: HardwareVramTier, preferredId?: string): {
  summary: string;
  port: number;
  licenseNote: string;
} {
  if (preferredId === "kokoro-82m-zh" || preferredId === "edge-tts" || tier === "0gb_cpu") {
    return {
      summary:
        "Kokoro-82M-v1.1-zh（github.com/hexgrad/kokoro，Apache-2.0）/ Piper（或轻量 Edge-TTS 本地 HTTP 封装），零显存 CPU 极速档",
      port: 5050,
      licenseNote: "Kokoro-82M 与 Piper 均为宽松开源协议（Apache-2.0 / MIT），纯 CPU 即可运行。"
    };
  }
  if (
    preferredId === "cosyvoice3-qwen3-0.6b" ||
    preferredId === "fish-speech-s1-mini" ||
    tier === "4_6gb"
  ) {
    return {
      summary:
        "Fun-CosyVoice3-0.5B（github.com/FunAudioLLM/CosyVoice，Apache-2.0）/ Qwen3-TTS-0.6B（github.com/QwenLM/Qwen3-TTS，Apache-2.0）/ Breeze-TTS-2.cpp 量化版（huggingface.co/HoppouAI/Breeze-TTS-2.cpp），4–6 GB 入门克隆档",
      port: 8080,
      licenseNote:
        "Fun-CosyVoice3-0.5B 与 Qwen3-TTS-0.6B 为 Apache-2.0；Breeze TTS 2 权重遵循非商业研究许可。"
    };
  }
  if (
    preferredId === "breeze-tts-2-fish-s2-pro" ||
    preferredId === "indextts2-fish15" ||
    tier === "16gb_plus"
  ) {
    return {
      summary:
        "Breeze TTS 2 --fast-all（github.com/breezeblue-ai/breeze-tts，~14.4 GiB，实时流式+导演控制）/ Fish Audio S2-Pro (2.5)（github.com/fishaudio/fish-speech · huggingface.co/fishaudio/s2-pro，4.4B 双自回归 80+ 语种）/ Qwen3-TTS-1.7B（Apache-2.0）/ IndexTTS-2，16 GB+ 显存旗舰档",
      port: 9880,
      licenseNote:
        "Breeze TTS 2 与 Fish Audio S2-Pro 权重为研究/非商业许可（个人自用免费）；若需全商用协议请优先选用 Apache-2.0 的 Qwen3-TTS-1.7B。"
    };
  }
  return {
    summary:
      "Breeze TTS 2 标准模式（github.com/breezeblue-ai/breeze-tts，~7.7 GiB，中英双语+音色设计/导演控制）/ Qwen3-TTS-1.7B（github.com/QwenLM/Qwen3-TTS，Apache-2.0，~100ms 首包）/ Fun-CosyVoice3-0.5B / VoxCPM2（OpenBMB/VoxCPM，Apache-2.0），8–12 GB 显存甜点档",
    port: 9880,
    licenseNote:
      "Qwen3-TTS-1.7B、Fun-CosyVoice3 与 VoxCPM2 为 Apache-2.0；Breeze TTS 2 权重为研究/非商业许可。"
  };
}

function describeRuntimeIsolation(
  baseDataDir: string,
  ctx?: QqDeployRuntimeContext | null
): {
  modeLabel: string;
  isWsl: boolean;
  wslDistro: string;
  wsUrl: string;
  neronetLocation: string;
  dataLocation: string;
} {
  const activeMode = ctx?.activeMode ?? "win-local";
  const wslDistro = ctx?.wslDistro?.trim() || "Ubuntu（请在 Prismux QQBOT 查看当前 WSL2 发行版名）";
  const wsUrl = ctx?.oneBotWsUrl?.trim() || "ws://127.0.0.1:3021";
  const neronetLinuxDir = ctx?.neronetLinuxDir?.trim() || "~/.prismux-qq-wsl/neronet";
  const neronetWinDir =
    ctx?.neronetWindowsDir?.trim() || join(baseDataDir, "runtime-data", "runtimes", "neronet", "win-x64");
  const winIsoDataDir =
    ctx?.winIsolatedDataDir?.trim() ||
    join(baseDataDir, "runtime-data", "instances", "win-isolated", "neronet-data");

  if (activeMode === "wsl-linux") {
    return {
      modeLabel: `WSL2 Linux 隔离运行（发行版：${wslDistro}）`,
      isWsl: true,
      wslDistro,
      wsUrl,
      neronetLocation: `WSL2 内 ${neronetLinuxDir}（宿主机可通过 wsl -d ${wslDistro} -- bash -lc "ls -la ${neronetLinuxDir}" 访问）`,
      dataLocation: `WSL2 内 ${neronetLinuxDir}/data（QQbot 隔离运行态）；Prismux 插件配置/表情包/扩展在宿主机 ${baseDataDir}`
    };
  }
  if (activeMode === "win-isolated") {
    return {
      modeLabel: "Windows 便携隔离模式（独立运行数据目录，不污染日常 QQ）",
      isWsl: false,
      wslDistro,
      wsUrl,
      neronetLocation: neronetWinDir,
      dataLocation: `${winIsoDataDir}（隔离实例数据）；Prismux 插件扩展目录：${baseDataDir}`
    };
  }
  return {
    modeLabel: "Windows 本机托管模式",
    isWsl: false,
    wslDistro,
    wsUrl,
    neronetLocation: neronetWinDir,
    dataLocation: `${join(neronetWinDir, "data")}；Prismux 插件扩展目录：${baseDataDir}`
  };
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
  const cleanGpus = hw && hw.gpus.length > 0 ? normalizeProbedGpus(hw.gpus) : [];
  const gpuDesc =
    cleanGpus.length > 0
      ? cleanGpus
          .map((g) =>
            g.vramMb > 0 ? `${g.name} (${(g.vramMb / 1024).toFixed(1)} GB)` : `${g.name} (共享显存)`
          )
          .join(" / ")
      : "未检测到独立显卡（按 CPU 模式处理）";
  const iso = describeRuntimeIsolation(baseDataDir, options.runtimeContext);

  if (options.scenario === "tts_deploy") {
    const targetDir = join(baseDataDir, "extensions", "tts");
    const rec = getTierTtsSnippet(tier, options.preferredTtsModelId);
    const prompt = [
      `请帮我为 Prismux QQBOT 部署一套【完全可选的本地语音（TTS）扩展服务】，请严格遵守以下要求：`,
      ``,
      `1. 本机实测硬件与当前运行拓扑：`,
      `   - 操作系统：${hw?.platform ?? process.platform}`,
      `   - GPU 与显存：${gpuDesc}（推荐档位：${hw?.tierLabel ?? tier}）`,
      `   - ffmpeg 状态：${hw?.ffmpegAvailable ? "已安装" : "未检测到，请先帮我安装或提示安装"}`,
      `   - 当前 QQBOT 隔离模式：${iso.modeLabel}（OneBot WS：${iso.wsUrl}）`,
      `   - 部署位置说明：${
        iso.isWsl
          ? `虽然 QQBOT / NeroNet 隔离运行在 WSL2（${iso.wslDistro}）内，但 Prismux Daemon 运行在宿主机，TTS 服务请直接部署在宿主机 ${targetDir} 并绑定 127.0.0.1:${rec.port}（直通本机 CUDA/GPU，音频由 Prismux 宿主机调用后通过 OneBot WS 发送，无需在 WSL2 内部重复装 GPU 环境）。`
          : `TTS 服务直接部署在宿主机隔离扩展目录 ${targetDir}，绑定 127.0.0.1:${rec.port}，与 QQBOT 运行目录物理分离。`
      }`,
      `   - 推荐部署模型（2026 开源 SOTA）：${rec.summary}，监听 127.0.0.1:${rec.port}`,
      `   - 协议提示：${rec.licenseNote}`,
      `2. 固定落盘目录（请勿污染 Prismux 源码仓与 QQBOT 运行时目录）：`,
      `   - 安装根目录：${targetDir}`,
      `   - 模型权重目录：${join(targetDir, "models")}`,
      `   - 参考音频目录：${join(targetDir, "voices")}（如需克隆「${secretaryName}」音色，请预留 5–15 秒干净干声及参考文本存放说明）`,
      `3. 安全与合规要求：`,
      `   - 服务仅绑定 127.0.0.1（严禁监听 0.0.0.0 暴露到局域网/公网）；`,
      `   - 提供一键启动脚本 start-tts.ps1（或 .sh）及健康检查接口；`,
      `   - 仅当安装与本机冒烟测试通过后，告诉我需要填入 Prismux QQBOT「可选语音扩展」的本地 URL（http://127.0.0.1:${rec.port}）。`
    ].join("\n");

    return {
      scenario: "tts_deploy",
      title: "一键部署本机可选 TTS 语音服务（2026 SOTA · 已按显存与隔离拓扑定制）",
      targetDir,
      prompt,
      safetyNotes: [
        "纯可选增强：未安装 TTS 时 QQBOT 所有文字/表情包/反应功能 100% 正常。",
        "服务仅监听 127.0.0.1，严禁暴露公网；即便 QQBOT 在 WSL2 隔离运行，TTS 仍直连宿主机 GPU。"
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
      `1. 当前 QQBOT 运行隔离拓扑与落盘位置（独立隔离，严禁覆盖内置 NeroNet）：`,
      `   - 当前内置实例模式：${iso.modeLabel}`,
      `   - 内置 NeroNet 位置：${iso.neronetLocation}（当前已占用 ${iso.wsUrl}，切勿直接覆盖或抢占同一端口）`,
      `   - 外部后端目标目录：${targetDir}${
        iso.isWsl
          ? `（若选择在 WSL2「${iso.wslDistro}」内运行 ${backendName}，请放在 ~/.prismux-qq-wsl/external/${backend} 并通过 127.0.0.1 转发至宿主机）`
          : ""
      }`,
      `2. OneBot v11 协议配置要求：`,
      `   - 启用 Forward WebSocket 服务端：ws://127.0.0.1:3001（若与现有 ${iso.wsUrl} 冲突请改用 3003）；`,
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
      `1. 当前 QQBOT 隔离安装位置与审查目录（请勿触碰 Prismux 源码仓）：`,
      `   - 当前运行模式：${iso.modeLabel}`,
      `   - 实际 NeroNet 安装目录：${iso.neronetLocation}`,
      `   - 实际运行数据目录：${iso.dataLocation}`,
      `   - 社区插件源码审计暂存目录（宿主机）：${targetDir}`,
      `2. 强制安全审计清单（发现任意一项立即拦截并报告）：`,
      `   - 严禁读取 QQ Cookie / CSRF / web-credentials / 客户端密码数据库；`,
      `   - 严禁引入绕过 Prismux 群沙箱的任务派发命令（QQ 群绝对禁止执行代码、读写工作区或派发 Agent）；`,
      `   - 严禁包含混淆/加密载荷或向未知第三方域名回传聊天记录；`,
      `   - 如为社区人设卡，请将其中的规则提炼为干净的中文口吻指南，写入宿主机 ~/.prismux/chief/AGENTS.md 的「口吻与习惯」段落，不触碰 Prismux 的安全防注入指令。`,
      `3. 如需在 NeroNet 安装外部 .mjs 脚本，请先在 ${targetDir} 逐行审查源码并列出它调用的所有 OneBot Action，确认无越权后再部署到上述实际 NeroNet 目录${
        iso.isWsl ? `（注意本机位于 WSL2「${iso.wslDistro}」内，需通过 wsl -d ${iso.wslDistro} 同步并保持 Linux 权限）` : ""
      }。`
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
    `1. 表情包库位置（始终位于宿主机 Prismux 插件数据目录，即便当前 QQBOT 运行于 ${iso.modeLabel} 亦无需进入 WSL2/隔离沙箱查找）：`,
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
