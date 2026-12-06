import {
  AlertTriangleIcon,
  ArchiveIcon,
  CheckCircle2Icon,
  CheckSquareIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  DatabaseIcon,
  HistoryIcon,
  Loader2Icon,
  MessageSquareIcon,
  MoonStarIcon,
  PlayCircleIcon,
  RefreshCwIcon,
  SearchIcon,
  Settings2Icon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";

import { SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import type {
  DaemonChiefDreamMode,
  DaemonChiefDreamMutateResponse,
  DaemonChiefDreamPolicyDto,
  DaemonChiefDreamStatusResponse,
  DaemonChiefSessionArchiveReason,
  DaemonChiefSessionDetailDto,
  DaemonChiefSessionDetailResponse,
  DaemonChiefSessionListResponse,
  DaemonChiefSessionMutateResponse,
  DaemonChiefSessionPolicyDto,
  DaemonChiefSessionRoutingMode,
  DaemonChiefSessionSource,
  DaemonChiefSessionStatus,
  DaemonChiefSessionStorageSummaryDto,
  DaemonChiefSessionSummaryDto,
  PrismuxDaemonClient,
} from "../daemonClient";

export interface ChiefSessionManagerSectionProps {
  readonly daemon: Pick<PrismuxDaemonClient, "requestJson">;
  readonly refreshTick: number;
  readonly onRender?: (() => void) | undefined;
  readonly onMemoryChanged?: (() => void) | undefined;
  readonly onError?: ((message: string | null) => void) | undefined;
  readonly onStatus?: ((message: string | null) => void) | undefined;
}

const SOURCE_META: Readonly<
  Record<
    DaemonChiefSessionSource,
    {
      readonly label: string;
      readonly variant: "info" | "success" | "warning" | "secondary" | "outline";
    }
  >
> = {
  chief_direct: { label: "离线降级", variant: "info" },
  qq_private: { label: "QQ 私聊", variant: "success" },
  qq_group: { label: "QQ 群聊", variant: "warning" },
  email: { label: "邮件", variant: "info" },
  obsidian_import: { label: "Obsidian", variant: "secondary" },
  overnight_factory: { label: "夜间工场", variant: "outline" },
  dispatch_task: { label: "任务派发", variant: "outline" },
  chief_dream: { label: "做梦", variant: "secondary" },
};

const ISOLATED_SOURCE_FILTERS: ReadonlyArray<{
  readonly value: "all" | DaemonChiefSessionSource;
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "qq_group", label: "QQ 群聊" },
  { value: "obsidian_import", label: "Obsidian" },
  { value: "overnight_factory", label: "夜间工场" },
  { value: "dispatch_task", label: "任务派发" },
  { value: "chief_dream", label: "做梦" },
  { value: "qq_private", label: "私聊降级" },
  { value: "chief_direct", label: "主线降级" },
];

const ROUTED_SOURCE_FILTERS: ReadonlyArray<{
  readonly value: "all" | DaemonChiefSessionSource;
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "email", label: "邮件" },
  { value: "qq_private", label: "QQ 私聊" },
];

const ALL_SOURCE_FILTERS: ReadonlyArray<{
  readonly value: "all" | DaemonChiefSessionSource;
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "qq_group", label: "QQ 群聊" },
  { value: "email", label: "邮件" },
  { value: "obsidian_import", label: "Obsidian" },
  { value: "overnight_factory", label: "夜间工场" },
  { value: "dispatch_task", label: "任务派发" },
  { value: "chief_dream", label: "做梦" },
  { value: "qq_private", label: "QQ 私聊" },
  { value: "chief_direct", label: "离线降级" },
];

const ARCHIVE_REASON_LABELS: Readonly<Record<DaemonChiefSessionArchiveReason, string>> = {
  token_limit: "达到单会话 Token 上限",
  turn_limit: "达到最大轮次",
  size_limit: "达到单会话体积上限",
  idle_timeout: "空闲超时自动归档",
  quota_pressure: "本地磁盘空间清理",
  provider_switch: "主秘书引擎切换",
  manual: "手动归档",
  completed: "任务完成",
};

