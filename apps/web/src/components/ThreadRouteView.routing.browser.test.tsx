import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { DraftId } from "../draftId";
import { clearEnvironmentOwnedData } from "../connection/environmentCleanup.js";
import { registerAllEnvironmentDataCleaners } from "../connection/registerEnvironmentCleaners.js";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { prefetchThreadSnapshot } from "../state/threads";
import { fakeTimers, render, isolateStore } from "../../test/render.js";
import { ThreadRouteView } from "./ThreadRouteView";
import { WorkspaceSplitContainer } from "./workspace/WorkspaceSplitContainer.js";
import { useWorkspaceTabsStore } from "./workspace/workspaceTabsStore.js";
import { TooltipProvider } from "./ui/tooltip.js";

function resetDraftStoreScope(): Disposable {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  return {
    [Symbol.dispose]() {
      useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
      vi.restoreAllMocks();
    },
  };
}

describe("ThreadRouteView routing anti-hijack & sidebar hover prefetch regressions (#774eedb4)", () => {
  it("does not hijack an in-flight navigation back to '/' when isRouterPending is true on a cleared draft", async () => {
    using _scope = resetDraftStoreScope();
    const draftId = DraftId.make("draft-pending-regression");
    let resolveTargetLoader!: () => void;
    const targetLoaderGate = new Promise<void>((resolve) => {
      resolveTargetLoader = resolve;
    });

    const rootRoute = createRootRoute({ component: Outlet });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="home-route">home</div>,
    });
    const draftRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/draft/$draftId",
      component: () => <ThreadRouteView target={{ kind: "draft", draftId }} />,
    });
    const threadRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/$environmentId/$threadId",
      loader: async () => {
        await targetLoaderGate;
        return null;
      },
      component: () => <div data-testid="target-thread-route">target</div>,
    });

    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, draftRoute, threadRoute]),
      history: createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }),
    });
    await router.load();

    // Start in-flight navigation to target thread BEFORE rendering draft route with cleared draft
    // (reproduces clicking a sidebar thread from a newly cleared empty draft).
    const navPromise = router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: "local", threadId: "thread-target-1" },
    });

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    // Router is pending on the target loader while draftSession === null and draftRedirect === null.
    // ThreadRouteView must NOT render `<Navigate to="/" replace />` to hijack the transition.
    expect(router.state.status).toBe("pending");
    expect(router.state.location.pathname).not.toBe("/");
    expect(screen.container.querySelector('[data-testid="home-route"]')).toBeNull();

    resolveTargetLoader();
    await navPromise;

    await expect.element(screen.getByTestId("target-thread-route")).toBeVisible();
    expect(router.state.location.pathname).toBe("/local/thread-target-1");
  });

  it("redirects an orphaned draft to '/' once router settles to idle", async () => {
    using _scope = resetDraftStoreScope();
    const draftId = DraftId.make("draft-orphaned-idle");
    const rootRoute = createRootRoute({ component: Outlet });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => <div data-testid="home-route">home</div>,
    });
    const draftRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/draft/$draftId",
      component: () => <ThreadRouteView target={{ kind: "draft", draftId }} />,
    });

    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, draftRoute]),
      history: createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }),
    });
    await router.load();

    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByTestId("home-route")).toBeVisible();
    expect(router.state.location.pathname).toBe("/");
  });

  it("deduplicates repeated sidebar hover prefetchThreadSnapshot calls and holds subscription for 4s", async () => {
    using _scope = resetDraftStoreScope();
    using _timers = fakeTimers();
    const unmountSpy = vi.fn();
    const mountSpy = vi.spyOn(appAtomRegistry, "mount").mockReturnValue(unmountSpy);

    const envId = EnvironmentId.make("local");
    const threadId = ThreadId.make("thread-hover-prefetch-1");

    prefetchThreadSnapshot(envId, threadId);
    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(unmountSpy).not.toHaveBeenCalled();

    // Hovering again within 2s refreshes the 4s hold window without double-mounting.
    await vi.advanceTimersByTimeAsync(2_000);
    prefetchThreadSnapshot(envId, threadId);
    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(unmountSpy).not.toHaveBeenCalled();

    // 3s after second hover (5s total): still mounted because hold timer extended.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(unmountSpy).not.toHaveBeenCalled();

    // 4s after second hover: releases speculative mount cleanly.
    await vi.advanceTimersByTimeAsync(1_100);
    expect(unmountSpy).toHaveBeenCalledTimes(1);
  });

  it("快速扫过多行时限制投机订阅，优先保留最近访问的会话", async () => {
    using _scope = resetDraftStoreScope();
    using _timers = fakeTimers();
    const unmount = vi.fn();
    const mount = vi.spyOn(appAtomRegistry, "mount").mockReturnValue(unmount);
    const env = EnvironmentId.make("rapid");
    for (let i = 0; i < 100; i++) {
      prefetchThreadSnapshot(env, ThreadId.make(`row-${i}`));
    }
    const active = mount.mock.calls.length - unmount.mock.calls.length;
    const previous = mount.mock.calls.length;
    prefetchThreadSnapshot(env, ThreadId.make("row-99"));
    expect(mount.mock.calls.length).toBe(previous);
    await vi.advanceTimersByTimeAsync(4_100);
    expect(unmount.mock.calls.length).toBe(mount.mock.calls.length);
    expect(active).toBeLessThanOrEqual(4);
  });

  it("最近标签只变更顺序时保持原来的会话订阅", async () => {
    using _scope = resetDraftStoreScope();
    using _tabs = isolateStore(useWorkspaceTabsStore);
    const environmentId = EnvironmentId.make("tab-retention");
    const tree = (threadId: ThreadId) => (
      <TooltipProvider>
        <WorkspaceSplitContainer
          shownTarget={{ kind: "server", threadRef: { environmentId, threadId } }}
          primaryContent={<div>{threadId}</div>}
          modalOpen={false}
        />
      </TooltipProvider>
    );
    const first = ThreadId.make("first");
    const second = ThreadId.make("second");
    const unmount = vi.fn();
    const mount = vi.spyOn(appAtomRegistry, "mount").mockReturnValue(unmount);
    await using screen = await render(tree(first));
    await screen.rerender(tree(second));
    await expect.element(screen.getByText(second, { exact: true })).toBeVisible();
    const releases = unmount.mock.calls.length;
    const mounts = mount.mock.calls.length;
    expect(mounts).toBeGreaterThanOrEqual(2);
    await screen.rerender(tree(first));
    await expect.element(screen.getByText(first, { exact: true })).toBeVisible();
    expect(unmount.mock.calls.length).toBe(releases);
    expect(mount.mock.calls.length).toBe(mounts);
    await screen.unmount();
    expect(unmount.mock.calls.length).toBe(mounts);
  });

  it("预热键隔离含冒号的环境，退出只释放目标环境", async () => {
    using _scope = resetDraftStoreScope();
    using _timers = fakeTimers();
    registerAllEnvironmentDataCleaners();
    const unmountA = vi.fn();
    const unmountB = vi.fn();
    const mount = vi
      .spyOn(appAtomRegistry, "mount")
      .mockReturnValueOnce(unmountA)
      .mockReturnValueOnce(unmountB);
    const env = EnvironmentId.make("remote");
    const sibling = EnvironmentId.make("remote:one");
    prefetchThreadSnapshot(env, ThreadId.make("one:id"));
    prefetchThreadSnapshot(sibling, ThreadId.make("id"));
    await clearEnvironmentOwnedData(env);
    const afterReset = [unmountA.mock.calls.length, unmountB.mock.calls.length];
    prefetchThreadSnapshot(sibling, ThreadId.make("id"));
    await vi.advanceTimersByTimeAsync(4_100);
    expect(mount).toHaveBeenCalledTimes(2);
    expect(afterReset).toEqual([1, 0]);
    expect(unmountA).toHaveBeenCalledTimes(1);
    expect(unmountB).toHaveBeenCalledTimes(1);
  });
});
