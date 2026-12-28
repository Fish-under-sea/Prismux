import { TurnItemId, ThreadId } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import { it, expect } from "@effect/vitest";
import { boundText, boundDynamic, boundCheckpoint, boundTurnItem } from "./PayloadTruncation.ts";
const limit = 1024 * 1024;
it("保留边界内原文和超限文本首尾，不切断多字节字符", () => {
  const exact = "a".repeat(limit);
  expect(boundText(exact)).toBe(exact);
  const text = boundText("头" + "🐱".repeat(limit) + "尾");
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit);
  expect(text.startsWith("头") && text.endsWith("尾")).toBe(true);
  expect(text).toContain("截断");
  expect(text).not.toContain("�");
  expect(boundText(text)).toBe(text);
});
it("限制嵌套工具数据并保留图片", () => {
  const image = { type: "image", mimeType: "image/png", data: "AAAA" };
  const small = { content: [image] };
  expect(boundDynamic(small)).toBe(small);
  const result = boundDynamic({ content: [image, { text: "x".repeat(limit * 2) }] });
  expect(JSON.stringify(result).length).toBeLessThan(limit + 512);
  expect(result).toContainEqual(image);
  expect(boundDynamic(result) === result).toBe(true);
});
it("检查点裁剪保留全量统计", () => {
  const file = { path: "x", kind: "edit" as const, additions: 2, deletions: 1 };
  const files = Array.from({ length: 15001 }, () => file);
  const result = boundCheckpoint({ files });
  expect(result.files.length).toBeLessThanOrEqual(4096);
  expect(result).toMatchObject({
    filesTotal: { count: 15001, additions: 30002, deletions: 15001 },
  });
  expect(boundCheckpoint(result)).toBe(result);
});

it("命令与动态工具的入库保护只裁剪超限字段", () => {
  const base = {
    id: TurnItemId.make("tool-1"),
    type: "dynamic_tool" as const,
    threadId: ThreadId.make("thread-1"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: "MCP tool",
    toolName: "mcp__github__fetch_pr",
    input: { pr: 42 },
    startedAt: DateTime.makeUnsafe("2026-08-13T00:00:00.000Z"),
    completedAt: DateTime.makeUnsafe("2026-08-13T00:00:01.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-13T00:00:01.000Z"),
  };
  const large = "a".repeat(limit + 1);
  expect(boundTurnItem(base)).toBe(base);
  const command = boundTurnItem({
    ...base,
    type: "command_execution",
    input: "echo",
    output: large,
  });
  expect(command.type === "command_execution" && command.output?.includes("截断")).toBe(true);
  const tool = boundTurnItem({ ...base, input: { body: large }, output: large });
  expect(
    tool.type === "dynamic_tool" &&
      String(tool.input).includes("截断") &&
      String(tool.output).includes("截断"),
  ).toBe(true);
});
