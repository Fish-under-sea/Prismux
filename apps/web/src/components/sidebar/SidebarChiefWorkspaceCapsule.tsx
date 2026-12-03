/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 Chief Secretary unified workspace capsule */
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@prismux/core-contracts";
import { Loader2Icon, SparklesIcon } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { AgentBrandLogo } from "../../prismux/agentBrand";
import { prismuxDaemonClient, type PrismuxDaemonClient } from "../../prismux/daemonClient";
import {
  CHIEF_SLOT_UPDATED_EVENT,
  type ChiefSlotBroadcastDetail,
} from "../../prismux/PrismuxChiefStatusPill";
import { useOptionalPrismuxRuntime } from "../../prismux/PrismuxRuntimeProvider";
import { formatChiefWorkspaceCapsuleTitle } from "./sidebarWorkspaceGrouping";

export interface ChiefStatusSnapshotLite {
  readonly secretaryName: string;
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
  readonly channelSummary?: {
    readonly qqDmBound?: boolean;
    readonly qqGroupCount?: number;
    readonly emailIntakeMode?: string;
    readonly mainThreadBusy?: boolean;
  } | undefined;
}

export interface SidebarChiefWorkspaceCapsuleProps {
  readonly activeThreadId?: string | null;
  readonly activeEnvironmentId?: EnvironmentId | null;
  readonly primaryEnvironmentId?: EnvironmentId | null;
  readonly onNavigateToThread: (ref: ScopedThreadRef) => void;
  readonly daemonOverride?: Pick<PrismuxDaemonClient, "requestJson">;
  readonly initialStatusOverride?: ChiefStatusSnapshotLite | null;
}

