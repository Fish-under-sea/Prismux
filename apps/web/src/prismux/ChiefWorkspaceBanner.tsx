/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 Chief Workspace centered live banner & redesigned Bento dashboard */
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { formatEffortLabel } from "@prismux/appearance";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@prismux/core-contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  BanIcon,
  BotIcon,
  ChevronDownIcon,
  Loader2Icon,
  MailIcon,
  MessageSquareIcon,
  RotateCwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { formatChiefWorkspaceCapsuleTitle } from "../components/sidebar/sidebarWorkspaceGrouping";
import { cn } from "../lib/utils";
import { AgentBrandLogo } from "./agentBrand";
import { fetchSharedChiefStatus, invalidateSharedChiefStatusCache } from "./chiefStatusCache";
import { prismuxDaemonClient } from "./daemonClient";
import { ContinuityDisclosure } from "./motion/ContinuityMotion";
import {
  CHIEF_SLOT_UPDATED_EVENT,
  CHIEF_SUBAGENTS_UPDATED_EVENT,
  emitChiefSubagentsUpdated,
  type ChiefSlotBroadcastDetail,
  type ChiefSubagentsBroadcastDetail,
} from "./PrismuxChiefStatusPill";
import { useOptionalPrismuxRuntime } from "./PrismuxRuntimeProvider";

interface DeleteChiefSubagentResponse {
  readonly ok?: boolean;
  readonly activeSubagents?: ChiefSubagentItem[];
  readonly error?: string;
}

async function deleteChiefSubagentRequest(threadId: string): Promise<DeleteChiefSubagentResponse> {
  const res = await prismuxDaemonClient.requestJson<DeleteChiefSubagentResponse>(
    `/v1/chief/subagents/${encodeURIComponent(threadId)}`,
    {
      method: "DELETE",
    },
  );
  if (res && res.ok === false) {
    throw new Error(res.error || "删除子代理失败");
  }
  return res;
}

export const PRISMUX_QQ_CONFIG_UPDATED_EVENT = "prismux:qq-config-updated";
export const PRISMUX_OVERNIGHT_CONFIG_UPDATED_EVENT = "prismux:overnight-config-updated";

interface ChiefSubagentItem {
  readonly threadId: string;
  readonly title: string;
  readonly status: string;
  readonly provider?: string;
}

interface ChiefBannerState {
  readonly enabled: boolean;
  readonly secretaryName: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly dialMode: string;
  readonly activeSubagents: ReadonlyArray<ChiefSubagentItem>;
  readonly maxConcurrentSubagents: number;
  readonly qqPrivateConnected: boolean;
  readonly qqOwnerBound: boolean;
  readonly qqGroupCount: number;
  readonly qqAuthorizedGroups: ReadonlyArray<string>;
  readonly qqGroupFallbackProvider: string | null;
  readonly qqGroupCompliance: {
    readonly effectiveProvider: string;
    readonly isPersonalSubscription: boolean;
    readonly ownerOnlyLockRequired: boolean;
    readonly summary: string;
  } | null;
  readonly emailEnabled: boolean;
  readonly emailConfigured: boolean;
  readonly emailAddress: string | null;
  readonly emailIntakeMode: string;
  readonly pendingApprovalCount: number;
  readonly updatedAt: number | null;
}

export interface ChiefWorkspaceBannerProps {
  readonly environmentId: EnvironmentId;
  readonly onNavigateToThread?: (ref: ScopedThreadRef) => void;
  readonly onRotatedToThread?: (ref: ScopedThreadRef) => void;
}

const DIAL_MODE_BADGE_LABELS: Readonly<Record<string, string>> = {
  agent: "Agent · 自主执行",
  oracle: "Oracle · 深度架构",
  review: "Review · 只读挑刺",
};

