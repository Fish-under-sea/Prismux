/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 Chief Secretary unified multi-channel & delegation governance card */
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  BanIcon,
  BotIcon,
  CheckCircle2Icon,
  CpuIcon,
  Loader2Icon,
  MailIcon,
  MessageSquareIcon,
  RotateCwIcon,
  SaveIcon,
  ShieldCheckIcon,
  UsersIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { formatChiefWorkspaceCapsuleTitle } from "../../components/sidebar/sidebarWorkspaceGrouping";
import { type PrismuxDaemonClient } from "../daemonClient";
import { ContinuityPillGroup } from "../motion/ContinuityMotion";

interface ChiefUnifiedPolicyView {
  readonly delegation: {
    readonly preferSubagentForHeavyTasks: boolean;
    readonly maxConcurrentSubagents: number;
    readonly maxConcurrentGroupWorkers: number;
    readonly maxConcurrentPerGroup: number;
    readonly fastAckDelayMs: number;
    readonly mainThreadTimeoutMs: number;
  };
  readonly channels: {
    readonly emailIntakeMode: "unified_chief" | "factory_tag_only";
    readonly qqGroupAllowTaskDispatch: false;
    readonly desktopAndQqDmShareMainThread: true;
  };
}

const DEFAULT_POLICY_VIEW: ChiefUnifiedPolicyView = {
  delegation: {
    preferSubagentForHeavyTasks: true,
    maxConcurrentSubagents: 4,
    maxConcurrentGroupWorkers: 4,
    maxConcurrentPerGroup: 1,
    fastAckDelayMs: 6000,
    mainThreadTimeoutMs: 300_000,
  },
  channels: {
    emailIntakeMode: "unified_chief",
    qqGroupAllowTaskDispatch: false,
    desktopAndQqDmShareMainThread: true,
  },
};

export interface ChiefUnifiedChannelMatrixCardProps {
  readonly daemon: Pick<PrismuxDaemonClient, "requestJson">;
  readonly secretaryName: string;
  readonly chiefEnabled?: boolean;
  readonly daemonReady: boolean;
  readonly onError: (msg: string) => void;
  readonly onStatus: (msg: string) => void;
}

/**
 * Full-width 2x2 Bento matrix + concurrency delegation controls for the unified
 * Chief Secretary v5 architecture across Desktop, Owner QQ DM, QQ Group Sandbox, and Email.
 */
