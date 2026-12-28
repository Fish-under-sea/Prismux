import { scopedThreadKey, scopeThreadRef } from "@prismux/client-runtime/environment";
import {
  type DeviceServiceState,
  type EnvironmentId,
  type PreviewSessionSnapshot,
  ThreadId,
} from "@prismux/core-contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import {
  __testing as previewStateTesting,
  applyPreviewServerEvent,
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  cancelPreviewSessionClose,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
} from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { useWorkspaceTabsStore } from "../workspace/workspaceTabsStore";
import {
  applyDeviceSnapshot,
  floatDeviceSurface,
  followPreviewSessions,
  resetDeviceSessionBaselinesForTests,
  revealServerTabs,
  startAgentOpenedPreviews,
} from "./agentOpenedPreviews";

vi.mock("../../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => true,
}));

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const threadKey = scopedThreadKey(ref);

const device = {
  hostId: "local",
  id: "pixel",
  platform: "android",
  name: "Pixel 8",
  version: "15",
  booted: true,
  physical: false,
} as const;

const session = {
  threadId: ref.threadId,
  hostId: "local",
  deviceId: "pixel",
  platform: "android",
  openedAt: "2026-01-01T00:00:00.000Z",
} as const;

const deviceState = (
  input: Partial<Pick<DeviceServiceState, "sessions" | "devices" | "bootingDevices">>,
): DeviceServiceState => ({
  hosts: [],
  hostStatus: "ready",
  hostStatuses: {},
  devices: [device],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 0,
  ...input,
});

const autoShow = { sheetLayout: false, autoShowFloatingPreview: true };
const autoShowOff = { ...autoShow, autoShowFloatingPreview: false };
const booting = { ...device, booted: false, threadId: ref.threadId };

function setup() {
  resetPreviewStateForTests();
  resetDeviceSessionBaselinesForTests();
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useRightPanelStore.setState({
    byThreadKey: {},
    splitDockOpen: false,
    splitGlobalWallpaperOpen: false,
  });
}

const miniPlayerSource = () => usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source;
const panel = () => useRightPanelStore.getState().byThreadKey[threadKey];

