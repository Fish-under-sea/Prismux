import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useCommitOnBlur } from "../hooks/useCommitOnBlur";
import { AppRouteModal } from "./AppRouteModal";
import "@prismux/appearance/styles.css";
import "~/index.css";

vi.mock("./chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function CommitOnBlurField({ onCommit }: { onCommit: (next: string) => void }) {
  return <input aria-label="Instructions" {...useCommitOnBlur("", onCommit)} />;
}

describe("AppRouteModal", () => {
  it("玻璃设置页仅在面板上模糊一次，窗口遮罩只负责压暗背景", async () => {
    const root = document.documentElement;
    const previous = root.getAttribute("data-pmx-glass");
    root.setAttribute("data-pmx-glass", "1");
    try {
      await using _screen = await render(
        <AppRouteModal label="Settings">
          <p>外观</p>
        </AppRouteModal>,
        { router: "/settings/appearance" },
      );
      await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
      const scrim = document.querySelector('[data-slot="dialog-backdrop"]')!;
      const panel = document.querySelector("[data-app-modal]")!;
      await expect.poll(() => getComputedStyle(panel).backdropFilter).toContain("blur(");
      expect(getComputedStyle(scrim).backdropFilter).toBe("none");
      expect(getComputedStyle(scrim).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    } finally {
      if (previous === null) root.removeAttribute("data-pmx-glass");
      else root.setAttribute("data-pmx-glass", previous);
    }
  });
  it("commits a focused field when Esc closes it", async () => {
    const onCommit = vi.fn();
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <CommitOnBlurField onCommit={onCommit} />
      </AppRouteModal>,
      { router: "/settings/general" },
    );

    await page.getByRole("textbox", { name: "Instructions" }).fill("Keep titles short");
    await userEvent.keyboard("{Escape}");

    expect(onCommit).toHaveBeenCalledWith("Keep titles short");
  });

  it("returns focus to the opener when Esc closes it", async () => {
    const opener = <button type="button">Open usage</button>;
    await using screen = await render(opener, { router: "/" });
    const openerButton = screen.getByRole("button", { name: "Open usage" });
    (openerButton.element() as HTMLElement).focus();

    await screen.rerender(
      <>
        {opener}
        <AppRouteModal label="Usage">
          <p>Usage</p>
        </AppRouteModal>
      </>,
    );
    await expect.element(page.getByRole("dialog", { name: "Usage" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");

    await expect.element(page.getByRole("dialog", { name: "Usage" })).not.toBeInTheDocument();
    await expect.element(openerButton).toHaveFocus();
  });

  it("stays open when Esc belongs to a modal outside Base UI", async () => {
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <CommitOnBlurField onCommit={() => undefined} />
      </AppRouteModal>,
      { router: "/settings/general" },
    );
    const settings = page.getByRole("dialog", { name: "Settings" });
    // Base UI takes initial focus a frame after opening; let it land before an external modal takes focus.
    await expect.element(settings).toHaveFocus();
    // An external portal renders its modal in its own root and dismisses on a document Esc listener.
    const foreignModal = document.body.appendChild(document.createElement("input"));
    using _foreignModal = { [Symbol.dispose]: () => foreignModal.remove() };

    foreignModal.focus();
    await userEvent.keyboard("{Escape}");

    await expect.element(settings).toHaveAttribute("data-open");
  });

  it("recovers visibility via entrance failsafe if data-starting-style stalls on an open modal", async () => {
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <p>Recovered settings content</p>
      </AppRouteModal>,
      { router: "/settings/general" },
    );

    const settingsEl = page.getByRole("dialog", { name: "Settings" }).element() as HTMLElement;
    // Simulate a wedged starting-style frame before the 260ms failsafe deadline
    settingsEl.setAttribute("data-starting-style", "");
    await vi.waitFor(
      () => {
        expect(settingsEl.hasAttribute("data-starting-style")).toBe(false);
        expect(Number.parseFloat(getComputedStyle(settingsEl).opacity)).toBeGreaterThan(0.95);
      },
      { timeout: 1000 },
    );
  });
});
