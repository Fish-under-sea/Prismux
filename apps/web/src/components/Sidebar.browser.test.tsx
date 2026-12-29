import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@prismux/client-runtime/connection";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@prismux/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  primaryWorkspaceId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@prismux/core-contracts";
import { isMacPlatform } from "@prismux/core-shared/keybindings";
import { Profiler, type ProfilerOnRenderCallback } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, isolateStore, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import {
  readThreadShell,
  readThreadShells,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore.js";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@prismux/core-shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
  SidebarMacosDeferredRailToggle: () => null,
  SidebarRailMonogramButton: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("侧栏项目组新建会话", () => {
  it.each([
    { mode: "normal", count: 2, shift: false },
    { mode: "boring", count: 2, shift: false },
    { mode: "boring", count: 2, shift: true },
    { mode: "boring", count: 1, shift: false },
  ] as const)("$mode 模式下 $count 个项目，Shift=$shift 时在指定项目创建会话", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(projects.map((p, i) => threadShell(p.id, i)));
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    // 每个项目都有独立入口，选择最后一个以验证不会误落到默认项目。
    const target = projects.at(-1)!;
    const button = screen.getByRole("button", {
      name: `New thread in ${target.title}`,
      exact: true,
    });
    await userEvent.click(button, {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    expect(openCommandPalette).not.toHaveBeenCalled();
    expect(startThread).toHaveBeenCalledExactlyOnceWith(
      scopeProjectRef(target.environmentId, target.id),
      {
        workspaceId: primaryWorkspaceId(target.id),
        worktreePath: null,
        envMode: "local",
        forceNew: true,
        ephemeral: true,
      },
    );
    await userEvent.click(screen.getByTestId("prismux-sidebar-search-button"));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ query: "" });
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    using _drafts = isolateStore(useComposerDraftStore);
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    // 中文输入法候选阶段的组合键必须留给输入法，不应跳到其他草稿或会话。
    for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = new KeyboardEvent("keydown", {
        key: "1",
        code: "Digit1",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
        ...ime,
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  it("切换会话并标记已读时，不重绘无关的会话行", async () => {
    using _drafts = isolateStore(useComposerDraftStore);
    using _ui = isolateStore(useUiStateStore);
    const currentProject = project("visits");
    const threads = Array.from({ length: 120 }, (_, index) =>
      threadShell(currentProject.id, index),
    );
    const parentId = threads[4]!.id;
    threads.push(
      makeThreadFixture({
        ...threadShell(currentProject.id, 120),
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent",
        },
      }),
    );
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([currentProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    const durations: number[] = [];
    const onRender: ProfilerOnRenderCallback = (_id, _phase, duration) => {
      durations.push(duration);
    };
    const tree = (index: number) => {
      const threadRef = scopeThreadRef(currentProject.environmentId, threads[index]!.id);
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: scopeProjectRef(currentProject.environmentId, currentProject.id),
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef: threadRef,
      });
      return (
        <Profiler id="sidebar" onRender={onRender}>
          <SidebarProvider>
            <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
          </SidebarProvider>
        </Profiler>
      );
    };
    await using screen = await render(tree(0));
    const rendered = vi.mocked(SortableThreadRow).mock.calls;
    const before = rendered.length;
    durations.length = 0;
    await screen.rerender(tree(1));
    const afterRoute = rendered.length;
    const routeRenders = durations.splice(0);
    const target = scopeThreadRef(currentProject.environmentId, threads[1]!.id);
    await act(() =>
      useUiStateStore
        .getState()
        .markThreadVisited(scopedThreadKey(target), "2026-12-28T12:34:56.000Z"),
    );
    console.info("侧栏切换测量", {
      initialRows: before,
      routeRows: afterRoute - before,
      visitRows: rendered.length - afterRoute,
      routeRenders,
      visitRenders: durations,
    });
    expect(
      rendered
        .slice(before)
        .map(([props]) => props.thread.id)
        .sort(),
    ).toEqual([threads[0]!.id, threads[1]!.id]);
  });

  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using _drafts = isolateStore(useComposerDraftStore);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
            environment: { capabilities: { projectOrganization: true } },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

describe("sidebar project folder context menu remove project", () => {
  it("shows destructive Remove project item after Project settings and disables it in read-only environments", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => {
      vi.mocked(readLocalApi).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(useEnvironmentsWithScope).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });

    const activeProject = project("alpha");
    const activeThread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: activeThread.id };
    const show = vi.fn().mockResolvedValueOnce("remove-project").mockResolvedValue(null);
    const confirm = vi.fn().mockResolvedValue(false);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as unknown as LocalApi);
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([activeProject.environmentId]));
    vi.mocked(readEnvironmentScope).mockReturnValue(true);

    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());

    const folderRow = screen.container.querySelector<HTMLElement>('[data-sidebar-row^="folder:"]');
    expect(folderRow).not.toBeNull();
    await userEvent.click(folderRow!, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));

    const writableItems = show.mock.lastCall?.[0] as Array<Record<string, unknown>>;
    const settingsIdx = writableItems.findIndex((item) => item.id === "project-settings");
    const removeIdx = writableItems.findIndex((item) => item.id === "remove-project");
    const deleteIdx = writableItems.findIndex((item) => item.id === "delete-project");
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(removeIdx).toBe(settingsIdx + 1);
    expect(deleteIdx).toBe(removeIdx + 1);
    // Every project folder context menu item must carry a vector icon for strict left-edge alignment.
    for (const item of writableItems) {
      expect(typeof item.icon).toBe("string");
      expect((item.icon as string).length).toBeGreaterThan(0);
    }
    expect(writableItems[removeIdx]).toMatchObject({
      id: "remove-project",
      label: "Remove project",
      icon: "folder-minus",
      destructive: false,
      separatorBefore: true,
      disabled: false,
    });
    expect(writableItems[deleteIdx]).toMatchObject({
      id: "delete-project",
      icon: "trash",
      destructive: true,
      disabled: false,
    });
    // Choosing "remove-project" opens the shared SSOT destructive confirmation dialog
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.lastCall?.[1]).toEqual({ variant: "destructive" });

    // Read-only environment disables Remove project & Delete project automatically
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set());
    vi.mocked(readEnvironmentScope).mockReturnValue(false);
    await screen.rerender(tree());
    await userEvent.click(folderRow!, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    const readOnlyItems = show.mock.lastCall?.[0] as Array<Record<string, unknown>>;
    const readOnlyRemove = readOnlyItems.find((item) => item.id === "remove-project");
    const readOnlyDelete = readOnlyItems.find((item) => item.id === "delete-project");
    expect(readOnlyRemove).toMatchObject({
      id: "remove-project",
      icon: "folder-minus",
      destructive: false,
      disabled: true,
    });
    expect(readOnlyDelete).toMatchObject({
      id: "delete-project",
      icon: "trash",
      destructive: true,
      disabled: true,
    });
  });

  it("includes leading vector icons on every workspace card context menu item", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    stack.defer(() => {
      vi.mocked(readLocalApi).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(useEnvironmentsWithScope).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });

    const activeProject = project("alpha");
    const activeThread = threadShell(activeProject.id, 0);
    const worktreeThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("thread-wt-1"),
      projectId: activeProject.id,
      title: "Worktree Thread",
      worktreePath: "/projects/alpha-wt",
      branch: "feat/wt",
    });
    const threadRef = { environmentId: activeProject.environmentId, threadId: activeThread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm: vi.fn().mockResolvedValue(false) },
    } as unknown as LocalApi);
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, worktreeThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([activeProject.environmentId]));
    vi.mocked(readEnvironmentScope).mockReturnValue(true);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    const workspaceHeader = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspace-header"]',
    );
    expect(workspaceHeader).not.toBeNull();
    await userEvent.click(workspaceHeader!, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));

    const workspaceItems = show.mock.lastCall?.[0] as Array<Record<string, unknown>>;
    expect(workspaceItems.length).toBeGreaterThanOrEqual(3);
    for (const item of workspaceItems) {
      expect(typeof item.icon).toBe("string");
      expect((item.icon as string).length).toBeGreaterThan(0);
    }
    expect(workspaceItems.find((item) => item.id === "new-session")).toMatchObject({
      icon: "message-square-plus",
    });
    expect(workspaceItems.find((item) => item.id === "open-files")).toMatchObject({
      icon: "folder-tree",
    });
    expect(workspaceItems.find((item) => item.id === "copy-workspace-path")).toMatchObject({
      icon: "copy",
    });
  });
});