describe("applyDeviceSnapshot", () => {
  it.each([false, true])("首次同步后，新手机会话在侧栏或抽屉展示（窄屏 %s）", (sheetLayout) => {
    setup();
    const options = { ...autoShow, sheetLayout };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), options);
    expect(panel()).toBeUndefined();
    expect(miniPlayerSource()).toBeUndefined();

    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [] }), options);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), options);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "device:local:pixel" });
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("opens a session once its device summary arrives", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session], devices: [] }),
      autoShow,
    );
    expect(panel()).toBeUndefined();
    expect(miniPlayerSource()).toBeUndefined();

    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    expect(panel()?.surfaces).toMatchObject([{ kind: "device", target: { name: "Pixel 8" } }]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("关闭自动展示后，启动中和已连接的设备都不主动展示，也不在重新启用时补弹", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShowOff);
    applyDeviceSnapshot(ref.environmentId, deviceState({ bootingDevices: [booting] }), autoShowOff);
    expect(panel()).toBeUndefined();
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShowOff);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    expect(panel()).toBeUndefined();
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("显式隐藏的手机启动和就绪时都不打开侧栏，之后的普通打开仍服从设置", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    const hidden = { ...session, reveal: false };
    const starting = { ...booting, id: "Pixel_API_35", reveal: false };
    applyDeviceSnapshot(ref.environmentId, deviceState({ bootingDevices: [starting] }), autoShow);
    expect(panel()).toBeUndefined();
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [hidden] }), autoShow);
    expect(panel()).toBeUndefined();
    expect(useRightPanelStore.getState().splitDockOpen).toBe(false);
    expect(miniPlayerSource()).toBeUndefined();
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    expect(panel()?.activeSurfaceId).toBe("device:local:pixel");
  });

  it.each([false, true])("强制展示跨过启动换号，同一请求尊重中途收起（收起 %s）", (collapse) => {
    setup();
    const request = { reveal: true, revealRequest: { id: "boot-1", force: true } };
    const starting = deviceState({
      bootingDevices: [{ ...booting, id: "Pixel_API_35", ...request }],
    });
    const ready = deviceState({ sessions: [{ ...session, ...request }] });
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShowOff);
    applyDeviceSnapshot(ref.environmentId, starting, autoShowOff);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "device" });
    if (collapse) useRightPanelStore.getState().close(ref);
    applyDeviceSnapshot(ref.environmentId, starting, autoShowOff);
    expect(panel()?.isOpen).toBe(!collapse);
    // 服务端在刷新列表前先移除启动记录，随后才发布带序列号的会话。
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShowOff);
    applyDeviceSnapshot(ref.environmentId, ready, autoShowOff);
    expect(panel()?.isOpen).toBe(!collapse);
    if (!collapse) expect(panel()?.surfaces).toMatchObject([{ id: "device:local:pixel" }]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("已有设备页在收起或关闭后，不因重复快照或普通重连重新展开", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    const live = deviceState({ sessions: [session] });
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    useRightPanelStore.getState().close(ref);
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    expect(panel()?.isOpen).toBe(false);
    expect(panel()?.surfaces).toHaveLength(1);
    useRightPanelStore.getState().closeSurface(ref, "device:local:pixel");
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    applyDeviceSnapshot(ref.environmentId, deviceState({ bootingDevices: [booting] }), autoShow);
    expect(panel()?.isOpen).toBe(false);
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    expect(panel()?.surfaces).toEqual([]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("强制展示绕过关闭的开关和此前的收起操作，同一请求只处理一次", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShowOff);
    useRightPanelStore.setState({
      splitDockOpen: false,
      byThreadKey: {
        [threadKey]: {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [],
          dismissedDeviceSurfaceIds: ["device:local:pixel"],
        },
      },
    });

    const forcedSession = {
      ...session,
      revealRequest: { id: "reveal-1", force: true },
    };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [forcedSession] }), {
      sheetLayout: true,
      autoShowFloatingPreview: false,
    });

    const rightPanel = useRightPanelStore.getState();
    const threadState = rightPanel.byThreadKey[threadKey];
    expect(rightPanel.splitDockOpen).toBe(true);
    expect(threadState?.isOpen).toBe(true);
    expect(threadState?.activeSurfaceId).toBe("device:local:pixel");
    expect(miniPlayerSource()).toBeUndefined();

    rightPanel.close(ref);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [forcedSession] }), autoShowOff);
    expect(panel()?.isOpen).toBe(false);
    const reForcedSession = {
      ...session,
      revealRequest: { id: "reveal-2", force: true },
    };
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [reForcedSession] }),
      autoShowOff,
    );
    expect(useRightPanelStore.getState().splitDockOpen).toBe(true);
  });

  it("closes a floating device when its session ends, even before a baseline", () => {
    setup();
    usePreviewMiniPlayerStore.getState().open(ref, {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    });
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShowOff);
    expect(miniPlayerSource()).toMatchObject({ kind: "device" });

    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [] }), autoShowOff);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("opens a session that ended and reopened between two snapshots", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    expect(panel()).toBeUndefined();
    expect(miniPlayerSource()).toBeUndefined();

    const reopened = { ...session, openedAt: "2026-01-01T00:05:00.000Z" };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [reopened] }), autoShow);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "device:local:pixel" });
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("opens a device for a thread that had no sessions when the baseline was taken", () => {
    setup();
    const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session, { ...session, threadId: otherRef.threadId }] }),
      autoShow,
    );
    expect(miniPlayerSource()).toBeUndefined();
    expect(panel()).toBeUndefined();
    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(otherRef)]).toMatchObject({
      isOpen: true,
      activeSurfaceId: "device:local:pixel",
    });
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)],
    ).toBeUndefined();
  });

  it.each([false, true])("启动时先展示加载页，设备就绪后复用同一页（窄屏 %s）", (sheetLayout) => {
    setup();
    const options = { ...autoShow, sheetLayout };
    applyDeviceSnapshot(ref.environmentId, deviceState({}), options);
    applyDeviceSnapshot(ref.environmentId, deviceState({ bootingDevices: [booting] }), options);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "device" });
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), options);
    expect(panel()?.surfaces).toMatchObject([{ id: "device:local:pixel" }]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("设备启动途中收起加载页，连接完成时不重新展开", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    applyDeviceSnapshot(ref.environmentId, deviceState({ bootingDevices: [booting] }), autoShow);
    useRightPanelStore.getState().close(ref);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    expect(panel()?.isOpen).toBe(false);
    expect(miniPlayerSource()).toBeUndefined();
  });
});

