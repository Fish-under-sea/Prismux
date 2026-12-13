/* oxlint-disable prismux/no-untranslated-copy -- Prismux QQBOT live group chat monitor view (standalone workbench + embedded plugin tab) */
import { useNavigate } from "@tanstack/react-router";
import {
  CheckCircle2Icon,
  Loader2Icon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Settings2Icon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { ChiefSecretaryAvatar, useChiefAvatarSrc } from "../ChiefSecretaryAvatar";
import { ContinuityPillGroup } from "../motion/ContinuityMotion";
import { useOptionalPrismuxRuntime } from "../PrismuxRuntimeProvider";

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
        second: "2-digit",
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
      return { label: "非指定人员 · 已跳过", variant: "outline" };
    case "skipped_no_trigger":
      return { label: "仅记录 · 未触发", variant: "outline" };
    case "skipped_cooldown":
      return { label: "冷却保护跳过", variant: "outline" };
    case "skipped_quiet_hours":
      return { label: "夜间静音拦截", variant: "outline" };
    case "skipped_blacklisted_bot":
      return { label: "防互回黑名单", variant: "outline" };
    case "skipped_stale_cancel":
      return { label: "话题滚动取消", variant: "outline" };
    case "skipped_rate_limit":
      return { label: "反风控频控拦截", variant: "warning" };
    case "silent":
      return { label: "自主潜水 [SILENT]", variant: "outline" };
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

export const QqGroupLiveMonitorView = memo(function QqGroupLiveMonitorView({
  standalone = false,
  daemonRequestJson: daemonRequestJsonProp,
  initialGroupId,
}: QqGroupLiveMonitorViewProps) {
  const navigate = useNavigate();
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
  const [selectedGroupId, setSelectedGroupId] = useState<string>(initialGroupId ?? "");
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
        }>(`${API_BASE}/group-feed/groups`);
        const list = Array.isArray(res?.groups) ? res.groups : [];
        setGroups(list);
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

  return (
    <div
      data-testid="qq-group-live-monitor"
      className={cn(
        "flex min-h-0 flex-col",
        standalone
          ? "h-full w-full px-4 py-3 md:px-6 md:py-4"
          : "h-[560px] w-full rounded-xl border border-border/60 bg-background/45",
      )}
    >
      {/* Top Header */}
      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2.5",
          standalone
            ? "mb-3 rounded-2xl border border-border/65 bg-card/80 px-4 py-3 [[data-pmx-glass='1']_&]:bg-card/68"
            : "border-b border-border/60 px-3.5 py-2.5",
        )}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <MessageSquareIcon className="size-4 text-primary" />
            <span className="text-sm font-semibold text-foreground">QQ 群聊实况监视台</span>
            <Badge variant="outline" size="sm" className="gap-1">
              <ShieldCheckIcon className="size-3 text-emerald-400" />
              {selectedGroupId
                ? `social/qq-group-${selectedGroupId} · 沙箱物理隔离`
                : "群聊物理沙箱隔离"}
            </Badge>
          </div>
          <p className="text-[11px] text-muted-foreground">
            透明查看授权 QQ
            群入站消息、指定回复人员拦截/俏皮婉拒决策与机器人全路径出站回复，彻底告别黑箱。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant={autoRefresh ? "secondary" : "outline"}
            onClick={() => setAutoRefresh((prev) => !prev)}
            title={autoRefresh ? "暂停 3 秒自动刷新" : "开启 3 秒自动刷新"}
          >
            {autoRefresh ? (
              <>
                <PauseIcon className="size-3 text-emerald-400" />
                实时同步中
              </>
            ) : (
              <>
                <PlayIcon className="size-3" />
                已暂停刷新
              </>
            )}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loadingGroups || loadingMessages}
            onClick={() => {
              void loadGroups(false);
              if (selectedGroupId) void loadMessages(selectedGroupId, filter, false);
            }}
          >
            <RefreshCwIcon
              className={cn("size-3", (loadingGroups || loadingMessages) && "animate-spin")}
            />
            刷新
          </Button>
          {standalone ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={openQqGovernanceSettings}
            >
              <Settings2Icon className="size-3" />
              治理与白名单设置
            </Button>
          ) : null}
        </div>
      </div>

      {pluginUnavailableReason ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/45 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-foreground">
          <span>无法读取 QQ 群聊实况：{pluginUnavailableReason}</span>
          {standalone ? (
            <Button size="xs" variant="warning-outline" onClick={openQqGovernanceSettings}>
              前往检查 QQBOT 插件
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Main 2-Pane IM Body */}
      <div
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden md:grid-cols-12",
          standalone ? "" : "p-3",
        )}
      >
        {/* Left Group Selector List */}
        <aside className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/60 bg-card/70 md:col-span-4 lg:col-span-3 [[data-pmx-glass='1']_&]:bg-card/55">
          <div className="flex items-center justify-between border-b border-border/55 px-3 py-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <UsersIcon className="size-3.5 text-primary" />
              授权群列表 ({groups.length})
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5 space-y-1">
            {groups.length === 0 ? (
              <div className="px-2.5 py-6 text-center text-xs text-muted-foreground">
                暂无授权 QQ 群。请先在 QQBOT 插件中配置授权群号白名单。
              </div>
            ) : (
              groups.map((grp) => {
                const isSelected = grp.groupId === selectedGroupId;
                return (
                  <button
                    key={grp.groupId}
                    type="button"
                    data-testid={`qq-group-feed-item-${grp.groupId}`}
                    onClick={() => setSelectedGroupId(grp.groupId)}
                    className={cn(
                      "flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      isSelected
                        ? "border-primary/45 bg-primary/12 text-foreground"
                        : "border-transparent bg-background/35 text-muted-foreground hover:border-border/60 hover:bg-background/70 hover:text-foreground",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {grp.groupName ? grp.groupName : `群 ${grp.groupId}`}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {formatShortTime(grp.lastMessageAt) || `${grp.messageCount} 条`}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-1.5 text-[10.5px]">
                      <span className="truncate font-mono text-muted-foreground">
                        {grp.groupId}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {grp.messageCount} 消息 · {grp.repliedCount} 回复
                      </span>
                    </div>
                    {grp.lastPreview ? (
                      <div className="truncate text-[11px] text-muted-foreground/90">
                        {grp.lastSenderName ? `${grp.lastSenderName}: ` : ""}
                        {grp.lastPreview}
                      </div>
                    ) : (
                      <div className="text-[10.5px] italic text-muted-foreground/65">
                        等待群消息流入…
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Live Chat Stream + Optional Manual Send Bar */}
        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/60 bg-card/70 md:col-span-8 lg:col-span-9 [[data-pmx-glass='1']_&]:bg-card/55">
          {/* Stream Filter & Search Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/55 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <ContinuityPillGroup
                ariaLabel="群聊消息筛选"
                size="sm"
                value={filter}
                onChange={(next) => setFilter(next)}
                options={[
                  { id: "all", label: "全部消息" },
                  { id: "replies", label: "仅互动与回复" },
                  { id: "skipped", label: "仅跳过/拦截" },
                ]}
              />
              {activeGroup ? (
                <span className="hidden font-mono text-[11px] text-muted-foreground lg:inline">
                  {activeGroup.groupName
                    ? `${activeGroup.groupName} (${activeGroup.groupId})`
                    : `群 ${activeGroup.groupId}`}
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5">
              <div className="relative w-40 sm:w-48">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="筛选发言/QQ/原因…"
                  className="h-7 pl-6 text-[11px]"
                />
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                disabled={!selectedGroupId || clearing || messages.length === 0}
                onClick={() => void handleClearCurrentGroup()}
                title="清空当前群的本地实况记录（不影响群记忆）"
              >
                <Trash2Icon className="size-3" />
                清空视图
              </Button>
            </div>
          </div>

          {/* Chat Bubbles Container */}
          <div
            ref={feedScrollRef}
            data-testid="qq-group-feed-timeline"
            className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3"
          >
            {!selectedGroupId ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                请先在左侧选择一个授权 QQ 群查看实况。
              </div>
            ) : loadingMessages && visibleMessages.length === 0 ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2Icon className="size-4 animate-spin text-primary" />
                正在加载群聊实况…
              </div>
            ) : visibleMessages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center text-xs text-muted-foreground">
                <SparklesIcon className="size-5 text-primary/70" />
                <span>当前筛选条件下暂无群聊消息。</span>
                <span className="text-[11px] text-muted-foreground/80">
                  群里有新消息进来时，这里会在 3 秒内自动呈现原文、触发判定与机器人回复。
                </span>
              </div>
            ) : (
              visibleMessages.map((entry) => {
                const isOutbound = entry.direction === "outbound";
                const outcomeMeta = !isOutbound
                  ? resolveOutcomeMeta(entry.outcome, entry.triggerReason)
                  : null;

                if (isOutbound) {
                  return (
                    <div
                      key={entry.id}
                      data-testid="qq-group-feed-msg-outbound"
                      className="flex items-start justify-end gap-2"
                    >
                      <div className="flex max-w-[82%] flex-col items-end gap-1">
                        <div className="flex flex-wrap items-center justify-end gap-1.5 text-[10.5px] text-muted-foreground">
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
                          <span className="font-medium text-foreground">{entry.senderName}</span>
                          <span className="font-mono text-[10px]">
                            {formatShortTime(entry.timestamp)}
                          </span>
                        </div>
                        <div className="rounded-2xl rounded-tr-sm border border-primary/35 bg-primary/14 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                          {entry.text}
                        </div>
                        {entry.mediaTags && entry.mediaTags.length > 0 ? (
                          <div className="flex flex-wrap justify-end gap-1">
                            {entry.mediaTags.map((tag) => (
                              <Badge key={tag} size="sm" variant="outline" className="text-[10px]">
                                {tag}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      <div className="mt-0.5 shrink-0">
                        <ChiefSecretaryAvatar
                          size={24}
                          alt={entry.senderName}
                          avatarRevision={chiefAvatar.revision}
                        />
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={entry.id}
                    data-testid="qq-group-feed-msg-inbound"
                    className="flex items-start gap-2"
                  >
                    <div
                      className={cn(
                        "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold",
                        entry.isOwner
                          ? "border-emerald-400/55 bg-emerald-500/15 text-emerald-400"
                          : "border-border/70 bg-background/70 text-muted-foreground",
                      )}
                    >
                      {entry.senderName.slice(0, 1).toUpperCase()}
                    </div>
                    <div className="flex max-w-[82%] flex-col items-start gap-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                        <span className="font-medium text-foreground">{entry.senderName}</span>
                        <span className="font-mono text-[10px]">QQ:{entry.senderId}</span>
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
                        <span className="font-mono text-[10px]">
                          {formatShortTime(entry.timestamp)}
                        </span>
                      </div>
                      <div
                        className={cn(
                          "rounded-2xl rounded-tl-sm border px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground",
                          entry.isOwner
                            ? "border-emerald-500/35 bg-emerald-500/8"
                            : "border-border/65 bg-background/75",
                        )}
                      >
                        {entry.text}
                      </div>
                      {entry.mediaTags && entry.mediaTags.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {entry.mediaTags.map((tag) => (
                            <Badge key={tag} size="sm" variant="outline" className="text-[10px]">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                      {entry.detail ? (
                        <span className="text-[10.5px] text-muted-foreground">{entry.detail}</span>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Bottom Manual Send Bar (Owner Desktop Only) */}
          <div className="border-t border-border/55 bg-background/45 px-3 py-2">
            <div className="flex items-center gap-2">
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
                    ? `以机器人身份向群 ${selectedGroupId} 发一条消息（Enter 发送）…`
                    : "请先选择授权群"
                }
                className="h-8 flex-1 text-xs"
              />
              <Button
                type="button"
                size="sm"
                disabled={!selectedGroupId || !draftMessage.trim() || sending}
                onClick={() => void handleManualSend()}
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
});
