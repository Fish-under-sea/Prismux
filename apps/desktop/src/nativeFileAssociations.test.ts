// @effect-diagnostics nodeBuiltinImport:off - Native file association tests create temp fixtures via Node fs/path
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearNativeFileAssociationsCaches,
  fileAssociationCacheKey,
  getDefaultBrowserInfo,
  isValidIconDataUrl,
  listFileApplications,
  normalizeFriendlyBrowserName,
  openWithApplication,
  sanitizeSuggestedFileName,
  saveFileAs,
  showItemInFolder,
  validateSafeFilesystemPath,
  type NativeCommandRunner,
} from "./nativeFileAssociations.ts";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("nativeFileAssociations", () => {
  beforeEach(() => {
    clearNativeFileAssociationsCaches();
  });

  afterEach(() => {
    clearNativeFileAssociationsCaches();
  });

  it("validates filesystem paths, icon data URLs, and suggested filenames", () => {
    expect(validateSafeFilesystemPath("  C:\\Users\\test\\doc.md  ")).toBe(
      "C:\\Users\\test\\doc.md",
    );
    expect(() => validateSafeFilesystemPath("")).toThrow();
    expect(() => validateSafeFilesystemPath("bad\0path.txt")).toThrow();
    expect(() => validateSafeFilesystemPath("bad\npath.txt")).toThrow();

    expect(isValidIconDataUrl(TINY_PNG_DATA_URL)).toBe(true);
    expect(isValidIconDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(true);
    expect(isValidIconDataUrl("javascript:alert(1)")).toBe(false);
    expect(isValidIconDataUrl("https://example.com/icon.png")).toBe(false);

    expect(sanitizeSuggestedFileName("../../evil/report.pdf", "C:\\tmp\\orig.pdf")).toBe(
      "report.pdf",
    );
    expect(sanitizeSuggestedFileName("..", "C:\\tmp\\orig.pdf")).toBe("orig.pdf");
    expect(sanitizeSuggestedFileName(null, "C:\\tmp\\notes.md")).toBe("notes.md");

    expect(fileAssociationCacheKey("C:\\work\\README.MD")).toBe("ext:.md");
    expect(fileAssociationCacheKey("/tmp/Makefile")).toBe("path:/tmp/makefile");

    expect(normalizeFriendlyBrowserName("msedge.exe", "C:\\Program Files\\Edge\\msedge.exe")).toBe(
      "Microsoft Edge",
    );
    expect(normalizeFriendlyBrowserName("Google Chrome", "C:\\Chrome\\chrome.exe")).toBe(
      "Google Chrome",
    );
  });

  it("caches file applications per extension with LRU TTL and falls back to Electron icons", async () => {
    let now = 1_000_000;
    const run = vi.fn<NativeCommandRunner>(async () => ({
      stdout: JSON.stringify([
        {
          id: "C:\\Apps\\Notepad.exe",
          name: "Notepad",
          iconDataUrl: "javascript:evil()",
          isDefault: false,
          executablePath: "C:\\Apps\\Notepad.exe",
        },
        {
          id: "C:\\Apps\\Code.exe",
          name: "Visual Studio Code",
          iconDataUrl: null,
          isDefault: true,
          executablePath: "C:\\Apps\\Code.exe",
        },
      ]),
      stderr: "",
    }));
    const getFileIcon = vi.fn(async (target: string) =>
      target.endsWith("Code.exe") ? TINY_PNG_DATA_URL : null,
    );

    const first = await listFileApplications("C:\\repo\\a.ts", undefined, {
      platform: "win32",
      run,
      now: () => now,
      electron: { getFileIcon },
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(2);
    // Default app is sorted first and gets Electron icon fallback; invalid icon is stripped.
    expect(first[0]).toEqual({
      id: "C:\\Apps\\Code.exe",
      name: "Visual Studio Code",
      iconDataUrl: TINY_PNG_DATA_URL,
      isDefault: true,
      executablePath: "C:\\Apps\\Code.exe",
    });
    expect(first[1]?.iconDataUrl).toBeNull();

    // Another .ts file hits the same extension cache without spawning PowerShell.
    const second = await listFileApplications("C:\\other\\b.TS", undefined, {
      platform: "win32",
      run,
      now: () => now + 60_000,
      electron: { getFileIcon },
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);

    // After 10-minute TTL expires, it re-queries.
    now += 11 * 60 * 1000;
    await listFileApplications("C:\\other\\c.ts", undefined, {
      platform: "win32",
      run,
      now: () => now,
      electron: { getFileIcon },
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("caches default browser info in memory and supports manual refresh", async () => {
    const run = vi.fn<NativeCommandRunner>(async () => ({
      stdout: JSON.stringify({
        name: "Microsoft Edge",
        executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        progId: "MSEdgeHTM",
        iconDataUrl: null,
      }),
      stderr: "",
    }));
    const getFileIcon = vi.fn(async () => TINY_PNG_DATA_URL);

    const first = await getDefaultBrowserInfo(undefined, {
      platform: "win32",
      run,
      electron: { getFileIcon },
    });
    expect(first).toEqual({
      name: "Microsoft Edge",
      executablePath: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      progId: "MSEdgeHTM",
      iconDataUrl: TINY_PNG_DATA_URL,
    });
    expect(run).toHaveBeenCalledTimes(1);

    // Second call returns cached result in 0ms without calling runner.
    const second = await getDefaultBrowserInfo(undefined, {
      platform: "win32",
      run,
      electron: { getFileIcon },
    });
    expect(second).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);

    // Manual refresh re-queries.
    await getDefaultBrowserInfo(
      { refresh: true },
      {
        platform: "win32",
        run,
        electron: { getFileIcon },
      },
    );
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("opens files safely with specified app or default opener and reveals in folder", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-assoc-test-"));
    const sampleFile = NodePath.join(dir, "hello.md");
    await NodeFSP.writeFile(sampleFile, "# Hello\n", "utf8");

    try {
      const openPath = vi.fn(async () => "");
      const showInFolder = vi.fn();
      const run = vi.fn<NativeCommandRunner>(async () => ({ stdout: "", stderr: "" }));

      expect(
        await openWithApplication(sampleFile, null, {
          platform: "win32",
          electron: { openPath },
        }),
      ).toBe(true);
      expect(openPath).toHaveBeenCalledWith(sampleFile);

      expect(
        await openWithApplication(sampleFile, "Code.exe", {
          platform: "win32",
          run,
        }),
      ).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]?.[0]).toBe("powershell.exe");

      expect(
        await showItemInFolder(sampleFile, {
          platform: "win32",
          electron: { showItemInFolder: showInFolder },
        }),
      ).toBe(true);
      expect(showInFolder).toHaveBeenCalledWith(sampleFile);

      // Missing files return false without launching anything.
      expect(
        await openWithApplication(NodePath.join(dir, "missing.md"), null, { platform: "win32" }),
      ).toBe(false);

      // Control characters in app id are rejected.
      await expect(
        openWithApplication(sampleFile, "bad\napp", { platform: "win32", run }),
      ).rejects.toThrow();
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("copies files cleanly on saveFileAs and handles cancellation", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-saveas-test-"));
    const sourceFile = NodePath.join(dir, "source.txt");
    const targetFile = NodePath.join(dir, "copied.txt");
    await NodeFSP.writeFile(sourceFile, "Prismux M11 payload", "utf8");

    try {
      const cancelled = await saveFileAs(sourceFile, "custom.txt", {
        electron: {
          getDownloadsPath: () => dir,
          showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
        },
      });
      expect(cancelled).toEqual({ status: "cancelled", savedPath: null });

      const saved = await saveFileAs(sourceFile, "custom.txt", {
        electron: {
          getDownloadsPath: () => dir,
          showSaveDialog: async (options) => {
            expect(options.defaultPath).toBe(NodePath.join(dir, "custom.txt"));
            return { canceled: false, filePath: targetFile };
          },
        },
      });
      expect(saved).toEqual({ status: "saved", savedPath: targetFile });
      expect(await NodeFSP.readFile(targetFile, "utf8")).toBe("Prismux M11 payload");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  // oxlint-disable-next-line prismux/no-global-process-runtime -- live Windows host verification
  it.skipIf(process.platform !== "win32")(
    "live Windows: detects real default browser name + PNG icon and real file applications",
    async () => {
      const browser = await getDefaultBrowserInfo({ refresh: true });
      expect(browser).not.toBeNull();
      expect(browser!.name.length).toBeGreaterThan(0);
      expect(browser!.executablePath).toBeTruthy();
      expect(browser!.iconDataUrl).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);

      // Subsequent read must hit memory cache and return the exact cached instance.
      const cachedBrowser = await getDefaultBrowserInfo();
      expect(cachedBrowser).toBe(browser);

      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-live-assoc-"));
      const sampleTxt = NodePath.join(dir, "sample.txt");
      await NodeFSP.writeFile(sampleTxt, "hello prismux\n", "utf8");
      try {
        const apps = await listFileApplications(sampleTxt, { refresh: true });
        expect(apps.length).toBeGreaterThan(0);
        const withIcon = apps.find((app) => app.iconDataUrl !== null);
        expect(withIcon).toBeDefined();
        expect(withIcon!.name.length).toBeGreaterThan(0);
        expect(withIcon!.iconDataUrl).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
      } finally {
        await NodeFSP.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