export const ChiefUnifiedChannelMatrixCard = memo(function ChiefUnifiedChannelMatrixCard({
  daemon,
  secretaryName,
  chiefEnabled = true,
  daemonReady,
  onError,
  onStatus,
}: ChiefUnifiedChannelMatrixCardProps) {
  const navigate = useNavigate();
  const [policy, setPolicy] = useState<ChiefUnifiedPolicyView>(DEFAULT_POLICY_VIEW);
  const [activeSubagentsCount, setActiveSubagentsCount] = useState(0);
  const [qqGroupCount, setQqGroupCount] = useState(0);
  const [qqDmBound, setQqDmBound] = useState(false);
  const [qqPrivateConnected, setQqPrivateConnected] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [emailConfigured, setEmailConfigured] = useState(false);
  const [emailAddress, setEmailAddress] = useState<string | null>(null);
  const [togglingEmail, setTogglingEmail] = useState(false);
  const [saving, setSaving] = useState(false);
  const [openingWorkspace, setOpeningWorkspace] = useState(false);
  const [rotating, setRotating] = useState(false);

  const loadPolicyAndStatus = useCallback(async () => {
    if (!daemonReady) return;
    try {
      const [policyRes, statusRes] = await Promise.all([
        daemon.requestJson<{
          ok?: boolean;
          policy?: {
            delegation?: Partial<ChiefUnifiedPolicyView["delegation"]>;
            channels?: Partial<ChiefUnifiedPolicyView["channels"]>;
          };
        }>("/v1/chief/policy"),
        daemon.requestJson<{
          activeSubagents?: unknown[];
          qqPrivateConnected?: boolean;
          qqOwnerBound?: boolean;
          qqAuthorizedGroupCount?: number;
          qqAuthorizedGroups?: string[];
          emailEnabled?: boolean;
          emailConfigured?: boolean;
          emailAddress?: string;
          emailIntakeMode?: string;
          channels?: {
            qqPrivateConnected?: boolean;
            qqDmBound?: boolean;
            qqGroupCount?: number;
            emailEnabled?: boolean;
            emailConfigured?: boolean;
            emailIntakeMode?: string;
          };
        }>("/v1/chief/status"),
      ]);
      if (policyRes?.policy) {
        setPolicy({
          delegation: {
            ...DEFAULT_POLICY_VIEW.delegation,
            ...(policyRes.policy.delegation ?? {}),
          },
          channels: {
            emailIntakeMode:
              policyRes.policy.channels?.emailIntakeMode === "factory_tag_only"
                ? "factory_tag_only"
                : "unified_chief",
            qqGroupAllowTaskDispatch: false,
            desktopAndQqDmShareMainThread: true,
          },
        });
      }
      if (statusRes) {
        setActiveSubagentsCount(
          Array.isArray(statusRes.activeSubagents) ? statusRes.activeSubagents.length : 0,
        );
        const liveConnected =
          statusRes.qqPrivateConnected === true || statusRes.channels?.qqPrivateConnected === true;
        const liveBound =
          liveConnected ||
          statusRes.qqOwnerBound === true ||
          statusRes.channels?.qqDmBound === true;
        const liveGroupCount = Math.max(
          Array.isArray(statusRes.qqAuthorizedGroups) ? statusRes.qqAuthorizedGroups.length : 0,
          typeof statusRes.qqAuthorizedGroupCount === "number"
            ? statusRes.qqAuthorizedGroupCount
            : 0,
          typeof statusRes.channels?.qqGroupCount === "number"
            ? statusRes.channels.qqGroupCount
            : 0,
        );
        setQqPrivateConnected(liveConnected);
        setQqDmBound(liveBound);
        setQqGroupCount(liveGroupCount);
        setEmailEnabled(
          statusRes.emailEnabled === true || statusRes.channels?.emailEnabled === true,
        );
        setEmailConfigured(
          statusRes.emailConfigured === true ||
            statusRes.channels?.emailConfigured === true ||
            Boolean(statusRes.emailAddress && statusRes.emailAddress.trim().length > 0),
        );
        setEmailAddress(statusRes.emailAddress?.trim() || null);
      }
    } catch {
      // Best-effort hydration on older daemon snapshots.
    }
  }, [daemon, daemonReady]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- fetches Chief unified policy & live channel status when daemon becomes ready or channel settings change
  useEffect(() => {
    void loadPolicyAndStatus();
    const onChannelUpdated = () => {
      void loadPolicyAndStatus();
    };
    window.addEventListener("prismux:qq-config-updated", onChannelUpdated);
    window.addEventListener("prismux:overnight-config-updated", onChannelUpdated);
    window.addEventListener("focus", onChannelUpdated);
    return () => {
      window.removeEventListener("prismux:qq-config-updated", onChannelUpdated);
      window.removeEventListener("prismux:overnight-config-updated", onChannelUpdated);
      window.removeEventListener("focus", onChannelUpdated);
    };
  }, [loadPolicyAndStatus]);

  const handleToggleEmailChannel = async (nextEnabled: boolean) => {
    if (togglingEmail) return;
    setTogglingEmail(true);
    setEmailEnabled(nextEnabled);
    try {
      // Decoupled: toggling Email Channel ONLY updates `emailEnabled` and never forces Nightly Factory ON.
      await daemon.requestJson("/v1/overnight/config", {
        method: "PUT",
        body: JSON.stringify({ emailEnabled: nextEnabled }),
      });
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("prismux:overnight-config-updated"));
      }
      onStatus(
        nextEnabled
          ? "已独立开启邮箱通道与后台收信轮询（无需开启夜间工场）。"
          : "已暂停邮箱通道后台轮询。",
      );
      void loadPolicyAndStatus();
    } catch (err) {
      setEmailEnabled(!nextEnabled);
      onError(err instanceof Error ? err.message : "切换邮箱接入状态失败");
    } finally {
      setTogglingEmail(false);
    }
  };

  const handleSavePolicy = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await daemon.requestJson("/v1/chief/policy", {
        method: "PUT",
        body: JSON.stringify({
          delegation: policy.delegation,
          channels: { emailIntakeMode: policy.channels.emailIntakeMode },
        }),
      });
      onStatus("已保存主秘书多渠道口径与并发子代理治理策略。");
    } catch (err) {
      onError(err instanceof Error ? err.message : "保存主秘书策略失败");
    } finally {
      setSaving(false);
    }
  };

  const handleOpenWorkspace = async () => {
    if (openingWorkspace) return;
    setOpeningWorkspace(true);
    try {
      const ensured = await daemon.requestJson<{
        environmentId?: string;
        threadId?: string;
      }>("/v1/chief/ensure", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (ensured?.environmentId && ensured?.threadId) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: ensured.environmentId,
            threadId: ensured.threadId,
          },
        });
      } else {
        onError("核心编排服务尚未就绪，请稍候再进入工作区。");
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : "无法打开主秘书工作区");
    } finally {
      setOpeningWorkspace(false);
    }
  };

  const handleRotate = async () => {
    if (rotating) return;
    setRotating(true);
    try {
      await daemon.requestJson("/v1/chief/rotate", {
        method: "POST",
        body: JSON.stringify({ reason: "settings_manual_rotate" }),
      });
      onStatus("已平滑轮换主秘书持久主会话，历史记忆已自动延续。");
      void loadPolicyAndStatus();
    } catch (err) {
      onError(err instanceof Error ? err.message : "轮换会话失败");
    } finally {
      setRotating(false);
    }
  };

  const workspaceTitle = formatChiefWorkspaceCapsuleTitle(secretaryName);

  return (
    <div
      data-testid="chief-unified-channel-matrix"
      className="space-y-4 rounded-2xl border border-border/65 bg-card/72 p-4"
    >
      {/* Header Row with Primary Workspace Entry CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <CpuIcon className="size-4 text-primary" />
            <h3 className="text-[13.5px] font-semibold tracking-tight text-foreground">
              多渠道统一口径与非阻塞并发调度
            </h3>
            {!chiefEnabled ? (
              <Badge variant="error" size="sm" className="gap-1">
                <BanIcon className="size-3" />
                主秘书已关闭 · 已禁用
              </Badge>
            ) : (
              <Badge variant="success" size="sm">
                原生编排 · 零模拟输入
              </Badge>
            )}
            {activeSubagentsCount > 0 ? (
              <Badge variant="info" size="sm">
                {activeSubagentsCount} 个子代理运行中
              </Badge>
            ) : null}
          </div>
          <p className="text-[11.5px] leading-relaxed text-muted-foreground">
            桌面工作区、本人 QQ
            私聊与白名单邮件共享唯一持久化主秘书线程，重任务异步委派子代理绝不卡死对话；QQ
            群聊运行于独立无工具防注入沙箱。
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!daemonReady || rotating || !chiefEnabled}
            onClick={() => void handleRotate()}
          >
            <RotateCwIcon className={rotating ? "size-3 animate-spin" : "size-3"} />
            轮换主会话
          </Button>
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={!daemonReady || openingWorkspace || !chiefEnabled}
            onClick={() => void handleOpenWorkspace()}
          >
            {openingWorkspace ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : (
              <ArrowUpRightIcon className="size-3" />
            )}
            进入{workspaceTitle}
          </Button>
        </div>
      </div>

      {/* 2x2 Visually Aligned Channel Matrix */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="pmx-continuity-card flex flex-col justify-between gap-2 rounded-xl border border-border/60 bg-background/55 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <BotIcon className="size-3.5 text-primary" />
              桌面 · {workspaceTitle}
            </span>
            {!chiefEnabled ? (
              <Badge variant="error" size="sm" className="gap-1">
                <BanIcon className="size-3" />
                主秘书已关闭 · 已禁用
              </Badge>
            ) : (
              <Badge variant="success" size="sm">
                持久主线程
              </Badge>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            位于侧栏顶部与「本地
            Windows」同级；轻量问答秒回，复杂编码/构建/长任务自动委派独立子代理并行推进。
          </p>
        </div>

        <div className="pmx-continuity-card flex flex-col justify-between gap-2.5 rounded-xl border border-border/60 bg-background/55 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <MessageSquareIcon className="size-3.5 text-primary" />
              本人 QQ 私聊（单号白名单）
            </span>
            {!chiefEnabled ? (
              <Badge variant="error" size="sm" className="gap-1">
                <BanIcon className="size-3" />
                主秘书已关闭 · 已禁用
              </Badge>
            ) : (
              <Badge
                variant={qqPrivateConnected ? "success" : qqDmBound ? "warning" : "outline"}
                size="sm"
              >
                {qqPrivateConnected
                  ? "已直连主线程"
                  : qqDmBound
                    ? "已绑定 · 待重连"
                    : "待配置 QQBOT"}
              </Badge>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            与桌面主会话共享上下文与记忆，附带 <code className="font-mono">[QQ私聊]</code>{" "}
            来源标记，子代理完工后直达回推。
          </p>
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() =>
                void navigate({
                  to: "/settings/plugin/$pluginId",
                  params: { pluginId: "qq" },
                  hash: "owner-dm",
                })
              }
            >
              前往 QQBOT 私聊配置
              <ArrowUpRightIcon className="size-3" />
            </Button>
          </div>
        </div>

        <div className="pmx-continuity-card flex flex-col justify-between gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <ShieldCheckIcon className="size-3.5 text-emerald-500" />
              授权 QQ 群聊（防注入隔离沙箱）
            </span>
            {!chiefEnabled ? (
              <Badge variant="error" size="sm" className="gap-1">
                <BanIcon className="size-3" />
                主秘书已关闭 · 已禁用
              </Badge>
            ) : (
              <Badge variant={qqGroupCount > 0 ? "success" : "outline"} size="sm">
                {qqGroupCount} 个群 · 禁派任务
              </Badge>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            独立无工具 Worker 池 + SQLite 单群命名空间物理隔离 + 永久禁个人
            AGY，仅支持闲聊、公告精华查询与脱敏只读进度。
          </p>
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() =>
                void navigate({
                  to: "/settings/plugin/$pluginId",
                  params: { pluginId: "qq" },
                  hash: "group-sandbox",
                })
              }
            >
              管理群白名单与沙箱
              <ArrowUpRightIcon className="size-3" />
            </Button>
          </div>
        </div>

        <div className="pmx-continuity-card flex flex-col justify-between gap-2.5 rounded-xl border border-border/60 bg-background/55 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <MailIcon className="size-3.5 text-info" />
              白名单邮箱通道（独立解耦）
            </span>
            <Badge
              variant={emailEnabled ? "success" : emailConfigured ? "warning" : "outline"}
              size="sm"
            >
              {!chiefEnabled
                ? emailEnabled
                  ? "独立邮箱 MCP 可用（智能受理已暂停）"
                  : "主秘书已关闭 · 可独立开邮箱 MCP"
                : emailEnabled
                  ? policy.channels.emailIntakeMode === "factory_tag_only"
                    ? "已启用 · 仅 #factory"
                    : "已启用 · 统一主秘书"
                  : emailConfigured
                    ? "已配置 · 待开启"
                    : "未配置邮箱"}
            </Badge>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {emailAddress ? (
              <>
                已绑定邮箱 <code className="font-mono text-foreground/90">{emailAddress}</code>；
              </>
            ) : (
              "精确白名单发件人受理："
            )}
            可独立开启 24h
            收信接入主秘书，无需启用夜间工场；如需无人值守代码工场可在工场面板单独开启。
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] font-medium text-foreground">
              <Switch
                size="sm"
                aria-label="独立启用邮箱接入与后台轮询"
                disabled={!daemonReady || togglingEmail}
                checked={emailEnabled}
                onCheckedChange={(checked) => void handleToggleEmailChannel(checked)}
              />
              <span>{emailEnabled ? "邮箱通道已开启" : "独立开启邮箱通道"}</span>
            </label>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                onClick={() => void navigate({ to: "/overnight-factory", hash: "email-routing" })}
              >
                邮箱管理
                <ArrowUpRightIcon className="size-3" />
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                onClick={() => void navigate({ to: "/overnight-factory", hash: "factory" })}
              >
                夜间工场
                <ArrowUpRightIcon className="size-3" />
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Delegation & Concurrency Controls */}
      <div className="rounded-xl border border-border/60 bg-background/45 p-3.5">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 lg:items-center">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/60 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">重任务自动委派子代理</div>
              <div className="text-[11px] text-muted-foreground">
                避免长耗时编码或调研阻塞主会话响应
              </div>
            </div>
            <Switch
              aria-label="重任务自动委派子代理"
              checked={policy.delegation.preferSubagentForHeavyTasks}
              onCheckedChange={(checked) =>
                setPolicy((prev) => ({
                  ...prev,
                  delegation: { ...prev.delegation, preferSubagentForHeavyTasks: checked },
                }))
              }
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                <UsersIcon className="size-3" />
                主秘书并发子代理上限
              </span>
              <span className="tabular-nums">{policy.delegation.maxConcurrentSubagents} 并发</span>
            </div>
            <ContinuityPillGroup
              ariaLabel="主秘书并发子代理上限"
              size="sm"
              fullWidth
              value={String(policy.delegation.maxConcurrentSubagents)}
              onChange={(val) =>
                setPolicy((prev) => ({
                  ...prev,
                  delegation: { ...prev.delegation, maxConcurrentSubagents: Number(val) },
                }))
              }
              options={[
                { id: "2", label: "2" },
                { id: "3", label: "3" },
                { id: "4", label: "4（推荐）" },
                { id: "6", label: "6" },
              ]}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="text-[11px] font-medium text-foreground">邮件默认受理策略</div>
            <ContinuityPillGroup
              ariaLabel="邮件默认受理策略"
              size="sm"
              fullWidth
              value={policy.channels.emailIntakeMode}
              onChange={(val) =>
                setPolicy((prev) => ({
                  ...prev,
                  channels: { ...prev.channels, emailIntakeMode: val },
                }))
              }
              options={[
                { id: "unified_chief", label: "统一主秘书" },
                { id: "factory_tag_only", label: "仅 #factory" },
              ]}
            />
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <CheckCircle2Icon className="size-3.5 text-success" />
            <span>
              群聊沙箱并发上限 {policy.delegation.maxConcurrentGroupWorkers}（单群串行防乱序）·
              忙时快速确认 {Math.round(policy.delegation.fastAckDelayMs / 1000)}s
            </span>
          </div>
          <Button
            type="button"
            size="xs"
            disabled={!daemonReady || saving}
            onClick={() => void handleSavePolicy()}
          >
            <SaveIcon className="size-3" />
            {saving ? "保存中…" : "保存调度策略"}
          </Button>
        </div>
      </div>
    </div>
  );
});
