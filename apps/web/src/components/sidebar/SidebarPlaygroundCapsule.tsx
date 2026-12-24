import { scopedThreadKey, scopeThreadRef } from "@prismux/client-runtime/environment";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/shell";
import type { ScopedThreadRef } from "@prismux/core-contracts";
import {
  ChevronRightIcon,
  CircleCheckIcon,
  FolderUpIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { memo, useState } from "react";

import { cn } from "~/lib/utils";
import {
  AgentBrandLogo,
  inferAgentBrandFromModel,
  resolveAgentBrandId,
} from "../../prismux/agentBrand";
import { ContinuityDisclosure } from "../../prismux/motion/ContinuityMotion";
import { hasUnseenCompletion } from "../Sidebar.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOrcaProjectsCopy } from "./orcaProjects/orcaProjectsCopy";

export const PLAYGROUND_SIDEBAR_EXPANDED_STORAGE_KEY =
  "prismux:sidebar:playground-expanded" as const;

function readPersistedPlaygroundExpanded(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PLAYGROUND_SIDEBAR_EXPANDED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writePersistedPlaygroundExpanded(expanded: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PLAYGROUND_SIDEBAR_EXPANDED_STORAGE_KEY, expanded ? "1" : "0");
  } catch {
    // ignore storage failures
  }
}

function isThreadWorking(thread: EnvironmentThreadShell): boolean {
  return thread.latestRun != null && thread.latestRun.completedAt === null;
}

export interface SidebarPlaygroundCapsuleProps {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThreadKey: string | null;
  readonly scratchAvailable: boolean;
  readonly onStartNewScratch: () => void;
  readonly onNavigateToThread: (ref: ScopedThreadRef) => void;
  readonly canPromoteThread?: ((ref: ScopedThreadRef) => boolean) | undefined;
  readonly onPromoteThread?: ((ref: ScopedThreadRef) => void) | undefined;
  readonly onDeleteThread?: ((thread: EnvironmentThreadShell) => void) | undefined;
  readonly initialExpanded?: boolean | undefined;
}

/**
 * First-class Free Chat / Playground (non-Git isolated sandbox) sidebar capsule,
 * sitting directly below the persistent Chief Secretary capsule so casual chats
 * and quick experiments stay cleanly separated from formal repositories.
 */
