import type {
  ConfirmDialogOptions,
  ContextMenuItem,
  ContextMenuSource,
  LocalApi,
} from "@prismux/core-contracts";
import { msg } from "gt-react";

import { isWebUrl } from "./browser/webUrl";
import { requestConfirmDialog } from "./confirmDialog";
import { dismissContextMenu, showContextMenuFallback } from "./contextMenuFallback";
import { readBrowserClientSettings, writeBrowserClientSettings } from "./clientPersistenceStorage";
import { m } from "./i18n/messages";

let cachedApi: LocalApi | undefined;

function isWindowsDesktopRenderer(): boolean {
  if (typeof navigator === "undefined") return false;
  const info = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /win/i.test(info);
}

function hasDestructiveMenuItem<T extends string>(items: readonly ContextMenuItem<T>[]): boolean {
  return items.some(
    (item) =>
      item.destructive === true ||
      (Array.isArray(item.children) && hasDestructiveMenuItem(item.children)),
  );
}

function hasIconMenuItem<T extends string>(items: readonly ContextMenuItem<T>[]): boolean {
  return items.some(
    (item) =>
      (typeof item.icon === "string" && item.icon.trim().length > 0) ||
      (Array.isArray(item.children) && hasIconMenuItem(item.children)),
  );
}

export function createLocalApi(): LocalApi {
  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      confirm: async (message, options?: ConfirmDialogOptions) => {
        return requestConfirmDialog(message, options) ?? false;
      },
    },
    shell: {
      openExternal: async (url) => {
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error(m(msg("Unable to open link.")));
          }
          return;
        }

        if (!isWebUrl(url)) throw new Error(m(msg("Unable to open link.")));
        window.open(url, "_blank", "noopener,noreferrer");
      },
      openSystemSettings: async (pane) => {
        if (!window.desktopBridge) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
        const opened = await window.desktopBridge.openSystemSettings(pane);
        if (!opened) {
          throw new Error(m(msg("Unable to open System Settings.")));
        }
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
        source?: ContextMenuSource,
      ): Promise<T | null> => {
        // Win32 native HMENU cannot render red text for destructive entries or unified vector icons.
        // Use the liquid-glass DOM context menu on Windows whenever a menu contains destructive or
        // icon-bearing items so sidebar/file/PR menus render consistently with aligned icons.
        if (
          window.desktopBridge &&
          !(isWindowsDesktopRenderer() && (hasDestructiveMenuItem(items) || hasIconMenuItem(items)))
        ) {
          return window.desktopBridge.showContextMenu(items, position, source) as Promise<T | null>;
        }
        return showContextMenuFallback(items, position);
      },
      // Always dismiss any active DOM context menu (also used on Windows desktop for destructive menus).
      close: async () => {
        dismissContextMenu();
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      setClientSettings: async (settings) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setClientSettings(settings);
        }
        writeBrowserClientSettings(settings);
      },
    },
  };
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  cachedApi = createLocalApi();
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error("Local API not found");
  }
  return api;
}