function normalizeStatusPayload(raw: unknown): ChiefStatusSnapshotLite | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const slot =
    typeof obj.slot === "object" && obj.slot !== null
      ? (obj.slot as Record<string, unknown>)
      : obj;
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
          qqDmBound: obj.qqPrivateConnected === true || obj.qqOwnerBound === true,
          qqGroupCount:
            typeof obj.qqAuthorizedGroupCount === "number" ? obj.qqAuthorizedGroupCount : 0,
          ...(typeof obj.emailIntakeMode === "string"
            ? { emailIntakeMode: obj.emailIntakeMode }
            : {}),
          mainThreadBusy: obj.mainThreadRunning === true,
        };

  return {
    secretaryName,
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
 * (`本地 Windows`) with 1:1 unified capsule geometry, right-aligned count pill, and single-click
 * entry semantics (zero extra chevron button).
 */
export const SidebarChiefWorkspaceCapsule = memo(function SidebarChiefWorkspaceCapsule({
  activeThreadId,
  primaryEnvironmentId,
  onNavigateToThread,
  daemonOverride,
  initialStatusOverride,
}: SidebarChiefWorkspaceCapsuleProps) {
  const runtime = useOptionalPrismuxRuntime();
  const daemon = daemonOverride ?? prismuxDaemonClient;
  const [status, setStatus] = useState<ChiefStatusSnapshotLite | null>(
    initialStatusOverride ?? null,
  );
  const [opening, setOpening] = useState(false);

  const fetchStatus = useCallback(async () => {
    if (!daemonOverride && runtime && !runtime.daemonInfo.ready) return;
    try {
      const res = await daemon.requestJson<unknown>("/v1/chief/status");
      const parsed = normalizeStatusPayload(res);
      if (parsed) setStatus(parsed);
    } catch {
      // Daemon may still be starting; keep last known snapshot gracefully.
    }
  }, [daemon, daemonOverride, runtime]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to Chief slot renames and periodic lightweight status updates
  useEffect(() => {
    if (initialStatusOverride !== undefined) return;
    void fetchStatus();
    const handleChiefUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSlotBroadcastDetail | undefined>).detail;
      if (!detail) return;
      setStatus((prev) => ({
        secretaryName: detail.secretaryName?.trim() || prev?.secretaryName || "主秘书",
        provider: detail.provider || prev?.provider || "codex",
        model: detail.model ?? prev?.model ?? "",
        serverEnvironmentId: prev?.serverEnvironmentId ?? null,
        serverProjectId: prev?.serverProjectId ?? null,
        serverThreadId: prev?.serverThreadId ?? null,
        activeSubagents: prev?.activeSubagents ?? [],
        channelSummary: prev?.channelSummary,
      }));
      void fetchStatus();
    };
    window.addEventListener(CHIEF_SLOT_UPDATED_EVENT, handleChiefUpdated);
    const timer = window.setInterval(() => {
      void fetchStatus();
    }, 15_000);
    return () => {
      window.removeEventListener(CHIEF_SLOT_UPDATED_EVENT, handleChiefUpdated);
      window.clearInterval(timer);
    };
  }, [fetchStatus, initialStatusOverride]);

  const title = formatChiefWorkspaceCapsuleTitle(status?.secretaryName);
  const isChiefMainActive =
    Boolean(activeThreadId) &&
    Boolean(status?.serverThreadId) &&
    activeThreadId === status?.serverThreadId;
  const activeSubagentCount = status?.activeSubagents.length ?? 0;
  const isBusy = status?.channelSummary?.mainThreadBusy === true || activeSubagentCount > 0;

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
    } finally {
      setOpening(false);
    }
  };

  return (
    <li data-testid="sidebar-chief-workspace-capsule" className="mt-1 mb-1 list-none">
      <button
        type="button"
        data-testid="sidebar-chief-workspace-trigger"
        onClick={() => void handleOpenChiefWorkspace()}
        title={`进入${title}（持久化主秘书会话，统一受理桌面 / QQ 私聊 / 邮件）`}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 text-left text-xs transition-[background-color,border-color,box-shadow,scale] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isChiefMainActive
            ? "border-primary/45 bg-primary/12 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]"
            : "border-sidebar-border/60 bg-sidebar-control-surface/35 hover:border-sidebar-border/90 hover:bg-sidebar-control-surface/60",
        )}
      >
        {opening ? (
          <Loader2Icon className="size-3.5 shrink-0 animate-spin text-primary" />
        ) : status?.provider ? (
          <span className="relative flex size-3.5 shrink-0 items-center justify-center">
            <AgentBrandLogo provider={status.provider} size={14} />
            {isBusy ? (
              <span
                aria-hidden="true"
                className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-primary ring-1 ring-sidebar animate-pulse"
              />
            ) : null}
          </span>
        ) : (
          <SparklesIcon className="size-3.5 shrink-0 text-primary" />
        )}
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
          {activeSubagentCount > 0 ? activeSubagentCount : 1}
        </span>
      </button>

      {activeSubagentCount > 0 && status ? (
        <div
          data-testid="sidebar-chief-active-subagents"
          className="mt-1 space-y-0.5 pl-2.5"
        >
          {status.activeSubagents.map((sub) => {
            const subActive = activeThreadId === sub.threadId;
            const envId = (status.serverEnvironmentId ?? primaryEnvironmentId) as
              | EnvironmentId
              | undefined;
            return (
              <button
                key={sub.threadId}
                type="button"
                onClick={() => {
                  if (envId) {
                    onNavigateToThread(scopeThreadRef(envId, sub.threadId as ThreadId));
                  }
                }}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md border px-2 py-1 text-left text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  subActive
                    ? "border-primary/35 bg-primary/12 font-medium text-foreground"
                    : "border-transparent text-sidebar-muted-foreground hover:border-sidebar-border/50 hover:bg-sidebar-control-surface/45 hover:text-sidebar-foreground",
                )}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-primary animate-pulse" />
                <span className="min-w-0 flex-1 truncate">{sub.title}</span>
                {sub.provider ? (
                  <span className="shrink-0 font-mono text-[9.5px] opacity-65">
                    {sub.provider}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </li>
  );
});
