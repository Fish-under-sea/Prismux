import type { OrchestrationMessageContext } from "@prismux/core-contracts";

import { withMessageContext } from "~/components/ChatView.logic";
import { buildMessageContext, reviewCommentContextReference } from "~/lib/composerContextRecords";
import { ensureInlineContextReferences } from "~/lib/composerContextReferences";
import type { ReviewCommentContext } from "~/reviewCommentContext";

export interface SelectedDiffReviewComments {
  readonly all: ReadonlyArray<ReviewCommentContext>;
  readonly currentSection: ReadonlyArray<ReviewCommentContext>;
  readonly otherSections: ReadonlyArray<ReviewCommentContext>;
}

export function isDiffPanelReviewComment(comment: ReviewCommentContext): boolean {
  return (comment.fenceLanguage ?? "diff") === "diff" && comment.pullRequest === undefined;
}

export function selectDiffReviewComments(
  reviewComments: ReadonlyArray<ReviewCommentContext>,
  currentSectionId?: string | null | undefined,
): SelectedDiffReviewComments {
  const all = reviewComments.filter(isDiffPanelReviewComment);
  if (!currentSectionId) {
    return { all, currentSection: all, otherSections: [] };
  }
  const currentSection: ReviewCommentContext[] = [];
  const otherSections: ReviewCommentContext[] = [];
  for (const comment of all) {
    if (comment.sectionId === currentSectionId) currentSection.push(comment);
    else otherSections.push(comment);
  }
  return { all, currentSection, otherSections };
}

export function diffCommentFileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

export function buildDiffReviewBatchPayload(input: {
  readonly comments: ReadonlyArray<ReviewCommentContext>;
  readonly summaryNote?: string | undefined;
  readonly isZh: boolean;
  readonly defaultLead?: string | undefined;
}): {
  readonly text: string;
  readonly context?: OrchestrationMessageContext;
} {
  const count = input.comments.length;
  const trimmedNote = input.summaryNote?.trim() ?? "";
  const localizedLead = input.defaultLead?.trim();
  const defaultLead =
    localizedLead && localizedLead.length > 0
      ? localizedLead
      : input.isZh
        ? `请按以下 ${count} 条代码审查批注逐项修改对应代码，并在完成后简述改动与验证结果：`
        : `Please address the ${count} code review ${count === 1 ? "comment" : "comments"} below and summarize the changes:`;
  const lead = trimmedNote.length > 0 ? trimmedNote : defaultLead;
  const references = input.comments.map(reviewCommentContextReference);
  const text = ensureInlineContextReferences(lead, references);
  const context = buildMessageContext({
    terminalContexts: [],
    reviewComments: input.comments,
    previewAnnotations: [],
  });
  return withMessageContext({ text, context });
}

export function removeSentReviewComments(
  allComments: ReadonlyArray<ReviewCommentContext>,
  sentComments: ReadonlyArray<ReviewCommentContext>,
): ReviewCommentContext[] {
  const sentIds = new Set(sentComments.map((comment) => comment.id));
  return allComments.filter((comment) => !sentIds.has(comment.id));
}
