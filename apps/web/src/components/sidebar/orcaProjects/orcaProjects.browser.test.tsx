import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@prismux/core-contracts";
import { GTProvider, initializeGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../../test/render";
import type { SidebarProjectSnapshot } from "../../../sidebarProjectGrouping";
import { SidebarProvider } from "../../ui/sidebar";
import { TooltipProvider } from "../../ui/tooltip";
import { OrcaAddProjectMenu, type OrcaEnvironmentOption } from "./OrcaAddProjectMenu";
import { OrcaCreateWorkspaceDialog } from "./OrcaCreateWorkspaceDialog";
import { OrcaFilterViewMenu } from "./OrcaFilterViewMenu";
import {
  buildWorkspaceAgentOptions,
  DEFAULT_ORCA_PROJECTS_PREFS,
  type OrcaProjectsPrefs,
} from "./orcaProjects.logic";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const REMOTE_ENV_ID = EnvironmentId.make("env-remote");
const PROJECT_A_ID = ProjectId.make("proj-a");
const PROJECT_B_ID = ProjectId.make("proj-b");

const LOCAL_ENV: OrcaEnvironmentOption = {
  environmentId: LOCAL_ENV_ID,
  displayLabel: "本地 Windows",
  rawLabel: "Local",
  machine: "desktop",
  isPrimary: true,
  isConnected: true,
  platformOs: "win32",
  addProjectBaseDirectory: "D:\\Projects",
  newProjectsRoot: "D:\\Projects",
  ghqCloneLayout: false,
};

const REMOTE_ENV: OrcaEnvironmentOption = {
  environmentId: REMOTE_ENV_ID,
  displayLabel: "prod-ssh-box",
  rawLabel: "prod-ssh-box",
  machine: "server",
  isPrimary: false,
  isConnected: true,
  platformOs: "linux",
  addProjectBaseDirectory: "/srv/projects",
  newProjectsRoot: "/srv/projects",
  ghqCloneLayout: false,
};

function makeProjectSnapshot(input: {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly displayName: string;
}): SidebarProjectSnapshot {
  const projectKey = `${input.environmentId}:${input.id}`;
  const workspaceRoot = `D:\\Projects\\${input.displayName}`;
  return {
    projectKey,
    id: input.id,
    environmentId: input.environmentId,
    title: input.displayName,
    displayName: input.displayName,
    workspaceRoot,
    faviconPath: null,
    projectIcon: {
      kind: "monogram",
      text: input.displayName.slice(0, 2).toUpperCase(),
      color: "emerald",
    },
    archived: false,
    pinned: false,
    memberProjects: [
      {
        id: input.id,
        environmentId: input.environmentId,
        title: input.displayName,
        workspaceRoot,
        faviconPath: null,
        projectIcon: null,
      },
    ],
  } as unknown as SidebarProjectSnapshot;
}

function makeProvider(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly auth?: ServerProvider["auth"];
  readonly message?: string;
  readonly models?: ServerProvider["models"];
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: "1.0.0",
    status: input.status ?? "ready",
    auth: input.auth ?? { status: "authenticated" },
    ...(input.message !== undefined ? { message: input.message } : {}),
    checkedAt: IsoDateTime.make("2026-11-29T00:00:00.000Z"),
    models: input.models ?? [],
    slashCommands: [],
    skills: [],
  };
}

function wrapUi(node: ReactNode, locale: "zh" | "en" = "zh") {
  return (
    <GTProvider locale={locale} translations={{}}>
      <TooltipProvider>
        <SidebarProvider defaultOpen>{node}</SidebarProvider>
      </TooltipProvider>
    </GTProvider>
  );
}

initializeGT({
  defaultLocale: "en",
  locales: ["en", "zh"],
});

