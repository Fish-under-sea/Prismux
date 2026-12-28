import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ readAccess: vi.fn() }));

vi.mock(import("~/state/previewStream"), () => ({
  readPreviewStreamAccess: mocks.readAccess,
}));

import {
  closeServerPictureInPicture,
  openServerPictureInPicture,
  openBrowserPopout,
  serverPictureInPictureKey,
  useBrowserPopout,
} from "./serverPictureInPicture";
import { createElement } from "react";
import { render, act } from "../../test/render";

function setup() {
  return {
    [Symbol.dispose]() {
      closeServerPictureInPicture();
      mocks.readAccess.mockReset();
    },
  };
}

function createWindow() {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const child = frame.contentWindow!;
  const close = vi.spyOn(child, "close").mockImplementation(() => {});
  return {
    child,
    close,
    [Symbol.dispose]() {
      close.mockRestore();
      frame.remove();
      vi.unstubAllGlobals();
    },
  };
}

const target = {
  environmentId: EnvironmentId.make("primary"),
  threadId: ThreadId.make("thread"),
  runtimeTabId: "epoch-1",
  tabId: "tab",
};

it("托管同源窗口，主题色同步、窗口遮挡独立，关闭后解除所有订阅", async () => {
  using popup = createWindow();
  using _cleanup = setup();
  const requestWindow = vi.fn(async () => popup.child);
  vi.stubGlobal("documentPictureInPicture", { requestWindow });
  function Status() {
    const current = useBrowserPopout();
    return createElement("span", {}, current?.runtimeTabId ?? "closed");
  }
  await using screen = await render(createElement(Status));
  const root = document.documentElement;
  const before = root.style.getPropertyValue("--pmx-accent");
  const state = root.dataset.pmxOccluded;
  try {
    root.dataset.pmxOccluded = "1";
    root.style.setProperty("--pmx-accent", "#cc2244");
    await act(async () => {
      expect(await openBrowserPopout(target)).toBe(true);
    });
    expect(screen.container.innerText).toBe("epoch-1");
    const dest = popup.child.document.documentElement;
    expect(dest.style.getPropertyValue("--pmx-accent")).toBe("#cc2244");
    expect(dest.dataset.pmxOccluded).toBeUndefined();
    expect(popup.child.document.querySelector("[data-browser-popout]")).not.toBeNull();
    expect(popup.child.document.querySelector("script")).toBeNull();
    root.style.setProperty("--pmx-accent", "#55cc22");
    await Promise.resolve();
    expect(dest.style.getPropertyValue("--pmx-accent")).toBe("#55cc22");
    await act(() => popup.child.dispatchEvent(new Event("pagehide")));
    expect(screen.container.innerText).toBe("closed");
    root.style.setProperty("--pmx-accent", "#111111");
    await Promise.resolve();
    expect(dest.style.getPropertyValue("--pmx-accent")).toBe("#55cc22");
    expect(requestWindow).toHaveBeenCalledTimes(1);
  } finally {
    root.style.setProperty("--pmx-accent", before);
    if (state === undefined) delete root.dataset.pmxOccluded;
    else root.dataset.pmxOccluded = state;
  }
});

it("只有子窗的系统关闭触发回附，程序回收时不重开侧栏", async () => {
  using popup = createWindow();
  using _cleanup = setup();
  vi.stubGlobal("documentPictureInPicture", { requestWindow: async () => popup.child });
  const onDismiss = vi.fn();
  await openBrowserPopout({ ...target, onDismiss });
  closeServerPictureInPicture();
  expect(onDismiss).not.toHaveBeenCalled();
  await openBrowserPopout({ ...target, onDismiss });
  popup.child.dispatchEvent(new Event("pagehide"));
  popup.child.dispatchEvent(new Event("pagehide"));
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("关闭途中迟到的窗口不得复活，两个环境的同名标签相互隔离", async () => {
  using popup = createWindow();
  using _cleanup = setup();
  const request = Promise.withResolvers<Window>();
  vi.stubGlobal("documentPictureInPicture", { requestWindow: () => request.promise });
  const first = openBrowserPopout(target);
  closeServerPictureInPicture();
  request.resolve(popup.child);
  await expect(first).resolves.toBe(false);
  expect(popup.close).toHaveBeenCalledTimes(1);
  expect(serverPictureInPictureKey("primary", "thread", "tab")).not.toBe(
    serverPictureInPictureKey("other", "thread", "tab"),
  );
});

it("cancels pending playback without reporting a failed popout", async () => {
  using _cleanup = setup();
  const opening = openServerPictureInPicture({
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    tabId: "tab",
    seed: null,
  });
  const video = document.querySelector("video")!;
  const tracks = (video.srcObject as MediaStream).getTracks();
  closeServerPictureInPicture();
  await expect(opening).resolves.toBeUndefined();
  expect(video.isConnected).toBe(false);
  expect(tracks.length).toBeGreaterThan(0);
  expect(tracks.every((track) => track.readyState === "ended")).toBe(true);
  expect(mocks.readAccess).not.toHaveBeenCalled();
});

it("still reports playback failures for an active popout", async () => {
  using _cleanup = setup();
  const error = new Error("Playback failed");
  using _play = vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(error);
  const opening = openServerPictureInPicture({
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    tabId: "tab",
    seed: null,
  });
  const video = document.querySelector("video")!;
  const tracks = (video.srcObject as MediaStream).getTracks();
  await expect(opening).rejects.toBe(error);
  expect(video.isConnected).toBe(false);
  expect(tracks.every((track) => track.readyState === "ended")).toBe(true);
  expect(mocks.readAccess).not.toHaveBeenCalled();
});
