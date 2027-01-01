import {
  DEFAULT_APPEARANCE_CONFIG,
  exportWbThemeSnapshot,
  importWbThemeSnapshot,
  normalizeAppearanceConfig,
} from "@prismux/appearance";
import { createDefaultSettings, type WallpaperSettingsState } from "@prismux/wallpaper";
import { describe, expect, it } from "vite-plus/test";

import {
  collectDirtyFieldPaths,
  mergeHydratedAppearanceConfig,
  mergeHydratedWallpaperPatch,
} from "./appearanceHydrateMerge";

describe("appearanceHydrateMerge", () => {
  it("忽略历史星河标记，保留独立的自动播放与极简样式", () => {
    const legacy = {
      ...DEFAULT_APPEARANCE_CONFIG,
      enableCinematicBootSplash: true,
      skipBootSplash: false,
    };
    const initial = normalizeAppearanceConfig(legacy);
    expect(initial).toMatchObject({ bootSplashEnabled: true, bootSplashStyle: "weave" });
    expect(initial).not.toHaveProperty("enableCinematicBootSplash");
    expect(initial).not.toHaveProperty("skipBootSplash");
    const chosen = normalizeAppearanceConfig(
      { bootSplashEnabled: false, bootSplashStyle: "pixel" },
      initial,
    );
    const imported = importWbThemeSnapshot(
      { themeMode: "light", enableCinematicBootSplash: true, skipBootSplash: false },
      chosen,
    );
    expect(imported.ok && imported.snapshot.appearance).toMatchObject({
      bootSplashEnabled: false,
      bootSplashStyle: "pixel",
      themeMode: "light",
    });
    expect(exportWbThemeSnapshot(chosen).appearance).not.toHaveProperty(
      "enableCinematicBootSplash",
    );
    const dirty = new Set(collectDirtyFieldPaths(initial, chosen));
    const remote = normalizeAppearanceConfig({ bootSplashStyle: "ink", themeMode: "light" });
    expect(mergeHydratedAppearanceConfig(remote, chosen, dirty)).toMatchObject({
      bootSplashEnabled: false,
      bootSplashStyle: "pixel",
      themeMode: "light",
    });
    expect(mergeHydratedAppearanceConfig(remote, chosen, new Set()).bootSplashStyle).toBe("ink");
  });

  it("主题可以携带开屏偏好，旧主题和无效字段不重置已有选择", () => {
    const current = normalizeAppearanceConfig({ bootSplashEnabled: false, bootSplashStyle: "ink" });
    const portable = exportWbThemeSnapshot(current);
    for (const raw of [
      portable,
      { themeMode: "light" },
      { bootSplashStyle: "missing", bootSplashEnabled: 1 },
    ]) {
      const result = importWbThemeSnapshot(raw, current);
      expect(result.ok && result.snapshot.appearance).toMatchObject({
        bootSplashEnabled: false,
        bootSplashStyle: "ink",
      });
    }
    const explicit = importWbThemeSnapshot(
      { bootSplashEnabled: true, bootSplashStyle: "pixel" },
      current,
    );
    expect(explicit.ok && explicit.snapshot.appearance).toMatchObject({
      bootSplashEnabled: true,
      bootSplashStyle: "pixel",
    });
    expect(portable.appearance.bootSplashStyle).toBe("ink");
  });

  it("preserves startup user edits to theme, glass, and font while hydrating untouched remote fields", () => {
    const initial = normalizeAppearanceConfig({
      ...DEFAULT_APPEARANCE_CONFIG,
      themeMode: "dark",
    });
    const userLocal = normalizeAppearanceConfig({
      ...initial,
      themeMode: "glass",
      glassPreset: "custom",
      glassRegions: {
        ...initial.glassRegions,
        surface: { op: 42, blur: 28 },
      },
      typography: {
        ...initial.typography,
        fontFamily: "Inter Display",
      },
    });
    const dirtyPaths = new Set(collectDirtyFieldPaths(initial, userLocal));

    const remoteFromDaemon = normalizeAppearanceConfig({
      ...initial,
      themeMode: "light",
      glassPreset: "balanced",
      accentMode: "custom",
      accent: "#10b981",
      glassRegions: {
        ...initial.glassRegions,
        surface: { op: 85, blur: 12 },
        card: { op: 70, blur: 16 },
      },
      typography: {
        ...initial.typography,
        fontFamily: "System UI",
        codeFontFamily: "JetBrains Mono",
      },
    });

    const merged = mergeHydratedAppearanceConfig(remoteFromDaemon, userLocal, dirtyPaths);

    // User startup edits survive daemon hydrate.
    expect(merged.themeMode).toBe("glass");
    expect(merged.glassPreset).toBe("custom");
    expect(merged.glassRegions.surface).toEqual({ op: 42, blur: 28 });
    expect(merged.typography.fontFamily).toBe("Inter Display");

    // Untouched remote daemon fields still hydrate cleanly.
    expect(merged.accentMode).toBe("custom");
    expect(merged.accent).toBe("#10b981");
    expect(merged.glassRegions.card).toEqual({ op: 70, blur: 16 });
    expect(merged.typography.codeFontFamily).toBe("JetBrains Mono");
  });

  it("preserves startup user edits to wallpaper audio, selectedId, and blur during daemon hydrate", () => {
    const initial: WallpaperSettingsState = {
      ...createDefaultSettings(),
      blur: 10,
      videoVolume: 0.5,
      videoAudioEnabled: false,
    };
    const userLocal: WallpaperSettingsState = {
      ...initial,
      selectedId: "steam-42",
      videoVolume: 0.15,
      videoAudioEnabled: true,
      blur: 24,
    };
    const dirtyPaths = new Set(collectDirtyFieldPaths(initial, userLocal));

    const remotePatch: Partial<WallpaperSettingsState> = {
      selectedId: "steam-old",
      videoVolume: 0.85,
      videoAudioEnabled: false,
      blur: 4,
      scrim: 0.45,
      fpsCap: 30,
    };

    const safePatch = mergeHydratedWallpaperPatch(remotePatch, userLocal, dirtyPaths);

    expect(safePatch.selectedId).toBeUndefined();
    expect(safePatch.videoVolume).toBeUndefined();
    expect(safePatch.videoAudioEnabled).toBeUndefined();
    expect(safePatch.blur).toBeUndefined();
    expect(safePatch.scrim).toBe(0.45);
    expect(safePatch.fpsCap).toBe(30);
  });

  it("returns remote configuration untouched when dirty set is empty", () => {
    const local = normalizeAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
    const remote = normalizeAppearanceConfig({
      ...DEFAULT_APPEARANCE_CONFIG,
      themeMode: "dark",
      accentMode: "custom",
      accent: "#8b5cf6",
    });

    expect(mergeHydratedAppearanceConfig(remote, local, new Set())).toBe(remote);
  });
});