describe("sidebar settled archive all", () => {
  it("renders sibling Archive all button on settled-header without nested buttons, skips shelf toggle on click, and hides when no archivable settled threads exist", async () => {
    using stack = new DisposableStack();
    stack.defer(() => {
      vi.mocked(readLocalApi).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(useEnvironmentsWithScope).mockReset();
      vi.mocked(readEnvironmentScope).mockReset();
      vi.mocked(readThreadShell).mockReset();
      vi.mocked(readThreadShells).mockReset();
    });

    const activeProject = project("settled-proj");
    const activeThread = threadShell(activeProject.id, 1);
    const settledOne = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("settled-a"),
      title: "Settled A",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const settledTwo = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("settled-b"),
      title: "Settled B",
      settledOverride: "settled",
      settledAt: "2026-01-02T00:00:00.000Z",
    });
    const allThreads = [activeThread, settledOne, settledTwo];

    const confirm = vi.fn().mockResolvedValue(false);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show: vi.fn().mockResolvedValue(null) },
      dialogs: { confirm },
    } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(allThreads);
    vi.mocked(readThreadShells).mockReturnValue(allThreads);
    vi.mocked(readThreadShell).mockImplementation(
      (ref) =>
        allThreads.find(
          (candidate) =>
            candidate.environmentId === ref.environmentId && candidate.id === ref.threadId,
        ) ?? null,
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: activeThread.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: activeThread.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
            environment: { capabilities: { projectOrganization: true } },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set([activeProject.environmentId]));
    vi.mocked(readEnvironmentScope).mockImplementation(
      (envId, scope) =>
        envId === activeProject.environmentId && scope === AuthOrchestrationOperateScope,
    );

    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());

    const shelfToggle = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-settled-shelf-toggle"]',
    )!;
    const archiveAllBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-settled-archive-all"]',
    )!;
    expect(shelfToggle).not.toBeNull();
    expect(archiveAllBtn).not.toBeNull();
    // Sibling action — NEVER nested inside the collapse toggle <button>
    expect(shelfToggle.contains(archiveAllBtn)).toBe(false);
    expect(archiveAllBtn.closest("button")).toBe(archiveAllBtn);
    expect(archiveAllBtn.className).toContain("focus-visible:ring-inset");

    // Clicking Archive all does NOT toggle settled shelf expansion
    const expandedBefore = shelfToggle.getAttribute("aria-expanded");
    await userEvent.click(archiveAllBtn);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(shelfToggle.getAttribute("aria-expanded")).toBe(expandedBefore);

    // When read-only (no archivable settled threads), button disappears cleanly
    vi.mocked(useEnvironmentsWithScope).mockReturnValue(new Set());
    vi.mocked(readEnvironmentScope).mockReturnValue(false);
    await screen.rerender(tree());
    expect(
      screen.container.querySelector('[data-testid="sidebar-settled-archive-all"]'),
    ).toBeNull();
  });
});
