/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 Chief Secretary Chinese workspace capsule */
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@prismux/core-contracts";
import { ChevronRightIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { AgentBrandLogo } from "../../prismux/agentBrand";
import { prismuxDaemonClient, type PrismuxDaemonClient } from "../../prismux/daemonClient";
import { ContinuityDisclosure } from "../../prismux/motion/ContinuityMotion";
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
  const channelSummary =
    typeof obj.channels === "object" && obj.channels !== null
      ? (obj.channels as ChiefStatusSnapshotLite["channelSummary"])
      : undefined;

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
 * Top-level Chief Secretary Workspace capsule mounted directly above the local host group
 * (`本地 Windows`) with 1:1 capsule geometry. Clicking ensures/resumes the persistent Chief
 * Main Thread; expanding smoothly reveals the main thread and active delegated subagents.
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
  const [expanded, setExpanded] = useState(false);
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
    } catch {
      // Fallback: if already bound locally, navigate directly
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
    <li
      data-testid="sidebar-chief-workspace-capsule"
      className="mt-1 mb-1 list-none"
    >
      <div
        className={cn(
          "group/chief-capsule flex h-7 w-full items-center gap-1 rounded-lg border px-1.5 text-left text-xs transition-[background-color,border-color,box-shadow] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
          isChiefMainActive
            ? "border-primary/45 bg-primary/12 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]"
            : "border-sidebar-border/60 bg-sidebar-control-surface/35 hover:border-sidebar-border/90 hover:bg-sidebar-control-surface/60",
        )}
      >
        <button
          type="button"
          data-testid="sidebar-chief-workspace-trigger"
          onClick={() => void handleOpenChiefWorkspace()}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-left outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          title={`进入${title}（持久化主秘书会话，统一受理桌面 / QQ 私聊 / 邮件）`}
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
                ? "border-primary/40 bg-primary/14 text-primary"
                : "border-sidebar-border/70 text-sidebar-muted-foreground",
            )}
          >
            {activeSubagentCount > 0 ? activeSubagentCount : 1}
          </span>
        </button>

        {activeSubagentCount > 0 || status?.serverThreadId ? (
          <button
            type="button"
            aria-label={expanded ? `收起${title}列表` : `展开${title}与子代理`}
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground/80 transition-colors hover:bg-sidebar-accent/70 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ChevronRightIcon
              className={cn(
                "size-3 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
                expanded && "rotate-90",
              )}
            />
          </button>
        ) : null}
      </div>

      <ContinuityDisclosure open={expanded}>
        <div className="mt-1 ml-2.5 space-y-0.5 border-l border-sidebar-border/60 pl-2">
          <button
            type="button"
            onClick={() => void handleOpenChiefWorkspace()}
            className={cn(
              "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11.5px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isChiefMainActive
                ? "bg-primary/12 font-medium text-foreground"
                : "text-sidebar-muted-foreground hover:bg-sidebar-accent/55 hover:text-sidebar-foreground",
            )}
          >
            <span className="size-1.5 shrink-0 rounded-full bg-success" />
            <span className="truncate">{status?.secretaryName || "主秘书"} · 持久主会话</span>
          </button>
          {status?.activeSubagents.map((sub) => {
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
                  "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  subActive
                    ? "bg-primary/12 font-medium text-foreground"
                    : "text-sidebar-muted-foreground hover:bg-sidebar-accent/55 hover:text-sidebar-foreground",
                )}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-primary animate-pulse" />
                <span className="truncate">{sub.title}</span>
              </button>
            );
          })}
        </div>
      </ContinuityDisclosure>
    </li>
  );
});
