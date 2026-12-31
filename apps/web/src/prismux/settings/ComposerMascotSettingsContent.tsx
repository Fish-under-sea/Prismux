import { ComposerMascotCard } from "@prismux/appearance";
import { useSyncExternalStore } from "react";
import { useGT, useLocale } from "gt-react";
import {
  dispatchComposerMascotAction,
  patchMascotPluginConfig,
  readMascotPluginConfig,
  resolveMascotBrandId,
  type MascotPluginConfig,
} from "../../components/chat/composerMascotConfig";
import { MASCOT_DEFAULT_POSITION_RATIO } from "../../components/chat/composerMascotFsm";
import { resolveMascotDisplayLabel } from "../../components/chat/composerMascotHarness";
import type { ActiveComposerMascotPlugin } from "../../components/chat/useComposerMascotPlugin";
import { AgentBrandLogo } from "../agentBrand";
import { getSeasonalBridgeState, subscribeSeasonalBridge } from "../seasonal/seasonalSceneBridge";
import type { ComposerMascotSettingsCardProps } from "./ComposerMascotSettingsCard";

export default function ComposerMascotSettingsContent({
  id,
  compact = false,
  onOpenPluginCenter,
  className,
  plugin,
}: ComposerMascotSettingsCardProps & { readonly plugin: ActiveComposerMascotPlugin }) {
  const gt = useGT();
  const locale = useLocale();
  const snapshot = useSyncExternalStore(
    subscribeSeasonalBridge,
    () => getSeasonalBridgeState().snapshot,
    () => getSeasonalBridgeState().snapshot,
  );
  const detectedHarnessId = useSyncExternalStore(
    subscribeSeasonalBridge,
    () => getSeasonalBridgeState().activePetHarnessId,
    () => null,
  );
  const canPlay = useSyncExternalStore(
    subscribeSeasonalBridge,
    () => getSeasonalBridgeState().registeredProp !== null,
    () => false,
  );
  const catalog = plugin.manifest.mascots;
  const config = readMascotPluginConfig(plugin);
  const handlePatchConfig = (patch: Partial<MascotPluginConfig>) =>
    patchMascotPluginConfig(plugin, patch);
  const detectedHarnessLabel = detectedHarnessId
    ? resolveMascotDisplayLabel(detectedHarnessId, catalog)
    : null;

  return (
    <ComposerMascotCard
      {...(id ? { id } : {})}
      installState="active"
      labels={{
        title: gt("Composer companion"),
        off: gt("Turn on to show a companion above the composer."),
        source: gt("Character"),
        auto: gt("Follow model"),
        fixed: gt("Fixed character"),
        pose: gt("Pose"),
        "peek-first": gt("Peek by default"),
        full: gt("Always standing"),
        size: gt("Size"),
        seasonal: gt("Seasonal interactions"),
        play: gt("Play with decoration"),
        reset: gt("Reset position"),
        rest: gt("Rest"),
      }}
      config={config}
      catalog={catalog}
      defaultPositionRatio={MASCOT_DEFAULT_POSITION_RATIO}
      detectedHarnessId={detectedHarnessId}
      detectedHarnessLabel={detectedHarnessLabel}
      renderBrandIcon={(harnessId, size) => (
        <AgentBrandLogo
          provider={resolveMascotBrandId(harnessId)}
          size={size}
          online
          breathing={false}
        />
      )}
      seasonalActive={snapshot.active}
      seasonalPropLabel={locale.startsWith("zh") ? snapshot.propNameZh : snapshot.propNameEn}
      canPlayWithSeasonalProp={canPlay}
      onPlayWithSeasonalProp={() => dispatchComposerMascotAction("play-prop")}
      onResetPosition={() => {
        dispatchComposerMascotAction("reset-position");
        handlePatchConfig({ positionXRatio: MASCOT_DEFAULT_POSITION_RATIO });
      }}
      onRest={() => dispatchComposerMascotAction("rest")}
      onPatchConfig={handlePatchConfig}
      {...(onOpenPluginCenter ? { onOpenPluginCenter } : {})}
      compact={compact}
      {...(className ? { className } : {})}
    />
  );
}
