import { InlineAppearanceStudio } from "@prismux/appearance";
import { WallpaperQuickPanel, type InlineAppearanceRenderContext } from "@prismux/wallpaper";
import { memo, useMemo } from "react";

import {
  PRTS_NEURON_ICON_DATA_URL,
  PRTS_NEURON_STATIC_DATA_URL,
} from "../components/chat/prtsNeuronIcon";
import { showPrismuxBootSplashPreview } from "./PrismuxBootSplash";
import { usePrismuxRuntime } from "./PrismuxRuntimeProvider";
import { createEngineAwareWallpaperHost } from "./PrismuxWallpaperBridge";

/**
 * Native right-panel `"wallpaper"` surface mounting @prismux/wallpaper's QuickPanel + InlineAppearanceStudio.
 * Split from `PrismuxWallpaperBridge.tsx` so cold boot does not pull settings cards into `main`.
 */
export const PrismuxWallpaperQuickPanel = memo(function PrismuxWallpaperQuickPanel() {
  const {
    appearance,
    setAppearance,
    setThemeMode,
    thinkingGifUrls,
    uploadThinkingGif,
    resetThinkingGif,
    daemon,
    wallpaperStore,
    wallpaperHost,
  } = usePrismuxRuntime();

  // oxlint-disable-next-line prismux/no-manual-memo -- preserves stable WallpaperHostAdapter identity for downstream @prismux/wallpaper effects across renders
  const engineAwareHost = useMemo(
    () => createEngineAwareWallpaperHost(wallpaperHost, daemon, wallpaperStore),
    [wallpaperHost, daemon, wallpaperStore],
  );

  const renderInlineAppearance = ({ onBack }: InlineAppearanceRenderContext) => (
    <InlineAppearanceStudio
      config={appearance}
      onChange={setAppearance}
      onThemeModeChange={setThemeMode}
      thinkingGifUrls={thinkingGifUrls}
      defaultThinkingIconSrc={PRTS_NEURON_ICON_DATA_URL}
      defaultThinkingStaticSrc={PRTS_NEURON_STATIC_DATA_URL}
      onUploadThinkingGif={uploadThinkingGif}
      onResetThinkingGif={resetThinkingGif}
      onPreviewBootSplash={(mode) => {
        showPrismuxBootSplashPreview(mode === "cinematic" ? 5000 : undefined, mode);
      }}
      onBack={onBack}
      // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux Chinese workbench copy verified by PrismuxWallpaperBridge.test.tsx
      backLabel="返回壁纸"
      // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux Chinese workbench copy verified by PrismuxWallpaperBridge.test.tsx
      title="外观与玻璃"
    />
  );

  return (
    <div
      data-pmx-right-sidebar=""
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden"
    >
      <WallpaperQuickPanel
        store={wallpaperStore}
        adapter={engineAwareHost}
        renderInlineAppearance={renderInlineAppearance}
        dock="official"
        className="min-h-0 flex-1"
      />
    </div>
  );
});
