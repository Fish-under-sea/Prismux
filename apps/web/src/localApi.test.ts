import { type ConfirmDialogOptions, type ContextMenuItem } from "@prismux/core-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const showContextMenuFallbackMock =
  vi.fn<
    <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>
  >();
const dismissContextMenuMock = vi.fn<() => void>();

const requestConfirmDialogMock =
  vi.fn<(message: string, options?: ConfirmDialogOptions) => Promise<boolean> | undefined>();

vi.mock("./contextMenuFallback", () => ({
  showContextMenuFallback: showContextMenuFallbackMock,
  dismissContextMenu: dismissContextMenuMock,
}));

vi.mock("./confirmDialog", () => ({
  requestConfirmDialog: requestConfirmDialogMock,
}));

function createLocalStorageStub(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

function testWindow(): Window & typeof globalThis {
  return globalThis.window ?? (globalThis as unknown as Window & typeof globalThis);
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  if (globalThis.window === undefined) {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: globalThis,
    });
  }
  Reflect.deleteProperty(testWindow(), "desktopBridge");
  Object.defineProperty(testWindow(), "localStorage", {
    configurable: true,
    value: createLocalStorageStub(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LocalApi", () => {
  it("fails closed in a browser when no themed host is available", async () => {
    requestConfirmDialogMock.mockReturnValue(undefined);
    const { createLocalApi } = await import("./localApi");

    await expect(createLocalApi().dialogs.confirm("Delete this thread?")).resolves.toBe(false);
  });

  it("uses themed DOM context menu on Windows desktop when items include destructive entries", async () => {
    const nativeShowMock = vi.fn().mockResolvedValue("remove-project");
    showContextMenuFallbackMock.mockResolvedValue("delete-project");
    Object.defineProperty(testWindow(), "desktopBridge", {
      configurable: true,
      value: { showContextMenu: nativeShowMock },
    });
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: "Win32",
    });
    try {
      const { createLocalApi } = await import("./localApi");
      const api = createLocalApi();

      const destructiveResult = await api.contextMenu.show([
        { id: "remove-project", label: "移除项目", icon: "folder-minus", destructive: false },
        { id: "delete-project", label: "删除项目", icon: "trash", destructive: true },
      ]);
      expect(destructiveResult).toBe("delete-project");
      expect(showContextMenuFallbackMock).toHaveBeenCalledTimes(1);
      expect(nativeShowMock).not.toHaveBeenCalled();

      // Icon-bearing menus on Windows also use the liquid-glass DOM menu so icons render consistently.
      showContextMenuFallbackMock.mockResolvedValueOnce("copy-path");
      const iconResult = await api.contextMenu.show([
        { id: "copy-path", label: "复制路径", icon: "copy" },
      ]);
      expect(iconResult).toBe("copy-path");
      expect(showContextMenuFallbackMock).toHaveBeenCalledTimes(2);
      expect(nativeShowMock).not.toHaveBeenCalled();

      // Pure text-only non-destructive menus keep using native desktop bridge.
      const normalResult = await api.contextMenu.show([{ id: "plain", label: "纯文本项" }]);
      expect(normalResult).toBe("remove-project");
      expect(nativeShowMock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "platform", {
        configurable: true,
        value: originalPlatform,
      });
    }
  });
});
