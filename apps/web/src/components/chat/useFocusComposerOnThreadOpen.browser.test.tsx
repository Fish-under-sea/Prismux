import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "../../contextMenuFallback";
import { useFocusComposerOnThreadOpen } from "./useFocusComposerOnThreadOpen";

function ThreadProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("rename"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-sidebar-row="thread:beta">
        <input aria-label="Thread title" />
      </div>
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

// regression: #27195 double-clicking another thread's row lost its rename field to the composer
it("keeps the sidebar rename input when a double-click opens another thread", async () => {
  // The first render schedules the frame.
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="alpha" />, {
    // A bare hook probe; nothing here navigates.
    router: false,
  });
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();

  const renameInput = screen.getByRole("textbox", { name: "Thread title" });
  renameInput.element().focus();
  await screen.rerender(<ThreadProbe threadId="beta" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(renameInput).toHaveFocus();
});

it("打开会话后的待执行聚焦不能关闭用户刚打开的会话菜单", async () => {
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="settled" />, { router: false });
  const result = showContextMenuFallback([{ id: "rename", label: "Rename thread" }], {
    x: 100,
    y: 100,
  });
  try {
    expect(isContextMenuOpen()).toBe(true);
    await act(() => vi.advanceTimersToNextFrame());
    expect(isContextMenuOpen()).toBe(true);
    expect(screen.getByRole("textbox", { name: "Message" }).element()).not.toBe(
      document.activeElement,
    );
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
  } finally {
    dismissContextMenu();
    await result;
  }
});
