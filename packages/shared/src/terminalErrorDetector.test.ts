import { describe, expect, it } from "vite-plus/test";
import {
  detectTerminalErrorSnapshot,
  extractRecentTerminalOutput,
  stripTerminalAnsi,
} from "./terminalErrorDetector.ts";

describe("terminalErrorDetector", () => {
  it("strips ANSI color escapes and normalizes carriage-return progress updates", () => {
    const raw =
      "\u001b[32mBuilding...\u001b[0m\r\u001b[31mFAIL\u001b[0m src/app.test.ts\r\n\u001b[33mAssertionError: expected 1 to be 2\u001b[0m\n";
    expect(stripTerminalAnsi(raw)).toBe(
      "FAIL src/app.test.ts\nAssertionError: expected 1 to be 2\n",
    );
  });

  it("detects TypeScript compiler errors within the latest command block only", () => {
    const output = [
      "PS D:\\repo> pnpm test",
      "FAIL old-file.test.ts",
      "PS D:\\repo> pnpm typecheck",
      "src/components/ChatView.tsx(42,10): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
      "src/components/ChatView.tsx(48,3): error TS2322: Type 'null' is not assignable to type 'string'.",
      "PS D:\\repo> ",
    ].join("\n");

    const detected = detectTerminalErrorSnapshot({
      text: output,
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
    });

    expect(detected).not.toBeNull();
    expect(detected?.kind).toBe("typescript");
    expect(detected?.summary).toContain("error TS2345");
    expect(detected?.text).not.toContain("old-file.test.ts");
    expect(detected?.text).toContain("error TS2345");
    expect(detected?.lineStart).toBe(3);
    expect(detected?.lineEnd).toBe(5);
  });

  it("detects Vitest / Node test failures and ignores passing 0-error summaries", () => {
    const passing = [
      "PS D:\\repo> pnpm test",
      "Test Files  5 passed (5)",
      "Tests       42 passed (42)",
      "Found 0 errors.",
      "PS D:\\repo> ",
    ].join("\n");
    expect(
      detectTerminalErrorSnapshot({
        text: passing,
        terminalId: "term-1",
        terminalLabel: "Terminal 1",
      }),
    ).toBeNull();

    const failing = [
      "PS D:\\repo> pnpm test",
      " FAIL  src/store.test.ts > updates counter",
      "AssertionError: expected 2 to deeply equal 3",
      "    at src/store.test.ts:19:14",
      "Test Files  1 failed (1)",
      "PS D:\\repo> ",
    ].join("\n");
    const detected = detectTerminalErrorSnapshot({
      text: failing,
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
    });
    expect(detected?.kind).toBe("test");
    expect(detected?.summary).toContain("FAIL");
    expect(detected?.lineCount).toBeGreaterThanOrEqual(4);
  });

  it("detects Rust compiler errors and Python tracebacks", () => {
    const rustOut = [
      "$ cargo check -j 1",
      "error[E0382]: borrow of moved value: `session`",
      "  --> src/lib.rs:88:12",
      "$ ",
    ].join("\n");
    expect(
      detectTerminalErrorSnapshot({
        text: rustOut,
        terminalId: "term-rust",
        terminalLabel: "Rust",
      })?.kind,
    ).toBe("rust");

    const pyOut = [
      "$ pytest",
      "Traceback (most recent call last):",
      '  File "app.py", line 12, in <module>',
      "ModuleNotFoundError: No module named 'httpx'",
      "$ ",
    ].join("\n");
    expect(
      detectTerminalErrorSnapshot({
        text: pyOut,
        terminalId: "term-py",
        terminalLabel: "Python",
      })?.kind,
    ).toBe("python");
  });

  it("falls back to non-zero exit code when no regex pattern matched", () => {
    const detected = detectTerminalErrorSnapshot({
      text: "$ ./custom-tool\ncustom fatal failure happened\n",
      terminalId: "term-2",
      terminalLabel: "Terminal 2",
      exitCode: 2,
    });
    expect(detected).not.toBeNull();
    expect(detected?.kind).toBe("command");
    expect(detected?.exitCode).toBe(2);
    expect(detected?.text).toContain("custom fatal failure happened");
  });

  it("extracts recent terminal output for manual /btw sending", () => {
    const recent = extractRecentTerminalOutput({
      text: "PS D:\\repo> echo hi\nhi\nPS D:\\repo> git status\nOn branch main\nnothing to commit\nPS D:\\repo> ",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
    });
    expect(recent).not.toBeNull();
    expect(recent?.text).toBe("PS D:\\repo> git status\nOn branch main\nnothing to commit");
    expect(recent?.lineStart).toBe(3);
    expect(recent?.lineEnd).toBe(5);
  });
});
