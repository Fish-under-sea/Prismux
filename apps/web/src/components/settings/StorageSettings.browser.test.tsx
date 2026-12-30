import { act, fakeTimers, render, type Screen } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type StorageCleanupReport,
} from "@prismux/core-contracts";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  targets: [] as Array<{ environmentId: string; settings: typeof DEFAULT_SERVER_SETTINGS }>,
  run: vi.fn(),
  denied: new Set<string>(),
  legacy: false,
  update: vi.fn(),
  report: null as StorageCleanupReport | null,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const report = Atom.make(() => ({ _tag: "Success", value: state.report, waiting: false }));
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      storageCleanupReport: (() => report) as never,
      runStorageCleanup: {
        ...actual.serverEnvironment.runStorageCleanup,
        permissionAtom: (id) => (id === null || state.denied.has(id) ? denied : allowed),
      },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environments = state.targets.map(({ environmentId, settings }) => ({
      environmentId,
      label: environmentId,
      serverConfig: {
        settings,
        environment: {
          capabilities: {
            storageCleanup: true,
            storageCleanupRun: true,
            orphanAttachmentRetention: !state.legacy,
            settledWorktreeCleanup: true,
          },
        },
      },
    }));
    return {
      scope: { kind: "all" },
      environments,
      connectedEnvironments: environments,
      targets: state.targets,
      target: null,
    };
  }) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => vi.fn(),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({ title, description, status, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status && (
        <div
          data-testid={`${title === "Delete old recordings, screenshots & captures" ? "artifact" : "logs"}-retention-status`}
        >
          {status}
        </div>
      )}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: vi.fn() } };
});

import { StorageCleanupSections } from "./StorageSettings";
import { StorageTreemapSection } from "./StorageTreemapSection";
import {
  prismuxDaemonClient,
  PrismuxDaemonError,
  type DaemonStorageInventoryResponse,
} from "../../prismux/daemonClient";

function setup() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      artifactOnDelete: false,
      artifactArchivedAfterDays: null,
      orphanAttachmentRetentionDays: null,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    projectSettingsOverrides: {},
  };
  state.targets = ["env-a", "env-b"].map((environmentId) => ({
    environmentId,
    settings: state.settings,
  }));
  state.report = null;
  state.denied.clear();
  state.legacy = false;
  state.run.mockReset();
  state.update.mockReset();
}

function setRetentionValues(
  artifactDays: ReadonlyArray<number | null>,
  logDays: ReadonlyArray<number | null> = artifactDays.map(() => null),
  environmentIds: readonly string[] = ["env-a", "env-b"],
) {
  state.targets = artifactDays.map((browserArtifactsAfterDays, index) => ({
    environmentId: environmentIds[index]!,
    settings: {
      ...state.settings,
      storageCleanup: {
        ...state.settings.storageCleanup,
        browserArtifactsAfterDays,
        logsAfterDays: logDays[index]!,
      },
    },
  }));
  state.settings = state.targets[0]?.settings ?? state.settings;
}

const panel = () => (
  <RegistryProvider>
    <StorageCleanupSections />
  </RegistryProvider>
);
const deleteButton = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Run cleanup",
  )!;

it("keeps cleanup disabled when settled retention and all other rules are off", async () => {
  setup();
  await using screen = await render(panel());
  const button = deleteButton(screen.container);

  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(state.run).not.toHaveBeenCalled();
});

it("只向已启用规则且有权限的机器发送请求，本机维护只执行一次", async () => {
  setup();
  setRetentionValues([null, 14, 14], [null, null, null], ["env-a", "env-b", "env-c"]);
  state.denied.add("env-c");
  state.run.mockResolvedValue({ _tag: "Success", value: { entries: [] } });
  const runLocal = vi.fn(async () => {});
  await using screen = await render(
    <RegistryProvider>
      <StorageCleanupSections
        localMaintenance={{
          environmentId: EnvironmentId.make("env-a"),
          enabled: true,
          busy: false,
          run: runLocal,
        }}
      />
    </RegistryProvider>,
  );
  const button = screen.getByRole("button", { name: "Run cleanup" });
  await userEvent.click(button);
  expect(state.run.mock.calls.map(([args]) => args.environmentId)).toEqual(["env-b"]);
  expect(runLocal).toHaveBeenCalledTimes(1);
});

it("本机不可写时禁止借其他机器的权限触发本机维护", async () => {
  setup();
  state.denied.add("env-a");
  const runLocal = vi.fn(async () => {});
  await using screen = await render(
    <RegistryProvider>
      <StorageCleanupSections
        localMaintenance={{
          environmentId: EnvironmentId.make("env-a"),
          enabled: true,
          busy: false,
          run: runLocal,
        }}
      />
    </RegistryProvider>,
  );
  const button = deleteButton(screen.container);
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(runLocal).not.toHaveBeenCalled();
});

