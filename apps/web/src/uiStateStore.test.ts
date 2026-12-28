import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearUiStateEnvironment,
  legacyProjectCwdPreferenceKey,
  markThreadUnread,
  markThreadVisited,
  parsePersistedState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  reorderHosts,
  reorderProjects,
  reorderWorkspaces,
  resetHostOrder,
  resetWorkspaceOrder,
  resolveProjectExpanded,
  setProjectExpanded,
  toggleThreadMinimapBookmark,
  type UiState,
  useUiStateStore,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    hostOrder: [],
    workspaceOrderByProjectKey: {},
    sidebarProjectScopeKeys: [],
    threadLastVisitedAtById: {},
    threadChangedFilesExpandedById: {},
    threadMinimapBookmarksById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores server timestamps without moving visit state backwards", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();
    const visited = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(visited.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
    expect(markThreadVisited(visited, threadId, "2026-02-25T12:30:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, threadId, "not-a-date")).toBe(visited);
  });

  it("marks a completed thread unread using the server completion timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:35:00.000Z",
      },
    });

    const next = markThreadUnread(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:29:59.999Z");
    expect(markThreadUnread(next, threadId, null)).toBe(next);
  });

  it("resolves project expansion from logical, physical, and legacy preference keys", () => {
    const physicalKey = "environment:/repo/project";
    const legacyKey = legacyProjectCwdPreferenceKey("/repo/project");

    expect(resolveProjectExpanded({ logical: false, [physicalKey]: true }, ["logical"])).toBe(
      false,
    );
    expect(resolveProjectExpanded({ [physicalKey]: false }, ["new-logical", physicalKey])).toBe(
      false,
    );
    expect(resolveProjectExpanded({ [legacyKey]: false }, ["new-logical", legacyKey])).toBe(false);
    expect(resolveProjectExpanded({}, ["new-logical"])).toBe(true);
  });

  it("sets expansion for every stable key belonging to a logical project", () => {
    const initialState = makeUiState();
    const keys = ["logical", "environment-a:/repo", "environment-b:/repo"];

    const next = setProjectExpanded(initialState, keys, false);

    expect(next.projectExpandedById).toEqual({
      logical: false,
      "environment-a:/repo": false,
      "environment-b:/repo": false,
    });
    expect(setProjectExpanded(next, keys, false)).toBe(next);
  });

  it("moves grouped project members together", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const currentOrder = [keyALocal, keyARemote, keyB, keyC];

    const next = reorderProjects(makeUiState(), currentOrder, [keyALocal, keyARemote], [keyC]);

    expect(next.projectOrder).toEqual([keyB, keyC, keyALocal, keyARemote]);
  });

  it("toggles timeline minimap bookmarks per thread and cleans up empty thread entries", () => {
    const initial = makeUiState();
    expect(toggleThreadMinimapBookmark(initial, "", "msg-1")).toBe(initial);
    expect(toggleThreadMinimapBookmark(initial, "env:thread-1", "")).toBe(initial);

    const addedFirst = toggleThreadMinimapBookmark(initial, "env:thread-1", "msg-1");
    expect(addedFirst.threadMinimapBookmarksById).toEqual({
      "env:thread-1": ["msg-1"],
    });

    const addedSecond = toggleThreadMinimapBookmark(addedFirst, "env:thread-1", "msg-3");
    expect(addedSecond.threadMinimapBookmarksById).toEqual({
      "env:thread-1": ["msg-1", "msg-3"],
    });

    const removedFirst = toggleThreadMinimapBookmark(addedSecond, "env:thread-1", "msg-1");
    expect(removedFirst.threadMinimapBookmarksById).toEqual({
      "env:thread-1": ["msg-3"],
    });

    const removedLast = toggleThreadMinimapBookmark(removedFirst, "env:thread-1", "msg-3");
    expect(removedLast.threadMinimapBookmarksById).toEqual({});
  });
});

