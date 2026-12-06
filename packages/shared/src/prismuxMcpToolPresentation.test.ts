import { describe, expect, it } from "vite-plus/test";

import {
  extractPrismuxMcpBareToolName,
  formatPrismuxMcpToolDisplayName,
  isPrismuxMcpServerName,
  normalizePrismuxMcpServerKey,
  PRISMUX_MCP_TOOL_NAMES,
  resolvePrismuxMcpSummaryAction,
  resolvePrismuxMcpToolDefinition,
  resolvePrismuxMcpToolPresentation,
} from "./prismuxMcpToolPresentation.ts";

describe("formatPrismuxMcpToolDisplayName", () => {
  it("normalizes historical persisted t3-code and t3_* tool names to prismux branding", () => {
    expect(formatPrismuxMcpToolDisplayName("t3-code.t3_thread_send")).toBe(
      "prismux.prismux_thread_send",
    );
    expect(formatPrismuxMcpToolDisplayName("t3-code-direct.t3_thread_read")).toBe(
      "prismux-direct.prismux_thread_read",
    );
    expect(formatPrismuxMcpToolDisplayName("mcp__t3-code__t3_thread_launch")).toBe(
      "mcp__prismux__prismux_thread_launch",
    );
    expect(formatPrismuxMcpToolDisplayName("t3_thread_send")).toBe("prismux_thread_send");
    expect(formatPrismuxMcpToolDisplayName("prismux.prismux_thread_send")).toBe(
      "prismux.prismux_thread_send",
    );
    expect(formatPrismuxMcpToolDisplayName("t3-code.delegate_task")).toBe("prismux.delegate_task");
    // Unrelated external MCP servers stay untouched.
    expect(formatPrismuxMcpToolDisplayName("mcp__github__create_issue")).toBe(
      "mcp__github__create_issue",
    );
  });

  it("maps historical t3-code.t3_thread_send calls to Prismux tool presentation", () => {
    const resolved = resolvePrismuxMcpToolPresentation("t3-code.t3_thread_send");
    expect(resolved).toEqual(resolvePrismuxMcpToolPresentation("prismux.prismux_thread_send"));
    expect(resolved?.logo).toBe("prismux");
  });
});

describe("resolvePrismuxMcpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of PRISMUX_MCP_TOOL_NAMES) {
      const presentation = resolvePrismuxMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__prismux__",
        "mcp__prismux__",
        "mcp__prismux__",
        "T3-code.",
        "prismux.",
        "prismux-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "prismux:",
        "mcp_prismux_",
        "Prismux ",
        "t3-code · ",
      ]) {
        expect(resolvePrismuxMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolvePrismuxMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolvePrismuxMcpToolPresentation("t3-code-thread_opencode2-adapter_delegate_task")
        ?.displayName,
    ).toBe("Delegate a child task");
    expect(
      resolvePrismuxMcpToolPresentation("t3-code-thread_opencode2-adapter_not_a_tool"),
    ).toBeNull();
  });
});

describe("resolvePrismuxMcpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolvePrismuxMcpToolDefinition("mcp__prismux__preview_act", { action: "type" })?.labels,
    ).toEqual(resolvePrismuxMcpToolDefinition("preview_type")?.labels);
    expect(
      resolvePrismuxMcpToolDefinition("prismux_thread_transfer", { action: "fork" })?.displayName,
    ).toBe(resolvePrismuxMcpToolDefinition("prismux_thread_fork")?.displayName);
    expect(resolvePrismuxMcpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });
});

describe("resolvePrismuxMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolvePrismuxMcpSummaryAction("mcp__prismux__prismux_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolvePrismuxMcpSummaryAction("prismux_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolvePrismuxMcpSummaryAction("prismux_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolvePrismuxMcpSummaryAction("prismux_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(resolvePrismuxMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolvePrismuxMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
    expect(resolvePrismuxMcpSummaryAction("prismux.prismux_memory_search", {})).toBe(
      "memory-search",
    );
    expect(resolvePrismuxMcpSummaryAction("prismux_memory_save", {})).toBe("memory-save");
    expect(resolvePrismuxMcpSummaryAction("prismux_memory_forget", {})).toBe("memory-forget");
    expect(resolvePrismuxMcpSummaryAction("prismux_memory_context", {})).toBe("memory-context");
  });
});

describe("Prismux MCP server alias & bare tool normalization", () => {
  it("folds all Prismux, prismux-direct, thread-scoped, Hermes, and legacy t3-code server aliases", () => {
    for (const server of [
      "prismux",
      "prismux-direct",
      "prismux_direct",
      "t3-code",
      "t3_code",
      "t3-code-direct",
      "t3_code_direct",
      "t3-code-thread_abc",
      "prismux-thread_abc",
      "editor_t3_code_deadbeef",
      "editor_prismux_1234abcd",
    ]) {
      expect(isPrismuxMcpServerName(server), server).toBe(true);
      expect(normalizePrismuxMcpServerKey(server), server).toBe("prismux");
    }
    expect(isPrismuxMcpServerName("github")).toBe(false);
    expect(normalizePrismuxMcpServerKey("GitHub")).toBe("github");
  });

  it("extracts canonical bare tool names and normalizes ACP/Hermes legacy display forms", () => {
    expect(extractPrismuxMcpBareToolName("t3-code.orchestrator_capabilities")).toBe(
      "orchestrator_capabilities",
    );
    expect(extractPrismuxMcpBareToolName("t3-code.delegate_task")).toBe("delegate_task");
    expect(extractPrismuxMcpBareToolName("t3-code-direct.delegate_task")).toBe("delegate_task");
    expect(extractPrismuxMcpBareToolName("prismux-direct.delegate_task")).toBe("delegate_task");
    expect(extractPrismuxMcpBareToolName("mcp_t3-code_delegate_task")).toBe("delegate_task");
    expect(extractPrismuxMcpBareToolName("mcp__editor_t3_code_deadbeef__t3_invoke")).toBe(
      "prismux_invoke",
    );
    expect(extractPrismuxMcpBareToolName("t3-code.prismux_memory_search")).toBe(
      "prismux_memory_search",
    );
    expect(extractPrismuxMcpBareToolName("mcp__github__list_pull_requests")).toBeNull();

    expect(formatPrismuxMcpToolDisplayName("mcp_t3-code_delegate_task")).toBe(
      "mcp_prismux_delegate_task",
    );
    expect(formatPrismuxMcpToolDisplayName("mcp__editor_t3_code_deadbeef__t3_thread_send")).toBe(
      "mcp__prismux__prismux_thread_send",
    );
    expect(formatPrismuxMcpToolDisplayName("t3 code.orchestrator_capabilities")).toBe(
      "prismux.orchestrator_capabilities",
    );
  });
});
