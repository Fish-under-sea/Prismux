import { scopeProjectRef, scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@prismux/core-contracts";
import { createModelSelection } from "@prismux/core-shared/model";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  consumeStartupPreservedToolTabId,
  hasPersistedHistoricalTabs,
  isEphemeralDraftAwaitingConversation,
  isIsolatedEphemeralDraftSession,
  markStartupPreservedToolTabId,
  resolveStartupWorkspaceRestorePlan,
  shouldPersistStickyModelForTarget,
} from "./startupTabRestore.logic";
import {
  DEFAULT_PRIMARY_PANE_ID,
  getLiveComposerDraftStateLookup,
  useWorkspaceTabsStore,
  type WorkspaceTab,
  type WorkspaceTabsStateData,
} from "./workspaceTabsStore";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_A = ProjectId.make("proj-a");
const THREAD_WSL = ThreadId.make("thread-wsl");
const THREAD_SWARM = ThreadId.make("thread-swarm");
const THREAD_DELETED = ThreadId.make("thread-deleted");
const THREAD_REMOTE = ThreadId.make("thread-remote");

function resetStores() {
  markStartupPreservedToolTabId(null);
  useWorkspaceTabsStore.getState().resetWorkspace();
  const draftState = useComposerDraftStore.getState();
  for (const key of Object.keys(draftState.draftThreadsByThreadKey)) {
    draftState.clearDraftThread(DraftId.make(key));
  }
  useComposerDraftStore.setState({
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
}

function makeTabsState(
  tabs: ReadonlyArray<WorkspaceTab>,
  activeTabId: string | null = tabs[0]?.id ?? null,
): WorkspaceTabsStateData {
  return {
    layout: { type: "leaf", paneId: DEFAULT_PRIMARY_PANE_ID },
    panes: {
      [DEFAULT_PRIMARY_PANE_ID]: {
        id: DEFAULT_PRIMARY_PANE_ID,
        tabIds: tabs.map((tab) => tab.id),
        activeTabId,
      },
    },
    tabs: Object.fromEntries(tabs.map((tab) => [tab.id, tab])),
    tabGroups: {},
    focusedPaneId: DEFAULT_PRIMARY_PANE_ID,
    primaryPaneId: DEFAULT_PRIMARY_PANE_ID,
    terminalCounter: 0,
  };
}

describe("startupTabRestore.logic", () => {
  beforeEach(() => {
    resetStores();
  });

  it("restores the pre-close active historical thread tab immediately once live", () => {
    const tabWsl: WorkspaceTab = {
      id: "tab-wsl",
      kind: "thread",
      title: "查看本机 WSL、PowerShell 环境",
      environmentId: ENV_LOCAL,
      threadId: THREAD_WSL,
      providerId: "dsh",
      instanceId: ProviderInstanceId.make("acp-deepseek-harness"),
      model: "deepseek-v4.1",
      createdAt: 100,
      lastActiveAt: 300,
    };
    const tabSwarm: WorkspaceTab = {
      id: "tab-swarm",
      kind: "thread",
      title: "测试 Swarm 编排",
      environmentId: ENV_LOCAL,
      threadId: THREAD_SWARM,
      createdAt: 100,
      lastActiveAt: 200,
    };
    const tabsState = makeTabsState([tabSwarm, tabWsl], tabWsl.id);

    // Before the environment bootstraps or reports the shell, waits instead of dropping onto blank welcome screen.
    const waitingPlan = resolveStartupWorkspaceRestorePlan({
      tabsState,
      draftLookup: getLiveComposerDraftStateLookup(),
      liveThreadKeys: new Set(),
      liveEnvironmentIds: new Set(),
      allBootstrapped: false,
    });
    expect(waitingPlan.kind).toBe("wait");

    // Once the live thread exists, immediately restores directly to tabWsl.
    const readyPlan = resolveStartupWorkspaceRestorePlan({
      tabsState,
      draftLookup: getLiveComposerDraftStateLookup(),
      liveThreadKeys: new Set([`${ENV_LOCAL}:${THREAD_WSL}`, `${ENV_LOCAL}:${THREAD_SWARM}`]),
      liveEnvironmentIds: new Set([ENV_LOCAL]),
      allBootstrapped: false,
    });
    expect(readyPlan).toMatchObject({
      kind: "restore-thread",
      threadRef: { environmentId: ENV_LOCAL, threadId: THREAD_WSL },
      targetTabId: tabWsl.id,
      deadThreadTabIds: [],
      staleDraftTabIds: [],
    });
  });

  it("prunes dead thread tabs on live environments while keeping offline remote tabs intact", () => {
    const deadTab: WorkspaceTab = {
      id: "tab-dead",
      kind: "thread",
      title: "已删除会话",
      environmentId: ENV_LOCAL,
      threadId: THREAD_DELETED,
      createdAt: 100,
      lastActiveAt: 500,
    };
    const remoteTab: WorkspaceTab = {
      id: "tab-remote",
      kind: "thread",
      title: "远端 Linux 会话",
      environmentId: ENV_REMOTE,
      threadId: THREAD_REMOTE,
      createdAt: 100,
      lastActiveAt: 400,
    };
    const tabsState = makeTabsState([deadTab, remoteTab], deadTab.id);

    const plan = resolveStartupWorkspaceRestorePlan({
      tabsState,
      draftLookup: getLiveComposerDraftStateLookup(),
      liveThreadKeys: new Set([`${ENV_LOCAL}:${THREAD_WSL}`]),
      liveEnvironmentIds: new Set([ENV_LOCAL]),
      allBootstrapped: true,
    });
    expect(plan).toMatchObject({
      kind: "restore-thread",
      threadRef: { environmentId: ENV_REMOTE, threadId: THREAD_REMOTE },
      targetTabId: remoteTab.id,
      deadThreadTabIds: [deadTab.id],
    });
  });

  it("restores an active tool tab alongside its host thread without stealing focus", () => {
    const threadTab: WorkspaceTab = {
      id: "tab-thread",
      kind: "thread",
      title: "主会话",
      environmentId: ENV_LOCAL,
      threadId: THREAD_WSL,
      createdAt: 100,
      lastActiveAt: 200,
    };
    const terminalTab: WorkspaceTab = {
      id: "tab-term",
      kind: "terminal",
      title: "Terminal 1",
      shell: "PowerShell",
      hostThreadRef: scopeThreadRef(ENV_LOCAL, THREAD_WSL),
      createdAt: 150,
      lastActiveAt: 500,
    };
    const tabsState = makeTabsState([threadTab, terminalTab], terminalTab.id);

    const plan = resolveStartupWorkspaceRestorePlan({
      tabsState,
      draftLookup: getLiveComposerDraftStateLookup(),
      liveThreadKeys: new Set([`${ENV_LOCAL}:${THREAD_WSL}`]),
      liveEnvironmentIds: new Set([ENV_LOCAL]),
      allBootstrapped: true,
    });
    expect(plan).toMatchObject({
      kind: "restore-thread",
      threadRef: { environmentId: ENV_LOCAL, threadId: THREAD_WSL },
      targetTabId: terminalTab.id,
      preserveToolTabId: terminalTab.id,
    });

    markStartupPreservedToolTabId(terminalTab.id);
    expect(consumeStartupPreservedToolTabId(terminalTab.id)).toBe(true);
    // One-shot consumption: subsequent syncs behave normally.
    expect(consumeStartupPreservedToolTabId(terminalTab.id)).toBe(false);
  });

  it("falls back to fresh-landing when no historical tabs exist or only stale empty drafts remain", () => {
    const emptyState = makeTabsState([], null);
    expect(hasPersistedHistoricalTabs(emptyState, getLiveComposerDraftStateLookup())).toBe(false);
    expect(
      resolveStartupWorkspaceRestorePlan({
        tabsState: emptyState,
        draftLookup: getLiveComposerDraftStateLookup(),
        liveThreadKeys: new Set([`${ENV_LOCAL}:${THREAD_WSL}`]),
        liveEnvironmentIds: new Set([ENV_LOCAL]),
        allBootstrapped: true,
      }),
    ).toEqual({
      kind: "fresh-landing",
      deadThreadTabIds: [],
      staleDraftTabIds: [],
    });

    // Stale unbacked draft tab (no surviving session) is pruned -> fresh-landing.
    const staleDraftTab: WorkspaceTab = {
      id: "tab-stale-draft",
      kind: "draft",
      title: "新会话",
      draftId: DraftId.make("draft-missing"),
      createdAt: 100,
      lastActiveAt: 100,
    };
    const stalePlan = resolveStartupWorkspaceRestorePlan({
      tabsState: makeTabsState([staleDraftTab], staleDraftTab.id),
      draftLookup: getLiveComposerDraftStateLookup(),
      liveThreadKeys: new Set(),
      liveEnvironmentIds: new Set([ENV_LOCAL]),
      allBootstrapped: true,
    });
    expect(stalePlan).toEqual({
      kind: "fresh-landing",
      deadThreadTabIds: [],
      staleDraftTabIds: [staleDraftTab.id],
    });
  });

  it("keeps unsent ephemeral drafts out of the top tab bar and strictly isolates model/options from global sticky state", () => {
    const draftStore = useComposerDraftStore.getState();
    const projectRef = scopeProjectRef(ENV_LOCAL, PROJECT_A);
    const ephemeralDraftId = DraftId.make("draft-fresh-startup");
    const regularDraftId = DraftId.make("draft-regular");

    draftStore.setLogicalProjectDraftThreadId("logical:fresh", projectRef, ephemeralDraftId, {
      threadId: ThreadId.make("thread-ephemeral"),
      ephemeral: true,
      preservePreviousDraft: true,
    });
    draftStore.setLogicalProjectDraftThreadId("logical:regular", projectRef, regularDraftId, {
      threadId: ThreadId.make("thread-regular"),
      ephemeral: false,
      preservePreviousDraft: true,
    });

    // Even if user types text on the fresh startup screen without sending/creating a conversation,
    // it stays awaiting conversation (no top tab created) and isolated from sticky model state.
    draftStore.setPrompt(ephemeralDraftId, "草稿内容但还没发送");
    const ephemeralSession = useComposerDraftStore.getState().getDraftSession(ephemeralDraftId);
    expect(isEphemeralDraftAwaitingConversation({ draftSession: ephemeralSession })).toBe(true);
    expect(isIsolatedEphemeralDraftSession(ephemeralSession)).toBe(true);
    expect(
      shouldPersistStickyModelForTarget(ephemeralDraftId, useComposerDraftStore.getState()),
    ).toBe(false);

    // Regular non-ephemeral drafts & server threads continue persisting sticky normally.
    expect(
      shouldPersistStickyModelForTarget(regularDraftId, useComposerDraftStore.getState()),
    ).toBe(true);
    expect(
      shouldPersistStickyModelForTarget(
        scopeThreadRef(ENV_LOCAL, THREAD_WSL),
        useComposerDraftStore.getState(),
      ),
    ).toBe(true);

    // Selecting model & options on the ephemeral draft writes ONLY to ephemeralDraftId,
    // leaving global sticky state untouched when switching to another conversation.
    const neonInstance = ProviderInstanceId.make("antigravity");
    const dshInstance = ProviderInstanceId.make("acp-deepseek-harness");
    useComposerDraftStore
      .getState()
      .setStickyModelSelection(createModelSelection(dshInstance, "deepseek-v4.1"));

    useComposerDraftStore
      .getState()
      .setProviderModelOptions(
        ephemeralDraftId,
        ProviderDriverKind.make("antigravity"),
        [{ id: "effort", value: "high" }],
        {
          instanceId: neonInstance,
          model: "4-neon",
          persistSticky: shouldPersistStickyModelForTarget(
            ephemeralDraftId,
            useComposerDraftStore.getState(),
          ),
        },
      );

    const afterState = useComposerDraftStore.getState();
    expect(afterState.stickyActiveProvider).toBe(dshInstance);
    expect(afterState.stickyModelSelectionByProvider[dshInstance]?.model).toBe("deepseek-v4.1");
    expect(afterState.stickyModelSelectionByProvider[neonInstance]).toBeUndefined();
    expect(afterState.stickyOptionsByModelByProvider[neonInstance]).toBeUndefined();
    expect(
      afterState.getComposerDraft(ephemeralDraftId)?.modelSelectionByProvider[neonInstance]?.model,
    ).toBe("4-neon");

    // Once promoted to a real conversation, it is no longer awaiting conversation.
    expect(
      isEphemeralDraftAwaitingConversation({
        draftSession: ephemeralSession,
        promotedRedirect: scopeThreadRef(ENV_LOCAL, THREAD_WSL),
      }),
    ).toBe(false);
  });
});