describe("floatDeviceSurface", () => {
  const source = {
    kind: "device",
    hostId: "local",
    deviceId: "pixel",
    platform: "android",
    name: "Pixel 8",
  } as const;

  it("floats a device with a live session, or before device state loads", () => {
    setup();
    floatDeviceSurface(ref, source, deviceState({ sessions: [session] }));
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });

    setup();
    floatDeviceSurface(ref, source, null);
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });
  });

  it("does not float a device whose session ended", () => {
    setup();
    floatDeviceSurface(ref, source, deviceState({ sessions: [] }));
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("普通同步保留手动最小化的手机，强制展示时回到原面板并移除同一小窗", () => {
    setup();
    const live = deviceState({ sessions: [session] });
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    floatDeviceSurface(ref, source, live);
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    expect(miniPlayerSource()).toEqual(source);
    expect(panel()).toBeUndefined();
    const forced = { ...session, revealRequest: { id: "reveal-1", force: true } };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [forced] }), autoShowOff);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "device:local:pixel" });
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("重复打开、后台打开和重复推送都不抢回已最小化的手机", () => {
    setup();
    const live = deviceState({ sessions: [session] });
    applyDeviceSnapshot(ref.environmentId, live, autoShow);
    floatDeviceSurface(ref, source, live);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session], bootingDevices: [{ ...booting, id: "Pixel_API_35" }] }),
      autoShow,
    );
    expect(panel()).toBeUndefined();
    const reopened = { ...session, openedAt: "2026-01-01T00:01:00.000Z" };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [reopened] }), autoShow);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [{ ...reopened, reveal: false }] }),
      autoShow,
    );
    expect(miniPlayerSource()).toEqual(source);
    expect(panel()).toBeUndefined();
    const forced = { ...reopened, revealRequest: { id: "force-1", force: true } };
    const shown = deviceState({ sessions: [forced] });
    applyDeviceSnapshot(ref.environmentId, shown, autoShowOff);
    expect(miniPlayerSource()).toBeUndefined();
    expect(panel()?.isOpen).toBe(true);
    floatDeviceSurface(ref, source, shown);
    useRightPanelStore.getState().close(ref);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [forced], devices: [] }),
      autoShowOff,
    );
    applyDeviceSnapshot(ref.environmentId, shown, autoShowOff);
    expect(miniPlayerSource()).toEqual(source);
    expect(panel()?.isOpen).toBe(false);
  });

  it("强制展示另一台主机上的同名手机时保留原小窗，同一次启动只响应新的请求", () => {
    setup();
    const live = deviceState({ sessions: [session] });
    applyDeviceSnapshot(ref.environmentId, live, autoShowOff);
    floatDeviceSurface(ref, source, live);
    const start = (id: string) =>
      applyDeviceSnapshot(
        ref.environmentId,
        deviceState({
          sessions: [session],
          bootingDevices: [
            { ...booting, hostId: "remote", reveal: true, revealRequest: { id, force: true } },
          ],
        }),
        autoShowOff,
      );
    start("first");
    expect(panel()?.isOpen).toBe(true);
    useRightPanelStore.getState().close(ref);
    start("first");
    expect(panel()?.isOpen).toBe(false);
    start("second");
    expect(panel()?.isOpen).toBe(true);
    expect(miniPlayerSource()).toEqual(source);
  });
});

