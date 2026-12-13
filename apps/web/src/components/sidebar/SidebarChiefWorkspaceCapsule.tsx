/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 Chief Secretary unified workspace capsule */
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@prismux/core-contracts";
import { Loader2Icon, MessageSquareIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { toastManager } from "../ui/toast";
import { ChiefSecretaryAvatar } from "../../prismux/ChiefSecretaryAvatar";
import {
  fetchSharedChiefStatus,
  invalidateSharedChiefStatusCache,
} from "../../prismux/chiefStatusCache";
import { prismuxDaemonClient, type PrismuxDaemonClient } from "../../prismux/daemonClient";
import { ContinuityDisclosure } from "../../prismux/motion/ContinuityMotion";
import {
  CHIEF_SLOT_UPDATED_EVENT,
  CHIEF_SUBAGENTS_UPDATED_EVENT,
  emitChiefSubagentsUpdated,
  type ChiefSlotBroadcastDetail,
  type ChiefSubagentsBroadcastDetail,
} from "../../prismux/PrismuxChiefStatusPill";
import { useOptionalPrismuxRuntime } from "../../prismux/PrismuxRuntimeProvider";
import { formatChiefWorkspaceCapsuleTitle } from "./sidebarWorkspaceGrouping";

export const CHIEF_SIDEBAR_EXPANDED_STORAGE_KEY = "prismux:sidebar:chief-expanded" as const;

const CHIEF_SUBAGENT_RUNNING_STATUSES = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export function isChiefSubagentRunning(status: string | undefined): boolean {
  return typeof status === "string" && CHIEF_SUBAGENT_RUNNING_STATUSES.has(status.toLowerCase());
}

export async function requestDeleteChiefSubagent(input: {
  readonly daemon: Pick<PrismuxDaemonClient, "requestJson">;
  readonly threadId: string;
  readonly currentSubagents: ChiefStatusSnapshotLite["activeSubagents"];
}): Promise<ChiefStatusSnapshotLite["activeSubagents"]> {
  const res = await input.daemon.requestJson<{
    ok?: boolean;
    deleted?: boolean;
    activeSubagents?: ChiefStatusSnapshotLite["activeSubagents"];
    error?: string;
  }>(`/v1/chief/subagents/${encodeURIComponent(input.threadId)}`, {
    method: "DELETE",
  });
  if (res && res.ok === false) {
    throw new Error(res.error || "删除子代理失败");
  }
  return Array.isArray(res?.activeSubagents)
    ? res.activeSubagents
    : input.currentSubagents.filter((item) => item.threadId !== input.threadId);
}

export interface ChiefStatusSnapshotLite {
  readonly enabled?: boolean;
  readonly secretaryName: string;
  readonly avatarRevision?: string | null;
  readonly provider: string;
  readonly model: string;
  readonly serverEnvironmentId?: string | null;
  readonly serverProjectId?: string | null;
  readonly serverThreadId?: string | null;
  readonly activeSubagents: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly status: string;
    readonly provider?: string;
    readonly channel?: string;
  }>;
  readonly channelSummary?:
    | {
        readonly qqDmBound?: boolean;
        readonly qqPrivateConnected?: boolean;
        readonly qqGroupCount?: number;
        readonly emailIntakeMode?: string;
        readonly mainThreadBusy?: boolean;
      }
    | undefined;
}

export interface SidebarChiefWorkspaceCapsuleProps {
  readonly activeThreadId?: string | null;
  readonly activeEnvironmentId?: EnvironmentId | null;
  readonly primaryEnvironmentId?: EnvironmentId | null;
  readonly onNavigateToThread: (ref: ScopedThreadRef) => void;
  readonly onOpenQqGroups?: () => void;
  readonly qqGroupsActive?: boolean;
  readonly daemonOverride?: Pick<PrismuxDaemonClient, "requestJson">;
  readonly initialStatusOverride?: ChiefStatusSnapshotLite | null;
  readonly initialExpanded?: boolean;
}