/**
 * Dynamically centered compact liquid-glass command bar + redesigned Bento dashboard mounted
 * inside `~/.prismux/chief-workspace`.
 * - Preserves compact original bar length (`w-fit max-w-3xl`, expanding to `w-full max-w-3xl`
 *   only when the Bento overview is open) while staying naturally centered via flexbox.
 * - Continuously refreshes via 8s polling, window focus, Chief slot updates, and QQ config updates.
 * - Clicking the dashboard toggle smoothly reveals a structured 3-column Bento overview panel.
 */
export const ChiefWorkspaceBanner = memo(function ChiefWorkspaceBanner({
  environmentId,
  onNavigateToThread,
  onRotatedToThread,
}: ChiefWorkspaceBannerProps) {
  const navigate = useNavigate();
  const runtime = useOptionalPrismuxRuntime();
  const daemonReady = runtime ? runtime.daemonInfo.ready : true;
  const occluded = runtime?.occluded === true;
  const [state, setState] = useState<ChiefBannerState | null>(null);
  const [dashboardOpen, setDashboardOpen] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [deletingSubagentIds, setDeletingSubagentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const loadStatus = useCallback(
    async (forceRefresh = false) => {
      if (!daemonReady) return;
      try {
        const res = await fetchSharedChiefStatus<{
          enabled?: boolean;
          secretaryName?: string;
          activeProvider?: string;
          model?: string;
          reasoningEffort?: string;
          dialMode?: string;
          qqPrivateConnected?: boolean;
          qqOwnerBound?: boolean;
          qqAuthorizedGroupCount?: number;
          qqAuthorizedGroups?: string[];
          qqGroupFallbackProvider?: string;
          qqGroupCompliance?: {
            effectiveProvider?: string;
            isPersonalSubscription?: boolean;
            ownerOnlyLockRequired?: boolean;
            summary?: string;
          };
          emailEnabled?: boolean;
          emailConfigured?: boolean;
          emailAddress?: string;
          emailIntakeMode?: string;
          maxConcurrentSubagents?: number;
          pendingApprovalCount?: number;
          updatedAt?: number;
          channelPolicy?: { emailIntakeMode?: string };
          slot?: {
            secretaryName?: string;
            activeProvider?: string;
            provider?: string;
            model?: string;
            reasoningEffort?: string;
            channelPolicy?: { emailIntakeMode?: string };
          };
          activeSubagents?: ChiefSubagentItem[];
          channels?: {
            qqPrivateConnected?: boolean;
            qqDmBound?: boolean;
            qqGroupCount?: number;
            emailEnabled?: boolean;
            emailConfigured?: boolean;
            emailIntakeMode?: string;
          };
        }>(prismuxDaemonClient, { forceRefresh });
        const slot = res?.slot;
        const groups = Array.isArray(res?.qqAuthorizedGroups) ? res.qqAuthorizedGroups : [];
        const groupCount = Math.max(
          groups.length,
          typeof res?.qqAuthorizedGroupCount === "number"
            ? res.qqAuthorizedGroupCount
            : (res?.channels?.qqGroupCount ?? 0),
        );
        const qqConnected =
          res?.qqPrivateConnected === true || res?.channels?.qqPrivateConnected === true;
        const qqOwnerBound =
          qqConnected || res?.qqOwnerBound === true || res?.channels?.qqDmBound === true;
        const nextSnapshot: ChiefBannerState = {
          enabled: res?.enabled !== false,
          secretaryName: (res?.secretaryName ?? slot?.secretaryName)?.trim() || "主秘书",
          provider: res?.activeProvider || slot?.activeProvider || slot?.provider || "codex",
          model: res?.model || slot?.model || "",
          reasoningEffort: (res?.reasoningEffort ?? slot?.reasoningEffort)?.trim() || null,
          dialMode: res?.dialMode || "agent",
          activeSubagents: Array.isArray(res?.activeSubagents) ? res.activeSubagents : [],
          maxConcurrentSubagents:
            typeof res?.maxConcurrentSubagents === "number" ? res.maxConcurrentSubagents : 4,
          qqPrivateConnected: qqConnected,
          qqOwnerBound,
          qqGroupCount: groupCount,
          qqAuthorizedGroups: groups,
          qqGroupFallbackProvider: res?.qqGroupFallbackProvider?.trim() || null,
          qqGroupCompliance: res?.qqGroupCompliance?.effectiveProvider
            ? {
                effectiveProvider: res.qqGroupCompliance.effectiveProvider,
                isPersonalSubscription: res.qqGroupCompliance.isPersonalSubscription === true,
                ownerOnlyLockRequired: res.qqGroupCompliance.ownerOnlyLockRequired === true,
                summary: res.qqGroupCompliance.summary ?? "",
              }
            : null,
          emailEnabled: res?.emailEnabled === true || res?.channels?.emailEnabled === true,
          emailConfigured:
            res?.emailConfigured === true ||
            res?.channels?.emailConfigured === true ||
            Boolean(res?.emailAddress && res.emailAddress.trim().length > 0),
          emailAddress: res?.emailAddress?.trim() || null,
          emailIntakeMode:
            res?.emailIntakeMode ??
            res?.channels?.emailIntakeMode ??
            res?.channelPolicy?.emailIntakeMode ??
            slot?.channelPolicy?.emailIntakeMode ??
            "unified_chief",
          pendingApprovalCount:
            typeof res?.pendingApprovalCount === "number" ? res.pendingApprovalCount : 0,
          updatedAt: typeof res?.updatedAt === "number" ? res.updatedAt : Date.now(),
        };
        setState((prev) => {
          if (prev) {
            const { updatedAt: _prevTs, ...prevCore } = prev;
            const { updatedAt: _nextTs, ...nextCore } = nextSnapshot;
            if (JSON.stringify(prevCore) === JSON.stringify(nextCore)) {
              return prev;
            }
          }
          return nextSnapshot;
        });
      } catch {
        // Non-fatal while daemon warms up.
      }
    },
    [daemonReady],
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to live Chief/QQ updates, window focus, and 20s refresh interval
  useEffect(() => {
    void loadStatus();
    const onChiefUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSlotBroadcastDetail | undefined>).detail;
      if (detail) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                enabled: detail.enabled !== undefined ? detail.enabled : prev.enabled,
                secretaryName: detail.secretaryName?.trim() || prev.secretaryName,
                provider: detail.provider || prev.provider,
                model: detail.model ?? prev.model,
                reasoningEffort:
                  detail.reasoningEffort !== undefined
                    ? detail.reasoningEffort
                    : prev.reasoningEffort,
                dialMode: detail.dialMode ?? prev.dialMode,
              }
            : null,
        );
      }
      invalidateSharedChiefStatusCache();
      void loadStatus();
    };
    const onQqUpdated = () => {
      invalidateSharedChiefStatusCache();
      void loadStatus();
    };
    const onSubagentsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSubagentsBroadcastDetail | undefined>).detail;
      if (detail?.activeSubagents !== undefined) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                activeSubagents: detail.activeSubagents!,
              }
            : prev,
        );
      } else if (detail?.deletedThreadId) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                activeSubagents: prev.activeSubagents.filter(
                  (item) => item.threadId !== detail.deletedThreadId,
                ),
              }
            : prev,
        );
      }
      invalidateSharedChiefStatusCache();
      void loadStatus();
    };
    const onWindowFocus = () => {
      if (!occluded && document.visibilityState === "visible") {
        void loadStatus();
      }
    };
    window.addEventListener(CHIEF_SLOT_UPDATED_EVENT, onChiefUpdated);
    window.addEventListener(CHIEF_SUBAGENTS_UPDATED_EVENT, onSubagentsUpdated);
    window.addEventListener(PRISMUX_QQ_CONFIG_UPDATED_EVENT, onQqUpdated);
    window.addEventListener(PRISMUX_OVERNIGHT_CONFIG_UPDATED_EVENT, onQqUpdated);
    window.addEventListener("focus", onWindowFocus);
    const timer = window.setInterval(() => {
      if (!occluded && document.visibilityState === "visible") {
        void loadStatus();
      }
    }, 20_000);
    return () => {
      window.removeEventListener(CHIEF_SLOT_UPDATED_EVENT, onChiefUpdated);
      window.removeEventListener(CHIEF_SUBAGENTS_UPDATED_EVENT, onSubagentsUpdated);
      window.removeEventListener(PRISMUX_QQ_CONFIG_UPDATED_EVENT, onQqUpdated);
      window.removeEventListener(PRISMUX_OVERNIGHT_CONFIG_UPDATED_EVENT, onQqUpdated);
      window.removeEventListener("focus", onWindowFocus);
      window.clearInterval(timer);
    };
  }, [loadStatus, occluded]);

  const handleRotate = async () => {
    if (rotating) return;
    setRotating(true);
    try {
      const res = await prismuxDaemonClient.requestJson<{
        ok?: boolean;
        environmentId?: string;
        threadId?: string;
      }>("/v1/chief/rotate", {
        method: "POST",
        body: JSON.stringify({ reason: "manual_banner_rotate" }),
      });
      toastManager.add({
        type: "success",
        title: "已平滑轮换主秘书会话",
        description: "上下文摘要已写入单文件记忆并延续至新会话。",
      });
      if (res?.threadId && onRotatedToThread) {
        onRotatedToThread(
          scopeThreadRef(
            (res.environmentId as EnvironmentId | undefined) ?? environmentId,
            res.threadId as ThreadId,
          ),
        );
      }
      void loadStatus();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "轮换会话失败",
        description: err instanceof Error ? err.message : "请确认 Prismux Daemon 在线",
      });
    }
    setRotating(false);
  };

  const handleDeleteSubagent = async (sub: ChiefSubagentItem) => {
    if (deletingSubagentIds.has(sub.threadId)) return;
    setDeletingSubagentIds((prev) => {
      const next = new Set(prev);
      next.add(sub.threadId);
      return next;
    });
    try {
      const res = await deleteChiefSubagentRequest(sub.threadId);
      const nextSubagents = Array.isArray(res?.activeSubagents)
        ? res.activeSubagents
        : (state?.activeSubagents.filter((item) => item.threadId !== sub.threadId) ?? []);
      setState((prev) => (prev ? { ...prev, activeSubagents: nextSubagents } : prev));
      emitChiefSubagentsUpdated({
        deletedThreadId: sub.threadId,
        activeSubagents: nextSubagents,
      });
      void loadStatus();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "删除子代理失败",
        description: err instanceof Error ? err.message : "请确认 Prismux Daemon 在线",
      });
    }
    setDeletingSubagentIds((prev) => {
      if (!prev.has(sub.threadId)) return prev;
      const next = new Set(prev);
      next.delete(sub.threadId);
      return next;
    });
  };

  const title = formatChiefWorkspaceCapsuleTitle(state?.secretaryName);
  const qqStatusLabel = state?.qqPrivateConnected
    ? "直连"
    : state?.qqOwnerBound
      ? "已绑定"
      : "未绑定";
  const qqStatusDotClass = state?.qqPrivateConnected
    ? "bg-emerald-400"
    : state?.qqOwnerBound
      ? "bg-amber-400"
      : "bg-muted-foreground/45";
  const emailStatusLabel = state?.emailEnabled
    ? state.emailIntakeMode === "factory_tag_only"
      ? "仅 #factory"
      : "统一受理"
    : state?.emailConfigured
      ? "已配置·待开启"
      : "未配置";
  const qqGroupOwnerOnlySubscription =
    state?.qqGroupCompliance?.isPersonalSubscription === true &&
    state.qqGroupCompliance.ownerOnlyLockRequired === true;

  const openQqOwnerDmSettings = () => {
    void navigate({
      to: "/settings/plugin/$pluginId",
      params: { pluginId: "qq" },
      hash: "owner-dm",
    });
  };
  const openQqGroupLiveMonitor = () => {
    void navigate({ to: "/qq-groups" });
  };

  const openQqGroupSandboxSettings = () => {
    void navigate({
      to: "/settings/plugin/$pluginId",
      params: { pluginId: "qq" },
      hash: "group-sandbox",
    });
  };
  const openEmailSettings = () => {
    void navigate({ to: "/settings/memory", hash: "email" });
  };
  const openFactorySettings = () => {
    void navigate({ to: "/overnight-factory", hash: "factory" });
  };
  const openChiefSettings = () => {
    void navigate({ to: "/settings/memory" });
  };
  const chiefDisabled = state?.enabled === false;

  return (
    <div
      data-testid="chief-workspace-banner-container"
      className="mx-auto mb-2 flex w-full min-w-0 justify-center"
    >
      <div
        data-testid="chief-workspace-banner"
        className={cn(
          "pmx-continuity-panel-enter-fade w-full max-w-5xl overflow-hidden rounded-2xl border border-border/65 bg-card/88 text-xs shadow-[0_6px_22px_rgba(0,0,0,0.14),inset_0_1px_0_rgba(255,255,255,0.09)] transition-[border-color,background-color] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] [[data-pmx-glass='1']_&]:bg-card/76",
        )}
      >
        {/* Top Centered Compact Command Strip */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3.5 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
              {state?.provider ? (
                <AgentBrandLogo provider={state.provider} size={14} />
              ) : (
                <BotIcon className="size-3.5 text-primary" />
              )}
              <span>{title}</span>
            </span>

            {state?.model ? (
              <Badge variant="outline" size="sm" className="font-mono text-[10.5px]">
                {state.model}
                {state.reasoningEffort ? ` · ${formatEffortLabel(state.reasoningEffort)}` : ""}
              </Badge>
            ) : null}

            {chiefDisabled ? (
              <Badge variant="error" size="sm" className="gap-1">
                <BanIcon className="size-3" />
                主秘书已关闭 · 已禁用
              </Badge>
            ) : null}

            <span className="hidden h-3 w-px bg-border/70 sm:inline-block" aria-hidden />

            <button
              type="button"
              data-testid="chief-banner-jump-qq-dm"
              onClick={openQqOwnerDmSettings}
              title="精准定位至 QQBOT 主人私聊绑定配置"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground"
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  chiefDisabled ? "bg-destructive/75" : qqStatusDotClass,
                )}
                aria-hidden
              />
              <span>QQ私聊 {chiefDisabled ? "已禁用" : qqStatusLabel}</span>
            </button>

            <button
              type="button"
              data-testid="chief-banner-jump-qq-group"
              onClick={openQqGroupLiveMonitor}
              title={
                qqGroupOwnerOnlySubscription && state?.qqGroupCompliance?.summary
                  ? `打开 QQ 群聊实况监视台 · ${state.qqGroupCompliance.summary}`
                  : "打开 QQ 群聊实况监视台，透明查看授权群消息与机器人回复"
              }
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground"
            >
              {chiefDisabled ? (
                <BanIcon className="size-3 text-destructive/80" />
              ) : (
                <ShieldCheckIcon
                  className={cn(
                    "size-3",
                    state && state.qqGroupCount > 0
                      ? qqGroupOwnerOnlySubscription
                        ? "text-amber-400"
                        : "text-emerald-400"
                      : "text-muted-foreground/70",
                  )}
                />
              )}
              <span>
                群沙箱{" "}
                {chiefDisabled
                  ? "已禁用"
                  : `${state?.qqGroupCount ?? 0} 群${
                      qqGroupOwnerOnlySubscription && (state?.qqGroupCount ?? 0) > 0
                        ? " · 仅主人"
                        : ""
                    }`}
              </span>
            </button>

            <button
              type="button"
              data-testid="chief-banner-jump-email"
              onClick={openEmailSettings}
              title={
                state?.emailAddress
                  ? `已绑定邮箱 ${state.emailAddress}，精准定位至邮箱路由与独立 MCP 配置`
                  : "精准定位至邮箱入站受理与独立 MCP 配置"
              }
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground"
            >
              <MailIcon
                className={cn(
                  "size-3",
                  state?.emailEnabled
                    ? "text-info"
                    : state?.emailConfigured
                      ? "text-amber-400"
                      : "text-muted-foreground/70",
                )}
              />
              <span>邮件 {chiefDisabled ? "仅独立MCP" : emailStatusLabel}</span>
            </button>

            {state && state.activeSubagents.length > 0 ? (
              <Badge variant="info" size="sm" className="gap-1">
                <UsersIcon className="size-3" />
                {state.activeSubagents.length} 子代理运行中
              </Badge>
            ) : null}

            {state && state.pendingApprovalCount > 0 ? (
              <Badge variant="error" size="sm" className="gap-1 animate-pulse">
                <ShieldAlertIcon className="size-3" />
                {state.pendingApprovalCount} 条高危待批
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="xs"
              variant={dashboardOpen ? "secondary" : "ghost-muted"}
              aria-expanded={dashboardOpen}
              data-testid="chief-dashboard-toggle"
              onClick={() => setDashboardOpen((prev) => !prev)}
            >
              <SparklesIcon className="size-3 text-primary" />
              <span>总览</span>
              <ChevronDownIcon
                className={cn(
                  "size-3 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]",
                  dashboardOpen && "rotate-180",
                )}
              />
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={rotating}
              onClick={() => void handleRotate()}
              title="将当前对话摘要沉淀到单文件记忆并开启全新主秘书线程"
            >
              <RotateCwIcon className={rotating ? "size-3 animate-spin" : "size-3"} />
              轮换
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={openChiefSettings}
              title="配置主秘书引擎、身份、并发委派策略与多渠道规则"
            >
              <Settings2Icon className="size-3" />
              设置
            </Button>
          </div>
        </div>

        {/* Redesigned 3-Column Bento Liquid-Glass Dropdown Dashboard */}
        <ContinuityDisclosure open={dashboardOpen}>
          <div
            data-testid="chief-workspace-dashboard"
            className="border-t border-border/55 bg-background/40 px-3.5 py-3"
          >
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
              {/* Bento Card 1: Engine & Dedicated Permission Mode */}
              <div className="flex flex-col justify-between gap-2 rounded-xl border border-border/60 bg-card/65 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-muted-foreground">
                    主秘书引擎与权限护栏
                  </span>
                  <Badge variant="outline" size="sm">
                    {DIAL_MODE_BADGE_LABELS[state?.dialMode ?? "agent"] ?? "Agent · 自主执行"}
                  </Badge>
                </div>
                <div className="space-y-1 text-[11.5px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">当前模型</span>
                    <span className="truncate font-mono font-medium text-foreground">
                      {state?.model || "跟随引擎默认"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">思考强度</span>
                    <span className="font-medium text-foreground">
                      {state?.reasoningEffort
                        ? formatEffortLabel(state.reasoningEffort)
                        : "跟随默认"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">权限策略</span>
                    <span className="font-medium text-emerald-400">全放开 · 高危推 QQ 审批</span>
                  </div>
                </div>
              </div>

              {/* Bento Card 2: Unified Multi-Channel Live Matrix */}
              <div className="flex flex-col justify-between gap-2 rounded-xl border border-border/60 bg-card/65 p-3">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <span className="whitespace-nowrap text-[11px] font-semibold text-muted-foreground">
                    全渠道实时联动
                  </span>
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <button
                      type="button"
                      onClick={openQqOwnerDmSettings}
                      className="cursor-pointer whitespace-nowrap text-[10.5px] font-medium text-primary hover:underline"
                    >
                      QQ私聊
                    </button>
                    <span className="text-border/80">·</span>
                    <button
                      type="button"
                      onClick={openQqGroupLiveMonitor}
                      className="cursor-pointer whitespace-nowrap text-[10.5px] font-medium text-primary hover:underline"
                    >
                      群聊实况
                    </button>
                    <span className="text-border/80">·</span>
                    <button
                      type="button"
                      onClick={openQqGroupSandboxSettings}
                      className="cursor-pointer whitespace-nowrap text-[10.5px] font-medium text-primary hover:underline"
                    >
                      群沙箱设置
                    </button>
                    <span className="text-border/80">·</span>
                    <button
                      type="button"
                      onClick={openEmailSettings}
                      className="cursor-pointer whitespace-nowrap text-[10.5px] font-medium text-primary hover:underline"
                    >
                      邮箱管理
                    </button>
                    <span className="text-border/80">·</span>
                    <button
                      type="button"
                      onClick={openFactorySettings}
                      className="cursor-pointer whitespace-nowrap text-[10.5px] font-medium text-primary hover:underline"
                    >
                      夜间工场
                    </button>
                  </div>
                </div>
                <div className="space-y-1.5 text-[11.5px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <MessageSquareIcon className="size-3 text-primary/80" />
                      QQ 私聊主线
                    </span>
                    <span className="font-medium text-foreground">{qqStatusLabel}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <ShieldCheckIcon className="size-3 text-emerald-400" />
                      QQ 群聊通道
                    </span>
                    <span className="font-medium text-foreground">
                      {state?.qqGroupCount ?? 0} 个授权群
                      {qqGroupOwnerOnlySubscription ? "（主线直通 · 仅主人）" : ""}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <MailIcon className="size-3 text-info" />
                      邮件工单通道
                    </span>
                    <span className="font-medium text-foreground">{emailStatusLabel}</span>
                  </div>
                </div>
              </div>

              {/* Bento Card 3: Active Delegated Subagents */}
              <div className="flex flex-col justify-between gap-2 rounded-xl border border-border/60 bg-card/65 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-muted-foreground">
                    并行子代理编排
                  </span>
                  <span className="font-mono text-[10.5px] text-muted-foreground">
                    {state?.activeSubagents.length ?? 0} / {state?.maxConcurrentSubagents ?? 4}
                  </span>
                </div>
                {state && state.activeSubagents.length > 0 ? (
                  <div className="flex max-h-20 flex-col gap-1 overflow-auto">
                    {state.activeSubagents.map((sub) => {
                      const isDeleting = deletingSubagentIds.has(sub.threadId);
                      const isRunning =
                        sub.status === "running" ||
                        sub.status === "starting" ||
                        sub.status === "preparing" ||
                        sub.status === "queued" ||
                        sub.status === "waiting";
                      return (
                        <div
                          key={sub.threadId}
                          className={cn(
                            "group/banner-subagent flex items-center gap-1 rounded-lg border border-border/50 bg-background/60 px-2 py-1 text-[11px] text-foreground transition-colors hover:border-primary/45 hover:bg-primary/8",
                            isDeleting && "opacity-60",
                          )}
                        >
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => {
                              if (onNavigateToThread) {
                                onNavigateToThread(
                                  scopeThreadRef(environmentId, sub.threadId as ThreadId),
                                );
                              }
                            }}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none disabled:cursor-wait"
                          >
                            <span
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                isRunning
                                  ? "bg-primary animate-pulse motion-reduce:animate-none"
                                  : "bg-success/85",
                              )}
                            />
                            <span className="min-w-0 flex-1 truncate">{sub.title}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isDeleting}
                            data-testid="chief-banner-subagent-delete"
                            data-subagent-thread-id={sub.threadId}
                            aria-label={`删除子代理 ${sub.title}`}
                            title={`删除子代理「${sub.title}」`}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleDeleteSubagent(sub);
                            }}
                            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-70 transition-colors outline-none hover:bg-destructive/15 hover:text-destructive hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait"
                          >
                            {isDeleting ? (
                              <Loader2Icon className="size-3 animate-spin" />
                            ) : (
                              <Trash2Icon className="size-3" />
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    当前无后台子代理运行。主秘书接到编码、长排查或邮件任务时将自动异步委派，保持主对话秒回流畅。
                  </p>
                )}
              </div>
            </div>
          </div>
        </ContinuityDisclosure>
      </div>
    </div>
  );
});
