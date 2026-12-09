import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DetectedTerminalError } from "@prismux/core-shared/terminalErrorDetector";
import { TerminalErrorCapsule } from "./TerminalErrorCapsule";

vi.mock("gt-react", () => ({
  useGT: () => (text: string, vars?: Record<string, unknown>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key] ?? "")) : text,
}));

const sampleError: DetectedTerminalError = {
  kind: "test",
  summary: "FAIL src/store.test.ts > updates counter",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 12,
  lineEnd: 28,
  lineCount: 17,
  text: "FAIL src/store.test.ts\nAssertionError: expected 1 to be 2",
  fingerprint: "test:12:deadbeef",
};

describe("TerminalErrorCapsule", () => {
  it("renders error badge, summary, line count, /btw action, and + Chat action", () => {
    const html = renderToStaticMarkup(
      createElement(TerminalErrorCapsule, {
        error: sampleError,
        canAskBtw: true,
        onAskBtw: vi.fn(),
        onAddToChat: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );

    expect(html).toContain('data-terminal-error-capsule="1"');
    expect(html).toContain('data-terminal-error-kind="test"');
    expect(html).toContain("Test Failed");
    expect(html).toContain("FAIL src/store.test.ts &gt; updates counter");
    expect(html).toContain("17 lines");
    expect(html).toContain('data-terminal-error-action="ask-btw"');
    expect(html).toContain("Ask /btw");
    expect(html).toContain('data-terminal-error-action="add-to-chat"');
    expect(html).toContain("+ Chat");
    expect(html).toContain('data-terminal-error-action="dismiss"');
  });

  it("hides the /btw button when side chat is unavailable", () => {
    const html = renderToStaticMarkup(
      createElement(TerminalErrorCapsule, {
        error: sampleError,
        canAskBtw: false,
        onAskBtw: vi.fn(),
        onAddToChat: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );

    expect(html).not.toContain('data-terminal-error-action="ask-btw"');
    expect(html).toContain('data-terminal-error-action="add-to-chat"');
  });
});
