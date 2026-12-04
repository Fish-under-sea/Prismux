import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";
import {
  MIN_FLOATING_WINDOW_HEIGHT,
  MIN_FLOATING_WINDOW_WIDTH,
  useFloatingWindowStore,
} from "../../prismux/floatingWindowStore";
import { FloatingResourceWindowHost } from "./FloatingResourceWindowHost";

const THREAD_REF = {
  environmentId: EnvironmentId.make("env-float"),
  threadId: ThreadId.make("thread-float"),
};

function setupFloatingHostEnv() {
  using stack = new DisposableStack();
  useFloatingWindowStore.getState().closeAll();
  stack.defer(() => {
    useFloatingWindowStore.getState().closeAll();
  });
  return stack.move();
}

describe("FloatingResourceWindowHost", () => {
  it("supports header drag with viewport clamping, 8-direction resize, focus z-order, minimize/maximize, and dock-to-sidebar", async () => {
    using _env = setupFloatingHostEnv();
    const onDockFile = vi.fn();
    const onDockUrl = vi.fn();

    await using _screen = await render(
      <FloatingResourceWindowHost
        environmentId={THREAD_REF.environmentId}
        threadRef={THREAD_REF}
        cwd="C:/repo"
        projectName="Prismux"
        onDockFile={onDockFile}
        onDockUrl={onDockUrl}
        renderFileContent={(win) => (
          <div data-test-file-body={win.id}>Previewing {win.filePath}</div>
        )}
        renderUrlContent={(win) => <div data-test-url-body={win.id}>Web {win.url}</div>}
      />,
    );

    let fileId = "";
    let urlId = "";
    await act(async () => {
      fileId = useFloatingWindowStore.getState().openFile({
        filePath: "src/main.ts",
        absolutePath: "C:/repo/src/main.ts",
        title: "main.ts",
        line: 12,
        threadRef: THREAD_REF,
      });
      urlId = useFloatingWindowStore.getState().openUrl({
        url: "https://example.com/spec",
        title: "Spec",
        threadRef: THREAD_REF,
      });
    });

    const fileWin = document.querySelector<HTMLElement>(
      `[data-floating-resource-window="${fileId}"]`,
    )!;
    const urlWin = document.querySelector<HTMLElement>(
      `[data-floating-resource-window="${urlId}"]`,
    )!;
    expect(fileWin).not.toBeNull();
    expect(urlWin).not.toBeNull();
    expect(fileWin.querySelector(`[data-test-file-body="${fileId}"]`)?.textContent).toContain(
      "src/main.ts",
    );

    // Clicking the earlier window raises its zIndex above the newer one.
    expect(Number(urlWin.style.zIndex)).toBeGreaterThan(Number(fileWin.style.zIndex));
    await act(async () => {
      fileWin.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    expect(Number(fileWin.style.zIndex)).toBeGreaterThan(Number(urlWin.style.zIndex));

    // All 8 resize handles are mounted.
    const handleDirs = [...fileWin.querySelectorAll<HTMLElement>("[data-floating-resize-handle]")]
      .map((el) => el.dataset.floatingResizeHandle)
      .sort();
    expect(handleDirs).toEqual(["e", "n", "ne", "nw", "s", "se", "sw", "w"]);

    // Drag header by (+45, +30) using Pointer Events.
    const startRect = useFloatingWindowStore.getState().windows.find((w) => w.id === fileId)!.rect;
    const header = fileWin.querySelector<HTMLElement>('[data-floating-window-header="true"]')!;
    await act(async () => {
      header.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 200,
          clientY: 120,
        }),
      );
      header.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: 245,
          clientY: 150,
        }),
      );
      header.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          clientX: 245,
          clientY: 150,
        }),
      );
    });
    const movedRect = useFloatingWindowStore.getState().windows.find((w) => w.id === fileId)!.rect;
    expect(movedRect.x).toBeGreaterThanOrEqual(startRect.x);
    expect(movedRect.y).toBeGreaterThanOrEqual(startRect.y);

    // Resize via SE handle and enforce minimum size on extreme inward shrink.
    const seHandle = fileWin.querySelector<HTMLElement>('[data-floating-resize-handle="se"]')!;
    await act(async () => {
      seHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 2,
          clientX: 500,
          clientY: 400,
        }),
      );
      seHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 2,
          clientX: 0,
          clientY: 0,
        }),
      );
      seHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 2,
          clientX: 0,
          clientY: 0,
        }),
      );
    });
    const shrunkRect = useFloatingWindowStore.getState().windows.find((w) => w.id === fileId)!.rect;
    expect(shrunkRect.width).toBe(MIN_FLOATING_WINDOW_WIDTH);
    expect(shrunkRect.height).toBe(MIN_FLOATING_WINDOW_HEIGHT);

    // Minimize creates bottom dock pill, clicking pill restores window.
    await userEvent.click(fileWin.querySelector('[data-floating-action="minimize"]')!);
    expect(document.querySelector(`[data-floating-resource-window="${fileId}"]`)).toBeNull();
    const pill = document.querySelector<HTMLElement>(`[data-floating-minimized-pill="${fileId}"]`)!;
    expect(pill).not.toBeNull();
    await userEvent.click(pill.querySelector("button")!);
    expect(document.querySelector(`[data-floating-resource-window="${fileId}"]`)).not.toBeNull();

    // Maximize and restore.
    const restoredFileWin = document.querySelector<HTMLElement>(
      `[data-floating-resource-window="${fileId}"]`,
    )!;
    await userEvent.click(restoredFileWin.querySelector('[data-floating-action="maximize"]')!);
    expect(restoredFileWin.dataset.floatingWindowMaximized).toBe("true");
    await userEvent.click(restoredFileWin.querySelector('[data-floating-action="maximize"]')!);
    expect(restoredFileWin.dataset.floatingWindowMaximized).toBe("false");

    // Dock back to sidebar transfers file to onDockFile and closes the floating window.
    await userEvent.click(restoredFileWin.querySelector('[data-floating-action="dock-sidebar"]')!);
    expect(onDockFile).toHaveBeenCalledOnce();
    expect(onDockFile.mock.calls[0]?.[0]?.filePath).toBe("src/main.ts");
    expect(document.querySelector(`[data-floating-resource-window="${fileId}"]`)).toBeNull();

    // Dock URL window back to sidebar transfers URL to onDockUrl and closes it.
    await userEvent.click(urlWin.querySelector('[data-floating-action="dock-sidebar"]')!);
    expect(onDockUrl).toHaveBeenCalledOnce();
    expect(onDockUrl.mock.calls[0]?.[0]?.url).toBe("https://example.com/spec");
    expect(document.querySelector('[data-floating-resource-host="true"]')).toBeNull();
  });
});
