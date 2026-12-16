import type { ReactNode } from "react";
import type { AppearanceConfig } from "./types.js";
import {
  SeasonalAtmosphereCard,
  type SeasonalAtmosphereLiveBridge,
} from "./seasonal/SeasonalAtmosphereCard.js";
import { ThinkingIndicatorCard, type ThinkingGifResolvedUrls } from "./ThinkingIndicatorCard.js";
import type { ThinkingGifOptimizationResult } from "./thinkingGifOptimizer.js";

export interface InlineExtensionsStudioProps {
  readonly config: AppearanceConfig;
  readonly onChange: (next: AppearanceConfig) => void;
  /** Compact Pet settings card slot provided by the host (strictly keeps sidebar Extensions to Seasonal, Pet, Thinking GIF). */
  readonly mascotSlot?: ReactNode;
  readonly seasonalLiveBridge?: SeasonalAtmosphereLiveBridge | null;
  readonly thinkingGifUrls?: ThinkingGifResolvedUrls | null;
  readonly defaultThinkingIconSrc?: string;
  readonly defaultThinkingStaticSrc?: string;
  readonly onUploadThinkingGif?: (
    result: ThinkingGifOptimizationResult,
  ) => Promise<AppearanceConfig | void> | AppearanceConfig | void;
  readonly onResetThinkingGif?: () => Promise<AppearanceConfig | void> | AppearanceConfig | void;
  readonly onBack?: () => void;
  readonly backLabel?: string;
  readonly title?: string;
  readonly onOpenFullSettings?: () => void;
  readonly fullSettingsLabel?: string;
  readonly className?: string;
}

/**
 * Compact right-sidebar Extensions studio (`拓展` tab in WallpaperQuickPanel).
 * Strictly scopes to the 3 live visual extensions: Seasonal Atmosphere, Composer Pixel Pet,
 * and Thinking GIF (intentionally excludes ReasoningSliderCard, which lives in full settings).
 */
export function InlineExtensionsStudio({
  config,
  onChange,
  mascotSlot,
  seasonalLiveBridge = null,
  thinkingGifUrls = null,
  defaultThinkingIconSrc,
  defaultThinkingStaticSrc,
  onUploadThinkingGif,
  onResetThinkingGif,
  onBack,
  backLabel = "返回壁纸",
  title = "拓展",
  onOpenFullSettings,
  fullSettingsLabel = "在设置中查看完整拓展（含思考强度条）",
  className,
}: InlineExtensionsStudioProps) {
  return (
    <div
      className={["pmx-appearance", "pmx-inline-studio", className ?? ""].filter(Boolean).join(" ")}
      data-pmx-inline-studio="extensions"
      data-pmx-sidebar-extensions="1"
    >
      <header className="pmx-inline-studio__head">
        {onBack ? (
          <button
            type="button"
            className="pbtn sm pmx-inline-studio__back"
            data-pmx-inline-extensions-back="1"
            onClick={onBack}
          >
            {`← ${backLabel}`}
          </button>
        ) : null}
        <div className="pmx-inline-studio__title-wrap">
          <span className="pmx-inline-studio__title">{title}</span>
          <span className="pmx-inline-studio__badge">季节 · Pet · 思考动图</span>
        </div>
      </header>

      <div className="pmx-inline-studio__body">
        <SeasonalAtmosphereCard
          config={config}
          onChange={onChange}
          liveBridge={seasonalLiveBridge}
          compact
        />

        {mascotSlot ?? null}

        <ThinkingIndicatorCard
          config={config}
          onChange={onChange}
          thinkingGifUrls={thinkingGifUrls}
          defaultThinkingIconSrc={defaultThinkingIconSrc}
          defaultThinkingStaticSrc={defaultThinkingStaticSrc}
          onUploadThinkingGif={onUploadThinkingGif}
          onResetThinkingGif={onResetThinkingGif}
          compact
        />
      </div>

      {onOpenFullSettings ? (
        <footer className="pmx-inline-studio__foot">
          <button
            type="button"
            className="pbtn sm pmx-inline-full-btn"
            data-pmx-inline-open-extensions-settings="1"
            onClick={onOpenFullSettings}
          >
            {fullSettingsLabel}
          </button>
        </footer>
      ) : null}
    </div>
  );
}