export const SidebarPlaygroundCapsule = memo(function SidebarPlaygroundCapsule({
  threads,
  activeThreadKey,
  scratchAvailable,
  onStartNewScratch,
  onNavigateToThread,
  canPromoteThread,
  onPromoteThread,
  onDeleteThread,
  initialExpanded,
}: SidebarPlaygroundCapsuleProps) {
  const copy = useOrcaProjectsCopy();
  const [expanded, setExpanded] = useState<boolean>(() =>
    initialExpanded !== undefined ? initialExpanded : readPersistedPlaygroundExpanded(),
  );

  if (!scratchAvailable && threads.length === 0) {
    return null;
  }

  const hasActiveThread =
    activeThreadKey !== null &&
    threads.some(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === activeThreadKey,
    );
  const hasWorkingThread = threads.some(isThreadWorking);
  const effectiveExpanded = expanded || hasActiveThread;

  const handleToggle = () => {
    const next = !effectiveExpanded;
    setExpanded(next);
    writePersistedPlaygroundExpanded(next);
  };

  return (
    <li
      data-testid="sidebar-playground-capsule"
      data-sidebar-playground="true"
      draggable={false}
      className="mt-1 mb-1 list-none"
    >
      <div
        className={cn(
          "group/playground-header flex h-7 w-full items-center gap-1 rounded-lg border px-1.5 text-left text-xs transition-[background-color,border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none",
          hasActiveThread && !effectiveExpanded
            ? "border-primary/45 bg-primary/12 shadow-xs"
            : "border-sidebar-border/60 bg-sidebar-control-surface/35 hover:border-sidebar-border/90 hover:bg-sidebar-control-surface/60",
        )}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                draggable={false}
                data-testid="sidebar-playground-toggle"
                aria-expanded={effectiveExpanded}
                aria-label={`${copy.playgroundTitle} (${threads.length})`}
                onClick={handleToggle}
                className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-sidebar-muted-foreground/80 transition-transform duration-150 motion-reduce:transition-none",
                effectiveExpanded && "rotate-90",
              )}
            />
            <span className="relative flex size-4 shrink-0 items-center justify-center">
              <MessageSquareDashedIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0",
                  hasActiveThread ? "text-primary" : "text-sidebar-muted-foreground",
                )}
              />
              {hasWorkingThread ? (
                <span
                  aria-hidden
                  className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-primary ring-1 ring-sidebar animate-pulse"
                />
              ) : null}
            </span>
            <span
              data-testid="sidebar-playground-label"
              className="min-w-0 truncate font-semibold tracking-tight text-sidebar-foreground/95"
            >
              {copy.playgroundTitle}
            </span>
            <span
              data-testid="sidebar-playground-badge"
              className="inline-flex h-4 shrink-0 items-center rounded border border-sidebar-border/65 bg-sidebar-control-surface/70 px-1 text-3xs leading-none font-medium text-sidebar-muted-foreground"
            >
              {copy.playgroundNonGitBadge}
            </span>
            {threads.length > 0 ? (
              <span
                data-testid="sidebar-playground-count"
                className={cn(
                  "ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full border px-1 text-3xs leading-none font-medium tabular-nums",
                  hasWorkingThread
                    ? "border-primary/45 bg-primary/14 text-primary"
                    : "border-sidebar-border/70 text-sidebar-muted-foreground",
                )}
              >
                {threads.length}
              </span>
            ) : null}
          </TooltipTrigger>
          <TooltipPopup side="right" sideOffset={8} className="max-w-64">
            {copy.playgroundSandboxTooltip}
          </TooltipPopup>
        </Tooltip>

        {scratchAvailable ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-testid="sidebar-playground-new-btn"
                  aria-label={copy.playgroundNewSessionTooltip}
                  onClick={(event) => {
                    event.stopPropagation();
                    setExpanded(true);
                    writePersistedPlaygroundExpanded(true);
                    onStartNewScratch();
                  }}
                  className="inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            >
              <PlusIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
            </TooltipTrigger>
            <TooltipPopup side="top" sideOffset={6}>
              {copy.playgroundNewSessionTooltip}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>

      <ContinuityDisclosure open={effectiveExpanded}>
        <div data-testid="sidebar-playground-children" className="mt-1 space-y-0.5 py-0.5">
          {threads.length === 0 ? (
            <div className="rounded-xl border border-dashed border-sidebar-border/65 bg-sidebar-control-surface/20 px-2.5 py-2">
              <p className="text-2xs leading-relaxed text-sidebar-muted-foreground">
                {copy.playgroundEmptyHint}
              </p>
              {scratchAvailable ? (
                <button
                  type="button"
                  data-testid="sidebar-playground-empty-start-btn"
                  onClick={onStartNewScratch}
                  className="mt-1.5 inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-sidebar-border/70 bg-sidebar-control-surface/60 px-2 text-2xs font-medium text-sidebar-foreground transition-colors hover:border-primary/45 hover:bg-primary/10 hover:text-primary"
                >
                  <PlusIcon aria-hidden className="size-3" />
                  <span>{copy.playgroundEmptyStartAction}</span>
                </button>
              ) : null}
            </div>
          ) : (
            threads.map((thread) => {
              const ref = scopeThreadRef(thread.environmentId, thread.id);
              const key = scopedThreadKey(ref);
              const isActive = activeThreadKey === key;
              const working = isThreadWorking(thread);
              const hasRun = thread.latestRun !== null;
              const isUnread = hasUnseenCompletion(thread);
              const showCompletedCheckmark = !working && hasRun;
              const promotable = Boolean(onPromoteThread && canPromoteThread?.(ref));

              return (
                <div
                  key={key}
                  data-testid={`sidebar-playground-thread-${thread.id}`}
                  className={cn(
                    "group/playground-row relative flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 transition-colors",
                    isActive
                      ? "border border-sidebar-border/80 bg-sidebar-row-active/55 text-sidebar-foreground"
                      : "border border-transparent text-sidebar-foreground/85 hover:border-sidebar-border/50 hover:bg-sidebar-row-hover/65",
                  )}
                >
                  <button
                    type="button"
                    tabIndex={effectiveExpanded ? 0 : -1}
                    onClick={() => onNavigateToThread(ref)}
                    aria-label={thread.title}
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {showCompletedCheckmark ? (
                      <span
                        aria-hidden
                        className="inline-flex size-3.5 shrink-0 items-center justify-center"
                      >
                        <CircleCheckIcon
                          aria-hidden
                          data-orca-status={isUnread ? "unread" : "done"}
                          className={cn(
                            "size-3 shrink-0",
                            isUnread ? "text-success" : "text-success/80",
                          )}
                        />
                      </span>
                    ) : (
                      <span
                        data-agent-logo-breathing={working ? "1" : "0"}
                        className="inline-flex size-3.5 shrink-0 items-center justify-center"
                      >
                        <AgentBrandLogo
                          provider={(() => {
                            const instanceId = thread.modelSelection.instanceId;
                            const direct = resolveAgentBrandId(instanceId);
                            if (direct !== "acp" && direct !== "custom") {
                              return instanceId;
                            }
                            return (
                              inferAgentBrandFromModel(thread.modelSelection.model) ?? instanceId
                            );
                          })()}
                          online={working}
                          breathing={false}
                          size={14}
                        />
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-xs font-medium">
                      {thread.title}
                    </span>
                  </button>

                  {promotable || onDeleteThread ? (
                    <div
                      className={cn(
                        "pointer-events-none absolute right-1 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity",
                        "group-hover/playground-row:pointer-events-auto group-hover/playground-row:static group-hover/playground-row:opacity-100",
                        "group-focus-within/playground-row:pointer-events-auto group-focus-within/playground-row:static group-focus-within/playground-row:opacity-100",
                      )}
                    >
                      {promotable && onPromoteThread ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                data-testid={`sidebar-playground-promote-${thread.id}`}
                                aria-label={copy.playgroundPromoteAction}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onPromoteThread(ref);
                                }}
                                className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-primary/15 hover:text-primary"
                              />
                            }
                          >
                            <FolderUpIcon aria-hidden className="size-3" />
                          </TooltipTrigger>
                          <TooltipPopup side="top" sideOffset={4}>
                            {copy.playgroundPromoteTooltip}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                      {onDeleteThread ? (
                        <button
                          type="button"
                          data-testid={`sidebar-playground-delete-${thread.id}`}
                          aria-label={copy.deleteWorkspaceConfirm}
                          onClick={(event) => {
                            event.stopPropagation();
                            onDeleteThread(thread);
                          }}
                          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        >
                          <Trash2Icon aria-hidden className="size-3" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </ContinuityDisclosure>
    </li>
  );
});
