import { describe, expect, it } from "vite-plus/test";
import { MessageId, PlanId, RunId } from "@prismux/core-contracts";
import { assignTimelineSemanticGaps, type MessagesTimelineRow } from "./MessagesTimeline.logic";

function makeMessageRow(
  id: string,
  role: "user" | "assistant",
  extra?: { groupedWithNext?: boolean; groupedWithPrevious?: boolean; showAssistantMeta?: boolean },
): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt: "2026-11-30T12:00:00.000Z",
    message: {
      id: MessageId.make(id),
      role,
      text: `${role}-${id}`,
      runId: null,
      createdAt: "2026-11-30T12:00:00.000Z",
      updatedAt: "2026-11-30T12:00:00.000Z",
      streaming: false,
    },
    showAssistantMeta: extra?.showAssistantMeta ?? role === "assistant",
    showAssistantCopyButton: role === "assistant",
    assistantCopyStreaming: false,
    ...(extra?.groupedWithNext !== undefined ? { groupedWithNext: extra.groupedWithNext } : {}),
    ...(extra?.groupedWithPrevious !== undefined
      ? { groupedWithPrevious: extra.groupedWithPrevious }
      : {}),
  };
}

describe("assignTimelineSemanticGaps (two-tier semantic rhythm)", () => {
  it("applies 40px turn gap across Q&A turns, 16px intra-turn, 8px thinking->prose, 14px prose<->artifact, and 6px prose->detached meta", () => {
    const rows: MessagesTimelineRow[] = [
      makeMessageRow("u1", "user"),
      {
        kind: "thinking",
        id: "think-1",
        createdAt: "2026-11-30T12:00:01.000Z",
        continuesWorkLog: false,
      },
      makeMessageRow("a1", "assistant", { showAssistantMeta: false }),
      {
        kind: "proposed-plan",
        id: "plan-1",
        createdAt: "2026-11-30T12:00:02.000Z",
        proposedPlan: {
          id: PlanId.make("p1"),
          runId: RunId.make("r1"),
          planMarkdown: "# Plan",
          status: "active",
          createdAt: "2026-11-30T12:00:02.000Z",
          updatedAt: "2026-11-30T12:00:02.000Z",
        },
      },
      makeMessageRow("a1-tail", "assistant", { showAssistantMeta: false }),
      {
        kind: "assistant-meta",
        id: "meta-1",
        createdAt: "2026-11-30T12:00:03.000Z",
        message: {
          id: MessageId.make("a1-tail"),
          role: "assistant",
          text: "done",
          runId: null,
          createdAt: "2026-11-30T12:00:03.000Z",
          updatedAt: "2026-11-30T12:00:03.000Z",
          streaming: false,
        },
        showAssistantCopyButton: true,
        assistantCopyStreaming: false,
      },
      makeMessageRow("u2", "user", { groupedWithNext: true }),
      makeMessageRow("u2b", "user", { groupedWithPrevious: true }),
      makeMessageRow("a2", "assistant", { showAssistantMeta: true }),
    ];

    const spaced = assignTimelineSemanticGaps(rows);
    expect(spaced.map((r) => [r.id, r.semanticTrailingGap])).toEqual([
      ["u1", "intra-turn"], // 16px: user -> same-turn assistant thinking
      ["think-1", "thinking"], // 8px: thinking -> assistant prose
      ["a1", "artifact"], // 14px: prose -> bordered plan card
      ["plan-1", "artifact"], // 14px: bordered plan card -> prose
      ["a1-tail", "attached"], // 6px: prose -> detached action/meta bar
      ["meta-1", "turn"], // 40px: end of Turn 1 -> start of Turn 2 (u2)
      ["u2", "attached"], // 6px: grouped consecutive user messages
      ["u2b", "intra-turn"], // 16px: user -> assistant
      ["a2", "none"], // 0px: final row in list
    ]);
  });

  it("collapses contiguous work-log rows to 0px while keeping 8px before assistant prose", () => {
    const rows: MessagesTimelineRow[] = [
      {
        kind: "work-toggle",
        id: "wt-1",
        createdAt: "2026-11-30T12:00:00.000Z",
        groupId: "g1",
        hiddenCount: 3,
        summary: "Read 3 files",
        summaryKind: "read",
        hasFailure: false,
        expanded: true,
        continuesWorkLog: true,
      },
      {
        kind: "work",
        id: "w-1",
        createdAt: "2026-11-30T12:00:01.000Z",
        groupedEntries: [],
        isExpandedToolGroup: true,
        continuesWorkLog: false,
      },
      makeMessageRow("a-after-work", "assistant"),
    ];
    const spaced = assignTimelineSemanticGaps(rows);
    expect(spaced[0]?.semanticTrailingGap).toBe("none");
    expect(spaced[1]?.semanticTrailingGap).toBe("thinking");
    expect(spaced[2]?.semanticTrailingGap).toBe("none");
  });
});
