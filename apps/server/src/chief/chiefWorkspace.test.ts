import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, type ServerProvider } from "@prismux/core-contracts";
import {
  buildChiefSupervisorContextBlock,
  formatChiefMainThreadTitle,
  formatChiefWorkspaceTitle,
  isChiefWorkspacePath,
  resolveChiefWorkspaceRoot,
} from "./chiefWorkspace.ts";
import { resolveChiefModelSelection } from "./chiefHttp.ts";
import { extractLatestAssistantReplyForRun } from "./ChiefCompletionBridge.ts";

describe("chiefWorkspace helpers", () => {
  it("formats default and custom Chief workspace titles cleanly", () => {
    expect(formatChiefWorkspaceTitle(undefined)).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("主秘书")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("秘书")).toBe("秘书的工作区");
    expect(formatChiefWorkspaceTitle("兰度若")).toBe("兰度若的工作区");
    expect(formatChiefMainThreadTitle("兰度若")).toBe("兰度若 · 持久主对话");
  });

  it("identifies chief-workspace paths across platforms", () => {
    const customHome = "/tmp/prismux-test-home";
    const chiefRoot = resolveChiefWorkspaceRoot(customHome);
    expect(isChiefWorkspacePath(chiefRoot, customHome)).toBe(true);
    expect(isChiefWorkspacePath("C:\\Users\\Fish\\.prismux\\chief-workspace")).toBe(true);
    expect(isChiefWorkspacePath("/Users/alice/.prismux/chief-workspace/")).toBe(true);
    expect(isChiefWorkspacePath("D:\\Fish-code\\AGY\\Prismux")).toBe(false);
    expect(isChiefWorkspacePath(null)).toBe(false);
  });

  it("builds Turn-1 Chief supervisor discipline block with delegation rules and custom AGENTS.md", () => {
    const block = buildChiefSupervisorContextBlock({
      secretaryName: "兰度若",
      agentsMdContent: "永远用温柔简洁的中文回复主人。",
      maxConcurrentSubagents: 6,
    });
    expect(block).toContain('name="兰度若"');
    expect(block).toContain("delegate_task");
    expect(block).toContain("并发上限 6");
    expect(block).toContain("永远用温柔简洁的中文回复主人。");
    expect(block).toContain("prismux_chief_group_announce");
    expect(block).toContain("自主决定回复积极度");
    expect(block).toContain("<<<MSG>>>");
    expect(block).toContain("<<<ATTACH:绝对路径>>>");
    expect(block).toContain("<<<HTML_CARD>>>");
    expect(block).toContain("tabular-nums");
  });
});

describe("resolveChiefModelSelection", () => {
  const providers: ServerProvider[] = [
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T00:00:00.000Z",
      models: [
        { slug: "gemini-3-flash", name: "Gemini 3 Flash", isDefault: true, isCustom: false },
        { slug: "gemini-3-pro", name: "Gemini 3 Pro", isDefault: false, isCustom: false },
      ],
    } as unknown as ServerProvider,
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      displayName: "Claude Code",
      enabled: true,
      installed: true,
      version: "2.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T00:00:00.000Z",
      models: [
        { slug: "claude-sonnet-5", name: "Claude Sonnet 5", isDefault: true, isCustom: false },
      ],
    } as unknown as ServerProvider,
  ];

  it("maps alias claude-code to claudeAgent instance and default model", () => {
    const sel = resolveChiefModelSelection({
      requestedProvider: "claude-code",
      providers,
      fallbackSelection: null,
    });
    expect(sel.instanceId).toBe("claudeAgent");
    expect(sel.model).toBe("claude-sonnet-5");
  });

  it("maps agy alias with explicit model and Antigravity thought_level reasoning effort", () => {
    const sel = resolveChiefModelSelection({
      requestedProvider: "agy",
      requestedModel: "gemini-3-pro",
      requestedEffort: "high",
      providers,
      fallbackSelection: null,
    });
    expect(sel.instanceId).toBe("antigravity");
    expect(sel.model).toBe("gemini-3-pro");
    expect(sel.options).toEqual([{ id: "thought_level", value: "high" }]);
  });

  it("matches advertised provider reasoning descriptor & case-insensitive choice values and clears on empty/default", () => {
    const providersWithCaps: ServerProvider[] = [
      {
        ...(providers[0] as unknown as Record<string, unknown>),
        models: [
          {
            slug: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            isDefault: true,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking Level",
                  role: "reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                  ],
                },
              ],
            },
          },
        ],
      } as unknown as ServerProvider,
    ];

    const sel = resolveChiefModelSelection({
      requestedProvider: "antigravity",
      requestedModel: "gemini-4-hydrogen",
      requestedEffort: "Low",
      providers: providersWithCaps,
      fallbackSelection: null,
    });
    expect(sel.options).toEqual([{ id: "thought_level", value: "low" }]);

    const cleared = resolveChiefModelSelection({
      requestedProvider: "antigravity",
      requestedModel: "gemini-4-hydrogen",
      requestedEffort: "",
      providers: providersWithCaps,
      fallbackSelection: sel,
    });
    expect(cleared.options).toBeUndefined();
  });
});

describe("extractLatestAssistantReplyForRun", () => {
  it("prefers assistant message bound to runId and falls back to newest assistant reply", () => {
    const messages = [
      { role: "assistant", text: "旧回复", runId: "run-1" },
      { role: "user", text: "新问题", runId: "run-2" },
      { role: "assistant", text: "已派发子代理处理 tack 持续迭代。", runId: "run-2" },
    ];
    expect(extractLatestAssistantReplyForRun(messages, "run-2")).toBe(
      "已派发子代理处理 tack 持续迭代。",
    );
    expect(extractLatestAssistantReplyForRun(messages, "run-99")).toBe(
      "已派发子代理处理 tack 持续迭代。",
    );
  });
});
