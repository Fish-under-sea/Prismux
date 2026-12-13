/* oxlint-disable prismux/no-untranslated-copy -- Prismux QQBOT live group chat monitor view (standalone inner-stage workbench + embedded plugin tab) */
import { useNavigate } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CornerUpLeftIcon,
  FileTextIcon,
  ImageIcon,
  Loader2Icon,
  LockIcon,
  MessageSquareIcon,
  MicIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Settings2Icon,
  ShieldCheckIcon,
  SmileIcon,
  SparklesIcon,
  Trash2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useNavigateToMainApp } from "../../components/sidebar/mainAppLocation";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SidebarInset } from "../../components/ui/sidebar";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  PrismuxStageFrame,
  useWorkspaceTopbarPortal,
} from "../../components/workspace/WorkspaceTopbarPortalContext";
import { cn } from "../../lib/utils";
import { AgentBrandLogo } from "../agentBrand";
import { ChiefSecretaryAvatar, useChiefAvatarSrc } from "../ChiefSecretaryAvatar";
import { ContinuityPillGroup } from "../motion/ContinuityMotion";
import { useOptionalPrismuxRuntime } from "../PrismuxRuntimeProvider";
import {
  formatQqPlainPreview,
  parseQqDisplaySegments,
  type QqDisplaySegment,
} from "./qqMessageFormat";

const API_BASE = "/v1/plugins/runtime/qq";

export type QqGroupFeedFilter = "all" | "replies" | "skipped";

export interface QqGroupFeedGroupSummaryView {
  readonly groupId: string;
  readonly groupName?: string;
  readonly authorized: boolean;
  readonly messageCount: number;
  readonly repliedCount: number;
  readonly lastMessageAt: number | null;
  readonly lastReplyAt: number | null;
  readonly lastDirection: "inbound" | "outbound" | null;
  readonly lastSenderName: string | null;
  readonly lastPreview: string | null;
}

export interface QqGroupFeedEntryView {
  readonly id: string;
  readonly groupId: string;
  readonly groupName?: string;
  readonly timestamp: number;
  readonly direction: "inbound" | "outbound";
  readonly messageId?: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly senderRole?: "owner" | "admin" | "member" | "bot";
  readonly isOwner: boolean;
  readonly text: string;
  readonly mediaTags?: readonly string[];
  readonly mentionsBot?: boolean;
  readonly quotedFromBot?: boolean;
  readonly replyToMessageId?: string;
  readonly outcome?:
    | "pending"
    | "replied"
    | "playful_refusal"
    | "skipped_not_allowed"
    | "skipped_no_trigger"
    | "skipped_cooldown"
    | "skipped_quiet_hours"
    | "skipped_blacklisted_bot"
    | "skipped_stale_cancel"
    | "skipped_rate_limit"
    | "silent"
    | "error";
  readonly triggerReason?: string;
  readonly origin?:
    | "auto_group_sandbox"
    | "owner_chief_async"
    | "playful_refusal"
    | "manual_desktop";
  readonly deliveryMode?: string;
  readonly segmentCount?: number;
  readonly detail?: string;
}

export interface QqGroupComplianceView {
  readonly effectiveProvider: string;
  readonly effectiveModel?: string;
  readonly isPersonalSubscription: boolean;
  readonly isGooglePersonalSubscription: boolean;
  readonly ownerOnlyLockRequired: boolean;
  readonly canAddOtherResponders: boolean;
  readonly multiUserBlockedReason?: string;
  readonly summary: string;
}

export interface QqGroupLiveMonitorViewProps {
  readonly standalone?: boolean;
  readonly daemonRequestJson?: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly initialGroupId?: string;
}