function captureBrowserErrors() {
  const uncaughtErrors: string[] = [];
  const consoleErrors: string[] = [];
  const onWindowError = (event: ErrorEvent) => {
    uncaughtErrors.push(event.error instanceof Error ? event.error.message : event.message);
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    uncaughtErrors.push(
      event.reason instanceof Error ? event.reason.message : String(event.reason),
    );
  };
  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args.map((arg) => String(arg)).join(" "));
  });

  return {
    assertZeroRuntimeErrors() {
      expect(uncaughtErrors).toEqual([]);
      const baseUiErrors = consoleErrors.filter(
        (msg) =>
          msg.includes("Base UI") ||
          msg.includes("MenuGroupContext") ||
          msg.includes("error #31") ||
          msg.includes("Uncaught"),
      );
      expect(baseUiErrors).toEqual([]);
    },
    [Symbol.dispose]() {
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      spy.mockRestore();
    },
  };
}

describe("Orca menus & Create Workspace dialog in real Chromium", () => {
  it("opens OrcaAddProjectMenu and its host submenu with 0 Base UI error #31 crashes and switches hosts cleanly", async () => {
    using errors = captureBrowserErrors();
    const onSelectEnvironmentId = vi.fn();
    const onBrowseFolder = vi.fn();

    function StatefulAddProjectMenu() {
      const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId>(LOCAL_ENV_ID);
      return wrapUi(
        <div className="p-8">
          <OrcaAddProjectMenu
            environments={[LOCAL_ENV, REMOTE_ENV]}
            selectedEnvironmentId={selectedEnvId}
            onSelectEnvironmentId={(envId) => {
              setSelectedEnvId(envId);
              onSelectEnvironmentId(envId);
            }}
            onBrowseFolder={onBrowseFolder}
            onOpenCloneDialog={vi.fn()}
            onOpenCreateProjectDialog={vi.fn()}
          />
        </div>,
      );
    }

    await using screen = await render(<StatefulAddProjectMenu />, { router: false });

    // 1. Open the Add Project menu
    await userEvent.click(screen.getByTestId("orca-add-project-menu-trigger"));
    const popup = page.getByTestId("orca-add-project-menu-popup");
    await expect.element(popup).toBeVisible();

    // 2. Open the Host submenu (previously threw Base UI error #31 because MenuGroupLabel lacked MenuGroup)
    const hostTrigger = page.getByTestId("orca-add-project-host-trigger");
    await expect.element(hostTrigger).toBeVisible();
    await userEvent.hover(hostTrigger);
    await userEvent.click(hostTrigger);

    const hostSubmenu = page.getByTestId("orca-add-project-host-submenu");
    await expect.element(hostSubmenu).toBeVisible();

    // Verify MenuGroup wraps MenuGroupLabel in live DOM
    const submenuEl = hostSubmenu.element();
    expect(
      submenuEl.querySelector('[data-slot="menu-group"] [data-slot="menu-label"]')?.textContent,
    ).toContain("目标运行环境");

    // 3. Switch host to remote and verify menu action uses the switched environment
    await userEvent.click(page.getByTestId(`orca-add-project-host-${REMOTE_ENV_ID}`));
    expect(onSelectEnvironmentId).toHaveBeenCalledWith(REMOTE_ENV_ID);

    await userEvent.click(page.getByTestId("orca-add-project-browse"));
    expect(onBrowseFolder).toHaveBeenCalledWith(REMOTE_ENV_ID);

    errors.assertZeroRuntimeErrors();
  });

  it("opens OrcaFilterViewMenu and its groupBy submenu with 0 Base UI errors and toggles options", async () => {
    using errors = captureBrowserErrors();
    const onUpdatePrefs = vi.fn();

    function StatefulFilterMenu() {
      const [prefs, setPrefs] = useState<OrcaProjectsPrefs>(DEFAULT_ORCA_PROJECTS_PREFS);
      return wrapUi(
        <div className="p-8">
          <OrcaFilterViewMenu
            prefs={prefs}
            onUpdatePrefs={(patch) => {
              setPrefs((prev) => ({ ...prev, ...patch }));
              onUpdatePrefs(patch);
            }}
            unreadCount={2}
            completedCount={1}
            onMarkAllRead={vi.fn()}
            onClearCompleted={vi.fn()}
          />
        </div>,
      );
    }

    await using screen = await render(<StatefulFilterMenu />, { router: false });

    await userEvent.click(screen.getByTestId("orca-projects-filter-menu-trigger"));
    await expect.element(page.getByTestId("orca-projects-filter-menu-popup")).toBeVisible();

    await userEvent.click(page.getByTestId("orca-filter-unread-only"));
    expect(onUpdatePrefs).toHaveBeenCalledWith({ unreadOnly: true });

    const groupByTrigger = page.getByTestId("orca-view-groupby-trigger");
    await userEvent.hover(groupByTrigger);
    await userEvent.click(groupByTrigger);
    await expect.element(page.getByTestId("orca-view-groupby-submenu")).toBeVisible();

    await userEvent.click(page.getByTestId("orca-view-groupby-project"));
    expect(onUpdatePrefs).toHaveBeenCalledWith({ groupBy: "project" });

    errors.assertZeroRuntimeErrors();
  });

  it("opens OrcaCreateWorkspaceDialog, expands embedded Add Project host submenu without Base UI #31, and syncs agent icons/order/names/models 1:1 with Providers settings", async () => {
    using errors = captureBrowserErrors();
    const dshId = ProviderInstanceId.make("acpRegistry_dsh");
    const antigravityId = ProviderInstanceId.make("antigravity");
    const codexId = ProviderInstanceId.make("codex");
    const codexWorkId = ProviderInstanceId.make("codex_work");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const qwenId = ProviderInstanceId.make("acpRegistry_qwen");
    const disabledPiId = ProviderInstanceId.make("pi");

    const providers: ServerProvider[] = [
      makeProvider({
        instanceId: antigravityId,
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          {
            slug: ANTIGRAVITY_DEFAULT_MODEL,
            name: "Auto",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            aliases: [ANTIGRAVITY_DEFAULT_MODEL],
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider({
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        models: [
          { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex", isCustom: false, capabilities: null },
          {
            slug: "gpt-6.2-astra",
            name: "GPT 6.2 Astra",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider({
        instanceId: codexWorkId,
        driver: ProviderDriverKind.make("codex"),
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Token expired",
        models: [
          {
            slug: "gpt-6.2-astra",
            name: "GPT 6.2 Astra",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider({
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider({
        instanceId: dshId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "DSH",
        models: [
          {
            slug: "deepseek-v4-flash",
            name: "deepseek-v4-flash",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider({
        instanceId: qwenId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Qwen Code",
        models: [
          {
            slug: "qwen3-coder",
            name: "Qwen3 Coder",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
      makeProvider({
        instanceId: disabledPiId,
        driver: ProviderDriverKind.make("pi"),
        enabled: false,
        models: [
          {
            slug: "pi-default",
            name: "Pi Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
        ],
      }),
    ];

    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerOrder: [dshId, antigravityId, codexId, codexWorkId, claudeId, qwenId],
      providerInstances: {
        [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [codexWorkId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "工作 Codex",
          accentColor: "#10b981",
        },
        [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
        [dshId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "DSH",
          config: { source: "local", commandPath: "dsh" },
        },
        [qwenId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Qwen Code",
          config: { source: "registry", agentId: "qwen-code" },
        },
        [disabledPiId]: { driver: ProviderDriverKind.make("pi"), enabled: false },
      },
      projectSettingsOverrides: {
        [PROJECT_A_ID]: {
          defaultModelSelection: { instanceId: dshId, model: "deepseek-v4-flash" },
        },
        [PROJECT_B_ID]: {
          defaultModelSelection: { instanceId: codexId, model: "gpt-6.2-astra" },
        },
      },
    };

    const projectA = makeProjectSnapshot({
      id: PROJECT_A_ID,
      environmentId: LOCAL_ENV_ID,
      displayName: "Prismux",
    });
    const projectB = makeProjectSnapshot({
      id: PROJECT_B_ID,
      environmentId: LOCAL_ENV_ID,
      displayName: "CodexApp",
    });

    const machineCatalog = buildWorkspaceAgentOptions({ providers, settings });

    await using _screen = await render(
      wrapUi(
        <OrcaCreateWorkspaceDialog
          open
          onOpenChange={vi.fn()}
          projects={[projectA, projectB]}
          defaultProjectKey={projectA.projectKey}
          environments={[LOCAL_ENV, REMOTE_ENV]}
          defaultEnvironmentId={LOCAL_ENV_ID}
          agentOptionsByEnvironment={new Map([[LOCAL_ENV_ID, machineCatalog.options]])}
          defaultAgentByEnvironment={
            new Map([[LOCAL_ENV_ID, machineCatalog.effectiveDefaultAgent]])
          }
          resolveAgentCatalog={({ environmentId, projectId }) =>
            environmentId === LOCAL_ENV_ID
              ? buildWorkspaceAgentOptions({ providers, settings, projectId })
              : null
          }
          fallbackAgentOptions={[]}
          onOpenProviderSettings={vi.fn()}
          onBrowseFolder={vi.fn()}
          onOpenCloneDialog={vi.fn()}
          onOpenCreateProjectDialog={vi.fn()}
          onSubmit={vi.fn(async () => true)}
        />,
      ),
      { router: false },
    );

    const dialog = page.getByTestId("orca-create-workspace-dialog");
    await expect.element(dialog).toBeVisible();

    // 1. Expand embedded 📁+ Add Project menu -> host submenu inside the Create Workspace dialog
    await userEvent.click(page.getByTestId("orca-create-workspace-add-project"));
    await expect.element(page.getByTestId("orca-add-project-menu-popup")).toBeVisible();
    const embeddedHostTrigger = page.getByTestId("orca-add-project-host-trigger");
    await userEvent.hover(embeddedHostTrigger);
    await userEvent.click(embeddedHostTrigger);
    await expect.element(page.getByTestId("orca-add-project-host-submenu")).toBeVisible();
    // Dismiss menu cleanly
    await userEvent.keyboard("{Escape}");

    // 2. Project A defaults to DSH -> "跟随项目默认代理" trigger renders real blue DeepSeek whale SVG & DSH label
    const defaultTrigger = page.getByTestId("orca-create-workspace-default-agent-trigger");
    await expect.element(defaultTrigger).toBeVisible();
    const defaultTriggerEl = defaultTrigger.element();
    expect(defaultTriggerEl.getAttribute("data-default-agent-instance-id")).toBe(dshId);
    expect(defaultTriggerEl.textContent).toContain("跟随项目默认代理");
    expect(defaultTriggerEl.textContent).toContain("DSH");
    expect(defaultTriggerEl.textContent).not.toContain("(Chat)");
    const triggerDshSvg = defaultTriggerEl.querySelector('svg[data-dsh-brand-icon="true"]');
    expect(triggerDshSvg).not.toBeNull();
    expect(triggerDshSvg?.getAttribute("fill")).toBe("#4176E6");

    // 3. Open the Agent Select dropdown and verify 1:1 sync with Providers settings
    const agentSelectTrigger = page.getByTestId("orca-create-workspace-agent-select");
    await userEvent.click(agentSelectTrigger);

    const dshOption = page.getByTestId(`orca-workspace-agent-option-${dshId}`);
    await expect.element(dshOption).toBeVisible();

    const popupList = document.querySelector('[data-slot="select-list"]');
    expect(popupList).not.toBeNull();

    // Assert exact order follows settings.providerOrder and excludes disabled pi
    const renderedInstanceIds = Array.from(
      popupList!.querySelectorAll<HTMLElement>("[data-agent-instance-id]"),
    ).map((el) => el.getAttribute("data-agent-instance-id"));
    expect(renderedInstanceIds).toEqual([
      dshId,
      antigravityId,
      codexId,
      codexWorkId,
      claudeId,
      qwenId,
    ]);

    // Assert NO hardcoded "(Chat)" suffix anywhere in the dropdown
    expect(popupList!.textContent).not.toContain("(Chat)");

    // Assert DSH renders blue DeepSeek whale SVG, NOT gray "[AC]" fallback
    const dshEl = dshOption.element();
    expect(dshEl.querySelector('svg[data-dsh-brand-icon="true"]')).not.toBeNull();
    expect(dshEl.textContent).not.toContain("AC");
    expect(dshEl.textContent).toContain("DSH");

    // Assert Antigravity, Codex, Claude, Qwen all render real SVG icons & preferred default models
    const agyEl = page.getByTestId(`orca-workspace-agent-option-${antigravityId}`).element();
    expect(agyEl.querySelector("svg")).not.toBeNull();
    expect(agyEl.textContent).toContain("Antigravity");
    expect(agyEl.textContent).toContain("Gemini 4 Neon");

    const codexEl = page.getByTestId(`orca-workspace-agent-option-${codexId}`).element();
    expect(codexEl.querySelector("svg")).not.toBeNull();
    expect(codexEl.textContent).toContain("Codex");
    expect(codexEl.textContent).toContain("GPT 6.2 Astra");

    const claudeEl = page.getByTestId(`orca-workspace-agent-option-${claudeId}`).element();
    expect(claudeEl.querySelector("svg")).not.toBeNull();
    expect(claudeEl.textContent).toContain("Claude");
    expect(claudeEl.textContent).toContain("Claude Opus 5.5");

    const qwenEl = page.getByTestId(`orca-workspace-agent-option-${qwenId}`).element();
    expect(qwenEl.querySelector("svg")).not.toBeNull();
    expect(qwenEl.textContent).toContain("Qwen Code");

    // Assert custom Codex instance preserves custom name, accent color badge, and real offline status
    const codexWorkEl = page.getByTestId(`orca-workspace-agent-option-${codexWorkId}`).element();
    expect(codexWorkEl.textContent).toContain("工作 Codex");
    expect(codexWorkEl.getAttribute("data-agent-online")).toBe("false");
    expect(codexWorkEl.getAttribute("data-provider-accent-color")).toBe("#10b981");
    expect(
      codexWorkEl.querySelector('[data-testid="orca-workspace-agent-unavailable-badge"]')
        ?.textContent,
    ).toBe("不可用");

    // 4. Click DSH option and verify trigger renders DSH whale icon + clean label without "(Chat)"
    await userEvent.click(dshOption);
    const selectedTrigger = page.getByTestId("orca-create-workspace-agent-trigger-value");
    await expect.element(selectedTrigger).toBeVisible();
    expect(
      selectedTrigger.element().querySelector('svg[data-dsh-brand-icon="true"]'),
    ).not.toBeNull();
    expect(selectedTrigger.element().textContent).toContain("DSH");
    expect(selectedTrigger.element().textContent).not.toContain("(Chat)");

    // 5. Switch back to default agent and change Project to Project B -> effective default updates to Codex
    await userEvent.click(agentSelectTrigger);
    await userEvent.click(page.getByTestId("orca-workspace-agent-option-default"));
    await userEvent.click(page.getByTestId("orca-create-workspace-project-select"));
    await userEvent.click(page.getByRole("option", { name: /CodexApp/ }));

    const updatedDefaultTrigger = page.getByTestId("orca-create-workspace-default-agent-trigger");
    await expect.element(updatedDefaultTrigger).toBeVisible();
    expect(updatedDefaultTrigger.element().getAttribute("data-default-agent-instance-id")).toBe(
      codexId,
    );
    expect(updatedDefaultTrigger.element().textContent).toContain("Codex");

    errors.assertZeroRuntimeErrors();
  });
});
