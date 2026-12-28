import { describe, expect, it } from "@effect/vitest";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@prismux/client-runtime/environment";
import { Persistence } from "@prismux/client-runtime/platform";
import { EnvironmentId, ProjectId, ThreadId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { resetBrowserHistoryForTests, useBrowserHistoryStore } from "../browserHistoryStore";
import { useClosedViewStore } from "../closedViewStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { useWorkspaceTabsStore } from "../components/workspace/workspaceTabsStore";
import { RIGHT_PANEL_MAX_PERSISTED_THREADS, useRightPanelStore } from "../rightPanelStore";
import { rememberPullRequestListAnswer, restorePullRequestList } from "../state/pullRequests";
import { TERMINAL_UI_STATE_MAX_THREADS, useTerminalUiStateStore } from "../terminalUiStateStore";
import { ENVIRONMENT_THEMES_STORAGE_KEY } from "../themePalette";
import {
  PERSISTED_STATE_KEY,
  persistState,
  UI_STATE_MAX_THREAD_ENTRIES,
  useUiStateStore,
  type UiState,
} from "../uiStateStore";
import { listRegisteredEnvironmentDataCleaners } from "./environmentCleanup";
import { layer } from "./platform";
import { registerAllEnvironmentDataCleaners } from "./registerEnvironmentCleaners";

function createMemoryStorageStub(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => {
      map.clear();
    },
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("environment owned data cleanup bus and store LRU governance", () => {
  let storageStub: Storage;

  beforeEach(() => {
    storageStub = createMemoryStorageStub();
    vi.stubGlobal("localStorage", storageStub);
    vi.stubGlobal("window", { localStorage: storageStub });
    registerAllEnvironmentDataCleaners();
    resetBrowserHistoryForTests();
    useClosedViewStore.setState({ entries: [] });
    useWorkspaceTabsStore.getState().resetWorkspace();
    useRightPanelStore.setState({
      byThreadKey: {},
      threadPanelVisibilityByThreadKey: {},
      userActionRevisionByThreadKey: {},
      closeRevisionByThreadKey: {},
      knownAgentAuxEntityIdsByThreadKey: {},
      pendingMaximizeThreadKey: null,
    });
    useTerminalUiStateStore.setState({
      terminalUiStateByThreadKey: {},
      serverObservationsByThreadKey: {},
      suppressedTerminalIdsByThreadKey: {},
    });
    useUiStateStore.setState({
      projectExpandedById: {},
      projectOrder: [],
      hostOrder: [],
      sidebarProjectScopeKeys: [],
      threadLastVisitedAtById: {},
      threadChangedFilesExpandedById: {},
      threadMinimapBookmarksById: {},
      defaultAdvertisedEndpointKey: null,
      pullRequestMergeMethod: "merge",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.effect(
    "clears all 7 stores plus composer drafts for an environment without touching prefix-overlapping siblings",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("env:a");
        const envAB = EnvironmentId.make("env:a:b");
        const threadA = scopeThreadRef(envA, ThreadId.make("thread-1"));
        const threadAB = scopeThreadRef(envAB, ThreadId.make("thread-1"));
        const projectA = scopeProjectRef(envA, ProjectId.make("proj-1"));
        const projectAB = scopeProjectRef(envAB, ProjectId.make("proj-1"));

        expect(listRegisteredEnvironmentDataCleaners()).toEqual(
          expect.arrayContaining([
            "terminalUiStateStore",
            "rightPanelStore",
            "workspaceTabsStore",
            "uiStateStore",
            "browserHistoryStore",
            "themePalette",
            "state/pullRequests",
          ]),
        );

        useTerminalUiStateStore.getState().newTerminal(threadA, "term-a");
        useTerminalUiStateStore.getState().newTerminal(threadAB, "term-ab");

        useRightPanelStore.getState().openFile(threadA, "src/a.ts");
        useRightPanelStore.getState().openFile(threadAB, "src/ab.ts");

        useWorkspaceTabsStore.getState().openTab({
          kind: "thread",
          title: "Tab A",
          environmentId: envA,
          threadId: threadA.threadId,
        });
        useWorkspaceTabsStore.getState().openTab({
          kind: "thread",
          title: "Tab AB",
          environmentId: envAB,
          threadId: threadAB.threadId,
        });

        const uiStore = useUiStateStore.getState();
        uiStore.markThreadVisited(scopedThreadKey(threadA), "2026-06-01T10:00:00.000Z");
        uiStore.markThreadVisited(scopedThreadKey(threadAB), "2026-06-01T10:00:00.000Z");
        uiStore.setProjectExpanded(
          [scopedProjectKey(projectA), scopedProjectKey(projectAB)],
          false,
        );
        uiStore.toggleThreadMinimapBookmark(scopedThreadKey(threadA), "item-a");
        uiStore.toggleThreadMinimapBookmark(scopedThreadKey(threadAB), "item-ab");

        useBrowserHistoryStore.setState({
          byProjectKey: {
            [scopedProjectKey(projectA)]: [{ url: "http://localhost:3000/a", lastVisitedAt: 100 }],
            [scopedProjectKey(projectAB)]: [
              { url: "http://localhost:3000/ab", lastVisitedAt: 200 },
            ],
          },
          projectKeyByThreadKey: {
            [scopedThreadKey(threadA)]: scopedProjectKey(projectA),
            [scopedThreadKey(threadAB)]: scopedProjectKey(projectAB),
          },
          pendingVisitsByThreadKey: {},
        });

        storageStub.setItem(
          ENVIRONMENT_THEMES_STORAGE_KEY,
          JSON.stringify([{ id: "env-theme-1" }]),
        );
        const prDetailKeyA = `prismux.pullRequests.detail:${JSON.stringify([envA, "proj-1", "github.com", "org/repo", 1])}`;
        const prDetailKeyAB = `prismux.pullRequests.detail:${JSON.stringify([envAB, "proj-1", "github.com", "org/repo", 1])}`;
        storageStub.setItem(prDetailKeyA, JSON.stringify({ id: "pr-a" }));
        storageStub.setItem(prDetailKeyAB, JSON.stringify({ id: "pr-ab" }));
        const prListInput = { state: "open" as const, limit: 25 };
        const emptyListResult = {
          viewers: {},
          providers: [],
          entries: [],
          errors: [],
          nextCursors: {},
          truncated: false,
        };
        rememberPullRequestListAnswer(
          storageStub,
          { environmentId: envA, input: prListInput },
          emptyListResult,
        );
        rememberPullRequestListAnswer(
          storageStub,
          { environmentId: envAB, input: prListInput },
          emptyListResult,
        );

        useComposerDraftStore.getState().setPrompt(threadA, "draft A");
        useComposerDraftStore.getState().setPrompt(threadAB, "draft AB");

        useClosedViewStore.getState().remember({
          kind: "panel-tab",
          threadRef: threadA,
          surface: { kind: "diff", id: "diff" },
        });
        useClosedViewStore.getState().remember({
          kind: "panel-tab",
          threadRef: threadAB,
          surface: { kind: "diff", id: "diff" },
        });

        const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
        yield* cleanup.clear(envA);

        expect(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(threadA)],
        ).toBeUndefined();
        expect(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(threadAB)],
        ).toBeDefined();

        expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadA)]).toBeUndefined();
        expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadAB)]).toBeDefined();

        const remainingTabs = Object.values(useWorkspaceTabsStore.getState().tabs);
        expect(remainingTabs.some((tab) => tab.environmentId === envA)).toBe(false);
        expect(remainingTabs.some((tab) => tab.environmentId === envAB)).toBe(true);

        const nextUi = useUiStateStore.getState();
        expect(nextUi.threadLastVisitedAtById[scopedThreadKey(threadA)]).toBeUndefined();
        expect(nextUi.threadLastVisitedAtById[scopedThreadKey(threadAB)]).toBe(
          "2026-06-01T10:00:00.000Z",
        );
        expect(nextUi.projectExpandedById[scopedProjectKey(projectA)]).toBeUndefined();
        expect(nextUi.projectExpandedById[scopedProjectKey(projectAB)]).toBe(false);
        expect(nextUi.threadMinimapBookmarksById[scopedThreadKey(threadA)]).toBeUndefined();
        expect(nextUi.threadMinimapBookmarksById[scopedThreadKey(threadAB)]).toEqual(["item-ab"]);

        const nextHistory = useBrowserHistoryStore.getState();
        expect(nextHistory.byProjectKey[scopedProjectKey(projectA)]).toBeUndefined();
        expect(nextHistory.byProjectKey[scopedProjectKey(projectAB)]).toBeDefined();

        expect(storageStub.getItem(ENVIRONMENT_THEMES_STORAGE_KEY)).toBeNull();
        expect(storageStub.getItem(prDetailKeyA)).toBeNull();
        expect(storageStub.getItem(prDetailKeyAB)).not.toBeNull();
        expect(
          restorePullRequestList(storageStub, [{ environmentId: envA, input: prListInput }]),
        ).toBeNull();
        expect(
          restorePullRequestList(storageStub, [{ environmentId: envAB, input: prListInput }]),
        ).not.toBeNull();

        expect(useComposerDraftStore.getState().getComposerDraft(threadA)).toBeNull();
        expect(useComposerDraftStore.getState().getComposerDraft(threadAB)?.prompt).toBe(
          "draft AB",
        );

        expect(
          useClosedViewStore.getState().entries.map((entry) => entry.threadRef.environmentId),
        ).toEqual([envAB]);
      }).pipe(Effect.provide(layer)),
  );

  it("prunes rightPanelStore persisted thread state to LRU limit of 100 threads", () => {
    const env = EnvironmentId.make("env-lru");
    const store = useRightPanelStore.getState();
    for (let index = 0; index < RIGHT_PANEL_MAX_PERSISTED_THREADS + 12; index += 1) {
      store.openFile(scopeThreadRef(env, ThreadId.make(`thread-${index}`)), `src/file-${index}.ts`);
    }
    // Re-touch thread-0 so it moves to MRU tail and survives eviction.
    store.openFile(scopeThreadRef(env, ThreadId.make("thread-0")), "src/file-0-again.ts");

    const partialize = useRightPanelStore.persist.getOptions().partialize!;
    const persisted = partialize(useRightPanelStore.getState()) as {
      byThreadKey: Record<string, unknown>;
    };
    const keys = Object.keys(persisted.byThreadKey);
    expect(keys.length).toBe(RIGHT_PANEL_MAX_PERSISTED_THREADS);
    expect(keys).toContain(scopedThreadKey(scopeThreadRef(env, ThreadId.make("thread-0"))));
    expect(keys).not.toContain(scopedThreadKey(scopeThreadRef(env, ThreadId.make("thread-1"))));
  });

  it("prunes terminalUiStateStore persisted thread state to LRU limit of 200 threads", () => {
    const env = EnvironmentId.make("env-term-lru");
    const store = useTerminalUiStateStore.getState();
    for (let index = 0; index < TERMINAL_UI_STATE_MAX_THREADS + 15; index += 1) {
      store.newTerminal(scopeThreadRef(env, ThreadId.make(`term-thread-${index}`)), `t-${index}`);
    }
    store.setTerminalHeight(scopeThreadRef(env, ThreadId.make("term-thread-0")), 420);

    const partialize = useTerminalUiStateStore.persist.getOptions().partialize!;
    const persisted = partialize(useTerminalUiStateStore.getState()) as {
      terminalUiStateByThreadKey: Record<string, unknown>;
    };
    const keys = Object.keys(persisted.terminalUiStateByThreadKey);
    expect(keys.length).toBe(TERMINAL_UI_STATE_MAX_THREADS);
    expect(keys).toContain(scopedThreadKey(scopeThreadRef(env, ThreadId.make("term-thread-0"))));
    expect(keys).not.toContain(
      scopedThreadKey(scopeThreadRef(env, ThreadId.make("term-thread-1"))),
    );
  });

  it("prunes uiStateStore persisted thread dictionaries to 200 entries", () => {
    const visited: Record<string, string> = {};
    const bookmarks: Record<string, string[]> = {};
    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");
    for (let index = 0; index < UI_STATE_MAX_THREAD_ENTRIES + 10; index += 1) {
      const key = `env-ui:thread-${index}`;
      const stamp = new Date(baseMs + index * 1000).toISOString();
      visited[key] = stamp;
      bookmarks[key] = [`msg-${index}`];
    }
    const state: UiState = {
      projectExpandedById: {},
      projectOrder: [],
      hostOrder: [],
      workspaceOrderByProjectKey: {},
      sidebarProjectScopeKeys: [],
      threadLastVisitedAtById: visited,
      threadChangedFilesExpandedById: {},
      threadMinimapBookmarksById: bookmarks,
      defaultAdvertisedEndpointKey: null,
      pullRequestMergeMethod: "merge",
    };

    persistState(state);
    const saved = JSON.parse(storageStub.getItem(PERSISTED_STATE_KEY) ?? "{}") as {
      threadLastVisitedAtById: Record<string, string>;
      threadMinimapBookmarksById: Record<string, string[]>;
    };
    expect(Object.keys(saved.threadLastVisitedAtById)).toHaveLength(UI_STATE_MAX_THREAD_ENTRIES);
    expect(saved.threadLastVisitedAtById["env-ui:thread-0"]).toBeUndefined();
    expect(
      saved.threadLastVisitedAtById[`env-ui:thread-${UI_STATE_MAX_THREAD_ENTRIES + 9}`],
    ).toBeDefined();
    expect(Object.keys(saved.threadMinimapBookmarksById)).toHaveLength(UI_STATE_MAX_THREAD_ENTRIES);
  });
});
