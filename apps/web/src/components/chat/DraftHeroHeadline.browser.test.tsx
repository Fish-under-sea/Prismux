import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@prismux/client-runtime/environment";
import { serializeComposerFileLink } from "@prismux/core-shared/composerTrigger";
import { ProjectId, TRIAGE_PROMPT_FILE_NAME } from "@prismux/core-contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@prismux/core-contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { syncDocumentElectronPlatformClasses } from "~/lib/windowControlsOverlay";
import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useUiStateStore } from "~/uiStateStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("分诊草稿的项目选择器在桌面窄窗中可点，并沿用侧栏手动顺序", async () => {
  await page.viewport(1280, 720);
  using _platform = { [Symbol.dispose]: syncDocumentElectronPlatformClasses("Win32") };
  using _environment = installFakeEnvironment([], {
    extraProjects: [
      { id: ProjectId.make("project-alpha"), title: "alpha" },
      { id: ProjectId.make("project-beta"), title: "beta" },
    ],
  });
  const previousSettings = getClientSettings();
  const previousOrder = useUiStateStore.getState().projectOrder;
  const drafts = useComposerDraftStore.getState();
  using stack = new DisposableStack();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  stack.defer(() => useUiStateStore.setState({ projectOrder: previousOrder }));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    sidebarProjectSortOrder: "manual",
  });
  useUiStateStore.setState({
    projectOrder: [
      `${ENVIRONMENT_ID}:/workspace/beta`,
      `${ENVIRONMENT_ID}:/workspace/render`,
      `${ENVIRONMENT_ID}:/workspace/alpha`,
    ],
  });
  const draftId = DraftId.make("draft-manual-order");
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  // 普通草稿使用欢迎页，含分诊手册链接的项目草稿才展示此选择器。
  drafts.setPrompt(
    draftId,
    serializeComposerFileLink(`/workspace/render/${TRIAGE_PROMPT_FILE_NAME}`),
  );

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  // The shell snapshot has arrived once the sidebar lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const trigger = () => document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  // 分屏时只限制聊天列的宽度，保持桌面视口，避免把窗格断点误写成视口断点。
  const column = await vi.waitFor(() => {
    const el = trigger()?.closest<HTMLElement>("[data-chat-column]");
    expect(el).toBeTruthy();
    return el!;
  });
  for (const [width, height, paneWidth] of [
    [1280, 720, null],
    [1280, 720, 460],
    [580, 420, null],
    [1280, 720, null],
    [400, 360, null],
  ] as const) {
    column.style.maxWidth = paneWidth === null ? "" : `${paneWidth}px`;
    await page.viewport(width, height);
    await expect
      .poll(() => {
        const button = trigger();
        const overview = document.querySelector('[data-overview-floating-shell="true"]');
        const composer = document.querySelector('[data-chat-composer-stack="true"]');
        if (!button || !overview || !composer) return false;
        const rect = button.getBoundingClientRect();
        const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return (
          rect.width > 0 &&
          (paneWidth === null || column.getBoundingClientRect().width === paneWidth) &&
          rect.right <= overview.getBoundingClientRect().left &&
          button.contains(target) &&
          (width >= 640 || composer.getBoundingClientRect().width >= width * 0.9)
        );
      })
      .toBe(true);
  }
  await userEvent.click(trigger()!);
  await expect.element(page.getByRole("option", { name: "beta" })).toBeVisible();

  // The draft's own project leads; the rest keep the sidebar's order.
  await vi.waitFor(() => {
    expect(
      page
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringMatching(/render$/),
      expect.stringMatching(/beta$/),
      expect.stringMatching(/alpha$/),
      "Add project",
    ]);
  });
});
