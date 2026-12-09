import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
  type UsageSummary,
} from "@prismux/core-contracts";
import {
  formatTokens,
  formatUsageCurrency,
  makeWindow,
  type UsageCurrency,
} from "@prismux/core-shared/usageFormat";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  BotIcon,
  CheckIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  GitBranchIcon,
  LayersIcon,
  MonitorIcon,
  RadarIcon,
  RotateCwIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldQuestionIcon,
  SkipForwardIcon,
  SquareIcon,
  WifiIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { newMessageId } from "../../lib/utils";
import { isChiefWorkspaceProject } from "../sidebar/sidebarWorkspaceGrouping";
import {
  useProjects,
  useThreadCheckpointSummaries,
  useVisibleThreadShells,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  threadEnvironment,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  analyzeCacheAssassinEvents,
  readStoredCacheRadarTtlMinutes,
} from "../usage/cacheAssassinRadar";
import { resolveCacheCauseMessage } from "../usage/UsageCacheRadarSection";
import {
  computeUsageCallSummaryMetrics,
  formatCacheHitRate,
  useUsageCallLogs,
  type BackendUsageCallLogLike,
} from "../usage/usageCallTelemetryStore";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { resolveUsageProviderDisplay, useConfiguredUsageProviders } from "../usage/usageProviders";
import {
  buildPocketReviewDeck,
  formatPocketRejectFeedbackPrompt,
  isLiveRunningStatus,
  POCKET_SWIPE_THRESHOLD_PX,
  readReviewedPocketCardIds,
  resolvePocketSwipeDecision,
  writePocketDesktopOptOut,
  writeReviewedPocketCardIds,
  type PocketApprovalCard,
  type PocketDiffCard,
  type PocketReviewCard,
  type PocketReviewFilterKind,
  type PocketTabId,
  type PocketThreadFeedSnapshot,
} from "./pocketReview.logic";

export const POCKET_REVIEW_MESSAGES = {
  pageTitle: msg("Pocket Review"),
  desktopViewButton: msg("Desktop View"),
  tabReview: msg("Review"),
  tabLive: msg("Live"),
  tabOverview: msg("Overview"),
  filterAll: msg("All"),
  filterApprovals: msg("Approvals"),
  filterDiffs: msg("Changes"),
  filterAllProjects: msg("All projects"),
  cardKindApproval: msg("Approval"),
  cardKindDiff: msg("Code Diff"),
  swipeApproveStamp: msg("Approve"),
  swipeRejectStamp: msg("Reject"),
  actionReject: msg("Reject"),
  actionSkip: msg("Skip"),
  actionApprove: msg("Approve"),
  actionApproveAlways: msg("Always allow"),
  actionMarkReviewed: msg("Reviewed"),
  actionSendBack: msg("Request changes"),
  rejectPanelTitle: msg("Send revision feedback"),
  rejectChipAddTests: msg("Add unit tests"),
  rejectChipNarrowScope: msg("Narrow change scope"),
  rejectChipEdgeCases: msg("Check edge cases"),
  rejectPlaceholder: msg("Optional review note for the agent..."),
  rejectSendButton: msg("Send feedback"),
  rejectCancelButton: msg("Cancel"),
  quickInterjectPlaceholder: msg("Send a quick instruction to this thread..."),
  quickInterjectSend: msg("Send"),
  emptyDeckTitle: msg("All caught up"),
  emptyDeckDesc: msg(
    "No pending approvals or unreviewed code diffs right now. Live agents and daily spend are available in the tabs below.",
  ),
  resetReviewedButton: msg("Restore reviewed cards"),
  liveRunningHeading: msg("Active agents"),
  liveNoRunning: msg("No agents are currently running."),
  liveStopButton: msg("Stop"),
  liveOpenThread: msg("Open"),
  chiefQuickHeading: msg("Chief Secretary"),
  chiefQuickPlaceholder: msg("Dispatch a quick task to Chief Secretary..."),
  chiefQuickNoThread: msg("Start a Chief Secretary session on desktop to enable quick dispatch."),
  recentThreadsHeading: msg("Recent threads"),
  overviewTodaySpend: msg("Today's spend"),
  overviewTodayTokens: msg("Today's tokens"),
  overviewCacheHit: msg("Cache hit rate"),
  overviewCacheRadarTitle: msg("Cache Assassin Radar"),
  overviewCacheRadarHealthy: msg("Prompt cache is healthy today with zero sudden drops."),
  overviewOpenRadar: msg("Inspect Radar"),
  overviewConnectionTitle: msg("Local remote link"),
  overviewConnectedCount: msg("{count} environment(s) connected"),
  overviewStatusOnline: msg("Online"),
  overviewStatusOffline: msg("Offline"),
  toastApproved: msg("Approval submitted"),
  toastRejected: msg("Approval rejected"),
  toastReviewed: msg("Marked as reviewed"),
  toastFeedbackSent: msg("Feedback sent to agent"),
  toastStopped: msg("Interrupt signal sent"),
  toastInstructionSent: msg("Instruction sent"),
  toastActionFailed: msg("Action failed"),
} as const;

const MAX_WATCHED_RECENT_THREADS = 8;

const CURRENCY_BADGE_LABELS: Readonly<Record<UsageCurrency, string>> = {
  CNY: "CNY ¥",
  USD: "USD $",
};

function currentIsoTimestamp(): string {
  return new Date().toISOString();
}

function toEpochMs(value: DateTime.Utc | string | null | undefined): number {
  if (!value) return 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return DateTime.toEpochMillis(value);
}

function extractTodayBackendLogs(
  environments: readonly EnvironmentUsageStatus[],
): readonly BackendUsageCallLogLike[] {
  const out: BackendUsageCallLogLike[] = [];
  for (const env of environments) {
    const summary = env.summary as
      | (UsageSummary & { readonly callLogs?: readonly BackendUsageCallLogLike[] | undefined })
      | null;
    if (Array.isArray(summary?.callLogs)) {
      for (const entry of summary.callLogs) {
        if (entry) out.push(entry);
      }
    }
  }
  return out;
}

