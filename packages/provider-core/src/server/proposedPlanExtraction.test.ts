import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_EMPTY_PLAN_PROMPT,
  extractProposedPlanFromAssistantText,
  parseLeadingPlanCommand,
  stripLeadingPlanCommandForProvider,
} from "./proposedPlanExtraction.ts";

describe("proposedPlanExtraction", () => {
  it("parses leading /plan commands with or without instructions", () => {
    expect(parseLeadingPlanCommand("/plan")).toEqual({ matched: true, body: "" });
    expect(parseLeadingPlanCommand("  /PLAN  重构手机模拟器引导流程 ")).toEqual({
      matched: true,
      body: "重构手机模拟器引导流程",
    });
    expect(parseLeadingPlanCommand("/plan\n1. 先排查\n2. 再实现")).toEqual({
      matched: true,
      body: "1. 先排查\n2. 再实现",
    });
    expect(parseLeadingPlanCommand("/planning something")).toEqual({
      matched: false,
      body: "/planning something",
    });
    expect(parseLeadingPlanCommand("普通文本 /plan")).toEqual({
      matched: false,
      body: "普通文本 /plan",
    });
  });

  it("strips leading /plan prefix for provider prompt dispatch while preserving fallback prompt", () => {
    expect(stripLeadingPlanCommandForProvider("/plan 实现新能力")).toBe("实现新能力");
    expect(stripLeadingPlanCommandForProvider("/plan")).toBe(DEFAULT_EMPTY_PLAN_PROMPT);
    expect(stripLeadingPlanCommandForProvider("普通文本")).toBe("普通文本");
  });

  it("extracts XML <proposed_plan> blocks with priority over prose", () => {
    const text = [
      "我已经完成了只读代码调研，方案如下：",
      "<proposed_plan>",
      "# 手机模拟器一键配置方案",
      "",
      "## 实施步骤",
      "1. 检测 Android SDK 与 AVD",
      "2. 联动右侧边栏",
      "</proposed_plan>",
      "请确认是否执行。",
    ].join("\n");
    expect(extractProposedPlanFromAssistantText(text)).toBe(
      "# 手机模拟器一键配置方案\n\n## 实施步骤\n1. 检测 Android SDK 与 AVD\n2. 联动右侧边栏",
    );
  });

  it("falls back to structured multi-step Markdown plans when XML tags are omitted", () => {
    const markdown = [
      "# DSH Plan 模式修复方案",
      "",
      "## 改动清单",
      "- 修复 ACP Plan 权限拦截",
      "- 剥离 DSH 前置 /plan 命令以注入结构化指令",
      "- 回合完成时自动抽取 proposed_plan",
    ].join("\n");
    expect(extractProposedPlanFromAssistantText(markdown)).toBe(markdown);
  });

  it("does not misclassify short clarifying questions as a finalized plan", () => {
    expect(extractProposedPlanFromAssistantText("你想先修哪一块？请告诉我目标路径。")).toBeNull();
    expect(extractProposedPlanFromAssistantText("")).toBeNull();
  });
});
