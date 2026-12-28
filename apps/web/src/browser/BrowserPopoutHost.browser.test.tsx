import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../test/render";
import { previewRuntimeTabId } from "./previewRuntimeTabId";
import { closeServerPictureInPicture, openBrowserPopout } from "./serverPictureInPicture";
import { BrowserPopoutHost } from "./BrowserPopoutHost";

const state = vi.hoisted(() => ({
  serverEpoch: "server-1",
  sessions: { tab: { navStatus: { _tag: "Success", title: "行程" } } } as Record<string, unknown>,
}));
vi.mock(import("~/previewStateStore"), async (original) => ({
  ...(await original()),
  useThreadPreviewState: (() => ({ ...state })) as never,
}));
vi.mock(import("~/components/preview/PreviewView"), () => ({
  PreviewView: ({ threadRef, tabId, inPopout, visible }) => (
    <div data-tab={tabId} data-ready={String(inPopout && visible)}>
      {Object.keys(threadRef).sort().join(",")}
    </div>
  ),
}));

const ref = { environmentId: EnvironmentId.make("primary"), threadId: ThreadId.make("thread") };

it.each(["close", "restart"])("在独立窗口复用同一标签，失效后只回收对应窗口 %s", async (reason) => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const child = frame.contentWindow!;
  const close = vi.spyOn(child, "close").mockImplementation(() => {});
  vi.stubGlobal("documentPictureInPicture", { requestWindow: async () => child });
  state.serverEpoch = "server-1";
  state.sessions = { tab: { navStatus: { _tag: "Success", title: "行程" } } };
  try {
    await using host = await render(<BrowserPopoutHost />);
    const runtimeTabId = previewRuntimeTabId(ref, state.serverEpoch, "tab");
    await act(async () => {
      await openBrowserPopout({ ...ref, tabId: "tab", runtimeTabId });
    });
    await vi.waitFor(() =>
      expect(child.document.querySelector("[data-tab='tab'][data-ready='true']")?.textContent).toBe(
        "environmentId,threadId",
      ),
    );
    expect(child.document.title).toContain("行程");
    expect(host.container.querySelector("[data-tab]")).toBeNull();
    if (reason === "close") state.sessions = {};
    else state.serverEpoch = "server-2";
    await host.rerender(<BrowserPopoutHost />);
    expect(close).toHaveBeenCalledTimes(1);
    expect(child.document.querySelector("[data-tab]")).toBeNull();
  } finally {
    closeServerPictureInPicture();
    vi.unstubAllGlobals();
    frame.remove();
  }
});
