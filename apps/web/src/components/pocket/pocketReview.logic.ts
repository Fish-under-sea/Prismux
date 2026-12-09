import type { ThreadCheckpointSummary } from "@prismux/client-runtime/state/thread-checkpoints";
import type {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@prismux/core-contracts";
import { explainApprovalOperation } from "@prismux/core-shared/approvalGuide";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import type { PendingApproval } from "../../session-logic";

export type ApprovalGuide = ReturnType<typeof explainApprovalOperation>;

export const POCKET_MOBILE_BREAKPOINT_PX = 768;
export const POCKET_DESKTOP_OPT_OUT_KEY = "prismux:pocket:preferDesktop:v1";
export const POCKET_REVIEWED_CARDS_KEY = "prismux:pocket:reviewedCards:v1";
export const POCKET_SWIPE_THRESHOLD_PX = 92;

export type PocketTabId = "review" | "live" | "overview";
export type PocketReviewFilterKind = "all" | "approval" | "diff";
export type PocketSwipeDecision = "approve" | "reject" | "none";

export interface PocketAutoEnterInput {
  readonly isElectronApp: boolean;
  readonly viewportWidth: number;
  readonly desktopOptOut: boolean;
}

/** Decides whether a browser visit to `/` or `/pair` should default straight into `/pocket`. */
export function shouldAutoEnterPocketView(input: PocketAutoEnterInput): boolean {
  if (input.isElectronApp) return false;
  if (input.desktopOptOut) return false;
  return (
    Number.isFinite(input.viewportWidth) &&
    input.viewportWidth > 0 &&
    input.viewportWidth < POCKET_MOBILE_BREAKPOINT_PX
  );
}

export function readPocketDesktopOptOut(): boolean {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return false;
    return window.sessionStorage.getItem(POCKET_DESKTOP_OPT_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

export function writePocketDesktopOptOut(optOut: boolean): void {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return;
    if (optOut) {
      window.sessionStorage.setItem(POCKET_DESKTOP_OPT_OUT_KEY, "1");
    } else {
      window.sessionStorage.removeItem(POCKET_DESKTOP_OPT_OUT_KEY);
    }
  } catch {
    // Ignore storage restrictions.
  }
}

export function readReviewedPocketCardIds(): ReadonlySet<string> {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return new Set();
    const raw = window.sessionStorage.getItem(POCKET_REVIEWED_CARDS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return new Set();
  }
}

export function writeReviewedPocketCardIds(ids: ReadonlySet<string>): void {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return;
    window.sessionStorage.setItem(POCKET_REVIEWED_CARDS_KEY, JSON.stringify([...ids].slice(-120)));
  } catch {
    // Ignore storage restrictions.
  }
}

/** Resolves horizontal drag offset into a committed swipe decision. */
export function resolvePocketSwipeDecision(
  deltaX: number,
  thresholdPx = POCKET_SWIPE_THRESHOLD_PX,
): PocketSwipeDecision {
  if (!Number.isFinite(deltaX)) return "none";
  if (deltaX >= thresholdPx) return "approve";
  if (deltaX <= -thresholdPx) return "reject";
  return "none";
}

export interface PocketApprovalCard {
  readonly kind: "approval";
  readonly cardId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly threadTitle: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly branch: string | null;
  readonly updatedAtMs: number;
  readonly approval: PendingApproval;
  readonly guide: ApprovalGuide;
}

export interface PocketDiffCard {
  readonly kind: "diff";
  readonly cardId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly threadTitle: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly branch: string | null;
  readonly updatedAtMs: number;
  readonly runId: RunId;
  readonly files: ThreadCheckpointSummary["files"];
  readonly totalFileCount: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly summaryText: string | null;
}

export type PocketReviewCard = PocketApprovalCard | PocketDiffCard;

export interface PocketThreadFeedSnapshot {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly threadTitle: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly branch: string | null;
  readonly isChiefWorkspace: boolean;
  readonly updatedAtMs: number;
  readonly summaryText: string | null;
  readonly approvals: readonly PendingApproval[];
  readonly checkpoints: readonly ThreadCheckpointSummary[];
}

const APPROVAL_LEVEL_RANK: Readonly<Record<ApprovalGuide["level"], number>> = {
  danger: 0,
  caution: 1,
  info: 2,
};

/** Builds a prioritized mobile swipe deck: approvals first (danger -> info), then recent diffs. */
export function buildPocketReviewDeck(
  feeds: readonly PocketThreadFeedSnapshot[],
  options: {
    readonly reviewedCardIds?: ReadonlySet<string> | undefined;
    readonly skippedCardIds?: readonly string[] | undefined;
    readonly filterKind?: PocketReviewFilterKind | undefined;
    readonly projectId?: string | null | undefined;
  } = {},
): readonly PocketReviewCard[] {
  const reviewed = options.reviewedCardIds ?? new Set<string>();
  const filterKind = options.filterKind ?? "all";
  const projectFilter = options.projectId && options.projectId !== "all" ? options.projectId : null;

  const approvals: PocketApprovalCard[] = [];
  const diffs: PocketDiffCard[] = [];

  for (const feed of feeds) {
    if (projectFilter && feed.projectId !== projectFilter) continue;

    if (filterKind === "all" || filterKind === "approval") {
      for (const approval of feed.approvals) {
        const cardId = `approval:${feed.environmentId}:${feed.threadId}:${approval.requestId}`;
        const guide = explainApprovalOperation({
          requestKind: approval.requestKind,
          detail: approval.detail,
          reason: approval.reason,
          appName: approval.appName,
          isChiefWorkspace: feed.isChiefWorkspace,
        });
        approvals.push({
          kind: "approval",
          cardId,
          environmentId: feed.environmentId,
          threadId: feed.threadId,
          projectId: feed.projectId,
          projectName: feed.projectName,
          threadTitle: feed.threadTitle,
          providerInstanceId: feed.providerInstanceId,
          model: feed.model,
          branch: feed.branch,
          updatedAtMs: feed.updatedAtMs,
          approval,
          guide,
        });
      }
    }

    if (filterKind === "all" || filterKind === "diff") {
      const latestWithFiles = [...feed.checkpoints]
        .reverse()
        .find((cp) => cp.files.length > 0 && cp.status !== "missing");
      if (latestWithFiles) {
        const cardId = `diff:${feed.environmentId}:${feed.threadId}:${latestWithFiles.runId}`;
        if (!reviewed.has(cardId)) {
          const totalAdditions =
            latestWithFiles.filesTotal?.additions ??
            latestWithFiles.files.reduce((sum, file) => sum + Math.max(0, file.additions), 0);
          const totalDeletions =
            latestWithFiles.filesTotal?.deletions ??
            latestWithFiles.files.reduce((sum, file) => sum + Math.max(0, file.deletions), 0);
          const totalFileCount = latestWithFiles.filesTotal?.count ?? latestWithFiles.files.length;
          diffs.push({
            kind: "diff",
            cardId,
            environmentId: feed.environmentId,
            threadId: feed.threadId,
            projectId: feed.projectId,
            projectName: feed.projectName,
            threadTitle: feed.threadTitle,
            providerInstanceId: feed.providerInstanceId,
            model: feed.model,
            branch: feed.branch,
            updatedAtMs: Date.parse(latestWithFiles.completedAt) || feed.updatedAtMs,
            runId: latestWithFiles.runId,
            files: latestWithFiles.files,
            totalFileCount,
            totalAdditions,
            totalDeletions,
            summaryText: feed.summaryText,
          });
        }
      }
    }
  }

  approvals.sort((a, b) => {
    const levelDiff =
      (APPROVAL_LEVEL_RANK[a.guide.level] ?? 1) - (APPROVAL_LEVEL_RANK[b.guide.level] ?? 1);
    if (levelDiff !== 0) return levelDiff;
    return b.updatedAtMs - a.updatedAtMs;
  });

  diffs.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const combined: PocketReviewCard[] = [...approvals, ...diffs];
  const skippedOrder = options.skippedCardIds ?? [];
  if (skippedOrder.length === 0) return combined;

  const skippedSet = new Set(skippedOrder);
  const front = combined.filter((card) => !skippedSet.has(card.cardId));
  const back = skippedOrder
    .map((id) => combined.find((card) => card.cardId === id))
    .filter((card): card is PocketReviewCard => card !== undefined);
  return [...front, ...back];
}

export function isLiveRunningStatus(status: string): boolean {
  return (
    status === "preparing" || status === "queued" || status === "starting" || status === "running"
  );
}

export function formatPocketRejectFeedbackPrompt(card: PocketDiffCard, note: string): string {
  const filePreview = card.files
    .slice(0, 5)
    .map((file) => `\`${file.path}\` (+${file.additions}/-${file.deletions})`)
    .join(", ");
  const cleaned = note.trim();
  if (!cleaned) {
    return m(msg("Please revisit the latest changes ({files}) and tighten the implementation."), {
      files: filePreview,
    });
  }
  return m(msg("Review feedback on latest changes ({files}): {note}"), {
    files: filePreview,
    note: cleaned,
  });
}
