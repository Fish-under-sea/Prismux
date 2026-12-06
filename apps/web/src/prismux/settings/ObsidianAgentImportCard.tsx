import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CheckSquareIcon,
  FolderOpenIcon,
  Loader2Icon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  StopCircleIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { SETTINGS_CONTROL_SM, SettingsRow } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { normalizeChiefDisplayName } from "../chiefMention";
import type {
  DaemonObsidianCuratedItemDto,
  DaemonObsidianCuratedKind,
  DaemonObsidianImportCommitResponse,
  DaemonObsidianImportJobResponse,
  DaemonObsidianImportPlanResponse,
  PrismuxDaemonClient,
} from "../daemonClient";
import { useResolveConfiguredProviderDisplayName } from "../providerDisplayName";
import type { ActiveChiefSlotSnapshot } from "./ChiefIdentityAndAgentsMdSection";

const VALID_OBSIDIAN_NAMESPACE_RE =
  /^(?:private\/chief|workspace\/[a-z0-9._-]+|social\/qq-group-[a-z0-9_-]+)$/i;

export function isValidObsidianTargetNamespace(ns: string): boolean {
  return VALID_OBSIDIAN_NAMESPACE_RE.test(ns.trim());
}

function formatCuratorDisplayLabel(
  rawLabel: string | undefined,
  fallbackSecretaryName: string,
  fallbackProviderLabel: string,
  resolveProviderName: (provider: string) => string,
): string {
  const trimmed = rawLabel?.trim() ?? "";
  if (!trimmed) {
    return `${fallbackSecretaryName} · ${fallbackProviderLabel}`;
  }
  const parts = trimmed.split("·").map((part) => part.trim());
  if (parts.length === 2 && parts[0] && parts[1]) {
    const normalizedProvider = resolveProviderName(parts[1]);
    return `${parts[0]} · ${normalizedProvider}`;
  }
  return trimmed;
}

export interface ObsidianAgentImportCardProps {
  readonly daemon: Pick<PrismuxDaemonClient, "requestJson">;
  readonly secretaryName: string;
  readonly activeProvider: string;
  readonly activeProviderLabel: string;
  readonly activeModel: string;
  readonly activeSlotRef?: RefObject<ActiveChiefSlotSnapshot> | undefined;
  readonly onRender?: (() => void) | undefined;
  readonly onCommitted?: (() => void | Promise<void>) | undefined;
  readonly onError?: ((message: string) => void) | undefined;
  readonly onStatus?: ((message: string) => void) | undefined;
}

const CURATED_KIND_META: Readonly<
  Record<
    DaemonObsidianCuratedKind,
    {
      readonly label: string;
      readonly variant: "info" | "success" | "warning" | "secondary" | "outline";
    }
  >
> = {
  preference: { label: "个人偏好", variant: "info" },
  decision: { label: "架构决策", variant: "warning" },
  project: { label: "项目脉络", variant: "success" },
  experience: { label: "经验踩坑", variant: "secondary" },
  knowledge: { label: "知识事实", variant: "outline" },
};

interface ObsidianLiveProgress {
  readonly active: boolean;
  readonly stage:
    | "idle"
    | "scanning"
    | "filtering"
    | "curating"
    | "deduplicating"
    | "done"
    | "error"
    | "cancelled";
  readonly message: string;
  readonly scannedFiles: number;
  readonly totalFiles: number;
  readonly validNotes: number;
  readonly currentBatch: number;
  readonly totalBatches: number;
  readonly curatedSoFar: number;
}

const OBSIDIAN_FLOW_STEPS: ReadonlyArray<{
  readonly key: "scanning" | "filtering" | "curating" | "deduplicating";
  readonly label: string;
}> = [
  { key: "scanning", label: "扫描笔记" },
  { key: "filtering", label: "过滤脱敏" },
  { key: "curating", label: "主秘书提炼" },
  { key: "deduplicating", label: "去重汇总" },
];

