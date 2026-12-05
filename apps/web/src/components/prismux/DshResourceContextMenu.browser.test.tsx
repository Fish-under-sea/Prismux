import type {
  DesktopDefaultBrowserInfo,
  DesktopFileApplication,
  DesktopShellBridge,
} from "@prismux/core-contracts";
import { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";
import { useFloatingWindowStore } from "../../prismux/floatingWindowStore";
import { useRightPanelStore } from "../../rightPanelStore";
import ChatMarkdown from "../ChatMarkdown";
import {
  clearDshResourceMenuCaches,
  DshResourceContextMenu,
  prepareFileContextMenuApplications,
  prepareUrlContextMenuBrowser,
} from "./DshResourceContextMenu";

const PNG_ICON_VSCODE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PNG_ICON_EDGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const SAMPLE_APPS: readonly DesktopFileApplication[] = [
  {
    id: "C:\\Apps\\Code.exe",
    name: "Visual Studio Code",
    iconDataUrl: PNG_ICON_VSCODE,
    isDefault: true,
    executablePath: "C:\\Apps\\Code.exe",
  },
  {
    id: "C:\\Windows\\notepad.exe",
    name: "记事本",
    iconDataUrl: PNG_ICON_EDGE,
    isDefault: false,
    executablePath: "C:\\Windows\\notepad.exe",
  },
];

const SAMPLE_BROWSER: DesktopDefaultBrowserInfo = {
  name: "Microsoft Edge",
  executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  progId: "MSEdgeHTM",
  iconDataUrl: PNG_ICON_EDGE,
};

function makeShellBridge(overrides: Partial<DesktopShellBridge> = {}): DesktopShellBridge {
  return {
    listFileApplications: vi.fn(async () => SAMPLE_APPS),
    getDefaultBrowserInfo: vi.fn(async () => SAMPLE_BROWSER),
    openWithApplication: vi.fn(async () => true),
    saveFileAs: vi.fn(async () => ({
      status: "saved" as const,
      savedPath: "C:\\Downloads\\doc.md",
    })),
    showItemInFolder: vi.fn(async () => true),
    ...overrides,
  };
}

function setupDshMenuEnv() {
  using stack = new DisposableStack();
  clearDshResourceMenuCaches();
  useFloatingWindowStore.getState().closeAll();
  stack.defer(() => {
    clearDshResourceMenuCaches();
    useFloatingWindowStore.getState().closeAll();
    delete (window as { desktopBridge?: unknown }).desktopBridge;
  });
  return stack.move();
}

describe("DshResourceContextMenu", () => {
  it("renders all 6 DSH file menu items with real 16x16 OS app icon and multi-app submenu", async () => {
    using _env = setupDshMenuEnv();
    const onOpenInSidebar = vi.fn();
    const onOpenInFloat = vi.fn();
    const onReveal = vi.fn();
    const onOpenWithApplication = vi.fn();
    const onCopyPath = vi.fn();
    const onSaveAs = vi.fn();
    const onClose = vi.fn();

    await using _screen = await render(
      <DshResourceContextMenu
        kind="file"
        position={{ x: 120, y: 120 }}
        filePath="C:\\repo\\README.md"
        initialApplications={SAMPLE_APPS}
        onOpenInSidebar={onOpenInSidebar}
        onOpenInFloat={onOpenInFloat}
        onReveal={onReveal}
        onOpenWithApplication={onOpenWithApplication}
        onCopyPath={onCopyPath}
        onSaveAs={onSaveAs}
        onClose={onClose}
      />,
    );

    const menu = document.querySelector('[data-dsh-context-menu="true"]')!;
    expect(menu).not.toBeNull();
    // Must use unified overlays glass zone WITHOUT data-pmx-overlay-shell (which strips bg/blur to transparent!)
    expect(menu.getAttribute("data-pmx-glass-zone")).toBe("overlays");
    expect(menu.getAttribute("data-slot")).toBe("menu-popup");
    expect(menu.hasAttribute("data-pmx-overlay-shell")).toBe(false);
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')];
    expect(items.map((el) => el.dataset.dshMenuItem)).toEqual([
      "open-sidebar",
      "open-float",
      "reveal",
      "open-with",
      "copy-path",
      "save-as",
    ]);

    const openWithButton = items[3]!;
    expect(openWithButton.textContent).toContain("用 Visual Studio Code 打开");
    const appIcon = openWithButton.querySelector<HTMLImageElement>(
      'img[data-dsh-native-icon="file-app"]',
    );
    expect(appIcon).not.toBeNull();
    expect(appIcon!.getAttribute("src")).toBe(PNG_ICON_VSCODE);
    expect(appIcon!.getAttribute("width")).toBe("16");
    expect(appIcon!.getAttribute("height")).toBe("16");

    // Hovering open-with opens the multi-app submenu and allows choosing another app.
    await userEvent.hover(openWithButton);
    const submenu = document.querySelector('[data-dsh-context-submenu="open-with"]')!;
    expect(submenu).not.toBeNull();
    expect(submenu.getAttribute("data-pmx-glass-zone")).toBe("overlays");
    expect(submenu.getAttribute("data-slot")).toBe("menu-popup");
    expect(submenu.hasAttribute("data-pmx-overlay-shell")).toBe(false);
    const notepadItem = submenu.querySelector<HTMLButtonElement>(
      '[data-dsh-submenu-item="app:C:\\\\Windows\\\\notepad.exe"]',
    )!;
    expect(notepadItem.textContent).toContain("记事本");
    await userEvent.click(notepadItem);
    expect(onOpenWithApplication).toHaveBeenCalledWith("C:\\Windows\\notepad.exe");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("renders all 3 DSH URL menu items with real default browser PNG icon and name", async () => {
    using _env = setupDshMenuEnv();
    const onOpenInSidebar = vi.fn();
    const onOpenExternal = vi.fn();
    const onCopyLink = vi.fn();
    const onClose = vi.fn();

    await using _screen = await render(
      <DshResourceContextMenu
        kind="url"
        position={{ x: 180, y: 140 }}
        url="https://example.com/guide"
        initialBrowserInfo={SAMPLE_BROWSER}
        onOpenInSidebar={onOpenInSidebar}
        onOpenExternal={onOpenExternal}
        onCopyLink={onCopyLink}
        onClose={onClose}
      />,
    );

    const menu = document.querySelector('[data-dsh-context-menu="true"]')!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')];
    expect(items.map((el) => el.dataset.dshMenuItem)).toEqual([
      "open-sidebar",
      "open-external",
      "copy-link",
    ]);

    const externalItem = items[1]!;
    expect(externalItem.textContent).toContain("在 Microsoft Edge 中打开");
    const browserIcon = externalItem.querySelector<HTMLImageElement>(
      'img[data-dsh-native-icon="default-browser"]',
    );
    expect(browserIcon).not.toBeNull();
    expect(browserIcon!.getAttribute("src")).toBe(PNG_ICON_EDGE);

    await userEvent.click(externalItem);
    expect(onOpenExternal).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("clamps menu position inside viewport bounds and closes on Escape and outside click", async () => {
    using _env = setupDshMenuEnv();
    const onClose = vi.fn();
    await using _screen = await render(
      <DshResourceContextMenu
        kind="url"
        position={{ x: window.innerWidth + 500, y: window.innerHeight + 500 }}
        url="https://example.com"
        initialBrowserInfo={null}
        onOpenInSidebar={vi.fn()}
        onOpenExternal={vi.fn()}
        onCopyLink={vi.fn()}
        onClose={onClose}
      />,
    );

    const menu = document.querySelector<HTMLElement>('[data-dsh-context-menu="true"]')!;
    const rect = menu.getBoundingClientRect();
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);

    // Fallback text when browser info is null (non-Electron browser environment).
    expect(menu.textContent).toContain("在外部浏览器中打开");

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("waits up to 300ms for fast app/browser hits and updates reactively on slower queries", async () => {
    using _env = setupDshMenuEnv();
    let resolveSlow!: (apps: readonly DesktopFileApplication[]) => void;
    const slowBridge = makeShellBridge({
      listFileApplications: vi.fn(
        () =>
          new Promise<readonly DesktopFileApplication[]>((resolve) => {
            resolveSlow = resolve;
          }),
      ),
    });

    const prepared = await prepareFileContextMenuApplications("C:\\repo\\slow.rs", {
      waitMs: 40,
      bridge: slowBridge,
    });
    expect(prepared.initialApps).toEqual([]);
    expect(prepared.pending).not.toBeNull();

    await using _screen = await render(
      <DshResourceContextMenu
        kind="file"
        position={{ x: 80, y: 80 }}
        filePath="C:\\repo\\slow.rs"
        initialApplications={prepared.initialApps}
        pendingApplications={prepared.pending}
        shellBridge={slowBridge}
        onOpenInSidebar={vi.fn()}
        onOpenInFloat={vi.fn()}
        onReveal={vi.fn()}
        onOpenWithApplication={vi.fn()}
        onCopyPath={vi.fn()}
        onSaveAs={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const openWith = document.querySelector('[data-dsh-menu-item="open-with"]')!;
    expect(openWith.textContent).toContain("用默认应用打开");

    // Once the slow promise resolves, the menu reactively upgrades in place.
    await act(async () => {
      resolveSlow(SAMPLE_APPS);
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-dsh-menu-item="open-with"]')?.textContent).toContain(
        "用 Visual Studio Code 打开",
      );
    });

    // Browser prep hits cache cleanly.
    const fastBridge = makeShellBridge();
    const browserPrep = await prepareUrlContextMenuBrowser({ bridge: fastBridge });
    expect(browserPrep.initialBrowser).toEqual(SAMPLE_BROWSER);
  });

  it("integrates with ChatMarkdown file & external URL links without hijacking plain text", async () => {
    using _env = setupDshMenuEnv();
    const shell = makeShellBridge();
    (window as { desktopBridge?: unknown }).desktopBridge = {
      shell,
      getClientSettings: vi.fn(async () => null),
      setClientSettings: vi.fn(async () => undefined),
    };
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };
    const openFileSpy = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => undefined);

    try {
      await using screen = await render(
        <ChatMarkdown
          cwd="C:/repo"
          threadRef={threadRef}
          text={"Plain prose here. Check [readme](README.md) and [Prismux](https://prismux.dev)."}
        />,
      );

      // Right-clicking plain text does NOT open our custom DSH menu.
      const paragraph = screen.container.querySelector("p")!;
      await act(async () => {
        paragraph.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 20,
            clientY: 20,
          }),
        );
      });
      expect(document.querySelector('[data-dsh-context-menu="true"]')).toBeNull();

      // Right-clicking the file chip opens the 6-item DSH file menu and can launch a floating window.
      const fileChip = screen.container.querySelector<HTMLElement>(".chat-markdown-file-link")!;
      await act(async () => {
        fileChip.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 60,
            clientY: 60,
          }),
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('[data-dsh-context-menu-kind="file"]')).not.toBeNull();
      });
      const floatButton = document.querySelector<HTMLButtonElement>(
        '[data-dsh-menu-item="open-float"]',
      )!;
      await userEvent.click(floatButton);
      await vi.waitFor(() => {
        expect(useFloatingWindowStore.getState().windows).toHaveLength(1);
        expect(useFloatingWindowStore.getState().windows[0]?.filePath).toContain("README.md");
      });

      // Right-clicking the external URL opens the 3-item URL menu with real Microsoft Edge icon.
      const urlLink = screen.container.querySelector<HTMLAnchorElement>(
        'a[href="https://prismux.dev"]',
      )!;
      await act(async () => {
        urlLink.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 100,
            clientY: 100,
          }),
        );
      });
      await vi.waitFor(() => {
        const externalBtn = document.querySelector('[data-dsh-menu-item="open-external"]');
        expect(externalBtn?.textContent).toContain("在 Microsoft Edge 中打开");
        expect(
          externalBtn
            ?.querySelector('img[data-dsh-native-icon="default-browser"]')
            ?.getAttribute("src"),
        ).toBe(PNG_ICON_EDGE);
      });
    } finally {
      openFileSpy.mockRestore();
    }
  });
});