describe("revealServerTabs", () => {
  const tab = (tabId: string, force?: boolean): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId,
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal: true,
    ...(force === undefined ? {} : { revealRequest: { id: "r1", force } }),
  });
  it("新标签页默认在右侧栏展示，不移动键盘焦点", () => {
    setup();
    const revision = useRightPanelStore.getState().getUserActionRevision(ref);
    revealServerTabs(ref, [tab("tab_plain")], autoShow);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "browser:tab_plain" });
    expect(useRightPanelStore.getState().getUserActionRevision(ref)).toBe(revision);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("关闭自动展示时仅强制请求可展开右侧栏", () => {
    setup();
    revealServerTabs(ref, [tab("tab_plain")], autoShowOff);
    expect(panel()).toBeUndefined();
    expect(miniPlayerSource()).toBeUndefined();
    revealServerTabs(ref, [tab("tab_forced", true)], autoShowOff);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "browser:tab_forced" });
    expect(useRightPanelStore.getState().splitDockOpen).toBe(true);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("focuses a tab already in the panel instead of floating it when forced", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    const browserSurfaceId = useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId;
    useRightPanelStore.getState().open(ref, "diff");

    revealServerTabs(ref, [tab("tab_a", false)], { autoShowFloatingPreview: true });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).not.toBe(
      browserSurfaceId,
    );
    const userActionRevision = useRightPanelStore.getState().getUserActionRevision(ref);
    revealServerTabs(ref, [tab("tab_a", true)], { autoShowFloatingPreview: true });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
      browserSurfaceId,
    );
    expect(miniPlayerSource()).toBeUndefined();
    expect(useRightPanelStore.getState().getUserActionRevision(ref)).toBe(userActionRevision);
  });

  it("普通请求不抢回刚收起的浏览器，强制请求将同一小窗移回侧栏", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    useRightPanelStore.getState().close(ref);
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    revealServerTabs(ref, [tab("tab_a", false)], autoShow);
    expect(panel()?.isOpen).toBe(false);
    expect(miniPlayerSource()).toEqual(browserMiniPlayerSource("tab_a"));
    revealServerTabs(ref, [tab("tab_a", true)], autoShowOff);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "browser:tab_a" });
    expect(useRightPanelStore.getState().splitDockOpen).toBe(true);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("强制展示其他标签页时保留用户手动打开的小窗", () => {
    setup();
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    revealServerTabs(ref, [tab("tab_b", true)], autoShow);
    expect(miniPlayerSource()).toEqual(browserMiniPlayerSource("tab_a"));
    expect(panel()?.activeSurfaceId).toBe("browser:tab_b");
  });

  it("批量同步时保留已有页签和新页签，只展示可见的请求", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_old");
    revealServerTabs(
      ref,
      [tab("tab_a"), tab("tab_b"), { ...tab("tab_hidden"), reveal: false }],
      autoShow,
    );
    expect(panel()?.surfaces.map((surface) => surface.id)).toEqual([
      "browser:tab_old",
      "browser:tab_a",
      "browser:tab_b",
    ]);
    expect(panel()?.activeSurfaceId).toBe("browser:tab_b");
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("分屏中后台线程只更新自己的面板，当前线程的新会话才展开共用侧栏", () => {
    setup();
    const workspace = useWorkspaceTabsStore.getState();
    using _workspace = { [Symbol.dispose]: () => useWorkspaceTabsStore.setState(workspace) };
    workspace.openTab({ kind: "thread", title: "后台", ...ref });
    const focused = scopeThreadRef(ref.environmentId, ThreadId.make("focused"));
    workspace.splitPane(workspace.primaryPaneId, "horizontal", {
      kind: "thread",
      title: "前台",
      ...focused,
    });
    revealServerTabs(ref, [tab("tab_a")], autoShow);
    expect(panel()?.isOpen).toBe(true);
    expect(useRightPanelStore.getState().splitDockOpen).toBe(false);
    applyDeviceSnapshot(ref.environmentId, deviceState({}), autoShow);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), autoShow);
    expect(panel()?.activeSurfaceId).toBe("device:local:pixel");
    expect(useRightPanelStore.getState().splitDockOpen).toBe(false);
    useRightPanelStore.getState().close(ref);
    const forced = { ...session, revealRequest: { id: "force-background", force: true } };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [forced] }), autoShowOff);
    expect(panel()?.isOpen).toBe(true);
    expect(useRightPanelStore.getState().splitDockOpen).toBe(false);
    revealServerTabs(focused, [{ ...tab("tab_b"), threadId: focused.threadId }], autoShow);
    expect(useRightPanelStore.getState().splitDockOpen).toBe(true);
  });
});

describe("followPreviewSessions", () => {
  const snapshot = (tabId: string, reveal = true): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId,
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal,
  });
  const previewState = (sessions: ReadonlyArray<PreviewSessionSnapshot>, listLoaded = true) => ({
    ...previewStateTesting.EMPTY_THREAD_PREVIEW_STATE,
    listLoaded,
    sessions: Object.fromEntries(sessions.map((entry) => [entry.tabId, entry])),
  });
  const browserTabs = () =>
    useRightPanelStore
      .getState()
      .byThreadKey[threadKey]?.surfaces.filter((surface) => surface.kind === "preview")
      .map((surface) => surface.id) ?? [];

  it("adds visible sessions as tabs and drops tabs whose session ended", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_gone");
    followPreviewSessions(ref, previewState([snapshot("tab_a"), snapshot("tab_hidden", false)]));
    expect(browserTabs()).toEqual(["browser:tab_a"]);
  });

  it("waits for the first server list before treating missing sessions as closed", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    followPreviewSessions(ref, previewState([], false));
    expect(browserTabs()).toEqual(["browser:tab_a"]);
    expect(miniPlayerSource()).toMatchObject({ kind: "browser", tabId: "tab_a" });

    followPreviewSessions(ref, previewState([]));
    expect(browserTabs()).toEqual([]);
    expect(miniPlayerSource()).toBeUndefined();
  });
});