interface PocketThreadWatcherProps {
  readonly shell: EnvironmentThreadShell;
  readonly projectName: string;
  readonly isChiefWorkspace: boolean;
  readonly onSnapshot: (key: string, snapshot: PocketThreadFeedSnapshot) => void;
  readonly onUnmount: (key: string) => void;
}

/** Subscribes to one thread's live approvals & checkpoints without bloating the parent component. */
function PocketThreadWatcher({
  shell,
  projectName,
  isChiefWorkspace,
  onSnapshot,
  onUnmount,
}: PocketThreadWatcherProps) {
  const ref: ScopedThreadRef = scopeThreadRef(shell.environmentId, shell.id);
  const key = `${shell.environmentId}:${shell.id}`;
  useEnvironmentThread(shell.environmentId, shell.id);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const checkpoints = useThreadCheckpointSummaries(ref);
  const approvals = pendingRequests?.approvals ?? [];

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- reports live subscribed thread approvals & checkpoints up to the unified pocket deck
  useEffect(() => {
    onSnapshot(key, {
      environmentId: shell.environmentId,
      threadId: shell.id,
      projectId: shell.projectId,
      projectName,
      threadTitle: shell.title,
      providerInstanceId: shell.providerInstanceId,
      model: shell.modelSelection.model,
      branch: shell.branch ?? null,
      isChiefWorkspace,
      updatedAtMs: toEpochMs(shell.updatedAt),
      summaryText: shell.source.latestVisibleMessage?.text ?? null,
      approvals,
      checkpoints,
    });
  }, [
    approvals,
    checkpoints,
    isChiefWorkspace,
    key,
    onSnapshot,
    projectName,
    shell.branch,
    shell.environmentId,
    shell.id,
    shell.source.latestVisibleMessage?.text,
    shell.modelSelection.model,
    shell.projectId,
    shell.providerInstanceId,
    shell.title,
    shell.updatedAt,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- removes thread feed entry when no longer watched
  useEffect(() => () => onUnmount(key), [key, onUnmount]);

  return null;
}

export function PocketReviewPage() {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const navigate = useNavigate();

  const { environments } = useEnvironments();
  const projects = useProjects();
  const visibleThreads = useVisibleThreadShells();
  const configuredProviders = useConfiguredUsageProviders();

  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const [activeTab, setActiveTab] = useState<PocketTabId>("review");
  const [filterKind, setFilterKind] = useState<PocketReviewFilterKind>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [reviewedCardIds, setReviewedCardIds] = useState<ReadonlySet<string>>(() =>
    readReviewedPocketCardIds(),
  );
  const [skippedCardIds, setSkippedCardIds] = useState<readonly string[]>([]);
  const [feedsByKey, setFeedsByKey] = useState<Record<string, PocketThreadFeedSnapshot>>({});
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [rejectingCardId, setRejectingCardId] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState("");
  const [interjectText, setInterjectText] = useState("");
  const [chiefMessage, setChiefMessage] = useState("");
  const [sendingChief, setSendingChief] = useState(false);
  const [stoppingThreadKey, setStoppingThreadKey] = useState<string | null>(null);
  const [currency, setCurrency] = useState<UsageCurrency>(
    () => readUsagePagePreferences().currency ?? "USD",
  );

  // Pointer-driven swipe gesture state for the top card
  const dragOriginXRef = useRef<number | null>(null);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  // Today usage window for Tab 3 (Overview)
  const [todayWindow] = useState(() => makeWindow(1, undefined, "day"));
  const todayUsage = useUsage(todayWindow);
  const backendLogs = extractTodayBackendLogs(todayUsage.environments);
  const mergedLogs = useUsageCallLogs(backendLogs);
  const todayStartMs = Date.parse(`${todayWindow.sinceDay}T00:00:00`) || 0;
  const todayCallLogs = mergedLogs.filter((log) => log.timestamp >= todayStartMs);
  const todayCallSummary = computeUsageCallSummaryMetrics(todayCallLogs, {
    uncachedInputTokens: todayUsage.merged.uncachedInputTokens,
    cachedInputTokens: todayUsage.merged.cachedInputTokens,
    cacheCreationTokens: todayUsage.merged.cacheCreationTokens,
    outputTokens: todayUsage.merged.outputTokens,
  });
  const todayRadarReport = analyzeCacheAssassinEvents(todayCallLogs, {
    ttlMinutes: readStoredCacheRadarTtlMinutes(),
  });

  const projectById = new Map(projects.map((project) => [project.id, project]));
  const nonArchivedThreads = visibleThreads
    .filter((shell) => shell.archivedAt == null && shell.deletedAt == null)
    .toSorted((a, b) => toEpochMs(b.updatedAt) - toEpochMs(a.updatedAt));

  // Watch every thread with a pending approval + the most recently active threads
  const watchedThreads: EnvironmentThreadShell[] = [];
  const watchedIds = new Set<string>();
  for (const shell of nonArchivedThreads) {
    if (shell.hasPendingApprovals) {
      watchedThreads.push(shell);
      watchedIds.add(`${shell.environmentId}:${shell.id}`);
    }
  }
  for (const shell of nonArchivedThreads) {
    if (watchedThreads.length >= MAX_WATCHED_RECENT_THREADS + 4) break;
    const key = `${shell.environmentId}:${shell.id}`;
    if (!watchedIds.has(key)) {
      watchedThreads.push(shell);
      watchedIds.add(key);
    }
  }

  const handleFeedSnapshot = (key: string, snapshot: PocketThreadFeedSnapshot) => {
    setFeedsByKey((prev) => {
      const existing = prev[key];
      if (
        existing &&
        existing.updatedAtMs === snapshot.updatedAtMs &&
        existing.approvals === snapshot.approvals &&
        existing.checkpoints === snapshot.checkpoints &&
        existing.summaryText === snapshot.summaryText
      ) {
        return prev;
      }
      return { ...prev, [key]: snapshot };
    });
  };

  const handleFeedUnmount = (key: string) => {
    setFeedsByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const allFeeds = Object.values(feedsByKey);
  const deck = buildPocketReviewDeck(allFeeds, {
    reviewedCardIds,
    skippedCardIds,
    filterKind,
    projectId: projectFilter,
  });
  const totalPendingCount = buildPocketReviewDeck(allFeeds, { reviewedCardIds }).length;
  const topCard = deck[0] ?? null;
  const nextCard = deck[1] ?? null;

  const runningThreads = nonArchivedThreads.filter((shell) =>
    isLiveRunningStatus(shell.source.status),
  );
  const chiefThread =
    nonArchivedThreads.find((shell) => {
      const project = projectById.get(shell.projectId);
      return project ? isChiefWorkspaceProject(project) : false;
    }) ?? null;

  const availableProjects = projects
    .filter((project) => project.archivedAt == null)
    .toSorted((a, b) => a.title.localeCompare(b.title));

  const handleSwitchToDesktop = () => {
    writePocketDesktopOptOut(true);
    void navigate({ to: "/" });
  };

  const handleOpenThreadInDesktop = (environmentId: EnvironmentId, threadId: ThreadId) => {
    writePocketDesktopOptOut(true);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const handleToggleCurrency = () => {
    const nextCurrency: UsageCurrency = currency === "USD" ? "CNY" : "USD";
    setCurrency(nextCurrency);
    const saved = readUsagePagePreferences();
    saveUsagePagePreferences({ ...saved, currency: nextCurrency });
  };

  const markCardReviewed = (cardId: string) => {
    setReviewedCardIds((prev) => {
      const next = new Set(prev);
      next.add(cardId);
      writeReviewedPocketCardIds(next);
      return next;
    });
    setSkippedCardIds((prev) => prev.filter((id) => id !== cardId));
  };

  const handleSkipTopCard = (card: PocketReviewCard) => {
    setRejectingCardId(null);
    setSkippedCardIds((prev) => [...prev.filter((id) => id !== card.cardId), card.cardId]);
  };

  const submitApprovalDecision = async (
    card: PocketApprovalCard,
    decision: ProviderApprovalDecision,
  ) => {
    if (busyCardId) return;
    if (!readEnvironmentScope(card.environmentId, AuthOrchestrationOperateScope)) return;
    setBusyCardId(card.cardId);
    const result = await respondToApproval({
      environmentId: card.environmentId,
      input: {
        threadId: card.threadId,
        requestId: card.approval.requestId as RuntimeRequestId,
        decision,
      },
    });
    setBusyCardId(null);
    if (result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title:
            decision === "decline" || decision === "cancel"
              ? m(POCKET_REVIEW_MESSAGES.toastRejected)
              : m(POCKET_REVIEW_MESSAGES.toastApproved),
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(POCKET_REVIEW_MESSAGES.toastActionFailed),
          description: failure instanceof Error ? failure.message : String(failure),
        }),
      );
    }
  };

  const dispatchTurnText = async (
    shellOrCard: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly providerInstanceId?: string | undefined;
      readonly model: string;
    },
    text: string,
  ): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (!readEnvironmentScope(shellOrCard.environmentId, AuthOrchestrationOperateScope)) {
      return false;
    }
    const matchingShell = visibleThreads.find(
      (candidate) =>
        candidate.environmentId === shellOrCard.environmentId &&
        candidate.id === shellOrCard.threadId,
    );
    const result = await startTurn({
      environmentId: shellOrCard.environmentId,
      input: {
        threadId: shellOrCard.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: trimmed,
          attachments: [],
        },
        modelSelection: matchingShell?.modelSelection ?? {
          instanceId: (shellOrCard.providerInstanceId ?? "claude") as never,
          model: shellOrCard.model,
        },
        runtimeMode: matchingShell?.runtimeMode ?? "approval-required",
        interactionMode: matchingShell?.interactionMode ?? "default",
        createdAt: currentIsoTimestamp(),
      },
    });
    if (result._tag === "Success") {
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(POCKET_REVIEW_MESSAGES.toastActionFailed),
          description: failure instanceof Error ? failure.message : String(failure),
        }),
      );
    }
    return false;
  };

  const handleApproveTopCard = async (card: PocketReviewCard) => {
    if (card.kind === "approval") {
      await submitApprovalDecision(card, "accept");
      return;
    }
    markCardReviewed(card.cardId);
    setRejectingCardId(null);
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(POCKET_REVIEW_MESSAGES.toastReviewed),
      }),
    );
  };

  const handleRejectTopCard = async (card: PocketReviewCard) => {
    if (card.kind === "approval") {
      await submitApprovalDecision(card, "decline");
      return;
    }
    setRejectingCardId(card.cardId);
    setRejectNote("");
  };

  const handleSubmitDiffRejection = async (card: PocketDiffCard) => {
    if (busyCardId) return;
    setBusyCardId(card.cardId);
    const prompt = formatPocketRejectFeedbackPrompt(card, rejectNote);
    const ok = await dispatchTurnText(card, prompt);
    setBusyCardId(null);
    if (ok) {
      markCardReviewed(card.cardId);
      setRejectingCardId(null);
      setRejectNote("");
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: m(POCKET_REVIEW_MESSAGES.toastFeedbackSent),
        }),
      );
    }
  };

  const handleQuickInterject = async () => {
    if (!topCard || !interjectText.trim() || busyCardId) return;
    setBusyCardId(topCard.cardId);
    const ok = await dispatchTurnText(topCard, interjectText);
    setBusyCardId(null);
    if (ok) {
      setInterjectText("");
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: m(POCKET_REVIEW_MESSAGES.toastInstructionSent),
        }),
      );
    }
  };

  const handleSendChiefMessage = async () => {
    if (!chiefThread || !chiefMessage.trim() || sendingChief) return;
    setSendingChief(true);
    const ok = await dispatchTurnText(
      {
        environmentId: chiefThread.environmentId,
        threadId: chiefThread.id,
        providerInstanceId: chiefThread.providerInstanceId,
        model: chiefThread.modelSelection.model,
      },
      chiefMessage,
    );
    setSendingChief(false);
    if (ok) {
      setChiefMessage("");
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: m(POCKET_REVIEW_MESSAGES.toastInstructionSent),
        }),
      );
    }
  };

  const handleStopThread = async (shell: EnvironmentThreadShell) => {
    const key = `${shell.environmentId}:${shell.id}`;
    if (stoppingThreadKey === key) return;
    if (!readEnvironmentScope(shell.environmentId, AuthOrchestrationOperateScope)) return;
    setStoppingThreadKey(key);
    const result = await interruptTurn({
      environmentId: shell.environmentId,
      input: { threadId: shell.id },
    });
    setStoppingThreadKey(null);
    if (result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(POCKET_REVIEW_MESSAGES.toastStopped),
        }),
      );
    }
  };

  // Pointer gesture handlers for swipeable top card
  const handleCardPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (rejectingCardId !== null) return;
    if ((event.target as HTMLElement).closest("button, textarea, input, pre")) return;
    dragOriginXRef.current = event.clientX;
    setIsDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleCardPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginXRef.current === null) return;
    const delta = event.clientX - dragOriginXRef.current;
    setDragOffsetX(Math.max(-220, Math.min(220, delta)));
  };

  const handleCardPointerEnd = () => {
    if (dragOriginXRef.current === null) return;
    const decision = resolvePocketSwipeDecision(dragOffsetX, POCKET_SWIPE_THRESHOLD_PX);
    dragOriginXRef.current = null;
    setIsDragging(false);
    setDragOffsetX(0);
    if (!topCard) return;
    if (decision === "approve") {
      void handleApproveTopCard(topCard);
    } else if (decision === "reject") {
      void handleRejectTopCard(topCard);
    }
  };

  const swipeRatio = Math.max(-1, Math.min(1, dragOffsetX / POCKET_SWIPE_THRESHOLD_PX));
  const selectedProjectName =
    projectFilter === "all"
      ? m(POCKET_REVIEW_MESSAGES.filterAllProjects)
      : (projectById.get(projectFilter as never)?.title ??
        m(POCKET_REVIEW_MESSAGES.filterAllProjects));

  return (
    <div
      data-testid="pocket-review-page"
      className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground"
    >
      {/* Background live thread watchers */}
      {watchedThreads.map((shell) => {
        const project = projectById.get(shell.projectId);
        return (
          <PocketThreadWatcher
            key={`${shell.environmentId}:${shell.id}`}
            shell={shell}
            projectName={project?.title ?? gt("Workspace")}
            isChiefWorkspace={project ? isChiefWorkspaceProject(project) : false}
            onSnapshot={handleFeedSnapshot}
            onUnmount={handleFeedUnmount}
          />
        );
      })}

      {/* Unified Minimal Sticky Header (Brand + Context Filter) */}
      <header
        data-pocket-topbar="1"
        className="shrink-0 border-b border-border/65 bg-card/88 backdrop-blur-md [[data-pmx-glass='1']_&]:bg-background/55"
      >
        <div className="mx-auto flex w-full max-w-lg flex-col px-4">
          {/* Primary single-row bar */}
          <div className="flex h-12 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  environments.length > 0 ? "bg-primary" : "bg-muted-foreground/45",
                )}
                style={
                  environments.length > 0
                    ? { boxShadow: "0 0 8px var(--pmx-accent, var(--primary))" }
                    : undefined
                }
              />
              <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
                {m(POCKET_REVIEW_MESSAGES.pageTitle)}
              </h1>
              {totalPendingCount > 0 ? (
                <span className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-primary/15 px-1.5 text-3xs font-semibold text-primary tabular-nums">
                  {totalPendingCount}
                </span>
              ) : null}
            </div>

            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="pocket-switch-desktop-btn"
              onClick={handleSwitchToDesktop}
              className="h-7 shrink-0 rounded-full border border-border/60 bg-background/45 px-2.5 text-2xs font-medium text-foreground/85 hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <MonitorIcon className="size-3.5" aria-hidden />
              <span>{m(POCKET_REVIEW_MESSAGES.desktopViewButton)}</span>
            </Button>
          </div>

          {/* Integrated slim filter bar for Review tab */}
          {activeTab === "review" ? (
            <div
              data-pocket-filter-bar="1"
              className="flex items-center justify-between gap-2 border-t border-border/40 py-2"
            >
              <div
                role="group"
                aria-label={m(POCKET_REVIEW_MESSAGES.tabReview)}
                className="inline-flex h-7 items-center gap-0.5 rounded-full bg-foreground/[0.05] p-0.5 dark:bg-white/[0.06]"
              >
                {(
                  [
                    { id: "all", label: m(POCKET_REVIEW_MESSAGES.filterAll) },
                    { id: "approval", label: m(POCKET_REVIEW_MESSAGES.filterApprovals) },
                    { id: "diff", label: m(POCKET_REVIEW_MESSAGES.filterDiffs) },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={filterKind === opt.id}
                    onClick={() => setFilterKind(opt.id)}
                    className={cn(
                      "inline-flex h-full cursor-pointer items-center rounded-full px-2.5 text-2xs font-medium whitespace-nowrap transition-colors",
                      filterKind === opt.id
                        ? "bg-background text-foreground shadow-2xs dark:bg-white/14"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {availableProjects.length > 1 ? (
                <Select
                  value={projectFilter}
                  onValueChange={(next) => setProjectFilter(next ?? "all")}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={m(POCKET_REVIEW_MESSAGES.filterAllProjects)}
                    className="h-7 w-auto max-w-40 min-w-24 rounded-full border-border/60 bg-background/45 text-2xs"
                  >
                    <SelectValue>
                      <span className="truncate">{selectedProjectName}</span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end">
                    <SelectItem value="all">
                      {m(POCKET_REVIEW_MESSAGES.filterAllProjects)}
                    </SelectItem>
                    {availableProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {/* Main scrollable content body */}
      <main className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4">
        <div className="mx-auto flex w-full max-w-lg flex-col gap-3">
          {activeTab === "review" ? (
            <>
              {/* Swipe card stack */}
              {topCard ? (
                <div className="flex flex-col gap-3">
                  <div className="relative pt-1 pb-2">
                    {/* Underlying preview card */}
                    {nextCard ? (
                      <div
                        aria-hidden
                        className="pointer-events-none absolute inset-x-3 top-3 bottom-0 rounded-2xl border border-border/60 bg-card/55 opacity-55"
                      />
                    ) : null}

                    {/* Active draggable top card */}
                    <div
                      data-testid="pocket-swipe-card"
                      data-card-kind={topCard.kind}
                      onPointerDown={handleCardPointerDown}
                      onPointerMove={handleCardPointerMove}
                      onPointerUp={handleCardPointerEnd}
                      onPointerCancel={handleCardPointerEnd}
                      style={{
                        transform: `translate3d(${dragOffsetX}px, 0, 0) rotate(${dragOffsetX * 0.03}deg)`,
                        transition: isDragging
                          ? "none"
                          : "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)",
                      }}
                      className="relative flex touch-pan-y flex-col gap-3 rounded-2xl border border-border/80 bg-card p-4 shadow-md select-none [[data-pmx-glass='1']_&]:bg-background/65"
                    >
                      {/* Swipe direction stamps */}
                      {swipeRatio > 0.2 ? (
                        <span
                          style={{ opacity: Math.min(1, swipeRatio) }}
                          className="pointer-events-none absolute top-4 right-4 z-10 rounded-lg border-2 border-primary bg-primary/15 px-2.5 py-0.5 text-xs font-bold tracking-wide text-primary uppercase"
                        >
                          {topCard.kind === "approval"
                            ? m(POCKET_REVIEW_MESSAGES.swipeApproveStamp)
                            : m(POCKET_REVIEW_MESSAGES.actionMarkReviewed)}
                        </span>
                      ) : null}
                      {swipeRatio < -0.2 ? (
                        <span
                          style={{ opacity: Math.min(1, Math.abs(swipeRatio)) }}
                          className="pointer-events-none absolute top-4 left-4 z-10 rounded-lg border-2 border-destructive bg-destructive/15 px-2.5 py-0.5 text-xs font-bold tracking-wide text-destructive uppercase"
                        >
                          {m(POCKET_REVIEW_MESSAGES.swipeRejectStamp)}
                        </span>
                      ) : null}

                      {/* Card header metadata */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Badge
                            variant={
                              topCard.kind === "approval"
                                ? topCard.guide.level === "danger"
                                  ? "error"
                                  : topCard.guide.level === "info"
                                    ? "info"
                                    : "warning"
                                : "outline"
                            }
                            size="sm"
                          >
                            {topCard.kind === "approval"
                              ? topCard.guide.levelLabelZh
                              : m(POCKET_REVIEW_MESSAGES.cardKindDiff)}
                          </Badge>
                          <span className="truncate text-xs font-semibold text-foreground">
                            {topCard.projectName}
                          </span>
                          {topCard.branch ? (
                            <span className="inline-flex max-w-36 items-center gap-1 truncate rounded-md bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                              <GitBranchIcon className="size-2.5 shrink-0" aria-hidden />
                              <span className="truncate">{topCard.branch}</span>
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            handleOpenThreadInDesktop(topCard.environmentId, topCard.threadId)
                          }
                          aria-label={m(POCKET_REVIEW_MESSAGES.liveOpenThread)}
                          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
                        >
                          <ExternalLinkIcon className="size-3.5" aria-hidden />
                        </button>
                      </div>

                      {/* Thread title & provider */}
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        {(() => {
                          const display = resolveUsageProviderDisplay(
                            topCard.providerInstanceId,
                            configuredProviders.entries,
                          );
                          return (
                            <ProviderInstanceIcon
                              driverKind={
                                display.driverKind ?? ProviderDriverKind.make("acpRegistry")
                              }
                              displayName={display.label}
                              acpRegistryAgentId={display.acpRegistryAgentId}
                              acpRegistryIconUrl={display.acpRegistryIconUrl}
                              instanceId={display.instanceId}
                              className="size-4 shrink-0"
                            />
                          );
                        })()}
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                          {topCard.threadTitle}
                        </span>
                        <span className="shrink-0 text-2xs tabular-nums">1 / {deck.length}</span>
                      </div>

                      {/* Card body: Approval vs Diff */}
                      {topCard.kind === "approval" ? (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                            {topCard.guide.level === "danger" ? (
                              <ShieldAlertIcon
                                className="size-4 shrink-0 text-destructive"
                                aria-hidden
                              />
                            ) : topCard.guide.level === "info" ? (
                              <ShieldCheckIcon className="size-4 shrink-0 text-info" aria-hidden />
                            ) : (
                              <ShieldQuestionIcon
                                className="size-4 shrink-0 text-warning"
                                aria-hidden
                              />
                            )}
                            <span>{topCard.guide.titleZh}</span>
                          </div>

                          {topCard.approval.detail ? (
                            <pre className="max-h-36 overflow-auto rounded-xl border border-border/70 bg-background/75 px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all text-foreground select-text">
                              {topCard.approval.detail}
                            </pre>
                          ) : null}

                          <div
                            className={cn(
                              "flex flex-col gap-1.5 rounded-xl border px-3 py-2.5 text-xs leading-relaxed",
                              topCard.guide.level === "danger"
                                ? "border-destructive/30 bg-destructive/8"
                                : topCard.guide.level === "info"
                                  ? "border-info/30 bg-info/8"
                                  : "border-warning/30 bg-warning/8",
                            )}
                          >
                            <p className="text-foreground">{topCard.guide.whatZh}</p>
                            <p className="text-2xs text-muted-foreground">
                              {topCard.guide.impactZh}
                            </p>
                          </div>

                          {topCard.approval.options?.some(
                            (opt) => opt.decision === "acceptForSession",
                          ) ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={
                                busyCardId !== null ||
                                topCard.approval.responseCapability !== "live"
                              }
                              onClick={() =>
                                void submitApprovalDecision(topCard, "acceptForSession")
                              }
                              className="w-full"
                            >
                              {m(POCKET_REVIEW_MESSAGES.actionApproveAlways)}
                            </Button>
                          ) : null}
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2.5">
                          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                              <FileCode2Icon className="size-3.5 text-primary" aria-hidden />
                              {gt("{count} files changed", { count: topCard.totalFileCount })}
                            </span>
                            <div className="flex items-center gap-2 font-mono text-xs font-semibold">
                              <span className="text-diff-addition">+{topCard.totalAdditions}</span>
                              <span className="text-diff-deletion">-{topCard.totalDeletions}</span>
                            </div>
                          </div>

                          {topCard.summaryText ? (
                            <p className="line-clamp-3 rounded-xl border border-border/65 bg-background/60 px-3 py-2 text-xs leading-relaxed text-foreground/90">
                              {topCard.summaryText}
                            </p>
                          ) : null}

                          <div className="flex max-h-48 flex-col divide-y divide-border/50 overflow-y-auto rounded-xl border border-border/70 bg-background/70">
                            {topCard.files.slice(0, 8).map((file) => (
                              <div
                                key={file.path}
                                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                              >
                                <span className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">
                                  {file.path}
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
                                  <span className="text-diff-addition">+{file.additions}</span>
                                  <span className="text-diff-deletion">-{file.deletions}</span>
                                </span>
                              </div>
                            ))}
                          </div>

                          {/* Inline diff rejection feedback panel */}
                          {rejectingCardId === topCard.cardId ? (
                            <div
                              data-testid="pocket-reject-feedback-panel"
                              className="flex flex-col gap-2 rounded-xl border border-destructive/30 bg-destructive/6 p-3"
                            >
                              <div className="text-xs font-semibold text-foreground">
                                {m(POCKET_REVIEW_MESSAGES.rejectPanelTitle)}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {[
                                  m(POCKET_REVIEW_MESSAGES.rejectChipAddTests),
                                  m(POCKET_REVIEW_MESSAGES.rejectChipNarrowScope),
                                  m(POCKET_REVIEW_MESSAGES.rejectChipEdgeCases),
                                ].map((chip) => (
                                  <button
                                    key={chip}
                                    type="button"
                                    onClick={() =>
                                      setRejectNote((prev) => (prev ? `${prev}；${chip}` : chip))
                                    }
                                    className="cursor-pointer rounded-full border border-border/75 bg-background/80 px-2.5 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-foreground/[0.08]"
                                  >
                                    + {chip}
                                  </button>
                                ))}
                              </div>
                              <Textarea
                                size="sm"
                                rows={2}
                                value={rejectNote}
                                onChange={(event) => setRejectNote(event.target.value)}
                                placeholder={m(POCKET_REVIEW_MESSAGES.rejectPlaceholder)}
                              />
                              <div className="flex items-center justify-end gap-2">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => setRejectingCardId(null)}
                                >
                                  {m(POCKET_REVIEW_MESSAGES.rejectCancelButton)}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="destructive"
                                  disabled={busyCardId !== null}
                                  onClick={() => void handleSubmitDiffRejection(topCard)}
                                >
                                  <SendIcon className="size-3" aria-hidden />
                                  {m(POCKET_REVIEW_MESSAGES.rejectSendButton)}
                                </Button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Thumb-zone 3-button action bar */}
                  <div className="grid grid-cols-3 gap-2.5">
                    <Button
                      type="button"
                      size="lg"
                      variant="destructive-outline"
                      data-testid="pocket-action-reject"
                      disabled={busyCardId !== null}
                      onClick={() => void handleRejectTopCard(topCard)}
                      className="w-full"
                    >
                      <XIcon className="size-4" aria-hidden />
                      <span className="text-xs font-semibold">
                        {topCard.kind === "approval"
                          ? m(POCKET_REVIEW_MESSAGES.actionReject)
                          : m(POCKET_REVIEW_MESSAGES.actionSendBack)}
                      </span>
                    </Button>

                    <Button
                      type="button"
                      size="lg"
                      variant="outline"
                      data-testid="pocket-action-skip"
                      disabled={busyCardId !== null || deck.length <= 1}
                      onClick={() => handleSkipTopCard(topCard)}
                      className="w-full"
                    >
                      <SkipForwardIcon className="size-4" aria-hidden />
                      <span className="text-xs font-semibold">
                        {m(POCKET_REVIEW_MESSAGES.actionSkip)}
                      </span>
                    </Button>

                    <Button
                      type="button"
                      size="lg"
                      variant="default"
                      data-testid="pocket-action-approve"
                      disabled={
                        busyCardId !== null ||
                        (topCard.kind === "approval" &&
                          topCard.approval.responseCapability !== "live")
                      }
                      onClick={() => void handleApproveTopCard(topCard)}
                      className="w-full"
                    >
                      <CheckIcon className="size-4" aria-hidden />
                      <span className="text-xs font-semibold">
                        {topCard.kind === "approval"
                          ? m(POCKET_REVIEW_MESSAGES.actionApprove)
                          : m(POCKET_REVIEW_MESSAGES.actionMarkReviewed)}
                      </span>
                    </Button>
                  </div>

                  {/* Bottom quick interjection composer */}
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleQuickInterject();
                    }}
                    className="flex items-end gap-2 rounded-xl border border-border/75 bg-card/75 p-2 [[data-pmx-glass='1']_&]:bg-background/45"
                  >
                    <Textarea
                      size="sm"
                      rows={1}
                      value={interjectText}
                      onChange={(event) => setInterjectText(event.target.value)}
                      placeholder={m(POCKET_REVIEW_MESSAGES.quickInterjectPlaceholder)}
                      className="min-h-9 flex-1 resize-none"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={!interjectText.trim() || busyCardId !== null}
                      aria-label={m(POCKET_REVIEW_MESSAGES.quickInterjectSend)}
                      className="shrink-0"
                    >
                      <SendIcon className="size-3.5" aria-hidden />
                    </Button>
                  </form>
                </div>
              ) : (
                <div
                  data-testid="pocket-empty-deck"
                  className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/75 bg-card/50 px-6 py-12 text-center"
                >
                  <ShieldCheckIcon className="size-9 text-primary" aria-hidden />
                  <div className="space-y-1">
                    <h2 className="text-sm font-semibold text-foreground">
                      {m(POCKET_REVIEW_MESSAGES.emptyDeckTitle)}
                    </h2>
                    <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                      {m(POCKET_REVIEW_MESSAGES.emptyDeckDesc)}
                    </p>
                  </div>
                  {reviewedCardIds.size > 0 ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        const empty = new Set<string>();
                        setReviewedCardIds(empty);
                        writeReviewedPocketCardIds(empty);
                      }}
                    >
                      <RotateCwIcon className="size-3" aria-hidden />
                      {m(POCKET_REVIEW_MESSAGES.resetReviewedButton)}
                    </Button>
                  ) : null}
                </div>
              )}
            </>
          ) : activeTab === "live" ? (
            <>
              {/* Running agents list */}
              <section className="flex flex-col gap-2 rounded-2xl border border-border/75 bg-card/75 p-3.5 [[data-pmx-glass='1']_&]:bg-background/45">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <ActivityIcon className="size-3.5 text-primary" aria-hidden />
                    {m(POCKET_REVIEW_MESSAGES.liveRunningHeading)}
                  </h2>
                  <Badge variant="outline" size="sm">
                    <span className="tabular-nums">{runningThreads.length}</span>
                  </Badge>
                </div>

                {runningThreads.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    {m(POCKET_REVIEW_MESSAGES.liveNoRunning)}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {runningThreads.map((shell) => {
                      const key = `${shell.environmentId}:${shell.id}`;
                      const project = projectById.get(shell.projectId);
                      const display = resolveUsageProviderDisplay(
                        shell.providerInstanceId,
                        configuredProviders.entries,
                      );
                      return (
                        <div
                          key={key}
                          className="flex items-center justify-between gap-2.5 rounded-xl border border-border/65 bg-background/65 px-3 py-2.5"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <ProviderInstanceIcon
                              driverKind={
                                display.driverKind ?? ProviderDriverKind.make("acpRegistry")
                              }
                              displayName={display.label}
                              acpRegistryAgentId={display.acpRegistryAgentId}
                              acpRegistryIconUrl={display.acpRegistryIconUrl}
                              instanceId={display.instanceId}
                              className="size-4 shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-semibold text-foreground">
                                {shell.title}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
                                <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />
                                <span className="truncate">{project?.title ?? display.label}</span>
                                <span aria-hidden>·</span>
                                <span className="truncate font-mono">
                                  {shell.modelSelection.model}
                                </span>
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="destructive"
                              disabled={stoppingThreadKey === key}
                              onClick={() => void handleStopThread(shell)}
                            >
                              <SquareIcon className="size-3" aria-hidden />
                              {m(POCKET_REVIEW_MESSAGES.liveStopButton)}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                handleOpenThreadInDesktop(shell.environmentId, shell.id)
                              }
                            >
                              <ExternalLinkIcon className="size-3.5" aria-hidden />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Chief Secretary quick dispatch */}
              <section className="flex flex-col gap-2.5 rounded-2xl border border-border/75 bg-card/75 p-3.5 [[data-pmx-glass='1']_&]:bg-background/45">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <BotIcon className="size-3.5 text-primary" aria-hidden />
                    {m(POCKET_REVIEW_MESSAGES.chiefQuickHeading)}
                  </h2>
                  {chiefThread ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        handleOpenThreadInDesktop(chiefThread.environmentId, chiefThread.id)
                      }
                    >
                      {m(POCKET_REVIEW_MESSAGES.liveOpenThread)}
                      <ExternalLinkIcon className="size-3" aria-hidden />
                    </Button>
                  ) : null}
                </div>

                {chiefThread ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSendChiefMessage();
                    }}
                    className="flex flex-col gap-2"
                  >
                    <Textarea
                      size="sm"
                      rows={2}
                      value={chiefMessage}
                      onChange={(event) => setChiefMessage(event.target.value)}
                      placeholder={m(POCKET_REVIEW_MESSAGES.chiefQuickPlaceholder)}
                    />
                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        size="xs"
                        disabled={!chiefMessage.trim() || sendingChief}
                      >
                        <SendIcon className="size-3" aria-hidden />
                        {m(POCKET_REVIEW_MESSAGES.quickInterjectSend)}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {m(POCKET_REVIEW_MESSAGES.chiefQuickNoThread)}
                  </p>
                )}
              </section>

              {/* Recent threads quick switcher */}
              <section className="flex flex-col gap-2 rounded-2xl border border-border/75 bg-card/75 p-3.5 [[data-pmx-glass='1']_&]:bg-background/45">
                <h2 className="text-xs font-semibold text-foreground">
                  {m(POCKET_REVIEW_MESSAGES.recentThreadsHeading)}
                </h2>
                <div className="flex flex-col divide-y divide-border/50">
                  {nonArchivedThreads.slice(0, 6).map((shell) => {
                    const project = projectById.get(shell.projectId);
                    return (
                      <button
                        key={`${shell.environmentId}:${shell.id}`}
                        type="button"
                        onClick={() => handleOpenThreadInDesktop(shell.environmentId, shell.id)}
                        className="flex cursor-pointer items-center justify-between gap-2 py-2.5 text-left transition-colors hover:text-primary"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-foreground">
                            {shell.title}
                          </div>
                          <div className="truncate text-2xs text-muted-foreground">
                            {project?.title ?? gt("Workspace")} · {shell.modelSelection.model}
                          </div>
                        </div>
                        <ExternalLinkIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                      </button>
                    );
                  })}
                </div>
              </section>
            </>
          ) : (
            <>
              {/* Tab 3: Cost & Health Overview */}
              <div className="grid grid-cols-2 gap-2.5">
                <div className="flex flex-col gap-1.5 rounded-2xl border border-border/75 bg-card/75 p-3.5 [[data-pmx-glass='1']_&]:bg-background/45">
                  <div className="flex items-center justify-between gap-1 text-2xs text-muted-foreground">
                    <span>{m(POCKET_REVIEW_MESSAGES.overviewTodaySpend)}</span>
                    <button
                      type="button"
                      onClick={handleToggleCurrency}
                      className="cursor-pointer rounded-md border border-border/75 bg-background/70 px-1.5 py-0.5 text-3xs font-medium text-foreground"
                    >
                      {CURRENCY_BADGE_LABELS[currency]}
                    </button>
                  </div>
                  <div className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
                    {formatUsageCurrency(todayUsage.merged.costUsd, currency, locale)}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 rounded-2xl border border-border/75 bg-card/75 p-3.5 [[data-pmx-glass='1']_&]:bg-background/45">
                  <div className="text-2xs text-muted-foreground">
                    {m(POCKET_REVIEW_MESSAGES.overviewTodayTokens)}
                  </div>
                  <div className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
                    {formatTokens(todayUsage.merged.totalTokens)}
                  </div>
                  <div className="text-2xs text-muted-foreground tabular-nums">
                    {m(POCKET_REVIEW_MESSAGES.overviewCacheHit)}:{" "}
                    <span className="font-semibold text-foreground">
                      {formatCacheHitRate(todayCallSummary.cacheHitRate)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Mobile Cache Assassin Radar summary */}
              <section className="flex flex-col gap-2.5 rounded-2xl border border-border/75 bg-card/75 p-3.5 [[data-pmx-glass='1']_&]:bg-background/45">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <RadarIcon className="size-3.5 text-primary" aria-hidden />
                    {m(POCKET_REVIEW_MESSAGES.overviewCacheRadarTitle)}
                  </h2>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      writePocketDesktopOptOut(true);
                      void navigate({ to: "/usage", hash: "cache-radar" });
                    }}
                  >
                    {m(POCKET_REVIEW_MESSAGES.overviewOpenRadar)}
                  </Button>
                </div>

                {todayRadarReport.totalDropCount === 0 ? (
                  <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <ShieldCheckIcon className="size-4 shrink-0 text-primary" aria-hidden />
                    <span>{m(POCKET_REVIEW_MESSAGES.overviewCacheRadarHealthy)}</span>
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs tabular-nums">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <AlertTriangleIcon className="size-3.5 text-destructive" aria-hidden />
                        {gt("{count} cache drops today", {
                          count: todayRadarReport.totalDropCount,
                        })}
                      </span>
                      <span className="font-semibold text-destructive">
                        +{formatUsageCurrency(todayRadarReport.totalWastedUsd, currency, locale)}
                      </span>
                    </div>
                    {todayRadarReport.events.slice(0, 2).map((event) => (
                      <div
                        key={event.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-2xs"
                      >
                        <div className="min-w-0 flex-1 truncate">
                          <span className="font-medium text-foreground">{event.model}</span>
                          <span className="mx-1 text-muted-foreground">·</span>
                          <span className="text-muted-foreground">
                            {m(resolveCacheCauseMessage(event.cause))}
                          </span>
                        </div>
                        <span className="shrink-0 font-semibold text-destructive tabular-nums">
                          {Math.round(event.prevHitRate * 100)}% →{" "}
                          {Math.round(event.currentHitRate * 100)}%
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Local LAN / Tailscale link status */}
              <section className="flex items-center justify-between gap-3 rounded-2xl border border-border/75 bg-card/75 px-3.5 py-3 [[data-pmx-glass='1']_&]:bg-background/45">
                <div className="flex min-w-0 items-center gap-2.5">
                  <WifiIcon className="size-4 shrink-0 text-primary" aria-hidden />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-foreground">
                      {m(POCKET_REVIEW_MESSAGES.overviewConnectionTitle)}
                    </div>
                    <div className="text-2xs text-muted-foreground">
                      {gt("{count} environment(s) connected", { count: environments.length })}
                    </div>
                  </div>
                </div>
                <Badge variant={environments.length > 0 ? "info" : "outline"} size="sm">
                  {environments.length > 0
                    ? m(POCKET_REVIEW_MESSAGES.overviewStatusOnline)
                    : m(POCKET_REVIEW_MESSAGES.overviewStatusOffline)}
                </Badge>
              </section>
            </>
          )}
        </div>
      </main>

      {/* Bottom 3-tab mobile dock */}
      <nav
        aria-label={m(POCKET_REVIEW_MESSAGES.pageTitle)}
        style={{ paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
        className="shrink-0 border-t border-border/75 bg-card/90 px-4 pt-2 backdrop-blur-md [[data-pmx-glass='1']_&]:bg-background/60"
      >
        <div className="mx-auto grid w-full max-w-lg grid-cols-3 gap-1.5">
          {(
            [
              {
                id: "review",
                label: m(POCKET_REVIEW_MESSAGES.tabReview),
                icon: LayersIcon,
                badge: totalPendingCount,
              },
              {
                id: "live",
                label: m(POCKET_REVIEW_MESSAGES.tabLive),
                icon: ActivityIcon,
                badge: runningThreads.length,
              },
              {
                id: "overview",
                label: m(POCKET_REVIEW_MESSAGES.tabOverview),
                icon: RadarIcon,
                badge: todayRadarReport.actionableDropCount,
              },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-pocket-tab={item.id}
                aria-current={active ? "page" : undefined}
                onClick={() => setActiveTab(item.id)}
                className={cn(
                  "relative flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl py-1.5 text-2xs font-medium transition-colors",
                  active
                    ? "bg-primary/14 text-primary"
                    : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
                )}
              >
                <span className="relative inline-flex">
                  <Icon className="size-4.5" aria-hidden />
                  {item.badge > 0 ? (
                    <span className="absolute -top-1.5 -right-2.5 inline-flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-3xs font-semibold text-destructive-foreground tabular-nums">
                      {item.badge}
                    </span>
                  ) : null}
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
