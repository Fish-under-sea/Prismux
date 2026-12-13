import { ProviderThreadId, TurnItemId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildContextBreakdownSummaryFromItems,
  type RawContextTurnItemRow,
} from "./contextBreakdownSummary.ts";

describe("buildContextBreakdownSummaryFromItems", () => {
  it("classifies 6 explicit buckets, excludes short system_notice/notification, and preserves full unstripped payloads across 15+ turns", () => {
    const activePt = ProviderThreadId.make("pt:active");
    const items: RawContextTurnItemRow[] = [];
    let ordinal = 1;

    // 0. Base system prompt + Prismux wrapper instructions
    items.push({
      id: "item:system-prompt",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "context_injection",
      status: "completed",
      payload: {
        sourceKind: "system-prompt",
        label: "system-prompt",
        baseline: true,
        content: "You are an AI coding agent. ".repeat(160),
      },
    });

    // 1. Agent instructions (AGENTS.md + CLAUDE.md) -> belongs to `memory` bucket (Magpie / Claude Code parity)
    items.push({
      id: "item:instructions",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "context_injection",
      status: "completed",
      payload: {
        sourceKind: "agent-instructions",
        label: "agent-instructions",
        baseline: true,
        files: [
          { action: "set", scope: "project", path: "AGENTS.md" },
          { action: "set", scope: "global", path: "~/.claude/CLAUDE.md" },
        ],
        content: "A".repeat(4000),
      },
    });

    // 1b. Built-in tool schema definitions -> belongs to `tools` bucket
    items.push({
      id: "item:tool-defs",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "context_injection",
      status: "completed",
      payload: {
        sourceKind: "tool-definitions",
        label: "tool-definitions (27)",
        baseline: true,
        entries: [
          { name: "pwsh", description: "" },
          { name: "read", description: "" },
        ],
        content: null,
        estimatedTokens: 5560,
      },
    });

    // 1c. Synthetic host placeholder `Preparing workspace` -> MUST NOT pollute `tools` bucket
    items.push({
      id: "turn-item:provider:acpRegistry:native-item:workspace-preparation%3Arun%3A1",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "command_execution",
      status: "completed",
      payload: {
        title: "Workspace ready",
        input: "Preparing workspace",
        output: "Workspace preparation completed.",
      },
    });

    // 2. MCP server catalog + MCP dynamic_tool call
    items.push({
      id: "item:mcp-catalog",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "context_injection",
      status: "completed",
      payload: {
        sourceKind: "mcp",
        label: "mcp-catalog",
        baseline: true,
        entries: [
          { name: "github", description: "connected · 12 tools: get_issue, list_prs" },
          { name: "prismux", description: "connected · 5 tools: prismux_thread_launch" },
        ],
        content: "github: connected · 12 tools\nprismux: connected · 5 tools",
      },
    });

    // 3. Skill catalog + SKILL.md read
    items.push({
      id: "item:skill-catalog",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "context_injection",
      status: "completed",
      payload: {
        sourceKind: "skill-catalog",
        label: "skill-catalog",
        baseline: true,
        entries: [
          { name: "brainstorming", description: "Design exploration" },
          { name: "tdd", description: "Test driven development" },
        ],
        content: "brainstorming: Design exploration\ntdd: Test driven development",
      },
    });

    // 4. SQLite memory injection (both new sourceKind="memory" and legacy runtime-context label)
    items.push({
      id: "item:memory",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "context_injection",
      status: "completed",
      payload: {
        sourceKind: "memory",
        label: "长期记忆召回",
        entries: [{ name: "project/prismux", description: "纯本地 SQLite 混合记忆架构约束" }],
        content: "<memories>纯本地 SQLite 混合记忆架构约束</memories>",
      },
    });

    // 5. Short system_notice that used to cause bogus "系统 8" — MUST NOT be counted!
    items.push({
      id: "item:notice",
      runId: "run:1",
      providerThreadId: activePt,
      ordinal: ordinal++,
      type: "system_notice",
      status: "completed",
      payload: { message: "Switched model" },
    });

    // 6. 15 turns (exceeds THREAD_HISTORY_PAGE_POLICY.maxUserTurns = 10!) with large unstripped outputs
    for (let turn = 1; turn <= 15; turn += 1) {
      items.push({
        id: `item:user:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "user_message",
        status: "completed",
        payload: { text: `User turn ${turn} `.repeat(30) },
      });
      items.push({
        id: `item:cmd:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "command_execution",
        status: "completed",
        payload: { input: "git status", output: `modified: file-${turn}.ts\n`.repeat(50) },
      });
      items.push({
        id: `item:mcp-call:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "dynamic_tool",
        status: "completed",
        payload: {
          toolName: "mcp__github__get_issue",
          input: { number: turn },
          output: `Issue body ${turn} `.repeat(40),
        },
      });
      items.push({
        id: `item:assistant:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "assistant_message",
        status: "completed",
        payload: { text: `Assistant response for turn ${turn} `.repeat(40) },
      });
    }

    const summary = buildContextBreakdownSummaryFromItems({
      activeProviderThreadId: activePt,
      runs: Array.from({ length: 15 }, (_, idx) => ({ id: `run:${idx + 1}`, status: "completed" })),
      items,
    });

    expect(summary.fullHistoryTurnCount).toBe(15);
    expect(summary.activeWindowTurnCount).toBe(15);
    expect(summary.compactionCount).toBe(0);
    expect(summary.lastIncludedItemId).toBe(TurnItemId.make("item:assistant:15"));

    const byBucket = new Map(summary.categories.map((c) => [c.bucket, c]));
    // Exact display order: system_prompt -> skills -> tools -> mcp -> memory -> tool_calls -> messages
    expect(summary.categories.map((c) => c.bucket)).toEqual([
      "system_prompt",
      "skills",
      "tools",
      "mcp",
      "memory",
      "tool_calls",
      "messages",
    ]);
    expect(byBucket.get("system_prompt")?.estimatedTokens).toBeGreaterThan(900);
    // Static MCP catalog stays small (dynamic MCP calls belong in `tool_calls`, NOT `mcp`)
    expect(byBucket.get("mcp")?.estimatedTokens).toBeGreaterThan(0);
    expect(byBucket.get("mcp")?.estimatedTokens).toBeLessThan(100);
    expect(byBucket.get("skills")?.estimatedTokens).toBeGreaterThan(0);
    // AGENTS.md + CLAUDE.md + SQLite memory all land in `memory` bucket
    expect(byBucket.get("memory")?.estimatedTokens).toBeGreaterThan(950);
    expect(
      summary.items.some((i) => i.id === "memory:file:agents.md" && i.bucket === "memory"),
    ).toBe(true);
    // Built-in tool definitions stay strictly static at 5560; dynamic command/MCP outputs live in `tool_calls`
    expect(
      summary.items.some((i) => i.id === "tools:definitions" && i.estimatedTokens === 5560),
    ).toBe(true);
    expect(byBucket.get("tools")?.estimatedTokens).toBe(5560);
    expect(summary.items.some((i) => i.id.includes("preparing"))).toBe(false);
    expect(byBucket.get("tool_calls")?.estimatedTokens).toBeGreaterThan(1000);
    expect(
      summary.items.some(
        (i) => i.id === "tool_calls:mcp:github:get_issue" && i.bucket === "tool_calls",
      ),
    ).toBe(true);
    expect(byBucket.get("messages")?.estimatedTokens).toBeGreaterThan(1000);
    // Notice must not appear anywhere
    expect(summary.items.some((item) => item.label.includes("Switched model"))).toBe(false);
    // File instruction paths & badges are preserved
    expect(
      summary.items.some((item) => item.path === "AGENTS.md" && item.badge === "project"),
    ).toBe(true);
    expect(
      summary.items.some((item) => item.bucket === "memory" && item.badge === "sqlite-memory"),
    ).toBe(true);
    expect(summary.items.length).toBeLessThanOrEqual(40);
  });

  it("resets active window at the latest completed compaction while preserving fullHistoryTurnCount and compactionCount", () => {
    const activePt = ProviderThreadId.make("pt:compacted");
    const items: RawContextTurnItemRow[] = [
      {
        id: "item:u1",
        runId: "run:1",
        providerThreadId: activePt,
        ordinal: 1,
        type: "user_message",
        status: "completed",
        payload: { text: "Old huge message ".repeat(500) },
      },
      {
        id: "item:compact",
        runId: "run:2",
        providerThreadId: activePt,
        ordinal: 2,
        type: "compaction",
        status: "completed",
        payload: { summary: "Compact summary of turn 1" },
      },
      {
        id: "item:u2",
        runId: "run:3",
        providerThreadId: activePt,
        ordinal: 3,
        type: "user_message",
        status: "completed",
        payload: { text: "Post-compaction question" },
      },
    ];

    const summary = buildContextBreakdownSummaryFromItems({
      activeProviderThreadId: activePt,
      runs: [
        { id: "run:1", status: "completed" },
        { id: "run:2", status: "completed" },
        { id: "run:3", status: "completed" },
      ],
      items,
    });

    expect(summary.compactionCount).toBe(1);
    expect(summary.fullHistoryTurnCount).toBe(2);
    expect(summary.activeWindowTurnCount).toBe(1);
    expect(summary.activeBoundaryOrdinal).toBe(2);
    const messagesBucket = summary.categories.find((c) => c.bucket === "messages");
    // Old huge message (>2000 tokens) was before compaction so active window stays small
    expect(messagesBucket?.estimatedTokens).toBeLessThan(100);
  });

  it("excludes rolled_back runs and classifies legacy runtime-context memory recall into memory bucket", () => {
    const activePt = ProviderThreadId.make("pt:legacy");
    const items: RawContextTurnItemRow[] = [
      {
        id: "item:legacy-mem",
        runId: "run:1",
        providerThreadId: activePt,
        ordinal: 1,
        type: "context_injection",
        status: "completed",
        payload: {
          sourceKind: "runtime-context",
          label: "记忆召回",
          content: "<memories>Legacy recalled memory block</memories>",
        },
      },
      {
        id: "item:rolled-back",
        runId: "run:2",
        providerThreadId: activePt,
        ordinal: 2,
        type: "user_message",
        status: "completed",
        payload: { text: "Rolled back prompt ".repeat(400) },
      },
    ];

    const summary = buildContextBreakdownSummaryFromItems({
      activeProviderThreadId: activePt,
      runs: [
        { id: "run:1", status: "completed" },
        { id: "run:2", status: "rolled_back" },
      ],
      items,
    });

    expect(summary.fullHistoryTurnCount).toBe(0);
    expect(summary.categories.map((c) => c.bucket)).toEqual(["memory"]);
  });

  it("replaces static config injections and drops prior-turn reasoning across 12 turns without cumulative inflation (Issue #39)", () => {
    const activePt = ProviderThreadId.make("pt:realtime");
    const items: RawContextTurnItemRow[] = [];
    let ordinal = 1;

    for (let turn = 1; turn <= 12; turn += 1) {
      items.push({
        id: `item:sys:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "context_injection",
        status: "completed",
        payload: {
          sourceKind: "system-prompt",
          label: `system-prompt-v${turn}`,
          estimatedTokens: 1_800,
        },
      });
      items.push({
        id: `item:mcp:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "context_injection",
        status: "completed",
        payload: {
          sourceKind: "mcp",
          label: `mcp-tools-${turn}`,
          entries: [{ name: "prismux", description: "8 tools", estimatedTokens: 1_200 }],
          estimatedTokens: 1_200,
        },
      });
      items.push({
        id: `item:mem:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "context_injection",
        status: "completed",
        payload: {
          sourceKind: "memory",
          label: "长期记忆召回",
          estimatedTokens: 500,
        },
      });
      items.push({
        id: `item:u:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "user_message",
        status: "completed",
        payload: { text: `Question ${turn}` },
      });
      items.push({
        id: `item:reason:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "reasoning",
        status: "completed",
        payload: { text: "R".repeat(4_000) },
      });
      items.push({
        id: `item:a:${turn}`,
        runId: `run:${turn}`,
        providerThreadId: activePt,
        ordinal: ordinal++,
        type: "assistant_message",
        status: "completed",
        payload: { text: `Answer ${turn}` },
      });
    }

    const summary = buildContextBreakdownSummaryFromItems({
      activeProviderThreadId: activePt,
      runs: Array.from({ length: 12 }, (_, idx) => ({ id: `run:${idx + 1}`, status: "completed" })),
      items,
    });

    const byBucket = new Map(summary.categories.map((c) => [c.bucket, c.estimatedTokens]));
    // Static injections must stay at single-snapshot values, never 12x accumulated
    expect(byBucket.get("system_prompt")).toBe(1_800);
    expect(byBucket.get("mcp")).toBe(1_200);
    expect(byBucket.get("memory")).toBe(500);
    // Reasoning retains only the final active turn (~1000 tokens), never 12 * 1000
    const reasoningItem = summary.items.find((i) => i.id === "messages:reasoning");
    expect(reasoningItem?.estimatedTokens).toBeLessThan(1_500);
  });
});