describe("startAgentOpenedPreviews", () => {
  const serverEpoch = "server-a";
  const serverTab = (overrides: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId: "tab_a",
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal: true,
    ...overrides,
  });
  const following = () => {
    setup();
    return { [Symbol.dispose]: startAgentOpenedPreviews() };
  };
  const navigated = (revision: number, snapshot: PreviewSessionSnapshot) =>
    applyPreviewServerEvent(ref, {
      type: "navigated",
      threadId: "thread-1",
      tabId: snapshot.tabId,
      createdAt: snapshot.updatedAt,
      snapshot,
      serverEpoch,
      revision,
    });
  const browserTabs = (threadKeyToRead = threadKey) =>
    useRightPanelStore
      .getState()
      .byThreadKey[threadKeyToRead]?.surfaces.filter((surface) => surface.kind === "preview")
      .map((surface) => surface.id) ?? [];

  it("首次列表只恢复页签，后续新开的浏览器在面板中展示", () => {
    using _following = following();
    reconcilePreviewServerSessions(ref, {
      sessions: [serverTab({ tabId: "tab_restored" })],
      serverEpoch,
      revision: 1,
    });
    expect(miniPlayerSource()).toBeUndefined();
    expect(panel()?.isOpen).toBe(false);
    expect(browserTabs()).toEqual(["browser:tab_restored"]);

    const opened = serverTab({ tabId: "tab_agent" });
    applyPreviewServerEvent(ref, {
      type: "opened",
      threadId: "thread-1",
      tabId: opened.tabId,
      createdAt: opened.updatedAt,
      snapshot: opened,
      serverEpoch,
      revision: 2,
    });
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "browser:tab_agent" });
    expect(browserTabs()).toEqual(["browser:tab_restored", "browser:tab_agent"]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("reveals an existing tab only for a new reveal request", () => {
    using _following = following();
    const tab = serverTab({ revealRequest: { id: "r1", force: false } });
    reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });

    navigated(2, { ...tab, updatedAt: "2026-01-01T00:00:01.000Z" });
    expect(panel()?.isOpen).toBe(false);
    expect(miniPlayerSource()).toBeUndefined();

    navigated(3, {
      ...tab,
      revealRequest: { id: "r2", force: true },
      updatedAt: "2026-01-01T00:00:02.000Z",
    });
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "browser:tab_a" });
    useRightPanelStore.getState().close(ref);
    navigated(4, {
      ...tab,
      revealRequest: { id: "r2", force: true },
      updatedAt: "2026-01-01T00:00:03.000Z",
    });
    expect(panel()?.isOpen).toBe(false);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("never reveals tabs this client opened, desktop tabs, or a tab whose close failed", () => {
    using _following = following();
    const tab = serverTab({ tabId: "tab_closing" });
    reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });
    applyPreviewServerSnapshot(ref, serverTab({ tabId: "tab_own", reveal: undefined }));
    applyPreviewServerSnapshot(ref, { ...serverTab({ tabId: "tab_desktop" }), runtime: "desktop" });
    applyPreviewServerSnapshot(ref, serverTab({ tabId: "tab_hidden", reveal: false }));
    beginPreviewSessionClose(ref, tab.tabId);
    cancelPreviewSessionClose(ref, tab, tab.tabId);
    expect(panel()?.isOpen).toBe(false);
    expect(browserTabs()).not.toContain("browser:tab_hidden");
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("跟踪后台线程，并在会话结束时移除对应的浏览器页签和手动小窗", () => {
    using _following = following();
    const other = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-2"));
    reconcilePreviewServerSessions(other, {
      sessions: [serverTab({ threadId: "thread-2", tabId: "tab_b" })],
      serverEpoch,
      revision: 1,
    });
    expect(browserTabs(scopedThreadKey(other))).toEqual(["browser:tab_b"]);

    reconcilePreviewServerSessions(ref, { sessions: [], serverEpoch, revision: 1 });
    const opened = serverTab();
    applyPreviewServerEvent(ref, {
      type: "opened",
      threadId: "thread-1",
      tabId: opened.tabId,
      createdAt: opened.updatedAt,
      snapshot: opened,
      serverEpoch,
      revision: 2,
    });
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "browser:tab_a" });
    expect(miniPlayerSource()).toBeUndefined();
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource(opened.tabId));
    applyPreviewServerEvent(ref, {
      type: "closed",
      threadId: "thread-1",
      tabId: opened.tabId,
      createdAt: opened.updatedAt,
      serverEpoch,
      revision: 3,
    });
    expect(browserTabs()).toEqual([]);
    expect(miniPlayerSource()).toBeUndefined();
    expect(browserTabs(scopedThreadKey(other))).toEqual(["browser:tab_b"]);
  });
});