function formatShortTime(ts: number | null | undefined): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  try {
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    return d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatDetailedTime(ts: number | null | undefined): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  try {
    const d = new Date(ts);
    return d.toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatDividerLabel(ts: number): string {
  try {
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function resolveOutcomeMeta(
  outcome: QqGroupFeedEntryView["outcome"],
  triggerReason?: string,
): {
  readonly label: string;
  readonly variant: "success" | "warning" | "info" | "destructive" | "outline";
} | null {
  if (!outcome) return null;
  const triggerSuffix =
    triggerReason === "at_mention"
      ? " · @"
      : triggerReason === "keyword_match"
        ? " · 关键词"
        : triggerReason === "random_chime"
          ? " · 接茬"
          : "";
  switch (outcome) {
    case "replied":
      return { label: `已回复${triggerSuffix}`, variant: "success" };
    case "playful_refusal":
      return { label: "非白名单 · 俏皮婉拒", variant: "warning" };
    case "pending":
      return { label: "处理中…", variant: "info" };
    case "skipped_not_allowed":
      return { label: "非指定人员", variant: "outline" };
    case "skipped_no_trigger":
      return { label: "未触发", variant: "outline" };
    case "skipped_cooldown":
      return { label: "冷却跳过", variant: "outline" };
    case "skipped_quiet_hours":
      return { label: "夜间静音", variant: "outline" };
    case "skipped_blacklisted_bot":
      return { label: "防互回", variant: "outline" };
    case "skipped_stale_cancel":
      return { label: "话题滚动取消", variant: "outline" };
    case "skipped_rate_limit":
      return { label: "频控拦截", variant: "warning" };
    case "silent":
      return { label: "潜水 [SILENT]", variant: "outline" };
    case "error":
      return { label: "回复异常", variant: "destructive" };
  }
}

function resolveOriginLabel(origin: QqGroupFeedEntryView["origin"]): string {
  switch (origin) {
    case "owner_chief_async":
      return "主人主线";
    case "playful_refusal":
      return "俏皮婉拒 · 0 Token";
    case "manual_desktop":
      return "桌面人工代发";
    case "auto_group_sandbox":
    default:
      return "群聊沙箱";
  }
}

function renderTagIcon(icon: Extract<QqDisplaySegment, { kind: "tag" }>["icon"]) {
  switch (icon) {
    case "image":
      return <ImageIcon className="size-3 shrink-0 opacity-80" />;
    case "face":
      return <SmileIcon className="size-3 shrink-0 opacity-80" />;
    case "audio":
      return <MicIcon className="size-3 shrink-0 opacity-80" />;
    case "reply":
      return <CornerUpLeftIcon className="size-3 shrink-0 opacity-80" />;
    case "file":
      return <FileTextIcon className="size-3 shrink-0 opacity-80" />;
  }
}

function RichQqMessageBody({
  text,
  botQqId,
  botName,
  isOutbound,
}: {
  readonly text: string;
  readonly botQqId?: string | null;
  readonly botName?: string | null;
  readonly isOutbound: boolean;
}) {
  const segments = parseQqDisplaySegments(text, { botQqId, botName });
  if (segments.length === 0) {
    return <span className="italic opacity-65">（空消息）</span>;
  }
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return <span key={idx}>{seg.text}</span>;
        }
        if (seg.kind === "mention") {
          return (
            <span
              key={idx}
              className={cn(
                "mx-0.5 inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium align-baseline",
                seg.isBot
                  ? isOutbound
                    ? "bg-primary-foreground/15 text-primary-foreground"
                    : "bg-primary/16 text-primary ring-1 ring-primary/30"
                  : "bg-foreground/10 text-foreground",
              )}
            >
              {seg.label}
            </span>
          );
        }
        return (
          <span
            key={idx}
            className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-[11px] text-muted-foreground align-baseline"
          >
            {renderTagIcon(seg.icon)}
            <span>{seg.label}</span>
          </span>
        );
      })}
    </>
  );
}

const GROUP_AVATAR_GRADIENTS = [
  "from-emerald-500/25 to-teal-500/15 text-emerald-500 dark:text-emerald-300 border-emerald-500/30",
  "from-sky-500/25 to-indigo-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30",
  "from-violet-500/25 to-fuchsia-500/15 text-violet-600 dark:text-violet-300 border-violet-500/30",
  "from-amber-500/25 to-orange-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30",
] as const;

function resolveGroupAvatarStyle(groupId: string): string {
  let hash = 0;
  for (let i = 0; i < groupId.length; i += 1) {
    hash = (hash * 31 + groupId.charCodeAt(i)) >>> 0;
  }
  return GROUP_AVATAR_GRADIENTS[hash % GROUP_AVATAR_GRADIENTS.length]!;
}