const SINGLE_SESSION_TOKEN_PRESETS_M = [100, 300, 500, 1000] as const;
const DEFAULT_DREAM_POLICY: DaemonChiefDreamPolicyDto = {
  mode: "nightly",
  nightlyTime: "04:00",
  activeWindowStart: "08:00",
  activeWindowEnd: "23:00",
  idleTriggerMinutes: 45,
  idleCooldownMinutes: 180,
};

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return "0";
  }
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)}K`;
  }
  return String(Math.round(tokens));
}

function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return "—";
  }
  try {
    return new Date(ms).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ms);
  }
}

export const ChiefSessionManagerSection = memo(function ChiefSessionManagerSection({
  daemon,
  refreshTick,
  onRender,
  onMemoryChanged,
  onError,
  onStatus,
}: ChiefSessionManagerSectionProps) {
  onRender?.();

  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<DaemonChiefSessionSummaryDto[]>([]);
  const [storage, setStorage] = useState<DaemonChiefSessionStorageSummaryDto | null>(null);
  const [policy, setPolicy] = useState<DaemonChiefSessionPolicyDto | null>(null);
  const [policyDraft, setPolicyDraft] = useState<DaemonChiefSessionPolicyDto | null>(null);
  const [showPolicyPanel, setShowPolicyPanel] = useState(false);

  const [dreamStatus, setDreamStatus] = useState<DaemonChiefDreamStatusResponse | null>(null);
  const [dreamDraft, setDreamDraft] = useState<DaemonChiefDreamPolicyDto>(DEFAULT_DREAM_POLICY);

  const [routingFilter, setRoutingFilter] = useState<"all" | DaemonChiefSessionRoutingMode>(
    "isolated_session",
  );
  const [statusFilter, setStatusFilter] = useState<"all" | DaemonChiefSessionStatus>("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | DaemonChiefSessionSource>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<Record<string, DaemonChiefSessionDetailDto>>({});
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  const loadSessionsAndDream = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const qs = new URLSearchParams();
      if (routingFilter !== "all") qs.set("routingMode", routingFilter);
      if (statusFilter !== "all") qs.set("status", statusFilter);
      if (sourceFilter !== "all") qs.set("source", sourceFilter);
      if (searchQuery.trim().length > 0) qs.set("q", searchQuery.trim());
      qs.set("limit", "200");

      const [res, dreamRes] = await Promise.all([
        daemon.requestJson<DaemonChiefSessionListResponse>(`/v1/chief/sessions?${qs.toString()}`),
        daemon.requestJson<DaemonChiefDreamStatusResponse>("/v1/chief/dream").catch(() => null),
      ]);

      const nextSessions = Array.isArray(res?.sessions) ? res.sessions : [];
      setSessions(nextSessions);
      if (res?.storage) {
        setStorage(res.storage);
      }
      if (res?.policy) {
        setPolicy(res.policy);
        setPolicyDraft((prev) => prev ?? res.policy);
      }
      if (dreamRes?.policy) {
        setDreamStatus(dreamRes);
        setDreamDraft((prev) => (prev === DEFAULT_DREAM_POLICY ? dreamRes.policy : prev));
      } else if (res?.policy?.dream) {
        setDreamDraft((prev) => (prev === DEFAULT_DREAM_POLICY ? res.policy.dream : prev));
      }
      setSelectedIds((prev) => {
        if (prev.size === 0) return prev;
        const valid = new Set(nextSessions.map((item) => item.id));
        const next = new Set<string>();
        for (const id of prev) {
          if (valid.has(id)) next.add(id);
        }
        return next;
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(`加载秘书会话列表失败：${message}`);
      onError?.(message);
    } finally {
      setLoading(false);
    }
  }, [daemon, onError, routingFilter, searchQuery, sourceFilter, statusFilter]);

  useEffect(() => {
    void loadSessionsAndDream();
  }, [loadSessionsAndDream, refreshTick]);

  const handleToggleExpand = useCallback(
    async (sessionId: string) => {
      if (expandedId === sessionId) {
        setExpandedId(null);
        return;
      }
      setExpandedId(sessionId);
      setLoadingDetailId(sessionId);
      try {
        const res = await daemon.requestJson<DaemonChiefSessionDetailResponse>(
          `/v1/chief/sessions/${encodeURIComponent(sessionId)}`,
        );
        if (res?.session) {
          setDetailsById((prev) => ({ ...prev, [sessionId]: res.session }));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLocalError(`加载会话详情失败：${message}`);
        onError?.(message);
      } finally {
        setLoadingDetailId((cur) => (cur === sessionId ? null : cur));
      }
    },
    [daemon, expandedId, onError],
  );

  const handleToggleSelect = useCallback((sessionId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  }, []);

  const handleSelectAllVisible = useCallback(() => {
    setSelectedIds((prev) => {
      if (sessions.length > 0 && prev.size === sessions.length) {
        return new Set();
      }
      return new Set(sessions.map((item) => item.id));
    });
  }, [sessions]);

  const handleArchiveOrActivate = useCallback(
    async (session: DaemonChiefSessionSummaryDto) => {
      const action = session.status === "active" ? "archive" : "activate";
      setBusyAction(`${action}:${session.id}`);
      setLocalError(null);
      try {
        await daemon.requestJson<DaemonChiefSessionMutateResponse>(
          `/v1/chief/sessions/${encodeURIComponent(session.id)}/${action}`,
          { method: "POST" },
        );
        onStatus?.(
          action === "archive"
            ? `已归档会话「${session.title}」并自然提纯长期记忆。`
            : `已重新激活会话「${session.title}」，后续同域对话将继续复用其上下文。`,
        );
        if (action === "archive") {
          onMemoryChanged?.();
        }
        await loadSessionsAndDream();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLocalError(message);
        onError?.(message);
      } finally {
        setBusyAction(null);
      }
    },
    [daemon, loadSessionsAndDream, onError, onMemoryChanged, onStatus],
  );

  const handleDeleteSingle = useCallback(
    async (session: DaemonChiefSessionSummaryDto) => {
      setBusyAction(`delete:${session.id}`);
      setLocalError(null);
      try {
        await daemon.requestJson<DaemonChiefSessionMutateResponse>(
          `/v1/chief/sessions/${encodeURIComponent(session.id)}`,
          { method: "DELETE" },
        );
        if (expandedId === session.id) {
          setExpandedId(null);
        }
        onStatus?.(`已永久删除会话「${session.title}」。`);
        await loadSessionsAndDream();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLocalError(message);
        onError?.(message);
      } finally {
        setBusyAction(null);
      }
    },
    [daemon, expandedId, loadSessionsAndDream, onError, onStatus],
  );

  const handleBatchDelete = useCallback(
    async (mode: "selected" | "archived") => {
      if (mode === "selected" && selectedIds.size === 0) return;
      setBusyAction(`batch:${mode}`);
      setLocalError(null);
      try {
        const payload =
          mode === "selected" ? { ids: Array.from(selectedIds) } : { scope: "archived" as const };
        const res = await daemon.requestJson<DaemonChiefSessionMutateResponse>(
          "/v1/chief/sessions/batch-delete",
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        );
        setSelectedIds(new Set());
        if (expandedId && (mode === "archived" || selectedIds.has(expandedId))) {
          setExpandedId(null);
        }
        const freedBytes = typeof res?.freedBytes === "number" ? res.freedBytes : 0;
        const count = typeof res?.deletedCount === "number" ? res.deletedCount : 0;
        onStatus?.(
          count > 0
            ? `已清理 ${count} 个会话，释放本地存储 ${formatByteCount(freedBytes)}。`
            : "当前没有符合清理条件的会话。",
        );
        await loadSessionsAndDream();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLocalError(message);
        onError?.(message);
      } finally {
        setBusyAction(null);
      }
    },
    [daemon, expandedId, loadSessionsAndDream, onError, onStatus, selectedIds],
  );

  const handleManualCleanup = useCallback(async () => {
    setBusyAction("cleanup");
    setLocalError(null);
    try {
      const res = await daemon.requestJson<DaemonChiefSessionMutateResponse>(
        "/v1/chief/sessions/cleanup",
        { method: "POST" },
      );
      const sweep = res?.sweep;
      if (sweep) {
        onStatus?.(
          `定期清理执行完成：归档 ${sweep.archivedCount} 个活跃会话、清除 ${sweep.purgedCount} 个超期/超额归档（释放 ${formatByteCount(sweep.freedBytes)}，自然提纯记忆 ${sweep.memoryNotesDistilled} 条）。`,
        );
        if (sweep.memoryNotesDistilled > 0) {
          onMemoryChanged?.();
        }
      } else {
        onStatus?.("已完成一次主秘书会话自动清理。");
      }
      await loadSessionsAndDream();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(message);
      onError?.(message);
    } finally {
      setBusyAction(null);
    }
  }, [daemon, loadSessionsAndDream, onError, onMemoryChanged, onStatus]);

  const handleSavePolicy = useCallback(async () => {
    if (!policyDraft) return;
    setBusyAction("save-policy");
    setLocalError(null);
    try {
      const res = await daemon.requestJson<DaemonChiefSessionMutateResponse>(
        "/v1/chief/sessions/policy",
        {
          method: "PUT",
          body: JSON.stringify({
            ...policyDraft,
            dream: dreamDraft,
          }),
        },
      );
      if (res?.policy) {
        setPolicy(res.policy);
        setPolicyDraft(res.policy);
        if (res.policy.dream) {
          setDreamDraft(res.policy.dream);
        }
      }
      if (res?.storage) {
        setStorage(res.storage);
      }
      onStatus?.(
        `已更新主秘书会话策略：单会话轮转阈值 ${formatTokenCount(res?.policy?.maxSessionTokens ?? policyDraft.maxSessionTokens)} tokens，归档保留 ${res?.policy?.archiveRetentionDays ?? policyDraft.archiveRetentionDays} 天 / 最多 ${res?.policy?.maxArchivedSessions ?? policyDraft.maxArchivedSessions} 条 / ${res?.policy?.maxTotalStorageMb ?? policyDraft.maxTotalStorageMb} MB。`,
      );
      await loadSessionsAndDream();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(`保存策略失败：${message}`);
      onError?.(message);
    } finally {
      setBusyAction(null);
    }
  }, [daemon, dreamDraft, loadSessionsAndDream, onError, onStatus, policyDraft]);

  const handleSaveDreamPolicy = useCallback(
    async (nextPolicy: DaemonChiefDreamPolicyDto) => {
      setBusyAction("save-dream");
      setLocalError(null);
      try {
        const res = await daemon.requestJson<DaemonChiefDreamMutateResponse>(
          "/v1/chief/dream/policy",
          {
            method: "PUT",
            body: JSON.stringify(nextPolicy),
          },
        );
        if (res?.policy) {
          setDreamDraft(res.policy);
        }
        if (res?.status) {
          setDreamStatus(res.status);
        }
        const modeDesc =
          nextPolicy.mode === "nightly"
            ? `每晚 ${nextPolicy.nightlyTime} 定时做梦`
            : nextPolicy.mode === "idle"
              ? `激活时段 ${nextPolicy.activeWindowStart}–${nextPolicy.activeWindowEnd} 空闲满 ${nextPolicy.idleTriggerMinutes} 分钟后做梦`
              : "已关闭自动做梦";
        onStatus?.(`已保存主秘书做梦策略：${modeDesc}。`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLocalError(`保存做梦策略失败：${message}`);
        onError?.(message);
      } finally {
        setBusyAction(null);
      }
    },
    [daemon, onError, onStatus],
  );

  const handleRunDreamNow = useCallback(async () => {
    setBusyAction("run-dream");
    setLocalError(null);
    try {
      const res = await daemon.requestJson<DaemonChiefDreamMutateResponse>("/v1/chief/dream/run", {
        method: "POST",
      });
      if (res?.status) {
        setDreamStatus(res.status);
      }
      if (res?.report) {
        onStatus?.(`主秘书做梦整理完成：${res.report.summary}`);
        if (
          res.report.cleanedEntries > 0 ||
          res.report.mergedClusters > 0 ||
          res.report.removedNoiseEntries > 0
        ) {
          onMemoryChanged?.();
        }
      } else {
        onStatus?.("已完成一次主秘书记忆做梦整理。");
      }
      await loadSessionsAndDream();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(`执行做梦整理失败：${message}`);
      onError?.(message);
    } finally {
      setBusyAction(null);
    }
  }, [daemon, loadSessionsAndDream, onError, onMemoryChanged, onStatus]);

  const archiveDiskPercent = useMemo(() => {
    if (!storage) return 0;
    return Math.min(100, Math.max(0, Math.round(storage.usagePercent ?? 0)));
  }, [storage]);

  const effectiveSingleSessionLimit =
    policy?.maxSessionTokens ?? storage?.singleSessionTokenLimit ?? 300_000_000;
  const lastDreamReport = dreamStatus?.lastReport ?? null;

  return (
    <SettingsSection id="prismux-chief-sessions" title="秘书会话管理、记忆直记与做梦整理">
      <div data-pmx-chief-sessions-section="" className="space-y-4 px-4 py-4">
        {/* 1. Top Session Lifecycle & Archive Pool Overview */}
        <div className="rounded-xl border border-border/60 bg-foreground/[0.025] p-3.5 dark:bg-white/[0.03]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <HistoryIcon className="size-4 text-primary" />
                <span className="text-xs font-semibold text-foreground">后台会话与归档池</span>
                <Badge variant="info" className="font-mono text-[10.5px]">
                  <ZapIcon className="mr-0.5 size-3" />
                  缓存复用 {storage?.totalCacheReuseHits ?? 0} 次
                </Badge>
                {policy?.autoRememberExplicitIntent !== false ? (
                  <Badge variant="success" className="text-[10.5px]">
                    自动直记
                  </Badge>
                ) : null}
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                仅统计未落入主秘书的后台与隔离会话；主秘书主对话及已汇入队列的 QQ
                私聊、授权邮件由主线程承载，不计入本池配额。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-pmx-chief-sessions-policy-toggle=""
                onClick={() => setShowPolicyPanel((prev) => !prev)}
              >
                <Settings2Icon className="size-3.5" />
                会话策略
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-pmx-chief-sessions-cleanup-btn=""
                disabled={busyAction !== null}
                onClick={() => {
                  void handleManualCleanup();
                }}
              >
                {busyAction === "cleanup" ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <SparklesIcon className="size-3.5" />
                )}
                立即清理
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loading || busyAction !== null}
                onClick={() => {
                  void loadSessionsAndDream();
                }}
              >
                <RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
                刷新
              </Button>
            </div>
          </div>

          <div className="mt-3 grid gap-2.5 sm:grid-cols-4">
            <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2 sm:col-span-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-muted-foreground">
                  归档池本地占用（按保留天数 / 条数 / 磁盘治理）
                </span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {formatByteCount(storage?.totalBytes ?? 0)} / {policy?.maxTotalStorageMb ?? 500}{" "}
                  MB （{archiveDiskPercent}%）
                </span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                <div
                  className={
                    archiveDiskPercent >= 90
                      ? "h-full rounded-full bg-rose-500 transition-all"
                      : archiveDiskPercent >= 70
                        ? "h-full rounded-full bg-amber-500 transition-all"
                        : "h-full rounded-full bg-emerald-500 transition-all"
                  }
                  style={{
                    width: `${Math.max(archiveDiskPercent > 0 ? 2 : 0, archiveDiskPercent)}%`,
                  }}
                />
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                <span>
                  归档 {storage?.archivedCount ?? 0} / {policy?.maxArchivedSessions ?? 200} 条 ·
                  保留 {policy?.archiveRetentionDays ?? 30} 天
                </span>
                <span>累计已处理 {formatTokenCount(storage?.totalTokens ?? 0)} tokens</span>
              </div>
            </div>

            <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">单会话轮转阈值</div>
              <div className="mt-1 font-mono text-base font-semibold tabular-nums text-foreground">
                {formatTokenCount(effectiveSingleSessionLimit)} tokens
              </div>
              <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                或 {policy?.maxSessionTurns ?? 200} 轮 / 空闲 {policy?.idleArchiveHours ?? 72}h
              </div>
            </div>

            <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">会话状态分布</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-base font-semibold tabular-nums text-foreground">
                  {storage?.activeCount ?? 0}
                </span>
                <span className="text-[11px] text-emerald-600 dark:text-emerald-400">活跃复用</span>
                <span className="text-muted-foreground">/</span>
                <span className="font-mono text-sm font-medium tabular-nums text-foreground">
                  {storage?.archivedCount ?? 0}
                </span>
                <span className="text-[11px] text-muted-foreground">已归档</span>
              </div>
              <div className="mt-0.5 text-[10.5px] text-muted-foreground">
                上次清理 {formatTimestamp(storage?.lastSweepAt)}
              </div>
            </div>
          </div>
        </div>

        {/* 2. Collapsible Session Lifecycle Policy Panel */}
        {showPolicyPanel && policyDraft ? (
          <div
            data-pmx-chief-sessions-policy-panel=""
            className="space-y-3 rounded-xl border border-primary/25 bg-primary/[0.03] p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                单会话阈值、意图直记与归档清理策略
              </span>
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Switch
                    size="sm"
                    checked={policyDraft.autoCleanupEnabled}
                    onCheckedChange={(checked) =>
                      setPolicyDraft((prev) =>
                        prev ? { ...prev, autoCleanupEnabled: Boolean(checked) } : prev,
                      )
                    }
                  />
                  <span>定期自动清理</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Switch
                    size="sm"
                    checked={policyDraft.autoRememberExplicitIntent}
                    onCheckedChange={(checked) =>
                      setPolicyDraft((prev) =>
                        prev ? { ...prev, autoRememberExplicitIntent: Boolean(checked) } : prev,
                      )
                    }
                  />
                  <span>识别强调意图直接记忆</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Switch
                    size="sm"
                    checked={policyDraft.distillMemoryOnArchive}
                    onCheckedChange={(checked) =>
                      setPolicyDraft((prev) =>
                        prev ? { ...prev, distillMemoryOnArchive: Boolean(checked) } : prev,
                      )
                    }
                  />
                  <span>归档前自然提纯记忆</span>
                </label>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1.5 rounded-lg border border-border/50 bg-background/60 p-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">
                    单会话累计 Token 轮转阈值（100M ~ 1000M）
                  </span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    当前 {formatTokenCount(policyDraft.maxSessionTokens)} tokens
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {SINGLE_SESSION_TOKEN_PRESETS_M.map((presetM) => {
                    const presetTokens = presetM * 1_000_000;
                    const active = policyDraft.maxSessionTokens === presetTokens;
                    return (
                      <Button
                        key={presetM}
                        type="button"
                        size="xs"
                        variant={active ? "default" : "outline"}
                        onClick={() =>
                          setPolicyDraft((prev) =>
                            prev ? { ...prev, maxSessionTokens: presetTokens } : prev,
                          )
                        }
                      >
                        {presetM}M
                      </Button>
                    );
                  })}
                  <Input
                    nativeInput
                    size="compact"
                    type="number"
                    min={100}
                    max={1000}
                    step={50}
                    className="w-24 font-mono"
                    value={String(Math.round(policyDraft.maxSessionTokens / 1_000_000))}
                    onChange={(event) => {
                      const valM = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(valM) && valM > 0) {
                        setPolicyDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                maxSessionTokens: Math.max(
                                  100_000_000,
                                  Math.min(1_000_000_000, valM * 1_000_000),
                                ),
                              }
                            : prev,
                        );
                      }
                    }}
                  />
                  <span className="text-[11px] text-muted-foreground">M tokens</span>
                </div>
                <p className="text-[10.5px] text-muted-foreground">
                  默认中性值 300M tokens；在阈值内持久复用同一会话与 KV
                  缓存，超阈值自动提纯记忆并归档切新。
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-border/50 bg-background/60 p-2.5">
                <label className="space-y-1 text-[11px] text-muted-foreground">
                  <span>归档保留天数</span>
                  <Input
                    nativeInput
                    size="compact"
                    type="number"
                    min={1}
                    max={365}
                    className="font-mono"
                    value={String(policyDraft.archiveRetentionDays)}
                    onChange={(event) => {
                      const val = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(val) && val > 0) {
                        setPolicyDraft((prev) =>
                          prev ? { ...prev, archiveRetentionDays: val } : prev,
                        );
                      }
                    }}
                  />
                </label>
                <label className="space-y-1 text-[11px] text-muted-foreground">
                  <span>最大归档条数</span>
                  <Input
                    nativeInput
                    size="compact"
                    type="number"
                    min={10}
                    max={2000}
                    className="font-mono"
                    value={String(policyDraft.maxArchivedSessions)}
                    onChange={(event) => {
                      const val = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(val) && val > 0) {
                        setPolicyDraft((prev) =>
                          prev ? { ...prev, maxArchivedSessions: val } : prev,
                        );
                      }
                    }}
                  />
                </label>
                <label className="space-y-1 text-[11px] text-muted-foreground">
                  <span>本地磁盘上限（MB）</span>
                  <Input
                    nativeInput
                    size="compact"
                    type="number"
                    min={50}
                    max={4096}
                    className="font-mono"
                    value={String(policyDraft.maxTotalStorageMb)}
                    onChange={(event) => {
                      const val = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(val) && val > 0) {
                        setPolicyDraft((prev) =>
                          prev ? { ...prev, maxTotalStorageMb: val } : prev,
                        );
                      }
                    }}
                  />
                </label>
                <label className="space-y-1 text-[11px] text-muted-foreground">
                  <span>单会话最大轮数 / 空闲归档(h)</span>
                  <div className="flex items-center gap-1.5">
                    <Input
                      nativeInput
                      size="compact"
                      type="number"
                      min={10}
                      max={2000}
                      className="font-mono"
                      value={String(policyDraft.maxSessionTurns)}
                      onChange={(event) => {
                        const val = Number.parseInt(event.target.value, 10);
                        if (Number.isFinite(val) && val > 0) {
                          setPolicyDraft((prev) =>
                            prev ? { ...prev, maxSessionTurns: val } : prev,
                          );
                        }
                      }}
                    />
                    <Input
                      nativeInput
                      size="compact"
                      type="number"
                      min={1}
                      max={720}
                      className="font-mono"
                      value={String(policyDraft.idleArchiveHours)}
                      onChange={(event) => {
                        const val = Number.parseInt(event.target.value, 10);
                        if (Number.isFinite(val) && val > 0) {
                          setPolicyDraft((prev) =>
                            prev ? { ...prev, idleArchiveHours: val } : prev,
                          );
                        }
                      }}
                    />
                  </div>
                </label>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  if (policy) setPolicyDraft(policy);
                  setShowPolicyPanel(false);
                }}
              >
                取消
              </Button>
              <Button
                type="button"
                size="xs"
                data-pmx-chief-sessions-save-policy=""
                disabled={busyAction !== null}
                onClick={() => {
                  void handleSavePolicy();
                }}
              >
                {busyAction === "save-policy" ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <CheckCircle2Icon className="size-3.5" />
                )}
                保存会话策略
              </Button>
            </div>
          </div>
        ) : null}

        {/* 3. Chief Memory Dreaming Card (Mutually Exclusive: Nightly OR Active-Window Idle) */}
        <div
          data-pmx-chief-dream-card=""
          className="space-y-3 rounded-xl border border-indigo-500/25 bg-indigo-500/[0.04] p-3.5 dark:bg-indigo-500/[0.06]"
        >
          <div className="flex flex-wrap items-start justify-between gap-2.5">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <MoonStarIcon className="size-4 text-indigo-500 dark:text-indigo-400" />
                <span className="text-xs font-semibold text-foreground">
                  主秘书「做梦」自动整理记忆线索与降噪
                </span>
                <Badge
                  variant={dreamDraft.mode === "off" ? "secondary" : "info"}
                  className="text-[10.5px]"
                >
                  {dreamDraft.mode === "nightly"
                    ? `每晚 ${dreamDraft.nightlyTime} 做梦`
                    : dreamDraft.mode === "idle"
                      ? `空闲 ${dreamDraft.idleTriggerMinutes} 分钟做梦`
                      : "自动做梦已关闭"}
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground">
                按隔离命名空间自动整理合并碎片记忆线索，并精准降噪三类问题：
                <strong className="font-medium text-foreground/90">废弃历史叙事</strong>、
                <strong className="font-medium text-foreground/90">纯负向约束</strong>、
                <strong className="font-medium text-foreground/90">机械格式脚手架</strong>
                。每晚定时与激活时段空闲做梦二选一启用。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-pmx-chief-dream-run-now=""
                disabled={busyAction !== null || dreamStatus?.running === true}
                onClick={() => {
                  void handleRunDreamNow();
                }}
              >
                {busyAction === "run-dream" || dreamStatus?.running ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <MoonStarIcon className="size-3.5" />
                )}
                立即做梦整理
              </Button>
              <Button
                type="button"
                size="xs"
                data-pmx-chief-dream-save=""
                disabled={busyAction !== null}
                onClick={() => {
                  void handleSaveDreamPolicy(dreamDraft);
                }}
              >
                {busyAction === "save-dream" ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <CheckCircle2Icon className="size-3.5" />
                )}
                保存做梦设置
              </Button>
            </div>
          </div>

          {/* Mutually-exclusive mode selector */}
          <div className="grid gap-2.5 md:grid-cols-3">
            {(
              [
                {
                  mode: "nightly" as DaemonChiefDreamMode,
                  title: "每晚定时做梦（推荐 · 默认）",
                  desc: "每天固定时刻自动整理记忆线索与降噪，默认凌晨 04:00",
                },
                {
                  mode: "idle" as DaemonChiefDreamMode,
                  title: "激活时段空闲做梦",
                  desc: "在指定活跃时段内，主秘书连续空闲满设定时长即自动做梦",
                },
                {
                  mode: "off" as DaemonChiefDreamMode,
                  title: "仅手动触发",
                  desc: "暂停自动排程，仅在点击「立即做梦整理」时运行",
                },
              ] as const
            ).map((opt) => {
              const selected = dreamDraft.mode === opt.mode;
              return (
                <button
                  key={opt.mode}
                  type="button"
                  data-pmx-chief-dream-mode={opt.mode}
                  onClick={() => setDreamDraft((prev) => ({ ...prev, mode: opt.mode }))}
                  className={`rounded-lg border p-2.5 text-left transition-colors ${
                    selected
                      ? "border-indigo-500/60 bg-indigo-500/12 text-foreground"
                      : "border-border/50 bg-background/50 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
                    <span>{opt.title}</span>
                    <span
                      className={`size-2 rounded-full ${
                        selected ? "bg-indigo-500" : "bg-foreground/20"
                      }`}
                    />
                  </div>
                  <p className="mt-1 text-[10.5px] leading-relaxed text-muted-foreground">
                    {opt.desc}
                  </p>
                </button>
              );
            })}
          </div>

          {dreamDraft.mode === "nightly" ? (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border/50 bg-background/60 px-3 py-2 text-xs">
              <span className="font-medium text-foreground">每晚做梦时间</span>
              <Input
                nativeInput
                size="compact"
                type="time"
                data-pmx-chief-dream-nightly-time=""
                className="w-28 font-mono"
                value={dreamDraft.nightlyTime}
                onChange={(event) =>
                  setDreamDraft((prev) => ({
                    ...prev,
                    nightlyTime: event.target.value || "04:00",
                  }))
                }
              />
              <span className="text-[11px] text-muted-foreground">
                到点后自动对各隔离记忆域执行去噪与线索合并（每天仅执行 1 次）。
              </span>
            </div>
          ) : dreamDraft.mode === "idle" ? (
            <div className="grid gap-2.5 rounded-lg border border-border/50 bg-background/60 p-2.5 sm:grid-cols-4">
              <label className="space-y-1 text-[11px] text-muted-foreground">
                <span>激活时段起</span>
                <Input
                  nativeInput
                  size="compact"
                  type="time"
                  data-pmx-chief-dream-window-start=""
                  className="font-mono"
                  value={dreamDraft.activeWindowStart}
                  onChange={(event) =>
                    setDreamDraft((prev) => ({
                      ...prev,
                      activeWindowStart: event.target.value || "08:00",
                    }))
                  }
                />
              </label>
              <label className="space-y-1 text-[11px] text-muted-foreground">
                <span>激活时段止</span>
                <Input
                  nativeInput
                  size="compact"
                  type="time"
                  data-pmx-chief-dream-window-end=""
                  className="font-mono"
                  value={dreamDraft.activeWindowEnd}
                  onChange={(event) =>
                    setDreamDraft((prev) => ({
                      ...prev,
                      activeWindowEnd: event.target.value || "23:00",
                    }))
                  }
                />
              </label>
              <label className="space-y-1 text-[11px] text-muted-foreground">
                <span>空闲多久触发（分钟）</span>
                <Input
                  nativeInput
                  size="compact"
                  type="number"
                  min={5}
                  max={480}
                  data-pmx-chief-dream-idle-minutes=""
                  className="font-mono"
                  value={String(dreamDraft.idleTriggerMinutes)}
                  onChange={(event) => {
                    const val = Number.parseInt(event.target.value, 10);
                    if (Number.isFinite(val) && val >= 5) {
                      setDreamDraft((prev) => ({ ...prev, idleTriggerMinutes: val }));
                    }
                  }}
                />
              </label>
              <label className="space-y-1 text-[11px] text-muted-foreground">
                <span>最小冷却间隔（分钟）</span>
                <Input
                  nativeInput
                  size="compact"
                  type="number"
                  min={15}
                  max={1440}
                  className="font-mono"
                  value={String(dreamDraft.idleCooldownMinutes)}
                  onChange={(event) => {
                    const val = Number.parseInt(event.target.value, 10);
                    if (Number.isFinite(val) && val >= 15) {
                      setDreamDraft((prev) => ({ ...prev, idleCooldownMinutes: val }));
                    }
                  }}
                />
              </label>
            </div>
          ) : null}

          {lastDreamReport ? (
            <div
              data-pmx-chief-dream-last-report=""
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-[11px]"
            >
              <span className="text-foreground/90">
                最近做梦（{formatTimestamp(lastDreamReport.completedAt)}）：
                {lastDreamReport.summary}
              </span>
              <span className="font-mono text-[10.5px] text-muted-foreground">
                废弃历史 {lastDreamReport.noiseCounts.obsoleteHistory} · 纯负向约束{" "}
                {lastDreamReport.noiseCounts.pureNegativeConstraint} · 机械脚手架{" "}
                {lastDreamReport.noiseCounts.mechanicalScaffold}
              </span>
            </div>
          ) : null}
        </div>

        {/* 4. Clean 2-Row Filter & Batch Toolbar */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2.5">
              {/* Calm segmented scope switch (no competing bright pills) */}
              <div
                data-pmx-chief-routing-tabs=""
                className="inline-flex items-center rounded-lg border border-border/60 bg-foreground/[0.035] p-0.5 dark:bg-white/[0.04]"
              >
                {(
                  [
                    {
                      value: "isolated_session",
                      label: "独立会话",
                      count: storage?.totalSessions ?? 0,
                      hint: "未落入主秘书的独立/隔离后台会话，纳入本池配额统计",
                    },
                    {
                      value: "chief_main_thread",
                      label: "主线留痕",
                      count: storage?.chiefMainRoutedCount ?? 0,
                      hint: "已汇入主秘书主对话的 QQ/邮件队列投递留痕，不计入本池配额",
                    },
                    {
                      value: "all",
                      label: "全部",
                      count: (storage?.totalSessions ?? 0) + (storage?.chiefMainRoutedCount ?? 0),
                      hint: "查看独立会话与主线队列留痕的全部记录",
                    },
                  ] as const
                ).map((scopeTab) => {
                  const active = routingFilter === scopeTab.value;
                  return (
                    <button
                      key={scopeTab.value}
                      type="button"
                      title={scopeTab.hint}
                      data-pmx-chief-routing-tab={scopeTab.value}
                      onClick={() => {
                        setRoutingFilter(scopeTab.value);
                        setSourceFilter("all");
                        if (scopeTab.value === "chief_main_thread") {
                          setStatusFilter("all");
                        }
                      }}
                      className={
                        active
                          ? "inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-background/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-xs ring-1 ring-border/60 transition-colors"
                          : "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                      }
                    >
                      <span>{scopeTab.label}</span>
                      <span
                        className={
                          active
                            ? "font-mono text-[10px] text-primary tabular-nums"
                            : "font-mono text-[10px] text-muted-foreground/75 tabular-nums"
                        }
                      >
                        {scopeTab.count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Subtle status filter (only relevant for isolated pool / all) */}
              {routingFilter !== "chief_main_thread" ? (
                <div className="inline-flex items-center gap-1 text-[11px]">
                  {(
                    [
                      { value: "all", label: "全部", count: storage?.totalSessions ?? 0 },
                      { value: "active", label: "活跃", count: storage?.activeCount ?? 0 },
                      { value: "archived", label: "已归档", count: storage?.archivedCount ?? 0 },
                    ] as const
                  ).map((tab) => {
                    const active = statusFilter === tab.value;
                    return (
                      <button
                        key={tab.value}
                        type="button"
                        onClick={() => setStatusFilter(tab.value)}
                        className={
                          active
                            ? "cursor-pointer rounded-md bg-primary/12 px-2 py-1 font-medium text-primary transition-colors"
                            : "cursor-pointer rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
                        }
                      >
                        {tab.label}
                        <span className="ml-1 font-mono text-[10px] opacity-75 tabular-nums">
                          {tab.count}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="relative min-w-44">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  nativeInput
                  size="compact"
                  className="pl-8"
                  placeholder="检索标题、群号、模型…"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
              </div>
              {selectedIds.size > 0 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  data-pmx-chief-sessions-batch-delete=""
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleBatchDelete("selected");
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                  删除 ({selectedIds.size})
                </Button>
              ) : null}
              {(storage?.archivedCount ?? 0) > 0 && routingFilter !== "chief_main_thread" ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-pmx-chief-sessions-clear-archived=""
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleBatchDelete("archived");
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                  清空已归档
                </Button>
              ) : null}
            </div>
          </div>

          {/* Context-aware slim source row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {(routingFilter === "chief_main_thread"
                ? ROUTED_SOURCE_FILTERS
                : routingFilter === "isolated_session"
                  ? ISOLATED_SOURCE_FILTERS
                  : ALL_SOURCE_FILTERS
              ).map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setSourceFilter(item.value)}
                  className={
                    sourceFilter === item.value
                      ? "cursor-pointer rounded-md border border-primary/35 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors"
                      : "cursor-pointer rounded-md border border-transparent px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-border/50 hover:bg-foreground/[0.035] hover:text-foreground"
                  }
                >
                  {item.label}
                </button>
              ))}
            </div>

            {sessions.length > 0 ? (
              <Button type="button" size="xs" variant="ghost" onClick={handleSelectAllVisible}>
                {selectedIds.size === sessions.length ? "取消全选" : `全选 (${sessions.length})`}
              </Button>
            ) : null}
          </div>
        </div>

        {localError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span>{localError}</span>
          </div>
        ) : null}

        {/* 5. Session List */}
        {loading && sessions.length === 0 ? (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-border/50 py-10 text-xs text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin text-primary" />
            <span>正在加载主秘书会话溯源记录…</span>
          </div>
        ) : sessions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/60 bg-foreground/[0.015] px-4 py-10 text-center">
            <MessageSquareIcon className="mx-auto size-6 text-muted-foreground/60" />
            <p className="mt-2 text-xs font-medium text-foreground">
              {routingFilter === "chief_main_thread"
                ? "暂无已汇入主秘书的外部队列留痕"
                : "暂无匹配的独立/隔离会话记录"}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {routingFilter === "chief_main_thread"
                ? "主人 QQ 私聊与授权邮件在统一受理模式下会直接汇入主秘书主对话，留痕记录不计入后台归档池配额。"
                : "主秘书主对话不在此处计算；QQ 群聊防注入沙箱、Obsidian 迁移、夜间工场 #factory 工单、任务派发、做梦整理及主线离线降级会话会在此统一复用与归档。"}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {sessions.map((session) => {
              const sourceMeta = SOURCE_META[session.source] ?? SOURCE_META.chief_direct;
              const isRoutedToChiefMain = session.routingMode === "chief_main_thread";
              const isSelected = selectedIds.has(session.id);
              const isExpanded = expandedId === session.id;
              const detail = detailsById[session.id];
              const ratioPct = Math.min(
                100,
                Math.round(
                  (session.estimatedTokens / Math.max(1, effectiveSingleSessionLimit)) * 100,
                ),
              );

              return (
                <div
                  key={session.id}
                  data-pmx-chief-session-row={session.id}
                  data-pmx-chief-session-routing={
                    isRoutedToChiefMain ? "chief_main_thread" : "isolated_session"
                  }
                  className={`rounded-xl border transition-colors ${
                    isSelected
                      ? "border-primary/45 bg-primary/[0.04]"
                      : "border-border/60 bg-foreground/[0.02] dark:bg-white/[0.025]"
                  }`}
                >
                  <div className="flex flex-wrap items-start gap-2.5 p-3">
                    <button
                      type="button"
                      aria-label={`选择会话 ${session.title}`}
                      onClick={() => handleToggleSelect(session.id)}
                      className="mt-0.5 shrink-0 text-primary"
                    >
                      {isSelected ? (
                        <CheckSquareIcon className="size-4" />
                      ) : (
                        <SquareIcon className="size-4 text-muted-foreground" />
                      )}
                    </button>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={sourceMeta.variant} className="text-[10px]">
                          {sourceMeta.label}
                        </Badge>
                        {isRoutedToChiefMain ? (
                          <Badge
                            variant="info"
                            className="text-[10px]"
                            title="已汇入主秘书主对话，不计入后台归档池配额"
                          >
                            已入主线
                          </Badge>
                        ) : (
                          <Badge
                            variant={session.status === "active" ? "success" : "secondary"}
                            className="text-[10px]"
                          >
                            {session.status === "active" ? "活跃复用中" : "已归档"}
                          </Badge>
                        )}
                        {!isRoutedToChiefMain && session.cacheReuseCount > 0 ? (
                          <Badge variant="outline" className="font-mono text-[10px]">
                            <ZapIcon className="mr-0.5 size-2.5 text-amber-500" />
                            缓存复用 {session.cacheReuseCount} 次
                          </Badge>
                        ) : null}
                        {(session.directRememberedCount ?? 0) > 0 ? (
                          <Badge variant="outline" className="text-[10px] text-indigo-500">
                            直记 {session.directRememberedCount} 条
                          </Badge>
                        ) : null}
                        {session.memoryDistilledEntryId ? (
                          <Badge
                            variant="outline"
                            className="text-[10px] text-emerald-600 dark:text-emerald-400"
                          >
                            <DatabaseIcon className="mr-0.5 size-2.5" />
                            已沉淀记忆
                          </Badge>
                        ) : null}
                        <span className="truncate text-xs font-medium text-foreground">
                          {session.title}
                        </span>
                      </div>

                      {session.summary ? (
                        <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                          {session.summary}
                        </p>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-muted-foreground">
                        {isRoutedToChiefMain ? (
                          <span>
                            {session.status === "active" ? "主秘书处理中" : "主秘书已完成"}
                          </span>
                        ) : (
                          <>
                            <span className="font-mono tabular-nums">
                              {formatTokenCount(session.estimatedTokens)} /{" "}
                              {formatTokenCount(effectiveSingleSessionLimit)} tokens ({ratioPct}%)
                            </span>
                            <span className="font-mono tabular-nums">{session.turnCount} 轮</span>
                          </>
                        )}
                        <span className="font-mono">{formatByteCount(session.sizeBytes)}</span>
                        <span className="font-mono">
                          {session.provider}
                          {session.model ? ` · ${session.model}` : ""}
                        </span>
                        <span className="font-mono">域：{session.scopeKey}</span>
                        {session.groupId ? (
                          <span className="font-mono">群：{session.groupId}</span>
                        ) : null}
                        <span className="inline-flex items-center gap-1">
                          <ClockIcon className="size-3" />
                          活跃于 {formatTimestamp(session.lastActiveAt)}
                        </span>
                        {!isRoutedToChiefMain && session.archiveReason ? (
                          <span>
                            归档原因：
                            {ARCHIVE_REASON_LABELS[session.archiveReason] ?? session.archiveReason}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-pmx-chief-session-expand={session.id}
                        onClick={() => {
                          void handleToggleExpand(session.id);
                        }}
                      >
                        {isExpanded ? (
                          <>
                            <ChevronUpIcon className="size-3.5" />
                            收起
                          </>
                        ) : (
                          <>
                            <ChevronDownIcon className="size-3.5" />
                            溯源详情
                          </>
                        )}
                      </Button>
                      {!isRoutedToChiefMain && session.source !== "chief_dream" ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-pmx-chief-session-toggle-status={session.id}
                          disabled={busyAction !== null}
                          onClick={() => {
                            void handleArchiveOrActivate(session);
                          }}
                        >
                          {session.status === "active" ? (
                            <>
                              <ArchiveIcon className="size-3" />
                              归档
                            </>
                          ) : (
                            <>
                              <PlayCircleIcon className="size-3" />
                              激活复用
                            </>
                          )}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        data-pmx-chief-session-delete={session.id}
                        disabled={busyAction !== null}
                        onClick={() => {
                          void handleDeleteSingle(session);
                        }}
                      >
                        <Trash2Icon className="size-3.5" />
                        删除
                      </Button>
                    </div>
                  </div>

                  {isExpanded ? (
                    <div className="border-t border-border/50 bg-background/40 px-3.5 py-3">
                      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-muted-foreground">
                        <span>会话 ID：{session.id}</span>
                        <span>调用域：{session.callerScope}</span>
                        {session.providerSessionId ? (
                          <span>上游 ACP 会话：{session.providerSessionId}</span>
                        ) : null}
                        {session.externalRefId ? (
                          <span>外部溯源 ID：{session.externalRefId}</span>
                        ) : null}
                        <span>体积：{formatByteCount(session.sizeBytes)}</span>
                      </div>

                      {loadingDetailId === session.id ? (
                        <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                          <Loader2Icon className="size-3.5 animate-spin text-primary" />
                          <span>正在读取会话轮次记录…</span>
                        </div>
                      ) : detail && detail.turns.length > 0 ? (
                        <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                          {detail.turns.map((turn) => (
                            <div
                              key={turn.id}
                              className={`rounded-lg border px-3 py-2 text-[11px] ${
                                turn.role === "user"
                                  ? "border-primary/25 bg-primary/[0.04]"
                                  : turn.role === "assistant"
                                    ? "border-border/50 bg-foreground/[0.025]"
                                    : "border-indigo-500/25 bg-indigo-500/[0.04]"
                              }`}
                            >
                              <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted-foreground">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-semibold text-foreground">
                                    {turn.role === "user"
                                      ? turn.senderName || "输入请求"
                                      : turn.role === "assistant"
                                        ? `${session.secretaryName} 回复`
                                        : "系统 / 做梦记录"}
                                  </span>
                                  {turn.cacheReused ? (
                                    <Badge variant="info" className="text-[9.5px]">
                                      复用会话缓存
                                    </Badge>
                                  ) : null}
                                  {turn.provider ? (
                                    <span className="font-mono">
                                      {turn.provider}
                                      {turn.model ? ` · ${turn.model}` : ""}
                                    </span>
                                  ) : null}
                                </div>
                                <span className="font-mono tabular-nums">
                                  ~{formatTokenCount(turn.estimatedTokens)} tok ·{" "}
                                  {formatTimestamp(turn.timestamp)}
                                </span>
                              </div>
                              <pre className="whitespace-pre-wrap break-words font-sans text-[11.5px] leading-relaxed text-foreground/90">
                                {turn.content}
                              </pre>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="py-3 text-xs text-muted-foreground">
                          暂无详细轮次记录（该会话可能为外部任务追踪记录）。
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </SettingsSection>
  );
});
