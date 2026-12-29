import { DEFAULT_UNIFIED_SETTINGS } from "@prismux/core-contracts/settings";
import {
  RouterProvider,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "@prismux/appearance/styles.css";
import "~/index.css";
import { render } from "../../../test/render";
import type { DaemonOvernightConfigSnapshot, PrismuxDaemonClient } from "../daemonClient";
import type { SubscriptionWaiverState } from "../SubscriptionRiskWaiverSection";
import { PrismuxOvernightFactorySettingsPage } from "./PrismuxOvernightFactorySettingsPage";

const TEST_WAIVER: SubscriptionWaiverState = {
  signed: false,
  waiverVersion: null,
  signedAt: null,
  allowAntigravityAsControlledAgent: false,
  allowExternalSubscriptionAgentsInSwarm: false,
  defaultLocked: true,
};

const TEST_SNAPSHOT: DaemonOvernightConfigSnapshot = {
  ok: true,
  config: {
    schemaVersion: 1,
    updatedAt: 1_763_000_000_000,
    enabled: false,
    emailEnabled: true,
    mode: "imap",
    gmail: {
      clientId: "",
      redirectUri: "",
      boundEmail: "",
      connected: false,
      connectedAt: null,
    },
    imapSmtp: {
      preset: "qq",
      email: "owner@qq.com",
      imapHost: "imap.qq.com",
      imapPort: 993,
      imapSecure: true,
      imapUsername: "owner@qq.com",
      mailbox: "INBOX",
      smtpHost: "smtp.qq.com",
      smtpPort: 465,
      smtpSecure: true,
      smtpUsername: "owner@qq.com",
      fromName: "Prismux Overnight Factory",
    },
    strategy: {
      triggerTag: "#factory",
      allowedSenders: ["owner@qq.com"],
      windowMode: "scheduled",
      windowStart: "23:00",
      windowEnd: "07:00",
      pollIntervalMinutes: 5,
      targetWorkspaceDir: "D:/repo",
      agentProvider: "codex",
      agentModel: "gpt-5.4-codex",
      oracleReviewEnabled: true,
      localWorktreeOnlyNoPush: true,
    },
  },
  secrets: {
    hasGmailClientSecret: false,
    hasGmailRefreshToken: false,
    hasImapPassword: true,
    hasSmtpPassword: true,
  },
  credentialsFile: "~/.prismux/credentials/overnight-factory.enc",
  runtime: {
    pollerActive: false,
    inAllowedWindow: false,
    oauthPending: false,
    lastPollAt: null,
    lastPollError: null,
    lastTestResult: null,
    runsCount: 0,
  },
};

const MOCK_DAEMON = {
  fetchOvernightConfig: vi.fn(async () => TEST_SNAPSHOT),
  updateOvernightConfig: vi.fn(async () => TEST_SNAPSHOT),
  testOvernightMail: vi.fn<PrismuxDaemonClient["testOvernightMail"]>(),
  sendOvernightTestReport: vi.fn<PrismuxDaemonClient["sendOvernightTestReport"]>(),
  pollOvernightNow: vi.fn<PrismuxDaemonClient["pollOvernightNow"]>(),
  fetchOvernightRuns: vi.fn<PrismuxDaemonClient["fetchOvernightRuns"]>(async () => ({
    ok: true,
    runs: [],
    total: 0,
    lastPollAt: null,
    lastPollError: null,
  })),
  fetchOvernightTasks: vi.fn<PrismuxDaemonClient["fetchOvernightTasks"]>(async () => ({
    ok: true,
    tasks: [],
    total: 0,
  })),
  startOvernightGmailOAuth: vi.fn<PrismuxDaemonClient["startOvernightGmailOAuth"]>(),
  disconnectOvernightGmail: vi.fn(async () => TEST_SNAPSHOT),
};

describe("PrismuxOvernightFactorySettingsPage Electron HashHistory tab switching", () => {
  it("首屏拉取配置后立即显示熔断状态", async () => {
    const snapshot: DaemonOvernightConfigSnapshot = {
      ...TEST_SNAPSHOT,
      runtime: {
        ...TEST_SNAPSHOT.runtime,
        circuitBreaker: {
          config: {
            taskTimeoutMinutes: 10,
            maxRetries: 2,
            cooldownSeconds: 30,
            consecutiveFailureThreshold: 3,
            tripPauseMinutes: 30,
            dailyTaskCap: 20,
          },
          state: {
            dayKey: "2026-12-29",
            dailyRuns: 3,
            consecutiveFailures: 3,
            lastRunStartedAt: null,
            lastRunCompletedAt: null,
            pausedUntil: 1_763_000_060_000,
            lastTripReason: "连续失败",
          },
          tripped: true,
          effectiveDailyCapForAgy: 20,
          remainingDailyRuns: 17,
          cooldownRemainingMs: 0,
          pauseRemainingMs: 60_000,
        },
      },
    };
    await using screen = await render(
      <PrismuxOvernightFactorySettingsPage
        standalone
        daemonOverride={{ ...MOCK_DAEMON, fetchOvernightConfig: async () => snapshot }}
        daemonReadyOverride
        settingsOverride={DEFAULT_UNIFIED_SETTINGS}
        waiverOverride={TEST_WAIVER}
      />,
    );
    await expect
      .element(screen.getByTestId("overnight-kpi-strip").getByText("熔断暂停"))
      .toBeInTheDocument();
  });

  it("中文输入法选词时 Escape 留在当前工作区", async () => {
    await using screen = await render(
      <PrismuxOvernightFactorySettingsPage
        standalone
        daemonOverride={MOCK_DAEMON}
        daemonReadyOverride
        settingsOverride={DEFAULT_UNIFIED_SETTINGS}
        waiverOverride={TEST_WAIVER}
        initialSnapshotOverride={TEST_SNAPSHOT}
      />,
    );
    await expect.element(screen.getByTestId("overnight-workbench-grid")).toBeInTheDocument();
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        ...composition,
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
  });
  it.each([undefined, "factory"] as const)(
    "切换邮箱管理和夜间工场时保留 HashHistory 路由及未提交草稿，初始视图为 %s",
    async (initialMode) => {
      await page.viewport(1440, 900);
      const previousUrl = window.location.href;
      window.history.replaceState(window.history.state, "", "/#/overnight-factory");

      try {
        const rootRoute = createRootRoute();
        const overnightRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/overnight-factory",
          component: () => (
            <PrismuxOvernightFactorySettingsPage
              standalone
              {...(initialMode ? { initialViewModeOverride: initialMode } : {})}
              daemonOverride={MOCK_DAEMON}
              daemonReadyOverride
              daemonBaseUrlOverride="http://127.0.0.1:47777"
              serverProvidersOverride={[]}
              settingsOverride={DEFAULT_UNIFIED_SETTINGS}
              waiverOverride={TEST_WAIVER}
              chiefProviderOverride="codex"
              initialSnapshotOverride={TEST_SNAPSHOT}
              initialRunsOverride={[]}
              initialTasksOverride={[]}
              workspaceOptionsOverride={[{ title: "Prismux", cwd: "D:/repo" }]}
            />
          ),
        });
        const notFoundRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "$",
          component: () => <div data-testid="unexpected-404">UNEXPECTED_BLANK_ROUTE</div>,
        });

        const history = createHashHistory();
        const router = createRouter({
          routeTree: rootRoute.addChildren([overnightRoute, notFoundRoute]),
          history,
        });
        await router.load();

        await using _screen = await render(<RouterProvider router={router} />);

        // 在两个面板都留下未提交草稿，切换时不应重置。
        await vi.waitFor(() => {
          expect(document.querySelector('[data-testid="overnight-workbench-grid"]')).not.toBeNull();
        });
        expect(router.state.location.pathname).toBe("/overnight-factory");

        await page.getByTestId("overnight-task-prompt-input").fill("检查当前工作区的改动");
        await page.getByTestId("workspace-tab-email").click();
        await vi.waitFor(() => {
          expect(document.querySelector('[data-testid="prismux-email-panel"]')).not.toBeNull();
        });
        expect(document.querySelector('[data-testid="unexpected-404"]')).toBeNull();
        expect(router.state.location.pathname).toBe("/overnight-factory");
        expect(router.state.location.hash).toBe("email");
        expect(window.location.hash).toBe("#/overnight-factory#email");

        await page.getByTestId("overnight-test-recipient-input").fill("draft@");
        await page.getByTestId("workspace-tab-factory").click();
        await vi.waitFor(() => {
          expect(document.querySelector('[data-testid="overnight-workbench-grid"]')).not.toBeNull();
        });
        expect(document.querySelector('[data-testid="unexpected-404"]')).toBeNull();
        expect(router.state.location.pathname).toBe("/overnight-factory");
        expect(router.state.location.hash).toBe("factory");
        expect(window.location.hash).toBe("#/overnight-factory#factory");

        await expect
          .element(page.getByTestId("overnight-task-prompt-input"))
          .toHaveValue("检查当前工作区的改动");
        await page.getByTestId("workspace-tab-email").click();
        await vi.waitFor(() => {
          expect(document.querySelector('[data-testid="prismux-email-panel"]')).not.toBeNull();
        });
        expect(router.state.location.pathname).toBe("/overnight-factory");
        expect(window.location.hash).toBe("#/overnight-factory#email");
        await expect
          .element(page.getByTestId("overnight-test-recipient-input"))
          .toHaveValue("draft@");
      } finally {
        window.history.replaceState(window.history.state, "", previousUrl);
      }
    },
  );
});
