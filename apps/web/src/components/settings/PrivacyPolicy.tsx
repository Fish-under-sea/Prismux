import { Link } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  HardDriveIcon,
  LockIcon,
  NetworkIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { T } from "gt-react";

import { PRISMUX_REPOSITORY_URL } from "../../legalLinks";
import { Button } from "../ui/button";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

interface PrivacyCommitmentCard {
  readonly icon: typeof ShieldCheckIcon;
  readonly title: string;
  readonly summary: string;
  readonly points: readonly string[];
}

const PRIVACY_SECTIONS: readonly PrivacyCommitmentCard[] = [
  {
    icon: ShieldCheckIcon,
    title: "纯本地优先与零遥测承诺",
    summary: "Prismux 默认不收集、不上报、不追踪任何个人数据或使用行为。",
    points: [
      "冷启动零静默外联：程序启动时不会向任何统计、埋点、错误收集或云端账号服务器发起请求。",
      "零遥测与零指纹：不采集你的对话内容、代码仓库、文件路径、模型用量、机器指纹或使用习惯。",
      "无云端账号绑定：全部工作区配置、外观主题、壁纸与多智能体会话均完全保存在你的本机设备上。",
    ],
  },
  {
    icon: HardDriveIcon,
    title: "本地数据存储与物理隔离边界",
    summary: "所有持久化状态均以开放格式存放在你的用户目录下，完全由你掌控。",
    points: [
      "混合记忆与状态库：单文件 SQLite 混合记忆库（~/.prismux/data/memory.db）与会话数据库仅保存在本地，零外部数据库依赖。",
      "三域物理防泄密：主秘书私密记忆（private/chief）、工作区记忆（workspace/*）与非主人群聊沙箱记忆（social/qq-group-*）在传输层与 SQL 查询层严格物理隔离。",
      "零凭据窃读：Provider 鉴权探针仅检测官方 CLI 与受控环境状态，绝不读取 OAuth 令牌正文、浏览器 Cookie 或系统密钥链。",
      "插件与视觉层隔离：官方独立插件按需安装并隔离运行；壁纸、液态玻璃与外观主题层对大模型保持 0 Token 开销，绝不向模型注入额外上下文。",
    ],
  },
  {
    icon: NetworkIcon,
    title: "仅在你显式触发时发生的网络通信",
    summary: "Prismux 仅在你主动使用对应功能时连接你指定的目标端点。",
    points: [
      "AI 模型与智能体提供方：当你发送消息或委派任务时，请求直接经由你本地配置的官方 CLI（如 Claude Code、Codex、DSH、Antigravity、Gemini CLI、OpenCode、Pi）或自定义 API 端点发送，其数据处理受对应服务商隐私条款约束。",
      "端到端加密同步（可选）：仅在你手动启用并设置主口令后启用；数据在本机通过 Argon2id + AEAD 加密密封后再同步至你自选的 WebDAV / S3 / Git 仓库，远端仅存储密文。",
      "按需下载与更新（可选）：仅当你点击检查更新、安装独立插件（如 QQBot / NeroNet 运行时）或下载离线翻译模型（Mozilla Bergamot）时才会访问 GitHub / Gitee 或对应上游发布源，并强制执行 SHA-256 校验。",
      "纯本地回环与 SSH 跨机连接（可选）：本机后端严格绑定 127.0.0.1 回环地址，无扫码远控、局域网暴露或第三方中继云服务；如需连接其他电脑，仅通过你本机配置的 SSH 隧道直连。",
    ],
  },
  {
    icon: LockIcon,
    title: "数据自主权与彻底清理",
    summary: "你随时拥有对全部本地数据的完全查看、导出与删除权限。",
    points: [
      "记忆与会话管理：可在「记忆」「已归档」与「存储与清理」中随时检索、编辑或清理对话记录、缓存与临时文件。",
      "卸载即净：卸载独立插件会自动释放其隔离目录与运行态；删除本地 ~/.prismux 数据目录即可彻底抹除全部本地数据。",
      "代码开源可审计：Prismux 第一方核心代码基于 MIT 许可证开源，全部网络行为与数据存储路径均可在仓库中独立审查。",
    ],
  },
];

export function PrivacyPolicyPanel() {
  return (
    <SettingsPageContainer>
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <Button
          render={<Link to="/settings/about" />}
          size="xs"
          variant="outline"
          className="gap-1.5"
        >
          <ArrowLeftIcon className="size-3.5" />
          <T>返回「关于」</T>
        </Button>
        <Button
          render={<a href={PRISMUX_REPOSITORY_URL} target="_blank" rel="noreferrer noopener" />}
          size="xs"
          variant="ghost-muted"
          className="gap-1.5"
        >
          <ExternalLinkIcon className="size-3.5" />
          <T>在 GitHub 审查源码</T>
        </Button>
      </div>

      <SettingsSection
        title="Prismux 本地优先隐私政策"
        description="纯本地零遥测 · 零云端账号绑定 · 数据完全归你所有"
      >
        <div className="divide-y divide-border/50">
          {PRIVACY_SECTIONS.map((section) => {
            const Icon = section.icon;
            return (
              <div key={section.title} className="space-y-2.5 px-4 py-4">
                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-foreground">
                    <Icon className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <h3 className="text-sm font-semibold text-foreground">{section.title}</h3>
                    <p className="text-xs text-muted-foreground">{section.summary}</p>
                  </div>
                </div>
                <ul className="space-y-1.5 pl-9 text-xs/5 text-foreground/85">
                  {section.points.map((point) => (
                    <li key={point} className="list-disc marker:text-muted-foreground/70">
                      {point}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