export const QqGroupLiveMonitorView = memo(function QqGroupLiveMonitorView({
  standalone = false,
  daemonRequestJson: daemonRequestJsonProp,
  initialGroupId,
}: QqGroupLiveMonitorViewProps) {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const topbarPortal = useWorkspaceTopbarPortal();
  const runtime = useOptionalPrismuxRuntime();
  const chiefAvatar = useChiefAvatarSrc();

  const requestJson = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      if (daemonRequestJsonProp) {
        return daemonRequestJsonProp<T>(path, init);
      }
      if (!runtime?.daemon) {
        throw new Error("Prismux Daemon 尚未就绪");
      }
      return runtime.daemon.requestJson<T>(path, init);
    },
    [daemonRequestJsonProp, runtime],
  );

  const [groups, setGroups] = useState<QqGroupFeedGroupSummaryView[]>([]);
  const [botQqId, setBotQqId] = useState<string | null>(null);
  const [compliance, setCompliance] = useState<QqGroupComplianceView | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(initialGroupId ?? "");
  const [groupSearchText, setGroupSearchText] = useState("");
  const [messages, setMessages] = useState<QqGroupFeedEntryView[]>([]);
  const [filter, setFilter] = useState<QqGroupFeedFilter>("all");
  const [searchText, setSearchText] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [pluginUnavailableReason, setPluginUnavailableReason] = useState<string | null>(null);
  const [draftMessage, setDraftMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [clearing, setClearing] = useState(false);

  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const lastBottomMessageIdRef = useRef<string | null>(null);

  const loadGroups = useCallback(
    async (silent = false) => {
      if (!daemonRequestJsonProp && runtime && !runtime.daemonInfo.ready) return;
      if (!silent) setLoadingGroups(true);
      try {
        const res = await requestJson<{
          ok?: boolean;
          groups?: QqGroupFeedGroupSummaryView[];
          botQqId?: string;
          compliance?: QqGroupComplianceView;
        }>(`${API_BASE}/group-feed/groups`);
        const list = Array.isArray(res?.groups) ? res.groups : [];
        setGroups(list);
        if (typeof res?.botQqId === "string" && res.botQqId.trim().length > 0) {
          setBotQqId(res.botQqId.trim());
        }
        if (res?.compliance?.effectiveProvider) {
          setCompliance(res.compliance);
        }
        setPluginUnavailableReason(null);
        setSelectedGroupId((prev) => {
          if (prev && list.some((g) => g.groupId === prev)) return prev;
          return list[0]?.groupId ?? "";
        });
      } catch (err) {
        if (!silent) {
          setPluginUnavailableReason(
            err instanceof Error ? err.message : "QQBOT 插件尚未启用或未连接",
          );
        }
      }
      if (!silent) setLoadingGroups(false);
    },
    [daemonRequestJsonProp, requestJson, runtime],
  );

  const loadMessages = useCallback(
    async (groupId: string, activeFilter: QqGroupFeedFilter, silent = false) => {
      if (!groupId) {
        setMessages([]);
        return;
      }
      if (!daemonRequestJsonProp && runtime && !runtime.daemonInfo.ready) return;
      if (!silent) setLoadingMessages(true);
      try {
        const qs = new URLSearchParams({
          groupId,
          filter: activeFilter,
          limit: "150",
        });
        const res = await requestJson<{
          ok?: boolean;
          messages?: QqGroupFeedEntryView[];
        }>(`${API_BASE}/group-feed/messages?${qs.toString()}`);
        setMessages(Array.isArray(res?.messages) ? res.messages : []);
        setPluginUnavailableReason(null);
      } catch (err) {
        if (!silent) {
          setPluginUnavailableReason(err instanceof Error ? err.message : "读取群聊实况消息失败");
        }
      }
      if (!silent) setLoadingMessages(false);
    },
    [daemonRequestJsonProp, requestJson, runtime],
  );

  useEffect(() => {
    void loadGroups(false);
  }, [loadGroups]);

  useEffect(() => {
    if (selectedGroupId) {
      lastBottomMessageIdRef.current = null;
      void loadMessages(selectedGroupId, filter, false);
    } else {
      setMessages([]);
    }
  }, [filter, loadMessages, selectedGroupId]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void loadGroups(true);
      if (selectedGroupId) {
        void loadMessages(selectedGroupId, filter, true);
      }
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, filter, loadGroups, loadMessages, selectedGroupId]);

  const botDisplayName = useMemo(() => {
    const out = messages.find((m) => m.direction === "outbound" && m.senderName.trim().length > 0);
    return out?.senderName.trim() || "本喵";
  }, [messages]);

  const filteredGroups = useMemo(() => {
    const q = groupSearchText.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      (grp) =>
        grp.groupId.toLowerCase().includes(q) ||
        (grp.groupName?.toLowerCase().includes(q) ?? false) ||
        (grp.lastPreview?.toLowerCase().includes(q) ?? false),
    );
  }, [groupSearchText, groups]);

  const visibleMessages = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter(
      (msg) =>
        msg.text.toLowerCase().includes(q) ||
        msg.senderName.toLowerCase().includes(q) ||
        msg.senderId.toLowerCase().includes(q) ||
        (msg.detail?.toLowerCase().includes(q) ?? false),
    );
  }, [messages, searchText]);

  // Smoothly auto-scroll to newest message when a new tail arrives and user is near bottom.
  useEffect(() => {
    const container = feedScrollRef.current;
    if (!container || visibleMessages.length === 0) return;
    const newestId = visibleMessages[visibleMessages.length - 1]?.id ?? null;
    if (!newestId || newestId === lastBottomMessageIdRef.current) return;
    const wasInitial = lastBottomMessageIdRef.current === null;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    lastBottomMessageIdRef.current = newestId;
    if (wasInitial || distanceFromBottom < 140) {
      container.scrollTop = container.scrollHeight;
    }
  }, [visibleMessages]);

  const activeGroup = useMemo(
    () => groups.find((g) => g.groupId === selectedGroupId) ?? null,
    [groups, selectedGroupId],
  );

  const handleManualSend = async () => {
    const clean = draftMessage.trim();
    if (!selectedGroupId || !clean || sending) return;
    setSending(true);
    try {
      const res = await requestJson<{ ok?: boolean; error?: string }>(
        `${API_BASE}/group-feed/send`,
        {
          method: "POST",
          body: JSON.stringify({ groupId: selectedGroupId, text: clean }),
        },
      );
      if (res?.ok) {
        setDraftMessage("");
        toastManager.add({ type: "success", title: "已以机器人身份发送群消息" });
        await Promise.all([loadGroups(true), loadMessages(selectedGroupId, filter, true)]);
      } else {
        toastManager.add({
          type: "error",
          title: "发送失败",
          description: res?.error || "请确认 OneBot 已连接且群号在授权白名单内。",
        });
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "发送群消息失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setSending(false);
  };

  const handleClearCurrentGroup = async () => {
    if (!selectedGroupId || clearing) return;
    setClearing(true);
    try {
      await requestJson<{ ok?: boolean }>(`${API_BASE}/group-feed/clear`, {
        method: "POST",
        body: JSON.stringify({ groupId: selectedGroupId }),
      });
      setMessages([]);
      await loadGroups(true);
      toastManager.add({
        type: "success",
        title: `已清空群 ${selectedGroupId} 的本地实况视图记录`,
        description: "不影响 SQLite 群聊隔离记忆。",
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "清空实况记录失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setClearing(false);
  };

  const openQqGovernanceSettings = () => {
    void navigate({
      to: "/settings/plugin/$pluginId",
      params: { pluginId: "qq" },
      hash: "group-sandbox",
    });
  };

  const openChiefMemorySettings = () => {
    void navigate({ to: "/settings/memory" });
  };

  const monitorSurface = (
    <div
      data-testid="qq-group-live-monitor"
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        standalone ? "" : "pmx-step-card h-[580px] w-full rounded-2xl",
      )}
    >
      {/* Unified Full-Bleed Header Bar — 1:1 aligned with WorkspaceBoardPage & ScheduledTasksPage */}
      <header className="flex flex-none flex-wrap items-center justify-between gap-2.5 border-b border-border/65 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/14 text-primary">
            <MessageSquareIcon className="size-4" aria-hidden="true" />
          </span>
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
              QQ 群聊实况
            </h1>
            <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full border border-border/65 bg-muted/75 px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              {groups.length} 群
            </span>
          </div>

          {/* Live Group Engine & Single-Owner Compliance Pill */}
          {compliance ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-testid="qq-group-compliance-pill"
                    data-pmx-work-panel-control="1"
                    onClick={openChiefMemorySettings}
                    className={cn(
                      "hidden h-7 max-w-80 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors sm:inline-flex",
                      compliance.ownerOnlyLockRequired
                        ? "border-emerald-500/35 bg-emerald-500/10 text-foreground hover:bg-emerald-500/16"
                        : "border-border/70 bg-card/85 text-foreground hover:bg-card",
                    )}
                  />
                }
              >
                <AgentBrandLogo provider={compliance.effectiveProvider} size={13} />
                {compliance.ownerOnlyLockRequired ? (
                  <LockIcon className="size-3 shrink-0 text-emerald-500 dark:text-emerald-400" />
                ) : (
                  <ShieldCheckIcon className="size-3 shrink-0 text-emerald-500 dark:text-emerald-400" />
                )}
                <span className="truncate">
                  {compliance.ownerOnlyLockRequired
                    ? `${compliance.effectiveProvider} · 免签仅回复主人`
                    : `${compliance.effectiveProvider} · 合规引擎`}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="bottom" sideOffset={6} className="max-w-xs text-xs">
                {compliance.summary}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-pmx-work-panel-control="1"
            onClick={() => setAutoRefresh((prev) => !prev)}
            title={autoRefresh ? "暂停 3 秒自动同步" : "开启 3 秒自动同步"}
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors",
              autoRefresh
                ? "border-emerald-500/35 bg-emerald-500/10 text-foreground hover:bg-emerald-500/16"
                : "border-border/70 bg-card text-muted-foreground hover:text-foreground",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                autoRefresh ? "animate-pulse bg-emerald-400" : "bg-muted-foreground/50",
              )}
            />
            <span>{autoRefresh ? "实时同步" : "已暂停"}</span>
            {autoRefresh ? (
              <PauseIcon className="size-3 opacity-70" />
            ) : (
              <PlayIcon className="size-3 opacity-70" />
            )}
          </button>

          <Button
            type="button"
            size="icon-sm"
            variant="ghost-muted"
            disabled={loadingGroups || loadingMessages}
            aria-label="立即刷新群聊实况"
            title="立即刷新"
            onClick={() => {
              void loadGroups(false);
              if (selectedGroupId) void loadMessages(selectedGroupId, filter, false);
            }}
          >
            <RefreshCwIcon
              className={cn("size-3.5", (loadingGroups || loadingMessages) && "animate-spin")}
            />
          </Button>

          {standalone ? (
            <>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-pmx-work-panel-control="1"
                onClick={openQqGovernanceSettings}
              >
                <Settings2Icon className="size-3.5" />
                治理设置
              </Button>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="icon-sm"
                      data-testid="qq-groups-close-button"
                      aria-label="返回工作台"
                      onClick={() => void navigateToMainApp()}
                    />
                  }
                >
                  <XIcon className="size-4" />
                </TooltipTrigger>
                <TooltipPopup side="bottom" sideOffset={6}>
                  返回工作台
                </TooltipPopup>
              </Tooltip>
            </>
          ) : null}
        </div>
      </header>

      {pluginUnavailableReason ? (
        <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning-foreground">
          <span>无法读取 QQ 群聊实况：{pluginUnavailableReason}</span>
          {standalone ? (
            <Button size="xs" variant="warning-outline" onClick={openQqGovernanceSettings}>
              前往检查 QQBOT 插件
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Seamless 2-Pane IM Split Body (Zero nested border boxes) */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* Left Navigation Column: Authorized Group Sessions */}
        <aside className="flex w-[256px] shrink-0 flex-col border-r border-border/60 bg-background/35 lg:w-[292px] [[data-pmx-glass='1']_&]:bg-background/18">
          <div className="flex flex-none items-center gap-2 border-b border-border/50 px-3 py-2">
            <div className="relative flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                data-pmx-work-panel-control="1"
                value={groupSearchText}
                onChange={(e) => setGroupSearchText(e.target.value)}
                placeholder={`搜索 ${groups.length} 个授权群…`}
                className="h-7.5 pl-8 text-xs"
              />
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {filteredGroups.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-3 py-10 text-center text-xs text-muted-foreground">
                <UsersIcon className="size-5 opacity-45" />
                <span>
                  {groups.length === 0
                    ? "暂无授权 QQ 群，请先在 QQBOT 插件绑定授权群号。"
                    : "没有匹配的群聊。"}
                </span>
              </div>
            ) : (
              filteredGroups.map((grp) => {
                const isSelected = grp.groupId === selectedGroupId;
                const displayName = grp.groupName ? grp.groupName : `群 ${grp.groupId}`;
                const cleanPreview = grp.lastPreview
                  ? formatQqPlainPreview(grp.lastPreview, { botQqId, botName: botDisplayName })
                  : "";
                return (
                  <button
                    key={grp.groupId}
                    type="button"
                    data-testid={`qq-group-feed-item-${grp.groupId}`}
                    data-pmx-work-panel-card={isSelected ? "1" : undefined}
                    onClick={() => setSelectedGroupId(grp.groupId)}
                    className={cn(
                      "group relative flex w-full cursor-pointer items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      isSelected
                        ? "border-primary/40 bg-primary/10 text-foreground shadow-xs"
                        : "border-transparent bg-transparent text-muted-foreground hover:border-border/55 hover:bg-card/65 hover:text-foreground",
                    )}
                  >
                    {isSelected ? (
                      <span
                        aria-hidden="true"
                        className="absolute top-2.5 bottom-2.5 left-0 w-[3px] rounded-r-full bg-primary"
                      />
                    ) : null}
                    <div
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br text-xs font-semibold",
                        resolveGroupAvatarStyle(grp.groupId),
                      )}
                    >
                      {displayName.slice(0, 1).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[12.5px] font-semibold text-foreground">
                          {displayName}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                          {formatShortTime(grp.lastMessageAt)}
                        </span>
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {cleanPreview
                          ? `${grp.lastSenderName ? `${grp.lastSenderName}: ` : ""}${cleanPreview}`
                          : "等待群消息流入…"}
                      </div>
                      <div className="flex items-center justify-between gap-1.5 pt-0.5 text-[10px] text-muted-foreground/85 tabular-nums">
                        <span className="truncate font-mono">{grp.groupId}</span>
                        <span className="shrink-0">
                          {grp.messageCount} 消息 · {grp.repliedCount} 回复
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Main IM Stage: Sub-Header + Centered Reading Column + Floating Composer */}
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Active Group Sub-Toolbar */}
          <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border/50 px-4 py-2">
            <div className="flex min-w-0 items-center gap-2.5">
              {activeGroup ? (
                <>
                  <div
                    className={cn(
                      "flex size-7 shrink-0 items-center justify-center rounded-lg border bg-gradient-to-br text-[11px] font-semibold",
                      resolveGroupAvatarStyle(activeGroup.groupId),
                    )}
                  >
                    {(activeGroup.groupName || activeGroup.groupId).slice(0, 1).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {activeGroup.groupName || `群 ${activeGroup.groupId}`}
                      </span>
                      <span className="font-mono text-[10.5px] text-muted-foreground">
                        {activeGroup.groupId}
                      </span>
                    </div>
                  </div>
                  <Badge variant="outline" size="sm" className="hidden gap-1 xl:inline-flex">
                    <ShieldCheckIcon className="size-3 text-emerald-500 dark:text-emerald-400" />
                    social/qq-group-{activeGroup.groupId}
                  </Badge>
                </>
              ) : (
                <span className="text-xs text-muted-foreground">请选择左侧授权群</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <ContinuityPillGroup
                ariaLabel="群聊消息筛选"
                size="sm"
                value={filter}
                onChange={(next) => setFilter(next)}
                options={[
                  { id: "all", label: "全部" },
                  { id: "replies", label: "互动与回复" },
                  { id: "skipped", label: "跳过/拦截" },
                ]}
              />

              <div className="relative w-36 sm:w-44">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3 -translate-y-1/2 text-muted-foreground" />
                <Input
                  data-pmx-work-panel-control="1"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="搜发言/QQ/原因…"
                  className="h-7 pl-7 text-[11px]"
                />
              </div>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost-muted"
                      disabled={!selectedGroupId || clearing || messages.length === 0}
                      aria-label="清空当前群本地实况视图"
                      onClick={() => void handleClearCurrentGroup()}
                    />
                  }
                >
                  <Trash2Icon className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup side="bottom" sideOffset={6}>
                  清空当前群本地实况视图（不影响群记忆）
                </TooltipPopup>
              </Tooltip>
            </div>
          </div>

          {/* Centered Reading Column Timeline */}
          <div
            ref={feedScrollRef}
            data-testid="qq-group-feed-timeline"
            className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6"
          >
            {!selectedGroupId ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                <MessageSquareIcon className="size-6 opacity-40" />
                <span>请先在左侧选择一个授权 QQ 群查看实况。</span>
              </div>
            ) : loadingMessages && visibleMessages.length === 0 ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2Icon className="size-4 animate-spin text-primary" />
                正在加载群聊实况…
              </div>
            ) : visibleMessages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
                <span className="inline-flex size-10 items-center justify-center rounded-2xl border border-border/60 bg-card/80">
                  <SparklesIcon className="size-4 text-primary" />
                </span>
                <span className="font-medium text-foreground">当前筛选条件下暂无群聊消息</span>
                <span className="max-w-sm text-[11px] text-muted-foreground">
                  群里有新消息流入时，这里会在 3 秒内自动呈现原文、触发判定、俏皮婉拒与机器人回复。
                </span>
              </div>
            ) : (
              <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
                {visibleMessages.map((entry, idx) => {
                  const prev = idx > 0 ? visibleMessages[idx - 1] : null;
                  const showTimeDivider = !prev || entry.timestamp - prev.timestamp > 5 * 60_000;
                  const isOutbound = entry.direction === "outbound";
                  const compactSameSender =
                    !showTimeDivider &&
                    prev !== null &&
                    prev.direction === entry.direction &&
                    prev.senderId === entry.senderId &&
                    isOutbound &&
                    prev.origin === entry.origin &&
                    entry.timestamp - prev.timestamp < 90_000;

                  const outcomeMeta = !isOutbound
                    ? resolveOutcomeMeta(entry.outcome, entry.triggerReason)
                    : null;

                  return (
                    <div key={entry.id} className="flex flex-col gap-2">
                      {showTimeDivider ? (
                        <div className="my-1 flex justify-center">
                          <span className="rounded-full border border-border/55 bg-card/80 px-2.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums shadow-2xs">
                            {formatDividerLabel(entry.timestamp)}
                          </span>
                        </div>
                      ) : null}

                      {isOutbound ? (
                        <div
                          data-testid="qq-group-feed-msg-outbound"
                          className={cn(
                            "flex items-start justify-end gap-2.5",
                            compactSameSender && "-mt-1.5",
                          )}
                        >
                          <div className="flex max-w-[78%] flex-col items-end gap-1">
                            {!compactSameSender ? (
                              <div className="flex flex-wrap items-center justify-end gap-1.5 text-[11px] text-muted-foreground">
                                <Badge
                                  size="sm"
                                  variant={
                                    entry.origin === "playful_refusal"
                                      ? "warning"
                                      : entry.origin === "manual_desktop"
                                        ? "info"
                                        : "success"
                                  }
                                >
                                  {resolveOriginLabel(entry.origin)}
                                </Badge>
                                <span className="font-medium text-foreground">
                                  {entry.senderName}
                                </span>
                                <span className="font-mono text-[10px] tabular-nums">
                                  {formatDetailedTime(entry.timestamp)}
                                </span>
                              </div>
                            ) : null}

                            <div
                              data-pmx-work-panel-card="1"
                              className={cn(
                                "rounded-2xl rounded-tr-sm border px-3.5 py-2.5 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words shadow-xs",
                                entry.origin === "playful_refusal"
                                  ? "border-amber-500/35 bg-amber-500/12 text-foreground"
                                  : "border-primary/35 bg-primary/14 text-foreground",
                              )}
                            >
                              <RichQqMessageBody
                                text={entry.text}
                                botQqId={botQqId}
                                botName={botDisplayName}
                                isOutbound
                              />
                            </div>

                            {entry.mediaTags && entry.mediaTags.length > 0 ? (
                              <div className="flex flex-wrap justify-end gap-1">
                                {entry.mediaTags.map((tag) => (
                                  <Badge
                                    key={tag}
                                    size="sm"
                                    variant="outline"
                                    className="text-[10px]"
                                  >
                                    {tag}
                                  </Badge>
                                ))}
                              </div>
                            ) : null}
                          </div>

                          <div className="mt-0.5 w-7 shrink-0">
                            {!compactSameSender ? (
                              <ChiefSecretaryAvatar
                                size={28}
                                alt={entry.senderName}
                                avatarRevision={chiefAvatar.revision}
                              />
                            ) : null}
                          </div>
                        </div>
                      ) : (
                        <div
                          data-testid="qq-group-feed-msg-inbound"
                          className="flex items-start gap-2.5"
                        >
                          <div
                            className={cn(
                              "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold shadow-2xs",
                              entry.isOwner
                                ? "border-emerald-500/45 bg-emerald-500/16 text-emerald-600 dark:text-emerald-300"
                                : "border-border/75 bg-card/90 text-muted-foreground",
                            )}
                          >
                            {entry.senderName.slice(0, 1).toUpperCase()}
                          </div>

                          <div className="flex max-w-[78%] flex-col items-start gap-1">
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                              <span className="font-medium text-foreground">
                                {entry.senderName}
                              </span>
                              <span className="font-mono text-[10px] opacity-80">
                                {entry.senderId}
                              </span>
                              {entry.isOwner ? (
                                <Badge size="sm" variant="success" className="gap-0.5">
                                  <CheckCircle2Icon className="size-2.5" />
                                  主人
                                </Badge>
                              ) : entry.senderRole === "owner" ? (
                                <Badge size="sm" variant="outline">
                                  群主
                                </Badge>
                              ) : entry.senderRole === "admin" ? (
                                <Badge size="sm" variant="outline">
                                  管理员
                                </Badge>
                              ) : null}
                              {outcomeMeta ? (
                                <Badge size="sm" variant={outcomeMeta.variant}>
                                  {outcomeMeta.label}
                                </Badge>
                              ) : null}
                              <span className="font-mono text-[10px] tabular-nums opacity-80">
                                {formatDetailedTime(entry.timestamp)}
                              </span>
                            </div>

                            <div
                              data-pmx-work-panel-card="1"
                              className={cn(
                                "rounded-2xl rounded-tl-sm border px-3.5 py-2.5 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground shadow-xs",
                                entry.isOwner
                                  ? "border-emerald-500/35 bg-emerald-500/10"
                                  : "border-border/70 bg-card/90 dark:bg-card/82",
                              )}
                            >
                              <RichQqMessageBody
                                text={entry.text}
                                botQqId={botQqId}
                                botName={botDisplayName}
                                isOutbound={false}
                              />
                            </div>

                            {entry.mediaTags && entry.mediaTags.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {entry.mediaTags.map((tag) => (
                                  <Badge
                                    key={tag}
                                    size="sm"
                                    variant="outline"
                                    className="text-[10px]"
                                  >
                                    {tag}
                                  </Badge>
                                ))}
                              </div>
                            ) : null}

                            {entry.detail ? (
                              entry.outcome === "error" ? (
                                <div className="mt-0.5 flex flex-wrap items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                                  <AlertTriangleIcon className="size-3.5 shrink-0" />
                                  <span className="min-w-0 flex-1 break-all">{entry.detail}</span>
                                  {entry.detail.includes("AGY_MULTI_USER_FORBIDDEN") ||
                                  entry.detail.includes("EXTERNAL_SUBSCRIPTION") ? (
                                    <Button
                                      type="button"
                                      size="xs"
                                      variant="outline"
                                      onClick={openChiefMemorySettings}
                                    >
                                      查看合规设置
                                    </Button>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-md bg-muted/55 px-2 py-0.5 text-[10.5px] text-muted-foreground">
                                  {entry.detail}
                                </span>
                              )
                            ) : null}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Floating Composer-Style Owner Manual Send Bar */}
          <div className="flex-none border-t border-border/55 px-4 py-3 md:px-6">
            <div
              data-pmx-work-panel-control="1"
              className="mx-auto flex w-full max-w-4xl items-center gap-2 rounded-2xl border border-border/75 bg-card/88 px-3 py-1.5 shadow-sm transition-colors focus-within:border-primary/50"
            >
              <ChiefSecretaryAvatar
                size={22}
                alt={botDisplayName}
                avatarRevision={chiefAvatar.revision}
              />
              <Input
                data-testid="qq-group-feed-manual-input"
                value={draftMessage}
                disabled={!selectedGroupId || sending}
                onChange={(e) => setDraftMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleManualSend();
                  }
                }}
                placeholder={
                  selectedGroupId
                    ? `以 ${botDisplayName} 身份向群 ${activeGroup?.groupName || selectedGroupId} 发送消息（Enter 发送）…`
                    : "请先在左侧选择授权群"
                }
                className="h-8 flex-1 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
              />
              <Button
                type="button"
                size="xs"
                disabled={!selectedGroupId || !draftMessage.trim() || sending}
                onClick={() => void handleManualSend()}
                className="shrink-0 rounded-xl px-3"
              >
                {sending ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <SendIcon className="size-3.5" />
                )}
                发送
              </Button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );

  if (!standalone) {
    return monitorSurface;
  }

  return (
    <SidebarInset className="h-dvh min-w-0 flex-1 overflow-hidden">
      <PrismuxStageFrame
        glassZone="workPanels"
        rightPanelOpen={topbarPortal.standaloneRightPanelOpen}
      >
        {monitorSurface}
      </PrismuxStageFrame>
    </SidebarInset>
  );
});
