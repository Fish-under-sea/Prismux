import { RuntimeRequestId } from "@prismux/core-contracts";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import type { PendingApproval } from "../../session-logic";
import zhTranslations from "../../i18n/translations/zh.json";
import { TooltipProvider } from "../ui/tooltip";
import { ComposerPendingApprovalCard } from "./ComposerPendingApprovalCard";

initializeGT({
  defaultLocale: "en",
  locales: ["en", "zh"],
});

function makeApproval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    requestId: RuntimeRequestId.make("req-1"),
    requestKind: "command",
    detail: "pnpm --filter @prismux/web test src/foo.test.ts",
    createdAt: "2026-12-24T00:00:00.000Z",
    responseCapability: "live",
    ...overrides,
  };
}

describe("ComposerPendingApprovalCard command prefix allowlist button", () => {
  it("offers a session-scoped prefix button for single safe commands", () => {
    const html = renderToStaticMarkup(
      <GTProvider
        locale="zh"
        translations={{ zh: zhTranslations as unknown as Record<string, string> }}
      >
        <TooltipProvider>
          <ComposerPendingApprovalCard
            approval={makeApproval()}
            pendingCount={1}
            isResponding={false}
            canOperateThread
            onRespondToApproval={vi.fn(async () => undefined)}
          />
        </TooltipProvider>
      </GTProvider>,
    );

    expect(html).toContain('data-approval-decision="acceptForSessionPrefix"');
    expect(html).toContain('data-approval-command-prefix="pnpm test"');
    expect(html).toContain("本会话允许「pnpm test *」");
  });

  it("hides the prefix button for compound, chained, or destructive commands", () => {
    for (const detail of [
      "pnpm test && rm -rf /",
      "rm -rf dist",
      "bash -c 'echo hi'",
      "git push --force origin main",
    ]) {
      const html = renderToStaticMarkup(
        <GTProvider locale="zh" translations={{}}>
          <TooltipProvider>
            <ComposerPendingApprovalCard
              approval={makeApproval({ detail })}
              pendingCount={1}
              isResponding={false}
              canOperateThread
              onRespondToApproval={vi.fn(async () => undefined)}
            />
          </TooltipProvider>
        </GTProvider>,
      );

      expect(html, `detail=${detail}`).not.toContain(
        'data-approval-decision="acceptForSessionPrefix"',
      );
    }
  });
});
