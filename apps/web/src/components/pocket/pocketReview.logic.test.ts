import type {
  CheckpointRef,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPocketReviewDeck,
  formatPocketRejectFeedbackPrompt,
  resolvePocketSwipeDecision,
  shouldAutoEnterPocketView,
  type PocketThreadFeedSnapshot,
} from "./pocketReview.logic";

function makeFeed(overrides: Partial<PocketThreadFeedSnapshot> = {}): PocketThreadFeedSnapshot {
  return {
    environmentId: (overrides.environmentId ?? "env-1") as EnvironmentId,
    threadId: (overrides.threadId ?? "thread-1") as ThreadId,
    projectId: (overrides.projectId ?? "proj-1") as ProjectId,
    projectName: overrides.projectName ?? "Prismux",
    threadTitle: overrides.threadTitle ?? "Refactor cache radar",
    providerInstanceId: (overrides.providerInstanceId ?? "claude") as ProviderInstanceId,
    model: overrides.model ?? "claude-sonnet-4-5",
    branch: overrides.branch ?? "feat/cache-radar",
    isChiefWorkspace: overrides.isChiefWorkspace ?? false,
    updatedAtMs: overrides.updatedAtMs ?? 1_765_000_000_000,
    summaryText: overrides.summaryText ?? "Updated analyzer logic.",
    approvals: overrides.approvals ?? [],
    checkpoints: overrides.checkpoints ?? [],
  };
}

describe("pocketReview.logic", () => {
  it("auto-enters /pocket only for non-Electron narrow mobile viewports without desktop opt-out", () => {
    expect(
      shouldAutoEnterPocketView({
        isElectronApp: false,
        viewportWidth: 390,
        desktopOptOut: false,
      }),
    ).toBe(true);

    expect(
      shouldAutoEnterPocketView({
        isElectronApp: true,
        viewportWidth: 390,
        desktopOptOut: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoEnterPocketView({
        isElectronApp: false,
        viewportWidth: 390,
        desktopOptOut: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoEnterPocketView({
        isElectronApp: false,
        viewportWidth: 1280,
        desktopOptOut: false,
      }),
    ).toBe(false);
  });

  it("resolves swipe gestures symmetrically against the threshold", () => {
    expect(resolvePocketSwipeDecision(120)).toBe("approve");
    expect(resolvePocketSwipeDecision(-110)).toBe("reject");
    expect(resolvePocketSwipeDecision(40)).toBe("none");
    expect(resolvePocketSwipeDecision(-35)).toBe("none");
  });

  it("prioritizes danger approvals before warning/info approvals and recent diff cards", () => {
    const dangerApproval = {
      requestId: "req-danger" as RuntimeRequestId,
      requestKind: "command" as const,
      detail: "rm -rf /etc/nginx",
      createdAt: "2026-12-09T12:00:00.000Z",
      responseCapability: "live" as const,
      options: [],
    };
    const infoApproval = {
      requestId: "req-info" as RuntimeRequestId,
      requestKind: "file-read" as const,
      detail: "README.md",
      createdAt: "2026-12-09T12:00:00.000Z",
      responseCapability: "live" as const,
      options: [],
    };

    const feed = makeFeed({
      approvals: [infoApproval, dangerApproval],
      checkpoints: [
        {
          runId: "run-1" as RunId,
          checkpointTurnCount: 1,
          checkpointRef: "refs/prismux/1" as CheckpointRef,
          status: "ready",
          files: [{ path: "apps/web/src/foo.ts", kind: "modified", additions: 14, deletions: 3 }],
          assistantMessageId: null,
          completedAt: "2026-12-09T12:00:00.000Z",
        },
      ],
    });

    const deck = buildPocketReviewDeck([feed]);
    expect(deck.map((card) => card.cardId)).toEqual([
      "approval:env-1:thread-1:req-danger",
      "approval:env-1:thread-1:req-info",
      "diff:env-1:thread-1:run-1",
    ]);

    const skippedDeck = buildPocketReviewDeck([feed], {
      skippedCardIds: ["approval:env-1:thread-1:req-danger"],
    });
    expect(skippedDeck[0]?.cardId).toBe("approval:env-1:thread-1:req-info");
    expect(skippedDeck[skippedDeck.length - 1]?.cardId).toBe("approval:env-1:thread-1:req-danger");

    const reviewedDeck = buildPocketReviewDeck([feed], {
      reviewedCardIds: new Set(["diff:env-1:thread-1:run-1"]),
    });
    expect(reviewedDeck).toHaveLength(2);
  });

  it("formats concise rejection feedback prompts with changed file paths", () => {
    const feed = makeFeed({
      checkpoints: [
        {
          runId: "run-2" as RunId,
          checkpointTurnCount: 2,
          checkpointRef: "refs/prismux/2" as CheckpointRef,
          status: "ready",
          files: [{ path: "src/app.ts", kind: "modified", additions: 22, deletions: 4 }],
          assistantMessageId: null,
          completedAt: "2026-12-09T12:00:00.000Z",
        },
      ],
    });
    const diffCard = buildPocketReviewDeck([feed])[0];
    expect(diffCard?.kind).toBe("diff");
    if (diffCard?.kind === "diff") {
      expect(formatPocketRejectFeedbackPrompt(diffCard, "请补齐单测")).toContain("src/app.ts");
      expect(formatPocketRejectFeedbackPrompt(diffCard, "请补齐单测")).toContain("请补齐单测");
    }
  });
});
