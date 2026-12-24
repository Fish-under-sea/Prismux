import { describe, expect, it } from "vite-plus/test";

import type { ReviewCommentContext } from "~/reviewCommentContext";
import {
  buildDiffReviewBatchPayload,
  diffCommentFileBasename,
  removeSentReviewComments,
  selectDiffReviewComments,
} from "./diffReviewBatch.logic";

function makeComment(overrides: Partial<ReviewCommentContext> = {}): ReviewCommentContext {
  return {
    id: overrides.id ?? "c-1",
    sectionId: overrides.sectionId ?? "unstaged",
    sectionTitle: overrides.sectionTitle ?? "Uncommitted",
    filePath: overrides.filePath ?? "apps/web/src/components/DiffPanel.tsx",
    startIndex: overrides.startIndex ?? 10,
    endIndex: overrides.endIndex ?? 12,
    rangeLabel: overrides.rangeLabel ?? "+10 to +12",
    text: overrides.text ?? "Handle null cwd safely",
    diff: overrides.diff ?? "@@ -10,1 +10,3 @@\n+const x = 1;",
    fenceLanguage: overrides.fenceLanguage ?? "diff",
    ...(overrides.pullRequest ? { pullRequest: overrides.pullRequest } : {}),
  };
}

describe("diffReviewBatch.logic", () => {
  it("filters diff comments cleanly from file and pull request comments and partitions by section", () => {
    const unstaged = makeComment({ id: "c-1", sectionId: "unstaged" });
    const branch = makeComment({ id: "c-2", sectionId: "branch" });
    const fileComment = makeComment({ id: "c-3", fenceLanguage: "ts", sectionId: "file:foo.ts" });
    const prComment = makeComment({
      id: "c-4",
      pullRequest: {
        number: 1,
        title: "Test PR",
        url: "https://github.com/owner/repo/pull/1",
        headBranch: "feat/demo",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      },
    });

    const selected = selectDiffReviewComments(
      [unstaged, branch, fileComment, prComment],
      "unstaged",
    );
    expect(selected.all.map((c) => c.id)).toEqual(["c-1", "c-2"]);
    expect(selected.currentSection.map((c) => c.id)).toEqual(["c-1"]);
    expect(selected.otherSections.map((c) => c.id)).toEqual(["c-2"]);
  });

  it("builds structured message text with inline context references and OrchestrationMessageContext", () => {
    const c1 = makeComment({ id: "c-1", text: "Fix edge case" });
    const c2 = makeComment({
      id: "c-2",
      filePath: "packages/shared/src/foo.ts",
      rangeLabel: "+42",
      text: "Add unit test",
    });

    const payloadZh = buildDiffReviewBatchPayload({
      comments: [c1, c2],
      summaryNote: "",
      isZh: true,
    });
    expect(payloadZh.text).toContain("2 条代码审查批注");
    expect(payloadZh.text).toContain("prismux-context://v1/review-comment/");
    expect(payloadZh.context?.records).toHaveLength(2);
    expect(payloadZh.context?.records[0]?.kind).toBe("review-comment");

    const payloadCustom = buildDiffReviewBatchPayload({
      comments: [c1],
      summaryNote: "Please refactor and run tests",
      isZh: false,
    });
    expect(payloadCustom.text).toContain("Please refactor and run tests");
    expect(payloadCustom.context?.records).toHaveLength(1);
  });

  it("removes only sent diff comments while retaining unrelated file comments", () => {
    const diffComment = makeComment({ id: "c-1" });
    const fileComment = makeComment({ id: "c-2", fenceLanguage: "ts" });
    const remaining = removeSentReviewComments([diffComment, fileComment], [diffComment]);
    expect(remaining.map((c) => c.id)).toEqual(["c-2"]);
    expect(diffCommentFileBasename("apps/web/src/components/DiffPanel.tsx")).toBe("DiffPanel.tsx");
    expect(diffCommentFileBasename("apps\\web\\DiffPanel.tsx")).toBe("DiffPanel.tsx");
  });
});
