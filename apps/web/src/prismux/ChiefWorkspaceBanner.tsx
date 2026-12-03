/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 Chief Workspace compact status banner */
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@prismux/core-contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  BotIcon,
  MailIcon,
  MessageSquareIcon,
  RotateCwIcon,
  Settings2Icon,
  ShieldCheckIcon,
  UsersIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { useChatCanvas } from "../components/chat/ChatCanvasContext";
import { formatChiefWorkspaceCapsuleTitle } from "../components/sidebar/sidebarWorkspaceGrouping";
import { AgentBrandLogo } from "./agentBrand";
import { prismuxDaemonClient } from "./daemonClient";
import {
  CHIEF_SLOT_UPDATED_EVENT,
  type ChiefSlotBroadcastDetail,
} from "./PrismuxChiefStatusPill";
import { useOptionalPrismuxRuntime } from "./PrismuxRuntimeProvider";

interface ChiefBannerState {
  readonly secretaryName: string;
  readonly provider: string;
  readonly model: string;
  readonly activeSubagentsCount: number;
  readonly qqDmBound: boolean;
  readonly qqGroupCount: number;
  readonly emailIntakeMode: string;
}

export interface ChiefWorkspaceBannerProps {
  readonly environmentId: EnvironmentId;
  readonly onRotatedToThread?: (ref: ScopedThreadRef) => void;
}

/**
 * Low-density liquid-glass command bar mounted at the top of ChatView ONLY when viewing
 * `~/.prismux/chief-workspace`. Surfaces live engine, multi-channel bindings (QQ DM /
 * Group Sandbox / Email), active delegated subagents, and quick rotate/settings controls.
 */
export const ChiefWorkspaceBanner = memo(function ChiefWorkspaceBanner({
  environmentId,
  onRotatedToThread,
}: ChiefWorkspaceBannerProps) {
  const navigate = useNavigate();
  const runtime = useOptionalPrismuxRuntime();
  const chatCanvas = useChatCanvas();
  const [state, setState] = useState<ChiefBannerState | null>(null);
  const [rotating, setRotating] = useState(false);

  const floatingOverviewReservePx =
    chatCanvas?.detailsCardPlacement && chatCanvas.container.width > 0
      ? Math.max(
          0,
          Math.ceil(chatCanvas.container.width - chatCanvas.detailsCardPlacement.x + 12),
        )
      : 0;

  const loadStatus = useCallback(async () => {
    if (runtime && !runtime.daemonInfo.ready) return;
    try {
      const res = await prismuxDaemonClient.requestJson<{
        secretaryName?: string;
        activeProvider?: string;
        model?: string;
        qqPrivateConnected?: boolean;
        qqAuthorizedGroupCount?: number;
        emailIntakeMode?: string;
        channelPolicy?: { emailIntakeMode?: string };
        slot?: {
          secretaryName?: string;
          activeProvider?: string;
          provider?: string;
          model?: string;
          channelPolicy?: { emailIntakeMode?: string };
        };
        activeSubagents?: unknown[];
        channels?: {
          qqDmBound?: boolean;
          qqGroupCount?: number;
          emailIntakeMode?: string;
        };
      }>("/v1/chief/status");
      const slot = res?.slot;
      setState({
        secretaryName: (res?.secretaryName ?? slot?.secretaryName)?.trim() || "主秘书",
        provider: res?.activeProvider || slot?.activeProvider || slot?.provider || "codex",
        model: res?.model || slot?.model || "",
        activeSubagentsCount: Array.isArray(res?.activeSubagents) ? res.activeSubagents.length : 0,
        qqDmBound: res?.qqPrivateConnected === true || res?.channels?.qqDmBound === true,
        qqGroupCount: res?.qqAuthorizedGroupCount ?? res?.channels?.qqGroupCount ?? 0,
        emailIntakeMode:
          res?.emailIntakeMode ??
          res?.channels?.emailIntakeMode ??
          res?.channelPolicy?.emailIntakeMode ??
          slot?.channelPolicy?.emailIntakeMode ??
          "unified_chief",
      });
    } catch {
      // Non-fatal while daemon warms up.
    }
  }, [runtime]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- loads Chief workspace banner status & responds to slot updates
  useEffect(() => {
    void loadStatus();
    const onUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSlotBroadcastDetail | undefined>).detail;
      if (detail) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                secretaryName: detail.secretaryName?.trim() || prev.secretaryName,
                provider: detail.provider || prev.provider,
                model: detail.model ?? prev.model,
              }
            : null,
        );
      }
      void loadStatus();
    };
    window.addEventListener(CHIEF_SLOT_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(CHIEF_SLOT_UPDATED_EVENT, onUpdated);
    };
  }, [loadStatus]);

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
    } finally {
      setRotating(false);
    }
  };

  const title = formatChiefWorkspaceCapsuleTitle(state?.secretaryName);

  return (
    <div
      className="w-full transition-[padding] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
      style={
        floatingOverviewReservePx > 0
          ? { paddingInlineEnd: `${floatingOverviewReservePx}px` }
          : undefined
      }
    >
      <div
        data-testid="chief-workspace-banner"
        className="pmx-continuity-panel-enter-fade mx-auto mb-2 flex w-full max-w-3xl flex-wrap items-center justify-between gap-2 rounded-xl border border-border/65 bg-card/75 px-3.5 py-2 text-xs shadow-xs backdrop-blur-md"
      >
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
          </Badge>
        ) : null}
        <span className="hidden h-3 w-px bg-border/70 sm:inline-block" aria-hidden />
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <MessageSquareIcon className="size-3 text-primary/80" />
          QQ私聊 {state?.qqDmBound ? "直连" : "未绑定"}
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <ShieldCheckIcon className="size-3 text-success" />
          群沙箱 {state?.qqGroupCount ?? 0} 群
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <MailIcon className="size-3 text-info" />
          邮件 {state?.emailIntakeMode === "factory_tag_only" ? "仅 #factory" : "统一受理"}
        </span>
        {state && state.activeSubagentsCount > 0 ? (
          <Badge variant="info" size="sm" className="gap-1">
            <UsersIcon className="size-3" />
            {state.activeSubagentsCount} 个子代理执行中
          </Badge>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          size="xs"
          variant="outline"
          disabled={rotating}
          onClick={() => void handleRotate()}
          title="将当前对话摘要沉淀到单文件记忆并开启全新主秘书线程"
        >
          <RotateCwIcon className={rotating ? "size-3 animate-spin" : "size-3"} />
          轮换会话
        </Button>
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => void navigate({ to: "/settings/memory" })}
          title="配置主秘书引擎、身份、并发委派策略与多渠道规则"
        >
          <Settings2Icon className="size-3" />
          设置
        </Button>
      </div>
      </div>
    </div>
  );
});
