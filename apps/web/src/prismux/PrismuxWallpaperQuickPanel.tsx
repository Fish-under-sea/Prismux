import { InlineAppearanceStudio, InlineExtensionsStudio } from "@prismux/appearance";
import { WallpaperQuickPanel, type InlineAppearanceRenderContext } from "@prismux/wallpaper";
import { useNavigate } from "@tanstack/react-router";
import { memo, useMemo } from "react";

import {
  PRTS_NEURON_ICON_DATA_URL,
  PRTS_NEURON_STATIC_DATA_URL,
} from "../components/chat/prtsNeuronIcon";
import { usePrismuxRuntime } from "./PrismuxRuntimeProvider";
import { createEngineAwareWallpaperHost } from "./PrismuxWallpaperBridge";
import { useSeasonalAtmosphereLiveBridge } from "./seasonal/useSeasonalAtmosphereLiveBridge";
import { ComposerMascotSettingsCard } from "./settings/ComposerMascotSettingsCard";

/**
 * Compact right-sidebar Extensions view mounted inside WallpaperQuickPanel's "拓展" tab.
 * Strictly scopes to the 3 live visual extensions: Seasonal Atmosphere, Composer Pixel Pet,
 * and Thinking GIF (intentionally omitting ReasoningSliderCard which belongs in full settings).
 */
export const PrismuxInlineExtensionsStudio = memo(function PrismuxInlineExtensionsStudio({
  onBack,
  onOpenFullSettings,
}: {
  readonly onBack?: (() => void) | undefined;
  readonly onOpenFullSettings?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const { appearance, setAppearance, thinkingGifUrls, uploadThinkingGif, resetThinkingGif } =
    usePrismuxRuntime();
  const seasonalLiveBridge = useSeasonalAtmosphereLiveBridge();

  const handleOpenPluginCenter = () => {
    void navigate({ to: "/settings/plugins" });
  };

  const handleOpenExtensionsSettings = () => {
    if (onOpenFullSettings) {
      onOpenFullSettings();
      return;
    }
    void navigate({ to: "/settings/appearance", hash: "seasonal-atmosphere" });
  };

  return (
    <InlineExtensionsStudio
      config={appearance}
      onChange={setAppearance}
      seasonalLiveBridge={seasonalLiveBridge}
      mascotSlot={
        <ComposerMascotSettingsCard compact onOpenPluginCenter={handleOpenPluginCenter} />
      }
      thinkingGifUrls={thinkingGifUrls}
      defaultThinkingIconSrc={PRTS_NEURON_ICON_DATA_URL}
      defaultThinkingStaticSrc={PRTS_NEURON_STATIC_DATA_URL}
      onUploadThinkingGif={uploadThinkingGif}
      onResetThinkingGif={resetThinkingGif}
      {...(onBack ? { onBack } : {})}
      onOpenFullSettings={handleOpenExtensionsSettings}
    />
  );
});

/**
 * Native right-panel `"wallpaper"` surface mounting @prismux/wallpaper's QuickPanel + InlineAppearanceStudio + Extensions.
 * Split from `PrismuxWallpaperBridge.tsx` so cold boot does not pull settings cards into `main`.
 */
export const PrismuxWallpaperQuickPanel = memo(function PrismuxWallpaperQuickPanel() {
  const { appearance, setAppearance, setThemeMode, daemon, wallpaperStore, wallpaperHost } =
    usePrismuxRuntime();

  // oxlint-disable-next-line prismux/no-manual-memo -- preserves stable WallpaperHostAdapter identity for downstream @prismux/wallpaper effects across renders
  const engineAwareHost = useMemo(
    () => createEngineAwareWallpaperHost(wallpaperHost, daemon, wallpaperStore),
    [wallpaperHost, daemon, wallpaperStore],
  );

  const renderInlineAppearance = ({
    onBack,
    onOpenFullSettings,
  }: InlineAppearanceRenderContext) => (
    <InlineAppearanceStudio
      config={appearance}
      onChange={setAppearance}
      onThemeModeChange={setThemeMode}
      onBack={onBack}
      {...(onOpenFullSettings ? { onOpenFullSettings } : {})}
      // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux Chinese workbench copy verified by PrismuxWallpaperBridge.test.tsx
      backLabel="返回壁纸"
      // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux Chinese workbench copy verified by PrismuxWallpaperBridge.test.tsx
      title="外观与玻璃"
    />
  );

  const renderInlineExtensions = ({
    onBack,
    onOpenFullSettings,
  }: InlineAppearanceRenderContext) => (
    <PrismuxInlineExtensionsStudio onBack={onBack} onOpenFullSettings={onOpenFullSettings} />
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
        renderInlineExtensions={renderInlineExtensions}
        dock="official"
        className="min-h-0 flex-1"
      />
    </div>
  );
});
