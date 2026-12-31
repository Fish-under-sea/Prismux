import { useEffect, useSyncExternalStore } from "react";
import { useGT, useLocale } from "gt-react";
import type { SeasonalAtmosphereLiveBridge } from "@prismux/appearance";

import {
  cycleSeasonalGreeting,
  getSeasonalBridgeState,
  getSeasonalPreviewContextPercent,
  setSeasonalPreviewContextPercent,
  subscribeSeasonalBridge,
  triggerSeasonalPropInteraction,
} from "./seasonalSceneBridge";

/**
 * Shared live bridge hook for `SeasonalAtmosphereCard` across Settings and the right-sidebar Extensions tab.
 * Restores live thread context buildup automatically on unmount.
 */
export function useSeasonalAtmosphereLiveBridge(): SeasonalAtmosphereLiveBridge {
  const gt = useGT();
  const locale = useLocale();
  const contextPercent = useSyncExternalStore(
    subscribeSeasonalBridge,
    () => getSeasonalBridgeState().contextBuildup.contextPercent,
    () => null,
  );
  const previewContextPercent = useSyncExternalStore(
    subscribeSeasonalBridge,
    getSeasonalPreviewContextPercent,
    () => null,
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- restores module-level seasonal preview override on unmount
  useEffect(() => {
    return () => {
      if (getSeasonalPreviewContextPercent() !== null) {
        setSeasonalPreviewContextPercent(null);
      }
    };
  }, []);

  const onRefreshSlogan = () => {
    cycleSeasonalGreeting();
  };

  const onSimulateCompaction = () => {
    const currentPct =
      getSeasonalPreviewContextPercent() ??
      getSeasonalBridgeState().contextBuildup.contextPercent ??
      0;
    if (currentPct < 45) {
      setSeasonalPreviewContextPercent(86);
    }
    setSeasonalPreviewContextPercent(16, { forceCompactionPulse: true });
  };

  const onTriggerRoofProp = () => {
    triggerSeasonalPropInteraction({ actor: "user", action: "panel-test" });
  };

  return {
    locale,
    labels: {
      title: gt("Seasonal and holiday effects"),
      off: gt("Greetings, decorations and badges are off."),
      auto: gt("Follow calendar"),
      manual: gt("Previewing"),
      reset: gt("Back to calendar"),
      intensity: gt("Visible effects"),
      full: gt("All effects"),
      "props-only": gt("Decorations and badge"),
      "badge-only": gt("Badge only"),
      scope: gt("Included holidays"),
      all: gt("All holidays"),
      chinese: gt("Chinese holidays"),
      western: gt("Western holidays"),
      "solar-only": gt("Solar terms only"),
      presets: gt("Preview seasons and holidays"),
      tools: gt("Try interactions"),
      seasons: gt("Seasons"),
      festivals: gt("Holidays"),
      terms: gt("Solar terms"),
      previewHint: gt("Your preview stays on until you return to the calendar."),
      context: gt("Simulated context usage"),
      live: gt("Use live context"),
      greeting: gt("Change greeting"),
      compact: gt("Simulate compaction"),
      play: gt("Animate decoration"),
    },
    contextPercent,
    previewContextPercent,
    onPreviewContextPercentChange: setSeasonalPreviewContextPercent,
    onRefreshSlogan,
    onSimulateCompaction,
    onTriggerRoofProp,
  };
}