export const ObsidianAgentImportCard = memo(function ObsidianAgentImportCard({
  daemon,
  secretaryName,
  activeProvider,
  activeProviderLabel,
  activeModel,
  activeSlotRef: _activeSlotRef,
  onRender,
  onCommitted,
  onError,
  onStatus,
}: ObsidianAgentImportCardProps) {
  onRender?.();
  const { resolveName } = useResolveConfiguredProviderDisplayName();
  const effectiveSecretaryName = normalizeChiefDisplayName(secretaryName);
  const committedProviderLabel = useMemo(() => {
    const resolved = resolveName(activeProvider);
    const trimmedProp = activeProviderLabel.trim();
    if (
      trimmedProp.length > 0 &&
      trimmedProp.toLowerCase() !== activeProvider.trim().toLowerCase() &&
      trimmedProp !== "Claude Code"
    ) {
      return trimmedProp;
    }
    return resolved || trimmedProp || activeProvider;
  }, [activeProvider, activeProviderLabel, resolveName]);

  const [vaultPath, setVaultPath] = useState("");
  const [namespace, setNamespace] = useState("private/chief");
  const [useAgentCuration, setUseAgentCuration] = useState(true);
  const [planning, setPlanning] = useState(false);
  const [cancellingJob, setCancellingJob] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [plan, setPlan] = useState<DaemonObsidianImportPlanResponse | null>(null);
  const [planRequestedAgentCuration, setPlanRequestedAgentCuration] = useState(true);
  const [items, setItems] = useState<DaemonObsidianCuratedItemDto[]>([]);
  const [commitReport, setCommitReport] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [liveProgress, setLiveProgress] = useState<ObsidianLiveProgress | null>(null);
  const [jobStartedAt, setJobStartedAt] = useState<number | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  const hydratedJobIdRef = useRef<string | null>(null);
  const notifiedCompletedJobIdRef = useRef<string | null>(null);

  const applyCompletedPlan = useCallback(
    (
      nextPlan: DaemonObsidianImportPlanResponse,
      requestedAgentCuration: boolean,
      options?: { readonly notify?: boolean },
    ) => {
      setPlan(nextPlan);
      setPlanRequestedAgentCuration(requestedAgentCuration);
      const nextItems = Array.isArray(nextPlan?.items) ? nextPlan.items : [];
      setItems(nextItems);
      if (options?.notify !== false) {
        const formattedCurator = formatCuratorDisplayLabel(
          nextPlan.curatorLabel,
          effectiveSecretaryName,
          committedProviderLabel,
          resolveName,
        );
        const modeText =
          nextPlan.curationSource === "agent"
            ? `主秘书 Agent（${formattedCurator}）智能提炼`
            : "本地结构化整理（安全回退）";
        onStatus?.(
          `已完成 ${modeText}：扫描 ${nextPlan.stats?.scannedFiles ?? 0} 篇笔记，提炼 ${nextItems.length} 条候选记忆，请审核勾选后写入记忆库。`,
        );
      }
    },
    [committedProviderLabel, effectiveSecretaryName, onStatus, resolveName],
  );

  const applyJobSnapshot = useCallback(
    (job: DaemonObsidianImportJobResponse, options?: { readonly fromInitialMount?: boolean }) => {
      if (!job || typeof job.status !== "string") {
        return;
      }
      if (job.jobId) {
        setActiveJobId(job.jobId);
      }
      if (job.vaultPath && job.vaultPath.trim().length > 0) {
        setVaultPath((prev) =>
          prev.trim().length > 0 && !options?.fromInitialMount ? prev : job.vaultPath,
        );
      }
      if (job.namespace && job.namespace.trim().length > 0) {
        setNamespace((prev) =>
          prev.trim().length > 0 && !options?.fromInitialMount ? prev : job.namespace,
        );
      }
      if (typeof job.useAgentCuration === "boolean" && options?.fromInitialMount) {
        setUseAgentCuration(job.useAgentCuration);
      }
      if (job.progress && typeof job.progress.stage === "string") {
        setLiveProgress(job.progress);
      }

      if (job.status === "running") {
        const started =
          typeof job.startedAt === "number" && job.startedAt > 0 ? job.startedAt : Date.now();
        setJobStartedAt(started);
        setElapsedSec(Math.max(0, Math.floor((Date.now() - started) / 1000)));
        setPlanning(true);
        setLocalError(null);
        return;
      }

      if (job.status === "completed" && job.plan) {
        setPlanning(false);
        setCancellingJob(false);
        setJobStartedAt(null);
        const isAlreadyHydrated = job.jobId !== null && hydratedJobIdRef.current === job.jobId;
        if (!isAlreadyHydrated) {
          hydratedJobIdRef.current = job.jobId;
          const shouldNotify =
            !options?.fromInitialMount &&
            job.jobId !== null &&
            notifiedCompletedJobIdRef.current !== job.jobId;
          if (shouldNotify && job.jobId) {
            notifiedCompletedJobIdRef.current = job.jobId;
          }
          applyCompletedPlan(job.plan, Boolean(job.useAgentCuration), {
            notify: shouldNotify,
          });
        }
        return;
      }

      if (job.status === "failed") {
        setPlanning(false);
        setCancellingJob(false);
        setJobStartedAt(null);
        if (job.error) {
          setLocalError(job.error);
          if (!options?.fromInitialMount) {
            onError?.(job.error);
          }
        }
        return;
      }

      if (job.status === "cancelled") {
        setPlanning(false);
        setCancellingJob(false);
        setJobStartedAt(null);
        if (!options?.fromInitialMount) {
          onStatus?.("已取消 Obsidian 后台扫描任务。");
        }
        return;
      }

      if (job.status === "idle") {
        setPlanning(false);
        setCancellingJob(false);
        setJobStartedAt(null);
      }
    },
    [applyCompletedPlan, onError, onStatus],
  );

  // Rehydrate any daemon-persisted background Obsidian import job on mount so switching tabs never loses progress or results.
  useEffect(() => {
    let disposed = false;
    void daemon
      .requestJson<DaemonObsidianImportJobResponse>("/v1/memory/import-obsidian/job")
      .then((job) => {
        if (!disposed && job && typeof job.status === "string" && job.status !== "idle") {
          applyJobSnapshot(job, { fromInitialMount: true });
        }
      })
      .catch(() => {
        // Older daemon or isolated unit test mock without /job endpoint.
      });
    return () => {
      disposed = true;
    };
  }, [applyJobSnapshot, daemon]);

  useEffect(() => {
    if (!planning) {
      setElapsedSec(0);
      return;
    }
    const baseStartedAt = jobStartedAt ?? Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt) / 1000)));
    let cancelled = false;
    const tick = setInterval(() => {
      if (!cancelled) {
        setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStartedAt) / 1000)));
      }
    }, 1000);
    const poll = setInterval(() => {
      void daemon
        .requestJson<DaemonObsidianImportJobResponse>("/v1/memory/import-obsidian/job")
        .then((job) => {
          if (!cancelled && job && typeof job.status === "string") {
            applyJobSnapshot(job, { fromInitialMount: false });
          }
        })
        .catch(() => {
          void daemon
            .requestJson<ObsidianLiveProgress>("/v1/memory/import-obsidian/progress")
            .then((snap) => {
              if (!cancelled && snap && typeof snap.stage === "string") {
                setLiveProgress(snap);
              }
            })
            .catch(() => {
              // Best-effort live progress poll
            });
        });
    }, 700);
    return () => {
      cancelled = true;
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [applyJobSnapshot, daemon, jobStartedAt, planning]);

  const selectedCount = useMemo(() => items.filter((item) => item.selected).length, [items]);

  const handlePickFolder = useCallback(async () => {
    setLocalError(null);
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    const hasPicker =
      typeof bridge?.pickFolder === "function" ||
      typeof bridge?.prismux?.pickWallpaperDirectory === "function";
    if (!hasPicker) {
      setLocalError("当前浏览器预览环境不支持系统文件夹选择器，请直接粘贴本地 Obsidian 目录路径。");
      return;
    }
    try {
      const picked =
        (await bridge?.pickFolder?.()) ??
        (await bridge?.prismux?.pickWallpaperDirectory?.()) ??
        null;
      if (picked && picked.trim().length > 0) {
        setVaultPath(picked.trim());
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(`选择目录失败：${message}`);
      onError?.(message);
    }
  }, [onError]);

  const handleCancelJob = useCallback(async () => {
    setCancellingJob(true);
    try {
      const res = await daemon.requestJson<DaemonObsidianImportJobResponse>(
        "/v1/memory/import-obsidian/job/cancel",
        {
          method: "POST",
          body: JSON.stringify(activeJobId ? { jobId: activeJobId } : {}),
        },
      );
      if (res && typeof res.status === "string") {
        applyJobSnapshot(res, { fromInitialMount: false });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(`取消任务失败：${message}`);
      onError?.(message);
      setCancellingJob(false);
    }
  }, [activeJobId, applyJobSnapshot, daemon, onError]);

  const handleClearPlan = useCallback(() => {
    setPlan(null);
    setItems([]);
    setCommitReport(null);
    setLiveProgress(null);
    setActiveJobId(null);
    hydratedJobIdRef.current = null;
    void daemon
      .requestJson<DaemonObsidianImportJobResponse>("/v1/memory/import-obsidian/job/clear", {
        method: "POST",
      })
      .catch(() => {
        // Best-effort clear of persisted job state
      });
  }, [daemon]);

  const handleRunPlan = useCallback(async () => {
    const trimmedVault = vaultPath.trim();
    if (!trimmedVault) {
      const msg = "请先输入或选择本地 Obsidian Vault 目录路径。";
      setLocalError(msg);
      onError?.(msg);
      return;
    }
    const trimmedNs = namespace.trim() || "private/chief";
    if (!isValidObsidianTargetNamespace(trimmedNs)) {
      const msg =
        "目标命名空间格式无效，仅支持 private/chief、workspace/<名称> 或 social/qq-group-<群号>。";
      setLocalError(msg);
      onError?.(msg);
      return;
    }
    setPlanning(true);
    setCancellingJob(false);
    setCommitReport(null);
    setLocalError(null);
    setJobStartedAt(Date.now());
    hydratedJobIdRef.current = null;

    const effectiveModel = activeModel.trim();
    const requestPayload = JSON.stringify({
      vaultPath: trimmedVault,
      namespace: trimmedNs,
      useAgentCuration,
      provider: activeProvider,
      ...(effectiveModel.length > 0 ? { model: effectiveModel } : {}),
    });

    try {
      let startedAsyncJob = false;
      try {
        const job = await daemon.requestJson<DaemonObsidianImportJobResponse>(
          "/v1/memory/import-obsidian/plan/start",
          {
            method: "POST",
            body: requestPayload,
          },
        );
        if (job && typeof job.status === "string") {
          startedAsyncJob = true;
          applyJobSnapshot(job, { fromInitialMount: false });
          return;
        }
      } catch (startErr) {
        const status =
          typeof startErr === "object" && startErr !== null && "status" in startErr
            ? Number((startErr as { status?: unknown }).status)
            : null;
        if (status !== null && status >= 400 && status < 500 && status !== 404 && status !== 405) {
          throw startErr;
        }
      }

      if (!startedAsyncJob) {
        const res = await daemon.requestJson<DaemonObsidianImportPlanResponse>(
          "/v1/memory/import-obsidian/plan",
          {
            method: "POST",
            body: requestPayload,
          },
        );
        applyCompletedPlan(res, useAgentCuration, { notify: true });
        setPlanning(false);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(message);
      onError?.(message);
      setPlanning(false);
    }
  }, [
    activeModel,
    activeProvider,
    applyCompletedPlan,
    applyJobSnapshot,
    daemon,
    namespace,
    onError,
    useAgentCuration,
    vaultPath,
  ]);

  const handleToggleItem = useCallback((id: string) => {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, selected: !item.selected } : item)),
    );
  }, []);

  const handleSelectAll = useCallback(() => {
    setItems((prev) => prev.map((item) => ({ ...item, selected: true })));
  }, []);

  const handleInvertSelection = useCallback(() => {
    setItems((prev) => prev.map((item) => ({ ...item, selected: !item.selected })));
  }, []);

  const handleCommit = useCallback(async () => {
    if (selectedCount === 0) {
      const msg = "请至少勾选 1 条候选记忆再写入单文件记忆库。";
      setLocalError(msg);
      onError?.(msg);
      return;
    }
    const targetNamespace = namespace.trim() || "private/chief";
    if (!isValidObsidianTargetNamespace(targetNamespace)) {
      const msg =
        "目标命名空间格式无效，仅支持 private/chief、workspace/<名称> 或 social/qq-group-<群号>。";
      setLocalError(msg);
      onError?.(msg);
      return;
    }
    setCommitting(true);
    setLocalError(null);
    try {
      const planBaseNamespace = (plan?.defaultNamespace ?? plan?.namespace ?? "").trim();
      const normalizedItems = items.map((item) => {
        const itemNs = item.namespace.trim();
        const shouldOverrideNamespace =
          planBaseNamespace.length > 0 &&
          targetNamespace !== planBaseNamespace &&
          (itemNs.length === 0 || itemNs === planBaseNamespace);
        return shouldOverrideNamespace ? { ...item, namespace: targetNamespace } : item;
      });
      const res = await daemon.requestJson<DaemonObsidianImportCommitResponse>(
        "/v1/memory/import-obsidian/commit",
        {
          method: "POST",
          body: JSON.stringify({
            items: normalizedItems,
            namespace: targetNamespace,
          }),
        },
      );
      const selectedNamespaces = Array.from(
        new Set(
          normalizedItems
            .filter((item) => item.selected)
            .map((item) => item.namespace.trim())
            .filter((ns) => ns.length > 0),
        ),
      );
      const responseNamespaces = Array.isArray(res.namespaces)
        ? res.namespaces.map((ns) => ns.trim()).filter((ns) => ns.length > 0)
        : [];
      const effectiveNamespaces =
        responseNamespaces.length > 0 ? responseNamespaces : selectedNamespaces;
      const resolvedNamespace =
        res.namespace?.trim() ||
        (effectiveNamespaces.length === 1
          ? effectiveNamespaces[0]!
          : effectiveNamespaces.length > 1
            ? `${effectiveNamespaces[0]} 等 ${effectiveNamespaces.length} 个空间`
            : targetNamespace);
      const redactedSuffix =
        typeof res.redactedSecretCount === "number" && res.redactedSecretCount > 0
          ? `，脱敏敏感项 ${res.redactedSecretCount} 处`
          : "";
      const summary = `已写入 ${res.committedCount} 条结构化记忆至 ${resolvedNamespace}（跳过未勾选 ${res.skippedCount} 条${redactedSuffix}）。`;
      setCommitReport(summary);
      onStatus?.(summary);
      await onCommitted?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLocalError(message);
      onError?.(message);
    } finally {
      setCommitting(false);
    }
  }, [daemon, items, namespace, onCommitted, onError, onStatus, plan, selectedCount]);

  const planWarnings = useMemo(() => {
    if (!plan) return [];
    const list: string[] = [];
    if (typeof plan.fallbackReason === "string" && plan.fallbackReason.trim().length > 0) {
      list.push(plan.fallbackReason.trim());
    }
    if (Array.isArray(plan.warnings)) {
      for (const warning of plan.warnings) {
        const trimmed = typeof warning === "string" ? warning.trim() : "";
        if (trimmed && !list.includes(trimmed)) {
          list.push(trimmed);
        }
      }
    }
    if (
      list.length === 0 &&
      planRequestedAgentCuration &&
      plan.curationSource === "structured-fallback"
    ) {
      list.push(
        `当前主秘书引擎（${committedProviderLabel}）暂未启用无头 CLI 策展通道，已自动使用本地结构化去重与敏感凭据脱敏整理（零本地 Obsidian 客户端依赖）。`,
      );
    }
    return list;
  }, [committedProviderLabel, plan, planRequestedAgentCuration]);

  const dedupedCount = plan ? (plan.stats?.deduplicatedCount ?? plan.stats?.dedupedCount ?? 0) : 0;
  const formattedPlanCuratorLabel = plan
    ? formatCuratorDisplayLabel(
        plan.curatorLabel,
        effectiveSecretaryName,
        committedProviderLabel,
        resolveName,
      )
    : effectiveSecretaryName;

  return (
    <SettingsRow
      id="obsidian-import"
      title={
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <SparklesIcon className="size-3.5 text-primary" />
          <span>Obsidian 笔记迁移</span>
        </span>
      }
      description="扫描本地 Obsidian 笔记库，经主秘书筛选去重并脱敏后由你勾选入库。"
    >
      <div data-pmx-obsidian-agent-import="" className="mt-2.5 space-y-3 pb-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            nativeInput
            size="sm"
            data-pmx-obsidian-vault-input=""
            className="flex-1 font-mono"
            placeholder="例如：D:\Notes\ObsidianVault"
            value={vaultPath}
            onChange={(event) => setVaultPath(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              void handlePickFolder();
            }}
          >
            <FolderOpenIcon className="size-3.5" />
            浏览目录
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg bg-foreground/[0.03] px-3 py-2 dark:bg-white/[0.04]">
          <div className="flex flex-wrap items-center gap-3">
            <label
              data-pmx-obsidian-agent-toggle=""
              className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
            >
              <Switch
                size="sm"
                checked={useAgentCuration}
                onCheckedChange={(checked) => setUseAgentCuration(Boolean(checked))}
              />
              <span>由主秘书 Agent 智能整理后再入库（推荐）</span>
            </label>
            <Badge variant="outline" className="text-[10.5px]">
              整理员：{effectiveSecretaryName} · {committedProviderLabel}
            </Badge>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>目标空间</span>
            <Input
              nativeInput
              size="compact"
              className={`${SETTINGS_CONTROL_SM} font-mono`}
              value={namespace}
              onChange={(event) => setNamespace(event.target.value)}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">
            自动跳过空白模板与隐藏目录，并提前脱敏敏感凭据。
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-pmx-obsidian-plan-button=""
            disabled={planning || committing || vaultPath.trim().length === 0}
            onClick={() => {
              void handleRunPlan();
            }}
          >
            <SparklesIcon className={planning ? "size-3.5 animate-pulse" : "size-3.5"} />
            {planning
              ? "正在智能扫描与整理…"
              : useAgentCuration
                ? "Agent 智能扫描与整理"
                : "本地结构化扫描预览"}
          </Button>
        </div>

        {planning ? (
          <div
            data-pmx-obsidian-live-progress=""
            className="space-y-2.5 rounded-xl border border-primary/25 bg-primary/[0.04] p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex flex-wrap items-center gap-2 font-medium text-foreground">
                <Loader2Icon className="size-3.5 animate-spin text-primary" />
                <span>
                  {liveProgress?.message ||
                    (useAgentCuration
                      ? `正在连接主秘书 ${effectiveSecretaryName} · ${committedProviderLabel} 并扫描笔记库…`
                      : "正在扫描并结构化整理本地 Obsidian 笔记…")}
                </span>
                <Badge variant="info" className="text-[10px]">
                  后台持久运行 · 切换界面不会中断
                </Badge>
              </span>
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  已耗时 {elapsedSec}s
                  {liveProgress && liveProgress.totalFiles > 0
                    ? ` · ${liveProgress.scannedFiles}/${liveProgress.totalFiles} 篇`
                    : ""}
                  {liveProgress && liveProgress.totalBatches > 0
                    ? ` · 第 ${liveProgress.currentBatch}/${liveProgress.totalBatches} 批`
                    : ""}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-pmx-obsidian-cancel-button=""
                  disabled={cancellingJob}
                  onClick={() => {
                    void handleCancelJob();
                  }}
                >
                  <StopCircleIcon className="size-3" />
                  {cancellingJob ? "正在取消…" : "取消任务"}
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {OBSIDIAN_FLOW_STEPS.map((step, idx) => {
                const activeOrder = liveProgress
                  ? OBSIDIAN_FLOW_STEPS.findIndex((s) => s.key === liveProgress.stage)
                  : 0;
                const resolvedOrder =
                  liveProgress?.stage === "done"
                    ? OBSIDIAN_FLOW_STEPS.length
                    : activeOrder >= 0
                      ? activeOrder
                      : 0;
                const isDone = idx < resolvedOrder;
                const isCurrent = idx === resolvedOrder;
                return (
                  <div
                    key={step.key}
                    className={`flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-colors ${
                      isDone
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : isCurrent
                          ? "border-primary/45 bg-primary/12 font-medium text-foreground"
                          : "border-border/50 bg-background/40 text-muted-foreground/75"
                    }`}
                  >
                    {isDone ? (
                      <CheckCircle2Icon className="size-3 shrink-0 text-emerald-500" />
                    ) : isCurrent ? (
                      <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
                    ) : (
                      <span className="inline-flex size-3 shrink-0 items-center justify-center rounded-full border border-current text-[9px] font-mono">
                        {idx + 1}
                      </span>
                    )}
                    <span className="truncate">{step.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {plan ? (
          <div
            data-pmx-obsidian-plan-review=""
            className="space-y-2.5 border-t border-border/50 pt-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <Badge
                  variant={plan.curationSource === "agent" ? "success" : "secondary"}
                  className="text-[10.5px]"
                >
                  {plan.curationSource === "agent"
                    ? `智能提炼 · ${formattedPlanCuratorLabel}`
                    : "本地结构化提炼"}
                </Badge>
                <Badge variant="outline" className="font-mono text-[10.5px] tabular-nums">
                  扫描 {plan.stats.scannedFiles} 篇 · 提炼 {items.length} 条
                  {dedupedCount > 0 ? ` · 去重 ${dedupedCount}` : ""}
                </Badge>
                {plan.stats.redactedSecretCount > 0 ? (
                  <Badge variant="warning" className="gap-1 font-mono text-[10.5px] tabular-nums">
                    <ShieldAlertIcon className="size-3" />
                    已脱敏 {plan.stats.redactedSecretCount}
                  </Badge>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={handleSelectAll}
                  disabled={items.length === 0}
                >
                  全选
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={handleInvertSelection}
                  disabled={items.length === 0}
                >
                  反选
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-pmx-obsidian-clear-button=""
                  onClick={handleClearPlan}
                >
                  <Trash2Icon className="size-3" />
                  清空
                </Button>
              </div>
            </div>

            {planWarnings.length > 0 ? (
              <div
                data-pmx-obsidian-fallback-notice=""
                className="space-y-1 rounded-md bg-foreground/[0.03] px-2.5 py-1.5 text-[11px] text-muted-foreground dark:bg-white/[0.04]"
              >
                {planWarnings.map((warning) => (
                  <div key={warning}>说明：{warning}</div>
                ))}
              </div>
            ) : null}

            {items.length === 0 ? (
              <div className="rounded-lg bg-foreground/[0.025] px-3 py-3 text-center text-xs text-muted-foreground dark:bg-white/[0.03]">
                未发现可入库的有效记忆条目。
              </div>
            ) : (
              <div className="max-h-72 divide-y divide-border/50 overflow-y-auto rounded-lg bg-foreground/[0.025] pr-1 dark:bg-white/[0.03]">
                {items.map((item) => {
                  const kindMeta = CURATED_KIND_META[item.kind] ?? CURATED_KIND_META.knowledge;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleToggleItem(item.id)}
                      className={
                        item.selected
                          ? "flex w-full items-start gap-2.5 bg-primary/[0.06] px-3 py-2.5 text-left transition-colors hover:bg-primary/[0.09]"
                          : "flex w-full items-start gap-2.5 px-3 py-2.5 text-left opacity-70 transition-colors hover:opacity-100"
                      }
                    >
                      <span className="mt-0.5 shrink-0 text-primary">
                        {item.selected ? (
                          <CheckSquareIcon className="size-4" />
                        ) : (
                          <SquareIcon className="size-4 text-muted-foreground" />
                        )}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-xs font-medium text-foreground">{item.title}</span>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={kindMeta.variant} className="text-[10px]">
                              {kindMeta.label}
                            </Badge>
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {item.namespace}
                            </Badge>
                          </div>
                        </div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {item.summary}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground/85">
                          <span className="font-mono">来源：{item.sourceFile}</span>
                          {item.tags.slice(0, 5).map((tag) => (
                            <span
                              key={tag}
                              className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[9.5px]"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2">
              <span className="text-[11px] text-muted-foreground">
                已勾选 <strong className="text-foreground">{selectedCount}</strong> / {items.length}{" "}
                条候选记忆，确认后批量写入记忆库。
              </span>
              <Button
                type="button"
                size="sm"
                data-pmx-obsidian-commit-button=""
                disabled={committing || selectedCount === 0}
                onClick={() => {
                  void handleCommit();
                }}
              >
                <UploadIcon className="size-3.5" />
                {committing ? "正在写入记忆库…" : `确认写入记忆库 (${selectedCount} 条)`}
              </Button>
            </div>
          </div>
        ) : null}

        {localError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
          >
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span>{localError}</span>
          </div>
        ) : null}

        {commitReport ? (
          <div className="flex items-center gap-2 rounded-md bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
            <CheckCircle2Icon className="size-3.5 shrink-0" />
            <span>{commitReport}</span>
          </div>
        ) : null}
      </div>
    </SettingsRow>
  );
});