it("清理选项只出现一次，单独开启归档清理也可执行", async () => {
  setup();
  state.targets[0]!.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, artifactArchivedAfterDays: 21 },
  };
  state.settings = state.targets[0]!.settings;
  state.run.mockResolvedValue({ _tag: "Success", value: { entries: [] } });
  await using screen = await render(panel());
  await expect
    .element(screen.getByRole("switch", { name: "Clean archived thread artifacts" }))
    .toBeChecked();
  await expect
    .element(screen.getByRole("switch", { name: "Delete session artifacts with deleted threads" }))
    .not.toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Run cleanup" }));
  expect(state.run.mock.calls.map(([args]) => args.environmentId)).toEqual(["env-a"]);
});

it("孤立附件使用服务端保留天数，旧环境隐藏不支持的规则", async () => {
  setup();
  await using screen = await render(panel());
  const name = "Orphan attachment retention";
  await userEvent.click(screen.getByRole("switch", { name }));
  await userEvent.fill(screen.getByLabelText(`${name} in days`), "24");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ orphanAttachmentRetentionDays: 24 }]);
  state.legacy = true;
  await screen.rerender(panel());
  await expect.element(screen.getByRole("switch", { name })).not.toBeInTheDocument();
});

const rule = "Delete old recordings, screenshots & captures";
const ruleSwitch = (screen: Screen) => screen.getByRole("switch", { name: rule });
const daysInput = (screen: Screen) => screen.getByLabelText(`${rule} in days`);
const saves = () => state.update.mock.calls.map(([patch]) => patch.storageCleanup);
const failSave = (index: number) => act(() => state.update.mock.calls[index]?.[1]?.onFailed?.());
const withSavedAge = (days: number) => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, browserArtifactsAfterDays: days },
  };
};

it("saves a newly enabled retention rule only once its age is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(ruleSwitch(screen)).toBeChecked();
  await expect.element(daysInput(screen)).toHaveFocus();

  await userEvent.fill(daysInput(screen), "30");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("discards a retention draft on Escape, on leaving it untouched, or when switched back off", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(ruleSwitch(screen)).not.toBeChecked();

  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.click(screen.getByRole("heading", { name: rule }));
  await expect.element(ruleSwitch(screen)).not.toBeChecked();

  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "30");
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).not.toBeInTheDocument();
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
  expect(state.update).not.toHaveBeenCalled();
});

it("saves an edited draft when focus leaves its row, not when it reaches the switch", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "30");
  await userEvent.tab();
  await expect.element(ruleSwitch(screen)).toHaveFocus();
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.tab();
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
});

it("saves a stepped first age only once it is committed", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.click(screen.getByRole("button", { name: `Increase ${rule}` }));
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(daysInput(screen)).toHaveValue("10");
  expect(state.update).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 10 }]);
});

it("does not save the draft age when Enter is pressed on invalid text", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await userEvent.fill(daysInput(screen), "+");
  await userEvent.keyboard("{Enter}");
  expect(state.update).not.toHaveBeenCalled();
});

it("switching an edited saved rule off never saves its age afterwards", async () => {
  setup();
  withSavedAge(30);
  await using screen = await render(panel());
  await userEvent.click(daysInput(screen));
  await userEvent.keyboard("{Control>}a{/Control}40");
  await userEvent.click(ruleSwitch(screen));
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
  await userEvent.click(screen.getByRole("heading", { name: rule }));
  expect(saves()).toEqual([{ browserArtifactsAfterDays: null }]);
});

it("returns a newly enabled retention rule to off when its first save fails", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  await expect.element(daysInput(screen)).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 8 }]);

  await failSave(0);
  await expect.element(ruleSwitch(screen)).not.toBeChecked();
});