describe("parsePersistedState", () => {
  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      threadChangedFilesExpansionVersion: 2,
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
          "turn-2": true,
        },
      },
      threadMinimapBookmarksById: {
        "environment:thread-1": ["msg-1", "", "msg-2", "msg-1"],
        "environment:empty": [],
        "": ["msg-3"],
      },
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      hostOrder: [],
      workspaceOrderByProjectKey: {},
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      pullRequestMergeMethod: "merge",
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
          "turn-2": true,
        },
      },
      threadMinimapBookmarksById: {
        "environment:thread-1": ["msg-1", "msg-2"],
      },
    });
  });

  it("keeps a persisted fast-forward merge method", () => {
    expect(
      parsePersistedState({ pullRequestMergeMethod: "fast-forward" }).pullRequestMergeMethod,
    ).toBe("fast-forward");
  });

  it.each([undefined, 1])("ignores changed-file expansion version %s", (version) => {
    const parsed = parsePersistedState({
      ...(version === undefined ? {} : { threadChangedFilesExpansionVersion: version }),
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
        },
      },
    });

    expect(parsed.threadChangedFilesExpandedById).toEqual({});
  });

  it("migrates legacy CWD project preferences into local alias keys", () => {
    const parsed = parsePersistedState({
      collapsedProjectCwds: ["/repo/b"],
      expandedProjectCwds: ["/repo/a"],
      projectOrderCwds: ["/repo/b", "/repo/a"],
    });
    const projectAKey = legacyProjectCwdPreferenceKey("/repo/a");
    const projectBKey = legacyProjectCwdPreferenceKey("/repo/b");

    expect(parsed.projectOrder).toEqual([projectBKey, projectAKey]);
    expect(resolveProjectExpanded(parsed.projectExpandedById, [projectAKey])).toBe(true);
    expect(resolveProjectExpanded(parsed.projectExpandedById, [projectBKey])).toBe(false);
    expect(resolveProjectExpanded(parsed.projectExpandedById, ["unknown"])).toBe(true);
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
          "turn-2": true,
        },
      },
      threadMinimapBookmarksById: {
        "environment:thread-1": ["msg-1", "msg-4"],
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      hostOrder: [],
      workspaceOrderByProjectKey: {},
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarProjectScopeKey: null,
      threadChangedFilesExpansionVersion: 2,
      threadChangedFilesExpandedById: {
        "environment:thread-1": {
          "turn-1": false,
          "turn-2": true,
        },
      },
      threadMinimapBookmarksById: {
        "environment:thread-1": ["msg-1", "msg-4"],
      },
      pullRequestMergeMethod: "merge",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });

  it("restores the sidebar project scope across reloads", () => {
    const keys = ["github.com/Fish-under-sea/Prismux", "github.com/pingdotgg/uploadthing"];
    persistState(makeUiState({ sidebarProjectScopeKeys: keys }));

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;

    expect(parsePersistedState(persisted).sidebarProjectScopeKeys).toEqual(keys);
  });

  it("keeps a single-project scope readable by older clients", () => {
    persistState(makeUiState({ sidebarProjectScopeKeys: ["github.com/Fish-under-sea/Prismux"] }));

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;

    expect(persisted.sidebarProjectScopeKey).toBe("github.com/Fish-under-sea/Prismux");
  });

  it("keeps legacy projects omitted from the expanded list collapsed across a save and reload", () => {
    const projectAKey = legacyProjectCwdPreferenceKey("/repo/a");
    const projectBKey = legacyProjectCwdPreferenceKey("/repo/b");
    const migrated = parsePersistedState({ expandedProjectCwds: ["/repo/a"] });
    expect(resolveProjectExpanded(migrated.projectExpandedById, [projectBKey])).toBe(false);

    persistState({ ...migrated, pullRequestMergeMethod: "squash" });
    const reloaded = parsePersistedState(
      JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}") as PersistedUiState,
    );

    expect(resolveProjectExpanded(reloaded.projectExpandedById, [projectAKey])).toBe(true);
    expect(resolveProjectExpanded(reloaded.projectExpandedById, [projectBKey])).toBe(false);
  });

  it("restores a single-project scope saved before multi-project filtering", () => {
    expect(
      parsePersistedState({ sidebarProjectScopeKey: "github.com/Fish-under-sea/Prismux" })
        .sidebarProjectScopeKeys,
    ).toEqual(["github.com/Fish-under-sea/Prismux"]);
  });

  it("supports explicit before/after placement in reorderProjects and persists hostOrder via reorderHosts/resetHostOrder", () => {
    const afterDown = reorderProjects(
      makeUiState(),
      ["proj-a", "proj-b", "proj-c"],
      ["proj-a"],
      ["proj-b"],
      "after",
    );
    expect(afterDown.projectOrder).toEqual(["proj-b", "proj-a", "proj-c"]);

    const beforeUp = reorderProjects(
      makeUiState(),
      ["proj-a", "proj-b", "proj-c"],
      ["proj-c"],
      ["proj-a"],
      "before",
    );
    expect(beforeUp.projectOrder).toEqual(["proj-c", "proj-a", "proj-b"]);

    const hostMovedUp = reorderHosts(
      makeUiState(),
      ["env-local", "env-wsl", "env-ssh"],
      "env-ssh",
      "env-local",
      "before",
    );
    expect(hostMovedUp.hostOrder).toEqual(["env-ssh", "env-local", "env-wsl"]);

    const hostMovedDown = reorderHosts(
      hostMovedUp,
      hostMovedUp.hostOrder,
      "env-ssh",
      "env-wsl",
      "after",
    );
    expect(hostMovedDown.hostOrder).toEqual(["env-local", "env-wsl", "env-ssh"]);

    persistState(hostMovedDown);
    const reloaded = parsePersistedState(
      JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}") as PersistedUiState,
    );
    expect(reloaded.hostOrder).toEqual(["env-local", "env-wsl", "env-ssh"]);

    const reset = resetHostOrder(hostMovedDown);
    expect(reset.hostOrder).toEqual([]);
  });

  it("reorders, preserves hidden slots, prunes deleted keys, persists, and resets per-project workspaceOrderByProjectKey", () => {
    const projectA = "repo:github.com/fish/prismux";
    const projectB = "repo:github.com/fish/other";

    // First drag snapshots the full visible branch list and applies before/after placement.
    const movedUp = reorderWorkspaces(
      makeUiState(),
      projectA,
      ["ws-main", "ws-ui", "ws-qa", "ws-db", "ws-api", "ws-io"],
      "ws-io",
      "ws-qa",
      "before",
    );
    expect(movedUp.workspaceOrderByProjectKey[projectA]).toEqual([
      "ws-main",
      "ws-ui",
      "ws-io",
      "ws-qa",
      "ws-db",
      "ws-api",
    ]);

    // Subsequent drag when a branch (`ws-qa`) is temporarily hidden by filters preserves its relative slot.
    const movedWithHidden = reorderWorkspaces(
      movedUp,
      projectA,
      ["ws-main", "ws-ui", "ws-io", "ws-db", "ws-api"],
      "ws-api",
      "ws-ui",
      "after",
    );
    expect(movedWithHidden.workspaceOrderByProjectKey[projectA]).toEqual([
      "ws-main",
      "ws-ui",
      "ws-api",
      "ws-io",
      "ws-qa",
      "ws-db",
    ]);

    // Supplying knownWorkspaceKeys prunes genuinely deleted branches while retaining currently hidden known branches.
    const prunedOnNextDrag = reorderWorkspaces(
      movedWithHidden,
      projectA,
      ["ws-main", "ws-ui", "ws-api", "ws-io", "ws-new"],
      "ws-new",
      "ws-main",
      "after",
      ["ws-main", "ws-ui", "ws-api", "ws-io", "ws-qa", "ws-new"],
    );
    expect(prunedOnNextDrag.workspaceOrderByProjectKey[projectA]).toEqual([
      "ws-main",
      "ws-new",
      "ws-ui",
      "ws-api",
      "ws-io",
      "ws-qa",
    ]);

    // Reordering another project stays isolated and self-drop is a safe no-op.
    const withProjectB = reorderWorkspaces(
      prunedOnNextDrag,
      projectB,
      ["b-main", "b-feat"],
      "b-feat",
      "b-main",
      "before",
    );
    expect(withProjectB.workspaceOrderByProjectKey[projectB]).toEqual(["b-feat", "b-main"]);
    expect(
      reorderWorkspaces(withProjectB, projectB, ["b-feat", "b-main"], "b-feat", "b-feat", "before"),
    ).toBe(withProjectB);

    // Persists and sanitizes invalid entries across reloads.
    persistState(withProjectB);
    const reloaded = parsePersistedState({
      ...(JSON.parse(localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}") as PersistedUiState),
      workspaceOrderByProjectKey: {
        ...withProjectB.workspaceOrderByProjectKey,
        "": ["ignored"],
        emptyProj: [],
        dupProj: ["ws-1", "", "ws-1", "ws-2"],
      },
    });
    expect(reloaded.workspaceOrderByProjectKey[projectA]).toEqual([
      "ws-main",
      "ws-new",
      "ws-ui",
      "ws-api",
      "ws-io",
      "ws-qa",
    ]);
    expect(reloaded.workspaceOrderByProjectKey[projectB]).toEqual(["b-feat", "b-main"]);
    expect(reloaded.workspaceOrderByProjectKey[""]).toBeUndefined();
    expect(reloaded.workspaceOrderByProjectKey.emptyProj).toBeUndefined();
    expect(reloaded.workspaceOrderByProjectKey.dupProj).toEqual(["ws-1", "ws-2"]);

    // Resetting projectA restores default auto-sorting ONLY for projectA, keeping projectB intact.
    const resetA = resetWorkspaceOrder(withProjectB, projectA);
    expect(resetA.workspaceOrderByProjectKey[projectA]).toBeUndefined();
    expect(resetA.workspaceOrderByProjectKey[projectB]).toEqual(["b-feat", "b-main"]);
    expect(resetWorkspaceOrder(resetA, projectA)).toBe(resetA);
  });

  it("clears environment-owned workspaceOrderByProjectKey entries when an environment is removed", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    useUiStateStore.setState({
      ...makeUiState(),
      workspaceOrderByProjectKey: {
        "env-a:proj-1": ["env-a:ws-1", "env-a:ws-2"],
        "env-b:proj-1": ["env-b:ws-1", "env-b:ws-2"],
        "repo:shared": ["env-a:ws-3", "env-b:ws-3"],
      },
    });

    clearUiStateEnvironment(envA);

    expect(useUiStateStore.getState().workspaceOrderByProjectKey).toEqual({
      "env-b:proj-1": ["env-b:ws-1", "env-b:ws-2"],
      "repo:shared": ["env-b:ws-3"],
    });
    expect(useUiStateStore.getState().workspaceOrderByProjectKey["env-a:proj-1"]).toBeUndefined();
    clearUiStateEnvironment(envB);
    expect(useUiStateStore.getState().workspaceOrderByProjectKey).toEqual({});
  });
});