function normalizeStatusPayload(raw: unknown): ChiefStatusSnapshotLite | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const slot =
    typeof obj.slot === "object" && obj.slot !== null ? (obj.slot as Record<string, unknown>) : obj;
  const secretaryName =
    typeof slot.secretaryName === "string" && slot.secretaryName.trim().length > 0
      ? slot.secretaryName.trim()
      : "主秘书";
  const provider =
    typeof slot.activeProvider === "string"
      ? slot.activeProvider
      : typeof slot.provider === "string"
        ? slot.provider
        : "codex";
  const model = typeof slot.model === "string" ? slot.model : "";
  const activeSubagents = Array.isArray(obj.activeSubagents)
    ? (obj.activeSubagents as ChiefStatusSnapshotLite["activeSubagents"])
    : [];
  const channelSummary: ChiefStatusSnapshotLite["channelSummary"] =
    typeof obj.channels === "object" && obj.channels !== null
      ? (obj.channels as ChiefStatusSnapshotLite["channelSummary"])
      : {
          qqPrivateConnected: obj.qqPrivateConnected === true,
          qqDmBound: obj.qqPrivateConnected === true || obj.qqOwnerBound === true,
          qqGroupCount:
            typeof obj.qqAuthorizedGroupCount === "number" ? obj.qqAuthorizedGroupCount : 0,
          ...(typeof obj.emailIntakeMode === "string"
            ? { emailIntakeMode: obj.emailIntakeMode }
            : {}),
          mainThreadBusy: obj.mainThreadRunning === true,
        };

  const enabled = obj.enabled !== false && slot.enabled !== false;
  const avatarRevision =
    typeof obj.avatarRevision === "string" && obj.avatarRevision.trim().length > 0
      ? obj.avatarRevision.trim()
      : typeof slot.avatarRevision === "string" && slot.avatarRevision.trim().length > 0
        ? slot.avatarRevision.trim()
        : null;

  return {
    enabled,
    secretaryName,
    avatarRevision,
    provider,
    model,
    serverEnvironmentId:
      typeof slot.serverEnvironmentId === "string" ? slot.serverEnvironmentId : null,
    serverProjectId: typeof slot.serverProjectId === "string" ? slot.serverProjectId : null,
    serverThreadId: typeof slot.serverThreadId === "string" ? slot.serverThreadId : null,
    activeSubagents,
    channelSummary,
  };
}

/**
 * Top-level Chief Secretary Workspace capsule mounted directly above `SidebarHostGroupCapsule`
 * (`本地 Windows`) with 1:1 unified capsule geometry, right-aligned count pill, zero chevron
 * clutter, and unified click-to-expand/collapse semantics revealing the persistent Chief main
 * thread card and active delegated subagents underneath.
 */