it("keeps a newer pending age open when an older first save fails", async () => {
  setup();
  await using screen = await render(panel());
  await userEvent.click(ruleSwitch(screen));
  for (const age of ["30", "60"]) {
    await userEvent.fill(daysInput(screen), age);
    await userEvent.keyboard("{Enter}");
  }
  expect(saves()).toHaveLength(2);

  await failSave(0);
  await expect.element(daysInput(screen)).toHaveValue("60");
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("settles mixed retention statuses independently across selected machines", async () => {
  setup();
  using _timers = fakeTimers();
  await using screen = await render(panel());
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  await advance(300);
  setRetentionValues([8, null], [8, null]);
  await screen.rerender(panel());
  await advance(125);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  setRetentionValues([null, null], [8, null]);
  await screen.rerender(panel());
  await advance(8);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  await advance(117);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();

  setRetentionValues([8, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(75);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([8, null]);
  await screen.rerender(panel());
  await advance(133);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(133);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  await advance(117);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([8, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect
    .element(screen.getByTestId("artifact-retention-status"))
    .toHaveTextContent("Mixed across selected machines");

  setRetentionValues([8], [null], ["env-c"]);
  await screen.rerender(panel());
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null], [null, null], ["env-c", "env-d"]);
  await screen.rerender(panel());
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();

  setRetentionValues([null, null], [8, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect.element(screen.getByTestId("artifact-retention-status")).not.toBeInTheDocument();
  await expect
    .element(screen.getByTestId("logs-retention-status"))
    .toHaveTextContent("Mixed across selected machines");
  setRetentionValues([null, null]);
  await screen.rerender(panel());
  await advance(300);
  await expect.element(screen.getByTestId("logs-retention-status")).not.toBeInTheDocument();
});

it("自定义清理从空选择开始，仅提交用户确认的录屏目录，旧版本不能重复执行规则", async () => {
  setup();
  const config = {
    stateDbWalMaintenance: true,
    autoCleanDisposableOverQuota: false,
    lastRunAt: null,
    lastRunFreedBytes: 0,
    lastRunRemovedCount: 0,
    sessionMediaRetentionDays: 14,
  };
  const inventory: DaemonStorageInventoryResponse = {
    scannedAt: "2026-12-01T12:00:00.000Z",
    durationMs: 5,
    totalBytes: 300,
    reclaimableDisposableBytes: 0,
    reclaimableManagedBytes: 300,
    protectedBytes: 0,
    warningThresholdBytes: 1000,
    roots: [],
    policies: [],
    autoCleanup: config,
    categories: [
      {
        id: "media",
        name: "Recordings",
        path: "/test/recordings",
        bytes: 100,
        fileCount: 1,
        tier: "managed",
        categoryId: "session-media",
        cleanable: true,
        cleanAction: "clean-session-media",
      },
      {
        id: "worktrees",
        name: "Worktrees",
        path: "/test/worktrees",
        bytes: 200,
        fileCount: 1,
        tier: "managed",
        categoryId: "worktrees",
        cleanable: true,
        cleanAction: "clean-worktrees",
      },
    ],
  };
  using clean = vi
    .spyOn(prismuxDaemonClient, "cleanStorage")
    .mockResolvedValue({ ok: true, inventory, freedBytes: 100, removedCount: 1, errors: [] });
  await using screen = await render(
    <RegistryProvider>
      <StorageTreemapSection
        inventory={inventory}
        canMaintain
        renderCleanupRules={(local) => (
          <StorageCleanupSections
            localMaintenance={{ ...local, environmentId: EnvironmentId.make("env-a") }}
          />
        )}
      />
    </RegistryProvider>,
  );
  await expect.element(screen.getByRole("button", { name: "Run cleanup" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Custom cleanup…" }));
  const confirm = screen.getByRole("button", { name: "Confirm cleanup" });
  await expect.element(confirm).toBeDisabled();
  await userEvent.click(screen.getByRole("checkbox", { name: /Recordings/ }));
  expect(clean).not.toHaveBeenCalled();
  await userEvent.click(confirm);
  expect(clean).toHaveBeenCalledExactlyOnceWith({ targetIds: ["media"] });
});

it("只有本机规则启用时显示本机维护结果，即使没有服务端报告也不显示未运行", async () => {
  setup();
  const runLocal = vi.fn(async () => {});
  await using screen = await render(
    <RegistryProvider>
      <StorageCleanupSections
        localMaintenance={{
          environmentId: EnvironmentId.make("env-a"),
          enabled: true,
          busy: false,
          run: runLocal,
          lastRunAt: "2026-12-01T00:00:00Z",
          lastRunFreedBytes: 1024,
        }}
      />
    </RegistryProvider>,
  );
  expect(screen.container.textContent).toContain("Local maintenance");
  expect(screen.container.textContent).not.toContain("Cleanup hasn't run yet.");
  await userEvent.click(screen.getByRole("button", { name: "Run cleanup" }));
  expect(runLocal).toHaveBeenCalledTimes(1);
  expect(state.run).not.toHaveBeenCalled();
});

it("本机维护服务未连接时可重试，不展示空的配额和清理工具", async () => {
  setup();
  using read = vi
    .spyOn(prismuxDaemonClient, "getStorageInventory")
    .mockRejectedValue(
      new PrismuxDaemonError("offline", { status: 503, code: "DAEMON_UNAVAILABLE" }),
    );
  await using screen = await render(
    <RegistryProvider>
      <StorageTreemapSection canMaintain />
    </RegistryProvider>,
  );
  await expect.element(screen.getByText("Daemon not connected")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Custom cleanup…" }))
    .not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Rescan local storage" }));
  expect(read).toHaveBeenCalledTimes(2);
});

it("离开存储页面时中止尚未完成的本机扫描请求", async () => {
  setup();
  using read = vi
    .spyOn(prismuxDaemonClient, "getStorageInventory")
    .mockImplementation(() => new Promise(() => {}));
  {
    await using screen = await render(
      <RegistryProvider>
        <StorageTreemapSection canMaintain />
      </RegistryProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Rescan local storage" }))
      .toBeDisabled();
    expect(read.mock.calls[0]?.[1]?.aborted).toBe(false);
  }
  expect(read.mock.calls[0]?.[1]?.aborted).toBe(true);
});