function readPersistedChiefSidebarExpanded(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    return window.localStorage.getItem(CHIEF_SIDEBAR_EXPANDED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writePersistedChiefSidebarExpanded(expanded: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(CHIEF_SIDEBAR_EXPANDED_STORAGE_KEY, String(expanded));
  } catch {
    // Non-fatal storage error in private mode / tests.
  }
}

export const SidebarChiefWorkspaceCapsule = memo(function SidebarChiefWorkspaceCapsule({
  activeThreadId,
  primaryEnvironmentId,
  onNavigateToThread,
  onOpenQqGroups,
  qqGroupsActive = false,
  daemonOverride,
  initialStatusOverride,
  initialExpanded,
}: SidebarChiefWorkspaceCapsuleProps) {
  const runtime = useOptionalPrismuxRuntime();
  const daemonReady = runtime ? runtime.daemonInfo.ready : true;
  const occluded = runtime?.occluded === true;
  const daemon = daemonOverride ?? prismuxDaemonClient;
  const [status, setStatus] = useState<ChiefStatusSnapshotLite | null>(
    initialStatusOverride ?? null,
  );
  const [expanded, setExpanded] = useState<boolean>(() =>
    initialExpanded !== undefined ? initialExpanded : readPersistedChiefSidebarExpanded(),
  );
  const [opening, setOpening] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [deletingSubagentIds, setDeletingSubagentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const fetchStatus = useCallback(
    async (manual = false) => {
      if (!daemonOverride && !daemonReady) return;
      if (manual) setRefreshing(true);
      try {
        const res = await fetchSharedChiefStatus<unknown>(daemon, {
          forceRefresh: manual,
        });
        const parsed = normalizeStatusPayload(res);
        if (parsed) {
          setStatus((prev) =>
            prev && JSON.stringify(prev) === JSON.stringify(parsed) ? prev : parsed,
          );
        }
      } catch {
        // Daemon may still be starting; keep last known snapshot gracefully.
      }
      if (manual) setRefreshing(false);
    },
    [daemon, daemonOverride, daemonReady],
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to Chief slot renames and periodic lightweight status updates
  useEffect(() => {
    if (initialStatusOverride !== undefined) return;
    void fetchStatus();
    const handleChiefUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSlotBroadcastDetail | undefined>).detail;
      if (!detail) return;
      setStatus((prev) => ({
        enabled: detail.enabled !== undefined ? detail.enabled : (prev?.enabled ?? true),
        secretaryName: detail.secretaryName?.trim() || prev?.secretaryName || "主秘书",
        avatarRevision:
          detail.avatarRevision !== undefined
            ? detail.avatarRevision
            : (prev?.avatarRevision ?? null),
        provider: detail.provider || prev?.provider || "codex",
        model: detail.model ?? prev?.model ?? "",
        serverEnvironmentId: prev?.serverEnvironmentId ?? null,
        serverProjectId: prev?.serverProjectId ?? null,
        serverThreadId: prev?.serverThreadId ?? null,
        activeSubagents: prev?.activeSubagents ?? [],
        channelSummary: prev?.channelSummary,
      }));
      invalidateSharedChiefStatusCache(daemon);
      void fetchStatus();
    };
    const handleQqUpdated = () => {
      invalidateSharedChiefStatusCache(daemon);
      void fetchStatus();
    };
    const handleSubagentsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSubagentsBroadcastDetail | undefined>).detail;
      if (detail?.activeSubagents !== undefined) {
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                activeSubagents: detail.activeSubagents!,
              }
            : prev,
        );
      } else if (detail?.deletedThreadId) {
        setStatus((prev) =>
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
      invalidateSharedChiefStatusCache(daemon);
      void fetchStatus();
    };
    window.addEventListener(CHIEF_SLOT_UPDATED_EVENT, handleChiefUpdated);
    window.addEventListener(CHIEF_SUBAGENTS_UPDATED_EVENT, handleSubagentsUpdated);
    window.addEventListener("prismux:qq-config-updated", handleQqUpdated);
    const timer = window.setInterval(() => {
      if (occluded) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetchStatus();
    }, 25_000);
    return () => {
      window.removeEventListener(CHIEF_SLOT_UPDATED_EVENT, handleChiefUpdated);
      window.removeEventListener(CHIEF_SUBAGENTS_UPDATED_EVENT, handleSubagentsUpdated);
      window.removeEventListener("prismux:qq-config-updated", handleQqUpdated);
      window.clearInterval(timer);
    };
  }, [daemon, fetchStatus, initialStatusOverride, occluded]);

  const title = formatChiefWorkspaceCapsuleTitle(status?.secretaryName);
  const secretaryDisplayName = status?.secretaryName?.trim() || "主秘书";
  const isChiefMainActive =
    Boolean(activeThreadId) &&
    Boolean(status?.serverThreadId) &&
    activeThreadId === status?.serverThreadId;
  const activeSubagentCount = status?.activeSubagents.length ?? 0;
  const qqGroupCount = status?.channelSummary?.qqGroupCount ?? 0;
  const hasRunningSubagent =
    status?.activeSubagents.some((sub) => isChiefSubagentRunning(sub.status)) ?? false;
  const totalThreadCount = 1 + activeSubagentCount;
  const isBusy = status?.channelSummary?.mainThreadBusy === true || hasRunningSubagent;
  const subtitleParts: string[] = [];
  if (status?.model) {
    subtitleParts.push(status.model);
  } else if (status?.provider) {
    subtitleParts.push(status.provider);
  }
  if (status?.channelSummary?.qqPrivateConnected) {
    subtitleParts.push("QQ直连");
  } else if (status?.channelSummary?.qqDmBound) {
    subtitleParts.push("QQ已绑定");
  }
  const mainThreadSubtitle = subtitleParts.join(" · ") || "chief-workspace";

  const handleToggleExpanded = () => {
    setExpanded((prev) => {
      const next = !prev;
      writePersistedChiefSidebarExpanded(next);
      if (next && initialStatusOverride === undefined) {
        void fetchStatus();
      }
      return next;
    });
  };

  const handleOpenChiefWorkspace = async () => {
    if (opening) return;
    setOpening(true);
    try {
      const ensured = await daemon.requestJson<{
        ok?: boolean;
        environmentId?: string;
        projectId?: string;
        threadId?: string;
        secretaryName?: string;
      }>("/v1/chief/ensure", {
        method: "POST",
        body: JSON.stringify({}),
      });
      const targetThreadId = ensured?.threadId ?? status?.serverThreadId ?? null;
      const targetEnvId =
        (ensured?.environmentId as EnvironmentId | undefined) ??
        (status?.serverEnvironmentId as EnvironmentId | undefined) ??
        primaryEnvironmentId ??
        null;
      if (targetThreadId && targetEnvId) {
        setStatus((prev) => ({
          secretaryName: ensured?.secretaryName ?? prev?.secretaryName ?? "主秘书",
          provider: prev?.provider ?? "codex",
          model: prev?.model ?? "",
          serverEnvironmentId: targetEnvId,
          serverProjectId: ensured?.projectId ?? prev?.serverProjectId ?? null,
          serverThreadId: targetThreadId,
          activeSubagents: prev?.activeSubagents ?? [],
          channelSummary: prev?.channelSummary,
        }));
        onNavigateToThread(scopeThreadRef(targetEnvId, targetThreadId as ThreadId));
      }
      void fetchStatus();
    } catch {
      if (status?.serverThreadId && (status.serverEnvironmentId || primaryEnvironmentId)) {
        onNavigateToThread(
          scopeThreadRef(
            (status.serverEnvironmentId ?? primaryEnvironmentId) as EnvironmentId,
            status.serverThreadId as ThreadId,
          ),
        );
      }
    }
    setOpening(false);
  };

  const handleDeleteSubagent = async (sub: ChiefStatusSnapshotLite["activeSubagents"][number]) => {
    if (deletingSubagentIds.has(sub.threadId)) return;
    setDeletingSubagentIds((prev) => {
      const next = new Set(prev);
      next.add(sub.threadId);
      return next;
    });
    try {
      const nextSubagents = await requestDeleteChiefSubagent({
        daemon,
        threadId: sub.threadId,
        currentSubagents: status?.activeSubagents ?? [],
      });
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              activeSubagents: nextSubagents,
            }
          : prev,
      );
      emitChiefSubagentsUpdated({
        deletedThreadId: sub.threadId,
        activeSubagents: nextSubagents,
      });
      if (activeThreadId === sub.threadId) {
        const envId = (status?.serverEnvironmentId ?? primaryEnvironmentId) as
          | EnvironmentId
          | undefined;
        if (envId && status?.serverThreadId) {
          onNavigateToThread(scopeThreadRef(envId, status.serverThreadId as ThreadId));
        }
      }
      if (initialStatusOverride === undefined) {
        void fetchStatus();
      }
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

  if (status?.enabled === false) {
    return null;
  }

  return (
    <li
      data-testid="sidebar-chief-workspace-capsule"
      data-sidebar-pinned-top="true"
      draggable={false}
      className="mt-1 mb-1 list-none"
    >
      <button
        type="button"
        draggable={false}
        data-testid="sidebar-chief-workspace-trigger"
        aria-expanded={expanded}
        aria-label={`${title} (${totalThreadCount})：点击展开或收起`}
        onClick={handleToggleExpanded}
        title={`点击展开或收起${title}`}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 text-left text-xs transition-[background-color,border-color,box-shadow,scale] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isChiefMainActive && !expanded
            ? "border-primary/45 bg-primary/12 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]"
            : "border-sidebar-border/60 bg-sidebar-control-surface/35 hover:border-sidebar-border/90 hover:bg-sidebar-control-surface/60",
        )}
      >
        <span className="relative flex size-4 shrink-0 items-center justify-center">
          <ChiefSecretaryAvatar
            size={16}
            alt={`${secretaryDisplayName}头像`}
            avatarRevision={status?.avatarRevision}
          />
          {isBusy ? (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-primary ring-1 ring-sidebar animate-pulse"
            />
          ) : null}
        </span>
        <span
          data-testid="sidebar-chief-workspace-label"
          className="truncate font-semibold tracking-tight text-sidebar-foreground/95"
        >
          {title}
        </span>
        <span
          data-testid="sidebar-chief-workspace-count"
          className={cn(
            "ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full border px-1 text-3xs leading-none font-medium tabular-nums",
            activeSubagentCount > 0
              ? "border-primary/45 bg-primary/14 text-primary"
              : "border-sidebar-border/70 text-sidebar-muted-foreground",
          )}
        >
          {totalThreadCount}
        </span>
      </button>

      <ContinuityDisclosure open={expanded}>
        <div data-testid="sidebar-chief-workspace-children" className="mt-1 py-0.5">
          <div
            data-testid="sidebar-chief-main-card"
            className={cn(
              "group/chief-card rounded-xl px-2 py-1.5 transition-colors",
              isChiefMainActive
                ? "border border-sidebar-border/80 bg-sidebar-row-active/45"
                : "border border-transparent hover:border-sidebar-border/55 hover:bg-sidebar-control-surface/35",
            )}
          >
            <div className="flex h-6 min-w-0 items-center gap-2">
              <button
                type="button"
                tabIndex={expanded ? 0 : -1}
                data-testid="sidebar-chief-main-thread-trigger"
                onClick={() => void handleOpenChiefWorkspace()}
                title={`进入${secretaryDisplayName}的持久化主秘书会话`}
                className="flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-0.5 text-left outline-none transition-colors hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="flex w-3 shrink-0 items-center justify-center">
                  {opening ? (
                    <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
                  ) : isBusy ? (
                    <svg
                      aria-hidden
                      viewBox="0 0 12 12"
                      fill="none"
                      className="size-3 shrink-0 animate-spin text-warning motion-reduce:animate-none"
                    >
                      <circle
                        cx="6"
                        cy="6"
                        r="4.25"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeOpacity="0.22"
                      />
                      <path
                        d="M6 1.75A4.25 4.25 0 1 1 1.75 6"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                      />
                    </svg>
                  ) : (
                    <span
                      aria-hidden
                      className="inline-block size-2 shrink-0 rounded-full bg-success"
                    />
                  )}
                </span>
                <span className="min-w-0 truncate text-sm leading-tight font-medium text-sidebar-foreground/95">
                  {secretaryDisplayName} · 持久主会话
                </span>
                <span className="inline-flex h-4 shrink-0 items-center rounded bg-sidebar-control-surface px-1.5 text-3xs leading-none font-medium text-sidebar-muted-foreground">
                  主会话
                </span>
              </button>
            </div>

            <div className="flex h-5 min-w-0 items-center justify-between gap-1.5 pr-0.5 pl-5">
              <span className="min-w-0 truncate text-2xs leading-none text-sidebar-muted-foreground/85">
                {mainThreadSubtitle}
              </span>
              <button
                type="button"
                tabIndex={expanded ? 0 : -1}
                disabled={refreshing}
                aria-label="刷新主秘书状态"
                title="刷新主秘书状态"
                onClick={(event) => {
                  event.stopPropagation();
                  void fetchStatus(true);
                }}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-0 transition-opacity outline-none group-hover/chief-card:opacity-65 hover:!opacity-100 hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} />
              </button>
            </div>

            {qqGroupCount > 0 && onOpenQqGroups ? (
              <div className="mt-1 pl-3">
                <button
                  type="button"
                  tabIndex={expanded ? 0 : -1}
                  data-testid="sidebar-chief-qq-groups-trigger"
                  onClick={onOpenQqGroups}
                  title={`打开 QQ 群聊实况监视台（共 ${qqGroupCount} 个授权群）`}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-md border px-2 py-1 text-left text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    qqGroupsActive
                      ? "border-primary/40 bg-primary/14 font-medium text-foreground"
                      : "border-transparent text-sidebar-muted-foreground hover:border-sidebar-border/50 hover:bg-sidebar-control-surface/45 hover:text-sidebar-foreground",
                  )}
                >
                  <MessageSquareIcon className="size-3 shrink-0 text-emerald-400" />
                  <span className="min-w-0 flex-1 truncate">QQ 群聊实况</span>
                  <span className="shrink-0 font-mono text-[10px] opacity-80">
                    {qqGroupCount} 群
                  </span>
                </button>
              </div>
            ) : null}

            {activeSubagentCount > 0 && status ? (
              <div data-testid="sidebar-chief-active-subagents" className="mt-1 space-y-0.5 pl-3">
                {status.activeSubagents.map((sub) => {
                  const subActive = activeThreadId === sub.threadId;
                  const subRunning = isChiefSubagentRunning(sub.status);
                  const isDeleting = deletingSubagentIds.has(sub.threadId);
                  const envId = (status.serverEnvironmentId ?? primaryEnvironmentId) as
                    | EnvironmentId
                    | undefined;
                  return (
                    <div
                      key={sub.threadId}
                      data-testid="sidebar-chief-subagent-row"
                      data-subagent-thread-id={sub.threadId}
                      className={cn(
                        "group/chief-subagent relative flex w-full items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors",
                        subActive
                          ? "border-primary/35 bg-primary/12 font-medium text-foreground"
                          : "border-transparent text-sidebar-muted-foreground hover:border-sidebar-border/50 hover:bg-sidebar-control-surface/45 hover:text-sidebar-foreground",
                        isDeleting && "opacity-60",
                      )}
                    >
                      <button
                        type="button"
                        tabIndex={expanded ? 0 : -1}
                        disabled={isDeleting}
                        data-testid="sidebar-chief-subagent-trigger"
                        onClick={() => {
                          if (envId) {
                            onNavigateToThread(scopeThreadRef(envId, sub.threadId as ThreadId));
                          }
                        }}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait"
                      >
                        <span
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            subRunning
                              ? "bg-primary animate-pulse motion-reduce:animate-none"
                              : "bg-success/85",
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate">{sub.title}</span>
                      </button>
                      <span className="relative ml-auto flex h-4 min-w-4 shrink-0 items-center justify-end">
                        {sub.provider ? (
                          <span
                            className={cn(
                              "shrink-0 font-mono text-[9.5px] opacity-65 transition-opacity",
                              isDeleting
                                ? "opacity-0"
                                : "group-hover/chief-subagent:opacity-0 group-focus-within/chief-subagent:opacity-0",
                            )}
                          >
                            {sub.provider}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          tabIndex={expanded ? 0 : -1}
                          disabled={isDeleting}
                          data-testid="sidebar-chief-subagent-delete"
                          data-subagent-thread-id={sub.threadId}
                          aria-label={`删除子代理 ${sub.title}`}
                          title={`删除子代理「${sub.title}」`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleDeleteSubagent(sub);
                          }}
                          className={cn(
                            "absolute right-0 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground transition-opacity outline-none hover:bg-destructive/15 hover:text-destructive focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait",
                            isDeleting
                              ? "pointer-events-auto opacity-100"
                              : "pointer-events-none opacity-0 group-hover/chief-subagent:pointer-events-auto group-hover/chief-subagent:opacity-100 group-focus-within/chief-subagent:pointer-events-auto group-focus-within/chief-subagent:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100",
                          )}
                        >
                          {isDeleting ? (
                            <Loader2Icon className="size-3 animate-spin" />
                          ) : (
                            <Trash2Icon className="size-3" />
                          )}
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      </ContinuityDisclosure>
    </li>
  );
});
